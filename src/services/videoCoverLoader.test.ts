import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { VideoGuangyaApi } from '@/services/videoGuangyaApi'
import type { CoverFrame, PlaybackCandidate, PlaybackSource } from '@/types/guangya'

const mocks = vi.hoisted(() => ({
  getMany: vi.fn(),
  setMany: vi.fn(),
  extractVideoFrames: vi.fn(),
}))

vi.mock('@/cache/videoCoverCache', () => ({
  videoCoverCache: {
    getMany: mocks.getMany,
    setMany: mocks.setMany,
  },
}))

vi.mock('@/services/videoCoverScheduler', () => ({
  videoCoverScheduler: {
    run: (_signal: AbortSignal | undefined, task: () => Promise<unknown>) => task(),
  },
}))

vi.mock('@/services/videoFrameExtractor', async () => {
  const actual = await vi.importActual<typeof import('@/services/videoFrameExtractor')>(
    '@/services/videoFrameExtractor',
  )
  return {
    ...actual,
    extractVideoFrames: mocks.extractVideoFrames,
  }
})

import { VideoFrameDownloadError, VideoFrameError } from '@/services/videoFrameExtractor'
import { VideoGuangyaApiError } from '@/services/videoGuangyaApi'
import { VideoCoverDeadlineError, VideoCoverLoader } from './videoCoverLoader'

function frame(seekTime: number): CoverFrame {
  return {
    blob: new Blob([String(seekTime)], { type: 'image/webp' }),
    width: 720,
    height: 405,
    seekTime,
  }
}

function candidate(
  gcid: string,
  kind: PlaybackCandidate['kind'],
  capabilityKey: string,
  contentIdentity = 'identity-fixture',
): PlaybackCandidate {
  return {
    resource: { gcid, info: { videoCodec: capabilityKey.split(':')[0] ?? 'unknown' } },
    kind,
    duration: 100,
    contentIdentity,
    capabilityKey,
  }
}

function sourceFor(nextCandidate: PlaybackCandidate): PlaybackSource {
  const source: PlaybackSource = {
    url: `https://media.invalid/${nextCandidate.resource.gcid}`,
    resource: nextCandidate.resource,
    kind: nextCandidate.kind,
    contentIdentity: nextCandidate.contentIdentity,
  }
  if (nextCandidate.duration !== undefined)
    source.duration = nextCandidate.duration
  return source
}

function fakeApi(candidates: PlaybackCandidate[]): {
  api: VideoGuangyaApi
  getPlaybackCandidates: ReturnType<typeof vi.fn>
  getPlaybackSourceForCandidate: ReturnType<typeof vi.fn>
} {
  const getPlaybackCandidates = vi.fn().mockResolvedValue(candidates)
  const getPlaybackSourceForCandidate = vi.fn().mockImplementation(
    async (_file, nextCandidate: PlaybackCandidate) => sourceFor(nextCandidate),
  )
  return {
    api: { getPlaybackCandidates, getPlaybackSourceForCandidate } as unknown as VideoGuangyaApi,
    getPlaybackCandidates,
    getPlaybackSourceForCandidate,
  }
}

const primaryCandidate = candidate('resource-fixture', 'mp4', 'h264:mkv')

afterEach(() => vi.useRealTimers())

beforeEach(() => {
  mocks.getMany.mockReset()
  mocks.setMany.mockReset().mockResolvedValue(undefined)
  mocks.extractVideoFrames.mockReset()
})

describe('VideoCoverLoader progressive cache recovery', () => {
  it('retains partial frames after download failure and does not blacklist the codec', async () => {
    const first = candidate('low', 'hls', 'hevc:hls')
    const second = candidate('higher', 'hls', 'hevc:hls')
    const fixture = fakeApi([first, second])
    mocks.getMany.mockResolvedValue([undefined, undefined, undefined, undefined, undefined])
    mocks.extractVideoFrames.mockImplementation(async options => {
      if (options.source.resource.gcid === 'low') {
        await options.onFrame(frame(20), 0)
        throw new VideoFrameDownloadError('download-timeout')
      }
      for (const [index, time] of options.requestedTimes.entries()) await options.onFrame(frame(time), index)
      return options.requestedTimes.map(frame)
    })
    const loader = new VideoCoverLoader(fixture.api)
    const onFrame = vi.fn()
    const file = { fileId: 'fixture', fileName: 'fixture.mkv' }
    expect((await loader.load(file, undefined, onFrame)).map(f => f.seekTime)).toEqual([20, 32, 44, 56, 68])
    expect(mocks.extractVideoFrames.mock.calls.map(([o]) => o.requestedTimes)).toEqual([[20, 32, 44, 56, 68], [32, 44, 56, 68]])
    expect(onFrame.mock.calls.map(([, index]) => index)).toEqual([0, 1, 2, 3, 4])
    expect(fixture.getPlaybackSourceForCandidate.mock.calls.map(([, c]) => c.resource.gcid)).toEqual(['low', 'higher'])
    await loader.load(file)
    expect(fixture.getPlaybackSourceForCandidate.mock.calls.map(([, c]) => c.resource.gcid)).toEqual(['low', 'higher', 'low', 'higher'])
  })

  it('publishes cached frames first, extracts only missing times, and caches each new frame', async () => {
    const cachedFrame = frame(20)
    mocks.getMany.mockResolvedValue([cachedFrame, undefined, undefined, undefined, undefined])
    mocks.extractVideoFrames.mockImplementation(async (options) => {
      const generated = (options.requestedTimes ?? []).map(frame)
      for (const [index, nextFrame] of generated.entries())
        await options.onFrame?.(nextFrame, index)
      return generated
    })
    const { api } = fakeApi([primaryCandidate])
    const listener = vi.fn()
    const loader = new VideoCoverLoader(api)

    const result = await loader.load(
      { fileId: 'file-fixture', fileName: 'fixture.mkv' },
      undefined,
      listener,
    )

    expect(mocks.extractVideoFrames.mock.calls.map(([options]) => options.requestedTimes)).toEqual([
      [32], [44, 56, 68],
    ])
    expect(listener.mock.calls.map(([, index]) => index)).toEqual([0, 1, 2, 3, 4])
    expect(mocks.setMany).toHaveBeenCalledTimes(1)
    expect(mocks.setMany.mock.calls[0]?.[1]).toHaveLength(4)
    expect(result.map(item => item.seekTime)).toEqual([20, 32, 44, 56, 68])
  })

  it('prioritizes one visible frame before fill frames without repeating candidate setup', async () => {
    mocks.getMany.mockResolvedValue([undefined, undefined, undefined, undefined, undefined])
    mocks.extractVideoFrames.mockImplementation(async (options) => {
      const generated = (options.requestedTimes ?? []).map(frame)
      for (const [index, nextFrame] of generated.entries())
        await options.onFrame?.(nextFrame, index)
      return generated
    })
    const priorities: number[] = []
    const scheduler = {
      run: async <T>(_signal: AbortSignal | undefined, task: () => Promise<T>, priority: number | (() => number) = 0): Promise<T> => {
        priorities.push(typeof priority === 'function' ? priority() : priority)
        return task()
      },
    }
    const { api, getPlaybackCandidates, getPlaybackSourceForCandidate } = fakeApi([primaryCandidate])

    await new VideoCoverLoader(api, scheduler).load(
      { fileId: 'file-fixture', fileName: 'fixture.mkv' },
      undefined,
      undefined,
      () => 'visible',
    )

    expect(priorities).toEqual([3, 2])
    expect(getPlaybackCandidates).toHaveBeenCalledOnce()
    expect(getPlaybackSourceForCandidate).toHaveBeenCalledOnce()
  })

  it('publishes a complete cache without requesting any signed URL', async () => {
    const cached = [20, 32, 44, 56, 68].map(frame)
    mocks.getMany.mockResolvedValue(cached)
    const { api, getPlaybackSourceForCandidate } = fakeApi([primaryCandidate])
    const listener = vi.fn()

    await expect(new VideoCoverLoader(api).load(
      { fileId: 'file-fixture', fileName: 'fixture.mkv' },
      undefined,
      listener,
    )).resolves.toEqual(cached)

    expect(listener).toHaveBeenCalledTimes(5)
    expect(getPlaybackSourceForCandidate).not.toHaveBeenCalled()
    expect(mocks.extractVideoFrames).not.toHaveBeenCalled()
    expect(mocks.setMany).not.toHaveBeenCalled()
  })

  it('serves a fully cached set from the list identity without calling the detail API', async () => {
    const cached = [20, 32, 44, 56, 68].map(frame)
    mocks.getMany.mockResolvedValue(cached)
    const { api, getPlaybackCandidates } = fakeApi([primaryCandidate])
    const listener = vi.fn()

    const result = await new VideoCoverLoader(api).load(
      { fileId: 'file-fixture', fileName: 'fixture.mkv', gcid: 'gcid-1', modifiedAt: 'm1', duration: 100 },
      undefined,
      listener,
    )

    expect(result).toEqual(cached)
    expect(getPlaybackCandidates).not.toHaveBeenCalled()
    expect(listener).toHaveBeenCalledTimes(5)
    expect(mocks.setMany).not.toHaveBeenCalled()
  })

  it('reuses list-identity cache rows and extracts only the missing times when identities match', async () => {
    mocks.getMany.mockResolvedValue([frame(20), undefined, undefined, undefined, undefined])
    mocks.extractVideoFrames.mockImplementation(async (options) => {
      const generated = (options.requestedTimes ?? []).map(frame)
      for (const [index, nextFrame] of generated.entries())
        await options.onFrame?.(nextFrame, index)
      return generated
    })
    const { api } = fakeApi([candidate('resource-fixture', 'mp4', 'h264:mkv', 'gcid-1:m1:100')])

    const result = await new VideoCoverLoader(api).load(
      { fileId: 'file-fixture', fileName: 'fixture.mkv', gcid: 'gcid-1', modifiedAt: 'm1', duration: 100 },
    )

    // One cache read under the matching list identity, no second read.
    expect(mocks.getMany).toHaveBeenCalledTimes(1)
    expect(mocks.getMany.mock.calls[0]?.[0]).toBe('gcid-1:m1:100')
    expect(mocks.extractVideoFrames.mock.calls.map(([options]) => options.requestedTimes)).toEqual([
      [32], [44, 56, 68],
    ])
    expect(result.map(item => item.seekTime)).toEqual([20, 32, 44, 56, 68])
  })

  it('re-reads the cache with the canonical identity when the list identity differs', async () => {
    mocks.getMany.mockResolvedValue([frame(20), undefined, undefined, undefined, undefined])
    mocks.extractVideoFrames.mockImplementation(async (options) => {
      const generated = (options.requestedTimes ?? []).map(frame)
      for (const [index, nextFrame] of generated.entries())
        await options.onFrame?.(nextFrame, index)
      return generated
    })
    const { api } = fakeApi([candidate('resource-fixture', 'mp4', 'h264:mkv', 'canonical-identity')])

    await new VideoCoverLoader(api).load(
      { fileId: 'file-fixture', fileName: 'fixture.mkv', gcid: 'gcid-1', modifiedAt: 'm1', duration: 100 },
    )

    expect(mocks.getMany).toHaveBeenCalledTimes(2)
    expect(mocks.getMany.mock.calls.map(([identity]) => identity)).toEqual([
      'gcid-1:m1:100',
      'canonical-identity',
    ])
  })

  it('starts the top signed-source fetch before the scheduler extraction task', async () => {
    mocks.getMany.mockResolvedValue([undefined, undefined, undefined, undefined, undefined])
    const order: string[] = []
    const scheduler = {
      run: async <T>(_signal: AbortSignal | undefined, task: () => Promise<T>): Promise<T> => {
        order.push('scheduler-run')
        return task()
      },
    }
    const getPlaybackSourceForCandidate = vi.fn(async () => {
      order.push('signed-source')
      return sourceFor(primaryCandidate)
    })
    mocks.extractVideoFrames.mockImplementation(async (options) => {
      order.push('extract')
      const generated = (options.requestedTimes ?? []).map(frame)
      for (const [index, nextFrame] of generated.entries())
        await options.onFrame?.(nextFrame, index)
      return generated
    })
    const api = {
      getPlaybackCandidates: async () => [primaryCandidate],
      getPlaybackSourceForCandidate,
    } as unknown as VideoGuangyaApi

    await new VideoCoverLoader(api, scheduler).load(
      { fileId: 'file-fixture', fileName: 'fixture.mkv', gcid: 'gcid-1', modifiedAt: 'm1', duration: 100 },
    )

    expect(order[0]).toBe('signed-source')
    expect(order).toContain('scheduler-run')
    expect(order).toContain('extract')
    expect(order.indexOf('signed-source')).toBeLessThan(order.indexOf('scheduler-run'))
  })

  it('keeps partial frames when a low-quality candidate fails and fills only missing times from the fallback', async () => {
    const low = candidate('resource-low-hevc-hls', 'hls', 'hevc:hls')
    const original = candidate('resource-original-hevc-mkv', 'mp4', 'hevc:mkv')
    const cachedFrame = frame(20)
    mocks.getMany.mockResolvedValue([cachedFrame, undefined, undefined, undefined, undefined])
    let extraction = 0
    mocks.extractVideoFrames.mockImplementation(async (options) => {
      extraction += 1
      if (extraction === 1) {
        await options.onFrame?.(frame(32), 0)
        throw new VideoFrameError('浏览器无法解码视频')
      }
      const generated = (options.requestedTimes ?? []).map(frame)
      for (const [index, nextFrame] of generated.entries())
        await options.onFrame?.(nextFrame, index)
      return generated
    })
    const { api, getPlaybackSourceForCandidate } = fakeApi([low, original])

    const result = await new VideoCoverLoader(api).load(
      { fileId: 'file-fixture', fileName: 'fixture.mkv' },
    )

    expect(mocks.extractVideoFrames.mock.calls.map(([options]) => options.requestedTimes)).toEqual([
      [32, 44, 56, 68], [44], [56, 68],
    ])
    expect(getPlaybackSourceForCandidate.mock.calls.map(([, nextCandidate, , forceRefresh]) => [
      nextCandidate.resource.gcid,
      forceRefresh,
    ])).toEqual([
      ['resource-low-hevc-hls', false],
      ['resource-original-hevc-mkv', false],
    ])
    expect(result.map(item => item.seekTime)).toEqual([20, 32, 44, 56, 68])
  })

  it('remembers deterministic capability failures for later files', async () => {
    const low = candidate('resource-low-hevc-hls', 'hls', 'hevc:hls')
    const original = candidate('resource-original-hevc-mkv', 'mp4', 'hevc:mkv')
    mocks.getMany.mockResolvedValue([undefined, undefined, undefined, undefined, undefined])
    mocks.extractVideoFrames.mockImplementation(async (options) => {
      if (options.source.kind === 'hls')
        throw new VideoFrameError('浏览器不支持该 HLS 视频')
      const generated = (options.requestedTimes ?? []).map(frame)
      for (const [index, nextFrame] of generated.entries())
        await options.onFrame?.(nextFrame, index)
      return generated
    })
    const { api, getPlaybackSourceForCandidate } = fakeApi([low, original])
    const loader = new VideoCoverLoader(api)

    await loader.load({ fileId: 'file-one', fileName: 'one.mkv' })
    mocks.getMany.mockResolvedValue([undefined, undefined, undefined, undefined, undefined])
    await loader.load({ fileId: 'file-two', fileName: 'two.mkv' })

    const signedResources = getPlaybackSourceForCandidate.mock.calls.map(([, nextCandidate]) => nextCandidate.resource.gcid)
    expect(signedResources).toEqual([
      'resource-low-hevc-hls',
      'resource-original-hevc-mkv',
      'resource-original-hevc-mkv',
    ])
  })

  it('refreshes a signed source once after an auth failure', async () => {
    mocks.getMany.mockResolvedValue([undefined, undefined, undefined, undefined, undefined])
    mocks.extractVideoFrames.mockImplementation(async (options) => {
      const generated = (options.requestedTimes ?? []).map(frame)
      for (const [index, nextFrame] of generated.entries())
        await options.onFrame?.(nextFrame, index)
      return generated
    })
    const { api, getPlaybackSourceForCandidate } = fakeApi([primaryCandidate])
    getPlaybackSourceForCandidate
      .mockRejectedValueOnce(new VideoGuangyaApiError('AUTH', 'expired'))
      .mockImplementation(async (_file, nextCandidate: PlaybackCandidate) => sourceFor(nextCandidate))

    await new VideoCoverLoader(api).load({ fileId: 'auth', fileName: 'auth.mp4' })

    expect(getPlaybackSourceForCandidate.mock.calls.map(([, , , forceRefresh]) => forceRefresh)).toEqual([false, true])
  })

  it('does not refresh a signed URL for a decoder timeout and falls back', async () => {
    const low = candidate('resource-low-hevc-hls', 'hls', 'hevc:hls')
    const original = candidate('resource-original-hevc-mkv', 'mp4', 'hevc:mkv')
    mocks.getMany.mockResolvedValue([undefined, undefined, undefined, undefined, undefined])
    mocks.extractVideoFrames.mockImplementation(async (options) => {
      if (options.source.kind === 'hls')
        throw new VideoFrameError('读取视频帧超时')
      const generated = (options.requestedTimes ?? []).map(frame)
      for (const [index, nextFrame] of generated.entries())
        await options.onFrame?.(nextFrame, index)
      return generated
    })
    const { api, getPlaybackSourceForCandidate } = fakeApi([low, original])

    const result = await new VideoCoverLoader(api).load(
      { fileId: 'file-fixture', fileName: 'fixture.mkv' },
    )

    expect(getPlaybackSourceForCandidate).toHaveBeenCalledTimes(2)
    expect(result.map(item => item.seekTime)).toEqual([20, 32, 44, 56, 68])
  })

  it('preserves total-deadline identity when an underlying abort becomes AbortError', async () => {
    vi.useFakeTimers()
    const getPlaybackCandidates = vi.fn((_file, signal?: AbortSignal) => new Promise<PlaybackCandidate[]>((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(new DOMException('transport aborted', 'AbortError')), { once: true })
    }))
    const api = { getPlaybackCandidates, getPlaybackSourceForCandidate: vi.fn() } as unknown as VideoGuangyaApi
    const promise = new VideoCoverLoader(api).load({ fileId: 'deadline', fileName: 'deadline.mp4' })
    const rejection = expect(promise).rejects.toBeInstanceOf(VideoCoverDeadlineError)
    await vi.advanceTimersByTimeAsync(60_001)
    await rejection
  })

  it('keeps visibility cancellation as AbortError rather than a deadline', async () => {
    vi.useFakeTimers()
    const getPlaybackCandidates = vi.fn((_file, signal?: AbortSignal) => new Promise<PlaybackCandidate[]>((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(new DOMException('visibility', 'AbortError')), { once: true })
    }))
    const api = { getPlaybackCandidates, getPlaybackSourceForCandidate: vi.fn() } as unknown as VideoGuangyaApi
    const visibility = new AbortController()
    const promise = new VideoCoverLoader(api).load({ fileId: 'visibility', fileName: 'visibility.mp4' }, visibility.signal)
    visibility.abort()
    await expect(promise).rejects.toMatchObject({ name: 'AbortError' })
    await vi.advanceTimersByTimeAsync(60_001)
  })

  it('propagates cancellation without signing or extracting another candidate', async () => {
    const low = candidate('resource-low-hevc-hls', 'hls', 'hevc:hls')
    const original = candidate('resource-original-hevc-mkv', 'mp4', 'hevc:mkv')
    mocks.getMany.mockResolvedValue([undefined, undefined, undefined, undefined, undefined])
    mocks.extractVideoFrames.mockRejectedValue(new DOMException('cancelled', 'AbortError'))
    const { api, getPlaybackSourceForCandidate } = fakeApi([low, original])

    await expect(new VideoCoverLoader(api).load(
      { fileId: 'file-fixture', fileName: 'fixture.mkv' },
    )).rejects.toMatchObject({ name: 'AbortError' })

    expect(getPlaybackSourceForCandidate).toHaveBeenCalledTimes(1)
    expect(mocks.extractVideoFrames).toHaveBeenCalledTimes(1)
  })
})
