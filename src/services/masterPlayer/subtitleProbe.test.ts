import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseMkvSubtitleTracks, probeSubtitles, scanMp4Subtitles, subtitleContainer } from './subtitleProbe'

const enc = new TextEncoder()
function concat(...parts: Uint8Array[]) {
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0))
  let at = 0
  for (const p of parts) { out.set(p, at); at += p.length }
  return out
}
function idBytes(id: number) {
  let hex = id.toString(16)
  if (hex.length % 2) hex = `0${hex}`
  return new Uint8Array(hex.length / 2).map((_, i) => parseInt(hex.slice(i * 2, i * 2 + 2), 16))
}
function vint(value: number, width?: number) {
  const bytes = width ?? (value < 0x7f ? 1 : value < 0x3fff ? 2 : 4)
  const out = new Uint8Array(bytes)
  let n = BigInt(value)
  for (let i = bytes - 1; i >= 0; i--) { out[i] = Number(n & 0xffn); n >>= 8n }
  out[0] |= 1 << (8 - bytes)
  return out
}
function el(id: number, payload: Uint8Array) { return concat(idBytes(id), vint(payload.length), payload) }
function uint(value: number) {
  const out: number[] = []
  let n = value
  do { out.unshift(n & 0xff); n = Math.floor(n / 256) } while (n)
  return new Uint8Array(out)
}
function mkvTrack(number: number, type: number, codec: string, more: Uint8Array[] = []) {
  return el(0xae, concat(el(0xd7, uint(number)), el(0x83, uint(type)), el(0x86, enc.encode(codec)), ...more))
}
function mkvFixture(tracks: Uint8Array[]) {
  const ebml = el(0x1a45dfa3, new Uint8Array())
  const info = el(0x1549a966, new Uint8Array())
  const tracksEl = el(0x1654ae6b, concat(...tracks))
  const cluster = el(0x1f43b675, el(0xe7, uint(0)))
  return concat(ebml, el(0x18538067, concat(info, tracksEl, cluster)))
}

function box(type: string, payload: Uint8Array) {
  const out = new Uint8Array(8 + payload.length)
  const size = out.length
  out.set([(size >>> 24) & 255, (size >>> 16) & 255, (size >>> 8) & 255, size & 255], 0)
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i) & 255
  out.set(payload, 8)
  return out
}
function full(type: string, payload: Uint8Array) {
  return box(type, concat(new Uint8Array([0, 0, 0, 0]), payload))
}
function mp4Track(options: { handler: string; entry: string; language?: string; title?: string }) {
  const lang = options.language ?? 'eng'
  const code = (lang.charCodeAt(0) - 0x60) << 10 | (lang.charCodeAt(1) - 0x60) << 5 | (lang.charCodeAt(2) - 0x60)
  const mdhd = full('mdhd', concat(new Uint8Array(16), new Uint8Array([code >> 8, code & 255, 0, 0])))
  const hdlrBody = new Uint8Array(24)
  hdlrBody.set(enc.encode(options.handler), 8)
  const hdlr = full('hdlr', hdlrBody)
  const stsd = full('stsd', concat(new Uint8Array([0, 0, 0, 1]), box(options.entry, new Uint8Array(8))))
  const stbl = box('stbl', stsd)
  const minf = box('minf', stbl)
  const mdia = box('mdia', concat(mdhd, hdlr, minf))
  const titleBytes = options.title ? enc.encode(options.title) : new Uint8Array()
  const udta = options.title
    ? box('udta', box('\u00a9nam', concat(new Uint8Array([(titleBytes.length >> 8) & 255, titleBytes.length & 255]), titleBytes)))
    : new Uint8Array()
  return box('trak', concat(mdia, udta))
}

function fetchRange(bytes: Uint8Array, status = 206) {
  return vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.method === 'HEAD') return new Response(null, { status: 200, headers: { 'content-length': String(bytes.length) } })
    const range = String(new Headers(init?.headers).get('range') ?? 'bytes=0-0')
    const match = /^bytes=(\d+)-(\d+)$/.exec(range)!
    const start = Number(match[1])
    const end = Math.min(Number(match[2]), bytes.length - 1)
    if (status !== 206) {
      return new Response(bytes as unknown as BodyInit, { status, headers: { 'content-type': 'video/mp4' } })
    }
    const body = bytes.subarray(start, end + 1)
    return new Response(body as unknown as BodyInit, {
      status: 206,
      headers: { 'content-range': `bytes ${start}-${end}/${bytes.length}`, 'content-length': String(body.length) },
    })
  })
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('subtitleProbe', () => {
  it('recognizes subtitle containers', () => {
    expect(subtitleContainer('MKV')).toBe('mkv')
    expect(subtitleContainer('webm')).toBe('mkv')
    expect(subtitleContainer('mp4')).toBe('mp4')
    expect(subtitleContainer('mov')).toBe('mp4')
    expect(subtitleContainer('avi')).toBeUndefined()
  })

  it('scans MKV Tracks split across chunks including text, PGS, unsupported and flags', () => {
    const tracks = [
      {
        number: 1, track: mkvTrack(1, 1, 'V_MPEGH/ISO/HEVC'),
      },
      {
        number: 2, track: mkvTrack(2, 17, 'S_TEXT/ASS', [el(0x22b59c, enc.encode('chi')), el(0x536e, enc.encode('简体')), el(0x88, uint(1)), el(0x55aa, uint(1))]),
      },
      {
        number: 3, track: mkvTrack(3, 17, 'S_HDMV/PGS', [el(0x22b59c, enc.encode('jpn')), el(0x536e, enc.encode('日本語 PGS'))]),
      },
      { number: 4, track: mkvTrack(4, 17, 'S_VOBSUB') },
      { number: 5, track: mkvTrack(5, 17, 'S_TEXT/UTF8') },
      { number: 6, track: mkvTrack(6, 17, 'S_TEXT/WEBVTT') },
    ]
    const full = mkvFixture(tracks.map((t) => t.track))
    const chunks = [full.subarray(0, 17), full.subarray(17, 91), full.subarray(91)]
      .filter((c) => c.length)
      .reduce<{ offset: number; data: Uint8Array }[]>((all, data) => {
        const offset = all.reduce((s, c) => s + c.data.length, 0)
        return [...all, { offset, data }]
      }, [])
    expect(parseMkvSubtitleTracks(chunks)).toEqual([
      {
        order: 0,
        codecId: 'S_TEXT/ASS',
        format: 'ass',
        label: '简体',
        language: 'chi',
        default: true,
        forced: true,
        pgs: false,
        supported: true,
      },
      { order: 1, codecId: 'S_HDMV/PGS', format: 'pgs', label: '日本語 PGS', language: 'jpn', pgs: true, supported: true },
      { order: 2, codecId: 'S_VOBSUB', format: 'vobsub', label: '字幕 3', pgs: false, supported: false },
      { order: 3, codecId: 'S_TEXT/UTF8', format: 'srt', label: '字幕 4', pgs: false, supported: true },
      { order: 4, codecId: 'S_TEXT/WEBVTT', format: 'webvtt', label: '字幕 5', pgs: false, supported: true },
    ])
    expect(parseMkvSubtitleTracks([{ offset: 0, data: full.subarray(0, 20) }])).toEqual([])
  })

  it('scans MP4 moov after mdat and reads tx3g, wvtt, language, title and unsupported entries', async () => {
    const ftyp = box('ftyp', enc.encode('isom'))
    const mdat = box('mdat', new Uint8Array(20000))
    const moov = box(
      'moov',
      concat(
        mp4Track({ handler: 'vide', entry: 'avc1', language: 'eng' }),
        mp4Track({ handler: 'sbtl', entry: 'tx3g', language: 'chi', title: '中文', }),
        mp4Track({ handler: 'subt', entry: 'wvtt', language: 'jpn' }),
        mp4Track({ handler: 'subt', entry: 'mp4s', language: 'eng' }),
        mp4Track({ handler: 'soun', entry: 'mp4a', language: 'eng' }),
      ),
    )
    const file = concat(ftyp, mdat, moov)
    const requests: string[] = []
    const reader = {
      read: async (offset: number, length: number) => {
        requests.push(`${offset}:${length}`)
        return file.subarray(offset, offset + length)
      },
    }
    expect(await scanMp4Subtitles(reader, file.length)).toEqual([
      { order: 0, codecId: 'tx3g', format: 'mov_text', label: '中文', language: 'chi', pgs: false, supported: true },
      { order: 1, codecId: 'wvtt', format: 'webvtt', label: 'jpn', language: 'jpn', pgs: false, supported: true },
      { order: 2, codecId: 'mp4s', format: 'other', label: 'eng', language: 'eng', pgs: false, supported: false },
    ])
    expect(requests.length).toBeGreaterThan(0)
  })

  it('returns no tracks for truncated or corrupt MKV and invalid MP4', async () => {
    expect(parseMkvSubtitleTracks([{ offset: 0, data: new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0xff]) }])).toEqual([])
    const reader = { read: async () => new Uint8Array([0, 0, 0, 20, 0, 0, 0, 0]) }
    expect(await scanMp4Subtitles(reader, 100)).toEqual([])
    expect(await scanMp4Subtitles(reader, 0)).toEqual([])
  })

  it('probes MKV through Range with a small bounded reader', async () => {
    const full = mkvFixture([mkvTrack(1, 17, 'S_TEXT/UTF8', [el(0x536e, enc.encode('字幕'))])])
    const fetch = fetchRange(full)
    vi.stubGlobal('fetch', fetch)
    const result = await probeSubtitles('https://example.invalid/a.mkv', 'mkv', full.length)
    expect(result).toEqual({
      tracks: [{ order: 0, codecId: 'S_TEXT/UTF8', format: 'srt', label: '字幕', pgs: false, supported: true }],
    })
    expect(fetch).toHaveBeenCalled()
    expect(fetch.mock.calls.length).toBeLessThanOrEqual(2)
  })

  it('reports range failures and returns notices instead of blocking playback', async () => {
    const full = mkvFixture([mkvTrack(1, 17, 'S_TEXT/UTF8')])
    vi.stubGlobal('fetch', fetchRange(full, 200))
    expect(await probeSubtitles('https://example.invalid/a.mkv', 'mkv', full.length)).toEqual({
      tracks: [],
      notice: '此视频不支持分段读取，无法扫描内嵌字幕',
    })
  })

  it('aborts promptly for a cancelled scan and times out', async () => {
    const full = mkvFixture([mkvTrack(1, 17, 'S_TEXT/UTF8')])
    let hang = false
    vi.stubGlobal('fetch', vi.fn((_url: string, init?: RequestInit) => {
      if (hang) return new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError'))))
      return fetchRange(full)(_url, init)
    }))
    const ctrl = new AbortController()
    ctrl.abort()
    await expect(probeSubtitles('https://example.invalid/a.mkv', 'mkv', full.length, ctrl.signal)).rejects.toMatchObject({ name: 'AbortError' })
    vi.useFakeTimers()
    hang = true
    const pending = probeSubtitles('https://example.invalid/a.mkv', 'mkv', full.length)
    await vi.advanceTimersByTimeAsync(2100)
    await expect(pending).resolves.toEqual({ tracks: [], notice: '读取内嵌字幕信息超时，已跳过扫描' })
  })
})
