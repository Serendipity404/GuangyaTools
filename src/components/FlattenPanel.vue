<script setup lang="ts">
import '../styles/dialog.css';
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import ConfirmDialog from './ConfirmDialog.vue';
import RequestSpeedControl from './RequestSpeedControl.vue';
import type { FlattenDirectoryResult, GuangyaItem, ProgressInfo } from '../types';
import type { GuangyaApiLike } from '../services/guangyaApi';
import {
  createFlattenPlan,
  createFlattenPreviewSnapshot,
  flattenDirectories,
  groupDisjointDirectoryWaves,
  verifyFlattenPreviewSnapshot,
  type FlattenConflictMode,
  type FlattenPreviewSnapshot,
} from '../services/flattenSubfolders';
import {
  createCurrentDestinationPlan,
  createFlattenTargetSnapshot,
  flattenSelectedIntoCurrent,
  verifyFlattenTargetSnapshot,
  type FlattenTargetSnapshot,
} from '../services/flattenIntoCurrent';
import type { WalkResult } from '../services/guangyaApi';
import { getCurrentDirectory } from '../services/pageAdapter';
import { useConfirmation } from '../composables/useConfirmation';
import { createOperationRequestContext } from '../services/requestContext';
import { initializeOperationSpeedMode } from '../services/requestSpeedSettings';
import { ProgressTracker } from '../services/progressTracker';

const props = withDefaults(defineProps<{
  api: GuangyaApiLike;
  directories: GuangyaItem[];
  originDirectoryId: string;
  currentDirectoryMode?: boolean;
}>(), { currentDirectoryMode: false });
const emit = defineEmits<{ close: []; completed: [] }>();
const {
  confirmation,
  askConfirmation,
  confirmConfirmation,
  cancelConfirmation,
  disposeConfirmation,
} = useConfirmation();

interface PreviewRow {
  directory: GuangyaItem;
  scannedFiles: number;
  movableFiles: number;
  conflicts: number;
  topDirectories: number;
}

const speedMode = ref(initializeOperationSpeedMode());
const previews = ref<PreviewRow[]>([]);
const previewSnapshots = new Map<string, FlattenPreviewSnapshot>();
let targetSnapshot: FlattenTargetSnapshot | null = null;
const results = ref<FlattenDirectoryResult[]>([]);
const conflictMode = ref<FlattenConflictMode>('skip');
type FlattenDestinationMode = 'selected' | 'current';
const destinationMode = ref<FlattenDestinationMode>('selected');
const movingToCurrent = computed(() => !props.currentDirectoryMode && destinationMode.value === 'current');
const destinationLabel = computed(() => movingToCurrent.value ? `当前目录「${getCurrentDirectory()?.name || props.originDirectoryId}」` : props.currentDirectoryMode ? '当前目录' : '各选中目录');
const previewIsNoop = computed(() => previews.value.length > 0 && previews.value.every((row) => row.movableFiles === 0 && row.topDirectories === 0 && (conflictMode.value !== 'trash-conflicts' || row.conflicts === 0)));
const busy = ref(false);
const canceled = ref(false);
const previewTotals = computed(() => previews.value.reduce((sum, row) => ({ files: sum.files + row.scannedFiles, movable: sum.movable + row.movableFiles, conflicts: sum.conflicts + row.conflicts }), { files: 0, movable: 0, conflicts: 0 }));
const progress = ref<ProgressInfo | null>(null);
const progressPercent = computed(() => {
  if (!progress.value || progress.value.total <= 0) return 0;
  return Math.round(Math.min(100, Math.max(0, (progress.value.current / progress.value.total) * 100)));
});
const errorMessage = ref('');
let controller: AbortController | null = null;
const progressTracker = new ProgressTracker((value) => { progress.value = value; });

const totals = computed(() => results.value.reduce((sum, result) => ({
  moved: sum.moved + result.movedFiles.length,
  conflicts: sum.conflicts + result.conflicts.length,
  trashedConflictFiles: sum.trashedConflictFiles + result.trashedConflictFiles.length,
  trashedConflictDirectories: sum.trashedConflictDirectories + result.trashedConflictDirectories.length,
  trashed: sum.trashed + result.trashedTopDirectories.length + (result.trashedSelectedDirectories?.length || 0),
  retained: sum.retained + result.retainedTopDirectories.length + (result.retainedSelectedDirectories?.length || 0),
  failures: sum.failures + result.failures.length,
}), { moved: 0, conflicts: 0, trashedConflictFiles: 0, trashedConflictDirectories: 0, trashed: 0, retained: 0, failures: 0 }));
// A shared destination changes after any committed move; retry requires a new complete preview.
const retryDirectories = computed(() => movingToCurrent.value ? [] : results.value.filter((result) => result.failures.length > 0).map((result) => result.directory));
const resultDetailsText = computed(() => results.value.map(formatResultDetail).join('\n\n'));
const usesGuangyaDefault = computed(() => conflictMode.value === 'guangya-default');
const trashesConflicts = computed(() => conflictMode.value === 'trash-conflicts');
const movableColumnLabel = computed(() => usesGuangyaDefault.value ? '提交移动' : '可移动');
const conflictColumnLabel = computed(() => {
  if (usesGuangyaDefault.value) return '交给光鸭处理';
  if (trashesConflicts.value) return '重名待回收';
  return '同名跳过';
});
const safetyConflictText = computed(() => {
  if (usesGuangyaDefault.value) return '重名文件交给光鸭默认处理；';
  if (trashesConflicts.value) return movingToCurrent.value ? '仅回收选中目录内的候选重名文件，不删除当前目录已有项；' : '仅回收候选重名文件，并复扫清理其空直接父目录；';
  return '重名文件保留不处理；';
});

watch(destinationMode, () => {
  previews.value = [];
  previewSnapshots.clear();
  targetSnapshot = null;
  results.value = [];
  progress.value = null;
  errorMessage.value = '移动目标已变化，请重新预检查。';
});
watch(conflictMode, () => {
  if (!previews.value.length && !results.value.length) return;
  previews.value = [];
  previewSnapshots.clear();
  targetSnapshot = null;
  results.value = [];
  progress.value = null;
  errorMessage.value = '重名处理策略已变化，请重新预检查。';
});
watch(speedMode, () => {
  if (!previews.value.length || busy.value) return;
  previews.value = [];
  previewSnapshots.clear();
  targetSnapshot = null;
  progress.value = null;
  errorMessage.value = '本次速度策略已变化，请重新预检查。';
});

function updateProgress(value: ProgressInfo): void { canceled.value = false; progressTracker.update(value); }
function conflictReason(reason: string): string {
  if (reason === 'target-name-exists') return '目标目录已有同名文件/目录';
  if (reason === 'duplicate-candidate-name') return '候选文件之间重名';
  return reason;
}
function formatResultDetail(result: FlattenDirectoryResult): string {
  const lines = [
    `目录：${result.directory.fileName}`,
    `移动文件：${result.movedFiles.length}`,
    `回收候选重名文件：${result.trashedConflictFiles.length}`,
    `回收重名文件空父目录：${result.trashedConflictDirectories.length}`,
    `回收顶层子目录：${result.trashedTopDirectories.length}`,
    `保留顶层子目录：${result.retainedTopDirectories.length}`,
    `回收选中目录：${result.trashedSelectedDirectories?.length || 0}`,
    `保留选中目录：${result.retainedSelectedDirectories?.length || 0}`,
    `冲突文件：${result.conflicts.length}`,
    `失败批次：${result.failures.length}`,
  ];
  if (result.conflicts.length) {
    lines.push(trashesConflicts.value ? '检测到的候选重名文件：' : '冲突明细：');
    result.conflicts.slice(0, 50).forEach(({ item, reason }) => lines.push(`  - ${item.fileName}：${conflictReason(reason)}`));
    if (result.conflicts.length > 50) lines.push(`  ... 还有 ${result.conflicts.length - 50} 项冲突`);
  }
  if (result.trashedConflictFiles.length) {
    lines.push('已回收候选重名文件：');
    result.trashedConflictFiles.slice(0, 50).forEach((item) => lines.push(`  - ${item.fileName}`));
  }
  if (result.trashedConflictDirectories.length) {
    lines.push('已回收空直接父目录：');
    result.trashedConflictDirectories.slice(0, 50).forEach((item) => lines.push(`  - ${item.fileName}`));
  }
  if (result.retainedTopDirectories.length) {
    lines.push('保留目录：');
    result.retainedTopDirectories.slice(0, 50).forEach((item) => lines.push(`  - ${item.fileName}：复扫后仍有文件/冲突残留，或删除失败，为避免误删已保留`));
    if (result.retainedTopDirectories.length > 50) lines.push(`  ... 还有 ${result.retainedTopDirectories.length - 50} 个保留目录`);
  }
  if (result.retainedSelectedDirectories?.length) lines.push('所选目录仍有文件/冲突或复核失败，未回收。');
  if (result.failures.length) {
    lines.push('失败批次：');
    result.failures.forEach((failure, index) => {
      lines.push(`  - 批次 ${index + 1}：${failure.error}`);
      const names = failure.items.map((item) => item.fileName).slice(0, 20).join('、');
      lines.push(`    项目：${names}${failure.items.length > 20 ? ` ... 还有 ${failure.items.length - 20} 项` : ''}`);
    });
  }
  return lines.join('\n');
}
async function copyResultDetails(): Promise<void> {
  const text = resultDetailsText.value || '暂无解散子目录结果';
  try {
    await navigator.clipboard.writeText(text);
    errorMessage.value = '已复制失败/保留详情，可直接粘贴给开发者排查。';
  } catch {
    window.prompt('复制下面的失败/保留详情', text);
  }
}
function ensureOrigin(): boolean {
  if (getCurrentDirectory()?.id === props.originDirectoryId) return true;
  errorMessage.value = '当前目录已经变化，解散操作已取消，请重新选择目录';
  return false;
}

async function preview(): Promise<void> {
  if (!ensureOrigin()) return;
  busy.value = true;
  errorMessage.value = '';
  previews.value = [];
  previewSnapshots.clear();
  targetSnapshot = null;
  if (movingToCurrent.value) results.value = [];
  controller = new AbortController();
  progressTracker.reset();
  const context = createOperationRequestContext(speedMode.value, { signal: controller.signal });
  const roots = [...new Map(props.directories.map((directory) => [directory.fileId, directory])).values()];
  const rootOrder = new Map(roots.map((directory, index) => [directory.fileId, index]));
  const walks = new Map<string, WalkResult>();
  let completed = 0;
  try {
    if (movingToCurrent.value) {
      if (!props.api.listAllChildrenDetailed) throw new Error('当前 API 不支持安全读取目标目录');
      const listing = await props.api.listAllChildrenDetailed(props.originDirectoryId, { signal: controller.signal, context, purpose: 'consistency' });
      targetSnapshot = createFlattenTargetSnapshot(props.originDirectoryId, listing);
    }
    for (const wave of groupDisjointDirectoryWaves(roots)) {
      let waveCompleted = 0;
      const rows = await Promise.all(wave.map(async (directory): Promise<PreviewRow> => {
        updateProgress({ phase: 'preview', message: `并发预扫描「${directory.fileName}」`, current: completed, total: roots.length, inFlight: wave.length });
        const walk = await props.api.walkDescendants(directory.fileId, {
          signal: controller!.signal,
          context,
          purpose: 'consistency',
          onProgress: (scanProgress) => {
            if (controller?.signal.aborted) return;
            updateProgress({
              ...scanProgress,
              phase: 'preview',
              message: `预扫描「${directory.fileName}」：${scanProgress.message}`,
              current: completed,
              total: roots.length,
              inFlight: Math.max(0, wave.length - waveCompleted),
            });
          },
        });
        if (controller?.signal.aborted) throw controller.signal.reason;
        if (walk.complete === false) throw new Error(walk.incompleteReason || `「${directory.fileName}」扫描不完整`);
        const snapshot = createFlattenPreviewSnapshot(directory, walk, conflictMode.value, speedMode.value);
        previewSnapshots.set(directory.fileId, snapshot);
        walks.set(directory.fileId, walk);
        if (movingToCurrent.value) {
          completed += 1;
          waveCompleted += 1;
          return { directory, scannedFiles: walk.files.length, movableFiles: 0, conflicts: 0, topDirectories: 1 };
        }
        const safePlan = createFlattenPlan(directory, walk, { conflictMode: 'skip' });
        const plan = conflictMode.value === 'skip' ? safePlan : createFlattenPlan(directory, walk, { conflictMode: conflictMode.value });
        completed += 1;
        waveCompleted += 1;
        updateProgress({ phase: 'preview', message: `已完成「${directory.fileName}」预扫描（${completed}/${roots.length}）`, current: completed, total: roots.length, inFlight: Math.max(0, wave.length - waveCompleted) });
        return { directory, scannedFiles: walk.files.length, movableFiles: plan.movableFiles.length, conflicts: safePlan.conflicts.length, topDirectories: plan.topDirectories.length };
      }));
      if (!movingToCurrent.value) {
        previews.value.push(...rows);
        previews.value.sort((left, right) => (rootOrder.get(left.directory.fileId) || 0) - (rootOrder.get(right.directory.fileId) || 0));
      }
    }
    if (movingToCurrent.value && targetSnapshot) {
      const plan = createCurrentDestinationPlan(roots, props.originDirectoryId, walks, targetSnapshot.items, conflictMode.value);
      const safe = createCurrentDestinationPlan(roots, props.originDirectoryId, walks, targetSnapshot.items, 'skip');
      previews.value = roots.map((directory) => ({
        directory, scannedFiles: walks.get(directory.fileId)!.files.length,
        movableFiles: plan.byRoot.get(directory.fileId)!.movableFiles.length,
        conflicts: safe.byRoot.get(directory.fileId)!.conflicts.length, topDirectories: 1,
      }));
    }
    progressTracker.finish({ phase: 'preview', message: `预扫描完成：${roots.length} 个目录` });
  } catch (error) {
    previews.value = [];
    previewSnapshots.clear();
    targetSnapshot = null;
    if (!controller.signal.aborted) {
      errorMessage.value = error instanceof Error ? error.message : String(error);
      controller.abort(new DOMException('同波次预扫描失败', 'AbortError'));
    }
    progressTracker.stop();
  } finally {
    busy.value = false;
    controller = null;
  }
}

async function execute(targets = props.directories): Promise<void> {
  if (!targets.length || !ensureOrigin() || previewIsNoop.value) return;
  const destinationAtConfirmation = destinationMode.value;
  const missingSnapshot = targets.find((item) => !previewSnapshots.has(item.fileId));
  if (missingSnapshot) {
    errorMessage.value = `「${missingSnapshot.fileName}」缺少完整预检查快照，请重新预检查`;
    return;
  }

  const previewMap = new Map(previews.value.map((row) => [row.directory.fileId, row]));
  const moving = targets.reduce((sum, item) => sum + (previewMap.get(item.fileId)?.movableFiles || 0), 0);
  const conflicts = targets.reduce((sum, item) => sum + (previewMap.get(item.fileId)?.conflicts || 0), 0);
  const conflictMessage = usesGuangyaDefault.value
    ? `检测到 ${conflicts} 个重名项，将交给光鸭默认处理（通常在文件名后追加 (1)、(2) 等，最终以服务端行为为准）`
    : trashesConflicts.value
      ? `${conflicts} 个候选重名文件将移入回收站；其目录只在最终稳定复核确认安全时回收`
      : `${conflicts} 个同名冲突文件会保留不处理`;
  if (!await askConfirmation({
    title: '确认解散子目录',
    message: `目标：${destinationLabel.value}。将处理 ${targets.length} 个目录，计划移动约 ${moving} 个文件。\n${conflictMessage}。\n确认后会立即进行完整一致性复核；发现任何变化都不会写入。目录仅在最终双 Pass 稳定验证后移入回收站。`,
    confirmText: '复核并开始处理',
    danger: true,
  })) return;
  if (!ensureOrigin()) return;
  if (destinationAtConfirmation !== destinationMode.value || targets.some((item) => !previewSnapshots.has(item.fileId)) || (movingToCurrent.value && !targetSnapshot)) {
    errorMessage.value = '确认期间设置或预检查结果已变化，请重新预检查。';
    return;
  }

  busy.value = true;
  errorMessage.value = '';
  controller = new AbortController();
  progressTracker.reset();
  const context = createOperationRequestContext(speedMode.value, { signal: controller.signal });
  const validatedSnapshots = new Map<string, FlattenPreviewSnapshot>();
  try {
    for (let index = 0; index < targets.length; index += 1) {
      const directory = targets[index];
      updateProgress({ phase: 'snapshot-verify', message: `正在检测「${directory.fileName}」预检查后的变化`, current: index, total: targets.length });
      const checked = await verifyFlattenPreviewSnapshot(props.api, directory, previewSnapshots.get(directory.fileId)!, {
        signal: controller.signal,
        context,
        conflictMode: conflictMode.value,
        speedMode: speedMode.value,
      });
      previewSnapshots.set(directory.fileId, checked.snapshot);
      if (!checked.unchanged && movingToCurrent.value) {
        previews.value = [];
        previewSnapshots.clear();
        targetSnapshot = null;
        errorMessage.value = `「${directory.fileName}」在预检查后发生变化，本次未写入；请重新预检查。`;
        progressTracker.stop();
        return;
      }
      if (!checked.unchanged) {
        const safePlan = createFlattenPlan(directory, checked.snapshot.walk, { conflictMode: 'skip' });
        const plan = conflictMode.value === 'skip' ? safePlan : createFlattenPlan(directory, checked.snapshot.walk, { conflictMode: conflictMode.value });
        const row: PreviewRow = { directory, scannedFiles: checked.snapshot.walk.files.length, movableFiles: plan.movableFiles.length, conflicts: safePlan.conflicts.length, topDirectories: plan.topDirectories.length };
        previews.value = [...previews.value.filter((entry) => entry.directory.fileId !== directory.fileId), row];
        errorMessage.value = `「${directory.fileName}」在预检查后发生变化，预览已刷新；本次未写入，请核对后再次开始解散。`;
        progressTracker.stop();
        return;
      }
      validatedSnapshots.set(directory.fileId, checked.snapshot);
    }

    let next: FlattenDirectoryResult[];
    if (movingToCurrent.value) {
      const checkedTarget = await verifyFlattenTargetSnapshot(props.api, targetSnapshot!, { signal: controller.signal, context });
      targetSnapshot = checkedTarget.snapshot;
      if (!checkedTarget.unchanged) {
        previews.value = [];
        previewSnapshots.clear();
        errorMessage.value = '当前目标目录在预检查后发生变化，本次未写入；请重新预检查。';
        progressTracker.stop();
        return;
      }
      next = await flattenSelectedIntoCurrent(props.api, targets, props.originDirectoryId, {
        signal: controller.signal, context, snapshots: validatedSnapshots, targetSnapshot: checkedTarget.snapshot,
        onProgress: updateProgress, conflictMode: conflictMode.value,
      });
    } else {
      next = await flattenDirectories(props.api, targets, {
        signal: controller.signal, context, snapshots: validatedSnapshots,
        onProgress: updateProgress, conflictMode: conflictMode.value,
      });
    }
    progressTracker.finish({ phase: 'directory', message: next.some((result) => result.outcomeUnknown) ? '存在结果未知的操作，请刷新确认' : next.some((result) => result.canceled) ? '已停止后续操作，请核对结果' : '解散处理完成' });
    const retriedIds = new Set(targets.map((item) => item.fileId));
    results.value = [...results.value.filter((result) => !retriedIds.has(result.directory.fileId)), ...next];
    if (next.some((result) => result.movedFiles.length || result.trashedConflictFiles.length || result.trashedConflictDirectories.length || result.trashedTopDirectories.length || result.trashedSelectedDirectories?.length)) emit('completed');
    if (next.some((result) => result.failures.length)) errorMessage.value = movingToCurrent.value ? '部分目录处理失败，请核对结果后重新预检查；不可沿用旧目标快照重试。' : '部分目录处理失败，可查看结果并重试失败目录。';
  } catch (error) {
    if (!controller.signal.aborted) errorMessage.value = error instanceof Error ? error.message : String(error);
  } finally {
    busy.value = false;
    controller = null;
  }
}

function cancel(): void {
  if (busy.value) canceled.value = true;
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
      <section class="gya-panel gya-flatten-panel" role="dialog" aria-modal="true" aria-label="光鸭解散子目录工具">
        <header class="gya-panel-header"><div><h2>解散子目录</h2><p>先确认移动目标，再预检查并执行</p></div><button class="gya-close" :disabled="busy" aria-label="关闭解散子目录" @click="emit('close')">×</button></header>
        <div class="gya-panel-body">
        <section class="gya-card gya-destination-card">
          <div class="gya-scope-summary"><span>来源：{{ currentDirectoryMode ? '当前目录的子目录' : `已选 ${directories.length} 个文件夹` }}</span><span aria-hidden="true">→</span><strong>目标：{{ destinationLabel }}</strong></div>
          <p class="gya-move-explanation">{{ currentDirectoryMode ? '将子目录中的文件汇总到当前目录，确认搬空后回收空目录。' : movingToCurrent ? '包含所选目录的直系与深层文件，确认搬空后回收所选目录本身。' : '仅展开所选目录内部的子目录；直系文件和所选目录本身保留。' }}</p>
        <fieldset v-if="!currentDirectoryMode" class="gya-conflict-mode" :disabled="busy">
          <legend>移动目标</legend>
          <label><input v-model="destinationMode" type="radio" value="selected"> <span><b>移到各选中目录</b></span></label>
          <label><input v-model="destinationMode" type="radio" value="current"> <span><b>统一移到当前目录</b></span></label>
        </fieldset>
        <details class="gya-settings gya-source-list" :open="directories.length <= 3"><summary>{{ currentDirectoryMode ? '查看当前目录' : `查看所选文件夹（${directories.length}）` }}</summary><ul class="gya-selected"><li v-for="directory in directories" :key="directory.fileId" :title="directory.fileName">{{ directory.fileName }}</li></ul></details>
        </section>
        <section class="gya-card">
        <fieldset class="gya-conflict-mode" :disabled="busy">
          <legend>重名处理策略</legend>
          <label><input v-model="conflictMode" type="radio" value="skip"> <span><b>保留不处理（安全，默认）</b><small v-if="conflictMode === 'skip'">提前跳过重名文件，含残留的来源目录会保留。</small></span></label>
          <label><input v-model="conflictMode" type="radio" value="guangya-default"> <span><b>按光鸭网盘默认操作</b><small v-if="conflictMode === 'guangya-default'">仍提交移动；光鸭通常会在文件名后追加 (1)、(2) 等，最终以服务端行为为准。</small></span></label>
          <label><input v-model="conflictMode" type="radio" value="trash-conflicts"> <span><b>回收候选重名文件</b><small v-if="conflictMode === 'trash-conflicts'">{{ movingToCurrent ? '仅回收所选目录内的重名候选，绝不回收当前目录已有文件；安全判空后回收所选目录。' : '只回收子目录中的重名候选；其直接父目录确认没有其他文件后也回收。' }}</small></span></label>
        </fieldset>
        <RequestSpeedControl v-model="speedMode" :disabled="busy" />
        </section>
        <div class="gya-warning"><span>{{ safetyConflictText }}有残留或移动失败的目录会保留；回收操作不会永久删除。</span></div>
        <div v-if="progress" class="gya-progress" role="progressbar" :aria-valuenow="progressPercent" aria-valuemin="0" aria-valuemax="100">
          <div class="gya-progress-head"><span>{{ progress.message }}</span><b>{{ progressPercent }}%</b></div>
          <div class="gya-progress-track"><span :style="{ width: `${progressPercent}%` }"></span></div>
        </div>
        <p v-if="errorMessage" class="gya-error" role="alert">{{ errorMessage }}</p>
        <p v-if="canceled" class="gya-warning" role="status">已取消后续操作，请核对已提交任务的结果。</p>
        <div v-if="previews.length && !results.length" class="gya-preview-summary" role="status">共 {{ previewTotals.files }} 个文件 · {{ movableColumnLabel }} {{ previewTotals.movable }} 个 · {{ conflictColumnLabel }} {{ previewTotals.conflicts }} 个</div>
        <div v-if="previews.length && !results.length" class="gya-table-wrap">
        <table><thead><tr><th>目录</th><th>{{ movingToCurrent ? '目录内全部文件' : '后代文件' }}</th><th>{{ movableColumnLabel }}</th><th>{{ conflictColumnLabel }}</th><th>{{ movingToCurrent ? '待判空选中目录' : '顶层子目录' }}</th></tr></thead><tbody>
          <tr v-for="row in previews" :key="row.directory.fileId"><td>{{ row.directory.fileName }}</td><td>{{ row.scannedFiles }}</td><td>{{ row.movableFiles }}</td><td :class="{ warn: row.conflicts }">{{ row.conflicts }}</td><td>{{ row.topDirectories }}</td></tr>
        </tbody></table>
        </div>
        <p v-if="previewIsNoop" class="gya-warning">无需处理：没有可移动文件或待清理目录。若文件直接在所选目录中，请选择「当前目录」并重新预检查。</p>

        <template v-if="results.length">
          <div class="gya-summary">移动 {{ totals.moved }} 个文件；{{ trashesConflicts ? `回收 ${totals.trashedConflictFiles} 个重名文件${movingToCurrent ? '' : `、${totals.trashedConflictDirectories} 个空直接父目录`}` : `发现 ${totals.conflicts} 个冲突` }}；回收 {{ totals.trashed }} 个{{ movingToCurrent ? '所选目录' : '顶层子目录' }}；保留 {{ totals.retained }} 个；失败批次 {{ totals.failures }} 个。</div>
          <p v-if="results.some(result => result.outcomeUnknown)" class="gya-error" role="alert">存在结果未知的操作，请刷新目录确认后再处理。</p>
          <p v-else-if="results.some(result => result.canceled)" class="gya-warning" role="status">后续操作已取消，下方为已处理结果。</p>
          <div class="gya-table-wrap">
          <table><thead><tr><th>目录</th><th>移动</th><th>重名</th><th>回收重名</th><th>空父目录</th><th>{{ movingToCurrent ? '回收所选' : '回收顶层' }}</th><th>保留</th><th>失败</th></tr></thead><tbody>
            <tr v-for="result in results" :key="result.directory.fileId"><td>{{ result.directory.fileName }}</td><td>{{ result.movedFiles.length }}</td><td>{{ result.conflicts.length }}</td><td>{{ result.trashedConflictFiles.length }}</td><td>{{ result.trashedConflictDirectories.length }}</td><td>{{ result.trashedTopDirectories.length + (result.trashedSelectedDirectories?.length || 0) }}</td><td>{{ result.retainedTopDirectories.length + (result.retainedSelectedDirectories?.length || 0) }}</td><td>{{ result.failures.length }}</td></tr>
          </tbody></table>
          </div>
          <div class="gya-details">
            <details v-for="result in results" :key="`${result.directory.fileId}-detail`" :open="result.failures.length > 0 || result.retainedTopDirectories.length > 0 || Boolean(result.retainedSelectedDirectories?.length) || result.conflicts.length > 0">
              <summary>{{ result.directory.fileName }} 的处理详情</summary>
              <div v-if="result.conflicts.length" class="gya-detail-block"><b>{{ trashesConflicts ? '检测到的候选重名文件' : '冲突文件（跳过，不移动）' }}</b><ul><li v-for="conflict in result.conflicts.slice(0, 30)" :key="conflict.item.fileId">{{ conflict.item.fileName }}：{{ conflictReason(conflict.reason) }}</li></ul><p v-if="result.conflicts.length > 30">还有 {{ result.conflicts.length - 30 }} 项冲突，点击“复制详情”查看完整文本。</p></div>
              <div v-if="result.trashedConflictFiles.length" class="gya-detail-block"><b>已回收候选重名文件</b><ul><li v-for="item in result.trashedConflictFiles.slice(0, 30)" :key="item.fileId">{{ item.fileName }}</li></ul></div>
              <div v-if="result.trashedConflictDirectories.length" class="gya-detail-block"><b>已回收的空直接父目录</b><ul><li v-for="item in result.trashedConflictDirectories.slice(0, 30)" :key="item.fileId">{{ item.fileName }}</li></ul></div>
              <div v-if="result.retainedTopDirectories.length" class="gya-detail-block"><b>保留目录（没有删除）</b><ul><li v-for="directory in result.retainedTopDirectories.slice(0, 30)" :key="directory.fileId">{{ directory.fileName }}：复扫后仍有文件/冲突残留，或删除失败，为避免误删已保留。</li></ul><p v-if="result.retainedTopDirectories.length > 30">还有 {{ result.retainedTopDirectories.length - 30 }} 个保留目录。</p></div>
              <div v-if="result.retainedSelectedDirectories?.length" class="gya-detail-block"><b>保留选中目录（未删除）</b><p>未通过稳定判空、存在冲突或移动失败；请检查目录后重新预检查。</p></div>
              <div v-if="result.trashedSelectedDirectories?.length" class="gya-detail-block"><b>已回收判空后的选中目录</b></div>
              <div v-if="result.failures.length" class="gya-detail-block"><b>失败批次</b><ul><li v-for="(failure, index) in result.failures" :key="index">批次 {{ index + 1 }}：{{ failure.error }}<br><small>项目：{{ failure.items.map((item) => item.fileName).slice(0, 12).join('、') }}{{ failure.items.length > 12 ? ` ... 还有 ${failure.items.length - 12} 项` : '' }}</small></li></ul></div>
              <p v-if="!result.conflicts.length && !result.trashedConflictFiles.length && !result.trashedConflictDirectories.length && !result.retainedTopDirectories.length && !result.retainedSelectedDirectories?.length && !result.trashedSelectedDirectories?.length && !result.failures.length">该目录没有额外处理详情。</p>
            </details>
          </div>
          <p v-if="movingToCurrent && (totals.retained || totals.failures)" class="gya-warning">重新处理前，请点击「预检查」重新读取当前目录与所选目录；旧快照不能用于重试。</p>
        </template>
        </div>
        <footer class="gya-panel-footer">
          <div class="gya-footer-hint"><strong>{{ busy ? '正在处理…' : results.length ? '处理结果' : previews.length ? previewIsNoop ? '无需处理' : '预检查完成，请核对后执行' : '准备好后先进行预检查' }}</strong><small>目标：{{ destinationLabel }}</small></div>
          <div class="gya-footer-actions">
            <button class="gya-secondary" :disabled="busy" @click="emit('close')">{{ results.length ? '完成' : '关闭' }}</button>
            <button v-if="busy" class="gya-secondary" @click="cancel">取消后续操作</button>
            <template v-else>
              <button v-if="results.length" class="gya-secondary" @click="copyResultDetails">复制失败/保留详情</button>
              <button v-if="retryDirectories.length" class="gya-secondary" @click="execute(retryDirectories)">重试失败目录（{{ retryDirectories.length }}）</button>
              <button data-test="flatten-preview" :class="previews.length && !results.length && !previewIsNoop ? 'gya-secondary' : 'gya-primary'" @click="preview">{{ previews.length || results.length ? '重新预检查' : '预检查' }}</button>
              <button v-if="previews.length && !results.length && !previewIsNoop" class="gya-danger" data-test="flatten-execute" @click="execute()">开始解散</button>
            </template>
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
.gya-flatten-panel.gya-panel{display:flex;flex-direction:column;overflow:hidden;padding:0;width:min(960px,calc(100vw - 40px));max-height:calc(100dvh - 40px)}.gya-flatten-panel .gya-panel-body{overflow:auto}.gya-flatten-panel .gya-panel-header p{margin:4px 0 0;font-size:12px}.gya-flatten-panel .gya-close{width:32px;height:32px;border:0;border-radius:6px;background:transparent;font-size:26px;color:#64748b}.gya-flatten-panel .gya-card{margin-bottom:12px}.gya-move-explanation{margin:0 0 12px;color:#64748b;font-size:13px}.gya-flatten-panel .gya-conflict-mode{display:flex;flex-wrap:wrap;border:0;padding:0;margin:0;gap:8px}.gya-flatten-panel .gya-conflict-mode legend{margin-bottom:8px;padding:0}.gya-flatten-panel .gya-conflict-mode label{flex:1 1 180px;border:1px solid #e2e8f0;background:#fff}.gya-flatten-panel .gya-conflict-mode label:has(input:checked){border-color:#fb923c;background:#fff7ed}.gya-flatten-panel .gya-conflict-mode small{font-size:12px}.gya-flatten-panel .gya-selected{max-height:130px;overflow:auto}.gya-flatten-panel .gya-selected li{max-width:100%;overflow-wrap:anywhere;border-radius:5px;background:#f1f5f9;color:#475569}.gya-flatten-panel .gya-table-wrap{overflow:auto;max-height:38vh;border:1px solid #e2e8f0;border-radius:8px}.gya-flatten-panel table{min-width:650px;margin:0}.gya-flatten-panel th{position:sticky;top:0;background:#f8fafc}.gya-flatten-panel td{max-width:300px;overflow-wrap:anywhere}.gya-preview-summary{margin:14px 0 10px;font-weight:600}.gya-flatten-panel .gya-footer-hint{display:grid;min-width:0}.gya-flatten-panel .gya-footer-hint small{color:#64748b;overflow-wrap:anywhere}.gya-flatten-panel .gya-footer-actions{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:8px}.gya-flatten-panel .gya-details{overflow-wrap:anywhere}
@media(max-width:700px){.gya-flatten-panel.gya-panel{width:100%;max-height:calc(100dvh - 16px)}.gya-flatten-panel .gya-conflict-mode{display:flex;flex-direction:column}.gya-flatten-panel .gya-conflict-mode label{flex:auto}}
.gya-mask{position:fixed;inset:0;z-index:2147483645;background:rgba(15,23,42,.42);display:grid;place-items:center;font:14px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;color:#1f2937}.gya-panel{width:min(860px,94vw);max-height:90vh;overflow:auto;background:#fff;border-radius:12px;padding:22px;box-shadow:0 18px 60px rgba(0,0,0,.24)}header{display:flex;justify-content:space-between;border-bottom:1px solid #e5e7eb}h2{margin:0;font-size:22px}header p{color:#64748b;margin:4px 0 14px}header button{border:0;background:none;font-size:30px;cursor:pointer}.gya-warning{display:flex;flex-direction:column;background:#fff7ed;color:#9a3412;border-radius:8px;padding:10px 12px;margin:14px 0}.gya-conflict-mode{display:grid;grid-template-columns:repeat(3,1fr);gap:10px;border:1px solid #cbd5e1;border-radius:8px;padding:10px 12px}.gya-conflict-mode legend{font-weight:700;padding:0 5px}.gya-conflict-mode label{display:flex;align-items:flex-start;gap:7px;padding:8px;border-radius:7px;background:#f8fafc;cursor:pointer}.gya-conflict-mode input{margin-top:3px}.gya-conflict-mode span{display:flex;flex-direction:column}.gya-conflict-mode small{color:#64748b;margin-top:2px}.gya-selected{display:flex;flex-wrap:wrap;gap:8px;padding:0;list-style:none}.gya-selected li{background:#eff6ff;color:#1d4ed8;border-radius:99px;padding:4px 10px}.gya-actions,.gya-run{display:flex;align-items:center;gap:10px;margin:14px 0}.gya-run{justify-content:flex-end}.gya-progress{margin:10px 0 12px}.gya-progress-head{display:flex;justify-content:space-between;gap:12px;color:#475569;font-size:13px}.gya-progress-track{height:8px;background:#e2e8f0;border-radius:999px;overflow:hidden;margin-top:5px}.gya-progress-track span{display:block;height:100%;background:linear-gradient(90deg,#2563eb,#60a5fa);transition:width .2s ease}.gya-primary,.gya-secondary,.gya-danger{border:0;border-radius:7px;padding:8px 14px;cursor:pointer}.gya-primary{background:#2563eb;color:#fff}.gya-secondary{background:#e2e8f0}.gya-danger{background:#dc2626;color:#fff}.gya-error{color:#b91c1c;background:#fef2f2;padding:8px}.gya-summary{background:#f0fdf4;color:#166534;padding:10px;border-radius:8px;margin:12px 0}table{width:100%;border-collapse:collapse;margin-top:12px}th,td{text-align:left;padding:9px;border-bottom:1px solid #e5e7eb}.gya-details{margin-top:12px;border:1px solid #e5e7eb;border-radius:8px;overflow:hidden}.gya-details details+details{border-top:1px solid #e5e7eb}.gya-details summary{cursor:pointer;background:#f8fafc;padding:10px 12px;font-weight:700}.gya-detail-block{padding:10px 12px}.gya-detail-block ul{margin:6px 0 0 20px;padding:0}.gya-detail-block li{margin:4px 0;word-break:break-all}.gya-detail-block small{color:#64748b}.warn{color:#b45309;font-weight:700}button:disabled{opacity:.5;cursor:not-allowed}@media(max-width:760px){.gya-conflict-mode{grid-template-columns:1fr}.gya-panel{padding:14px}}
</style>
