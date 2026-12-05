<script setup lang="ts">
import '../styles/dialog.css';
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import CleanupRuleEditor from './CleanupRuleEditor.vue';
import { cleanupRuleSummary } from '../utils/cleanupRulePresentation';
import ConfirmDialog from './ConfirmDialog.vue';
import RequestSpeedControl from './RequestSpeedControl.vue';
import type { CleanupMatch, CleanupRule, DirectoryRef, GuangyaItem, ProgressInfo } from '../types';
import type { GuangyaApiLike } from '../services/guangyaApi';
import { scanCleanup, trashCleanupItems } from '../services/cleaner';
import {
  clearCleanerDefaults,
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
const rules = ref<CleanupRule[]>(initialDefaults.rules);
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
const presetMessage = ref(initialDefaults.message || (initialDefaults.source === 'saved' ? '已自动加载保存的默认规则' : ''));
const matches = ref<CleanupMatch[]>([]);
const selectedIds = ref(new Set<string>());
const busy = ref(false);
const scanState = ref<'idle' | 'scanning' | 'complete' | 'failed' | 'canceled'>('idle');
const operationMessage = ref('');
const progress = ref<ProgressInfo | null>(null);
const progressPercent = computed(() => {
  if (!progress.value || progress.value.total <= 0) return 0;
  return Math.round(Math.min(100, Math.max(0, (progress.value.current / progress.value.total) * 100)));
});
const errorMessage = ref('');
const failedItems = ref<GuangyaItem[]>([]);
const page = ref(1);
const pageSize = 50;
let controller: AbortController | null = null;
const progressTracker = new ProgressTracker((value) => { progress.value = value; });

const canScan = computed(() => !busy.value && !draftPending.value && rules.value.some(rule => rule.enabled));
const selectedItems = computed(() => matches.value.filter(({ item }) => selectedIds.value.has(item.fileId)).map(({ item }) => item));
const selectedSize = computed(() => selectedItems.value.reduce((sum, item) => sum + (item.resType === 1 ? item.fileSize : 0), 0));
const totalPages = computed(() => Math.max(1, Math.ceil(matches.value.length / pageSize)));
const pageMatches = computed(() => matches.value.slice((page.value - 1) * pageSize, page.value * pageSize));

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
  return JSON.stringify([rule.kind, rule.pattern, rule.fileType, rule.matchMode, rule.caseSensitive, rule.maxSizeMb, rule.enabled]);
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
watch([rules, recursive], () => {
  configurationGeneration += 1;
  clearScanResults();
  errorMessage.value = '';
  configurationMessage.value = '规则或扫描范围已更改，请重新预扫描。';
}, { deep: true, flush: 'sync' });
function clearScanResults(): void {
  scanState.value = 'idle';
  operationMessage.value = '';
  matches.value = [];
  selectedIds.value = new Set();
  failedItems.value = [];
  progress.value = null;
  page.value = 1;
}
function applyDefaults(loaded: LoadedCleanerDefaults, message: string): void {
  rules.value = loaded.rules;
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
  if (!canScan.value) return;
  errorMessage.value = '';
  try {
    saveCleanerDefaults(rules.value, {
      includeRecursive: saveRecursiveSetting.value,
      recursive: recursive.value,
    });
    hasSavedDefaults.value = true;
    presetMessage.value = saveRecursiveSetting.value
      ? `已保存 ${rules.value.length} 条默认规则，并记住“包含全部子目录”为${recursive.value ? '开启' : '关闭'}`
      : `已保存 ${rules.value.length} 条默认规则；未保存递归设置`;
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
  if (hasSavedDefaults.value && !await askConfirmation({
    title: '清除已保存的默认规则',
    message: '将删除已保存的规则和递归设置，并恢复内置 txt 后缀规则。此操作不会清理任何网盘文件。',
    confirmText: '清除并恢复',
    danger: true,
  })) return;
  applyDefaults(clearCleanerDefaults(), '已清除保存并恢复内置 txt 默认规则');
}
function toggleItem(fileId: string, checked: boolean): void {
  const next = new Set(selectedIds.value);
  checked ? next.add(fileId) : next.delete(fileId);
  selectedIds.value = next;
}
function selectAll(): void { selectedIds.value = new Set(matches.value.map(({ item }) => item.fileId)); }
function selectNone(): void { selectedIds.value = new Set(); }
function updateProgress(value: ProgressInfo): void { progressTracker.update(value); }

async function scan(): Promise<void> {
  if (!canScan.value) return;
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
    matches.value = await scanCleanup(props.api, props.directory.id, rules.value, {
      recursive: recursive.value,
      signal: controller.signal,
      context,
      onProgress: updateProgress,
    });
    scanState.value = 'complete';
    progressTracker.finish({ phase: 'scan', message: `扫描完成，命中 ${matches.value.length} 项` });
    selectAll();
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
    const currentItems = recursive.value
      ? (await props.api.walkDescendants(props.directory.id, { signal: controller.signal, context, onProgress: updateProgress })).items
      : await props.api.listAllChildren(props.directory.id, { signal: controller.signal, context });
    const currentIds = new Set(currentItems.map((item) => item.fileId));
    present = failedItems.value.filter((item) => currentIds.has(item.fileId));
    const goneIds = new Set(failedItems.value.filter((item) => !currentIds.has(item.fileId)).map((item) => item.fileId));
    if (goneIds.size) {
      matches.value = matches.value.filter(({ item }) => !goneIds.has(item.fileId));
      emit('completed');
    }
    failedItems.value = present;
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
  const current = getCurrentDirectory();
  if (!current || current.id !== props.directory.id) {
    errorMessage.value = '当前目录已经变化，请关闭面板后重新扫描';
    return;
  }
  if (!await askConfirmation({
    title: '将选中项移入回收站',
    message: `即将把 ${items.length} 项移入回收站，文件合计 ${formatSize(items.reduce((s, i) => s + (i.resType === 1 ? i.fileSize : 0), 0))}。不会永久删除或清空回收站。`,
    confirmText: '移入回收站',
    danger: true,
  })) return;
  if (configurationGeneration !== confirmedGeneration || !canScan.value) {
    errorMessage.value = '确认期间规则或扫描范围已变化，请重新预扫描';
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
    const latestIds = new Set(latestItems.map((item) => item.fileId));
    const missing = items.filter((item) => !latestIds.has(item.fileId));
    if (missing.length) {
      errorMessage.value = `确认后有 ${missing.length} 个选中项已不在完整复扫结果中，请重新预扫描`;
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
  cancel();
  disposeConfirmation();
});
</script>

<template>
  <Teleport to="body">
    <div class="gya-mask gya-dialog-theme" @keydown.esc.prevent.stop="!busy && emit('close')" @click.self="!busy && emit('close')">
      <section class="gya-panel" role="dialog" aria-modal="true" aria-label="光鸭文件清理工具">
        <header class="gya-panel-header">
          <div class="gya-title-wrap">
            <span class="gya-title-icon" aria-hidden="true">⌁</span>
            <div><h2>清理文件</h2><p>按规则查找文件，确认后统一移入回收站</p></div>
          </div>
          <div class="gya-header-side">
            <span class="gya-directory-chip" :title="directory.name">{{ directory.name }}</span>
            <button class="gya-close" :disabled="busy" aria-label="关闭清理文件" @click="emit('close')">×</button>
          </div>
        </header>

        <div class="gya-panel-body">
          <section class="gya-card">
            <div class="gya-card-heading">
              <div><span class="gya-step">1</span><strong>扫描范围与速度</strong></div>
              <small>先确定影响范围，再执行预扫描</small>
            </div>
            <div class="gya-scope">
              <label><input v-model="recursive" type="checkbox" :disabled="busy"><span><b>包含全部子目录</b><small>递归扫描会更慢，且影响范围更大</small></span></label>
              <span class="gya-safe-note">仅移入回收站，不会永久删除</span>
            </div>
            <RequestSpeedControl v-model="speedMode" :disabled="busy" />
          </section>

          <section class="gya-card">
            <div class="gya-card-heading">
              <div><span class="gya-step">2</span><strong>清理规则</strong></div>
              <small>{{ rules.filter(rule => rule.enabled).length }} 条启用 · 满足任意一条即可命中</small>
            </div>
            <div ref="ruleEditorHost">
            <CleanupRuleEditor
              :rule="editingRule"
              :reset-key="editorResetKey"
              :disabled="busy"
              @commit="commitRules"
              @cancel="cancelRuleEdit"
              @pending-change="draftPending = $event"
            />
            </div>
            <p v-if="draftPending" class="gya-rule-guidance" role="status">请先{{ editingRule ? '保存修改' : '添加规则' }}或取消当前输入，再进行预扫描或保存默认。</p>
            <div class="gya-rule-list" aria-label="已添加的清理规则">
              <div v-for="rule in rules" :key="rule.id" class="gya-rule-summary-row" :class="{ 'is-disabled': !rule.enabled, 'is-editing': editingRuleId === rule.id }">
                <input type="checkbox" :checked="rule.enabled" :disabled="busy || draftPending" :aria-label="`启用规则：${cleanupRuleSummary(rule)}`" @change="toggleRule(rule.id)">
                <button class="gya-rule-summary" :disabled="busy || draftPending" :aria-label="`编辑规则：${cleanupRuleSummary(rule)}`" @click="editRule(rule.id)"><span>{{ cleanupRuleSummary(rule) }}</span><small>{{ editingRuleId === rule.id ? '正在编辑' : rule.enabled ? '点击修改' : '已停用' }}</small></button>
                <button class="gya-danger-link" :disabled="busy || draftPending" :aria-label="`删除规则：${cleanupRuleSummary(rule)}`" @click="removeRule(rule.id)">删除</button>
              </div>
              <div v-if="!rules.length" class="gya-empty-state">还没有清理规则，请在上方选择类别并添加条件。</div>
            </div>

            <details class="gya-settings">
              <summary>默认规则{{ hasSavedDefaults ? ' · 已保存' : '' }}</summary>
            <div class="gya-defaults">
              <label><input v-model="saveRecursiveSetting" type="checkbox" :disabled="busy"> 保存默认时记住递归设置</label>
              <div class="gya-default-buttons">
                <button class="gya-secondary" :disabled="!canScan" @click="saveCurrentDefaults">保存为默认</button>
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

          <section v-if="matches.length" class="gya-card gya-results-card">
            <div class="gya-card-heading gya-result-heading">
              <div><span class="gya-step done">✓</span><strong>扫描结果</strong></div>
              <div class="gya-result-actions"><b>命中 {{ matches.length }} 项 · 已选 {{ selectedItems.length }} 项 · {{ formatSize(selectedSize) }}</b><span><button :disabled="busy" @click="selectAll">全选</button><button :disabled="busy" @click="selectNone">全不选</button></span></div>
            </div>
            <div class="gya-table-wrap">
              <table><thead><tr><th></th><th>名称</th><th>类型</th><th>大小</th><th>命中规则</th></tr></thead>
                <tbody><tr v-for="match in pageMatches" :key="match.item.fileId">
                  <td><input type="checkbox" :checked="selectedIds.has(match.item.fileId)" :disabled="busy" @change="toggleItem(match.item.fileId, ($event.target as HTMLInputElement).checked)"></td>
                  <td :title="match.item.fileName">{{ match.item.fileName }}</td><td>{{ match.item.resType === 2 ? '目录' : (match.item.ext || '文件') }}</td>
                  <td>{{ match.item.resType === 1 ? formatSize(match.item.fileSize) : '-' }}</td><td>{{ match.ruleIds.length }}</td>
                </tr></tbody></table>
            </div>
            <div class="gya-pagination"><button :disabled="page <= 1" @click="page--">上一页</button><span>{{ page }} / {{ totalPages }}</span><button :disabled="page >= totalPages" @click="page++">下一页</button></div>
          </section>
        </div>

        <footer class="gya-panel-footer">
          <div class="gya-footer-hint"><strong>{{ matches.length ? `已选择 ${selectedItems.length} 个清理项` : '准备好后先进行预扫描' }}</strong><small>{{ recursive ? '范围：当前目录及全部子目录' : '范围：仅当前目录' }}</small></div>
          <div class="gya-footer-actions">
            <button class="gya-secondary" :disabled="busy" @click="emit('close')">关闭</button>
            <button v-if="busy" class="gya-secondary" @click="cancel">取消后续操作</button>
            <button v-if="failedItems.length && !busy" class="gya-secondary" :disabled="!canScan" @click="retryFailures">重试失败项（{{ failedItems.length }}）</button>
            <button v-if="!busy" :disabled="!canScan" :class="matches.length ? 'gya-secondary' : 'gya-primary'" @click="scan">{{ matches.length ? '重新预扫描' : '预扫描' }}</button>
            <button v-if="matches.length && !busy" class="gya-danger" :disabled="!canScan || !selectedItems.length" @click="execute()">将选中项移入回收站</button>
          </div>
        </footer>
      </section>
    </div>
  </Teleport>
  <ConfirmDialog
    :options="confirmation"
    @confirm="confirmConfirmation"
    @cancel="cancelConfirmation"
  />
</template>

<style scoped>
.gya-rule-guidance{margin:10px 0;color:#9a3412;font-size:13px}.gya-rule-list{display:grid;gap:8px;margin-top:14px}.gya-rule-summary-row{display:grid;grid-template-columns:18px minmax(0,1fr) auto;align-items:center;gap:12px;padding:10px 12px;border:1px solid #e2e8f0;border-radius:8px;background:#fff}.gya-rule-summary-row.is-disabled{background:#f8fafc;color:#64748b}.gya-rule-summary-row.is-editing{border-color:#fb923c}.gya-rule-summary{display:flex;align-items:center;justify-content:space-between;gap:12px;min-width:0;border:0;background:transparent;text-align:left;color:inherit;cursor:pointer;padding:2px 0}.gya-rule-summary span{overflow-wrap:anywhere;min-width:0}.gya-rule-summary small{flex:none;font-size:12px;color:#64748b}.gya-defaults.gya-defaults{margin-top:0;padding:0;border:0}
@media(max-width:560px){.gya-rule-summary{align-items:flex-start;flex-direction:column;gap:3px}.gya-rule-summary-row{gap:8px;padding:10px}}
.gya-mask{position:fixed;inset:0;z-index:2147483645;display:grid;place-items:center;padding:20px;box-sizing:border-box;background:rgba(15,23,42,.56);backdrop-filter:blur(3px);font:14px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;color:#1f2937}.gya-panel{width:min(1040px,calc(100vw - 32px));max-height:min(900px,calc(100vh - 40px));display:flex;flex-direction:column;overflow:hidden;border:1px solid rgba(255,255,255,.75);border-radius:20px;background:#f8fafc;box-shadow:0 30px 100px rgba(15,23,42,.38)}button,input,select{font:inherit}.gya-panel-header{display:flex;align-items:center;justify-content:space-between;gap:18px;padding:18px 22px;border-bottom:1px solid #e2e8f0;background:linear-gradient(135deg,#fff 0%,#fff7ed 100%)}.gya-title-wrap,.gya-header-side{display:flex;align-items:center;gap:12px}.gya-title-icon{display:grid;width:38px;height:38px;flex:none;place-items:center;border-radius:12px;background:#f97316;color:#fff;font-size:24px;font-weight:800;box-shadow:0 8px 22px rgba(249,115,22,.24)}h2{margin:0;font-size:20px}.gya-panel-header p{margin:3px 0 0;color:#64748b;font-size:12px}.gya-directory-chip{max-width:260px;overflow:hidden;border:1px solid #fed7aa;border-radius:999px;background:#fff7ed;color:#9a3412;padding:6px 10px;text-overflow:ellipsis;white-space:nowrap}.gya-close{width:34px;height:34px;border:0;border-radius:9px;background:transparent;color:#64748b;font-size:27px;line-height:1;cursor:pointer}.gya-close:hover{background:#fff;color:#0f172a}.gya-panel-body{min-height:0;overflow:auto;padding:16px 20px 22px}.gya-card{margin-top:12px;padding:15px;border:1px solid #e2e8f0;border-radius:14px;background:#fff;box-shadow:0 1px 2px rgba(15,23,42,.03)}.gya-card:first-child{margin-top:0}.gya-card-heading{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:12px}.gya-card-heading>div:first-child{display:flex;align-items:center;gap:9px}.gya-card-heading>small{color:#64748b}.gya-step{display:grid;width:24px;height:24px;place-items:center;border-radius:8px;background:#fff7ed;color:#c2410c;font-size:12px;font-weight:800}.gya-step.done{background:#ecfdf5;color:#047857}.gya-scope{display:flex;align-items:center;justify-content:space-between;gap:14px;padding:11px 12px;border:1px solid #fed7aa;border-radius:10px;background:#fffaf5}.gya-scope>label{display:flex;align-items:flex-start;gap:9px}.gya-scope>label>span{display:grid}.gya-scope small{color:#9a3412;font-size:12px}.gya-safe-note{flex:none;border-radius:999px;background:#dcfce7;color:#166534;padding:5px 9px;font-size:12px;font-weight:700}.gya-add-rule{border:1px solid #fdba74;border-radius:9px;background:#fff7ed;color:#c2410c;padding:7px 11px;font-weight:700;cursor:pointer}.gya-rules{display:grid;gap:8px}.gya-rule{display:grid;grid-template-columns:20px 118px minmax(150px,1fr) 104px 110px 148px 44px;gap:8px;align-items:center;padding:9px;border:1px solid #e2e8f0;border-radius:10px;background:#f8fafc}.gya-rule input,.gya-rule select{box-sizing:border-box;min-width:0;border:1px solid #cbd5e1;border-radius:7px;background:#fff;padding:7px}.gya-rule-enabled{width:16px!important;height:16px;accent-color:#f97316}.gya-mini,.gya-size{white-space:nowrap;color:#475569;font-size:12px}.gya-mini input{margin-right:4px;accent-color:#f97316}.gya-size input{width:58px;padding:6px}.gya-danger-link{border:0;background:transparent;color:#dc2626;cursor:pointer}.gya-defaults{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-top:12px;padding:10px 12px;border:1px solid #e2e8f0;border-radius:10px;background:#fff}.gya-defaults>label{color:#475569;font-size:12px}.gya-default-buttons{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:7px}.gya-preset-message{margin:9px 0 0;border-radius:8px;background:#eff6ff;color:#1d4ed8;padding:8px 10px}.gya-progress,.gya-error{margin-top:12px;border-radius:10px;padding:11px 12px}.gya-progress{border:1px solid #bfdbfe;background:#eff6ff}.gya-progress-head{display:flex;justify-content:space-between;gap:12px;color:#1d4ed8;font-size:13px}.gya-progress-track{height:8px;overflow:hidden;margin-top:7px;border-radius:999px;background:#dbeafe}.gya-progress-track span{display:block;height:100%;background:linear-gradient(90deg,#f97316,#fb923c);transition:width .2s ease}.gya-error{background:#fef2f2;color:#b91c1c}.gya-result-heading{align-items:flex-start}.gya-result-actions{min-width:0;display:flex!important;align-items:center!important;justify-content:flex-end;flex-wrap:wrap;gap:8px!important}.gya-result-actions>b{color:#334155}.gya-result-actions>span{display:flex;gap:6px}.gya-result-actions button,.gya-pagination button{border:0;background:transparent;color:#2563eb;cursor:pointer}.gya-table-wrap{max-height:38vh;overflow:auto;border:1px solid #e2e8f0;border-radius:10px}table{width:100%;min-width:680px;border-collapse:collapse}th,td{max-width:360px;overflow:hidden;border-bottom:1px solid #f1f5f9;padding:9px;text-align:left;text-overflow:ellipsis;white-space:nowrap}th{position:sticky;top:0;z-index:1;background:#f8fafc;color:#475569}tbody tr:hover{background:#fff7ed}.gya-pagination{display:flex;align-items:center;justify-content:center;gap:10px;margin-top:9px}.gya-panel-footer{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:13px 20px;border-top:1px solid #e2e8f0;background:#fff;box-shadow:0 -8px 24px rgba(15,23,42,.04)}.gya-footer-hint{min-width:0;display:grid}.gya-footer-hint small{overflow:hidden;margin-top:2px;color:#64748b;text-overflow:ellipsis;white-space:nowrap}.gya-footer-actions{display:flex;flex:none;flex-wrap:wrap;justify-content:flex-end;gap:8px}.gya-primary,.gya-secondary,.gya-danger{border:0;border-radius:9px;padding:9px 14px;cursor:pointer}.gya-primary{background:#f97316;color:#fff;font-weight:700}.gya-secondary{background:#e2e8f0;color:#1e293b}.gya-danger{background:#dc2626;color:#fff;font-weight:700}button:disabled,input:disabled,select:disabled{opacity:.5;cursor:not-allowed}button:focus-visible,input:focus-visible,select:focus-visible{outline:3px solid rgba(249,115,22,.22);outline-offset:2px}
@media(max-width:820px){.gya-rule{grid-template-columns:20px 1fr 1.5fr}.gya-rule>*:nth-child(n+4){grid-column:auto}.gya-rule .gya-size{grid-column:2/4}.gya-defaults,.gya-scope{align-items:stretch;flex-direction:column}.gya-default-buttons{justify-content:flex-start}.gya-safe-note{align-self:flex-start}.gya-panel-footer{align-items:stretch;flex-direction:column}.gya-footer-actions{display:grid;grid-template-columns:repeat(2,1fr)}.gya-footer-actions button{width:100%}}
@media(max-width:560px){.gya-mask{padding:8px}.gya-panel{width:100%;max-height:calc(100vh - 16px);border-radius:15px}.gya-panel-header,.gya-panel-body,.gya-panel-footer{padding-left:14px;padding-right:14px}.gya-title-icon{width:34px;height:34px}.gya-panel-header p,.gya-directory-chip,.gya-card-heading>small{display:none}.gya-rule{grid-template-columns:20px 1fr}.gya-rule>*:not(.gya-rule-enabled){grid-column:2}.gya-result-heading{flex-direction:column}.gya-result-actions{justify-content:flex-start!important}.gya-footer-actions{grid-template-columns:1fr}}
</style>
