import { describe, expect, it, vi } from 'vitest';
import { GuangyaApiError } from './guangyaApi';
import {
  buildCloudAddTree,
  collectCloudTreeFileIndexes,
  normalizeCloudLinkInput,
  normalizeResolvedCloudResource,
  resolveCloudLinks,
  resolveCloudTorrentResource,
  submitCloudTasks,
  type CloudAddApi,
  type CloudTaskRequest,
} from './cloudAdd';

function apiStub(overrides: Partial<CloudAddApi> = {}): CloudAddApi {
  return {
    resolveCloudLink: vi.fn(async (url) => ({ url, urlResInfo: { fileName: url } })),
    resolveCloudTorrent: vi.fn(async () => ({ btResInfo: { fileName: 'test', infoHash: 'hash' } })),
    createCloudTask: vi.fn(async () => 'task'),
    createCloudDirectory: vi.fn(async () => 'new-dir'),
    listCloudDirectories: vi.fn(async () => ({ total: 0, list: [] })),
    getCloudDirectory: vi.fn(async () => null),
    ...overrides,
  };
}

describe('cloud add resource preparation', () => {
  it('normalizes line-separated links and removes exact duplicates in input order', () => {
    expect(normalizeCloudLinkInput(' https://a.test/a\r\n\nmagnet:?x=1\nhttps://a.test/a '))
      .toEqual(['https://a.test/a', 'magnet:?x=1']);
  });

  it('normalizes regular and BT resolve responses', () => {
    expect(normalizeResolvedCloudResource('https://a.test/a', {
      resType: 3,
      url: 'https://cdn.test/a',
      urlResInfo: { fileName: 'a.bin', fileSize: 12 },
    })).toMatchObject({ kind: 'link', url: 'https://cdn.test/a', resType: 3, info: { fileName: 'a.bin' } });
    expect(normalizeResolvedCloudResource('magnet:?original', {
      btResInfo: { fileName: 'pack', infoHash: 'ABC' },
    })).toMatchObject({ kind: 'bt', url: 'magnet:?xt=urn:btih:ABC' });
    expect(() => normalizeResolvedCloudResource('bad', {})).toThrow('缺少资源信息');
  });

  it('retains successful link resolutions and reports failed links separately', async () => {
    const api = apiStub({
      resolveCloudLink: vi.fn(async (url) => {
        if (url === 'bad') throw new Error('invalid');
        return { url, urlResInfo: { fileName: `${url}.bin` } };
      }),
    });
    const summary = await resolveCloudLinks(api, 'good\nbad\ngood');
    expect(summary.resources.map((entry) => entry.sourceUrl)).toEqual(['good']);
    expect(summary.failures).toEqual([{ url: 'bad', error: 'invalid' }]);
  });

  it('builds a torrent tree and honors default excluded file indexes', async () => {
    const info = {
      infoHash: 'ABC',
      excludeIndices: [2],
      subfiles: [
        { fileName: 'folder', isDir: true, subfiles: [
          { fileName: 'a.mkv', fileIndex: 1, fileSize: 10 },
          { fileName: 'b.txt', fileIndex: 2, fileSize: 2 },
        ] },
        { fileName: 'c.jpg', fileIndex: 3, fileSize: 3 },
      ],
    };
    const tree = buildCloudAddTree(info);
    expect(tree.selectedFileIndexes).toEqual([1, 3]);
    expect(collectCloudTreeFileIndexes(tree.nodes)).toEqual([1, 2, 3]);

    const resource = await resolveCloudTorrentResource(apiStub({
      resolveCloudTorrent: vi.fn(async () => ({ btResInfo: info })),
    }), new File(['torrent'], 'test.torrent'));
    expect(resource).toMatchObject({ kind: 'bt', url: 'magnet:?xt=urn:btih:ABC' });
  });

  it('restores the protobuf-omitted first leaf fileIndex as zero', () => {
    const tree = buildCloudAddTree({
      excludeIndices: [1],
      subfiles: [
        { fileName: 'docs', isDir: true, subfiles: [{ fileName: 'readme.txt', fileIndex: 1 }] },
        { fileName: 'video.mkv', fileSize: 1 },
      ],
    });
    expect(tree.selectedFileIndexes).toEqual([0]);
    expect(collectCloudTreeFileIndexes(tree.nodes)).toEqual([0, 1]);
  });
});

describe('cloud task submission safety', () => {
  const requests: CloudTaskRequest[] = [
    { url: 'one', parentId: 'target' },
    { url: 'two', parentId: 'target' },
    { url: 'three', parentId: 'target' },
  ];

  it('continues after definite rejection and reports a partial success', async () => {
    const createCloudTask = vi.fn(async (request: CloudTaskRequest) => {
      if (request.url === 'two') throw new GuangyaApiError('rejected', 9, 200, { outcome: 'definite-rejection' });
      return `task-${request.url}`;
    });
    const summary = await submitCloudTasks(apiStub({ createCloudTask }), requests);
    expect(createCloudTask).toHaveBeenCalledTimes(3);
    expect(summary.status).toBe('partial');
    expect(summary.succeeded.map((entry) => entry.taskId)).toEqual(['task-one', 'task-three']);
    expect(summary.failed).toMatchObject([{ error: 'rejected', outcomeUnknown: false }]);
    expect(summary.unsubmitted).toEqual([]);
  });

  it('stops new submissions after an unknown outcome', async () => {
    const createCloudTask = vi.fn(async (request: CloudTaskRequest) => {
      if (request.url === 'two') throw new GuangyaApiError('unknown', undefined, 500, { outcome: 'outcome-unknown' });
      return `task-${request.url}`;
    });
    const summary = await submitCloudTasks(apiStub({ createCloudTask }), requests);
    expect(createCloudTask).toHaveBeenCalledTimes(2);
    expect(summary.status).toBe('partial');
    expect(summary.outcomeUnknown).toBe(true);
    expect(summary.unsubmitted).toEqual([requests[2]]);
  });

  it('does not submit anything when already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const createCloudTask = vi.fn(async () => 'task');
    const summary = await submitCloudTasks(apiStub({ createCloudTask }), requests, { signal: controller.signal });
    expect(createCloudTask).not.toHaveBeenCalled();
    expect(summary.status).toBe('canceled');
    expect(summary.unsubmitted).toEqual(requests);
  });
});
