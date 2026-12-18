const EBML = 0x1a45dfa3
const SEGMENT = 0x18538067
const SEEK_HEAD = 0x114d9b74
const INFO = 0x1549a966
const TRACKS = 0x1654ae6b
const TRACK_ENTRY = 0xae
const CLUSTER = 0x1f43b675
const BLOCK_GROUP = 0xa0
const TIMECODE = 0xe7
const SIMPLE_BLOCK = 0xa3
const BLOCK = 0xa1
const BLOCK_DURATION = 0x9b
const CODEC_PRIVATE = 0x63a2
const CONTENT_ENCODINGS = 0x6d80
const CONTENT_ENCODING = 0x6240
const CONTENT_ENCODING_ORDER = 0x5031
const CONTENT_ENCODING_SCOPE = 0x5032
const CONTENT_ENCODING_TYPE = 0x5033
const CONTENT_COMPRESSION = 0x5034
const CONTENT_COMP_ALGO = 0x4254
const CONTENT_COMP_SETTINGS = 0x4255
const CONTENT_ENCRYPTION = 0x5035
const TIMECODE_SCALE = 0x2ad7b1
const TRACK_NUMBER = 0xd7
const TRACK_TYPE = 0x83
const CODEC_ID = 0x86
const LANGUAGE = 0x22b59c
const NAME = 0x536e
const FLAG_DEFAULT = 0x88
const FLAG_FORCED = 0x55aa
const CUES = 0x1c53bb6b
const TAGS = 0x1254c367
const ATTACHMENTS = 0x1941a469
const CHAPTERS = 0x1043a770
const VOID = 0xec
const CRC32 = 0xbf

const CLUSTER_CHILDREN = new Set([TIMECODE, SIMPLE_BLOCK, BLOCK_GROUP, 0xa7, 0xab, 0x5854, 0x75a1, 0x75a2])
const TOP_LEVEL = new Set([EBML, SEGMENT, SEEK_HEAD, INFO, TRACKS, CLUSTER, CUES, TAGS, ATTACHMENTS, CHAPTERS, VOID, CRC32])

const MAX_SUBTITLE_BLOCK = 4 * 1024 * 1024
const MAX_PACKET_BYTES = 8 * 1024 * 1024
const MAX_TOTAL_PACKET_BYTES = 24 * 1024 * 1024
const DEFAULT_TIMECODE_SCALE = 1_000_000

export type MkvSubtitleCompression = 'zlib' | 'header' | 'unsupported'

export interface MkvSubtitleTrack {
  number: number
  type: number
  codecId: string
  language?: string
  label?: string
  default?: boolean
  forced?: boolean
  codecPrivate?: Uint8Array
  compression?: MkvSubtitleCompression
}

export interface SubtitlePacket {
  time: number
  data: Uint8Array
  duration?: number
}

export function isMkvTextCodec(codecId: string) {
  return [
    'S_TEXT/UTF8',
    'S_TEXT/ASCII',
    'S_TEXT/ASS',
    'S_TEXT/SSA',
    'S_TEXT/WEBVTT',
    'D_WEBVTT/SUBTITLES',
  ].includes(codecId)
}

interface PendingGroupPacket {
  track: number
  time: number
  data: Uint8Array
}

interface EncodingBuilder {
  order: number
  scope: number
  type: number
  algo: number
  hasCompression: boolean
  settings?: Uint8Array
}

interface Frame {
  kind: 'segment' | 'info' | 'tracks' | 'trackEntry' | 'cluster' | 'blockGroup' | 'contentEncodings' | 'contentEncoding' | 'contentCompression'
  end: number | null
  track?: MkvTrackBuilder
  encoding?: EncodingBuilder
  packets?: PendingGroupPacket[]
  duration?: number
}

interface MkvTrackBuilder {
  number: number
  type: number
  codecId: string
  language?: string
  label?: string
  default?: boolean
  forced?: boolean
  codecPrivate?: Uint8Array
  encodings?: EncodingBuilder[]
}

interface ParsedHeader {
  id: number
  size: number
  unknown: boolean
  total: number
}

interface ActiveBlock {
  remaining: number
  bytes: number
  chunks: Uint8Array[]
  dropped: boolean
}

interface PacketBuffer {
  packets: SubtitlePacket[]
  bytes: number
}

function elementId(data: Uint8Array, offset: number) {
  if (offset >= data.length) return undefined
  const first = data[offset]
  let length = 1
  while (length <= 4 && !(first & (0x80 >> (length - 1)))) length++
  if (length > 4 || offset + length > data.length) return first === 0 ? { invalid: true as const } : undefined
  let id = 0
  for (let i = 0; i < length; i++) id = id * 256 + data[offset + i]
  return { id, length }
}

function vint(data: Uint8Array, offset: number): { length: number; value: bigint; unknown: boolean } | 'invalid' | undefined {
  if (offset >= data.length) return undefined
  const first = data[offset]
  if (first === 0) return 'invalid'
  let length = 1
  while (length <= 8 && !(first & (0x80 >> (length - 1)))) length++
  if (length > 8) return 'invalid'
  if (offset + length > data.length) return undefined
  const maskedFirst = first & ((1 << (8 - length)) - 1)
  let value = BigInt(maskedFirst)
  for (let i = 1; i < length; i++) value = (value << 8n) | BigInt(data[offset + i])
  const allOnes = (1n << BigInt(7 * length)) - 1n
  return { length, value, unknown: value === allOnes }
}

export function vintNumber(data: Uint8Array, offset: number): { length: number; value: number } | undefined {
  const parsed = vint(data, offset)
  if (!parsed || parsed === 'invalid' || parsed.unknown || parsed.value > BigInt(Number.MAX_SAFE_INTEGER))
    return undefined
  return { length: parsed.length, value: Number(parsed.value) }
}

function signedVintNumber(data: Uint8Array, offset: number) {
  const parsed = vintNumber(data, offset)
  if (!parsed) return undefined
  const bits = 7 * parsed.length
  const bias = 2 ** (bits - 1) - 1
  return { length: parsed.length, value: parsed.value - bias }
}

export function header(data: Uint8Array, offset: number): ParsedHeader | 'invalid' | undefined {
  const id = elementId(data, offset)
  if (!id) return undefined
  if ('invalid' in id) return 'invalid'
  const size = vint(data, offset + id.length)
  if (!size) return undefined
  if (size === 'invalid') return 'invalid'
  if (!size.unknown && size.value > BigInt(Number.MAX_SAFE_INTEGER)) return 'invalid'
  return {
    id: id.id,
    size: size.unknown ? 0 : Number(size.value),
    unknown: size.unknown,
    total: id.length + size.length,
  }
}

function ascii(data: Uint8Array) {
  return new TextDecoder().decode(data).replace(/\0+$/, '').trim()
}

async function inflateZlibFrame(data: Uint8Array, maxBytes: number): Promise<Uint8Array> {
  if (typeof DecompressionStream !== 'function') throw new Error('decompression unavailable')
  const copy = new Uint8Array(data.length)
  copy.set(data)
  const stream = new Blob([copy.buffer]).stream().pipeThrough(new DecompressionStream('deflate'))
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.length
      if (total > maxBytes) {
        await reader.cancel()
        throw new Error('decompressed subtitle packet too large')
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  return concat(chunks)
}

function concat(parts: Uint8Array[]) {
  const total = parts.reduce((sum, part) => sum + part.length, 0)
  const result = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    result.set(part, offset)
    offset += part.length
  }
  return result
}

export class MkvSubtitleTap {
  onReset?: () => void
  onPacket?: (track: number, packet: SubtitlePacket) => void
  private expectedOffset: number | undefined
  private buffer: Uint8Array = new Uint8Array(0)
  private consumed = 0
  private stack: Frame[] = []
  private skip = 0
  private block: ActiveBlock | undefined
  private timecodeScale = DEFAULT_TIMECODE_SCALE
  private clusterTimecode = 0
  private tracksByNumber = new Map<number, MkvSubtitleTrack>()
  private tracksFinished = false
  private pgsNumbers = new Set<number>()
  private textNumbers = new Set<number>()
  private subtitleNumbers = new Set<number>()
  private packetsByTrack = new Map<number, PacketBuffer>()
  private totalPacketBytes = 0
  private compressionByTrack = new Map<number, MkvSubtitleCompression | Uint8Array>()
  private decodeGeneration = 0
  private decodeChains = new Map<number, Promise<void>>()

  get tracks(): MkvSubtitleTrack[] {
    return [...this.tracksByNumber.values()]
  }

  get tracksComplete(): boolean {
    return this.tracksFinished
  }

  get pgsTracks(): MkvSubtitleTrack[] {
    return this.tracks.filter((track) => track.codecId === 'S_HDMV/PGS' && this.pgsNumbers.has(track.number))
  }

  get subtitleTracks(): MkvSubtitleTrack[] {
    return this.tracks.filter((track) => track.type === 17 || track.codecId.startsWith('S_'))
  }

  packets(trackNumber: number): readonly SubtitlePacket[] {
    return this.packetsByTrack.get(trackNumber)?.packets ?? []
  }

  stats() {
    return {
      packetBytes: this.totalPacketBytes,
      tracks: this.tracksByNumber.size,
      pgsTracks: this.pgsTracks.length,
      buffered: this.buffer.length + (this.block?.bytes ?? 0),
    }
  }

  seek(offset: number) {
    this.expectedOffset = offset
    this.resetPosition()
    this.packetsByTrack.clear()
    this.totalPacketBytes = 0
    this.onReset?.()
  }

  reset() {
    this.expectedOffset = undefined
    this.resetPosition()
    this.packetsByTrack.clear()
    this.totalPacketBytes = 0
    this.tracksByNumber.clear()
    this.tracksFinished = false
    this.pgsNumbers.clear()
    this.textNumbers.clear()
    this.subtitleNumbers.clear()
    this.compressionByTrack.clear()
    this.timecodeScale = DEFAULT_TIMECODE_SCALE
    this.onReset?.()
  }

  close() {
    this.reset()
    this.onReset = undefined
  }

  private resetPosition() {
    this.buffer = new Uint8Array(0)
    this.consumed = 0
    this.stack = []
    this.skip = 0
    this.block = undefined
    this.clusterTimecode = 0
    this.decodeGeneration++
    this.decodeChains.clear()
  }

  feed(offset: number, chunk: Uint8Array) {
    if (!chunk.length) return
    if (this.expectedOffset === undefined) this.expectedOffset = offset
    if (offset !== this.expectedOffset) {
      this.expectedOffset = offset
      this.resetPosition()
      this.packetsByTrack.clear()
      this.totalPacketBytes = 0
      this.onReset?.()
    }
    this.expectedOffset = offset + chunk.length
    this.buffer = this.buffer.length ? concat([this.buffer, chunk]) : chunk.slice()
    this.process()
  }

  private consume(count: number) {
    this.buffer = this.buffer.subarray(count)
    this.consumed += count
  }

  private popFinished() {
    while (this.stack.length) {
      const top = this.stack[this.stack.length - 1]
      if (top.end === null || this.consumed < top.end) break
      this.stack.pop()
      if (top.kind === 'blockGroup') this.finishBlockGroup(top)
      if (top.kind === 'contentEncoding' && top.track && top.encoding) {
        if (!top.track.encodings) top.track.encodings = []
        top.track.encodings.push(top.encoding)
      }
      if (top.kind === 'trackEntry' && top.track) this.finishTrack(top.track)
      if (top.kind === 'tracks') this.tracksFinished = true
    }
  }

  private finishTrack(track: MkvTrackBuilder) {
    if (!track.number || !track.codecId) return
    const parsed: MkvSubtitleTrack = {
      number: track.number,
      type: track.type,
      codecId: track.codecId,
      language: track.language,
      label: track.label,
    }
    if (track.default) parsed.default = true
    if (track.forced) parsed.forced = true
    if (track.codecPrivate) parsed.codecPrivate = track.codecPrivate
    const compression = this.compressionFor(track.encodings)
    if (compression !== undefined) {
      parsed.compression = compression === 'unsupported' ? 'unsupported' : typeof compression === 'string' ? compression : 'header'
      this.compressionByTrack.set(track.number, compression)
    }
    this.tracksByNumber.set(track.number, parsed)
    if (track.type === 17 || track.codecId.startsWith('S_')) {
      this.subtitleNumbers.add(track.number)
      if (track.codecId === 'S_HDMV/PGS') this.pgsNumbers.add(track.number)
      else if (isMkvTextCodec(track.codecId)) this.textNumbers.add(track.number)
    }
  }

  private compressionFor(encodings: EncodingBuilder[] | undefined): MkvSubtitleCompression | Uint8Array | undefined {
    if (!encodings?.length) return undefined
    const active = encodings.filter((encoding) => (encoding.scope & 1) !== 0)
    if (!active.length) return undefined
    if (active.length > 1) return 'unsupported'
    const encoding = active[0]
    if (encoding.type !== 0 || !encoding.hasCompression) return 'unsupported'
    if (encoding.algo === 0) return 'zlib'
    if (encoding.algo === 3) return encoding.settings?.slice() ?? new Uint8Array(0)
    return 'unsupported'
  }

  private process() {
    for (;;) {
      this.popFinished()
      if (this.skip > 0) {
        if (!this.buffer.length) return
        const take = Math.min(this.skip, this.buffer.length)
        this.consume(take)
        this.skip -= take
        if (this.skip > 0) return
        continue
      }
      if (this.block) {
        if (!this.processBlock()) return
        continue
      }
      if (!this.buffer.length) return
      const parsed = header(this.buffer, 0)
      if (parsed === 'invalid') {
        this.consume(1)
        continue
      }
      if (!parsed) return
      const top = this.stack[this.stack.length - 1]
      if (top?.kind === 'cluster' && top.end === null && !CLUSTER_CHILDREN.has(parsed.id)) {
        this.stack.pop()
        continue
      }
      if (!this.handle(parsed, top)) return
    }
  }

  /** Returns false when more bytes are required at the current buffer offset. */
  private handle(parsed: ParsedHeader, top: Frame | undefined): boolean {
    if (parsed.id === EBML) {
      this.consume(parsed.total)
      this.skip = parsed.unknown ? 0 : parsed.size
      return true
    }
    if (parsed.id === SEGMENT) {
      this.consume(parsed.total)
      this.stack.push({ kind: 'segment', end: parsed.unknown ? null : this.consumed + parsed.size })
      return true
    }
    if (!top) {
      if (parsed.id === CLUSTER) {
        this.consume(parsed.total)
        this.clusterTimecode = 0
        this.stack.push({ kind: 'cluster', end: parsed.unknown ? null : this.consumed + parsed.size })
        return true
      }
      if (parsed.id === INFO) {
        this.consume(parsed.total)
        this.stack.push({ kind: 'info', end: parsed.unknown ? null : this.consumed + parsed.size })
        return true
      }
      if (parsed.id === TRACKS) {
        this.consume(parsed.total)
        this.stack.push({ kind: 'tracks', end: parsed.unknown ? null : this.consumed + parsed.size })
        return true
      }
      if (parsed.id === VOID || parsed.id === CRC32 || parsed.id === SEEK_HEAD || parsed.id === CUES || parsed.id === TAGS || parsed.id === ATTACHMENTS || parsed.id === CHAPTERS) {
        if (parsed.unknown) {
          this.consume(1)
          return true
        }
        this.consume(parsed.total)
        this.skip = parsed.size
        return true
      }
      if (TOP_LEVEL.has(parsed.id)) return true
      // Resynchronize after a seek that landed outside a top-level element.
      this.consume(1)
      return true
    }
    if (top.kind === 'segment') {
      if (parsed.id === INFO || parsed.id === TRACKS || parsed.id === CLUSTER) {
        this.consume(parsed.total)
        if (parsed.id === CLUSTER) this.clusterTimecode = 0
        const kind = parsed.id === INFO ? 'info' : parsed.id === TRACKS ? 'tracks' : 'cluster'
        this.stack.push({ kind, end: parsed.unknown ? null : this.consumed + parsed.size })
        return true
      }
      return this.skipElement(parsed)
    }
    if (top.kind === 'info') {
      if (parsed.id === TIMECODE_SCALE) {
        const leaf = this.leaf(parsed)
        if (leaf === undefined) return false
        if (leaf) {
          let value = 0n
          for (const byte of leaf) value = (value << 8n) | BigInt(byte)
          if (value > 0n && value < 1_000_000_000n) this.timecodeScale = Number(value)
        }
        return true
      }
      return this.skipElement(parsed)
    }
    if (top.kind === 'tracks') {
      if (parsed.id === TRACK_ENTRY) {
        this.consume(parsed.total)
        this.stack.push({
          kind: 'trackEntry',
          end: parsed.unknown ? null : this.consumed + parsed.size,
          track: { number: 0, type: 0, codecId: '' },
        })
        return true
      }
      return this.skipElement(parsed)
    }
    if (top.kind === 'trackEntry') {
      const track = top.track!
      if (parsed.id === TRACK_NUMBER || parsed.id === TRACK_TYPE || parsed.id === FLAG_DEFAULT || parsed.id === FLAG_FORCED) {
        const leaf = this.leaf(parsed)
        if (leaf === undefined) return false
        if (leaf) {
          let value = 0
          for (const byte of leaf) value = value * 256 + byte
          if (parsed.id === TRACK_NUMBER) track.number = value
          else if (parsed.id === TRACK_TYPE) track.type = value
          else if (parsed.id === FLAG_DEFAULT) track.default = value !== 0
          else track.forced = value !== 0
        }
        return true
      }
      if (parsed.id === CODEC_ID || parsed.id === LANGUAGE || parsed.id === NAME) {
        const leaf = this.leaf(parsed)
        if (leaf === undefined) return false
        if (leaf) {
          const value = ascii(leaf)
          if (parsed.id === CODEC_ID) track.codecId = value
          else if (parsed.id === LANGUAGE) track.language = value
          else track.label = value
        }
        return true
      }
      if (parsed.id === CODEC_PRIVATE) {
        const leaf = this.leaf(parsed)
        if (leaf === undefined) return false
        if (leaf) track.codecPrivate = leaf.slice()
        return true
      }
      if (parsed.id === CONTENT_ENCODINGS) {
        this.consume(parsed.total)
        this.stack.push({
          kind: 'contentEncodings',
          end: parsed.unknown ? null : this.consumed + parsed.size,
          track,
        })
        return true
      }
      return this.skipElement(parsed)
    }
    if (top.kind === 'contentEncodings') {
      if (parsed.id === CONTENT_ENCODING) {
        this.consume(parsed.total)
        this.stack.push({
          kind: 'contentEncoding',
          end: parsed.unknown ? null : this.consumed + parsed.size,
          track: top.track,
          encoding: { order: 0, scope: 1, type: 0, algo: 0, hasCompression: false },
        })
        return true
      }
      return this.skipElement(parsed)
    }
    if (top.kind === 'contentEncoding') {
      const encoding = top.encoding!
      if (parsed.id === CONTENT_ENCODING_ORDER || parsed.id === CONTENT_ENCODING_SCOPE || parsed.id === CONTENT_ENCODING_TYPE || parsed.id === CONTENT_ENCRYPTION) {
        const leaf = this.leaf(parsed)
        if (leaf === undefined) return false
        if (leaf) {
          if (parsed.id === CONTENT_ENCRYPTION) {
            if (leaf.length) encoding.type = 1
          } else {
            let value = 0
            for (const byte of leaf) value = value * 256 + byte
            if (parsed.id === CONTENT_ENCODING_ORDER) encoding.order = value
            else if (parsed.id === CONTENT_ENCODING_SCOPE) encoding.scope = value
            else encoding.type = value
          }
        }
        return true
      }
      if (parsed.id === CONTENT_COMPRESSION) {
        this.consume(parsed.total)
        encoding.hasCompression = true
        this.stack.push({
          kind: 'contentCompression',
          end: parsed.unknown ? null : this.consumed + parsed.size,
          track: top.track,
          encoding,
        })
        return true
      }
      return this.skipElement(parsed)
    }
    if (top.kind === 'contentCompression') {
      const encoding = top.encoding!
      if (parsed.id === CONTENT_COMP_ALGO) {
        const leaf = this.leaf(parsed)
        if (leaf === undefined) return false
        if (leaf) {
          let value = 0
          for (const byte of leaf) value = value * 256 + byte
          encoding.algo = value
        }
        return true
      }
      if (parsed.id === CONTENT_COMP_SETTINGS) {
        const leaf = this.leaf(parsed)
        if (leaf === undefined) return false
        if (leaf) encoding.settings = leaf.slice()
        return true
      }
      return this.skipElement(parsed)
    }
    if (top.kind === 'cluster' || top.kind === 'blockGroup') {
      if (parsed.id === TIMECODE && top.kind === 'cluster') {
        const leaf = this.leaf(parsed)
        if (leaf === undefined) return false
        if (leaf) {
          let value = 0
          for (const byte of leaf) value = value * 256 + byte
          this.clusterTimecode = value
        }
        return true
      }
      if (parsed.id === BLOCK_GROUP && top.kind === 'cluster') {
        this.consume(parsed.total)
        this.stack.push({ kind: 'blockGroup', end: parsed.unknown ? null : this.consumed + parsed.size })
        return true
      }
      if (parsed.id === BLOCK_DURATION && top.kind === 'blockGroup') {
        const leaf = this.leaf(parsed)
        if (leaf === undefined) return false
        if (leaf) {
          let value = 0
          for (const byte of leaf) value = value * 256 + byte
          if (value > 0) top.duration = (value * this.timecodeScale) / 1_000_000_000
        }
        return true
      }
      if (parsed.id === SIMPLE_BLOCK || parsed.id === BLOCK) {
        return this.startBlock(parsed, top)
      }
      return this.skipElement(parsed)
    }
    return this.skipElement(parsed)
  }

  private skipElement(parsed: ParsedHeader) {
    if (parsed.unknown) {
      this.consume(1)
      return true
    }
    this.consume(parsed.total)
    this.skip = parsed.size
    return true
  }

  private leaf(parsed: ParsedHeader): Uint8Array | null | undefined {
    if (parsed.unknown || this.buffer.length < parsed.total + parsed.size) return undefined
    const data = this.buffer.subarray(parsed.total, parsed.total + parsed.size)
    this.consume(parsed.total + parsed.size)
    return data
  }

  private startBlock(parsed: ParsedHeader, top: Frame): boolean {
    if (parsed.unknown) {
      this.consume(1)
      return true
    }
    const payloadStart = parsed.total
    if (this.buffer.length <= payloadStart) return false
    const track = vintNumber(this.buffer, payloadStart)
    if (!track) {
      if (vint(this.buffer, payloadStart) === 'invalid') {
        this.consume(1)
        return true
      }
      return false
    }
    const collect = this.subtitleNumbers.has(track.value)
    this.consume(parsed.total)
    if (!collect || parsed.size > MAX_SUBTITLE_BLOCK) {
      this.skip = parsed.size
      return true
    }
    this.block = { remaining: parsed.size, bytes: 0, chunks: [], dropped: false }
    return true
  }

  private processBlock(): boolean {
    const block = this.block!
    if (block.remaining > 0) {
      if (!this.buffer.length) return false
      const take = Math.min(block.remaining, this.buffer.length)
      if (block.bytes + take <= MAX_SUBTITLE_BLOCK) {
        block.chunks.push(this.buffer.slice(0, take))
        block.bytes += take
      } else {
        block.dropped = true
      }
      block.remaining -= take
      this.consume(take)
      if (block.remaining > 0) return false
    }
    this.block = undefined
    if (!block.dropped) {
      const top = this.stack[this.stack.length - 1]
      this.emitBlock(block.chunks, top?.kind === 'blockGroup' ? top : undefined)
    }
    return true
  }

  private finishBlockGroup(group: Frame) {
    if (!group.packets?.length) return
    for (const pending of group.packets) {
      this.queuePacket(pending.track, pending.time, pending.data, group.duration)
    }
    group.packets = undefined
  }

  private queuePacket(track: number, time: number, data: Uint8Array, duration?: number) {
    const compression = this.compressionByTrack.get(track)
    if (compression === undefined) {
      this.appendPacket(track, time, data, duration)
      return
    }
    if (compression === 'unsupported') return
    if (compression instanceof Uint8Array) {
      this.appendPacket(track, time, compression.length ? concat([compression, data]) : data, duration)
      return
    }
    const generation = this.decodeGeneration
    const previous = this.decodeChains.get(track) ?? Promise.resolve()
    const next = previous
      .then(async () => {
        if (generation !== this.decodeGeneration) return
        let inflated: Uint8Array
        try {
          inflated = await inflateZlibFrame(data, MAX_PACKET_BYTES)
        } catch {
          return
        }
        if (generation !== this.decodeGeneration) return
        this.appendPacket(track, time, inflated, duration)
      })
      .catch(() => {})
    this.decodeChains.set(track, next)
  }

  private emitBlock(chunks: Uint8Array[], group?: Frame) {
    if (!chunks.length) return
    const data = concat(chunks)
    const track = vintNumber(data, 0)
    if (!track) return
    let offset = track.length
    if (offset + 3 > data.length) return
    let relative = (data[offset] << 8) | data[offset + 1]
    if (relative & 0x8000) relative -= 0x10000
    const flags = data[offset + 2]
    offset += 3
    const lacing = (flags >> 1) & 3
    let frames: Uint8Array[] = []
    if (lacing === 0) {
      frames = [data.subarray(offset)]
    } else if (lacing === 1) {
      if (offset >= data.length) return
      const count = data[offset++] + 1
      const sizes: number[] = []
      let total = 0
      for (let i = 0; i < count - 1; i++) {
        let size = 0
        for (;;) {
          if (offset >= data.length) return
          const byte = data[offset++]
          size += byte
          if (byte < 255) break
        }
        sizes.push(size)
        total += size
      }
      const rest = data.length - offset
      if (rest < total) return
      sizes.push(rest - total)
      for (const size of sizes) {
        frames.push(data.subarray(offset, offset + size))
        offset += size
      }
    } else if (lacing === 2) {
      if (offset >= data.length) return
      const count = data[offset++] + 1
      const rest = data.length - offset
      if (rest % count) return
      const size = rest / count
      for (let i = 0; i < count; i++) frames.push(data.subarray(offset + i * size, offset + (i + 1) * size))
    } else {
      if (offset >= data.length) return
      const count = data[offset++] + 1
      const sizes: number[] = []
      let total = 0
      let previous = 0
      for (let i = 0; i < count - 1; i++) {
        const parsed = i === 0 ? vintNumber(data, offset) : signedVintNumber(data, offset)
        if (!parsed) return
        offset += parsed.length
        const size = i === 0 ? parsed.value : previous + parsed.value
        if (size < 0) return
        sizes.push(size)
        total += size
        previous = size
      }
      const rest = data.length - offset
      if (rest < total) return
      sizes.push(rest - total)
      for (const size of sizes) {
        frames.push(data.subarray(offset, offset + size))
        offset += size
      }
    }
    const time = Math.max(0, ((this.clusterTimecode + relative) * this.timecodeScale) / 1_000_000_000)
    for (const frame of frames) {
      if (!frame.length) continue
      if (group && this.textNumbers.has(track.value)) {
        if (!group.packets) group.packets = []
        const copy = frame.slice()
        if (!group.packets.some((p) => p.time === time && p.data.length === copy.length && p.data.every((b, i) => b === copy[i]))) {
          group.packets.push({ track: track.value, time, data: copy })
        }
      } else {
        this.queuePacket(track.value, time, frame)
      }
    }
  }

  private appendPacket(track: number, time: number, data: Uint8Array, duration?: number) {
    if (data.length > MAX_PACKET_BYTES) return
    let state = this.packetsByTrack.get(track)
    if (!state) {
      state = { packets: [], bytes: 0 }
      this.packetsByTrack.set(track, state)
    }
    const copy = data.slice()
    const packet: SubtitlePacket = duration !== undefined ? { time, data: copy, duration } : { time, data: copy }
    state.packets.push(packet)
    state.bytes += copy.length
    this.totalPacketBytes += copy.length
    this.pruneTrack(track, state)
    while (this.totalPacketBytes > MAX_TOTAL_PACKET_BYTES) {
      let candidate: { key: number; value: PacketBuffer } | undefined
      for (const entry of this.packetsByTrack) {
        if (!candidate || entry[1].packets.length > candidate.value.packets.length) {
          candidate = { key: entry[0], value: entry[1] }
        }
      }
      if (!candidate || !candidate.value.packets.length) break
      this.dropOldest(candidate.value)
    }
    this.onPacket?.(track, packet)
  }

  private pruneTrack(track: number, state: PacketBuffer) {
    while (state.bytes > MAX_PACKET_BYTES && state.packets.length) this.dropOldest(state)
    if (!state.packets.length) this.packetsByTrack.delete(track)
  }

  private dropOldest(state: PacketBuffer) {
    const packet = state.packets.shift()
    if (!packet) return
    state.bytes -= packet.data.length
    this.totalPacketBytes -= packet.data.length
  }
}
