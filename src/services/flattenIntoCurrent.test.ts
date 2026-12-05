import { describe, expect, it } from 'vitest';
import { FileType, type GuangyaItem } from '../types';
import type { GuangyaApiLike, ListingResult, WalkResult } from './guangyaApi';
import { GuangyaApiError } from './guangyaApi';
import { createOperationRequestContext } from './requestContext';
import { createFlattenPreviewSnapshot, verifyFlattenPreviewSnapshot, type FlattenConflictMode } from './flattenSubfolders';
import {
  createCurrentDestinationPlan, createFlattenTargetSnapshot, flattenSelectedIntoCurrent, verifyFlattenTargetSnapshot,
} from './flattenIntoCurrent';

function item(id: string, name: string, parentId: string, resType: 1 | 2): GuangyaItem {
  return {
    fileId: id, fileName: name, parentId, parentName: '', fileSize: resType === 1 ? 1 : 0,
    depth: 1, dirType: 0, resType, fileType: resType === 1 ? FileType.VIDEO : FileType.UNKNOWN,
    ext: resType === 1 ? 'mp4' : '', fullParentIds: parentId, ctime: 0, utime: 0,
  };
}

function makeWalk(rootId: string, entries: GuangyaItem[], stable = false): WalkResult {
  const collected: GuangyaItem[] = [];
  const listings = new Map<string, { parentId: string; observedTotal: number; orderedChildIds: string[]; complete: boolean }>();
  const visit = (id: string): void => {
    const children = entries.filter((entry) => entry.parentId === id);
    listings.set(id, { parentId: id, observedTotal: children.length, orderedChildIds: children.map((entry) => entry.fileId), complete: true });
    for (const entry of children) { collected.push({ ...entry }); if (entry.resType === 2) visit(entry.fileId); }
  };
  visit(rootId);
  return {
    items: collected, directories: collected.filter((entry) => entry.resType === 2),
    files: collected.filter((entry) => entry.resType === 1),
    itemById: new Map(collected.map((entry) => [entry.fileId, entry])),
    directoryListings: listings, complete: true, stable,
  };
}

function fakeApi(initial: GuangyaItem[]) {
  const entries = initial.map((entry) => ({ ...entry }));
  const moves: Array<{ ids: string[]; destination: string }> = [];
  const trashes: string[][] = [];
  const api: GuangyaApiLike = {
    listAllChildren: async (id) => entries.filter((entry) => entry.parentId === id).map((entry) => ({ ...entry })),
    listAllChildrenDetailed: async (id, options): Promise<ListingResult> => {
      const children = entries.filter((entry) => entry.parentId === id).map((entry) => ({ ...entry }));
      return { items: children, observedTotal: children.length, complete: true, snapshotStable: options?.purpose === 'verification' };
    },
    walkDescendants: async (id) => makeWalk(id, entries),
    walkDescendantsStable: async (id) => makeWalk(id, entries, true),
    renameItem: async () => undefined,
    moveItems: async (ids, destination) => {
      moves.push({ ids, destination });
      for (const id of ids) {
        const entry = entries.find((value) => value.fileId === id)!;
        entry.parentId = destination;
        entry.fullParentIds = destination;
      }
      return 'move-task';
    },
    trashItems: async (ids) => {
      trashes.push(ids);
      for (const id of ids) entries.splice(entries.findIndex((entry) => entry.fileId === id), 1);
      return 'trash-task';
    },
    waitTask: async () => undefined,
  };
  return { api, entries, moves, trashes };
}

async function run(
  api: GuangyaApiLike, roots: GuangyaItem[], destinationId: string, mode: FlattenConflictMode = 'skip', signal?: AbortSignal,
) {
  const context = createOperationRequestContext('conservative', { signal });
  const listing = await api.listAllChildrenDetailed!(destinationId, { purpose: 'consistency' });
  const targetPreview = createFlattenTargetSnapshot(destinationId, listing);
  const snapshots = new Map();
  for (const root of roots) {
    const preview = createFlattenPreviewSnapshot(root, await api.walkDescendants(root.fileId), mode, 'conservative');
    const checked = await verifyFlattenPreviewSnapshot(api, root, preview, { conflictMode: mode, speedMode: 'conservative' });
    if (!checked.unchanged) throw new Error('test root changed unexpectedly');
    snapshots.set(root.fileId, checked.snapshot);
  }
  const target = await verifyFlattenTargetSnapshot(api, targetPreview, {});
  if (!target.unchanged) throw new Error('test target changed unexpectedly');
  return flattenSelectedIntoCurrent(api, roots, destinationId, {
    snapshots, targetSnapshot: target.snapshot, context, conflictMode: mode, signal,
  });
}

describe('selected folders → current directory', () => {
  it('moves all five direct videos, only recycles their verified empty roots, and preserves unselected siblings', async () => {
    const roots = Array.from({ length: 5 }, (_, n) => item(`r${n}`, `Folder${n}`, 'origin', 2));
    const videos = roots.map((root, n) => item(`v${n}`, `video${n}.mp4`, root.fileId, 1));
    const untouched = item('other', 'Unselected', 'origin', 2);
    const state = fakeApi([...roots, ...videos, untouched, item('keep', 'keep.mp4', untouched.fileId, 1)]);
    const results = await run(state.api, roots, 'origin');
    expect(results.map((result) => result.movedFiles.length)).toEqual([1, 1, 1, 1, 1]);
    expect(state.moves.flatMap((move) => move.ids)).toEqual(videos.map((video) => video.fileId));
    expect(state.moves.every((move) => move.destination === 'origin' && move.ids.length <= 50)).toBe(true);
    expect(state.trashes.flat()).toEqual(roots.map((root) => root.fileId));
    expect(state.entries.some((entry) => entry.fileId === untouched.fileId && entry.parentId === 'origin')).toBe(true);
    expect(state.entries.find((entry) => entry.fileId === 'keep')?.parentId).toBe('other');
    expect(results.every((result) => result.trashedSelectedDirectories?.length === 1)).toBe(true);
  });

  it('includes both direct and nested files, and works in home (empty destination ID)', async () => {
    const root = item('root', 'Selected', '', 2);
    const nested = item('nested', 'Sub', 'root', 2);
    const state = fakeApi([root, nested, item('a', 'direct.mp4', 'root', 1), item('b', 'deep.mp4', 'nested', 1)]);
    const results = await run(state.api, [root], '');
    expect(state.moves.map((move) => move.ids[0]).sort()).toEqual(['a', 'b']);
    expect(state.moves.every((move) => move.destination === '')).toBe(true);
    expect(state.trashes).toEqual([['root']]);
    expect(results[0].movedFiles).toHaveLength(2);
  });

  it('treats destination files AND directories and other source candidates as one namespace', async () => {
    const a = item('a', 'A', 'origin', 2);
    const b = item('b', 'B', 'origin', 2);
    const existing = item('existing', 'same.mp4', 'origin', 1);
    const targetFolder = item('targetFolder', 'dir.mp4', 'origin', 2);
    const files = [item('f1', 'SAME.MP4', 'a', 1), item('f2', 'dir.mp4', 'a', 1),
      item('f3', 'dup.mp4', 'a', 1), item('f4', 'DUP.MP4', 'b', 1)];
    const walks = new Map([['a', makeWalk('a', files)], ['b', makeWalk('b', files)]]);
    const plan = createCurrentDestinationPlan([a, b], 'origin', walks, [a, b, existing, targetFolder], 'skip');
    expect(plan.movableFiles.map((file) => file.fileId)).toEqual(['f3']);
    expect(plan.conflicts.map(({ item: file, reason }) => [file.fileId, reason])).toEqual([
      ['f1', 'target-name-exists'], ['f2', 'target-name-exists'], ['f4', 'duplicate-candidate-name'],
    ]);
    expect(createCurrentDestinationPlan([a, b], 'origin', walks, [a, b, existing, targetFolder], 'guangya-default').movableFiles).toHaveLength(4);
  });

  it('skips conflicting source files and retains their root while processing a different root', async () => {
    const a = item('a', 'A', 'origin', 2), b = item('b', 'B', 'origin', 2);
    const state = fakeApi([a, b, item('existing', 'duplicate.mp4', 'origin', 1),
      item('f1', 'duplicate.mp4', 'a', 1), item('f2', 'unique.mp4', 'b', 1)]);
    const results = await run(state.api, [a, b], 'origin');
    expect(results[0].conflicts).toHaveLength(1);
    expect(results[0].retainedSelectedDirectories).toEqual([a]);
    expect(results[1].trashedSelectedDirectories).toEqual([b]);
    expect(state.trashes).toEqual([['b']]);
  });

  it.each(['guangya-default', 'trash-conflicts'] as const)('honors explicitly selected %s conflict handling', async (mode) => {
    const root = item('root', 'Selected', 'origin', 2);
    const existing = item('existing', 'same.mp4', 'origin', 1);
    const conflict = item('conflict', 'SAME.mp4', 'root', 1);
    const state = fakeApi([root, existing, conflict]);
    const result = (await run(state.api, [root], 'origin', mode))[0];
    expect(state.entries.find((entry) => entry.fileId === 'existing')?.parentId).toBe('origin');
    expect(state.trashes.flat()).toContain('root');
    if (mode === 'guangya-default') {
      expect(state.moves[0].ids).toEqual(['conflict']);
      expect(state.trashes).toEqual([['root']]);
    } else {
      expect(state.moves).toEqual([]);
      expect(result.trashedConflictFiles).toEqual([conflict]);
      expect(state.trashes).toEqual([['conflict'], ['root']]);
    }
  });

  it('retains source roots on definite move failure or unknown outcome without recycling them', async () => {
    const root = item('root', 'Selected', 'origin', 2);
    for (const unknown of [false, true]) {
      const state = fakeApi([root, item('f', 'file.mp4', 'root', 1)]);
      state.api.moveItems = async () => { throw unknown
        ? new GuangyaApiError('unknown', undefined, undefined, { outcome: 'outcome-unknown' })
        : new Error('rejected'); };
      const result = (await run(state.api, [root], 'origin'))[0];
      expect(result.failures).toHaveLength(1);
      expect(result.retainedSelectedDirectories).toEqual([root]);
      expect(Boolean(result.outcomeUnknown)).toBe(unknown);
      expect(state.trashes).toEqual([]);
    }
  });

  it('rejects target or source preview drift before making any writes', async () => {
    const root = item('root', 'Selected', 'origin', 2);
    const state = fakeApi([root, item('f', 'file.mp4', 'root', 1)]);
    const preview = createFlattenTargetSnapshot('origin', await state.api.listAllChildrenDetailed!('origin'));
    state.entries.push(item('extra', 'new.mp4', 'origin', 1));
    expect((await verifyFlattenTargetSnapshot(state.api, preview, {})).unchanged).toBe(false);
    const original = createFlattenPreviewSnapshot(root, await state.api.walkDescendants('root'), 'skip', 'auto');
    state.entries.find((entry) => entry.fileId === 'f')!.fileName = 'changed.mp4';
    expect((await verifyFlattenPreviewSnapshot(state.api, root, original, {})).unchanged).toBe(false);
    expect(state.moves).toEqual([]);
    expect(state.trashes).toEqual([]);
  });

  it('splits more than 50 videos from the same source into safe mutation batches', async () => {
    const root = item('root', 'Root', 'origin', 2);
    const files = Array.from({ length: 51 }, (_, index) => item(`f${index}`, `video${index}.mp4`, 'root', 1));
    const state = fakeApi([root, ...files]);
    const result = (await run(state.api, [root], 'origin'))[0];
    expect(state.moves.map((move) => move.ids.length)).toEqual([50, 1]);
    expect(result.movedFiles).toHaveLength(51);
    expect(state.trashes).toEqual([['root']]);
  });

  it('stops new submissions on cancellation, drains accepted work, and retains every root', async () => {
    const a = item('a', 'A', 'origin', 2), b = item('b', 'B', 'origin', 2);
    const state = fakeApi([a, b, item('x', 'one.mp4', 'a', 1), item('y', 'two.mp4', 'b', 1)]);
    const controller = new AbortController();
    const mutate = state.api.moveItems.bind(state.api);
    state.api.moveItems = async (...args) => { const task = await mutate(...args); controller.abort(); return task; };
    const results = await run(state.api, [a, b], 'origin', 'skip', controller.signal);
    expect(state.moves).toHaveLength(1);
    expect(state.trashes).toEqual([]);
    expect(results.every((result) => result.retainedSelectedDirectories?.length === 1)).toBe(true);
  });

  it('never recycles a root when final double-pass verification is unstable', async () => {
    const root = item('root', 'Root', 'origin', 2);
    const state = fakeApi([root, item('f', 'video.mp4', 'root', 1)]);
    state.api.walkDescendantsStable = async () => ({ ...makeWalk('root', state.entries), stable: false });
    const result = (await run(state.api, [root], 'origin'))[0];
    expect(state.moves).toHaveLength(1);
    expect(state.trashes).toEqual([]);
    expect(result.retainedSelectedDirectories).toEqual([root]);
    expect(result.failures[0].error).toContain('不稳定');
  });

  it('rejects target snapshot tampering even after attestation', async () => {
    const root = item('root', 'Root', 'origin', 2);
    const state = fakeApi([root]);
    const created = createFlattenTargetSnapshot('origin', await state.api.listAllChildrenDetailed!('origin'));
    const target = (await verifyFlattenTargetSnapshot(state.api, created, {})).snapshot;
    target.items[0].fileName = 'forged';
    await expect(flattenSelectedIntoCurrent(state.api, [root], 'origin', {
      snapshots: new Map(), targetSnapshot: target, context: createOperationRequestContext('auto'), conflictMode: 'skip',
    })).rejects.toThrow('目标目录的预检查证据');
    expect(state.trashes).toEqual([]);
  });

  it('refuses unvalidated target snapshots and incomplete target listings', async () => {
    expect(() => createFlattenTargetSnapshot('origin', { items: [], observedTotal: 1, complete: true })).toThrow('不完整');
    const root = item('root', 'Root', 'origin', 2);
    const state = fakeApi([root]);
    const context = createOperationRequestContext('auto');
    await expect(flattenSelectedIntoCurrent(state.api, [root], 'origin', {
      snapshots: new Map(), targetSnapshot: createFlattenTargetSnapshot('origin', await state.api.listAllChildrenDetailed!('origin')),
      conflictMode: 'skip', context,
    })).rejects.toThrow('证据');
    expect(state.trashes).toEqual([]);
  });
});
