import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { FileType, type GuangyaItem } from '@/types'
import type { NetworkBridge } from '@/services/authCapture'
import type { VideoFileRecord } from '@/types/guangya'

const page = vi.hoisted(() => {
  const state = {
    directory: { id: 'dir', name: '目录', path: [{ id: 'dir', name: '目录' }] } as { id: string; name: string; path: Array<{ id: string; name: string }> } | null,
    mode: 'none' as 'none' | 'partial' | 'all',
    names: [] as string[],
    selected: [] as GuangyaItem[],
    listener: undefined as (() => void) | undefined,
  }
  return { state, resolveSelectedItems: vi.fn(async () => state.selected) }
})

const video = vi.hoisted(() => ({
  getPlaybackSourceForCandidate: vi.fn(),
  getBestPlaybackSource: vi.fn(async (_file: unknown, _signal?: AbortSignal): Promise<{
    candidates?: Array<{ kind: string, resource: { gcid: string, height?: number } }>
    url: string, resource: { gcid: string, isOrigin?: boolean, height?: number, mediaName?: string }
  }> => ({
    url: 'https://media.invalid/original.mkv?token=fixture',
    resource: { gcid: 'original', isOrigin: true },
  })),
  clearEphemeralUrls: vi.fn(),
}))

const playback = vi.hoisted(() => ({
  navigateToNativePlayer: vi.fn(),
  launchPotPlayer: vi.fn(),
  copyPlaybackAddress: vi.fn(),
  toVideoFileRecord: vi.fn((item: GuangyaItem) => ({ fileId: item.fileId, fileName: item.fileName })),
}))

const settings = vi.hoisted(() => ({
  mode: 'native' as 'native' | 'potplayer',
  save: vi.fn((mode: 'native' | 'potplayer') => ({ settings: { version: 1, mode }, persisted: true })),
}))

let directFiles: VideoFileRecord[] = []
let directListener: ((files: VideoFileRecord[]) => void) | undefined
const stopDirectSubscription = vi.fn()
const subscribeDirect = vi.fn((listener: (files: VideoFileRecord[]) => void) => {
  directListener = listener
  listener(directFiles)
  return () => {
    directListener = undefined
    stopDirectSubscription()
  }
})
const networkBridge = { subscribe: subscribeDirect } as unknown as NetworkBridge

vi.mock('@/services/authCapture', () => ({
  getAuthContext: () => ({ authorization: 'Bearer fixture' }),
  onAuthContext: (listener: (context: object) => void) => {
    listener({ authorization: 'Bearer fixture' })
    return () => undefined
  },
}))

vi.mock('@/services/pageAdapter', () => ({
  getCurrentDirectory: () => page.state.directory,
  getPageSelectionSnapshot: () => ({ mode: page.state.mode, names: page.state.names }),
  observePageState: (listener: () => void) => {
    page.state.listener = listener
    return () => { page.state.listener = undefined }
  },
  requestNativeRefresh: () => true,
  resolveSelectedItems: page.resolveSelectedItems,
  currentDirectoryAsItem: () => ({}),
}))

vi.mock('@/services/guangyaApi', () => ({
  GuangyaApi: class {
    listAllChildren = async () => []
  },
}))

vi.mock('@/services/videoGuangyaApi', () => ({
  VideoGuangyaApi: class {
    getBestPlaybackSource = video.getBestPlaybackSource
    getPlaybackSourceForCandidate = video.getPlaybackSourceForCandidate
    clearEphemeralUrls = video.clearEphemeralUrls
  },
}))

vi.mock('@/services/videoPlayback', () => playback)
vi.mock('@/services/videoPlaybackSettings', async importOriginal => ({
  ...await importOriginal<typeof import('@/services/videoPlaybackSettings')>(),
  loadMasterKernel: () => '自动',
  saveMasterKernel: () => true,
  loadVideoPlaybackSettings: () => ({ version: 1, mode: settings.mode }),
  saveVideoPlaybackSettings: settings.save,
}))

import App from '@/App.vue'

const global = {
  stubs: {
    CloudAddPanel: true,
    CleanerPanel: true,
    FlattenPanel: true,
    BatchRenamePanel: true,
  },
}

function item(overrides: Partial<GuangyaItem> = {}): GuangyaItem {
  return {
    fileId: 'video-id', fileName: 'movie.mkv', fileSize: 1, parentId: 'dir', parentName: '目录',
    depth: 0, dirType: 0, resType: 1, fileType: FileType.VIDEO, ext: 'mkv', fullParentIds: 'dir',
    ctime: 1, utime: 2, ...overrides,
  }
}

async function mountWithSelection(selected: GuangyaItem[], names = selected.map(entry => entry.fileName)) {
  page.state.selected = selected
  page.state.names = names
  page.state.mode = selected.length ? 'partial' : 'none'
  const wrapper = mount(App, { global, props: { networkBridge } })
  await flushPromises()
  return wrapper
}

function directVideo(fileName = 'direct.mkv', fileId = 'direct-id'): VideoFileRecord {
  return { fileId, fileName, ext: fileName.split('.').pop() }
}

function appendListVideo(fileName = 'direct.mkv'): HTMLElement {
  const row = document.createElement('div')
  row.innerHTML = `
    <div data-ui="file-list-table" data-slot="selectionCell"><input type="checkbox"></div>
    <div data-ui="file-list-table" data-slot="titleCell">
      <span data-ui="file-icon"><span role="img" aria-label="playplayer"></span></span>
      <div data-slot="label"></div>
    </div>`
  row.setAttribute('data-ui', 'file-list-table')
  row.setAttribute('data-slot', 'row')
  row.setAttribute('role', 'listitem')
  row.querySelector<HTMLElement>('[data-slot="label"]')!.textContent = fileName
  document.body.append(row)
  return row.querySelector<HTMLElement>('[data-slot="label"]')!
}

beforeEach(() => {
  document.body.innerHTML = ''
  page.state.directory = { id: 'dir', name: '目录', path: [{ id: 'dir', name: '目录' }] }
  page.state.mode = 'none'
  page.state.names = []
  page.state.selected = []
  page.state.listener = undefined
  page.resolveSelectedItems.mockClear()
  video.getBestPlaybackSource.mockReset()
  video.getBestPlaybackSource.mockResolvedValue({
    url: 'https://media.invalid/original.mkv?token=fixture', resource: { gcid: 'original', isOrigin: true },
  })
  video.clearEphemeralUrls.mockClear()
  playback.navigateToNativePlayer.mockClear()
  playback.launchPotPlayer.mockClear()
  playback.copyPlaybackAddress.mockClear()
  playback.toVideoFileRecord.mockClear()
  settings.mode = 'native'
  directFiles = []
  directListener = undefined
  subscribeDirect.mockClear()
  stopDirectSubscription.mockClear()
  settings.save.mockClear()
  settings.save.mockImplementation(mode => ({ settings: { version: 1, mode }, persisted: true }))
})

describe('App video playback control', () => {
  it('requires exactly one selected video', async () => {
    const empty = await mountWithSelection([])
    expect(empty.get('[data-test="video-play-button"]').attributes('disabled')).toBeDefined()
    expect(empty.get('.gya-play-control').attributes('title')).toContain('请先勾选一个视频')
    empty.unmount()

    const nonVideo = await mountWithSelection([item({ fileType: FileType.DOCUMENT, fileName: 'note.txt' })])
    expect(nonVideo.get('[data-test="video-play-button"]').attributes('disabled')).toBeDefined()
    expect(nonVideo.get('.gya-play-control').attributes('title')).toContain('不是视频')
    nonVideo.unmount()

    const multiple = await mountWithSelection([item(), item({ fileId: 'two', fileName: 'two.mp4' })])
    expect(multiple.get('[data-test="video-play-button"]').attributes('disabled')).toBeDefined()
    expect(multiple.get('.gya-play-control').attributes('title')).toContain('一次只能播放一个')
    multiple.unmount()
  })

  it('opens Master from the existing selector and removes its dialog on close', async () => {
    const wrapper = await mountWithSelection([item()])
    await wrapper.get('[data-test="video-playback-mode"]').setValue('master')
    await wrapper.get('[data-test="video-play-button"]').trigger('click')
    await flushPromises()
    expect(document.querySelector('dialog.gya-master')).not.toBeNull()
    expect(playback.navigateToNativePlayer).not.toHaveBeenCalled()
    expect(playback.launchPotPlayer).not.toHaveBeenCalled()
    document.querySelector<HTMLButtonElement>('.gya-master header button:last-child')?.click()
    await flushPromises()
    expect(document.querySelector('dialog.gya-master')).toBeNull()
    wrapper.unmount()
  })

  it('opens the selected video through the verified Guangya native route', async () => {
    const selected = item()
    const wrapper = await mountWithSelection([selected])
    const button = wrapper.get('[data-test="video-play-button"]')
    expect(button.attributes('disabled')).toBeUndefined()
    expect(button.text()).toContain('光鸭原生')

    await button.trigger('click')

    expect(playback.navigateToNativePlayer).toHaveBeenCalledWith(selected.fileId)
    expect(video.getBestPlaybackSource).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('persists PotPlayer as default, launches the best available source, and exposes an explicit copy fallback', async () => {
    const selected = item()
    const wrapper = await mountWithSelection([selected])
    await wrapper.get('[data-test="video-playback-mode"]').setValue('potplayer')

    expect(settings.save).toHaveBeenCalledWith('potplayer')
    expect(wrapper.get('[data-test="video-play-button"]').text()).toContain('PotPlayer')

    await wrapper.get('[data-test="video-play-button"]').trigger('click')
    await flushPromises()

    expect(playback.toVideoFileRecord).toHaveBeenCalledWith(selected)
    expect(video.getBestPlaybackSource).toHaveBeenCalledOnce()
    expect(playback.launchPotPlayer).toHaveBeenCalledWith('https://media.invalid/original.mkv?token=fixture')
    expect(wrapper.get('[data-test="video-playback-mode"] option[value="potplayer"]').text()).toContain('最高可用画质')
    expect(wrapper.get('.gya-notice').text()).toContain('原画')
    expect(wrapper.get('.gya-notice').text()).toContain('如未唤起')

    await wrapper.get('.gya-notice__action').trigger('click')
    expect(playback.copyPlaybackAddress).toHaveBeenCalledWith('https://media.invalid/original.mkv?token=fixture')
    wrapper.unmount()
  })

  it('launches once and re-signs a different quality only on demand', async () => {
    settings.mode = 'potplayer'
    const candidates = [{ kind: 'mp4', resource: { gcid: 'a', height: 1080 } }, { kind: 'hls', resource: { gcid: 'b', height: 720 } }]
    video.getBestPlaybackSource.mockResolvedValueOnce({ ...candidates[0], candidates, url: 'https://media.invalid/first' })
    video.getPlaybackSourceForCandidate.mockResolvedValue({ ...candidates[1], url: 'https://media.invalid/second' })
    const wrapper = await mountWithSelection([item()])
    await wrapper.get('[data-test="video-play-button"]').trigger('click')
    await flushPromises()
    expect(playback.launchPotPlayer).toHaveBeenCalledTimes(1)
    const menu = wrapper.get('[data-test="video-playback-mode"]')
    await menu.setValue('1')
    await flushPromises()
    expect(video.getPlaybackSourceForCandidate).toHaveBeenCalledWith(expect.anything(), candidates[1], expect.any(AbortSignal), true)
    expect(playback.launchPotPlayer).toHaveBeenLastCalledWith('https://media.invalid/second')
    await menu.setValue('refresh')
    await flushPromises()
    expect(video.getPlaybackSourceForCandidate).toHaveBeenCalledTimes(2)
    expect(playback.launchPotPlayer).toHaveBeenCalledTimes(3)
    page.state.directory = { id: 'next', name: 'next', path: [] }
    page.state.listener?.()
    await flushPromises()
    expect(menu.find('option[value="refresh"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('reports the actual rendition and never labels a transcode as original', async () => {
    settings.mode = 'potplayer'
    video.getBestPlaybackSource.mockResolvedValueOnce({
      url: 'https://media.invalid/720p.m3u8', resource: { gcid: 'transcode', isOrigin: false, height: 720 },
    })
    const wrapper = await mountWithSelection([item()])

    await wrapper.get('[data-test="video-play-button"]').trigger('click')
    await flushPromises()

    expect(playback.launchPotPlayer).toHaveBeenCalledWith('https://media.invalid/720p.m3u8')
    expect(wrapper.get('.gya-notice').text()).toContain('720P')
    expect(wrapper.get('.gya-notice').text()).not.toContain('原画')
    wrapper.unmount()
  })

  it('reports best quality address failures without claiming the source is original', async () => {
    settings.mode = 'potplayer'
    video.getBestPlaybackSource.mockRejectedValueOnce(new Error('签名失败'))
    const wrapper = await mountWithSelection([item()])

    await wrapper.get('[data-test="video-play-button"]').trigger('click')
    await flushPromises()

    expect(wrapper.get('.gya-notice').text()).toContain('获取最高可用画质播放地址失败：签名失败')
    expect(playback.launchPotPlayer).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('plays a directly clicked list video without requiring checkbox selection', async () => {
    directFiles = [directVideo()]
    const wrapper = await mountWithSelection([])
    const label = appendListVideo()
    const event = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 })

    label.dispatchEvent(event)
    await flushPromises()

    expect(event.defaultPrevented).toBe(true)
    expect(playback.navigateToNativePlayer).toHaveBeenCalledWith('direct-id')
    expect(page.resolveSelectedItems).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('uses the PotPlayer default for a directly clicked grid/list video and lets the latest click win', async () => {
    settings.mode = 'potplayer'
    directFiles = [directVideo('first.mkv', 'first'), directVideo('second.mkv', 'second')]
    const signals = new Map<string, AbortSignal>()
    const resolvers = new Map<string, (source: { url: string, resource: { gcid: string, isOrigin: boolean } }) => void>()
    video.getBestPlaybackSource.mockImplementation((value: unknown, signal?: AbortSignal) => new Promise((resolve, reject) => {
      const file = value as VideoFileRecord
      signals.set(file.fileId, signal!)
      resolvers.set(file.fileId, resolve)
      signal?.addEventListener('abort', () => reject(new DOMException('cancelled', 'AbortError')), { once: true })
    }))
    const wrapper = await mountWithSelection([])
    const first = appendListVideo('first.mkv')
    first.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }))
    await flushPromises()
    const second = appendListVideo('second.mkv')
    second.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }))
    await flushPromises()

    expect(signals.get('first')?.aborted).toBe(true)
    resolvers.get('second')?.({ url: 'https://media.invalid/second.mkv?token=fixture', resource: { gcid: 'second', isOrigin: true } })
    await flushPromises()

    expect(playback.launchPotPlayer).toHaveBeenCalledTimes(1)
    expect(playback.launchPotPlayer).toHaveBeenCalledWith('https://media.invalid/second.mkv?token=fixture')
    wrapper.unmount()
  })

  it('removes direct-click listeners and bridge subscriptions on unmount', async () => {
    directFiles = [directVideo()]
    const wrapper = await mountWithSelection([])
    const label = appendListVideo()
    wrapper.unmount()

    label.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }))
    await flushPromises()

    expect(stopDirectSubscription).toHaveBeenCalledOnce()
    expect(playback.navigateToNativePlayer).not.toHaveBeenCalled()
  })

  it('cancels an in-flight best quality lookup when the directory changes', async () => {
    video.getBestPlaybackSource.mockImplementationOnce((_file, signal?: AbortSignal) => new Promise((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(new DOMException('cancelled', 'AbortError')), { once: true })
    }))
    settings.mode = 'potplayer'
    const wrapper = await mountWithSelection([item()])

    void wrapper.get('[data-test="video-play-button"]').trigger('click')
    await flushPromises()
    page.state.directory = { id: 'other', name: '其他', path: [{ id: 'other', name: '其他' }] }
    page.state.mode = 'none'
    page.state.names = []
    page.state.listener?.()
    await flushPromises()

    expect(playback.launchPotPlayer).not.toHaveBeenCalled()
    expect(video.clearEphemeralUrls).toHaveBeenCalled()
    wrapper.unmount()
  })
})
