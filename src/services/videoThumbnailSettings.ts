import { GM_deleteValue, GM_getValue, GM_setValue } from '$'

import type { ThumbnailMode } from '@/types/guangya'

const modeKey = 'guangya-tools.thumbnail-mode'
export const thumbnailModes = {
  mixed: '混合模式', 'ffmpeg-first': 'FFmpeg 优先', 'browser-first': '浏览器优先', 'ffmpeg-only': '仅 FFmpeg',
} satisfies Record<ThumbnailMode, string>

export function loadThumbnailMode(): ThumbnailMode {
  try {
    const value = GM_getValue<unknown>(modeKey, 'mixed')
    if (typeof value === 'string' && Object.hasOwn(thumbnailModes, value)) return value as ThumbnailMode
  } catch { /* storage unavailable */ }
  return 'mixed'
}

export function saveThumbnailMode(mode: ThumbnailMode): boolean {
  try { GM_setValue(modeKey, mode); return true }
  catch { return false }
}

export const VIDEO_THUMBNAIL_SETTINGS_KEY = 'guangya-tools.video-thumbnails'
export const VIDEO_THUMBNAIL_SETTINGS_VERSION = 1

export interface VideoThumbnailSettings {
  version: 1
  enabled: boolean
}

export const DEFAULT_VIDEO_THUMBNAIL_SETTINGS: VideoThumbnailSettings = Object.freeze({
  version: VIDEO_THUMBNAIL_SETTINGS_VERSION,
  enabled: false,
})

export function loadVideoThumbnailSettings(): VideoThumbnailSettings {
  try {
    const raw = GM_getValue<unknown>(VIDEO_THUMBNAIL_SETTINGS_KEY, undefined)
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
      return { ...DEFAULT_VIDEO_THUMBNAIL_SETTINGS }
    const value = raw as Record<string, unknown>
    if (value.version !== VIDEO_THUMBNAIL_SETTINGS_VERSION || typeof value.enabled !== 'boolean') {
      GM_deleteValue(VIDEO_THUMBNAIL_SETTINGS_KEY)
      return { ...DEFAULT_VIDEO_THUMBNAIL_SETTINGS }
    }
    return { version: VIDEO_THUMBNAIL_SETTINGS_VERSION, enabled: value.enabled }
  }
  catch {
    return { ...DEFAULT_VIDEO_THUMBNAIL_SETTINGS }
  }
}

export function saveVideoThumbnailSettings(enabled: boolean): VideoThumbnailSettings {
  const settings: VideoThumbnailSettings = { version: VIDEO_THUMBNAIL_SETTINGS_VERSION, enabled }
  GM_setValue(VIDEO_THUMBNAIL_SETTINGS_KEY, settings)
  return settings
}
