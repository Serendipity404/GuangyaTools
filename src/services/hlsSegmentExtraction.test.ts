import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { extractHlsSegmentFrames, resetHlsPlaylistCacheForTests } from './hlsSegmentFrameExtractor'
import { demuxHevcTsSegment } from './hevcTsDemuxer'
import type { PlaybackSource } from '@/types/guangya'

vi.mock('./hevcTsDemuxer', () => ({
  demuxHevcTsSegment: vi.fn(),
  HevcTsDemuxError: class extends Error {},
}))
const source: PlaybackSource = {
  url: 'https://media.invalid/list', resource: { gcid: 'fixture', info: { videoCodec: 'hevc', container: 'hls' } },
  kind: 'hls', duration: 100, contentIdentity: 'fixture',
}
const closedFrames = vi.fn()
const closedDecoders = vi.fn()
const encode = vi.fn(async () => new Blob(['image']))
const demuxed = {
  codec: 'hvc1.1.6.L93.B0', width: 1920, height: 1080,
  samples: [{ pts: 0, keyframe: true, duration: 0.2, data: new Uint8Array([1]) }],
}

beforeEach(() => {
  resetHlsPlaylistCacheForTests()
  vi.mocked(demuxHevcTsSegment).mockReset().mockReturnValue(demuxed)
  encode.mockReset().mockImplementation(async () => new Blob(['image']))
  vi.stubGlobal('EncodedVideoChunk', class { constructor(public init: EncodedVideoChunkInit) {} })
  vi.stubGlobal('VideoDecoder', class {
    static isConfigSupported = async () => ({ supported: true })
    state = 'configured'
    decodeQueueSize = 0
    constructor(private readonly callbacks: VideoDecoderInit) {}
    configure() {}
    decode() {
      this.callbacks.output({ timestamp: 200000, displayWidth: 1920, displayHeight: 1080, close: closedFrames } as unknown as VideoFrame)
    }
    async flush() {}
    close() { this.state = 'closed'; closedDecoders() }
  })
  vi.stubGlobal('OffscreenCanvas', class {
    constructor(_width: number, _height: number) {}
    getContext() { return { drawImage: vi.fn() } }
    convertToBlob = encode
  })
})
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks() })

function installFetch(playlist = '#EXTM3U\n#EXTINF:100,\nsegment.ts\n#EXT-X-ENDLIST') {
  const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => url === source.url
    ? new Response(playlist)
    : new Response(new Uint8Array(400000)))
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

describe('HLS prefix extraction', () => {
  it('extracts five ordered slots without BANDWIDTH and releases decoder/frame resources', async () => {
    const fetchMock = installFetch()
    const onFrame = vi.fn()
    const frames = await extractHlsSegmentFrames({ source, durationHint: 100, signal: undefined, onFrame })
    expect(frames.map(f => f.seekTime)).toEqual([20, 32, 44, 56, 68])
    expect(frames.every(f => f.width === 480 && f.height === 270)).toBe(true)
    expect(encode).toHaveBeenCalledWith({ type: 'image/webp', quality: 0.75 })
    expect(onFrame.mock.calls.map(([, index]) => index)).toEqual([0, 1, 2, 3, 4])
    expect(fetchMock).toHaveBeenCalledTimes(2) // all five samples group into one segment
    expect(fetchMock.mock.calls[1]?.[1]?.headers).toEqual({})
    expect(vi.mocked(demuxHevcTsSegment).mock.calls[0]?.[0].byteLength).toBe(Math.floor(192 * 1024 / 188) * 188)
    expect(closedFrames).toHaveBeenCalledOnce()
    expect(closedDecoders).toHaveBeenCalledOnce()
  })

  it('upgrades an insufficient prefix exactly once and preserves sampling keys', async () => {
    const fetchMock = installFetch()
    vi.mocked(demuxHevcTsSegment).mockImplementationOnce(() => { throw new Error('incomplete keyframe') }).mockReturnValue(demuxed)
    const onFrame = vi.fn()
    const frames = await extractHlsSegmentFrames({ source, durationHint: 100, signal: undefined, onFrame })
    expect(frames).toHaveLength(5)
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(vi.mocked(demuxHevcTsSegment).mock.calls.map(([b]) => b.byteLength)).toEqual([196460, 400000])
    expect(onFrame).toHaveBeenCalledTimes(5)
  })

  it('does not merge repeated segment URIs at different timeline positions', async () => {
    const fetchMock = installFetch('#EXTM3U\n#EXTINF:50,\nsegment.ts\n#EXTINF:50,\nsegment.ts\n#EXT-X-ENDLIST')
    const onFrame = vi.fn()
    const frames = await extractHlsSegmentFrames({ source, durationHint: 100, signal: undefined, onFrame })
    expect(frames.map(f => f.seekTime)).toEqual([20, 32, 44, 56, 68])
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(onFrame.mock.calls.map(([, index]) => index)).toEqual([0, 1, 2, 3, 4])
    expect(closedDecoders).toHaveBeenCalledTimes(2)
  })

  it('does not retry indefinitely if both prefix and full decode fail', async () => {
    const fetchMock = installFetch()
    vi.mocked(demuxHevcTsSegment).mockImplementation(() => { throw new Error('invalid') })
    await expect(extractHlsSegmentFrames({ source, durationHint: 100, signal: undefined })).rejects.toThrow()
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('does not download a full segment for a canvas encoding failure', async () => {
    const fetchMock = installFetch()
    encode.mockRejectedValue(new Error('encoding unavailable'))
    await expect(extractHlsSegmentFrames({ source, durationHint: 100, signal: undefined })).rejects.toMatchObject({ reason: 'encode' })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('does not publish deferred encoding or start fallback after cancellation', async () => {
    const fetchMock = installFetch()
    const controller = new AbortController()
    encode.mockImplementation(async () => { controller.abort(); return new Blob(['image']) })
    const onFrame = vi.fn()
    await expect(extractHlsSegmentFrames({ source, durationHint: 100, signal: controller.signal, onFrame })).rejects.toMatchObject({ name: 'AbortError' })
    expect(onFrame).not.toHaveBeenCalled()
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(closedDecoders).toHaveBeenCalledOnce()
    expect(closedFrames).toHaveBeenCalledOnce()
  })
})
