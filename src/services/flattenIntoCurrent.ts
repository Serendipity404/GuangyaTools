import type { FlattenDirectoryResult, GuangyaItem, ProgressInfo } from '../types';
import type { GuangyaApiLike, ListingResult, WalkResult } from './guangyaApi';
import type { RequestContext } from './requestContext';
import type { RequestSpeedMode } from './requestSpeedSettings';
import { requestScheduler } from './requestScheduler';
import { chunkItems, runIndependentMutationPipeline, runMutationBatches } from '../utils/batch';
import {
  getUsableValidatedWalk, groupByParentId, independentPipelineNameKey, nameKey,
  orderDirectoriesForExecution, type FlattenConflictMode, type FlattenPreviewSnapshot,
} from './flattenSubfolders';

/** The destination listing is part of the plan, not just a display-only name lookup. */
export interface FlattenTargetSnapshot {
  destinationId: string;
  fingerprint: string;
  items: GuangyaItem[];
}

interface AttestedTarget {
  destinationId: string;
  fingerprint: string;
  items: GuangyaItem[];
  validatedAt: number;
}
const attestedTargets = new WeakMap<FlattenTargetSnapshot, AttestedTarget>();
const TARGET_MAX_AGE_MS = 30_000;

function fingerprintListing(listing: ListingResult): string {
  if (!listing.complete || listing.items.length !== listing.observedTotal) return '';
  const ids = new Set(listing.items.map((item) => item.fileId));
  if (ids.size !== listing.items.length || ids.has('')) return '';
  return JSON.stringify([listing.observedTotal, listing.items.map((item) => [
    item.fileId, item.parentId, item.resType, item.fileName, item.depth, item.fullParentIds,
  ])]);
}

export function createFlattenTargetSnapshot(destinationId: string, listing: ListingResult): FlattenTargetSnapshot {
  const fingerprint = fingerprintListing(listing);
  if (!fingerprint || listing.items.some((item) => item.parentId !== destinationId)) {
    throw new Error('目标目录列表不完整或父子关系不一致，请重新预检查');
  }
  return { destinationId, fingerprint, items: listing.items.map((item) => structuredClone(item)) };
}

export async function verifyFlattenTargetSnapshot(
  api: GuangyaApiLike, snapshot: FlattenTargetSnapshot,
  options: { signal?: AbortSignal; context?: RequestContext },
): Promise<{ snapshot: FlattenTargetSnapshot; unchanged: boolean }> {
  if (!api.listAllChildrenDetailed) throw new Error('当前 API 不支持目标目录完整列表复核');
  const listing = await api.listAllChildrenDetailed(snapshot.destinationId, { ...options, purpose: 'consistency' });
  const fresh = createFlattenTargetSnapshot(snapshot.destinationId, listing);
  const unchanged = snapshot.fingerprint === fresh.fingerprint
    && fingerprintListing({ items: snapshot.items, observedTotal: snapshot.items.length, complete: true }) === snapshot.fingerprint;
  if (unchanged) attestedTargets.set(fresh, {
    destinationId: fresh.destinationId,
    fingerprint: fresh.fingerprint,
    items: fresh.items.map((item) => structuredClone(item)),
    validatedAt: Date.now(),
  });
  return { snapshot: fresh, unchanged };
}

function usableTarget(snapshot: FlattenTargetSnapshot, destinationId: string): GuangyaItem[] | undefined {
  const proof = attestedTargets.get(snapshot);
  return proof && proof.destinationId === destinationId && snapshot.destinationId === destinationId
    && proof.fingerprint === snapshot.fingerprint
    && Date.now() - proof.validatedAt <= TARGET_MAX_AGE_MS
    && fingerprintListing({ items: snapshot.items, observedTotal: snapshot.items.length, complete: true }) === proof.fingerprint
    ? proof.items : undefined;
}

export interface CurrentDestinationPlan {
  byRoot: Map<string, { directory: GuangyaItem; scannedFiles: number; movableFiles: GuangyaItem[]; conflicts: Array<{ item: GuangyaItem; reason: 'target-name-exists' | 'duplicate-candidate-name' }> }>;
  movableFiles: GuangyaItem[];
  conflicts: Array<{ item: GuangyaItem; reason: 'target-name-exists' | 'duplicate-candidate-name' }>;
}

/** All roots share one destination namespace. Never include unselected siblings as sources. */
export function createCurrentDestinationPlan(
  directories: readonly GuangyaItem[], destinationId: string,
  walks: ReadonlyMap<string, WalkResult>, targetItems: readonly GuangyaItem[], conflictMode: FlattenConflictMode,
): CurrentDestinationPlan {
  const ordered = orderDirectoriesForExecution(directories);
  if (ordered.length !== directories.length) throw new Error('选择中有重复目录，请重新选择');
  const byRoot = new Map<string, CurrentDestinationPlan['byRoot'] extends Map<string, infer V> ? V : never>();
  const targetById = new Map(targetItems.map((item) => [item.fileId, item]));
  const targetNames = new Set(targetItems.map((item) => nameKey(item.fileName)));
  const candidateNames = new Set<string>();
  const fileIds = new Set<string>();
  const movableFiles: GuangyaItem[] = [];
  const conflicts: CurrentDestinationPlan['conflicts'] = [];
  for (const directory of ordered) {
    const target = targetById.get(directory.fileId);
    if (directory.parentId !== destinationId || !target || target.resType !== 2
      || target.parentId !== destinationId || target.fileName !== directory.fileName
      || target.fullParentIds !== directory.fullParentIds) {
      throw new Error(`所选目录「${directory.fileName}」已不在当前目录或元信息发生变化，请重新选择`);
    }
    const walk = walks.get(directory.fileId);
    if (!walk || walk.complete === false || !walk.directoryListings) throw new Error(`「${directory.fileName}」缺少完整递归证据`);
    const row = { directory, scannedFiles: walk.files.length, movableFiles: [] as GuangyaItem[], conflicts: [] as CurrentDestinationPlan['conflicts'] };
    byRoot.set(directory.fileId, row);
    for (const file of walk.files) {
      if (fileIds.has(file.fileId)) throw new Error('选中目录的扫描结果存在重叠文件，已停止');
      fileIds.add(file.fileId);
      const key = nameKey(file.fileName);
      const reason: 'target-name-exists' | 'duplicate-candidate-name' | undefined = targetNames.has(key) ? 'target-name-exists' : candidateNames.has(key) ? 'duplicate-candidate-name' : undefined;
      if (reason && conflictMode !== 'guangya-default') {
        const conflict = { item: file, reason };
        row.conflicts.push(conflict);
        conflicts.push(conflict);
      } else {
        row.movableFiles.push(file);
        movableFiles.push(file);
      }
      candidateNames.add(key);
    }
  }
  return { byRoot, movableFiles, conflicts };
}

function emptyResult(directory: GuangyaItem, scannedFiles: number): FlattenDirectoryResult {
  return {
    directory, scannedFiles, movedFiles: [], conflicts: [], trashedConflictFiles: [],
    trashedConflictDirectories: [], retainedTopDirectories: [], trashedTopDirectories: [],
    retainedSelectedDirectories: [], trashedSelectedDirectories: [], failures: [], canceled: false,
  };
}

export async function flattenSelectedIntoCurrent(
  api: GuangyaApiLike, directories: readonly GuangyaItem[], destinationId: string,
  options: {
    snapshots: ReadonlyMap<string, FlattenPreviewSnapshot>;
    targetSnapshot: FlattenTargetSnapshot;
    conflictMode: FlattenConflictMode;
    context: RequestContext;
    signal?: AbortSignal;
    onProgress?: (progress: ProgressInfo) => void;
    batchSize?: number;
  },
): Promise<FlattenDirectoryResult[]> {
  if (!api.listAllChildrenDetailed || !api.walkDescendantsStable) throw new Error('API 不支持安全复核与稳定判空，不能执行');
  options.signal?.throwIfAborted();
  const targetItems = usableTarget(options.targetSnapshot, destinationId);
  if (!targetItems) throw new Error('目标目录的预检查证据已过期或被修改，请重新预检查');
  const walks = new Map<string, WalkResult>();
  for (const directory of directories) {
    const walk = getUsableValidatedWalk(options.snapshots.get(directory.fileId), directory, options.conflictMode, options.context.mode as RequestSpeedMode);
    if (!walk) throw new Error(`「${directory.fileName}」的递归快照已过期或被修改，请重新预检查`);
    walks.set(directory.fileId, walk);
  }
  const plan = createCurrentDestinationPlan(directories, destinationId, walks, targetItems, options.conflictMode);
  const results = [...plan.byRoot.values()].map((row) => {
    const result = emptyResult(row.directory, row.scannedFiles);
    result.conflicts = row.conflicts;
    return result;
  });
  const resultByRoot = new Map(results.map((result) => [result.directory.fileId, result]));
  const ownerByFile = new Map<string, FlattenDirectoryResult>();
  for (const row of plan.byRoot.values()) {
    const result = resultByRoot.get(row.directory.fileId)!;
    for (const file of walks.get(row.directory.fileId)!.files) ownerByFile.set(file.fileId, result);
  }
  const retainAll = () => { for (const result of results) {
    if (!result.trashedSelectedDirectories?.length) result.retainedSelectedDirectories = [result.directory];
  } };
  const stopped = (summary: { canceled: boolean; outcomeUnknown?: boolean; unsubmitted?: GuangyaItem[] }) => {
    if (!(summary.canceled || summary.outcomeUnknown || summary.unsubmitted?.length || options.signal?.aborted)) return false;
    for (const result of results) { result.canceled = summary.canceled || Boolean(options.signal?.aborted); result.outcomeUnknown = summary.outcomeUnknown; }
    retainAll();
    return true;
  };
  const sourceGroups = groupByParentId(plan.movableFiles);
  const batches = sourceGroups.flatMap((group) => chunkItems(group, options.batchSize || 50));
  let namesIndependent = options.conflictMode !== 'guangya-default';
  const strictNames = new Set<string>();
  for (const entry of [...targetItems, ...plan.movableFiles]) {
    const key = independentPipelineNameKey(entry.fileName);
    if (!key || strictNames.has(key)) namesIndependent = false;
    else strictNames.add(key);
  }
  const moved = await runIndependentMutationPipeline(batches, {
    signal: options.signal, phase: 'move',
    window: namesIndependent ? () => requestScheduler.getAcceptedTaskWindow(options.context.mode) : 1,
    independenceKey: (batch) => batch[0]?.parentId || '',
    mutate: (batch) => api.moveItems(batch.map((file) => file.fileId), destinationId, { signal: options.signal, context: options.context }),
    waitTask: (taskId) => api.waitTask(taskId, { timeoutMs: 5 * 60_000, context: options.context }),
    onProgress: options.onProgress,
  });
  for (const file of moved.succeeded) ownerByFile.get(file.fileId)!.movedFiles.push(file);
  for (const failure of moved.failed) for (const result of new Set(failure.items.map((file) => ownerByFile.get(file.fileId)!))) {
    result.failures.push({ items: failure.items.filter((file) => ownerByFile.get(file.fileId) === result), error: failure.error });
  }
  if (stopped(moved)) return results;

  if (options.conflictMode === 'trash-conflicts' && plan.conflicts.length) {
    const trash = await runMutationBatches(plan.conflicts.map(({ item }) => item), {
      batchSize: options.batchSize || 50, signal: options.signal, phase: 'trash-conflicts',
      mutate: (batch) => api.trashItems(batch.map((file) => file.fileId), { signal: options.signal, context: options.context }),
      waitTask: (taskId) => api.waitTask(taskId, { context: options.context }), onProgress: options.onProgress,
    });
    for (const file of trash.succeeded) ownerByFile.get(file.fileId)!.trashedConflictFiles.push(file);
    for (const failure of trash.failed) for (const result of new Set(failure.items.map((file) => ownerByFile.get(file.fileId)!))) {
      result.failures.push({ items: failure.items.filter((file) => ownerByFile.get(file.fileId) === result), error: failure.error });
    }
    if (stopped(trash)) return results;
  }

  // A root can contain nested empty folders: only files anywhere in its verified tree block recycling it.
  for (const result of results) {
    const root = result.directory;
    if (options.signal?.aborted) { result.canceled = true; result.retainedSelectedDirectories = [root]; continue; }
    if (result.failures.length || (options.conflictMode === 'skip' && result.conflicts.length)) {
      result.retainedSelectedDirectories = [root];
      continue;
    }
    try {
      options.onProgress?.({ phase: 'verify', message: `双 Pass 验证「${root.fileName}」是否已搬空`, current: 0, total: 1 });
      const stable = await api.walkDescendantsStable(root.fileId, { signal: options.signal, context: options.context, onProgress: options.onProgress });
      if (stable.complete === false || stable.stable !== true || stable.files.length) {
        result.retainedSelectedDirectories = [root];
        if (stable.complete === false || stable.stable !== true) result.failures.push({ items: [root], error: stable.incompleteReason || '最终 tree pass 不稳定' });
        continue;
      }
      const parent = await api.listAllChildrenDetailed(destinationId, { signal: options.signal, context: options.context, purpose: 'verification' });
      const sameRoot = parent.complete && parent.snapshotStable === true && parent.items.some((entry) =>
        entry.fileId === root.fileId && entry.parentId === destinationId && entry.resType === 2
        && entry.fileName === root.fileName && entry.fullParentIds === root.fullParentIds);
      if (!sameRoot) {
        result.retainedSelectedDirectories = [root];
        result.failures.push({ items: [root], error: '回收前无法确认所选目录身份/目标目录稳定，已保留' });
        continue;
      }
      const removed = await runMutationBatches([root], {
        signal: options.signal, phase: 'trash-empty-folders',
        mutate: (batch) => api.trashItems(batch.map((entry) => entry.fileId), { signal: options.signal, context: options.context }),
        waitTask: (taskId) => api.waitTask(taskId, { context: options.context }), onProgress: options.onProgress,
      });
      result.trashedSelectedDirectories!.push(...removed.succeeded);
      result.failures.push(...removed.failed);
      if (removed.failed.length || removed.canceled || removed.outcomeUnknown || removed.unsubmitted?.length) {
        result.retainedSelectedDirectories = [root];
        result.canceled = removed.canceled;
        result.outcomeUnknown = removed.outcomeUnknown;
        if (removed.outcomeUnknown || removed.canceled || removed.unsubmitted?.length) {
          for (const remaining of results.slice(results.indexOf(result) + 1)) remaining.retainedSelectedDirectories = [remaining.directory];
          break;
        }
      }
    } catch (error) {
      result.retainedSelectedDirectories = [root];
      result.failures.push({ items: [root], error: error instanceof Error ? error.message : String(error) });
      if (options.signal?.aborted) { result.canceled = true; for (const later of results.slice(results.indexOf(result) + 1)) later.retainedSelectedDirectories = [later.directory]; break; }
    }
  }
  return results;
}
