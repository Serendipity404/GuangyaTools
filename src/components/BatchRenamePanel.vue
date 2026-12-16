<script setup lang="ts">
import { useProgressDisplay } from '../composables/useProgressDisplay';
import ToolDrawer from './ToolDrawer.vue';
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import ConfirmDialog from './ConfirmDialog.vue';
import RequestSpeedControl from './RequestSpeedControl.vue';
import type { BatchRenameRules, DirectoryRef, GuangyaItem, ProgressInfo, RenameConflictPolicy, RenamePlanEntry } from '../types';
import type { GuangyaApiLike } from '../services/guangyaApi';
import {
  DEFAULT_BATCH_RENAME_RULES,
  createBatchRenamePlan,
  executeBatchRename,
  splitFileName,
} from '../services/batchRename';
import { getCurrentDirectory } from '../services/pageAdapter';
import { useConfirmation } from '../composables/useConfirmation';
import { createOperationRequestContext } from '../services/requestContext';
import { initializeOperationSpeedMode } from '../services/requestSpeedSettings';
import { ProgressTracker } from '../services/progressTracker';

const props = defineProps<{
  api: GuangyaApiLike;
  items: GuangyaItem[];
  directory: DirectoryRef;
  currentDirectoryMode?: boolean;
  initialSiblings?: GuangyaItem[];
}>();
const emit = defineEmits<{ close: []; completed: [] }>();
const {
  confirmation,
  askConfirmation,
  confirmConfirmation,
  cancelConfirmation,
  disposeConfirmation,
} = useConfirmation();

const workingItems = ref<GuangyaItem[]>(props.items.map((item) => ({ ...item })));
const includeFiles = ref(true);
const includeDirectories = ref(true);
const speedMode = ref(initializeOperationSpeedMode());
const rules = ref<BatchRenameRules>({ ...DEFAULT_BATCH_RENAME_RULES });
const searchEditor = ref<HTMLTextAreaElement | null>(null);
const conflictPolicy = ref<RenameConflictPolicy>('skip');
const siblings = ref<GuangyaItem[]>([]);
const manualOverrides = ref<Record<string, string>>({});
const busy = ref(false);
const loaded = ref(false);
const completed = ref(false);
const progress = useProgressDisplay();
const errorMessage = ref('');
const continuationMessage = ref('');
const executionResult = ref<Awaited<ReturnType<typeof executeBatchRename>> | null>(null);
const needsRefresh = ref(false);
let controller: AbortController | null = null;
let closing = false;
const progressTracker = new ProgressTracker((value) => { progress.value = value; });

const targetItems = computed(() => props.currentDirectoryMode
  ? workingItems.value.filter((item) => item.resType === 1 ? includeFiles.value : includeDirectories.value)
  : workingItems.value);
const plan = computed(() => createBatchRenamePlan(
  targetItems.value,
  siblings.value,
  rules.value,
  conflictPolicy.value,
  manualOverrides.value,
));
const pageSize = 50;
const page = ref(1);
const previewTable = ref<HTMLElement>();
const totalPages = computed(() => Math.max(1, Math.ceil(plan.value.entries.length / pageSize)));
const offset = computed(() => (page.value - 1) * pageSize);
const pageEntries = computed(() => plan.value.entries.slice(offset.value, offset.value + pageSize));
watch([includeFiles, includeDirectories, workingItems], () => { page.value = 1; });
watch(page, () => { if (previewTable.value) previewTable.value.scrollTop = 0; });
const counts = computed(() => plan.value.entries.reduce((sum, entry) => {
  sum[entry.status] += 1;
  return sum;
}, { ready: 0, unchanged: 0, invalid: 0, conflict: 0 }));
const progressPercent = computed(() => {
  if (!progress.value || progress.value.total <= 0) return 0;
  return Math.round(Math.min(100, Math.max(0, (progress.value.current / progress.value.total) * 100)));
});
const canContinue = computed(() => completed.value
  && Boolean(executionResult.value)
  && !executionResult.value?.outcomeUnknown
  && targetItems.value.length > 0);

function updateProgress(value: ProgressInfo): void { progressTracker.update(value); }
function fixedExtension(entry: RenamePlanEntry): string {
  return rules.value.preserveExtension && entry.item.resType === 1
    ? splitFileName(entry.item.fileName).extension
    : '';
}
function editableName(entry: RenamePlanEntry): string {
  const extension = fixedExtension(entry);
  return extension ? entry.finalName.slice(0, Math.max(0, entry.finalName.length - extension.length)) : entry.finalName;
}
function setManualName(entry: RenamePlanEntry, value: string): void {
  manualOverrides.value = { ...manualOverrides.value, [entry.item.fileId]: `${value}${fixedExtension(entry)}` };
}
function searchableOriginalName(entry: RenamePlanEntry): string {
  return rules.value.preserveExtension && entry.item.resType === 1
    ? splitFileName(entry.originalName).stem
    : entry.originalName;
}
async function fillOriginalIntoSearch(entry: RenamePlanEntry): Promise<void> {
  rules.value.search = searchableOriginalName(entry);
  await nextTick();
  searchEditor.value?.focus();
  searchEditor.value?.select();
}
async function copyOriginalName(entry: RenamePlanEntry): Promise<void> {
  try {
    if (!navigator.clipboard?.writeText) throw new Error('clipboard unavailable');
    await navigator.clipboard.writeText(entry.originalName);
    errorMessage.value = `已复制原名称：${entry.originalName}`;
  } catch {
    window.prompt('复制完整原名称', entry.originalName);
  }
}
function resetManualName(fileId: string): void {
  const next = { ...manualOverrides.value };
  delete next[fileId];
  manualOverrides.value = next;
}
function resetAllManualNames(): void { manualOverrides.value = {}; }
watch(() => rules.value.preserveExtension, resetAllManualNames);
function statusText(entry: RenamePlanEntry): string {
  if (entry.status === 'ready' && entry.finalName !== entry.requestedName) return '自动避让重名';
  if (entry.status === 'ready') return '待重命名';
  if (entry.status === 'unchanged') return '名称未变化';
  if (entry.status === 'invalid') return entry.reason || '名称无效';
  return entry.reason || '名称冲突';
}
function failurePhaseText(phase: string): string {
  if (phase === 'temporary') return '创建中转名称';
  if (phase === 'rollback') return '回滚';
  if (phase === 'blocked') return '依赖阻塞';
  return '重命名';
}
function ensureDirectory(): boolean {
  if (getCurrentDirectory()?.id === props.directory.id) return true;
  errorMessage.value = '当前目录已经变化，批量重命名已取消，请重新选择项目';
  return false;
}

function reconcileWorkingItems(latestSiblings: GuangyaItem[]): number {
  const latestById = new Map(latestSiblings.map((item) => [item.fileId, item]));
  const previous = workingItems.value;
  const next = previous.flatMap((item) => {
    const latest = latestById.get(item.fileId);
    return latest ? [{ ...latest }] : [];
  });
  const retainedIds = new Set(next.map((item) => item.fileId));
  if (retainedIds.size !== previous.length) {
    manualOverrides.value = Object.fromEntries(
      Object.entries(manualOverrides.value).filter(([fileId]) => retainedIds.has(fileId)),
    );
  }
  workingItems.value = next;
  siblings.value = latestSiblings;
  return previous.length - next.length;
}

async function loadSiblings(): Promise<void> {
  if (!ensureDirectory()) return;
  busy.value = true;
  errorMessage.value = '';
  controller = new AbortController();
  progressTracker.reset();
  const context = createOperationRequestContext(speedMode.value, { signal: controller.signal });
  try {
    // Only the initial preview may use the entry snapshot. Execution and continuation reload it.
    siblings.value = (props.currentDirectoryMode ? props.items : props.initialSiblings) ?? await props.api.listAllChildren(props.directory.id, {
      signal: controller.signal,
      context,
      onProgress: updateProgress,
    });
    loaded.value = true;
    progressTracker.finish({ phase: 'rename-preview', message: `已读取当前目录 ${siblings.value.length} 项`, total: 1 });
  } catch (error) {
    if (!controller.signal.aborted) errorMessage.value = error instanceof Error ? error.message : String(error);
  } finally {
    busy.value = false;
    controller = null;
  }
}

async function execute(): Promise<void> {
  if (!loaded.value || completed.value || !ensureDirectory()) return;

  // 执行前重新读取同目录名称，避免预览期间其他页面操作让冲突信息过期。
  busy.value = true;
  errorMessage.value = '';
  controller = new AbortController();
  progressTracker.reset();
  const preflightContext = createOperationRequestContext(speedMode.value, { signal: controller.signal });
  try {
    const latestSiblings = await props.api.listAllChildren(props.directory.id, {
      signal: controller.signal,
      context: preflightContext,
      purpose: 'verification',
      onProgress: updateProgress,
    });
    const missingCount = reconcileWorkingItems(latestSiblings);
    continuationMessage.value = missingCount
      ? `有 ${missingCount} 个项目已删除或移出当前目录，已从本批次移除`
      : '';
    if (!workingItems.value.length) {
      errorMessage.value = '当前批次中的项目均已删除或移出当前目录，无法继续重命名';
      return;
    }
  } catch (error) {
    if (!controller.signal.aborted) errorMessage.value = error instanceof Error ? error.message : String(error);
    return;
  } finally {
    busy.value = false;
    controller = null;
  }
  if (!ensureDirectory()) return;

  const currentPlan = plan.value;
  if (!currentPlan.ready.length) {
    errorMessage.value = '没有可执行的名称变更，请检查规则、非法名称和冲突项';
    return;
  }
  const skipped = currentPlan.entries.length - currentPlan.ready.length;
  const conflictText = conflictPolicy.value === 'skip' ? '冲突项会跳过' : '冲突项会自动追加 (1)、(2) 等';
  if (!await askConfirmation({
    title: '确认批量重命名',
    message: `将重命名 ${currentPlan.ready.length} 项，另有 ${skipped} 项不执行。${conflictText}。`,
    confirmText: '开始重命名',
  })) return;
  if (!ensureDirectory()) return;

  busy.value = true;
  errorMessage.value = '';
  executionResult.value = null;
  controller = new AbortController();
  progressTracker.reset();
  const context = createOperationRequestContext(speedMode.value, { signal: controller.signal });
  try {
    executionResult.value = await executeBatchRename(props.api, currentPlan, siblings.value, {
      signal: controller.signal,
      context,
      onProgress: updateProgress,
    });
    progressTracker.finish({ phase: 'rename', message: executionResult.value.outcomeUnknown ? '重命名结果未知，请刷新确认' : '批量重命名完成' });
    completed.value = true;
    needsRefresh.value = true;
    if (executionResult.value.failures.length) {
      errorMessage.value = executionResult.value.outcomeUnknown
        ? '部分项目的重命名结果未知，请查看详情并完成退出后刷新确认。'
        : '部分项目重命名失败；可查看详情后继续处理当前这批文件。';
    }
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : String(error);
  } finally {
    busy.value = false;
    controller = null;
  }
}

async function continueRename(): Promise<void> {
  if (!canContinue.value || !ensureDirectory()) return;
  busy.value = true;
  errorMessage.value = '';
  continuationMessage.value = '';
  controller = new AbortController();
  progressTracker.reset();
  const context = createOperationRequestContext(speedMode.value, { signal: controller.signal });
  try {
    const latestSiblings = await props.api.listAllChildren(props.directory.id, {
      signal: controller.signal,
      context,
      purpose: 'verification',
      onProgress: updateProgress,
    });
    const missingCount = reconcileWorkingItems(latestSiblings);
    manualOverrides.value = {};
    if (!workingItems.value.length) {
      continuationMessage.value = `当前批次的 ${missingCount} 个项目均已删除或移出当前目录`;
      errorMessage.value = '当前批次已没有可继续重命名的项目，请完成并刷新页面';
      return;
    }
    executionResult.value = null;
    completed.value = false;
    loaded.value = true;
    progressTracker.finish({
      phase: 'rename-preview',
      message: `已重新读取当前批次 ${workingItems.value.length} 项`,
      total: 1,
    });
    continuationMessage.value = missingCount
      ? `已移除 ${missingCount} 个不在当前目录的项目，剩余 ${workingItems.value.length} 项可继续重命名`
      : `已读取 ${workingItems.value.length} 个项目的最新名称，可继续调整规则`;
  } catch (error) {
    if (!controller.signal.aborted) errorMessage.value = error instanceof Error ? error.message : String(error);
  } finally {
    busy.value = false;
    controller = null;
  }
}

function finishAndClose(): void {
  if (busy.value || closing) return;
  closing = true;
  if (needsRefresh.value) emit('completed');
  emit('close');
}

function cancel(): void {
  progressTracker.stop();
  controller?.abort(new DOMException('用户取消操作', 'AbortError'));
}
onMounted(loadSiblings);
onBeforeUnmount(() => {
  cancel();
  disposeConfirmation();
});
</script>

<template>
  <ToolDrawer title="批量重命名" panel-class="gya-rename-panel" :context="`${directory.name} · ${currentDirectoryMode ? '当前目录' : '已选'} ${targetItems.length} 项`" wide :busy="busy" @close="finishAndClose">
    <section class="gya-card gya-speed-card">
      <div v-if="currentDirectoryMode" class="gya-rename-scope" data-test="batch-rename-scope">
        <strong>当前目录直接子项</strong>
        <label><input v-model="includeFiles" data-test="include-files" type="checkbox" :disabled="busy || completed"> 文件</label>
        <label><input v-model="includeDirectories" data-test="include-directories" type="checkbox" :disabled="busy || completed"> 文件夹</label>
        <small>已纳入 {{ targetItems.length }} / {{ workingItems.length }} 项</small>
      </div>
      <p v-else class="gya-selected-scope">范围：已选 {{ workingItems.length }} 个文件或文件夹</p>
      <RequestSpeedControl v-model="speedMode" :disabled="busy || completed" />
    </section>

    <div :class="['gya-workspace', { 'has-preview': loaded }]">
      <div class="gya-config-column">
        <section class="gya-card">
          <div class="gya-card-heading"><div><strong>命名规则</strong></div></div>
          <div class="gya-rules">
        <fieldset class="gya-replace-field">
          <legend>查找替换</legend>
          <div class="gya-grid gya-replace-grid">
            <label class="gya-replace-editor">查找<textarea ref="searchEditor" v-model="rules.search" rows="3" wrap="soft" spellcheck="false" :disabled="busy || completed" aria-label="查找内容" placeholder="留空表示不替换"></textarea></label>
            <label class="gya-replace-editor">替换为<textarea v-model="rules.replacement" rows="3" wrap="soft" spellcheck="false" :disabled="busy || completed" aria-label="替换内容" placeholder="可留空"></textarea></label>
            <div class="gya-replace-options">
              <label class="gya-check"><input v-model="rules.useRegex" type="checkbox" :disabled="busy || completed"> 正则表达式</label>
              <label class="gya-check"><input v-model="rules.caseSensitive" type="checkbox" :disabled="busy || completed"> 区分大小写</label>
            </div>
          </div>
        </fieldset>

        <fieldset class="gya-affix-field">
          <legend>前后缀与扩展名</legend>
          <div class="gya-grid gya-affix-grid">
            <label>前缀<input v-model="rules.prefix" :disabled="busy || completed" placeholder="添加到名称前"></label>
            <label>后缀<input v-model="rules.suffix" :disabled="busy || completed" placeholder="添加到主名称后"></label>
            <label class="gya-check"><input v-model="rules.preserveExtension" type="checkbox" :disabled="busy || completed"> 文件保留扩展名（默认）</label>
          </div>
        </fieldset>

        <fieldset class="gya-sequence-field">
          <legend><label class="gya-check"><input v-model="rules.sequenceEnabled" type="checkbox" :disabled="busy || completed"> 添加递增序号</label></legend>
          <div v-show="rules.sequenceEnabled" class="gya-grid gya-sequence-grid">
            <label>起始值<input v-model.number="rules.sequenceStart" type="number" step="1" :disabled="busy || completed || !rules.sequenceEnabled"></label>
            <label>步长<input v-model.number="rules.sequenceStep" type="number" step="1" :disabled="busy || completed || !rules.sequenceEnabled"></label>
            <label>补零位数<input v-model.number="rules.sequencePadding" type="number" min="1" max="12" :disabled="busy || completed || !rules.sequenceEnabled"></label>
            <label>位置<select v-model="rules.sequencePosition" :disabled="busy || completed || !rules.sequenceEnabled"><option value="prefix">名称前</option><option value="suffix">名称后</option></select></label>
            <label>分隔符<input v-model="rules.sequenceSeparator" :disabled="busy || completed || !rules.sequenceEnabled" placeholder="例如 _"></label>
          </div>
        </fieldset>

        <details class="gya-settings gya-conflict-settings">
          <summary>冲突处理 · {{ conflictPolicy === 'skip' ? '跳过冲突' : '自动追加序号' }}</summary>
        <fieldset>
          <legend class="gya-sr-only">冲突处理</legend>
          <label class="gya-policy"><input v-model="conflictPolicy" type="radio" value="skip" :disabled="busy || completed"><span><b>跳过冲突</b><small>冲突项不处理，其他项目继续。</small></span></label>
          <label class="gya-policy"><input v-model="conflictPolicy" type="radio" value="auto-suffix" :disabled="busy || completed"><span><b>自动追加 (1)、(2)</b><small>在扩展名前自动分配可用名称。</small></span></label>
        </fieldset>
        </details>
          </div>
        </section>

    <div v-if="progress" class="gya-progress" role="progressbar" :aria-valuenow="progressPercent" aria-valuemin="0" aria-valuemax="100">
      <div class="gya-progress-head"><span>{{ progress.message }}</span><b>{{ progressPercent }}%</b></div>
      <div class="gya-progress-track"><span :style="{ width: `${progressPercent}%` }"></span></div>
    </div>
    <p v-if="errorMessage" class="gya-error" role="alert">{{ errorMessage }}</p>
    <p v-if="continuationMessage" class="gya-warning" role="status">{{ continuationMessage }}</p>
      </div>

    <section v-if="loaded" class="gya-card gya-preview-card">
      <div class="gya-card-heading gya-preview-heading">
        <div><strong>重命名预览</strong></div>
        <div class="gya-summary">
          <span class="ready">待处理 {{ counts.ready }}</span><span v-if="counts.unchanged">未变化 {{ counts.unchanged }}</span><span v-if="counts.invalid" class="danger">名称无效 {{ counts.invalid }}</span><span v-if="counts.conflict" class="danger">冲突 {{ counts.conflict }}</span>
          <button v-if="Object.keys(manualOverrides).length" :disabled="busy || completed" @click="resetAllManualNames">清空逐项编辑</button>
        </div>
      </div>
      <div ref="previewTable" class="gya-table-wrap">
        <table>
          <thead><tr><th>#</th><th>原名称</th><th>新名称（可逐项编辑）</th><th>状态</th><th></th></tr></thead>
          <tbody><tr v-for="(entry, index) in pageEntries" :key="entry.item.fileId" :class="`status-${entry.status}`">
            <td>{{ offset + index + 1 }}</td>
            <td class="gya-original-cell">
              <div class="gya-original-name" :title="entry.originalName" tabindex="0">{{ entry.originalName }}</div>
              <div class="gya-original-actions">
                <button class="gya-link" type="button" :disabled="busy || completed" @click="fillOriginalIntoSearch(entry)">填入查找</button>
                <button class="gya-link" type="button" :disabled="busy || completed" @click="copyOriginalName(entry)">复制原名</button>
              </div>
            </td>
            <td>
              <div class="gya-name-editor">
                <textarea :value="editableName(entry)" rows="2" wrap="soft" spellcheck="false" :aria-label="`编辑新名称：${entry.originalName}`" :disabled="busy || completed" @input="setManualName(entry, ($event.target as HTMLTextAreaElement).value)"></textarea>
                <span v-if="fixedExtension(entry)" class="gya-extension">{{ fixedExtension(entry) }}</span>
              </div>
              <small v-if="entry.finalName !== entry.requestedName">请求：{{ entry.requestedName }}</small>
            </td>
            <td :title="entry.reason"><span class="gya-status">{{ statusText(entry) }}</span></td>
            <td><button v-if="entry.manual" class="gya-link" :disabled="busy || completed" @click="resetManualName(entry.item.fileId)">恢复规则</button></td>
          </tr></tbody>
        </table>
      </div>

      <nav v-if="totalPages > 1" class="gya-rename-pages" aria-label="重命名预览翻页">
        <span>共 {{ plan.entries.length }} 项，执行时处理所有页</span>
        <button :disabled="page === 1" @click="page--">上一页</button>
        <span aria-live="polite">{{ page }} / {{ totalPages }}</span>
        <button :disabled="page === totalPages" @click="page++">下一页</button>
      </nav>
      <template v-if="executionResult">
        <div class="gya-result">成功 {{ executionResult.succeeded.length }}；跳过 {{ executionResult.skipped.length }}；失败 {{ executionResult.failures.length }}{{ executionResult.canceled ? '；已取消后续操作' : '' }}。</div>
        <details v-if="executionResult.failures.length || executionResult.residualRisks.length" open class="gya-failures">
          <summary>失败与风险详情</summary>
          <ul><li v-for="(failure, index) in executionResult.failures" :key="`${failure.item.fileId}-${index}`"><b>{{ failurePhaseText(failure.phase) }}</b>：{{ failure.fromName }} → {{ failure.toName }}：{{ failure.error }}</li></ul>
          <ul v-if="executionResult.residualRisks.length"><li v-for="risk in executionResult.residualRisks" :key="risk" class="warn">{{ risk }}</li></ul>
        </details>
      </template>
    </section>
    </div>
    <template #footer>
      <div class="gya-footer-hint"><strong>{{ executionResult ? `成功 ${executionResult.succeeded.length} · 跳过 ${executionResult.skipped.length} · 失败 ${executionResult.failures.length}` : plan.ready.length ? `将修改 ${plan.ready.length} 项` : '修改规则或直接编辑新名称' }}</strong><small>{{ currentDirectoryMode ? `当前范围 ${targetItems.length} / ${workingItems.length} 项` : `当前批次 ${workingItems.length} 项` }}</small></div>
      <div class="gya-footer-actions">
        <button v-if="!completed" class="gya-secondary" :disabled="busy" @click="finishAndClose">关闭</button>
        <button v-if="busy" class="gya-secondary" @click="cancel">取消后续操作</button>
        <button v-if="!completed" class="gya-primary" :disabled="busy || !plan.ready.length" @click="execute">重命名 {{ plan.ready.length }} 项</button>
        <button v-if="completed && canContinue" class="gya-secondary" :disabled="busy" @click="continueRename">继续重命名当前这批文件</button>
        <button v-if="completed" class="gya-primary" :disabled="busy" @click="finishAndClose">完成</button>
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
.gya-rename-panel .gya-workspace.has-preview{gap:20px}
.gya-rename-panel .gya-preview-heading{align-items:center;margin-bottom:10px}
.gya-rename-panel .gya-speed-card :deep(.gya-speed-control){margin:0;padding:4px 0;background:transparent}
@media(min-width:801px){.gya-rename-panel .gya-config-column{border-right:1px solid #e2e8f0;padding-right:16px}}
.gya-rename-pages{display:flex;align-items:center;justify-content:flex-end;gap:10px;flex-wrap:wrap;padding-top:10px;font-size:13px;color:#475569}
.gya-rename-pages span:first-child{margin-right:auto}
.gya-rename-pages button{border:1px solid #cbd5e1;background:white;border-radius:6px;padding:4px 9px;cursor:pointer}
.gya-rename-panel table{min-width:640px}.gya-rename-panel :is(th,td){box-sizing:border-box}.gya-rename-panel th:nth-child(1){width:36px}.gya-rename-panel th:nth-child(2){width:34%}.gya-rename-panel th:nth-child(3){width:auto}.gya-rename-panel th:nth-child(4){width:96px}.gya-rename-panel th:nth-child(5){width:64px}
.gya-rename-panel .gya-speed-card{flex:none;padding:10px 14px}.gya-rename-panel .gya-speed-control{margin:0}.gya-rename-panel .gya-selected-scope{margin:0 0 6px;color:#475569;font-size:13px}.gya-rename-panel .gya-rename-scope{margin-bottom:6px;padding:0;border:0;background:transparent}.gya-rename-panel .gya-rules{display:block}.gya-rename-panel .gya-rules fieldset{margin:0 0 14px;padding:0 0 14px;border:0;border-bottom:1px solid #e2e8f0;border-radius:0;background:transparent}.gya-rename-panel .gya-rules fieldset legend{margin-bottom:8px;padding:0;color:#334155}.gya-rename-panel .gya-rules .gya-conflict-settings fieldset{margin:0;padding:0;border:0}.gya-rename-panel .gya-conflict-settings{margin-top:0;padding-top:0;border:0}.gya-rename-panel .gya-sr-only{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}.gya-rename-panel .gya-summary{gap:5px 10px}.gya-rename-panel .gya-preview-heading{align-items:flex-start;flex-wrap:wrap}
@media(min-width:1000px){.gya-rename-panel .gya-speed-card{display:flex;align-items:center;justify-content:space-between;gap:16px}.gya-rename-panel .gya-speed-control{margin:0;max-width:65%;column-gap:16px}}.gya-panel ::selection,.gya-panel input::selection,.gya-panel textarea::selection,.gya-original-name::selection{background:#1d4ed8!important;color:#fff!important}.gya-panel ::-moz-selection,.gya-panel input::-moz-selection,.gya-panel textarea::-moz-selection,.gya-original-name::-moz-selection{background:#1d4ed8!important;color:#fff!important}button,input,select,textarea{font:inherit}h2{margin:0;font-size:20px}.gya-card{margin-top:12px;padding:15px;border:1px solid #e2e8f0;border-radius:14px;background:#fff;box-shadow:0 1px 2px rgba(15,23,42,.03)}.gya-card:first-child{margin-top:0}.gya-card-heading{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:12px}.gya-card-heading>div:first-child{display:flex;align-items:center;gap:9px}.gya-card-heading>small{color:#64748b}.gya-step{display:grid;width:24px;height:24px;place-items:center;border-radius:8px;background:#eff6ff;color:#1d4ed8;font-size:12px;font-weight:800}.gya-step.done{background:#ecfdf5;color:#047857}.gya-rename-scope{display:flex;align-items:center;flex-wrap:wrap;gap:8px 16px;margin-bottom:10px;padding:9px 11px;border:1px solid #bfdbfe;border-radius:10px;background:#eff6ff;color:#1e40af}.gya-rename-scope label{display:flex;align-items:center;gap:5px;color:#334155;cursor:pointer}.gya-rename-scope small{margin-left:auto;color:#64748b}.gya-rename-scope input{accent-color:#2563eb}.gya-speed-card :deep(.gya-speed-control){margin:0;border-color:#dbeafe;background:#f8fbff}.gya-rules{display:grid;grid-template-columns:1fr 1fr;gap:10px}.gya-rules fieldset{min-width:0;margin:0;border:1px solid #cbd5e1;border-radius:10px;background:#fbfdff;padding:11px 12px}.gya-rules legend{padding:0 5px;color:#334155;font-weight:700}.gya-replace-field,.gya-affix-field,.gya-sequence-field{grid-column:1/-1}.gya-grid{display:grid;align-items:end;gap:8px}.gya-replace-grid{grid-template-columns:repeat(2,minmax(0,1fr));align-items:start}.gya-replace-options{grid-column:1/-1;display:flex;align-items:center;flex-wrap:wrap;gap:8px 18px;padding-top:2px}.gya-affix-grid{grid-template-columns:repeat(2,minmax(0,1fr))}.gya-affix-grid>.gya-check{grid-column:1/-1}.gya-affix-grid>.gya-check input{width:auto;min-width:0;flex:none}.gya-sequence-grid{grid-template-columns:repeat(3,minmax(0,1fr))}.gya-grid label:not(.gya-check){display:flex;min-width:0;flex-direction:column;color:#475569;font-size:12px}.gya-grid input,.gya-grid select,.gya-grid textarea{box-sizing:border-box;width:100%;min-width:0;border:1px solid #cbd5e1;border-radius:7px;background:#fff;padding:7px}.gya-replace-editor textarea{min-height:78px;max-height:240px;resize:vertical;overflow-x:hidden;overflow-y:auto;white-space:pre-wrap;overflow-wrap:anywhere;line-height:1.5;font:13px/1.5 ui-monospace,SFMono-Regular,Consolas,"Liberation Mono",monospace}.gya-check{display:flex;align-items:center;gap:5px;white-space:nowrap}.gya-check input,.gya-policy input{accent-color:#2563eb}.gya-policy{display:flex;gap:7px;margin-top:4px;padding:7px;border-radius:8px;cursor:pointer}.gya-policy:hover{background:#eff6ff}.gya-policy span{display:flex;flex-direction:column}.gya-policy small{color:#64748b}.gya-progress,.gya-error,.gya-warning{margin-top:12px;border-radius:10px;padding:11px 12px}.gya-progress{border:1px solid #bfdbfe;background:#eff6ff}.gya-progress-head{display:flex;justify-content:space-between;gap:12px;color:#1d4ed8;font-size:13px}.gya-progress-track{height:8px;overflow:hidden;margin-top:6px;border-radius:999px;background:#dbeafe}.gya-progress-track span{display:block;height:100%;background:linear-gradient(90deg,#2563eb,#60a5fa);transition:width .2s ease}.gya-error{background:#fef2f2;color:#b91c1c}.gya-warning{background:#fffbeb;color:#b45309}.gya-preview-heading{align-items:flex-start}.gya-summary{min-width:0;display:flex;align-items:center;justify-content:flex-end;flex-wrap:wrap;gap:6px}.gya-summary span{border-radius:999px;background:#f1f5f9;color:#475569;padding:4px 8px;font-size:12px}.gya-summary .ready{background:#ecfdf5;color:#047857}.gya-summary .danger{background:#fef2f2;color:#b91c1c}.gya-summary button,.gya-link{border:0;background:transparent;color:#2563eb;cursor:pointer}.gya-table-wrap{max-height:42vh;overflow:auto;border:1px solid #e2e8f0;border-radius:10px}table{width:100%;min-width:900px;table-layout:fixed;border-collapse:collapse}th,td{border-bottom:1px solid #f1f5f9;padding:8px;text-align:left;vertical-align:middle}th{position:sticky;top:0;z-index:1;background:#f8fafc;color:#475569}tbody tr:hover{background:#eff6ff}th:nth-child(1){width:44px}th:nth-child(2){width:28%}th:nth-child(3){width:42%}th:nth-child(4){width:120px}th:nth-child(5){width:90px}.gya-original-cell{min-width:0}.gya-original-name{white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-word;user-select:text;cursor:text;line-height:1.5}.gya-original-name:focus{outline:2px solid #93c5fd;outline-offset:2px;border-radius:3px}.gya-original-actions{display:flex;flex-wrap:wrap;gap:4px 12px;margin-top:5px}.gya-original-actions .gya-link{padding:2px 0;font-size:12px}.gya-name-editor{display:flex;align-items:stretch;min-width:0;width:100%}.gya-name-editor textarea{flex:1;min-width:0;min-height:54px;max-height:180px;box-sizing:border-box;resize:vertical;overflow-x:hidden;overflow-y:auto;border:1px solid #cbd5e1;border-radius:7px 0 0 7px;padding:7px;white-space:pre-wrap;overflow-wrap:anywhere;font:13px/1.5 ui-monospace,SFMono-Regular,Consolas,"Liberation Mono",monospace}.gya-extension{display:flex;align-items:center;max-width:35%;overflow-wrap:anywhere;border:1px solid #cbd5e1;border-left:0;border-radius:0 7px 7px 0;background:#f1f5f9;padding:7px 8px;color:#475569}.gya-name-editor textarea:only-child{border-radius:7px}.gya-table-wrap small{color:#64748b}.gya-status{font-size:12px}.status-invalid .gya-status,.status-conflict .gya-status{color:#b91c1c}.status-unchanged .gya-status{color:#64748b}.status-ready .gya-status{color:#166534}.gya-result{margin-top:12px;border-radius:9px;background:#f0fdf4;padding:10px;color:#166534}.gya-failures{margin-top:10px;border:1px solid #fecaca;border-radius:9px;padding:8px 12px}.gya-failures li{margin:5px 0;word-break:break-all}.warn{color:#b45309}.gya-footer-hint{min-width:0;display:grid}.gya-footer-hint small{overflow:hidden;margin-top:2px;color:#64748b;text-overflow:ellipsis;white-space:nowrap}.gya-footer-actions{display:flex;flex:none;flex-wrap:wrap;justify-content:flex-end;gap:8px}.gya-primary,.gya-secondary{border:0;border-radius:9px;padding:9px 14px;cursor:pointer}.gya-primary{background:#2563eb;color:#fff;font-weight:700;box-shadow:0 7px 18px rgba(37,99,235,.2)}.gya-secondary{background:#e2e8f0;color:#1e293b}button:disabled,input:disabled,select:disabled,textarea:disabled{opacity:.55;cursor:not-allowed;background:#f8fafc;box-shadow:none}button:focus-visible,input:focus-visible,select:focus-visible,textarea:focus-visible{outline:3px solid rgba(37,99,235,.22);outline-offset:2px}
.gya-workspace{display:grid;grid-template-columns:minmax(0,1fr);gap:12px;min-height:0;flex:1;margin-top:12px}.gya-workspace.has-preview{grid-template-columns:minmax(320px,.72fr) minmax(0,1.28fr)}.gya-config-column{min-height:0;overflow:auto;padding-right:2px}.gya-workspace .gya-card{margin-top:0}.gya-workspace>.gya-preview-card{min-height:0;display:flex;flex-direction:column;overflow:hidden}.gya-workspace>.gya-preview-card .gya-table-wrap{max-height:none;min-height:0;flex:1}@media(max-width:800px){.gya-workspace,.gya-workspace.has-preview{display:block}.gya-config-column{overflow:visible;padding-right:0}.gya-workspace>.gya-preview-card{display:block;overflow:visible;margin-top:12px}.gya-workspace>.gya-preview-card .gya-table-wrap{max-height:42vh}.gya-rules{grid-template-columns:1fr}.gya-replace-grid,.gya-affix-grid,.gya-sequence-grid{grid-template-columns:repeat(2,minmax(0,1fr))}.gya-preview-heading{flex-direction:column}.gya-summary{justify-content:flex-start}.gya-footer-actions{display:grid;grid-template-columns:repeat(2,1fr)}.gya-footer-actions button{width:100%}table{min-width:820px}th:nth-child(2){width:30%}th:nth-child(3){width:40%}}
@media(max-width:480px){.gya-card-heading>small,.gya-footer-hint small{display:none}.gya-replace-grid,.gya-affix-grid,.gya-sequence-grid{grid-template-columns:1fr}.gya-footer-actions{grid-template-columns:1fr}table{min-width:720px}.gya-name-editor{flex-direction:column}.gya-name-editor textarea{border-radius:6px 6px 0 0}.gya-extension{max-width:none;border-left:1px solid #cbd5e1;border-top:0;border-radius:0 0 6px 6px}.gya-original-actions{gap:4px 10px}}
</style>
