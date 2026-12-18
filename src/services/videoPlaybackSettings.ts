import { GM_deleteValue, GM_getValue, GM_setValue } from '$'

import type { Kernel } from './masterPlayer/engine'

export const previewModes = { save: '节省流量', smart: '智能预加载', fast: '极速预览' } as const
export type PreviewMode = keyof typeof previewModes
const previewKey = 'guangya-tools.timeline-preview'
export function loadPreviewMode(): PreviewMode {
  try {
    const mode = GM_getValue<unknown>(previewKey, 'smart')
    if (mode === 'fast' || mode === 'save') return mode
  } catch { /* storage unavailable */ }
  return 'smart'
}
export function savePreviewMode(mode: PreviewMode): boolean {
  try {
    GM_setValue(previewKey, mode)
    return true
  } catch { return false }
}

const kernelKey = 'guangya-tools.master-kernel'
export function loadMasterKernel(): Kernel {
  try {
    const value = GM_getValue<unknown>(kernelKey, '自动')
    if (value === '浏览器' || value === 'AVPlayer') return value
  } catch { /* storage unavailable */ }
  return '自动'
}
export function saveMasterKernel(kernel: Kernel): boolean {
  try {
    GM_setValue(kernelKey, kernel)
    return true
  } catch { return false }
}

export const VIDEO_PLAYBACK_SETTINGS_KEY = 'guangya-tools.video-playback'
export const VIDEO_PLAYBACK_SETTINGS_VERSION = 1

export type VideoPlaybackMode = 'master' | 'master-tab' | 'native' | 'potplayer'

export interface VideoPlaybackSettings {
  version: 1
  mode: VideoPlaybackMode
}

export interface VideoPlaybackSettingsUpdate {
  settings: VideoPlaybackSettings
  persisted: boolean
}

export const DEFAULT_VIDEO_PLAYBACK_SETTINGS: VideoPlaybackSettings = Object.freeze({
  version: VIDEO_PLAYBACK_SETTINGS_VERSION,
  mode: 'master',
})

function isMode(value: unknown): value is VideoPlaybackMode {
  return value === 'master' || value === 'master-tab' || value === 'native' || value === 'potplayer'
}

export function loadVideoPlaybackSettings(): VideoPlaybackSettings {
  try {
    const raw = GM_getValue<unknown>(VIDEO_PLAYBACK_SETTINGS_KEY, undefined)
    if (raw === undefined)
      return { ...DEFAULT_VIDEO_PLAYBACK_SETTINGS }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      GM_deleteValue(VIDEO_PLAYBACK_SETTINGS_KEY)
      return { ...DEFAULT_VIDEO_PLAYBACK_SETTINGS }
    }
    const value = raw as Record<string, unknown>
    if (value.version !== VIDEO_PLAYBACK_SETTINGS_VERSION || !isMode(value.mode)) {
      GM_deleteValue(VIDEO_PLAYBACK_SETTINGS_KEY)
      return { ...DEFAULT_VIDEO_PLAYBACK_SETTINGS }
    }
    return { version: VIDEO_PLAYBACK_SETTINGS_VERSION, mode: value.mode }
  }
  catch {
    return { ...DEFAULT_VIDEO_PLAYBACK_SETTINGS }
  }
}

export function saveVideoPlaybackSettings(mode: VideoPlaybackMode): VideoPlaybackSettingsUpdate {
  const settings: VideoPlaybackSettings = { version: VIDEO_PLAYBACK_SETTINGS_VERSION, mode }
  try {
    GM_setValue(VIDEO_PLAYBACK_SETTINGS_KEY, settings)
    return { settings, persisted: true }
  }
  catch {
    return { settings, persisted: false }
  }
}
