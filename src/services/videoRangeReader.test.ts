import { afterEach, expect, it, vi } from 'vitest'
import { BLOCK_BYTES, VideoRangeReader } from './videoRangeReader'
import { VIDEO_EXTENSIONS } from './videoFormats'

afterEach(() => vi.unstubAllGlobals())
const size = 2 ** 32 + 12
function setup() {
  const fetch = vi.fn().mockResolvedValueOnce(new Response(null, { headers: { 'Content-Length': String(size) } }))
  vi.stubGlobal('fetch', fetch)
  return fetch
}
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
it('recognises both RealMedia extensions', () => {
  expect([...VIDEO_EXTENSIONS]).toEqual(expect.arrayContaining(['rm', 'rmvb']))
})
