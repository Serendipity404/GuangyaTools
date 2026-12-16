import { flushPromises, mount } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const auth = vi.hoisted(() => {
  const makeContext = (sub: string) => ({
    authorization: `Bearer e30.${Buffer.from(JSON.stringify({ sub })).toString('base64url')}.sig`,
    did: 'did', dt: '4', capturedAt: 1,
  });
  const state = {
    context: makeContext('account-a'),
    listener: undefined as undefined | ((context: ReturnType<typeof makeContext>) => void),
  };
  return { state, makeContext };
});

const page = vi.hoisted(() => {
  const state = {
    directory: { id: 'current', name: '当前目录', path: [{ id: 'current', name: '当前目录' }] },
    listener: undefined as undefined | (() => void),
  };
  return { state, refresh: vi.fn(async (_options: { signal: AbortSignal }) => true) };
});

vi.mock('@/services/authCapture', () => ({
  getAuthContext: () => auth.state.context,
  onAuthContext: (listener: typeof auth.state.listener) => {
    auth.state.listener = listener;
    listener?.(auth.state.context);
    return () => { auth.state.listener = undefined; };
  },
  waitForAuthContext: async () => auth.state.context,
  clearAuthContext: () => undefined,
}));

vi.mock('@/services/pageAdapter', () => ({
  getCurrentDirectory: () => page.state.directory,
  getSelectedNames: () => [],
  getPageSelectionSnapshot: () => ({ mode: 'none', names: [] }),
  observePageState: (listener: () => void) => { page.state.listener = listener; return () => { page.state.listener = undefined; }; },
  requestNativeRefresh: () => true,
  waitAndRequestNativeRefresh: page.refresh,
  resolveSelectedItems: async () => [],
  currentDirectoryAsItem: () => ({}),
}));

vi.mock('@/services/guangyaApi', () => ({
  GuangyaApi: class {
    listAllChildren = async () => [];
  },
}));

import App from '@/App.vue';

const CloudAddPanelStub = {
  name: 'CloudAddPanel',
  emits: ['close', 'viewTasks', 'finished'],
  template: `<div data-test="cloud-panel-stub">
    <button data-test="close-success" @click="$emit('finished', [{ id: 'current' }])">完成并关闭</button>
    <button data-test="elsewhere" @click="$emit('finished', [{ id: 'other', path: '资料' }])">其他目录</button>
    <button data-test="view-tasks" @click="$emit('viewTasks')">查看任务</button>
  </div>`,
};
const global = {
  stubs: {
    CloudAddPanel: CloudAddPanelStub,
    CleanerPanel: true,
    FlattenPanel: true,
    BatchRenamePanel: true,
  },
};

beforeEach(() => {
  page.refresh.mockClear();
  auth.state.context = auth.makeContext('account-a');
  auth.state.listener = undefined;
  page.state.directory = { id: 'current', name: '当前目录', path: [{ id: 'current', name: '当前目录' }] };
  page.state.listener = undefined;
  history.replaceState(null, '', '/#/home/all/current-当前目录');
});

describe('App cloud add entry', () => {
  it('opens more tools and restores focus on Escape', async () => {
    const wrapper = mount(App, { global, attachTo: document.body });
    const trigger = wrapper.get('.gya-more');
    expect(wrapper.get('.gya-options').isVisible()).toBe(false);
    await trigger.trigger('click');
    expect(trigger.attributes('aria-expanded')).toBe('true');
    const cleaner = wrapper.get('.gya-options button');
    (cleaner.element as HTMLButtonElement).focus();
    await cleaner.trigger('keydown', { key: 'Escape' });
    expect(document.activeElement).toBe(trigger.element);
    expect(wrapper.get('.gya-options').isVisible()).toBe(false);
    await trigger.trigger('keydown', { key: 'ArrowDown' });
    await flushPromises();
    expect(wrapper.get('.gya-tools').element.contains(document.activeElement)).toBe(true);
    document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    await flushPromises();
    expect(trigger.attributes('aria-expanded')).toBe('false');
    wrapper.unmount();
  });

  it('closes after success while staying in the current directory', async () => {
    const wrapper = mount(App, { global });
    const button = wrapper.get('[data-test="cloud-add-button"]');
    expect(button.text()).toBe('快捷云添');
    expect(button.attributes('disabled')).toBeUndefined();
    const originalHash = location.hash;

    await button.trigger('click');
    expect(wrapper.find('[data-test="cloud-panel-stub"]').exists()).toBe(true);
    await wrapper.get('[data-test="close-success"]').trigger('click');

    expect(wrapper.find('[data-test="cloud-panel-stub"]').exists()).toBe(false);
    expect(location.hash).toBe(originalHash);
    expect(page.refresh).toHaveBeenCalledTimes(1);
  });

  it('reports other destinations without refreshing this directory', async () => {
    const wrapper = mount(App, { global });
    await wrapper.get('[data-test="cloud-add-button"]').trigger('click');
    await wrapper.get('[data-test="elsewhere"]').trigger('click');
    expect(wrapper.text()).toContain('资料');
    expect(page.refresh).not.toHaveBeenCalled();
  });

  it.each(['directory', 'account', 'unmount'])('cancels a pending refresh on %s change', async (change) => {
    page.refresh.mockImplementationOnce(({ signal }) => new Promise(resolve => {
      signal.addEventListener('abort', () => resolve(false));
    }));
    const wrapper = mount(App, { global });
    await wrapper.get('[data-test="cloud-add-button"]').trigger('click');
    await wrapper.get('[data-test="close-success"]').trigger('click');
    if (change === 'directory') {
      page.state.directory = { ...page.state.directory, id: 'other' };
      page.state.listener?.();
    } else if (change === 'account') auth.state.listener?.(auth.makeContext('b'));
    else wrapper.unmount();
    expect(page.refresh.mock.calls[0][0].signal.aborted).toBe(true);
  });

  it('warns when native refresh is unavailable', async () => {
    page.refresh.mockResolvedValueOnce(false);
    const wrapper = mount(App, { global });
    await wrapper.get('[data-test="cloud-add-button"]').trigger('click');
    await wrapper.get('[data-test="close-success"]').trigger('click');
    await flushPromises();
    expect(wrapper.text()).toContain('手动刷新');
  });

  it('routes to the cloud transfer page only after explicit user action', async () => {
    const wrapper = mount(App, { global });
    const originalHash = location.hash;
    await wrapper.get('[data-test="cloud-add-button"]').trigger('click');
    expect(location.hash).toBe(originalHash);

    await wrapper.get('[data-test="view-tasks"]').trigger('click');

    expect(location.hash).toBe('#/transfer/cloud');
    expect(page.refresh).not.toHaveBeenCalled();
    expect(wrapper.find('[data-test="cloud-panel-stub"]').exists()).toBe(false);
  });

  it('keeps an open panel for repeated auth capture from the same account', async () => {
    const wrapper = mount(App, { global });
    await wrapper.get('[data-test="cloud-add-button"]').trigger('click');

    auth.state.context = { ...auth.makeContext('account-a'), capturedAt: 2 };
    auth.state.listener?.(auth.state.context);
    await flushPromises();

    expect(wrapper.find('[data-test="cloud-panel-stub"]').exists()).toBe(true);
  });

  it('closes an open panel when the authenticated account changes', async () => {
    const wrapper = mount(App, { global });
    await wrapper.get('[data-test="cloud-add-button"]').trigger('click');
    expect(wrapper.find('[data-test="cloud-panel-stub"]').exists()).toBe(true);

    auth.state.context = auth.makeContext('account-b');
    auth.state.listener?.(auth.state.context);
    await flushPromises();

    expect(wrapper.find('[data-test="cloud-panel-stub"]').exists()).toBe(false);
  });

  it('closes an open panel when the current directory changes', async () => {
    const wrapper = mount(App, { global });
    await wrapper.get('[data-test="cloud-add-button"]').trigger('click');
    page.state.directory = { id: 'other', name: '其他', path: [{ id: 'other', name: '其他' }] };
    page.state.listener?.();
    await flushPromises();

    expect(wrapper.find('[data-test="cloud-panel-stub"]').exists()).toBe(false);
  });
});
