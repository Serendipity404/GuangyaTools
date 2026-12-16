import { unsafeWindow } from '$'
import type { NetworkBridge } from '@/services/authCapture'
import { videoCoverCache } from '@/cache/videoCoverCache'
import { FileListEnhancer } from '@/dom/fileListEnhancer'
import { FileListVirtualizerBridge } from '@/dom/fileListVirtualizerBridge'
import { VideoCoverLoader, type VideoCoverApi, type VideoCoverTaskScheduler } from '@/services/videoCoverLoader'
import { VideoCoverScheduler } from '@/services/videoCoverScheduler'
import { VideoGuangyaApi } from '@/services/videoGuangyaApi'
import { getCurrentDirectory, observeLocationChanges, waitAndRequestNativeRefresh } from '@/services/pageAdapter'
import { loadVideoThumbnailSettings, saveVideoThumbnailSettings } from '@/services/videoThumbnailSettings'

interface ThumbnailApi extends VideoCoverApi {
  clearEphemeralUrls(): void
}

interface ThumbnailVirtualizer {
  install(): boolean
  resize: FileListVirtualizerBridge['resize']
  dispose(): void
}

interface ThumbnailEnhancer {
  start(): void
  dispose(): void
}

interface ActiveGeneration {
  root: AbortController
  api: ThumbnailApi
  enhancer: ThumbnailEnhancer
  virtualizer: ThumbnailVirtualizer
}

export type VideoThumbnailIssue = 'refresh-failed'

export interface VideoThumbnailToggleResult {
  enabled: boolean
  persisted: boolean
}

export interface VideoThumbnailControllerClient {
  readonly enabled: boolean
  setEnabled(enabled: boolean): VideoThumbnailToggleResult
  subscribe(listener: (enabled: boolean) => void): () => void
  subscribeIssues(listener: (issue: VideoThumbnailIssue) => void): () => void
}

export interface VideoThumbnailControllerDependencies {
  bridge: NetworkBridge
  apiFactory?: () => ThumbnailApi
  schedulerFactory?: () => VideoCoverTaskScheduler
  virtualizerFactory?: () => ThumbnailVirtualizer
  enhancerFactory?: (
    bridge: NetworkBridge,
    loader: VideoCoverLoader,
    virtualizer: ThumbnailVirtualizer,
  ) => ThumbnailEnhancer
  refresh?: (signal?: AbortSignal) => boolean | Promise<boolean>
  observeLocation?: (listener: () => void) => () => void
  initialEnabled?: boolean
  targetWindow?: Window
}

export class VideoThumbnailController {
  private active?: ActiveGeneration
  private enabledState: boolean
  private terminal = false
  private readonly listeners = new Set<(enabled: boolean) => void>()
  private readonly issueListeners = new Set<(issue: VideoThumbnailIssue) => void>()
  private pendingIssue?: VideoThumbnailIssue
  private readonly targetWindow: Window & typeof globalThis
  private stopLocationObservation?: () => void
  private observedHref: string

  constructor(private readonly dependencies: VideoThumbnailControllerDependencies) {
    this.targetWindow = (dependencies.targetWindow ?? unsafeWindow) as Window & typeof globalThis
    this.observedHref = this.targetWindow.location.href
    this.enabledState = dependencies.initialEnabled ?? loadVideoThumbnailSettings().enabled
    this.targetWindow.addEventListener('pagehide', this.handlePageHide, { once: true })
    if (this.enabledState) {
      this.startLocationObservation()
      this.startGeneration()
    }
  }

  get enabled(): boolean { return this.enabledState }

  subscribe(listener: (enabled: boolean) => void): () => void {
    this.listeners.add(listener)
    listener(this.enabledState)
    return () => this.listeners.delete(listener)
  }

  subscribeIssues(listener: (issue: VideoThumbnailIssue) => void): () => void {
    this.issueListeners.add(listener)
    if (this.pendingIssue) {
      const issue = this.pendingIssue
      this.pendingIssue = undefined
      listener(issue)
    }
    return () => this.issueListeners.delete(listener)
  }

  setEnabled(enabled: boolean): VideoThumbnailToggleResult {
    if (this.terminal || enabled === this.enabledState)
      return { enabled: this.enabledState, persisted: true }
    this.enabledState = enabled
    let persisted = true
    try { saveVideoThumbnailSettings(enabled) }
    catch { persisted = false }
    if (enabled) {
      this.startLocationObservation()
      this.startGeneration()
    }
    else {
      this.stopLocationObservation?.()
      this.stopLocationObservation = undefined
      this.stopGeneration()
    }
    this.listeners.forEach(listener => listener(enabled))
    return { enabled, persisted }
  }

  private reportIssue(issue: VideoThumbnailIssue): void {
    if (!this.issueListeners.size) {
      this.pendingIssue = issue
      return
    }
    this.issueListeners.forEach(listener => listener(issue))
  }

  private startGeneration(): void {
    if (this.terminal || this.active) return
    // Trashed files only expose a native poster. Keep observing navigation
    // without mounting galleries, resizing rows or refreshing the list.
    if (/^#\/trash(?:[/?#]|$)/.test(this.targetWindow.location.hash)) return
    const root = new AbortController()
    const api = this.dependencies.apiFactory?.() ?? new VideoGuangyaApi()
    const scheduler = this.dependencies.schedulerFactory?.() ?? new VideoCoverScheduler(6)
    const virtualizer = this.dependencies.virtualizerFactory?.() ?? new FileListVirtualizerBridge()
    virtualizer.install()
    const loader = new VideoCoverLoader(api, scheduler, videoCoverCache, root.signal)
    const enhancer = this.dependencies.enhancerFactory?.(this.dependencies.bridge, loader, virtualizer)
      ?? new FileListEnhancer(this.dependencies.bridge, loader, virtualizer)
    this.active = { root, api, enhancer, virtualizer }
    const hasMatchingSnapshot = Boolean(this.dependencies.bridge.getCurrentFiles?.({
      route: this.targetWindow.location.href,
      directory: getCurrentDirectory(this.targetWindow.location.hash)?.id || 'root',
    }).length)
    enhancer.start()
    if (!hasMatchingSnapshot) {
      const refresh = this.dependencies.refresh
        ? this.dependencies.refresh(root.signal)
        : waitAndRequestNativeRefresh({ signal: root.signal })
      void Promise.resolve(refresh).then((refreshed) => {
        if (!refreshed && !root.signal.aborted)
          this.reportIssue('refresh-failed')
      }, () => {
        if (!root.signal.aborted)
          this.reportIssue('refresh-failed')
      })
    }
  }

  private stopGeneration(): void {
    const current = this.active
    this.active = undefined
    if (!current) return
    current.root.abort(new DOMException('视频缩略图已关闭', 'AbortError'))
    current.enhancer.dispose()
    current.virtualizer.dispose()
    current.api.clearEphemeralUrls()
  }

  private startLocationObservation(): void {
    if (this.stopLocationObservation || this.terminal) return
    this.observedHref = this.targetWindow.location.href
    const listener = (): void => this.handleObservedLocation()
    this.stopLocationObservation = this.dependencies.observeLocation?.(listener)
      ?? observeLocationChanges(listener, this.targetWindow)
  }

  private handleObservedLocation(): void {
    const href = this.targetWindow.location.href
    if (href === this.observedHref) return
    this.observedHref = href
    if (!this.enabledState || this.terminal) return
    this.stopGeneration()
    this.startGeneration()
  }

  private readonly handlePageHide = (): void => { this.dispose() }

  dispose(): void {
    if (this.terminal) return
    this.terminal = true
    this.stopLocationObservation?.()
    this.stopLocationObservation = undefined
    this.stopGeneration()
    this.targetWindow.removeEventListener('pagehide', this.handlePageHide)
    videoCoverCache.close()
    this.listeners.clear()
    this.issueListeners.clear()
    this.pendingIssue = undefined
  }
}
