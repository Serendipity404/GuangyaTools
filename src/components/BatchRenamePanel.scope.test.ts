// @vitest-environment jsdom
import { flushPromises, mount } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FileType, type DirectoryRef, type GuangyaItem } from '../types';
import type { GuangyaApiLike } from '../services/guangyaApi';
import BatchRenamePanel from './BatchRenamePanel.vue';

vi.mock('../services/pageAdapter', () => ({
  getCurrentDirectory: () => ({ id: 'root', name: 'Root', path: [{ id: 'root', name: 'Root' }] }),
}));

const directory: DirectoryRef = { id: 'root', name: 'Root', path: [{ id: 'root', name: 'Root' }] };
const items: GuangyaItem[] = [
  {
    fileId: 'file', fileName: 'note.txt', fileSize: 1, parentId: 'root', parentName: 'Root', depth: 1,
    dirType: 0, resType: 1, fileType: FileType.DOCUMENT, ext: 'txt', fullParentIds: 'root', ctime: 0, utime: 0,
  },
  {
    fileId: 'folder', fileName: 'Folder', fileSize: 0, parentId: 'root', parentName: 'Root', depth: 1,
    dirType: 0, resType: 2, fileType: FileType.UNKNOWN, ext: '', fullParentIds: 'root', ctime: 0, utime: 0,
  },
];

function apiFor(children = items): GuangyaApiLike {
  return {
    listAllChildren: async () => children.map((item) => ({ ...item })),
    walkDescendants: async () => ({ items: [], directories: [], files: [] }),
    renameItem: async () => undefined,
    moveItems: async () => '',
    trashItems: async () => '',
    waitTask: async () => undefined,
  };
}

async function setChecked(input: HTMLInputElement, checked: boolean): Promise<void> {
  input.checked = checked;
  input.dispatchEvent(new Event('change', { bubbles: true }));
  await flushPromises();
}

function previewText(): string {
  return [...document.body.querySelectorAll('.gya-preview-card tbody tr')]
    .map((row) => row.textContent || '')
    .join('\n');
}

beforeEach(() => { document.body.innerHTML = ''; });

describe('BatchRenamePanel current-directory scope', () => {
  it('paginates one snapshot and keeps edits and numbering across pages', async () => {
    const batch = Array.from({ length: 51 }, (_, i) => ({ ...items[0], fileId: `${i}`, fileName: `doc${i}.txt` }));
    const api = apiFor(batch);
    const read = vi.spyOn(api, 'listAllChildren');
    const wrapper = mount(BatchRenamePanel, { props: { api, items: batch, directory, currentDirectoryMode: true } });
    await flushPromises();
    expect(read).not.toHaveBeenCalled();
    expect(document.querySelectorAll('.gya-preview-card tbody tr')).toHaveLength(50);
    expect(document.querySelectorAll('.gya-preview-card td:nth-child(4) .gya-status')).toHaveLength(50);
    expect(document.querySelector('.gya-preview-card .gya-master-status')).toBeNull();
    const editor = () => document.querySelector<HTMLTextAreaElement>('.gya-name-editor textarea')!;
    editor().value = 'custom';
    editor().dispatchEvent(new Event('input'));
    const buttons = document.querySelectorAll<HTMLButtonElement>('.gya-rename-pages button');
    buttons[1].click();
    await flushPromises();
    expect(document.querySelector('.gya-preview-card tbody td')?.textContent).toBe('51');
    expect(previewText()).toContain('doc50.txt');
    buttons[0].click();
    await flushPromises();
    expect(editor().value).toBe('custom');
    wrapper.unmount();
  });

  it('only expands sequence parameters when enabled and retains values across toggles', async () => {
    const wrapper = mount(BatchRenamePanel, { props: { api: apiFor(), items: [items[0]], directory }, attachTo: document.body });
    await flushPromises();
    const sequence = document.body.querySelector('.gya-sequence-field')!;
    const enabled = sequence.querySelector('legend input') as HTMLInputElement;
    const parameters = sequence.querySelector('.gya-sequence-grid') as HTMLElement;
    const start = parameters.querySelector('input') as HTMLInputElement;
    expect(parameters.style.display).toBe('none');
    expect(start.disabled).toBe(true);
    await setChecked(enabled, true);
    expect(parameters.style.display).not.toBe('none');
    expect(start.disabled).toBe(false);
    start.value = '7';
    start.dispatchEvent(new Event('input', { bubbles: true }));
    await flushPromises();
    const previewName = () => (document.body.querySelector('.gya-name-editor textarea') as HTMLTextAreaElement).value;
    const withSequence = previewName();
    expect(withSequence).toContain('7');
    await setChecked(enabled, false);
    expect(previewName()).toBe('note');
    await setChecked(enabled, true);
    expect(start.value).toBe('7');
    expect(previewName()).toBe(withSequence);
    wrapper.unmount();
  });
  it('includes files and folders by default and lets either type be excluded', async () => {
    const wrapper = mount(BatchRenamePanel, {
      props: { api: apiFor(), items, directory, currentDirectoryMode: true },
      attachTo: document.body,
    });
    await flushPromises();

    const scope = document.body.querySelector('[data-test="batch-rename-scope"]');
    const includeFiles = document.body.querySelector('[data-test="include-files"]') as HTMLInputElement;
    const includeDirectories = document.body.querySelector('[data-test="include-directories"]') as HTMLInputElement;
    expect(scope?.textContent).toContain('已纳入 2 / 2 项');
    expect(includeFiles.checked).toBe(true);
    expect(includeDirectories.checked).toBe(true);
    expect(previewText()).toContain('note.txt');
    expect(previewText()).toContain('Folder');

    await setChecked(includeDirectories, false);
    expect(scope?.textContent).toContain('已纳入 1 / 2 项');
    expect(previewText()).toContain('note.txt');
    expect(previewText()).not.toContain('Folder');

    await setChecked(includeFiles, false);
    expect(scope?.textContent).toContain('已纳入 0 / 2 项');
    expect(document.body.querySelectorAll('.gya-preview-card tbody tr')).toHaveLength(0);
    const execute = [...document.body.querySelectorAll<HTMLButtonElement>('.gya-footer-actions button')]
      .find((button) => button.textContent?.includes('重命名 '));
    expect(execute?.disabled).toBe(true);

    await setChecked(includeDirectories, true);
    expect(previewText()).not.toContain('note.txt');
    expect(previewText()).toContain('Folder');
    wrapper.unmount();
  });

  it('does not show type filters or change the selected batch outside current-directory mode', async () => {
    const wrapper = mount(BatchRenamePanel, {
      props: { api: apiFor(), items, directory },
      attachTo: document.body,
    });
    await flushPromises();

    expect(document.body.querySelector('[data-test="batch-rename-scope"]')).toBeNull();
    expect(document.body.querySelectorAll('.gya-preview-card tbody tr')).toHaveLength(2);
    wrapper.unmount();
  });
});
