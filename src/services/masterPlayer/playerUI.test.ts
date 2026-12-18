import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { __resetMonkeyStorage } from '../../test/monkeyStub'
import MasterTimeline from '../../components/MasterTimeline.vue'
import MasterSubtitleSettings from '../../components/MasterSubtitleSettings.vue'
import { defaults, normalizeStyle, subtitlePreferences } from './subtitleStyle'
import { qualityLabel } from './quality'
import { createPreview, PreviewCache } from './preview'
import * as mkv from './mkvPreview'
import * as hls from '../hlsSegmentFrameExtractor'
import { extractVideoFrames } from '../videoFrameExtractor'
import { accountCovers, timelineCache, videoCoverCache } from '../../cache/videoCoverCache'
import type { PlaybackCandidate } from '../../types/guangya'
import type { VideoGuangyaApi } from '../videoGuangyaApi'

vi.mock('../videoFrameExtractor', () => ({
  extractVideoFrames: vi.fn(),
  calculateCoverTimes: () => [20, 32, 44, 56, 68],
}))
const extract = vi.mocked(extractVideoFrames)
const file = { fileId: '1', fileName: 'sample.mp4' }
const candidate: PlaybackCandidate = {
  kind: 'mp4',
  resource: { gcid: 'g' },
  contentIdentity: 'id',
  capabilityKey: 'key',
  duration: 100,
}
const api = {
  getPlaybackCandidates: async () => [candidate],
  getPlaybackSourceForCandidate: async () => ({ ...candidate, url: 'https://video.invalid' }),
}
const frame = (seekTime: number, size = 1) => ({
  seekTime,
  width: 2,
  height: 2,
  blob: new Blob([new Uint8Array(size)]),
})

beforeEach(() => {
  __resetMonkeyStorage()
  vi.useFakeTimers()
  extract.mockReset()
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('subtitle preferences', () => {
  it('isolates accounts and per-file delays and keeps guests in memory', () => {
    for (const id of ['a', undefined]) {
      const p = subtitlePreferences(id)
      p.save({ ...defaults, size: 54 }, 'one', -2.5)
      expect(p.delay('one')).toBe(-2.5)
      expect(p.delay('two')).toBe(0)
      expect(subtitlePreferences(id).style().size).toBe(id ? 54 : defaults.size)
    }
    expect(subtitlePreferences('b').style()).toEqual(defaults)
    expect(subtitlePreferences('a').delay('one')).toBe(-2.5)
  })
  it('bounds untrusted stored values', () => {
    expect(normalizeStyle({ size: 1000, stroke: -1, x: NaN, y: -3, background: 'url(x)' })).toEqual({
      ...defaults,
      size: 80,
      stroke: 0,
      y: 0,
    })
  })
  it('resets placement separately from style and delay', async () => {
    const wrapper = mount(MasterSubtitleSettings, {
      props: { modelValue: { ...defaults, x: 90, bold: true }, delay: 1 },
    })
    await wrapper
      .findAll('button')
      .find((x) => x.text() === '位置重置')!
      .trigger('click')
    expect(wrapper.emitted('update:modelValue')?.[0]).toEqual([{ ...defaults, bold: true }])
    expect(wrapper.emitted('update:delay')).toBeUndefined()
    await wrapper
      .findAll('button')
      .find((x) => x.text().startsWith('恢复默认'))!
      .trigger('click')
    expect(wrapper.emitted('update:delay')).toEqual([[0]])
    wrapper.unmount()
  })
})

describe('Master quality menu', () => {
  it.each([[1920, 800, '1080P'], [1280, 532, '720P'], [852, 356, '480P'], [3840, 2160, '4K'],
    [2560, 1440, '2K'], [1080, 1920, '1080×1920'], [1920, 400, '1920×400']] as const)(
    'maps %i × %i', (width, height, label) => {
      expect(qualityLabel({ gcid: 'g', width, height }, 0).label).toBe(label)
    })
  it('keeps independent renditions at the same tier', () => {
    const resource = { gcid: 'g', width: 1920, height: 800 }
    expect(qualityLabel({ ...resource, isOrigin: true }, 0)).toEqual({ label: '原画 · 1080P', dimensions: '1920×800' })
    expect(qualityLabel(resource, 1).label).toBe('1080P')
  })
})

describe('Master hover', () => {
  it('evicts least recently used frames by count and bytes', () => {
    const cache = new PreviewCache()
    for (let i = 0; i < 48; i++) cache.put(frame(i))
    cache.near(0.1, 1)
    cache.put(frame(48))
    expect(cache.get(1)).toBeUndefined()
    expect(cache.get(0)).toBeTruthy()
    cache.put(frame(50, 8 * 1024 ** 2))
    expect(cache.get(48)).toBeUndefined()
    expect(cache.get(50)).toBeTruthy()
  })
  it('isolates list cache keys, skips guests and only reads on demand', async () => {
    const get = vi.spyOn(videoCoverCache, 'getMany').mockResolvedValue([frame(20)])
    await accountCovers().getMany('id', [20])
    const show = vi.fn(),
      p = createPreview(api, file, candidate, 100, 'a', show)
    expect(get).not.toHaveBeenCalled()
    p.request(20, false)
    await vi.advanceTimersByTimeAsync(200)
    expect(show.mock.calls.at(-1)?.[0].seekTime).toBe(20)
    expect(extract).not.toHaveBeenCalled()
    await accountCovers('b').getMany('id', [20])
    expect(get.mock.calls[0][0]).not.toBe(get.mock.calls[1][0])
    p.dispose()
  })
  it('starts immediately, coalesces synchronous moves and suppresses blocked work', async () => {
    const get = vi.spyOn(videoCoverCache, 'getMany')
    extract.mockResolvedValue([frame(8)])
    const p = createPreview(api, file, candidate, 100, undefined, vi.fn())
    p.request(3, false)
    p.request(8, false)
    await vi.advanceTimersByTimeAsync(0)
    expect(extract.mock.calls[0][0].requestedTimes).toEqual([8])
    p.cancel()
    p.request(8, false)
    await vi.advanceTimersByTimeAsync(500)
    p.request(40, true)
    await vi.advanceTimersByTimeAsync(500)
    expect(extract).toHaveBeenCalledOnce()
    expect(get).not.toHaveBeenCalled()
    p.dispose()
  })
  it('retains one media session, skips obsolete targets and closes on buffering', async () => {
    const close = vi.fn()
    const extractTimes = vi.fn(async ([t]: number[]) => [frame(t)])
    extract.mockImplementationOnce(async (opts) => {
      await new Promise(resolve => setTimeout(resolve, 50))
      opts.retainSession?.({ duration: 100, close, extractTimes, publishInitial: async () => [] })
      return [frame(4)]
    })
    const show = vi.fn()
    const p = createPreview(api, file, candidate, 100, undefined, show)
    p.request(4, false)
    await vi.advanceTimersByTimeAsync(10)
    p.request(5, false)
    p.request(6, false)
    await vi.advanceTimersByTimeAsync(100)
    expect(extractTimes.mock.calls).toEqual([[[6]]])
    expect(show.mock.calls.filter(([f]) => f).map(([f]) => f.seekTime)).toEqual([6])
    p.request(7, true)
    expect(close).toHaveBeenCalledOnce()
    expect(show.mock.calls.at(-1)?.[0]).toBeUndefined()
    p.dispose()
  })
  it('aborts stale work and never publishes late results', async () => {
    let finish!: () => void
    extract
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = () => resolve([frame(4)])
          }),
      )
      .mockResolvedValue([frame(80)])
    const show = vi.fn(),
      p = createPreview(api, file, candidate, 100, undefined, show)
    p.request(4, false)
    await vi.advanceTimersByTimeAsync(200)
    p.request(80, false)
    await vi.advanceTimersByTimeAsync(200)
    expect(extract.mock.calls[0][0].signal?.aborted).toBe(true)
    expect(extract).toHaveBeenCalledOnce()
    finish()
    await vi.advanceTimersByTimeAsync(1)
    expect(show.mock.calls.filter(([f]) => f).map(([f]) => f.seekTime)).toEqual([80])
    p.dispose()
  })
  it('isolates timeline slots by account and survives unavailable storage', async () => {
    const read = vi.spyOn(timelineCache, 'getMany').mockRejectedValue(Error('offline'))
    const write = vi.spyOn(timelineCache, 'setMany').mockRejectedValue(Error('full'))
    extract.mockResolvedValue([frame(3.3)])
    for (const account of ['a', 'b', undefined]) {
      const show = vi.fn()
      const p = createPreview(api, file, candidate, 100, undefined, show, account)
      p.request(3.3, false)
      await vi.advanceTimersByTimeAsync(1)
      expect(show.mock.calls.at(-1)?.[0]?.seekTime).toBe(3.3)
      p.dispose()
    }
    expect(read).toHaveBeenCalledTimes(2)
    expect(write.mock.calls[0][0]).not.toBe(write.mock.calls[1][0])
    expect(write.mock.calls[0][1][0]).toMatchObject({ seekTime: 3, sampledAt: 3.3 })
  })
  it('reuses a nearby image immediately but refines the settled position', async () => {
    extract.mockImplementation(async opts => [frame(opts.requestedTimes![0]!)])
    const show = vi.fn()
    const p = createPreview(api, file, candidate, 100, undefined, show)
    p.request(20, false)
    await vi.advanceTimersByTimeAsync(50)
    p.cancel()
    p.request(20.4, false)
    expect(show.mock.calls.at(-1)?.[0]?.seekTime).toBe(20)
    await vi.advanceTimersByTimeAsync(300)
    expect(show.mock.calls.at(-1)?.[0]?.seekTime).toBe(20.4)
    p.request(80, false)
    expect(show.mock.calls.at(-1)?.[0]).toBeUndefined()
    p.dispose()
  })
  it('gives the pointer priority, cancels on mode changes and never warms a direct media element', async () => {
    const warm = vi.spyOn(hls, 'extractHlsSegmentFrames').mockImplementation(({signal}) =>
      new Promise((_, reject) => signal?.addEventListener('abort', () => reject(signal.reason))))
    const low = { ...candidate, kind: 'hls' as const }
    const source = vi.fn(async () => ({ ...low, url: 'https://video.invalid' }))
    const p = createPreview({getPlaybackCandidates: async () => [candidate, low], getPlaybackSourceForCandidate: source}, file, candidate, 100, undefined, vi.fn())
    p.prepare('save', 10, 800)
    await vi.advanceTimersByTimeAsync(1500)
    expect(source).not.toHaveBeenCalled()
    p.prepare('smart', 10, 800)
    await vi.advanceTimersByTimeAsync(1000)
    expect(warm.mock.calls[0][0].requestedTimes).toEqual([10])
    extract.mockResolvedValue([frame(85)])
    p.request(85, false)
    await vi.advanceTimersByTimeAsync(5)
    expect(warm.mock.calls[0][0].signal?.aborted).toBe(true)
    expect(extract).toHaveBeenCalledOnce()
    p.cancel()
    p.prepare('fast', 0, 800)
    await vi.advanceTimersByTimeAsync(1000)
    p.prepare('save', 0, 800)
    expect(warm).toHaveBeenCalledOnce()
    p.dispose()
    const direct = createPreview(api, file, candidate, 100, undefined, vi.fn())
    direct.prepare('smart', 0, 800)
    await vi.advanceTimersByTimeAsync(5000)
    expect(extract).toHaveBeenCalledOnce()
    direct.dispose()
  })
  it('limits warm samples across mode changes and stops on pause or disposal', async () => {
    const warm = vi.spyOn(hls, 'extractHlsSegmentFrames').mockImplementation(async opts => [frame(opts.requestedTimes![0]!)])
    const low = { ...candidate, kind: 'hls' as const }
    const p = createPreview({getPlaybackCandidates: async () => [low], getPlaybackSourceForCandidate: async () => ({...low, url:'u'})}, file, low, 100, undefined, vi.fn())
    p.prepare('smart', 20, 800)
    await vi.advanceTimersByTimeAsync(30000)
    expect(warm).toHaveBeenCalledTimes(12)
    p.prepare('fast', 20, 800)
    p.pause()
    await vi.advanceTimersByTimeAsync(2000)
    expect(warm).toHaveBeenCalledTimes(12)
    p.prepare('fast', 20, 800)
    await vi.advanceTimersByTimeAsync(30000)
    expect(warm).toHaveBeenCalledTimes(12)
    p.dispose()
  })
  it('keeps a usable index after a single cluster fails and cancels obsolete reads', async () => {
    vi.stubGlobal('VideoDecoder', class {})
    vi.stubGlobal('OffscreenCanvas', class {})
    const read = vi.fn(async (time: number, signal: AbortSignal) => {
      if (time === 100) throw Error('cluster')
      await new Promise(resolve => setTimeout(resolve, 200))
      signal.throwIfAborted()
      return frame(time)
    })
    vi.spyOn(mkv, 'openMkvPreview').mockResolvedValue(read)
    extract.mockResolvedValue([frame(100)])
    const c = { ...candidate, duration: 8335, fileSize: 30e9 }
    const show = vi.fn()
    const p = createPreview({ ...api, getPlaybackCandidates: async () => [c] }, { ...file, fileName: 'test.mkv' }, c, 8335, undefined, show)
    try {
      p.prepare('fast', 0, 1504)
      p.request(100, false)
      await vi.advanceTimersByTimeAsync(300)
      p.request(2000, false)
      await vi.advanceTimersByTimeAsync(40)
      p.request(4000, false)
      await vi.advanceTimersByTimeAsync(300)
      expect(read.mock.calls[1]?.[1].aborted).toBe(true)
      expect(show.mock.calls.at(-1)?.[0]?.seekTime).toBe(4000)
      expect(extract).toHaveBeenCalledOnce()
    } finally { p.dispose(); vi.unstubAllGlobals() }
  })
  it('loads only the exact fast pointer target, including after small movements and re-entry', async () => {
    vi.stubGlobal('VideoDecoder', class {})
    vi.stubGlobal('OffscreenCanvas', class {})
    const read = vi.fn(async (time: number) => frame(time))
    vi.spyOn(mkv, 'openMkvPreview').mockResolvedValue(read)
    const c = { ...candidate, duration: 7754, fileSize: 30e9 }
    const show = vi.fn()
    const p = createPreview({ ...api, getPlaybackCandidates: async () => [c] }, { ...file, fileName: 'test.mkv' }, c, 7754, undefined, show)
    try {
      p.prepare('fast', 0, 1504)
      await vi.advanceTimersByTimeAsync(2000)
      expect(read).not.toHaveBeenCalled()
      p.request(3000, false)
      await vi.advanceTimersByTimeAsync(500)
      expect(read).toHaveBeenCalledWith(3000, expect.any(AbortSignal), expect.anything(), true, expect.anything())
      p.request(3000.1, false)
      expect(show.mock.calls.at(-1)?.[0]).toBeUndefined()
      await vi.advanceTimersByTimeAsync(500)
      expect(show.mock.calls.at(-1)?.[0]?.seekTime).toBe(3000.1)
      p.cancel()
      await vi.advanceTimersByTimeAsync(3000)
      p.request(3000, false)
      expect(show.mock.calls.at(-1)?.[0]?.seekTime).toBe(3000)
      p.request(3000.05, true)
      expect(show.mock.calls.at(-1)?.[0]).toBeUndefined()
      await vi.advanceTimersByTimeAsync(500)
      expect(read.mock.calls.map(([t]) => t)).toEqual([3000, 3000.1])
    } finally { p.dispose(); vi.unstubAllGlobals() }
  })
  it('prepares actual MKV images and gives a jump priority over speculative work', async () => {
    vi.stubGlobal('VideoDecoder', class {})
    vi.stubGlobal('OffscreenCanvas', class {})
    const read = vi.fn(async (time: number) => {
      await new Promise(resolve => setTimeout(resolve, 300))
      return { ...frame(time), sampledAt: time - 2, keyframeOnly: true }
    })
    const open = vi.spyOn(mkv, 'openMkvPreview').mockResolvedValue(read)
    const c = { ...candidate, duration: 8335, fileSize: 30e9 }
    const show = vi.fn()
    const p = createPreview({ ...api, getPlaybackCandidates: async () => [c] }, { ...file, fileName: 'test.mkv' }, c, 8335, undefined, show)
    try {
      p.prepare('smart', 100, 1504)
      await vi.advanceTimersByTimeAsync(1100)
      expect(open).toHaveBeenCalledOnce()
      p.request(3000, false)
      await vi.advanceTimersByTimeAsync(200)
      p.request(3520, false)
      p.request(3990, false)
      await vi.advanceTimersByTimeAsync(550)
      expect(read.mock.calls.map(c => c[0])).toEqual([100, 130, 3000, 3990])
      expect(show.mock.calls.at(-1)?.[0]?.sampledAt).toBe(3988)
      expect(extract).not.toHaveBeenCalled()
      expect(open).toHaveBeenCalledOnce()
    } finally { p.dispose(); vi.unstubAllGlobals() }
  })
  it('keeps different timestamped frames visible across a 1504px sweep and reverses without stale jumps', async () => {
    vi.stubGlobal('VideoDecoder', class {})
    vi.stubGlobal('OffscreenCanvas', class {})
    const read = vi.fn(async (time: number) => {
      await new Promise(resolve => setTimeout(resolve, 200))
      return { ...frame(time), sampledAt: Math.round(time / 8) * 8, keyframeOnly: true }
    })
    vi.spyOn(mkv, 'openMkvPreview').mockResolvedValue(read)
    const c = { ...candidate, duration: 8335, fileSize: 30e9 }
    const show = vi.fn()
    const p = createPreview({ ...api, getPlaybackCandidates: async () => [c] }, { ...file, fileName: 'test.mkv' }, c, 8335, undefined, show)
    try {
      p.prepare('smart', 100, 1504)
      let x = 541
      p.request(x * 8335 / 1504, false)
      await vi.advanceTimersByTimeAsync(400)
      for (const dir of [1, -1]) {
        const times: number[] = []
        for (let i = 0; i < 40; i++) {
          x += dir * 3
          p.request(x * 8335 / 1504, false)
          await vi.advanceTimersByTimeAsync(40)
          const time = show.mock.calls.at(-1)?.[0]?.sampledAt
          if (time !== undefined) times.push(time)
        }
        expect(times.length).toBeGreaterThanOrEqual(32)
        expect(new Set(times).size).toBeGreaterThan(4)
        expect((times.at(-1)! - times[0]!) * dir).toBeGreaterThan(400)
        await vi.advanceTimersByTimeAsync(600)
        expect(Math.abs(show.mock.calls.at(-1)?.[0]?.sampledAt - x * 8335 / 1504)).toBeLessThan(12)
      }
      p.request(7800, false)
      expect(show.mock.calls.at(-1)?.[0]).toBeUndefined()
    } finally { p.dispose(); vi.unstubAllGlobals() }
  })
  it('fills the swept region on leave, caps parallel reads and changes at least ten samples per second on return', async () => {
    vi.stubGlobal('VideoDecoder', class {})
    vi.stubGlobal('OffscreenCanvas', class {})
    let active = 0, peak = 0
    const read = vi.fn(async (time: number, signal: AbortSignal) => {
      peak = Math.max(peak, ++active)
      try {
        await new Promise<void>((resolve, reject) => {
          setTimeout(resolve, 250)
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
        return { ...frame(time), sampledAt: Math.round(time / 8) * 8, keyframeOnly: true }
      } finally { active-- }
    })
    vi.spyOn(mkv, 'openMkvPreview').mockResolvedValue(read)
    const c = { ...candidate, duration: 8335, fileSize: 30e9 }
    const show = vi.fn()
    const p = createPreview({ ...api, getPlaybackCandidates: async () => [c] }, { ...file, fileName: 'test.mkv' }, c, 8335, undefined, show)
    try {
      p.prepare('smart', 0, 1504)
      await vi.advanceTimersByTimeAsync(1500)
      let x = 500
      for (const dir of [1, -1]) {
        const seen = new Set<number>()
        for (let i = 0; i < 40; i++) {
          x += dir * 3
          p.request(x * 8335 / 1504, false)
          await vi.advanceTimersByTimeAsync(40)
          const sample = show.mock.calls.at(-1)?.[0]?.sampledAt
          if (sample !== undefined) seen.add(sample)
        }
        if (dir < 0) expect(seen.size).toBeGreaterThanOrEqual(17)
        p.cancel()
        await vi.advanceTimersByTimeAsync(15000)
      }
      expect(peak).toBe(3)
      p.pause()
      await vi.advanceTimersByTimeAsync(10)
      expect(active).toBe(0)
      const count = read.mock.calls.length
      await vi.advanceTimersByTimeAsync(3000)
      expect(read).toHaveBeenCalledTimes(count)
    } finally { p.dispose(); vi.unstubAllGlobals() }
  })
  it('reuses an idle session briefly and closes it after five seconds', async () => {
    const close = vi.fn()
    const extractTimes = vi.fn(async ([t]: number[]) => [frame(t)])
    extract.mockImplementationOnce(async opts => {
      opts.retainSession?.({ duration: 100, close, extractTimes, publishInitial: async () => [] })
      return [frame(3)]
    })
    const p = createPreview(api, file, candidate, 100, undefined, vi.fn())
    p.request(3, false)
    await vi.advanceTimersByTimeAsync(100)
    p.cancel()
    await vi.advanceTimersByTimeAsync(500)
    p.request(40, false)
    await vi.advanceTimersByTimeAsync(50)
    expect(extractTimes).toHaveBeenCalledOnce()
    p.cancel()
    await vi.advanceTimersByTimeAsync(5100)
    expect(close).toHaveBeenCalledOnce()
    p.dispose()
  })
  it('times out and cools down before retry', async () => {
    extract.mockImplementation(
      ({ signal }) =>
        new Promise((_, reject) => signal?.addEventListener('abort', () => reject(signal.reason))),
    )
    const p = createPreview(api, file, candidate, 100, undefined, vi.fn())
    p.request(9, false)
    await vi.advanceTimersByTimeAsync(8200)
    p.request(10, false)
    await vi.advanceTimersByTimeAsync(500)
    expect(extract).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(4100)
    p.request(11, false)
    await vi.advanceTimersByTimeAsync(200)
    expect(extract).toHaveBeenCalledTimes(2)
    p.dispose()
  })
  it('aborts pending preparation when changing episodes or unmounting', async () => {
    const getPlaybackCandidates = vi.fn((_file: unknown, signal?: AbortSignal) => new Promise<PlaybackCandidate[]>((_, reject) => {
      signal?.addEventListener('abort', () => reject(signal.reason))
    }))
    const wrapper = mount(MasterTimeline, { props: {
      api: { ...api, getPlaybackCandidates } as unknown as VideoGuangyaApi,
      file, current: candidate, duration: 100, time: 0, blocked: false, clock: String, previewMode: 'smart',
    } })
    await vi.advanceTimersByTimeAsync(1100)
    await wrapper.setProps({ file: { ...file, fileId: '2' } })
    expect(getPlaybackCandidates.mock.calls[0][1]?.aborted).toBe(true)
    await vi.advanceTimersByTimeAsync(1100)
    wrapper.unmount()
    expect(getPlaybackCandidates.mock.calls[1][1]?.aborted).toBe(true)
  })
  it('only seeks once on release and cancels pointer preview when leaving', async () => {
    const wrapper = mount(MasterTimeline, {
      props: {
        api: api as unknown as VideoGuangyaApi,
        file,
        current: candidate,
        duration: 100,
        time: 3,
        blocked: false,
        clock: String,
      },
    })
    const slider = wrapper.get('input')
    slider.element.setPointerCapture = vi.fn()
    vi.spyOn(slider.element, 'getBoundingClientRect').mockReturnValue({ left: 0, width: 100 } as DOMRect)
    const pointer = (name: string, clientX: number) =>
      slider.element.dispatchEvent(new PointerEvent(name, { clientX, button: 0 }))
    pointer('pointerdown', 10)
    pointer('pointermove', 40)
    expect(wrapper.emitted('seek')).toBeUndefined()
    pointer('pointerup', 60)
    expect(wrapper.emitted('seek')).toEqual([[60]])
    await slider.trigger('pointerleave')
    await vi.advanceTimersByTimeAsync(250)
    expect(extract).not.toHaveBeenCalled()
    wrapper.unmount()
  })
})
