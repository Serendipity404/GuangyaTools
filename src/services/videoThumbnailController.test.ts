import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AuthContext, NetworkBridge } from './authCapture'
import type { VideoCoverLoader } from './videoCoverLoader'
import { __resetMonkeyStorage } from '@/test/monkeyStub'
import { VideoThumbnailController } from './videoThumbnailController'

function fixture(initialEnabled = false, snapshotRoute?: string) {
  const order: string[] = []
  let locationListener: (() => void) | undefined
  const stopLocation = vi.fn()
  const getCurrentFiles = vi.fn((scope?: { route?: string }) => scope?.route === snapshotRoute
    ? [{ fileId: 'snapshot', fileName: 'snapshot.mp4' }]
    : [])
  const loaders: VideoCoverLoader[] = []
  let authListener: ((context: AuthContext) => void) | undefined
  const auth = (sub: string) => ({ authorization: `x.${btoa(JSON.stringify({ sub }))}.x`, did: '', dt: '', capturedAt: 0 })
  const bridge: NetworkBridge = {
    getAuthContext: () => auth('123456'),
    onAuthContext: listener => { authListener = listener; return () => { authListener = undefined } },
    requestJson: vi.fn(), subscribe: vi.fn(() => () => undefined), waitUntilReady: vi.fn(), dispose: vi.fn(),
    getCurrentFiles,
  }
  const apis: Array<{ clearEphemeralUrls: ReturnType<typeof vi.fn> }> = []
  const virtualizers: Array<{ install: ReturnType<typeof vi.fn>, dispose: ReturnType<typeof vi.fn> }> = []
  const enhancers: Array<{ start: ReturnType<typeof vi.fn>, dispose: ReturnType<typeof vi.fn> }> = []
  const refresh = vi.fn<(signal?: AbortSignal) => boolean | Promise<boolean>>((_signal?: AbortSignal) => { order.push('refresh'); return true })
  const controller = new VideoThumbnailController({
    bridge,
    initialEnabled,
    targetWindow: window,
    refresh,
    observeLocation: (listener) => {
      locationListener = listener
      return stopLocation
    },
    apiFactory: () => {
      const api = {
        clearEphemeralUrls: vi.fn(),
        getPlaybackCandidates: vi.fn().mockResolvedValue([]),
        getPlaybackSourceForCandidate: vi.fn(),
      }
      apis.push(api)
      return api
    },
    schedulerFactory: () => ({
      run: <T>(_signal: AbortSignal | undefined, task: () => Promise<T>) => task(),
    }),
    virtualizerFactory: () => {
      const virtualizer = {
        install: vi.fn(() => { order.push('install'); return true }),
        resize: vi.fn(() => false),
        dispose: vi.fn(),
      }
      virtualizers.push(virtualizer)
      return virtualizer
    },
    enhancerFactory: (_, loader) => {
      loaders.push(loader)
      const enhancer = { start: vi.fn(() => order.push('start')), dispose: vi.fn() }
      enhancers.push(enhancer)
      return enhancer
    },
  })
  return {
    controller, order, refresh, getCurrentFiles, apis, virtualizers, enhancers, stopLocation,
    loaders, changeAccount: () => authListener?.(auth('987654')),
    emitLocation: () => locationListener?.(),
  }
}

describe('VideoThumbnailController lifecycle', () => {
  beforeEach(() => __resetMonkeyStorage())

  it('restarts visible work only when needed and restores the mode independently', () => {
    const { controller, enhancers, refresh } = fixture()
    expect(controller.mode).toBe('mixed')
    expect(controller.setMode('browser-first')).toBe(true)
    expect(enhancers).toHaveLength(0)
    controller.setEnabled(true)
    controller.setMode('ffmpeg-only')
    expect(refresh.mock.calls[0][0]?.aborted).toBe(true)
    expect(enhancers[0].dispose).toHaveBeenCalledOnce()
    controller.setMode('ffmpeg-only')
    expect(enhancers).toHaveLength(2)
    controller.setPlaybackActive(true)
    controller.setMode('ffmpeg-first')
    expect(enhancers).toHaveLength(2)
    controller.setPlaybackActive(false)
    expect(enhancers).toHaveLength(3)
    controller.dispose()
    const next = fixture()
    expect(next.controller.mode).toBe('ffmpeg-first')
    next.controller.dispose()
  })

  it('suspends thumbnail work for Master without changing the setting', () => {
    const { controller, enhancers, loaders, virtualizers, refresh } = fixture(true)
    for (const playing of [true, true, false, true, false]) {
      controller.setPlaybackActive(playing)
      expect(controller.enabled).toBe(true)
      expect(enhancers[0].dispose).not.toHaveBeenCalled()
      expect(virtualizers[0].dispose).not.toHaveBeenCalled()
      expect(loaders[0].paused).toBe(playing)
    }
    expect(loaders).toHaveLength(1)
    expect(refresh).toHaveBeenCalledOnce()
    controller.dispose()
  })

  it.each(['route', 'account', 'disable'])('discards retained rows on %s during playback', reason => {
    const original = location.href
    const f = fixture(true)
    try {
      f.controller.setPlaybackActive(true)
      if (reason === 'route') {
        history.replaceState(null, '', '#/home/all/123-folder')
        f.emitLocation()
      } else if (reason === 'account') f.changeAccount()
      else f.controller.setEnabled(false)
      expect(f.enhancers[0].dispose).toHaveBeenCalledOnce()
      expect(f.virtualizers[0].dispose).toHaveBeenCalledOnce()
      expect(f.loaders).toHaveLength(1)
      f.controller.setPlaybackActive(false)
      expect(f.loaders).toHaveLength(reason === 'disable' ? 1 : 2)
    } finally {
      f.controller.dispose()
      history.replaceState(null, '', original)
    }
  })

  it('creates no thumbnail service graph while default off', () => {
    const value = fixture(false)
    expect(value.controller.enabled).toBe(false)
    expect(value.apis).toHaveLength(0)
    expect(value.enhancers).toHaveLength(0)
    expect(value.refresh).not.toHaveBeenCalled()
    value.controller.dispose()
  })

  it.each(['#/trash', '#/trash?sort=time', '#/trash/'])('suspends thumbnails on %s without changing preferences', hash => {
    const originalUrl = window.location.href
    history.replaceState(null, '', hash)
    const value = fixture(true)
    try {
      expect(value.controller.enabled).toBe(true)
      expect(value.apis).toHaveLength(0)
      expect(value.order).toEqual([])
      history.replaceState(null, '', '#/home/all')
      value.emitLocation()
      expect(value.order).toEqual(['install', 'start', 'refresh'])
      history.replaceState(null, '', hash)
      value.emitLocation()
      expect(value.refresh.mock.calls[0]?.[0]?.aborted).toBe(true)
      expect(value.enhancers[0]!.dispose).toHaveBeenCalledOnce()
      expect(value.virtualizers[0]!.dispose).toHaveBeenCalledOnce()
      expect(value.controller.enabled).toBe(true)
      expect(value.refresh).toHaveBeenCalledOnce()
      expect(value.apis).toHaveLength(1)
    }
    finally {
      value.controller.dispose()
      history.replaceState(null, '', originalUrl)
    }
  })

  it('skips refresh only for a snapshot matching the current route', () => {
    const matching = fixture(false, window.location.href)
    matching.controller.setEnabled(true)
    expect(matching.getCurrentFiles).toHaveBeenCalledWith({
      route: window.location.href,
      directory: 'root',
    })
    expect(matching.refresh).not.toHaveBeenCalled()
    matching.controller.dispose()

    const stale = fixture(false, `${window.location.href}#stale`)
    stale.controller.setEnabled(true)
    expect(stale.refresh).toHaveBeenCalledOnce()
    stale.controller.dispose()
  })

  it('subscribes before one refresh and supports off-on-off-on with fresh services', () => {
    const value = fixture(false)
    value.controller.setEnabled(true)
    expect(value.order).toEqual(['install', 'start', 'refresh'])
    expect(value.refresh.mock.calls[0]?.[0]).toBeInstanceOf(AbortSignal)
    const firstSignal = value.refresh.mock.calls[0]?.[0]
    expect(firstSignal?.aborted).toBe(false)
    value.controller.setEnabled(false)
    expect(firstSignal?.aborted).toBe(true)
    expect(value.stopLocation).toHaveBeenCalledOnce()
    expect(value.enhancers[0]!.dispose).toHaveBeenCalledOnce()
    expect(value.virtualizers[0]!.dispose).toHaveBeenCalledOnce()
    expect(value.apis[0]!.clearEphemeralUrls).toHaveBeenCalledOnce()
    value.controller.setEnabled(true)
    expect(value.enhancers).toHaveLength(2)
    expect(value.refresh).toHaveBeenCalledTimes(2)
    value.controller.dispose()
  })

  it('restarts once for an actual observed href change and becomes terminal on pagehide', () => {
    const originalUrl = window.location.href
    const value = fixture(true)
    value.emitLocation()
    expect(value.enhancers).toHaveLength(1)
    history.pushState(null, '', '/#/home/video')
    value.emitLocation()
    value.emitLocation()
    expect(value.enhancers).toHaveLength(2)
    expect(value.enhancers[0]!.dispose).toHaveBeenCalledOnce()
    window.dispatchEvent(new Event('pagehide'))
    expect(value.enhancers[1]!.dispose).toHaveBeenCalledOnce()
    value.controller.setEnabled(true)
    expect(value.enhancers).toHaveLength(2)
    history.replaceState(null, '', originalUrl)
  })

  it('reports an automatic refresh failure with an actionable issue', async () => {
    const value = fixture(false)
    const issues = vi.fn()
    value.controller.subscribeIssues(issues)
    value.refresh.mockResolvedValue(false)

    value.controller.setEnabled(true)
    await Promise.resolve()

    expect(issues).toHaveBeenCalledOnce()
    expect(issues).toHaveBeenCalledWith('refresh-failed')
    value.controller.dispose()
  })

  it('replays an initial refresh failure to the first issue subscriber', async () => {
    const value = fixture(true)
    value.refresh.mockResolvedValue(false)
    value.controller.setEnabled(false)
    value.controller.setEnabled(true)
    await Promise.resolve()

    const issues = vi.fn()
    value.controller.subscribeIssues(issues)

    expect(issues).toHaveBeenCalledWith('refresh-failed')
    value.controller.dispose()
  })

  it('aborts a pending late refresh when the generation stops and calls it once per generation', () => {
    const signals: AbortSignal[] = []
    const value = fixture(false)
    value.refresh.mockImplementation((signal?: AbortSignal) => {
      if (signal) signals.push(signal)
      return new Promise<boolean>(() => undefined)
    })
    value.controller.setEnabled(true)
    expect(value.refresh).toHaveBeenCalledOnce()
    value.controller.setEnabled(false)
    expect(signals[0]?.aborted).toBe(true)
    value.controller.setEnabled(true)
    expect(value.refresh).toHaveBeenCalledTimes(2)
    expect(signals[1]?.aborted).toBe(false)
    value.controller.dispose()
    expect(signals[1]?.aborted).toBe(true)
  })
})
