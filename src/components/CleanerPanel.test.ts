// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { createCleanupRule, loadCleanerDefaults, saveCleanerDefaults } from '../services/cleanerDefaults';
import CleanerPanel from './CleanerPanel.vue';
import panelSource from './CleanerPanel.vue?raw';
import { FileType, type CleanupMatch, type DirectoryRef, type GuangyaItem } from '../types';
import { __resetMonkeyStorage } from '../test/monkeyStub';

const cleaner = vi.hoisted(() => ({
  scanCleanup: vi.fn<() => Promise<CleanupMatch[]>>(),
  trashCleanupItems: vi.fn(),
}));

vi.mock('../services/cleaner', async importOriginal => ({
  ...await importOriginal<typeof import('../services/cleaner')>(),
  scanCleanup: cleaner.scanCleanup,
  trashCleanupItems: cleaner.trashCleanupItems,
}));

vi.mock('../services/pageAdapter', () => ({
  getCurrentDirectory: () => ({ id: 'root', name: 'Root', path: [{ id: 'root', name: 'Root' }] }),
}));

const directory: DirectoryRef = { id: 'root', name: 'Root', path: [{ id: 'root', name: 'Root' }] };

function item(fileId: string, fileName: string, fileSize: number): GuangyaItem {
  return {
    fileId, fileName, fileSize, parentId: 'root', parentName: 'Root', depth: 1,
    dirType: 0, resType: 1, fileType: FileType.DOCUMENT, ext: 'txt', fullParentIds: 'root', ctime: 0, utime: 0,
  };
}

function button(text: string): HTMLButtonElement {
  const found = [...document.body.querySelectorAll('button')].find((entry) => entry.textContent?.trim() === text);
  expect(found, `missing button: ${text}`).toBeTruthy();
  return found as HTMLButtonElement;
}

beforeEach(() => {
  document.body.innerHTML = '';
  __resetMonkeyStorage();
  cleaner.scanCleanup.mockReset();
  cleaner.trashCleanupItems.mockReset();
});

describe('CleanerPanel modal layout', () => {
  it('keeps loaded defaults as summaries and only scans committed unique rules', async () => {
    saveCleanerDefaults([{ ...createCleanupRule('fileName'), pattern: 'literal, name', caseSensitive: true, matchMode: 'equals' }], { includeRecursive: true, recursive: true });
    cleaner.scanCleanup.mockResolvedValue([]);
    const wrapper = mount(CleanerPanel, { props: { api: {} as never, directory }, attachTo: document.body });
    await flushPromises();
    expect(document.body.querySelector('.gya-rule-list')?.textContent).toContain('文件名完整匹配 literal, name · 区分大小写');
    const input = document.body.querySelector('[aria-label="文件后缀"]') as HTMLTextAreaElement;
    input.value = '.PNG jpg txt html PNG';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await flushPromises();
    expect(button('预扫描').disabled).toBe(true);
    expect(button('保存为默认').disabled).toBe(true);
    button('添加规则').click();
    await flushPromises();
    expect(document.body.querySelectorAll('.gya-rule-summary-row')).toHaveLength(5);
    expect(button('预扫描').disabled).toBe(false);
    button('预扫描').click();
    await flushPromises();
    expect(cleaner.scanCleanup).toHaveBeenLastCalledWith(expect.anything(), 'root', expect.arrayContaining([
      expect.objectContaining({ kind: 'suffix', pattern: 'png' }),
      expect.objectContaining({ kind: 'suffix', pattern: 'jpg' }),
      expect.objectContaining({ kind: 'suffix', pattern: 'txt' }),
      expect.objectContaining({ kind: 'suffix', pattern: 'html' }),
      expect.objectContaining({ kind: 'fileName', pattern: 'literal, name', matchMode: 'equals', caseSensitive: true }),
    ]), expect.objectContaining({ recursive: true }));
    expect(loadCleanerDefaults().rules).toHaveLength(1);
    wrapper.unmount();
  });

  it('deduplicates against existing rules and preserves edits until saved or canceled', async () => {
    const wrapper = mount(CleanerPanel, { props: { api: {} as never, directory }, attachTo: document.body });
    await flushPromises();
    const input = document.body.querySelector('[aria-label="文件后缀"]') as HTMLTextAreaElement;
    input.value = 'png jpg txt html';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await flushPromises();
    button('添加规则').click();
    await flushPromises();
    expect(document.body.querySelectorAll('.gya-rule-summary-row')).toHaveLength(4);
    expect(document.body.textContent).toContain('跳过 1 条重复规则');
    const summary = document.body.querySelector('.gya-rule-summary') as HTMLButtonElement;
    summary.click();
    await flushPromises();
    input.value = 'log';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await flushPromises();
    expect(document.body.querySelector('.gya-rule-list')?.textContent).toContain('后缀为 txt');
    expect(button('预扫描').disabled).toBe(true);
    button('取消').click();
    await flushPromises();
    expect(document.body.querySelector('.gya-rule-list')?.textContent).not.toContain('后缀为 log');
    summary.click();
    await flushPromises();
    input.value = 'log';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await flushPromises();
    button('保存修改').click();
    await flushPromises();
    expect(document.body.querySelectorAll('.gya-rule-summary-row')).toHaveLength(4);
    expect(document.body.querySelector('.gya-rule-list')?.textContent).toContain('后缀为 log');
    expect(document.body.querySelector('.gya-rule-list')?.textContent).not.toContain('后缀为 txt');
    button('保存为默认').click();
    await flushPromises();
    expect(loadCleanerDefaults().rules.map(rule => rule.pattern)).toEqual(['log', 'png', 'jpg', 'html']);
    wrapper.unmount();
  });

  it('invalidates scan results after toggles and range changes and supports deleting the last rule', async () => {
    cleaner.scanCleanup.mockResolvedValue([{ item: item('a', 'a.txt', 1), ruleIds: ['a'] }]);
    const wrapper = mount(CleanerPanel, { props: { api: {} as never, directory }, attachTo: document.body });
    await flushPromises();
    button('预扫描').click();
    await flushPromises();
    expect(document.body.querySelector('.gya-results-card')).toBeTruthy();
    const toggle = document.body.querySelector('.gya-rule-summary-row input') as HTMLInputElement;
    toggle.click();
    await flushPromises();
    expect(document.body.querySelector('.gya-results-card')).toBeNull();
    expect(button('预扫描').disabled).toBe(true);
    expect(document.body.querySelector('.gya-panel-footer .gya-danger')).toBeNull();
    toggle.click();
    await flushPromises();
    button('预扫描').click();
    await flushPromises();
    (document.body.querySelector('.gya-scope input') as HTMLInputElement).click();
    await flushPromises();
    expect(document.body.querySelector('.gya-results-card')).toBeNull();
    expect(document.body.textContent).toContain('请重新预扫描');
    button('删除').click();
    await flushPromises();
    expect(document.body.querySelector('.gya-rule-list')?.textContent).toContain('还没有清理规则');
    expect(button('预扫描').disabled).toBe(true);
    expect(button('保存为默认').disabled).toBe(true);
    wrapper.unmount();
  });

  it('clears preview candidates after a committed edit and blocks writes if configuration changes during confirmation', async () => {
    const candidate = item('a', 'a.txt', 1);
    cleaner.scanCleanup.mockResolvedValue([{ item: candidate, ruleIds: ['a'] }]);
    const wrapper = mount(CleanerPanel, {
      props: { api: { listAllChildren: async () => [candidate] } as never, directory }, attachTo: document.body,
    });
    await flushPromises();
    button('预扫描').click();
    await flushPromises();
    (document.body.querySelector('.gya-rule-summary') as HTMLButtonElement).click();
    await flushPromises();
    const input = document.body.querySelector('[aria-label="文件后缀"]') as HTMLTextAreaElement;
    input.value = 'log';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await flushPromises();
    expect(button('将选中项移入回收站').disabled).toBe(true);
    button('保存修改').click();
    await flushPromises();
    expect(document.body.querySelector('.gya-results-card')).toBeNull();
    button('预扫描').click();
    await flushPromises();
    button('将选中项移入回收站').click();
    await flushPromises();
    expect(document.body.querySelector('.gya-confirm-dialog')).toBeTruthy();
    (document.body.querySelector('.gya-scope input') as HTMLInputElement).click();
    await flushPromises();
    (document.body.querySelector('.gya-confirm-submit') as HTMLButtonElement).click();
    await flushPromises();
    expect(cleaner.trashCleanupItems).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain('确认期间规则或扫描范围已变化');
    wrapper.unmount();
  });
  it('shows zero matches explicitly and clears old candidates before a failed rescan', async () => {
    cleaner.scanCleanup.mockResolvedValueOnce([{ item: item('a', 'a.txt', 10), ruleIds: ['rule-a'] }]);
    const wrapper = mount(CleanerPanel, {
      props: { api: {} as never, directory }, attachTo: document.body,
      global: { stubs: { RequestSpeedControl: true, ConfirmDialog: true } },
    });
    button('预扫描').click();
    await flushPromises();
    expect(button('将选中项移入回收站').disabled).toBe(false);

    cleaner.scanCleanup.mockRejectedValueOnce(new Error('读取失败，请重试'));
    button('重新预扫描').click();
    await flushPromises();
    expect(document.body.textContent).toContain('读取失败，请重试');
    expect(document.body.querySelector('.gya-results-card')).toBeNull();
    expect(document.body.textContent).not.toContain('扫描完成，命中 1 项');

    cleaner.scanCleanup.mockResolvedValueOnce([]);
    button('预扫描').click();
    await flushPromises();
    expect(document.body.textContent).toContain('没有符合当前规则的项目');
    expect(document.body.querySelector('.gya-panel-footer .gya-danger')).toBeNull();
    wrapper.unmount();
  });

  it('keeps rule values when default settings are expanded and shows canceled scans', async () => {
    let rejectScan!: (error: Error) => void;
    cleaner.scanCleanup.mockImplementationOnce(() => new Promise((_, reject) => { rejectScan = reject; }));
    const wrapper = mount(CleanerPanel, {
      props: { api: {} as never, directory }, attachTo: document.body,
      global: { stubs: { RequestSpeedControl: true, ConfirmDialog: true } },
    });
    const pattern = document.body.querySelector('[aria-label="文件后缀"]') as HTMLTextAreaElement;
    pattern.value = 'log';
    pattern.dispatchEvent(new Event('input', { bubbles: true }));
    await flushPromises();
    button('添加规则').click();
    await flushPromises();
    const settings = document.body.querySelector('details.gya-settings') as HTMLDetailsElement;
    settings.open = true;
    await flushPromises();
    settings.open = false;
    await flushPromises();
    expect(document.body.querySelector('.gya-rule-list')?.textContent).toContain('后缀为 log');
    button('预扫描').click();
    await flushPromises();
    expect(pattern.disabled).toBe(true);
    button('取消后续操作').click();
    rejectScan(new DOMException('用户取消操作', 'AbortError'));
    await flushPromises();
    expect(document.body.textContent).toContain('已取消后续操作');
    expect(pattern.disabled).toBe(false);
    expect(document.body.querySelector('.gya-results-card')).toBeNull();
    wrapper.unmount();
  });
  it('renders as a centered, height-bounded dialog with fixed structural regions', () => {
    const wrapper = mount(CleanerPanel, {
      props: { api: {} as never, directory },
      attachTo: document.body,
      global: { stubs: { RequestSpeedControl: true, ConfirmDialog: true } },
    });

    const dialog = document.body.querySelector('.gya-panel');
    expect(dialog?.getAttribute('role')).toBe('dialog');
    expect(dialog?.getAttribute('aria-modal')).toBe('true');
    expect(document.body.querySelector('.gya-panel-header')).toBeTruthy();
    expect(document.body.querySelector('.gya-panel-body')).toBeTruthy();
    expect(document.body.querySelector('.gya-panel-footer')).toBeTruthy();
    expect(panelSource).toContain('display:grid;place-items:center');
    expect(panelSource).toContain('max-height:min(900px,calc(100vh - 40px))');
    expect(panelSource).not.toContain('display:flex;justify-content:flex-end');
    wrapper.unmount();
  });

  it('selects every scan result by default and disables trash after selecting none', async () => {
    cleaner.scanCleanup.mockResolvedValue([
      { item: item('a', 'a.txt', 10), ruleIds: ['rule-a'] },
      { item: item('b', 'b.txt', 20), ruleIds: ['rule-a'] },
    ]);
    const wrapper = mount(CleanerPanel, {
      props: { api: {} as never, directory },
      attachTo: document.body,
      global: { stubs: { RequestSpeedControl: true, ConfirmDialog: true } },
    });

    button('预扫描').click();
    await flushPromises();

    expect(cleaner.scanCleanup).toHaveBeenCalledOnce();
    expect(document.body.textContent).toContain('已选 2 项');
    expect(button('将选中项移入回收站').disabled).toBe(false);
    button('全不选').click();
    await flushPromises();
    expect(button('将选中项移入回收站').disabled).toBe(true);
    wrapper.unmount();
  });
});
