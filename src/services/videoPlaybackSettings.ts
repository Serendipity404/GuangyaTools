import { GM_deleteValue, GM_getValue, GM_setValue } from '$'

export const VIDEO_PLAYBACK_SETTINGS_KEY = 'guangya-tools.video-playback'
export const VIDEO_PLAYBACK_SETTINGS_VERSION = 1

export type VideoPlaybackMode = 'native' | 'potplayer'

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
  mode: 'native',
})

function isMode(value: unknown): value is VideoPlaybackMode {
  return value === 'native' || value === 'potplayer'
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
