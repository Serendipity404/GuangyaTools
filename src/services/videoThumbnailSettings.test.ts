import { beforeEach, describe, expect, it, vi } from 'vitest'
import * as monkey from '../test/monkeyStub'
import { __resetMonkeyStorage, GM_getValue, GM_setValue } from '../test/monkeyStub'
import {
  VIDEO_THUMBNAIL_SETTINGS_KEY,
  loadVideoThumbnailSettings,
  saveVideoThumbnailSettings,
} from './videoThumbnailSettings'

describe('video thumbnail settings', () => {
  beforeEach(() => __resetMonkeyStorage())

  it('defaults off when missing', () => {
    expect(loadVideoThumbnailSettings()).toEqual({ version: 1, enabled: false })
  })

  it('persists explicit changes', () => {
    saveVideoThumbnailSettings(true)
    expect(loadVideoThumbnailSettings().enabled).toBe(true)
  })

  it('propagates persistence failures to the controller', () => {
    vi.spyOn(monkey, 'GM_setValue').mockImplementationOnce(() => { throw new Error('quota') })
    expect(() => saveVideoThumbnailSettings(true)).toThrow('quota')
  })

  it('fails closed and deletes malformed or unknown versions', () => {
    GM_setValue(VIDEO_THUMBNAIL_SETTINGS_KEY, { version: 9, enabled: true })
    expect(loadVideoThumbnailSettings().enabled).toBe(false)
    expect(GM_getValue(VIDEO_THUMBNAIL_SETTINGS_KEY, undefined)).toBeUndefined()
  })
})
