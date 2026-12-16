import type { GuangyaItem } from '../types';
import type { GuangyaApiLike } from './guangyaApi';
import { resolveSelectedItems } from './pageAdapter';

/** Scope is replaced on every account, directory or selection change. Never cache completed reads. */
export function createEntryReads(api: Pick<GuangyaApiLike, 'listAllChildren'>) {
  const pending = new Map<string, Promise<GuangyaItem[]>>();
  function listAllChildren(id: string) {
    const existing = pending.get(id);
    if (existing) return existing;
    const request = api.listAllChildren(id).finally(() => pending.delete(id));
    pending.set(id, request);
    return request;
  }
  async function readSelection() {
    let siblings: GuangyaItem[] | undefined;
    const selected = await resolveSelectedItems({ listAllChildren: async id => {
      siblings = await listAllChildren(id);
      return siblings;
    } });
    return { selected, siblings };
  }
  let selection: ReturnType<typeof readSelection> | undefined;
  return {
    listAllChildren,
    readSelection: () => selection ??= readSelection().finally(() => { selection = undefined; }),
  };
}
