import { describe, expect, it, vi } from 'vitest'
import {
  calculateCoverTimes,
  calculateFrameSize,
  createMediaFrameExtractionSession,
  extractVideoFramesWithStrategies,
  lowestBandwidthLevelIndex,
  toFatalHlsError,
  type FrameExtractionStrategies,
} from './videoFrameExtractor'
import type { CoverFrame, PlaybackSource } from '@/types/guangya'
import { HlsSegmentFastPathError } from './hlsSegmentFrameExtractor'

describe('calculateCoverTimes', () => {
  it('matches the five 115Master sampling positions', () => {
    expect(calculateCoverTimes(100)).toEqual([20, 32, 44, 56, 68])
  })

  it('keeps distinct slots when media metadata reports a short duration', () => {
    expect(new Set(calculateCoverTimes(2).map(time => Math.round(time * 1000))).size).toBe(5)
  })

  it('rejects invalid durations', () => {
    expect(calculateCoverTimes(0)).toEqual([])
    expect(calculateCoverTimes(Number.NaN)).toEqual([])
  })
})

describe('hls.js lowest rendition selection', () => {
  it('picks the lowest-bandwidth level and handles empty or partial metadata', () => {
    expect(lowestBandwidthLevelIndex([{ bitrate: 1_000_000 }, { bitrate: 300_000 }, { bitrate: 2_000_000 }])).toBe(1)
    expect(lowestBandwidthLevelIndex([])).toBe(-1)
    expect(lowestBandwidthLevelIndex([{ bitrate: 500_000 }, { bitrate: undefined }])).toBe(0)
  })
})

describe('HLS errors', () => {
  it('surfaces fatal hls.js errors but ignores recoverable events', () => {
    expect(toFatalHlsError({ fatal: false, details: 'bufferStalledError' })).toBeUndefined()
    expect(toFatalHlsError({ fatal: true, type: 'networkError', details: 'manifestLoadError' }))
      .toMatchObject({ name: 'VideoFrameError', message: 'HLS 播放失败（networkError/manifestLoadError）' })
  })
})

describe('calculateFrameSize', () => {
  it('keeps aspect ratio, caps the longest edge at 480 and never enlarges', () => {
    expect(calculateFrameSize(1920, 1080)).toEqual({ width: 480, height: 270 })
    expect(calculateFrameSize(640, 360)).toEqual({ width: 480, height: 270 })
    expect(calculateFrameSize(320, 180)).toEqual({ width: 320, height: 180 })
    expect(calculateFrameSize(1080, 1920)).toEqual({ width: 270, height: 480 })
  })
})

describe('media frame extraction session', () => {
  it.each([100, undefined])('loads metadata once and extracts batches with duration hint %s', async (durationHint) => {
    const originalCreateElement = document.createElement.bind(document)
    let video: HTMLVideoElement | undefined
    const createElement = vi.spyOn(document, 'createElement').mockImplementation((tagName, options) => {
      const element = originalCreateElement(tagName, options)
      if (tagName === 'video') {
        video = element as HTMLVideoElement
        Object.defineProperties(video, {
          duration: { configurable: true, value: 100 },
          videoWidth: { configurable: true, value: 1920 },
          videoHeight: { configurable: true, value: 1080 },
          readyState: { configurable: true, value: HTMLMediaElement.HAVE_METADATA },
          currentTime: {
            configurable: true,
            get: () => 0,
            set: () => queueMicrotask(() => video?.dispatchEvent(new Event('seeked'))),
          },
        })
      }
      return element
    })
    const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockClear()
    const load = vi.spyOn(HTMLMediaElement.prototype, 'load').mockClear()
    const drawImage = vi.fn()
    const convertToBlob = vi.fn(async () => new Blob(['frame'], { type: 'image/webp' }))
    vi.stubGlobal('OffscreenCanvas', class {
      constructor(_width: number, _height: number) {}
      getContext(): OffscreenCanvasRenderingContext2D { return { drawImage } as unknown as OffscreenCanvasRenderingContext2D }
      convertToBlob = convertToBlob
    })
    const published = vi.fn()

    const session = await createMediaFrameExtractionSession({
      source: { ...hlsSource, kind: 'mp4', url: 'https://media.invalid/video.mp4' },
      durationHint,
      signal: undefined,
      initialTime: 20,
    })
    expect(session.duration).toBe(100)
    await session.publishInitial(published)
    await session.extractTimes([32, 44], published)
    session.close()
    session.close()

    expect(createElement.mock.calls.filter(([tag]) => tag === 'video')).toHaveLength(1)
    expect(drawImage).toHaveBeenCalledTimes(3)
    expect(convertToBlob).toHaveBeenCalledTimes(3)
    expect(convertToBlob).toHaveBeenCalledWith({ type: 'image/webp', quality: 0.75 })
    expect(published.mock.calls.map(([, index]) => index)).toEqual([0, 0, 1])
    expect(video?.isConnected).toBe(false)
    expect(pause).toHaveBeenCalledTimes(1)
    expect(load).toHaveBeenCalledTimes(1)
    createElement.mockRestore()
  })

  it('aborts a batch and still cleans up', async () => {
    const controller = new AbortController()
    const originalCreateElement = document.createElement.bind(document)
    let video: HTMLVideoElement | undefined
    vi.spyOn(document, 'createElement').mockImplementation((tagName, options) => {
      const element = originalCreateElement(tagName, options)
      if (tagName === 'video') {
        video = element as HTMLVideoElement
        Object.defineProperties(video, {
          duration: { configurable: true, value: 100 },
          videoWidth: { configurable: true, value: 640 },
          videoHeight: { configurable: true, value: 360 },
          readyState: { configurable: true, value: HTMLMediaElement.HAVE_METADATA },
          currentTime: { configurable: true, value: 0, writable: true },
        })
      }
      return element
    })
    const session = await createMediaFrameExtractionSession({
      source: { ...hlsSource, kind: 'mp4', url: 'https://media.invalid/video.mp4' },
      durationHint: 100,
      signal: controller.signal,
    })
    const pending = session.extractTimes([20])
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    session.close()
    expect(video?.isConnected).toBe(false)
    vi.restoreAllMocks()
  })
})

function coverFrame(seekTime: number): CoverFrame {
  return {
    blob: new Blob([String(seekTime)], { type: 'image/webp' }),
    width: 720,
    height: 405,
    seekTime,
  }
}

const hlsSource: PlaybackSource = {
  url: 'https://media.invalid/playlist.m3u8',
  resource: {
    gcid: 'resource-hls',
    info: { videoCodec: 'h264', container: 'hls' },
  },
  kind: 'hls',
  duration: 100,
  contentIdentity: 'identity-hls',
}

describe('HLS segment fast-path fallback', () => {
  it.each(['network', 'download-timeout'] as const)('does not redownload the same source via media after %s', async (reason) => {
    const extractMedia = vi.fn()
    const onFrame = vi.fn()
    const promise = extractVideoFramesWithStrategies({ source: hlsSource, durationHint: 100, signal: undefined, onFrame }, {
      isHlsFastPathSupported: () => true,
      extractHls: async options => {
        await options.onFrame?.(coverFrame(20), 0)
        throw new HlsSegmentFastPathError('download failed', { reason })
      },
      extractMedia,
    })
    await expect(promise).rejects.toMatchObject({ name: 'VideoFrameDownloadError', reason })
    expect(extractMedia).not.toHaveBeenCalled()
    expect(onFrame).toHaveBeenCalledOnce()
  })

  it('does not convert cancellation into a download failure', async () => {
    const controller = new AbortController()
    const extractMedia = vi.fn()
    await expect(extractVideoFramesWithStrategies({ source: hlsSource, durationHint: 100, signal: controller.signal }, {
      isHlsFastPathSupported: () => true,
      extractHls: async () => {
        controller.abort()
        throw new HlsSegmentFastPathError('download failed', { reason: 'network' })
      },
      extractMedia,
    })).rejects.toMatchObject({ name: 'AbortError' })
    expect(extractMedia).not.toHaveBeenCalled()
  })

  it('keeps completed fast frames and sends only missing times to the media fallback', async () => {
    const listener = vi.fn()
    const mediaFallback = vi.fn<FrameExtractionStrategies['extractMedia']>(async (options) => {
      expect(options.requestedTimes).toEqual([32, 44, 56, 68])
      const frames = options.requestedTimes!.map(coverFrame)
      for (const [index, frame] of frames.entries())
        await options.onFrame?.(frame, index)
      return frames
    })
    const strategies: FrameExtractionStrategies = {
      isHlsFastPathSupported: () => true,
      extractHls: async (options) => {
        await options.onFrame?.(coverFrame(20), 0)
        throw new TypeError('fixture native fast-path failure')
      },
      extractMedia: mediaFallback,
    }

    const frames = await extractVideoFramesWithStrategies({
      source: hlsSource,
      durationHint: 100,
      signal: undefined,
      onFrame: listener,
    }, strategies)

    expect(frames.map(frame => frame.seekTime)).toEqual([20, 32, 44, 56, 68])
    expect(listener.mock.calls.map(([, index]) => index)).toEqual([0, 1, 2, 3, 4])
    expect(mediaFallback).toHaveBeenCalledTimes(1)
  })

  it('routes HEVC HLS through the segment fast path', async () => {
    const extractHls = vi.fn<FrameExtractionStrategies['extractHls']>().mockResolvedValue([])
    const extractMedia = vi.fn<FrameExtractionStrategies['extractMedia']>().mockResolvedValue([])
    await extractVideoFramesWithStrategies({
      source: {
        ...hlsSource,
        resource: {
          gcid: 'resource-hevc-hls',
          info: { videoCodec: 'hevc', container: 'mpegts' },
        },
      },
      durationHint: 100,
      signal: undefined,
    }, {
      isHlsFastPathSupported: () => true,
      extractHls,
      extractMedia,
    })

    expect(extractHls).toHaveBeenCalledTimes(1)
    expect(extractMedia).not.toHaveBeenCalled()
  })

  it('falls back to media extraction when the HEVC fast path is unsupported', async () => {
    const extractHls = vi.fn<FrameExtractionStrategies['extractHls']>()
      .mockRejectedValue(new TypeError('HEVC WebCodecs unsupported'))
    const extractMedia = vi.fn<FrameExtractionStrategies['extractMedia']>(async (options) => {
      const frame = coverFrame(20)
      await options.onFrame?.(frame, 0)
      return [frame]
    })
    const source: PlaybackSource = {
      ...hlsSource,
      resource: {
        gcid: 'resource-hevc-hls',
        info: { videoCodec: 'hevc', container: 'mpegts' },
      },
    }

    const frames = await extractVideoFramesWithStrategies({
      source,
      durationHint: 100,
      signal: undefined,
      requestedTimes: [20],
    }, {
      isHlsFastPathSupported: () => true,
      extractHls,
      extractMedia,
    })

    expect(frames.map(frame => frame.seekTime)).toEqual([20])
    expect(extractMedia).toHaveBeenCalledWith(expect.objectContaining({ requestedTimes: [20] }))
  })

  it('does not fall back after cancellation', async () => {
    const mediaFallback = vi.fn<FrameExtractionStrategies['extractMedia']>()
    const strategies: FrameExtractionStrategies = {
      isHlsFastPathSupported: () => true,
      extractHls: async () => {
        throw new DOMException('cancelled', 'AbortError')
      },
      extractMedia: mediaFallback,
    }

    await expect(extractVideoFramesWithStrategies({
      source: hlsSource,
      durationHint: 100,
      signal: undefined,
    }, strategies)).rejects.toMatchObject({ name: 'AbortError' })
    expect(mediaFallback).not.toHaveBeenCalled()
  })
})
