import { flushPromises, mount } from '@vue/test-utils'
import type { GuangyaItem } from '../types'
import { nextTick, reactive } from 'vue'
import { beforeEach, expect, it, vi } from 'vitest'
import type { VideoGuangyaApi } from '../services/videoGuangyaApi'
import MasterPlayer from './MasterPlayer.vue'
import MasterTimeline from './MasterTimeline.vue'
import * as previews from '../services/masterPlayer/preview'
import type { CoverFrame } from '../types/guangya'

it('only swaps decoded previews and revokes superseded images even after pointer exit', async () => {
  const decodes: Array<() => void> = []
  const urls = vi.fn(() => `blob:${decodes.length}`), revoke = vi.fn()
  vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL: urls, revokeObjectURL: revoke }))
  vi.stubGlobal('Image', function () {
    const img = document.createElement('img')
    img.decode = () => new Promise<void>(resolve => decodes.push(resolve))
    return img
  })
  let show!: (frame?: CoverFrame) => void
  const spy = vi.spyOn(previews, 'createPreview').mockImplementation((_, __, ___, ____, _____, display) => {
    show = display
    return { prepare: vi.fn(), pause: vi.fn(), request: vi.fn(), cancel: () => show(), dispose: vi.fn() }
  })
  const wrapper = mount(MasterTimeline, { props: {
    current: { kind: 'mp4', resource: { gcid: 'g' }, capabilityKey: 'k', contentIdentity: 'i' }, duration: 100, time: 0,
    file: { fileId: '1', fileName: 'a.mp4' }, clock: String, blocked: false, api: {} as VideoGuangyaApi,
  } })
  const paint = () => new Promise(requestAnimationFrame)
  const image = (seekTime: number) => ({ seekTime, blob: new Blob(['x']), width: 2, height: 1 })
  try {
    await wrapper.get('input').trigger('pointerenter')
    show(image(1)); decodes[0]!(); await flushPromises(); await paint()
    show(image(2)); show(image(3))
    expect(wrapper.get('img').attributes('data-sample')).toBe('1')
    decodes[2]!(); decodes[1]!(); await flushPromises(); await paint()
    expect(wrapper.get('img').attributes('data-sample')).toBe('3')
    show(image(4)); await wrapper.get('input').trigger('pointerleave'); decodes[3]!(); await flushPromises()
    expect(wrapper.find('img').exists()).toBe(false)
    expect(revoke).toHaveBeenCalledTimes(4)
  } finally { wrapper.unmount(); spy.mockRestore(); vi.unstubAllGlobals() }
})

it('rejects nearby frames on blocked fast entry, mode changes and movement before the next paint', async () => {
  const pause = vi.fn()
  let show!: (frame?: CoverFrame) => void
  const spy = vi.spyOn(previews, 'createPreview').mockImplementation((_, __, ___, ____, _____, display) => {
    show = display
    return { prepare: vi.fn(), pause, request: vi.fn(), cancel: () => display(), dispose: vi.fn() }
  })
  const urls = vi.fn(() => 'blob:preview')
  vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL: urls, revokeObjectURL: vi.fn() }))
  vi.stubGlobal('Image', function () {
    const img = document.createElement('img')
    img.decode = async () => {}
    return img
  })
  const wrapper = mount(MasterTimeline, { props: {
    current: { kind: 'mp4', resource: { gcid: 'g' }, capabilityKey: 'k', contentIdentity: 'i' }, duration: 100, time: 0,
    file: { fileId: '1', fileName: 'a.mkv' }, clock: String, blocked: true, previewMode: 'fast', api: {} as VideoGuangyaApi,
  } })
  const input = wrapper.get('input')
  input.element.getBoundingClientRect = () => new DOMRect(0, 0, 100, 10)
  const image = { seekTime: 10, blob: new Blob(['x']), width: 2, height: 1 }
  const paint = async () => { await flushPromises(); await new Promise(requestAnimationFrame); await nextTick() }
  try {
    input.element.dispatchEvent(new MouseEvent('pointerenter', { clientX: 10 }))
    await nextTick()
    expect(pause).toHaveBeenCalledWith('fast')
    show({ ...image, keyframeOnly: true })
    show({ ...image, packetPosition: 0 })
    show({ ...image, sampledAt: 8 })
    expect(urls).not.toHaveBeenCalled()
    await wrapper.setProps({ previewMode: 'smart', blocked: false })
    show({ ...image, keyframeOnly: true }); await paint()
    expect(wrapper.text()).toContain('附近关键帧')
    await wrapper.setProps({ previewMode: 'fast', blocked: true })
    expect(wrapper.find('img').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('附近')
    show(image); await paint()
    expect(wrapper.find('img').exists()).toBe(true)
    input.element.dispatchEvent(new MouseEvent('pointermove', { clientX: 11 }))
    await nextTick()
    expect(wrapper.find('img').exists()).toBe(false)
    show(image); await paint()
    expect(wrapper.find('img').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('附近')
  } finally { wrapper.unmount(); spy.mockRestore(); vi.unstubAllGlobals() }
})

const { engineMock } = vi.hoisted(() => ({
  engineMock: {
    state: {} as Record<string, unknown>,
    open: vi.fn(),
    stop: vi.fn(),
    subtitleDelay: vi.fn(),
    unmute: vi.fn(),
    setMuted: vi.fn(),
    volume: vi.fn(),
    track: vi.fn(),
    pause: vi.fn(),
    choose: vi.fn(),
    rate: vi.fn(),
    seek: vi.fn(),
    address: vi.fn(() => ''),
  },
}))
vi.mock('../services/masterPlayer/engine', () => ({ createEngine: () => engineMock }))

function baseState() {
  return {
    choices: [],
    index: 0,
    kernel: '自动',
    active: '浏览器',
    busy: '',
    buffering: false,
    generation: 1,
    error: '',
    paused: false,
    muted: false,
    mutedStart: false,
    volume: 0.75,
    rate: 1,
    time: 0,
    duration: 100,
    audio: [],
    subtitles: [] as Array<Record<string, unknown>>,
    audioId: -1,
    subtitleId: -1,
    embedded: '',
    subtitleNotice: '',
    scanNotice: '',
    delay: 0,
  }
}

beforeEach(() => {
  engineMock.state = reactive(baseState())
  engineMock.track.mockReset().mockResolvedValue(undefined)
  engineMock.pause.mockReset().mockResolvedValue(undefined)
  engineMock.open.mockReset()
  engineMock.stop.mockReset()
})

async function mountPlayer(names: string[] = [], subtitleUrl = vi.fn(), size = 80) {
  const file = { fileId: '1', fileName: 'test.mp4' }
  const wrapper = mount(MasterPlayer, {
    attachTo: document.body,
    props: {
      request: { file, directory: 'd', account: 'test' },
      files: [file],
      list: async () => names.map(fileName => ({ fileName, fileId: fileName, resType: 1, fileSize: size } as GuangyaItem)),
      api: { subtitleUrl } as unknown as VideoGuangyaApi,
    },
  })
  await nextTick()
  return wrapper
}

it('pins speed menu, navigates without seeking, restores focus and supports audio selection', async () => {
  vi.useFakeTimers()
  engineMock.state.audio = [{id: 3,label:'English'}, {id: 4,label:'中文'}]
  const wrapper = await mountPlayer()
  const button = (selector:string) => document.querySelector<HTMLButtonElement>(selector)!
  const key = (code:string) => document.activeElement!.dispatchEvent(new KeyboardEvent('keydown',{code,bubbles:true}))
  try {
    const trigger = button('button[aria-label="倍速"]')
    trigger.click()
    await vi.advanceTimersByTimeAsync(3100)
    expect(document.querySelector('.gya-idle')).toBeNull()
    expect(document.activeElement?.getAttribute('aria-checked')).toBe('true')
    key('ArrowRight')
    expect(document.activeElement?.textContent).toContain('1.25×')
    expect(engineMock.seek).not.toHaveBeenCalled()
    key('Escape')
    expect(document.activeElement).toBe(trigger)
    await nextTick()
    await vi.advanceTimersByTimeAsync(3100)
    expect(document.querySelector('.gya-idle')).toBeTruthy()
    trigger.click()
    button('.gya-cc-toggle').click()
    await nextTick()
    expect(document.querySelectorAll('[role=menu]')).toHaveLength(1)
    button('[aria-label="播放设置"]').click()
    await nextTick()
    const group = '[aria-label="进度条预览"]'
    expect(button(`${group} [aria-pressed=true]`).textContent).toBe('智能预加载')
    button(`${group} button:last-child`).click()
    await nextTick()
    expect(button(`${group} [aria-pressed=true]`).textContent).toBe('极速预览')
    expect(document.querySelectorAll('.gya-segments button')).toHaveLength(10)
    button('[data-popup=audio] > button').click()
    await nextTick()
    button('[data-popup=audio] [role=menuitemradio]:last-child').click()
    expect(engineMock.track).toHaveBeenCalledWith(true,4)
  } finally { wrapper.unmount(); vi.useRealTimers() }
})

it('keeps loading messages separate from rename statuses', async () => {
  engineMock.state.busy = '正在打开视频…'
  const wrapper = await mountPlayer()
  try {
    expect(document.querySelector('.gya-master .gya-master-status')?.textContent).toContain('正在打开视频')
    expect(document.querySelector('.gya-master .gya-status')).toBeNull()
  } finally { wrapper.unmount() }
})

const srt = '1\n00:00:00,000 --> 00:00:04,000\nHello\n'
it('loads exact external match first and yields to late embedded tracks', async () => {
  const sign = vi.fn().mockResolvedValue('data:text/plain,' + encodeURIComponent(srt))
  const wrapper = await mountPlayer(['test.en.srt', 'test.srt'], sign)
  try {
    await vi.waitFor(() => expect(document.querySelector('.gya-captions')?.textContent).toContain('Hello'))
    expect(sign.mock.calls[0][0]).toBe('test.srt')
    engineMock.state.subtitles = [{id: 1, supported: true}]
    await nextTick()
    expect(document.body.textContent).not.toContain('Hello')
  } finally { wrapper.unmount() }
})
it.each([[], ['other.srt'], ['test.srt']] as string[][])('avoids signing unrelated or oversized files %s', async name => {
  const sign = vi.fn()
  const wrapper = await mountPlayer(name ? [name] : [], sign, 3000000)
  try { await flushPromises(); expect(sign).not.toHaveBeenCalled() } finally { wrapper.unmount() }
})
it('cancels external loading on episode changes', async () => {
  const sign = vi.fn(() => new Promise(() => {}))
  const wrapper = await mountPlayer(['test.en.srt','next.mp4'], sign)
  try {
    await flushPromises()
    document.querySelector<HTMLButtonElement>('[aria-label="下一集"]')!.click()
    await flushPromises()
    expect(vi.mocked(sign).mock.calls[0].at(1)).toMatchObject({aborted:true})
  } finally { wrapper.unmount() }
})
it('retains manual import after a malformed automatic subtitle', async () => {
  const wrapper = await mountPlayer(['test.srt'], vi.fn().mockResolvedValue('data:text/plain,bad'))
  try {
    await vi.waitFor(() => expect(document.body.textContent).toContain('无法加载字幕'))
    document.querySelector<HTMLButtonElement>('.gya-cc-toggle')!.click()
    await nextTick()
    document.querySelector<HTMLButtonElement>('.gya-cc-menu > button:last-child')!.click()
    await nextTick()
    const input = document.querySelector('input[type=file]')!
    Object.defineProperty(input, 'files', {value:[Object.assign(new File([], 'a.srt'), {text: async () => srt})]})
    input.dispatchEvent(new Event('change'))
    await flushPromises()
    engineMock.state.subtitles = [{id: 1}]
    await nextTick()
    expect(document.body.textContent).toContain('Hello')
  } finally { wrapper.unmount() }
})

it('auto-hides fullscreen controls when idle and wakes them on motion, touch and keyboard input', async () => {
  vi.useFakeTimers()
  const wrapper = await mountPlayer()
  try {
    const panel = document.querySelector('.gya-player-panel')!
    const stage = panel.querySelector('.gya-stage')!
    Object.defineProperty(document, 'fullscreenElement', { value: panel, configurable: true })
    document.dispatchEvent(new Event('fullscreenchange'))
    await nextTick()
    expect(panel.classList.contains('gya-idle')).toBe(false)

    await vi.advanceTimersByTimeAsync(3100)
    expect(panel.classList.contains('gya-idle')).toBe(true)

    for (const type of ['pointermove', 'mousemove']) {
      stage.addEventListener(type, (event) => event.stopPropagation(), { once: true })
      stage.dispatchEvent(new MouseEvent(type, { bubbles: true }))
      await nextTick()
      expect(panel.classList.contains('gya-idle')).toBe(false)
      await vi.advanceTimersByTimeAsync(3100)
      expect(panel.classList.contains('gya-idle')).toBe(true)
    }

    panel.dispatchEvent(new Event('pointerdown', { bubbles: true }))
    await nextTick()
    expect(panel.classList.contains('gya-idle')).toBe(false)
    await vi.advanceTimersByTimeAsync(3100)
    expect(panel.classList.contains('gya-idle')).toBe(true)

    panel.dispatchEvent(new KeyboardEvent('keydown', { code: 'ArrowUp', bubbles: true }))
    await nextTick()
    expect(panel.classList.contains('gya-idle')).toBe(false)

    Reflect.deleteProperty(document, 'fullscreenElement')
    document.dispatchEvent(new Event('fullscreenchange'))
    await vi.advanceTimersByTimeAsync(3100)
    expect(panel.classList.contains('gya-idle')).toBe(true)
  } finally {
    Reflect.deleteProperty(document, 'fullscreenElement')
    wrapper.unmount()
    vi.useRealTimers()
  }
})

it('opens a compact CC menu listing off and scanned tracks, selects tracks, and opens More settings', async () => {
  engineMock.state.subtitles = [
    { id: -2, label: '简体 ASS', codecId: 94212, pgs: false, supported: true, needsAvPlayer: true, order: 0 },
    { id: -3, label: '英文 PGS', codecId: 94214, pgs: true, supported: true, needsAvPlayer: true, order: 1 },
    { id: -4, label: 'VobSub', codecId: 94208, pgs: false, supported: false, needsAvPlayer: true, order: 2 },
  ]
  const wrapper = await mountPlayer()
  try {
    const toggle = document.querySelector<HTMLButtonElement>('.gya-cc-toggle')!
    await toggle.click()
    await nextTick()
    expect(document.querySelector('.gya-cc-menu')).not.toBeNull()
    const items = [...document.querySelectorAll<HTMLButtonElement>('.gya-cc-list button')]
    expect(items.map((b) => b.textContent?.trim())).toContain('关闭')
    expect(items.some((b) => b.textContent?.includes('简体 ASS'))).toBe(true)
    expect(items.some((b) => b.textContent?.includes('英文 PGS') && b.textContent.includes('PGS'))).toBe(true)
    expect(items.some((b) => b.textContent?.includes('VobSub') && b.textContent.includes('暂不支持'))).toBe(true)
    expect(items.some((b) => b.textContent?.includes('简体 ASS') && b.textContent.includes('需 AVPlayer'))).toBe(true)
    expect(items.find((b) => b.textContent?.includes('关闭'))?.getAttribute('aria-checked')).toBe('true')

    items.find((b) => b.textContent?.includes('简体 ASS'))!.click()
    await nextTick()
    expect(engineMock.track).toHaveBeenCalledWith(false, -2)
    await vi.waitFor(() => expect(document.querySelector('.gya-cc-menu')).toBeNull())

    await toggle.click()
    await nextTick()
    const pgs = [...document.querySelectorAll<HTMLButtonElement>('.gya-cc-list button')].find((b) =>
      b.textContent?.includes('英文 PGS'),
    )!
    pgs.click()
    await nextTick()
    expect(engineMock.track).toHaveBeenLastCalledWith(false, -3)

    await toggle.click()
    await nextTick()
    document.querySelector<HTMLButtonElement>('.gya-cc-more')!.click()
    await nextTick()
    expect(document.querySelector('.gya-cc-menu')).toBeNull()
    expect(document.querySelector('.gya-playlist strong')?.textContent).toBe('字幕')
    expect(document.querySelector('.gya-playlist')?.textContent).toContain('导入 SRT / VTT / ASS 字幕')
  } finally {
    wrapper.unmount()
  }
})

it('closes the CC menu on outside pointerdown and Escape, and shows scan notices', async () => {
  engineMock.state.scanNotice = '读取内嵌字幕信息超时，已跳过扫描'
  engineMock.state.subtitles = [
    { id: -2, label: '简体 ASS', codecId: 94212, pgs: false, supported: true, needsAvPlayer: true, order: 0 },
  ]
  const wrapper = await mountPlayer()
  try {
    await document.querySelector<HTMLButtonElement>('.gya-cc-toggle')!.click()
    await nextTick()
    expect(document.querySelector('.gya-cc-menu')?.textContent).toContain('读取内嵌字幕信息超时')
    document.querySelector('.gya-stage')!.dispatchEvent(new Event('pointerdown', { bubbles: true }))
    await nextTick()
    expect(document.querySelector('.gya-cc-menu')).toBeNull()

    await document.querySelector<HTMLButtonElement>('.gya-cc-toggle')!.click()
    await nextTick()
    document
      .querySelector('.gya-player-panel')!
      .dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }))
    await nextTick()
    expect(document.querySelector('.gya-cc-menu')).toBeNull()
  } finally {
    wrapper.unmount()
  }
})

it('shows unsupported/subtitle switch notices and keeps the menu open for unsupported tracks', async () => {
  engineMock.state.subtitles = [
    { id: -4, label: 'VobSub', codecId: 94208, pgs: false, supported: false, needsAvPlayer: true, order: 0 },
  ]
  engineMock.track.mockImplementation(async () => {
    engineMock.state.subtitleNotice = '此字幕为暂不支持的图形格式'
  })
  const wrapper = await mountPlayer()
  try {
    await document.querySelector<HTMLButtonElement>('.gya-cc-toggle')!.click()
    await nextTick()
    const item = document.querySelector<HTMLButtonElement>('.gya-cc-list button:nth-child(2)')!
    item.click()
    await vi.waitFor(() => expect(engineMock.track).toHaveBeenCalledWith(false, -4))
    await nextTick()
    expect(document.querySelector('.gya-cc-menu')).not.toBeNull()
    expect(document.querySelector('.gya-cc-menu')?.textContent).toContain('暂不支持')
  } finally {
    wrapper.unmount()
  }
})
