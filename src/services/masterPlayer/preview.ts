import type { CoverFrame, PlaybackCandidate, PlaybackSource, VideoFileRecord } from '../../types/guangya'
import { openMkvPreview } from './mkvPreview'
import { RangeReadError, VideoRangeReader } from '../videoRangeReader'
import { extractHlsSegmentFrames, type HlsPreviewSession } from '../hlsSegmentFrameExtractor'
import type { PreviewMode } from '../videoPlaybackSettings'
import { accountCovers, timelineCache } from '../../cache/videoCoverCache'
import { calculateCoverTimes, extractVideoFrames, type MediaFrameExtractionSession } from '../videoFrameExtractor'
import type { VideoGuangyaApi } from '../videoGuangyaApi'

export function matchesPointer(frame: CoverFrame, time: number) {
  return frame.seekTime === time && !frame.keyframeOnly && frame.packetPosition === undefined &&
    Math.abs((frame.sampledAt ?? frame.seekTime) - time) <= 0.125
}

export class PreviewCache {
  constructor(private readonly maxFrames = 48, private readonly maxBytes = 8 * 1024 ** 2) {}
  private items = new Map<number, CoverFrame>()
  private bytes = 0
  put(frame: CoverFrame) {
    const key = frame.seekTime
    this.bytes -= this.items.get(key)?.blob.size ?? 0
    this.items.delete(key)
    this.items.set(key, frame)
    this.bytes += frame.blob.size
    while (this.items.size > this.maxFrames || this.bytes > this.maxBytes) {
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
  account?: string,
) {
  const cache = new PreviewCache(320, 16 * 1024 ** 2)
  const identity = account && current.contentIdentity && (file.gcid || file.modifiedAt || current.resource.gcid) && globalThis.crypto?.subtle
    ? JSON.stringify(['timeline-v1', account, current.contentIdentity, duration]) : undefined
  const interval = Math.max(1, Math.min(10, Math.ceil(duration / 600)))
  const slot = (time: number) => Math.round(time / interval) * interval
  let pixel = 0
  let moved = 0
  let velocity = 0
  const flights = new Map<number, AbortController>()
  let nextSweep = 0
  let latency = 165
  function stopSweep() {
    for (const job of flights.values()) job.abort()
    flights.clear()
    nextSweep = 0
  }
  const exact = (time: number) => {
    const frame = cache.get(time)
    return frame && matchesPointer(frame, time) ? frame : undefined
  }
  const approximate = (time: number) => mode === 'fast' ? exact(time) : cache.near(time, Math.max(interval / 2,
    Date.now() - moved < 500 ? Math.min(180, pixel * 32) : Math.min(12, pixel * 2)))
  let lastSlot: number | undefined
  let direction = 1
  let focus: number | undefined
  function prioritize(time: number) {
    if (mode === 'save' || !canIndex(candidate ?? current)) return
    const stride = Math.max(interval, slot(pixel * 4))
    const points = new Set<number>()
    for (let n = 1; n <= 32; n++) {
      for (const sign of [-direction, direction]) {
        const point = slot(time + n * stride * sign)
        if (point >= 0 && point < duration && !cache.near(point, stride * 0.48)) points.add(point)
      }
    }
    queue = [...new Set([...points, ...queue])].slice(0, 512)
  }
  let settleUntil = 0
  function restore(time: number) {
    const key = slot(time)
    if (!identity || (lastSlot !== undefined && Math.abs(lastSlot - key) < (pixel > 1 ? 6 : 1) * interval)) return
    lastSlot = key
    const direction = Math.sign(velocity) || 1
    const count = pixel > 1 ? 12 : 1
    const keys = Array.from({ length: count }, (_, i) => key + direction * i * interval)
    void timelineCache.getMany(identity, keys, list.signal).then(rows => {
      if (list.signal.aborted) return
      for (const frame of rows) {
        if (frame) cache.put({ ...frame, seekTime: frame.sampledAt ?? frame.seekTime })
      }
      if (target !== undefined) {
        const hit = approximate(target)
        if (hit) show(hit)
      }
    }).catch(() => {})
  }
  let loaded = false
  let pending: AbortController | undefined
  let timer: ReturnType<typeof setTimeout>
  let session: MediaFrameExtractionSession | undefined
  let reader: VideoRangeReader | undefined
  const budget = { requests: 0, reserved: 0 }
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
  let indexed: Awaited<ReturnType<typeof openMkvPreview>> | undefined
  let validUntil = 0
  let unsupported = false
  let missed: number | undefined
  const indexBytes = 65536 + 1024 ** 2
  function canIndex(c: PlaybackCandidate) {
    return !unsupported && c.kind === 'mp4' && /\.mkv$/i.test(file.fileName) && current.fileSize &&
      current.resource.gcid === c.resource.gcid && typeof VideoDecoder !== 'undefined' && typeof OffscreenCanvas !== 'undefined'
  }
  async function index(source: PlaybackSource, signal: AbortSignal) {
    if (!indexed) {
      const read = await openMkvPreview(source.url, current.fileSize!, signal)
      signal.throwIfAborted()
      indexed = read
      validUntil = Date.now() + 110000
    }
    return indexed
  }
  const nearby = (time: number) => {
    if (mode === 'fast') return exact(time)
    const hit = cache.near(time, 0.125)
    if (hit) return hit
    const key = cache.near(time, Math.min(12, pixel * 1.5))
    return key?.keyframeOnly ? key : undefined
  }
  function release() {
    stopSweep()
    pending?.abort()
    pending = undefined
    session?.close()
    session = undefined
    signed = undefined
    indexed = undefined
    reader?.close()
    reader = undefined
    hlsPreview = {}
    nextStart = 0
  }
  let mode: PreviewMode = 'save'
  let background = false
  let warmTimer: ReturnType<typeof setTimeout>
  let idleTimer: ReturnType<typeof setTimeout>
  let queue: number[] = []
  let samples = 0
  let spent = 0
  let stopped = false
  const segments = new Set<number>()
  const list = new AbortController()
  function schedule(delay = 550) {
    clearTimeout(warmTimer)
    if (mode !== 'smart' || stopped || list.signal.aborted || !queue.length || target !== undefined || session) return
    warmTimer = setTimeout(warm, delay)
  }
  function prepare(next: PreviewMode, position: number, width: number) {
    if (mode !== next) stopSweep()
    if (background || (running && mode !== next)) release()
    paused = false
    pixel = duration / Math.max(1, width)
    mode = next
    queue = []
    if (mode !== 'smart') { clearTimeout(warmTimer); return }
    const add = (time: number) => {
      const point = slot(time)
      if (point < duration && point >= 0 && !queue.includes(point)) queue.push(point)
    }
    const stride = Math.max(interval, duration / Math.max(1, width / 6))
    add(position)
    add(position + stride)
    add(position - stride)
    for (let n = 1; n <= 256 && n <= duration / stride; n *= 2)
      for (let i = 0; i < n; i++) add(duration * (i + 0.5) / n)
    if (focus !== undefined) prioritize(focus)
    schedule(900)
  }
  async function warm() {
    if (mode !== 'smart') return
    const mkv = canIndex(candidate ?? current) && current.fileSize! > 3 * indexBytes
    const remaining = (mkv ? 40 : 16) * 1024 ** 2 - spent
    const sampleLimit = mkv ? 96 : 12
    if (running || target !== undefined || list.signal.aborted || stopped
      || samples >= sampleLimit || remaining <= 0) return
    const time = queue.shift()
    if (time === undefined) return
    if (cache.near(time, interval / 2)) return schedule(30)
    running = background = true
    const job = pending ??= new AbortController()
    const cap = { remaining, segments }
    const limit = setTimeout(() => { stopped = true; release() }, 8000)
    try {
      if (identity) {
        const [hit] = await timelineCache.getMany(identity, [time], job.signal).catch(() => [])
        job.signal.throwIfAborted()
        if (hit) {
          cache.put({ ...hit, seekTime: hit.sampledAt ?? time })
          return
        }
      }
      await select(job.signal)
      job.signal.throwIfAborted()
      if (candidate && canIndex(candidate)) {
        if (!mkv) { queue = []; return }
        if (!indexed && remaining >= indexBytes) {
          const source = signed ?? await api.getPlaybackSourceForCandidate(file, candidate, job.signal)
          job.signal.throwIfAborted()
          signed = source
          cap.remaining -= indexBytes
          try { await index(source, job.signal) }
          catch (error) { if (!job.signal.aborted && !(error instanceof RangeReadError || error instanceof TypeError)) unsupported = true }
        }
        if (!indexed || job.signal.aborted) { queue = []; return }
        // Never prefetch an entire short file, even when every cue is tiny.
        const available = Math.min(cap.remaining, current.fileSize! / 3 - spent - (remaining - cap.remaining))
        const lanes = Math.min(2, sampleLimit - samples, Math.floor(available / 2 ** 21))
        if (lanes < 1) { queue = []; return }
        const times = [time]
        while (queue.length && times.length < lanes) {
          const next = queue.shift()!
          if (!cache.near(next, interval / 2)) times.push(next)
        }
        const read = indexed
        const hits = identity && times.length > 1
          ? await timelineCache.getMany(identity, times.slice(1), job.signal).catch(() => []) : []
        job.signal.throwIfAborted()
        await Promise.allSettled(times.map(async (point, i) => {
          const hit = hits[i - 1]
          if (hit) { cache.put({ ...hit, seekTime: hit.sampledAt ?? point }); return }
          const usage = { requests: 0, reserved: 0 }
          samples++
          try {
            const frame = await read(point, job.signal, usage)
            job.signal.throwIfAborted()
            remember(frame, point)
          } finally { cap.remaining -= usage.reserved }
        }))
        return
      }
      if (candidate?.kind !== 'hls' || candidate.extraction || session) {
        stopped = true
        return
      }
      if (mkv) return // Recalculate HLS limits after selecting a different rendition.
      const source = signed ?? await api.getPlaybackSourceForCandidate(file, candidate, job.signal)
      job.signal.throwIfAborted()
      signed = source
      samples++
      clearTimeout(idleTimer)
      // Never fall through to unmetered media-element loading in the background.
      hlsPreview.budget = cap
      const [frame] = await extractHlsSegmentFrames({ source, hlsPreview, requestedTimes: [time], durationHint: duration, signal: job.signal })
      job.signal.throwIfAborted()
      if (frame?.blob.size) remember(frame, time)
    } catch {
      if (!job.signal.aborted) { stopped = true; release() }
    } finally {
      clearTimeout(limit)
      spent += remaining - cap.remaining
      delete hlsPreview.budget
      running = background = false
      if (target !== undefined) pump()
      else {
        idle()
        schedule(indexed ? 220 : 850)
      }
    }
  }
  function idle() {
    clearTimeout(idleTimer)
    if (!list.signal.aborted) idleTimer = setTimeout(() => { if (!running && target === undefined) release() }, indexed ? 60000 : 5000)
  }
  function cancel() {
    clearTimeout(timer)
    if (reader || (running && !background)) release()
    else idle()
    budget.requests = budget.reserved = 0
    if (target !== undefined && indexed && mode === 'smart') {
      focus = target
      prioritize(target)
    } else if (target !== undefined && mode === 'smart' && !stopped && samples < 12) {
      const next = slot(target) + interval
      if (next < duration && !queue.includes(next)) queue.unshift(next)
    }
    target = undefined
    stopSweep()
    velocity = 0
    show()
    schedule()
  }
  let paused = false
  function pause(selected = mode) {
    paused = true
    mode = selected === 'fast' ? 'fast' : 'save'
    clearTimeout(timer)
    clearTimeout(warmTimer)
    clearTimeout(idleTimer)
    // Parsed cues own no network or decoder resources. Reuse them across short stalls.
    const saved = indexed
    release()
    if (!list.signal.aborted && saved && Date.now() < validUntil) {
      indexed = saved
      idle()
    }
    if (list.signal.aborted) { target = undefined; show() }
  }
  function remember(frame: CoverFrame, time: number) {
    cache.put(frame)
    if (mode === 'fast' && target !== undefined && target !== time) return
    if (identity && frame.blob.size <= 128 * 1024) {
      const entry = { ...frame, seekTime: slot(time), sampledAt: frame.sampledAt ?? frame.seekTime }
      void timelineCache.setMany(identity, [entry], list.signal).catch(() => {})
    }
  }
  async function select(signal: AbortSignal) {
    if (candidate) return
    try {
      const candidates = await api.getPlaybackCandidates(file, signal)
      signal.throwIfAborted()
      const matched = candidates.filter(c => !c.duration || Math.abs(duration - c.duration) <= Math.max(2, duration * 0.01))
      const hls = matched.filter(c => c.kind === 'hls')
      candidate = hls.sort((a, b) => (a.resource.bitRate || Infinity) - (b.resource.bitRate || Infinity))[0] ?? matched[0]
    } catch (error) {
      if (!/\.(mkv|webm|mov)$/i.test(file.fileName) || (error as { code?: string }).code !== 'NO_RESOURCE') throw error
      candidate = current
    }
  }
  async function capture(time: number, job: AbortController) {
    const { signal } = job
    if (signal.aborted) return
    const limit = setTimeout(() => {
      retryAfter = Date.now() + 4000
      release()
    }, 8000)
    try {
      await select(signal)
      signal.throwIfAborted()
      if (!candidate) throw Error('duration')
      const preparing = mode !== 'save' && canIndex(candidate) && !indexed
      if (!preparing && nearby(time)) return
      let frames: CoverFrame[]
      if (session && !(indexed && missed !== time)) {
        frames = await session.extractTimes([time])
      } else {
        const source = signed ?? await api.getPlaybackSourceForCandidate(file, candidate, signal)
        signal.throwIfAborted()
        signed = source
        if (!preparing && nearby(time)) return
        if (canIndex(candidate) && missed !== time) {
          try {
            const read = await index(source, signal)
            if (nearby(time) || (target !== undefined && Math.abs(time - target) > pixel * 48)) return
            if (mode === 'fast' && target !== time) return
            const frame = mode === 'fast'
              ? await read(time, signal, budget, true, reader ??= new VideoRangeReader(source.url, signal, budget))
              : await read(time, signal, budget)
            signal.throwIfAborted()
            remember(frame, time)
            if (target !== undefined) {
              const hit = approximate(target)
              if (hit) show(hit)
              else if (mode !== 'fast' && target === time) show(frame)
            }
            return
          } catch (error) {
            signal.throwIfAborted()
            if (error instanceof RangeReadError && error.reason === 'budget') return
            if (!indexed && !(error instanceof RangeReadError || error instanceof TypeError)) unsupported = true
            else missed = time
          }
        }
        if (source.extraction && mode !== 'fast') reader ??= new VideoRangeReader(source.url, signal, budget)
        const media = { ...source }
        if (mode === 'fast') delete media.extraction
        frames = await extractVideoFrames({
          previewReader: reader,
          hlsPreview,
          source: media,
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
      remember(frame, time)
      const tolerance = frame.keyframeOnly ? 0.5 : 0.125
      if (target !== undefined) {
        const hit = approximate(target)
        if (hit) show(hit)
        else if (mode !== 'fast' && Math.abs(target - time) <= tolerance) show(frame)
      }
    } catch {
      if (!signal.aborted) {
        retryAfter = Date.now() + 4000
        release()
      }
    } finally {
      clearTimeout(limit)
    }
  }
  // Each indexed read is independent. The media-element path below remains serial.
  function sweep(time: number, read: NonNullable<typeof indexed>) {
    const now = Date.now()
    const moving = velocity && now - moved < 95
    const distance = Math.min(155, pixel * 28)
    const lead = moving ? Math.max(-distance, Math.min(distance, velocity * latency)) : 0
    const point = Math.max(0, Math.min(duration - 0.05, time + lead))
    clearTimeout(timer)
    if (moving) timer = setTimeout(pump, 100)
    const spacing = moving ? Math.max(1, Math.min(pixel * 3, Math.abs(velocity) * 45)) : 0.125
    if (moving && now < nextSweep || nearby(point) || cache.near(point, spacing)) return
    for (const pendingTime of flights.keys()) if (Math.abs(pendingTime - point) <= spacing) return
    if (flights.size >= 3 || budget.requests >= 32 || budget.reserved >= 16 * 1024 ** 2) return
    const job = new AbortController()
    flights.set(point, job)
    // With a hot cache avoid spending the remaining range budget on points already covered.
    nextSweep = now + 50
    const limit = setTimeout(() => job.abort(), 4000)
    void read(point, job.signal, budget).then(frame => {
      if (job.signal.aborted) return
      latency = Math.min(350, latency * 0.75 + (Date.now() - now) * 0.25)
      remember(frame, point)
      if (target !== undefined) {
        const hit = approximate(target)
        if (hit) show(hit)
        else if (target === point) show(frame)
      }
    }).catch(error => {
      if (job.signal.aborted || error instanceof RangeReadError && error.reason === 'budget') return
      if (target === point) {
        missed = point
        pump()
      }
    }).finally(() => {
      clearTimeout(limit)
      if (flights.get(point) !== job) return
      flights.delete(point)
      if (target !== undefined && target !== point && !paused && Date.now() - moved >= 95 && !nearby(target)) pump()
    })
  }
  function pump() {
    if (paused || running || target === undefined || Date.now() < retryAfter) return
    if (mode === 'fast' && exact(target)) return
    if (indexed && mode === 'smart' && missed !== target) return sweep(target, indexed)
    if (nearby(target) && (mode === 'save' || indexed || !canIndex(candidate ?? current))) return
    const delay = Math.max(nextStart, settleUntil) - Date.now()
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
      if (pending && pending !== job) return
      running = false
      if (!job.signal.aborted) {
        const elapsed = Date.now() - started
        const far = Math.abs((target ?? activeTime) - activeTime) > 2
        nextStart = mode === 'fast' ? 0 : started + (mode !== 'save' && far ? 56 : Math.min(150, (far ? 55 : 32) + elapsed * 0.5))
      }
      if (job.signal.aborted || target !== activeTime) pump()
    })
  }
  function request(seconds: number, blocked: boolean) {
    const time = Math.min(Math.max(0, duration - 0.05), Math.max(0, seconds))
    if (list.signal.aborted) return
    if (blocked && !paused) pause()
    paused = blocked
    clearTimeout(warmTimer)
    clearTimeout(idleTimer)
    if (indexed && !running && Date.now() >= validUntil) release()
    if (background && indexed) {
      const saved = indexed
      release()
      indexed = saved
    } else if (background && !(candidate && canIndex(candidate))) release()
    else if (running && !indexed && !canIndex(candidate ?? current) && Math.abs(activeTime - time) > Math.max(5, duration * 0.05)
      && Date.now() - started >= 180 && Date.now() - lastAbort > 800) {
      lastAbort = Date.now()
      release()
    }
    const elapsed = Date.now() - moved
    const delta = time - (target ?? time)
    const jump = Math.abs(delta) > Math.max(60, pixel * 32)
    if (jump || delta * velocity < 0) stopSweep()
    velocity = elapsed > 0 && elapsed < 120 && Math.abs(delta) <= pixel * 12 ? delta / elapsed : 0
    if (jump) velocity = 0
    if (velocity) direction = Math.sign(velocity)
    moved = Date.now()
    if (missed !== time) missed = undefined
    if (mode === 'fast') {
      if (target !== time) retryAfter = 0
      clearTimeout(timer)
      if (running && indexed && activeTime !== time) {
        const saved = indexed
        release()
        running = false
        indexed = saved
      }
      if (target !== time) {
        missed = undefined
        // Coalesce rapid MKV moves before charging another block to this hover.
        const rapid = target !== undefined && elapsed < 65
        settleUntil = canIndex(candidate ?? current) && (rapid || budget.requests >= 16) ? Date.now() + 65 : 0
        moved = Date.now()
      }
      target = time
      show(exact(time))
      if (!blocked) void Promise.resolve().then(pump)
      return
    }
    target = time
    const hit = jump ? nearby(time) : approximate(time)
    show(hit)
    settleUntil = !indexed && hit && !nearby(time) && (!velocity || mode === 'save') ? Date.now() + 45 : 0
    if (!hit || !nearby(time)) restore(time)
    if (blocked) return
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
            const hit = approximate(target)
            if (hit) show(hit)
          }
        })
        .catch(() => {})
    }
    void Promise.resolve().then(pump)
  }
  return {
    prepare,
    pause,
    request,
    cancel,
    dispose() {
      list.abort()
      pause()
    },
  }
}
