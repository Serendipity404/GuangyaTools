import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { VideoGuangyaApi } from '../videoGuangyaApi'
import { createEngine } from './engine'
import type { ProbedSubtitleTrack } from './subtitleProbe'

const { prepareAv, probeSubtitles } = vi.hoisted(() => ({ prepareAv: vi.fn(), probeSubtitles: vi.fn() }))
vi.mock('./av', () => ({ prepareAv }))
vi.mock('./subtitleProbe', () => ({
  subtitleContainer: (ext: string) =>
    ['mkv', 'webm'].includes(ext) ? 'mkv' : ['mp4', 'm4v', 'mov'].includes(ext) ? 'mp4' : undefined,
  probeSubtitles,
}))

const file = { fileId: '1', fileName: 'movie.mkv' }
const candidate = { resource: { gcid: 'g' }, kind: 'mp4', fileSize: 4096 }
function api() {
  return {
    getMasterCandidates: vi.fn().mockResolvedValue([candidate]),
    getPlaybackSourceForCandidate: vi
      .fn()
      .mockResolvedValue({ url: 'https://example.invalid/a.mkv', kind: 'mp4', fileSize: 4096 }),
  } as unknown as VideoGuangyaApi
}
const textTrack = (extra: Partial<ProbedSubtitleTrack> = {}): ProbedSubtitleTrack => ({
  order: 0,
  codecId: 'S_TEXT/ASS',
  format: 'ass',
  label: '简体 ASS',
  pgs: false,
  supported: true,
  ...extra,
})

function fakePlayer(streams: ReturnType<typeof defaultStreams>) {
  const log: string[] = []
  let selected = -1
  const player = {
    log,
    setVolume: vi.fn(),
    play: vi.fn(async () => { log.push('play') }),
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
    getSelectedSubtitleStreamId: () => selected,
    setSubtitleEnable: vi.fn((on: boolean) => { log.push(`enable:${on}`) }),
    setSubtitleDelay: vi.fn(),
    selectSubtitle: vi.fn(async (id: number) => { log.push(`select:${id}`); selected = id }),
    selectAudio: vi.fn().mockResolvedValue(undefined),
    setPlaybackRate: vi.fn(),
    destroy: vi.fn(),
  }
  return player
}

function defaultStreams() {
  return [
    { id: 1, index: 0, codecparProxy: { codecType: 1, codecId: 0, width: 0, height: 0 } },
    { id: 2, index: 1, metadata: { language: 'chi', title: '简体 ASS' }, codecparProxy: { codecType: 3, codecId: 94212, width: 0, height: 0 } },
    { id: 3, index: 2, metadata: { language: 'eng', title: 'English' }, codecparProxy: { codecType: 3, codecId: 94212, width: 0, height: 0 } },
  ]
}

function mockNativeVideo() {
  Object.defineProperty(HTMLMediaElement.prototype, 'src', {
    configurable: true,
    get: () => '',
    set: () => undefined,
  })
  Object.defineProperty(HTMLMediaElement.prototype, 'textTracks', {
    configurable: true,
    get: () => new EventTarget(),
  })
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined)
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => undefined)
}

function stubObservers() {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
}

beforeEach(stubObservers)

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  prepareAv.mockReset()
  probeSubtitles.mockReset()
  document.body.replaceChildren()
})

describe('Master engine embedded subtitle discovery and playback', () => {
  it('probes once and routes the automatic kernel to AVPlayer for supported embedded subtitles', async () => {
    prepareAv.mockResolvedValue({ player: fakePlayer(defaultStreams()), streams: defaultStreams(), subtitleTap: undefined })
    probeSubtitles.mockResolvedValue({ tracks: [textTrack()] })
    const host = document.createElement('div')
    document.body.append(host)
    const apiMock = api()
    const engine = createEngine(host, apiMock, vi.fn())
    try {
      await engine.open(file)
      await vi.waitFor(() => expect(engine.state.active).toBe('AVPlayer'))
      expect(apiMock.getPlaybackSourceForCandidate).toHaveBeenCalledTimes(1)
      expect(probeSubtitles).toHaveBeenCalledTimes(1)
      expect(engine.state.kernel).toBe('自动')
      await vi.waitFor(() => expect(engine.state.subtitleId).toBe(2))
      const player = (await prepareAv.mock.results[0].value).player
      expect(player.log.indexOf('play')).toBeLessThan(player.log.indexOf('enable:true'))
      expect(player.selectSubtitle).toHaveBeenCalledWith(2)
      expect(player.setSubtitleEnable).toHaveBeenLastCalledWith(true)
      expect(player.seek).toHaveBeenCalled()
      expect(engine.state.subtitleId).toBe(2)
    } finally {
      engine.stop()
    }
  })

  it('keeps a browser-kernel choice visible and switches to AVPlayer with the chosen track pending', async () => {
    mockNativeVideo()
    prepareAv.mockResolvedValue({ player: fakePlayer(defaultStreams()), streams: defaultStreams(), subtitleTap: undefined })
    probeSubtitles.mockResolvedValue({ tracks: [textTrack(), textTrack({ order: 1, label: 'English' })] })
    const host = document.createElement('div')
    document.body.append(host)
    const engine = createEngine(host, api(), vi.fn())
    try {
      engine.state.kernel = '浏览器'
      await engine.open(file)
      await vi.waitFor(() => expect(prepareAv).toHaveBeenCalledTimes(1))
      await vi.waitFor(() => expect(engine.state.active).toBe('AVPlayer'))
      const player = (await prepareAv.mock.results[0].value).player
      await vi.waitFor(() => expect(engine.state.subtitleId).toBe(2))
      expect(player.selectSubtitle).toHaveBeenCalledWith(2)
      expect(player.seek).toHaveBeenCalled()
      expect(engine.state.kernel).toBe('浏览器')
    } finally {
      engine.stop()
    }
  })

  it('renders captured MKV text subtitles without trusting libmedia startup timing', async () => {
    const packets = [{ time: 0, duration: 8, data: new TextEncoder().encode('0,0,Default,,0,0,0,,Sparse subtitle line') }]
    const tap = {
      tracks: [{ number: 4, type: 17, codecId: 'S_TEXT/ASS' }],
      get subtitleTracks() { return this.tracks },
      pgsTracks: [],
      packets: (number: number) => (number === 4 ? packets : []),
      close: vi.fn(),
    }
    const player = fakePlayer(defaultStreams())
    player.currentTime = 2000n
    prepareAv.mockResolvedValue({ player, streams: defaultStreams(), subtitleTap: tap })
    probeSubtitles.mockResolvedValue({ tracks: [textTrack()] })
    const host = document.createElement('div')
    document.body.append(host)
    const engine = createEngine(host, api(), vi.fn())
    try {
      await engine.open(file)
      await vi.waitFor(() => expect(engine.state.active).toBe('AVPlayer'))
      await engine.track(false, 2)
      expect(engine.state.subtitleId).toBe(2)
      expect(player.selectSubtitle).not.toHaveBeenCalled()
      expect(engine.state.embedded).toBe('Sparse subtitle line')
      await vi.waitFor(() => expect(engine.state.embedded).toBe('Sparse subtitle line'))
    } finally {
      engine.stop()
    }
  })

  it('skips unsupported graphics before text and restores a manual track after reopening the source', async () => {
    const streams = defaultStreams()
    streams.unshift({ ...streams[1], id: 8, codecparProxy: { ...streams[1].codecparProxy, codecId: 94209 } })
    prepareAv.mockImplementation(async () => ({ player: fakePlayer(streams), streams }))
    probeSubtitles.mockResolvedValue({ tracks: [textTrack()] })
    const engine = createEngine(document.createElement('div'), api(), vi.fn())
    try {
      await engine.open(file)
      await vi.waitFor(() => expect(engine.state.subtitleId).toBe(2))
      await engine.track(false, 3)
      engine.choose(0, 'AVPlayer')
      await vi.waitFor(() => expect(engine.state.subtitleId).toBe(3))
      await engine.track(false, -1)
      engine.choose(0, 'AVPlayer')
      await vi.waitFor(() => expect(engine.state.active).toBe('AVPlayer'))
      expect(engine.state.subtitleId).toBe(-1)
      await engine.open({ ...file, fileId: '2' })
      await vi.waitFor(() => expect(engine.state.subtitleId).toBe(2))
    } finally { engine.stop() }
  })

  it('selects late captions and respects explicit off across source changes', async () => {
    mockNativeVideo()
    const tracks = Object.assign(new EventTarget(), { length: 1, 0: { kind: 'captions', mode: 'disabled', label: 'EN' } })
    Object.defineProperty(HTMLMediaElement.prototype, 'textTracks', { configurable: true, get: () => tracks })
    probeSubtitles.mockResolvedValue({ tracks: [] })
    const engine = createEngine(document.createElement('div'), api(), vi.fn())
    try {
      await engine.open(file)
      await vi.waitFor(() => expect(probeSubtitles).toHaveBeenCalled())
      tracks.dispatchEvent(new Event('addtrack'))
      expect(tracks[0].mode).toBe('showing')
      await engine.track(false, -1)
      engine.choose(0)
      await vi.waitFor(() => expect(probeSubtitles).toHaveBeenCalledTimes(2))
      tracks.dispatchEvent(new Event('addtrack'))
      expect(tracks[0].mode).toBe('disabled')
    } finally { engine.stop() }
  })

  it('never starts AVPlayer or WASM for videos without embedded subtitle tracks', async () => {
    mockNativeVideo()
    probeSubtitles.mockResolvedValue({ tracks: [], notice: '读取内嵌字幕信息超时，已跳过扫描' })
    const host = document.createElement('div')
    document.body.append(host)
    const engine = createEngine(host, api(), vi.fn())
    try {
      await engine.open(file)
      const video = await vi.waitFor(() => {
        const el = host.querySelector('video')
        if (!el) throw Error('video not ready')
        return el
      })
      await vi.waitFor(() => expect(engine.state.scanNotice).toContain('超时'))
      Object.defineProperty(video, 'videoWidth', { value: 320, configurable: true })
      video.dispatchEvent(new Event('loadeddata'))
      await vi.waitFor(() => expect(engine.state.active).toBe('浏览器'))
      expect(prepareAv).not.toHaveBeenCalled()
      expect(engine.state.subtitles).toEqual([])
    } finally {
      engine.stop()
    }
  })

  it('ignores stale text-subtitle selections during rapid track switching', async () => {
    prepareAv.mockResolvedValue({ player: fakePlayer(defaultStreams()), streams: defaultStreams(), subtitleTap: undefined })
    probeSubtitles.mockResolvedValue({ tracks: [textTrack()] })
    const host = document.createElement('div')
    document.body.append(host)
    const engine = createEngine(host, api(), vi.fn())
    try {
      await engine.open(file)
      await vi.waitFor(() => expect(engine.state.active).toBe('AVPlayer'))
      const player = (await prepareAv.mock.results[0].value).player
      const first = engine.track(false, 2)
      const second = engine.track(false, 3)
      await Promise.all([first, second])
      expect(player.selectSubtitle).toHaveBeenCalledWith(2)
      expect(player.selectSubtitle).toHaveBeenCalledWith(3)
      expect(engine.state.subtitleId).toBe(3)
    } finally {
      engine.stop()
    }
  })

  it('avoids cross-thread packet copies for high bitrate MKV without changing kernel', async () => {
    const service = api()
    vi.mocked(service.getMasterCandidates).mockResolvedValue([{ ...candidate, kind: 'mp4', duration: 100, fileSize: 380_000_000 }] as Awaited<ReturnType<typeof service.getMasterCandidates>>)
    const engine = createEngine(document.createElement('div'), service, vi.fn(), { kernel: 'AVPlayer' })
    try {
      await engine.open(file)
      await vi.waitFor(() => expect(prepareAv.mock.calls[0]?.[7]?.preferInline).toBe(true))
    } finally { engine.stop() }
  })

  it('retries once on the main thread when MKV Worker startup fails', async () => {
    const streams = defaultStreams()
    const player = fakePlayer(streams)
    prepareAv
      .mockRejectedValueOnce(Object.assign(new Error('worker fail'), { workerStartup: true }))
      .mockResolvedValueOnce({ player, streams, subtitleTap: undefined })
    probeSubtitles.mockResolvedValue({ tracks: [textTrack()] })
    const host = document.createElement('div')
    document.body.append(host)
    const engine = createEngine(host, api(), vi.fn())
    try {
      await engine.open(file)
      await vi.waitFor(() => expect(engine.state.active).toBe('AVPlayer'))
      expect(prepareAv).toHaveBeenCalledTimes(2)
      expect(prepareAv.mock.calls[0][7]).toEqual({ forceMainThread: false, preferInline: false })
      expect(prepareAv.mock.calls[1][7]).toEqual({ forceMainThread: true, preferInline: false })
      expect(player.play).toHaveBeenCalledTimes(1)
      expect(host.querySelectorAll('div > div')).toHaveLength(1)
    } finally {
      engine.stop()
    }
  })

  it('does not retry more than once when the main-thread attempt also fails', async () => {
    mockNativeVideo()
    prepareAv
      .mockRejectedValueOnce(Object.assign(new Error('worker fail'), { workerStartup: true }))
      .mockRejectedValueOnce(new Error('main fail'))
    probeSubtitles.mockResolvedValue({ tracks: [textTrack()] })
    const host = document.createElement('div')
    document.body.append(host)
    const engine = createEngine(host, api(), vi.fn())
    try {
      await engine.open(file)
      await vi.waitFor(() => expect(host.querySelector('video')).toBeTruthy())
      expect(engine.state.scanNotice).toContain('浏览器')
      expect(prepareAv).toHaveBeenCalledTimes(2)
      expect(prepareAv.mock.calls[1][7]).toEqual({ forceMainThread: true, preferInline: false })
    } finally {
      engine.stop()
    }
  })

  it('does not route AVPlayer automatically for unsupported-only graphics subtitles', async () => {
    mockNativeVideo()
    probeSubtitles.mockResolvedValue({ tracks: [textTrack({ codecId: 'S_VOBSUB', format: 'vobsub', label: 'VobSub', supported: false })] })
    const host = document.createElement('div')
    document.body.append(host)
    const engine = createEngine(host, api(), vi.fn())
    try {
      await engine.open(file)
      const video = await vi.waitFor(() => {
        const el = host.querySelector('video')
        if (!el) throw Error('video not ready')
        return el
      })
      await vi.waitFor(() => expect(engine.state.subtitles).toHaveLength(1))
      expect(engine.state.subtitles[0]).toMatchObject({ label: 'VobSub', supported: false, needsAvPlayer: true })
      Object.defineProperty(video, 'videoWidth', { value: 320, configurable: true })
      video.dispatchEvent(new Event('loadeddata'))
      await vi.waitFor(() => expect(engine.state.active).toBe('浏览器'))
      expect(prepareAv).not.toHaveBeenCalled()
      await engine.track(false, -2)
      expect(engine.state.subtitleNotice).toContain('暂不支持')
    } finally {
      engine.stop()
    }
  })
})
