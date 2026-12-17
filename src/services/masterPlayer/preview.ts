import type { CoverFrame, PlaybackCandidate, PlaybackSource, VideoFileRecord } from '../../types/guangya'
import { VideoRangeReader } from '../videoRangeReader'
import type { HlsPreviewSession } from '../hlsSegmentFrameExtractor'
import { accountCovers } from '../../cache/videoCoverCache'
import { calculateCoverTimes, extractVideoFrames, type MediaFrameExtractionSession } from '../videoFrameExtractor'
import type { VideoGuangyaApi } from '../videoGuangyaApi'

export class PreviewCache {
  private items = new Map<number, CoverFrame>()
  private bytes = 0
  put(frame: CoverFrame) {
    const key = frame.seekTime
    this.bytes -= this.items.get(key)?.blob.size ?? 0
    this.items.delete(key)
    this.items.set(key, frame)
    this.bytes += frame.blob.size
    while (this.items.size > 48 || this.bytes > 8 * 1024 ** 2) {
      const oldest = this.items.values().next().value!
      this.bytes -= oldest.blob.size
      this.items.delete(oldest.seekTime)
    }
  }
  near(time: number, distance: number) {
    let best: CoverFrame | undefined
    for (const frame of this.items.values()) {
      const delta = Math.abs((frame.sampledAt ?? frame.seekTime) - time)
      if (delta <= distance) {
        best = frame
        distance = delta
      }
    }
    if (best) this.put(best)
    return best
  }
  get(time: number) {
    const hit = this.items.get(time)
    if (hit) this.put(hit)
    return hit
  }
}

type Api = Pick<VideoGuangyaApi, 'getPlaybackCandidates' | 'getPlaybackSourceForCandidate'>
export function createPreview(
  api: Api,
  file: VideoFileRecord,
  current: PlaybackCandidate,
  duration: number,
  listAccount: string | undefined,
  show: (frame?: CoverFrame) => void,
) {
  const cache = new PreviewCache()
  let loaded = false
  let pending: AbortController | undefined
  let timer: ReturnType<typeof setTimeout>
  let session: MediaFrameExtractionSession | undefined
  let reader: VideoRangeReader | undefined
  let budget = { requests: 0, reserved: 0 }
  let signed: PlaybackSource | undefined
  let hlsPreview: HlsPreviewSession = {}
  let running = false
  let started = 0
  let activeTime = 0
  let nextStart = 0
  let lastAbort = -Infinity
  let retryAfter = 0
  let target: number | undefined
  let candidate: PlaybackCandidate | undefined
  const nearby = (time: number) => cache.near(time, 0.125)
  function release() {
    pending?.abort()
    pending = undefined
    session?.close()
    session = undefined
    signed = undefined
    reader?.close()
    reader = undefined
    hlsPreview = {}
    nextStart = 0
  }
  function cancel() {
    clearTimeout(timer)
    release()
    budget = { requests: 0, reserved: 0 }
    target = undefined
    show()
  }
  async function capture(time: number, job: AbortController) {
    const { signal } = job
    if (signal.aborted) return
    const limit = setTimeout(() => {
      retryAfter = Date.now() + 4000
      release()
    }, 8000)
    try {
      if (!candidate) {
        try {
          const candidates = await api.getPlaybackCandidates(file, signal)
          candidate = candidates.find(
            (c) => !c.duration || Math.abs(duration - c.duration) <= Math.max(2, duration * 0.01),
          )
        } catch (error) {
          if (!/\.(mkv|webm|mov)$/i.test(file.fileName) || (error as { code?: string }).code !== 'NO_RESOURCE')
            throw error
          candidate = current
        }
      }
      signal.throwIfAborted()
      if (!candidate) throw Error('duration')
      let frames: CoverFrame[]
      if (session) {
        frames = await session.extractTimes([time])
      } else {
        const source = signed ?? await api.getPlaybackSourceForCandidate(file, candidate, signal)
        signal.throwIfAborted()
        signed = source
        if (source.extraction) reader ??= new VideoRangeReader(source.url, signal, budget)
        frames = await extractVideoFrames({
          previewReader: reader,
          hlsPreview,
          source,
          durationHint: duration,
          requestedTimes: [time],
          signal,
          timeoutMs: 7000,
          retainSession(media) {
            if (signal.aborted) return false
            session = media
            return true
          },
        })
      }
      signal.throwIfAborted()
      const frame = frames[0]
      if (!frame?.blob.size) throw Error('empty')
      cache.put(frame)
      const tolerance = frame.keyframeOnly ? 0.5 : 0.125
      if (target !== undefined && Math.abs(time - target) <= tolerance) show(frame)
    } catch {
      if (!signal.aborted) {
        retryAfter = Date.now() + 4000
        release()
      }
    } finally {
      clearTimeout(limit)
    }
  }
  const list = new AbortController()
  // Only the latest pointer position waits behind the in-flight seek.
  function pump() {
    if (running || target === undefined || Date.now() < retryAfter || nearby(target)) return
    const delay = nextStart - Date.now()
    if (delay > 0) {
      clearTimeout(timer)
      timer = setTimeout(pump, delay)
      return
    }
    running = true
    started = Date.now()
    activeTime = target
    const job = pending ??= new AbortController()
    void capture(activeTime, job).finally(() => {
      running = false
      if (!job.signal.aborted) {
        const elapsed = Date.now() - started
        const far = Math.abs((target ?? activeTime) - activeTime) > 2
        nextStart = started + Math.min(150, (far ? 55 : 32) + elapsed * 0.5)
      }
      if (job.signal.aborted || target !== activeTime) pump()
    })
  }
  function request(seconds: number, blocked: boolean) {
    const time = Math.min(Math.max(0, duration - 0.05), Math.max(0, seconds))
    if (blocked) {
      cancel()
      show(nearby(time))
      return
    }
    if (list.signal.aborted) return
    if (running && Math.abs(activeTime - time) > Math.max(5, duration * 0.05)
      && Date.now() - started >= 180 && Date.now() - lastAbort > 800) {
      lastAbort = Date.now()
      release()
    }
    target = time
    show(nearby(time))
    if (
      !loaded &&
      listAccount &&
      current.contentIdentity &&
      (!current.duration || Math.abs(duration - current.duration) < 2)
    ) {
      loaded = true
      void accountCovers(listAccount)
        .getMany(current.contentIdentity, calculateCoverTimes(current.duration ?? duration), list.signal)
        .then((rows) => {
          if (list.signal.aborted) return
          for (const frame of rows) {
            if (!frame || (current.kind === 'hls' && frame.sampledAt === undefined)) continue
            if (!cache.get(frame.seekTime)) cache.put(frame)
          }
          if (target !== undefined) {
            const hit = nearby(target)
            if (hit) show(hit)
          }
        })
        .catch(() => {})
    }
    void Promise.resolve().then(pump)
  }
  return {
    request,
    cancel,
    dispose() {
      list.abort()
      cancel()
    },
  }
}
