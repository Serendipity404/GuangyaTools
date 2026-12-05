import type { GuangyaItem, ListData, ProgressInfo } from '../types';
import { GuangyaApiError, type ApiOperationOptions } from './guangyaApi';

export interface CloudAddSubfile {
  fileName?: string;
  fileSize?: number;
  fileIndex?: number;
  isDir?: boolean;
  subfiles?: CloudAddSubfile[];
}

export interface CloudAddResourceInfo {
  fileName?: string;
  fileSize?: number;
  subfilesNum?: number;
  subfiles?: CloudAddSubfile[];
  excludeIndices?: number[];
  infoHash?: string;
}

export interface CloudResolveData {
  url?: string;
  resType?: number;
  btResInfo?: CloudAddResourceInfo;
  urlResInfo?: CloudAddResourceInfo;
  emuleResInfo?: CloudAddResourceInfo;
}

export interface CloudTorrentResolveData {
  btResInfo?: CloudAddResourceInfo;
}

export interface CloudTaskRequest {
  url: string;
  parentId: string;
  newName?: string;
  fileIndexes?: number[];
}

export interface CloudAddApi {
  resolveCloudLink(url: string, options?: ApiOperationOptions): Promise<CloudResolveData>;
  resolveCloudTorrent(file: File, options?: ApiOperationOptions): Promise<CloudTorrentResolveData>;
  createCloudTask(request: CloudTaskRequest, options?: ApiOperationOptions): Promise<string>;
  createCloudDirectory(parentId: string, dirName: string, options?: ApiOperationOptions): Promise<string>;
  listCloudDirectories(parentId: string, page?: number, pageSize?: number, options?: ApiOperationOptions): Promise<ListData>;
  getCloudDirectory(fileId: string, options?: ApiOperationOptions): Promise<GuangyaItem | null>;
}

export interface ResolvedCloudResource {
  sourceUrl: string;
  url: string;
  resType: number;
  kind: 'link' | 'bt';
  info: CloudAddResourceInfo;
}

export interface CloudResolveFailure {
  url: string;
  error: string;
}

export interface CloudResolveSummary {
  resources: ResolvedCloudResource[];
  failures: CloudResolveFailure[];
}

export interface CloudAddTreeNode {
  key: string;
  name: string;
  fileSize: number;
  isDirectory: boolean;
  fileIndex?: number;
  children: CloudAddTreeNode[];
}

export interface CloudAddTree {
  nodes: CloudAddTreeNode[];
  selectedFileIndexes: number[];
}

export interface CloudTaskSuccess {
  request: CloudTaskRequest;
  taskId: string;
}

export interface CloudTaskFailure {
  request: CloudTaskRequest;
  error: string;
  outcomeUnknown: boolean;
}

export interface CloudTaskSubmitSummary {
  status: 'success' | 'partial' | 'failed' | 'unknown' | 'canceled';
  succeeded: CloudTaskSuccess[];
  failed: CloudTaskFailure[];
  unsubmitted: CloudTaskRequest[];
  outcomeUnknown: boolean;
  canceled: boolean;
}

export function normalizeCloudLinkInput(input: string): string[] {
  const seen = new Set<string>();
  const urls: string[] = [];
  for (const line of input.split(/\r?\n/)) {
    const url = line.trim();
    if (!url || seen.has(url)) continue;
    seen.add(url);
    urls.push(url);
  }
  return urls;
}

function readableError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function normalizeResourceInfo(value: unknown): CloudAddResourceInfo | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as CloudAddResourceInfo;
}

export function normalizeResolvedCloudResource(sourceUrl: string, data: CloudResolveData): ResolvedCloudResource {
  const btInfo = normalizeResourceInfo(data.btResInfo);
  const info = btInfo || normalizeResourceInfo(data.urlResInfo) || normalizeResourceInfo(data.emuleResInfo);
  if (!info) throw new GuangyaApiError('资源解析响应缺少资源信息');
  const infoHash = typeof info.infoHash === 'string' ? info.infoHash.trim() : '';
  const resolvedUrl = typeof data.url === 'string' && data.url.trim()
    ? data.url.trim()
    : btInfo && infoHash
      ? `magnet:?xt=urn:btih:${infoHash}`
      : sourceUrl;
  if (!resolvedUrl) throw new GuangyaApiError('资源解析响应缺少下载链接');
  return {
    sourceUrl,
    url: resolvedUrl,
    resType: Number.isFinite(Number(data.resType)) ? Number(data.resType) : 0,
    kind: btInfo ? 'bt' : 'link',
    info,
  };
}

export async function resolveCloudLinks(
  api: CloudAddApi,
  input: string,
  options: ApiOperationOptions & { onProgress?: (progress: ProgressInfo) => void } = {},
): Promise<CloudResolveSummary> {
  const urls = normalizeCloudLinkInput(input);
  if (urls.length === 0) return { resources: [], failures: [] };
  let completed = 0;
  const settled = await Promise.allSettled(urls.map(async (url) => {
    const data = await api.resolveCloudLink(url, options);
    return normalizeResolvedCloudResource(url, data);
  }).map(async (promise) => {
    try {
      return await promise;
    } finally {
      completed += 1;
      options.onProgress?.({
        phase: 'cloud-resolve',
        message: `正在解析资源 ${completed}/${urls.length}`,
        current: completed,
        total: urls.length,
      });
    }
  }));
  const resources: ResolvedCloudResource[] = [];
  const failures: CloudResolveFailure[] = [];
  settled.forEach((result, index) => {
    if (result.status === 'fulfilled') resources.push(result.value);
    else failures.push({ url: urls[index], error: readableError(result.reason) });
  });
  return { resources, failures };
}

export async function resolveCloudTorrentResource(
  api: CloudAddApi,
  file: File,
  options: ApiOperationOptions = {},
): Promise<ResolvedCloudResource> {
  const data = await api.resolveCloudTorrent(file, options);
  const info = normalizeResourceInfo(data.btResInfo);
  if (!info) throw new GuangyaApiError('种子解析响应缺少资源信息');
  const infoHash = typeof info.infoHash === 'string' ? info.infoHash.trim() : '';
  if (!infoHash) throw new GuangyaApiError('种子解析响应缺少 infoHash');
  return {
    sourceUrl: file.name,
    url: `magnet:?xt=urn:btih:${infoHash}`,
    resType: 2,
    kind: 'bt',
    info,
  };
}

function buildTreeNodes(
  subfiles: readonly CloudAddSubfile[],
  excluded: ReadonlySet<number>,
  selected: Set<number>,
  prefix = 'root',
): CloudAddTreeNode[] {
  return subfiles.map((subfile, index) => {
    const children = Array.isArray(subfile.subfiles)
      ? buildTreeNodes(subfile.subfiles, excluded, selected, `${prefix}.${index}`)
      : [];
    const isDirectory = Boolean(subfile.isDir) || children.length > 0;
    // The live protobuf JSON omits the first leaf's default fileIndex=0.
    const fileIndex = isDirectory
      ? undefined
      : Number.isInteger(subfile.fileIndex) && Number(subfile.fileIndex) >= 0
        ? Number(subfile.fileIndex)
        : 0;
    if (fileIndex !== undefined && !excluded.has(fileIndex)) selected.add(fileIndex);
    return {
      key: fileIndex === undefined ? `${prefix}.${index}` : `file-${fileIndex}`,
      name: String(subfile.fileName || '未命名'),
      fileSize: Number.isFinite(Number(subfile.fileSize)) ? Math.max(0, Number(subfile.fileSize)) : 0,
      isDirectory,
      fileIndex: isDirectory ? undefined : fileIndex,
      children,
    };
  });
}

export function buildCloudAddTree(info: CloudAddResourceInfo): CloudAddTree {
  const excluded = new Set((info.excludeIndices || []).filter((value) => Number.isInteger(value) && value >= 0));
  const selected = new Set<number>();
  const nodes = buildTreeNodes(Array.isArray(info.subfiles) ? info.subfiles : [], excluded, selected);
  return { nodes, selectedFileIndexes: [...selected].sort((left, right) => left - right) };
}

export function collectCloudTreeFileIndexes(nodes: readonly CloudAddTreeNode[]): number[] {
  const result = new Set<number>();
  const visit = (entries: readonly CloudAddTreeNode[]) => {
    for (const entry of entries) {
      if (!entry.isDirectory && entry.fileIndex !== undefined) result.add(entry.fileIndex);
      visit(entry.children);
    }
  };
  visit(nodes);
  return [...result].sort((left, right) => left - right);
}

function isAbort(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  return error instanceof DOMException && error.name === 'AbortError';
}

function mustStopAfter(error: unknown, signal?: AbortSignal): { stop: boolean; unknown: boolean; canceled: boolean } {
  if (isAbort(error, signal)) return { stop: true, unknown: false, canceled: true };
  if (error instanceof GuangyaApiError) {
    const unknown = error.outcome === 'outcome-unknown' || error.outcome === 'task-unknown';
    return { stop: unknown || error.rateLimited, unknown, canceled: false };
  }
  return { stop: true, unknown: true, canceled: false };
}

export async function submitCloudTasks(
  api: CloudAddApi,
  requests: readonly CloudTaskRequest[],
  options: ApiOperationOptions & { onProgress?: (progress: ProgressInfo) => void } = {},
): Promise<CloudTaskSubmitSummary> {
  const succeeded: CloudTaskSuccess[] = [];
  const failed: CloudTaskFailure[] = [];
  let stoppedAt = requests.length;
  let outcomeUnknown = false;
  let canceled = false;

  for (let index = 0; index < requests.length; index += 1) {
    if (options.signal?.aborted) {
      stoppedAt = index;
      canceled = true;
      break;
    }
    const request = requests[index];
    options.onProgress?.({
      phase: 'cloud-submit',
      message: `正在创建云添加任务 ${index + 1}/${requests.length}`,
      current: index,
      total: requests.length,
    });
    try {
      const taskId = await api.createCloudTask(request, options);
      succeeded.push({ request, taskId });
    } catch (error) {
      const classification = mustStopAfter(error, options.signal);
      failed.push({ request, error: readableError(error), outcomeUnknown: classification.unknown });
      outcomeUnknown ||= classification.unknown;
      canceled ||= classification.canceled;
      if (classification.stop) {
        stoppedAt = index + 1;
        break;
      }
    }
    options.onProgress?.({
      phase: 'cloud-submit',
      message: `已处理云添加任务 ${index + 1}/${requests.length}`,
      current: index + 1,
      total: requests.length,
    });
  }

  const unsubmitted = stoppedAt < requests.length ? requests.slice(stoppedAt) : [];
  const status: CloudTaskSubmitSummary['status'] = succeeded.length > 0 && (failed.length > 0 || unsubmitted.length > 0 || canceled)
    ? 'partial'
    : succeeded.length === requests.length && requests.length > 0
      ? 'success'
      : canceled
        ? 'canceled'
        : outcomeUnknown
          ? 'unknown'
          : 'failed';
  return { status, succeeded, failed, unsubmitted, outcomeUnknown, canceled };
}
