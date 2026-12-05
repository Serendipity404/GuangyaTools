import { GM_deleteValue, GM_getValue, GM_setValue } from '$';
import type { AuthContext } from './authCapture';

export const CLOUD_ADD_PREFERENCES_KEY = 'guangya-tools.cloud-add-preferences';
export const CLOUD_ADD_PREFERENCES_VERSION = 1;
export const CLOUD_ADD_RECENT_LIMIT = 5;

export interface CloudAddPathSegment {
  id: string;
  name: string;
}

export interface CloudAddFolder {
  id: string;
  name: string;
  path: CloudAddPathSegment[];
  usedAt: number;
}

export interface CloudAddAccountPreferences {
  preferCurrentFolder: boolean;
  recentFolders: CloudAddFolder[];
}

interface CloudAddPreferencesStore {
  version: 1;
  accounts: Record<string, CloudAddAccountPreferences>;
}

export interface CloudAddPreferencesUpdate {
  preferences: CloudAddAccountPreferences;
  persisted: boolean;
}

function clonePreferences(value: CloudAddAccountPreferences): CloudAddAccountPreferences {
  return {
    preferCurrentFolder: value.preferCurrentFolder,
    recentFolders: value.recentFolders.map((folder) => ({
      ...folder,
      path: folder.path.map((segment) => ({ ...segment })),
    })),
  };
}

function emptyPreferences(): CloudAddAccountPreferences {
  return { preferCurrentFolder: false, recentFolders: [] };
}

function validAccountId(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= 200
    && /^[A-Za-z0-9_-]+$/.test(value)
    && !['__proto__', 'prototype', 'constructor'].includes(value);
}

function validText(value: unknown, maxLength: number, allowEmpty = false): value is string {
  return typeof value === 'string' && value.length <= maxLength && (allowEmpty || value.trim().length > 0);
}

function parsePath(value: unknown): CloudAddPathSegment[] | null {
  if (!Array.isArray(value) || value.length > 64) return null;
  const result: CloudAddPathSegment[] = [];
  for (const segment of value) {
    if (!segment || typeof segment !== 'object' || Array.isArray(segment)) return null;
    const record = segment as Record<string, unknown>;
    if (!validText(record.id, 200, true) || !validText(record.name, 512)) return null;
    result.push({ id: record.id, name: record.name.trim() });
  }
  return result;
}

function parseFolder(value: unknown): CloudAddFolder | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const path = parsePath(record.path);
  if (!validText(record.id, 200, true) || !validText(record.name, 512) || !path) return null;
  const usedAt = Number(record.usedAt);
  if (!Number.isFinite(usedAt) || usedAt < 0) return null;
  return { id: record.id, name: record.name.trim(), path, usedAt };
}

function parseAccount(value: unknown): CloudAddAccountPreferences | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.preferCurrentFolder !== 'boolean' || !Array.isArray(record.recentFolders)) return null;
  const folders: CloudAddFolder[] = [];
  const seen = new Set<string>();
  for (const value of record.recentFolders) {
    const folder = parseFolder(value);
    if (!folder) return null;
    if (seen.has(folder.id)) continue;
    seen.add(folder.id);
    folders.push(folder);
    if (folders.length >= CLOUD_ADD_RECENT_LIMIT) break;
  }
  folders.sort((left, right) => right.usedAt - left.usedAt);
  return { preferCurrentFolder: record.preferCurrentFolder, recentFolders: folders };
}

export function parseCloudAddPreferencesStore(value: unknown): CloudAddPreferencesStore | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.version !== CLOUD_ADD_PREFERENCES_VERSION || !record.accounts || typeof record.accounts !== 'object' || Array.isArray(record.accounts)) {
    return null;
  }
  const accounts: Record<string, CloudAddAccountPreferences> = {};
  for (const [accountId, raw] of Object.entries(record.accounts as Record<string, unknown>)) {
    if (!validAccountId(accountId)) return null;
    const account = parseAccount(raw);
    if (!account) return null;
    accounts[accountId] = account;
  }
  return { version: CLOUD_ADD_PREFERENCES_VERSION, accounts };
}

function emptyStore(): CloudAddPreferencesStore {
  return { version: CLOUD_ADD_PREFERENCES_VERSION, accounts: {} };
}

function loadStore(): CloudAddPreferencesStore {
  try {
    const raw = GM_getValue<unknown>(CLOUD_ADD_PREFERENCES_KEY, undefined);
    if (raw === undefined) return emptyStore();
    const parsed = parseCloudAddPreferencesStore(raw);
    if (parsed) return parsed;
    GM_deleteValue(CLOUD_ADD_PREFERENCES_KEY);
  } catch {
    // Storage failure must not expose another account's data or block the feature.
  }
  return emptyStore();
}

function requireAccountId(accountId: string): void {
  if (!validAccountId(accountId)) throw new Error('无法识别当前光鸭网盘账号，请刷新或重新登录');
}

function saveAccount(
  accountId: string,
  update: (current: CloudAddAccountPreferences) => CloudAddAccountPreferences,
): CloudAddPreferencesUpdate {
  requireAccountId(accountId);
  const store = loadStore();
  const current = clonePreferences(Object.hasOwn(store.accounts, accountId) ? store.accounts[accountId] : emptyPreferences());
  const next = update(current);
  const persistedStore: CloudAddPreferencesStore = {
    version: CLOUD_ADD_PREFERENCES_VERSION,
    accounts: { ...store.accounts, [accountId]: clonePreferences(next) },
  };
  let persisted = true;
  try {
    GM_setValue(CLOUD_ADD_PREFERENCES_KEY, persistedStore);
  } catch {
    persisted = false;
  }
  return { preferences: clonePreferences(next), persisted };
}

export function extractCloudAddAccountId(context: Pick<AuthContext, 'authorization'> | null | undefined): string | null {
  const authorization = context?.authorization?.trim();
  if (!authorization) return null;
  const token = authorization.includes(' ') ? authorization.split(/\s+/).at(-1) || '' : authorization;
  const parts = token.split('.');
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, '=');
    const payload = JSON.parse(atob(padded)) as Record<string, unknown>;
    return validAccountId(payload.sub) ? payload.sub : null;
  } catch {
    return null;
  }
}

export function loadCloudAddPreferences(accountId: string): CloudAddAccountPreferences {
  requireAccountId(accountId);
  const accounts = loadStore().accounts;
  return Object.hasOwn(accounts, accountId) ? clonePreferences(accounts[accountId]) : emptyPreferences();
}

export function setCloudAddPreferCurrentFolder(accountId: string, enabled: boolean): CloudAddPreferencesUpdate {
  return saveAccount(accountId, (current) => ({ ...current, preferCurrentFolder: enabled }));
}

export function recordRecentCloudAddFolder(
  accountId: string,
  folder: Omit<CloudAddFolder, 'usedAt'> & { usedAt?: number },
  now = Date.now(),
): CloudAddPreferencesUpdate {
  const parsed = parseFolder({ ...folder, usedAt: folder.usedAt ?? now });
  if (!parsed) throw new Error('目标文件夹信息无效');
  return saveAccount(accountId, (current) => ({
    ...current,
    recentFolders: [parsed, ...current.recentFolders.filter((entry) => entry.id !== parsed.id)]
      .sort((left, right) => right.usedAt - left.usedAt)
      .slice(0, CLOUD_ADD_RECENT_LIMIT),
  }));
}

export function removeRecentCloudAddFolder(accountId: string, folderId: string): CloudAddPreferencesUpdate {
  if (!validText(folderId, 200, true)) throw new Error('目标文件夹 ID 无效');
  return saveAccount(accountId, (current) => ({
    ...current,
    recentFolders: current.recentFolders.filter((folder) => folder.id !== folderId),
  }));
}
