import { afterEach, describe, expect, it, vi } from 'vitest'
import { FileListEnhancer } from '@/dom/fileListEnhancer'
import type { NetworkBridge, FileListScope } from './authCapture'
import type { VideoFileRecord } from '@/types/guangya'
import { VideoThumbnailController } from './videoThumbnailController'

class PassiveIntersectionObserver implements IntersectionObserver {
  readonly root: Element | Document | null
  readonly rootMargin: string
  readonly thresholds: readonly number[]
  constructor(_callback: IntersectionObserverCallback, options: IntersectionObserverInit = {}) {
    this.root = options.root ?? null
    this.rootMargin = options.rootMargin ?? '0px'
    this.thresholds = [0]
  }
  disconnect(): void {}
  observe(): void {}
  takeRecords(): IntersectionObserverEntry[] { return [] }
  unobserve(): void {}
}

async function flushFrame(): Promise<void> {
  await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
  await Promise.resolve()
}

const originalUrl = window.location.href

afterEach(() => {
  history.replaceState(null, '', originalUrl)
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
})

describe('video thumbnail SPA route integration', () => {
  it('replays a completed directory snapshot and remounts galleries after back/forward traversal', async () => {
    vi.stubGlobal('IntersectionObserver', PassiveIntersectionObserver)
    const routeA = `${location.origin}/#/home/all/100-Videos`
    const routeB = `${location.origin}/#/home/all/200-Other`
    history.replaceState(null, '', routeA)
    const video: VideoFileRecord = { fileId: 'video-a', fileName: 'a.mp4', listIndex: 0 }
    let activeListener: ((files: VideoFileRecord[]) => void) | undefined
    const snapshots = new Map([[`${routeA}\n100`, [video]]])
    const subscribe = vi.fn((listener: (files: VideoFileRecord[]) => void, scope: FileListScope = {}) => {
      activeListener = listener
      const cached = snapshots.get(`${scope.route}\n${scope.directory}`)
      if (cached)
        listener(cached.map(file => ({ ...file })))
      return () => {
        if (activeListener === listener) activeListener = undefined
      }
    })
    const bridge: NetworkBridge = {
      requestJson: vi.fn(),
      waitUntilReady: vi.fn(),
      dispose: vi.fn(),
      subscribe,
      getCurrentFiles: vi.fn(scope => snapshots.get(`${scope?.route}\n${scope?.directory}`)?.map(file => ({ ...file })) ?? []),
    }
    const refresh = vi.fn(() => true)
    const controller = new VideoThumbnailController({
      bridge,
      initialEnabled: true,
      targetWindow: window,
      refresh,
      apiFactory: () => ({
        clearEphemeralUrls: vi.fn(),
        getPlaybackCandidates: vi.fn().mockResolvedValue([]),
        getPlaybackSourceForCandidate: vi.fn(),
      }),
      schedulerFactory: () => ({ run: <T>(_signal: AbortSignal | undefined, task: () => Promise<T>) => task() }),
      virtualizerFactory: () => ({ install: vi.fn(() => false), dispose: vi.fn(), resize: vi.fn(() => false) }),
      enhancerFactory: (nextBridge, loader, virtualizer) => new FileListEnhancer(nextBridge, loader, virtualizer),
    })

    document.body.innerHTML = `
      <div data-ui="file-list"><div data-ui="file-list-table" data-slot="body" role="list">
        <div data-ui="file-list-table" data-slot="row" role="listitem">
          <div data-ui="file-list-table" data-slot="titleCell"><div data-slot="label"><span title="a.mp4">a.mp4</span></div></div>
        </div>
      </div></div>`
    await flushFrame()
    expect(document.querySelector('[data-guangya-video-covers="mounted"]')).not.toBeNull()

    history.pushState(null, '', routeB)
    await flushFrame()
    document.body.innerHTML = '<div data-ui="file-list"><div data-ui="file-list-grid"></div></div>'
    await flushFrame()

    history.back()
    await vi.waitFor(() => expect(location.href).toBe(routeA))
    document.body.innerHTML = `
      <div data-ui="file-list"><div data-ui="file-list-table" data-slot="body" role="list">
        <div data-ui="file-list-table" data-slot="row" role="listitem">
          <div data-ui="file-list-table" data-slot="titleCell"><div data-slot="label"><span title="a.mp4">a.mp4</span></div></div>
        </div>
      </div></div>`
    await flushFrame()
    await flushFrame()

    expect(subscribe.mock.calls.some(([, scope]) => scope?.route === routeA && scope.directory === '100')).toBe(true)
    expect(document.querySelector('[data-guangya-video-covers="mounted"]')).not.toBeNull()
    // Only the uncached intermediate route needs a refresh. Returning to A
    // must replay its exact snapshot without another refresh.
    expect(refresh).toHaveBeenCalledOnce()
    controller.dispose()
  })

  it('restarts after pushState without hashchange and the new scoped enhancer mounts list galleries', async () => {
    vi.stubGlobal('IntersectionObserver', PassiveIntersectionObserver)
    history.replaceState(null, '', '/#/home/all')
    document.body.innerHTML = '<div data-ui="file-list"><div data-ui="file-list-grid"></div></div>'

    let currentListener: ((files: VideoFileRecord[]) => void) | undefined
    const scopes: FileListScope[] = []
    const unsubscribed: number[] = []
    const bridge: NetworkBridge = {
      requestJson: vi.fn(),
      waitUntilReady: vi.fn(),
      dispose: vi.fn(),
      getCurrentFiles: vi.fn(() => []),
      subscribe: (listener, scope = {}) => {
        const index = scopes.push(scope) - 1
        currentListener = listener
        return () => {
          unsubscribed.push(index)
          if (currentListener === listener) currentListener = undefined
        }
      },
    }
    const virtualizers: Array<{ install: ReturnType<typeof vi.fn>, dispose: ReturnType<typeof vi.fn>, resize: ReturnType<typeof vi.fn> }> = []
    const refresh = vi.fn((_signal?: AbortSignal) => true)
    const controller = new VideoThumbnailController({
      bridge,
      initialEnabled: true,
      targetWindow: window,
      refresh,
      apiFactory: () => ({
        clearEphemeralUrls: vi.fn(),
        getPlaybackCandidates: vi.fn().mockResolvedValue([]),
        getPlaybackSourceForCandidate: vi.fn(),
      }),
      schedulerFactory: () => ({
        run: <T>(_signal: AbortSignal | undefined, task: () => Promise<T>) => task(),
      }),
      virtualizerFactory: () => {
        const value = { install: vi.fn(() => true), dispose: vi.fn(), resize: vi.fn(() => false) }
        virtualizers.push(value)
        return value
      },
      enhancerFactory: (nextBridge, loader, virtualizer) => new FileListEnhancer(nextBridge, loader, virtualizer),
    })

    const firstRefreshSignal = refresh.mock.calls[0]?.[0] as AbortSignal
    expect(scopes).toEqual([{
      route: expect.stringContaining('#/home/all'),
      directory: 'root',
    }])

    // React navigation uses pushState and emits no hashchange. This exercises
    // the production observeLocationChanges history bridge, not a fake callback.
    history.pushState(null, '', '/#/home/video')
    await flushFrame()
    expect(firstRefreshSignal.aborted).toBe(true)
    expect(unsubscribed).toContain(0)
    expect(virtualizers[0]!.dispose).toHaveBeenCalledOnce()
    expect(scopes).toHaveLength(2)
    expect(scopes[1]).toEqual({
      route: expect.stringContaining('#/home/video'),
      directory: 'root',
    })

    document.body.innerHTML = `
      <div data-ui="file-list">
        <div data-ui="file-list-table" data-slot="body" role="list">
          <div data-ui="file-list-table" data-slot="row" role="listitem">
            <div data-ui="file-list-table" data-slot="titleCell">
              <div data-slot="label"><span title="video-0.mp4">video-0.mp4</span></div>
            </div>
          </div>
        </div>
      </div>`
    const files = Array.from({ length: 100 }, (_, index): VideoFileRecord => ({
      fileId: `video-${index}`,
      fileName: `video-${index}.mp4`,
      listIndex: index,
    }))
    currentListener?.(files)
    await flushFrame()

    expect(document.querySelector('[data-guangya-video-covers="mounted"]')).not.toBeNull()
    controller.dispose()
  })
})
