import { header, vintNumber } from './mkvSubtitleTap'
import { VideoRangeReader } from '../videoRangeReader'
import { WEBP_QUALITY } from '../videoCoverProfile'
import type { CoverFrame } from '../../types/guangya'

// Only the indexed SimpleBlock subset. Unsupported layouts use the media session.
function* elements(data: Uint8Array) {
  for (let i = 0; i < data.length;) {
    const h = header(data, i)
    if (!h || h === 'invalid' || h.unknown) return
    i += h.total
    if (i + h.size > data.length) return
    yield { id: h.id, bytes: data.subarray(i, i + h.size) }
    i += h.size
  }
}
function field(data: Uint8Array, id: number) {
  for (const e of elements(data)) if (e.id === id) return e.bytes
  throw Error('missing MKV field')
}
function number(data: Uint8Array, id: number) {
  const bytes = field(data, id)
  if (bytes.length > 8) throw Error('invalid integer')
  return bytes.reduce((a, b) => a * 256 + b, 0)
}
export function parsePreviewIndex(head: Uint8Array) {
  const first = header(head, 0)
  if (!first || first === 'invalid' || first.id !== 0x1a45dfa3) throw Error('EBML')
  const offset = first.total + first.size
  const segment = header(head, offset)
  if (!segment || segment === 'invalid' || segment.id !== 0x18538067) throw Error('segment')
  const base = offset + segment.total
  const body = head.subarray(base)
  const info = field(body, 0x1549a966)
  let scale = 0.001
  for (const e of elements(info)) if (e.id === 0x2ad7b1) scale = number(info, e.id) / 1e9
  const seek = [...elements(field(body, 0x114d9b74))].find(e => e.id === 0x4dbb && number(e.bytes, 0x53ab) === 0x1c53bb6b)
  const video = [...elements(field(body, 0x1654ae6b))].find(e => e.id === 0xae && number(e.bytes, 0x83) === 1)
  if (!seek || !video) throw Error('unindexed')
  const track = number(video.bytes, 0xd7)
  const description = field(video.bytes, 0x63a2).slice()
  const name = new TextDecoder().decode(field(video.bytes, 0x86))
  const codec = name === 'V_MPEGH/ISO/HEVC' ? `hvc1.${description[1]! & 31}.4.L${description[12]}.B0`
    : name === 'V_MPEG4/ISO/AVC' ? 'avc1.' + Array.from(description.slice(1, 4), v => v.toString(16).padStart(2, '0')).join('') : ''
  if (!codec || !scale) throw Error('codec')
  return { base, track, scale, codec, description, offset: base + number(seek.bytes, 0x53ac) }
}

async function thumbnail(frame: VideoFrame, seekTime: number, sampledAt: number, keyframeOnly: boolean) {
  const width = 320, height = Math.max(1, Math.min(640, Math.round(width * frame.displayHeight / frame.displayWidth)))
  const canvas = new OffscreenCanvas(width, height)
  canvas.getContext('2d')!.drawImage(frame, 0, 0, width, height)
  const blob = await canvas.convertToBlob({ type: 'image/webp', quality: WEBP_QUALITY })
  return { width, height, blob, sampledAt, seekTime, keyframeOnly }
}

// Decode in file order, selecting by presentation timestamp so B-frames work too.
async function decodeAt(reader: VideoRangeReader, start: { offset: number, time: number },
  meta: ReturnType<typeof parsePreviewIndex>, time: number, signal: AbortSignal) {
  let selected: VideoFrame | undefined
  let passed = false
  const decoder = new VideoDecoder({
    output(frame) {
      if (frame.timestamp > time * 1e6 + 1000) { passed = true; frame.close(); return }
      selected?.close()
      selected = frame
    },
    error() {},
  })
  const close = () => { if (decoder.state !== 'closed') decoder.close() }
  signal.addEventListener('abort', close, { once: true })
  try {
    decoder.configure({ codec: meta.codec, description: meta.description })
    let timestamp: number | undefined, count = 0, beyond = 0
    for (let offset = start.offset, n = 0; offset < reader.size && n < 4096 && count < 360 && !passed; n++) {
      signal.throwIfAborted()
      const prefix = await reader.read(offset, Math.min(24, reader.size - offset))
      const h = header(prefix, 0)
      if (!h || h === 'invalid' || h.unknown) throw Error('cluster')
      offset += h.total
      if (h.id === 0x1f43b675) { timestamp = undefined; continue }
      const body = offset
      offset += h.size
      if (h.id === 0xe7) timestamp = number(prefix, h.id)
      if (h.id !== 0xa3 || timestamp === undefined) continue
      const track = vintNumber(prefix, h.total)
      if (track?.value !== meta.track) continue
      const i = h.total + track.length
      const flags = prefix[i + 2]!
      if (flags & 6) throw Error('lacing')
      const key = !!(flags & 128)
      const pts = (timestamp + new DataView(prefix.buffer).getInt16(i)) * meta.scale
      if (!count && (!key || Math.abs(pts - start.time) > 0.1)) continue
      if (pts > time && (key || ++beyond > 12)) break
      const skip = track.length + 3
      const data = await reader.read(body + skip, h.size - skip)
      if (decoder.decodeQueueSize >= 8) await new Promise<void>(resolve => {
        const done = () => { signal.removeEventListener('abort', done); resolve() }
        decoder.addEventListener('dequeue', done, { once: true })
        signal.addEventListener('abort', done, { once: true })
      })
      signal.throwIfAborted()
      decoder.decode(new EncodedVideoChunk({ type: key ? 'key' : 'delta', timestamp: Math.round(pts * 1e6), data }))
      count++
    }
    await decoder.flush()
    if (!selected || time - selected.timestamp / 1e6 > 0.125) throw Error('missing target frame')
    return await thumbnail(selected, time, selected.timestamp / 1e6, false)
  } finally {
    signal.removeEventListener('abort', close)
    close()
    selected?.close()
  }
}

export async function openMkvPreview(url: string, size: number, signal: AbortSignal) {
  const reader = new VideoRangeReader(url, signal)
  await reader.open(size)
  const meta = parsePreviewIndex(await reader.readSlice(0, 65536))
  const data = await reader.readSlice(meta.offset, Math.min(size - meta.offset, 1024 * 1024))
  const cues: { time: number, offset: number }[] = []
  for (const point of elements(field(data, 0x1c53bb6b))) {
    if (point.id !== 0xbb) continue
    for (const pos of elements(point.bytes)) {
      if (pos.id !== 0xb7 || number(pos.bytes, 0xf7) !== meta.track) continue
      const time = number(point.bytes, 0xb3) * meta.scale
      const offset = meta.base + number(pos.bytes, 0xf1)
      cues.push({ time, offset })
    }
  }
  if (!cues.length) throw Error('cues')
  return async (time: number, abort: AbortSignal, budget: { requests: number, reserved: number }, precise = false, shared?: VideoRangeReader): Promise<CoverFrame> => {
    if (precise) {
      let start: typeof cues[number] | undefined
      for (const cue of cues) {
        if (cue.time > time + 0.001) break
        start = cue
      }
      if (!start || time - start.time > 12) throw Error('sparse cues')
      const reader = shared ?? new VideoRangeReader(url, abort, budget)
      await reader.open(size)
      try { return await decodeAt(reader, start, meta, time, abort) }
      finally { if (!shared) reader.close() }
    }
    const cue = cues.reduce((best, c) => Math.abs(c.time - time) < Math.abs(best.time - time) ? c : best)
    if (Math.abs(cue.time - time) > 12) throw Error('sparse cues')
    const source = new VideoRangeReader(url, abort, budget)
    await source.open(size)
    let bytes = await source.readSlice(cue.offset, Math.min(size - cue.offset, 320 * 1024))
    const cluster = header(bytes, 0)
    if (!cluster || cluster === 'invalid' || cluster.id !== 0x1f43b675) throw Error('cluster')
    let timestamp: number | undefined
    for (let i = cluster.total; i < bytes.length;) {
      const h = header(bytes, i)
      if (!h || h === 'invalid' || h.unknown) break
      const start = i + h.total
      const end = start + h.size
      if (h.id === 0xe7) timestamp = number(bytes.subarray(i, end), h.id)
      i = end
      if (h.id !== 0xa3 || timestamp === undefined) continue
      const id = vintNumber(bytes, start)
      if (id?.value !== meta.track) continue
      const index = start + id.length
      if ((bytes[index + 2]! & 0x86) !== 0x80) continue
      const sampledAt = (timestamp + new DataView(bytes.buffer).getInt16(index)) * meta.scale
      if (Math.abs(sampledAt - cue.time) > 0.1 || end > 2 ** 21) continue
      if (end > bytes.length) {
        const rest = await source.readSlice(cue.offset + bytes.length, end - bytes.length)
        const joined = new Uint8Array(end)
        joined.set(bytes); joined.set(rest, bytes.length); bytes = joined
      }
      let frame: VideoFrame | undefined
      const decoder = new VideoDecoder({ output: f => { frame?.close(); frame = f }, error: () => {} })
      const close = () => { if (decoder.state !== 'closed') decoder.close() }
      abort.addEventListener('abort', close, { once: true })
      try {
        abort.throwIfAborted()
        decoder.configure({ codec: meta.codec, description: meta.description })
        decoder.decode(new EncodedVideoChunk({ type: 'key', timestamp: 0, data: bytes.subarray(index + 3, end) }))
        await decoder.flush()
        if (!frame) throw Error('decode')
        return await thumbnail(frame, time, sampledAt, true)
      } finally {
        abort.removeEventListener('abort', close)
        frame?.close()
        close()
      }
    }
    throw Error('keyframe')
  }
}
