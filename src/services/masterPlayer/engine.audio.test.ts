import { afterEach, describe, expect, it, vi } from 'vitest'
import type { VideoGuangyaApi } from '../videoGuangyaApi'
import { createEngine } from './engine'

const { prepareAv } = vi.hoisted(() => ({ prepareAv: vi.fn() }))
vi.mock('./av', () => ({ prepareAv }))

const file = { fileId: '1', fileName: 'A.mp4' }
const candidate = { resource: { gcid: 'g' }, kind: 'mp4' }

function api() {
  return {
    getMasterCandidates: vi.fn().mockResolvedValue([candidate]),
    getPlaybackSourceForCandidate: vi.fn().mockResolvedValue({ url: 'https://example.invalid/a.mp4', kind: 'mp4' }),
  } as unknown as VideoGuangyaApi
}

function avPlayer() {
  return {
    setVolume: vi.fn(),
    play: vi.fn().mockResolvedValue(undefined),
    pause: vi.fn().mockResolvedValue(undefined),
    seek: vi.fn().mockResolvedValue(undefined),
    resume: vi.fn().mockResolvedValue(undefined),
    isSuspended: () => false,
    getDuration: () => 10000n,
    currentTime: 0n,
    getStreams: () => [{ id: 1, index: 0, codecparProxy: { codecType: 1, codecId: 0, width: 0, height: 0 } }],
    getStats: () => ({ videoFrameRenderCount: 1n, audioFrameRenderCount: 1n }),
    resize: vi.fn(),
    getSelectedAudioStreamId: () => 1,
    getSelectedSubtitleStreamId: () => -1,
    setSubtitleEnable: vi.fn(),
    setSubtitleDelay: vi.fn(),
    setPlaybackRate: vi.fn(),
    destroy: vi.fn(),
  }
}

afterEach(() => {
  vi.restoreAllMocks()
  prepareAv.mockReset()
  document.body.replaceChildren()
})

describe('Master engine audio', () => {
  it('applies saved audio, separates mute from volume, and keeps autoplay fallback temporary', async () => {
    const host = document.createElement('div')
    document.body.append(host)
    const src = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'src')
    const tracks = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'textTracks')
    Object.defineProperty(HTMLMediaElement.prototype, 'src', {
      configurable: true,
      get: () => '',
      set: () => undefined,
    })
    Object.defineProperty(HTMLMediaElement.prototype, 'textTracks', {
      configurable: true,
      get: () => new EventTarget(),
    })
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined)
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => undefined)
    const onAudioChange = vi.fn()
    const engine = createEngine(host, api(), vi.fn(), {
      audio: { volume: 0.35, muted: true },
      onAudioChange,
    })
    await engine.open(file)
    const video = await vi.waitFor(() => {
      const element = host.querySelector('video')
      if (!element) throw Error('video not ready')
      return element
    })
    expect(video.volume).toBe(0.35)
    expect(video.muted).toBe(true)
    Object.defineProperty(video, 'videoWidth', { value: 320, configurable: true })
    video.dispatchEvent(new Event('loadeddata'))
    await vi.waitFor(() => expect(engine.state.active).toBe('浏览器'))

    engine.unmute()
    expect(video.muted).toBe(false)
    expect(video.volume).toBe(0.35)
    expect(onAudioChange).lastCalledWith({ version: 1, volume: 0.35, muted: false })

    engine.volume(0.6)
    expect(video.volume).toBe(0.6)
    engine.setMuted(true)
    expect(video.muted).toBe(true)
    expect(video.volume).toBe(0.6)
    expect(onAudioChange).lastCalledWith({ version: 1, volume: 0.6, muted: true })

    engine.setMuted(false)
    onAudioChange.mockClear()
    await engine.pause(true)
    play.mockRejectedValueOnce(Object.assign(new Error('autoplay'), { name: 'NotAllowedError' }))
    await engine.pause(false)
    expect(engine.state.mutedStart).toBe(true)
    expect(engine.state.muted).toBe(false)
    expect(video.muted).toBe(true)
    expect(onAudioChange).not.toHaveBeenCalled()

    engine.volume(0.25)
    expect(video.muted).toBe(false)
    expect(engine.state.mutedStart).toBe(false)
    expect(video.volume).toBe(0.25)
    engine.stop()
    if (src) Object.defineProperty(HTMLMediaElement.prototype, 'src', src)
    if (tracks) Object.defineProperty(HTMLMediaElement.prototype, 'textTracks', tracks)
  })

  it('keeps the audio preference when switching to another video', async () => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      },
    )
    const first = avPlayer()
    const second = avPlayer()
    prepareAv.mockResolvedValueOnce({ player: first, streams: [] })
    prepareAv.mockResolvedValueOnce({ player: second, streams: [] })
    const host = document.createElement('div')
    document.body.append(host)
    const engine = createEngine(host, api(), vi.fn(), { audio: { volume: 0.4, muted: false } })
    try {
      await engine.open(file)
      engine.choose(0, 'AVPlayer')
      await vi.waitFor(() => expect(first.setVolume).toHaveBeenCalledWith(0.4, true))
      engine.volume(0.55)
      engine.setMuted(true)
      await engine.open({ fileId: '2', fileName: 'B.mp4' })
      await vi.waitFor(() => expect(second.setVolume).toHaveBeenCalledWith(0, true))
      expect(engine.state.volume).toBe(0.55)
      expect(engine.state.muted).toBe(true)
    } finally {
      engine.stop()
      vi.unstubAllGlobals()
    }
  })

  it('backs off previews during slow progress and recovers after sustained playback', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
    const player = avPlayer()
    prepareAv.mockResolvedValue({ player, streams: [] })
    const engine = createEngine(document.createElement('div'), api(), vi.fn(), { kernel: 'AVPlayer' })
    async function advance(step: bigint, ticks: number) {
      for (let i = 0; i < ticks; i++) {
        player.currentTime += step
        await vi.advanceTimersByTimeAsync(250)
      }
    }
    try {
      await engine.open(file)
      await advance(50n, 7)
      expect(engine.state.buffering).toBe(true)
      await advance(250n, 10)
      expect(engine.state.buffering).toBe(false)
      await advance(0n, 5)
      expect(engine.state.buffering).toBe(true)
      await engine.pause(true)
      await advance(0n, 6)
      expect(engine.state.buffering).toBe(false)
    } finally {
      engine.stop()
      vi.useRealTimers()
      vi.unstubAllGlobals()
    }
  })

  it('applies volume and mute to AVPlayer without discarding the stored volume', async () => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      },
    )
    const player = avPlayer()
    prepareAv.mockResolvedValue({ player, streams: [] })
    const host = document.createElement('div')
    document.body.append(host)
    const onAudioChange = vi.fn()
    const engine = createEngine(host, api(), vi.fn(), {
      audio: { volume: 0.25, muted: true },
      onAudioChange,
    })
    try {
      await engine.open(file)
      engine.choose(0, 'AVPlayer')
      await vi.waitFor(() => expect(prepareAv).toHaveBeenCalledOnce())
      await vi.waitFor(() => expect(player.setVolume).toHaveBeenCalledWith(0, true))

      engine.setMuted(false)
      expect(player.setVolume).toHaveBeenLastCalledWith(0.25, true)
      engine.volume(0.8)
      expect(player.setVolume).toHaveBeenLastCalledWith(0.8, true)
      engine.setMuted(true)
      expect(player.setVolume).toHaveBeenLastCalledWith(0, true)
      expect(engine.state.volume).toBe(0.8)
      expect(onAudioChange).lastCalledWith({ version: 1, volume: 0.8, muted: true })
    } finally {
      engine.stop()
      vi.unstubAllGlobals()
    }
  })
})
