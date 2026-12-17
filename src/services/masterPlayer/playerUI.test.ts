import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { __resetMonkeyStorage } from '../../test/monkeyStub'
import MasterTimeline from '../../components/MasterTimeline.vue'
import MasterSubtitleSettings from '../../components/MasterSubtitleSettings.vue'
import { defaults, normalizeStyle, subtitlePreferences } from './subtitleStyle'
import { qualityLabel } from './quality'
import { createPreview, PreviewCache } from './preview'
import { extractVideoFrames } from '../videoFrameExtractor'
import { accountCovers, videoCoverCache } from '../../cache/videoCoverCache'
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
