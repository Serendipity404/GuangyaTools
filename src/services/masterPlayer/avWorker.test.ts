import { describe, expect, it } from 'vitest'
import type { MkvSubtitleTap } from './mkvSubtitleTap'
import {
  mkvSubtitlesCoveredByTap,
  shouldUsePlayerWorker,
  type Stream,
} from './av'

const stream = (id: number, codecType: number, codecId = 0): Stream => ({
  id,
  index: id,
  codecparProxy: { codecType, codecId, width: 0, height: 0 },
})

function tap(tracks: { codecId: string }[], tracksComplete = true) {
  return {
    tracksComplete,
    subtitleTracks: tracks.map((track, number) => ({ number, type: 17, ...track })),
  } as unknown as MkvSubtitleTap
}

describe('AVPlayer Worker selection', () => {
  const supported = { worker: true, offscreenCanvas: true, crossOriginIsolated: false }

  it('enables Worker for MKV and legacy containers when both browser APIs exist', () => {
    for (const ext of ['mkv', 'avi', 'flv', 'wmv', 'rmvb'])
      expect(shouldUsePlayerWorker(ext, supported)).toBe(true)
    expect(shouldUsePlayerWorker('MKV', supported)).toBe(true)
  })

  it('keeps MP4/WebM/MOV on the main thread unless the page is cross-origin isolated', () => {
    for (const ext of ['webm', 'mp4', 'm4v', 'mov'])
      expect(shouldUsePlayerWorker(ext, supported)).toBe(false)
    for (const ext of ['mkv', 'mp4', 'webm'])
      expect(shouldUsePlayerWorker(ext, { ...supported, crossOriginIsolated: true })).toBe(true)
  })

  it('requires Worker and OffscreenCanvas even when isolated', () => {
    const isolated = { ...supported, crossOriginIsolated: true }
    expect(shouldUsePlayerWorker('mkv', { ...isolated, worker: false })).toBe(false)
    expect(shouldUsePlayerWorker('mkv', { ...isolated, offscreenCanvas: false })).toBe(false)
    expect(shouldUsePlayerWorker('mp4', { ...supported, worker: false })).toBe(false)
    expect(shouldUsePlayerWorker('mp4', { ...supported, offscreenCanvas: false })).toBe(false)
  })
})

describe('MKV subtitles rendered by the custom tap', () => {
  const video = stream(1, 0, 27)

  it('covers a mix of PGS and supported text tracks', () => {
    const streams = [video, stream(2, 1, 86018), stream(3, 3, 94214), stream(4, 3, 94212)]
    const subtitleTap = tap([{ codecId: 'S_HDMV/PGS' }, { codecId: 'S_TEXT/ASS' }])
    expect(mkvSubtitlesCoveredByTap(streams, subtitleTap)).toBe(true)
  })

  it('covers an MKV with no subtitle tracks without a tap', () => {
    expect(mkvSubtitlesCoveredByTap([video, stream(2, 1, 86018)], undefined)).toBe(true)
  })

  it('rejects unknown or unsupported text tracks so libmedia can keep its old path', () => {
    const streams = [video, stream(2, 3, 94212)]
    expect(mkvSubtitlesCoveredByTap(streams, tap([{ codecId: 'S_TEXT/USF' }]))).toBe(false)
    expect(mkvSubtitlesCoveredByTap(streams, tap([{ codecId: 'S_VOBSUB' }]))).toBe(false)
  })

  it('rejects incomplete or mismatched track tables', () => {
    const streams = [video, stream(2, 3, 94212)]
    expect(mkvSubtitlesCoveredByTap(streams, tap([{ codecId: 'S_TEXT/UTF8' }], false))).toBe(false)
    expect(mkvSubtitlesCoveredByTap(streams, undefined)).toBe(false)
    expect(
      mkvSubtitlesCoveredByTap(streams, tap([])),
    ).toBe(false)
    const twoStreams = [video, stream(2, 3, 94212), stream(3, 3, 94214)]
    expect(
      mkvSubtitlesCoveredByTap(twoStreams, tap([{ codecId: 'S_TEXT/UTF8' }])),
    ).toBe(false)
  })

  it('requires the matching codec order for PGS and text', () => {
    const streams = [video, stream(2, 3, 94214), stream(3, 3, 94212)]
    expect(
      mkvSubtitlesCoveredByTap(
        streams,
        tap([{ codecId: 'S_TEXT/UTF8' }, { codecId: 'S_TEXT/ASS' }]),
      ),
    ).toBe(false)
  })
})
