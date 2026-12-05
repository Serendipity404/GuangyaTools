import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  BASE_VIRTUAL_ITEM_SIZE,
  EXPANDED_VIRTUAL_ITEM_SIZE,
  FileListVirtualizerBridge,
  installPageVirtualizerBridge,
} from './fileListVirtualizerBridge'

function createRow(
  count = 3,
  virtualItems: Array<{ index: number, size: number }> = [],
): { row: HTMLElement, resizeItem: ReturnType<typeof vi.fn> } {
  document.body.innerHTML = `
    <div data-ui="file-list-table" data-slot="row" role="listitem"></div>
  `
  const row = document.querySelector<HTMLElement>('[role="listitem"]')!
  const resizeItem = vi.fn()
  const virtualizer = {
    options: { count },
    resizeItem,
    getVirtualItems: () => virtualItems,
    getTotalSize: () => count * BASE_VIRTUAL_ITEM_SIZE,
  }
  Object.defineProperty(row, '__reactFiber$fixture', {
    configurable: true,
    enumerable: true,
    value: {
      memoizedState: {
        memoizedState: virtualizer,
        next: null,
      },
      return: null,
    },
  })
  return { row, resizeItem }
}

function disposeInstalledBridge(): void {
  const bridge = new FileListVirtualizerBridge()
  bridge.install()
  bridge.dispose()
}

afterEach(() => {
  disposeInstalledBridge()
  document.documentElement.removeAttribute('data-guangya-vc-known-expanded-indices')
  document.body.innerHTML = ''
})

describe('file-list main-world virtualizer bridge', () => {
  it('finds the virtualizer in React Fiber hooks and applies allowlisted sizes', () => {
    const { row, resizeItem } = createRow()
    installPageVirtualizerBridge()
    const bridge = new FileListVirtualizerBridge()

    expect(bridge.resize(row, [
      { index: 0, size: EXPANDED_VIRTUAL_ITEM_SIZE },
      { index: 2, size: BASE_VIRTUAL_ITEM_SIZE },
    ])).toBe(true)
    expect(resizeItem).toHaveBeenNthCalledWith(1, 0, 222)
    expect(resizeItem).toHaveBeenNthCalledWith(2, 2, 62)
  })

  it('normalizes a stale expanded measurement when a new folder-only directory has no video changes', () => {
    const { row, resizeItem } = createRow(2, [
      { index: 0, size: EXPANDED_VIRTUAL_ITEM_SIZE },
      { index: 1, size: BASE_VIRTUAL_ITEM_SIZE },
    ])
    installPageVirtualizerBridge()
    const bridge = new FileListVirtualizerBridge()

    expect(bridge.resize(row, [], { normalizeCurrent: true })).toBe(true)
    expect(resizeItem).toHaveBeenCalledOnce()
    expect(resizeItem).toHaveBeenCalledWith(0, BASE_VIRTUAL_ITEM_SIZE)
  })

  it('keeps explicit video indices expanded while normalizing unrelated stale items without duplicate writes', () => {
    const { row, resizeItem } = createRow(3, [
      { index: 0, size: EXPANDED_VIRTUAL_ITEM_SIZE },
      { index: 1, size: EXPANDED_VIRTUAL_ITEM_SIZE },
      { index: 2, size: BASE_VIRTUAL_ITEM_SIZE },
    ])
    installPageVirtualizerBridge()
    const bridge = new FileListVirtualizerBridge()

    expect(bridge.resize(row, [
      { index: 0, size: EXPANDED_VIRTUAL_ITEM_SIZE },
      { index: 2, size: BASE_VIRTUAL_ITEM_SIZE },
    ], { normalizeCurrent: true })).toBe(true)
    expect(resizeItem).toHaveBeenCalledOnce()
    expect(resizeItem).toHaveBeenCalledWith(1, BASE_VIRTUAL_ITEM_SIZE)
  })

  it('retries normalization after React reapplies an old measurement asynchronously', () => {
    vi.useFakeTimers()
    try {
      const virtualItems = [{ index: 0, size: BASE_VIRTUAL_ITEM_SIZE }]
      const { row, resizeItem } = createRow(1, virtualItems)
      installPageVirtualizerBridge()
      const bridge = new FileListVirtualizerBridge()
      expect(bridge.resize(row, [], { normalizeCurrent: true })).toBe(true)
      expect(resizeItem).not.toHaveBeenCalled()

      row.remove()
      virtualItems[0]!.size = EXPANDED_VIRTUAL_ITEM_SIZE
      vi.advanceTimersByTime(200)

      expect(resizeItem).toHaveBeenCalledWith(0, BASE_VIRTUAL_ITEM_SIZE)
    }
    finally {
      vi.useRealTimers()
    }
  })

  it('restores a known expanded index even when it is offscreen in the next directory generation', () => {
    const first = createRow(3)
    installPageVirtualizerBridge()
    const childBridge = new FileListVirtualizerBridge()
    expect(childBridge.resize(first.row, [{ index: 2, size: EXPANDED_VIRTUAL_ITEM_SIZE }])).toBe(true)
    childBridge.dispose()

    const parent = createRow(3, [{ index: 0, size: BASE_VIRTUAL_ITEM_SIZE }])
    installPageVirtualizerBridge()
    const parentBridge = new FileListVirtualizerBridge()
    expect(parentBridge.resize(parent.row, [], { normalizeCurrent: true })).toBe(true)
    expect(parent.resizeItem).toHaveBeenCalledWith(2, BASE_VIRTUAL_ITEM_SIZE)
  })

  it('ignores remembered cleanup indices outside a smaller parent directory count', () => {
    const first = createRow(100)
    installPageVirtualizerBridge()
    const childBridge = new FileListVirtualizerBridge()
    expect(childBridge.resize(first.row, [{ index: 50, size: EXPANDED_VIRTUAL_ITEM_SIZE }])).toBe(true)
    childBridge.dispose()

    const parent = createRow(2, [{ index: 0, size: EXPANDED_VIRTUAL_ITEM_SIZE }])
    installPageVirtualizerBridge()
    const parentBridge = new FileListVirtualizerBridge()
    expect(parentBridge.resize(parent.row, [], { normalizeCurrent: true })).toBe(true)
    expect(parent.resizeItem).toHaveBeenCalledWith(0, BASE_VIRTUAL_ITEM_SIZE)
  })

  it('cancels queued normalization retries when the bridge is disposed', () => {
    vi.useFakeTimers()
    try {
      const virtualItems = [{ index: 0, size: BASE_VIRTUAL_ITEM_SIZE }]
      const { row, resizeItem } = createRow(1, virtualItems)
      installPageVirtualizerBridge()
      const bridge = new FileListVirtualizerBridge()
      expect(bridge.resize(row, [{ index: 0, size: EXPANDED_VIRTUAL_ITEM_SIZE }], { normalizeCurrent: true })).toBe(true)
      expect(resizeItem).toHaveBeenCalledWith(0, EXPANDED_VIRTUAL_ITEM_SIZE)
      resizeItem.mockClear()

      bridge.dispose()
      vi.advanceTimersByTime(600)

      expect(resizeItem).not.toHaveBeenCalled()
    }
    finally {
      vi.useRealTimers()
    }
  })

  it('normalizes paginated current items and still expands a requested off-screen video index', () => {
    const { row, resizeItem } = createRow(100, [
      { index: 50, size: EXPANDED_VIRTUAL_ITEM_SIZE },
      { index: 51, size: EXPANDED_VIRTUAL_ITEM_SIZE },
    ])
    installPageVirtualizerBridge()
    const bridge = new FileListVirtualizerBridge()

    expect(bridge.resize(row, [
      { index: 50, size: EXPANDED_VIRTUAL_ITEM_SIZE },
      { index: 99, size: EXPANDED_VIRTUAL_ITEM_SIZE },
    ], { normalizeCurrent: true })).toBe(true)
    expect(resizeItem.mock.calls).toEqual([
      [51, BASE_VIRTUAL_ITEM_SIZE],
      [99, EXPANDED_VIRTUAL_ITEM_SIZE],
    ])
  })

  it('rejects malformed, out-of-range, and non-row requests', () => {
    const { row, resizeItem } = createRow(1)
    installPageVirtualizerBridge()
    const bridge = new FileListVirtualizerBridge()

    expect(bridge.resize(row, [{ index: 1, size: EXPANDED_VIRTUAL_ITEM_SIZE }])).toBe(false)
    expect(bridge.resize(row, [{ index: -1, size: BASE_VIRTUAL_ITEM_SIZE }])).toBe(false)
    expect(bridge.resize(row, [{ index: 0, size: 100 as typeof BASE_VIRTUAL_ITEM_SIZE }])).toBe(false)
    expect(bridge.resize(row, [{ index: 0, size: 198 as typeof BASE_VIRTUAL_ITEM_SIZE }])).toBe(false)
    expect(bridge.resize(document.body, [{ index: 0, size: BASE_VIRTUAL_ITEM_SIZE }])).toBe(false)
    expect(resizeItem).not.toHaveBeenCalled()
  })

  it('removes the page listener and marker on disposal', () => {
    createRow()
    const bridge = new FileListVirtualizerBridge()
    installPageVirtualizerBridge()
    expect(bridge.install()).toBe(true)

    bridge.dispose()

    expect(document.documentElement.hasAttribute('data-guangya-vc-virtualizer-bridge')).toBe(false)
  })
})
