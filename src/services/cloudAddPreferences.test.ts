import { beforeEach, describe, expect, it } from 'vitest';
import { __resetMonkeyStorage, GM_getValue, GM_setValue } from '../test/monkeyStub';
import {
  CLOUD_ADD_PREFERENCES_KEY,
  extractCloudAddAccountId,
  loadCloudAddPreferences,
  recordRecentCloudAddFolder,
  removeRecentCloudAddFolder,
  setCloudAddPreferCurrentFolder,
} from './cloudAddPreferences';

function jwt(sub: string): string {
  const encode = (value: unknown) => btoa(JSON.stringify(value)).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
  return `${encode({ alg: 'none' })}.${encode({ sub })}.signature`;
}

beforeEach(() => __resetMonkeyStorage());

describe('cloud add account identity', () => {
  it('extracts the stable JWT sub without persisting the token', () => {
    expect(extractCloudAddAccountId({ authorization: `Bearer ${jwt('account_A-1')}` })).toBe('account_A-1');
    expect(extractCloudAddAccountId({ authorization: jwt('account_B') })).toBe('account_B');
  });

  it('rejects malformed JWTs and unsafe sub values', () => {
    expect(extractCloudAddAccountId({ authorization: 'Bearer nope' })).toBeNull();
    expect(extractCloudAddAccountId({ authorization: jwt('../account') })).toBeNull();
    expect(extractCloudAddAccountId(null)).toBeNull();
  });
});

describe('cloud add preferences', () => {
  it('defaults current-folder behavior off and isolates accounts', () => {
    expect(loadCloudAddPreferences('accountA')).toEqual({ preferCurrentFolder: false, recentFolders: [] });
    setCloudAddPreferCurrentFolder('accountA', true);
    recordRecentCloudAddFolder('accountA', { id: 'folder-a', name: 'A', path: [{ id: 'folder-a', name: 'A' }] }, 10);
    expect(loadCloudAddPreferences('accountA')).toMatchObject({ preferCurrentFolder: true, recentFolders: [{ id: 'folder-a' }] });
    expect(loadCloudAddPreferences('accountB')).toEqual({ preferCurrentFolder: false, recentFolders: [] });
  });

  it('deduplicates by folder ID, moves reused folders to the front, and caps history at five', () => {
    for (let index = 0; index < 6; index += 1) {
      recordRecentCloudAddFolder('account', {
        id: `folder-${index}`,
        name: `Folder ${index}`,
        path: [{ id: `folder-${index}`, name: `Folder ${index}` }],
      }, index + 1);
    }
    expect(loadCloudAddPreferences('account').recentFolders.map((folder) => folder.id))
      .toEqual(['folder-5', 'folder-4', 'folder-3', 'folder-2', 'folder-1']);

    recordRecentCloudAddFolder('account', {
      id: 'folder-2',
      name: 'Folder 2 renamed',
      path: [{ id: 'folder-2', name: 'Folder 2 renamed' }],
    }, 20);
    const recent = loadCloudAddPreferences('account').recentFolders;
    expect(recent.map((folder) => folder.id)).toEqual(['folder-2', 'folder-5', 'folder-4', 'folder-3', 'folder-1']);
    expect(recent[0].name).toBe('Folder 2 renamed');
  });

  it('supports root history and removes invalid recent entries explicitly', () => {
    recordRecentCloudAddFolder('account', { id: '', name: '全部文件', path: [] }, 1);
    expect(loadCloudAddPreferences('account').recentFolders[0]).toMatchObject({ id: '', name: '全部文件' });
    removeRecentCloudAddFolder('account', '');
    expect(loadCloudAddPreferences('account').recentFolders).toEqual([]);
  });

  it('deletes malformed versioned storage and falls back without leaking records', () => {
    GM_setValue(CLOUD_ADD_PREFERENCES_KEY, {
      version: 1,
      accounts: { account: { preferCurrentFolder: 'yes', recentFolders: [] } },
    });
    expect(loadCloudAddPreferences('account')).toEqual({ preferCurrentFolder: false, recentFolders: [] });
    expect(GM_getValue(CLOUD_ADD_PREFERENCES_KEY, undefined)).toBeUndefined();
  });
});
