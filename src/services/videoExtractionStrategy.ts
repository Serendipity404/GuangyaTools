import type { PlaybackSource } from '@/types/guangya'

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
