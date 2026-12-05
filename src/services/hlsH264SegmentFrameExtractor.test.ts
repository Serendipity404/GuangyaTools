import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PlaybackSource } from '@/types/guangya'

const mocks = vi.hoisted(() => ({
  configured: [] as VideoDecoderConfig[],
  chunks: [] as Array<{ timestamp: number, duration: number | null }>,
  avcHandler: undefined as ((frame: unknown) => void) | undefined,
}))

vi.mock('@cbingbing/demuxer', () => ({
  getAVCConfig: vi.fn(() => ({ codec: 'avc1.64001f' })),
  TSDemux: class {
    elementaryStream_ = { avcStream: { on: (_event: string, handler: (frame: unknown) => void) => { mocks.avcHandler = handler } } }
    push(data: Uint8Array): void {
      // A head-range buffer may be too short to contain the keyframe: emit
      // nothing so decodeFrames escalates to the full segment.
      if (data.byteLength < 188)
        return
      const sps = { unit_type: 7, sps: { width: 1280, height: 720 }, rawData: Uint8Array.of(0x67).buffer }
      const p = { unit_type: 1, rawData: Uint8Array.of(0x41).buffer }
      const first = Object.assign([sps], { pts: 1, duration: 3003, keyframe: true })
      const second = Object.assign([p], { pts: 1 + 3003 / 90_000, duration: 3003, keyframe: false })
      mocks.avcHandler?.(first)
      mocks.avcHandler?.(second)
    }
    destroy(): void {}
  },
}))

import { extractHlsSegmentFrames, resetHlsPlaylistCacheForTests } from './hlsSegmentFrameExtractor'

const source: PlaybackSource = {
  url: 'https://media.invalid/h264/index.m3u8',
  resource: { gcid: 'h264', info: { videoCodec: 'h264', container: 'mpegts' } },
  kind: 'hls',
  duration: 4,
  contentIdentity: 'h264',
}

class FakeChunk {
  timestamp: number
  duration: number | null
  constructor(init: EncodedVideoChunkInit) {
    this.timestamp = init.timestamp
    this.duration = init.duration ?? null
    mocks.chunks.push({ timestamp: this.timestamp, duration: this.duration })
  }
}
class FakeDecoder {
  static isConfigSupported = vi.fn(async (config: VideoDecoderConfig) => ({ supported: true, config }))
  decodeQueueSize = 0
  state: CodecState = 'unconfigured'
  private output: (frame: VideoFrame) => void
  constructor(init: VideoDecoderInit) { this.output = init.output }
  configure(config: VideoDecoderConfig): void { mocks.configured.push(config); this.state = 'configured' }
  decode(chunk: FakeChunk): void {
    this.output({ timestamp: chunk.timestamp, displayWidth: 1280, displayHeight: 720, codedWidth: 1280, codedHeight: 720, close: vi.fn() } as unknown as VideoFrame)
  }
  flush(): Promise<void> { return Promise.resolve() }
  close(): void { this.state = 'closed' }
}
class FakeCanvas {
  constructor(public width: number, public height: number) {}
  getContext(): { drawImage: ReturnType<typeof vi.fn> } { return { drawImage: vi.fn() } }
  convertToBlob(): Promise<Blob> { return Promise.resolve(new Blob(['x'])) }
}

beforeEach(() => {
  resetHlsPlaylistCacheForTests()
  mocks.configured.length = 0
  mocks.chunks.length = 0
  mocks.avcHandler = undefined
  vi.stubGlobal('EncodedVideoChunk', FakeChunk)
  vi.stubGlobal('VideoDecoder', FakeDecoder)
  vi.stubGlobal('OffscreenCanvas', FakeCanvas)
  vi.stubGlobal('fetch', vi.fn()
    .mockResolvedValueOnce(new Response('#EXTM3U\n#EXTINF:4,\nsegment.ts\n#EXT-X-ENDLIST\n'))
    .mockResolvedValueOnce(new Response(new Uint8Array(188), { headers: { 'content-length': '188' } })))
})
afterEach(() => vi.unstubAllGlobals())

describe('H.264 HLS WebCodecs batch timing', () => {
  it('uses second PTS timestamps and converts raw 90kHz AVC durations to microseconds', async () => {
    const frames = await extractHlsSegmentFrames({ source, durationHint: 4, signal: undefined, requestedTimes: [1, 1.033] })
    expect(frames.map(frame => frame.seekTime)).toEqual([1, 1.033])
    expect(mocks.configured).toHaveLength(1)
    expect(mocks.chunks).toEqual([
      { timestamp: 1_000_000, duration: 33_367 },
      { timestamp: 1_033_367, duration: 33_367 },
    ])
  })

  it('requests only the segment head in head-mode and keeps the original published times', async () => {
    // 2 Mbps variant, 4s segment: the full segment (~1MB) far exceeds the
    // 192KB head, so extraction must snap to the segment start and Range-fetch
    // only the head. The demuxer mock emits no frames for a sub-188-byte head,
    // so this exercises head-mode without escalation.
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720\nindex.m3u8\n'))
      .mockResolvedValueOnce(new Response('#EXTM3U\n#EXTINF:4,\nsegment.ts\n#EXT-X-ENDLIST\n'))
      .mockResolvedValueOnce(new Response(new Uint8Array(188), { status: 206, headers: { 'content-length': '188' } }))
    vi.stubGlobal('fetch', fetchMock)
    const masterSource: PlaybackSource = { ...source, url: 'https://media.invalid/h264/master.m3u8' }

    const frames = await extractHlsSegmentFrames({
      source: masterSource,
      durationHint: 4,
      signal: undefined,
      requestedTimes: [1, 1.033],
    })

    expect(frames.map(frame => frame.seekTime)).toEqual([1, 1.033])
    // master -> media -> head segment; no full-segment escalation.
    expect(fetchMock).toHaveBeenCalledTimes(3)
    const headRequest = fetchMock.mock.calls[2]!
    expect(String(headRequest[0])).toContain('/segment.ts')
    // 192KB aligned down to TS packet boundaries: 1045 * 188 - 1 = 196459.
    expect((headRequest[1] as RequestInit | undefined)?.headers).toEqual({ Range: 'bytes=0-196459' })
  })

  it('escalates to the full segment when the head range lacks the keyframe', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720\nindex.m3u8\n'))
      .mockResolvedValueOnce(new Response('#EXTM3U\n#EXTINF:4,\nsegment.ts\n#EXT-X-ENDLIST\n'))
      // Head range: 1 byte -> demuxer emits no frames -> decodeFrames throws.
      .mockResolvedValueOnce(new Response(Uint8Array.of(0x47), { headers: { 'content-length': '1' } }))
      // Full segment: 188 bytes -> demuxer emits frames -> succeeds.
      .mockResolvedValueOnce(new Response(new Uint8Array(188), { headers: { 'content-length': '188' } }))
    vi.stubGlobal('fetch', fetchMock)
    const masterSource: PlaybackSource = { ...source, url: 'https://media.invalid/h264/master.m3u8' }

    const frames = await extractHlsSegmentFrames({
      source: masterSource,
      durationHint: 4,
      signal: undefined,
      requestedTimes: [1],
    })

    expect(frames.map(frame => frame.seekTime)).toEqual([1])
    expect(fetchMock).toHaveBeenCalledTimes(4)
    expect((fetchMock.mock.calls[2]?.[1] as RequestInit | undefined)?.headers).toEqual({ Range: 'bytes=0-196459' })
    // The escalated full-segment request carries no byte/head Range.
    expect((fetchMock.mock.calls[3]?.[1] as RequestInit | undefined)?.headers).toEqual({})
  })
})
