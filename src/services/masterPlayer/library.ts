import { GM_getValue, GM_setValue } from '$'
import type { VideoFileRecord } from '../../types/guangya'
import type { GuangyaItem } from '../../types'
import { VIDEO_EXTENSIONS } from '../videoFormats'
import { toVideoFileRecord } from '../videoPlayback'

export function playlist(files: VideoFileRecord[], current: VideoFileRecord, items: GuangyaItem[] = []) {
  const loaded = items
    .filter((item) => item.resType === 1 && VIDEO_EXTENSIONS.has(item.fileName.split('.').pop()!.toLowerCase()))
    .map(toVideoFileRecord)
  const ordered = files.length ? [...files] : loaded.slice()
  const seen = new Set(ordered.map((f) => f.fileId))
  for (const f of [...loaded, current]) {
    if (!seen.has(f.fileId)) ordered.push(f)
    seen.add(f.fileId)
  }
  return ordered
}
export function matchingSubtitles(items: GuangyaItem[], file: VideoFileRecord) {
  const base = file.fileName.replace(/\.[^.]+$/, '').toLowerCase()
  return items.filter(
    (item) =>
      item.resType === 1 &&
      /\.(srt|vtt|ass)$/i.test(item.fileName) &&
      item.fileName.toLowerCase().startsWith(`${base}.`),
  )
}

interface Mark {
  key: string
  time: number
}
export function playbackHistory(account?: string) {
  const storage = `gya.master.resume.${account}`
  function marks(): Mark[] {
    if (!account) return []
    try {
      const value = GM_getValue<Mark[]>(storage, [])
      return Array.isArray(value) ? value.filter((m) => typeof m?.key === 'string' && Number.isFinite(m.time)) : []
    } catch {
      return []
    }
  }
  return {
    read: (file: VideoFileRecord) => marks().find((m) => m.key === file.fileId)?.time ?? 0,
    save(file: VideoFileRecord, time: number, duration: number) {
      if (!account || !file.fileId || !duration || !Number.isFinite(time)) return
      const rows = marks().filter((m) => m.key !== file.fileId)
      if (time > 2 && duration - time > Math.min(10, duration * 0.05)) rows.unshift({ key: file.fileId, time })
      try {
        GM_setValue(storage, rows.slice(0, 150))
      } catch {
        /* Storage is optional. */
      }
    },
  }
}
