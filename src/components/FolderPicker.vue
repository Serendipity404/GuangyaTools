<script setup lang="ts">
import { useDialogFocus } from '../composables/useDialogFocus';
import '../styles/dialog.css';
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue';
import { validateGuangyaName } from '../services/batchRename';
import type { CloudAddApi } from '../services/cloudAdd';
import type { CloudAddFolder, CloudAddPathSegment } from '../services/cloudAddPreferences';
import type { GuangyaItem } from '../types';

const props = defineProps<{
  api: CloudAddApi;
  initialFolder?: CloudAddFolder | null;
}>();
const emit = defineEmits<{
  close: [];
  select: [folder: CloudAddFolder];
}>();

const PAGE_SIZE = 100;
const path = ref<CloudAddPathSegment[]>(initialPath(props.initialFolder));
const directories = ref<GuangyaItem[]>([]);
const total = ref(0);
const nextPage = ref(0);
const loading = ref(false);
const errorMessage = ref('');
const createFormOpen = ref(false);
const newFolderName = ref('');
const creating = ref(false);
const createErrorMessage = ref('');
const newFolderInput = ref<HTMLInputElement | null>(null);
let requestGeneration = 0;
let requestController: AbortController | null = null;

function initialPath(folder?: CloudAddFolder | null): CloudAddPathSegment[] {
  if (!folder?.id) return [];
  const result = folder.path.map((segment) => ({ ...segment }));
  if (result.at(-1)?.id !== folder.id) result.push({ id: folder.id, name: folder.name });
  return result;
}

const currentFolder = computed<CloudAddFolder>(() => {
  const current = path.value.at(-1);
  return current
    ? { id: current.id, name: current.name, path: path.value.map((segment) => ({ ...segment })), usedAt: 0 }
    : { id: '', name: '全部文件', path: [], usedAt: 0 };
});
const canLoadMore = computed(() => directories.value.length < total.value);
const currentPathText = computed(() => path.value.length
  ? `全部文件/${path.value.map((segment) => segment.name).join('/')}`
  : '全部文件');

function readableError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function loadPage(reset: boolean): Promise<void> {
  if (loading.value && !reset) return;
  if (reset) {
    requestController?.abort();
    requestController = new AbortController();
    requestGeneration += 1;
    directories.value = [];
    total.value = 0;
    nextPage.value = 0;
  }
  const generation = requestGeneration;
  loading.value = true;
  errorMessage.value = '';
  try {
    const data = await props.api.listCloudDirectories(
      currentFolder.value.id,
      nextPage.value,
      PAGE_SIZE,
      { signal: requestController?.signal },
    );
    if (generation !== requestGeneration) return;
    const seen = new Set(directories.value.map((entry) => entry.fileId));
    directories.value = [...directories.value, ...data.list.filter((entry) => !seen.has(entry.fileId))];
    total.value = Math.max(data.total, directories.value.length);
    nextPage.value += 1;
  } catch (error) {
    if (generation !== requestGeneration || requestController?.signal.aborted) return;
    errorMessage.value = readableError(error);
  } finally {
    if (generation === requestGeneration) loading.value = false;
  }
}

async function goRoot(): Promise<void> {
  if (creating.value) return;
  path.value = [];
  await loadPage(true);
}

async function goToPath(index: number): Promise<void> {
  if (creating.value) return;
  path.value = path.value.slice(0, index + 1);
  await loadPage(true);
}

async function openDirectory(directory: GuangyaItem): Promise<void> {
  if (creating.value) return;
  path.value = [...path.value, { id: directory.fileId, name: directory.fileName }];
  await loadPage(true);
}

async function openCreateForm(): Promise<void> {
  if (creating.value) return;
  createFormOpen.value = true;
  createErrorMessage.value = '';
  await nextTick();
  newFolderInput.value?.focus();
}

function cancelCreate(): void {
  if (creating.value) return;
  createFormOpen.value = false;
  newFolderName.value = '';
  createErrorMessage.value = '';
}

async function createFolder(): Promise<void> {
  if (creating.value) return;
  const name = newFolderName.value.trim();
  const validationError = validateGuangyaName(name);
  if (validationError) {
    createErrorMessage.value = validationError.replaceAll('文件名', '文件夹名称');
    return;
  }

  const parentId = currentFolder.value.id;
  creating.value = true;
  createErrorMessage.value = '';
  try {
    const fileId = await props.api.createCloudDirectory(parentId, name);
    const nextPath = [...path.value, { id: fileId, name }];
    createFormOpen.value = false;
    newFolderName.value = '';
    emit('select', { id: fileId, name, path: nextPath, usedAt: 0 });
  } catch (error) {
    createErrorMessage.value = readableError(error);
  } finally {
    creating.value = false;
  }
}

function close(): void {
  if (!creating.value) emit('close');
}

function confirm(): void {
  if (!creating.value) emit('select', currentFolder.value);
}

const panel = ref<HTMLElement>();
useDialogFocus(panel);
onMounted(() => { void loadPage(true); });
onBeforeUnmount(() => requestController?.abort());
</script>

<template>
  <div class="gya-folder-mask gya-dialog-theme" @keydown.esc.prevent.stop="close" @mousedown.self="close">
    <section ref="panel" tabindex="-1" class="gya-folder-panel" data-test="folder-picker" role="dialog" aria-modal="true" aria-label="选择保存文件夹">
      <header>
        <div>
          <h3>选择保存文件夹</h3>
          <p :title="currentPathText">当前位置：{{ currentPathText }}</p>
        </div>
        <button class="gya-icon-button" :disabled="creating" aria-label="关闭文件夹选择" @click="close">×</button>
      </header>

      <div class="gya-folder-body">
      <nav class="gya-breadcrumb" aria-label="文件夹路径">
        <button :class="{ active: path.length === 0 }" :disabled="creating" @click="goRoot">全部文件</button>
        <template v-for="(segment, index) in path" :key="segment.id">
          <span>/</span>
          <button :class="{ active: index === path.length - 1 }" :disabled="creating" @click="goToPath(index)">{{ segment.name }}</button>
        </template>
      </nav>

      <div class="gya-folder-toolbar">
        <div><strong>文件夹</strong><small>进入目录浏览，或在当前位置新建</small></div>
        <button v-if="!createFormOpen" class="gya-new-folder-button" data-test="new-folder-button" :disabled="creating" @click="openCreateForm"><span aria-hidden="true">＋</span> 新建文件夹</button>
      </div>

      <form v-if="createFormOpen" class="gya-create-folder" @submit.prevent="createFolder" @keydown.esc.prevent.stop="cancelCreate">
        <label for="gya-new-folder-name">在“{{ currentFolder.name }}”中新建文件夹</label>
        <div class="gya-create-controls">
          <input
            id="gya-new-folder-name"
            ref="newFolderInput"
            v-model="newFolderName"
            data-test="new-folder-name"
            maxlength="255"
            autocomplete="off"
            placeholder="输入文件夹名称"
            :disabled="creating"
            :aria-invalid="Boolean(createErrorMessage)"
            aria-describedby="gya-create-folder-error"
          >
          <button type="button" :disabled="creating" @click="cancelCreate">取消</button>
          <button class="gya-primary" data-test="create-folder-submit" type="submit" :disabled="creating">
            {{ creating ? '创建中…' : '创建并选择' }}
          </button>
        </div>
        <p v-if="createErrorMessage" id="gya-create-folder-error" class="gya-create-error" role="alert">{{ createErrorMessage }}</p>
      </form>

      <div class="gya-folder-list" :aria-busy="loading">
        <button
          v-for="directory in directories"
          :key="directory.fileId"
          :title="directory.fileName"
          class="gya-folder-row"
          :disabled="creating"
          @click="openDirectory(directory)"
        >
          <span class="gya-folder-icon" aria-hidden="true">📁</span>
          <span>{{ directory.fileName }}</span>
          <span class="gya-folder-arrow" aria-hidden="true">›</span>
        </button>
        <div v-if="!loading && !errorMessage && directories.length === 0" class="gya-empty"><span aria-hidden="true">📂</span><strong>此目录没有子文件夹</strong><small>可点击上方“新建文件夹”并直接选作保存位置</small></div>
        <div v-if="loading" class="gya-empty">正在读取文件夹…</div>
        <div v-if="errorMessage" class="gya-error" role="alert">
          <span>{{ errorMessage }}</span>
          <button :disabled="creating" @click="loadPage(directories.length === 0)">重试</button>
        </div>
      </div>

      <button v-if="canLoadMore && !loading" class="gya-load-more" :disabled="creating" @click="loadPage(false)">
        加载更多（{{ directories.length }}/{{ total }}）
      </button>

      </div>
      <footer>
        <div class="gya-footer-actions">
          <button :disabled="creating" @click="close">取消</button>
          <button class="gya-primary" data-test="select-folder" :disabled="creating" @click="confirm">保存到这里</button>
        </div>
      </footer>
    </section>
  </div>
</template>

<style scoped>
.gya-folder-body{min-height:0;overflow:auto;overscroll-behavior:contain}.gya-folder-panel>header{flex:none;min-width:0}.gya-folder-panel>header>div{min-width:0}.gya-folder-panel>header p{max-width:480px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.gya-folder-panel footer{justify-content:flex-end!important}.gya-folder-panel .gya-folder-list{min-height:120px;max-height:38vh}.gya-folder-panel .gya-folder-row>span:nth-child(2){overflow-wrap:anywhere;white-space:normal}
.gya-folder-mask{position:fixed;inset:0;z-index:2147483647;display:grid;place-items:center;padding:20px;background:rgba(15,23,42,.56);backdrop-filter:blur(3px);font:14px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif}.gya-folder-panel{width:min(640px,calc(100vw - 32px));max-height:min(760px,calc(100vh - 40px));display:flex;flex-direction:column;overflow:hidden;border:1px solid #e2e8f0;border-radius:18px;background:#fff;color:#0f172a;box-shadow:0 28px 90px rgba(15,23,42,.34)}button,input{font:inherit}header{display:flex;align-items:flex-start;justify-content:space-between;padding:18px 20px 14px;border-bottom:1px solid #e2e8f0;background:linear-gradient(135deg,#fff 0%,#fff7ed 100%)}h3{margin:0;font-size:18px}header p{margin:5px 0 0;color:#64748b;font-size:12px;overflow-wrap:anywhere}.gya-icon-button{width:32px;height:32px;border:0;border-radius:8px;background:transparent;color:#64748b;font-size:25px;line-height:1;cursor:pointer}.gya-icon-button:hover{background:#fff;color:#0f172a}.gya-breadcrumb{display:flex;align-items:center;gap:5px;overflow-x:auto;padding:10px 18px;border-bottom:1px solid #f1f5f9;background:#fff;white-space:nowrap}.gya-breadcrumb button{border:0;background:transparent;color:#2563eb;cursor:pointer}.gya-breadcrumb button.active{color:#0f172a;font-weight:700}.gya-breadcrumb span{color:#94a3b8}.gya-folder-toolbar{display:flex;align-items:center;justify-content:space-between;gap:14px;padding:12px 18px 9px}.gya-folder-toolbar>div{min-width:0;display:grid}.gya-folder-toolbar small{color:#64748b;font-size:12px}.gya-new-folder-button{flex:none;border:1px solid #fdba74;border-radius:9px;background:#fff7ed;color:#c2410c;padding:8px 12px;font-weight:700;cursor:pointer}.gya-new-folder-button span{font-size:17px;line-height:0}.gya-create-folder{display:grid;gap:9px;margin:0 18px 10px;padding:12px;border:1px solid #fed7aa;border-radius:11px;background:#fffaf5}.gya-create-folder label{font-weight:700}.gya-create-controls{display:grid;grid-template-columns:minmax(0,1fr) auto auto;gap:8px}.gya-create-controls input{min-width:0;border:1px solid #cbd5e1;border-radius:8px;padding:8px 10px;color:#0f172a;background:#fff}.gya-create-controls input:focus{border-color:#f97316;outline:3px solid rgba(249,115,22,.14)}.gya-create-controls button,footer button{border:1px solid #cbd5e1;border-radius:8px;background:#fff;color:#334155;padding:8px 15px;cursor:pointer}.gya-create-error{margin:0;color:#b91c1c;font-size:12px}.gya-folder-list{min-height:220px;flex:1;overflow:auto;margin:0 10px 10px;padding:5px;border:1px solid #f1f5f9;border-radius:11px;background:#fbfdff}.gya-folder-row{width:100%;display:grid;grid-template-columns:28px minmax(0,1fr) 18px;align-items:center;gap:8px;padding:10px 12px;border:0;border-radius:9px;background:transparent;color:#1e293b;text-align:left;cursor:pointer}.gya-folder-row:hover{background:#fff7ed}.gya-folder-row>span:nth-child(2){overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.gya-folder-icon{font-size:18px}.gya-folder-arrow{color:#94a3b8;font-size:22px}.gya-empty{display:grid;justify-items:center;gap:5px;padding:38px 16px;color:#64748b;text-align:center}.gya-empty>span{font-size:30px}.gya-empty strong{color:#475569}.gya-empty small{font-size:12px}.gya-error{display:flex;align-items:center;justify-content:space-between;gap:12px;margin:12px;padding:12px;border-radius:10px;background:#fef2f2;color:#b91c1c}.gya-error button,.gya-load-more{border:1px solid #fdba74;border-radius:7px;background:#fff7ed;color:#c2410c;padding:7px 11px;cursor:pointer}.gya-load-more{align-self:center;margin:0 0 10px}.gya-primary{border-color:#f97316!important;background:#f97316!important;color:#fff!important;font-weight:700}button:disabled{cursor:not-allowed;opacity:.55}button:focus-visible,input:focus-visible{outline:3px solid rgba(249,115,22,.2);outline-offset:2px}footer{display:flex;align-items:center;justify-content:flex-end;gap:10px;padding:14px 18px;border-top:1px solid #e2e8f0;background:#fff}.gya-footer-actions{display:flex;gap:10px}
@media(max-width:560px){.gya-folder-mask{padding:8px}.gya-folder-panel{width:100%;max-height:calc(100vh - 16px);border-radius:15px}.gya-folder-toolbar{align-items:flex-start}.gya-folder-toolbar small{display:none}.gya-create-controls{grid-template-columns:1fr 1fr}.gya-create-controls input{grid-column:1/-1}.gya-create-controls button{width:100%}.gya-footer-actions{display:grid;width:100%;grid-template-columns:1fr 1.4fr}.gya-footer-actions button{width:100%}}
</style>
