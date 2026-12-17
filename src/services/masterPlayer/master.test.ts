import { beforeEach, describe, expect, it, vi } from 'vitest'
import { __resetMonkeyStorage } from '../../test/monkeyStub'
import type { GuangyaItem } from '../../types'
import type { VideoGuangyaApi } from '../videoGuangyaApi'
import { decoderPath } from './av'
import { integrity } from './integrity'
import { createEngine } from './engine'
import { matchingSubtitles, playbackHistory, playlist } from './library'
import { caption, MAX_SUBTITLE, parseSubtitles } from './subtitles'
import { openMasterTab } from './tab'

const file = { fileId: '1', fileName: 'A.mp4' }
const item = (name: string, id = name) => ({ fileId: id, fileName: name, resType: 1 }) as GuangyaItem

describe('Master current directory and progress', () => {
  beforeEach(__resetMonkeyStorage)
  it('keeps page order and fills only missing videos', () => {
    const two = { fileId: '2', fileName: 'B.avi' }
    expect(
      playlist([two, file], file, [item('A.mp4', '1'), item('C.wmv'), item('C.ass')]).map((x) => x.fileId),
    ).toEqual(['2', '1', 'C.wmv'])
    expect(
      matchingSubtitles([item('a.en.srt'), item('A.ass'), item('ABC.vtt'), item('A.mp4')], file),
    ).toHaveLength(2)
  })
  it('isolates accounts, forgets completed videos and limits history', () => {
    const h = playbackHistory('a')
    h.save(file, 34, 100)
    expect(h.read(file)).toBe(34)
    expect(playbackHistory('b').read(file)).toBe(0)
    h.save(file, 98, 100)
    expect(h.read(file)).toBe(0)
    playbackHistory().save(file, 34, 100)
    expect(playbackHistory().read(file)).toBe(0)
    for (let i = 1; i <= 151; i++) h.save({ ...file, fileId: String(i) }, 10, 100)
    expect(h.read(file)).toBe(0)
  })
  it('uses strictly local verified module names', () => {
    for (const id of [4, 6, 18, 27, 69, 173, 86024, 86036])
      expect(integrity[decoderPath('decoder', id)]).toMatch(/^[\w+/]{43}=$/)
    expect(decoderPath('decoder', -1)).toBe('')
  })
  it('supports VTT, SRT and plain ASS text without rendering markup', () => {
    const cues = parseSubtitles(
      'WEBVTT\n\n00:01.000 --> 00:02.000 align:start\n<b>One</b>\n\n2\n00:00:02,000 --> 00:00:03,000\nTwo\r\n\r\nDialogue: 0,0:00:03.00,0:00:04.00,Default,,0,0,0,,{\\an8}Three,hello\\Nworld',
    )
    expect([0, 1, 2, 3, 4].map((t) => caption(cues, t))).toEqual(['', 'One', 'Two', 'Three,hello\nworld', ''])
    expect(() => parseSubtitles('x'.repeat(MAX_SUBTITLE + 1))).toThrow()
  })
  it('falls back on popup blocking and does not post credentials', () => {
    const close = vi.fn()
    vi.stubGlobal(
      'BroadcastChannel',
      class {
        close = close
      },
    )
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    try {
      expect(openMasterTab({ file, account: 'secret-account', directory: 'd' })).toBe(false)
      expect(String(open.mock.calls[0][0])).not.toContain('secret-account')
      expect(close).toHaveBeenCalledOnce()
    } finally {
      open.mockRestore()
      vi.unstubAllGlobals()
    }
  })
})

describe('Master driver recovery', () => {
  it('refreshes a failed URL only once and advances to a different rendition', async () => {
    const candidates = ['a', 'b'].map((gcid) => ({ resource: { gcid }, kind: 'mp4' }))
    const sign = vi.fn().mockRejectedValue({ code: 'URL' })
    const api = {
      getMasterCandidates: async () => candidates,
      getPlaybackSourceForCandidate: sign,
    } as unknown as VideoGuangyaApi
    const e = createEngine(document.createElement('div'), api, vi.fn())
    await e.open(file)
    await vi.waitFor(() => expect(e.state.error).toBeTruthy())
    expect(sign.mock.calls.filter((args) => args[3])).toHaveLength(1)
    expect(e.state.index).toBe(1)
    expect(sign.mock.calls.at(-1)?.[1].resource.gcid).toBe('b')
    e.stop()
  })
  it('does not sign stale selections after close', async () => {
    const sign = vi.fn()
    const api = {
      getMasterCandidates: async () => [{}],
      getPlaybackSourceForCandidate: sign,
    } as unknown as VideoGuangyaApi
    const e = createEngine(document.createElement('div'), api, vi.fn())
    const opening = e.open(file)
    e.stop()
    await opening
    expect(sign).not.toHaveBeenCalled()
  })
})
