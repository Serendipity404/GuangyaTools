import { afterEach, expect, it, vi } from 'vitest'
import {
  BLOCK_BYTES,
  PLAYBACK_BLOCK_BYTES,
  PLAYBACK_CONCURRENCY,
  VideoRangeReader,
} from './videoRangeReader'
import { VIDEO_EXTENSIONS } from './videoFormats'

afterEach(() => vi.unstubAllGlobals())
const size = 2 ** 32 + 12
function setup() {
  const fetch = vi.fn().mockResolvedValueOnce(new Response(null, { headers: { 'Content-Length': String(size) } }))
  vi.stubGlobal('fetch', fetch)
  return fetch
}
function rangeOf(init?: RequestInit) {
  const range = String((init?.headers as Record<string, string> | undefined)?.Range ?? '')
  const match = /^bytes=(\d+)-(\d+)$/.exec(range)
  if (!match) throw Error('missing Range')
  return { start: Number(match[1]), end: Number(match[2]) }
}
function rangeResponse(start: number, end: number, total: number, body = new Uint8Array(end - start + 1)) {
  return new Response(body, {
    status: 206,
    headers: { 'Content-Length': String(end - start + 1), 'Content-Range': `bytes ${start}-${end}/${total}` },
  })
}

it('reads exact unaligned cue offsets and rejects invalid or oversized slices before requesting', async () => {
  const start = size - 7
  const fetch = vi.fn().mockResolvedValue(rangeResponse(start, size - 1, size))
  vi.stubGlobal('fetch', fetch)
  const reader = new VideoRangeReader('https://video.invalid')
  await reader.open(size)
  await expect(reader.readSlice(start, 7)).resolves.toHaveLength(7)
  expect(rangeOf(fetch.mock.calls[0][1])).toEqual({ start, end: size - 1 })
  for (const length of [0, -1, 8, Infinity, 1.2]) await expect(reader.readSlice(start, length)).rejects.toThrow('range')
  expect(fetch).toHaveBeenCalledOnce()
})

it('accepts CORS-hidden content range only with exact 206 length, caches offsets above 4GiB', async () => {
  const fetch = setup().mockResolvedValueOnce(new Response(new Uint8Array(12).fill(9), { status: 206, headers: { 'Content-Length': '12' } }))
  const reader = new VideoRangeReader('fixture')
  await reader.open()
  expect([...await reader.read(size - 3, 3)]).toEqual([9,9,9])
  await reader.read(size - 10, 2)
  expect(fetch).toHaveBeenCalledTimes(2)
  expect(fetch.mock.calls[1][1].headers.Range).toBe(`bytes=${2 ** 32}-${size - 1}`)
})
it.each([200, 206, 416])('rejects ignored or mismatched ranges (%s)', async status => {
  const cancel = vi.fn()
  setup().mockResolvedValueOnce(new Response(new ReadableStream({ cancel }), { status, headers: { 'Content-Range': 'bytes 3-4/12' } }))
  const reader = new VideoRangeReader('fixture')
  await reader.open()
  await expect(reader.read(0, 20)).rejects.toMatchObject({ reason: 'range' })
  expect(cancel).toHaveBeenCalledOnce()
})
it('caps per-file requests, rejects invalid offsets and stops on abort', async () => {
  const fetch = setup().mockImplementation(async () => new Response(new Uint8Array(BLOCK_BYTES), { status: 206, headers: { 'Content-Length': String(BLOCK_BYTES) } }))
  const controller = new AbortController()
  const reader = new VideoRangeReader('fixture', controller.signal)
  await reader.open()
  await expect(reader.read(-1, 1)).rejects.toMatchObject({ reason: 'range' })
  for (let i = 0; i < 31; i++) await reader.read(i * BLOCK_BYTES, 1)
  await expect(reader.read(31 * BLOCK_BYTES, 1)).rejects.toMatchObject({ reason: 'budget' })
  controller.abort()
  await expect(reader.read(0, 1)).rejects.toMatchObject({ name: 'AbortError' })
  expect(fetch).toHaveBeenCalledTimes(32)
})

it('prefetches up to four playback blocks concurrently and deduplicates demand reads', async () => {
  const total = 8 * PLAYBACK_BLOCK_BYTES
  const pending = new Map<number, () => void>()
  const signals: AbortSignal[] = []
  const fetch = vi.fn((_url: string, init?: RequestInit) => {
    const { start, end } = rangeOf(init)
    const signal = init?.signal as AbortSignal
    signals.push(signal)
    return new Promise<Response>((resolve, reject) => {
      pending.set(start, () => resolve(rangeResponse(start, end, total)))
      signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
    })
  })
  vi.stubGlobal('fetch', fetch)
  const reader = new VideoRangeReader('fixture', undefined, undefined, 'playback')
  await reader.open(total)
  const first = reader.read(0, 1024)
  const duplicate = reader.read(512, 1024)
  await Promise.resolve()
  expect(PLAYBACK_CONCURRENCY).toBe(4)
  expect(fetch).toHaveBeenCalledTimes(4)
  expect(fetch.mock.calls.map(([, init]) => rangeOf(init).start)).toEqual([
    0,
    PLAYBACK_BLOCK_BYTES,
    2 * PLAYBACK_BLOCK_BYTES,
    3 * PLAYBACK_BLOCK_BYTES,
  ])
  // Two reads inside the same block share one in-flight Range request.
  expect(fetch).toHaveBeenCalledTimes(4)
  pending.get(0)!()
  expect(await first).toHaveLength(1024)
  expect(await duplicate).toHaveLength(1024)
  // Completing the demand block opens another look-ahead slot.
  await Promise.resolve()
  expect(fetch.mock.calls.map(([, init]) => rangeOf(init).start)).toContain(4 * PLAYBACK_BLOCK_BYTES)
  // The completed demand request plus at most four concurrent look-ahead requests.
  expect(signals.length).toBeLessThanOrEqual(PLAYBACK_CONCURRENCY + 1)
  reader.close()
})

it('refills the full sixteen-block playback look-ahead window after prefetch completions', async () => {
  const total = 30 * PLAYBACK_BLOCK_BYTES
  const started: number[] = []
  let active = 0
  let maxActive = 0
  const fetch = vi.fn(async (_url: string, init?: RequestInit) => {
    const { start, end } = rangeOf(init)
    started.push(start)
    active++
    maxActive = Math.max(maxActive, active)
    await Promise.resolve()
    active--
    return rangeResponse(start, end, total)
  })
  vi.stubGlobal('fetch', fetch)
  const reader = new VideoRangeReader('fixture', undefined, undefined, 'playback')
  await reader.open(total)
  await reader.read(0, 1024)
  for (let i = 0; i < 100 && started.length < 17; i++) await Promise.resolve()
  expect(started.slice(0, 17)).toEqual(Array.from({ length: 17 }, (_, i) => i * PLAYBACK_BLOCK_BYTES))
  expect(maxActive).toBeLessThanOrEqual(PLAYBACK_CONCURRENCY)
  expect(started.some((start) => start >= 17 * PLAYBACK_BLOCK_BYTES)).toBe(false)
  reader.close()
})

it('cancels obsolete in-flight reads and prefetches on seek, then loads the new position', async () => {
  const total = 12 * PLAYBACK_BLOCK_BYTES
  const pending = new Map<number, () => void>()
  const signals = new Map<number, AbortSignal>()
  const fetch = vi.fn((_url: string, init?: RequestInit) => {
    const { start, end } = rangeOf(init)
    const signal = init?.signal as AbortSignal
    signals.set(start, signal)
    return new Promise<Response>((resolve, reject) => {
      pending.set(start, () => resolve(rangeResponse(start, end, total)))
      signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
    })
  })
  vi.stubGlobal('fetch', fetch)
  const reader = new VideoRangeReader('fixture', undefined, undefined, 'playback')
  await reader.open(total)
  const first = reader.read(0, 1024)
  const firstRejected = expect(first).rejects.toMatchObject({ name: 'AbortError' })
  await Promise.resolve()
  expect(fetch.mock.calls.map(([, init]) => rangeOf(init).start)).toEqual([
    0,
    PLAYBACK_BLOCK_BYTES,
    2 * PLAYBACK_BLOCK_BYTES,
    3 * PLAYBACK_BLOCK_BYTES,
  ])
  const second = reader.read(8 * PLAYBACK_BLOCK_BYTES, 1024)
  await firstRejected
  expect(signals.get(0)?.aborted).toBe(true)
  expect(signals.get(PLAYBACK_BLOCK_BYTES)?.aborted).toBe(true)
  expect(signals.get(2 * PLAYBACK_BLOCK_BYTES)?.aborted).toBe(true)
  expect(signals.get(3 * PLAYBACK_BLOCK_BYTES)?.aborted).toBe(true)
  await Promise.resolve()
  expect(fetch.mock.calls.map(([, init]) => rangeOf(init).start)).toEqual([
    0,
    PLAYBACK_BLOCK_BYTES,
    2 * PLAYBACK_BLOCK_BYTES,
    3 * PLAYBACK_BLOCK_BYTES,
    8 * PLAYBACK_BLOCK_BYTES,
    9 * PLAYBACK_BLOCK_BYTES,
    10 * PLAYBACK_BLOCK_BYTES,
    11 * PLAYBACK_BLOCK_BYTES,
  ])
  for (const callback of pending.values()) callback()
  expect(await second).toHaveLength(1024)
  reader.close()
})

it('evicts least-recently-used playback blocks and allows playback past 16 MiB', async () => {
  const total = 30 * PLAYBACK_BLOCK_BYTES
  const started: number[] = []
  const shared = new Uint8Array(PLAYBACK_BLOCK_BYTES)
  const fetch = vi.fn(async (_url: string, init?: RequestInit) => {
    const { start, end } = rangeOf(init)
    started.push(start)
    return rangeResponse(start, end, total, shared.subarray(0, end - start + 1))
  })
  vi.stubGlobal('fetch', fetch)
  const reader = new VideoRangeReader('fixture', undefined, undefined, 'playback')
  await reader.open(total)
  for (let i = 0; i < 26; i++) await reader.read(i * PLAYBACK_BLOCK_BYTES, 1)
  expect(fetch.mock.calls.length).toBeGreaterThanOrEqual(26)
  started.length = 0
  await reader.read(25 * PLAYBACK_BLOCK_BYTES, 1)
  expect(started).not.toContain(25 * PLAYBACK_BLOCK_BYTES)
  started.length = 0
  await reader.read(0, 1)
  expect(started).toContain(0)
  await expect(reader.read(total - PLAYBACK_BLOCK_BYTES + 1, PLAYBACK_BLOCK_BYTES)).rejects.toMatchObject({ reason: 'range' })
  reader.close()
})

it('keeps upcoming blocks when sequential demand touches older prefetched data', async () => {
  const reader = new VideoRangeReader('fixture', undefined, undefined, 'playback')
  const fetch = vi.spyOn(reader, 'readSlice').mockResolvedValue(new Uint8Array(1))
  await reader.open(64 * PLAYBACK_BLOCK_BYTES)
  for (let i = 0; i < 40; i++) {
    await reader.read(i * PLAYBACK_BLOCK_BYTES, 1)
    await new Promise(resolve => setTimeout(resolve, 0))
  }
  reader.close()
  expect(fetch.mock.calls.length).toBe(new Set(fetch.mock.calls.map(([offset]) => offset)).size)
})

it('aborts in-flight playback prefetch and rejects reads after close', async () => {
  const total = 8 * PLAYBACK_BLOCK_BYTES
  const signals: AbortSignal[] = []
  const fetch = vi.fn((_url: string, init?: RequestInit) => {
    const { start, end } = rangeOf(init)
    const signal = init?.signal as AbortSignal
    signals.push(signal)
    return new Promise<Response>((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
    })
  })
  vi.stubGlobal('fetch', fetch)
  const reader = new VideoRangeReader('fixture', undefined, undefined, 'playback')
  await reader.open(total)
  const pending = reader.read(0, 1024)
  const rejected = expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  await Promise.resolve()
  expect(fetch).toHaveBeenCalledTimes(PLAYBACK_CONCURRENCY)
  reader.close()
  await rejected
  expect(signals.every((signal) => signal.aborted)).toBe(true)
  const calls = fetch.mock.calls.length
  await expect(reader.read(0, 1)).rejects.toMatchObject({ name: 'AbortError' })
  expect(fetch).toHaveBeenCalledTimes(calls)
  reader.close()
})

it('recognises both RealMedia extensions', () => {
  expect([...VIDEO_EXTENSIONS]).toEqual(expect.arrayContaining(['rm', 'rmvb']))
})
