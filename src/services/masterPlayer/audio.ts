import { GM_deleteValue, GM_getValue, GM_setValue } from '$'

export const MASTER_AUDIO_KEY = 'guangya-tools.master-audio'
export const MASTER_AUDIO_VERSION = 1

export interface MasterAudioSettings {
  version: 1
  volume: number
  muted: boolean
}

export const DEFAULT_MASTER_AUDIO_SETTINGS: Readonly<MasterAudioSettings> = Object.freeze({
  version: MASTER_AUDIO_VERSION,
  volume: 0.75,
  muted: false,
})

let memory: MasterAudioSettings = { ...DEFAULT_MASTER_AUDIO_SETTINGS }

function parse(value: unknown): MasterAudioSettings | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  const data = value as Record<string, unknown>
  if (
    data.version !== MASTER_AUDIO_VERSION ||
    typeof data.volume !== 'number' ||
    !Number.isFinite(data.volume) ||
    data.volume < 0 ||
    data.volume > 1 ||
    typeof data.muted !== 'boolean'
  )
    return
  return { version: MASTER_AUDIO_VERSION, volume: data.volume, muted: data.muted }
}

export function loadMasterAudio(): MasterAudioSettings {
  try {
    const raw = GM_getValue<unknown>(MASTER_AUDIO_KEY, undefined)
    if (raw === undefined) {
      memory = { ...DEFAULT_MASTER_AUDIO_SETTINGS }
      return { ...memory }
    }
    const valid = parse(raw)
    if (!valid) {
      memory = { ...DEFAULT_MASTER_AUDIO_SETTINGS }
      try {
        GM_deleteValue(MASTER_AUDIO_KEY)
      } catch {
        /* Invalid data is still ignored when deletion is unavailable. */
      }
      return { ...memory }
    }
    memory = valid
  } catch {
    /* Use the in-memory preference when storage is unavailable. */
  }
  return { ...memory }
}

export function saveMasterAudio(settings: Pick<MasterAudioSettings, 'volume' | 'muted'>): MasterAudioSettings {
  const volume = Number.isFinite(settings.volume) ? Math.min(1, Math.max(0, settings.volume)) : memory.volume
  memory = { version: MASTER_AUDIO_VERSION, volume, muted: settings.muted === true }
  try {
    GM_setValue(MASTER_AUDIO_KEY, memory)
  } catch {
    /* The current page can keep using the in-memory value. */
  }
  return { ...memory }
}
