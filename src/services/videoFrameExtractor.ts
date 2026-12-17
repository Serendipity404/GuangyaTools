import { extractionStrategy } from './videoExtractionStrategy'
import { extractIndexedFrames } from './aviFrameExtractor'
import Hls from 'hls.js'
import type { CoverDiagnostic } from '@/services/videoCoverDiagnostics'
import {
  extractHlsSegmentFrames,
  HlsSegmentFastPathError,
  isHlsSegmentFastPathSupported,
  type HlsSegmentExtractOptions,
} from '@/services/hlsSegmentFrameExtractor'
import type { CoverFrame, PlaybackSource } from '@/types/guangya'

import { MAX_FRAME_EDGE, WEBP_QUALITY } from '@/services/videoCoverProfile'
export { MAX_FRAME_EDGE, WEBP_QUALITY } from '@/services/videoCoverProfile'

export const COVER_COUNT = 5

export class VideoFrameError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'VideoFrameError'
  }
}

// Candidate-level failure: retrying the same URL through a media element would
// just repeat the failed download. The loader retains frames and tries another source.
export class VideoFrameDownloadError extends VideoFrameError {
  constructor(readonly reason: 'network' | 'download-timeout') {
    super(reason === 'download-timeout' ? 'HLS 视频下载超时' : 'HLS 视频下载失败')
    this.name = 'VideoFrameDownloadError'
  }
}

export interface HlsErrorLike {
  fatal?: boolean
  type?: string
  details?: string
}

export interface HlsLevelLike {
  bitrate?: number
}

/** Lowest-bandwidth level index for thumbnail sessions; -1 when empty. */
export function lowestBandwidthLevelIndex(levels: readonly HlsLevelLike[]): number {
  let lowest = -1
  for (let index = 0; index < levels.length; index += 1) {
    if (lowest < 0
      || (levels[index]?.bitrate ?? Number.MAX_SAFE_INTEGER) < (levels[lowest]?.bitrate ?? Number.MAX_SAFE_INTEGER))
      lowest = index
  }
  return lowest
}

export function toFatalHlsError(data: HlsErrorLike): VideoFrameError | undefined {
  if (!data.fatal)
    return
  const detail = [data.type, data.details].filter(Boolean).join('/')
  return new VideoFrameError(detail ? `HLS 播放失败（${detail}）` : 'HLS 播放失败')
}

export function calculateCoverTimes(duration: number, coverCount = COVER_COUNT): number[] {
  if (!Number.isFinite(duration) || duration <= 0 || coverCount <= 0)
    return []
  const offset = duration / 5
  const minTime = offset
  const maxTime = duration - offset
  const range = maxTime - minTime
  // Keep existing whole-second cache keys unless rounding would collapse adjacent slots.
  const step = range / coverCount
  return Array.from({ length: coverCount }, (_, index) => {
    const time = minTime + step * index
    return step < 1 ? time : Math.floor(time)
  })
}

export function calculateFrameSize(width: number, height: number, maxEdge = MAX_FRAME_EDGE): { width: number, height: number } {
  if (width <= 0 || height <= 0)
    throw new VideoFrameError('视频画面尺寸无效')
  const scale = Math.min(1, maxEdge / Math.max(width, height))
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  }
}

function abortError(): DOMException {
  return new DOMException('操作已取消', 'AbortError')
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted)
    throw abortError()
}

function waitForEvent(
  target: EventTarget,
  event: string,
  options: { signal: AbortSignal | undefined, timeoutMs: number, errorTarget: HTMLMediaElement },
  action?: () => void,
): Promise<void> {
  throwIfAborted(options.signal)
  return new Promise((resolve, reject) => {
    const finish = (error?: unknown) => {
      clearTimeout(timer)
      target.removeEventListener(event, onSuccess)
      options.errorTarget?.removeEventListener('error', onError)
      options.signal?.removeEventListener('abort', onAbort)
      error ? reject(error) : resolve()
    }
    const onSuccess = () => finish()
    const onError = () => finish(new VideoFrameError('浏览器无法解码视频'))
    const onAbort = () => finish(abortError())
    const timer = window.setTimeout(() => finish(new VideoFrameError('读取视频帧超时')), options.timeoutMs)
    target.addEventListener(event, onSuccess, { once: true })
    options.errorTarget?.addEventListener('error', onError, { once: true })
    options.signal?.addEventListener('abort', onAbort, { once: true })
    try {
      action?.()
    }
    catch (error) {
      finish(error)
    }
  })
}

interface FrameEncoder {
  encode(video: HTMLVideoElement): Promise<Blob>
}

function createFrameEncoder(width: number, height: number): FrameEncoder {
  if (typeof OffscreenCanvas !== 'undefined') {
    const canvas = new OffscreenCanvas(width, height)
    const context = canvas.getContext('2d')
    if (!context)
      throw new VideoFrameError('无法创建画布')
    return {
      async encode(video) {
        context.drawImage(video, 0, 0, width, height)
        return await canvas.convertToBlob({ type: 'image/webp', quality: WEBP_QUALITY })
      },
    }
  }

  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const context = canvas.getContext('2d')
  if (!context)
    throw new VideoFrameError('无法创建画布')
  return {
    encode(video) {
      context.drawImage(video, 0, 0, width, height)
      return new Promise<Blob>((resolve, reject) => {
        canvas.toBlob(
          blob => blob ? resolve(blob) : reject(new VideoFrameError('无法导出缩略图')),
          'image/webp',
          WEBP_QUALITY,
        )
      })
    },
  }
}

export interface ExtractFrameOptions {
  previewReader?: import('./videoRangeReader').VideoRangeReader
  hlsPreview?: HlsSegmentExtractOptions['hlsPreview']
  rangeBudget?: { requests: number, reserved: number }
  /** A true return transfers ownership after a successful first capture. */
  retainSession?: (session: MediaFrameExtractionSession) => boolean
  usedPositions?: number[]
  source: PlaybackSource
  durationHint: number | undefined
  signal: AbortSignal | undefined
  timeoutMs?: number
  requestedTimes?: number[]
  onFrame?: (frame: CoverFrame, index: number) => void | Promise<void>
  trace?: CoverDiagnostic
}

export interface MediaFrameExtractionSession {
  readonly duration: number
  publishInitial(onFrame?: ExtractFrameOptions['onFrame']): Promise<CoverFrame[]>
  extractTimes(requestedTimes: number[], onFrame?: ExtractFrameOptions['onFrame']): Promise<CoverFrame[]>
  close(): void
}

export interface MediaFrameExtractionSessionOptions extends Omit<ExtractFrameOptions, 'requestedTimes' | 'onFrame'> {
  initialTime?: number
}

async function prepareMediaFrameExtractionSession(
  options: MediaFrameExtractionSessionOptions,
): Promise<MediaFrameExtractionSession> {
  const timeoutMs = options.timeoutMs ?? 15_000
  const video = document.createElement('video')
  video.crossOrigin = 'anonymous'
  video.preload = 'metadata'
  video.muted = true
  video.playsInline = true
  video.style.cssText = 'position:fixed;left:-10000px;top:-10000px;width:1px;height:1px;pointer-events:none'
  document.documentElement.append(video)
  let hls: Hls | undefined
  let hlsFailure: VideoFrameError | undefined

  const throwIfHlsFailed = () => {
    if (hlsFailure)
      throw hlsFailure
  }

  try {
    throwIfAborted(options.signal)
    if (options.source.kind === 'hls') {
      if (Hls.isSupported()) {
        hls = new Hls({
          enableWorker: true,
          maxBufferLength: 4,
          maxMaxBufferLength: 8,
          maxBufferSize: 8 * 1024 * 1024,
          backBufferLength: 0,
          startFragPrefetch: false,
        })
        hls.on(Hls.Events.ERROR, (_event, data) => {
          const failure = toFatalHlsError(data)
          if (failure) {
            hlsFailure = failure
            video.dispatchEvent(new Event('error'))
          }
        })
        // Thumbnail extraction only needs the lowest rendition; pin the level so
        // hls.js ABR never upgrades to a bandwidth-heavier variant.
        hls.on(Hls.Events.MANIFEST_PARSED, () => {
          const level = hls ? lowestBandwidthLevelIndex(hls.levels) : -1
          if (level >= 0)
            hls!.currentLevel = level
        })
        hls.attachMedia(video)
        hls.loadSource(options.source.url)
      }
      else if (video.canPlayType('application/vnd.apple.mpegurl')) {
        video.src = options.source.url
      }
      else {
        throw new VideoFrameError('浏览器不支持该 HLS 视频')
      }
    }
    else {
      video.src = options.source.url
    }

    const metadataReady = video.readyState >= HTMLMediaElement.HAVE_METADATA
      ? Promise.resolve()
      : waitForEvent(video, 'loadedmetadata', { signal: options.signal, timeoutMs, errorTarget: video })
    const initialSeekReady = options.initialTime === undefined
      ? Promise.resolve()
      : waitForEvent(video, 'seeked', { signal: options.signal, timeoutMs, errorTarget: video }, () => {
          const seekTime = Math.max(0, options.initialTime!)
          video.currentTime = seekTime
        })
    await Promise.all([metadataReady, initialSeekReady])

    throwIfHlsFailed()
    const duration = Number.isFinite(video.duration) && video.duration > 0
      ? video.duration
      : options.durationHint
    if (!duration || duration <= 0)
      throw new VideoFrameError('无法读取视频时长')

    const { width, height } = calculateFrameSize(video.videoWidth, video.videoHeight)
    const encoder = createFrameEncoder(width, height)
    let closed = false
    let operation = Promise.resolve()
    const close = (): void => {
      if (closed) return
      closed = true
      hls?.destroy()
      video.pause()
      video.removeAttribute('src')
      video.load()
      video.remove()
    }
    const capture = async (requestedTime: number): Promise<CoverFrame> => {
      throwIfAborted(options.signal)
      throwIfHlsFailed()
      const seekTime = Math.min(Math.max(0, requestedTime), Math.max(0, duration - 0.05))
      if (Math.abs(video.currentTime - seekTime) > 0.01) {
        await waitForEvent(video, 'seeked', { signal: options.signal, timeoutMs, errorTarget: video }, () => {
          video.currentTime = seekTime
        })
      }
      else if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) {
        await waitForEvent(video, 'loadeddata', { signal: options.signal, timeoutMs, errorTarget: video })
      }
      throwIfHlsFailed()
      const blob = await encoder.encode(video)
      throwIfHlsFailed()
      return { blob, width, height, seekTime: requestedTime }
    }
    const extractTimes = (
      requestedTimes: number[],
      onFrame?: ExtractFrameOptions['onFrame'],
    ): Promise<CoverFrame[]> => {
      const run = operation.then(async () => {
        if (closed) throw new VideoFrameError('媒体抽帧会话已关闭')
        const frames: CoverFrame[] = []
        for (const [index, requestedTime] of requestedTimes.entries()) {
          const frame = await capture(requestedTime)
          frames.push(frame)
          await onFrame?.(frame, index)
        }
        return frames
      })
      operation = run.then(() => undefined, () => undefined)
      return run
    }
    let initialPublished = false
    const publishInitial = async (onFrame?: ExtractFrameOptions['onFrame']): Promise<CoverFrame[]> => {
      if (options.initialTime === undefined || initialPublished)
        return []
      initialPublished = true
      const frame = await capture(options.initialTime)
      await onFrame?.(frame, 0)
      return [frame]
    }
    return { duration, extractTimes, publishInitial, close }
  }
  catch (error) {
    hls?.destroy()
    video.pause()
    video.removeAttribute('src')
    video.load()
    video.remove()
    throw error
  }
}

export function createMediaFrameExtractionSession(
  options: MediaFrameExtractionSessionOptions,
): Promise<MediaFrameExtractionSession> {
  return prepareMediaFrameExtractionSession(options)
}

async function extractWithMediaElement(options: ExtractFrameOptions): Promise<CoverFrame[]> {
  const requestedTimes = options.requestedTimes
    ?? (options.durationHint ? calculateCoverTimes(options.durationHint) : undefined)
  const [initialTime, ...remainingTimes] = requestedTimes ?? []
  const session = await prepareMediaFrameExtractionSession({
    ...options,
    ...(initialTime !== undefined ? { initialTime } : {}),
  })
  let retained = false
  try {
    const initial = await session.publishInitial(options.onFrame)
    const rest = await session.extractTimes(
      requestedTimes ? remainingTimes : calculateCoverTimes(session.duration),
      async (frame: CoverFrame, index: number) => options.onFrame?.(frame, index + initial.length),
    )
    if (initial.length && !remainingTimes.length && !options.signal?.aborted)
      retained = options.retainSession?.(session) ?? false
    return [...initial, ...rest]
  }
  finally {
    if (!retained) session.close()
  }
}

function frameKey(seekTime: number): number {
  return Math.round(seekTime * 1000)
}

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError'
}

export interface FrameExtractionStrategies {
  isHlsFastPathSupported: () => boolean
  extractHls: (options: HlsSegmentExtractOptions) => Promise<CoverFrame[]>
  extractMedia: (options: ExtractFrameOptions) => Promise<CoverFrame[]>
}

const DEFAULT_EXTRACTION_STRATEGIES: FrameExtractionStrategies = {
  isHlsFastPathSupported: isHlsSegmentFastPathSupported,
  extractHls: extractHlsSegmentFrames,
  extractMedia: extractWithMediaElement,
}

export async function extractVideoFramesWithStrategies(
  options: ExtractFrameOptions,
  strategies: FrameExtractionStrategies,
): Promise<CoverFrame[]> {
  const strategy = extractionStrategy(options.source, strategies.isHlsFastPathSupported)
  if (strategy === 'indexed') return extractIndexedFrames(options)
  if (strategy === 'media')
    return strategies.extractMedia(options)

  const requestedTimes = options.requestedTimes
    ?? (options.durationHint ? calculateCoverTimes(options.durationHint) : undefined)
  const completed = new Map<number, CoverFrame>()
  const publishFastFrame = async (frame: CoverFrame, localIndex: number): Promise<void> => {
    completed.set(frameKey(frame.seekTime), frame)
    const originalIndex = requestedTimes?.findIndex(time => frameKey(time) === frameKey(frame.seekTime))
    await options.onFrame?.(frame, originalIndex !== undefined && originalIndex >= 0 ? originalIndex : localIndex)
  }

  try {
    return await strategies.extractHls({
      ...options,
      ...(requestedTimes ? { requestedTimes } : {}),
      onFrame: publishFastFrame,
    })
  }
  catch (error) {
    if (options.signal?.aborted)
      throw abortError()
    if (isAbortError(error))
      throw error
    if (error instanceof HlsSegmentFastPathError
      && (error.reason === 'network' || error.reason === 'download-timeout')) {
      options.trace?.('candidate-download-failed', { reason: error.reason })
      throw new VideoFrameDownloadError(error.reason)
    }
    options.trace?.('media-fallback', { reason: error instanceof HlsSegmentFastPathError ? error.reason : 'native-error' })
    const diagnostic = error instanceof Error ? `${error.name}: ${error.message}` : '未知错误'
    console.debug(`[光鸭视频缩略图] HLS 分片快速路径回退：${diagnostic}`)
    // The fast path is opportunistic. Parser, WebCodecs, Canvas, and browser
    // implementations may also throw native errors. These compatibility
    // failures (but not known download failures) may use the media extractor.
  }

  const missingTimes = requestedTimes?.filter(time => !completed.has(frameKey(time)))
  if (requestedTimes && missingTimes?.length === 0)
    return requestedTimes.map(time => completed.get(frameKey(time))!).filter(Boolean)

  const fallbackOptions: ExtractFrameOptions = {
    ...options,
    onFrame: async (frame, localIndex) => {
      completed.set(frameKey(frame.seekTime), frame)
      const originalIndex = requestedTimes?.findIndex(time => frameKey(time) === frameKey(frame.seekTime))
      await options.onFrame?.(frame, originalIndex !== undefined && originalIndex >= 0 ? originalIndex : localIndex)
    },
  }
  if (missingTimes)
    fallbackOptions.requestedTimes = missingTimes
  const fallbackFrames = await strategies.extractMedia(fallbackOptions)

  if (!requestedTimes)
    return fallbackFrames
  return requestedTimes
    .map(time => completed.get(frameKey(time)))
    .filter((frame): frame is CoverFrame => frame !== undefined)
}

export function extractVideoFrames(options: ExtractFrameOptions): Promise<CoverFrame[]> {
  return extractVideoFramesWithStrategies(options, DEFAULT_EXTRACTION_STRATEGIES)
}
