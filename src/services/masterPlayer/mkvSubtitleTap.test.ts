import { deflateSync } from 'node:zlib'
import { describe, expect, it, vi } from 'vitest'
import { openMkvPreview, parsePreviewIndex } from './mkvPreview'
import { VideoRangeReader } from '../videoRangeReader'
import { MkvSubtitleTap } from './mkvSubtitleTap'

const EBML = 0x1a45dfa3
const SEGMENT = 0x18538067
const INFO = 0x1549a966
const TRACKS = 0x1654ae6b
const TRACK_ENTRY = 0xae
const CLUSTER = 0x1f43b675
const BLOCK_GROUP = 0xa0
const TIMECODE = 0xe7
const SIMPLE_BLOCK = 0xa3
const BLOCK = 0xa1
const BLOCK_DURATION = 0x9b
const TIMECODE_SCALE = 0x2ad7b1
const TRACK_NUMBER = 0xd7
const TRACK_TYPE = 0x83
const CODEC_ID = 0x86
const LANGUAGE = 0x22b59c
const NAME = 0x536e
const CONTENT_ENCODINGS = 0x6d80
const CONTENT_ENCODING = 0x6240
const CONTENT_ENCODING_SCOPE = 0x5032
const CONTENT_COMPRESSION = 0x5034
const CONTENT_COMP_ALGO = 0x4254

it('reads the video cue table address above 4 GiB and a cue table over 512 KiB', async () => {
  const seek = el(0x114d9b74, el(0x4dbb, concat(el(0x53ab, idBytes(0x1c53bb6b)), el(0x53ac, idBytes(2 ** 32 + 5)))))
  const video = el(TRACK_ENTRY, concat(el(TRACK_NUMBER, idBytes(1)), el(TRACK_TYPE, idBytes(1)),
    el(CODEC_ID, new TextEncoder().encode('V_MPEG4/ISO/AVC')), el(0x63a2, new Uint8Array([1, 100, 0, 40]))))
  const data = concat(el(EBML, new Uint8Array()), el(SEGMENT, concat(seek, el(INFO, new Uint8Array()), el(TRACKS, video))))
  const meta = parsePreviewIndex(data)
  expect(meta.offset - meta.base).toBe(2 ** 32 + 5)
  expect(meta.codec).toBe('avc1.640028')
  expect(() => parsePreviewIndex(data.slice(0, 20))).toThrow()
  const cue = el(0xbb, concat(el(0xb3, idBytes(0)), el(0xb7, concat(el(0xf7, idBytes(1)), el(0xf1, idBytes(10))))))
  const table = el(0x1c53bb6b, concat(cue, el(0xec, new Uint8Array(528610))))
  const spy = vi.spyOn(VideoRangeReader.prototype, 'readSlice').mockResolvedValueOnce(data)
    .mockImplementation(async (_, length) => table.subarray(0, length))
  try {
    await expect(openMkvPreview('fixture', meta.offset + table.length, new AbortController().signal)).resolves.toBeTypeOf('function')
  } finally { spy.mockRestore() }
})

function concat(...parts: Uint8Array[]) {
  const total = parts.reduce((sum, part) => sum + part.length, 0)
  const result = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    result.set(part, offset)
    offset += part.length
  }
  return result
}

function idBytes(id: number) {
  let hex = id.toString(16)
  if (hex.length % 2) hex = `0${hex}`
  const result = new Uint8Array(hex.length / 2)
  for (let i = 0; i < result.length; i++) result[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return result
}

function sizeVint(value: number, width?: number) {
  let bytes = width
  if (!bytes) {
    if (value < 0x7f) bytes = 1
    else if (value < 0x3fff) bytes = 2
    else if (value < 0x0fffffff) bytes = 4
    else bytes = 8
  }
  const result = new Uint8Array(bytes)
  let remaining = BigInt(value)
  for (let i = bytes - 1; i >= 0; i--) {
    result[i] = Number(remaining & 0xffn)
    remaining >>= 8n
  }
  result[0] |= 1 << (8 - bytes)
  return result
}

function el(id: number, payload: Uint8Array, options: { unknown?: boolean } = {}) {
  const size = options.unknown
    ? new Uint8Array([0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff])
    : sizeVint(payload.length)
  return concat(idBytes(id), size, payload)
}

function uintBytes(value: number, width?: number) {
  const bytes: number[] = []
  let remaining = value
  do {
    bytes.unshift(remaining & 0xff)
    remaining = Math.floor(remaining / 256)
  } while (remaining > 0)
  while (width && bytes.length < width) bytes.unshift(0)
  return new Uint8Array(bytes)
}

function ascii(value: string) {
  return new Uint8Array([...value].map((char) => char.charCodeAt(0)))
}

function trackVint(track: number) {
  if (track > 0x7e) throw new Error('test track too large')
  return new Uint8Array([0x80 | track])
}

function blockPayload(track: number, relative: number, flags: number, data: Uint8Array) {
  return concat(
    trackVint(track),
    new Uint8Array([(relative >> 8) & 0xff, relative & 0xff, flags]),
    data,
  )
}

function simpleBlock(track: number, relative: number, data: Uint8Array, flags = 0) {
  return el(SIMPLE_BLOCK, blockPayload(track, relative, flags, data))
}

function blockElement(track: number, relative: number, data: Uint8Array, flags = 0) {
  return el(BLOCK, blockPayload(track, relative, flags, data))
}

function trackEntry(options: {
  number: number
  type: number
  codecId: string
  language?: string
  name?: string
  algo?: number
}) {
  const parts = [
    el(TRACK_NUMBER, uintBytes(options.number)),
    el(TRACK_TYPE, uintBytes(options.type)),
    el(CODEC_ID, ascii(options.codecId)),
  ]
  if (options.language) parts.push(el(LANGUAGE, ascii(options.language)))
  if (options.name) parts.push(el(NAME, ascii(options.name)))
  if (options.algo !== undefined) {
    parts.push(
      el(
        CONTENT_ENCODINGS,
        el(
          CONTENT_ENCODING,
          concat(
            el(CONTENT_ENCODING_SCOPE, uintBytes(1)),
            el(
              CONTENT_COMPRESSION,
              concat(
                el(CONTENT_COMP_ALGO, uintBytes(options.algo)),
                options.algo === 3 ? el(0x4255, new Uint8Array([0xaa, 0xbb])) : new Uint8Array(),
              ),
            ),
          ),
        ),
      ),
    )
  }
  return el(TRACK_ENTRY, concat(...parts))
}

async function waitForPackets(tap: MkvSubtitleTap, track: number, count: number) {
  for (let i = 0; i < 100; i++) {
    if (tap.packets(track).length >= count) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

function fixture() {
  const pktA = new Uint8Array([1, 2, 3, 4])
  const pktB = new Uint8Array([9, 8, 7])
  const ebml = el(EBML, new Uint8Array())
  const info = el(INFO, el(TIMECODE_SCALE, uintBytes(500000)))
  const tracks = el(
    TRACKS,
    concat(
      trackEntry({ number: 2, type: 17, codecId: 'S_HDMV/PGS', language: 'eng', name: 'English PGS' }),
      trackEntry({ number: 1, type: 1, codecId: 'V_MPEG4/ISO/AVC' }),
    ),
  )
  const cluster1Payload = concat(
    el(TIMECODE, uintBytes(1000)),
    simpleBlock(2, 500, pktA),
    simpleBlock(1, 100, new Uint8Array([0xff, 0xff])),
  )
  const cluster2Payload = concat(
    el(TIMECODE, uintBytes(4000)),
    simpleBlock(2, 0, pktB),
  )
  const cluster1 = el(CLUSTER, cluster1Payload)
  const cluster2 = el(CLUSTER, cluster2Payload)
  const segment = el(SEGMENT, concat(info, tracks, cluster1, cluster2))
  const full = concat(ebml, segment)
  return { full, pktA, pktB, cluster2 }
}

function findSubarray(haystack: Uint8Array, needle: Uint8Array) {
  outer: for (let i = 0; i <= haystack.length - needle.length; i++) {
    for (let j = 0; j < needle.length; j++) if (haystack[i + j] !== needle[j]) continue outer
    return i
  }
  return -1
}

describe('MkvSubtitleTap', () => {
  it('parses Tracks, TimecodeScale and PGS blocks while skipping video', () => {
    const { full, pktA, pktB } = fixture()
    const tap = new MkvSubtitleTap()
    tap.feed(0, full)
    expect(tap.tracks).toEqual([
      {
        number: 2,
        type: 17,
        codecId: 'S_HDMV/PGS',
        language: 'eng',
        label: 'English PGS',
      },
      { number: 1, type: 1, codecId: 'V_MPEG4/ISO/AVC', language: undefined, label: undefined },
    ])
    expect(tap.pgsTracks).toHaveLength(1)
    const packets = tap.packets(2)
    expect(packets).toHaveLength(2)
    expect(packets[0].time).toBeCloseTo(0.75, 6)
    expect([...packets[0].data]).toEqual([...pktA])
    expect(packets[1].time).toBeCloseTo(2, 6)
    expect([...packets[1].data]).toEqual([...pktB])
    expect(tap.stats().tracks).toBe(2)
    expect(tap.stats().pgsTracks).toBe(1)
    expect(tap.stats().packetBytes).toBe(pktA.length + pktB.length)
  })

  it('handles arbitrary fragmentation across element and block boundaries', () => {
    const { full, pktA, pktB } = fixture()
    const tap = new MkvSubtitleTap()
    for (let offset = 0; offset < full.length; ) {
      const take = Math.min(7, full.length - offset)
      tap.feed(offset, full.subarray(offset, offset + take))
      offset += take
    }
    expect(tap.pgsTracks).toHaveLength(1)
    expect(tap.packets(2).map((packet) => [...packet.data])).toEqual([
      [...pktA],
      [...pktB],
    ])
  })

  it('supports unknown-size Segment and Cluster elements and BlockGroup', () => {
    const pktA = new Uint8Array([4, 4, 4])
    const pktB = new Uint8Array([5, 5])
    const ebml = el(EBML, new Uint8Array())
    const info = el(INFO, el(TIMECODE_SCALE, uintBytes(1000000)))
    const tracks = el(TRACKS, trackEntry({ number: 3, type: 17, codecId: 'S_HDMV/PGS' }))
    const cluster1 = el(
      CLUSTER,
      concat(el(TIMECODE, uintBytes(10)), simpleBlock(3, 5, pktA)),
      { unknown: true },
    )
    const cluster2 = el(
      CLUSTER,
      concat(
        el(TIMECODE, uintBytes(200)),
        el(BLOCK_GROUP, blockElement(3, 25, pktB)),
      ),
    )
    const segment = el(SEGMENT, concat(info, tracks, cluster1, cluster2), { unknown: true })
    const tap = new MkvSubtitleTap()
    tap.feed(0, concat(ebml, segment))
    const packets = tap.packets(3)
    expect(packets).toHaveLength(2)
    expect(packets[0].time).toBeCloseTo(0.015, 6)
    expect([...packets[0].data]).toEqual([4, 4, 4])
    expect(packets[1].time).toBeCloseTo(0.225, 6)
    expect([...packets[1].data]).toEqual([5, 5])
  })

  it('splits Xiph, fixed-size and EBML laced frames', () => {
    const framesXiph = [new Uint8Array([1, 1, 1]), new Uint8Array(260).fill(2), new Uint8Array(5).fill(3)]
    const xiphData = concat(
      new Uint8Array([2, 3, 255, 5]),
      framesXiph[0],
      framesXiph[1],
      framesXiph[2],
    )
    const fixedFrames = [new Uint8Array(4).fill(4), new Uint8Array(4).fill(5), new Uint8Array(4).fill(6)]
    const fixedData = concat(new Uint8Array([2]), ...fixedFrames)
    const ebmlFrames = [new Uint8Array([7, 7, 7]), new Uint8Array(5).fill(8), new Uint8Array([9, 9])]
    const ebmlData = concat(new Uint8Array([2, 0x83, 0xc1]), ...ebmlFrames)
    const tracks = el(TRACKS, trackEntry({ number: 2, type: 17, codecId: 'S_HDMV/PGS' }))
    const cluster = el(
      CLUSTER,
      concat(
        el(TIMECODE, uintBytes(0)),
        simpleBlock(2, 0, xiphData, 0x02),
        simpleBlock(2, 100, fixedData, 0x04),
        simpleBlock(2, 200, ebmlData, 0x06),
      ),
    )
    const tap = new MkvSubtitleTap()
    tap.feed(0, el(SEGMENT, concat(tracks, cluster)))
    const packets = tap.packets(2)
    expect(packets.map((packet) => packet.data.length)).toEqual([3, 260, 5, 4, 4, 4, 3, 5, 2])
    expect(packets.slice(0, 3).map((packet) => packet.time)).toEqual([0, 0, 0])
    expect(packets[3].time).toBeCloseTo(0.1, 6)
    expect(packets[3].data[0]).toBe(4)
    expect(packets[7].time).toBeCloseTo(0.2, 6)
    expect([...packets[8].data]).toEqual([9, 9])
    expect([...packets[6].data]).toEqual([7, 7, 7])
  })

  it('clears buffered packets and resynchronizes after seek or a discontinuous feed', () => {
    const { full, pktA, pktB, cluster2 } = fixture()
    const tap = new MkvSubtitleTap()
    const resets: number[] = []
    tap.onReset = () => resets.push(resets.length + 1)
    tap.feed(0, full)
    expect(tap.packets(2)).toHaveLength(2)
    const clusterOffset = findSubarray(full, cluster2)
    expect(clusterOffset).toBeGreaterThan(0)
    tap.seek(clusterOffset)
    expect(resets).toHaveLength(1)
    expect(tap.packets(2)).toEqual([])
    expect(tap.stats().packetBytes).toBe(0)
    expect(tap.pgsTracks).toHaveLength(1)
    tap.feed(clusterOffset, full.subarray(clusterOffset))
    expect(tap.packets(2).map((packet) => [...packet.data])).toEqual([[...pktB]])

    tap.feed(0, full)
    expect(resets).toHaveLength(2)
    expect(tap.packets(2).map((packet) => [...packet.data])).toEqual([[...pktA], [...pktB]])

    tap.seek(0)
    tap.feed(0, full)
    tap.close()
    expect(tap.packets(2)).toEqual([])
    expect(tap.tracks).toEqual([])
    expect(tap.stats()).toEqual({ packetBytes: 0, tracks: 0, pgsTracks: 0, buffered: 0 })
  })

  it('resynchronizes on a Cluster when a feed starts with unaligned bytes', () => {
    const { full, pktB, cluster2 } = fixture()
    const tap = new MkvSubtitleTap()
    const clusterOffset = findSubarray(full, cluster2)
    tap.feed(1000, concat(new Uint8Array([0, 0, 0, 0]), full.subarray(clusterOffset)))
    // Tracks were never parsed on this branch, so the block is deliberately skipped.
    expect(tap.pgsTracks).toEqual([])
    // A regular seek to the same bytes after metadata is known emits the block.
    tap.feed(0, full)
    tap.seek(clusterOffset)
    tap.feed(clusterOffset, concat(new Uint8Array([0, 0, 0, 0]), full.subarray(clusterOffset)))
    expect(tap.packets(2).map((packet) => [...packet.data])).toEqual([[...pktB]])
  })

  it('bounds per-track packet buffering and drops oversized subtitle blocks', () => {
    const megabyte = 1024 * 1024
    const blocks: Uint8Array[] = []
    for (let i = 1; i <= 9; i++) {
      const data = new Uint8Array(megabyte).fill(i)
      blocks.push(simpleBlock(2, i, data))
    }
    // A single PGS block over 4 MiB is skipped rather than buffered.
    const oversized = simpleBlock(2, 20, new Uint8Array(4 * megabyte + 16).fill(0xee))
    const tracks = el(TRACKS, trackEntry({ number: 2, type: 17, codecId: 'S_HDMV/PGS' }))
    const cluster = el(CLUSTER, concat(el(TIMECODE, uintBytes(0)), ...blocks, oversized))
    const tap = new MkvSubtitleTap()
    tap.feed(0, el(SEGMENT, concat(tracks, cluster)))
    const packets = tap.packets(2)
    expect(packets.length).toBe(8)
    expect(packets[0].data[0]).toBe(2)
    expect(packets[7].data[0]).toBe(9)
    expect(tap.stats().packetBytes).toBeLessThanOrEqual(8 * megabyte)
    expect(tap.stats().buffered).toBe(0)
    expect(packets.some((packet) => packet.data[0] === 0xee)).toBe(false)
  })

  it('captures text subtitle tracks and BlockGroup durations', () => {
    const text = ascii('0,0,Default,,0,0,0,,Sparse subtitle line')
    const tracks = el(
      TRACKS,
      concat(
        trackEntry({ number: 4, type: 17, codecId: 'S_TEXT/ASS' }),
        trackEntry({ number: 5, type: 17, codecId: 'S_TEXT/UTF8' }),
      ),
    )
    const group = el(
      BLOCK_GROUP,
      concat(blockElement(4, 0, text), el(BLOCK_DURATION, uintBytes(8000))),
    )
    const cluster = el(
      CLUSTER,
      concat(
        el(TIMECODE, uintBytes(0)),
        group,
        el(BLOCK_GROUP, blockElement(5, 2000, ascii('Second line'))),
      ),
    )
    const tap = new MkvSubtitleTap()
    tap.feed(0, el(SEGMENT, concat(tracks, cluster)))
    expect(tap.subtitleTracks.map((t) => t.number)).toEqual([4, 5])
    expect(tap.pgsTracks).toEqual([])
    expect(tap.packets(4)).toHaveLength(1)
    expect(tap.packets(4)[0].time).toBe(0)
    expect(tap.packets(4)[0].duration).toBeCloseTo(8, 6)
    expect(tap.packets(5)).toHaveLength(1)
    expect(tap.packets(5)[0].time).toBe(2)
  })

  it('inflates zlib-compressed subtitle frames in order and exposes compression', async () => {
    const pgsA = new Uint8Array([0x16, 0x00, 0x00, 0x01, 0x80, 0x00])
    const pgsB = new Uint8Array([0x14, 0x00, 0x03, 0x01, 0x02, 0x03])
    const compressedA = new Uint8Array(deflateSync(pgsA))
    const compressedB = new Uint8Array(deflateSync(pgsB))
    const tracks = el(
      TRACKS,
      trackEntry({ number: 2, type: 17, codecId: 'S_HDMV/PGS', algo: 0 }),
    )
    const cluster = el(
      CLUSTER,
      concat(
        el(TIMECODE, uintBytes(1000)),
        simpleBlock(2, 500, compressedA),
        simpleBlock(2, 1500, compressedB),
      ),
    )
    const tap = new MkvSubtitleTap()
    const emitted: Uint8Array[] = []
    tap.onPacket = (_track, packet) => emitted.push(packet.data)
    tap.feed(0, el(SEGMENT, concat(tracks, cluster)))
    expect(tap.pgsTracks[0].compression).toBe('zlib')
    await waitForPackets(tap, 2, 2)
    expect(tap.packets(2).map((packet) => [...packet.data])).toEqual([
      [...pgsA],
      [...pgsB],
    ])
    expect(tap.packets(2).map((packet) => packet.time)).toEqual([1.5, 2.5])
    expect(tap.stats().packetBytes).toBe(pgsA.length + pgsB.length)
    expect(emitted.map((data) => [...data])).toEqual([[...pgsA], [...pgsB]])
  })

  it('drops stale compressed packets after seek and marks unsupported compression', async () => {
    const raw = new Uint8Array([0x16, 0, 0, 1, 0x80, 0])
    const compressed = new Uint8Array(deflateSync(raw))
    const build = (algo: number) => {
      const tracks = el(TRACKS, trackEntry({ number: 2, type: 17, codecId: 'S_HDMV/PGS', algo }))
      const cluster = el(CLUSTER, concat(el(TIMECODE, uintBytes(0)), simpleBlock(2, 0, compressed)))
      return el(SEGMENT, concat(tracks, cluster))
    }
    const tap = new MkvSubtitleTap()
    tap.feed(0, build(0))
    tap.seek(0)
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(tap.packets(2)).toEqual([])
    const unsupported = new MkvSubtitleTap()
    unsupported.feed(0, build(1))
    expect(unsupported.pgsTracks[0].compression).toBe('unsupported')
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(unsupported.packets(2)).toEqual([])
  })

  it('prepends header-stripping settings and keeps BlockGroup durations', async () => {
    const raw = new Uint8Array([0x16, 0, 0, 1, 0x80, 0])
    const tracks = el(TRACKS, trackEntry({ number: 2, type: 17, codecId: 'S_TEXT/UTF8', algo: 3 }))
    const group = el(BLOCK_GROUP, concat(blockElement(2, 0, raw), el(BLOCK_DURATION, uintBytes(5000))))
    const cluster = el(CLUSTER, concat(el(TIMECODE, uintBytes(1000)), group))
    const tap = new MkvSubtitleTap()
    tap.feed(0, el(SEGMENT, concat(tracks, cluster)))
    expect(tap.subtitleTracks[0].compression).toBe('header')
    expect(tap.packets(2)).toHaveLength(1)
    expect([...tap.packets(2)[0].data]).toEqual([0xaa, 0xbb, ...raw])
    expect(tap.packets(2)[0].duration).toBeCloseTo(5, 6)
  })

  it('ignores invalid and incomplete data without throwing', () => {
    const tap = new MkvSubtitleTap()
    expect(() => {
      tap.feed(0, new Uint8Array([0, 0, 0, 0, 0xff]))
      tap.feed(5, new Uint8Array([0x1a, 0x45]))
    }).not.toThrow()
    expect(tap.tracks).toEqual([])
    tap.reset()
    expect(tap.stats()).toEqual({ packetBytes: 0, tracks: 0, pgsTracks: 0, buffered: 0 })
  })
})
