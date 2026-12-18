import type { CoverDiagnostic } from '@/services/videoCoverDiagnostics'
import type { AVCFrame } from '@cbingbing/demuxer'
import { getAVCConfig, TSDemux } from '@cbingbing/demuxer'
import { Parser, type Manifest, type Segment as M3U8Segment } from 'm3u8-parser'
import type { CoverFrame, PlaybackSource } from '@/types/guangya'
import { demuxHevcTsSegment, HevcTsDemuxError } from '@/services/hevcTsDemuxer'

import { MAX_FRAME_EDGE, WEBP_QUALITY } from '@/services/videoCoverProfile'

const COVER_COUNT = 5
const DEFAULT_TIMEOUT_MS = 8_000
const MAX_PLAYLIST_DEPTH = 2
const MAX_SEGMENT_BYTES = 64 * 1024 * 1024
const PLAYLIST_CACHE_TTL_MS = 2 * 60_000
const PLAYLIST_CACHE_MAX = 100
const HEAD_BYTES_MIN = 64 * 1024
const HEAD_BYTES_MAX = 192 * 1024
const HEAD_SPAN_SECONDS = 1.0
const HEAD_OFFSET_STEP_SECONDS = 0.1
const TS_PACKET_SIZE = 188
const playlistCache = new Map<string, { expiresAt: number, playlist: ParsedHlsPlaylist }>()
const pendingPlaylists = new Map<string, { signal: AbortSignal | undefined, promise: Promise<ParsedHlsPlaylist> }>()

/** Head range covering roughly HEAD_SPAN_SECONDS of media at the variant bitrate. */
function calculateHeadBytes(bandwidth: number): number {
  return Math.min(HEAD_BYTES_MAX, Math.max(HEAD_BYTES_MIN, Math.ceil((bandwidth * HEAD_SPAN_SECONDS) / 8)))
}

/** Test isolation hook: clears the in-memory playlist cache between tests. */
export function resetHlsPlaylistCacheForTests(): void {
  playlistCache.clear()
  pendingPlaylists.clear()
}

export type HlsFastPathFailureReason = 'network' | 'download-timeout' | 'decode' | 'capability' | 'encode'

export class HlsSegmentFastPathError extends Error {
  readonly reason: HlsFastPathFailureReason
  constructor(message: string, options?: { cause?: unknown, reason?: HlsFastPathFailureReason }) {
    super(message)
    this.name = 'HlsSegmentFastPathError'
    this.reason = options?.reason ?? 'decode'
    if (options && 'cause' in options)
      Object.defineProperty(this, 'cause', { configurable: true, value: options.cause })
  }
}

export interface HlsSegment {
  url: string
  startTime: number
  endTime: number
  duration: number
  byteRange?: { offset: number, length: number }
  /** Bounded TS prefix. Unknown-bitrate URLs may reject a zero-based Range. */
  headBytes?: number
  headRequestMode?: 'range' | 'stream'
}

export interface ParsedHlsPlaylist {
  variantUrl?: string
  segments: HlsSegment[]
  duration: number
  fastPathCompatible: boolean
  /** Selected variant's BANDWIDTH in bits/s, when the playlist is a master. */
  bandwidth?: number
}

export interface PreviewBudget {
  remaining: number
  segments: Set<number>
}
function charge(budget: PreviewBudget, bytes: number) {
  budget.remaining -= bytes
  if (budget.remaining < 0) throw new HlsSegmentFastPathError('预览流量已用完')
}
export interface HlsPreviewSession {
  playlist?: ParsedHlsPlaylist
  budget?: PreviewBudget
  segment?: { key: string, buffer: ArrayBuffer }
}

export function useSegmentHead(segment: HlsSegment, bandwidth?: number, preview?: HlsPreviewSession) {
  if (preview || segment.byteRange) return false
  return !bandwidth || !Number.isFinite(bandwidth) || bandwidth <= 0
    || bandwidth * segment.duration / 8 > calculateHeadBytes(bandwidth)
}

export interface HlsSegmentExtractOptions {
  hlsPreview?: HlsPreviewSession
  source: PlaybackSource
  durationHint: number | undefined
  signal: AbortSignal | undefined
  timeoutMs?: number
  requestedTimes?: number[]
  onFrame?: (frame: CoverFrame, index: number) => void | Promise<void>
  trace?: CoverDiagnostic
}

interface DemuxedSample {
  pts: number
  duration: number | undefined
  keyframe: boolean
  data: Uint8Array
}

interface DemuxedVideoSegment {
  codec: string
  width: number
  height: number
  samples: DemuxedSample[]
}

function abortError(): DOMException {
  return new DOMException('操作已取消', 'AbortError')
}

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError'
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted)
    throw abortError()
}

function calculateCoverTimes(duration: number): number[] {
  if (!Number.isFinite(duration) || duration <= 0)
    return []
  const offset = duration / COVER_COUNT
  return Array.from({ length: COVER_COUNT }, (_, index) => {
    const raw = offset * (index + 1) - offset * index * 0.4
    return Math.min(Math.max(0, Math.round(raw * 1000) / 1000), Math.max(0, duration - 0.05))
  })
}

function calculateFrameSize(width: number, height: number): { width: number, height: number } {
  if (!width || !height)
    throw new HlsSegmentFastPathError('HLS 视频帧尺寸无效')
  const scale = Math.min(1, MAX_FRAME_EDGE / Math.max(width, height))
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  }
}

function chooseLowestVariant(manifest: Manifest, playlistUrl: string): { url: string, bandwidth: number } | undefined {
  const selected = [...(manifest.playlists ?? [])].sort((left, right) => {
    const leftBandwidth = Number(left.attributes.BANDWIDTH ?? Number.MAX_SAFE_INTEGER)
    const rightBandwidth = Number(right.attributes.BANDWIDTH ?? Number.MAX_SAFE_INTEGER)
    if (leftBandwidth !== rightBandwidth)
      return leftBandwidth - rightBandwidth
    const leftResolution = left.attributes.RESOLUTION
    const rightResolution = right.attributes.RESOLUTION
    const leftPixels = leftResolution ? leftResolution.width * leftResolution.height : Number.MAX_SAFE_INTEGER
    const rightPixels = rightResolution ? rightResolution.width * rightResolution.height : Number.MAX_SAFE_INTEGER
    return leftPixels - rightPixels
  })[0]
  if (!selected)
    return undefined
  return {
    url: new URL(selected.uri, playlistUrl).href,
    bandwidth: Number(selected.attributes.BANDWIDTH ?? 0),
  }
}

export function parseHlsPlaylist(text: string, playlistUrl: string): ParsedHlsPlaylist {
  const parser = new Parser({ uri: playlistUrl })
  parser.push(text)
  parser.end()
  const manifest = parser.manifest
  const variant = chooseLowestVariant(manifest, playlistUrl)
  if (variant) {
    return {
      variantUrl: variant.url,
      bandwidth: variant.bandwidth,
      segments: [],
      duration: 0,
      fastPathCompatible: true,
    }
  }

  let startTime = 0
  let fastPathCompatible = true
  const segments = (manifest.segments ?? []).map((segment: M3U8Segment): HlsSegment => {
    const duration = Number(segment.duration)
    if (!Number.isFinite(duration) || duration <= 0)
      throw new HlsSegmentFastPathError('HLS 分片时长无效')
    if (segment.map || (segment.key && segment.key.method !== 'NONE'))
      fastPathCompatible = false
    const parsed: HlsSegment = {
      url: new URL(segment.uri, playlistUrl).href,
      startTime,
      endTime: startTime + duration,
      duration,
    }
    if (segment.byterange)
      parsed.byteRange = { offset: segment.byterange.offset, length: segment.byterange.length }
    startTime += duration
    return parsed
  })
  return {
    segments,
    duration: startTime,
    fastPathCompatible,
  }
}

async function fetchText(url: string, signal?: AbortSignal, budget?: PreviewBudget): Promise<string> {
  throwIfAborted(signal)
  const controller = new AbortController()
  let timedOut = false
  const onAbort = () => controller.abort()
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, DEFAULT_TIMEOUT_MS)
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    const response = await fetch(url, { signal: controller.signal })
    if (!response.ok)
      throw new HlsSegmentFastPathError(`读取 HLS 播放列表失败（HTTP ${response.status}）`, { reason: 'network' })
    if (!budget) return await response.text()
    const reader = response.body?.getReader()
    if (!reader) throw new HlsSegmentFastPathError('无法限制预览流量')
    const decoder = new TextDecoder()
    let text = ''
    try {
      while (true) {
        const chunk = await reader.read()
        if (chunk.done) return text + decoder.decode()
        charge(budget, chunk.value.byteLength)
        text += decoder.decode(chunk.value, { stream: true })
        if (text.length > 1024 ** 2) throw new HlsSegmentFastPathError('播放列表过大')
      }
    } finally { await reader.cancel() }
  }
  catch (error) {
    if (signal?.aborted)
      throw abortError()
    if (timedOut)
      throw new HlsSegmentFastPathError('读取 HLS 播放列表超时', { reason: 'download-timeout' })
    if (error instanceof HlsSegmentFastPathError)
      throw error
    throw new HlsSegmentFastPathError('读取 HLS 播放列表失败', { cause: error, reason: 'network' })
  }
  finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}

export function loadHlsMediaPlaylist(url: string, signal?: AbortSignal): Promise<ParsedHlsPlaylist> {
  const cached = playlistCache.get(url)
  if (cached && cached.expiresAt > Date.now())
    return Promise.resolve(cached.playlist)
  // Reuse an in-flight fetch only when it belongs to the same caller signal;
  // sharing across different signals would let one caller's abort cancel another.
  const pending = pendingPlaylists.get(url)
  if (pending && pending.signal === signal)
    return pending.promise
  const promise = loadHlsMediaPlaylistUncached(url, signal).then(
    (playlist) => {
      pendingPlaylists.delete(url)
      if (playlistCache.size >= PLAYLIST_CACHE_MAX) {
        const oldest = playlistCache.keys().next().value
        if (oldest !== undefined)
          playlistCache.delete(oldest)
      }
      playlistCache.set(url, { expiresAt: Date.now() + PLAYLIST_CACHE_TTL_MS, playlist })
      return playlist
    },
    (error) => {
      pendingPlaylists.delete(url)
      throw error
    },
  )
  pendingPlaylists.set(url, { signal, promise })
  return promise
}

async function loadHlsMediaPlaylistUncached(url: string, signal?: AbortSignal, budget?: PreviewBudget): Promise<ParsedHlsPlaylist> {
  let currentUrl = url
  let bandwidth: number | undefined
  for (let depth = 0; depth <= MAX_PLAYLIST_DEPTH; depth += 1) {
    const playlist = parseHlsPlaylist(await fetchText(currentUrl, signal, budget), currentUrl)
    if (!playlist.variantUrl) {
      if (!playlist.segments.length)
        throw new HlsSegmentFastPathError('HLS 播放列表没有视频分片')
      if (!playlist.fastPathCompatible)
        throw new HlsSegmentFastPathError('HLS 分片加密或封装暂不支持快速抽帧')
      return bandwidth !== undefined ? { ...playlist, bandwidth } : playlist
    }
    bandwidth = playlist.bandwidth
    currentUrl = playlist.variantUrl
  }
  throw new HlsSegmentFastPathError('HLS 主播放列表层级过深')
}

export function findHlsSegment(segments: HlsSegment[], time: number): HlsSegment {
  const segment = segments.find((candidate, index) => candidate.startTime <= time
    && (time < candidate.endTime || (index === segments.length - 1 && time <= candidate.endTime)))
  if (!segment)
    throw new HlsSegmentFastPathError('缩略图时间超出 HLS 范围')
  return segment
}

async function fetchSegment(
  segment: HlsSegment,
  signal: AbortSignal | undefined,
  timeoutMs: number,
  trace?: CoverDiagnostic,
  budget?: PreviewBudget,
): Promise<ArrayBuffer> {
  throwIfAborted(signal)
  const prefixBytes = !segment.byteRange && segment.headBytes
    ? Math.max(TS_PACKET_SIZE, Math.floor(segment.headBytes / TS_PACKET_SIZE) * TS_PACKET_SIZE)
    : undefined
  const headers: Record<string, string> = {}
  if (segment.byteRange) {
    const end = segment.byteRange.offset + segment.byteRange.length - 1
    headers.Range = `bytes=${segment.byteRange.offset}-${end}`
  }
  else if (prefixBytes && segment.headRequestMode !== 'stream') {
    headers.Range = `bytes=0-${prefixBytes - 1}`
  }
  let mode = prefixBytes ? (headers.Range ? 'prefix-range' : 'prefix-stream') : 'full'
  let bytesRead = 0
  let retainedBytes = 0
  const startedAt = performance.now()
  const controller = new AbortController()
  let timedOut = false
  const onAbort = () => controller.abort()
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    let response = await fetch(segment.url, { headers, signal: controller.signal })
    // Some signed segment URLs already represent a server-side range. A new
    // zero-based HTTP Range returns 416; do not rewrite the signed URL.
    if (response.status === 416 && prefixBytes && headers.Range) {
      await response.body?.cancel()
      throwIfAborted(controller.signal)
      mode = 'prefix-stream-after-416'
      response = await fetch(segment.url, { signal: controller.signal })
    }
    if (!response.ok) {
      await response.body?.cancel()
      throw new HlsSegmentFastPathError(`读取 HLS 视频分片失败（HTTP ${response.status}）`, { reason: 'network' })
    }
    const contentLength = Number(response.headers.get('content-length') ?? 0)
    if (budget && (!response.body || contentLength > budget.remaining || (segment.byteRange && response.status !== 206))) {
      await response.body?.cancel()
      throw new HlsSegmentFastPathError('无法在预览限额内读取分片')
    }
    if ((!prefixBytes || !response.body) && contentLength > MAX_SEGMENT_BYTES) {
      await response.body?.cancel()
      throw new HlsSegmentFastPathError('HLS 视频分片过大')
    }
    let buffer: ArrayBuffer
    if (response.body) {
      const reader = response.body.getReader()
      const chunks: Uint8Array[] = []
      try {
        while (!prefixBytes || retainedBytes < prefixBytes) {
          throwIfAborted(controller.signal)
          const { value, done } = await reader.read()
          throwIfAborted(controller.signal)
          if (done) break
          if (budget) charge(budget, value.byteLength)
          bytesRead += value.byteLength
          if (!prefixBytes && bytesRead > MAX_SEGMENT_BYTES)
            throw new HlsSegmentFastPathError('HLS 视频分片过大')
          // Copy just the retained prefix: a subarray would keep an oversized
          // network chunk's backing allocation alive until decoding finishes.
          const keep = value.slice(0, prefixBytes ? prefixBytes - retainedBytes : value.byteLength)
          chunks.push(keep)
          retainedBytes += keep.byteLength
        }
      }
      finally {
        try { await reader.cancel() }
        catch { /* Preserve the read/abort error, not a cleanup error. */ }
        reader.releaseLock()
      }
      const length = prefixBytes ? Math.floor(retainedBytes / TS_PACKET_SIZE) * TS_PACKET_SIZE : retainedBytes
      const merged = new Uint8Array(length)
      let offset = 0
      for (const chunk of chunks) {
        const keep = chunk.subarray(0, length - offset)
        merged.set(keep, offset)
        offset += keep.length
      }
      buffer = merged.buffer
    }
    else {
      // Legacy response implementations: preserve the existing bounded full
      // read fallback. This path cannot promise network prefix savings.
      buffer = await response.arrayBuffer()
      bytesRead += buffer.byteLength
      if (buffer.byteLength > MAX_SEGMENT_BYTES)
        throw new HlsSegmentFastPathError('HLS 视频分片过大')
    }
    throwIfAborted(controller.signal)
    // An empty/too-short prefix is a decode insufficiency, not a failed fetch:
    // let its owner upgrade once without cancelling the shared buffer loader.
    if (!buffer.byteLength && !prefixBytes)
      throw new HlsSegmentFastPathError('HLS 视频分片大小无效')
    retainedBytes = buffer.byteLength
    return buffer
  }
  catch (error) {
    if (signal?.aborted)
      throw abortError()
    if (timedOut)
      throw new HlsSegmentFastPathError('读取 HLS 视频分片超时', { reason: 'download-timeout' })
    if (error instanceof HlsSegmentFastPathError)
      throw error
    throw new HlsSegmentFastPathError('读取 HLS 视频分片失败', { cause: error, reason: 'network' })
  }
  finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
    trace?.('segment-read', { mode, bytes: bytesRead, retainedBytes, elapsedMs: Math.round(performance.now() - startedAt) })
  }
}

function segmentResourceKey(segment: HlsSegment): string {
  return `${segment.url}:${segment.byteRange?.offset ?? ''}:${segment.byteRange?.length ?? ''}:${segment.headBytes ?? ''}:${segment.headRequestMode ?? ''}`
}

function segmentOccurrenceKey(segment: HlsSegment): string {
  // Repeated playlist entries can intentionally reuse the same URI/range at a
  // different timeline position. They must be fetched/demuxed independently.
  return `${segmentResourceKey(segment)}:${segment.startTime}:${segment.endTime}`
}

export interface HlsSegmentBufferLoader {
  (segment: HlsSegment): Promise<ArrayBuffer>
  release(segment: HlsSegment): void
  cancelAndDrain(reason?: unknown): Promise<void>
  readonly retainedCount: number
}

interface SegmentFetchTask {
  segment: HlsSegment
  controller: AbortController
  promise: Promise<ArrayBuffer>
  resolve: (buffer: ArrayBuffer) => void
  reject: (reason: unknown) => void
  started: boolean
}

export function createHlsSegmentBufferLoader(
  signal: AbortSignal | undefined,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxConcurrent = 2,
  trace?: CoverDiagnostic,
  budget?: PreviewBudget,
): HlsSegmentBufferLoader {
  if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1)
    throw new TypeError('maxConcurrent must be a positive integer')
  const tasks = new Map<string, SegmentFetchTask>()
  const queue: SegmentFetchTask[] = []
  let active = 0
  let cancelled = false
  let cancelReason: unknown = abortError()

  const cancel = (reason: unknown = abortError()) => {
    if (cancelled) return
    cancelled = true
    cancelReason = reason
    const waiting = queue.splice(0)
    waiting.forEach(task => task.reject(reason))
    tasks.forEach((task) => {
      if (task.started && !task.controller.signal.aborted)
        task.controller.abort(reason)
    })
  }
  const onParentAbort = () => cancel(signal?.reason ?? abortError())
  signal?.addEventListener('abort', onParentAbort, { once: true })
  if (signal?.aborted) cancel(signal.reason ?? abortError())

  const pump = () => {
    while (!cancelled && active < maxConcurrent && queue.length) {
      const task = queue.shift()!
      task.started = true
      active += 1
      void fetchSegment(task.segment, task.controller.signal, timeoutMs, trace, budget)
        .then(task.resolve, (error) => {
          task.reject(error)
          // A failed required/speculative request invalidates the whole batch;
          // independently-owned siblings are aborted immediately.
          cancel(error)
        })
        .finally(() => {
          active -= 1
          pump()
        })
    }
  }

  const load = ((segment: HlsSegment): Promise<ArrayBuffer> => {
    const key = segmentOccurrenceKey(segment)
    const existing = tasks.get(key)
    if (existing) return existing.promise
    if (cancelled) {
      const rejected = Promise.reject<ArrayBuffer>(cancelReason)
      void rejected.catch(() => undefined)
      return rejected
    }
    let resolve!: (buffer: ArrayBuffer) => void
    let reject!: (reason: unknown) => void
    const promise = new Promise<ArrayBuffer>((nextResolve, nextReject) => {
      resolve = nextResolve
      reject = nextReject
    })
    // Speculative tasks can reject before their ordered consumer awaits them.
    // Attach a handler immediately; cancelAndDrain still observes all outcomes.
    void promise.catch(() => undefined)
    const task: SegmentFetchTask = { segment, controller: new AbortController(), promise, resolve, reject, started: false }
    tasks.set(key, task)
    queue.push(task)
    pump()
    return promise
  }) as HlsSegmentBufferLoader

  load.release = (segment: HlsSegment): void => {
    const key = segmentOccurrenceKey(segment)
    const task = tasks.get(key)
    if (!task || !task.started) return
    tasks.delete(key)
  }
  Object.defineProperty(load, 'retainedCount', { get: () => tasks.size })
  load.cancelAndDrain = async (reason: unknown = abortError()): Promise<void> => {
    cancel(reason)
    await Promise.allSettled([...tasks.values()].map(task => task.promise))
    signal?.removeEventListener('abort', onParentAbort)
  }
  return load
}

function createAnnexBFrame(avcFrame: AVCFrame): Uint8Array | undefined {
  const nalus: Uint8Array[] = []
  const startCode = new Uint8Array([0, 0, 0, 1])
  for (const nalu of avcFrame) {
    if (!nalu?.rawData?.byteLength)
      continue
    const rawData = new Uint8Array(nalu.rawData)
    const data = new Uint8Array(startCode.byteLength + rawData.byteLength)
    data.set(startCode)
    data.set(rawData, startCode.byteLength)
    nalus.push(data)
  }
  if (!nalus.length)
    return
  const totalLength = nalus.reduce((sum, nalu) => sum + nalu.byteLength, 0)
  const frame = new Uint8Array(totalLength)
  let offset = 0
  for (const nalu of nalus) {
    frame.set(nalu, offset)
    offset += nalu.byteLength
  }
  return frame
}

function demuxAvcSegment(buffer: ArrayBuffer): DemuxedVideoSegment {
  const samples: DemuxedSample[] = []
  let codec = ''
  let width = 0
  let height = 0
  const demux = new TSDemux({ debug: false, decodeCodec: true })
  try {
    demux.elementaryStream_.avcStream.on('frame', (avcFrame: AVCFrame) => {
      for (const nalu of avcFrame) {
        if (nalu?.unit_type === 7) {
          const config = getAVCConfig(nalu.sps)
          codec = config.codec
          width = nalu.sps.width
          height = nalu.sps.height
          break
        }
      }
      if (typeof avcFrame.pts !== 'number')
        return
      const data = createAnnexBFrame(avcFrame)
      if (!data)
        return
      samples.push({
        pts: avcFrame.pts,
        // @cbingbing/demuxer exposes PTS/DTS in seconds but AVC duration in
        // MPEG-TS 90 kHz clock ticks.
        duration: typeof avcFrame.duration === 'number' ? avcFrame.duration / 90_000 : undefined,
        keyframe: Boolean(avcFrame.keyframe),
        data,
      })
    })
    demux.push(new Uint8Array(buffer), { done: true })
  }
  catch (error) {
    throw new HlsSegmentFastPathError('HLS TS 分片解析失败', { cause: error })
  }
  finally {
    demux.destroy()
  }
  const firstKeyframe = samples.findIndex(sample => sample.keyframe)
  if (!codec || !width || !height || firstKeyframe < 0)
    throw new HlsSegmentFastPathError('HLS 分片没有可解码的 H.264 关键帧')
  return { codec, width, height, samples: samples.slice(firstKeyframe) }
}

function sourceVideoCodec(source: PlaybackSource): 'h264' | 'hevc' {
  const codec = source.resource.info?.videoCodec?.trim().toLowerCase().replace(/[._\s-]/g, '') ?? ''
  if (/^(?:h?265|hevc|hev1|hvc1)/.test(codec))
    return 'hevc'
  if (/^(?:h?264|avc|avc1)/.test(codec))
    return 'h264'
  throw new HlsSegmentFastPathError('HLS 视频编码不支持分片快速抽帧', { reason: 'capability' })
}

function demuxHlsVideoSegment(source: PlaybackSource, buffer: ArrayBuffer): DemuxedVideoSegment {
  if (sourceVideoCodec(source) === 'h264')
    return demuxAvcSegment(buffer)
  try {
    return demuxHevcTsSegment(buffer)
  }
  catch (error) {
    if (error instanceof HevcTsDemuxError)
      throw new HlsSegmentFastPathError(error.message, { cause: error })
    throw new HlsSegmentFastPathError('HLS HEVC TS 分片解析失败', { cause: error })
  }
}

function delayTurn(): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, 0))
}

async function flushWithLimits(
  decoder: VideoDecoder,
  signal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<void> {
  throwIfAborted(signal)
  await new Promise<void>((resolve, reject) => {
    const finish = (error?: unknown) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      error ? reject(error) : resolve()
    }
    const onAbort = () => finish(abortError())
    const timer = setTimeout(() => finish(new HlsSegmentFastPathError('HLS 视频分片解码超时')), timeoutMs)
    signal?.addEventListener('abort', onAbort, { once: true })
    decoder.flush().then(
      () => finish(),
      error => finish(new HlsSegmentFastPathError('HLS 视频分片解码失败', { cause: error })),
    )
  })
}

async function decodeFrames(
  source: PlaybackSource,
  segment: HlsSegment,
  buffer: ArrayBuffer,
  requestedTimes: number[],
  signal: AbortSignal | undefined,
  timeoutMs: number,
  onSelected: (frame: VideoFrame, index: number, sampledAt: number) => Promise<void>,
): Promise<void> {
  throwIfAborted(signal)
  if (typeof VideoDecoder === 'undefined' || typeof EncodedVideoChunk === 'undefined')
    throw new HlsSegmentFastPathError('浏览器不支持 WebCodecs 快速抽帧', { reason: 'capability' })
  const demuxed = demuxHlsVideoSegment(source, buffer)
  const supported = await VideoDecoder.isConfigSupported({
    codec: demuxed.codec,
    codedWidth: demuxed.width,
    codedHeight: demuxed.height,
  })
  if (!supported.supported)
    throw new HlsSegmentFastPathError('浏览器不支持该 HLS 视频编码', { reason: 'capability' })

  const firstPts = Math.min(...demuxed.samples.map(sample => sample.pts))
  const selected = new Array<VideoFrame | undefined>(requestedTimes.length).fill(undefined)
  const lastBefore = new Array<VideoFrame | undefined>(requestedTimes.length).fill(undefined)
  const references = new Map<VideoFrame, number>()
  const selectionStarted = new Array<boolean>(requestedTimes.length).fill(false)
  const selectionJobs: Promise<void>[] = []
  let decoderError: HlsSegmentFastPathError | undefined

  const release = (frame: VideoFrame | undefined): void => {
    if (!frame) return
    const next = (references.get(frame) ?? 1) - 1
    if (next <= 0) {
      references.delete(frame)
      frame.close()
    }
    else references.set(frame, next)
  }
  const assign = (slots: Array<VideoFrame | undefined>, index: number, frame: VideoFrame | undefined): void => {
    const previous = slots[index]
    if (previous === frame) return
    if (frame) references.set(frame, (references.get(frame) ?? 0) + 1)
    slots[index] = frame
    release(previous)
  }

  const startSelection = (frame: VideoFrame, index: number): void => {
    if (selectionStarted[index]) return
    selectionStarted[index] = true
    const sampledAt = segment.startTime + frame.timestamp / 1_000_000 - firstPts
    const job = Promise.resolve().then(() => onSelected(frame, index, sampledAt))
    // Observe immediately; Promise.all below still propagates the rejection.
    void job.catch(() => undefined)
    selectionJobs.push(job)
  }

  const decoder = new VideoDecoder({
    output: (frame) => {
      const frameTime = segment.startTime + frame.timestamp / 1_000_000 - firstPts
      for (let index = 0; index < requestedTimes.length; index += 1) {
        if (selected[index]) continue
        if (frameTime + 0.02 >= requestedTimes[index]!) {
          assign(selected, index, frame)
          assign(lastBefore, index, undefined)
          startSelection(frame, index)
        }
        else assign(lastBefore, index, frame)
      }
      if (!references.has(frame)) frame.close()
    },
    error: (error) => {
      decoderError = new HlsSegmentFastPathError('HLS 视频分片解码失败', { cause: error })
    },
  })

  try {
    decoder.configure({
      codec: demuxed.codec,
      codedWidth: demuxed.width,
      codedHeight: demuxed.height,
    })
    const startedAt = performance.now()
    for (const sample of demuxed.samples) {
      throwIfAborted(signal)
      if (decoderError) throw decoderError
      if (selected.every(Boolean)) break
      decoder.decode(new EncodedVideoChunk({
        type: sample.keyframe ? 'key' : 'delta',
        timestamp: Math.round(sample.pts * 1_000_000),
        ...(sample.duration && sample.duration > 0
          ? { duration: Math.round(sample.duration * 1_000_000) }
          : {}),
        data: sample.data,
      }))
      // Let decoder output and the first selected frame's canvas conversion run
      // while later samples continue through this same decoder.
      await Promise.resolve()
      if (decoder.decodeQueueSize >= 16) {
        await delayTurn()
        if (performance.now() - startedAt > timeoutMs)
          throw new HlsSegmentFastPathError('HLS 视频分片解码超时')
      }
    }
    await flushWithLimits(decoder, signal, timeoutMs)
    if (decoderError) throw decoderError
    const results = selected.map((frame, index) => frame ?? lastBefore[index])
    if (results.some(frame => !frame))
      throw new HlsSegmentFastPathError('HLS 分片未解码出视频帧')
    results.forEach((frame, index) => startSelection(frame!, index))
    await Promise.all(selectionJobs)
  }
  finally {
    await Promise.allSettled(selectionJobs)
    for (const frame of references.keys()) frame.close()
    if (decoder.state !== 'closed') decoder.close()
  }
}

async function canvasToBlob(frame: VideoFrame, width: number, height: number): Promise<Blob> {
  if (typeof OffscreenCanvas !== 'undefined') {
    const canvas = new OffscreenCanvas(width, height)
    const context = canvas.getContext('2d')
    if (!context)
      throw new HlsSegmentFastPathError('无法创建缩略图画布')
    context.drawImage(frame, 0, 0, width, height)
    return canvas.convertToBlob({ type: 'image/webp', quality: WEBP_QUALITY })
  }
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const context = canvas.getContext('2d')
  if (!context)
    throw new HlsSegmentFastPathError('无法创建缩略图画布')
  context.drawImage(frame, 0, 0, width, height)
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      blob => blob ? resolve(blob) : reject(new HlsSegmentFastPathError('缩略图编码失败')),
      'image/webp',
      WEBP_QUALITY,
    )
  })
}

export function isHlsSegmentFastPathSupported(): boolean {
  return typeof VideoDecoder !== 'undefined' && typeof EncodedVideoChunk !== 'undefined'
}

/**
 * Segment-level HLS thumbnail extraction inspired by 115Master's MIT-licensed
 * M3U8Clipper pipeline. It fetches only target low-quality TS segments,
 * demuxes H.264 or HEVC Annex-B access units, and decodes through WebCodecs.
 */
export async function extractHlsSegmentFrames(options: HlsSegmentExtractOptions): Promise<CoverFrame[]> {
  if (options.source.kind !== 'hls')
    throw new HlsSegmentFastPathError('播放源不是 HLS')
  if (!isHlsSegmentFastPathSupported())
    throw new HlsSegmentFastPathError('浏览器不支持 WebCodecs 快速抽帧', { reason: 'capability' })
  const preview = options.hlsPreview
  const budget = preview?.budget
  if (budget) sourceVideoCodec(options.source)
  const playlist = preview?.playlist ?? await (budget
    ? loadHlsMediaPlaylistUncached(options.source.url, options.signal, budget)
    : loadHlsMediaPlaylist(options.source.url, options.signal))
  if (preview) preview.playlist = playlist
  const duration = playlist.duration || options.durationHint
  if (!duration || !Number.isFinite(duration))
    throw new HlsSegmentFastPathError('无法确定 HLS 视频时长')
  const requestedTimes = options.requestedTimes ?? calculateCoverTimes(duration)
  if (!requestedTimes.length)
    throw new HlsSegmentFastPathError('无法确定 HLS 缩略图时间点')

  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  let downloadedBytes = 0
  const loadSegmentBuffer = createHlsSegmentBufferLoader(options.signal, timeoutMs, 2, (stage, details) => {
    if (stage === 'segment-read') downloadedBytes += details?.bytes ?? 0
    options.trace?.(stage, details)
  }, budget)
  const plans = requestedTimes.map(requestedTime => {
    const seekTime = Math.min(Math.max(0, requestedTime), Math.max(0, duration - 0.05))
    return { requestedTime, seekTime, segment: findHlsSegment(playlist.segments, seekTime) }
  })
  if (budget) {
    const segment = plans[0]!.segment
    if (budget.segments.has(segment.startTime)) return []
    if (budget.segments.size >= Math.floor(playlist.segments.length / 2))
      throw new HlsSegmentFastPathError('已达到后台分片上限')
    budget.segments.add(segment.startTime)
  }
  interface SegmentPlanGroup {
    segment: HlsSegment
    plans: Array<(typeof plans)[number] & { index: number }>
  }
  const groups: SegmentPlanGroup[] = []
  const groupsByKey = new Map<string, SegmentPlanGroup>()
  plans.forEach((plan, index) => {
    const key = segmentOccurrenceKey(plan.segment)
    let group = groupsByKey.get(key)
    if (!group) {
      group = { segment: plan.segment, plans: [] }
      groupsByKey.set(key, group)
      groups.push(group)
    }
    group.plans.push({ ...plan, index })
  })

  // Bandwidth-driven head-mode: when a segment is larger than the head range,
  // snap each target time to the start of its segment and download only the
  // head of the segment (which covers the keyframe). This cuts per-video
  // download bytes dramatically for long, high-bitrate videos.
  const bandwidth = playlist.bandwidth
  interface GroupPlanEntry {
    group: SegmentPlanGroup
    requestSegment: HlsSegment
    times: number[]
    originalTimes: number[]
    headMode: boolean
  }
  const entries: GroupPlanEntry[] = groups.map(group => {
    const knownBandwidth = typeof bandwidth === 'number' && Number.isFinite(bandwidth) && bandwidth > 0
    const headBytes = knownBandwidth ? calculateHeadBytes(bandwidth) : HEAD_BYTES_MAX
    const headMode = useSegmentHead(group.segment, bandwidth, options.hlsPreview)
    const requestSegment: HlsSegment = headMode ? {
      ...group.segment, headBytes, headRequestMode: knownBandwidth ? 'range' : 'stream',
    } : group.segment
    const times = headMode
      ? group.plans.map((plan, planIndex) => Math.min(
          group.segment.startTime + HEAD_OFFSET_STEP_SECONDS * (planIndex + 1),
          Math.max(0, duration - 0.05),
        ))
      : group.plans.map(plan => plan.seekTime)
    return {
      group,
      requestSegment,
      times,
      originalTimes: group.plans.map(plan => plan.seekTime),
      headMode,
    }
  })

  const pendingBuffers = new Map<number, Promise<ArrayBuffer>>()
  const prefetch = (index: number) => {
    const entry = entries[index]
    if (entry && !pendingBuffers.has(index)) {
      const segment = entry.requestSegment
      const cached = options.hlsPreview?.segment
      pendingBuffers.set(index, cached && cached.key === segmentOccurrenceKey(segment)
        ? Promise.resolve(cached.buffer) : loadSegmentBuffer(segment))
    }
  }
  // Keep two distinct low-quality TS requests in flight. Segment groups decode
  // sequentially, avoiding concurrent decoder/memory multiplication.
  prefetch(0)
  prefetch(1)

  const resultByIndex = new Array<CoverFrame | undefined>(plans.length)
  let nextPublishIndex = 0
  try {
    for (const [entryIndex, entry] of entries.entries()) {
      throwIfAborted(options.signal)
      let buffer = await pendingBuffers.get(entryIndex)!
      if (options.hlsPreview && !options.signal?.aborted) {
        options.hlsPreview.segment = buffer.byteLength <= 8 * 1024 ** 2
          ? { key: segmentOccurrenceKey(entry.requestSegment), buffer } : undefined
      }
      pendingBuffers.delete(entryIndex)
      prefetch(entryIndex + 2)
      let publishChain = Promise.resolve()
      const publishReady = async (): Promise<void> => {
        const publish = publishChain.then(async () => {
          while (resultByIndex[nextPublishIndex]) {
            const frame = resultByIndex[nextPublishIndex]!
            throwIfAborted(options.signal)
            await options.onFrame?.(frame, nextPublishIndex)
            nextPublishIndex += 1
          }
        })
        // Keep concurrent canvas completions serialized without hiding errors
        // from the selection job that owns this publication attempt.
        publishChain = publish.catch(() => undefined)
        await publish
      }
      const onSelected = async (videoFrame: VideoFrame, groupPlanIndex: number, sampledAt: number): Promise<void> => {
        throwIfAborted(options.signal)
        const plan = entry.group.plans[groupPlanIndex]!
        const sourceWidth = videoFrame.displayWidth || videoFrame.codedWidth
        const sourceHeight = videoFrame.displayHeight || videoFrame.codedHeight
        const { width, height } = calculateFrameSize(sourceWidth, sourceHeight)
        const encodingStartedAt = performance.now()
        const blob = await canvasToBlob(videoFrame, width, height).catch((cause: unknown) => {
          throw new HlsSegmentFastPathError('缩略图编码失败', { cause, reason: 'encode' })
        })
        options.trace?.('frame-encoded', { width, height, bytes: blob.size, elapsedMs: Math.round(performance.now() - encodingStartedAt) })
        // Conversion can be deferred and cannot itself observe AbortSignal.
        // Never publish/cache its result after cancellation.
        throwIfAborted(options.signal)
        resultByIndex[plan.index] = { blob, width, height, seekTime: plan.requestedTime, sampledAt }
        await publishReady()
      }
      const decodingStartedAt = performance.now()
      try {
        await decodeFrames(options.source, entry.requestSegment, buffer, entry.times, options.signal, timeoutMs, onSelected)
      }
      catch (error) {
        if (isAbortError(error) || options.signal?.aborted) throw error
        if (!entry.headMode || (error instanceof HlsSegmentFastPathError && error.reason !== 'decode')) throw error
        options.trace?.('prefix-upgrade', { reason: 'decode-incomplete' })
        // The head range did not cover the target frames (e.g. the keyframe is
        // not at the segment start). Escalate once to the full segment with the
        // original sampling times.
        buffer = await loadSegmentBuffer(entry.group.segment)
        await decodeFrames(options.source, entry.group.segment, buffer, entry.originalTimes, options.signal, timeoutMs, onSelected)
      }
      finally {
        options.trace?.('segment-decoded', { elapsedMs: Math.round(performance.now() - decodingStartedAt) })
        loadSegmentBuffer.release(entry.requestSegment)
        if (entry.headMode)
          loadSegmentBuffer.release(entry.group.segment)
      }
      // A group can contain non-contiguous requested indexes. Hold later frames
      // until gaps are ready so callbacks remain in exact requested order.
      await publishReady()
    }
    console.debug(
      `[光鸭视频缩略图] HLS 快速路径：${requestedTimes.length} 帧 / ${entries.length} 段 / ${entries.filter(entry => entry.headMode).length} 头部 / ${downloadedBytes} 字节 / ${bandwidth ? `${Math.round(bandwidth / 1000)}kbps` : '未知码率'}`,
    )
    return resultByIndex.filter((frame): frame is CoverFrame => Boolean(frame))
  }
  finally {
    // Abort speculative siblings and observe every started promise before the
    // fast path resolves/rejects, preventing wasted requests and unhandled rejections.
    await loadSegmentBuffer.cancelAndDrain(options.signal?.reason)
  }
}
