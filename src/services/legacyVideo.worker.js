// Runs in a dedicated Worker. Only bounded byte blocks cross the boundary, never the signed URL.
let receiveBlock
self.onmessage = ({ data }) => {
  if (data.block) {
    receiveBlock(data.block)
    return
  }
  run(data).catch(() => self.postMessage({ failure: 'decoder' }))
}

async function webCodecsFrame(packet, extra) {
  if (!self.VideoDecoder) return
  let output
  const decoder = new VideoDecoder({
    output(frame) { if (output) frame.close(); else output = frame },
    error() {},
  })
  try {
    // FLV supplies AVCDecoderConfigurationRecord. AVI commonly puts SPS/PPS in Annex B packets.
    const avcc = extra.length >= 7 && extra[0] === 1
    const config = { codec: 'avc1.640028' }
    if (avcc) {
      config.codec = 'avc1.' + Array.from(extra.slice(1, 4), byte => byte.toString(16).padStart(2, '0')).join('')
      config.description = extra
    } else if (extra.length) {
      const merged = new Uint8Array(extra.length + packet.length)
      merged.set(extra)
      merged.set(packet, extra.length)
      packet = merged
    }
    decoder.configure(config)
    decoder.decode(new EncodedVideoChunk({ type: 'key', timestamp: 0, data: packet }))
    await decoder.flush()
    return output
  } catch {
    output?.close()
  } finally {
    if (decoder.state !== 'closed') decoder.close()
  }
}

// A job owns one instance and invokes exports sequentially. Older Chromium
// needs Asyncify to unwind the decoder while the main thread fetches a block.
function createReaderBridge(read) {
  if (typeof WebAssembly.Suspending === 'function' && typeof WebAssembly.promising === 'function') {
    return { readBlock: new WebAssembly.Suspending(read), wrap: fn => WebAssembly.promising(fn) }
  }
  let api, stack, pending, count
  return {
    readBlock(offset, pointer, length) {
      if (api.asyncify_get_state() === 2) {
        api.asyncify_stop_rewind()
        return count
      }
      pending = read(offset, pointer, length)
      api.asyncify_start_unwind(stack)
      return 0
    },
    wrap(fn, exports) {
      if (!stack) {
        api = exports
        const size = 256 * 1024
        stack = api.malloc(size)
        if (!stack) throw new Error('Asyncify allocation failed')
        new Uint32Array(api.memory.buffer, stack, 2).set([stack + 8, stack + size])
      }
      return async (...args) => {
        let result = fn(...args)
        while (api.asyncify_get_state() === 1) {
          api.asyncify_stop_unwind()
          count = await pending
          api.asyncify_start_rewind(stack)
          result = fn(...args)
        }
        return result
      }
    },
  }
}

async function run({ module, size, times, usedPositions, maxEdge, quality, fast }) {
  let api
  if (!self.OffscreenCanvas) return self.postMessage({ failure: 'component' })
  const { readBlock, wrap } = createReaderBridge(async (offset, pointer, length) => {
    const bytes = await new Promise(resolve => {
      receiveBlock = resolve
      self.postMessage({ offset, length })
    })
    new Uint8Array(api.memory.buffer, pointer, length).set(bytes)
    return bytes.length
  })
  // No WASI filesystem, network, arguments or environment. Return EBADF for unused libc stubs.
  const instance = await WebAssembly.instantiate(module, {
    env: { readBlock }, wasi_snapshot_preview1: new Proxy({}, { get: () => () => 8 }),
  })
  api = instance.exports
  api._initialize()
  const codec = await wrap(api.openVideo, api)(size)
  if (codec < 0) return self.postMessage({ failure: 'format' })
  const seek = wrap(api.seekKey, api)
  const decode = wrap(api.decode, api)
  const decoded = new Set(usedPositions)
  const samples = times ?? (api.seconds() > 0 ? [0.2, 0.32, 0.44, 0.56, 0.68].map(f => f * api.seconds()) : [0])
  for (const time of samples) {
    let found = await seek(time)
    const firstOnly = !found && !decoded.size
    if (firstOnly) found = await seek(0)
    if (!found || decoded.has(api.packetPos())) continue
    const position = api.packetPos()
    let frame
    if (fast && codec === 1) {
      const extra = new Uint8Array(api.memory.buffer, api.extra(), api.extraSize())
      const packet = new Uint8Array(api.memory.buffer, api.data(), api.length())
      frame = await webCodecsFrame(packet, extra)
    }
    try {
      let canvas
      if (frame) {
        const scale = Math.min(1, maxEdge / Math.max(frame.displayWidth, frame.displayHeight))
        const width = Math.max(1, Math.round(frame.displayWidth * scale))
        const height = Math.max(1, Math.round(frame.displayHeight * scale))
        canvas = new OffscreenCanvas(width, height)
        canvas.getContext('2d').drawImage(frame, 0, 0, width, height)
      } else {
        const ptr = await decode()
        if (!ptr) continue
        const width = api.outWidth(), height = api.outHeight()
        canvas = new OffscreenCanvas(width, height)
        const pixels = new Uint8ClampedArray(api.memory.buffer, ptr, width * height * 4)
        canvas.getContext('2d').putImageData(new ImageData(pixels, width, height), 0, 0)
      }
      const blob = await canvas.convertToBlob({ type: 'image/webp', quality })
      decoded.add(position)
      self.postMessage({ frame: { blob, keyframeOnly: true, packetPosition: position, width: canvas.width, height: canvas.height, seekTime: time }, method: frame ? 'webcodecs' : 'software' })
      if (firstOnly) break
    } finally { frame?.close() }
  }
  self.postMessage({ done: true })
}
