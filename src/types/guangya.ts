export const GUANGYA_API_ORIGIN = 'https://api.guangyapan.com'

export interface VideoFileRecord {
  fileId: string
  fileName: string
  /** Zero-based position in the complete file list, including non-video items. */
  listIndex?: number
  duration?: number
  modifiedAt?: string
  gcid?: string
  ext?: string
}

export interface VideoResourceInfo {
  videoCodec?: string
  audioCodec?: string
  container?: string
  mimeType?: string
  duration?: number
}

export interface VideoResource {
  gcid: string
  mediaName?: string
  height?: number
  width?: number
  bitRate?: number
  isOrigin?: boolean
  info?: VideoResourceInfo
}

export interface VideoDetail {
  fileSize?: number
  file: VideoFileRecord
  resources: VideoResource[]
}

export type PlaybackSourceKind = 'mp4' | 'hls'

export type ThumbnailMode = 'mixed' | 'ffmpeg-first' | 'browser-first' | 'ffmpeg-only'
export type LegacyExtraction = 'avi' | 'flv' | 'asf' | 'rm' | 'mpegps' | 'ffmpeg'

export interface PlaybackCandidate {
  fileSize?: number
  extraction?: LegacyExtraction
  resource: VideoResource
  kind: PlaybackSourceKind
  duration?: number
  contentIdentity: string
  capabilityKey: string
}

export interface PlaybackSource {
  fileSize?: number
  extraction?: LegacyExtraction
  url: string
  resource: VideoResource
  kind: PlaybackSourceKind
  duration?: number
  contentIdentity: string
}

export interface CoverFrame {
  sampledAt?: number
  keyframeOnly?: boolean
  packetPosition?: number
  blob: Blob
  width: number
  height: number
  seekTime: number
}

export type RequestBody = Record<string, unknown>

export interface JsonResponse<T = unknown> {
  code?: number
  msg?: string
  data?: T
}
