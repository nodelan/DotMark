import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setPrivateBookmarkFolder, setPrivateProject } from '../src/core/ai';
import { db } from '../src/core/db/database';
import {
  createProject, getItemNote, getLocalHandle, getRemoteSyncSecret, getSavedPage, saveItemNote, savePage,
  writeJsonLocalHandle,
} from '../src/core/db/library';
import { enablePrivacyLock, getPrivacyLockStatus, resetPrivacyLockSessionMemory } from '../src/core/privacy-lock';
import { buildPortableRemoteSyncConfigBlock, parseAiRemoteSyncConfig } from '../src/core/sync/ai-setup-prompt';
import { resetHlcState } from '../src/core/sync/board-merge';
import {
  getLocalBookmarksStore, mergeBookmarkStores, saveLocalBookmarksStore,
} from '../src/core/sync/bookmark-store';
import { decryptRemotePayload, encryptRemotePayload } from '../src/core/sync/e2ee';
import {
  createGitBlobStore, getGitBlobCacheStats, getGitRateLimitUntil, resetGitStoreCaches,
} from '../src/core/sync/git-store';
import {
  DEFAULT_REMOTE_POLL_INTERVAL_MS, initRemoteAutoSync as initClientAutoSync,
} from '../src/core/sync/remote-auto-sync-client';
import {
  buildPreRemoteSyncBackup, DEFAULT_REMOTE_SYNC_SCOPE, disconnectRemoteProvider, exportPortableRemoteSyncConfig,
  getRemoteErrorBackoffUntil, getRemoteSyncConfig, initRemoteAutoSync, inspectRemoteInitialSync,
  REMOTE_SYNC_ALARM_NAME, resetRemoteAutoSyncState, runRemoteAutoSyncIfReady, runRemoteSync, saveGitConfig,
  saveWebDavConfig, syncRemoteSyncAlarm,
} from '../src/core/sync/remote-sync';
import {
  REMOTE_BOARD_STATE_FILENAME, REMOTE_BOOKMARKS_STATE_FILENAME,
  type RemoteBlobStore, type RemoteBoardStateFile, type RemoteBookmarksStateFile, type RemoteProviderKind,
  type RemoteRevision, type RemoteTestResult, type RemoteWriteResult,
} from '../src/core/sync/remote-types';
import type { BookmarkTreeSnapshot, LocalBookmarksStore, PurgeTombstone } from '../src/core/sync/types';
import {
  createWebDavBlobStore, getWebDavRateLimitUntil, resetWebDavStoreCaches,
} from '../src/core/sync/webdav-store';

class MemoryRemoteStore implements RemoteBlobStore {
  readonly kind: RemoteProviderKind;
  readonly files = new Map<string, { rev: string; content: string }>();
  seq = 0;
  peekCalls = 0;
  readCalls = 0;
  writeCalls = 0;
  onBeforeWrite?: (
    filename: string,
    content: string,
    expectedRev: string | null,
  ) => Promise<RemoteWriteResult | void> | RemoteWriteResult | void;

  constructor(kind: RemoteProviderKind = 'git') {
    this.kind = kind;
  }

  seed(filename: string, content: string): string {
    const rev = `rev-${++this.seq}`;
    this.files.set(filename, { rev, content });
    return rev;
  }

  async testConnection(): Promise<RemoteTestResult> {
    return { ok: true, status: 200 };
  }

  async peekRevision(filename: string): Promise<string | null> {
    this.peekCalls += 1;
    return this.files.get(filename)?.rev ?? null;
  }

  async read(filename: string): Promise<RemoteRevision> {
    this.readCalls += 1;
    const entry = this.files.get(filename);
    return entry ? { rev: entry.rev, content: entry.content } : { rev: null, content: null };
  }

  async write(filename: string, content: string, expectedRev: string | null): Promise<RemoteWriteResult> {
    this.writeCalls += 1;
    const hook = await this.onBeforeWrite?.(filename, content, expectedRev);
    if (hook) return hook;
    const current = this.files.get(filename);
    if ((current?.rev ?? null) !== expectedRev) {
      return { ok: false, conflict: true };
    }
    const newRev = `rev-${++this.seq}`;
    this.files.set(filename, { rev: newRev, content });
    return { ok: true, newRev };
  }
}

type BmNode = chrome.bookmarks.BookmarkTreeNode;

function createMockChromeBookmarks() {
  let nextId = 100;
  const bar: BmNode = { id: '1', parentId: '0', title: 'Bookmarks Bar', folderType: 'bookmarks-bar', syncing: false, children: [] };
  const other: BmNode = { id: '2', parentId: '0', title: 'Other Bookmarks', folderType: 'other', syncing: false, children: [] };
  const root: BmNode = { id: '0', title: '', syncing: false, children: [bar, other] };
  const byId = new Map<string, BmNode>([['0', root], ['1', bar], ['2', other]]);

  const clone = (node: BmNode): BmNode => ({
    ...node,
    ...(node.children ? { children: node.children.map(clone) } : {}),
  });

  const detach = (id: string) => {
    const node = byId.get(id);
    if (!node?.parentId) return;
    const parent = byId.get(node.parentId);
    if (parent?.children) parent.children = parent.children.filter(c => c.id !== id);
  };

  const removeRec = (node: BmNode) => {
    for (const child of [...(node.children ?? [])]) removeRec(child);
    byId.delete(node.id);
  };

  const api = {
    getTree: vi.fn(async () => [clone(root)]),
    getSubTree: vi.fn(async (id: string) => {
      const found = byId.get(id);
      if (!found) throw new Error('NOT_FOUND');
      return [clone(found)];
    }),
    get: vi.fn(async (id: string) => {
      const found = byId.get(id);
      return found ? [clone(found)] : [];
    }),
    create: vi.fn(async (details: chrome.bookmarks.CreateDetails) => {
      const parentId = details.parentId ?? '2';
      const parent = byId.get(parentId)!;
      const id = String(++nextId);
      const node: BmNode = {
        id,
        parentId,
        title: details.title ?? '',
        ...(details.url !== undefined ? { url: details.url } : { children: [] }),
        dateAdded: Date.now(),
        syncing: false,
      };
      parent.children = parent.children ?? [];
      parent.children.push(node);
      byId.set(id, node);
      return clone(node);
    }),
    update: vi.fn(async (id: string, changes: { title?: string; url?: string }) => {
      const node = byId.get(id)!;
      if (changes.title !== undefined) node.title = changes.title;
      if (changes.url !== undefined) node.url = changes.url;
      return clone(node);
    }),
    move: vi.fn(async (id: string, dest: { parentId?: string }) => {
      const node = byId.get(id)!;
      detach(id);
      const nextParent = byId.get(dest.parentId ?? node.parentId ?? '2')!;
      node.parentId = nextParent.id;
      nextParent.children = nextParent.children ?? [];
      nextParent.children.push(node);
      return clone(node);
    }),
    remove: vi.fn(async (id: string) => {
      const node = byId.get(id);
      if (!node) return;
      detach(id);
      removeRec(node);
    }),
    removeTree: vi.fn(async (id: string) => {
      const node = byId.get(id);
      if (!node) return;
      detach(id);
      removeRec(node);
    }),
  } as unknown as typeof chrome.bookmarks;

  const listAllUrls = (): string[] => {
    const urls: string[] = [];
    const walk = (n: BmNode) => {
      if (n.url) urls.push(n.url);
      for (const c of n.children ?? []) walk(c);
    };
    walk(root);
    return urls.sort();
  };

  return { api, byId, bar, other, listAllUrls };
}

async function clearDb(): Promise<void> {
  await Promise.all([
    db.projects.clear(),
    db.boardGroups.clear(),
    db.items.clear(),
    db.notes.clear(),
    db.settings.clear(),
    db.bookmarkMap.clear(),
    db.localSecrets.clear(),
    db.localHandles.clear(),
    db.outbox.clear(),
    db.diagnostics.clear(),
  ]);
  resetHlcState();
  resetRemoteAutoSyncState();
  resetGitStoreCaches();
  resetWebDavStoreCaches();
  resetPrivacyLockSessionMemory();
}

function pageMeta(url: string, title: string, summary = '') {
  return { url, title, summary, siteName: 'example.com', coverUrl: '', faviconUrl: '' };
}

beforeEach(async () => {
  await clearDb();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

afterEach(async () => {
  await clearDb();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('v1.4.19 remote-sync audit fixes', () => {
  it('[P0 BUG-01] refuses to inherit saved Git PAT or WebDAV password across host/platform changes (including portable export)', async () => {
    await saveGitConfig({
      provider: 'github',
      apiBaseUrl: 'https://api.github.com',
      owner: 'alice',
      repo: 'dotmark-sync',
      branch: 'main',
      pathPrefix: 'dotmark',
      token: 'ghp_REAL_GITHUB_PAT',
      scope: { ...DEFAULT_REMOTE_SYNC_SCOPE },
    });

    // Same origin + same provider preserves saved token cleanly.
    await saveGitConfig({
      provider: 'github',
      apiBaseUrl: 'https://api.github.com',
      owner: 'alice',
      repo: 'dotmark-sync-renamed',
      branch: 'main',
      pathPrefix: 'dotmark',
      scope: { ...DEFAULT_REMOTE_SYNC_SCOPE },
    });
    expect((await getRemoteSyncSecret('sync-git'))?.token).toBe('ghp_REAL_GITHUB_PAT');

    // Switching platform or host origin without providing a new token MUST reject and keep old secret intact.
    await expect(saveGitConfig({
      provider: 'gitea',
      apiBaseUrl: 'https://evil-or-other.example/api/v1',
      owner: 'bob',
      repo: 'sync',
      branch: 'main',
      pathPrefix: 'dotmark',
      scope: { ...DEFAULT_REMOTE_SYNC_SCOPE },
    })).rejects.toThrow('CREDENTIAL_REQUIRED_FOR_NEW_HOST');
    expect((await getRemoteSyncSecret('sync-git'))?.apiBaseUrl).toBe('https://api.github.com');

    // WebDAV cross-host protection.
    await saveWebDavConfig({
      endpoint: 'https://dav-a.example/dav',
      username: 'alice',
      password: 'SECRET_PASSWORD_A',
      remoteDir: 'DotMark',
      scope: { ...DEFAULT_REMOTE_SYNC_SCOPE },
    });

    // Same origin preserves saved password.
    await saveWebDavConfig({
      endpoint: 'https://dav-a.example/dav/sub',
      username: 'alice',
      remoteDir: 'DotMark2',
      scope: { ...DEFAULT_REMOTE_SYNC_SCOPE },
    });
    expect((await getRemoteSyncSecret('sync-webdav'))?.password).toBe('SECRET_PASSWORD_A');

    // Different origin without a new password MUST reject!
    await expect(saveWebDavConfig({
      endpoint: 'https://dav-b.example/dav',
      username: 'alice',
      remoteDir: 'DotMark',
      scope: { ...DEFAULT_REMOTE_SYNC_SCOPE },
    })).rejects.toThrow('CREDENTIAL_REQUIRED_FOR_NEW_HOST');
    expect((await getRemoteSyncSecret('sync-webdav'))?.endpoint).toBe('https://dav-a.example/dav/sub');

    // Portable export also refuses to pair old host secret with a modified draft host/platform.
    await enablePrivacyLock('lock-pass-99', 15, { iterations: 10_000 });
    await expect(exportPortableRemoteSyncConfig('git', { mode: 'verify', password: 'lock-pass-99' }, {
      gitProvider: 'gitea',
      apiBaseUrl: 'https://other-gitea.example/api/v1',
      owner: 'bob',
      repo: 'sync',
    })).rejects.toThrow('REMOTE_SYNC_NOT_CONFIGURED');

    await expect(exportPortableRemoteSyncConfig('webdav', { mode: 'verify', password: 'lock-pass-99' }, {
      endpoint: 'https://other-webdav.example/dav',
      username: 'alice',
    })).rejects.toThrow('REMOTE_SYNC_NOT_CONFIGURED');
  });

  it('[P1 BUG-02] excludes private PurgeTombstones from upload and fails closed when private bookmark filter cannot query Chrome', async () => {
    const store = new MemoryRemoteStore('webdav');
    await saveWebDavConfig({
      endpoint: 'https://dav.example.com/dav',
      username: 'alice',
      password: 'pw',
      remoteDir: 'DotMark',
      scope: { ...DEFAULT_REMOTE_SYNC_SCOPE, syncBoard: true, syncBookmarks: false, excludePrivateFolders: true },
    });

    const pubProj = await createProject('Public');
    await savePage(pageMeta('https://public.example/ok', 'Public Page'), pubProj.id);

    // Seed a hard-deleted private item's PurgeTombstone (item is already gone from db.items!).
    const now = Date.now();
    const purges: PurgeTombstone[] = [
      {
        entity: 'items',
        id: 'purged-priv-1',
        canonicalKey: 'https://ultra-private.example/secret-url',
        purgedAt: now,
        purgedBy: 'dev-a',
        isPrivate: true,
      },
      {
        entity: 'items',
        id: 'purged-pub-1',
        canonicalKey: 'https://public.example/deleted-old',
        purgedAt: now,
        purgedBy: 'dev-a',
      },
    ];
    await writeJsonLocalHandle('board-purged-tombstones', purges);

    const res = await runRemoteSync('webdav', { storeOverride: store });
    expect(res.status).toBe('synced');
    const uploaded = store.files.get(REMOTE_BOARD_STATE_FILENAME)!.content;
    expect(uploaded).not.toContain('ultra-private.example');
    expect(uploaded).toContain('public.example/deleted-old');

    // Local tombstone list MUST retain the private purge tombstone intact.
    const localPurgesRaw = await getLocalHandle<string>('board-purged-tombstones');
    expect(localPurgesRaw).toContain('purged-priv-1');

    // Fail-closed private bookmark filtering when chrome.bookmarks is unavailable.
    await setPrivateBookmarkFolder('folder-priv-1', true);
    await saveWebDavConfig({
      endpoint: 'https://dav.example.com/dav',
      username: 'alice',
      password: 'pw',
      remoteDir: 'DotMark',
      scope: { ...DEFAULT_REMOTE_SYNC_SCOPE, syncBoard: false, syncBookmarks: true, excludePrivateFolders: true },
    });
    await saveLocalBookmarksStore({
      updatedAt: now,
      bookmarks: [{
        id: 'bm-1',
        title: 'Secret Bookmark',
        url: 'https://secret-bm.example/',
        canonicalKey: 'https://secret-bm.example/',
        rootFolder: 'bookmarks-bar',
        folderPath: ['Secret Folder'],
        addedAt: now,
        updatedAt: now,
        deletedAt: null,
      }],
    });
    vi.stubGlobal('chrome', {}); // chrome.bookmarks absent -> MUST fail closed, never upload!
    const failRes = await runRemoteSync('webdav', { storeOverride: store });
    expect(failRes.status).toBe('error');
    expect(failRes.error).toBe('PRIVATE_BOOKMARK_FILTER_UNAVAILABLE');
    expect(store.files.has(REMOTE_BOOKMARKS_STATE_FILENAME)).toBe(false);

    // Persisted private prefixes still exclude tombstones after the private folder is deleted from Chrome.
    const mockBm = createMockChromeBookmarks();
    const privFolder = await mockBm.api.create({ parentId: '1', title: 'Vault Folder' });
    const privLink = await mockBm.api.create({ parentId: privFolder.id, title: 'Private Link', url: 'https://vault-bm.example/1' });
    const pubLink = await mockBm.api.create({ parentId: '1', title: 'Public Link', url: 'https://pub-bm.example/1' });
    await setPrivateBookmarkFolder('folder-priv-1', false);
    await setPrivateBookmarkFolder(privFolder.id, true);
    vi.stubGlobal('chrome', {
      bookmarks: mockBm.api,
      permissions: { contains: async () => false },
    });

    await saveLocalBookmarksStore({
      updatedAt: now,
      bookmarks: [
        {
          id: 'pub-id',
          title: 'Public Link',
          url: pubLink.url!,
          canonicalKey: pubLink.url!,
          rootFolder: 'bookmarks-bar',
          folderPath: [],
          addedAt: now,
          updatedAt: now,
          deletedAt: null,
          chromeBookmarkId: pubLink.id,
        },
        {
          id: 'priv-id',
          title: 'Private Link',
          url: privLink.url!,
          canonicalKey: privLink.url!,
          rootFolder: 'bookmarks-bar',
          folderPath: ['Vault Folder'],
          addedAt: now,
          updatedAt: now,
          deletedAt: null,
          chromeBookmarkId: privLink.id,
        },
      ],
    });
    expect((await runRemoteSync('webdav', { storeOverride: store })).status).toBe('synced');
    expect(store.files.get(REMOTE_BOOKMARKS_STATE_FILENAME)!.content).not.toContain('vault-bm.example');

    // Now delete Vault Folder from Chrome, tombstone the private entry, AND edit a public entry so an upload occurs ->
    // persisted prefix & isPrivate MUST still exclude the deleted private folder's tombstone from the uploaded payload!
    await mockBm.api.removeTree(privFolder.id);
    const currLocal = await getLocalBookmarksStore();
    await saveLocalBookmarksStore({
      ...currLocal,
      updatedAt: now + 5000,
      bookmarks: currLocal.bookmarks.map(b => {
        if (b.id === 'priv-id') {
          return { ...b, deletedAt: now + 5000, updatedAt: now + 5000, chromeBookmarkId: undefined };
        }
        return { ...b, title: 'Public Link Updated', updatedAt: now + 5000, syncVersion: (b.syncVersion ?? 0) + 1 };
      }),
    });
    expect((await runRemoteSync('webdav', { storeOverride: store })).status).toBe('synced');
    const uploadedAfterDelete = store.files.get(REMOTE_BOOKMARKS_STATE_FILENAME)!.content;
    expect(uploadedAfterDelete).toContain('Public Link Updated');
    expect(uploadedAfterDelete).not.toContain('vault-bm.example');
    expect(uploadedAfterDelete).not.toContain('isPrivate');
  });

  it('[P1 BUG-03] overwrites Chrome bookmarks cleanly on mode="remote", inspects/absorbs first-time Chrome bookmarks, and preserves structure in mergeBookmarkStores', async () => {
    const store = new MemoryRemoteStore('webdav');
    const mockBm = createMockChromeBookmarks();
    await mockBm.api.create({ parentId: '1', title: 'Local Stale BM', url: 'https://local-stale.example/' });
    vi.stubGlobal('chrome', {
      bookmarks: mockBm.api,
      permissions: { contains: async () => true },
    });

    await saveWebDavConfig({
      endpoint: 'https://dav.example.com/dav',
      username: 'alice',
      password: 'pw',
      remoteDir: 'DotMark',
      scope: { ...DEFAULT_REMOTE_SYNC_SCOPE, syncBoard: false, syncBookmarks: true },
    });

    const now = Date.now();
    const remoteStructure: BookmarkTreeSnapshot = {
      roots: {
        'bookmarks-bar': [
          { kind: 'folder', title: 'Empty Kept Folder', children: [] },
          { kind: 'bookmark', title: 'Remote Only BM', url: 'https://remote-only.example/' },
        ],
      },
    };
    const remoteFile: RemoteBookmarksStateFile = {
      schemaVersion: 1,
      syncRootId: 'bm-root-1',
      updatedAt: now,
      updatedBy: 'dev-remote',
      tombstoneWatermark: 0,
      store: {
        updatedAt: now,
        bookmarks: [{
          id: 'rem-1',
          title: 'Remote Only BM',
          url: 'https://remote-only.example/',
          canonicalKey: 'https://remote-only.example/',
          rootFolder: 'bookmarks-bar',
          folderPath: [],
          addedAt: now,
          updatedAt: now,
          deletedAt: null,
          updatedBy: 'dev-remote',
          syncVersion: 1,
        }],
        structure: remoteStructure,
      },
    };
    store.seed(REMOTE_BOOKMARKS_STATE_FILENAME, JSON.stringify(remoteFile));

    // Even when hasCompletedBookmarkSync() is false, inspectRemoteInitialSync MUST see live Chrome bookmark count!
    const inspect = await inspectRemoteInitialSync('webdav', store);
    expect(inspect.localBookmarkCount).toBe(1);
    expect(inspect.remoteBookmarkCount).toBe(1);
    expect(inspect.needsChoice).toBe(true);

    // Pre-sync backup for mode="remote" backs up live Chrome bookmarks (not empty HTML).
    const preBackup = await buildPreRemoteSyncBackup('webdav', 'remote', store);
    expect(preBackup.bookmarksHtml).toContain('Local Stale BM');

    // Execute mode="remote": Chrome MUST be overwritten with remote bookmarks (NOT pulling Local Stale BM back!).
    const remoteRes = await runRemoteSync('webdav', { mode: 'remote', storeOverride: store });
    expect(remoteRes.status).toBe('synced');
    expect(mockBm.listAllUrls()).toEqual(['https://remote-only.example/']);
    expect((await getLocalBookmarksStore()).bookmarks.filter(b => b.deletedAt === null).map(b => b.url))
      .toEqual(['https://remote-only.example/']);

    // Follow-up merge sync MUST NOT push Local Stale BM back or spuriously rewrite remote (structure preserved!).
    const writesBefore = store.writeCalls;
    const nextSync = await runRemoteSync('webdav', { mode: 'merge', storeOverride: store });
    expect(nextSync.bookmarksPushed).toBe(false);
    expect(store.writeCalls).toBe(writesBefore);
    expect(store.files.get(REMOTE_BOOKMARKS_STATE_FILENAME)!.content).toContain('Empty Kept Folder');

    // Verify mergeBookmarkStores preserves & commutatively merges structure directly.
    const storeA: LocalBookmarksStore = {
      updatedAt: 2000,
      deviceId: 'dev-a',
      bookmarks: [{
        id: 'b1', title: 'One', url: 'https://one.example/', canonicalKey: 'https://one.example/',
        rootFolder: 'bookmarks-bar', folderPath: [], addedAt: 1000, updatedAt: 2000, deletedAt: null,
      }],
      structure: {
        roots: {
          'bookmarks-bar': [
            { kind: 'folder', title: 'EmptyA', children: [] },
            { kind: 'bookmark', title: 'One', url: 'https://one.example/' },
          ],
        },
      },
    };
    const storeB: LocalBookmarksStore = {
      updatedAt: 1500,
      deviceId: 'dev-b',
      bookmarks: [{
        id: 'b2', title: 'Two', url: 'https://two.example/', canonicalKey: 'https://two.example/',
        rootFolder: 'bookmarks-bar', folderPath: ['SubB'], addedAt: 1200, updatedAt: 1500, deletedAt: null,
      }],
      structure: {
        roots: {
          'bookmarks-bar': [
            { kind: 'folder', title: 'SubB', children: [{ kind: 'bookmark', title: 'Two', url: 'https://two.example/' }] },
          ],
        },
      },
    };
    const ab = mergeBookmarkStores(storeA, storeB, { now: 3000 });
    const ba = mergeBookmarkStores(storeB, storeA, { now: 3000 });
    expect(ab.store.structure).toEqual(ba.store.structure);
    expect(JSON.stringify(ab.store.structure)).toContain('EmptyA');
    expect(JSON.stringify(ab.store.structure)).toContain('SubB');
  });

  it('[P1 BUG-04] generates overwrite tombstones in mode="local" (including gzip remote) so Device B cannot resurrect wiped data', async () => {
    const store = new MemoryRemoteStore('webdav');
    await saveWebDavConfig({
      endpoint: 'https://dav.example.com/dav',
      username: 'alice',
      password: 'pw',
      remoteDir: 'DotMark',
      scope: { ...DEFAULT_REMOTE_SYNC_SCOPE, syncBoard: true, syncBookmarks: true },
    });

    // Device B pushes >16 KB plaintext (triggers dotmark-gzip envelope!) + a bookmark.
    const longSummary = 'Device B large board summary repeated to exceed 16KB gzip threshold. '.repeat(14);
    for (let i = 0; i < 25; i += 1) {
      await savePage(pageMeta(`https://device-b.example/item-${i}`, `B Item ${i}`, longSummary), null);
    }
    const bmNow = Date.now();
    await saveLocalBookmarksStore({
      updatedAt: bmNow,
      bookmarks: [{
        id: 'bm-from-b',
        title: 'B Bookmark',
        url: 'https://device-b.example/bm',
        canonicalKey: 'https://device-b.example/bm',
        rootFolder: 'bookmarks-bar',
        folderPath: [],
        addedAt: bmNow,
        updatedAt: bmNow,
        deletedAt: null,
        updatedBy: 'dev-b',
        syncVersion: 1,
      }],
    });
    expect((await runRemoteSync('webdav', { storeOverride: store })).status).toBe('synced');
    expect(JSON.parse(store.files.get(REMOTE_BOARD_STATE_FILENAME)!.content).format).toBe('dotmark-gzip');

    // Snapshot Device B's IndexedDB state before switching to Device A.
    const deviceBItems = await db.items.toArray();
    const deviceBBookmarks = await getLocalBookmarksStore();

    // Device A starts fresh with its own single item & bookmark, and overwrites remote using mode="local".
    await clearDb();
    await saveWebDavConfig({
      endpoint: 'https://dav.example.com/dav',
      username: 'alice',
      password: 'pw',
      remoteDir: 'DotMark',
      scope: { ...DEFAULT_REMOTE_SYNC_SCOPE, syncBoard: true, syncBookmarks: true },
    });
    await savePage(pageMeta('https://device-a.example/only', 'Device A Only'), null);
    await saveLocalBookmarksStore({
      updatedAt: bmNow + 500,
      bookmarks: [{
        id: 'bm-from-a',
        title: 'A Bookmark',
        url: 'https://device-a.example/bm',
        canonicalKey: 'https://device-a.example/bm',
        rootFolder: 'bookmarks-bar',
        folderPath: [],
        addedAt: bmNow + 500,
        updatedAt: bmNow + 500,
        deletedAt: null,
        updatedBy: 'dev-a',
        syncVersion: 1,
      }],
    });
    const localOverwrite = await runRemoteSync('webdav', { mode: 'local', storeOverride: store });
    expect(localOverwrite.status).toBe('synced');

    // Now Device B comes back online and runs normal merge sync -> Device B MUST adopt Device A's overwrite, NOT resurrect!
    await clearDb();
    await db.items.bulkPut(deviceBItems);
    await saveLocalBookmarksStore(deviceBBookmarks);
    await saveWebDavConfig({
      endpoint: 'https://dav.example.com/dav',
      username: 'alice',
      password: 'pw',
      remoteDir: 'DotMark',
      scope: { ...DEFAULT_REMOTE_SYNC_SCOPE, syncBoard: true, syncBookmarks: true },
    });
    const devBSync = await runRemoteSync('webdav', { mode: 'merge', storeOverride: store });
    expect(devBSync.status).toBe('synced');
    expect((await db.items.toArray()).map(i => i.url)).toEqual(['https://device-a.example/only']);
    expect((await getLocalBookmarksStore()).bookmarks.filter(b => b.deletedAt === null).map(b => b.url))
      .toEqual(['https://device-a.example/bm']);
  });

  it('[P1 BUG-05] WebDAV uses HEAD pre-check for weak ETags (W/"...") and handles headerless GET without If-None-Match: *', async () => {
    const putHeadersSeen: Headers[] = [];
    let currentEtag = 'W/"weak-v1"';

    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (_url, init) => {
      const method = init?.method ?? 'GET';
      if (method === 'HEAD') {
        return new Response(null, { status: 200, headers: { ETag: currentEtag } });
      }
      if (method === 'PUT') {
        const headers = new Headers(init?.headers);
        putHeadersSeen.push(headers);
        // RFC 9110: server rejects weak ETag in If-Match with 412!
        if (headers.get('if-match')?.startsWith('W/')) {
          return new Response('', { status: 412 });
        }
        currentEtag = 'W/"weak-v2"';
        return new Response('', { status: 200, headers: { ETag: currentEtag } });
      }
      return new Response('', { status: 500 });
    }));

    const store = createWebDavBlobStore({
      endpoint: 'https://dav.example.com/dav',
      username: 'u',
      password: 'p',
    });
    expect(await store.write('state.json', '{"v":2}', 'W/"weak-v1"')).toEqual({ ok: true, newRev: 'W/"weak-v2"' });
    expect(putHeadersSeen[0]?.has('if-match')).toBe(false);
    // Stale weak ETag detects conflict before sending PUT.
    expect(await store.write('state.json', '{"v":3}', 'W/"weak-v1"')).toEqual({ ok: false, conflict: true });

    // Headerless WebDAV server: GET returns 200 without ETag/Last-Modified -> expectedExists: true avoids If-None-Match: *.
    const headerlessHeaders: Headers[] = [];
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (_url, init) => {
      const method = init?.method ?? 'GET';
      if (method === 'GET') return new Response('{"v":1}', { status: 200 });
      if (method === 'HEAD') return new Response(null, { status: 200 });
      if (method === 'PUT') {
        const headers = new Headers(init?.headers);
        headerlessHeaders.push(headers);
        if (headers.has('if-none-match')) return new Response('', { status: 412 });
        return new Response('', { status: 200 });
      }
      return new Response('', { status: 500 });
    }));

    const headerlessStore = createWebDavBlobStore({
      endpoint: 'https://headerless.example.com/dav',
      username: 'u',
      password: 'p',
    });
    const rev = await headerlessStore.read('state.json');
    expect(rev).toEqual({ rev: null, content: '{"v":1}' });
    const writeRes = await headerlessStore.write('state.json', '{"v":2}', rev.rev, { expectedExists: rev.content !== null });
    expect(writeRes.ok).toBe(true);
    expect(headerlessHeaders[0]?.has('if-none-match')).toBe(false);
  });

  it('[P1 BUG-06] aborts stale metadata and baseline writes if provider is disconnected mid-sync', async () => {
    const store = new MemoryRemoteStore('git');
    await saveGitConfig({
      provider: 'github',
      apiBaseUrl: 'https://api.github.com',
      owner: 'alice',
      repo: 'old-repo',
      branch: 'main',
      pathPrefix: 'dotmark',
      token: 'ghp_old',
      scope: { ...DEFAULT_REMOTE_SYNC_SCOPE },
    });
    const item = await savePage(pageMeta('https://example.com/race', 'Race Page'), null);
    await saveItemNote(item.id, { handwrittenMd: 'Note body', displayMode: 'text' });

    store.onBeforeWrite = async () => {
      // Simulate user clicking Disconnect while background sync is in-flight!
      await disconnectRemoteProvider('git');
    };

    const res = await runRemoteSync('git', { storeOverride: store });
    expect(res.status).toBe('unchanged');
    const cfgAfter = await getRemoteSyncConfig();
    expect(cfgAfter.activeProvider).toBeNull();
    expect(cfgAfter.git.enabled).toBe(false);
    expect(cfgAfter.git.connected).toBe(false);
    expect(cfgAfter.git.syncRootId).toBeUndefined();
    expect(await getLocalHandle('remote-sync-note-baselines-git')).toBeUndefined();
  });

  it('[P1 BUG-07] does not arm alarm or silently upload on Save & Test before explicit pairing', async () => {
    const createAlarm = vi.fn(async () => {});
    const clearAlarm = vi.fn(async () => true);
    vi.stubGlobal('chrome', {
      alarms: { create: createAlarm, clear: clearAlarm },
    });

    const store = new MemoryRemoteStore('git');
    await saveGitConfig({
      provider: 'github',
      apiBaseUrl: 'https://api.github.com',
      owner: 'alice',
      repo: 'dotmark-sync',
      branch: 'main',
      pathPrefix: 'dotmark',
      token: 'ghp_123',
      scope: { ...DEFAULT_REMOTE_SYNC_SCOPE, autoSync: true },
    });
    await syncRemoteSyncAlarm();
    expect(createAlarm).not.toHaveBeenCalled();
    expect(clearAlarm).toHaveBeenCalledWith(REMOTE_SYNC_ALARM_NAME);

    await savePage(pageMeta('https://private-draft.example/', 'Unpaired Local Page'), null);
    const autoAttempt = await runRemoteAutoSyncIfReady('auto', store);
    expect(autoAttempt?.status).toBe('unchanged');
    expect(store.readCalls).toBe(0);
    expect(store.writeCalls).toBe(0);

    // Explicit manual sync pairs and arms the background alarm.
    const manualRes = await runRemoteSync('git', { mode: 'merge', source: 'manual', storeOverride: store });
    expect(manualRes.status).toBe('synced');
    expect(createAlarm).toHaveBeenCalledWith(REMOTE_SYNC_ALARM_NAME, { periodInMinutes: 2 });
  });

  it('[P1 BUG-10] validates portable export before enabling privacy lock, preserves empty remotePath, portable secrets, CRLF fences, and clearE2eePassphrase', async () => {
    // Setup mode with unconfigured provider MUST NOT enable privacy lock!
    await expect(
      exportPortableRemoteSyncConfig('git', { mode: 'setup', password: 'valid-lock-pass' }),
    ).rejects.toThrow('REMOTE_SYNC_NOT_CONFIGURED');
    expect((await getPrivacyLockStatus()).enabled).toBe(false);

    // Root path ("") + leading/trailing whitespace + <...>, {{...}}, ${...}, ",}" in secrets round-trip losslessly!
    await saveWebDavConfig({
      endpoint: 'https://dav.example.com/dav',
      username: 'alice',
      password: '  p@ss<1>,}  ',
      remoteDir: '',
      e2eePassphrase: ' {{sec}}${key},] ',
      scope: { ...DEFAULT_REMOTE_SYNC_SCOPE, e2eeEnabled: true },
    });
    const exported = await exportPortableRemoteSyncConfig('webdav', { mode: 'setup', password: 'valid-lock-pass' });
    expect((await getPrivacyLockStatus()).enabled).toBe(true);

    // Windows CRLF line endings + trailing prose still match fenced dotmark-sync-config block.
    const crlfWrapped = `Intro line\r\n${exported.replace(/\n/g, '\r\n')}\r\nTrailing line\r\n`;
    const parsed = parseAiRemoteSyncConfig(crlfWrapped, 'webdav');
    expect(parsed.ok).toBe(true);
    expect(parsed.portable).toBe(true);
    expect(parsed.webdav).toEqual({
      endpoint: 'https://dav.example.com/dav',
      username: 'alice',
      remoteDir: '',
      password: '  p@ss<1>,}  ',
      e2eeEnabled: true,
      e2eePassphrase: ' {{sec}}${key},] ',
    });

    // Relaxed JSON with comments + trailing comma does NOT corrupt ",}" or ",]" inside string literals!
    const relaxedPortable = [
      '```dotmark-sync-config',
      '{',
      '  // exported block with trailing comma',
      '  "provider": "webdav",',
      '  "portable": true,',
      '  "endpoint": "https://dav.example.com/dav",',
      '  "password": "abc,}def,]ghi",',
      '}',
      '```',
    ].join('\n');
    const parsedRelaxed = parseAiRemoteSyncConfig(relaxedPortable, 'webdav');
    expect(parsedRelaxed.ok).toBe(true);
    expect(parsedRelaxed.webdav?.password).toBe('abc,}def,]ghi');

    // Empty root pathPrefix in buildPortableRemoteSyncConfigBlock stays "" (not "dotmark").
    const rootGitBlock = buildPortableRemoteSyncConfigBlock({
      provider: 'git',
      platform: 'github',
      owner: 'alice',
      repo: 'sync',
      remotePath: '',
      token: 'ghp_<token>',
    });
    const parsedRootGit = parseAiRemoteSyncConfig(rootGitBlock, 'git');
    expect(parsedRootGit.git?.pathPrefix).toBe('');
    expect(parsedRootGit.git?.token).toBe('ghp_<token>');

    // clearE2eePassphrase clears stored passphrase cleanly.
    await saveWebDavConfig({
      endpoint: 'https://dav.example.com/dav',
      username: 'alice',
      remoteDir: '',
      clearE2eePassphrase: true,
      scope: { ...DEFAULT_REMOTE_SYNC_SCOPE, e2eeEnabled: false },
    });
    expect((await getRemoteSyncSecret('sync-webdav'))?.e2eePassphrase).toBeUndefined();
  });

  it('[P2 BUG-08] avoids false-positive note conflictCopyMd across CAS retry when remote advances across two peer devices', async () => {
    const store = new MemoryRemoteStore('git');
    await saveGitConfig({
      provider: 'github',
      apiBaseUrl: 'https://api.github.com',
      owner: 'alice',
      repo: 'dotmark-sync',
      branch: 'main',
      pathPrefix: 'dotmark',
      token: 'ghp_123',
      scope: { ...DEFAULT_REMOTE_SYNC_SCOPE },
    });

    const item = await savePage(pageMeta('https://example.com/note-page', 'Note Page'), null);
    await saveItemNote(item.id, { handwrittenMd: 'Baseline v0', displayMode: 'text' });
    expect((await runRemoteSync('git', { storeOverride: store })).status).toBe('synced');

    // Device A edits a DIFFERENT card (note untouched at Baseline v0).
    await savePage(pageMeta('https://example.com/other-card', 'Other Card'), null);

    // Remote currently has Device B's edit "v1".
    const baseRemote = JSON.parse(store.files.get(REMOTE_BOARD_STATE_FILENAME)!.content) as RemoteBoardStateFile;
    const note0 = baseRemote.notes[0]!;
    const tB = Math.max(Date.now(), note0.updatedAt) + 5_000;
    const stateB: RemoteBoardStateFile = {
      ...baseRemote,
      updatedAt: tB,
      updatedBy: 'dev-b',
      notes: [{
        ...note0,
        handwrittenMd: 'Device B edit v1',
        updatedAt: tB,
        fieldClock: { ...(note0.fieldClock ?? {}), handwrittenMd: `${String(tB).padStart(13, '0')}:0001:dev-b` },
      }],
    };
    store.seed(REMOTE_BOARD_STATE_FILENAME, JSON.stringify(stateB));

    // Right when Device A attempts to push Attempt 0, Device C commits "v2" causing a CAS conflict!
    let conflictOnce = false;
    store.onBeforeWrite = () => {
      if (conflictOnce) return undefined;
      conflictOnce = true;
      const tC = tB + 5_000;
      const stateC: RemoteBoardStateFile = {
        ...stateB,
        updatedAt: tC,
        updatedBy: 'dev-c',
        notes: [{
          ...note0,
          handwrittenMd: 'Device C edit v2',
          updatedAt: tC,
          fieldClock: { ...(note0.fieldClock ?? {}), handwrittenMd: `${String(tC).padStart(13, '0')}:0001:dev-c` },
        }],
      };
      store.seed(REMOTE_BOARD_STATE_FILENAME, JSON.stringify(stateC));
      return { ok: false, conflict: true };
    };

    const res = await runRemoteSync('git', { storeOverride: store });
    expect(res.status).toBe('synced');
    expect(res.boardNoteConflicts).toBe(0);
    const finalNote = await getItemNote(item.id);
    expect(finalNote?.handwrittenMd).toBe('Device C edit v2');
    expect(finalNote?.conflictCopyMd ?? null).toBeNull();
    expect(await getSavedPage(item.id)).toBeDefined();
  });

  it('[P2 BUG-09] records 429 rate limits on Gitea/GitLab/WebDAV, backs off persistent errors, resets caches, and handles truncated GitHub trees', async () => {
    // 1. Gitea & GitLab record rate limits on read/write/testConnection
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => new Response('rate limited', {
      status: 429,
      headers: { 'Retry-After': '30' },
    })));
    const gitea = createGitBlobStore({
      provider: 'gitea',
      apiBaseUrl: 'https://gitea.local/api/v1',
      owner: 'org',
      repo: 'sync',
      token: 'tok',
    });
    expect(await gitea.testConnection()).toEqual({ ok: false, error: 'RATE_LIMITED', status: 429 });
    expect(getGitRateLimitUntil('gitea', 'https://gitea.local/api/v1', 'org', 'sync')).toBeGreaterThan(Date.now() + 20_000);

    const gitlab = createGitBlobStore({
      provider: 'gitlab',
      owner: 'org',
      repo: 'sync',
      token: 'tok',
    });
    await expect(gitlab.read('dotmark-board-state.json')).rejects.toThrow('RATE_LIMITED');
    expect(getGitRateLimitUntil('gitlab', 'https://gitlab.com/api/v4', 'org', 'sync')).toBeGreaterThan(Date.now() + 20_000);

    // saveGitConfig resets Git caches cleanly.
    await saveGitConfig({
      provider: 'gitlab',
      apiBaseUrl: 'https://gitlab.com/api/v4',
      owner: 'org',
      repo: 'sync',
      branch: 'main',
      pathPrefix: 'dotmark',
      token: 'new-tok',
      scope: { ...DEFAULT_REMOTE_SYNC_SCOPE },
    });
    expect(getGitRateLimitUntil('gitlab', 'https://gitlab.com/api/v4', 'org', 'sync')).toBe(0);

    // 2. WebDAV 429 backoff + persistent error exponential backoff
    const dav = createWebDavBlobStore({
      endpoint: 'https://dav-limited.example/dav',
      username: 'u',
      password: 'p',
    });
    expect(await dav.write('state.json', '{}', null)).toEqual({ ok: false, conflict: false, error: 'RATE_LIMITED', status: 429 });
    expect(getWebDavRateLimitUntil('https://dav-limited.example/dav')).toBeGreaterThan(Date.now() + 20_000);

    // Persistent error backoff suppresses immediate auto-sync retries.
    const failingStore: RemoteBlobStore = {
      kind: 'git',
      testConnection: async () => ({ ok: false, error: 'AUTH_FAILED', status: 401 }),
      peekRevision: async () => { throw new Error('AUTH_FAILED'); },
      read: async () => { throw new Error('AUTH_FAILED'); },
      write: async () => ({ ok: false, conflict: false, error: 'AUTH_FAILED', status: 401 }),
    };
    const readSpy = vi.spyOn(failingStore, 'read');
    await saveGitConfig({
      provider: 'github',
      apiBaseUrl: 'https://api.github.com',
      owner: 'alice',
      repo: 'sync',
      branch: 'main',
      pathPrefix: 'dotmark',
      token: 'ghp_bad',
      scope: { ...DEFAULT_REMOTE_SYNC_SCOPE },
    });
    // Mark connected so auto-sync runs once and triggers backoff.
    const rawCfg = await db.localHandles.get('remote-sync-config');
    const parsedCfg = JSON.parse(rawCfg!.value as string) as Record<string, Record<string, unknown>>;
    parsedCfg.git!.connected = true;
    await db.localHandles.put({ id: 'remote-sync-config', value: JSON.stringify(parsedCfg) });

    const errRes = await runRemoteAutoSyncIfReady('auto', failingStore);
    expect(errRes?.status).toBe('error');
    expect(getRemoteErrorBackoffUntil('git')).toBeGreaterThan(Date.now() + 30_000);
    readSpy.mockClear();
    const skippedRes = await runRemoteAutoSyncIfReady('auto', failingStore);
    expect(skippedRes?.status).toBe('unchanged');
    expect(readSpy).not.toHaveBeenCalled();

    // 3. GitHub truncated recursive tree falls back to /contents/{filePath}?ref={commitSha}
    resetGitStoreCaches();
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (url) => {
      const u = String(url);
      if (u.endsWith('/git/ref/heads/main')) {
        return new Response(JSON.stringify({ object: { sha: 'commit-trunc' } }), { status: 200 });
      }
      if (u.endsWith('/git/commits/commit-trunc')) {
        return new Response(JSON.stringify({ tree: { sha: 'tree-trunc' } }), { status: 200 });
      }
      if (u.endsWith('/git/trees/tree-trunc?recursive=1')) {
        return new Response(JSON.stringify({ truncated: true, tree: [] }), { status: 200 });
      }
      if (u.includes('/contents/dotmark/dotmark-board-state.json?ref=commit-trunc')) {
        return new Response(JSON.stringify({
          sha: 'blob-from-contents',
          encoding: 'base64',
          content: Buffer.from('{"preserved":true}', 'utf8').toString('base64'),
        }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    }));
    const ghStore = createGitBlobStore({
      provider: 'github',
      owner: 'alice',
      repo: 'monorepo',
      branch: 'main',
      pathPrefix: 'dotmark',
      token: 'ghp_ok',
    });
    expect(await ghStore.read('dotmark-board-state.json')).toEqual({
      rev: 'commit-trunc',
      content: '{"preserved":true}',
    });
  });

  it('[PERF-01..05 & S4] uses O(1) epoch idle skip, 30s poll default, Gitea ETag+blob cache, capped GitHub blob cache, single-parse E2EE, and lightweight auto-sync client', async () => {
    expect(DEFAULT_REMOTE_POLL_INTERVAL_MS).toBe(30_000);
    expect(initRemoteAutoSync).toBe(initClientAutoSync);

    // 1. O(1) epoch idle quick-skip avoids full db.items.toArray() scans!
    const store = new MemoryRemoteStore('git');
    await saveGitConfig({
      provider: 'github',
      apiBaseUrl: 'https://api.github.com',
      owner: 'alice',
      repo: 'sync',
      branch: 'main',
      pathPrefix: 'dotmark',
      token: 'ghp_123',
      scope: { ...DEFAULT_REMOTE_SYNC_SCOPE, syncBoard: true, syncBookmarks: true },
    });
    await savePage(pageMeta('https://example.com/epoch-1', 'Epoch 1'), null);
    expect((await runRemoteSync('git', { storeOverride: store })).status).toBe('synced');
    // Note: GitHub reused bmRes.finalRev directly without an extra peekRevision call!
    expect(store.peekCalls).toBe(0);

    const itemsToArraySpy = vi.spyOn(db.items, 'toArray');
    const quickSkip = await runRemoteSync('git', { source: 'alarm', storeOverride: store });
    expect(quickSkip.status).toBe('unchanged');
    expect(itemsToArraySpy).not.toHaveBeenCalled();

    // Toggling private project invalidates quick-skip cleanly even without library mutation!
    const proj = await createProject('PrivToggle');
    await saveGitConfig({
      provider: 'github',
      apiBaseUrl: 'https://api.github.com',
      owner: 'alice',
      repo: 'sync',
      branch: 'main',
      pathPrefix: 'dotmark',
      token: 'ghp_123',
      scope: { ...DEFAULT_REMOTE_SYNC_SCOPE, syncBoard: true, syncBookmarks: false, excludePrivateFolders: true },
    });
    expect((await runRemoteSync('git', { storeOverride: store })).status).toBe('synced');
    await setPrivateProject(proj.id, true);
    store.readCalls = 0;
    const afterPrivToggle = await runRemoteSync('git', { source: 'alarm', storeOverride: store });
    expect(afterPrivToggle.status).not.toBe('error');
    expect(store.readCalls).toBeGreaterThan(0);

    // 2. Gitea caches content from peekRevision and serves read() from 304 without re-downloading body.
    resetGitStoreCaches();
    const giteaPayload = '{"gitea":"cached"}';
    const giteaFetch = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        sha: 'gt-sha-1',
        content: Buffer.from(giteaPayload, 'utf8').toString('base64'),
      }), { status: 200, headers: { ETag: '"gt-etag-1"' } }))
      .mockResolvedValueOnce(new Response(null, { status: 304 }));
    vi.stubGlobal('fetch', giteaFetch);
    const giteaStore = createGitBlobStore({
      provider: 'gitea',
      apiBaseUrl: 'https://git.local/api/v1',
      owner: 'team',
      repo: 'sync',
      token: 'tok',
    });
    expect(await giteaStore.peekRevision('dotmark-board-state.json')).toBe('gt-sha-1');
    expect(await giteaStore.read('dotmark-board-state.json')).toEqual({ rev: 'gt-sha-1', content: giteaPayload });
    expect((giteaFetch.mock.calls[1]![1]!.headers as Headers).get('If-None-Match')).toBe('"gt-etag-1"');

    // 3. GitHub blob cache caps entries to 4.
    resetGitStoreCaches();
    let blobIdx = 0;
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (url, init) => {
      const u = String(url);
      if (init?.method === 'POST' && u.endsWith('/git/blobs')) {
        return new Response(JSON.stringify({ sha: `blob-${++blobIdx}` }), { status: 201 });
      }
      if (init?.method === 'POST' && u.endsWith('/git/trees')) {
        return new Response(JSON.stringify({ sha: `tree-${blobIdx}` }), { status: 201 });
      }
      if (init?.method === 'POST' && u.endsWith('/git/commits')) {
        return new Response(JSON.stringify({ sha: `commit-${blobIdx}` }), { status: 201 });
      }
      if (init?.method === 'PATCH' && u.endsWith('/git/refs/heads/main')) {
        return new Response(JSON.stringify({ object: { sha: `commit-${blobIdx}` } }), { status: 200 });
      }
      if (u.includes('/git/commits/')) {
        return new Response(JSON.stringify({ tree: { sha: 'tree-0' } }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    }));
    const ghCacheStore = createGitBlobStore({
      provider: 'github',
      owner: 'alice',
      repo: 'sync',
      branch: 'main',
      token: 'ghp_ok',
    });
    let prevRev = 'commit-0';
    for (let i = 0; i < 6; i += 1) {
      const wr = await ghCacheStore.write('dotmark-board-state.json', `{"i":${i}}`, prevRev);
      expect(wr.ok).toBe(true);
      if (wr.ok) prevRev = wr.newRev;
    }
    expect(getGitBlobCacheStats().githubEntries).toBeLessThanOrEqual(4);

    // 4. Chunked E2EE bytesToBase64 round-trips >100 KB payload accurately.
    const bigPlain = JSON.stringify({ payload: 'E2EE chunked base64 🔒'.repeat(5_000) });
    const enc = await encryptRemotePayload(bigPlain, 'pass-123', { iterations: 10_000 });
    expect(await decryptRemotePayload(enc, 'pass-123')).toBe(bigPlain);
  });
});
