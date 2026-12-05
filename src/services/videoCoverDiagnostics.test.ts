import { afterEach, describe, expect, it, vi } from 'vitest'
import { createCoverDiagnostics, VIDEO_COVER_DIAGNOSTICS_KEY } from './videoCoverDiagnostics'

afterEach(() => { sessionStorage.removeItem(VIDEO_COVER_DIAGNOSTICS_KEY); vi.restoreAllMocks() })

describe('thumbnail diagnostics', () => {
  it('defaults off and requires enabled before bypassing cache', () => {
    const log = vi.spyOn(console, 'debug').mockImplementation(() => {})
    sessionStorage.setItem(VIDEO_COVER_DIAGNOSTICS_KEY, '{"bypassCache":true}')
    const diagnostics = createCoverDiagnostics()
    diagnostics.trace('frame', { frames: 5 })
    expect(diagnostics.bypassCache).toBe(false)
    expect(log).not.toHaveBeenCalled()
  })
  it('reports only opt-in anonymous task metrics', () => {
    const log = vi.spyOn(console, 'debug').mockImplementation(() => {})
    sessionStorage.setItem(VIDEO_COVER_DIAGNOSTICS_KEY, '{"enabled":true,"bypassCache":true}')
    const diagnostics = createCoverDiagnostics()
    diagnostics.trace('frame', { frames: 5 })
    expect(diagnostics.bypassCache).toBe(true)
    expect(log).toHaveBeenCalledWith('[光鸭视频缩略图:诊断]', expect.objectContaining({
      task: expect.any(Number), stage: 'frame', frames: 5, ms: expect.any(Number),
    }))
  })
  it('ignores malformed or unavailable storage', () => {
    sessionStorage.setItem(VIDEO_COVER_DIAGNOSTICS_KEY, 'invalid')
    expect(createCoverDiagnostics().bypassCache).toBe(false)
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked') })
    expect(() => createCoverDiagnostics()).not.toThrow()
  })
})
