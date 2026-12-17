import { RangeReadError, VideoRangeReader } from '../videoRangeReader'
import { MkvSubtitleTap } from './mkvSubtitleTap'

export interface ProbedSubtitleTrack {
  order: number
  codecId: string
  format: string
  label: string
  language?: string
  default?: boolean
  forced?: boolean
  pgs: boolean
  supported: boolean
}

export interface SubtitleProbeResult {
  tracks: ProbedSubtitleTrack[]
  notice?: string
}

export interface ProbeReader {
  read(offset: number, length: number): Promise<Uint8Array>
}

const PROBE_BYTES = 2 * 1024 * 1024
const PROBE_BLOCKS = 4
const PROBE_BLOCK_BYTES = 512 * 1024
const PROBE_TIMEOUT = 2000
const MAX_MP4_HEADERS = 192

const MKV_FORMATS: Record<string, { format: string; supported: boolean }> = {
  'S_TEXT/UTF8': { format: 'srt', supported: true },
  'S_TEXT/ASCII': { format: 'srt', supported: true },
  'S_TEXT/ASS': { format: 'ass', supported: true },
  'S_TEXT/SSA': { format: 'ssa', supported: true },
  'S_TEXT/WEBVTT': { format: 'webvtt', supported: true },
  'S_HDMV/PGS': { format: 'pgs', supported: true },
  'S_VOBSUB': { format: 'vobsub', supported: false },
  'S_VOBSUB/ZLIB': { format: 'vobsub', supported: false },
  'S_DVBSUB': { format: 'dvbsub', supported: false },
  'S_HDMV/TEXTST': { format: 'text', supported: false },
  'S_IMAGE/BMP': { format: 'bmp', supported: false },
}

const MP4_FORMATS: Record<string, { format: string; supported: boolean }> = {
  tx3g: { format: 'mov_text', supported: true },
  text: { format: 'text', supported: true },
  wvtt: { format: 'webvtt', supported: true },
  stpp: { format: 'ttml', supported: true },
  c608: { format: 'closed_caption', supported: false },
  c708: { format: 'closed_caption', supported: false },
  mp4s: { format: 'other', supported: false },
}

export type SubtitleContainer = 'mkv' | 'mp4'

export function subtitleContainer(ext: string): SubtitleContainer | undefined {
  const lower = ext.toLowerCase()
  if (lower === 'mkv' || lower === 'webm') return 'mkv'
  if (['mp4', 'm4v', 'mov'].includes(lower)) return 'mp4'
  return undefined
}

function subtitleFromMkv(
  track: { codecId: string; language?: string; label?: string; default?: boolean; forced?: boolean },
  order: number,
): ProbedSubtitleTrack {
  const known = MKV_FORMATS[track.codecId]
  const format = known?.format ?? track.codecId.toLowerCase()
  const language = track.language && track.language !== 'und' ? track.language : undefined
  const out: ProbedSubtitleTrack = {
    order,
    codecId: track.codecId,
    format,
    label: track.label || language || `字幕 ${order + 1}`,
    pgs: track.codecId === 'S_HDMV/PGS',
    supported: known?.supported ?? false,
  }
  if (language) out.language = language
  if (track.default) out.default = true
  if (track.forced) out.forced = true
  return out
}

export function parseMkvSubtitleTracks(chunks: { offset: number; data: Uint8Array }[]): ProbedSubtitleTrack[] {
  const tap = new MkvSubtitleTap()
  for (const chunk of chunks) {
    tap.feed(chunk.offset, chunk.data)
    if (tap.tracksComplete) break
  }
  const tracks = tap.tracks
    .filter((track) => track.type === 17 || track.codecId.startsWith('S_'))
    .map(subtitleFromMkv)
  tap.close()
  return tracks
}

function u16(data: Uint8Array, offset: number) {
  return (data[offset] << 8) | data[offset + 1]
}

function u32(data: Uint8Array, offset: number) {
  return (
    data[offset] * 0x1000000 +
    ((data[offset + 1] << 16) | (data[offset + 2] << 8) | data[offset + 3])
  )
}

function u64(data: Uint8Array, offset: number) {
  let value = 0n
  for (let i = 0; i < 8; i++) value = (value << 8n) | BigInt(data[offset + i])
  return value
}

function boxType(data: Uint8Array, offset: number) {
  return String.fromCharCode(...data.subarray(offset, offset + 4))
}

interface Mp4Box {
  type: string
  start: number
  content: number
  end: number
}

class Mp4Scanner {
  private headers = 0

  constructor(private reader: ProbeReader, private size: number) {}

  private async readAt(offset: number, length: number) {
    if (offset < 0 || offset >= this.size || length <= 0) return new Uint8Array(0)
    return this.reader.read(offset, Math.min(length, this.size - offset))
  }

  async box(offset: number, limit = this.size): Promise<Mp4Box | undefined> {
    if (offset < 0 || offset + 8 > limit || this.headers >= MAX_MP4_HEADERS) return undefined
    this.headers++
    const head = await this.readAt(offset, 16)
    if (head.length < 8) return undefined
    let boxSize = u32(head, 0)
    let headerSize = 8
    if (boxSize === 1) {
      if (head.length < 16) return undefined
      const large = u64(head, 8)
      if (large > BigInt(Number.MAX_SAFE_INTEGER)) return undefined
      boxSize = Number(large)
      headerSize = 16
    } else if (boxSize === 0) {
      boxSize = limit - offset
    }
    if (!Number.isSafeInteger(boxSize) || boxSize < headerSize) return undefined
    const end = offset + boxSize
    if (!Number.isSafeInteger(end) || end > limit) return undefined
    return { type: boxType(head, 4), start: offset, content: offset + headerSize, end }
  }

  async children(parent: Mp4Box) {
    const boxes: Mp4Box[] = []
    let offset = parent.content
    while (offset + 8 <= parent.end) {
      const next = await this.box(offset, parent.end)
      if (!next || next.end <= offset) break
      boxes.push(next)
      offset = next.end
    }
    return boxes
  }

  async child(parent: Mp4Box, type: string) {
    let offset = parent.content
    while (offset + 8 <= parent.end) {
      const next = await this.box(offset, parent.end)
      if (!next || next.end <= offset) return undefined
      if (next.type === type) return next
      offset = next.end
    }
    return undefined
  }

  async language(mdhd: Mp4Box) {
    const bytes = await this.readAt(mdhd.content, 34)
    if (bytes.length < 22) return undefined
    const offset = bytes[0] === 1 ? 32 : 20
    if (bytes.length < offset + 2) return undefined
    const value = u16(bytes, offset)
    if (value & 0x8000) return undefined
    const chars = [10, 5, 0].map((shift) => String.fromCharCode(((value >> shift) & 31) + 0x60)).join('')
    return /^[a-z]{3}$/.test(chars) && chars !== 'und' ? chars : undefined
  }

  async title(udta: Mp4Box) {
    const boxes = await this.children(udta)
    for (const box of boxes) {
      if (box.type !== '\u00a9nam' && box.type !== 'name') continue
      const bytes = await this.readAt(box.content, 256)
      let textBytes = bytes
      if (bytes.length >= 2) {
        const length = u16(bytes, 0)
        if (length > 0 && length <= bytes.length - 2) textBytes = bytes.subarray(2, 2 + length)
      }
      const text = new TextDecoder()
        .decode(textBytes)
        .replace(/\0/g, '')
        .trim()
      if (text) return text.slice(0, 120)
    }
    return undefined
  }

  async stsdEntries(stsd: Mp4Box) {
    const bytes = await this.readAt(stsd.content, 8)
    if (bytes.length < 8) return []
    let offset = stsd.content + 8
    const entries: string[] = []
    while (offset + 8 <= stsd.end && entries.length < 32) {
      const entry = await this.box(offset, stsd.end)
      if (!entry || entry.end <= offset) break
      entries.push(entry.type)
      offset = entry.end
    }
    return entries
  }

  async track(trak: Mp4Box, order: number): Promise<ProbedSubtitleTrack | undefined> {
    const mdia = await this.child(trak, 'mdia')
    if (!mdia) return undefined
    const hdlr = await this.child(mdia, 'hdlr')
    const mdhd = await this.child(mdia, 'mdhd')
    const minf = await this.child(mdia, 'minf')
    const stbl = minf ? await this.child(minf, 'stbl') : undefined
    const stsd = stbl ? await this.child(stbl, 'stsd') : undefined
    const handler = hdlr ? await this.readAt(hdlr.content + 8, 4) : new Uint8Array(0)
    const handlerType = handler.length === 4 ? String.fromCharCode(...handler) : ''
    const entries = stsd ? await this.stsdEntries(stsd) : []
    const isSubtitle = ['subt', 'sbtl', 'text', 'clcp', 'subp'].includes(handlerType)
    const subtitleEntry = entries.find((entry) => entry in MP4_FORMATS)
    if (!isSubtitle && !subtitleEntry) return undefined
    const entry = subtitleEntry ?? entries[0] ?? 'unknown'
    const known = MP4_FORMATS[entry]
    const format = known?.format ?? entry
    const language = mdhd ? await this.language(mdhd) : undefined
    const udta = await this.child(trak, 'udta')
    const title = udta ? await this.title(udta) : undefined
    const out: ProbedSubtitleTrack = {
      order,
      codecId: entry,
      format,
      label: title || language || `字幕 ${order + 1}`,
      pgs: false,
      supported: known?.supported ?? false,
    }
    if (language) out.language = language
    return out
  }

  async scan(): Promise<ProbedSubtitleTrack[]> {
    let offset = 0
    let moov: Mp4Box | undefined
    while (offset + 8 <= this.size) {
      const box = await this.box(offset)
      if (!box || box.end <= offset) break
      if (box.type === 'moov') {
        moov = box
        break
      }
      offset = box.end
    }
    if (!moov) return []
    const tracks: ProbedSubtitleTrack[] = []
    for (const child of await this.children(moov)) {
      if (child.type !== 'trak') continue
      const track = await this.track(child, tracks.length)
      if (track) tracks.push(track)
    }
    return tracks
  }
}

export async function scanMp4Subtitles(reader: ProbeReader, size: number): Promise<ProbedSubtitleTrack[]> {
  if (!(size > 0)) return []
  return new Mp4Scanner(reader, size).scan()
}

function noticeFor(error: unknown) {
  if (error instanceof RangeReadError) {
    if (error.reason === 'range') return '此视频不支持分段读取，无法扫描内嵌字幕'
    if (error.reason === 'budget') return '内嵌字幕信息过大，已跳过扫描'
    if (error.reason === 'signature') return '读取字幕信息时播放地址已失效'
  }
  return '读取内嵌字幕信息失败，已跳过扫描'
}

/**
 * Lightweight embedded subtitle scan. Uses its own bounded RangeReader and
 * never reads clusters or media samples. Failures become notices so normal
 * playback can continue.
 */
export async function probeSubtitles(
  url: string,
  ext: string,
  size: number | undefined,
  signal?: AbortSignal,
): Promise<SubtitleProbeResult> {
  const container = subtitleContainer(ext)
  if (!container) return { tracks: [] }
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
  const child = new AbortController()
  let timedOut = false
  const onAbort = () => child.abort()
  signal?.addEventListener('abort', onAbort, { once: true })
  const timer = setTimeout(() => {
    timedOut = true
    child.abort()
  }, PROBE_TIMEOUT)
  const reader = new VideoRangeReader(url, child.signal, undefined, 'thumbnail')
  const blocks = new Set<number>()
  let bytesRead = 0
  const guarded: ProbeReader = {
    read: async (offset, length) => {
      const lengthInFile = Math.min(length, Math.max(0, reader.size - offset))
      const firstBlock = Math.floor(offset / PROBE_BLOCK_BYTES)
      const lastBlock = Math.floor((offset + lengthInFile - 1) / PROBE_BLOCK_BYTES)
      let added = 0
      for (let block = firstBlock; block <= lastBlock; block++) {
        if (!blocks.has(block)) {
          blocks.add(block)
          added++
        }
      }
      if (blocks.size > PROBE_BLOCKS || bytesRead + lengthInFile > PROBE_BYTES) {
        throw new RangeReadError('budget')
      }
      bytesRead += lengthInFile
      const result = await reader.read(offset, length)
      return result
    },
  }
  try {
    const actualSize = await reader.open(size)
    let tracks: ProbedSubtitleTrack[] = []
    if (container === 'mkv') {
      const tap = new MkvSubtitleTap()
      try {
        let offset = 0
        while (offset < actualSize && bytesRead < PROBE_BYTES && !tap.tracksComplete) {
          const length = Math.min(1024 * 1024, actualSize - offset, PROBE_BYTES - bytesRead)
          if (length <= 0) break
          const bytes = await guarded.read(offset, length)
          tap.feed(offset, bytes)
          offset += bytes.length
        }
        tracks = tap.tracks
          .filter((track) => track.type === 17 || track.codecId.startsWith('S_'))
          .map(subtitleFromMkv)
      } finally {
        tap.close()
      }
    } else {
      tracks = await scanMp4Subtitles(guarded, actualSize)
    }
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
    return { tracks }
  } catch (error) {
    if (signal?.aborted) throw error
    if (timedOut) return { tracks: [], notice: '读取内嵌字幕信息超时，已跳过扫描' }
    return { tracks: [], notice: noticeFor(error) }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
    reader.close()
  }
}

export { PROBE_BYTES, PROBE_BLOCKS, PROBE_TIMEOUT }
