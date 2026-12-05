import { mount } from '@vue/test-utils'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/services/authCapture', () => ({
  getAuthContext: () => ({ authorization: 'Bearer fixture' }),
  onAuthContext: (listener: () => void) => { listener(); return () => undefined },
  waitForAuthContext: async () => ({ authorization: 'Bearer fixture', did: 'fixture', dt: '4', capturedAt: 1 }),
  clearAuthContext: () => undefined,
}))
vi.mock('@/services/pageAdapter', () => ({
  getCurrentDirectory: () => ({ id: '', name: '全部文件', path: [] }),
  getSelectedNames: () => [],
  getPageSelectionSnapshot: () => ({ mode: 'none', names: [] }),
  observePageState: () => () => undefined,
  requestNativeRefresh: () => true,
  resolveSelectedItems: async () => [],
}))

import App from '@/App.vue'
import type { VideoThumbnailControllerClient, VideoThumbnailIssue } from '@/services/videoThumbnailController'

function controllerFixture(persisted = true): {
  controller: VideoThumbnailControllerClient
  setEnabled: ReturnType<typeof vi.fn>
  emitIssue: (issue: VideoThumbnailIssue) => void
} {
  let enabled = false
  let issueListener: ((issue: VideoThumbnailIssue) => void) | undefined
  const setEnabled = vi.fn((value: boolean) => {
    enabled = value
    return { enabled, persisted }
  })
  return {
    controller: {
      get enabled() { return enabled },
      setEnabled,
      subscribe(listener) { listener(enabled); return () => undefined },
      subscribeIssues(listener) { issueListener = listener; return () => undefined },
    },
    setEnabled,
    emitIssue: issue => issueListener?.(issue),
  }
}

const global = { stubs: { CleanerPanel: true, FlattenPanel: true, BatchRenamePanel: true } }

describe('App video thumbnail toggle', () => {
  it('renders default off and immediately delegates the toggle', async () => {
    const fixture = controllerFixture()
    const wrapper = mount(App, { props: { thumbnailController: fixture.controller }, global })
    const button = wrapper.get('.gya-video-toggle')
    expect(button.text()).toContain('关')
    expect(button.attributes('aria-pressed')).toBe('false')

    await button.trigger('click')

    expect(fixture.setEnabled).toHaveBeenCalledWith(true)
    expect(button.text()).toContain('开')
    const openedNotice = wrapper.get('.gya-notice')
    expect(openedNotice.text()).toContain('视频缩略图已开启')
    expect(openedNotice.attributes('data-tone')).toBe('success')
    expect(openedNotice.attributes('role')).toBe('status')
    expect(openedNotice.get('.gya-notice__icon').text()).toBe('✓')

    await button.trigger('click')

    expect(fixture.setEnabled).toHaveBeenLastCalledWith(false)
    expect(button.text()).toContain('关')
    expect(wrapper.get('.gya-notice').text()).toContain('视频缩略图已关闭')
    expect(wrapper.get('.gya-notice').attributes('data-tone')).toBe('success')
    wrapper.unmount()
  })

  it('shows persistence failures as a warning instead of a success notice', async () => {
    const fixture = controllerFixture(false)
    const wrapper = mount(App, { props: { thumbnailController: fixture.controller }, global })

    await wrapper.get('.gya-video-toggle').trigger('click')

    const notice = wrapper.get('.gya-notice')
    expect(notice.text()).toContain('设置保存失败')
    expect(notice.attributes('data-tone')).toBe('warning')
    expect(notice.get('.gya-notice__icon').text()).toBe('!')
    wrapper.unmount()
  })

  it('replaces the current notice with an automatic-refresh warning', async () => {
    const fixture = controllerFixture()
    const wrapper = mount(App, { props: { thumbnailController: fixture.controller }, global })

    await wrapper.get('.gya-video-toggle').trigger('click')
    fixture.emitIssue('refresh-failed')
    await wrapper.vm.$nextTick()

    const notice = wrapper.get('.gya-notice')
    expect(notice.text()).toContain('请手动刷新文件列表')
    expect(notice.attributes('data-tone')).toBe('warning')
    wrapper.unmount()
  })
})
