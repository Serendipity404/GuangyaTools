import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick, ref, type App } from 'vue'
import VideoCoverGallery from './VideoCoverGallery.vue'
import { VideoCoverDeadlineError, type VideoCoverLoader, type VideoCoverFrameListener } from '@/services/videoCoverLoader'
import type { CoverFrame } from '@/types/guangya'

class ImmediateIntersectionObserver implements IntersectionObserver {
  readonly root = null
  readonly rootMargin = '0px'
  readonly thresholds = [0]

  constructor(private readonly callback: IntersectionObserverCallback) {}

  disconnect(): void {}
  takeRecords(): IntersectionObserverEntry[] { return [] }
  unobserve(): void {}

  observe(target: Element): void {
    queueMicrotask(() => this.callback([{
      isIntersecting: true,
      intersectionRatio: 1,
      target,
    } as IntersectionObserverEntry], this))
  }
}

class ManualIntersectionObserver implements IntersectionObserver {
  static latest: ManualIntersectionObserver | undefined

  readonly root: Element | Document | null
  readonly rootMargin: string
  readonly thresholds: readonly number[]
  private target?: Element

  constructor(
    private readonly callback: IntersectionObserverCallback,
    options: IntersectionObserverInit = {},
  ) {
    this.root = options.root ?? null
    this.rootMargin = options.rootMargin ?? '0px'
    this.thresholds = Array.isArray(options.threshold) ? options.threshold : [options.threshold ?? 0]
    ManualIntersectionObserver.latest = this
  }

  disconnect(): void {}
  takeRecords(): IntersectionObserverEntry[] { return [] }
  unobserve(): void {}
  observe(target: Element): void { this.target = target }

  emit(isIntersecting: boolean): void {
    if (!this.target)
      return
    this.callback([{
      isIntersecting,
      intersectionRatio: isIntersecting ? 1 : 0,
      target: this.target,
    } as IntersectionObserverEntry], this)
  }
}

let app: App | undefined

afterEach(() => {
  app?.unmount()
  app = undefined
  ManualIntersectionObserver.latest = undefined
  document.body.innerHTML = ''
  delete (URL as { createObjectURL?: unknown }).createObjectURL
  delete (URL as { revokeObjectURL?: unknown }).revokeObjectURL
  vi.unstubAllGlobals()
})

function stubObjectUrls(): void {
  let nextId = 0
  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true,
    value: vi.fn(() => `blob:fixture-${nextId += 1}`),
  })
  Object.defineProperty(URL, 'revokeObjectURL', {
    configurable: true,
    value: vi.fn(),
  })
}

describe('VideoCoverGallery progressive visibility', () => {
  it.each(['ready', 'partial', 'new'])('retains %s rows and resumes only missing work', async kind => {
    vi.useFakeTimers()
    vi.stubGlobal('IntersectionObserver', ManualIntersectionObserver)
    stubObjectUrls()
    document.body.innerHTML = '<div id="app"></div>'
    const paused = ref(kind === 'new')
    const frame = { blob: new Blob(['1']), width: 20, height: 10, seekTime: 1 }
    const second = { ...frame, seekTime: 2 }
    let firstSignal: AbortSignal | undefined
    const load = vi.fn(async (_file: unknown, signal: AbortSignal, emit: VideoCoverFrameListener, _priority: unknown, retry?: {frames: CoverFrame[]}) => {
      emit(frame, 0, 2)
      if (kind === 'partial' && !retry) {
        firstSignal = signal
        await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve()))
      }
      emit(second, 1, 2)
      return [frame, second]
    })
    const loader = { load, get paused() { return paused.value } } as unknown as VideoCoverLoader
    app = createApp(VideoCoverGallery, { file: { fileId: 'a', fileName: 'a.mp4' }, loader })
    try {
      app.mount('#app')
      ManualIntersectionObserver.latest!.emit(true)
      await vi.advanceTimersByTimeAsync(200)
      const image = document.querySelector('img')
      const src = image?.src
      paused.value = true
      ManualIntersectionObserver.latest!.emit(true)
      await vi.advanceTimersByTimeAsync(500)
      expect(load).toHaveBeenCalledTimes(kind === 'new' ? 0 : 1)
      if (kind === 'partial') expect(firstSignal?.aborted).toBe(true)
      expect(document.querySelectorAll('img')).toHaveLength(kind === 'ready' ? 2 : kind === 'new' ? 0 : 1)
      paused.value = false
      await vi.advanceTimersByTimeAsync(200)
      expect(load).toHaveBeenCalledTimes(kind === 'partial' ? 2 : 1)
      if (kind === 'partial') expect(load.mock.calls[1][4]?.frames[0].seekTime).toBe(1)
      if (image) {
        expect(document.querySelector('img')).toBe(image)
        expect(image.src).toBe(src)
      }
      expect(URL.createObjectURL).toHaveBeenCalledTimes(2)
      expect(URL.revokeObjectURL).not.toHaveBeenCalled()
      app.unmount()
      app = undefined
      expect(URL.revokeObjectURL).toHaveBeenCalledTimes(2)
    } finally { vi.useRealTimers() }
  })

  it('shows the first real frame immediately and keeps it under a terminal error', async () => {
    vi.stubGlobal('IntersectionObserver', ImmediateIntersectionObserver)
    stubObjectUrls()
    document.body.innerHTML = '<div id="app"></div>'
    const frame: CoverFrame = {
      blob: new Blob(['frame'], { type: 'image/webp' }),
      width: 720,
      height: 405,
      seekTime: 20,
    }
    const loader = {
      load: vi.fn(async (
        _file: unknown,
        _signal: AbortSignal,
        onFrame?: VideoCoverFrameListener,
      ) => {
        onFrame?.(frame, 0, 5)
        throw new Error('暂不支持该视频编码或封装格式')
      }),
    } as unknown as VideoCoverLoader

    app = createApp(VideoCoverGallery, {
      file: { fileId: 'file-fixture', fileName: 'fixture.mkv' },
      loader,
    })
    app.mount('#app')
    await new Promise(resolve => setTimeout(resolve, 200))

    expect(document.querySelector('.gyvc__poster-strip')).toBeNull()
    expect(document.querySelectorAll('.gyvc__frame')).toHaveLength(1)
    const button = document.querySelector<HTMLButtonElement>('.gyvc__frame')!
    expect(button.querySelectorAll('img')).toHaveLength(1)
    const image = button.querySelector<HTMLImageElement>('.gyvc__frame-image')!
    expect(image.alt).toBe('视频缩略图 1')
    button.click()
    await nextTick()
    const preview = document.querySelector<HTMLImageElement>('[role="dialog"] img')!
    expect(preview.src).toBe(image.src)
    expect(preview.style.objectFit).toBe('contain')
    expect(document.querySelector('[role="status"]')?.textContent?.trim())
      .toBe('暂不支持该视频编码或封装格式')
  })

  it('renders a total deadline as terminal and does not retry while still visible', async () => {
    vi.stubGlobal('IntersectionObserver', ImmediateIntersectionObserver)
    document.body.innerHTML = '<div id="app"></div>'
    const loader = {
      load: vi.fn().mockRejectedValue(new VideoCoverDeadlineError()),
    } as unknown as VideoCoverLoader
    app = createApp(VideoCoverGallery, {
      file: { fileId: 'deadline', fileName: 'deadline.mp4' },
      loader,
    })
    app.mount('#app')
    await new Promise(resolve => setTimeout(resolve, 220))
    expect(loader.load).toHaveBeenCalledTimes(1)
    expect(document.querySelector('[role="status"]')?.textContent?.trim()).toBe('生成缩略图超过总时限')
    await new Promise(resolve => setTimeout(resolve, 250))
    expect(loader.load).toHaveBeenCalledTimes(1)
    const retry = document.querySelector<HTMLButtonElement>('.gyvc__error button')!
    retry.click()
    retry.click()
    expect(loader.load).toHaveBeenCalledTimes(2)
  })

  it('uses the real scroll body, starts only when visible, and aborts offscreen work', async () => {
    vi.stubGlobal('IntersectionObserver', ManualIntersectionObserver)
    document.body.innerHTML = '<div id="scroll"><div id="app"></div></div>'
    const scrollTarget = document.querySelector<HTMLElement>('#scroll')!
    let capturedSignal: AbortSignal | undefined
    const load = vi.fn((_file: unknown, signal: AbortSignal, _onFrame?: unknown, _visibility?: () => string) => {
      capturedSignal = signal
      return new Promise<CoverFrame[]>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new DOMException('cancelled', 'AbortError')), { once: true })
      })
    })
    const loader = { load } as unknown as VideoCoverLoader

    app = createApp(VideoCoverGallery, {
      file: { fileId: 'file-fixture', fileName: 'fixture.mp4' },
      loader,
      scrollTarget,
    })
    app.mount('#app')
    const gallery = document.querySelector<HTMLElement>('.gyvc')!
    vi.spyOn(scrollTarget, 'getBoundingClientRect').mockReturnValue({
      top: 0,
      bottom: 100,
      left: 0,
      right: 100,
      width: 100,
      height: 100,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    })
    let galleryTop = 110
    vi.spyOn(gallery, 'getBoundingClientRect').mockImplementation(() => ({
      top: galleryTop,
      bottom: galleryTop + 80,
      left: 0,
      right: 100,
      width: 100,
      height: 80,
      x: 0,
      y: galleryTop,
      toJSON: () => ({}),
    }))
    const observer = ManualIntersectionObserver.latest!

    expect(observer.root).toBe(scrollTarget)
    expect(observer.rootMargin).toBe('160px 0px')
    await new Promise(resolve => setTimeout(resolve, 180))
    expect(load).not.toHaveBeenCalled()

    // A near-viewport item is prefetched after the scroll debounce.
    observer.emit(true)
    await new Promise(resolve => setTimeout(resolve, 180))
    expect(load).toHaveBeenCalledTimes(1)
    expect(capturedSignal?.aborted).toBe(false)
    const visibility = load.mock.calls[0]?.[3] as (() => string) | undefined
    expect(visibility?.()).toBe('preload')

    galleryTop = 20
    scrollTarget.dispatchEvent(new Event('scroll'))
    await new Promise(resolve => setTimeout(resolve, 180))
    expect(visibility?.()).toBe('visible')

    galleryTop = 400
    observer.emit(false)
    expect(capturedSignal?.aborted).toBe(false)
    await new Promise(resolve => setTimeout(resolve, 180))
    expect(capturedSignal?.aborted).toBe(true)
  })
})
