// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { createCleanupRule, loadCleanerDefaults, saveCleanerDefaults } from '../services/cleanerDefaults';
import CleanerPanel from './CleanerPanel.vue';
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

function useSavedAdvanced() {
  saveCleanerDefaults([createCleanupRule()], { includeRecursive: false, recursive: false });
}

describe('CleanerPanel modal layout', () => {
  it('restores added and disabled rules across immediate close, independently of quick filters and defaults', async () => {
    useSavedAdvanced();
    const open = () => mount(CleanerPanel, { props: { api: {} as never, directory }, attachTo: document.body });
    let wrapper = open();
    button('png').click(); await flushPromises();
    button('添加规则').click(); await flushPromises();
    document.querySelector<HTMLInputElement>('.gya-rule-summary-row input')!.click();
    wrapper.unmount();
    wrapper = open();
    expect(document.querySelectorAll('.gya-rule-summary-row')).toHaveLength(2);
    expect(document.querySelector<HTMLInputElement>('.gya-rule-summary-row input')!.checked).toBe(false);
    expect(loadCleanerDefaults().rules).toHaveLength(1);
    button('快捷清理').click(); await flushPromises();
    button('PNG').click();
    document.querySelector<HTMLInputElement>('.keep-choice input')!.click();
    window.dispatchEvent(new Event('pagehide'));
    wrapper.unmount();
    wrapper = open();
    expect(document.querySelector<HTMLInputElement>('.keep-choice input')!.checked).toBe(false);
    expect(document.querySelector<HTMLInputElement>('[aria-label=文件后缀]')!.value).toBe('txt, png');
    button('高级自定义').click(); await flushPromises();
    expect(document.querySelectorAll('.gya-rule-summary-row')).toHaveLength(2);
    button('恢复已保存').click(); await flushPromises();
    wrapper.unmount();
    wrapper = open();
    expect(document.querySelectorAll('.gya-rule-summary-row')).toHaveLength(1);
    wrapper.unmount();
  });

  it('keeps an empty advanced list after reload until built-in reset is confirmed', async () => {
    useSavedAdvanced();
    const open = () => mount(CleanerPanel, {props: {api: {} as never, directory}, attachTo: document.body});
    let wrapper = open();
    button('删除').click();
    window.dispatchEvent(new Event('pagehide'));
    wrapper.unmount();
    wrapper = open();
    expect(document.querySelector('.gya-rule-list')?.textContent).toContain('还没有清理规则');
    expect(button('扫描文件').disabled).toBe(true);
    button('恢复内置默认').click(); await flushPromises();
    document.querySelector<HTMLButtonElement>('.gya-confirm-submit')!.click(); await flushPromises();
    wrapper.unmount();
    wrapper = open();
    expect(document.querySelector<HTMLInputElement>('.quick-fields [aria-label=文件后缀]')!.value).toBe('txt');
    expect(loadCleanerDefaults().source).toBe('builtin');
    wrapper.unmount();
  });

  it('isolates quick filters, saved defaults and media protection', async () => {
    cleaner.scanCleanup.mockResolvedValue([{item:item('1','unknown',1),ruleIds:[],review:true}]);
    const wrapper = mount(CleanerPanel, {props:{api:{} as never,directory},attachTo:document.body});
    button('TXT').click();
    await flushPromises();
    expect(button('扫描文件').disabled).toBe(true);
    button('PNG').click();
    await flushPromises();
    button('保存为默认').click();
    expect(loadCleanerDefaults().rules[0]).toMatchObject({kind:'quick',pattern:'png'});
    document.querySelector<HTMLInputElement>('.keep-choice input')!.click();
    await flushPromises();
    button('扫描文件').click();
    await flushPromises();
    expect(cleaner.scanCleanup).toHaveBeenCalledWith(expect.anything(),'root',[expect.objectContaining({kind:'keepMedia'})],expect.anything());
    expect(button('将选中项移入回收站').disabled).toBe(true);
    button('高级自定义').click();
    await flushPromises();
    expect(document.querySelector('.gya-results-card')).toBeNull();
    expect(button('扫描文件').disabled).toBe(true);
    wrapper.unmount();
  });

  it('inverts the filtered set across pages and preserves hidden selections', async () => {
    cleaner.scanCleanup.mockResolvedValue(Array.from({length:55},(_,i)=>({item:item(String(i),`${i}.txt`,i),path:i<52?'A':'B',ruleIds:[]})));
    const wrapper = mount(CleanerPanel,{props:{api:{} as never,directory},attachTo:document.body});
    button('扫描文件').click(); await flushPromises();
    const search = document.querySelector<HTMLInputElement>('input[type=search]')!;
    search.value = 'A/'; search.dispatchEvent(new Event('input')); await flushPromises();
    button('反选').click(); await flushPromises();
    expect(document.body.textContent).toContain('筛选外已选 3 项');
    button('下一页').click(); await flushPromises();
    expect(document.querySelectorAll('tbody input:checked')).toHaveLength(0);
    button('清空全部选择').click(); await flushPromises();
    expect(button('将选中项移入回收站').disabled).toBe(true);
    wrapper.unmount();
  });

  it.each(['rename','move','size','type','selection','incomplete','unchanged'])('verifies confirmed entries before trash: %s', async scenario => {
    const original = item('1','ad.txt',10);
    const fresh = {...original};
    if (scenario === 'rename') fresh.fileName = 'new.txt';
    if (scenario === 'move') fresh.parentId = 'elsewhere';
    if (scenario === 'type') fresh.fileType = FileType.VIDEO;
    if (scenario === 'size') fresh.fileSize++;
    const api = {walkDescendants:async()=>({items:[fresh,item('2','new.txt',1)],complete:scenario!=='incomplete'})};
    cleaner.scanCleanup.mockResolvedValue([{item:original,ruleIds:[]}]);
    cleaner.trashCleanupItems.mockResolvedValue({succeeded:[original],failed:[]});
    const wrapper=mount(CleanerPanel,{props:{api:api as never,directory},attachTo:document.body});
    document.querySelector<HTMLInputElement>('.gya-scope input')!.click(); await flushPromises();
    button('扫描文件').click(); await flushPromises();
    button('将选中项移入回收站').click(); await flushPromises();
    if(scenario==='selection') button('全不选').click();
    document.querySelector<HTMLButtonElement>('.gya-confirm-submit')!.click(); await flushPromises();
    if(scenario==='unchanged') expect(cleaner.trashCleanupItems).toHaveBeenCalledWith(expect.anything(),[original],expect.anything());
    else expect(cleaner.trashCleanupItems).not.toHaveBeenCalled();
    wrapper.unmount();
  });
  it('rechecks failed entries and skips unchecked failures on retry', async () => {
    const items = [item('1','a.txt',1),item('2','b.txt',2)];
    cleaner.scanCleanup.mockResolvedValue(items.map(item => ({item,ruleIds:[]})));
    cleaner.trashCleanupItems.mockResolvedValueOnce({succeeded:[],failed:[{items}]})
      .mockResolvedValueOnce({succeeded:[items[1]],failed:[]});
    const api = {listAllChildren:vi.fn().mockResolvedValue(items)};
    const wrapper = mount(CleanerPanel,{props:{api:api as never,directory},attachTo:document.body});
    button('扫描文件').click(); await flushPromises();
    button('将选中项移入回收站').click(); await flushPromises();
    document.querySelector<HTMLButtonElement>('.gya-confirm-submit')!.click(); await flushPromises();
    document.querySelector<HTMLInputElement>('tbody input')!.click(); await flushPromises();
    button('重试失败项（1）').click(); await flushPromises();
    document.querySelector<HTMLButtonElement>('.gya-confirm-submit')!.click(); await flushPromises();
    expect(cleaner.trashCleanupItems).toHaveBeenLastCalledWith(expect.anything(),[items[1]],expect.anything());
    expect(api.listAllChildren).toHaveBeenCalledTimes(3);
    wrapper.unmount();
  });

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
    expect(button('扫描文件').disabled).toBe(false);
    button('扫描文件').click();
    await flushPromises();
    expect(document.body.querySelectorAll('.gya-rule-summary-row')).toHaveLength(5);
    expect(button('扫描文件').disabled).toBe(false);
    button('扫描文件').click();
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
    useSavedAdvanced();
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
    expect(button('扫描文件').disabled).toBe(false);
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
    useSavedAdvanced();
    cleaner.scanCleanup.mockResolvedValue([{ item: item('a', 'a.txt', 1), ruleIds: ['a'] }]);
    const wrapper = mount(CleanerPanel, { props: { api: {} as never, directory }, attachTo: document.body });
    await flushPromises();
    button('扫描文件').click();
    await flushPromises();
    expect(document.body.querySelector('.gya-results-card')).toBeTruthy();
    const toggle = document.body.querySelector('.gya-rule-summary-row input') as HTMLInputElement;
    toggle.click();
    await flushPromises();
    expect(document.body.querySelector('.gya-results-card')).toBeNull();
    expect(button('扫描文件').disabled).toBe(true);
    expect(document.body.querySelector('.gya-panel-footer .gya-danger')).toBeNull();
    toggle.click();
    await flushPromises();
    button('扫描文件').click();
    await flushPromises();
    (document.body.querySelector('.gya-scope input') as HTMLInputElement).click();
    await flushPromises();
    expect(document.body.querySelector('.gya-results-card')).toBeNull();
    expect(document.body.textContent).toContain('请重新扫描');
    button('删除').click();
    await flushPromises();
    expect(document.body.querySelector('.gya-rule-list')?.textContent).toContain('还没有清理规则');
    expect(button('扫描文件').disabled).toBe(true);
    expect(button('保存为默认').disabled).toBe(true);
    wrapper.unmount();
  });

  it('clears preview candidates after a committed edit and blocks writes if configuration changes during confirmation', async () => {
    useSavedAdvanced();
    const candidate = item('a', 'a.txt', 1);
    cleaner.scanCleanup.mockResolvedValue([{ item: candidate, ruleIds: ['a'] }]);
    const wrapper = mount(CleanerPanel, {
      props: { api: { listAllChildren: async () => [candidate] } as never, directory }, attachTo: document.body,
    });
    await flushPromises();
    button('扫描文件').click();
    await flushPromises();
    (document.body.querySelector('.gya-rule-summary') as HTMLButtonElement).click();
    await flushPromises();
    const input = document.body.querySelector('[aria-label="文件后缀"]') as HTMLTextAreaElement;
    input.value = 'log';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await flushPromises();
    expect(document.querySelector('.gya-panel-footer .gya-danger')).toBeNull();
    button('保存修改').click();
    await flushPromises();
    expect(document.body.querySelector('.gya-results-card')).toBeNull();
    button('扫描文件').click();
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
    button('扫描文件').click();
    await flushPromises();
    expect(button('将选中项移入回收站').disabled).toBe(false);

    cleaner.scanCleanup.mockRejectedValueOnce(new Error('读取失败，请重试'));
    button('重新扫描').click();
    await flushPromises();
    expect(document.body.textContent).toContain('读取失败，请重试');
    expect(document.body.querySelector('.gya-results-card')).toBeNull();
    expect(document.body.textContent).not.toContain('扫描完成，命中 1 项');

    cleaner.scanCleanup.mockResolvedValueOnce([]);
    button('扫描文件').click();
    await flushPromises();
    expect(document.body.textContent).toContain('没有符合当前规则的项目');
    expect(document.body.querySelector('.gya-panel-footer .gya-danger')).toBeNull();
    wrapper.unmount();
  });

  it('keeps rule values when default settings are expanded and shows canceled scans', async () => {
    useSavedAdvanced();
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
    button('扫描文件').click();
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
  it('renders the shared drawer with fixed structural regions', () => {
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
    expect(dialog?.closest('.gya-drawer-mask')).toBeTruthy();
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

    button('扫描文件').click();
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
