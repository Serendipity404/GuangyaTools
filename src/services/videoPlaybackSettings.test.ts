import { beforeEach, describe, expect, it, vi } from 'vitest'
import * as monkey from '../test/monkeyStub'
import { __resetMonkeyStorage, GM_getValue, GM_setValue } from '../test/monkeyStub'
import {
  VIDEO_PLAYBACK_SETTINGS_KEY,
  loadVideoPlaybackSettings,
  saveVideoPlaybackSettings,
} from './videoPlaybackSettings'

describe('video playback settings', () => {
  beforeEach(() => {
    __resetMonkeyStorage()
    vi.restoreAllMocks()
  })

  it('defaults to the Guangya native player', () => {
    expect(loadVideoPlaybackSettings()).toEqual({ version: 1, mode: 'native' })
  })

  it('persists a selected default player', () => {
    expect(saveVideoPlaybackSettings('potplayer').persisted).toBe(true)
    expect(loadVideoPlaybackSettings()).toEqual({ version: 1, mode: 'potplayer' })
  })

  it('fails closed and deletes malformed settings', () => {
    GM_setValue(VIDEO_PLAYBACK_SETTINGS_KEY, { version: 1, mode: 'unknown' })
    expect(loadVideoPlaybackSettings().mode).toBe('native')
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
