import { describe, expect, it, vi } from 'vitest'
import * as monkey from '../test/monkeyStub'
import {
  buildNativePlayerHash,
  buildPotPlayerProtocolUrl,
  copyPlaybackAddress,
  launchPotPlayer,
  navigateToNativePlayer,
  toVideoFileRecord,
} from './videoPlayback'

describe('video playback navigation', () => {
  it('builds the verified Guangya native-player route', () => {
    expect(buildNativePlayerHash('1943693769423818806')).toBe('#/video/2/1943693769423818806')
    expect(() => buildNativePlayerHash('  ')).toThrow('视频文件 ID 无效')

    const target = { hash: '' }
    navigateToNativePlayer('video/id', target)
    expect(target.hash).toBe('#/video/2/video%2Fid')
  })

  it('builds the PotPlayer protocol without damaging a signed query string', () => {
    const source = 'https://media.invalid/video%20name.mkv?auth_key=a-b_c&expires=123'
    expect(buildPotPlayerProtocolUrl(source)).toBe(`potplayer://${source}`)
    expect(() => buildPotPlayerProtocolUrl('javascript:alert(1)')).toThrow('HTTP(S)')
    expect(() => buildPotPlayerProtocolUrl('not a URL')).toThrow('播放地址无效')
  })

  it('passes the protocol URL to the injected external navigator', () => {
    const navigate = vi.fn()
    const protocolUrl = launchPotPlayer('https://media.invalid/video.mp4?token=fixture', navigate)
    expect(protocolUrl).toBe('potplayer://https://media.invalid/video.mp4?token=fixture')
    expect(navigate).toHaveBeenCalledWith(protocolUrl)
  })

  it('copies only validated HTTP(S) playback addresses', () => {
    const clipboard = vi.spyOn(monkey, 'GM_setClipboard')
    copyPlaybackAddress('https://media.invalid/video.mkv?token=fixture')
    expect(clipboard).toHaveBeenCalledWith('https://media.invalid/video.mkv?token=fixture', 'text')
    expect(() => copyPlaybackAddress('file:///secret')).toThrow('HTTP(S)')
  })

  it('maps a Guangya item to the minimal video API record', () => {
    expect(toVideoFileRecord({
      fileId: 'video', fileName: 'movie.mkv', fileSize: 1, parentId: '', parentName: '',
      depth: 0, dirType: 0, resType: 1, fileType: 2, ext: 'mkv', fullParentIds: '', ctime: 1, utime: 2,
    })).toEqual({ fileId: 'video', fileName: 'movie.mkv', ext: 'mkv', modifiedAt: '2' })
  })
})
