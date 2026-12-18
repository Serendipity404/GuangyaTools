import type { LegacyExtraction, VideoResource } from '@/types/guangya'

export const VIDEO_EXTENSIONS = new Set(['mp4', 'mkv', 'mov', 'avi', 'flv', 'webm', 'm4v', 'ts', 'mts', 'm2ts', 'wmv', 'asf', 'rm', 'rmvb', 'mpg', 'mpeg'])

/** Use the actual rendition container. Filename inference is only for a trusted original. */
export function legacyExtraction(fileName: string, resource: VideoResource): LegacyExtraction | undefined {
  const ext = fileName.trim().split('.').pop()?.toLowerCase()
  const mime = resource.info?.mimeType?.split(';')[0].trim().toLowerCase()
  const format = resource.info?.container?.trim().toLowerCase() || mime
    || (resource.isOrigin ? ext : undefined)
  // For conflicting filenames require both a known container and video metadata.
  const classified = Boolean(resource.info?.videoCodec)
  if (/^(mpg|mpeg|mpeg-?ps|video\/mpeg)$/.test(format ?? '') &&
      (!mime || /^(video\/mpeg|application\/octet-stream)$/.test(mime)) &&
      (resource.isOrigin || classified || ext === 'mpg' || ext === 'mpeg')) return 'mpegps'
  if (['avi', 'video/x-msvideo', 'video/avi'].includes(format ?? '') && (classified || ext === 'avi')) return 'avi'
  if ((format === 'flv' || format === 'video/x-flv') && (classified || ext === 'flv')) return 'flv'
  if (/^(asf|wmv|video\/x-ms-(asf|wmv))$/.test(format ?? '') && (classified || ext === 'wmv' || ext === 'asf')) return 'asf'
  if (/^(rm|rmvb|realmedia|application\/vnd.rn-realmedia(?:-vbr)?|video\/x-pn-realvideo)$/.test(format ?? '') && (classified || ext === 'rm' || ext === 'rmvb')) return 'rm'
}
