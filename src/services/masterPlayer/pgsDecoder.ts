export const PGS_CODEC_ID = 94214

const PRESENTATION = 0x16
const WINDOW = 0x17
const PALETTE = 0x14
const OBJECT = 0x15
const END = 0x80

const MAX_OBJECT_SIDE = 4096
const MAX_OBJECT_PIXELS = 16 * 1024 * 1024
const MAX_OBJECTS = 64
const MAX_TOTAL_OBJECT_PIXELS = 24 * 1024 * 1024
const MAX_OBJECT_REFS = 128

export interface PgsPaletteColor {
  y: number
  cr: number
  cb: number
  a: number
}

export interface PgsBitmap {
  width: number
  height: number
  pixels: Uint8Array
}

export interface PgsCrop {
  x: number
  y: number
  width: number
  height: number
}

export interface PgsPlacement {
  bitmap: PgsBitmap
  x: number
  y: number
  crop?: PgsCrop
  forced: boolean
}

export interface PgsEvent {
  start: number
  canvasWidth: number
  canvasHeight: number
  palette: Map<number, PgsPaletteColor>
  objects: PgsPlacement[]
}

export interface PgsRgbaFrame {
  x: number
  y: number
  width: number
  height: number
  canvasWidth: number
  canvasHeight: number
  boxWidth: number
  boxHeight: number
  data: Uint8ClampedArray
}

interface PcsObject {
  id: number
  x: number
  y: number
  crop?: PgsCrop
  forced: boolean
}

interface Pcs {
  time: number
  width: number
  height: number
  paletteId: number
  objects: PcsObject[]
}

interface ObjectBuilder {
  id: number
  width: number
  height: number
  expected: number
  chunks: Uint8Array[]
  bytes: number
}

function u16(data: Uint8Array, offset: number) {
  return (data[offset] << 8) | data[offset + 1]
}

function u24(data: Uint8Array, offset: number) {
  return (data[offset] << 16) | (data[offset + 1] << 8) | data[offset + 2]
}

function concat(parts: Uint8Array[], length?: number) {
  const size = length ?? parts.reduce((sum, part) => sum + part.length, 0)
  const result = new Uint8Array(size)
  let offset = 0
  for (const part of parts) {
    if (offset >= size) break
    const take = Math.min(part.length, size - offset)
    result.set(part.subarray(0, take), offset)
    offset += take
  }
  return result
}

/**
 * PGS bitmap RLE. A zero byte introduces a control run; any other byte is a
 * single palette pixel. Run length 0 finishes the current line.
 */
function decodeRle(rle: Uint8Array, width: number, height: number) {
  const pixels = new Uint8Array(width * height)
  let source = 0
  let cursor = 0
  while (source < rle.length && cursor < pixels.length) {
    let color = rle[source++]
    let run = 1
    if (color === 0) {
      if (source >= rle.length) return undefined
      const flags = rle[source++]
      run = flags & 0x3f
      if (flags & 0x40) {
        if (source >= rle.length) return undefined
        run = (run << 8) | rle[source++]
      }
      if (flags & 0x80) {
        if (source >= rle.length) return undefined
        color = rle[source++]
      }
    }
    if (run === 0) {
      // A newline ends the current line. When the previous run already reached
      // the full row width, do not skip an entire row (common in PGS encoders).
      cursor = Math.min(pixels.length, Math.ceil(cursor / width) * width)
      continue
    }
    const end = Math.min(pixels.length, cursor + run)
    if (end > cursor) pixels.fill(color, cursor, end)
    cursor = end
  }
  return pixels
}

function yuvToBytes(y: number, cr: number, cb: number, height: number) {
  const luma = 1.164383 * (y - 16)
  const rCr = cr - 128
  const bCb = cb - 128
  const red = height > 576 ? 1.7927 * rCr : 1.596 * rCr
  const green = height > 576 ? -0.2133 * bCb - 0.5329 * rCr : -0.391 * bCb - 0.813 * rCr
  const blue = height > 576 ? 2.1124 * bCb : 2.018 * bCb
  return [
    Math.max(0, Math.min(255, Math.round(luma + red))),
    Math.max(0, Math.min(255, Math.round(luma + green))),
    Math.max(0, Math.min(255, Math.round(luma + blue))),
  ] as const
}

export function pgsPaletteRgba(palette: Map<number, PgsPaletteColor>, height: number) {
  const result = new Uint8Array(256 * 4)
  for (const [index, color] of palette) {
    if (index < 0 || index > 255) continue
    const [r, g, b] = yuvToBytes(color.y, color.cr, color.cb, height)
    result.set([r, g, b, color.a], index * 4)
  }
  return result
}

export class PgsDecoder {
  private palettes = new Map<number, Map<number, PgsPaletteColor>>()
  private objects = new Map<number, PgsBitmap>()
  private builders = new Map<number, ObjectBuilder>()
  private objectPixels = 0
  private presentation: Pcs | undefined
  private carry: { bytes: Uint8Array; time: number } | undefined

  reset() {
    this.palettes.clear()
    this.objects.clear()
    this.builders.clear()
    this.objectPixels = 0
    this.presentation = undefined
    this.carry = undefined
  }

  feed(data: Uint8Array, time: number): PgsEvent[] {
    if (!data.length) return []
    const oldCarry = this.carry
    const previousLength = oldCarry?.bytes.length ?? 0
    const input = oldCarry ? concat([oldCarry.bytes, data]) : data
    const reportTime = (offset: number) => (offset < previousLength ? oldCarry!.time : time)
    this.carry = undefined
    const events: PgsEvent[] = []
    let offset = 0
    while (offset + 3 <= input.length) {
      const type = input[offset]
      const length = u16(input, offset + 1)
      if (offset + 3 + length > input.length) {
        this.carry = { bytes: input.slice(offset), time: reportTime(offset) }
        return events
      }
      const event = this.segment(type, input.subarray(offset + 3, offset + 3 + length), reportTime(offset))
      if (event) events.push(event)
      offset += 3 + length
    }
    if (offset < input.length) {
      this.carry = { bytes: input.slice(offset), time: reportTime(offset) }
    }
    return events
  }

  private segment(type: number, payload: Uint8Array, time: number): PgsEvent | undefined {
    switch (type) {
      case PRESENTATION:
        this.parsePresentation(payload, time)
        return undefined
      case PALETTE:
        this.parsePalette(payload)
        return undefined
      case OBJECT:
        this.parseObject(payload)
        return undefined
      case END:
        return this.end()
      case WINDOW:
      default:
        return undefined
    }
  }

  private parsePresentation(payload: Uint8Array, time: number) {
    if (payload.length < 11) return
    const width = u16(payload, 0)
    const height = u16(payload, 2)
    if (!width || !height || width > 4096 || height > 4096) return
    const state = payload[7] >> 6
    const paletteId = payload[9]
    const count = Math.min(payload[10], MAX_OBJECT_REFS)
    const objects: PcsObject[] = []
    let offset = 11
    for (let i = 0; i < count; i++) {
      if (offset + 8 > payload.length) break
      const id = u16(payload, offset)
      const flags = payload[offset + 3]
      const x = u16(payload, offset + 4)
      const y = u16(payload, offset + 6)
      offset += 8
      let crop: PgsCrop | undefined
      if (flags & 0x80) {
        if (offset + 8 > payload.length) break
        crop = {
          x: u16(payload, offset),
          y: u16(payload, offset + 2),
          width: u16(payload, offset + 4),
          height: u16(payload, offset + 6),
        }
        offset += 8
      }
      objects.push({ id, x, y, crop, forced: !!(flags & 0x40) })
    }
    // 0x80 is an epoch start. Other PCS states can refer to objects sent in
    // earlier compositions, so only a new epoch discards decoder state.
    if (state === 2) {
      this.objects.clear()
      this.builders.clear()
      this.palettes.clear()
      this.objectPixels = 0
    }
    this.presentation = { time, width, height, paletteId, objects }
  }

  private parsePalette(payload: Uint8Array) {
    if (payload.length < 2) return
    const id = payload[0]
    const version = payload[1]
    let palette = this.palettes.get(id)
    if (!palette || version === 0) {
      palette = new Map()
      this.palettes.set(id, palette)
    }
    for (let offset = 2; offset + 5 <= payload.length; offset += 5) {
      palette.set(payload[offset], {
        y: payload[offset + 1],
        cr: payload[offset + 2],
        cb: payload[offset + 3],
        a: payload[offset + 4],
      })
    }
  }

  private parseObject(payload: Uint8Array) {
    if (payload.length < 4) return
    const id = u16(payload, 0)
    const sequence = payload[3]
    if (!(sequence & 0x80)) {
      const builder = this.builders.get(id)
      if (!builder) return
      const part = payload.subarray(4)
      const take = Math.min(part.length, builder.expected - builder.bytes)
      if (take < 0) return
      builder.chunks.push(part.slice(0, Math.max(0, take)))
      builder.bytes += Math.max(0, take)
      if (sequence & 0x40 || builder.bytes >= builder.expected) this.finishObject(builder)
      return
    }
    if (payload.length < 11) return
    const dataLength = u24(payload, 4)
    if (dataLength < 4) return
    const width = u16(payload, 7)
    const height = u16(payload, 9)
    if (!width || !height || width > MAX_OBJECT_SIDE || height > MAX_OBJECT_SIDE) return
    if (width * height > MAX_OBJECT_PIXELS) return
    const expected = dataLength - 4
    const part = payload.subarray(11)
    if (part.length > expected) return
    this.builders.delete(id)
    const builder: ObjectBuilder = {
      id,
      width,
      height,
      expected,
      chunks: [part.slice()],
      bytes: part.length,
    }
    this.builders.set(id, builder)
    if (sequence & 0x40 || builder.bytes >= builder.expected) this.finishObject(builder)
  }

  private finishObject(builder: ObjectBuilder) {
    this.builders.delete(builder.id)
    if (builder.bytes < builder.expected) return
    const rle = concat(builder.chunks, builder.expected)
    const pixels = decodeRle(rle, builder.width, builder.height)
    if (!pixels) return
    const previous = this.objects.get(builder.id)
    if (previous) this.objectPixels -= previous.width * previous.height
    this.objects.delete(builder.id)
    this.objects.set(builder.id, { width: builder.width, height: builder.height, pixels })
    this.objectPixels += builder.width * builder.height
    while (this.objects.size > MAX_OBJECTS || this.objectPixels > MAX_TOTAL_OBJECT_PIXELS) {
      const oldest = this.objects.keys().next()
      if (oldest.done) break
      const bitmap = this.objects.get(oldest.value)
      if (bitmap) this.objectPixels -= bitmap.width * bitmap.height
      this.objects.delete(oldest.value)
    }
  }

  private end(): PgsEvent | undefined {
    const presentation = this.presentation
    this.presentation = undefined
    if (!presentation) return undefined
    const source = this.palettes.get(presentation.paletteId)
    const palette = new Map<number, PgsPaletteColor>()
    if (source)
      for (const [index, color] of source) palette.set(index, { ...color })
    const objects: PgsPlacement[] = []
    if (presentation.objects.length) {
      for (const reference of presentation.objects) {
        const bitmap = this.objects.get(reference.id)
        if (bitmap) objects.push({ bitmap, x: reference.x, y: reference.y, crop: reference.crop, forced: reference.forced })
      }
    }
    return {
      start: presentation.time,
      canvasWidth: presentation.width,
      canvasHeight: presentation.height,
      palette,
      objects,
    }
  }
}

/**
 * Rasterizes a decoded composition into its visible bounding box. The bitmap
 * is bounded by maxPixels so a full-screen 4K event does not allocate a
 * 33 MiB RGBA buffer unless requested.
 */
const littleEndian = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1
function packedPixel(r: number, g: number, b: number, a: number) {
  return (littleEndian ? ((a << 24) | (b << 16) | (g << 8) | r) : ((r << 24) | (g << 16) | (b << 8) | a)) >>> 0
}
export function rasterizePgsEvent(
  event: PgsEvent,
  options: { maxPixels?: number; output?: Uint8ClampedArray } = {},
): PgsRgbaFrame | undefined {
  if (!event.objects.length) return undefined
  const canvasWidth = event.canvasWidth
  const canvasHeight = event.canvasHeight
  const visible: Array<{ bitmap: PgsBitmap; sx: number; sy: number; sw: number; sh: number; dx: number; dy: number }> = []
  for (const placement of event.objects) {
    const bitmap = placement.bitmap
    let sx = placement.crop?.x ?? 0
    let sy = placement.crop?.y ?? 0
    let sw = placement.crop?.width ?? bitmap.width
    let sh = placement.crop?.height ?? bitmap.height
    let dx = placement.x
    let dy = placement.y
    if (!sw || !sh) continue
    if (sx < 0) {
      sw += sx
      dx -= sx
      sx = 0
    }
    if (sy < 0) {
      sh += sy
      dy -= sy
      sy = 0
    }
    sw = Math.min(sw, bitmap.width - sx)
    sh = Math.min(sh, bitmap.height - sy)
    if (dx < 0) {
      sw += dx
      sx -= dx
      dx = 0
    }
    if (dy < 0) {
      sh += dy
      sy -= dy
      dy = 0
    }
    sw = Math.min(sw, canvasWidth - dx)
    sh = Math.min(sh, canvasHeight - dy)
    if (sw <= 0 || sh <= 0) continue
    visible.push({ bitmap, sx, sy, sw, sh, dx, dy })
  }
  if (!visible.length) return undefined
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const rect of visible) {
    minX = Math.min(minX, rect.dx)
    minY = Math.min(minY, rect.dy)
    maxX = Math.max(maxX, rect.dx + rect.sw)
    maxY = Math.max(maxY, rect.dy + rect.sh)
  }
  const boxWidth = maxX - minX
  const boxHeight = maxY - minY
  if (boxWidth <= 0 || boxHeight <= 0) return undefined
  const maxPixels = Math.max(1, options.maxPixels ?? 4_000_000)
  const scale = Math.min(1, Math.sqrt(maxPixels / (boxWidth * boxHeight)))
  const width = Math.max(1, Math.floor(boxWidth * scale))
  const height = Math.max(1, Math.floor(boxHeight * scale))
  const length = width * height * 4
  const data = options.output && options.output.length === length
    ? options.output.fill(0)
    : new Uint8ClampedArray(length)
  const palette = pgsPaletteRgba(event.palette, canvasHeight)
  let palette32: Uint32Array | undefined
  if (data.byteOffset % 4 === 0) {
    palette32 = new Uint32Array(palette.buffer, palette.byteOffset, 256)
    for (let i = 0; i < 256; i++) {
      const offset = i * 4
      palette32[i] = packedPixel(palette[offset], palette[offset + 1], palette[offset + 2], palette[offset + 3])
    }
  }
  const output32 = palette32 && data.byteOffset % 4 === 0
    ? new Uint32Array(data.buffer, data.byteOffset, width * height)
    : undefined
  const blend = (target: number, color: number, alpha: number) => {
    const targetAlpha = data[target + 3]
    if (!targetAlpha || alpha === 255) {
      data[target] = palette[color * 4]
      data[target + 1] = palette[color * 4 + 1]
      data[target + 2] = palette[color * 4 + 2]
      data[target + 3] = alpha
      return
    }
    const sourceWeight = alpha / 255
    const targetWeight = (1 - sourceWeight) * (targetAlpha / 255)
    const outAlpha = sourceWeight + targetWeight
    data[target] = Math.round((palette[color * 4] * sourceWeight + data[target] * targetWeight) / outAlpha)
    data[target + 1] = Math.round((palette[color * 4 + 1] * sourceWeight + data[target + 1] * targetWeight) / outAlpha)
    data[target + 2] = Math.round((palette[color * 4 + 2] * sourceWeight + data[target + 2] * targetWeight) / outAlpha)
    data[target + 3] = Math.round(outAlpha * 255)
  }
  for (const rect of visible) {
    const bitmap = rect.bitmap
    const pixels = bitmap.pixels
    const bitmapWidth = bitmap.width
    if (scale === 1) {
      // Common subtitle case: 1:1 pixels, so skip all coordinate rounding and
      // write opaque palette values as a single packed 32-bit store.
      const startX = rect.dx - minX
      const startY = rect.dy - minY
      for (let row = 0; row < rect.sh; row++) {
        let source = (rect.sy + row) * bitmapWidth + rect.sx
        let destination = (startY + row) * width + startX
        for (let column = 0; column < rect.sw; column++, source++, destination++) {
          const color = pixels[source]
          const alpha = palette[color * 4 + 3]
          if (!alpha) continue
          if (alpha === 255 && output32) {
            output32[destination] = palette32![color]
            continue
          }
          const target = destination * 4
          if (output32 && !data[target + 3]) {
            output32[destination] = palette32![color]
            continue
          }
          if (alpha === 255) {
            data[target] = palette[color * 4]
            data[target + 1] = palette[color * 4 + 1]
            data[target + 2] = palette[color * 4 + 2]
            data[target + 3] = 255
          } else blend(target, color, alpha)
        }
      }
      continue
    }
    const startX = Math.max(0, Math.floor((rect.dx - minX) * scale))
    const startY = Math.max(0, Math.floor((rect.dy - minY) * scale))
    const endX = Math.min(width, Math.ceil((rect.dx + rect.sw - minX) * scale))
    const endY = Math.min(height, Math.ceil((rect.dy + rect.sh - minY) * scale))
    // Source x depends only on dst x. Precompute it once per row instead of
    // recalculating Math.floor for every pixel of a scaled fullscreen subtitle.
    const sourceXs = new Int32Array(Math.max(0, endX - startX))
    for (let dx = startX; dx < endX; dx++) {
      const canvasX = minX + (dx + 0.5) / scale
      const sx = rect.sx + Math.floor(canvasX - rect.dx)
      sourceXs[dx - startX] =
        sx >= rect.sx && sx < rect.sx + rect.sw ? sx : -1
    }
    for (let dy = startY; dy < endY; dy++) {
      const canvasY = minY + (dy + 0.5) / scale
      const sy = rect.sy + Math.floor(canvasY - rect.dy)
      if (sy < rect.sy || sy >= rect.sy + rect.sh) continue
      const sourceRow = sy * bitmapWidth
      const destinationRow = dy * width
      for (let dx = startX; dx < endX; dx++) {
        const sx = sourceXs[dx - startX]
        if (sx < 0) continue
        const color = pixels[sourceRow + sx]
        const alpha = palette[color * 4 + 3]
        if (!alpha) continue
        const destination = destinationRow + dx
        if (output32 && !data[destination * 4 + 3]) {
          output32[destination] = palette32![color]
          continue
        }
        blend(destination * 4, color, alpha)
      }
    }
  }
  return {
    x: minX,
    y: minY,
    width,
    height,
    canvasWidth,
    canvasHeight,
    boxWidth,
    boxHeight,
    data,
  }
}

export function encodePgsSegment(type: number, payload: Uint8Array) {
  const result = new Uint8Array(3 + payload.length)
  result[0] = type
  result[1] = (payload.length >> 8) & 0xff
  result[2] = payload.length & 0xff
  result.set(payload, 3)
  return result
}
