import { FileType, type DirectoryRef, type GuangyaItem } from '../types';
import type { GuangyaApiLike } from './guangyaApi';

const HOME_PREFIX = '/home/all';
const HOST_ATTRIBUTE = 'data-guangya-tools-entry';

function decodePart(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function parseFolderSegment(segment: string): { id: string; name: string } | null {
  const decoded = decodePart(segment);
  const separator = decoded.indexOf('-');
  if (separator <= 0) return null;
  const id = decoded.slice(0, separator);
  if (!/^\d+$/.test(id)) return null;
  return { id, name: decoded.slice(separator + 1) || '未命名目录' };
}

export function getCurrentDirectory(hash = window.location.hash): DirectoryRef | null {
  const path = hash.replace(/^#/, '').split('?')[0];
  if (path !== HOME_PREFIX && !path.startsWith(`${HOME_PREFIX}/`)) return null;
  const suffix = path.slice(HOME_PREFIX.length).replace(/^\/+/, '');
  const folders = suffix
    ? suffix
        .split('/')
        .map(parseFolderSegment)
        .filter((item): item is { id: string; name: string } => Boolean(item))
    : [];
  const current = folders.at(-1);
  return {
    id: current?.id || '',
    name: current?.name || '全部文件',
    path: folders,
  };
}

const FILE_ROW_SELECTOR = '[data-slot="row"],.swangpan-file-list-table__row,.swangpan-file-list-grid__card';
const SELECTION_CELL_SELECTOR = '[data-ui="file-list-table"][data-slot="selectionCell"],.swangpan-file-list-table__selectionCell';

function selectedContainers(): HTMLElement[] {
  const selectors = [
    '.swangpan-file-list-table__row[data-state="selected"]',
    '.swangpan-file-list-grid__card[data-state="selected"]',
    '[data-ui="file-list-table"][data-slot="row"] [data-ui="checkbox"][data-state="checked"]',
  ];
  const containers = new Set<HTMLElement>();
  for (const node of document.querySelectorAll<HTMLElement>(selectors.join(','))) {
    const container = node.matches(FILE_ROW_SELECTOR)
      ? node
      : node.closest<HTMLElement>(FILE_ROW_SELECTOR);
    if (container && elementIsRendered(container)) containers.add(container);
  }
  return [...containers];
}

export function getSelectedNames(): string[] {
  return selectedContainers()
    .map((container) => {
      const label = container.querySelector<HTMLElement>(
        '.swangpan-file-list-table__label,.swangpan-file-list-grid__label,[data-slot="label"]',
      );
      return (label?.getAttribute('title') || label?.textContent || '').trim();
    })
    .filter(Boolean);
}

export type PageSelectionMode = 'none' | 'partial' | 'all';
export interface PageSelectionSnapshot {
  mode: PageSelectionMode;
  names: string[];
}

export function isNativeSelectAllChecked(): boolean {
  return [...document.querySelectorAll<HTMLElement>(
    `:is(${SELECTION_CELL_SELECTOR}) [data-ui="checkbox"][data-slot="root"][data-state="checked"]`,
  )].some((checkbox) => !checkbox.closest(FILE_ROW_SELECTOR) && elementIsRendered(checkbox));
}

export function getPageSelectionSnapshot(): PageSelectionSnapshot {
  const names = getSelectedNames();
  if (isNativeSelectAllChecked()) return { mode: 'all', names };
  return { mode: names.length ? 'partial' : 'none', names };
}

export function matchSelectedItemsByName(selectedNames: readonly string[], children: readonly GuangyaItem[]): GuangyaItem[] {
  const byName = new Map<string, GuangyaItem[]>();
  for (const child of children) {
    const values = byName.get(child.fileName) || [];
    values.push(child);
    byName.set(child.fileName, values);
  }

  const result: GuangyaItem[] = [];
  const unresolved: string[] = [];
  const ambiguous: string[] = [];
  for (const name of selectedNames) {
    const matches = byName.get(name) || [];
    if (matches.length === 1) result.push(matches[0]);
    else if (matches.length === 0) unresolved.push(name);
    else ambiguous.push(name);
  }
  if (unresolved.length || ambiguous.length || result.length !== selectedNames.length) {
    const details = [
      unresolved.length ? `无法解析：${unresolved.join('、')}` : '',
      ambiguous.length ? `存在同名歧义：${ambiguous.join('、')}` : '',
    ].filter(Boolean).join('；');
    throw new Error(`未能安全解析全部选择项（${details || '选择数量不一致'}），操作已取消`);
  }
  return result;
}

/** Builds a directory item for the current location so tools can target the
 * directory the user is standing in without requiring a file-list selection. */
export function currentDirectoryAsItem(directory: DirectoryRef): GuangyaItem {
  const parents = directory.path.slice(0, -1);
  const parent = parents.at(-1);
  return {
    fileId: directory.id,
    fileName: directory.name,
    fileSize: 0,
    parentId: parent?.id || '',
    parentName: parent?.name || '',
    depth: parents.length,
    dirType: 0,
    resType: 2,
    fileType: FileType.UNKNOWN,
    ext: '',
    fullParentIds: parents.map((entry) => entry.id).join('/'),
    ctime: 0,
    utime: 0,
  };
}

export async function resolveSelectedItems(api: Pick<GuangyaApiLike, 'listAllChildren'>): Promise<GuangyaItem[]> {
  const directory = getCurrentDirectory();
  if (!directory) return [];
  const selection = getPageSelectionSnapshot();
  if (selection.mode === 'none') return [];
  const children = await api.listAllChildren(directory.id);
  return selection.mode === 'all' ? children : matchSelectedItemsByName(selection.names, children);
}

function elementIsRendered(element: HTMLElement): boolean {
  if (!element.isConnected || element.hidden || element.closest('[hidden],[aria-hidden="true"],[inert]')) return false;
  for (let current: HTMLElement | null = element; current; current = current.parentElement) {
    const style = getComputedStyle(current);
    if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' || style.opacity === '0') return false;
  }
  return true;
}

const FILE_ACTION_SELECTOR = [
  'button [aria-label="upload"]',
  'button [aria-label="addfolder"]',
  'button [aria-label="addcloud"]',
].join(',');

function findFileActionButtons(): HTMLButtonElement[] {
  const buttons = new Set<HTMLButtonElement>();
  for (const icon of document.querySelectorAll<HTMLElement>(FILE_ACTION_SELECTOR)) {
    const button = icon.closest<HTMLButtonElement>('button');
    if (button && elementIsRendered(button)) buttons.add(button);
  }
  return [...buttons];
}

/** Returns the left action group where the userscript entry belongs. */
function findToolbar(): HTMLElement | null {
  const existingHost = document.querySelector<HTMLElement>(`[${HOST_ATTRIBUTE}]`);
  const hostParent = existingHost?.parentElement;
  if (hostParent && hostParent !== document.body && elementIsRendered(hostParent)) return hostParent;

  const buttons = [...document.querySelectorAll<HTMLButtonElement>('button')];
  const anchor = buttons.find(button => button.textContent?.trim() === '新建文件夹' && elementIsRendered(button));
  if (anchor?.parentElement) return anchor.parentElement;

  return findFileActionButtons()[0]?.parentElement ?? null;
}

function distanceToAncestor(element: Element, ancestor: Element): number | null {
  let distance = 0;
  for (let current: Element | null = element; current; current = current.parentElement) {
    if (current === ancestor) return distance;
    distance += 1;
  }
  return null;
}

/** Finds only the compact common file-toolbar ancestor. In the live DOM the
 * entry/actions are in a left flex and refresh is in a sibling right flex.
 * Capping both branches prevents a refresh elsewhere in the page shell from
 * becoming eligible merely because it shares a large layout ancestor. The
 * production toolbar currently adds a wrapper around the injected host, so
 * four levels are required from that host to the shared left/right flex. */
function findFileToolbarScope(): HTMLElement | null {
  const anchors: HTMLElement[] = [];
  const host = document.querySelector<HTMLElement>(`[${HOST_ATTRIBUTE}]`);
  if (host && elementIsRendered(host)) anchors.push(host);
  anchors.push(...findFileActionButtons());
  anchors.push(...[...document.querySelectorAll<HTMLButtonElement>('button')]
    .filter(button => button.textContent?.trim() === '新建文件夹' && elementIsRendered(button)));

  for (const anchor of anchors) {
    let depth = 0;
    for (let scope = anchor.parentElement; scope && scope !== document.body && depth < 4; scope = scope.parentElement) {
      depth += 1;
      if (!elementIsRendered(scope)) continue;
      const refresh = [...scope.querySelectorAll<HTMLButtonElement>('button')]
        .find(candidate => isRefreshButton(candidate)
          && isUsableButton(candidate)
          && (distanceToAncestor(candidate, scope) ?? Infinity) <= 4);
      if (refresh) return scope;
    }
  }
  return null;
}

export function createEntryHost(): HTMLElement {
  const existing = document.querySelector<HTMLElement>(`[${HOST_ATTRIBUTE}]`);
  const host = existing || document.createElement('div');
  host.setAttribute(HOST_ATTRIBUTE, 'true');

  const attach = (): void => {
    const toolbar = findToolbar();
    const target = toolbar || document.body;
    if (host.parentElement !== target) target.appendChild(host);
    host.dataset.floating = toolbar ? 'false' : 'true';
  };

  attach();
  const observer = new MutationObserver(() => attach());
  observer.observe(document.documentElement, { childList: true, subtree: true });
  window.addEventListener('hashchange', attach);
  return host;
}

const HISTORY_LOCATION_BRIDGE = Symbol.for('guangya-tools.location-history-bridge.v1');

interface HistoryLocationBridge {
  listeners: Set<() => void>;
  originalPushState: History['pushState'];
  originalReplaceState: History['replaceState'];
  wrappedPushState: History['pushState'];
  wrappedReplaceState: History['replaceState'];
}

type HistoryBridgeWindow = Window & typeof globalThis & { [HISTORY_LOCATION_BRIDGE]?: HistoryLocationBridge };

function subscribeHistoryLocation(target: Window & typeof globalThis, listener: () => void): () => void {
  const marked = target as HistoryBridgeWindow;
  let bridge = marked[HISTORY_LOCATION_BRIDGE];
  if (!bridge) {
    const history = target.history;
    const originalPushState = history.pushState;
    const originalReplaceState = history.replaceState;
    const listeners = new Set<() => void>();
    const notify = (): void => listeners.forEach(next => next());
    const wrappedPushState: History['pushState'] = function (this: History, ...args): void {
      Reflect.apply(originalPushState, this, args);
      notify();
    };
    const wrappedReplaceState: History['replaceState'] = function (this: History, ...args): void {
      Reflect.apply(originalReplaceState, this, args);
      notify();
    };
    history.pushState = wrappedPushState;
    history.replaceState = wrappedReplaceState;
    bridge = { listeners, originalPushState, originalReplaceState, wrappedPushState, wrappedReplaceState };
    marked[HISTORY_LOCATION_BRIDGE] = bridge;
  }
  bridge.listeners.add(listener);
  let subscribed = true;
  return () => {
    if (!subscribed) return;
    subscribed = false;
    bridge!.listeners.delete(listener);
    if (bridge!.listeners.size) return;
    const history = target.history;
    if (history.pushState === bridge!.wrappedPushState) history.pushState = bridge!.originalPushState;
    if (history.replaceState === bridge!.wrappedReplaceState) history.replaceState = bridge!.originalReplaceState;
    if (marked[HISTORY_LOCATION_BRIDGE] === bridge) delete marked[HISTORY_LOCATION_BRIDGE];
  };
}

/** Observes only actual href changes. DOM churn is used as a fallback signal for
 * framework navigation, but identical hrefs never invoke the callback. */
export function observeLocationChanges(
  callback: (href: string, previousHref: string) => void,
  target: Window & typeof globalThis = window,
): () => void {
  let previousHref = target.location.href;
  let frame = 0;
  const check = (): void => {
    frame = 0;
    const href = target.location.href;
    if (href === previousHref) return;
    const previous = previousHref;
    previousHref = href;
    callback(href, previous);
  };
  const schedule = (): void => {
    if (frame) return;
    frame = target.requestAnimationFrame(check);
  };
  const observer = new target.MutationObserver(schedule);
  if (target.document.documentElement) {
    observer.observe(target.document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['data-state', 'checked'],
    });
  }
  const stopHistory = subscribeHistoryLocation(target, schedule);
  target.addEventListener('hashchange', schedule);
  target.addEventListener('popstate', schedule);
  return () => {
    observer.disconnect();
    stopHistory();
    target.removeEventListener('hashchange', schedule);
    target.removeEventListener('popstate', schedule);
    if (frame) target.cancelAnimationFrame(frame);
  };
}

export function observePageState(callback: () => void): () => void {
  let frame = 0;
  const schedule = (): void => {
    if (frame) return;
    frame = window.requestAnimationFrame(() => {
      frame = 0;
      callback();
    });
  };
  const observer = new MutationObserver(schedule);
  observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['data-state', 'checked'],
  });
  window.addEventListener('hashchange', schedule);
  schedule();
  return () => {
    observer.disconnect();
    window.removeEventListener('hashchange', schedule);
    if (frame) window.cancelAnimationFrame(frame);
  };
}

export interface NativeRefreshOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  root?: ParentNode;
}

function isRefreshButton(candidate: HTMLButtonElement): boolean {
  return candidate.title === '刷新'
    || candidate.getAttribute('aria-label') === 'refresh'
    || candidate.getAttribute('aria-label') === '刷新'
    || candidate.textContent?.trim() === '刷新'
    || candidate.querySelector('[aria-label="refresh"],[aria-label="刷新"]') !== null;
}

function isUsableButton(candidate: HTMLButtonElement): boolean {
  return !candidate.disabled
    && candidate.getAttribute('aria-disabled') !== 'true'
    && elementIsRendered(candidate);
}

export function findNativeRefreshButton(root?: ParentNode): HTMLButtonElement | null {
  // Prefer the same file toolbar that owns our entry. This prevents an icon-only
  // refresh elsewhere on the page from being clicked accidentally.
  const toolbar = findFileToolbarScope();
  const scope = root ?? toolbar;
  if (!scope) return null;
  return [...scope.querySelectorAll<HTMLButtonElement>('button')]
    .find(candidate => isRefreshButton(candidate) && isUsableButton(candidate)) ?? null;
}

export function requestNativeRefresh(root?: ParentNode): boolean {
  const button = findNativeRefreshButton(root);
  button?.click();
  return Boolean(button);
}

/** Waits for React's file toolbar to mount without allowing an old controller
 * generation to click a late button after it has been cancelled. */
export function waitAndRequestNativeRefresh(options: NativeRefreshOptions = {}): Promise<boolean> {
  const { signal, root } = options;
  const timeoutMs = options.timeoutMs ?? 2_000;
  if (signal?.aborted) return Promise.resolve(false);
  if (requestNativeRefresh(root)) return Promise.resolve(true);

  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (result: boolean): void => {
      if (settled) return;
      settled = true;
      observer.disconnect();
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };
    const tryRefresh = (): void => {
      if (signal?.aborted) { finish(false); return; }
      const button = findNativeRefreshButton(root);
      if (!button) return;
      // Disconnect atomically before click: the click itself may synchronously
      // mutate the toolbar and must never schedule a duplicate refresh.
      finish(true);
      button.click();
    };
    const onAbort = (): void => finish(false);
    const observer = new MutationObserver(tryRefresh);
    const observeRoot = root instanceof Node ? root : document.documentElement;
    observer.observe(observeRoot, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['disabled', 'aria-disabled', 'aria-hidden', 'hidden', 'inert', 'class', 'style'],
    });
    const timer = setTimeout(() => finish(false), Math.max(0, timeoutMs));
    signal?.addEventListener('abort', onAbort, { once: true });
    // Close the race between the initial lookup and observer installation.
    tryRefresh();
  });
}
