import { DOMWrapper, enableAutoUnmount, flushPromises, mount as mountVue } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import CloudAddPanel from './CloudAddPanel.vue';
import type { CloudAddApi, CloudResolveData, CloudTorrentResolveData } from '../services/cloudAdd';
import { loadCloudAddPreferences } from '../services/cloudAddPreferences';
import { __resetMonkeyStorage } from '../test/monkeyStub';

enableAutoUnmount(afterEach);

function mount(component: typeof CloudAddPanel, options: { props: InstanceType<typeof CloudAddPanel>['$props']; attachTo?: HTMLElement }) {
  const wrapper = mountVue(component, options);
  const drawer = new DOMWrapper(document.body.querySelector<HTMLElement>('[data-test="cloud-add-panel"]')!);
  return Object.assign(drawer, {
    emitted: wrapper.emitted.bind(wrapper),
    unmount: () => wrapper.unmount(),
  });
}

const directory = {
  id: 'current',
  name: '当前目录',
  path: [{ id: 'parent', name: '父目录' }, { id: 'current', name: '当前目录' }],
};

function createApi(overrides: Partial<CloudAddApi> = {}): CloudAddApi {
  return {
    resolveCloudLink: vi.fn(async (url: string): Promise<CloudResolveData> => ({
      url,
      resType: 0,
      urlResInfo: { fileName: 'favicon.ico', fileSize: 12 },
    })),
    resolveCloudTorrent: vi.fn(async (): Promise<CloudTorrentResolveData> => ({
      btResInfo: {
        fileName: 'fixture',
        infoHash: 'ABC123',
        subfiles: [
          { fileName: 'keep.mkv', fileSize: 10, fileIndex: 1 },
          { fileName: 'skip.txt', fileSize: 2, fileIndex: 2 },
        ],
        excludeIndices: [2],
      },
    })),
    createCloudTask: vi.fn(async () => 'task-1'),
    createCloudDirectory: vi.fn(async () => 'new-dir'),
    listCloudDirectories: vi.fn(async () => ({ total: 0, list: [] })),
    getCloudDirectory: vi.fn(async () => null),
    ...overrides,
  };
}

async function preferCurrent(wrapper: ReturnType<typeof mount>): Promise<void> {
  const toggle = wrapper.findAll('label').find((entry) => entry.text().includes('默认保存到当前'));
  expect(toggle).toBeTruthy();
  await toggle!.get('input').setValue(true);
  await flushPromises();
}

async function pasteLink(
  wrapper: ReturnType<typeof mount>,
  text: string,
  start?: number,
  end?: number,
): Promise<HTMLTextAreaElement> {
  const input = wrapper.get('[data-test="cloud-link-input"]');
  const textarea = input.element as HTMLTextAreaElement;
  const selectionStart = start ?? textarea.value.length;
  textarea.setSelectionRange(selectionStart, end ?? selectionStart);
  await input.trigger('paste', {
    clipboardData: { getData: (type: string) => type === 'text/plain' ? text : '' },
  });
  await flushPromises();
  return textarea;
}

beforeEach(() => __resetMonkeyStorage());

describe('CloudAddPanel', () => {
  it('shows a complete empty destination prompt and switches to the chosen path', async () => {
    const wrapper = mount(CloudAddPanel, { props: { api: createApi(), directory, accountId: 'destination-display' } });
    await flushPromises();
    const destination = wrapper.get('[data-test="open-folder-picker"]');
    expect(destination.get('.gya-target-copy strong').text()).toBe('尚未选择保存位置');
    expect(destination.get('.gya-target-change').text()).toBe('选择文件夹 ›');
    expect(destination.attributes('title')).toBe('尚未选择保存位置');
    await preferCurrent(wrapper);
    expect(destination.get('.gya-target-copy strong').text()).toBe('全部文件/父目录/当前目录');
    expect(destination.get('.gya-target-change').text()).toBe('更改 ›');
    expect(destination.attributes('title')).toBe('全部文件/父目录/当前目录');
    wrapper.unmount();
  });
  it('selects only the link field via mouse, Ctrl+A or Meta+A and replaces the selection', async () => {
    const wrapper = mount(CloudAddPanel, { props: { api: createApi(), directory, accountId: 'selection' } });
    const select = wrapper.get('[data-test="select-all-links"]');
    const input = wrapper.get('[data-test="cloud-link-input"]');
    const field = input.element as HTMLTextAreaElement;
    expect(select.attributes('disabled')).toBeDefined();
    await input.setValue('first\nsecond');
    await select.trigger('click');
    expect(document.activeElement).toBe(field);
    expect([field.selectionStart, field.selectionEnd]).toEqual([0, field.value.length]);
    for (const modifier of ['ctrlKey', 'metaKey']) {
      field.setSelectionRange(1, 2);
      await input.trigger('keydown', { key: 'a', [modifier]: true });
      expect([field.selectionStart, field.selectionEnd]).toEqual([0, field.value.length]);
    }
    await input.trigger('paste', { clipboardData: { getData: () => 'replacement' } });
    await flushPromises();
    expect(field.value).toBe('replacement\n');
    field.setSelectionRange(1, 2);
    await input.trigger('keydown', { key: 'a', ctrlKey: true, shiftKey: true });
    expect([field.selectionStart, field.selectionEnd]).toEqual([1, 2]);
  });

  it('puts sequential and already-multiline pasted links on separate lines', async () => {
    const wrapper = mount(CloudAddPanel, { props: { api: createApi(), directory, accountId: 'account-paste' } });
    await flushPromises();

    let textarea = await pasteLink(wrapper, ' https://example.test/one ');
    expect(textarea.value).toBe('https://example.test/one\n');
    expect(textarea.selectionStart).toBe(textarea.value.length);

    textarea = await pasteLink(wrapper, 'https://example.test/two');
    expect(textarea.value).toBe('https://example.test/one\nhttps://example.test/two\n');
    expect(textarea.selectionStart).toBe(textarea.value.length);

    await wrapper.get('[data-test="cloud-link-input"]').setValue('');
    textarea = await pasteLink(wrapper, ' https://example.test/a\r\n\r\n magnet:?xt=urn:btih:ABC \n');
    expect(textarea.value).toBe('https://example.test/a\nmagnet:?xt=urn:btih:ABC\n');
  });

  it('supports whole-line, inline, and multiline selection replacement without merging neighbors', async () => {
    const wrapper = mount(CloudAddPanel, { props: { api: createApi(), directory, accountId: 'account-paste-edit' } });
    await flushPromises();
    const input = wrapper.get('[data-test="cloud-link-input"]');
    const initial = 'https://example.test/one\nhttps://example.test/two\nhttps://example.test/three\n';
    await input.setValue(initial);

    const secondStart = initial.indexOf('https://example.test/two');
    const secondEnd = secondStart + 'https://example.test/two'.length;
    let textarea = await pasteLink(wrapper, 'https://example.test/replacement', secondStart, secondEnd);
    expect(textarea.value).toBe('https://example.test/one\nhttps://example.test/replacement\nhttps://example.test/three\n');

    const segmentStart = textarea.value.indexOf('replacement');
    textarea = await pasteLink(wrapper, 'edited', segmentStart, segmentStart + 'replacement'.length);
    expect(textarea.value).toBe('https://example.test/one\nhttps://example.test/edited\nhttps://example.test/three\n');

    await input.setValue('one\ntwo\nthree\n');
    textarea = await pasteLink(wrapper, ' first \r\n\r\n second ', 0, 'one\ntwo\n'.length);
    expect(textarea.value).toBe('first\nsecond\nthree\n');
  });

  it('clears stale resolved resources when another link is pasted', async () => {
    const createCloudTask = vi.fn(async () => { throw new Error('任务未接受'); });
    const api = createApi({ createCloudTask });
    const wrapper = mount(CloudAddPanel, { props: { api, directory, accountId: 'account-paste-reset' } });
    await flushPromises();
    await preferCurrent(wrapper);
    const input = wrapper.get('[data-test="cloud-link-input"]');
    await input.setValue('https://example.test/old');
    await wrapper.get('[data-test="submit-cloud"]').trigger('click');
    await flushPromises();

    expect(wrapper.text()).toContain('favicon.ico');
    expect(createCloudTask).toHaveBeenCalledTimes(1);
    const textarea = await pasteLink(wrapper, 'https://example.test/new');
    expect(textarea.value).toBe('https://example.test/old\nhttps://example.test/new\n');
    expect(wrapper.text()).not.toContain('favicon.ico');
    expect(wrapper.text()).not.toContain('任务未接受');
  });

  it('resolves a link, stays open after success, and offers close or explicit task navigation', async () => {
    const api = createApi();
    const wrapper = mount(CloudAddPanel, { props: { api, directory, accountId: 'account-a' } });
    await flushPromises();
    await preferCurrent(wrapper);

    await wrapper.get('[data-test="cloud-link-input"]').setValue('https://example.test/a\nhttps://example.test/a');
    expect(wrapper.find('[data-test="resolve-cloud"]').exists()).toBe(false);
    await wrapper.get('[data-test="submit-cloud"]').trigger('click');
    await flushPromises();

    expect(api.resolveCloudLink).toHaveBeenCalledTimes(1);
    expect(wrapper.text()).toContain('favicon.ico');

    expect(api.createCloudTask).toHaveBeenCalledWith({
      url: 'https://example.test/a',
      parentId: 'current',
    }, expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(wrapper.emitted('viewTasks')).toBeUndefined();
    expect(wrapper.text()).toContain('已接受 1 项，失败 0 项，未提交 0 项');
    expect(wrapper.find('[data-test="submit-cloud"]').exists()).toBe(false);
    expect(wrapper.get('.gya-footer-actions').text()).toContain('关闭');

    await wrapper.get('[data-test="cloud-close-success"]').trigger('click');
    expect(wrapper.emitted('finished')).toEqual([[[{ id: 'current', path: expect.any(String) }]]]);
    await wrapper.get('[data-test="cloud-view-tasks"]').trigger('click');
    expect(wrapper.emitted('viewTasks')).toHaveLength(1);

    const saved = loadCloudAddPreferences('account-a');
    expect(saved.preferCurrentFolder).toBe(true);
    expect(saved.recentFolders).toHaveLength(1);
    expect(saved.recentFolders[0]).toMatchObject({ id: 'current', name: '当前目录' });
  });

  it('returns from the folder picker without dismissing the drawer', async () => {
    const wrapper = mount(CloudAddPanel, { props: { api: createApi(), directory, accountId: 'picker' } });
    await flushPromises();
    const opener = wrapper.get('[data-test="open-folder-picker"]');
    (opener.element as HTMLElement).focus();
    await opener.trigger('click');
    await flushPromises();
    const picker = document.querySelector<HTMLElement>('[data-test="folder-picker"]')!;
    expect(document.activeElement).toBe(picker);
    await new DOMWrapper(picker).trigger('keydown', { key: 'Escape' });
    expect(document.activeElement).toBe(opener.element);
    expect(wrapper.emitted('close')).toBeUndefined();
  });

  it('starts a fresh link round in the same folder and focuses the empty input', async () => {
    const api = createApi();
    const wrapper = mount(CloudAddPanel, {
      attachTo: document.body,
      props: { api, directory, accountId: 'continue-links' },
    });
    try {
      await flushPromises();
      await preferCurrent(wrapper);
      await wrapper.get('[data-test="cloud-link-input"]').setValue('https://example.test/first');
      await wrapper.get('[data-test="submit-cloud"]').trigger('click');
      await flushPromises();
      const saved = loadCloudAddPreferences('continue-links');

      await wrapper.get('[data-test="cloud-continue"]').trigger('click');
      await flushPromises();

      const input = wrapper.get('[data-test="cloud-link-input"]');
      expect((input.element as HTMLTextAreaElement).value).toBe('');
      expect(document.activeElement).toBe(input.element);
      expect(wrapper.find('.gya-results-card').exists()).toBe(false);
      expect(wrapper.find('.gya-summary').exists()).toBe(false);
      expect(wrapper.find('.gya-progress').exists()).toBe(false);
      expect(wrapper.find('[data-test="cloud-continue"]').exists()).toBe(false);
      expect(wrapper.get('[data-test="submit-cloud"]').attributes('disabled')).toBeDefined();
      expect(wrapper.text()).toContain('目标：全部文件/父目录/当前目录');
      expect(loadCloudAddPreferences('continue-links')).toEqual(saved);
      expect(api.createCloudTask).toHaveBeenCalledTimes(1);
      expect(api.resolveCloudLink).toHaveBeenCalledTimes(1);
      expect(wrapper.emitted('close')).toBeUndefined();
      expect(wrapper.emitted('viewTasks')).toBeUndefined();

      expect(wrapper.emitted('finished')).toBeUndefined();
      await input.setValue('https://example.test/second');
      await wrapper.get('[data-test="submit-cloud"]').trigger('click');
      await flushPromises();
      expect(api.createCloudTask).toHaveBeenCalledTimes(2);
      expect(api.createCloudTask).toHaveBeenLastCalledWith({
        url: 'https://example.test/second', parentId: 'current',
      }, expect.any(Object));
      await wrapper.get('[data-test="cloud-close-success"]').trigger('click');
      expect(wrapper.emitted('finished')).toEqual([[[{ id: 'current', path: expect.any(String) }]]]);
      expect(wrapper.text()).toContain('已接受 1 项，失败 0 项，未提交 0 项');
    } finally {
      wrapper.unmount();
    }
  });

  it('clears the native torrent input and starts a new round with the same file', async () => {
    const api = createApi();
    const wrapper = mount(CloudAddPanel, {
      attachTo: document.body,
      props: { api, directory, accountId: 'continue-bt' },
    });
    try {
      await flushPromises();
      await preferCurrent(wrapper);
      await wrapper.findAll('[role="tab"]')[1].trigger('click');
      const file = new File(['fixture'], 'same.torrent');
      const input = wrapper.get('[data-test="torrent-input"]');
      const element = input.element as HTMLInputElement;
      Object.defineProperty(element, 'files', { configurable: true, value: [file] });
      // Simulate a selected native input value; browsers only permit assigning an empty value.
      Object.defineProperty(element, 'value', { configurable: true, writable: true, value: 'C:\\fakepath\\same.torrent' });
      await input.trigger('change');
      await flushPromises();
      const skipped = wrapper.findAll('label').find((entry) => entry.text().includes('skip.txt'))!;
      await skipped.get('input').setValue(true);
      await wrapper.get('[data-test="submit-cloud"]').trigger('click');
      await flushPromises();

      await wrapper.get('[data-test="cloud-continue"]').trigger('click');
      await flushPromises();
      expect(element.value).toBe('');
      expect(document.activeElement).toBe(element);
      expect(wrapper.findAll('[role="tab"]')[1].attributes('aria-selected')).toBe('true');
      expect(wrapper.text()).not.toContain('same.torrent');
      expect(wrapper.find('.gya-tree').exists()).toBe(false);
      expect(wrapper.find('.gya-summary').exists()).toBe(false);
      expect(wrapper.get('[data-test="submit-cloud"]').attributes('disabled')).toBeDefined();
      expect(api.resolveCloudTorrent).toHaveBeenCalledTimes(1);
      expect(api.createCloudTask).toHaveBeenCalledTimes(1);
      expect(wrapper.emitted('close')).toBeUndefined();
      expect(wrapper.emitted('viewTasks')).toBeUndefined();

      Object.defineProperty(element, 'files', { configurable: true, value: [file] });
      await input.trigger('change');
      await flushPromises();
      await wrapper.get('[data-test="submit-cloud"]').trigger('click');
      await flushPromises();
      expect(api.resolveCloudTorrent).toHaveBeenCalledTimes(2);
      expect(api.createCloudTask).toHaveBeenCalledTimes(2);
      expect(api.createCloudTask).toHaveBeenLastCalledWith({
        url: 'magnet:?xt=urn:btih:ABC123', parentId: 'current', fileIndexes: [1],
      }, expect.any(Object));
    } finally {
      wrapper.unmount();
    }
  });

  it('uploads a torrent and submits only the checked file indexes', async () => {
    const api = createApi();
    const wrapper = mount(CloudAddPanel, { props: { api, directory, accountId: 'account-b' } });
    await flushPromises();
    await preferCurrent(wrapper);

    const btTab = wrapper.findAll('button').find((entry) => entry.text().includes('添加 BT'));
    await btTab!.trigger('click');
    const file = new File(['fixture'], 'fixture.torrent', { type: 'application/x-bittorrent' });
    const input = wrapper.get('[data-test="torrent-input"]');
    Object.defineProperty(input.element, 'files', { configurable: true, value: [file] });
    await input.trigger('change');
    await flushPromises();

    expect(api.resolveCloudTorrent).toHaveBeenCalledWith(file, expect.objectContaining({ signal: expect.any(AbortSignal) }));
    const skipped = wrapper.findAll('label').find((entry) => entry.text().includes('skip.txt'));
    expect(skipped).toBeTruthy();
    await skipped!.get('input').setValue(true);
    await wrapper.get('[data-test="submit-cloud"]').trigger('click');
    await flushPromises();

    expect(api.createCloudTask).toHaveBeenCalledWith({
      url: 'magnet:?xt=urn:btih:ABC123',
      parentId: 'current',
      fileIndexes: [1, 2],
    }, expect.any(Object));
  });

  it('stops before task creation when every link fails to resolve', async () => {
    const api = createApi({ resolveCloudLink: vi.fn(async () => { throw new Error('链接不可用'); }) });
    const wrapper = mount(CloudAddPanel, { props: { api, directory, accountId: 'account-failed' } });
    await flushPromises();
    await preferCurrent(wrapper);

    await wrapper.get('[data-test="cloud-link-input"]').setValue('https://example.test/bad');
    await wrapper.get('[data-test="submit-cloud"]').trigger('click');
    await flushPromises();

    expect(api.createCloudTask).not.toHaveBeenCalled();
    expect(wrapper.get('[role="alert"]').text()).toContain('链接不可用');
    expect(wrapper.text()).toContain('1 条链接解析失败');
    expect(wrapper.find('[data-test="cloud-continue"]').exists()).toBe(false);
  });

  it('submits resolved links but stays open to show partial parse failures', async () => {
    const resolveCloudLink = vi.fn(async (url: string): Promise<CloudResolveData> => {
      if (url.endsWith('/bad')) throw new Error('无法解析');
      return { url, resType: 0, urlResInfo: { fileName: 'ok.zip', fileSize: 20 } };
    });
    const api = createApi({ resolveCloudLink });
    const wrapper = mount(CloudAddPanel, { props: { api, directory, accountId: 'account-partial' } });
    await flushPromises();
    await preferCurrent(wrapper);

    await wrapper.get('[data-test="cloud-link-input"]').setValue('https://example.test/ok\nhttps://example.test/bad');
    await wrapper.get('[data-test="submit-cloud"]').trigger('click');
    await flushPromises();

    expect(api.createCloudTask).toHaveBeenCalledTimes(1);
    expect(wrapper.emitted('viewTasks')).toBeUndefined();
    expect(wrapper.text()).toContain('1 条链接解析失败');
    expect(wrapper.text()).toContain('已接受 1 项');
    expect(wrapper.find('[data-test="cloud-close-success"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="cloud-view-tasks"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="submit-cloud"]').exists()).toBe(false);

    await wrapper.get('[data-test="cloud-continue"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('.gya-failures').exists()).toBe(false);
    expect(wrapper.find('.gya-summary').exists()).toBe(false);
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    expect((wrapper.get('[data-test="cloud-link-input"]').element as HTMLTextAreaElement).value).toBe('');
    expect(api.createCloudTask).toHaveBeenCalledTimes(1);
    expect(resolveCloudLink).toHaveBeenCalledTimes(2);
    expect(wrapper.emitted('close')).toBeUndefined();
    expect(wrapper.emitted('viewTasks')).toBeUndefined();
  });

  it('allows retrying an automatically parsed torrent after a failure', async () => {
    const resolveCloudTorrent = vi.fn()
      .mockRejectedValueOnce(new Error('种子解析失败'))
      .mockResolvedValueOnce({
        btResInfo: {
          fileName: 'retry-ok', infoHash: 'RETRY',
          subfiles: [{ fileName: 'movie.mkv', fileSize: 30, fileIndex: 3 }],
          excludeIndices: [],
        },
      } satisfies CloudTorrentResolveData);
    const api = createApi({ resolveCloudTorrent });
    const wrapper = mount(CloudAddPanel, { props: { api, directory, accountId: 'account-retry' } });
    await flushPromises();
    await preferCurrent(wrapper);
    await wrapper.findAll('button').find((entry) => entry.text().includes('添加 BT'))!.trigger('click');

    const file = new File(['fixture'], 'retry.torrent', { type: 'application/x-bittorrent' });
    const input = wrapper.get('[data-test="torrent-input"]');
    Object.defineProperty(input.element, 'files', { configurable: true, value: [file] });
    await input.trigger('change');
    await flushPromises();

    expect(wrapper.find('[data-test="retry-torrent"]').exists()).toBe(true);
    await wrapper.get('[data-test="retry-torrent"]').trigger('click');
    await flushPromises();

    expect(resolveCloudTorrent).toHaveBeenCalledTimes(2);
    expect(wrapper.text()).toContain('retry-ok');
  });

  it('disables BT submission when no files are selected', async () => {
    const api = createApi();
    const wrapper = mount(CloudAddPanel, { props: { api, directory, accountId: 'account-empty-tree' } });
    await flushPromises();
    await preferCurrent(wrapper);
    await wrapper.findAll('button').find((entry) => entry.text().includes('添加 BT'))!.trigger('click');

    const file = new File(['fixture'], 'fixture.torrent', { type: 'application/x-bittorrent' });
    const input = wrapper.get('[data-test="torrent-input"]');
    Object.defineProperty(input.element, 'files', { configurable: true, value: [file] });
    await input.trigger('change');
    await flushPromises();

    const selected = wrapper.findAll('label').find((entry) => entry.text().includes('keep.mkv'));
    await selected!.get('input').setValue(false);
    expect(wrapper.get('[data-test="submit-cloud"]').attributes('disabled')).toBeDefined();
  });

  it('ignores a stale torrent response after the user selects another file', async () => {
    let resolveFirst!: (data: CloudTorrentResolveData) => void;
    let resolveSecond!: (data: CloudTorrentResolveData) => void;
    const first = new Promise<CloudTorrentResolveData>((resolve) => { resolveFirst = resolve; });
    const second = new Promise<CloudTorrentResolveData>((resolve) => { resolveSecond = resolve; });
    const resolveCloudTorrent = vi.fn()
      .mockImplementationOnce(() => first)
      .mockImplementationOnce(() => second);
    const api = createApi({ resolveCloudTorrent });
    const wrapper = mount(CloudAddPanel, { props: { api, directory, accountId: 'account-stale' } });
    await flushPromises();
    await wrapper.findAll('button').find((entry) => entry.text().includes('添加 BT'))!.trigger('click');

    const input = wrapper.get('[data-test="torrent-input"]');
    const firstFile = new File(['first'], 'first.torrent');
    Object.defineProperty(input.element, 'files', { configurable: true, value: [firstFile] });
    await input.trigger('change');
    const secondFile = new File(['second'], 'second.torrent');
    Object.defineProperty(input.element, 'files', { configurable: true, value: [secondFile] });
    await input.trigger('change');

    resolveSecond({ btResInfo: { fileName: 'second-result', infoHash: 'SECOND', subfiles: [], excludeIndices: [] } });
    await flushPromises();
    resolveFirst({ btResInfo: { fileName: 'stale-first', infoHash: 'FIRST', subfiles: [], excludeIndices: [] } });
    await flushPromises();

    expect(wrapper.text()).toContain('second-result');
    expect(wrapper.text()).not.toContain('stale-first');
  });
});
