import { GM_setClipboard, unsafeWindow } from '$'
import type { GuangyaItem } from '@/types'
import type { VideoFileRecord } from '@/types/guangya'

const NATIVE_VIDEO_TYPE = 2

function requireHttpUrl(value: string): string {
  let url: URL
  try {
    url = new URL(value)
  }
  catch {
    throw new Error('播放地址无效')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:')
    throw new Error('播放地址必须使用 HTTP(S)')
  return url.href
}

export function toVideoFileRecord(item: GuangyaItem): VideoFileRecord {
  const file: VideoFileRecord = {
    fileId: item.fileId,
    fileName: item.fileName,
  }
  if (item.ext)
    file.ext = item.ext
  if (item.utime > 0)
    file.modifiedAt = String(item.utime)
  return file
}

export function buildNativePlayerHash(fileId: string): string {
  const normalized = fileId.trim()
  if (!normalized)
    throw new Error('视频文件 ID 无效')
  return `#/video/${NATIVE_VIDEO_TYPE}/${encodeURIComponent(normalized)}`
}

export function buildPotPlayerProtocolUrl(mediaUrl: string): string {
  // PotPlayer's registered URL handler expects the nested HTTP(S) URL after
  // `potplayer://`. Do not encode the whole nested URL: PotPlayer needs its
  // query string (including the signature) in its original URL form.
  return `potplayer://${requireHttpUrl(mediaUrl)}`
}

export function navigateToNativePlayer(
  fileId: string,
  target: Pick<Location, 'hash'> = unsafeWindow.location,
): void {
  target.hash = buildNativePlayerHash(fileId)
}

export function launchPotPlayer(
  mediaUrl: string,
  navigate: (protocolUrl: string) => void = protocolUrl => unsafeWindow.location.assign(protocolUrl),
): string {
  const protocolUrl = buildPotPlayerProtocolUrl(mediaUrl)
  navigate(protocolUrl)
  return protocolUrl
}

export function copyPlaybackAddress(mediaUrl: string): void {
  GM_setClipboard(requireHttpUrl(mediaUrl), 'text')
}
