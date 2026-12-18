import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createHlsSegmentBufferLoader,
  useSegmentHead,
  findHlsSegment,
  HlsSegmentFastPathError,
  loadHlsMediaPlaylist,
  parseHlsPlaylist,
  resetHlsPlaylistCacheForTests,
  type HlsSegment,
} from './hlsSegmentFrameExtractor'

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

beforeEach(() => {
  resetHlsPlaylistCacheForTests()
})

const masterPlaylist = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=2400000,RESOLUTION=1280x720
high/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=400000,RESOLUTION=426x240
low/index.m3u8
`

const mediaPlaylist = `#EXTM3U
#EXT-X-TARGETDURATION:5
#EXTINF:4,
segments/one.ts
#EXTINF:5,
segments/two.ts
#EXT-X-ENDLIST
`

describe('HLS playlist planning', () => {
  it('selects the lowest-bandwidth master variant and resolves relative media URLs', () => {
    const master = parseHlsPlaylist(masterPlaylist, 'https://media.invalid/master/main.m3u8')
    expect(master.variantUrl).toBe('https://media.invalid/master/low/index.m3u8')
    expect(master.bandwidth).toBe(400000)

    const media = parseHlsPlaylist(mediaPlaylist, master.variantUrl!)
    expect(media.duration).toBe(9)
    expect(media.segments).toEqual([
      expect.objectContaining({
        url: 'https://media.invalid/master/low/segments/one.ts',
        startTime: 0,
        endTime: 4,
      }),
      expect.objectContaining({
        url: 'https://media.invalid/master/low/segments/two.ts',
        startTime: 4,
        endTime: 9,
      }),
    ])
    expect(findHlsSegment(media.segments, 4).url).toContain('/two.ts')
  })

  it('loads a master and media playlist in sequence', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(masterPlaylist, { status: 200 }))
      .mockResolvedValueOnce(new Response(mediaPlaylist, { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)

    const playlist = await loadHlsMediaPlaylist('https://media.invalid/master/main.m3u8')

    expect(playlist.duration).toBe(9)
    expect(playlist.bandwidth).toBe(400000)
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      'https://media.invalid/master/main.m3u8',
      'https://media.invalid/master/low/index.m3u8',
    ])
  })

  it('marks encrypted and fMP4 playlists as incompatible with the TS fast path', () => {
    const encrypted = parseHlsPlaylist(`#EXTM3U
#EXT-X-KEY:METHOD=AES-128,URI="key.bin"
#EXTINF:4,
one.ts
`, 'https://media.invalid/list.m3u8')
    const fragmentedMp4 = parseHlsPlaylist(`#EXTM3U
#EXT-X-MAP:URI="init.mp4"
#EXTINF:4,
one.m4s
`, 'https://media.invalid/list.m3u8')

    expect(encrypted.fastPathCompatible).toBe(false)
    expect(fragmentedMp4.fastPathCompatible).toBe(false)
  })
})

describe('HLS playlist cache', () => {
  it('reuses a cached playlist for the same URL without refetching', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(masterPlaylist, { status: 200 }))
      .mockResolvedValueOnce(new Response(mediaPlaylist, { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)

    const first = await loadHlsMediaPlaylist('https://media.invalid/master/main.m3u8')
    const second = await loadHlsMediaPlaylist('https://media.invalid/master/main.m3u8')

    expect(first.duration).toBe(9)
    expect(second).toBe(first)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('deduplicates concurrent in-flight fetches for the same signal', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(masterPlaylist, { status: 200 }))
      .mockResolvedValueOnce(new Response(mediaPlaylist, { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const signal = new AbortController().signal

    const [first, second] = await Promise.all([
      loadHlsMediaPlaylist('https://media.invalid/master/main.m3u8', signal),
      loadHlsMediaPlaylist('https://media.invalid/master/main.m3u8', signal),
    ])

    expect(first).toBe(second)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('refetches after the cache TTL expires', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(masterPlaylist, { status: 200 }))
      .mockResolvedValueOnce(new Response(mediaPlaylist, { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)

    const first = await loadHlsMediaPlaylist('https://media.invalid/master/main.m3u8')

    vi.useFakeTimers()
    vi.setSystemTime(Date.now() + 2 * 60_000 + 1)
    fetchMock
      .mockResolvedValueOnce(new Response(masterPlaylist, { status: 200 }))
      .mockResolvedValueOnce(new Response(mediaPlaylist, { status: 200 }))
    const second = await loadHlsMediaPlaylist('https://media.invalid/master/main.m3u8')
    vi.useRealTimers()

    expect(second).not.toBe(first)
    expect(fetchMock).toHaveBeenCalledTimes(4)
  })
})

describe('HLS segment fetching', () => {
  const segment: HlsSegment = {
    url: 'https://media.invalid/segment.ts',
    startTime: 0,
    endTime: 4,
    duration: 4,
    byteRange: { offset: 100, length: 188 },
  }

  it('stops background reads at the shared byte limit even without content-length', async () => {
    const cap = { remaining: 200, segments: new Set<number>() }
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array(188), { status: 206 })))
    const load = createHlsSegmentBufferLoader(undefined, 1000, 1, undefined, cap)
    await load(segment)
    expect(cap.remaining).toBe(12)
    await expect(load({ ...segment, url: segment.url + '?2' })).rejects.toThrow('预览流量')
    expect(cap.remaining).toBeLessThanOrEqual(0)
  })

  it('deduplicates the same segment request and applies its byte range', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(new Uint8Array(188), {
      status: 206,
      headers: { 'content-length': '188' },
    }))
    vi.stubGlobal('fetch', fetchMock)
    const load = createHlsSegmentBufferLoader(undefined)

    const [first, second] = await Promise.all([load(segment), load(segment)])

    expect(first.byteLength).toBe(188)
    expect(second).toBe(first)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0]?.[1]?.headers).toEqual({ Range: 'bytes=100-287' })
    expect(load.retainedCount).toBe(1)
    load.release(segment)
    expect(load.retainedCount).toBe(0)
  })

  it('preserves the target timestamp for timeline previews even on large or unknown-rate segments', () => {
    const ts = { ...segment, byteRange: undefined, duration: 10 }
    for (const rate of [undefined, 8_000_000]) {
      expect(useSegmentHead(ts, rate)).toBe(true)
      expect(useSegmentHead(ts, rate, {})).toBe(false)
    }
  })

  it('requests only the TS-aligned head range when headBytes is set', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(new Uint8Array(188), {
      status: 206,
      headers: { 'content-length': '188' },
    }))
    vi.stubGlobal('fetch', fetchMock)
    const load = createHlsSegmentBufferLoader(undefined)
    const headSegment: HlsSegment = { ...segment, byteRange: undefined, headBytes: 64 * 1024 }

    await load(headSegment)

    // 64KB aligned down to TS packet boundaries: 348 * 188 - 1 = 65423.
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0]?.[1]?.headers).toEqual({ Range: 'bytes=0-65423' })
    load.release(headSegment)
    await load.cancelAndDrain()
  })

  it('releases successful rolling-prefetch buffers so retention stays bounded', async () => {
    const segments = Array.from({ length: 8 }, (_, index): HlsSegment => ({
      ...segment,
      url: `https://media.invalid/${index}.ts`,
      startTime: index * 4,
      endTime: (index + 1) * 4,
      byteRange: undefined,
    }))
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(new Uint8Array(188), { status: 200 }))))
    const load = createHlsSegmentBufferLoader(undefined, 1000, 2)
    const pending = new Map<number, Promise<ArrayBuffer>>()
    const prefetch = (index: number) => {
      if (segments[index] && !pending.has(index)) pending.set(index, load(segments[index]!))
    }
    prefetch(0); prefetch(1)
    let peak = load.retainedCount
    for (let index = 0; index < segments.length; index += 1) {
      await pending.get(index)
      pending.delete(index)
      prefetch(index + 2)
      peak = Math.max(peak, load.retainedCount)
      load.release(segments[index]!)
    }
    expect(peak).toBeLessThanOrEqual(3)
    expect(load.retainedCount).toBe(0)
    await load.cancelAndDrain()
  })

  it('bounds speculative ownership and aborts/drains siblings on the first failure', async () => {
    const second: HlsSegment = { ...segment, url: 'https://media.invalid/second.ts', byteRange: undefined }
    const third: HlsSegment = { ...segment, url: 'https://media.invalid/third.ts', byteRange: undefined }
    let secondAborted = false
    const fetchMock = vi.fn((url: string, init: RequestInit) => {
      if (url.includes('segment.ts')) return Promise.resolve(new Response('', { status: 500 }))
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => {
          if (url.includes('second.ts')) secondAborted = true
          reject(new DOMException('cancelled', 'AbortError'))
        }, { once: true })
      })
    })
    vi.stubGlobal('fetch', fetchMock)
    const load = createHlsSegmentBufferLoader(undefined, 1000, 2)
    const firstRequest = load(segment)
    const secondRequest = load(second)
    const thirdRequest = load(third)

    await expect(firstRequest).rejects.toMatchObject({ name: 'HlsSegmentFastPathError' })
    await load.cancelAndDrain()
    await expect(secondRequest).rejects.toMatchObject({ name: 'AbortError' })
    await expect(thirdRequest).rejects.toBeDefined()
    expect(secondAborted).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('propagates cancellation as AbortError', async () => {
    const fetchMock = vi.fn((_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(new DOMException('cancelled', 'AbortError')), { once: true })
    }))
    vi.stubGlobal('fetch', fetchMock)
    const controller = new AbortController()
    const load = createHlsSegmentBufferLoader(controller.signal, 1000)

    const request = load(segment)
    controller.abort()

    await expect(request).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('times out stalled requests', async () => {
    const fetchMock = vi.fn((_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(new DOMException('timeout', 'AbortError')), { once: true })
    }))
    vi.stubGlobal('fetch', fetchMock)
    const load = createHlsSegmentBufferLoader(undefined, 5)

    await expect(load(segment)).rejects.toEqual(expect.objectContaining<HlsSegmentFastPathError>({
      name: 'HlsSegmentFastPathError',
      message: '读取 HLS 视频分片超时',
      reason: 'download-timeout',
    }))
  })
})
