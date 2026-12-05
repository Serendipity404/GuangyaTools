import { flushPromises, mount } from '@vue/test-utils';
import { describe, expect, it, vi } from 'vitest';
import FolderPicker from './FolderPicker.vue';
import type { CloudAddApi } from '../services/cloudAdd';
import type { GuangyaItem } from '../types';

function folder(fileId: string, fileName: string, parentId = ''): GuangyaItem {
  return {
    fileId, fileName, parentId, parentName: '', fileSize: 0, depth: 0, dirType: 0,
    resType: 2, fileType: 0, ext: '', fullParentIds: parentId, ctime: 0, utime: 0,
  };
}

function apiWith(
  listCloudDirectories: CloudAddApi['listCloudDirectories'],
  overrides: Partial<CloudAddApi> = {},
): CloudAddApi {
  return {
    listCloudDirectories,
    resolveCloudLink: vi.fn(),
    resolveCloudTorrent: vi.fn(),
    createCloudTask: vi.fn(),
    createCloudDirectory: vi.fn(async () => 'new-dir'),
    getCloudDirectory: vi.fn(),
    ...overrides,
  };
}

describe('FolderPicker', () => {
  it('uses Escape to cancel new-folder input before closing the picker', async () => {
    const wrapper = mount(FolderPicker, {
      props: { api: apiWith(vi.fn(async () => ({ total: 0, list: [] }))) },
    });
    await flushPromises();
    await wrapper.get('[data-test="new-folder-button"]').trigger('click');
    await wrapper.get('[data-test="new-folder-name"]').setValue('未创建');
    await wrapper.get('[data-test="new-folder-name"]').trigger('keydown', { key: 'Escape' });
    expect(wrapper.find('form').exists()).toBe(false);
    expect(wrapper.emitted('close')).toBeUndefined();
    await wrapper.get('.gya-folder-mask').trigger('keydown', { key: 'Escape' });
    expect(wrapper.emitted('close')).toHaveLength(1);
    wrapper.unmount();
  });
  it('loads folders lazily and emits the selected breadcrumb path', async () => {
    const listCloudDirectories = vi.fn(async (parentId: string) => ({
      total: parentId ? 0 : 1,
      list: parentId ? [] : [folder('a', '动画')],
    }));
    const wrapper = mount(FolderPicker, { props: { api: apiWith(listCloudDirectories) } });
    await flushPromises();

    expect(listCloudDirectories).toHaveBeenCalledWith('', 0, 100, expect.objectContaining({ signal: expect.any(AbortSignal) }));
    const directoryButton = wrapper.findAll('button').find((entry) => entry.text().includes('动画'));
    expect(directoryButton).toBeTruthy();
    await directoryButton!.trigger('click');
    await flushPromises();

    expect(listCloudDirectories).toHaveBeenLastCalledWith('a', 0, 100, expect.any(Object));
    await wrapper.get('[data-test="select-folder"]').trigger('click');
    expect(wrapper.emitted('select')?.[0]?.[0]).toMatchObject({
      id: 'a',
      name: '动画',
      path: [{ id: 'a', name: '动画' }],
    });
  });

  it('loads additional directory pages without replacing earlier rows', async () => {
    const listCloudDirectories = vi.fn(async (_parentId: string, page = 0) => ({
      total: 2,
      list: page === 0 ? [folder('a', 'A')] : [folder('b', 'B')],
      page,
    }));
    const wrapper = mount(FolderPicker, { props: { api: apiWith(listCloudDirectories) } });
    await flushPromises();

    const more = wrapper.findAll('button').find((entry) => entry.text().includes('加载更多'));
    expect(more).toBeTruthy();
    await more!.trigger('click');
    await flushPromises();

    expect(wrapper.text()).toContain('A');
    expect(wrapper.text()).toContain('B');
    expect(listCloudDirectories).toHaveBeenCalledTimes(2);
  });

  it('creates a folder in the current path and immediately selects it', async () => {
    const listCloudDirectories = vi.fn(async () => ({ total: 0, list: [] }));
    const createCloudDirectory = vi.fn(async () => 'dir-2');
    const initialFolder = {
      id: 'dir-1', name: '一级', path: [{ id: 'dir-1', name: '一级' }], usedAt: 0,
    };
    const wrapper = mount(FolderPicker, {
      props: { api: apiWith(listCloudDirectories, { createCloudDirectory }), initialFolder },
    });
    await flushPromises();

    expect(wrapper.find('.gya-folder-toolbar [data-test="new-folder-button"]').exists()).toBe(true);
    await wrapper.get('[data-test="new-folder-button"]').trigger('click');
    expect(wrapper.get('[data-test="create-folder-submit"]').text()).toBe('创建并选择');
    await wrapper.get('[data-test="new-folder-name"]').setValue('二级');
    await wrapper.get('form.gya-create-folder').trigger('submit');
    await flushPromises();

    expect(createCloudDirectory).toHaveBeenCalledWith('dir-1', '二级');
    expect(wrapper.emitted('select')?.[0]?.[0]).toEqual({
      id: 'dir-2',
      name: '二级',
      path: [{ id: 'dir-1', name: '一级' }, { id: 'dir-2', name: '二级' }],
      usedAt: 0,
    });
    expect(listCloudDirectories).toHaveBeenCalledTimes(1);
  });

  it('rejects an invalid name locally without changing the current directory', async () => {
    const listCloudDirectories = vi.fn(async () => ({ total: 0, list: [] }));
    const createCloudDirectory = vi.fn(async () => 'unused');
    const wrapper = mount(FolderPicker, {
      props: { api: apiWith(listCloudDirectories, { createCloudDirectory }) },
    });
    await flushPromises();

    await wrapper.get('[data-test="new-folder-button"]').trigger('click');
    await wrapper.get('[data-test="new-folder-name"]').setValue('bad/name');
    await wrapper.get('form.gya-create-folder').trigger('submit');

    expect(createCloudDirectory).not.toHaveBeenCalled();
    expect(wrapper.get('[role="alert"]').text()).toContain('特殊字符');
    expect(wrapper.text()).toContain('当前位置：全部文件');
  });

  it('keeps the form and name after a create failure so the user can retry', async () => {
    const listCloudDirectories = vi.fn(async () => ({ total: 0, list: [] }));
    const createCloudDirectory = vi.fn(async () => { throw new Error('名称已存在'); });
    const wrapper = mount(FolderPicker, {
      props: { api: apiWith(listCloudDirectories, { createCloudDirectory }) },
    });
    await flushPromises();

    await wrapper.get('[data-test="new-folder-button"]').trigger('click');
    await wrapper.get('[data-test="new-folder-name"]').setValue('重复目录');
    await wrapper.get('form.gya-create-folder').trigger('submit');
    await flushPromises();

    expect(wrapper.get<HTMLInputElement>('[data-test="new-folder-name"]').element.value).toBe('重复目录');
    expect(wrapper.get('[role="alert"]').text()).toContain('名称已存在');
    expect(wrapper.text()).toContain('当前位置：全部文件');
  });

  it('prevents duplicate submissions while directory creation is pending', async () => {
    let resolveCreate!: (fileId: string) => void;
    const pendingCreate = new Promise<string>((resolve) => { resolveCreate = resolve; });
    const listCloudDirectories = vi.fn(async () => ({ total: 0, list: [] }));
    const createCloudDirectory = vi.fn(() => pendingCreate);
    const wrapper = mount(FolderPicker, {
      props: { api: apiWith(listCloudDirectories, { createCloudDirectory }) },
    });
    await flushPromises();

    await wrapper.get('[data-test="new-folder-button"]').trigger('click');
    await wrapper.get('[data-test="new-folder-name"]').setValue('只创建一次');
    const form = wrapper.get('form.gya-create-folder');
    await form.trigger('submit');
    await form.trigger('submit');

    expect(createCloudDirectory).toHaveBeenCalledTimes(1);
    expect(wrapper.get('[data-test="create-folder-submit"]').attributes('disabled')).toBeDefined();
    resolveCreate('dir-once');
    await flushPromises();
  });
});
