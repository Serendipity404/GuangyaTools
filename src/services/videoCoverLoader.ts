import { VideoGuangyaApiError, sourceIdentityFromRecord, type VideoGuangyaApi } from '@/services/videoGuangyaApi'
import {
  VideoFrameError,
  calculateCoverTimes,
  extractVideoFrames,
} from '@/services/videoFrameExtractor'
import { loadHlsMediaPlaylist } from '@/services/hlsSegmentFrameExtractor'
import { createCoverDiagnostics, type CoverDiagnostic } from '@/services/videoCoverDiagnostics'
import { type VideoCoverTaskPriority, type VideoCoverScheduler, videoCoverScheduler } from '@/services/videoCoverScheduler'
import { type VideoCoverCache, videoCoverCache } from '@/cache/videoCoverCache'
import type { CoverFrame, PlaybackSource, VideoFileRecord } from '@/types/guangya'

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

export class VideoCoverLoader {
  private readonly unsupportedCapabilities = new Set<string>()

  constructor(
    private readonly api: VideoCoverApi,
    private readonly scheduler: VideoCoverTaskScheduler = videoCoverScheduler,
    private readonly cache: VideoCoverCacheStore = videoCoverCache,
    private readonly rootSignal?: AbortSignal,
    private readonly deadlineMs = LOAD_DEADLINE_MS,
  ) {}

  load(
    file: VideoFileRecord,
    signal?: AbortSignal,
    onFrame?: VideoCoverFrameListener,
    visibility: VideoCoverVisibilityProvider = () => 'visible',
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

    return this.loadFrames(file, combined.signal, onFrame, visibility, trace, bypassCache).then(frames => {
      trace('load-complete', { frames: frames.length })
      return frames
    }).catch((error: unknown) => {
      trace('load-failed', { reason: deadlineReached ? 'deadline' : combined.signal.aborted ? 'cancelled' : 'error' })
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
    const listIdentity = sourceIdentityFromRecord(file, file.duration)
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
    const candidates = await this.api.getPlaybackCandidates(file, operationSignal)
    trace('detail-end')
    const firstCandidate = candidates[0]!
    const identity = firstCandidate.contentIdentity
    const duration = firstCandidate.duration ?? file.duration
    const expectedTimes = duration ? calculateCoverTimes(duration) : []
    const framesByTime = new Map<number, CoverFrame>()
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
        if (cached.every((frame): frame is CoverFrame => frame !== undefined)) return cached
      }

      const missingTimes = (): number[] | undefined => expectedTimes.length
        ? expectedTimes.filter(time => !framesByTime.has(frameKey(time))) : undefined
      const completeFrames = (): CoverFrame[] => expectedTimes
        .map(time => framesByTime.get(frameKey(time))).filter((frame): frame is CoverFrame => Boolean(frame))
      const extractMissingFrames = async (source: PlaybackSource): Promise<void> => {
        trace('queued', { width: source.resource.width, height: source.resource.height, mode: source.kind })
        const times = missingTimes()
        if (source.kind !== 'hls' && times && times.length > 1) {
          const [firstTime, ...fillTimes] = times
          await this.scheduler.run(
            operationSignal,
            async () => {
              trace('extract-start', { mode: 'first' })
              await extractVideoFrames({
                source,
                durationHint: source.duration ?? duration,
                signal: operationSignal,
                trace,
                requestedTimes: [firstTime!],
                onFrame: publishFrame,
              })
            },
            extractionPriority(visibility, true),
          )
          await this.scheduler.run(
            operationSignal,
            async () => {
              trace('extract-start', { mode: 'fill' })
              await extractVideoFrames({
                source,
                durationHint: source.duration ?? duration,
                signal: operationSignal,
                trace,
                requestedTimes: fillTimes,
                onFrame: publishFrame,
              })
            },
            extractionPriority(visibility, false),
          )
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
              onFrame: publishFrame,
            })
          },
          extractionPriority(visibility, true),
        )
      }

      const remembered = candidates.filter(candidate => !this.unsupportedCapabilities.has(candidate.capabilityKey))
      const ordered = remembered.length ? remembered : candidates
      // Start the top candidate's signed-source fetch before the scheduler slot
      // so its network round trip overlaps the queue. The extraction loop below
      // consumes this same resolved source as its first attempt; on failure it
      // retries through the normal force-refresh path (identical to the old
      // attempt-0 failure -> attempt-1 flow). HLS media playlists are prefetched
      // as well and reused by the in-slot task through the playlist cache.
      const topCandidate = ordered[0]
      trace('source-start')
      const prefetchedSource = topCandidate
        ? this.api.getPlaybackSourceForCandidate(file, topCandidate, operationSignal, false)
            .then((source) => {
              trace('source-end')
              if (source.kind === 'hls')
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
              : await this.api.getPlaybackSourceForCandidate(file, candidate, operationSignal, attempt > 0)
            if (!source) {
              // The prefetch failed before producing a source; retry once through
              // the normal path with a forced re-sign.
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
            if (!isCandidateFailure(error)) throw error
            lastError = error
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
      if (lastError) throw lastError
      const partial = [...framesByTime.values()].sort((a, b) => a.seekTime - b.seekTime)
      if (partial.length) return partial
      throw new VideoFrameError('暂不支持该视频编码或封装格式')
    }
    finally {
      if (writeTimer) clearTimeout(writeTimer)
      flushWrites()
    }
  }
}
