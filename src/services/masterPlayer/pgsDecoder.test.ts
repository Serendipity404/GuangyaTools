import { describe, expect, it } from 'vitest'
import {
  PGS_CODEC_ID,
  PgsDecoder,
  encodePgsSegment,
  pgsPaletteRgba,
  rasterizePgsEvent,
  type PgsPaletteColor,
} from './pgsDecoder'

const PRESENTATION = 0x16
const PALETTE = 0x14
const OBJECT = 0x15
const END = 0x80

function bytes(...parts: Array<number[] | Uint8Array>) {
  const total = parts.reduce((sum, part) => sum + part.length, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

function u16(value: number) {
  return [(value >> 8) & 0xff, value & 0xff]
}

function u24(value: number) {
  return [(value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff]
}

function ascii(value: string) {
  return [...value].map((char) => char.charCodeAt(0))
}

interface PcsObjectInput {
  id: number
  x: number
  y: number
  crop?: { x: number; y: number; width: number; height: number }
  forced?: boolean
}

function pcs(options: {
  width?: number
  height?: number
  state?: number
  paletteId?: number
  objects?: PcsObjectInput[]
}) {
  const width = options.width ?? 10
  const height = options.height ?? 10
  const objects = options.objects ?? []
  const payload = [
    ...u16(width),
    ...u16(height),
    0x10,
    0x00,
    0x00,
    (options.state ?? 0x80) & 0xff,
    0x00,
    options.paletteId ?? 0,
    objects.length,
  ]
  for (const object of objects) {
    const flags = (object.forced ? 0x40 : 0) | (object.crop ? 0x80 : 0)
    payload.push(...u16(object.id), 0x00, flags, ...u16(object.x), ...u16(object.y))
    if (object.crop) {
      payload.push(
        ...u16(object.crop.x),
        ...u16(object.crop.y),
        ...u16(object.crop.width),
        ...u16(object.crop.height),
      )
    }
  }
  return encodePgsSegment(PRESENTATION, new Uint8Array(payload))
}

function pds(id: number, entries: Array<[number, number, number, number, number]>, version = 0) {
  const payload = [id, version]
  for (const [index, y, cr, cb, a] of entries) payload.push(index, y, cr, cb, a)
  return encodePgsSegment(PALETTE, new Uint8Array(payload))
}

function ods(
  id: number,
  width: number,
  height: number,
  rle: Uint8Array | number[],
  options: { version?: number; first?: boolean; last?: boolean } = {},
) {
  const first = options.first ?? true
  const last = options.last ?? true
  const sequence = (first ? 0x80 : 0) | (last ? 0x40 : 0)
  if (!first) {
    return encodePgsSegment(OBJECT, new Uint8Array([...u16(id), options.version ?? 0, sequence, ...rle]))
  }
  const payload = new Uint8Array(
    bytes(
      u16(id),
      [options.version ?? 0, sequence],
      u24(rle.length + 4),
      u16(width),
      u16(height),
      rle,
    ),
  )
  return encodePgsSegment(OBJECT, payload)
}

function solidRle(color: number, width: number, height: number) {
  return new Uint8Array(width * height).fill(color)
}

const paletteWhiteBlack: Array<[number, number, number, number, number]> = [
  [1, 235, 128, 128, 255],
  [2, 16, 128, 128, 128],
]

describe('PgsDecoder', () => {
  it('decodes palette, object RLE and composition into a placed RGBA bitmap', () => {
    const decoder = new PgsDecoder()
    const packet = bytes(
      pcs({ objects: [{ id: 7, x: 2, y: 3 }] }),
      pds(0, paletteWhiteBlack),
      ods(7, 4, 2, [1, 1, 0, 0, 2, 2, 2, 2]),
      encodePgsSegment(END, new Uint8Array()),
    )
    const events = decoder.feed(packet, 2.5)
    expect(events).toHaveLength(1)
    const event = events[0]
    expect(event.start).toBe(2.5)
    expect(event.canvasWidth).toBe(10)
    expect(event.canvasHeight).toBe(10)
    expect(event.objects).toHaveLength(1)
    expect(event.objects[0]).toMatchObject({ x: 2, y: 3, forced: false })
    expect(event.objects[0].bitmap.pixels).toEqual(
      new Uint8Array([1, 1, 0, 0, 2, 2, 2, 2]),
    )
    const frame = rasterizePgsEvent(event)!
    expect(frame).toMatchObject({ x: 2, y: 3, width: 4, height: 2 })
    expect([...frame.data.slice(0, 8)]).toEqual([255, 255, 255, 255, 255, 255, 255, 255])
    expect(frame.data.slice(8, 16)).toEqual(new Uint8ClampedArray(8))
    expect([...frame.data.slice(16, 20)]).toEqual([0, 0, 0, 128])
  })

  it('decodes extended RLE runs and wraps across lines', () => {
    const decoder = new PgsDecoder()
    const packet = bytes(
      pcs({ width: 70, height: 2, objects: [{ id: 1, x: 0, y: 0 }] }),
      pds(0, [
        [0xaa, 235, 128, 128, 255],
        [0xbb, 16, 128, 128, 255],
      ]),
      ods(1, 70, 2, [0, 0xc0, 70, 0xaa, 0xbb]),
      encodePgsSegment(END, new Uint8Array()),
    )
    const frame = rasterizePgsEvent(decoder.feed(packet, 1)[0])!
    expect(frame.width).toBe(70)
    expect(frame.height).toBe(2)
    expect(frame.data[0]).toBe(255)
    expect(frame.data[(69 * 4) + 3]).toBe(255)
    expect([...frame.data.slice(70 * 4, 70 * 4 + 4)]).toEqual([0, 0, 0, 255])
  })

  it('keeps full-width RLE rows when every line ends with a newline marker', () => {
    const decoder = new PgsDecoder()
    const row = [1, 1, 1, 1, 0, 0]
    const packet = bytes(
      pcs({ width: 4, height: 2, objects: [{ id: 1, x: 0, y: 0 }] }),
      pds(0, [[1, 235, 128, 128, 255]]),
      ods(1, 4, 2, [...row, ...row]),
      encodePgsSegment(END, new Uint8Array()),
    )
    const event = decoder.feed(packet, 1)[0]
    expect(event.objects[0].bitmap.pixels).toEqual(new Uint8Array(8).fill(1))
    const frame = rasterizePgsEvent(event)!
    expect(frame.width).toBe(4)
    expect(frame.height).toBe(2)
    expect([...frame.data].every((value) => value === 255)).toBe(true)
  })

  it('replaces a palette on version 0, updates palettes without rebuilding objects, and clears on a new epoch', () => {
    const decoder = new PgsDecoder()
    const initial = bytes(
      pcs({ objects: [{ id: 2, x: 1, y: 1 }] }),
      pds(0, [
        [1, 235, 128, 128, 255],
        [2, 16, 128, 128, 255],
      ]),
      ods(2, 2, 1, [1, 1]),
      encodePgsSegment(END, new Uint8Array()),
    )
    expect(decoder.feed(initial, 1)).toHaveLength(1)
    const updated = bytes(
      pcs({ state: 0, paletteId: 0, objects: [{ id: 2, x: 1, y: 1 }] }),
      pds(0, [[1, 81, 90, 240, 255]], 0),
      encodePgsSegment(END, new Uint8Array()),
    )
    const events = decoder.feed(updated, 2)
    const frame = rasterizePgsEvent(events[0])!
    expect(events[0].palette.has(1)).toBe(true)
    expect(events[0].palette.has(2)).toBe(false)
    expect(frame.data[3]).toBe(255)

    const cleared = bytes(
      pcs({ state: 0x80, objects: [] }),
      encodePgsSegment(END, new Uint8Array()),
    )
    const clearEvents = decoder.feed(cleared, 3)
    expect(clearEvents).toHaveLength(1)
    expect(clearEvents[0].objects).toEqual([])
    expect(rasterizePgsEvent(clearEvents[0])).toBeUndefined()
    // A later reference to the old object yields a clear composition.
    const afterEpoch = bytes(
      pcs({ state: 0, objects: [{ id: 2, x: 0, y: 0 }] }),
      pds(0, [[1, 235, 128, 128, 255]]),
      encodePgsSegment(END, new Uint8Array()),
    )
    expect(decoder.feed(afterEpoch, 4)[0].objects).toEqual([])
  })

  it('carries split segments across packets and keeps the original packet timestamp', () => {
    const decoder = new PgsDecoder()
    const full = bytes(
      pcs({ objects: [{ id: 1, x: 0, y: 0 }] }),
      pds(0, paletteWhiteBlack),
      ods(1, 2, 1, [1, 1]),
      encodePgsSegment(END, new Uint8Array()),
    )
    const cut = Math.floor(full.length / 2)
    expect(decoder.feed(full.slice(0, cut), 7)).toEqual([])
    const events = decoder.feed(full.slice(cut), 99)
    expect(events).toHaveLength(1)
    expect(events[0].start).toBe(7)
  })

  it('handles multi-object compositions, crops, overlap and pixel limits', () => {
    const decoder = new PgsDecoder()
    const packet = bytes(
      pcs({
        objects: [
          { id: 1, x: 2, y: 2 },
          { id: 2, x: 3, y: 3, crop: { x: 1, y: 1, width: 2, height: 2 }, forced: true },
        ],
      }),
      pds(0, [
        [1, 235, 128, 128, 255],
        [2, 16, 128, 128, 128],
      ]),
      ods(1, 4, 4, solidRle(1, 4, 4)),
      ods(2, 4, 4, solidRle(2, 4, 4)),
      encodePgsSegment(END, new Uint8Array()),
    )
    const event = decoder.feed(packet, 1)[0]
    expect(event.objects).toHaveLength(2)
    expect(event.objects[1].forced).toBe(true)
    const frame = rasterizePgsEvent(event)!
    // Object 1 covers (2,2)-(6,6); cropped object 2 covers (4,4)-(6,6).
    expect(frame).toMatchObject({ x: 2, y: 2, width: 4, height: 4 })
    expect([...frame.data.slice(0, 4)]).toEqual([255, 255, 255, 255])
    const overlap = ((4 - 2) * 4 + (4 - 2)) * 4
    expect(frame.data[overlap + 3]).toBe(255)
    expect(frame.data[overlap]).toBeGreaterThan(0)
    expect(frame.data[overlap]).toBeLessThan(255)
    const small = rasterizePgsEvent(event, { maxPixels: 1 })!
    expect(small.width * small.height).toBeLessThanOrEqual(1)
  })

  it('composites transparent overlapping objects and scales large compositions consistently', () => {
    const event = {
      start: 0,
      canvasWidth: 8,
      canvasHeight: 8,
      palette: new Map<number, PgsPaletteColor>([
        [1, { y: 81, cr: 240, cb: 90, a: 128 }],
        [2, { y: 145, cr: 34, cb: 255, a: 128 }],
        [3, { y: 41, cr: 220, cb: 54, a: 64 }],
      ]),
      objects: [
        {
          x: 1,
          y: 1,
          forced: false,
          bitmap: { width: 4, height: 3, pixels: new Uint8Array([1, 2, 1, 2, 2, 1, 2, 1, 1, 2, 1, 2]) },
        },
        {
          x: 3,
          y: 2,
          forced: false,
          bitmap: { width: 3, height: 2, pixels: new Uint8Array([3, 3, 3, 3, 3, 3]) },
        },
      ],
    }
    const frame = rasterizePgsEvent(event)!
    expect(frame).toMatchObject({ x: 1, y: 1, width: 5, height: 3 })
    const palette = pgsPaletteRgba(event.palette, event.canvasHeight)
    const expected = (color: number, alpha: number, underColor?: number, underAlpha = 0) => {
      if (!underColor || !underAlpha) return new Uint8ClampedArray([...palette.slice(color * 4, color * 4 + 3), alpha])
      const sw = alpha / 255
      const tw = (1 - sw) * (underAlpha / 255)
      const outAlpha = sw + tw
      return new Uint8ClampedArray([
        Math.round((palette[color * 4] * sw + palette[underColor * 4] * tw) / outAlpha),
        Math.round((palette[color * 4 + 1] * sw + palette[underColor * 4 + 1] * tw) / outAlpha),
        Math.round((palette[color * 4 + 2] * sw + palette[underColor * 4 + 2] * tw) / outAlpha),
        Math.round(outAlpha * 255),
      ])
    }
    expect([...frame.data.slice(0, 4)]).toEqual([...expected(1, 128)])
    // Overlap of object 2 (64 alpha) over object 1's palette entry 2 (128 alpha).
    expect([...frame.data.slice((1 * 5 + 2) * 4, (1 * 5 + 2) * 4 + 4)]).toEqual([...expected(3, 64, 2, 128)])
    const scaled = rasterizePgsEvent({ ...event, canvasWidth: 800, canvasHeight: 800, objects: event.objects.map((o) => ({ ...o, bitmap: { ...o.bitmap, width: 64, height: 48, pixels: new Uint8Array(64 * 48).fill(2) } })) }, { maxPixels: 256 })!
    expect(scaled.width * scaled.height).toBeLessThanOrEqual(256)
    expect(scaled.width).toBeGreaterThan(1)
    expect(scaled.height).toBeGreaterThan(1)
    expect(scaled.data.length).toBe(scaled.width * scaled.height * 4)
  })

  it('bounds full-screen 4K subtitle compositions to the pixel limit', () => {
    const width = 3840
    const height = 2160
    const event = {
      start: 0,
      canvasWidth: width,
      canvasHeight: height,
      palette: new Map<number, PgsPaletteColor>([[1, { y: 235, cr: 128, cb: 128, a: 255 }]]),
      objects: [{
        x: 0,
        y: 0,
        forced: false,
        bitmap: { width, height, pixels: new Uint8Array(width * height) },
      }],
    }
    event.objects[0].bitmap.pixels.fill(1)
    const frame = rasterizePgsEvent(event)!
    expect(frame.width * frame.height).toBeLessThanOrEqual(4_000_000)
    expect(frame.width * frame.height).toBeGreaterThan(3_500_000)
    expect(frame.data.length).toBe(frame.width * frame.height * 4)
    expect(frame.data[0]).toBe(255)
  })

  it('reuses a caller-provided output buffer and clears it between frames', () => {
    const event = {
      start: 0,
      canvasWidth: 2,
      canvasHeight: 1,
      palette: new Map<number, PgsPaletteColor>([[1, { y: 235, cr: 128, cb: 128, a: 255 }]]),
      objects: [{ x: 0, y: 0, forced: false, bitmap: { width: 2, height: 1, pixels: new Uint8Array([1, 0]) } }],
    }
    const first = rasterizePgsEvent(event)!
    const output = new Uint8ClampedArray(2 * 4)
    output.fill(99)
    const reused = rasterizePgsEvent(event, { output })!
    expect(reused.data).toBe(output)
    expect([...reused.data.slice(0, 4)]).toEqual([...first.data.slice(0, 4)])
    expect([...reused.data.slice(4)]).toEqual([0, 0, 0, 0])
    const large = rasterizePgsEvent(event, { output: new Uint8ClampedArray(2) })!
    expect(large.data).not.toBe(output)
    expect(large.data.length).toBe(8)
  })

  it('rejects invalid or truncated objects without throwing', () => {
    const decoder = new PgsDecoder()
    const invalid = bytes(
      pcs({ objects: [{ id: 1, x: 0, y: 0 }] }),
      pds(0, paletteWhiteBlack),
      ods(1, 5000, 1, [1]),
      encodePgsSegment(END, new Uint8Array()),
    )
    expect(decoder.feed(invalid, 1)[0].objects).toEqual([])
    const truncated = bytes(
      pcs({ width: 2, height: 2, objects: [{ id: 2, x: 0, y: 0 }] }),
      pds(0, paletteWhiteBlack),
      ods(2, 2, 2, [0]),
      encodePgsSegment(END, new Uint8Array()),
    )
    expect(decoder.feed(truncated, 2)[0].objects).toEqual([])
    decoder.reset()
    expect(decoder.feed(new Uint8Array([0x15, 0x00]), 3)).toEqual([])
  })

  it('converts palette entries with standard and HD YCbCr matrices', () => {
    expect(PGS_CODEC_ID).toBe(94214)
    const palette = new Map<number, PgsPaletteColor>([
      [1, { y: 235, cr: 128, cb: 128, a: 255 }],
      [2, { y: 16, cr: 128, cb: 128, a: 0 }],
      [3, { y: 128, cr: 200, cb: 128, a: 200 }],
    ])
    const sd = pgsPaletteRgba(palette, 576)
    const hd = pgsPaletteRgba(palette, 1080)
    expect([...sd.slice(4, 8)]).toEqual([255, 255, 255, 255])
    expect([...sd.slice(8, 12)]).toEqual([0, 0, 0, 0])
    expect(sd[15]).toBe(200)
    expect(hd[12]).not.toBe(sd[12])
  })
})
