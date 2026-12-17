import { ref } from 'vue'
import { LegacyVideoError } from './softwareVideoDecoder'
import { VideoGuangyaApiError, sourceIdentityFromRecord, type VideoGuangyaApi } from '@/services/videoGuangyaApi'
import {
  type MediaFrameExtractionSession,
  VideoFrameError,
  calculateCoverTimes,
  extractVideoFrames,
} from '@/services/videoFrameExtractor'
import { loadHlsMediaPlaylist } from '@/services/hlsSegmentFrameExtractor'
import { createCoverDiagnostics, type CoverDiagnostic } from '@/services/videoCoverDiagnostics'
import { type VideoCoverTaskPriority, type VideoCoverScheduler, videoCoverScheduler } from '@/services/videoCoverScheduler'
import { type VideoCoverCache, videoCoverCache } from '@/cache/videoCoverCache'
import { thumbnailRoutes } from './videoExtractionStrategy'
import type { CoverFrame, PlaybackSource, ThumbnailMode, VideoFileRecord } from '@/types/guangya'

export type VideoCoverFrameListener = (frame: CoverFrame, index: number, total: number) => void
export type VideoCoverVisibility = 'visible' | 'preload'
export type VideoCoverVisibilityProvider = () => VideoCoverVisibility
export type VideoCoverApi = Pick<VideoGuangyaApi, 'getPlaybackCandidates' | 'getPlaybackSourceForCandidate'>
export type VideoCoverTaskScheduler = Pick<VideoCoverScheduler, 'run'>
export type VideoCoverCacheStore = Pick<VideoCoverCache, 'getMany' | 'setMany'>

const LOAD_DEADLINE_MS = 60_000

export class VideoCoverDeadlineError extends VideoFrameError {
  constructor() {
    super('生成缩略图超过总时限')
    this.name = 'VideoCoverDeadlineError'
  }
}

export function coverFailure(error: unknown): { reason: string, message: string } {
  if (error instanceof LegacyVideoError) {
    const messages: Record<string, string> = {
      direct: '仅 FFmpeg 模式需要视频直链，请切换混合模式',
      range: '服务器不支持分段读取', budget: '已达预览读取上限', component: '浏览器无法加载解码组件',
      format: '无法识别视频格式或编码', decoder: '未能解码关键帧', signature: '播放地址已失效，请重试',
      network: '视频分段下载失败', timeout: '视频解码超时',
    }
    return { reason: error.reason, message: messages[error.reason] ?? '生成缩略图失败' }
  }
  if (error instanceof VideoGuangyaApiError) {
    if (error.code === 'AUTH') return { reason: 'auth', message: '登录已失效，请重新登录' }
    if (error.code === 'NO_RESOURCE' && /不支持/.test(error.message)) return { reason: 'decode', message: '暂不支持该视频编码或封装格式' }
    if (error.code === 'NO_RESOURCE' || error.code === 'NOT_FOUND') return { reason: 'no-resource', message: '暂无视频资源' }
    if (error.code === 'URL') return { reason: 'signature', message: '播放地址失效，请重试' }
  }
  if (error instanceof VideoCoverDeadlineError) return { reason: 'deadline', message: error.message }
  const message = error instanceof Error ? error.message : ''
  if (/超时|timeout/i.test(message)) return { reason: 'timeout', message: '视频加载超时' }
  if (/不支持|解码|编码|封装/.test(message)) return { reason: 'decode', message: '暂不支持该视频编码或封装格式' }
  if (/下载|网络/.test(message) || error instanceof VideoGuangyaApiError) return { reason: 'network', message: '视频下载失败，请重试' }
  return { reason: 'frame', message: '未能读取视频画面' }
}

interface CoverRetry {
  frames: readonly CoverFrame[]
}

function frameKey(seekTime: number): number { return Math.round(seekTime * 1000) }
function isAbortError(error: unknown): boolean { return error instanceof DOMException && error.name === 'AbortError' }
function isCandidateFailure(error: unknown): boolean {
  return error instanceof VideoFrameError
    || (error instanceof VideoGuangyaApiError && ['URL', 'AUTH', 'NETWORK'].includes(error.code))
}
function isDeterministicCapabilityFailure(error: unknown): boolean {
  return error instanceof VideoFrameError && /不支持|无法解码|画面尺寸无效|无法创建.*画布/.test(error.message)
}
function abortError(): DOMException { return new DOMException('操作已取消', 'AbortError') }

function combineSignals(signals: Array<AbortSignal | undefined>): { signal: AbortSignal, cleanup: () => void } {
  const controller = new AbortController()
  const active = signals.filter((signal): signal is AbortSignal => Boolean(signal))
  const listeners = new Map<AbortSignal, () => void>()
  const abortFrom = (signal: AbortSignal) => controller.abort(signal.reason ?? abortError())
  for (const signal of active) {
    if (signal.aborted) { abortFrom(signal); break }
    const listener = () => abortFrom(signal)
    listeners.set(signal, listener)
    signal.addEventListener('abort', listener, { once: true })
  }
  return {
    signal: controller.signal,
    cleanup: () => listeners.forEach((listener, signal) => signal.removeEventListener('abort', listener)),
  }
}

function extractionPriority(
  visibility: VideoCoverVisibilityProvider,
  firstFrame: boolean,
): VideoCoverTaskPriority {
  return () => (visibility() === 'visible' ? 2 : 0) + (firstFrame ? 1 : 0)
}

// Bound idle media buffers separately from the scheduler's active task limit.
const pendingMedia = new Set<MediaFrameExtractionSession>()
const MAX_PENDING_MEDIA = 2
const MEDIA_HANDOFF_MS = 350

export class VideoCoverLoader {
  private readonly playbackPaused = ref(false)

  get paused(): boolean { return this.playbackPaused.value }
  set paused(value: boolean) { this.playbackPaused.value = value }

  private readonly unsupportedCapabilities = new Set<string>()

  constructor(
    private readonly api: VideoCoverApi,
    private readonly scheduler: VideoCoverTaskScheduler = videoCoverScheduler,
    private readonly cache: VideoCoverCacheStore = videoCoverCache,
    private readonly rootSignal?: AbortSignal,
    private readonly deadlineMs = LOAD_DEADLINE_MS,
    readonly mode: ThumbnailMode = 'mixed',
  ) {}

  load(
    file: VideoFileRecord,
    signal?: AbortSignal,
    onFrame?: VideoCoverFrameListener,
    visibility: VideoCoverVisibilityProvider = () => 'visible',
    retry?: CoverRetry,
  ): Promise<CoverFrame[]> {
    const { trace, bypassCache } = createCoverDiagnostics()
    trace('load-start', { mode: bypassCache ? 'cache-bypass' : 'normal' })
    const deadlineController = new AbortController()
    let deadlineReached = false
    const timer = setTimeout(() => {
      if (signal?.aborted || this.rootSignal?.aborted) return
      deadlineReached = true
      deadlineController.abort(new VideoCoverDeadlineError())
    }, this.deadlineMs)
    const combined = combineSignals([this.rootSignal, signal, deadlineController.signal])

    return this.loadFrames(file, combined.signal, onFrame, visibility, trace, bypassCache, retry).then(frames => {
      trace('load-complete', { frames: frames.length })
      return frames
    }).catch((error: unknown) => {
      trace('load-failed', { reason: deadlineReached ? 'deadline' : combined.signal.aborted ? 'cancelled' : coverFailure(error).reason })
      if (deadlineReached) throw new VideoCoverDeadlineError()
      throw error
    }).finally(() => {
      clearTimeout(timer)
      combined.cleanup()
    })
  }

  private async loadFrames(
    file: VideoFileRecord,
    operationSignal: AbortSignal,
    onFrame: VideoCoverFrameListener | undefined,
    visibility: VideoCoverVisibilityProvider,
    trace: CoverDiagnostic,
    bypassCache: boolean,
    retry?: CoverRetry,
  ): Promise<CoverFrame[]> {
    const cache: VideoCoverCacheStore = bypassCache ? {
      getMany: async (_identity, times) => times.map(() => undefined),
      setMany: async () => undefined,
    } : this.cache
    // Cache-first fast path: when the list record already carries the identity
    // fields (gcid/modifiedAt/duration), a fully cached set is served without
    // any get_file_detail round trip. This makes scroll-back and re-mounts of
    // an already generated directory instant.
    const listTimes = file.duration ? calculateCoverTimes(file.duration) : []
    const cacheKey = (key: string) => this.mode === 'mixed' ? key : `${this.mode}:${key}`
    const recordKey = sourceIdentityFromRecord(file, file.duration)
    const listIdentity = recordKey && cacheKey(recordKey)
    let listCached: Array<CoverFrame | undefined> | undefined
    if (listTimes.length && listIdentity) {
      try {
        const cached = await cache.getMany(listIdentity, listTimes, operationSignal)
        if (operationSignal.aborted) throw operationSignal.reason ?? abortError()
        if (cached.every((frame): frame is CoverFrame => frame !== undefined)) {
          trace('cache', { cacheHit: true, frames: cached.length })
          cached.forEach((frame, index) => onFrame?.(frame, index, listTimes.length))
          return cached as CoverFrame[]
        }
        listCached = cached
      }
      catch (error) {
        if (operationSignal.aborted) throw operationSignal.reason ?? abortError()
        // A failed speculative cache read falls through to the network path.
      }
    }

    trace('detail-start')
    const candidates = await this.api.getPlaybackCandidates(file, operationSignal, this.mode !== 'mixed')
    trace('detail-end')
    const firstCandidate = candidates[0]!
    const identity = cacheKey(firstCandidate.contentIdentity)
    const duration = firstCandidate.duration ?? file.duration
    const expectedTimes = duration ? calculateCoverTimes(duration) : []
    const framesByTime = new Map<number, CoverFrame>()
    for (const frame of retry?.frames ?? []) {
      const slot = expectedTimes.findIndex(time => frameKey(time) === frameKey(frame.seekTime))
      if (slot < 0) continue
      framesByTime.set(frameKey(frame.seekTime), frame)
      onFrame?.(frame, slot, expectedTimes.length)
    }
    const pendingWrites: CoverFrame[] = []
    let writeTimer: ReturnType<typeof setTimeout> | undefined
    const flushWrites = (): void => {
      if (writeTimer) clearTimeout(writeTimer)
      writeTimer = undefined
      if (operationSignal.aborted || !pendingWrites.length) { pendingWrites.length = 0; return }
      const batch = pendingWrites.splice(0)
      void cache.setMany(identity, batch, operationSignal).catch(() => undefined)
    }
    const queueWrite = (frame: CoverFrame): void => {
      pendingWrites.push(frame)
      if (!writeTimer) writeTimer = setTimeout(flushWrites, 25)
    }
    const frameIndex = (frame: CoverFrame): number => {
      if (!expectedTimes.length) return framesByTime.size - 1
      const index = expectedTimes.findIndex(time => frameKey(time) === frameKey(frame.seekTime))
      return index >= 0 ? index : framesByTime.size - 1
    }
    const publishFrame = async (frame: CoverFrame): Promise<void> => {
      if (operationSignal.aborted) throw operationSignal.reason ?? abortError()
      framesByTime.set(frameKey(frame.seekTime), frame)
      trace('frame', { frames: framesByTime.size, width: frame.width, height: frame.height })
      onFrame?.(frame, frameIndex(frame), expectedTimes.length || 5)
      queueWrite(frame)
    }

    try {
      if (expectedTimes.length) {
        // Reuse the rows already read under the list identity when it matches
        // the canonical identity, avoiding a second IndexedDB read.
        const cached = identity === listIdentity && listCached
          ? listCached
          : await (async () => {
              try { return await cache.getMany(identity, expectedTimes, operationSignal) }
              catch { return expectedTimes.map(() => undefined) }
            })()
        if (operationSignal.aborted) throw operationSignal.reason ?? abortError()
        cached.forEach((frame, index) => {
          if (!frame) return
          framesByTime.set(frameKey(frame.seekTime), frame)
          onFrame?.(frame, index, expectedTimes.length)
        })
        trace('cache', { cacheHit: cached.every(Boolean), frames: cached.filter(Boolean).length })
        if (framesByTime.size === expectedTimes.length) return expectedTimes.map(time => framesByTime.get(frameKey(time))!)
      }

      const missingTimes = (): number[] | undefined => expectedTimes.length
        ? expectedTimes.filter(time => !framesByTime.has(frameKey(time))) : undefined
      const completeFrames = (): CoverFrame[] => expectedTimes
        .map(time => framesByTime.get(frameKey(time))).filter((frame): frame is CoverFrame => Boolean(frame))
      const rangeBudget = { requests: 0, reserved: 0 }
      const extractRoute = async (source: PlaybackSource): Promise<void> => {
        trace('queued', { width: source.resource.width, height: source.resource.height, mode: source.kind })
        const times = missingTimes()
        if (!source.extraction && source.kind !== 'hls' && times && times.length > 1) {
          const [firstTime, ...fillTimes] = times
          let held: MediaFrameExtractionSession | undefined
          let expiry: ReturnType<typeof setTimeout> | undefined
          const release = () => {
            clearTimeout(expiry)
            if (!held) return
            pendingMedia.delete(held)
            held.close()
            held = undefined
          }
          const options = { source, durationHint: source.duration ?? duration, signal: operationSignal, trace, onFrame: publishFrame }
          try {
            await this.scheduler.run(operationSignal, async () => {
              trace('extract-start', { mode: 'first' })
              await extractVideoFrames({
                ...options,
                requestedTimes: [firstTime!],
                retainSession(session) {
                  if (pendingMedia.size >= MAX_PENDING_MEDIA || operationSignal.aborted) return false
                  held = session
                  pendingMedia.add(session)
                  expiry = setTimeout(release, MEDIA_HANDOFF_MS)
                  return true
                },
              })
            }, extractionPriority(visibility, true))
            await this.scheduler.run(operationSignal, async () => {
              trace('extract-start', { mode: 'fill' })
              if (held) {
                clearTimeout(expiry)
                pendingMedia.delete(held)
                await held.extractTimes(fillTimes, publishFrame)
              }
              else {
                await extractVideoFrames({ ...options, requestedTimes: fillTimes })
              }
            }, extractionPriority(visibility, false))
          }
          finally { release() }
          return
        }
        await this.scheduler.run(
          operationSignal,
          async () => {
            trace('extract-start', { mode: 'batch' })
            await extractVideoFrames({
              source,
              durationHint: source.duration ?? duration,
              signal: operationSignal,
              trace,
              ...(times ? { requestedTimes: times } : {}),
              ...(source.extraction ? { rangeBudget, usedPositions: [...framesByTime.values()].flatMap(f => f.packetPosition === undefined ? [] : [f.packetPosition]) } : {}),
              onFrame: publishFrame,
            })
          },
          extractionPriority(visibility, true),
        )
      }

      const extractMissingFrames = async (source: PlaybackSource) => {
        const routes = thumbnailRoutes(source, this.mode)
        if (!routes.length) throw new LegacyVideoError('direct')
        for (const [index, route] of routes.entries()) {
          operationSignal.throwIfAborted()
          try {
            await extractRoute(route)
          } catch (error) {
            if (isAbortError(error) || operationSignal.aborted || index === routes.length - 1
              || error instanceof LegacyVideoError && error.reason === 'signature') throw error
          }
          if (expectedTimes.length ? !missingTimes()?.length : framesByTime.size) return
        }
      }

      const remembered = candidates.filter(candidate => !this.unsupportedCapabilities.has(candidate.capabilityKey))
      let ordered = retry || !remembered.length ? [...candidates] : [...remembered, ...candidates.filter(candidate => this.unsupportedCapabilities.has(candidate.capabilityKey))]
      if (this.mode === 'ffmpeg-only') {
        ordered = ordered.filter(c => c.kind !== 'hls')
        if (!ordered.length) throw new LegacyVideoError('direct')
      } else if (this.mode === 'ffmpeg-first') {
        ordered.sort((a, b) => Number(a.kind === 'hls') - Number(b.kind === 'hls'))
      }
      // Start the top candidate's signed-source fetch before the scheduler slot
      // so its network round trip overlaps the queue. The extraction loop below
      // consumes this same resolved source as its first attempt; on failure it
      // retries through the normal force-refresh path (identical to the old
      // attempt-0 failure -> attempt-1 flow). HLS media playlists are prefetched
      // as well and reused by the in-slot task through the playlist cache.
      const topCandidate = ordered[0]
      trace('source-start')
      const prefetchedSource = topCandidate
        ? this.api.getPlaybackSourceForCandidate(file, topCandidate, operationSignal, Boolean(retry))
            .then((source) => {
              trace('source-end')
              if (source.kind === 'hls' && this.mode !== 'ffmpeg-only')
                void loadHlsMediaPlaylist(source.url, operationSignal).catch(() => undefined)
              return source
            })
            .catch(() => undefined)
        : undefined
      let lastError: unknown
      for (const [candidateIndex, candidate] of ordered.entries()) {
        let succeeded = false
        for (let attempt = 0; attempt < 2; attempt += 1) {
          try {
            const source = prefetchedSource && candidateIndex === 0 && attempt === 0
              ? await prefetchedSource
              : await this.api.getPlaybackSourceForCandidate(file, candidate, operationSignal, Boolean(retry) || attempt > 0)
            if (!source) {
              // The prefetch failed before producing a source; retry once through
              // the normal path with a forced re-sign.
              attempt = 1
              const retried = await this.api.getPlaybackSourceForCandidate(file, candidate, operationSignal, true)
              await extractMissingFrames(retried)
            }
            else {
              await extractMissingFrames(source)
            }
            succeeded = true
            break
          }
          catch (error) {
            if (isAbortError(error) || operationSignal.aborted) throw error
            if (attempt === 0 && error instanceof LegacyVideoError && error.reason === 'signature') continue
            if (!isCandidateFailure(error) && !(this.mode !== 'mixed' && error instanceof LegacyVideoError)) throw error
            lastError = error
            trace('candidate-failed', { mode: candidate.kind, reason: coverFailure(error).reason })
            if (attempt === 0 && error instanceof VideoGuangyaApiError && ['URL', 'AUTH', 'NETWORK'].includes(error.code)) continue
            if (isDeterministicCapabilityFailure(error)) this.unsupportedCapabilities.add(candidate.capabilityKey)
            break
          }
        }
        if (!expectedTimes.length && succeeded && framesByTime.size)
          return [...framesByTime.values()].sort((a, b) => a.seekTime - b.seekTime)
        const complete = completeFrames()
        if (expectedTimes.length && complete.length === expectedTimes.length) return complete
      }
      const partial = [...framesByTime.values()].sort((a, b) => a.seekTime - b.seekTime)
      // The frame listener already received each frame with its original slot.
      if (partial.length) return partial
      if (lastError) throw lastError
      throw new VideoFrameError('暂不支持该视频编码或封装格式')
    }
    finally {
      if (writeTimer) clearTimeout(writeTimer)
      flushWrites()
    }
  }
}
