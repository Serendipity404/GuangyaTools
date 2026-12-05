<script setup lang="ts">
import '../styles/dialog.css';
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue';
import FolderPicker from './FolderPicker.vue';
import type { DirectoryRef, ProgressInfo } from '../types';
import {
  buildCloudAddTree,
  collectCloudTreeFileIndexes,
  resolveCloudLinks,
  resolveCloudTorrentResource,
  submitCloudTasks,
  type CloudAddApi,
  type CloudAddTreeNode,
  type CloudTaskRequest,
  type CloudTaskSubmitSummary,
  type ResolvedCloudResource,
} from '../services/cloudAdd';
import {
  loadCloudAddPreferences,
  recordRecentCloudAddFolder,
  removeRecentCloudAddFolder,
  setCloudAddPreferCurrentFolder,
  type CloudAddAccountPreferences,
  type CloudAddFolder,
} from '../services/cloudAddPreferences';

const props = defineProps<{
  api: CloudAddApi;
  directory: DirectoryRef;
  accountId: string;
}>();
const emit = defineEmits<{
  close: [];
  viewTasks: [];
}>();

type SourceKind = 'link' | 'bt';
type OperationKind = 'idle' | 'resolving' | 'validating' | 'submitting';
interface TreeState {
  nodes: CloudAddTreeNode[];
  selected: number[];
}
interface TreeRow {
  key: string;
  name: string;
  depth: number;
  isDirectory: boolean;
  fileSize: number;
  indexes: number[];
}

const source = ref<SourceKind>('link');
const linkInput = ref('');
const torrentFile = ref<File | null>(null);
const linkInputElement = ref<HTMLTextAreaElement | null>(null);
const torrentInputElement = ref<HTMLInputElement | null>(null);
const resources = ref<ResolvedCloudResource[]>([]);
const trees = ref<TreeState[]>([]);
const parseFailures = ref<Array<{ url: string; error: string }>>([]);
const submitSummary = ref<CloudTaskSubmitSummary | null>(null);
const operation = ref<OperationKind>('idle');
const progress = ref<ProgressInfo | null>(null);
const errorMessage = ref('');
const storageMessage = ref('');
const pickerOpen = ref(false);
let controller: AbortController | null = null;
let resolveGeneration = 0;
let preferences = ref<CloudAddAccountPreferences>(loadCloudAddPreferences(props.accountId));
const preferCurrentFolder = ref(preferences.value.preferCurrentFolder);
const selectedFolder = ref<CloudAddFolder | null>(null);

const busy = computed(() => operation.value !== 'idle');
const currentFolder = computed<CloudAddFolder>(() => ({
  id: props.directory.id,
  name: props.directory.name,
  path: props.directory.id ? props.directory.path.map((segment) => ({ ...segment })) : [],
  usedAt: 0,
}));
const selectedFolderPath = computed(() => selectedFolder.value ? displayFolderPath(selectedFolder.value) : '尚未选择保存位置');
const hasValidTreeSelection = computed(() => resources.value.every((_resource, index) => {
  const allIndexes = collectCloudTreeFileIndexes(trees.value[index]?.nodes || []);
  return allIndexes.length === 0 || (trees.value[index]?.selected.length || 0) > 0;
}));
const alreadyAccepted = computed(() => Boolean(submitSummary.value?.succeeded.length));
const canSubmit = computed(() => {
  if (busy.value || !selectedFolder.value || alreadyAccepted.value) return false;
  if (source.value === 'link') return Boolean(linkInput.value.trim());
  return resources.value.length > 0 && hasValidTreeSelection.value;
});
const primaryLabel = computed(() => {
  if (operation.value === 'resolving') return source.value === 'link' ? '正在解析链接…' : '正在解析 BT…';
  if (operation.value === 'submitting') return '正在添加…';
  return '立即添加';
});

function displayFolderPath(folder: CloudAddFolder): string {
  return folder.path.length ? `全部文件/${folder.path.map((segment) => segment.name).join('/')}` : '全部文件';
}

function readableError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatSize(value: number | undefined): string {
  const bytes = Number(value || 0);
  if (!Number.isFinite(bytes) || bytes <= 0) return '大小未知';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let size = bytes;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) { size /= 1024; unit += 1; }
  return `${size >= 10 || unit === 0 ? size.toFixed(0) : size.toFixed(1)} ${units[unit]}`;
}

function refreshPreferences(next: CloudAddAccountPreferences, persisted: boolean): void {
  preferences.value = next;
  if (!persisted) storageMessage.value = '设置未能保存；刷新页面后可能恢复原值';
}

function removeRecent(folderId: string): void {
  const update = removeRecentCloudAddFolder(props.accountId, folderId);
  refreshPreferences(update.preferences, update.persisted);
}

async function validateFolder(folder: CloudAddFolder): Promise<CloudAddFolder | null> {
  if (!folder.id) return { ...folder, name: '全部文件', path: [] };
  const item = await props.api.getCloudDirectory(folder.id);
  if (!item) {
    removeRecent(folder.id);
    return null;
  }
  const path = folder.path.map((segment) => ({ ...segment }));
  const last = path.at(-1);
  if (last?.id === folder.id) last.name = item.fileName;
  return { ...folder, name: item.fileName, path };
}

async function chooseRecent(folder: CloudAddFolder): Promise<void> {
  operation.value = 'validating';
  errorMessage.value = '';
  try {
    const valid = await validateFolder(folder);
    if (!valid) {
      selectedFolder.value = null;
      errorMessage.value = `“${folder.name}”已不存在或不再是文件夹，请重新选择`;
      pickerOpen.value = true;
      return;
    }
    selectedFolder.value = valid;
  } catch (error) {
    errorMessage.value = `无法验证目标文件夹：${readableError(error)}`;
  } finally {
    operation.value = 'idle';
  }
}

async function chooseInitialTarget(): Promise<void> {
  if (preferCurrentFolder.value) {
    selectedFolder.value = currentFolder.value;
    return;
  }
  for (const folder of [...preferences.value.recentFolders]) {
    try {
      const valid = await validateFolder(folder);
      if (valid) {
        selectedFolder.value = valid;
        return;
      }
    } catch (error) {
      errorMessage.value = `无法验证最近文件夹：${readableError(error)}`;
      return;
    }
  }
  selectedFolder.value = null;
}

async function togglePreferCurrent(): Promise<void> {
  const update = setCloudAddPreferCurrentFolder(props.accountId, preferCurrentFolder.value);
  refreshPreferences(update.preferences, update.persisted);
  if (preferCurrentFolder.value) selectedFolder.value = currentFolder.value;
  else await chooseInitialTarget();
}

function chooseFolder(folder: CloudAddFolder): void {
  selectedFolder.value = { ...folder, path: folder.path.map((segment) => ({ ...segment })) };
  pickerOpen.value = false;
  errorMessage.value = '';
}

function resetResolved(): void {
  resources.value = [];
  trees.value = [];
  parseFailures.value = [];
  submitSummary.value = null;
  progress.value = null;
  errorMessage.value = '';
}

function normalizePastedLinks(text: string): string {
  return text
    .split(/\r\n?|\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .join('\n');
}

function onLinkPaste(event: ClipboardEvent): void {
  const clipboardText = event.clipboardData?.getData('text/plain');
  if (!clipboardText) return;
  const pasted = normalizePastedLinks(clipboardText);
  if (!pasted) return;

  const textarea = event.currentTarget as HTMLTextAreaElement;
  const value = linkInput.value;
  const start = textarea.selectionStart ?? value.length;
  const end = textarea.selectionEnd ?? start;
  const lineStart = start === 0 ? 0 : value.lastIndexOf('\n', start - 1) + 1;
  const nextLineBreak = value.indexOf('\n', end);
  const lineEnd = nextLineBreak < 0 ? value.length : nextLineBreak;
  const selection = value.slice(start, end);
  const hasSelection = end > start;
  const inlineEdit = !selection.includes('\n')
    && !pasted.includes('\n')
    && (hasSelection ? start > lineStart || end < lineEnd : start > lineStart && start < lineEnd)
    && value.slice(lineStart, lineEnd).trim().length > 0;

  event.preventDefault();
  const before = value.slice(0, start);
  const after = value.slice(end);
  let insertion = pasted;
  if (!inlineEdit) {
    if (before && !before.endsWith('\n')) insertion = `\n${insertion}`;
    if (after && !after.startsWith('\n')) insertion += '\n';
    else if (!after) insertion += '\n';
  }

  linkInput.value = `${before}${insertion}${after}`;
  resetResolved();
  const cursor = before.length + insertion.length;
  void nextTick(() => textarea.setSelectionRange(cursor, cursor));
}

function cancelActiveResolution(): void {
  resolveGeneration += 1;
  if (operation.value !== 'resolving') return;
  controller?.abort();
  controller = null;
  operation.value = 'idle';
}

async function continueAdding(): Promise<void> {
  if (busy.value || !alreadyAccepted.value) return;
  cancelActiveResolution();
  linkInput.value = '';
  torrentFile.value = null;
  if (torrentInputElement.value) torrentInputElement.value.value = '';
  resetResolved();
  await nextTick();
  if (source.value === 'link') linkInputElement.value?.focus();
  else torrentInputElement.value?.focus();
}

function switchSource(next: SourceKind): void {
  if (operation.value === 'submitting' || operation.value === 'validating' || source.value === next) return;
  cancelActiveResolution();
  source.value = next;
  resetResolved();
}

function onTorrentChange(event: Event): void {
  const input = event.target as HTMLInputElement;
  cancelActiveResolution();
  torrentFile.value = input.files?.[0] || null;
  resetResolved();
  if (torrentFile.value) void resolveResources('bt');
}

function createTreeStates(nextResources: readonly ResolvedCloudResource[]): TreeState[] {
  return nextResources.map((resource) => {
    const tree = buildCloudAddTree(resource.info);
    return { nodes: tree.nodes, selected: tree.selectedFileIndexes };
  });
}

async function resolveResources(kind: SourceKind): Promise<boolean> {
  const file = torrentFile.value;
  const generation = ++resolveGeneration;
  resetResolved();
  controller?.abort();
  const requestController = new AbortController();
  controller = requestController;
  operation.value = 'resolving';
  try {
    let nextResources: ResolvedCloudResource[];
    let nextFailures: Array<{ url: string; error: string }> = [];
    if (kind === 'link') {
      const summary = await resolveCloudLinks(props.api, linkInput.value, {
        signal: requestController.signal,
        onProgress: (entry) => {
          if (generation === resolveGeneration) progress.value = entry;
        },
      });
      nextResources = summary.resources;
      nextFailures = summary.failures;
    } else {
      if (!file) throw new Error('请选择 .torrent 种子文件');
      nextResources = [await resolveCloudTorrentResource(props.api, file, { signal: requestController.signal })];
    }
    if (generation !== resolveGeneration || requestController.signal.aborted || source.value !== kind) return false;
    resources.value = nextResources;
    parseFailures.value = nextFailures;
    trees.value = createTreeStates(nextResources);
    if (nextResources.length === 0) errorMessage.value = nextFailures[0]?.error || '没有可添加的资源';
    return nextResources.length > 0;
  } catch (error) {
    if (generation === resolveGeneration && !requestController.signal.aborted) errorMessage.value = readableError(error);
    return false;
  } finally {
    if (generation === resolveGeneration) {
      operation.value = 'idle';
      if (controller === requestController) controller = null;
    }
  }
}

function retryTorrentResolve(): void {
  if (!torrentFile.value || busy.value) return;
  void resolveResources('bt');
}

function flattenTree(nodes: readonly CloudAddTreeNode[], depth = 0): TreeRow[] {
  const rows: TreeRow[] = [];
  for (const node of nodes) {
    rows.push({
      key: node.key,
      name: node.name,
      depth,
      isDirectory: node.isDirectory,
      fileSize: node.fileSize,
      indexes: collectCloudTreeFileIndexes([node]),
    });
    rows.push(...flattenTree(node.children, depth + 1));
  }
  return rows;
}

function treeRows(index: number): TreeRow[] {
  return flattenTree(trees.value[index]?.nodes || []);
}

function rowChecked(resourceIndex: number, row: TreeRow): boolean {
  const selected = new Set(trees.value[resourceIndex]?.selected || []);
  return row.indexes.length > 0 && row.indexes.every((index) => selected.has(index));
}

function rowIndeterminate(resourceIndex: number, row: TreeRow): boolean {
  const selected = new Set(trees.value[resourceIndex]?.selected || []);
  const count = row.indexes.filter((index) => selected.has(index)).length;
  return count > 0 && count < row.indexes.length;
}

function toggleTreeRow(resourceIndex: number, row: TreeRow): void {
  const state = trees.value[resourceIndex];
  if (!state || row.indexes.length === 0) return;
  const selected = new Set(state.selected);
  const remove = row.indexes.every((index) => selected.has(index));
  row.indexes.forEach((index) => remove ? selected.delete(index) : selected.add(index));
  trees.value = trees.value.map((entry, index) => index === resourceIndex
    ? { ...entry, selected: [...selected].sort((left, right) => left - right) }
    : entry);
}

function buildRequests(): CloudTaskRequest[] {
  if (!selectedFolder.value) throw new Error('请选择保存文件夹');
  return resources.value.map((resource, index) => {
    const allIndexes = collectCloudTreeFileIndexes(trees.value[index]?.nodes || []);
    const selected = trees.value[index]?.selected || [];
    if (allIndexes.length > 0 && selected.length === 0) throw new Error(`“${resource.info.fileName || resource.sourceUrl}”未选择任何文件`);
    return {
      url: resource.url,
      parentId: selectedFolder.value!.id,
      ...(allIndexes.length > 0 ? { fileIndexes: selected } : {}),
    };
  });
}

async function submitResolvedResources(): Promise<void> {
  errorMessage.value = '';
  submitSummary.value = null;
  if (!selectedFolder.value) {
    errorMessage.value = '请选择保存文件夹';
    pickerOpen.value = true;
    return;
  }
  let requests: CloudTaskRequest[];
  try { requests = buildRequests(); }
  catch (error) { errorMessage.value = readableError(error); return; }

  controller?.abort();
  const requestController = new AbortController();
  controller = requestController;
  operation.value = 'submitting';
  try {
    const summary = await submitCloudTasks(props.api, requests, {
      signal: requestController.signal,
      onProgress: (entry) => { progress.value = entry; },
    });
    submitSummary.value = summary;
    if (summary.succeeded.length > 0) {
      const update = recordRecentCloudAddFolder(props.accountId, { ...selectedFolder.value, usedAt: Date.now() });
      refreshPreferences(update.preferences, update.persisted);
    }
    if (summary.status === 'unknown') errorMessage.value = '任务结果未知，请到云添加任务页确认，历史记录未更新';
    else if (summary.status === 'failed') errorMessage.value = summary.failed[0]?.error || '云添加失败';
  } catch (error) {
    if (!requestController.signal.aborted) errorMessage.value = readableError(error);
  } finally {
    operation.value = 'idle';
    if (controller === requestController) controller = null;
  }
}

async function submit(): Promise<void> {
  if (source.value === 'link') {
    const resolved = await resolveResources('link');
    if (!resolved) return;
  }
  await submitResolvedResources();
}

function close(): void {
  resolveGeneration += 1;
  controller?.abort();
  emit('close');
}

onMounted(() => { void chooseInitialTarget(); });
onBeforeUnmount(() => {
  resolveGeneration += 1;
  controller?.abort();
});
</script>

<template>
  <div class="gya-cloud-mask gya-dialog-theme" @keydown.esc.prevent.stop="!busy && close()" @mousedown.self="!busy && close()">
    <section class="gya-cloud-panel" data-test="cloud-add-panel" role="dialog" aria-modal="true" aria-label="快捷云添">
      <header class="gya-cloud-header">
        <div class="gya-title-wrap">
          <span class="gya-title-icon" aria-hidden="true">＋</span>
          <div>
            <h2>快捷云添</h2>
            <p>选择资源与保存位置，其余步骤自动完成</p>
          </div>
        </div>
        <button class="gya-close" :disabled="busy" aria-label="关闭快捷云添" @click="close">×</button>
      </header>

      <div class="gya-cloud-body">
        <div class="gya-tabs" role="tablist" aria-label="云添加来源">
          <button role="tab" :aria-selected="source === 'link'" :class="{ active: source === 'link' }" :disabled="operation === 'submitting' || operation === 'validating'" @click="switchSource('link')">
            添加链接
          </button>
          <button role="tab" :aria-selected="source === 'bt'" :class="{ active: source === 'bt' }" :disabled="operation === 'submitting' || operation === 'validating'" @click="switchSource('bt')">
            添加 BT
          </button>
        </div>

        <section class="gya-card gya-source-card">
          <div class="gya-card-heading">
            <div><span class="gya-step">1</span><strong>{{ source === 'link' ? '粘贴下载链接' : '选择 BT 种子' }}</strong></div>
            <small>{{ source === 'link' ? '连续粘贴自动换行，也支持一次粘贴多条' : '选择后自动解析文件列表' }}</small>
          </div>

          <label v-if="source === 'link'" class="gya-input-label">
            <span class="gya-sr-only">下载链接（每行一个）</span>
            <textarea ref="linkInputElement" v-model="linkInput" data-test="cloud-link-input" :disabled="busy" rows="4" placeholder="粘贴下载链接，每行一个；连续粘贴会自动换行&#10;例如：https://example.com/file.zip" @input="resetResolved" @paste="onLinkPaste" />
          </label>

          <div v-else class="gya-bt-input">
            <label class="gya-file-drop" :class="{ selected: torrentFile }">
              <input ref="torrentInputElement" class="gya-file-input" data-test="torrent-input" :disabled="operation === 'submitting' || operation === 'validating'" type="file" accept=".torrent,application/x-bittorrent" @change="onTorrentChange">
              <span class="gya-file-icon" aria-hidden="true">{{ torrentFile ? '✓' : '↑' }}</span>
              <span class="gya-file-copy">
                <strong>{{ torrentFile?.name || '点击选择 .torrent 文件' }}</strong>
                <small>{{ torrentFile ? (operation === 'resolving' ? '正在自动解析，请稍候…' : '可重新选择其他种子') : '选择后会自动解析，无需额外操作' }}</small>
              </span>
              <span class="gya-file-action">{{ torrentFile ? '重新选择' : '选择文件' }}</span>
            </label>
            <button v-if="torrentFile && !resources.length && errorMessage && operation === 'idle'" class="gya-retry" data-test="retry-torrent" @click="retryTorrentResolve">重新解析此种子</button>
          </div>
        </section>

        <section class="gya-card gya-target-section">
          <div class="gya-card-heading">
            <div><span class="gya-step">2</span><strong>选择保存位置</strong></div>
            <small>可使用最近目录或新建文件夹</small>
          </div>
          <button class="gya-target-button" :title="selectedFolderPath" :disabled="busy" data-test="open-folder-picker" @click="pickerOpen = true">
            <span class="gya-target-icon" aria-hidden="true">📁</span>
            <span class="gya-target-copy" :class="{ 'is-empty': !selectedFolder }"><small>保存到</small><strong>{{ selectedFolderPath }}</strong></span>
            <span class="gya-target-change">{{ selectedFolder ? '更改 ›' : '选择文件夹 ›' }}</span>
          </button>
          <label class="gya-toggle">
            <input v-model="preferCurrentFolder" :disabled="busy" type="checkbox" @change="togglePreferCurrent">
            <span>默认保存到当前所在文件夹</span>
          </label>
          <div v-if="preferences.recentFolders.length" class="gya-recent">
            <span>最近使用</span>
            <button
              v-for="folder in preferences.recentFolders"
              :key="folder.id"
              :disabled="busy"
              :class="{ selected: selectedFolder?.id === folder.id }"
              :title="displayFolderPath(folder)"
              @click="chooseRecent(folder)"
            >{{ folder.name }}</button>
          </div>
        </section>

        <section v-if="resources.length || parseFailures.length" class="gya-card gya-results-card">
          <div class="gya-card-heading">
            <div><span class="gya-step done">✓</span><strong>{{ source === 'bt' ? '选择要添加的文件' : '资源解析结果' }}</strong></div>
            <small>{{ resources.length }} 项可添加</small>
          </div>
          <article v-for="(resource, resourceIndex) in resources" :key="`${resource.url}-${resourceIndex}`" class="gya-resource">
            <div class="gya-resource-head">
              <span class="gya-resource-icon">{{ resource.kind === 'bt' ? '🧲' : '🔗' }}</span>
              <div><strong>{{ resource.info.fileName || resource.sourceUrl }}</strong><small>{{ formatSize(resource.info.fileSize) }}</small></div>
            </div>
            <div v-if="treeRows(resourceIndex).length" class="gya-tree">
              <label
                v-for="row in treeRows(resourceIndex)"
                :key="row.key"
                class="gya-tree-row"
                :style="{ paddingLeft: `${12 + row.depth * 20}px` }"
              >
                <input
                  type="checkbox"
                  :disabled="busy || row.indexes.length === 0"
                  :checked="rowChecked(resourceIndex, row)"
                  :indeterminate="rowIndeterminate(resourceIndex, row)"
                  @change="toggleTreeRow(resourceIndex, row)"
                >
                <span aria-hidden="true">{{ row.isDirectory ? '📁' : '📄' }}</span>
                <span class="gya-tree-name">{{ row.name }}</span>
                <small v-if="!row.isDirectory">{{ formatSize(row.fileSize) }}</small>
              </label>
            </div>
          </article>
          <details v-if="parseFailures.length" class="gya-failures" open>
            <summary>{{ parseFailures.length }} 条链接解析失败</summary>
            <ul><li v-for="failure in parseFailures" :key="failure.url"><strong>{{ failure.url }}</strong><span>{{ failure.error }}</span></li></ul>
          </details>
        </section>

        <div v-if="progress && busy" class="gya-progress" role="status" aria-live="polite">
          <span class="gya-spinner" aria-hidden="true"></span>{{ progress.message }}
        </div>
        <div v-if="storageMessage" class="gya-notice gya-warning" role="status">{{ storageMessage }}</div>
        <div v-if="errorMessage" class="gya-notice gya-error" role="alert">{{ errorMessage }}</div>
        <div v-if="submitSummary" class="gya-notice gya-summary" role="status">
          <span>已接受 {{ submitSummary.succeeded.length }} 项，失败 {{ submitSummary.failed.length }} 项，未提交 {{ submitSummary.unsubmitted.length }} 项<span v-if="parseFailures.length">，另有 {{ parseFailures.length }} 条链接解析失败</span>。</span>
        </div>
      </div>

      <footer class="gya-cloud-footer">
        <div class="gya-footer-hint">
          <strong>{{ alreadyAccepted ? '任务已提交' : source === 'link' ? '点击后将自动解析并添加' : resources.length ? '确认文件选择后即可添加' : '选择 BT 后将自动解析' }}</strong>
          <small v-if="selectedFolder" :title="selectedFolderPath">目标：{{ selectedFolderPath }}</small>
        </div>
        <div class="gya-footer-actions">
          <button v-if="!alreadyAccepted" class="gya-secondary" :disabled="busy" @click="close">取消</button>
          <button v-if="alreadyAccepted" class="gya-secondary" data-test="cloud-continue" :disabled="busy" @click="continueAdding">继续添加</button>
          <button v-if="submitSummary?.succeeded.length" class="gya-secondary" data-test="cloud-view-tasks" @click="emit('viewTasks')">查看云添加任务</button>
          <button v-if="alreadyAccepted" class="gya-primary" data-test="cloud-close-success" @click="close">完成并关闭</button>
          <button v-else class="gya-primary" data-test="submit-cloud" :disabled="!canSubmit" @click="submit">{{ primaryLabel }}</button>
        </div>
      </footer>
    </section>

    <FolderPicker
      v-if="pickerOpen"
      :api="api"
      :initial-folder="selectedFolder"
      @close="pickerOpen = false"
      @select="chooseFolder"
    />
  </div>
</template>

<style scoped>
.gya-cloud-panel .gya-tabs{display:flex;width:fit-content;padding:3px;background:#f1f5f9;border-radius:8px}.gya-cloud-panel .gya-tabs button{padding:7px 22px;border-radius:5px}.gya-cloud-panel .gya-target-button{grid-template-columns:minmax(0,1fr) auto;padding:12px;background:#fff;border-color:#cbd5e1;border-radius:8px;box-shadow:none}.gya-cloud-panel .gya-target-icon{display:none}.gya-cloud-panel .gya-target-copy{min-width:0}.gya-cloud-panel .gya-target-copy strong{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.gya-cloud-panel .gya-target-copy.is-empty strong{overflow:visible;white-space:normal;overflow-wrap:anywhere}.gya-cloud-panel .gya-target-change{white-space:nowrap;flex:none}.gya-cloud-panel .gya-card-heading .gya-step{display:none}.gya-cloud-panel .gya-target-section{margin-top:12px}.gya-cloud-panel .gya-resource-head>div{min-width:0;overflow-wrap:anywhere}.gya-cloud-panel .gya-tree-name{min-width:0;overflow-wrap:anywhere}.gya-cloud-panel .gya-notice{overflow-wrap:anywhere}.gya-cloud-panel .gya-file-drop{padding:18px;background:#fafbfc;border-color:#cbd5e1}.gya-cloud-panel .gya-footer-hint{min-width:0}.gya-cloud-panel .gya-footer-hint small{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.gya-cloud-mask{position:fixed;inset:0;z-index:2147483645;display:grid;place-items:center;padding:20px;background:rgba(15,23,42,.56);backdrop-filter:blur(3px);font:14px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif}.gya-cloud-panel{width:min(800px,calc(100vw - 32px));max-height:min(900px,calc(100vh - 40px));display:flex;flex-direction:column;overflow:hidden;border:1px solid rgba(255,255,255,.78);border-radius:20px;background:#f8fafc;color:#0f172a;box-shadow:0 30px 100px rgba(15,23,42,.38)}button,textarea,input{font:inherit}.gya-cloud-header{display:flex;align-items:center;justify-content:space-between;padding:19px 24px;border-bottom:1px solid #e2e8f0;background:linear-gradient(135deg,#fff 0%,#fff7ed 100%)}.gya-title-wrap{display:flex;align-items:center;gap:12px}.gya-title-icon{display:grid;width:38px;height:38px;place-items:center;border-radius:12px;background:#f97316;color:#fff;font-size:25px;font-weight:300;box-shadow:0 8px 22px rgba(249,115,22,.25)}.gya-cloud-header h2{margin:0;font-size:20px;letter-spacing:.01em}.gya-cloud-header p{margin:3px 0 0;color:#64748b;font-size:12px}.gya-close{width:34px;height:34px;border:0;border-radius:9px;background:transparent;color:#64748b;font-size:27px;line-height:1;cursor:pointer}.gya-close:hover{background:rgba(255,255,255,.8);color:#0f172a}.gya-cloud-body{min-height:0;overflow:auto;padding:18px 22px 22px}.gya-tabs{display:grid;grid-template-columns:1fr 1fr;gap:4px;margin-bottom:14px;padding:4px;border:1px solid #e2e8f0;border-radius:12px;background:#eaf0f6}.gya-tabs button{display:flex;align-items:center;justify-content:center;gap:7px;border:0;border-radius:9px;background:transparent;color:#64748b;padding:9px 16px;cursor:pointer;transition:.16s ease}.gya-tabs button.active{background:#fff;color:#c2410c;font-weight:700;box-shadow:0 2px 8px rgba(15,23,42,.09)}.gya-card{margin-top:12px;padding:16px;border:1px solid #e2e8f0;border-radius:14px;background:#fff;box-shadow:0 1px 2px rgba(15,23,42,.03)}.gya-card-heading{display:flex;align-items:center;justify-content:space-between;gap:14px;margin-bottom:12px}.gya-card-heading>div{display:flex;align-items:center;gap:9px}.gya-card-heading strong{font-size:14px}.gya-card-heading>small{color:#64748b;text-align:right}.gya-step{display:grid;width:24px;height:24px;place-items:center;border-radius:8px;background:#fff7ed;color:#c2410c;font-size:12px;font-weight:800}.gya-step.done{background:#ecfdf5;color:#047857}.gya-input-label{display:block}.gya-input-label textarea{box-sizing:border-box;width:100%;min-height:116px;resize:vertical;border:1px solid #cbd5e1;border-radius:11px;background:#fbfdff;padding:12px 13px;color:#0f172a;outline:none;transition:.16s ease}.gya-input-label textarea:focus{border-color:#f97316;background:#fff;box-shadow:0 0 0 3px rgba(249,115,22,.12)}.gya-file-drop{position:relative;display:flex;align-items:center;gap:12px;border:1px dashed #fdba74;border-radius:12px;background:#fffaf5;padding:15px;cursor:pointer;transition:.16s ease}.gya-file-drop:hover{border-color:#f97316;background:#fff7ed}.gya-file-drop.selected{border-style:solid;border-color:#86efac;background:#f0fdf4}.gya-file-input{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap}.gya-file-icon{display:grid;width:36px;height:36px;flex:none;place-items:center;border-radius:10px;background:#ffedd5;color:#c2410c;font-size:19px;font-weight:800}.gya-file-drop.selected .gya-file-icon{background:#dcfce7;color:#047857}.gya-file-copy{min-width:0;display:grid;flex:1}.gya-file-copy strong,.gya-file-copy small{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.gya-file-copy small{margin-top:2px;color:#64748b}.gya-file-action{flex:none;color:#c2410c;font-weight:700}.gya-retry{margin-top:9px;border:0;background:transparent;color:#c2410c;padding:4px 0;text-decoration:underline;cursor:pointer}.gya-target-button{box-sizing:border-box;width:100%;display:grid;grid-template-columns:38px minmax(0,1fr) auto;align-items:center;gap:11px;border:1px solid #e2e8f0;border-radius:11px;background:#f8fafc;padding:11px 12px;text-align:left;cursor:pointer}.gya-target-button:hover{border-color:#fdba74;background:#fffaf5}.gya-target-icon{display:grid;width:36px;height:36px;place-items:center;border-radius:10px;background:#fff;color:#f97316;font-size:19px}.gya-target-copy{min-width:0;display:grid}.gya-target-copy small{color:#64748b}.gya-target-copy strong{overflow:hidden;margin-top:1px;text-overflow:ellipsis;white-space:nowrap}.gya-target-change{color:#c2410c;font-weight:700}.gya-toggle{display:flex;align-items:center;gap:8px;margin-top:11px;color:#475569;font-size:13px}.gya-toggle input{accent-color:#f97316}.gya-recent{display:flex;align-items:center;flex-wrap:wrap;gap:7px;margin-top:10px}.gya-recent>span{color:#64748b;font-size:12px}.gya-recent button{max-width:170px;overflow:hidden;border:1px solid #cbd5e1;border-radius:999px;background:#fff;color:#334155;padding:5px 10px;text-overflow:ellipsis;white-space:nowrap;cursor:pointer}.gya-recent button.selected{border-color:#f97316;background:#fff7ed;color:#c2410c}.gya-resource{overflow:hidden;margin-top:9px;border:1px solid #e2e8f0;border-radius:11px;background:#fff}.gya-resource-head{display:flex;align-items:center;gap:10px;padding:11px 12px;background:#f8fafc}.gya-resource-head>div{min-width:0;display:grid}.gya-resource-head strong{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.gya-resource-head small{color:#64748b}.gya-resource-icon{font-size:19px}.gya-tree{max-height:270px;overflow:auto;border-top:1px solid #e2e8f0}.gya-tree-row{display:grid;grid-template-columns:18px 20px minmax(0,1fr) auto;align-items:center;gap:6px;min-height:36px;padding-right:11px}.gya-tree-row:hover{background:#fff7ed}.gya-tree-row input{accent-color:#f97316}.gya-tree-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.gya-tree-row small{color:#64748b}.gya-failures{margin-top:11px;border:1px solid #fde68a;border-radius:10px;background:#fffbeb;color:#92400e;padding:9px 11px}.gya-failures summary{cursor:pointer;font-weight:700}.gya-failures ul{max-height:140px;overflow:auto;margin:8px 0 0;padding-left:18px}.gya-failures li{display:grid;margin-top:5px;overflow-wrap:anywhere}.gya-failures li span{color:#b45309;font-size:12px}.gya-progress,.gya-notice{display:flex;align-items:center;gap:9px;margin-top:12px;padding:10px 12px;border-radius:10px}.gya-progress{background:#eff6ff;color:#1d4ed8}.gya-spinner{width:14px;height:14px;flex:none;border:2px solid #bfdbfe;border-top-color:#2563eb;border-radius:50%;animation:gya-spin .8s linear infinite}.gya-warning{background:#fffbeb;color:#b45309}.gya-error{background:#fef2f2;color:#b91c1c}.gya-summary{justify-content:space-between;background:#eff6ff;color:#1d4ed8}.gya-summary-actions{display:flex;flex:none;align-items:center;gap:10px}.gya-summary button{flex:none;border:0;background:transparent;color:#1d4ed8;text-decoration:underline;cursor:pointer}.gya-cloud-footer{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:16px;padding:14px 22px;border-top:1px solid #e2e8f0;background:#fff;box-shadow:0 -8px 24px rgba(15,23,42,.04)}.gya-footer-hint{min-width:0;display:grid}.gya-footer-hint strong{font-size:13px}.gya-footer-hint small{overflow:hidden;margin-top:2px;color:#64748b;text-overflow:ellipsis;white-space:nowrap}.gya-footer-actions{display:flex;flex:none;flex-wrap:wrap;justify-content:flex-end;gap:9px}.gya-cloud-footer button{min-width:82px;border:1px solid #cbd5e1;border-radius:10px;background:#fff;color:#334155;padding:9px 16px;cursor:pointer}.gya-cloud-footer .gya-primary{min-width:126px;border-color:#f97316;background:#f97316;color:#fff;font-weight:750;box-shadow:0 7px 18px rgba(249,115,22,.22)}button:disabled{opacity:.5;cursor:not-allowed;box-shadow:none!important}button:focus-visible,textarea:focus-visible,.gya-file-drop:focus-within{outline:3px solid rgba(249,115,22,.22);outline-offset:2px}.gya-sr-only{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap}@keyframes gya-spin{to{transform:rotate(360deg)}}
@media(max-width:640px){.gya-cloud-mask{padding:8px}.gya-cloud-panel{width:100%;max-height:calc(100vh - 16px);border-radius:15px}.gya-cloud-header,.gya-cloud-body,.gya-cloud-footer{padding-left:14px;padding-right:14px}.gya-title-icon{width:34px;height:34px}.gya-cloud-header p{display:none}.gya-card{padding:13px}.gya-card-heading{align-items:flex-start}.gya-card-heading>small{max-width:48%}.gya-file-action{display:none}.gya-cloud-footer{align-items:stretch;flex-direction:column;gap:9px}.gya-footer-actions{display:grid;grid-template-columns:1fr 1.4fr}.gya-footer-actions:has([data-test="cloud-continue"]){grid-template-columns:1fr 1fr}.gya-footer-actions:has([data-test="cloud-continue"]) .gya-primary{grid-column:1 / -1}.gya-cloud-footer button{width:100%}.gya-summary{align-items:flex-start;flex-direction:column}.gya-tree-row{grid-template-columns:18px 20px minmax(0,1fr)}.gya-tree-row small{display:none}}
</style>
