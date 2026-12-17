import type { PlaybackSource, ThumbnailMode } from '@/types/guangya'

/** Per-attempt copies keep the signed-source cache independent of the chosen decoder. */
export function thumbnailRoutes(source: PlaybackSource, mode: ThumbnailMode): PlaybackSource[] {
  if (mode === 'mixed') return [source]
  if (source.kind === 'hls') return mode === 'ffmpeg-only' ? [] : [source]
  const software: PlaybackSource = { ...source, extraction: 'ffmpeg' }
  if (mode === 'ffmpeg-only') return [software]
  const media = { ...source }
  delete media.extraction
  return mode === 'browser-first' ? [media, software] : [software, media]
}

/** Choose once per resolved rendition. HLS transport overrides any original container hint. */
export function extractionStrategy(source: PlaybackSource, supportsSegments: () => boolean) {
  if (source.kind === 'hls') {
    const codec = source.resource.info?.videoCodec?.trim().toLowerCase().replace(/[._\s-]/g, '') ?? ''
    return /^(?:h?264|avc|h?265|hevc|hev1|hvc1)/.test(codec) && supportsSegments() ? 'segments' : 'media'
  }
  // Matroska, WebM and MP4/MOV measured faster with native seeks. Only use
  // the bounded demuxer for the containers that failed native extraction.
  return source.extraction ? 'indexed' : 'media'
}

export function preferWebCodecs(source: PlaybackSource): boolean {
  return source.extraction === 'avi' || source.extraction === 'flv'
}
