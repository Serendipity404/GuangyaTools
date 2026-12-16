import { describe, expect, it, vi } from 'vitest'
import type { PlaybackSource } from '@/types/guangya'
import { extractionStrategy } from './videoExtractionStrategy'

describe('resolved thumbnail source', () => {
  it.each([
    ['mp4', 'h264', undefined, 'media'], ['mp4', 'vp9', undefined, 'media'],
    ['mp4', 'av1', undefined, 'media'], ['mp4', 'hevc', undefined, 'media'],
    ['mp4', 'h264', 'avi', 'indexed'], ['mp4', 'flv1', 'flv', 'indexed'],
    ['mp4', 'wmv2', 'asf', 'indexed'], ['mp4', 'rv40', 'rm', 'indexed'],
    ['hls', 'h.264', 'avi', 'segments'], ['hls', 'hevc', undefined, 'segments'],
    ['hls', 'vp9', undefined, 'media'],
  ] as const)('%s %s %s selects %s', (kind, videoCodec, extraction, expected) => {
    const source = { kind, extraction, resource: { info: { videoCodec } } } as PlaybackSource
    const supports = vi.fn(() => true)
    expect(extractionStrategy(source, supports)).toBe(expected)
    if (expected === 'segments') expect(extractionStrategy(source, () => false)).toBe('media')
    else expect(supports).not.toHaveBeenCalled()
  })
})
