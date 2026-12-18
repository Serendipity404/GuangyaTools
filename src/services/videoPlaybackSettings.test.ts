import { beforeEach, describe, expect, it, vi } from 'vitest'
import * as monkey from '../test/monkeyStub'
import { __resetMonkeyStorage, GM_getValue, GM_setValue } from '../test/monkeyStub'
import {
  VIDEO_PLAYBACK_SETTINGS_KEY,
  loadMasterKernel, saveMasterKernel, loadPreviewMode, savePreviewMode,
  loadVideoPlaybackSettings,
  saveVideoPlaybackSettings,
} from './videoPlaybackSettings'

describe('video playback settings', () => {
  beforeEach(() => {
    __resetMonkeyStorage()
    vi.restoreAllMocks()
  })

  it('defaults to inline Master and preserves explicit choices', () => {
    expect(loadVideoPlaybackSettings()).toEqual({ version: 1, mode: 'master' })
    for (const mode of ['native', 'master-tab', 'master'] as const) {
      saveVideoPlaybackSettings(mode)
      expect(loadVideoPlaybackSettings().mode).toBe(mode)
    }
  })

  it('persists the manual kernel independently of the player', () => {
    saveVideoPlaybackSettings('master-tab')
    GM_setValue('guangya-tools.master-kernel', 'unknown')
    expect(loadMasterKernel()).toBe('自动')
    for (const kernel of ['AVPlayer', '浏览器', '自动'] as const) {
      expect(saveMasterKernel(kernel)).toBe(true)
      expect(loadMasterKernel()).toBe(kernel)
    }
    expect(loadVideoPlaybackSettings().mode).toBe('master-tab')
    vi.spyOn(monkey, 'GM_setValue').mockImplementationOnce(() => { throw Error() })
    expect(saveMasterKernel('AVPlayer')).toBe(false)
  })

  it('defaults invalid preview preferences to smart and persists each mode independently', () => {
    GM_setValue('guangya-tools.timeline-preview', 'other')
    expect(loadPreviewMode()).toBe('smart')
    for (const mode of ['fast', 'save', 'smart'] as const) {
      expect(savePreviewMode(mode)).toBe(true)
      expect(loadPreviewMode()).toBe(mode)
    }
    expect(loadMasterKernel()).toBe('自动')
    vi.spyOn(monkey, 'GM_setValue').mockImplementationOnce(() => { throw Error() })
    expect(savePreviewMode('fast')).toBe(false)
  })

  it('persists a selected default player', () => {
    expect(saveVideoPlaybackSettings('potplayer').persisted).toBe(true)
    expect(loadVideoPlaybackSettings()).toEqual({ version: 1, mode: 'potplayer' })
  })

  it('fails closed and deletes malformed settings', () => {
    GM_setValue(VIDEO_PLAYBACK_SETTINGS_KEY, { version: 1, mode: 'unknown' })
    expect(loadVideoPlaybackSettings().mode).toBe('master')
    expect(GM_getValue(VIDEO_PLAYBACK_SETTINGS_KEY, undefined)).toBeUndefined()
  })

  it('keeps the in-memory selection when persistence fails', () => {
    vi.spyOn(monkey, 'GM_setValue').mockImplementationOnce(() => { throw new Error('quota') })
    expect(saveVideoPlaybackSettings('potplayer')).toEqual({
      settings: { version: 1, mode: 'potplayer' },
      persisted: false,
    })
  })
})
