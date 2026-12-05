import { afterEach, describe, expect, it, vi } from 'vitest'
import type { NetworkBridge } from '@/bridge/networkBridge'
import type { VideoCoverLoader } from '@/services/videoCoverLoader'
import type { VideoFileRecord } from '@/types/guangya'
import type { VirtualItemSizeChange } from '@/dom/fileListVirtualizerBridge'
import { FileListEnhancer, extractRowFileName, isListMode } from './fileListEnhancer'

class PassiveIntersectionObserver implements IntersectionObserver {
  static roots: Array<Element | Document | null> = []

  readonly root: Element | Document | null
  readonly rootMargin: string
  readonly thresholds: readonly number[]

  constructor(_callback: IntersectionObserverCallback, options: IntersectionObserverInit = {}) {
    this.root = options.root ?? null
    this.rootMargin = options.rootMargin ?? '0px'
    this.thresholds = Array.isArray(options.threshold) ? options.threshold : [options.threshold ?? 0]
    PassiveIntersectionObserver.roots.push(this.root)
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

function fakeBridge(): { bridge: NetworkBridge, publish: (files: VideoFileRecord[]) => void } {
  let listener: ((files: VideoFileRecord[]) => void) | undefined
  return {
    bridge: {
      requestJson: async () => ({}),
      subscribe: (next) => {
        listener = next
        return () => { listener = undefined }
      },
      waitUntilReady: async () => undefined,
      dispose: () => undefined,
    },
    publish: files => listener?.(files),
  }
}

const originalUrl = window.location.href

afterEach(() => {
  PassiveIntersectionObserver.roots = []
  history.replaceState(null, '', originalUrl)
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
})

describe('Guangya list DOM matching', () => {
  it('uses stable data slots and an exact title', () => {
    document.body.innerHTML = `
      <div data-ui="file-list">
        <div data-ui="file-list-table" data-slot="row" role="listitem">
          <div data-ui="file-list-table" data-slot="titleCell">
            <div data-slot="label"><span title="sample video.mp4">sample video.mp4</span></div>
          </div>
        </div>
      </div>`
    const list = document.querySelector('[data-ui="file-list"]')!
    const row = document.querySelector('[role="listitem"]')!
    expect(isListMode(list)).toBe(true)
    expect(extractRowFileName(row)).toBe('sample video.mp4')
  })

  it('does not treat grid-only rendering as list mode', () => {
    document.body.innerHTML = '<div data-ui="file-list"><div data-ui="file-list-grid"></div></div>'
    expect(isListMode(document)).toBe(false)
  })

  it('subscribes to both the route and parsed directory id', () => {
    history.replaceState(null, '', '/#/home/all/123-Temp2/456-Temp')
    const subscribe = vi.fn(() => () => undefined)
    const bridge: NetworkBridge = {
      requestJson: async () => ({}),
      subscribe,
      waitUntilReady: async () => undefined,
      dispose: () => undefined,
    }
    const enhancer = new FileListEnhancer(bridge, { load: vi.fn() } as unknown as VideoCoverLoader)

    enhancer.start()

    expect(subscribe).toHaveBeenCalledWith(expect.any(Function), {
      route: window.location.href,
      directory: '456',
    })
    enhancer.dispose()
  })

  it('passes the actual table body as the gallery visibility root', async () => {
    vi.stubGlobal('IntersectionObserver', PassiveIntersectionObserver)
    document.body.innerHTML = `
      <div data-ui="file-list">
        <div data-ui="file-list-table" data-slot="body" role="list">
          <div data-ui="file-list-table" data-slot="row" role="listitem">
            <div data-ui="file-list-table" data-slot="titleCell">
              <div data-slot="label"><span title="a.mp4">a.mp4</span></div>
            </div>
          </div>
        </div>
      </div>`
    const { bridge, publish } = fakeBridge()
    const loader = { load: vi.fn() } as unknown as VideoCoverLoader
    const enhancer = new FileListEnhancer(bridge, loader)
    enhancer.start()
    publish([{ fileId: 'file-a', fileName: 'a.mp4', listIndex: 0 }])
    await flushFrame()

    const body = document.querySelector('[data-slot="body"]')
    expect(PassiveIntersectionObserver.roots).toContain(body)
    enhancer.dispose()
  })

  it('remounts a virtualized React row when its title/text is reused', async () => {
    vi.stubGlobal('IntersectionObserver', PassiveIntersectionObserver)
    document.body.innerHTML = `
      <div data-ui="file-list">
        <div data-ui="file-list-table" data-slot="row" role="listitem">
          <div data-ui="file-list-table" data-slot="titleCell">
            <div data-slot="label"><span title="a.mp4">a.mp4</span></div>
          </div>
        </div>
      </div>`
    const { bridge, publish } = fakeBridge()
    const loader = { load: vi.fn() } as unknown as VideoCoverLoader
    const virtualizer = { resize: vi.fn(() => true) }
    const enhancer = new FileListEnhancer(bridge, loader, virtualizer)
    enhancer.start()
    publish([
      { fileId: 'file-a', fileName: 'a.mp4', listIndex: 0, modifiedAt: '1' },
      { fileId: 'file-b', fileName: 'b.mp4', listIndex: 1, modifiedAt: '2' },
    ])
    await flushFrame()

    const row = document.querySelector<HTMLElement>('[role="listitem"]')!
    const firstHost = row.querySelector<HTMLElement>('[data-guangya-video-covers="mounted"]')
    expect(firstHost).not.toBeNull()
    expect(firstHost?.parentElement).toBe(row)
    expect(firstHost?.dataset.layout).toBe('full')
    expect(row.style.height).toBe('216px')
    expect(row.style.gridTemplateRows).toBe('56px 160px')

    const label = row.querySelector<HTMLElement>('[data-slot="label"] span')!
    label.title = 'b.mp4'
    label.firstChild!.textContent = 'b.mp4'
    await Promise.resolve()
    await flushFrame()

    const secondHost = row.querySelector<HTMLElement>('[data-guangya-video-covers="mounted"]')
    expect(secondHost).not.toBeNull()
    expect(secondHost).not.toBe(firstHost)
    expect(secondHost?.parentElement).toBe(row)
    expect(secondHost?.dataset.layout).toBe('full')
    enhancer.dispose()
    expect(row.style.height).toBe('')
    expect(row.style.gridTemplateRows).toBe('')
  })

  it('keeps the mounted gallery when the same file ID receives its native renamed title', async () => {
    vi.stubGlobal('IntersectionObserver', PassiveIntersectionObserver)
    document.body.innerHTML = `
      <div data-ui="file-list">
        <div data-ui="file-list-table" data-slot="row" role="listitem">
          <div data-ui="file-list-table" data-slot="titleCell">
            <div data-slot="label"><span title="before.mkv">before.mkv</span></div>
          </div>
        </div>
      </div>`
    const { bridge, publish } = fakeBridge()
    const loader = { load: vi.fn() } as unknown as VideoCoverLoader
    const enhancer = new FileListEnhancer(bridge, loader, { resize: vi.fn(() => true) })
    enhancer.start()
    publish([{ fileId: 'same-video', fileName: 'before.mkv', listIndex: 0, gcid: 'content' }])
    await flushFrame()

    const row = document.querySelector<HTMLElement>('[role="listitem"]')!
    const firstHost = row.querySelector<HTMLElement>('[data-guangya-video-covers="mounted"]')
    const label = row.querySelector<HTMLElement>('[data-slot="label"] span')!
    label.title = 'after.mkv'
    label.textContent = 'after.mkv'
    publish([{ fileId: 'same-video', fileName: 'after.mkv', listIndex: 0, gcid: 'content' }])
    await flushFrame()

    expect(row.querySelector('[data-guangya-video-covers="mounted"]')).toBe(firstHost)
    expect(row.dataset.guangyaVideoCoverLayout).toBe('expanded')
    enhancer.dispose()
  })

  it('falls back to the compact title-cell layout when the virtualizer bridge is unavailable', async () => {
    vi.stubGlobal('IntersectionObserver', PassiveIntersectionObserver)
    document.body.innerHTML = `
      <div data-ui="file-list">
        <div data-ui="file-list-table" data-slot="row" role="listitem">
          <div data-ui="file-list-table" data-slot="titleCell">
            <div data-slot="label"><span title="a.mp4">a.mp4</span></div>
          </div>
        </div>
      </div>`
    const { bridge, publish } = fakeBridge()
    const loader = { load: vi.fn() } as unknown as VideoCoverLoader
    const enhancer = new FileListEnhancer(bridge, loader, { resize: vi.fn(() => false) })
    enhancer.start()
    publish([{ fileId: 'file-a', fileName: 'a.mp4', listIndex: 0 }])
    await flushFrame()

    const row = document.querySelector<HTMLElement>('[role="listitem"]')!
    const host = row.querySelector<HTMLElement>('[data-guangya-video-covers]')!
    expect(host.dataset.layout).toBe('compact')
    expect(host.parentElement?.getAttribute('data-slot')).toBe('titleCell')
    expect(row.style.height).toBe('')
    enhancer.dispose()
  })

  it('restores stale and active virtual item sizes across publications and disposal', async () => {
    vi.stubGlobal('IntersectionObserver', PassiveIntersectionObserver)
    document.body.innerHTML = `
      <div data-ui="file-list">
        <div data-ui="file-list-table" data-slot="row" role="listitem">
          <div data-ui="file-list-table" data-slot="titleCell">
            <div data-slot="label"><span title="a.mp4">a.mp4</span></div>
          </div>
        </div>
      </div>`
    const { bridge, publish } = fakeBridge()
    const loader = { load: vi.fn() } as unknown as VideoCoverLoader
    const resize = vi.fn((_row: HTMLElement, _changes: VirtualItemSizeChange[]) => true)
    const enhancer = new FileListEnhancer(bridge, loader, { resize })
    enhancer.start()

    publish([{ fileId: 'file-a', fileName: 'a.mp4', listIndex: 1 }])
    await flushFrame()
    const label = document.querySelector<HTMLElement>('[data-slot="label"] span')!
    label.title = 'b.mp4'
    label.textContent = 'b.mp4'
    publish([{ fileId: 'file-b', fileName: 'b.mp4', listIndex: 2 }])
    await flushFrame()

    expect(resize.mock.calls.some(([, changes]) => changes.some(
      (change: { index: number, size: number }) => change.index === 1 && change.size === 62,
    ))).toBe(true)
    expect(resize.mock.calls.some(([, changes]) => changes.some(
      (change: { index: number, size: number }) => change.index === 2 && change.size === 222,
    ))).toBe(true)

    enhancer.dispose()
    expect(resize.mock.calls[resize.mock.calls.length - 1]?.[1]).toEqual([{ index: 2, size: 62 }])
  })

  it('normalizes a recycled parent-folder virtualizer before mounting any new videos', async () => {
    vi.stubGlobal('IntersectionObserver', PassiveIntersectionObserver)
    document.body.innerHTML = `
      <div data-ui="file-list">
        <div data-ui="file-list-table" data-slot="row" role="listitem">
          <div data-ui="file-list-table" data-slot="titleCell">
            <div data-slot="label"><span title="HHHH">HHHH</span></div>
          </div>
        </div>
      </div>`
    const { bridge } = fakeBridge()
    const loader = { load: vi.fn() } as unknown as VideoCoverLoader
    const resize = vi.fn(() => true)
    const enhancer = new FileListEnhancer(bridge, loader, { resize })

    enhancer.start()
    await flushFrame()

    expect(resize).toHaveBeenCalledWith(
      expect.any(HTMLElement),
      [],
      { normalizeCurrent: true },
    )
    const row = document.querySelector<HTMLElement>('[role="listitem"]')!
    expect(row.querySelector('[data-guangya-video-covers]')).toBeNull()
    expect(row.style.height).toBe('')
    expect(row.dataset.guangyaVideoCoverLayout).toBeUndefined()
    enhancer.dispose()
  })

  it('re-normalizes when React reapplies a stale virtual row transform after the first parent scan', async () => {
    vi.stubGlobal('IntersectionObserver', PassiveIntersectionObserver)
    document.body.innerHTML = `
      <div data-ui="file-list">
        <div class="virtual-inner" style="height:124px">
          <div data-ui="file-list-table" data-slot="row" role="listitem" style="transform:translateY(0px)">
            <div data-ui="file-list-table" data-slot="titleCell"><div data-slot="label"><span title="HHHH">HHHH</span></div></div>
          </div>
          <div data-ui="file-list-table" data-slot="row" role="listitem" style="transform:translateY(62px)">
            <div data-ui="file-list-table" data-slot="titleCell"><div data-slot="label"><span title="Temp">Temp</span></div></div>
          </div>
        </div>
      </div>`
    const { bridge } = fakeBridge()
    const loader = { load: vi.fn() } as unknown as VideoCoverLoader
    const resize = vi.fn(() => true)
    const enhancer = new FileListEnhancer(bridge, loader, { resize })
    enhancer.start()
    await flushFrame()
    resize.mockClear()

    const rows = document.querySelectorAll<HTMLElement>('[role="listitem"]')
    rows[1]!.style.transform = 'translateY(222px)'
    rows[0]!.parentElement!.style.height = '284px'
    await Promise.resolve()
    await flushFrame()

    expect(resize).toHaveBeenCalledWith(
      rows[0],
      [],
      { normalizeCurrent: true },
    )
    enhancer.dispose()
  })

  it('keeps videos in the parent directory expanded while normalizing folder rows', async () => {
    vi.stubGlobal('IntersectionObserver', PassiveIntersectionObserver)
    document.body.innerHTML = `
      <div data-ui="file-list">
        <div data-ui="file-list-table" data-slot="row" role="listitem">
          <div data-ui="file-list-table" data-slot="titleCell"><div data-slot="label"><span title="HHHH">HHHH</span></div></div>
        </div>
        <div data-ui="file-list-table" data-slot="row" role="listitem">
          <div data-ui="file-list-table" data-slot="titleCell"><div data-slot="label"><span title="parent.mp4">parent.mp4</span></div></div>
        </div>
      </div>`
    const { bridge, publish } = fakeBridge()
    const loader = { load: vi.fn() } as unknown as VideoCoverLoader
    const resize = vi.fn(() => true)
    const enhancer = new FileListEnhancer(bridge, loader, { resize })

    enhancer.start()
    publish([{ fileId: 'parent-video', fileName: 'parent.mp4', listIndex: 1 }])
    await flushFrame()

    expect(resize).toHaveBeenLastCalledWith(
      expect.any(HTMLElement),
      [{ index: 1, size: 222 }],
      { normalizeCurrent: true },
    )
    const rows = document.querySelectorAll<HTMLElement>('[role="listitem"]')
    expect(rows[0]?.querySelector('[data-guangya-video-covers]')).toBeNull()
    expect(rows[0]?.style.height).toBe('')
    expect(rows[1]?.dataset.guangyaVideoCoverLayout).toBe('expanded')
    expect(rows[1]?.querySelector('[data-guangya-video-covers]')).not.toBeNull()
    enhancer.dispose()
  })

  it('ignores a late child response after a fast return to a folder-only parent', async () => {
    vi.stubGlobal('IntersectionObserver', PassiveIntersectionObserver)
    const subscribers: Array<(files: VideoFileRecord[]) => void> = []
    const bridge: NetworkBridge = {
      requestJson: async () => ({}),
      subscribe: (listener) => {
        subscribers.push(listener)
        return () => undefined
      },
      waitUntilReady: async () => undefined,
      dispose: () => undefined,
    }
    const loader = { load: vi.fn() } as unknown as VideoCoverLoader
    const childResize = vi.fn(() => true)
    document.body.innerHTML = `
      <div data-ui="file-list"><div data-ui="file-list-table" data-slot="row" role="listitem">
        <div data-ui="file-list-table" data-slot="titleCell"><div data-slot="label"><span title="child.mp4">child.mp4</span></div></div>
      </div></div>`
    const child = new FileListEnhancer(bridge, loader, { resize: childResize })
    child.start()
    subscribers[0]?.([{ fileId: 'child-video', fileName: 'child.mp4', listIndex: 0 }])
    await flushFrame()
    child.dispose()

    document.body.innerHTML = `
      <div data-ui="file-list"><div data-ui="file-list-table" data-slot="row" role="listitem">
        <div data-ui="file-list-table" data-slot="titleCell"><div data-slot="label"><span title="HHHH">HHHH</span></div></div>
      </div></div>`
    const parentResize = vi.fn(() => true)
    const parent = new FileListEnhancer(bridge, loader, { resize: parentResize })
    parent.start()
    subscribers[0]?.([{ fileId: 'late-child-video', fileName: 'HHHH', listIndex: 0 }])
    await flushFrame()

    expect(parentResize).toHaveBeenCalledWith(
      expect.any(HTMLElement),
      [],
      { normalizeCurrent: true },
    )
    const parentRow = document.querySelector<HTMLElement>('[role="listitem"]')!
    expect(parentRow.querySelector('[data-guangya-video-covers]')).toBeNull()
    expect(parentRow.style.height).toBe('')
    parent.dispose()
  })

  it('does not mount a gallery without the stable title cell target', async () => {
    vi.stubGlobal('IntersectionObserver', PassiveIntersectionObserver)
    document.body.innerHTML = `
      <div data-ui="file-list">
        <div data-ui="file-list-table" data-slot="row" role="listitem">
          <div data-slot="label"><span title="a.mp4">a.mp4</span></div>
        </div>
      </div>`
    const { bridge, publish } = fakeBridge()
    const loader = { load: vi.fn() } as unknown as VideoCoverLoader
    const enhancer = new FileListEnhancer(bridge, loader)
    enhancer.start()
    publish([{ fileId: 'file-a', fileName: 'a.mp4', modifiedAt: '1' }])
    await flushFrame()

    expect(document.querySelector('[data-guangya-video-covers]')).toBeNull()
    enhancer.dispose()
  })
})
