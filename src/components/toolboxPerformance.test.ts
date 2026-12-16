// Run with GYA_BENCH=1 npm test -- toolboxPerformance
import { flushPromises, mount } from '@vue/test-utils';
import { expect, it, vi } from 'vitest';
import BatchRenamePanel from './BatchRenamePanel.vue';
import { scanCleanup } from '../services/cleaner';
import { createFlattenPlan } from '../services/flattenSubfolders';
import { resolveCloudLinks, submitCloudTasks } from '../services/cloudAdd';
import type { GuangyaApiLike } from '../services/guangyaApi';
import type { CloudAddApi } from '../services/cloudAdd';
import type { GuangyaItem } from '../types';

vi.mock('../services/pageAdapter', () => ({ getCurrentDirectory: () => ({ id: 'root' }) }));

it.runIf(process.env.GYA_BENCH)('measures local planning, rendering and mock requests', async () => {
  for (const size of [100, 1000]) {
    const items = Array.from({ length: size }, (_, i) => ({ fileId: String(i), fileName: `文档-${i}.txt`, parentId: 'root', resType: 1, fileSize: 1, ext: 'txt' } as GuangyaItem));
    const listAllChildren = vi.fn(async () => items);
    const directories = Array.from({ length: 20 }, (_, i) => ({ fileId: `dir${i}`, fileName: `dir${i}`, parentId: i ? `dir${i - 1}` : 'root', resType: 2 } as GuangyaItem));
    const files = items.map(item => ({ ...item, parentId: 'dir19' }));
    const walk = { items: [...directories, ...files], directories, files };
    const api = { listAllChildren, walkDescendants: async () => walk } as unknown as GuangyaApiLike;
    const times: Record<string, number> = {};
    let last = performance.now();
    function mark(name: string) { const now = performance.now(); times[name] = +(now - last).toFixed(2); last = now; }
    const matches = await scanCleanup(api, 'root', [{ id: 'txt', enabled: true, kind: 'suffix', pattern: 'txt', matchMode: 'contains', caseSensitive: false }], { recursive: true });
    mark('clean');
    expect(matches).toHaveLength(size);
    createFlattenPlan({ fileId: 'root' } as GuangyaItem, walk);
    mark('flatten');
    const links = items.map(item => `https://example.test/${item.fileId}`);
    const cloud = { resolveCloudLink: async (url: string) => ({ url, resType: 0, urlResInfo: { fileName: 'item', fileSize: 12 } }), createCloudTask: async () => 'ok' } as unknown as CloudAddApi;
    const resolved = await resolveCloudLinks(cloud, links.join('\n'));
    mark('resolve');
    expect(resolved.resources).toHaveLength(size);
    await submitCloudTasks(cloud, links.map(url => ({ url, parentId: 'root' })));
    mark('submit');
    const wrapper = mount(BatchRenamePanel, { props: { api, directory: { id: 'root', name: 'root', path: [] }, items: await listAllChildren(), currentDirectoryMode: true }, attachTo: document.body });
    await flushPromises();
    mark('open');
    const search = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="查找内容"]')!;
    search.value = '文档';
    search.dispatchEvent(new Event('input'));
    await flushPromises();
    mark('input');
    process.stdout.write(`baseline ${size} ${JSON.stringify(times)} reads ${listAllChildren.mock.calls.length} rows ${document.querySelectorAll('.gya-preview-card tbody tr').length}\n`);
    wrapper.unmount();
  }
}, 30000);
