import { expect, it, vi } from 'vitest';
import { createEntryReads } from './entryReads';

vi.mock('./pageAdapter', () => ({
  resolveSelectedItems: (api: { listAllChildren: (id: string) => Promise<unknown[]> }) => api.listAllChildren('root'),
}));

it('shares only pending entry reads within one selection generation', async () => {
  const api = { listAllChildren: vi.fn(async () => []) };
  const first = createEntryReads(api);
  const selection = first.readSelection();
  expect(first.readSelection()).toBe(selection);
  const list = first.listAllChildren('root');
  expect(api.listAllChildren).toHaveBeenCalledOnce();
  const second = createEntryReads(api);
  await second.readSelection();
  expect((await selection).siblings).toBe(await list);
  await first.readSelection();
  expect(api.listAllChildren).toHaveBeenCalledTimes(3);
});
