// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import BatchRenamePanel from './BatchRenamePanel.vue';
import { FileType, type DirectoryRef, type GuangyaItem } from '../types';
import { GuangyaApiError, type GuangyaApiLike } from '../services/guangyaApi';

vi.mock('../services/pageAdapter', () => ({
  getCurrentDirectory: () => ({ id: 'root', name: 'Root', path: [{ id: 'root', name: 'Root' }] }),
}));

const directory: DirectoryRef = { id: 'root', name: 'Root', path: [{ id: 'root', name: 'Root' }] };

function item(fileId: string, fileName: string): GuangyaItem {
  return {
    fileId, fileName, fileSize: 1, parentId: 'root', parentName: 'Root', depth: 1,
    dirType: 0, resType: 1, fileType: FileType.DOCUMENT, ext: 'txt', fullParentIds: 'root', ctime: 0, utime: 0,
  };
}

function button(text: string, startsWith = false): HTMLButtonElement {
  const found = [...document.body.querySelectorAll('button')].find((entry) => startsWith
    ? entry.textContent?.trim().startsWith(text)
    : entry.textContent?.trim() === text);
  expect(found, `missing button: ${text}`).toBeTruthy();
  return found as HTMLButtonElement;
}

async function click(text: string, startsWith = false): Promise<void> {
  button(text, startsWith).click();
  await flushPromises();
}

async function setValue(input: HTMLInputElement | HTMLTextAreaElement, value: string): Promise<void> {
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  await flushPromises();
}

function prefixInput(): HTMLInputElement {
  const label = [...document.body.querySelectorAll('label')].find((entry) => entry.textContent?.trim().startsWith('前缀'));
  expect(label).toBeTruthy();
  return label!.querySelector('input') as HTMLInputElement;
}

async function executeCurrentPlan(): Promise<void> {
  await click('开始重命名（', true);
  await click('开始重命名');
}

function apiFor(
  currentItems: { value: GuangyaItem[] },
  rename: (fileId: string, newName: string) => Promise<void>,
): GuangyaApiLike {
  return {
    listAllChildren: vi.fn(async () => currentItems.value.map((entry) => ({ ...entry }))),
    walkDescendants: async () => ({ items: [], directories: [], files: [] }),
    renameItem: rename,
    moveItems: async () => '', trashItems: async () => '', waitTask: async () => undefined,
  };
}

beforeEach(() => { document.body.innerHTML = ''; });

describe('BatchRenamePanel consecutive rounds', () => {
  it('continues with the same IDs and latest names while retaining rules and clearing manual edits', async () => {
    const currentItems = { value: [item('a', 'old.txt')] };
    const renameItem = vi.fn(async (fileId: string, newName: string) => {
      currentItems.value = currentItems.value.map((entry) => entry.fileId === fileId ? { ...entry, fileName: newName } : entry);
    });
    const wrapper = mount(BatchRenamePanel, {
      props: { api: apiFor(currentItems, renameItem), items: [item('a', 'old.txt')], directory },
      attachTo: document.body,
    });
    await flushPromises();

    await setValue(prefixInput(), 'X-');
    const manualEditor = document.body.querySelector('.gya-name-editor textarea') as HTMLTextAreaElement;
    await setValue(manualEditor, 'manual');
    await executeCurrentPlan();

    expect(renameItem).toHaveBeenLastCalledWith('a', 'manual.txt', expect.anything());
    expect(button('继续重命名当前这批文件')).toBeTruthy();
    expect(wrapper.emitted('completed')).toBeUndefined();

    await click('继续重命名当前这批文件');
    expect((document.body.querySelector('.gya-original-name') as HTMLElement).textContent).toBe('manual.txt');
    expect(prefixInput().value).toBe('X-');
    expect((document.body.querySelector('.gya-name-editor textarea') as HTMLTextAreaElement).value).toBe('X-manual');
    expect([...document.body.querySelectorAll('button')].some((entry) => entry.textContent?.trim() === '恢复规则')).toBe(false);
    expect(document.body.textContent).toContain('已读取 1 个项目的最新名称');

    await executeCurrentPlan();
    expect(renameItem).toHaveBeenLastCalledWith('a', 'X-manual.txt', expect.anything());
    expect(wrapper.emitted('completed')).toBeUndefined();
    await click('完成');
    expect(wrapper.emitted('completed')).toHaveLength(1);
    expect(wrapper.emitted('close')).toHaveLength(1);
  });

  it('allows a deterministic partial failure to continue and removes items no longer in the directory', async () => {
    const currentItems = { value: [item('a', 'a.txt'), item('b', 'b.txt')] };
    const renameItem = vi.fn(async (fileId: string, newName: string) => {
      if (fileId === 'b') throw new GuangyaApiError('名称被占用', 9, 200, { outcome: 'definite-rejection' });
      currentItems.value = currentItems.value.map((entry) => entry.fileId === fileId ? { ...entry, fileName: newName } : entry);
    });
    const wrapper = mount(BatchRenamePanel, {
      props: { api: apiFor(currentItems, renameItem), items: [...currentItems.value], directory },
      attachTo: document.body,
    });
    await flushPromises();
    await setValue(prefixInput(), 'X-');
    await executeCurrentPlan();

    expect(document.body.textContent).toContain('失败 1');
    expect(button('继续重命名当前这批文件')).toBeTruthy();
    currentItems.value = currentItems.value.filter((entry) => entry.fileId === 'a');
    await click('继续重命名当前这批文件');

    expect(document.body.textContent).toContain('当前批次 1 项');
    expect(document.body.textContent).toContain('已移除 1 个不在当前目录的项目');
    expect([...document.body.querySelectorAll('.gya-original-name')].map((entry) => entry.textContent)).toEqual(['X-a.txt']);
    wrapper.unmount();
  });

  it('keeps only the finish action when every tracked item disappears before continuing', async () => {
    const currentItems = { value: [item('a', 'a.txt')] };
    const renameItem = vi.fn(async (fileId: string, newName: string) => {
      currentItems.value = currentItems.value.map((entry) => entry.fileId === fileId ? { ...entry, fileName: newName } : entry);
    });
    const wrapper = mount(BatchRenamePanel, {
      props: { api: apiFor(currentItems, renameItem), items: [...currentItems.value], directory },
      attachTo: document.body,
    });
    await flushPromises();
    await setValue(prefixInput(), 'X-');
    await executeCurrentPlan();
    currentItems.value = [];
    await click('继续重命名当前这批文件');

    expect(document.body.textContent).toContain('当前批次 0 项');
    expect(document.body.textContent).toContain('已没有可继续重命名的项目');
    expect([...document.body.querySelectorAll('button')].some((entry) => entry.textContent?.trim() === '继续重命名当前这批文件')).toBe(false);
    expect(button('完成')).toBeTruthy();
    wrapper.unmount();
  });

  it('does not offer continue when a write outcome is unknown and refreshes only on final close', async () => {
    const currentItems = { value: [item('a', 'a.txt')] };
    const api = apiFor(currentItems, async () => {
      throw new GuangyaApiError('连接中断', undefined, undefined, { outcome: 'outcome-unknown' });
    });
    const wrapper = mount(BatchRenamePanel, {
      props: { api, items: [...currentItems.value], directory },
      attachTo: document.body,
    });
    await flushPromises();
    await setValue(prefixInput(), 'X-');
    await executeCurrentPlan();

    expect(document.body.textContent).toContain('结果未知');
    expect([...document.body.querySelectorAll('button')].some((entry) => entry.textContent?.trim() === '继续重命名当前这批文件')).toBe(false);
    expect(wrapper.emitted('completed')).toBeUndefined();
    (document.body.querySelector('.gya-close') as HTMLButtonElement).click();
    await flushPromises();
    expect(wrapper.emitted('completed')).toHaveLength(1);
    expect(wrapper.emitted('close')).toHaveLength(1);
  });
});
