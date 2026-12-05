export const FILE_LIST_ROW_SELECTOR = '[data-ui="file-list-table"][data-slot="row"][role="listitem"]'
export const BASE_VIRTUAL_ITEM_SIZE = 62
export const EXPANDED_VIRTUAL_ITEM_SIZE = 222

const BRIDGE_EVENT = 'guangya-video-covers:virtualizer:v1'
const BRIDGE_MARKER = 'data-guangya-vc-virtualizer-bridge'
const BRIDGE_PAYLOAD = 'data-guangya-vc-virtualizer-payload'
const BRIDGE_RESULT = 'data-guangya-vc-virtualizer-result'
const KNOWN_EXPANDED_INDICES = 'data-guangya-vc-known-expanded-indices'
const MAX_TRACKED_INDICES = 10_000

export interface VirtualItemSizeChange {
  index: number
  size: typeof BASE_VIRTUAL_ITEM_SIZE | typeof EXPANDED_VIRTUAL_ITEM_SIZE
}

export interface VirtualItemResizeOptions {
  normalizeCurrent?: boolean
}

/**
 * This function must stay self-contained: its source is injected into the page's
 * main world because React Fiber properties are hidden from Tampermonkey's world.
 */
export function installPageVirtualizerBridge(): void {
  const eventName = 'guangya-video-covers:virtualizer:v1'
  const markerAttribute = 'data-guangya-vc-virtualizer-bridge'
  const payloadAttribute = 'data-guangya-vc-virtualizer-payload'
  const resultAttribute = 'data-guangya-vc-virtualizer-result'
  const rowSelector = '[data-ui="file-list-table"][data-slot="row"][role="listitem"]'
  const allowedSizes = new Set([62, 222])
  const root = document.documentElement
  if (!root || root.getAttribute(markerAttribute) === 'ready')
    return
  let disposed = false

  type VirtualizerCandidate = {
    options?: { count?: unknown }
    resizeItem(index: number, size: number): void
    getVirtualItems(): unknown[]
    getTotalSize(): number
  }
  type FiberLike = {
    return?: FiberLike | null
    memoizedState?: HookLike | null
  }
  type HookLike = {
    memoizedState?: unknown
    baseState?: unknown
    next?: HookLike | null
  }

  const isVirtualizer = (value: unknown): value is VirtualizerCandidate => {
    if (!value || typeof value !== 'object')
      return false
    const candidate = value as Partial<VirtualizerCandidate>
    return typeof candidate.resizeItem === 'function'
      && typeof candidate.getVirtualItems === 'function'
      && typeof candidate.getTotalSize === 'function'
  }

  const findVirtualizer = (row: HTMLElement): VirtualizerCandidate | undefined => {
    const fiberKey = Object.keys(row).find(key => key.startsWith('__reactFiber$'))
    if (!fiberKey)
      return
    let fiber = (row as unknown as Record<string, FiberLike | undefined>)[fiberKey]
    for (let depth = 0; fiber && depth < 24; depth += 1, fiber = fiber.return ?? undefined) {
      let hook = fiber.memoizedState
      for (let hookIndex = 0; hook && hookIndex < 64; hookIndex += 1, hook = hook.next ?? undefined) {
        if (isVirtualizer(hook.memoizedState))
          return hook.memoizedState
        if (isVirtualizer(hook.baseState))
          return hook.baseState
      }
    }
  }

  const finish = (target: HTMLElement, result: string): void => {
    target.setAttribute(resultAttribute, result)
  }

  const listener = (event: Event): void => {
    const target = event.target
    if (!(target instanceof HTMLElement))
      return

    const rawPayload = target.getAttribute(payloadAttribute)
    target.removeAttribute(payloadAttribute)
    if (!rawPayload || rawPayload.length > 100_000) {
      finish(target, 'invalid')
      return
    }

    let payload: unknown
    try {
      payload = JSON.parse(rawPayload)
    }
    catch {
      finish(target, 'invalid')
      return
    }
    if (!payload || typeof payload !== 'object') {
      finish(target, 'invalid')
      return
    }

    const action = (payload as { action?: unknown }).action
    if (action === 'dispose') {
      if (target !== root) {
        finish(target, 'invalid')
        return
      }
      disposed = true
      document.removeEventListener(eventName, listener, true)
      root.removeAttribute(markerAttribute)
      finish(target, 'disposed')
      return
    }

    if (action !== 'resize' || !target.matches(rowSelector) || !target.isConnected) {
      finish(target, 'invalid')
      return
    }
    const request = payload as { items?: unknown, normalizeCurrent?: unknown }
    const items = request.items
    if (!Array.isArray(items) || items.length > 10_000 || (request.normalizeCurrent !== undefined && typeof request.normalizeCurrent !== 'boolean')) {
      finish(target, 'invalid')
      return
    }
    const virtualizer = findVirtualizer(target)
    if (!virtualizer) {
      finish(target, 'unavailable')
      return
    }
    const count = Number(virtualizer.options?.count)
    const validated: Array<{ index: number, size: number }> = []
    for (const item of items) {
      if (!item || typeof item !== 'object') {
        finish(target, 'invalid')
        return
      }
      const rawIndex = (item as { index?: unknown }).index
      const rawSize = (item as { size?: unknown }).size
      if (typeof rawIndex !== 'number' || typeof rawSize !== 'number') {
        finish(target, 'invalid')
        return
      }
      const index = rawIndex
      const size = rawSize
      if (
        !Number.isSafeInteger(index)
        || index < 0
        || index > 1_000_000
        || !allowedSizes.has(size)
      ) {
        finish(target, 'invalid')
        return
      }
      if (Number.isFinite(count) && count >= 0 && index >= count) {
        // Remembered base-size cleanup from a larger previous directory is
        // harmless here. Ignore it without invalidating valid current changes.
        if (request.normalizeCurrent && size === 62)
          continue
        finish(target, 'invalid')
        return
      }
      validated.push({ index, size })
    }

    try {
      const desired = new Map(validated.map(item => [item.index, item.size]))
      const applyResize = (): void => {
        if (disposed)
          return
        try {
          // React may replace the anchor row while retaining the same virtualizer
          // instance. Keep bounded retries alive even after that row disconnects.
          const currentItems = virtualizer.getVirtualItems()
          const writes = new Map<number, number>()
          if (request.normalizeCurrent) {
            for (const value of currentItems) {
              if (!value || typeof value !== 'object')
                continue
              const item = value as { index?: unknown, size?: unknown }
              const index = Number(item.index)
              const size = Number(item.size)
              if (!Number.isSafeInteger(index) || index < 0 || !Number.isFinite(size))
                continue
              const desiredSize = desired.get(index) ?? 62
              if (size !== desiredSize)
                writes.set(index, desiredSize)
            }
          }
          validated.forEach((item) => {
            const current = currentItems.find((value) => {
              if (!value || typeof value !== 'object') return false
              return Number((value as { index?: unknown }).index) === item.index
            }) as { size?: unknown } | undefined
            if (!request.normalizeCurrent || !current || Number(current.size) !== item.size)
              writes.set(item.index, item.size)
          })
          writes.forEach((size, index) => virtualizer.resizeItem(index, size))
        }
        catch {
          // A fully discarded virtualizer is harmless; the new generation will
          // normalize its own instance on the next bridge request.
        }
      }
      applyResize()
      if (request.normalizeCurrent) {
        window.requestAnimationFrame(applyResize)
        window.setTimeout(applyResize, 160)
        window.setTimeout(applyResize, 500)
      }
      finish(target, 'ok')
    }
    catch {
      finish(target, 'unavailable')
    }
  }

  document.addEventListener(eventName, listener, true)
  root.setAttribute(markerAttribute, 'ready')
}

function readKnownExpandedIndices(root: HTMLElement): Set<number> {
  try {
    const value = JSON.parse(root.getAttribute(KNOWN_EXPANDED_INDICES) ?? '[]')
    if (!Array.isArray(value) || value.length > MAX_TRACKED_INDICES)
      return new Set()
    return new Set(value.filter(index => Number.isSafeInteger(index) && index >= 0 && index <= 1_000_000))
  }
  catch {
    return new Set()
  }
}

function writeKnownExpandedIndices(root: HTMLElement, indices: Set<number>): void {
  const values = [...indices].slice(0, MAX_TRACKED_INDICES)
  if (values.length)
    root.setAttribute(KNOWN_EXPANDED_INDICES, JSON.stringify(values))
  else
    root.removeAttribute(KNOWN_EXPANDED_INDICES)
}

export class FileListVirtualizerBridge {
  private installed = false
  private disposed = false

  install(): boolean {
    if (this.disposed)
      return false
    const root = document.documentElement
    if (!root)
      return false
    if (root.getAttribute(BRIDGE_MARKER) !== 'ready') {
      const script = document.createElement('script')
      script.textContent = `;(${installPageVirtualizerBridge.toString()})();`
      root.append(script)
      script.remove()
    }
    this.installed = root.getAttribute(BRIDGE_MARKER) === 'ready'
    return this.installed
  }

  resize(row: HTMLElement, changes: VirtualItemSizeChange[], options: VirtualItemResizeOptions = {}): boolean {
    if (!this.install() || !row.matches(FILE_LIST_ROW_SELECTOR) || !row.isConnected)
      return false
    const safeChanges = changes.filter(change => Number.isSafeInteger(change.index)
      && change.index >= 0
      && (change.size === BASE_VIRTUAL_ITEM_SIZE || change.size === EXPANDED_VIRTUAL_ITEM_SIZE))
    if (safeChanges.length !== changes.length)
      return false

    const root = document.documentElement
    const knownExpanded = readKnownExpandedIndices(root)
    const mergedChanges = new Map(safeChanges.map(change => [change.index, change]))
    if (options.normalizeCurrent) {
      for (const index of knownExpanded) {
        if (!mergedChanges.has(index))
          mergedChanges.set(index, { index, size: BASE_VIRTUAL_ITEM_SIZE })
      }
    }

    row.removeAttribute(BRIDGE_RESULT)
    row.setAttribute(BRIDGE_PAYLOAD, JSON.stringify({
      action: 'resize',
      items: [...mergedChanges.values()],
      normalizeCurrent: options.normalizeCurrent === true,
    }))
    row.dispatchEvent(new Event(BRIDGE_EVENT))
    const result = row.getAttribute(BRIDGE_RESULT)
    row.removeAttribute(BRIDGE_PAYLOAD)
    row.removeAttribute(BRIDGE_RESULT)
    if (result === 'ok') {
      safeChanges.forEach((change) => {
        if (change.size === EXPANDED_VIRTUAL_ITEM_SIZE)
          knownExpanded.add(change.index)
      })
      writeKnownExpandedIndices(root, knownExpanded)
    }
    return result === 'ok'
  }

  dispose(): void {
    if (this.disposed)
      return
    this.disposed = true
    const root = document.documentElement
    if (!root || !this.installed)
      return
    root.removeAttribute(BRIDGE_RESULT)
    root.setAttribute(BRIDGE_PAYLOAD, JSON.stringify({ action: 'dispose' }))
    root.dispatchEvent(new Event(BRIDGE_EVENT))
    root.removeAttribute(BRIDGE_PAYLOAD)
    root.removeAttribute(BRIDGE_RESULT)
    this.installed = false
  }
}
