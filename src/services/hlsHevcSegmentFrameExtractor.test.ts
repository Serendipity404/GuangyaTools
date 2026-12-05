import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PlaybackSource } from '@/types/guangya'

const mocks = vi.hoisted(() => ({
  demuxHevcTsSegment: vi.fn(),
  isConfigSupported: vi.fn(),
  configured: [] as VideoDecoderConfig[],
  chunks: [] as Array<{ type: string, timestamp: number, duration?: number, data: Uint8Array }>,
  decoderCount: 0,
  flushCount: 0,
  closedFrames: [] as Array<ReturnType<typeof vi.fn>>,
  flushMode: 'resolve' as 'resolve' | 'stall' | 'deferred',
  resolveFlush: undefined as (() => void) | undefined,
  deferBlob: false,
  deferredBlobs: [] as Array<() => void>,
}))

vi.mock('@/services/hevcTsDemuxer', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/hevcTsDemuxer')>()
  return { ...actual, demuxHevcTsSegment: mocks.demuxHevcTsSegment }
})

import { extractHlsSegmentFrames, HlsSegmentFastPathError, resetHlsPlaylistCacheForTests } from './hlsSegmentFrameExtractor'

const source: PlaybackSource = {
  url: 'https://media.invalid/hevc/index.m3u8',
  resource: {
    gcid: 'resource-hevc-hls',
    info: { videoCodec: 'hevc', container: 'mpegts' },
  },
  kind: 'hls',
  duration: 100,
  contentIdentity: 'identity-hevc-hls',
}

class FakeEncodedVideoChunk {
  readonly type: EncodedVideoChunkType
  readonly timestamp: number
  readonly duration: number | null
  readonly byteLength: number
  readonly data: Uint8Array

  constructor(init: EncodedVideoChunkInit) {
    this.type = init.type
    this.timestamp = init.timestamp
    this.duration = init.duration ?? null
    this.data = new Uint8Array(init.data as ArrayBuffer)
    this.byteLength = this.data.byteLength
    mocks.chunks.push({
      type: this.type,
      timestamp: this.timestamp,
      ...(this.duration !== null ? { duration: this.duration } : {}),
      data: this.data,
    })
  }

  copyTo(destination: AllowSharedBufferSource): void {
    new Uint8Array(destination as ArrayBuffer).set(this.data)
  }
}

class FakeVideoDecoder {
  static isConfigSupported = mocks.isConfigSupported
  readonly decodeQueueSize = 0
  state: CodecState = 'unconfigured'
  private readonly output: (frame: VideoFrame) => void

  constructor(init: VideoDecoderInit) {
    mocks.decoderCount += 1
    this.output = init.output
  }

  configure(config: VideoDecoderConfig): void {
    mocks.configured.push(config)
    this.state = 'configured'
  }

  decode(chunk: FakeEncodedVideoChunk): void {
    const close = vi.fn()
    mocks.closedFrames.push(close)
    this.output({
      timestamp: chunk.timestamp,
      duration: chunk.duration,
      displayWidth: 852,
      displayHeight: 480,
      codedWidth: 852,
      codedHeight: 480,
      close,
    } as unknown as VideoFrame)
  }

  flush(): Promise<void> {
    mocks.flushCount += 1
    if (mocks.flushMode === 'stall') return new Promise(() => {})
    if (mocks.flushMode === 'deferred') return new Promise(resolve => { mocks.resolveFlush = resolve })
    return Promise.resolve()
  }

  close(): void {
    this.state = 'closed'
  }
}

class FakeOffscreenCanvas {
  constructor(public width: number, public height: number) {}

  getContext(): { drawImage: ReturnType<typeof vi.fn> } {
    return { drawImage: vi.fn() }
  }

  convertToBlob(): Promise<Blob> {
    if (!mocks.deferBlob) return Promise.resolve(new Blob(['frame'], { type: 'image/webp' }))
    return new Promise(resolve => mocks.deferredBlobs.push(() => resolve(new Blob(['frame'], { type: 'image/webp' }))))
  }
}

function stubPlaylistAndSegment(playlist = `#EXTM3U
#EXT-X-TARGETDURATION:100
#EXTINF:100,
#EXT-X-BYTERANGE:1@0
segment.ts
#EXT-X-ENDLIST
`): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn()
    .mockResolvedValueOnce(new Response(playlist, { status: 200 }))
    .mockResolvedValueOnce(new Response(Uint8Array.of(0x47), {
      status: 200,
      headers: { 'content-length': '1' },
    }))
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

beforeEach(() => {
  resetHlsPlaylistCacheForTests()
  mocks.configured.length = 0
  mocks.chunks.length = 0
  mocks.decoderCount = 0
  mocks.flushCount = 0
  mocks.closedFrames.length = 0
  mocks.flushMode = 'resolve'
  mocks.resolveFlush = undefined
  mocks.deferBlob = false
  mocks.deferredBlobs.length = 0
  mocks.demuxHevcTsSegment.mockReset().mockReturnValue({
    codec: 'hev1.1.6.L93.B0',
    width: 852,
    height: 480,
    samples: [
      { pts: 0, duration: 20, keyframe: true, data: Uint8Array.of(0, 0, 0, 1, 0x26, 1, 0x80) },
      { pts: 20, duration: 1, keyframe: false, data: Uint8Array.of(0, 0, 0, 1, 0x02, 1, 0x80) },
    ],
  })
  mocks.isConfigSupported.mockReset().mockResolvedValue({
    supported: true,
    config: { codec: 'hev1.1.6.L93.B0' },
  })
  vi.stubGlobal('EncodedVideoChunk', FakeEncodedVideoChunk)
  vi.stubGlobal('VideoDecoder', FakeVideoDecoder)
  vi.stubGlobal('OffscreenCanvas', FakeOffscreenCanvas)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('HEVC HLS WebCodecs fast path', () => {
  it('probes the exact HEVC config and sends Annex-B access units to VideoDecoder', async () => {
    const fetchMock = stubPlaylistAndSegment()
    const listener = vi.fn()

    const frames = await extractHlsSegmentFrames({
      source,
      durationHint: 100,
      signal: undefined,
      requestedTimes: [20],
      onFrame: listener,
    })

    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(mocks.isConfigSupported).toHaveBeenCalledWith({
      codec: 'hev1.1.6.L93.B0',
      codedWidth: 852,
      codedHeight: 480,
    })
    expect(mocks.configured).toEqual([{
      codec: 'hev1.1.6.L93.B0',
      codedWidth: 852,
      codedHeight: 480,
    }])
    expect(mocks.chunks.map(chunk => ({ type: chunk.type, timestamp: chunk.timestamp }))).toEqual([
      { type: 'key', timestamp: 0 },
      { type: 'delta', timestamp: 20_000_000 },
    ])
    expect([...mocks.chunks[0]!.data.slice(0, 4)]).toEqual([0, 0, 0, 1])
    expect(frames).toEqual([expect.objectContaining({ width: 480, height: 270, seekTime: 20 })])
    expect(listener).toHaveBeenCalledTimes(1)
  })

  it('batches multiple targets in one exact segment through one demux/decoder/flush and closes frames once', async () => {
    const fetchMock = stubPlaylistAndSegment()
    const listener = vi.fn()

    const frames = await extractHlsSegmentFrames({
      source,
      durationHint: 100,
      signal: undefined,
      requestedTimes: [20, 40],
      onFrame: listener,
    })

    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(mocks.demuxHevcTsSegment).toHaveBeenCalledTimes(1)
    expect(mocks.decoderCount).toBe(1)
    expect(mocks.configured).toHaveLength(1)
    expect(mocks.flushCount).toBe(1)
    expect(frames.map(frame => frame.seekTime)).toEqual([20, 40])
    expect(listener.mock.calls.map(([, index]) => index)).toEqual([0, 1])
    expect(mocks.closedFrames.every(close => close.mock.calls.length === 1)).toBe(true)
  })

  it('publishes the first same-segment target before the decoder flush/latest target completes', async () => {
    stubPlaylistAndSegment()
    mocks.flushMode = 'deferred'
    const listener = vi.fn()
    const extraction = extractHlsSegmentFrames({
      source,
      durationHint: 100,
      signal: undefined,
      requestedTimes: [20, 40],
      onFrame: listener,
    })

    await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(1))
    expect(listener.mock.calls[0]?.[1]).toBe(0)
    expect(mocks.flushCount).toBe(1)
    mocks.resolveFlush?.()
    await extraction
    expect(listener.mock.calls.map(([, index]) => index)).toEqual([0, 1])
  })

  it('checks abort after deferred canvas conversion and closes every decoded frame without callbacks', async () => {
    stubPlaylistAndSegment()
    mocks.deferBlob = true
    const controller = new AbortController()
    const listener = vi.fn()
    const extraction = extractHlsSegmentFrames({
      source,
      durationHint: 100,
      signal: controller.signal,
      requestedTimes: [20, 40],
      onFrame: listener,
    })
    await vi.waitFor(() => expect(mocks.deferredBlobs.length).toBeGreaterThan(0))
    controller.abort()
    mocks.deferredBlobs.splice(0).forEach(resolve => resolve())
    await expect(extraction).rejects.toMatchObject({ name: 'AbortError' })
    expect(listener).not.toHaveBeenCalled()
    expect(mocks.closedFrames.every(close => close.mock.calls.length === 1)).toBe(true)
  })

  it('keeps different byte ranges as separate sequential decoder groups', async () => {
    const playlist = `#EXTM3U
#EXT-X-TARGETDURATION:50
#EXTINF:50,
#EXT-X-BYTERANGE:1@0
segment.ts
#EXTINF:50,
#EXT-X-BYTERANGE:1@1
segment.ts
#EXT-X-ENDLIST
`
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(playlist, { status: 200 }))
      .mockImplementation(() => Promise.resolve(new Response(Uint8Array.of(0x47), {
        status: 206,
        headers: { 'content-length': '1' },
      })))
    vi.stubGlobal('fetch', fetchMock)

    const frames = await extractHlsSegmentFrames({
      source,
      durationHint: 100,
      signal: undefined,
      requestedTimes: [20, 70],
    })

    expect(frames.map(frame => frame.seekTime)).toEqual([20, 70])
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(fetchMock.mock.calls.slice(1).map(([, init]) => init.headers)).toEqual([
      { Range: 'bytes=0-0' },
      { Range: 'bytes=1-1' },
    ])
    expect(mocks.demuxHevcTsSegment).toHaveBeenCalledTimes(2)
    expect(mocks.decoderCount).toBe(2)
    expect(mocks.flushCount).toBe(2)
  })

  it('does not merge repeated identical URI/range occurrences at different timeline positions', async () => {
    const playlist = `#EXTM3U
#EXT-X-TARGETDURATION:50
#EXTINF:50,
segment.ts
#EXTINF:50,
segment.ts
#EXT-X-ENDLIST
`
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(playlist, { status: 200 }))
      .mockImplementation(() => Promise.resolve(new Response(Uint8Array.of(0x47), {
        status: 200,
        headers: { 'content-length': '1' },
      })))
    vi.stubGlobal('fetch', fetchMock)

    await extractHlsSegmentFrames({ source, durationHint: 100, signal: undefined, requestedTimes: [20, 70] })

    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(mocks.demuxHevcTsSegment).toHaveBeenCalledTimes(2)
    expect(mocks.decoderCount).toBe(2)
  })

  it('rejects unsupported HEVC configurations before constructing a decoder', async () => {
    stubPlaylistAndSegment()
    mocks.isConfigSupported.mockResolvedValue({
      supported: false,
      config: { codec: 'hev1.1.6.L93.B0' },
    })

    await expect(extractHlsSegmentFrames({
      source,
      durationHint: 100,
      signal: undefined,
      requestedTimes: [20],
    })).rejects.toEqual(expect.objectContaining<HlsSegmentFastPathError>({
      name: 'HlsSegmentFastPathError',
      message: '浏览器不支持该 HLS 视频编码',
      reason: 'capability',
    }))
    expect(mocks.configured).toHaveLength(0)
  })

  it('bounds a stalled VideoDecoder flush with the extraction timeout', async () => {
    stubPlaylistAndSegment()
    mocks.flushMode = 'stall'

    await expect(extractHlsSegmentFrames({
      source,
      durationHint: 100,
      signal: undefined,
      timeoutMs: 5,
      requestedTimes: [20],
    })).rejects.toEqual(expect.objectContaining<HlsSegmentFastPathError>({
      name: 'HlsSegmentFastPathError',
      message: 'HLS 视频分片解码超时',
      reason: 'decode',
    }))
  })
})
