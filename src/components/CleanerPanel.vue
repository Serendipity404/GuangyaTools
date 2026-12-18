<script setup lang="ts">
import { useProgressDisplay } from '../composables/useProgressDisplay';
import ToolDrawer from './ToolDrawer.vue';
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import CleanupRuleEditor from './CleanupRuleEditor.vue';
import { cleanupRuleSummary, normalizeCleanupSuffixes } from '../utils/cleanupRulePresentation';
import ConfirmDialog from './ConfirmDialog.vue';
import RequestSpeedControl from './RequestSpeedControl.vue';
import type { CleanupMatch, CleanupRule, DirectoryRef, GuangyaItem, ProgressInfo } from '../types';
import type { GuangyaApiLike } from '../services/guangyaApi';
import { getAuthContext } from '../services/authCapture';
import { extractCloudAddAccountId } from '../services/cloudAddPreferences';
import { filterCleanupMatches, validateCleanupRule, scanCleanup, trashCleanupItems } from '../services/cleaner';
import {
  createCleanupRule,
  clearCleanerDefaults,
  loadLastRules,
  saveLastRules,
  loadCleanerDefaults,
  saveCleanerDefaults,
  type LoadedCleanerDefaults,
} from '../services/cleanerDefaults';
import { getCurrentDirectory } from '../services/pageAdapter';
import { useConfirmation } from '../composables/useConfirmation';
import { createOperationRequestContext } from '../services/requestContext';
import { initializeOperationSpeedMode } from '../services/requestSpeedSettings';
import { ProgressTracker } from '../services/progressTracker';

const props = defineProps<{ api: GuangyaApiLike; directory: DirectoryRef }>();
const emit = defineEmits<{ close: []; completed: [] }>();
const {
  confirmation,
  askConfirmation,
  confirmConfirmation,
  cancelConfirmation,
  disposeConfirmation,
} = useConfirmation();

const speedMode = ref(initializeOperationSpeedMode());
const initialDefaults = loadCleanerDefaults();
const editor = ref<InstanceType<typeof CleanupRuleEditor>>();
const isAdvanced = (defaults: LoadedCleanerDefaults) => defaults.source === 'saved' && defaults.rules[0]?.kind !== 'quick';
const initialQuick = (defaults: LoadedCleanerDefaults): CleanupRule => defaults.rules[0]?.kind === 'quick'
  ? { ...defaults.rules[0] } : { ...createCleanupRule('quick'), pattern: 'txt' };
const last = loadLastRules();
const advanced = ref(last?.advanced ?? isAdvanced(initialDefaults));
const rules = ref<CleanupRule[]>(last?.rules ?? (advanced.value ? initialDefaults.rules : []));
const quick = ref(last?.quick ?? initialQuick(initialDefaults));
const autoSaveStatus = ref(last ? '已恢复上次规则' : '规则自动保存');
let saveTimer: ReturnType<typeof setTimeout> | undefined;
function persistRules() {
  clearTimeout(saveTimer);
  saveTimer = undefined;
  try {
    saveLastRules({ advanced: advanced.value, rules: rules.value, quick: quick.value });
    autoSaveStatus.value = '规则已自动保存';
  } catch {
    autoSaveStatus.value = '自动保存失败，请检查规则或脚本存储';
  }
}
watch([rules, advanced, quick], () => {
  clearTimeout(saveTimer);
  autoSaveStatus.value = '正在保存规则…';
  saveTimer = setTimeout(persistRules, 200);
}, { deep: true, flush: 'sync' });
function flushRules() { if (saveTimer !== undefined) persistRules(); }
window.addEventListener('pagehide', flushRules);
const keep = ref(false);
const keepRule = createCleanupRule('keepMedia');
const effective = computed(() => advanced.value ? rules.value : keep.value ? [keepRule] : [quick.value]);
const suffixes = computed(() => normalizeCleanupSuffixes(quick.value.pattern));
function toggleSuffix(ext: string) {
  const values = new Set(suffixes.value);
  if (!values.delete(ext)) values.add(ext);
  quick.value.pattern = [...values].join(', ');
}
function changeMode(value: boolean) {
  if (advanced.value === value) return;
  cancelRuleEdit();
  advanced.value = value;
  keep.value = false;
}
function setLimit(key: 'minSizeMb' | 'maxSizeMb', event: Event) {
  const input = event.target as HTMLInputElement;
  quick.value[key] = input.validity.badInput ? NaN : input.value === '' ? undefined : input.valueAsNumber;
}
const editingRuleId = ref<string | null>(null);
const editingRule = computed(() => rules.value.find(rule => rule.id === editingRuleId.value) || null);
const editorResetKey = ref(0);
const ruleEditorHost = ref<HTMLElement | null>(null);
const draftPending = ref(false);
const configurationMessage = ref('');
let configurationGeneration = 0;
const recursive = ref(initialDefaults.recursive);
const saveRecursiveSetting = ref(initialDefaults.includesRecursive);
const hasSavedDefaults = ref(initialDefaults.source === 'saved');
const presetMessage = ref(initialDefaults.message || (!last && initialDefaults.source === 'saved' ? '已自动加载保存的默认规则' : ''));
const matches = ref<CleanupMatch[]>([]);
const selectedIds = ref(new Set<string>());
const busy = ref(false);
const scanState = ref<'idle' | 'scanning' | 'complete' | 'failed' | 'canceled'>('idle');
const operationMessage = ref('');
const progress = useProgressDisplay();
const progressPercent = computed(() => {
  if (!progress.value || progress.value.total <= 0) return 0;
  return Math.round(Math.min(100, Math.max(0, (progress.value.current / progress.value.total) * 100)));
});
const errorMessage = ref('');
const failedItems = ref<GuangyaItem[]>([]);
const retryable = computed(() => failedItems.value.filter(item => selectedIds.value.has(item.fileId)));
const page = ref(1);
const pageSize = 50;
let controller: AbortController | null = null;
const progressTracker = new ProgressTracker((value) => { progress.value = value; });

const quickError = computed(() => advanced.value || keep.value ? null : validateCleanupRule(quick.value));
const canScan = computed(() => !busy.value && !quickError.value && (draftPending.value || effective.value.some(rule => rule.enabled)));
function prepareRules() {
  if (!canScan.value || (advanced.value && !editor.value?.commitForScan())) return false;
  if (!effective.value.some(r => r.enabled)) { errorMessage.value = '请至少启用一条清理规则'; return false; }
  return true;
}
const selectedItems = computed(() => matches.value.filter(({ item }) => selectedIds.value.has(item.fileId)).map(({ item }) => item));
const selectedSize = computed(() => selectedItems.value.reduce((sum, item) => sum + (item.resType === 1 ? item.fileSize : 0), 0));
const search = ref('');
const typeFilter = ref('');
const sort = ref('');
const onlySelected = ref(false);
const typeLabel = (i: GuangyaItem) => i.resType === 2 ? '目录' : (i.ext || i.fileName.match(/\.([^.]+)$/)?.[1] || '无后缀').replace(/^\./, '').toUpperCase();
const types = computed(() => [...new Set(matches.value.map(m => typeLabel(m.item)))].sort());
const ruleNames = computed(() => new Map(effective.value.map(r => [r.id, cleanupRuleSummary(r)])));
const filtered = computed(() => {
  const keyword = search.value.trim().toLowerCase();
  const rows = matches.value.filter(({item,path}) => (!typeFilter.value || typeLabel(item) === typeFilter.value)
    && (!onlySelected.value || selectedIds.value.has(item.fileId))
    && (!keyword || `${path || ''}/${item.fileName}`.toLowerCase().includes(keyword)));
  const direction = sort.value.endsWith('Desc') ? -1 : 1;
  if (sort.value) rows.sort(({item:a},{item:b}) => direction * (sort.value.startsWith('size') ? a.fileSize - b.fileSize : a.fileName.localeCompare(b.fileName)));
  return rows;
});
const hiddenCount = computed(() => selectedItems.value.length - filtered.value.filter(m => selectedIds.value.has(m.item.fileId)).length);
const totalPages = computed(() => Math.max(1, Math.ceil(filtered.value.length / pageSize)));
const pageMatches = computed(() => filtered.value.slice((page.value - 1) * pageSize, page.value * pageSize));
watch([search,typeFilter,sort,onlySelected], () => { page.value = 1; });
watch(totalPages, count => { page.value = Math.min(page.value, count); });
const currentOwner = () => extractCloudAddAccountId(getAuthContext());
let scanOwner: string | null = null;

function formatSize(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit += 1; }
  return `${value.toFixed(unit ? 1 : 0)} ${units[unit]}`;
}

function cancelRuleEdit(): void {
  if (busy.value) return;
  editingRuleId.value = null;
  editorResetKey.value += 1;
  draftPending.value = false;
}
async function editRule(id: string): Promise<void> {
  if (busy.value || draftPending.value) return;
  editingRuleId.value = id;
  await nextTick();
  ruleEditorHost.value?.scrollIntoView?.({ block: 'nearest' });
  ruleEditorHost.value?.querySelector<HTMLElement>('textarea, select, input:not([type="checkbox"]):not([type="radio"])')?.focus({ preventScroll: true });
}
function ruleKey(rule: CleanupRule): string {
  return JSON.stringify([rule.kind, rule.pattern, rule.fileType, rule.matchMode, rule.caseSensitive, rule.minSizeMb, rule.maxSizeMb, rule.enabled]);
}
function commitRules(next: CleanupRule[]): void {
  if (busy.value || !next.length) return;
  if (editingRuleId.value) {
    rules.value = rules.value.map(rule => rule.id === editingRuleId.value ? { ...next[0], id: rule.id } : rule);
  } else {
    const seen = new Set(rules.value.map(ruleKey));
    const additions = next.filter(rule => {
      const key = ruleKey(rule);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    rules.value = [...rules.value, ...additions];
    configurationMessage.value = `已添加 ${additions.length} 条规则${additions.length < next.length ? `，跳过 ${next.length - additions.length} 条重复规则` : ''}，请预扫描确认结果。`;
  }
  cancelRuleEdit();
}
function removeRule(id: string): void {
  if (busy.value || draftPending.value) return;
  rules.value = rules.value.filter(rule => rule.id !== id);
}
function toggleRule(id: string): void {
  if (busy.value || draftPending.value) return;
  rules.value = rules.value.map(rule => rule.id === id ? { ...rule, enabled: !rule.enabled } : rule);
}
watch([rules, recursive, advanced, keep, quick], () => {
  configurationGeneration += 1;
  clearScanResults();
  errorMessage.value = '';
  configurationMessage.value = '规则或扫描范围已更改，请重新扫描。';
}, { deep: true, flush: 'sync' });
function clearScanResults(): void {
  search.value = typeFilter.value = sort.value = '';
  onlySelected.value = false;
  scanState.value = 'idle';
  operationMessage.value = '';
  matches.value = [];
  selectedIds.value = new Set();
  failedItems.value = [];
  progress.value = null;
  page.value = 1;
}
function applyDefaults(loaded: LoadedCleanerDefaults, message: string): void {
  advanced.value = isAdvanced(loaded);
  if (advanced.value) rules.value = loaded.rules;
  else quick.value = initialQuick(loaded);
  if (loaded.source === 'builtin') rules.value = [];
  keep.value = false;
  recursive.value = loaded.recursive;
  saveRecursiveSetting.value = loaded.includesRecursive;
  hasSavedDefaults.value = loaded.source === 'saved';
  presetMessage.value = loaded.message || message;
  errorMessage.value = '';
  cancelRuleEdit();
  configurationMessage.value = '';
  clearScanResults();
}
function saveCurrentDefaults(): void {
  if (keep.value || !prepareRules()) return;
  errorMessage.value = '';
  try {
    saveCleanerDefaults(effective.value, {
      includeRecursive: saveRecursiveSetting.value,
      recursive: recursive.value,
    });
    hasSavedDefaults.value = true;
    presetMessage.value = saveRecursiveSetting.value
      ? `已保存 ${effective.value.length} 条默认规则，并记住“包含全部子目录”为${recursive.value ? '开启' : '关闭'}`
      : `已保存 ${effective.value.length} 条默认规则；未保存递归设置`;
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : String(error);
  }
}
function restoreSavedDefaults(): void {
  if (busy.value || draftPending.value) return;
  const loaded = loadCleanerDefaults();
  applyDefaults(loaded, loaded.source === 'saved' ? '已恢复保存的默认规则' : '没有可恢复的已保存默认规则');
}
async function restoreBuiltInDefaults(): Promise<void> {
  if (busy.value || draftPending.value) return;
  if (!await askConfirmation({
    title: '清除已保存的默认规则',
    message: '将清除已保存的默认设置和上次使用的规则，恢复内置 TXT 条件。不会清理网盘文件。',
    confirmText: '清除并恢复',
    danger: true,
  })) return;
  applyDefaults(clearCleanerDefaults(), '已清除保存并恢复内置 txt 默认规则');
}
function toggleItem(fileId: string, checked: boolean): void {
  if (checked) selectedIds.value.add(fileId);
  else selectedIds.value.delete(fileId);
}
function batchSelect(action: 'all' | 'none' | 'invert') {
  const next = new Set(selectedIds.value);
  for (const {item} of filtered.value) {
    if (action === 'none' || (action === 'invert' && next.has(item.fileId))) next.delete(item.fileId);
    else next.add(item.fileId);
  }
  selectedIds.value = next;
}
function selectNone(): void { selectedIds.value = new Set(); }
function updateProgress(value: ProgressInfo): void { progressTracker.update(value); }

async function scan(): Promise<void> {
  if (!prepareRules()) return;
  configurationMessage.value = '';
  clearScanResults();
  scanState.value = 'scanning';
  busy.value = true;
  errorMessage.value = '';
  failedItems.value = [];
  controller = new AbortController();
  progressTracker.reset();
  const context = createOperationRequestContext(speedMode.value, { signal: controller.signal });
  try {
    scanOwner = currentOwner();
    const result = await scanCleanup(props.api, props.directory.id, effective.value, {
      recursive: recursive.value,
      signal: controller.signal,
      context,
      onProgress: updateProgress,
    });
    controller.signal.throwIfAborted();
    if (scanOwner && scanOwner !== currentOwner()) throw Error('账号已变化，请重新扫描');
    scanOwner = currentOwner();
    matches.value = result;
    scanState.value = 'complete';
    progressTracker.finish({ phase: 'scan', message: `扫描完成，命中 ${matches.value.length} 项` });
    selectedIds.value = new Set(result.filter(m => !m.review).map(m => m.item.fileId));
    page.value = 1;
  } catch (error) {
    scanState.value = controller.signal.aborted ? 'canceled' : 'failed';
    if (!controller.signal.aborted) errorMessage.value = error instanceof Error ? error.message : String(error);
  } finally {
    busy.value = false;
    controller = null;
  }
}

async function retryFailures(): Promise<void> {
  if (!canScan.value) return;
  operationMessage.value = '';
  busy.value = true;
  errorMessage.value = '';
  controller = new AbortController();
  progressTracker.reset();
  const context = createOperationRequestContext(speedMode.value, { signal: controller.signal });
  let present: GuangyaItem[] = [];
  try {
    const walk = recursive.value ? await props.api.walkDescendants(props.directory.id, { signal: controller.signal, context, onProgress: updateProgress }) : null;
    if (walk?.complete === false) throw Error('复扫不完整，请重新扫描');
    const currentItems = walk?.items ?? await props.api.listAllChildren(props.directory.id, { signal: controller.signal, context });
    controller.signal.throwIfAborted();
    const currentIds = new Set(currentItems.map((item) => item.fileId));
    present = retryable.value.filter((item) => currentIds.has(item.fileId));
    const goneIds = new Set(failedItems.value.filter((item) => !currentIds.has(item.fileId)).map((item) => item.fileId));
    if (goneIds.size) {
      matches.value = matches.value.filter(({ item }) => !goneIds.has(item.fileId));
      emit('completed');
    }
    failedItems.value = failedItems.value.filter(item => !goneIds.has(item.fileId));
  } catch (error) {
    if (!controller.signal.aborted) errorMessage.value = error instanceof Error ? error.message : String(error);
  } finally {
    busy.value = false;
    controller = null;
  }
  if (present.length) await execute(present);
  else if (!errorMessage.value) errorMessage.value = '失败项已经不在当前目录中，已按最新列表刷新结果';
}

async function execute(items = selectedItems.value): Promise<void> {
  if (!items.length || !canScan.value) return;
  const confirmedGeneration = configurationGeneration;
  const selection = new Set(selectedIds.value);
  const unchanged = () => configurationGeneration === confirmedGeneration && scanOwner === currentOwner()
    && selection.size === selectedIds.value.size && [...selection].every(id => selectedIds.value.has(id));
  const submitted = new Set(items.map(i => i.fileId));
  const outside = items.length - filtered.value.filter(m => submitted.has(m.item.fileId)).length;
  const folders = items.filter(i => i.resType === 2).length;
  const current = getCurrentDirectory();
  if (!current || current.id !== props.directory.id) {
    errorMessage.value = '当前目录已经变化，请关闭面板后重新扫描';
    return;
  }
  if (!await askConfirmation({
    title: '将选中项移入回收站',
    message: `${props.directory.name}（${recursive.value ? '含子目录' : '仅当前目录'}）将移入回收站 ${items.length} 项，文件合计 ${formatSize(items.reduce((s, i) => s + (i.resType === 1 ? i.fileSize : 0), 0))}。${outside ? `其中 ${outside} 项在当前筛选范围外。` : ''}${folders ? `包含 ${folders} 个目录，目录内所有内容也将移入回收站，未计入文件大小。` : ''}不会永久删除或清空回收站。`,
    confirmText: '移入回收站',
    danger: true,
  })) return;
  if (!unchanged() || !canScan.value) {
    errorMessage.value = '确认期间规则或扫描范围已变化，或账号、选择发生变化，请重新扫描';
    return;
  }
  const confirmedCurrent = getCurrentDirectory();
  if (!confirmedCurrent || confirmedCurrent.id !== props.directory.id) {
    errorMessage.value = '确认期间当前目录已经变化，请关闭面板后重新扫描';
    return;
  }

  busy.value = true;
  operationMessage.value = '';
  errorMessage.value = '';
  controller = new AbortController();
  progressTracker.reset();
  const context = createOperationRequestContext(speedMode.value, { signal: controller.signal });
  try {
    const latestWalk = recursive.value
      ? await props.api.walkDescendants(props.directory.id, { signal: controller.signal, context, purpose: 'verification', onProgress: updateProgress })
      : null;
    if (latestWalk?.complete === false) throw new Error(latestWalk.incompleteReason || '执行前复扫不完整');
    const latestItems = latestWalk?.items
      ?? await props.api.listAllChildren(props.directory.id, { signal: controller.signal, context, purpose: 'verification', onProgress: updateProgress });
    controller.signal.throwIfAborted();
    if (!unchanged() || getCurrentDirectory()?.id !== props.directory.id) throw Error('账号、目录或选择已变化，请重新扫描');
    const latest = new Map(filterCleanupMatches(latestItems, effective.value).map(({item}) => [item.fileId, item]));
    const fields = ['fileName','parentId','fullParentIds','fileSize','fileType','resType','ext'] as const;
    const missing = items.filter(item => {
      const fresh = latest.get(item.fileId);
      return !fresh || fields.some(key => fresh[key] !== item[key]);
    });
    if (missing.length) {
      errorMessage.value = `确认后有 ${missing.length} 个选中项已变化或不再匹配，请重新扫描`;
      return;
    }
    const summary = await trashCleanupItems(props.api, items, {
      signal: controller.signal,
      context,
      onProgress: updateProgress,
    });
    progressTracker.finish({ phase: 'trash', message: summary.outcomeUnknown ? '操作结果未知，请刷新确认' : '回收站操作完成' });
    operationMessage.value = `已移入回收站 ${summary.succeeded.length} 项${summary.outcomeUnknown ? '，部分结果未知，请刷新确认' : summary.failed.length || summary.unsubmitted?.length ? '，部分项目未完成，请查看错误提示' : ''}`;
    const succeeded = new Set(summary.succeeded.map((item) => item.fileId));
    matches.value = matches.value.filter(({ item }) => !succeeded.has(item.fileId));
    failedItems.value = [...summary.failed.flatMap((failure) => failure.items), ...(summary.unsubmitted || [])];
    selectedIds.value = new Set(failedItems.value.map((item) => item.fileId));
    if (summary.outcomeUnknown) errorMessage.value = '存在结果未知的批次，已停止后续操作，请刷新目录确认后再重试';
    else if (summary.failed.length || summary.unsubmitted?.length) errorMessage.value = `${summary.failed.length} 个批次失败或被限流停止，可点击“重试失败项”`;
    if (summary.succeeded.length) emit('completed');
  } catch (error) {
    if (!controller.signal.aborted) errorMessage.value = error instanceof Error ? error.message : String(error);
  } finally {
    busy.value = false;
    controller = null;
  }
}

function cancel(): void {
  if (busy.value) operationMessage.value = '已取消后续操作；已提交的操作仍会等待结果。';
  progressTracker.stop();
  controller?.abort(new DOMException('用户取消操作', 'AbortError'));
}
onBeforeUnmount(() => {
  window.removeEventListener('pagehide', flushRules);
  flushRules();
  cancel();
  disposeConfirmation();
});
</script>

<template>
  <ToolDrawer title="清理文件" panel-class="gya-cleaner" wide
    :context="`${directory.name} · ${recursive ? '含子目录' : '仅当前目录'}${matches.length ? ` · 命中 ${matches.length} 项` : ''}`"
    :busy="busy" @close="emit('close')">
    <div class="gya-clean-workspace has-matches">
    <div class="gya-clean-config">
    <section class="gya-card gya-clean-scope">
      <label class="gya-scope"><input v-model="recursive" type="checkbox" :disabled="busy"> 包含全部子目录</label>
      <RequestSpeedControl v-model="speedMode" :disabled="busy" />
    </section>

    <section class="gya-card">
      <div class="clean-tabs" role="group" aria-label="清理模式">
        <button :disabled="busy" :aria-pressed="!advanced" @click="changeMode(false)">快捷清理</button>
        <button :disabled="busy" :aria-pressed="advanced" @click="changeMode(true)">高级自定义</button>
      </div>
      <div v-if="!advanced" class="quick-fields">
        <label class="keep-choice"><input v-model="keep" type="checkbox" :disabled="busy"> 仅保留视频与字幕</label>
        <p v-if="keep" class="gya-rule-guidance">扫描其他文件，保留所有目录、识别到的视频和字幕（包括 SUB、IDX、SUP）。未知类型需手动勾选。此模式不保存为默认。</p>
        <template v-else>
          <div class="quick-chips"><button v-for="ext in ['txt','jpg','jpeg','png','url','html','htm']" :key="ext" :aria-pressed="suffixes.includes(ext)" :disabled="busy" @click="toggleSuffix(ext)">{{ ext.toUpperCase() }}</button></div>
          <label>文件后缀<input v-model="quick.pattern" :disabled="busy" placeholder="多个用逗号或空格分隔，留空不限" aria-label="文件后缀"></label>
          <label>文件名包含<input v-model="quick.keyword" :disabled="busy" placeholder="输入关键词，留空不限"></label>
          <div class="quick-range"><label v-for="key in (['minSizeMb','maxSizeMb'] as const)" :key="key">{{ key === 'minSizeMb' ? '最小' : '最大' }}大小（MB）<input type="number" min="0" step="any" :disabled="busy" :value="quick[key]" placeholder="不限" @input="setLimit(key, $event)"></label></div>
          <small :class="{'gya-error':quickError}">{{ quickError || '后缀任选其一，其他已填条件需同时满足。' }}</small>
        </template>
      </div>
      <template v-else>
      <div class="gya-card-heading">
        <div><strong>清理规则</strong></div>
        <small>启用 {{ rules.filter(rule => rule.enabled).length }} 条 · 符合任一条即可</small>
      </div>
      <div ref="ruleEditorHost">
      <CleanupRuleEditor ref="editor"
        :rule="editingRule"
        :reset-key="editorResetKey"
        :disabled="busy"
        @commit="commitRules"
        @cancel="cancelRuleEdit"
        @pending-change="pending => { draftPending = pending; if (pending) { configurationGeneration++; clearScanResults() } }"
      />
      </div>
      <p v-if="draftPending" class="gya-rule-guidance" role="status">扫描时会自动{{ editingRule ? '保存修改' : '添加当前条件' }}。</p>
      <div class="gya-rule-list" aria-label="已添加的清理规则">
        <div v-for="rule in rules" :key="rule.id" class="gya-rule-summary-row" :class="{ 'is-disabled': !rule.enabled, 'is-editing': editingRuleId === rule.id }">
          <input type="checkbox" :checked="rule.enabled" :disabled="busy || draftPending" :aria-label="`启用规则：${cleanupRuleSummary(rule)}`" @change="toggleRule(rule.id)">
          <button class="gya-rule-summary" :disabled="busy || draftPending" :aria-label="`编辑规则：${cleanupRuleSummary(rule)}`" @click="editRule(rule.id)"><span>{{ cleanupRuleSummary(rule) }}</span><small>{{ editingRuleId === rule.id ? '正在编辑' : rule.enabled ? '点击修改' : '已停用' }}</small></button>
          <button class="gya-danger-link" :disabled="busy || draftPending" :aria-label="`删除规则：${cleanupRuleSummary(rule)}`" @click="removeRule(rule.id)">删除</button>
        </div>
        <div v-if="!rules.length" class="gya-empty-state">还没有清理规则，请在上方选择类别并添加条件。</div>
      </div>

      </template>
      <small role="status" class="gya-preset-message">{{ autoSaveStatus }}</small>
      <details class="gya-settings">
        <summary>默认规则{{ hasSavedDefaults ? ' · 已保存' : '' }}</summary>
      <div class="gya-defaults">
        <label><input v-model="saveRecursiveSetting" type="checkbox" :disabled="busy"> 保存默认时记住递归设置</label>
        <div class="gya-default-buttons">
          <button class="gya-secondary" :disabled="!canScan || keep" @click="saveCurrentDefaults">保存为默认</button>
          <button class="gya-secondary" :disabled="busy || draftPending || !hasSavedDefaults" @click="restoreSavedDefaults">恢复已保存</button>
          <button class="gya-secondary" :disabled="busy || draftPending" @click="restoreBuiltInDefaults">恢复内置默认</button>
        </div>
      </div>
      </details>
      <p v-if="presetMessage" class="gya-preset-message" role="status">{{ presetMessage }}</p>
    </section>

    <div v-if="progress" class="gya-progress" role="progressbar" :aria-valuenow="progressPercent" aria-valuemin="0" aria-valuemax="100">
      <div class="gya-progress-head"><span>{{ progress.message }}</span><b>{{ progressPercent }}%</b></div>
      <div class="gya-progress-track"><span :style="{ width: `${progressPercent}%` }"></span></div>
    </div>
    <p v-if="errorMessage" class="gya-error" role="alert">{{ errorMessage }}</p>
    <p v-if="configurationMessage" class="gya-preset-message" role="status">{{ configurationMessage }}</p>
    <p v-if="operationMessage" class="gya-preset-message" role="status">{{ operationMessage }}</p>
    <div v-if="scanState === 'complete' && !matches.length && !operationMessage" class="gya-empty-state" role="status">扫描完成，没有符合当前规则的项目。可调整规则后重新扫描。</div>
    <div v-if="scanState === 'canceled' && !operationMessage" class="gya-empty-state" role="status">扫描已取消，可重新开始。</div>

    </div>
    <section v-if="!matches.length" class="clean-empty"><strong>扫描结果</strong><p>{{ busy ? '正在扫描…' : scanState === 'complete' ? '没有符合条件的项目' : '选择清理条件后点击「扫描文件」' }}</p><small>扫描只预览，确认后才会移入回收站。</small></section>
    <section v-else class="gya-card gya-results-card">
      <div class="gya-card-heading gya-result-heading">
        <div><strong>扫描结果</strong></div>
        <small>命中 {{ matches.length }} 项 · 筛选后 {{ filtered.length }} 项</small>
      </div>
      <div class="clean-filter">
        <input type="search" v-model="search" placeholder="搜索名称或路径" aria-label="搜索名称或路径">
        <select v-model="typeFilter" aria-label="筛选类型"><option value="">所有类型</option><option v-for="t in types" :key="t">{{ t }}</option></select>
        <select v-model="sort" aria-label="结果排序"><option value="">默认顺序</option><option value="name">名称升序</option><option value="nameDesc">名称降序</option><option value="sizeDesc">从大到小</option><option value="size">从小到大</option></select>
      </div>
      <div class="clean-actions">
        <label><input type="checkbox" v-model="onlySelected"> 仅看已选</label>
        <span>筛选结果（跨页）</span>
        <button :disabled="busy" @click="batchSelect('all')">全选</button>
        <button :disabled="busy" @click="batchSelect('none')">全不选</button>
        <button :disabled="busy" @click="batchSelect('invert')">反选</button>
      </div>
      <p class="gya-rule-guidance" v-if="matches.some(m => m.review)">未知类型已默认取消勾选，请先核对文件。</p>
      <div v-if="!filtered.length" class="gya-empty-state">没有符合筛选条件的项目</div>
      <div v-else class="gya-table-wrap">
        <table><thead><tr><th></th><th>名称</th><th>类型</th><th>大小</th><th>命中规则</th></tr></thead>
          <tbody><tr v-for="match in pageMatches" :key="match.item.fileId">
            <td><input type="checkbox" :aria-label="`选择 ${match.item.fileName}`" :checked="selectedIds.has(match.item.fileId)" :disabled="busy" @change="toggleItem(match.item.fileId, ($event.target as HTMLInputElement).checked)"></td>
            <td>{{ match.item.fileName }}<small>{{ match.path || '.' }}/</small></td><td>{{ typeLabel(match.item) }}<small v-if="match.review">待核对</small></td>
            <td>{{ match.item.resType === 1 ? formatSize(match.item.fileSize) : '-' }}</td><td>{{ match.ruleIds.map(id => ruleNames.get(id)).join('、') }}</td>
          </tr></tbody></table>
      </div>
      <div v-if="totalPages > 1" class="gya-pagination"><button :disabled="page <= 1" @click="page--">上一页</button><span>{{ page }} / {{ totalPages }}</span><button :disabled="page >= totalPages" @click="page++">下一页</button></div>
    </section>
    </div>
    <template #footer>
      <div class="gya-footer-hint"><strong>{{ matches.length ? `已选 ${selectedItems.length} 项 · ${formatSize(selectedSize)}` : '扫描后可勾选要清理的文件' }}</strong><small>{{ hiddenCount ? `筛选外已选 ${hiddenCount} 项 · ` : '' }}仅移入回收站，不会永久删除</small></div>
      <button class="clean-clear" v-if="selectedItems.length" :disabled="busy" @click="selectNone">清空全部选择</button>
      <div class="gya-footer-actions">
        <button class="gya-secondary" :disabled="busy" @click="emit('close')">关闭</button>
        <button v-if="busy" class="gya-secondary" @click="cancel">取消后续操作</button>
        <button v-if="retryable.length && !busy" class="gya-secondary" :disabled="!canScan" @click="retryFailures">重试失败项（{{ retryable.length }}）</button>
        <button v-if="!busy" :disabled="!canScan" :class="matches.length ? 'gya-secondary' : 'gya-primary'" @click="scan">{{ matches.length ? '重新扫描' : '扫描文件' }}</button>
        <button v-if="matches.length && !busy" class="gya-danger" :disabled="!canScan || !selectedItems.length" @click="execute()">将选中项移入回收站</button>
      </div>
    </template>
  </ToolDrawer>
  <ConfirmDialog
    :options="confirmation"
    @confirm="confirmConfirmation"
    @cancel="cancelConfirmation"
  />
</template>

<style scoped>
.gya-clean-scope{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:14px}
.gya-clean-scope .gya-scope{display:flex;align-items:center;flex-direction:row;gap:6px;border:0;background:transparent;padding:0}
.gya-clean-scope :deep(.gya-speed-control){margin:0;padding:0}
.gya-clean-workspace .gya-result-heading{flex-wrap:wrap}
.gya-results-card .gya-table-wrap table{table-layout:fixed;min-width:480px}
.gya-results-card th:first-child{width:40px}
.gya-results-card th:nth-child(3){width:65px}
.gya-results-card th:nth-child(4){width:90px}
.clean-filter{display:grid;grid-template-columns:minmax(110px,1fr) 105px 108px;gap:8px;font-size:13px}
.clean-actions{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin:12px 0;font-size:13px}
.clean-actions span{margin-left:auto;color:#64748b}
.clean-actions button,.clean-clear{border:0;background:transparent;color:#1d4ed8;cursor:pointer;padding:4px 0;font-size:13px}
.gya-results-card .gya-table-wrap td{white-space:normal;overflow-wrap:anywhere;line-height:1.45;font-size:13px}
.gya-results-card td small{display:block;color:#64748b}
@media(max-width:560px){.clean-filter{grid-template-columns:1fr 1fr}.clean-filter input{grid-column:1/-1}.clean-actions span{margin-left:0}}
.gya-results-card th:nth-child(5){width:132px}
.gya-results-card th{box-sizing:border-box}
.gya-clean-workspace .gya-clean-config{min-width:0}
@media(min-width:1100px){
  .gya-clean-workspace.has-matches{display:grid;grid-template-columns:minmax(410px,42%) minmax(0,1fr);gap:24px;min-height:0;height:100%}
  .has-matches .gya-clean-config{overflow:auto;padding-right:10px}
  .has-matches .gya-results-card{display:flex;flex-direction:column;min-width:0;min-height:0;margin:0}
  .has-matches .gya-results-card .gya-table-wrap{max-height:none;min-height:0;overflow:auto}
}
@media(max-width:1099px){.gya-clean-workspace.has-matches{display:flex;flex-direction:column;gap:20px}}
.clean-tabs,.quick-range{display:flex;gap:8px;margin-bottom:16px}
.clean-tabs button,.quick-range label{flex:1;min-width:0}
.clean-tabs button,.quick-chips button{border:1px solid #dbe3ed;background:white;color:#475569;padding:7px 10px;cursor:pointer;border-radius:8px}
.clean-tabs button[aria-pressed=true],.quick-chips button[aria-pressed=true]{color:#1d4ed8;background:#eff6ff;border-color:#93c5fd;font-weight:600}
.quick-fields{display:grid;gap:14px;margin-bottom:18px}
.quick-fields label:not(.keep-choice){display:grid;gap:6px;color:#475569;font-size:13px}
.quick-fields input:not([type=checkbox]),.clean-filter :is(input:not([type=checkbox]),select){box-sizing:border-box;min-width:0;width:100%;padding:9px;border:1px solid #cbd5e1;border-radius:8px;background:white;color:#1e293b}
.quick-chips{display:flex;gap:6px;flex-wrap:wrap;font-size:12px}
.quick-range{margin:0}.quick-fields small,.clean-empty{color:#64748b}
.clean-empty{display:grid;place-content:center;text-align:center;border:1px dashed #cbd5e1;border-radius:12px;padding:24px;background:#f8fafc}
.clean-empty strong{color:#334155;font-size:18px}
.gya-rule-guidance{margin:10px 0;color:#9a3412;font-size:13px}.gya-rule-list{display:grid;gap:8px;margin-top:14px}.gya-rule-summary-row{display:grid;grid-template-columns:18px minmax(0,1fr) auto;align-items:center;gap:12px;padding:10px 12px;border:1px solid #e2e8f0;border-radius:8px;background:#fff}.gya-rule-summary-row.is-disabled{background:#f8fafc;color:#64748b}.gya-rule-summary-row.is-editing{border-color:#fb923c}.gya-rule-summary{display:flex;align-items:center;justify-content:space-between;gap:12px;min-width:0;border:0;background:transparent;text-align:left;color:inherit;cursor:pointer;padding:2px 0}.gya-rule-summary span{overflow-wrap:anywhere;min-width:0}.gya-rule-summary small{flex:none;font-size:12px;color:#64748b}.gya-defaults.gya-defaults{margin-top:0;padding:0;border:0}
@media(max-width:560px){.gya-rule-summary{align-items:flex-start;flex-direction:column;gap:3px}.gya-rule-summary-row{gap:8px;padding:10px}}button,input,select{font:inherit}h2{margin:0;font-size:20px}.gya-card{margin-top:12px;padding:15px;border:1px solid #e2e8f0;border-radius:14px;background:#fff;box-shadow:0 1px 2px rgba(15,23,42,.03)}.gya-card:first-child{margin-top:0}.gya-card-heading{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:12px}.gya-card-heading>div:first-child{display:flex;align-items:center;gap:9px}.gya-card-heading>small{color:#64748b}.gya-step{display:grid;width:24px;height:24px;place-items:center;border-radius:8px;background:#fff7ed;color:#c2410c;font-size:12px;font-weight:800}.gya-step.done{background:#ecfdf5;color:#047857}.gya-scope{display:flex;align-items:center;justify-content:space-between;gap:14px;padding:11px 12px;border:1px solid #fed7aa;border-radius:10px;background:#fffaf5}.gya-scope>label{display:flex;align-items:flex-start;gap:9px}.gya-scope>label>span{display:grid}.gya-scope small{color:#9a3412;font-size:12px}.gya-safe-note{flex:none;border-radius:999px;background:#dcfce7;color:#166534;padding:5px 9px;font-size:12px;font-weight:700}.gya-add-rule{border:1px solid #fdba74;border-radius:9px;background:#fff7ed;color:#c2410c;padding:7px 11px;font-weight:700;cursor:pointer}.gya-rules{display:grid;gap:8px}.gya-rule{display:grid;grid-template-columns:20px 118px minmax(150px,1fr) 104px 110px 148px 44px;gap:8px;align-items:center;padding:9px;border:1px solid #e2e8f0;border-radius:10px;background:#f8fafc}.gya-rule input,.gya-rule select{box-sizing:border-box;min-width:0;border:1px solid #cbd5e1;border-radius:7px;background:#fff;padding:7px}.gya-rule-enabled{width:16px!important;height:16px;accent-color:#f97316}.gya-mini,.gya-size{white-space:nowrap;color:#475569;font-size:12px}.gya-mini input{margin-right:4px;accent-color:#f97316}.gya-size input{width:58px;padding:6px}.gya-danger-link{border:0;background:transparent;color:#dc2626;cursor:pointer}.gya-defaults{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-top:12px;padding:10px 12px;border:1px solid #e2e8f0;border-radius:10px;background:#fff}.gya-defaults>label{color:#475569;font-size:12px}.gya-default-buttons{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:7px}.gya-preset-message{margin:9px 0 0;border-radius:8px;background:#eff6ff;color:#1d4ed8;padding:8px 10px}.gya-progress,.gya-error{margin-top:12px;border-radius:10px;padding:11px 12px}.gya-progress{border:1px solid #bfdbfe;background:#eff6ff}.gya-progress-head{display:flex;justify-content:space-between;gap:12px;color:#1d4ed8;font-size:13px}.gya-progress-track{height:8px;overflow:hidden;margin-top:7px;border-radius:999px;background:#dbeafe}.gya-progress-track span{display:block;height:100%;background:linear-gradient(90deg,#f97316,#fb923c);transition:width .2s ease}.gya-error{background:#fef2f2;color:#b91c1c}.gya-result-heading{align-items:flex-start}.gya-result-actions{min-width:0;display:flex!important;align-items:center!important;justify-content:flex-end;flex-wrap:wrap;gap:8px!important}.gya-result-actions>b{color:#334155}.gya-result-actions>span{display:flex;gap:6px}.gya-result-actions button,.gya-pagination button{border:0;background:transparent;color:#2563eb;cursor:pointer}.gya-table-wrap{max-height:38vh;overflow:auto;border:1px solid #e2e8f0;border-radius:10px}table{width:100%;min-width:680px;border-collapse:collapse}th,td{max-width:360px;overflow:hidden;border-bottom:1px solid #f1f5f9;padding:9px;text-align:left;text-overflow:ellipsis;white-space:nowrap}th{position:sticky;top:0;z-index:1;background:#f8fafc;color:#475569}tbody tr:hover{background:#fff7ed}.gya-pagination{display:flex;align-items:center;justify-content:center;gap:10px;margin-top:9px}.gya-footer-hint{min-width:0;display:grid}.gya-footer-hint small{overflow:hidden;margin-top:2px;color:#64748b;text-overflow:ellipsis;white-space:nowrap}.gya-footer-actions{display:flex;flex:none;flex-wrap:wrap;justify-content:flex-end;gap:8px}.gya-primary,.gya-secondary,.gya-danger{border:0;border-radius:9px;padding:9px 14px;cursor:pointer}.gya-primary{background:#f97316;color:#fff;font-weight:700}.gya-secondary{background:#e2e8f0;color:#1e293b}.gya-danger{background:#dc2626;color:#fff;font-weight:700}button:disabled,input:disabled,select:disabled{opacity:.5;cursor:not-allowed}button:focus-visible,input:focus-visible,select:focus-visible{outline:3px solid rgba(249,115,22,.22);outline-offset:2px}
@media(max-width:820px){.gya-rule{grid-template-columns:20px 1fr 1.5fr}.gya-rule>*:nth-child(n+4){grid-column:auto}.gya-rule .gya-size{grid-column:2/4}.gya-defaults,.gya-scope{align-items:stretch;flex-direction:column}.gya-default-buttons{justify-content:flex-start}.gya-safe-note{align-self:flex-start}.gya-footer-actions{display:grid;grid-template-columns:repeat(2,1fr)}.gya-footer-actions button{width:100%}}
@media(max-width:560px){.gya-card-heading>small{display:none}.gya-rule{grid-template-columns:20px 1fr}.gya-rule>*:not(.gya-rule-enabled){grid-column:2}.gya-result-heading{flex-direction:column}.gya-result-actions{justify-content:flex-start!important}.gya-footer-actions{grid-template-columns:1fr}}
</style>
