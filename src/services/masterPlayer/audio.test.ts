import { beforeEach, describe, expect, it, vi } from 'vitest'
import * as monkey from '../../test/monkeyStub'
import { __resetMonkeyStorage, GM_getValue, GM_setValue } from '../../test/monkeyStub'
import {
  DEFAULT_MASTER_AUDIO_SETTINGS,
  MASTER_AUDIO_KEY,
  loadMasterAudio,
  saveMasterAudio,
} from './audio'

describe('Master audio preferences', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    saveMasterAudio(DEFAULT_MASTER_AUDIO_SETTINGS)
    __resetMonkeyStorage()
  })

  it('defaults to 75% volume and preserves explicit volume and mute choices', () => {
    expect(loadMasterAudio()).toEqual({ version: 1, volume: 0.75, muted: false })
    expect(saveMasterAudio({ volume: 0.4, muted: true })).toEqual({
      version: 1,
      volume: 0.4,
      muted: true,
    })
    expect(loadMasterAudio()).toEqual({ version: 1, volume: 0.4, muted: true })
  })

  it.each([
    ['null', null],
    ['wrong version', { version: 2, volume: 0.5, muted: false }],
    ['out of range', { version: 1, volume: 1.5, muted: false }],
    ['negative', { version: 1, volume: -0.1, muted: false }],
    ['not finite', { version: 1, volume: Number.NaN, muted: false }],
    ['non-boolean mute', { version: 1, volume: 0.5, muted: 'yes' }],
  ])('deletes malformed %s data and restores defaults', (_, stored) => {
    GM_setValue(MASTER_AUDIO_KEY, stored)
    expect(loadMasterAudio()).toEqual(DEFAULT_MASTER_AUDIO_SETTINGS)
    expect(GM_getValue(MASTER_AUDIO_KEY, undefined)).toBeUndefined()
  })

  it('falls back to memory when storage fails', () => {
    saveMasterAudio({ volume: 0.3, muted: true })
    vi.spyOn(monkey, 'GM_setValue').mockImplementationOnce(() => {
      throw new Error('quota')
    })
    expect(saveMasterAudio({ volume: 0.2, muted: false })).toEqual({
      version: 1,
      volume: 0.2,
      muted: false,
    })
    vi.spyOn(monkey, 'GM_getValue').mockImplementationOnce(() => {
      throw new Error('denied')
    })
    expect(loadMasterAudio()).toEqual({ version: 1, volume: 0.2, muted: false })
  })
})
