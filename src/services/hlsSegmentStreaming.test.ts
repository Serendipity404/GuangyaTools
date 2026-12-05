import { afterEach, describe, expect, it, vi } from 'vitest'
import { createHlsSegmentBufferLoader, type HlsSegment } from './hlsSegmentFrameExtractor'

const segment: HlsSegment = {
  url: 'https://media.invalid/signed-segment', startTime: 0, endTime: 22, duration: 22,
  headBytes: 64 * 1024, headRequestMode: 'stream',
}
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

function streamingResponse(size: number, status = 200, headers?: HeadersInit) {
  const cancel = vi.fn()
  const body = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new Uint8Array(size)) },
    cancel,
  })
  return { response: new Response(body, { status, headers }), cancel }
}

describe('bounded HLS prefix reads', () => {
  it.each([200, 206])('bounds retained data and cancels an oversized chunk (%i)', async (status) => {
    const { response, cancel } = streamingResponse(1024 * 1024, status)
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => response)
    const trace = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const load = createHlsSegmentBufferLoader(undefined, 1000, 2, trace)
    const buffer = await load(segment)
    expect(buffer.byteLength).toBe(65424)
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(response.body?.locked).toBe(false)
    expect(fetchMock.mock.calls[0]?.[1]?.headers).toEqual({})
    expect(trace).toHaveBeenCalledWith('segment-read', expect.objectContaining({ bytes: 1024 * 1024, retainedBytes: 65424, mode: 'prefix-stream' }))
    load.release(segment)
    expect(load.retainedCount).toBe(0)
    await load.cancelAndDrain()
  })

  it('handles 416 inside the same task without cancelling siblings or changing the signed URL', async () => {
    const { response, cancel } = streamingResponse(200000, 206)
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(null, { status: 416 })).mockResolvedValueOnce(response)
    vi.stubGlobal('fetch', fetchMock)
    const load = createHlsSegmentBufferLoader(undefined)
    const buffer = await load({ ...segment, headRequestMode: 'range' })
    expect(buffer.byteLength).toBe(65424)
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([segment.url, segment.url])
    expect(fetchMock.mock.calls[0]?.[1]?.headers).toEqual({ Range: 'bytes=0-65423' })
    expect(fetchMock.mock.calls[1]?.[1]?.headers).toBeUndefined()
    expect(cancel).toHaveBeenCalledOnce()
    await load.cancelAndDrain()
  })

  it('streams instead of trusting an ignored Range or an oversized Content-Length', async () => {
    const { response, cancel } = streamingResponse(100000, 200, { 'content-length': String(100 * 1024 * 1024) })
    vi.stubGlobal('fetch', vi.fn(async () => response))
    const load = createHlsSegmentBufferLoader(undefined)
    expect((await load({ ...segment, headRequestMode: 'range' })).byteLength).toBe(65424)
    expect(cancel).toHaveBeenCalledOnce()
    await load.cancelAndDrain()
  })

  it('keeps explicit BYTERANGE offsets and never applies prefix truncation', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(new Uint8Array(188000), { status: 206 }))
    vi.stubGlobal('fetch', fetchMock)
    const load = createHlsSegmentBufferLoader(undefined)
    const buffer = await load({ ...segment, byteRange: { offset: 1880, length: 188000 } })
    expect(buffer.byteLength).toBe(188000)
    expect(fetchMock.mock.calls[0]?.[1]?.headers).toEqual({ Range: 'bytes=1880-189879' })
    await load.cancelAndDrain()
  })

  it('accepts a short EOF without cancelling the loader so the decoder can upgrade once', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response(new Uint8Array(1880))).mockResolvedValueOnce(new Response(new Uint8Array(1))))
    const load = createHlsSegmentBufferLoader(undefined)
    expect((await load(segment)).byteLength).toBe(1880)
    load.release(segment)
    expect((await load(segment)).byteLength).toBe(0)
    await load.cancelAndDrain()
  })

  it('supports legacy responses without a readable body', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true, status: 200, headers: new Headers(), body: null,
      arrayBuffer: async () => new ArrayBuffer(1880),
    })))
    const load = createHlsSegmentBufferLoader(undefined)
    expect((await load(segment)).byteLength).toBe(1880)
    await load.cancelAndDrain()
  })

  it.each(['abort', 'timeout'])('releases the reader when a body stalls: %s', async (kind) => {
    let response: Response
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          init.signal?.addEventListener('abort', () => controller.error(new DOMException('cancelled', 'AbortError')), { once: true })
        },
      })
      response = new Response(body)
      return response
    }))
    const controller = new AbortController()
    const load = createHlsSegmentBufferLoader(controller.signal, kind === 'timeout' ? 5 : 1000)
    const request = load(segment)
    await Promise.resolve()
    if (kind === 'abort') controller.abort()
    await expect(request).rejects.toMatchObject(kind === 'abort' ? { name: 'AbortError' } : { message: '读取 HLS 视频分片超时' })
    await load.cancelAndDrain()
    expect(response!.body?.locked).toBe(false)
  })
})
