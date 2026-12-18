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
import { coverFailure, VideoCoverDeadlineError, VideoCoverLoader } from './videoCoverLoader'
import { LegacyVideoError } from './softwareVideoDecoder'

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
  it.each(['ffmpeg-first', 'browser-first'] as const)('fills only missing slots across %s routes and isolates cache', async mode => {
    const fixture = fakeApi([primaryCandidate])
    mocks.getMany.mockResolvedValue(Array(5).fill(undefined))
    const routes: string[] = []
    mocks.extractVideoFrames.mockImplementation(async o => {
      routes.push(o.source.extraction ?? 'media')
      for (const time of o.requestedTimes!) {
        await o.onFrame(frame(time))
        if (routes.length === 1) throw new LegacyVideoError('decoder')
      }
    })
    const loader = new VideoCoverLoader(fixture.api, undefined, undefined, undefined, undefined, mode)
    const result = await loader.load({ fileId: 'fixture', fileName: 'a.mkv' })
    expect(result.map(f => f.seekTime)).toEqual([20, 32, 44, 56, 68])
    expect(routes).toEqual(mode === 'ffmpeg-first' ? ['ffmpeg', 'media', 'media'] : ['media', 'ffmpeg'])
    expect(mocks.setMany.mock.calls[0][0]).toBe(`${mode}:identity-fixture`)
  })

  it('never starts a media session for HLS in strict mode, including after signing', async () => {
    mocks.getMany.mockResolvedValue(Array(5).fill(undefined))
    const hls = candidate('hls', 'hls', 'h264:hls')
    for (const entry of [hls, primaryCandidate]) {
      const fixture = fakeApi([entry])
      fixture.getPlaybackSourceForCandidate.mockResolvedValue(sourceFor(hls))
      const loader = new VideoCoverLoader(fixture.api, undefined, undefined, undefined, undefined, 'ffmpeg-only')
      await expect(loader.load({ fileId: 'fixture', fileName: 'a.mkv' })).rejects.toMatchObject({ reason: 'direct' })
      expect(fixture.getPlaybackSourceForCandidate).toHaveBeenCalledTimes(entry === hls ? 0 : 1)
      expect(mocks.extractVideoFrames).not.toHaveBeenCalled()
    }
  })

  it('prefers direct resources and disables the WebCodecs shortcut', async () => {
    const fixture = fakeApi([candidate('hls', 'hls', 'h264:hls'), primaryCandidate])
    mocks.getMany.mockResolvedValue(Array(5).fill(undefined))
    mocks.extractVideoFrames.mockImplementation(async o => {
      for (const time of o.requestedTimes!) await o.onFrame(frame(time))
    })
    await new VideoCoverLoader(fixture.api, undefined, undefined, undefined, undefined, 'ffmpeg-first')
      .load({ fileId: 'fixture', fileName: 'a.avi' })
    expect(mocks.extractVideoFrames.mock.calls[0][0].source).toMatchObject({ kind: 'mp4', extraction: 'ffmpeg' })
    expect(fixture.getPlaybackSourceForCandidate).toHaveBeenCalledOnce()
  })

  it.each(['budget', 'range', 'decoder', 'format', 'component', 'signature', 'timeout'])('reports %s without exposing a URL', reason => {
    expect(coverFailure(new LegacyVideoError(reason))).toMatchObject({ reason, message: expect.stringMatching(/[\u4e00-\u9fff]/) })
  })

  it.each(['avi', 'mpegps'] as const)('batches uncached %s slots in one job and excludes cached packet offsets', async extraction => {
    const original = candidate('original', 'mp4', `video:${extraction}`)
    original.extraction = extraction
    const fixture = fakeApi([original])
    fixture.getPlaybackSourceForCandidate.mockResolvedValue({ ...sourceFor(original), extraction })
    mocks.getMany.mockResolvedValue([{ ...frame(20), packetPosition: 1001 }, undefined, undefined, undefined, undefined])
    mocks.extractVideoFrames.mockImplementation(async options => {
      expect(options.requestedTimes).toEqual([32, 44, 56, 68])
      expect(options.usedPositions).toEqual([1001])
      for (const time of options.requestedTimes) await options.onFrame(frame(time))
    })
    const frames = await new VideoCoverLoader(fixture.api).load({ fileId: 'test', fileName: extraction === 'avi' ? 'sample.avi' : 'sample.MPG' })
    expect(frames).toHaveLength(5)
    expect(mocks.extractVideoFrames).toHaveBeenCalledOnce()
  })

  it.each([100, undefined])('publishes MP4 original slots in order with duration %s', async duration => {
    const original = candidate('origin', 'mp4', 'unknown:unknown')
    original.resource = { gcid: 'origin', isOrigin: true }
    if (!duration) delete original.duration
    mocks.getMany.mockResolvedValue(Array(5).fill(undefined))
    mocks.extractVideoFrames.mockImplementation(async options => {
      expect(options.durationHint).toBe(duration)
      const times = options.requestedTimes ?? [20, 32, 44, 56, 68]
      for (const time of times) await options.onFrame(frame(time))
      return times.map(frame)
    })
    const { api } = fakeApi([original])
    const listener = vi.fn()
    const frames = await new VideoCoverLoader(api).load({ fileId: 'test', fileName: 'test.mp4' }, undefined, listener)
    expect(frames.map(f => f.seekTime)).toEqual([20, 32, 44, 56, 68])
    expect(listener.mock.calls.map(([, slot]) => slot)).toEqual([0, 1, 2, 3, 4])
    expect(mocks.extractVideoFrames.mock.calls.map(([options]) => options.requestedTimes)).toEqual(duration ? [[20], [32, 44, 56, 68]] : [undefined])
  })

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

  it('retains a non-leading frame and retries only the other positions with a fresh signature', async () => {
    const fixture = fakeApi([candidate('test', 'hls', 'test')])
    mocks.getMany.mockResolvedValue(Array(5).fill(undefined))
    mocks.extractVideoFrames.mockImplementationOnce(async options => {
      await options.onFrame(frame(44), 2)
      throw new VideoFrameDownloadError('download-timeout')
    }).mockImplementationOnce(async options => {
      for (const time of options.requestedTimes) await options.onFrame(frame(time))
    })
    const loader = new VideoCoverLoader(fixture.api)
    const file = { fileId: 'fixture', fileName: 'fixture.mkv' }
    const listener = vi.fn()
    const frames = await loader.load(file, undefined, listener)
    expect(frames.map(f => f.seekTime)).toEqual([44])
    expect(listener.mock.calls[0][1]).toBe(2)
    const result = await loader.load(file, undefined, listener, undefined, { frames })
    expect(mocks.extractVideoFrames.mock.calls[1][0].requestedTimes).toEqual([20, 32, 56, 68])
    expect(fixture.getPlaybackSourceForCandidate.mock.calls.at(-1)?.[3]).toBe(true)
    expect(result).toHaveLength(5)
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

  it.each(['reuse', 'expiry', 'abort'])('cleans up the first media session on %s', async mode => {
    mocks.getMany.mockResolvedValue(Array(5).fill(undefined))
    vi.useFakeTimers()
    try {
      const close = vi.fn()
      const extractTimes = vi.fn(async (times: number[], publish: (frame: CoverFrame) => void) => {
        for (const t of times) publish(frame(t))
      })
      mocks.extractVideoFrames.mockImplementation(async options => {
        for (const t of options.requestedTimes) await options.onFrame(frame(t))
        options.retainSession?.({ close, extractTimes })
      })
      let runs = 0
      const scheduler = { run: async <T>(_signal: AbortSignal | undefined, task: () => Promise<T>) => {
        if (++runs === 2) {
          if (mode === 'expiry') await vi.advanceTimersByTimeAsync(500)
          if (mode === 'abort') throw new DOMException('cancelled', 'AbortError')
        }
        return task()
      } }
      const result = new VideoCoverLoader(fakeApi([primaryCandidate]).api, scheduler).load({ fileId: 'x', fileName: 'x.mkv' })
      if (mode === 'abort') await expect(result).rejects.toMatchObject({ name: 'AbortError' })
      else expect(await result).toHaveLength(5)
      expect(close).toHaveBeenCalledOnce()
      expect(extractTimes).toHaveBeenCalledTimes(mode === 'reuse' ? 1 : 0)
      expect(mocks.extractVideoFrames).toHaveBeenCalledTimes(mode === 'expiry' ? 2 : 1)
    } finally { vi.useRealTimers() }
  })

  it('re-signs an expired indexed source once without resetting its read budget', async () => {
    mocks.getMany.mockResolvedValue(Array(5).fill(undefined))
    const avi = { ...primaryCandidate, extraction: 'avi' as const }
    const fixture = fakeApi([avi])
    fixture.getPlaybackSourceForCandidate.mockResolvedValue({ ...sourceFor(avi), extraction: 'avi' })
    mocks.extractVideoFrames.mockImplementation(async options => {
      if (options.rangeBudget.requests++ === 0) {
        await options.onFrame(frame(20))
        throw new LegacyVideoError('signature')
      }
      expect(options.requestedTimes).toEqual([32, 44, 56, 68])
      for (const time of options.requestedTimes) await options.onFrame(frame(time))
    })
    expect(await new VideoCoverLoader(fixture.api).load({ fileId: 'x', fileName: 'x.avi' })).toHaveLength(5)
    expect(fixture.getPlaybackSourceForCandidate.mock.calls.map(call => call[3])).toEqual([false, true])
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
