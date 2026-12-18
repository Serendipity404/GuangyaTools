import { integrity } from './integrity'
import { PLAYBACK_BLOCK_BYTES, RangeReadError, VideoRangeReader } from '../videoRangeReader'
import { isMkvTextCodec, MkvSubtitleTap } from './mkvSubtitleTap'
import { PGS_CODEC_ID } from './pgsDecoder'
import { isSupportedTextSubtitle } from './subtitleCodecs'

const base = 'https://cdn.jsdelivr.net/npm/@cbingb666/libmedia@1.3.4/'
const codecs: Record<number, string> = {
  2: 'mpeg2video',
  4: 'h263',
  5: 'rv',
  6: 'rv',
  7: 'mjpeg',
  12: 'mpeg4',
  14: 'msmpeg4',
  15: 'msmpeg4',
  16: 'msmpeg4',
  17: 'wmv',
  18: 'wmv',
  21: 'h263',
  27: 'h264',
  30: 'theora',
  68: 'rv',
  69: 'rv',
  70: 'wmv',
  71: 'wmv',
  139: 'vp8',
  167: 'vp9',
  173: 'hevc',
  196: 'vvc',
  225: 'av1',
  77824: 'ra',
  77825: 'ra',
  86016: 'mp3',
  86017: 'mp3',
  86018: 'aac',
  86019: 'ac3',
  86020: 'dca',
  86021: 'vorbis',
  86023: 'wma',
  86024: 'wma',
  86028: 'flac',
  86036: 'ra',
  86051: 'speex',
  86052: 'wma',
  86053: 'wma',
  86054: 'wma',
  86056: 'eac3',
  86057: 'ra',
  86065: 'aac',
  86076: 'opus',
}
export function decoderPath(type: string, id = 0) {
  if (type === 'resampler') return 'wasm/resample/resample-simd.wasm'
  if (type === 'stretchpitcher') return 'wasm/stretchpitch/stretchpitch-simd.wasm'
  const codec = id >= 65536 && id <= 65572 ? 'pcm' : codecs[id]
  return codec && type === 'decoder' ? `wasm/decode/${codec}-simd.wasm` : ''
}
async function asset(path: string, signal: AbortSignal) {
  if (!Object.hasOwn(integrity, path)) throw Error('component')
  const response = await fetch(base + path, {
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    integrity: `sha256-${integrity[path]}`,
    signal,
  })
  if (!response.ok) throw Error('component')
  const bytes = await response.arrayBuffer()
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  if (btoa(String.fromCharCode(...digest)) !== integrity[path]) throw Error('component')
  return bytes
}
export interface Stream {
  id: number
  index: number
  codecparProxy: { codecType: number; codecId: number; width: number; height: number }
  metadata?: Record<string, string>
  disposition?: number
}
export interface Av {
  on(event: string, cb: () => void): void
  load(source: object): Promise<void>
  getStreams(): Stream[]
  getStats(): { videoFrameRenderCount: bigint; audioFrameRenderCount: bigint }
  currentTime: bigint
  getDuration(): bigint
  play(): Promise<void>
  pause(): Promise<void>
  seek(ms: bigint): Promise<void>
  setVolume(value: number, force?: boolean): void
  setPlaybackRate(value: number): void
  resize(width: number, height: number): void
  selectAudio(id: number): Promise<void>
  selectSubtitle(id: number): Promise<void>
  getSelectedAudioStreamId(): number
  getSelectedSubtitleStreamId(): number
  setSubtitleEnable(on: boolean): void
  setSubtitleDelay(milliseconds: number): void
  isSuspended(): boolean
  resume(): Promise<void>
  destroy(): Promise<void>
}
interface AvModule {
  default: {
    new (options: Record<string, unknown>): Av
    audioContext?: AudioContext
    stopPipelines(): Promise<void>
    IOLoader: { CustomIOLoader: new () => object }
  }
  Events: Record<'ENDED' | 'ERROR' | 'TIMEOUT', string>
}

export interface PrepareAvOptions {
  preferInline?: boolean
  forceMainThread?: boolean
}

function probeWorker(signal: AbortSignal) {
  return new Promise<boolean>((resolve) => {
    let url = ''
    let worker: Worker | undefined
    let done = false
    const finish = (ok: boolean) => {
      if (done) return
      done = true
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      worker?.terminate()
      if (url) URL.revokeObjectURL(url)
      resolve(ok)
    }
    const onAbort = () => finish(false)
    if (signal.aborted) return resolve(false)
    const timer = setTimeout(() => finish(false), 2000)
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      url = URL.createObjectURL(new Blob(['self.postMessage(1)'], { type: 'text/javascript' }))
      worker = new Worker(url)
      worker.onmessage = () => finish(true)
      worker.onerror = () => finish(false)
    } catch {
      finish(false)
    }
  })
}
export interface PlayerWorkerEnvironment {
  worker?: boolean
  offscreenCanvas?: boolean
  crossOriginIsolated?: boolean
}
export function shouldUsePlayerWorker(ext: string, env: PlayerWorkerEnvironment = {}) {
  const hasWorker = env.worker ?? typeof Worker !== 'undefined'
  const hasOffscreenCanvas = env.offscreenCanvas ?? typeof OffscreenCanvas !== 'undefined'
  if (!hasWorker || !hasOffscreenCanvas) return false
  const isolated = env.crossOriginIsolated ?? (typeof crossOriginIsolated !== 'undefined' && crossOriginIsolated)
  if (isolated) return true
  // MKV included: subtitle packets are consumed by the local tap instead of libmedia's Worker.
  return !/^(webm|mp4|m4v|mov)$/i.test(ext)
}
export function mkvSubtitlesCoveredByTap(streams: Stream[], tap: MkvSubtitleTap | undefined) {
  const subtitles = streams.filter((stream) => stream.codecparProxy?.codecType === 3)
  if (!subtitles.length) return true
  if (!tap?.tracksComplete) return false
  const tracks = tap.subtitleTracks
  if (tracks.length !== subtitles.length) return false
  return subtitles.every((stream, i) => {
    const track = tracks[i]
    if (!track) return false
    return stream.codecparProxy.codecId === PGS_CODEC_ID
      ? track.codecId === 'S_HDMV/PGS'
      : isMkvTextCodec(track.codecId)
  })
}

// AVPlayer reuses its module URL to start workers. Keep it alive only for this driver.
export async function prepareAv(
  container: HTMLElement,
  url: string,
  ext: string,
  size: number | undefined,
  signal: AbortSignal,
  fail: (reason: string) => void,
  ended: () => void,
  options: PrepareAvOptions = {},
) {
  const code = await asset('avplayer.js', signal)
  signal.throwIfAborted()
  const moduleUrl = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }))
  const extLower = ext.toLowerCase()
  // Without shared memory, passing high-bitrate packets across Worker ports can starve both queues.
  const worker = !options.forceMainThread && !(options.preferInline && !globalThis.crossOriginIsolated) && shouldUsePlayerWorker(ext)
  let av: Av | undefined
  let runtime: AvModule['default'] | undefined
  let reader: VideoRangeReader | undefined
  let tap: MkvSubtitleTap | undefined = extLower === 'mkv' ? new MkvSubtitleTap() : undefined
  let cleaned = false
  const cleanup = async () => {
    if (cleaned) return
    cleaned = true
    const player = av
    av = undefined
    const activeTap = tap
    tap = undefined
    const activeReader = reader
    reader = undefined
    activeTap?.close()
    activeReader?.close()
    const audio = runtime?.audioContext
    try {
      await player?.destroy().catch(() => {})
      await runtime?.stopPipelines().catch(() => {})
      if (audio && audio.state !== 'closed') await audio.close().catch(() => {})
    } finally {
      URL.revokeObjectURL(moduleUrl)
    }
  }
  const onAbort = () => { void cleanup() }
  signal.addEventListener('abort', onAbort, { once: true })
  let startup = true
  let startupFailure: string | undefined
  let workerUnavailable = false
  try {
  if (!options.forceMainThread && typeof Worker !== 'undefined' && !(await probeWorker(signal))) {
    if (signal.aborted) throw new DOMException('Aborted', 'AbortError')
    workerUnavailable = true
    throw Error('worker-unavailable')
  }
  // A blocked Worker constructor must not be allowed to leave libmedia's internal
  // thread pool hanging. On the single main-thread retry, hide Worker only while
  // the module evaluates so its thread capability is disabled and it uses inline
  // pipelines instead.
  let restoreWorker: (() => void) | undefined
  if (options.forceMainThread && typeof Worker !== 'undefined') {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'Worker')
    if (descriptor?.configurable) {
      Object.defineProperty(globalThis, 'Worker', { ...descriptor, value: undefined })
      restoreWorker = () => {
        Object.defineProperty(globalThis, 'Worker', descriptor)
        restoreWorker = undefined
      }
    }
  }
  let imported: AvModule
  try {
    imported = await import(/* @vite-ignore */ moduleUrl)
  } finally {
    restoreWorker?.()
  }
  const { default: Player, Events } = imported
  signal.throwIfAborted()
  runtime = Player
  const activeReader = (reader = new VideoRangeReader(url, signal, undefined, 'playback'))
  const bytes = await activeReader.open(size)
  const findClusterStart = (data: Uint8Array) => {
    for (let i = 0; i + 5 <= data.length; i++) {
      if (data[i] !== 0x1f || data[i + 1] !== 0x43 || data[i + 2] !== 0xb6 || data[i + 3] !== 0x75) continue
      const first = data[i + 4]
      let length = 1
      let mask = 0x80
      while (length <= 8 && !(first & mask)) {
        length++
        mask >>= 1
      }
      if (length <= 8 && mask !== 0) return i
    }
    return -1
  }
  let activeFail: (reason: string) => void = (reason) => {
    startupFailure = reason
  }
  class MediaIO extends Player.IOLoader.CustomIOLoader {
    private offset = 0
    get ext() {
      return extLower
    }
    get flags() {
      return 1
    }
    async open() {
      return 0
    }
    async stop() {}
    async size() {
      return BigInt(bytes)
    }
    async seek(position: bigint) {
      if (position < 0n || position > BigInt(bytes)) return -1
      const target = Number(position)
      this.offset = target
      if (!tap) return 0
      // A video keyframe seek can land after a PGS display set stored earlier in
      // the same cluster. Feed a bounded pre-roll so the active subtitle is found.
      const preRoll = tap.tracksComplete && tap.subtitleTracks.length > 0
        ? Math.min(target, PLAYBACK_BLOCK_BYTES)
        : 0
      if (!preRoll) {
        tap.seek(target)
        return 0
      }
      const start = target - preRoll
      tap.seek(target)
      try {
        const prelude = await activeReader.read(start, preRoll)
        if (this.offset !== target) return 0
        // A seek can begin in the middle of a cluster. Start feeding again at
        // the first complete cluster in the pre-roll so EBML resynchronises.
        const cluster = findClusterStart(prelude)
        if (cluster >= 0) {
          tap.seek(start + cluster)
          tap.feed(start + cluster, prelude.subarray(cluster))
        }
      } catch {
        if (this.offset !== target) return 0
        tap.seek(target)
      }
      return 0
    }
    async read(target: Uint8Array) {
      for (;;) {
        if (this.offset >= bytes) return -1048576 // libmedia END
        const start = this.offset
        try {
          const chunk = await activeReader.read(start, Math.min(bytes - start, target.length, 512 * 1024))
          if (this.offset !== start) continue // seek happened while the old request was in flight
          target.set(chunk)
          this.offset += chunk.length
          tap?.feed(start, chunk)
          return chunk.length
        } catch (error) {
          // A seek cancels the old read; retry at the seek target instead of failing playback.
          if (!signal.aborted && this.offset !== start && (error as { name?: string })?.name === 'AbortError') continue
          if (!signal.aborted) activeFail(error instanceof RangeReadError ? error.reason : 'network')
          return -1
        }
      }
    }
  }
  signal.throwIfAborted()
  const wasm = new Map<string, ArrayBuffer>()
  const player = (av = new Player({
    // MKV uses the custom subtitle tap when it can cover every embedded track;
    // libmedia's Worker has a separate non-isolated Matroska stall on subtitle ports.
    container,
    enableWorker: worker,
    enableHardware: true,
    enableWebCodecs: true,
    preLoadTime: 5,
    checkUseMSE: () => false,
    getWasm: (type: string, id?: number) => wasm.get(decoderPath(type, id)),
  }))
  player.on(Events.ERROR, () => activeFail('decoder'))
  player.on(Events.TIMEOUT, () => activeFail('network'))
  player.on(Events.ENDED, ended)
  await player.load(new MediaIO())
  signal.throwIfAborted()
  if (startupFailure) throw Object.assign(new Error(startupFailure), { reason: startupFailure })
  const streams = player.getStreams()
  if (!streams.some((s) => s.codecparProxy.codecType === 0)) throw Error('decoder')
  const coveredByTap = extLower === 'mkv' ? mkvSubtitlesCoveredByTap(streams, tap) : true
  if (extLower === 'mkv' && worker && !coveredByTap) throw Error('worker-subtitle')
  if (!streams.some((s) => s.codecparProxy.codecType === 3)) {
    tap?.close()
    tap = undefined
  }
  // All MKV subtitles are rendered by the local tap. Keep libmedia away from
  // embedded subtitle demux/render, both to avoid duplicate decoding and the
  // Worker subtitle port deadlock. External overlay subtitles do not use this path.
  const customMkvSubtitles = extLower === 'mkv' && coveredByTap
  const selectable = player as unknown as {
    findBestStream?: (streams: Stream[], type: number, ...rest: boolean[]) => Stream | undefined
  }
  const originalFindBestStream = selectable.findBestStream?.bind(player)
  if (originalFindBestStream) {
    // findBestStream receives libmedia's internal streams, which only expose a
    // WASM codecpar pointer. Map by stream id back to the safe getStreams() clones.
    const textSubtitleIds = new Set(
      streams
        .filter((s) => s.codecparProxy.codecType === 3 && isSupportedTextSubtitle(s.codecparProxy.codecId))
        .map((s) => s.id),
    )
    selectable.findBestStream = (all, type, ...rest) => {
      if (type === 3 && customMkvSubtitles) return undefined
      if (type !== 3) return originalFindBestStream(all, type, ...rest)
      const subtitles = all.filter((s) => textSubtitleIds.has(s.id))
      return subtitles.find((s) => Number(s.disposition ?? 0) & 1) ?? subtitles[0]
    }
  }
  startup = false
  // getWasm is synchronous. Probe the tracks first, then verify their modules before play().
  const paths = new Set([
    decoderPath('resampler'),
    decoderPath('stretchpitcher'),
    ...streams.map((s) => decoderPath('decoder', s.codecparProxy.codecId)).filter(Boolean),
  ])
  await Promise.all([...paths].map(async (path) => wasm.set(path, await asset(path, signal))))
  signal.throwIfAborted()
  // Everything is verified; report runtime failures to the engine from now on.
  activeFail = fail
  return { player, streams, subtitleTap: tap }
  } catch (error) {
    await cleanup()
    if (!signal.aborted && startup && (worker || workerUnavailable)) {
      if (error instanceof RangeReadError || (error as { name?: string })?.name === 'AbortError') throw error
      const reason = startupFailure
      if (reason && ['signature', 'network', 'URL', 'NETWORK'].includes(reason)) {
        throw Object.assign(new Error(reason), { reason })
      }
      const source = error as { reason?: string; code?: string; message?: string }
      const wrapped = Object.assign(new Error(source?.message || 'worker-startup'), {
        reason: source?.reason || source?.code || undefined,
        code: source?.code || undefined,
        workerStartup: true,
        cause: error,
      })
      throw wrapped
    }
    throw error
  }
}
