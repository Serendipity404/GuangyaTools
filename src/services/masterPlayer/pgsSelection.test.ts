import { afterEach, describe, expect, it, vi } from 'vitest'
import type { VideoGuangyaApi } from '../videoGuangyaApi'
import { createEngine } from './engine'
import type { MkvSubtitleTap } from './mkvSubtitleTap'

const { prepareAv } = vi.hoisted(() => ({ prepareAv: vi.fn() }))
vi.mock('./av', () => ({ prepareAv }))

const file = { fileId: '1', fileName: 'movie.mkv' }
const candidate = { resource: { gcid: 'g' }, kind: 'mp4' }
const api = () =>
  ({
    getMasterCandidates: vi.fn().mockResolvedValue([candidate]),
    getPlaybackSourceForCandidate: vi
      .fn()
      .mockResolvedValue({ url: 'https://example.invalid/a.mkv', kind: 'mp4' }),
  }) as unknown as VideoGuangyaApi

const streams = [
  { id: 1, index: 0, codecparProxy: { codecType: 1, codecId: 0, width: 0, height: 0 } },
  { id: 2, index: 1, codecparProxy: { codecType: 0, codecId: 0, width: 0, height: 0 } },
  {
    id: 12,
    index: 2,
    metadata: { language: 'chi', title: '简体 PGS' },
    codecparProxy: { codecType: 3, codecId: 94214, width: 0, height: 0 },
  },
  {
    id: 13,
    index: 3,
    metadata: { language: 'eng' },
    codecparProxy: { codecType: 3, codecId: 94212, width: 0, height: 0 },
  },
  {
    id: 14,
    index: 4,
    metadata: { language: 'jpn' },
    codecparProxy: { codecType: 3, codecId: 94209, width: 0, height: 0 },
  },
]

function setup() {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  )
  Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
    configurable: true,
    value: vi.fn(() => ({
      createImageData: (width: number, height: number) => ({ data: new Uint8ClampedArray(width * height * 4) }),
      putImageData: vi.fn(),
    })),
  })
  const tap = {
    pgsTracks: [{ number: 2, type: 17, codecId: 'S_HDMV/PGS', label: '简体 PGS' }],
    packets: vi.fn(() => []),
    onPacket: undefined as ((track: number, packet: { time: number; data: Uint8Array }) => void) | undefined,
    onReset: undefined as (() => void) | undefined,
    close: vi.fn(),
  } as unknown as MkvSubtitleTap
  const player = {
    setVolume: vi.fn(),
    play: vi.fn().mockResolvedValue(undefined),
    pause: vi.fn().mockResolvedValue(undefined),
    seek: vi.fn().mockResolvedValue(undefined),
    resume: vi.fn().mockResolvedValue(undefined),
    isSuspended: () => false,
    getDuration: () => 100000n,
    currentTime: 0n,
    getStreams: () => streams,
    getStats: () => ({ videoFrameRenderCount: 1n, audioFrameRenderCount: 1n }),
    resize: vi.fn(),
    getSelectedAudioStreamId: () => 1,
    getSelectedSubtitleStreamId: () => 13,
    setSubtitleEnable: vi.fn(),
    setSubtitleDelay: vi.fn(),
    selectSubtitle: vi.fn().mockResolvedValue(undefined),
    selectAudio: vi.fn().mockResolvedValue(undefined),
    setPlaybackRate: vi.fn(),
    destroy: vi.fn(),
  }
  prepareAv.mockResolvedValue({ player, streams, subtitleTap: tap })
  const stage = document.createElement('div')
  const overlay = document.createElement('div')
  document.body.append(stage, overlay)
  const engine = createEngine(stage, api(), vi.fn(), { overlay: () => overlay })
  return { engine, player, tap, stage, overlay }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  prepareAv.mockReset()
  document.body.replaceChildren()
})

describe('Master engine PGS and subtitle selection', () => {
  it('keeps textual selection, rejects unsupported graphics with a notice, and attaches/cleans PGS independently', async () => {
    const { engine, player, tap, overlay } = setup()
    try {
      await engine.open(file)
      engine.choose(0, 'AVPlayer')
      await vi.waitFor(() => expect(engine.state.subtitles).toHaveLength(3))
      expect(engine.state.subtitles).toEqual([
        { id: 12, label: '简体 PGS', codecId: 94214, pgs: true, supported: true },
        { id: 13, label: 'eng', codecId: 94212, pgs: false, supported: true },
        { id: 14, label: 'jpn', codecId: 94209, pgs: false, supported: false },
      ])

      await vi.waitFor(() => expect(engine.state.subtitleId).toBe(12))
      expect(overlay.querySelector('canvas')).toBeTruthy()
      player.setSubtitleEnable.mockClear()
      await engine.track(false, 13)
      expect(player.selectSubtitle).not.toHaveBeenCalled()
      expect(player.setSubtitleEnable.mock.calls).toEqual([[true]])
      expect(player.seek).toHaveBeenCalled()
      expect(engine.state.subtitleId).toBe(13)

      // Switching to a textual track calls libmedia only for a different stream.
      await engine.track(false, 13)
      expect(player.selectSubtitle).not.toHaveBeenCalled()

      // Unsupported graphic subtitle gets a Chinese notice and leaves selection unchanged.
      await engine.track(false, 14)
      expect(engine.state.subtitleId).toBe(13)
      expect(engine.state.subtitleNotice).toContain('暂不支持')

      // PGS never calls libmedia selectSubtitle; it creates an overlay canvas.
      await engine.track(false, 12)
      expect(player.selectSubtitle).not.toHaveBeenCalled()
      expect(player.setSubtitleEnable).toHaveBeenLastCalledWith(false)
      expect(engine.state.subtitleId).toBe(12)
      expect(engine.state.subtitleNotice).toBe('')
      expect(overlay.querySelector('canvas.gya-pgs')).not.toBeNull()
      expect(tap.onPacket).toBeTypeOf('function')
      expect(tap.onReset).toBeTypeOf('function')

      await engine.track(false, -1)
      expect(overlay.querySelector('canvas')).toBeNull()
      expect(engine.state.subtitleId).toBe(-1)
      expect(tap.onPacket).toBeUndefined()
    } finally {
      engine.stop()
    }
    expect(tap.close).toHaveBeenCalled()
    expect(overlay.querySelector('canvas')).toBeNull()
  })
})
