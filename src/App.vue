<script setup lang="ts">
import { unsafeWindow } from '$';
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import MasterPlayer from './components/MasterPlayer.vue';
import { openMasterTab, type MasterRequest } from './services/masterPlayer/tab';
import BatchRenamePanel from './components/BatchRenamePanel.vue';
import CleanerPanel from './components/CleanerPanel.vue';
import CloudAddPanel from './components/CloudAddPanel.vue';
import FlattenPanel from './components/FlattenPanel.vue';
import { getAuthContext, onAuthContext, type NetworkBridge } from './services/authCapture';
import { extractCloudAddAccountId } from './services/cloudAddPreferences';
import { GuangyaApi } from './services/guangyaApi';
import { VideoGuangyaApi } from './services/videoGuangyaApi';
import { resolveDirectPlaybackTarget } from './services/videoDirectPlayback';
import {
  copyPlaybackAddress,
  launchPotPlayer,
  navigateToNativePlayer,
  toVideoFileRecord,
} from './services/videoPlayback';
import {
  loadVideoPlaybackSettings,
  saveVideoPlaybackSettings,
  type VideoPlaybackMode,
} from './services/videoPlaybackSettings';
import {
  currentDirectoryAsItem,
  getCurrentDirectory,
  getPageSelectionSnapshot,
  observePageState,
  requestNativeRefresh,
  waitAndRequestNativeRefresh,
} from './services/pageAdapter';
import { createEntryReads } from './services/entryReads';
import { FileType, type DirectoryRef, type GuangyaItem } from './types';
import type { PlaybackCandidate, PlaybackSource, VideoFileRecord } from './types/guangya';
import { thumbnailModes } from './services/videoThumbnailSettings';
import type { ThumbnailMode } from './types/guangya';
import type { VideoThumbnailControllerClient } from './services/videoThumbnailController';

const props = defineProps<{
  thumbnailController?: VideoThumbnailControllerClient;
  networkBridge?: NetworkBridge;
  masterTab?: Promise<MasterRequest | undefined>;
}>();
const api = new GuangyaApi();
let entryReads = createEntryReads(api);
const renameSiblings = ref<GuangyaItem[]>();
const videoApi = new VideoGuangyaApi();
const directory = ref<DirectoryRef | null>(getCurrentDirectory());
const renameSelectedCount = ref(0);
const playableSelectedItem = ref<GuangyaItem | null>(null);
const playbackMode = ref<VideoPlaybackMode>(loadVideoPlaybackSettings().mode);
const playbackResolving = ref(false);
type PlaybackSession = { file: VideoFileRecord; source: PlaybackSource; candidates: PlaybackCandidate[] };
const lastPlayback = ref<PlaybackSession>();
const flattenSelectedCount = ref(0);
const selectionResolving = ref(false);
const selectionFailed = ref(false);
const initialAuthContext = getAuthContext();
const authReady = ref(Boolean(initialAuthContext));
const cloudAddAccountId = ref(extractCloudAddAccountId(initialAuthContext));
const cloudAddOpen = ref(false);
const cleanerOpen = ref(false);
const flattenOpen = ref(false);
const flattenDirectories = ref<GuangyaItem[]>([]);
const flattenCurrentMode = ref(false);
const batchRenameOpen = ref(false);
const batchRenameItems = ref<GuangyaItem[]>([]);
const batchRenameCurrentMode = ref(false);
const resolving = ref<'flatten' | 'rename' | null>(null);
type NoticeTone = 'success' | 'warning' | 'error' | 'info';
interface NoticeState {
  message: string;
  tone: NoticeTone;
  actionLabel?: string;
  action?: () => void;
}
const notice = ref<NoticeState | null>(null);
const videoThumbnailsEnabled = ref(props.thumbnailController?.enabled ?? false);
let stopObserve: (() => void) | undefined;
let stopAuth: (() => void) | undefined;
let stopThumbnailState: (() => void) | undefined;
let stopThumbnailIssues: (() => void) | undefined;
let stopDirectFiles: (() => void) | undefined;
let noticeTimer: ReturnType<typeof setTimeout> | undefined;
let playbackController: AbortController | undefined;
let playbackSelectionKey: string | undefined;
let directVideoFiles: VideoFileRecord[] = [];
let directFileScopeKey = '';
let observedPlaybackScopeKey = playbackScopeKey(directory.value, unsafeWindow.location.href);
let selectionGeneration = 0;
let selectionKey = '';

const visible = computed(() => Boolean(directory.value));
const master = ref<MasterRequest>();
watch(master, value => props.thumbnailController?.setPlaybackActive?.(Boolean(value)));
function leavePage() { master.value = undefined; }
let pendingTab: MasterRequest | undefined;
function startPendingTab() {
  if (!pendingTab || !authReady.value || !directory.value) return;
  const request = pendingTab;
  pendingTab = undefined;
  if (request.account !== cloudAddAccountId.value || request.directory !== directory.value.id) {
    showNotice('播放账号或目录不匹配，请从文件列表重新打开', 'warning');
    return;
  }
  master.value = request;
}
function closeMaster() {
  const tab = master.value?.tab;
  master.value = undefined;
  if (tab) window.close();
}
const playbackModeLabel = computed(() => ({ native: '光鸭原生', potplayer: 'PotPlayer', master: 'Master', 'master-tab': 'Master 新标签页' })[playbackMode.value]);
const playbackTitle = computed(() => {
  if (!authReady.value) return '等待页面鉴权';
  if (selectionResolving.value) return '正在读取选择项';
  if (selectionFailed.value) return '选择项读取失败，请重新选择';
  if (renameSelectedCount.value === 0) return '请先勾选一个视频';
  if (renameSelectedCount.value > 1) return '一次只能播放一个视频';
  if (!playableSelectedItem.value) return '选中的项目不是视频';
  return `使用${playbackModeLabel.value}播放：${playableSelectedItem.value.fileName}`;
});

function selectionSnapshotKey(directoryId: string | undefined): string {
  const selection = getPageSelectionSnapshot();
  const identity = selection.mode === 'all' ? 'all' : `${selection.mode}:${[...selection.names].sort().join('\u0000')}`;
  return `${directoryId ?? 'outside'}:${identity}`;
}

function playbackScopeKey(currentDirectory: DirectoryRef | null, route: string): string {
  return `${route}\n${currentDirectory?.id ?? 'outside'}`;
}

function cancelPlayback(reason: string): void {
  if (lastPlayback.value && notice.value?.action) notice.value = null;
  master.value = undefined;
  lastPlayback.value = undefined;
  playbackController?.abort(new DOMException(reason, 'AbortError'));
  playbackController = undefined;
  playbackSelectionKey = undefined;
  playbackResolving.value = false;
}

function syncDirectFileSubscription(route: string, currentDirectory: DirectoryRef | null): void {
  const nextScopeKey = playbackScopeKey(currentDirectory, route);
  if (nextScopeKey === directFileScopeKey) return;
  stopDirectFiles?.();
  stopDirectFiles = undefined;
  directVideoFiles = [];
  directFileScopeKey = nextScopeKey;
  if (!props.networkBridge || !currentDirectory) return;

  const subscribedScopeKey = nextScopeKey;
  stopDirectFiles = props.networkBridge.subscribe((files) => {
    if (directFileScopeKey === subscribedScopeKey)
      directVideoFiles = files;
  }, { route, directory: currentDirectory.id });
}

function resetDirectFileSubscription(): void {
  stopDirectFiles?.();
  stopDirectFiles = undefined;
  directVideoFiles = [];
  directFileScopeKey = '';
}

async function syncSelectionSummary(key: string, originDirectoryId: string, generation: number): Promise<void> {
  selectionResolving.value = true;
  selectionFailed.value = false;
  renameSelectedCount.value = 0;
  flattenSelectedCount.value = 0;
  playableSelectedItem.value = null;
  try {
    const { selected } = await entryReads.readSelection();
    if (generation !== selectionGeneration
      || directory.value?.id !== originDirectoryId
      || selectionSnapshotKey(directory.value?.id) !== key) return;
    renameSelectedCount.value = selected.length;
    flattenSelectedCount.value = selected.filter((item) => item.resType === 2).length;
    const only = selected.length === 1 ? selected[0] : undefined;
    playableSelectedItem.value = only?.resType === 1 && only.fileType === FileType.VIDEO ? only : null;
  } catch (error) {
    if (generation !== selectionGeneration || directory.value?.id !== originDirectoryId) return;
    selectionFailed.value = true;
    renameSelectedCount.value = 0;
    flattenSelectedCount.value = 0;
    playableSelectedItem.value = null;
    showNotice(`选择数量读取失败：${error instanceof Error ? error.message : String(error)}；请点击工具按钮重新读取`, 'warning');
  } finally {
    if (generation === selectionGeneration) selectionResolving.value = false;
  }
}

function syncPageState(): void {
  const nextDirectory = getCurrentDirectory();
  const nextRoute = unsafeWindow.location.href;
  const nextPlaybackScopeKey = playbackScopeKey(nextDirectory, nextRoute);
  const directoryChanged = directory.value?.id !== nextDirectory?.id;
  const playbackScopeChanged = observedPlaybackScopeKey !== nextPlaybackScopeKey;
  if (playbackScopeChanged) {
    cancelPlayback('目录或页面已经变化');
    videoApi.clearEphemeralUrls();
  }
  if (directoryChanged) {
    closeMore();
    cloudRefresh?.abort();
    playableSelectedItem.value = null;
    if (cloudAddOpen.value || cleanerOpen.value || flattenOpen.value || batchRenameOpen.value) {
      cloudAddOpen.value = false;
      cleanerOpen.value = false;
      flattenOpen.value = false;
      batchRenameOpen.value = false;
      showNotice('目录已经变化，进行中的工具操作已取消，请重新选择', 'warning');
    }
  }
  directory.value = nextDirectory;
  startPendingTab();
  observedPlaybackScopeKey = nextPlaybackScopeKey;
  syncDirectFileSubscription(nextRoute, nextDirectory);

  const key = selectionSnapshotKey(nextDirectory?.id);
  if (key === selectionKey) return;
  if (playbackSelectionKey !== undefined || lastPlayback.value)
    cancelPlayback('选择项已经变化');
  selectionKey = key;
  entryReads = createEntryReads(api);
  const generation = ++selectionGeneration;
  const selection = getPageSelectionSnapshot();
  if (!nextDirectory || selection.mode === 'none' || !authReady.value) {
    selectionResolving.value = false;
    selectionFailed.value = false;
    renameSelectedCount.value = 0;
    flattenSelectedCount.value = 0;
    playableSelectedItem.value = null;
    return;
  }
  void syncSelectionSummary(key, nextDirectory.id, generation);
}

function showNotice(
  message: string,
  tone: NoticeTone = 'info',
  action?: { label: string; run: () => void },
): void {
  notice.value = {
    message,
    tone,
    actionLabel: action?.label,
    action: action?.run,
  };
  if (noticeTimer) clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { notice.value = null; }, action ? 12_000 : 5_000);
}

function runNoticeAction(): void {
  const action = notice.value?.action;
  if (!action) return;
  action();
}

function retrySelectionSummary(): void {
  if (selectionResolving.value) return;
  selectionKey = '';
  syncPageState();
}

const moreOpen = ref(false);
const moreButton = ref<HTMLButtonElement>();
const tools = ref<HTMLElement>();
function dismissMore(event: Event): void {
  if (event.target !== moreButton.value && !tools.value?.contains(event.target as Node)) moreOpen.value = false;
}
async function openMoreWithKeyboard(): Promise<void> {
  moreOpen.value = true;
  await nextTick();
  const menu = tools.value;
  if (!menu || !moreOpen.value) return;
  const root = getComputedStyle(menu).display === 'contents' ? menu.querySelector('.gya-options') : menu;
  root?.querySelector<HTMLElement>('button:enabled, select:enabled')?.focus();
}
function closeMore(): void {
  if (moreOpen.value) moreButton.value?.focus();
  moreOpen.value = false;
}
function handleFlattenClick(): void {
  closeMore();
  if (selectionFailed.value) retrySelectionSummary();
  else void openFlatten();
}

function handleBatchRenameClick(): void {
  closeMore();
  if (selectionFailed.value) retrySelectionSummary();
  else void openBatchRename();
}

async function openFlatten(): Promise<void> {
  const originDirectoryId = directory.value?.id;
  if (originDirectoryId === undefined) return;
  const scope = entryReads;
  resolving.value = 'flatten';
  try {
    const { selected } = await scope.readSelection();
    if (scope !== entryReads) return;
    if (directory.value?.id !== originDirectoryId || getCurrentDirectory()?.id !== originDirectoryId) {
      showNotice('目录已经变化，请重新选择项目后重试', 'warning');
      return;
    }
    const folders = selected.filter((item) => item.resType === 2);
    if (folders.length) {
      flattenDirectories.value = folders;
      flattenCurrentMode.value = false;
      flattenOpen.value = true;
      return;
    }
    if (selected.length) {
      showNotice('请选择目录，文件项不会参与解散；不勾选目录时解散当前目录的子目录', 'warning');
      return;
    }
    const current = getCurrentDirectory();
    if (!current) {
      showNotice('未能读取当前目录，请刷新页面后重试', 'warning');
      return;
    }
    const children = await scope.listAllChildren(current.id);
    if (scope !== entryReads) return;
    if (directory.value?.id !== originDirectoryId || getCurrentDirectory()?.id !== originDirectoryId) {
      showNotice('目录已经变化，请重新选择项目后重试', 'warning');
      return;
    }
    if (!children.some((child) => child.resType === 2)) {
      showNotice('当前目录没有子目录，无需解散', 'info');
      return;
    }
    flattenDirectories.value = [currentDirectoryAsItem(current)];
    flattenCurrentMode.value = true;
    flattenOpen.value = true;
  } catch (error) {
    showNotice(error instanceof Error ? error.message : String(error), 'error');
  } finally {
    resolving.value = null;
  }
}

function changePlaybackMode(event: Event): void {
  const select = event.target as HTMLSelectElement;
  const mode = select.value;
  if (mode !== 'native' && mode !== 'potplayer' && mode !== 'master' && mode !== 'master-tab') {
    select.value = playbackMode.value;
    const session = lastPlayback.value;
    if (!session || playbackResolving.value) return;
    if (mode === 'copy') copyAddress(session.source.url);
    else if (mode === 'open-native') navigateToNativePlayer(session.file.fileId);
    else {
      const candidate = mode === 'refresh'
        ? session.candidates.find(entry => entry.resource.gcid === session.source.resource.gcid)
        : session.candidates[Number(mode)];
      if (candidate) void playVideoFile(session.file, selectionKey, { session, candidate });
    }
    return;
  }
  cancelPlayback('已切换播放器');
  playbackMode.value = mode;
  const result = saveVideoPlaybackSettings(mode);
  showNotice(
    result.persisted
      ? `默认播放器已切换为 ${playbackModeLabel.value}`
      : `已切换为 ${playbackModeLabel.value}，但设置保存失败`,
    result.persisted ? 'success' : 'warning',
  );
}

function copyAddress(url: string): void {
  try {
    copyPlaybackAddress(url);
    showNotice('临时播放地址已复制，请尽快粘贴到 PotPlayer 打开', 'success');
  } catch {
    showNotice('复制失败，请检查剪贴板权限', 'error');
  }
}
function offerPlaybackAddress(url: string, message: string, tone: NoticeTone): void {
  showNotice(message, tone, { label: '复制播放地址', run: () => copyAddress(url) });
}

function playbackQualityLabel(source: Pick<PlaybackSource, 'resource'>): string {
  if (source.resource.isOrigin === true) return '原画';
  const height = source.resource.height
    ?? Number(source.resource.mediaName?.match(/(?:^|\D)(\d{3,4})p(?:\D|$)/i)?.[1]);
  return Number.isFinite(height) && height > 0 ? `${height}P` : '分辨率未知';
}

async function playVideoFile(file: VideoFileRecord, requiredSelectionKey?: string,
  retry?: { session: PlaybackSession; candidate: PlaybackCandidate }): Promise<void> {
  const originScopeKey = observedPlaybackScopeKey;
  if (!directory.value || !authReady.value) return;

  cancelPlayback('已开始播放另一个视频');
  if (playbackMode.value === 'master' || playbackMode.value === 'master-tab') {
    const request = { file, directory: directory.value.id, account: cloudAddAccountId.value ?? undefined };
    if (playbackMode.value === 'master-tab') {
      try { if (openMasterTab(request)) return; } catch { /* fall back to the inline player */ }
      showNotice('无法打开独立标签页，已在当前页播放', 'warning');
    }
    master.value = request;
    return;
  }
  if (playbackMode.value === 'native') {
    navigateToNativePlayer(file.fileId);
    return;
  }

  const controller = new AbortController();
  playbackController = controller;
  playbackSelectionKey = requiredSelectionKey;
  playbackResolving.value = true;
  try {
    const source = retry
      ? { ...await videoApi.getPlaybackSourceForCandidate(file, retry.candidate, controller.signal, true), candidates: retry.session.candidates }
      : await videoApi.getBestPlaybackSource(file, controller.signal);
    if (controller.signal.aborted) return;
    const selectionChanged = requiredSelectionKey !== undefined
      && (selectionKey !== requiredSelectionKey || selectionSnapshotKey(directory.value?.id) !== requiredSelectionKey);
    if (observedPlaybackScopeKey !== originScopeKey || selectionChanged) {
      showNotice(selectionChanged ? '选择项已经变化，已取消播放' : '目录或页面已经变化，已取消播放', 'warning');
      return;
    }
    lastPlayback.value = { file, source, candidates: source.candidates ?? [] };
    try {
      launchPotPlayer(source.url);
      offerPlaybackAddress(source.url, `已请求使用 PotPlayer 打开（${playbackQualityLabel(source)}）。如未唤起或播放失败，可从播放菜单重试`, 'success');
    } catch (error) {
      offerPlaybackAddress(
        source.url,
        `未能唤起 PotPlayer：${error instanceof Error ? error.message : String(error)}`,
        'warning',
      );
    }
  } catch (error) {
    if (controller.signal.aborted || (error instanceof DOMException && error.name === 'AbortError')) return;
    if (retry) lastPlayback.value = retry.session;
    showNotice(`获取最高可用画质播放地址失败：${error instanceof Error ? error.message : String(error)}`, 'error');
  } finally {
    if (playbackController === controller) {
      playbackController = undefined;
      playbackSelectionKey = undefined;
      playbackResolving.value = false;
    }
  }
}

async function playSelectedVideo(): Promise<void> {
  const item = playableSelectedItem.value;
  const originDirectoryId = directory.value?.id;
  const originSelectionKey = selectionKey;
  if (!item || originDirectoryId === undefined || playbackResolving.value) return;
  if (selectionSnapshotKey(originDirectoryId) !== originSelectionKey) {
    showNotice('选择项已经变化，请重新选择视频', 'warning');
    selectionKey = '';
    syncPageState();
    return;
  }
  await playVideoFile(toVideoFileRecord(item), originSelectionKey);
}

function blockNativeFileClick(event: MouseEvent): void {
  event.preventDefault();
  event.stopPropagation();
  event.stopImmediatePropagation();
}

function handleDirectPlaybackClick(event: MouseEvent): void {
  const target = resolveDirectPlaybackTarget(event, directVideoFiles);
  if (target.kind === 'ignored') return;
  blockNativeFileClick(event);

  if (target.kind === 'ambiguous') {
    showNotice(`存在同名视频“${target.fileName}”，无法安全确定要播放的文件`, 'warning');
    return;
  }
  if (target.kind === 'unavailable') {
    showNotice(`视频“${target.fileName}”的列表信息尚未就绪，请稍后重试`, 'warning');
    return;
  }
  if (!authReady.value) {
    showNotice('等待光鸭网盘会话初始化，请稍后重试', 'warning');
    return;
  }
  if (!directory.value) {
    showNotice('未能读取当前目录，请刷新页面后重试', 'warning');
    return;
  }
  void playVideoFile(target.file);
}

async function openBatchRename(): Promise<void> {
  const originDirectoryId = directory.value?.id;
  if (originDirectoryId === undefined) return;
  const scope = entryReads;
  resolving.value = 'rename';
  try {
    const selection = getPageSelectionSnapshot();
    const { selected, siblings } = selection.mode === 'none' ? { selected: [], siblings: undefined } : await scope.readSelection();
    if (scope !== entryReads) return;
    if (directory.value?.id !== originDirectoryId || getCurrentDirectory()?.id !== originDirectoryId) {
      showNotice('目录已经变化，请重新选择项目后重试', 'warning');
      return;
    }
    if (selected.length) {
      renameSiblings.value = siblings;
      batchRenameItems.value = selected;
      batchRenameCurrentMode.value = false;
      batchRenameOpen.value = true;
      return;
    }
    if (selection.mode !== 'none') {
      showNotice('未能读取选择项，请重新勾选文件或目录后重试', 'warning');
      return;
    }
    const children = await scope.listAllChildren(originDirectoryId);
    if (scope !== entryReads) return;
    if (directory.value?.id !== originDirectoryId || getCurrentDirectory()?.id !== originDirectoryId) {
      showNotice('目录已经变化，请重新选择项目后重试', 'warning');
      return;
    }
    if (!children.length) {
      showNotice('当前目录没有可重命名的文件或文件夹', 'info');
      return;
    }
    renameSiblings.value = undefined;
    batchRenameItems.value = children;
    batchRenameCurrentMode.value = true;
    batchRenameOpen.value = true;
  } catch (error) {
    showNotice(`批量重命名读取失败：${error instanceof Error ? error.message : String(error)}`, 'error');
  } finally {
    resolving.value = null;
  }
}

let cloudRefresh: AbortController | undefined;
async function finishCloudAdd(destinations: Array<{ id: string; path: string }>): Promise<void> {
  cloudAddOpen.value = false;
  if (!destinations.some(folder => folder.id === directory.value?.id)) {
    showNotice(`任务已提交，保存到 ${destinations.map(folder => folder.path).join('、')}`, 'success');
    return;
  }
  cloudRefresh?.abort();
  const controller = new AbortController();
  cloudRefresh = controller;
  const refreshed = await waitAndRequestNativeRefresh({ signal: controller.signal });
  if (controller.signal.aborted) return;
  cloudRefresh = undefined;
  showNotice(refreshed ? '任务已提交，文件可能稍后出现' : '任务已提交，请手动刷新文件列表',
    refreshed ? 'success' : 'warning');
}

function viewCloudAddTasks(): void {
  cloudAddOpen.value = false;
  window.location.hash = '#/transfer/cloud';
}

function handleCompleted(): void {
  const refreshed = requestNativeRefresh();
  showNotice(
    refreshed ? '操作完成，已请求页面重新拉取' : '操作完成，请手动刷新文件列表',
    refreshed ? 'success' : 'warning',
  );
}

const thumbnailMode = ref<ThumbnailMode>(props.thumbnailController?.mode ?? 'mixed');
function changeThumbnailMode(event: Event) {
  const mode = (event.target as HTMLSelectElement).value as ThumbnailMode;
  thumbnailMode.value = mode;
  if (!props.thumbnailController?.setMode?.(mode)) showNotice('缩略图模式保存失败，刷新后可能恢复原设置', 'warning');
}
function toggleVideoThumbnails(): void {
  const next = !videoThumbnailsEnabled.value;
  const result = props.thumbnailController?.setEnabled(next);
  videoThumbnailsEnabled.value = props.thumbnailController?.enabled ?? next;
  if (result && !result.persisted)
    showNotice(`视频缩略图已${result.enabled ? '开启' : '关闭'}，但设置保存失败；刷新页面后可能恢复原状态`, 'warning');
  else
    showNotice(`视频缩略图已${videoThumbnailsEnabled.value ? '开启' : '关闭'}`, 'success');
}

onMounted(() => {
  window.addEventListener('pagehide', leavePage);
  void props.masterTab?.then(request => {
    if (!request) return showNotice('播放请求已过期，请重新打开', 'warning');
    pendingTab = request;
    startPendingTab();
  });
  stopObserve = observePageState(syncPageState);
  stopAuth = onAuthContext((context) => {
    const wasAuthReady = authReady.value;
    const previousAccountId = cloudAddAccountId.value;
    const nextAccountId = extractCloudAddAccountId(context);
    const accountChanged = previousAccountId !== nextAccountId;
    if (previousAccountId && accountChanged) {
      cloudRefresh?.abort();
      closeMore();
      cloudAddOpen.value = false;
      batchRenameOpen.value = cleanerOpen.value = flattenOpen.value = false;
      renameSiblings.value = undefined;
      batchRenameItems.value = [];
      cancelPlayback('登录账号已经变化');
      playableSelectedItem.value = null;
      videoApi.clearEphemeralUrls();
      resetDirectFileSubscription();
    }
    cloudAddAccountId.value = nextAccountId;
    authReady.value = true;
    startPendingTab();
    if (!wasAuthReady || accountChanged) {
      selectionKey = '';
      syncPageState();
    }
  });
  document.addEventListener('pointerdown', dismissMore, true);
  document.addEventListener('focusin', dismissMore, true);
  document.addEventListener('click', handleDirectPlaybackClick, true);
  syncPageState();
  stopThumbnailState = props.thumbnailController?.subscribe((enabled) => { videoThumbnailsEnabled.value = enabled; });
  stopThumbnailIssues = props.thumbnailController?.subscribeIssues(() => {
    showNotice('视频缩略图已开启，但自动刷新失败；请手动刷新文件列表', 'warning');
  });
});
onBeforeUnmount(() => {
  window.removeEventListener('pagehide', leavePage);
  if (master.value) props.thumbnailController?.setPlaybackActive?.(false);
  cloudRefresh?.abort();
  entryReads = createEntryReads(api);
  selectionGeneration += 1;
  selectionResolving.value = false;
  cancelPlayback('页面组件已卸载');
  videoApi.clearEphemeralUrls();
  document.removeEventListener('pointerdown', dismissMore, true);
  document.removeEventListener('focusin', dismissMore, true);
  document.removeEventListener('click', handleDirectPlaybackClick, true);
  resetDirectFileSubscription();
  stopObserve?.();
  stopAuth?.();
  stopThumbnailState?.();
  stopThumbnailIssues?.();
  if (noticeTimer) clearTimeout(noticeTimer);
});
</script>

<template>
  <MasterPlayer v-if="master" :thumbnails-enabled="videoThumbnailsEnabled" :request="master" :api="videoApi" :files="directVideoFiles"
    :list="entryReads.listAllChildren" @close="closeMaster" />
  <div v-if="visible" class="gya-entry" @keydown.esc="closeMore">
    <button
      data-test="cloud-add-button"
      :disabled="!authReady || !cloudAddAccountId"
      title="添加链接或 BT，并快速选择最近使用的保存文件夹"
      @click="cloudAddOpen = true"
    >快捷云添</button>
    <button ref="moreButton" class="gya-more" :aria-expanded="moreOpen"
      @keydown.down.prevent="openMoreWithKeyboard" @click="moreOpen = !moreOpen">更多 ▾</button>
    <div ref="tools" class="gya-tools" :class="{ 'is-open': moreOpen }">
      <button class="gya-rename" :disabled="!authReady || selectionResolving || selectionFailed || Boolean(resolving)"
        :title="renameSelectedCount ? '批量修改选中项名称' : '批量修改当前目录的直接子项名称'"
        @click="handleBatchRenameClick">批量重命名</button>
      <div class="gya-play-control" :title="playbackTitle">
        <button
          data-test="video-play-button"
          :disabled="!authReady || selectionResolving || selectionFailed || !playableSelectedItem || playbackResolving"
          @click="playSelectedVideo"
        >{{ playbackResolving ? '获取播放地址中…' : `播放（${playbackModeLabel}）` }}</button>
        <select
          data-test="video-playback-mode"
          :value="playbackMode"
          :disabled="playbackResolving"
          :class="{ 'has-source': lastPlayback }"
          :aria-label="lastPlayback ? '播放选项和备用画质' : '默认视频播放器'"
          :title="lastPlayback ? '播放失败？可换画质、重新取址或用原生播放器打开' : '选择默认播放器，之后单击视频即可播放'"
          @change="changePlaybackMode"
        >
          <optgroup label="默认播放器">
            <option value="master">Master 播放 · 当前页</option>
            <option value="master-tab">Master 播放 · 新标签页</option>
            <option value="native">光鸭原生播放器</option>
            <option value="potplayer">PotPlayer（最高可用画质）</option>
          </optgroup>
          <optgroup v-if="lastPlayback" :label="`刚才播放 · ${lastPlayback.file.fileName}`">
            <option value="refresh">重新获取地址并播放</option>
            <option value="copy">复制临时地址</option>
            <option value="open-native">用原生播放器打开</option>
          </optgroup>
          <optgroup v-if="lastPlayback && lastPlayback.candidates.length > 1" label="换个画质">
            <option v-for="(candidate, index) in lastPlayback.candidates" :key="candidate.resource.gcid"
              :disabled="candidate.resource.gcid === lastPlayback.source.resource.gcid" :value="String(index)">
              {{ playbackQualityLabel(candidate) }} · {{ candidate.resource.info?.videoCodec || candidate.kind.toUpperCase() }}
            </option>
          </optgroup>
        </select>
      </div>
      <div v-show="moreOpen" class="gya-options">
        <small>文件管理</small>
        <button :disabled="!authReady" title="按规则扫描并移入回收站" @click="closeMore(); cleanerOpen = true">清理文件</button>
        <button :disabled="!authReady || selectionResolving || selectionFailed || Boolean(resolving)"
          title="预检查后将子目录内容移到目标目录" @click="handleFlattenClick">解散子目录</button>
        <small>视频设置</small>
        <button
          class="gya-video-toggle"
          :aria-pressed="videoThumbnailsEnabled"
          title="视频缩略图默认关闭；开启后仅加载可见视频"
          @click="toggleVideoThumbnails"
        >视频缩略图：{{ videoThumbnailsEnabled ? '开' : '关' }}</button>
        <label class="gya-thumbnail-mode">提帧
          <select aria-label="缩略图提帧模式" :value="thumbnailMode" @change="changeThumbnailMode"
            title="仅影响列表和网格缩略图。仅 FFmpeg 模式需要直链，不处理 HLS。">
            <option v-for="(label, mode) in thumbnailModes" :key="mode" :value="mode">{{ label }}</option>
          </select>
        </label>
      </div>
    </div>
    <span v-if="!authReady" class="gya-auth">等待页面鉴权…</span>
    <button v-else-if="selectionFailed" class="gya-retry" @click="retrySelectionSummary">重新读取选择</button>
    <span v-else class="gya-scope" role="status">{{ selectionResolving || resolving ? '读取中…' : renameSelectedCount ? `已选 ${renameSelectedCount} 项 · ${flattenSelectedCount} 个目录` : '当前目录' }}</span>
    <Transition name="gya-notice">
      <div
        v-if="notice"
        class="gya-notice"
        :data-tone="notice.tone"
        role="status"
        aria-live="polite"
      >
        <span class="gya-notice__icon" aria-hidden="true">
          {{ notice.tone === 'success' ? '✓' : notice.tone === 'warning' ? '!' : notice.tone === 'error' ? '×' : 'i' }}
        </span>
        <span class="gya-notice__message">{{ notice.message }}</span>
        <button
          v-if="notice.action"
          type="button"
          class="gya-notice__action"
          @click="runNoticeAction"
        >{{ notice.actionLabel }}</button>
      </div>
    </Transition>
  </div>

  <CloudAddPanel
    v-if="cloudAddOpen && directory && cloudAddAccountId"
    :api="api"
    :directory="directory"
    :account-id="cloudAddAccountId"
    @close="cloudAddOpen = false"
    @finished="finishCloudAdd"
    @view-tasks="viewCloudAddTasks"
  />
  <CleanerPanel v-if="cleanerOpen && directory" :api="api" :directory="directory" @close="cleanerOpen = false" @completed="handleCompleted" />
  <FlattenPanel v-if="flattenOpen && directory" :api="api" :directories="flattenDirectories" :origin-directory-id="directory.id" :current-directory-mode="flattenCurrentMode" @close="flattenOpen = false" @completed="handleCompleted" />
  <BatchRenamePanel v-if="batchRenameOpen && directory" :api="api" :items="batchRenameItems" :initial-siblings="renameSiblings" :directory="directory" :current-directory-mode="batchRenameCurrentMode" @close="batchRenameOpen = false" @completed="handleCompleted" />
</template>

<style scoped>
.gya-entry .gya-more{order:1}
.gya-entry .gya-play-control select optgroup{font-size:14px;font-weight:600}
.gya-entry .gya-play-control select.has-source{background:#fff7ed;color:#c2410c;border-color:#fdba74}
.gya-entry .gya-play-control .has-source option{color:#334155;background:#fff}
.gya-scope,.gya-retry{order:2;color:#64748b;font-size:12px}
.gya-tools{display:contents}
.gya-rename,.gya-options button{font:inherit;color:#334155;background:white;border:1px solid #cbd5e1;border-radius:6px;min-height:34px;padding:6px 10px;cursor:pointer}
.gya-tools button:disabled{opacity:.5;cursor:not-allowed}
.gya-options,.gya-tools.is-open{box-sizing:border-box;background:white;border:1px solid #e2e8f0;border-radius:10px;box-shadow:0 6px 22px #0f172a1a;padding:6px}
.gya-options{position:absolute;top:calc(100% + 6px);right:0;width:184px;display:grid}
.gya-thumbnail-mode{display:flex;align-items:center;gap:6px;margin:4px 8px 6px;color:#475569;white-space:nowrap}
.gya-thumbnail-mode select{font:inherit;min-width:0;flex:1;padding:5px 2px;border:1px solid #cbd5e1;border-radius:6px;background:white;color:#334155;cursor:pointer}
.gya-options button{text-align:left;border:0}
.gya-options small{padding:8px 10px 4px;color:#64748b}
.gya-tools button:enabled:hover{background:#f1f5f9}
@media(max-width:1100px){
  .gya-entry.gya-entry{
    position:fixed;right:12px;bottom:max(12px,env(safe-area-inset-bottom));z-index:1000;
    max-width:calc(100vw - 24px);box-sizing:border-box;justify-content:flex-end;
    background:white;padding:6px;border:1px solid #e2e8f0;border-radius:12px;
    box-shadow:0 4px 18px #0f172a1a;
  }
  .gya-tools{display:none}
  .gya-tools.is-open{display:grid;gap:4px;position:absolute;bottom:calc(100% + 6px);right:0;width:200px;max-height:calc(100dvh - 116px);overflow:auto}
  .gya-options{position:static;width:auto;padding:0;border:0;box-shadow:none}
  .gya-rename{text-align:left;border:0}
  .gya-play-control button{flex:1}
}
.gya-entry{display:inline-flex;flex-wrap:wrap;align-items:center;gap:6px;margin-left:8px;font:13px/1.4 system-ui,-apple-system,"Segoe UI",sans-serif;position:relative;z-index:20}.gya-entry>button{box-sizing:border-box;min-height:34px;border:1px solid #cbd5e1;background:#fff;color:#334155;border-radius:6px;padding:7px 10px;cursor:pointer;white-space:nowrap}.gya-entry>button:first-child{border-color:#fdba74;background:#fff7ed;color:#c2410c}.gya-entry :is(button,select):focus-visible{outline:3px solid #fb923c55;outline-offset:2px}.gya-entry>button:not(:disabled):hover{background:#f8fafc;border-color:#94a3b8}.gya-entry>button:disabled{opacity:.5;cursor:not-allowed}.gya-entry>.gya-video-toggle[aria-pressed="true"]{border-color:#22c55e;background:#f0fdf4;color:#15803d}.gya-auth{font-size:12px;color:#64748b}.gya-play-control{display:inline-flex;align-items:stretch}.gya-play-control button,.gya-play-control select{box-sizing:border-box;min-height:34px;border:1px solid #cbd5e1;background:#fff;color:#334155;cursor:pointer}.gya-play-control button{border-radius:7px 0 0 7px;padding:7px 10px;white-space:nowrap}.gya-play-control select{max-width:34px;border-left:0;border-radius:0 7px 7px 0;padding:0 4px;font-size:0}.gya-play-control select option{font-size:13px}.gya-play-control button:disabled,.gya-play-control select:disabled{opacity:.5;cursor:not-allowed}

.gya-notice{
  position:fixed;
  top:22px;
  left:50%;
  z-index:2147483646;
  display:flex;
  align-items:center;
  gap:10px;
  width:max-content;
  max-width:min(520px,calc(100vw - 32px));
  box-sizing:border-box;
  padding:12px 16px 12px 12px;
  border:1px solid rgba(255,255,255,.28);
  border-radius:14px;
  color:#fff;
  background:linear-gradient(135deg,rgba(30,41,59,.96),rgba(15,23,42,.98));
  box-shadow:0 14px 38px rgba(15,23,42,.26),0 3px 10px rgba(15,23,42,.18),inset 0 1px 0 rgba(255,255,255,.16);
  backdrop-filter:blur(12px);
  -webkit-backdrop-filter:blur(12px);
  transform:translateX(-50%);
  pointer-events:none;
}
.gya-notice[data-tone="success"]{background:linear-gradient(135deg,rgba(5,150,105,.97),rgba(4,120,87,.98));box-shadow:0 14px 38px rgba(5,150,105,.24),0 3px 10px rgba(6,78,59,.2),inset 0 1px 0 rgba(255,255,255,.18)}
.gya-notice[data-tone="warning"]{background:linear-gradient(135deg,rgba(217,119,6,.97),rgba(180,83,9,.98));box-shadow:0 14px 38px rgba(217,119,6,.22),0 3px 10px rgba(120,53,15,.2),inset 0 1px 0 rgba(255,255,255,.18)}
.gya-notice[data-tone="error"]{background:linear-gradient(135deg,rgba(220,38,38,.97),rgba(185,28,28,.98));box-shadow:0 14px 38px rgba(220,38,38,.22),0 3px 10px rgba(127,29,29,.2),inset 0 1px 0 rgba(255,255,255,.18)}
.gya-notice__icon{display:grid;place-items:center;flex:0 0 25px;width:25px;height:25px;border-radius:50%;background:rgba(255,255,255,.2);box-shadow:inset 0 0 0 1px rgba(255,255,255,.24);font-size:16px;font-weight:800;line-height:1}
.gya-notice__message{min-width:0;font-size:14px;font-weight:600;line-height:1.45;letter-spacing:.01em;text-wrap:balance}.gya-notice:has(.gya-notice__action){pointer-events:auto}.gya-notice__action{flex:0 0 auto;border:1px solid rgba(255,255,255,.5);border-radius:8px;padding:5px 9px;background:rgba(255,255,255,.16);color:#fff;font:inherit;font-size:12px;font-weight:700;cursor:pointer}.gya-notice__action:hover{background:rgba(255,255,255,.25)}
.gya-notice-enter-active,.gya-notice-leave-active{transition:opacity .22s ease,transform .28s cubic-bezier(.2,.8,.2,1)}
.gya-notice-enter-from,.gya-notice-leave-to{opacity:0;transform:translate(-50%,-12px) scale(.96)}
@media (prefers-reduced-motion:reduce){.gya-notice-enter-active,.gya-notice-leave-active{transition:opacity .12s linear}}
</style>
