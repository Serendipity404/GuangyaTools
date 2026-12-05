import type { App } from 'vue'
import { createApp } from 'vue'
import VideoCoverGallery from '@/components/VideoCoverGallery.vue'
import type { NetworkBridge } from '@/bridge/networkBridge'
import {
  BASE_VIRTUAL_ITEM_SIZE,
  EXPANDED_VIRTUAL_ITEM_SIZE,
  type FileListVirtualizerBridge,
  type VirtualItemResizeOptions,
  type VirtualItemSizeChange,
} from '@/dom/fileListVirtualizerBridge'
import { getCurrentDirectory } from '@/services/pageAdapter'
import type { VideoCoverLoader } from '@/services/videoCoverLoader'
import type { VideoFileRecord } from '@/types/guangya'
import videoCoverCss from '@/styles/videoCover.css?inline'

export const LIST_SELECTOR = '[data-ui="file-list"]'
export const TABLE_BODY_SELECTOR = '[data-ui="file-list-table"][data-slot="body"][role="list"]'
export const ROW_SELECTOR = '[data-ui="file-list-table"][data-slot="row"][role="listitem"]'
export const LABEL_SELECTOR = '[data-slot="label"]'
export const TITLE_CELL_SELECTOR = '[data-ui="file-list-table"][data-slot="titleCell"]'
export const GRID_SELECTOR = '[data-ui="file-list-grid"]'
export const EXPANDED_ROW_HEIGHT = 216

interface VirtualizerBridgeClient {
  resize(row: HTMLElement, changes: VirtualItemSizeChange[], options?: VirtualItemResizeOptions): boolean
}

interface RowStyleSnapshot {
  height: string
  gridTemplateRows: string
  alignItems: string
}

interface MountedGallery {
  app: App
  fileKey: string
  host: HTMLElement
  layout: 'full' | 'compact'
  rowStyle?: RowStyleSnapshot
}

export function extractRowFileName(row: Element): string | undefined {
  const label = row.querySelector<HTMLElement>(LABEL_SELECTOR)
  if (!label)
    return
  const titled = label.querySelector<HTMLElement>('[title]')?.getAttribute('title')
  const value = (titled || label.getAttribute('title') || label.textContent || '').trim()
  return value || undefined
}

export function isListMode(root: ParentNode = document): boolean {
  const hasRows = root.querySelector(ROW_SELECTOR) !== null
  if (hasRows)
    return true
  return root.querySelector(GRID_SELECTOR) === null
}

function groupByFileName(files: VideoFileRecord[]): Map<string, VideoFileRecord[]> {
  const grouped = new Map<string, VideoFileRecord[]>()
  files.forEach((file) => {
    const group = grouped.get(file.fileName) ?? []
    group.push(file)
    grouped.set(file.fileName, group)
  })
  return grouped
}

function rowFileKey(file: VideoFileRecord): string {
  return `${file.fileId}:${file.gcid ?? ''}:${file.modifiedAt ?? ''}:${file.duration ?? ''}`
}

function validListIndex(file: VideoFileRecord): file is VideoFileRecord & { listIndex: number } {
  return Number.isSafeInteger(file.listIndex) && (file.listIndex ?? -1) >= 0
}

export class FileListEnhancer {
  private files: VideoFileRecord[] = []
  private filesByName = new Map<string, VideoFileRecord[]>()
  private readonly mounts = new Map<HTMLElement, MountedGallery>()
  private expandedIndices = new Set<number>()
  private virtualizerReady = false
  private observer?: MutationObserver
  private unsubscribe?: () => void
  private scanFrame: number | undefined
  private recordsLocation = location.href
  private recordsDirectory = 'root'
  private disposed = false
  private waitingForDom = false

  constructor(
    private readonly bridge: NetworkBridge,
    private readonly loader: VideoCoverLoader,
    private readonly virtualizerBridge?: VirtualizerBridgeClient | FileListVirtualizerBridge,
  ) {}

  start(): void {
    if (this.disposed) return
    this.recordsLocation = location.href
    this.recordsDirectory = getCurrentDirectory(location.hash)?.id || 'root'
    this.unsubscribe = this.bridge.subscribe((files) => {
      if (this.disposed) return
      this.files = files
      this.filesByName = groupByFileName(files)
      this.scheduleScan()
    }, { route: this.recordsLocation, directory: this.recordsDirectory })
    const beginObserving = () => {
      this.waitingForDom = false
      if (this.disposed || !document.body)
        return
      this.observer = new MutationObserver((records) => {
        const relevant = records.some((record) => {
          if (record.type !== 'attributes' || record.attributeName !== 'style')
            return true
          const target = record.target
          return target instanceof HTMLElement
            && (target.matches(ROW_SELECTOR) || target.querySelector(ROW_SELECTOR) !== null)
        })
        if (relevant)
          this.scheduleScan()
      })
      this.observer.observe(document.body, {
        childList: true,
        characterData: true,
        attributes: true,
        attributeFilter: ['title', 'aria-label', 'data-file-id', 'style'],
        subtree: true,
      })
      this.scheduleScan()
    }
    if (document.body)
      beginObserving()
    else {
      this.waitingForDom = true
      this.beginObserving = beginObserving
      document.addEventListener('DOMContentLoaded', beginObserving, { once: true })
    }
  }

  private beginObserving?: () => void

  private scheduleScan(): void {
    if (this.disposed || this.scanFrame !== undefined)
      return
    this.scanFrame = requestAnimationFrame(() => {
      this.scanFrame = undefined
      this.scan()
    })
  }

  private syncVirtualItems(rows: HTMLElement[]): boolean {
    const anchor = rows[0]
    if (!anchor || !this.virtualizerBridge) {
      this.virtualizerReady = false
      return false
    }
    const desired = new Set(this.files.filter(validListIndex).map(file => file.listIndex))
    const changes: VirtualItemSizeChange[] = []
    for (const index of this.expandedIndices) {
      if (!desired.has(index))
        changes.push({ index, size: BASE_VIRTUAL_ITEM_SIZE })
    }
    for (const index of desired)
      changes.push({ index, size: EXPANDED_VIRTUAL_ITEM_SIZE })

    const synced = this.virtualizerBridge.resize(anchor, changes, { normalizeCurrent: true })
    this.virtualizerReady = synced
    if (synced)
      this.expandedIndices = desired
    return synced
  }

  private restoreVirtualItems(rows: HTMLElement[] = []): void {
    const anchor = rows[0] ?? document.querySelector<HTMLElement>(ROW_SELECTOR)
    if (anchor && this.virtualizerBridge && this.expandedIndices.size) {
      this.virtualizerBridge.resize(anchor, [...this.expandedIndices].map(index => ({
        index,
        size: BASE_VIRTUAL_ITEM_SIZE,
      })))
    }
    this.expandedIndices.clear()
    this.virtualizerReady = false
  }

  private scan(): void {
    if (location.href !== this.recordsLocation) {
      this.restoreVirtualItems()
      this.files = []
      this.filesByName.clear()
      this.unmountAll()
      return
    }
    const list = document.querySelector<HTMLElement>(LIST_SELECTOR)
    if (!list || !isListMode(list)) {
      this.restoreVirtualItems()
      this.unmountAll()
      return
    }

    const rows = Array.from(list.querySelectorAll<HTMLElement>(ROW_SELECTOR))
    const scrollTarget = list.querySelector<HTMLElement>(TABLE_BODY_SELECTOR) ?? list
    this.syncVirtualItems(rows)
    const liveRows = new Set(rows)
    for (const [row, mounted] of this.mounts) {
      if (!liveRows.has(row) || !row.isConnected) {
        this.destroyMount(row, mounted)
        this.mounts.delete(row)
      }
    }

    const occurrenceByName = new Map<string, number>()
    rows.forEach((row) => {
      const fileName = extractRowFileName(row)
      if (!fileName) {
        this.unmountRow(row)
        return
      }
      const occurrence = occurrenceByName.get(fileName) ?? 0
      occurrenceByName.set(fileName, occurrence + 1)
      const file = this.filesByName.get(fileName)?.[occurrence]
      if (!file) {
        this.unmountRow(row)
        return
      }
      const fullWidth = this.virtualizerReady && validListIndex(file)
      this.mountRow(row, file, scrollTarget, fullWidth ? 'full' : 'compact')
    })
  }

  private mountRow(
    row: HTMLElement,
    file: VideoFileRecord,
    scrollTarget: HTMLElement,
    layout: 'full' | 'compact',
  ): void {
    const titleCell = row.querySelector<HTMLElement>(TITLE_CELL_SELECTOR)
    const parent = layout === 'full' ? row : titleCell
    if (!parent) {
      this.unmountRow(row)
      return
    }

    const fileKey = rowFileKey(file)
    const existing = this.mounts.get(row)
    if (
      existing?.fileKey === fileKey
      && existing.layout === layout
      && existing.host.isConnected
      && existing.host.parentElement === parent
    ) {
      return
    }
    this.unmountRow(row)

    let rowStyle: RowStyleSnapshot | undefined
    if (layout === 'full') {
      rowStyle = {
        height: row.style.height,
        gridTemplateRows: row.style.gridTemplateRows,
        alignItems: row.style.alignItems,
      }
      row.style.height = `${EXPANDED_ROW_HEIGHT}px`
      row.style.gridTemplateRows = `56px ${EXPANDED_ROW_HEIGHT - 56}px`
      row.style.alignItems = 'center'
      row.dataset.guangyaVideoCoverLayout = 'expanded'
    }

    const host = document.createElement('div')
    host.dataset.guangyaVideoCovers = 'mounted'
    host.dataset.layout = layout
    const shadowRoot = host.attachShadow({ mode: 'open' })
    const style = document.createElement('style')
    style.textContent = videoCoverCss
    const mountPoint = document.createElement('div')
    shadowRoot.append(style, mountPoint)
    parent.append(host)

    const app = createApp(VideoCoverGallery, { file, loader: this.loader, scrollTarget })
    app.mount(mountPoint)
    const mounted: MountedGallery = { app, fileKey, host, layout }
    if (rowStyle)
      mounted.rowStyle = rowStyle
    this.mounts.set(row, mounted)
  }

  private destroyMount(row: HTMLElement, mounted: MountedGallery): void {
    mounted.app.unmount()
    mounted.host.remove()
    if (mounted.layout === 'full' && mounted.rowStyle) {
      row.style.height = mounted.rowStyle.height
      row.style.gridTemplateRows = mounted.rowStyle.gridTemplateRows
      row.style.alignItems = mounted.rowStyle.alignItems
      delete row.dataset.guangyaVideoCoverLayout
    }
  }

  private unmountRow(row: HTMLElement): void {
    const mounted = this.mounts.get(row)
    if (!mounted)
      return
    this.destroyMount(row, mounted)
    this.mounts.delete(row)
  }

  private unmountAll(): void {
    for (const [row] of this.mounts)
      this.unmountRow(row)
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.unsubscribe?.()
    if (this.waitingForDom && this.beginObserving)
      document.removeEventListener('DOMContentLoaded', this.beginObserving)
    this.waitingForDom = false
    this.beginObserving = undefined
    this.observer?.disconnect()
    if (this.scanFrame !== undefined)
      cancelAnimationFrame(this.scanFrame)
    this.restoreVirtualItems()
    this.unmountAll()
    this.files = []
    this.filesByName.clear()
  }
}
