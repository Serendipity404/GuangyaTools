import { afterEach, describe, expect, it, vi } from 'vitest';
import { FileType, type DirectoryRef, type GuangyaItem } from '../types';
import {
  currentDirectoryAsItem,
  findNativeRefreshButton,
  getCurrentDirectory,
  getPageSelectionSnapshot,
  matchSelectedItemsByName,
  observeLocationChanges,
  requestNativeRefresh,
  resolveSelectedItems,
  waitAndRequestNativeRefresh,
} from './pageAdapter';

const originalUrl = window.location.href;
afterEach(() => {
  history.replaceState(null, '', originalUrl);
  document.body.innerHTML = '';
});

const child = (id: string, name: string): GuangyaItem => ({
  fileId: id, fileName: name, fileSize: 0, parentId: '', parentName: '', depth: 1,
  dirType: 0, resType: 2, fileType: FileType.UNKNOWN, ext: '', fullParentIds: '', ctime: 0, utime: 0,
});

function iconButton(label: string): HTMLButtonElement {
  const button = document.createElement('button');
  button.innerHTML = `<span aria-label="${label}"></span>`;
  return button;
}

function fileList(options: { all?: boolean; selectedNames?: string[]; hidden?: boolean } = {}): HTMLElement {
  const list = document.createElement('section');
  list.dataset.ui = 'file-list-table';
  if (options.hidden) list.hidden = true;
  const headerCell = document.createElement('div');
  headerCell.className = 'swangpan-file-list-table__selectionCell';
  headerCell.dataset.ui = 'file-list-table';
  headerCell.dataset.slot = 'selectionCell';
  headerCell.innerHTML = `<label data-ui="checkbox" data-slot="root" data-state="${options.all ? 'checked' : 'unchecked'}"></label>`;
  list.append(headerCell);
  for (const name of options.selectedNames || []) {
    const row = document.createElement('div');
    row.className = 'swangpan-file-list-table__row';
    row.dataset.ui = 'file-list-table';
    row.dataset.slot = 'row';
    row.dataset.state = 'selected';
    row.innerHTML = `<div data-slot="label" title="${name}">${name}</div>`;
    list.append(row);
  }
  return list;
}

describe('page route adapter', () => {
  it('parses the root and nested /home/all hash routes', () => {
    expect(getCurrentDirectory('#/home/all')).toEqual({ id: '', name: '全部文件', path: [] });
    expect(getCurrentDirectory('#/home/all/123-A/456-B-C')).toEqual({
      id: '456',
      name: 'B-C',
      path: [{ id: '123', name: 'A' }, { id: '456', name: 'B-C' }],
    });
  });

  it('returns null outside the all-files page', () => {
    expect(getCurrentDirectory('#/home/video')).toBeNull();
  });

  it('observes pushState/replaceState exactly once per href and ignores DOM-only churn', async () => {
    const callback = vi.fn();
    const originalPushState = history.pushState;
    const originalReplaceState = history.replaceState;
    const stop = observeLocationChanges(callback, window);

    history.pushState(null, '', '/#/home/video');
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    expect(callback).toHaveBeenCalledTimes(1);
    expect(callback.mock.calls[0]?.[0]).toContain('#/home/video');

    document.body.append(document.createElement('div'));
    history.pushState(null, '', '/#/home/video');
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    expect(callback).toHaveBeenCalledTimes(1);

    history.replaceState(null, '', '/#/home/all');
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    expect(callback).toHaveBeenCalledTimes(2);

    stop();
    expect(history.pushState).toBe(originalPushState);
    expect(history.replaceState).toBe(originalReplaceState);
  });

  it('requires every selected display name to resolve exactly once', () => {
    expect(matchSelectedItemsByName(['A'], [child('1', 'A')])).toEqual([child('1', 'A')]);
    expect(() => matchSelectedItemsByName(['missing'], [child('1', 'A')])).toThrow('操作已取消');
    expect(() => matchSelectedItemsByName(['A'], [child('1', 'A'), child('2', 'A')])).toThrow('同名歧义');
  });

  it('detects the rendered header checkbox as full selection instead of counting only virtual rows', () => {
    document.body.append(fileList({ all: true, selectedNames: ['visible-a', 'visible-b'] }));
    expect(getPageSelectionSnapshot()).toEqual({ mode: 'all', names: ['visible-a', 'visible-b'] });
  });

  it('ignores a checked select-all header inside a hidden stale file list', () => {
    document.body.append(
      fileList({ all: true, selectedNames: ['stale'], hidden: true }),
      fileList({ selectedNames: ['active'] }),
    );
    expect(getPageSelectionSnapshot()).toEqual({ mode: 'partial', names: ['active'] });
  });

  it('resolves select-all to every API child, including items missing from the virtual DOM', async () => {
    history.replaceState(null, '', '/#/home/all/123-Current');
    document.body.append(fileList({ all: true, selectedNames: ['visible'] }));
    const children = [child('1', 'visible'), child('2', 'not-rendered'), child('3', 'also-not-rendered')];
    const api = { listAllChildren: vi.fn(async () => children) };

    await expect(resolveSelectedItems(api as never)).resolves.toEqual(children);
    expect(api.listAllChildren).toHaveBeenCalledWith('123');
  });

  it('keeps strict name matching for an ordinary partial selection', async () => {
    history.replaceState(null, '', '/#/home/all/123-Current');
    document.body.append(fileList({ selectedNames: ['B'] }));
    const api = { listAllChildren: vi.fn(async () => [child('1', 'A'), child('2', 'B')]) };

    await expect(resolveSelectedItems(api as never)).resolves.toEqual([child('2', 'B')]);
  });

  it('builds a synthetic directory item for the current location', () => {
    const root: DirectoryRef = { id: '', name: '全部文件', path: [] };
    expect(currentDirectoryAsItem(root)).toEqual({
      fileId: '', fileName: '全部文件', fileSize: 0, parentId: '', parentName: '', depth: 0,
      dirType: 0, resType: 2, fileType: FileType.UNKNOWN, ext: '', fullParentIds: '', ctime: 0, utime: 0,
    });

    const nested: DirectoryRef = { id: '456', name: 'B-C', path: [{ id: '123', name: 'A' }, { id: '456', name: 'B-C' }] };
    expect(currentDirectoryAsItem(nested)).toEqual({
      fileId: '456', fileName: 'B-C', fileSize: 0, parentId: '123', parentName: 'A', depth: 1,
      dirType: 0, resType: 2, fileType: FileType.UNKNOWN, ext: '', fullParentIds: '123', ctime: 0, utime: 0,
    });
  });

  it('finds the real icon-only refresh inside the file toolbar and ignores an unrelated icon', () => {
    const unrelated = iconButton('refresh');
    document.body.append(unrelated);
    const toolbar = document.createElement('div');
    const anchor = document.createElement('button');
    anchor.textContent = '新建文件夹';
    const refresh = iconButton('refresh');
    const click = vi.spyOn(refresh, 'click');
    toolbar.append(anchor, refresh);
    document.body.append(toolbar);

    expect(findNativeRefreshButton()).toBe(refresh);
    expect(requestNativeRefresh()).toBe(true);
    expect(click).toHaveBeenCalledOnce();
  });

  it('finds and clicks refresh in the sibling right group of the live file-toolbar DOM', () => {
    const unrelatedSection = document.createElement('section');
    const unrelated = iconButton('refresh');
    const unrelatedClick = vi.spyOn(unrelated, 'click');
    unrelatedSection.append(unrelated);

    const fileToolbar = document.createElement('div');
    const leftActions = document.createElement('div');
    for (const label of ['upload', 'addfolder', 'addcloud'])
      leftActions.append(iconButton(label));
    const hostWrapper = document.createElement('div');
    const host = document.createElement('div');
    host.setAttribute('data-guangya-tools-entry', 'true');
    hostWrapper.append(host);
    leftActions.append(hostWrapper);

    const rightActions = document.createElement('div');
    const refresh = iconButton('refresh');
    const refreshClick = vi.spyOn(refresh, 'click');
    rightActions.append(refresh);
    fileToolbar.append(leftActions, rightActions);
    document.body.append(unrelatedSection, fileToolbar);

    expect(findNativeRefreshButton()).toBe(refresh);
    expect(requestNativeRefresh()).toBe(true);
    expect(refreshClick).toHaveBeenCalledOnce();
    expect(unrelatedClick).not.toHaveBeenCalled();
  });

  it('rejects hidden, inert, and disabled stale toolbars and supports a toolbar without 新建文件夹', () => {
    const stale = document.createElement('div');
    stale.style.display = 'none';
    const staleAnchor = document.createElement('button');
    staleAnchor.textContent = '新建文件夹';
    const staleRefresh = iconButton('refresh');
    stale.append(staleAnchor, staleRefresh);
    document.body.append(stale);

    const toolbar = document.createElement('div');
    const upload = iconButton('upload');
    const disabled = iconButton('refresh');
    disabled.disabled = true;
    const inert = document.createElement('div');
    inert.setAttribute('inert', '');
    const inertRefresh = iconButton('refresh');
    inert.append(inertRefresh);
    const refresh = iconButton('refresh');
    toolbar.append(upload, disabled, inert, refresh);
    document.body.append(toolbar);

    expect(findNativeRefreshButton()).toBe(refresh);
  });

  it('waits for a late toolbar once and is abortable before mount', async () => {
    const late = waitAndRequestNativeRefresh({ timeoutMs: 500 });
    const toolbar = document.createElement('div');
    const anchor = document.createElement('button');
    anchor.textContent = '新建文件夹';
    const refresh = iconButton('refresh');
    const click = vi.spyOn(refresh, 'click');
    toolbar.append(anchor, refresh);
    document.body.append(toolbar);
    expect(await late).toBe(true);
    expect(click).toHaveBeenCalledOnce();
    toolbar.append(document.createElement('span'));
    await Promise.resolve();
    expect(click).toHaveBeenCalledOnce();

    document.body.innerHTML = '';
    const controller = new AbortController();
    const aborted = waitAndRequestNativeRefresh({ signal: controller.signal, timeoutMs: 500 });
    controller.abort();
    document.body.append(toolbar);
    expect(await aborted).toBe(false);
    expect(click).toHaveBeenCalledOnce();
  });
});
