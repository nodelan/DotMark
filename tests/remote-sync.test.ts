import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setPrivateBookmarkFolder, setPrivateProject } from '../src/core/ai';
import { db } from '../src/core/db/database';
import {
  createBoardGroup, createProject, deleteLocalHandle, getBoardSyncSnapshot, getItemNote, getLocalHandle,
  getRemoteSyncSecret, getSavedPage, listBoardGroups, listProjects, moveSavedPagesToGroup,
  saveItemNote, savePage, trackScroll,
} from '../src/core/db/library';
import { resetHlcState } from '../src/core/sync/board-merge';
import { getLocalBookmarksStore, saveLocalBookmarksStore } from '../src/core/sync/bookmark-store';
import { isEncryptedRemotePayload } from '../src/core/sync/e2ee';
import {
  buildPreRemoteSyncBackup, DEFAULT_REMOTE_SYNC_SCOPE, disconnectRemoteProvider, getRemoteSyncConfig,
  getRequiredOriginPattern, inspectRemoteInitialSync, REMOTE_SYNC_CONFIG_HANDLE_ID, runRemoteSync,
  saveGitConfig, saveWebDavConfig, testRemoteConnection,
} from '../src/core/sync/remote-sync';
import {
  REMOTE_BOARD_STATE_FILENAME, REMOTE_BOOKMARKS_STATE_FILENAME,
  type RemoteBlobStore, type RemoteBoardStateFile, type RemoteBookmarksStateFile,
  type RemoteProviderKind, type RemoteRevision, type RemoteTestResult, type RemoteWriteResult,
} from '../src/core/sync/remote-types';

interface StoredBlob {
  rev: string;
  content: string;
}

class MemoryRemoteBlobStore implements RemoteBlobStore {
  readonly kind: RemoteProviderKind;
  readonly files = new Map<string, StoredBlob>();
  revCounter = 0;
  peekCalls = 0;
  readCalls = 0;
  writeCalls = 0;
  onBeforeWrite?: (filename: string, content: string, expectedRev: string | null) => RemoteWriteResult | void;

  constructor(kind: RemoteProviderKind = 'webdav') {
    this.kind = kind;
  }

  seed(filename: string, content: string): string {
    const rev = `rev-${++this.revCounter}`;
    this.files.set(filename, { rev, content });
    return rev;
  }

  async testConnection(): Promise<RemoteTestResult> {
    return { ok: true, status: 200 };
  }

  async peekRevision(filename: string): Promise<string | null> {
    this.peekCalls++;
    return this.files.get(filename)?.rev ?? null;
  }

  async read(filename: string): Promise<RemoteRevision> {
    this.readCalls++;
    const entry = this.files.get(filename);
    return entry ? { rev: entry.rev, content: entry.content } : { rev: null, content: null };
  }

  async write(filename: string, content: string, expectedRev: string | null): Promise<RemoteWriteResult> {
    this.writeCalls++;
    const hookResult = this.onBeforeWrite?.(filename, content, expectedRev);
    if (hookResult) return hookResult;
    const current = this.files.get(filename);
    const currentRev = current?.rev ?? null;
    if (currentRev !== expectedRev) {
      return { ok: false, conflict: true };
    }
    const newRev = `rev-${++this.revCounter}`;
    this.files.set(filename, { rev: newRev, content });
    return { ok: true, newRev };
  }
}

async function resetDb(): Promise<void> {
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
}

async function configureWebDav(overrides: Partial<Parameters<typeof saveWebDavConfig>[0]> = {}) {
  return saveWebDavConfig({
    endpoint: 'https://dav.example.com/dav',
    username: 'alice',
    password: 'secret-password',
    remoteDir: 'DotMark',
    scope: { ...DEFAULT_REMOTE_SYNC_SCOPE },
    ...overrides,
  });
}

describe('remote-sync engine', () => {
  beforeEach(async () => {
    await resetDb();
    vi.unstubAllGlobals();
  });

  afterEach(async () => {
    await resetDb();
    vi.unstubAllGlobals();
  });

  it('persists config metadata separately from secrets and preserves credentials on partial updates', async () => {
    const initial = await getRemoteSyncConfig();
    expect(initial.activeProvider).toBeNull();
    expect(initial.webdav.enabled).toBe(false);
    expect(initial.git.enabled).toBe(false);
    expect((await runRemoteSync('webdav')).status).toBe('not-configured');

    const saved = await configureWebDav({ e2eePassphrase: 'my-passphrase' });
    expect(saved.activeProvider).toBe('webdav');
    expect(saved.webdav.enabled).toBe(true);
    expect(saved.webdav.hasPassword).toBe(true);
    expect(saved.webdav.hasE2eePassphrase).toBe(true);

    // Non-sensitive handle MUST never store password or passphrase.
    const rawHandle = await getLocalHandle<string>(REMOTE_SYNC_CONFIG_HANDLE_ID);
    expect(rawHandle).toBeTruthy();
    expect(rawHandle).not.toContain('secret-password');
    expect(rawHandle).not.toContain('my-passphrase');

    // Saving again without password/passphrase preserves existing secrets.
    await saveWebDavConfig({
      endpoint: 'https://dav.example.com/dav',
      username: 'alice',
      remoteDir: 'DotMark',
      scope: { ...DEFAULT_REMOTE_SYNC_SCOPE, excludePrivateFolders: true },
    });
    const secretAfter = await getRemoteSyncSecret('sync-webdav');
    expect(secretAfter?.password).toBe('secret-password');
    expect(secretAfter?.e2eePassphrase).toBe('my-passphrase');

    // Origin pattern helpers
    expect(getRequiredOriginPattern('webdav', { endpoint: 'https://dav.jianguoyun.com/dav/' }))
      .toBe('https://dav.jianguoyun.com/*');
    expect(getRequiredOriginPattern('git', { gitProvider: 'github' }))
      .toBe('https://api.github.com/*');
    expect(getRequiredOriginPattern('git', { gitProvider: 'gitea', apiBaseUrl: 'https://git.corp.local/api/v1' }))
      .toBe('https://git.corp.local/*');

    // Git config & disconnect
    const gitCfg = await saveGitConfig({
      provider: 'github',
      apiBaseUrl: 'https://api.github.com',
      owner: 'alice',
      repo: 'dotmark-sync',
      branch: 'main',
      pathPrefix: 'dotmark',
      token: 'ghp_test_token',
      scope: { ...DEFAULT_REMOTE_SYNC_SCOPE },
    });
    expect(gitCfg.activeProvider).toBe('git');
    expect(gitCfg.git.hasToken).toBe(true);

    const disconnected = await disconnectRemoteProvider('git');
    expect(disconnected.git.enabled).toBe(false);
    expect(disconnected.git.hasToken).toBe(false);
    expect(await getRemoteSyncSecret('sync-git')).toBeUndefined();
  });

  it('converges Device A and Device B boards bidirectionally, strips scrollY, and preserves note conflict copies', async () => {
    const store = new MemoryRemoteBlobStore('webdav');
    await configureWebDav();

    // Device A creates project + item + note + local scrollY.
    const projA = await createProject('Research');
    const itemA = await savePage({
      url: 'https://example.com/article-1',
      title: 'Article 1',
      summary: 'Summary 1',
      siteName: 'example.com',
      coverUrl: '',
      faviconUrl: '',
    }, projA.id);
    await trackScroll(itemA.id, itemA.url, 1280);
    await saveItemNote(itemA.id, { handwrittenMd: 'Device A note v1', displayMode: 'text' });

    const pushA = await runRemoteSync('webdav', { storeOverride: store });
    expect(pushA.status).toBe('synced');
    expect(pushA.boardPushed).toBe(true);

    // Verify scrollY was strictly stripped from uploaded JSON.
    const uploadedRaw = store.files.get(REMOTE_BOARD_STATE_FILENAME)!.content;
    expect(uploadedRaw).not.toContain('scrollY');
    const uploadedState = JSON.parse(uploadedRaw) as RemoteBoardStateFile;
    expect(uploadedState.items).toHaveLength(1);
    expect('scrollY' in uploadedState.items[0]!).toBe(false);

    // Simulate Device B modifying the same note concurrently and adding a second item.
    const remoteState = JSON.parse(uploadedRaw) as RemoteBoardStateFile;
    const remoteNote = remoteState.notes[0]!;
    const bumpedTime = Math.max(Date.now(), remoteNote.updatedAt) + 5_000;
    const deviceBClock = `${String(bumpedTime).padStart(13, '0')}:0001:dev-device-b`;
    remoteState.notes[0] = {
      ...remoteNote,
      handwrittenMd: 'Device B concurrent edit',
      updatedAt: bumpedTime,
      fieldClock: { ...(remoteNote.fieldClock ?? {}), handwrittenMd: deviceBClock },
    };
    remoteState.items.push({
      id: 'item-from-b',
      entryType: 'webpage',
      url: 'https://example.com/article-2',
      canonicalKey: 'https://example.com/article-2',
      title: 'Article 2 from B',
      summary: 'From B',
      siteName: 'example.com',
      coverUrl: '',
      faviconUrl: '',
      titleEdited: false,
      summaryEdited: false,
      projectId: projA.id,
      readState: 'unread',
      readAt: null,
      sortOrder: 2,
      savedAt: bumpedTime,
      createdAt: bumpedTime,
      updatedAt: bumpedTime,
      archivedAt: null,
      deletedAt: null,
      aiSuggestion: null,
    });
    store.seed(REMOTE_BOARD_STATE_FILENAME, JSON.stringify(remoteState));

    // Device A also edits the same note locally before syncing (true concurrent edit).
    await saveItemNote(itemA.id, { handwrittenMd: 'Device A concurrent edit', displayMode: 'text' });

    const mergeResult = await runRemoteSync('webdav', { storeOverride: store });
    expect(mergeResult.status).toBe('synced');
    expect(mergeResult.boardNoteConflicts).toBe(1);

    // Both articles exist locally; Device A's local scrollY is still preserved; both note versions preserved via conflictCopyMd.
    const item2 = await getSavedPage('item-from-b');
    expect(item2?.title).toBe('Article 2 from B');
    const localItem1 = await getSavedPage(itemA.id);
    expect(localItem1?.scrollY).toBe(1280);

    const mergedNote = await getItemNote(itemA.id);
    expect(mergedNote?.handwrittenMd).toBeTruthy();
    expect(mergedNote?.conflictCopyMd).toBeTruthy();
    const combined = `${mergedNote?.handwrittenMd}\n${mergedNote?.conflictCopyMd}`;
    expect(combined).toContain('Device A concurrent edit');
    expect(combined).toContain('Device B concurrent edit');
  });

  it('retries CAS conflict by re-pulling remote state and merging both devices without data loss', async () => {
    const store = new MemoryRemoteBlobStore('git');
    await saveGitConfig({
      provider: 'github',
      apiBaseUrl: 'https://api.github.com',
      owner: 'alice',
      repo: 'sync-repo',
      branch: 'main',
      pathPrefix: 'dotmark',
      token: 'ghp_123',
      scope: { ...DEFAULT_REMOTE_SYNC_SCOPE },
    });

    const itemA = await savePage({
      url: 'https://example.com/local-a',
      title: 'Local A',
      summary: '',
      siteName: 'example.com',
      coverUrl: '',
      faviconUrl: '',
    }, null);

    // Inject a one-shot CAS conflict: right before Device A's first write, Device B commits item-b!
    let injectedConflict = false;
    store.onBeforeWrite = (filename) => {
      if (filename === REMOTE_BOARD_STATE_FILENAME && !injectedConflict) {
        injectedConflict = true;
        const now = Date.now();
        const concurrentState: RemoteBoardStateFile = {
          schemaVersion: 1,
          syncRootId: 'root-concurrent',
          updatedAt: now,
          updatedBy: 'dev-b',
          tombstoneWatermark: 0,
          projects: [],
          boardGroups: [],
          items: [{
            id: 'item-b',
            entryType: 'webpage',
            url: 'https://example.com/remote-b',
            canonicalKey: 'https://example.com/remote-b',
            title: 'Remote B',
            summary: '',
            siteName: 'example.com',
            coverUrl: '',
            faviconUrl: '',
            titleEdited: false,
            summaryEdited: false,
            projectId: null,
            readState: 'unread',
            readAt: null,
            sortOrder: 1,
            savedAt: now,
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            deletedAt: null,
            aiSuggestion: null,
          }],
          notes: [],
          purges: [],
        };
        store.seed(REMOTE_BOARD_STATE_FILENAME, JSON.stringify(concurrentState));
        return { ok: false, conflict: true };
      }
      return undefined;
    };

    const result = await runRemoteSync('git', { storeOverride: store });
    expect(result.status).toBe('synced');
    expect(result.boardPushed).toBe(true);
    expect(store.writeCalls).toBe(2);
    expect(store.readCalls).toBe(2);

    // Both Device A's item and Device B's item are present locally AND in remote!
    expect(await getSavedPage(itemA.id)).toBeDefined();
    expect(await getSavedPage('item-b')).toBeDefined();
    const finalRemote = JSON.parse(store.files.get(REMOTE_BOARD_STATE_FILENAME)!.content) as RemoteBoardStateFile;
    const keys = finalRemote.items.map(i => i.canonicalKey).sort();
    expect(keys).toEqual(['https://example.com/local-a', 'https://example.com/remote-b']);
  });

  it('encrypts/decrypts payloads with E2EE and aborts cleanly without overwriting remote on wrong or missing passphrase', async () => {
    const store = new MemoryRemoteBlobStore('webdav');
    await configureWebDav({
      e2eePassphrase: 'correct-horse-battery-staple',
      scope: { ...DEFAULT_REMOTE_SYNC_SCOPE, e2eeEnabled: true },
    });

    await savePage({
      url: 'https://secret.example.com/doc',
      title: 'Top Secret Doc',
      summary: 'Confidential summary',
      siteName: 'secret.example.com',
      coverUrl: '',
      faviconUrl: '',
    }, null);

    const pushRes = await runRemoteSync('webdav', { storeOverride: store });
    expect(pushRes.status).toBe('synced');

    const rawCiphertext = store.files.get(REMOTE_BOARD_STATE_FILENAME)!.content;
    expect(isEncryptedRemotePayload(rawCiphertext)).toBe(true);
    expect(rawCiphertext).not.toContain('Top Secret Doc');
    expect(rawCiphertext).not.toContain('secret.example.com');
    const revAfterPush = store.files.get(REMOTE_BOARD_STATE_FILENAME)!.rev;

    // Device B without passphrase: must abort with E2EE_PASSPHRASE_REQUIRED and NEVER overwrite remote (including mode: 'local').
    await resetDb();
    await configureWebDav({
      scope: { ...DEFAULT_REMOTE_SYNC_SCOPE, e2eeEnabled: false },
    });
    const writesBefore = store.writeCalls;
    const missingPassRes = await runRemoteSync('webdav', { storeOverride: store });
    expect(missingPassRes.status).toBe('error');
    expect(missingPassRes.error).toBe('E2EE_PASSPHRASE_REQUIRED');
    expect(store.writeCalls).toBe(writesBefore);
    expect(store.files.get(REMOTE_BOARD_STATE_FILENAME)!.rev).toBe(revAfterPush);

    const missingPassLocalModeRes = await runRemoteSync('webdav', { mode: 'local', storeOverride: store });
    expect(missingPassLocalModeRes.status).toBe('error');
    expect(missingPassLocalModeRes.error).toBe('E2EE_PASSPHRASE_REQUIRED');
    expect(store.writeCalls).toBe(writesBefore);
    expect(store.files.get(REMOTE_BOARD_STATE_FILENAME)!.rev).toBe(revAfterPush);

    // Device B with WRONG passphrase: must abort with E2EE_DECRYPT_FAILED and NEVER overwrite remote (including mode: 'local').
    await configureWebDav({
      e2eePassphrase: 'wrong-passphrase',
      scope: { ...DEFAULT_REMOTE_SYNC_SCOPE, e2eeEnabled: true },
    });
    const wrongPassRes = await runRemoteSync('webdav', { storeOverride: store });
    expect(wrongPassRes.status).toBe('error');
    expect(wrongPassRes.error).toBe('E2EE_DECRYPT_FAILED');
    expect(store.writeCalls).toBe(writesBefore);
    expect(store.files.get(REMOTE_BOARD_STATE_FILENAME)!.rev).toBe(revAfterPush);

    const wrongPassLocalModeRes = await runRemoteSync('webdav', { mode: 'local', storeOverride: store });
    expect(wrongPassLocalModeRes.status).toBe('error');
    expect(wrongPassLocalModeRes.error).toBe('E2EE_DECRYPT_FAILED');
    expect(store.writeCalls).toBe(writesBefore);
    expect(store.files.get(REMOTE_BOARD_STATE_FILENAME)!.rev).toBe(revAfterPush);

    // Device B with CORRECT passphrase: decrypts and pulls the item cleanly.
    await configureWebDav({
      e2eePassphrase: 'correct-horse-battery-staple',
      scope: { ...DEFAULT_REMOTE_SYNC_SCOPE, e2eeEnabled: true },
    });
    const okRes = await runRemoteSync('webdav', { storeOverride: store });
    expect(okRes.status).toBe('synced');
    const snapshotB = await getBoardSyncSnapshot();
    expect(snapshotB.items.some(i => i.title === 'Top Secret Doc')).toBe(true);
  });

  it('excludes private projects/groups/items/notes from upload and never deletes local private data on pull', async () => {
    const store = new MemoryRemoteBlobStore('webdav');
    await configureWebDav({
      scope: { ...DEFAULT_REMOTE_SYNC_SCOPE, excludePrivateFolders: true },
    });

    const publicProject = await createProject('Public Board');
    const privateProject = await createProject('Private Vault');
    await setPrivateProject(privateProject.id, true);

    const privateGroup = await createBoardGroup(privateProject.id, 'Secret Group');
    const publicItem = await savePage({
      url: 'https://public.example.com/page',
      title: 'Public Page',
      summary: '',
      siteName: 'public.example.com',
      coverUrl: '',
      faviconUrl: '',
    }, publicProject.id);
    const privateItem = await savePage({
      url: 'https://private.example.com/diary',
      title: 'Private Diary',
      summary: 'Do not upload',
      siteName: 'private.example.com',
      coverUrl: '',
      faviconUrl: '',
    }, privateProject.id);
    await moveSavedPagesToGroup([privateItem.id], privateGroup.id);
    await saveItemNote(privateItem.id, { handwrittenMd: 'Super secret note', displayMode: 'text' });

    const syncRes = await runRemoteSync('webdav', { storeOverride: store });
    expect(syncRes.status).toBe('synced');

    // Uploaded payload MUST contain public project/item and ZERO private project/group/item/note data.
    const uploadedRaw = store.files.get(REMOTE_BOARD_STATE_FILENAME)!.content;
    expect(uploadedRaw).toContain('Public Board');
    expect(uploadedRaw).toContain('Public Page');
    expect(uploadedRaw).not.toContain('Private Vault');
    expect(uploadedRaw).not.toContain('Secret Group');
    expect(uploadedRaw).not.toContain('Private Diary');
    expect(uploadedRaw).not.toContain('Super secret note');

    // Now simulate remote adding a new public item and pulling back to local:
    // local private project/group/item/note MUST stay 100% intact!
    const remoteState = JSON.parse(uploadedRaw) as RemoteBoardStateFile;
    const now = Date.now() + 2_000;
    remoteState.items.push({
      id: 'remote-pub-2',
      entryType: 'webpage',
      url: 'https://public.example.com/page-2',
      canonicalKey: 'https://public.example.com/page-2',
      title: 'Public Page 2',
      summary: '',
      siteName: 'public.example.com',
      coverUrl: '',
      faviconUrl: '',
      titleEdited: false,
      summaryEdited: false,
      projectId: publicProject.id,
      readState: 'unread',
      readAt: null,
      sortOrder: 2,
      savedAt: now,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      deletedAt: null,
      aiSuggestion: null,
    });
    store.seed(REMOTE_BOARD_STATE_FILENAME, JSON.stringify(remoteState));

    const pullRes = await runRemoteSync('webdav', { storeOverride: store });
    expect(pullRes.status).toBe('synced');

    expect(await getSavedPage(publicItem.id)).toBeDefined();
    expect(await getSavedPage('remote-pub-2')).toBeDefined();
    expect((await listProjects()).some(p => p.id === privateProject.id)).toBe(true);
    expect((await listBoardGroups(privateProject.id)).some(g => g.id === privateGroup.id)).toBe(true);
    expect((await getSavedPage(privateItem.id))?.title).toBe('Private Diary');
    expect((await getItemNote(privateItem.id))?.handwrittenMd).toBe('Super secret note');

    // Even a remote-overwrite pull (mode: 'remote') MUST preserve local private projects/groups/items/notes.
    const remoteOverwriteRes = await runRemoteSync('webdav', { mode: 'remote', storeOverride: store });
    expect(remoteOverwriteRes.status).not.toBe('error');
    expect((await listProjects()).some(p => p.id === privateProject.id)).toBe(true);
    expect((await listBoardGroups(privateProject.id)).some(g => g.id === privateGroup.id)).toBe(true);
    expect((await getSavedPage(privateItem.id))?.title).toBe('Private Diary');
    expect((await getItemNote(privateItem.id))?.handwrittenMd).toBe('Super secret note');
  });

  it('syncs bookmarks domain in isolation without touching board tables or leaking chromeBookmarkId/notes/private folders', async () => {
    const store = new MemoryRemoteBlobStore('webdav');
    const now = Date.now();

    // Stub chrome.bookmarks with a private folder so excludePrivateFolders filters bookmarks too.
    vi.stubGlobal('chrome', {
      bookmarks: {
        getTree: async () => [{
          id: '0',
          title: '',
          children: [{
            id: '1',
            title: 'Bookmarks bar',
            folderType: 'bookmarks-bar',
            children: [
              { id: 'bm-pub', title: 'Public BM', url: 'https://pub-bm.example.com/' },
              {
                id: 'folder-priv',
                title: 'Private BM Folder',
                children: [{ id: 'bm-priv', title: 'Private BM', url: 'https://priv-bm.example.com/' }],
              },
            ],
          }],
        }],
      },
      permissions: {
        contains: async () => false, // keep runBookmarkSync browser projection off to test pure store convergence
      },
    });
    await setPrivateBookmarkFolder('folder-priv', true);

    // Seed a board item + note (syncBoard is FALSE, so board must NEVER be touched or uploaded).
    const boardItem = await savePage({
      url: 'https://board-only.example.com/',
      title: 'Board Only Item',
      summary: '',
      siteName: 'board-only.example.com',
      coverUrl: '',
      faviconUrl: '',
    }, null);
    await saveItemNote(boardItem.id, { handwrittenMd: 'Board secret note', displayMode: 'text' });

    await saveLocalBookmarksStore({
      updatedAt: now,
      bookmarks: [
        {
          id: 'loc-pub-1',
          title: 'Public BM',
          url: 'https://pub-bm.example.com/',
          canonicalKey: 'https://pub-bm.example.com/',
          rootFolder: 'bookmarks-bar',
          folderPath: [],
          addedAt: now,
          updatedAt: now,
          deletedAt: null,
          chromeBookmarkId: 'bm-pub',
          lastSyncedVersion: 3,
        },
        {
          id: 'loc-priv-1',
          title: 'Private BM',
          url: 'https://priv-bm.example.com/',
          canonicalKey: 'https://priv-bm.example.com/',
          rootFolder: 'bookmarks-bar',
          folderPath: ['Private BM Folder'],
          addedAt: now,
          updatedAt: now,
          deletedAt: null,
          chromeBookmarkId: 'bm-priv',
        },
      ],
    });

    // Seed a remote bookmark from another device.
    const remoteBmFile: RemoteBookmarksStateFile = {
      schemaVersion: 1,
      syncRootId: 'bm-root-1',
      updatedAt: now + 1000,
      updatedBy: 'dev-other',
      tombstoneWatermark: 0,
      store: {
        updatedAt: now + 1000,
        bookmarks: [{
          id: 'rem-bm-2',
          title: 'Remote BM',
          url: 'https://remote-bm.example.com/',
          canonicalKey: 'https://remote-bm.example.com/',
          rootFolder: 'other',
          folderPath: ['Reading'],
          addedAt: now + 1000,
          updatedAt: now + 1000,
          deletedAt: null,
          updatedBy: 'dev-other',
          syncVersion: 1,
        }],
      },
    };
    store.seed(REMOTE_BOOKMARKS_STATE_FILENAME, JSON.stringify(remoteBmFile));

    await configureWebDav({
      scope: {
        syncBoard: false,
        syncBookmarks: true,
        excludePrivateFolders: true,
        e2eeEnabled: false,
        autoSync: true,
      },
    });

    const result = await runRemoteSync('webdav', { storeOverride: store });
    expect(result.status).toBe('synced');
    expect(result.bookmarksPulled).toBe(1);
    expect(result.bookmarksPushed).toBe(true);

    // Strict domain isolation: board state file was NEVER written, board item untouched.
    expect(store.files.has(REMOTE_BOARD_STATE_FILENAME)).toBe(false);
    expect((await getSavedPage(boardItem.id))?.title).toBe('Board Only Item');

    // Uploaded bookmarks file NEVER contains chromeBookmarkId, lastSyncedVersion, board notes, or private folder bookmarks.
    const uploadedBmRaw = store.files.get(REMOTE_BOOKMARKS_STATE_FILENAME)!.content;
    expect(uploadedBmRaw).not.toContain('chromeBookmarkId');
    expect(uploadedBmRaw).not.toContain('lastSyncedVersion');
    expect(uploadedBmRaw).not.toContain('Board secret note');
    expect(uploadedBmRaw).not.toContain('Private BM');
    expect(uploadedBmRaw).toContain('Public BM');
    expect(uploadedBmRaw).toContain('Remote BM');

    // Local store now has both Public BM, Remote BM, AND untouched Private BM!
    const localAfter = await getLocalBookmarksStore();
    const titles = localAfter.bookmarks.filter(b => b.deletedAt === null).map(b => b.title).sort();
    expect(titles).toEqual(['Private BM', 'Public BM', 'Remote BM']);
  });

  it('detects initial sync conflict (needsChoice), generates pre-sync backups, and supports remote/local overwrite modes', async () => {
    const store = new MemoryRemoteBlobStore('webdav');
    await configureWebDav();

    const localItem = await savePage({
      url: 'https://local.example.com/one',
      title: 'Local Only',
      summary: '',
      siteName: 'local.example.com',
      coverUrl: '',
      faviconUrl: '',
    }, null);

    const now = Date.now();
    const remoteState: RemoteBoardStateFile = {
      schemaVersion: 1,
      syncRootId: 'remote-root-xyz',
      updatedAt: now,
      updatedBy: 'dev-other',
      tombstoneWatermark: 0,
      projects: [],
      boardGroups: [],
      items: [{
        id: 'remote-only-id',
        entryType: 'webpage',
        url: 'https://remote.example.com/two',
        canonicalKey: 'https://remote.example.com/two',
        title: 'Remote Only',
        summary: '',
        siteName: 'remote.example.com',
        coverUrl: '',
        faviconUrl: '',
        titleEdited: false,
        summaryEdited: false,
        projectId: null,
        readState: 'unread',
        readAt: null,
        sortOrder: 1,
        savedAt: now,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        deletedAt: null,
        aiSuggestion: null,
      }],
      notes: [],
      purges: [],
    };
    store.seed(REMOTE_BOARD_STATE_FILENAME, JSON.stringify(remoteState));

    // Inspect initial sync: both sides have data and not yet connected -> needsChoice = true!
    const inspect = await inspectRemoteInitialSync('webdav', store);
    expect(inspect.needsChoice).toBe(true);
    expect(inspect.localBoardCounts.items).toBe(1);
    expect(inspect.remoteBoardCounts.items).toBe(1);
    expect(inspect.remoteEncrypted).toBe(false);

    // Pre-sync backup before overwriting local ('remote' mode) backs up local data.
    const backupBeforeRemote = await buildPreRemoteSyncBackup('webdav', 'remote', store);
    expect(backupBeforeRemote.boardJson).toContain('Local Only');
    expect(backupBeforeRemote.boardJson).not.toContain('Remote Only');

    // Pre-sync backup before overwriting remote ('local' mode) backs up remote data.
    const backupBeforeLocal = await buildPreRemoteSyncBackup('webdav', 'local', store);
    expect(backupBeforeLocal.boardJson).toContain('Remote Only');
    expect(backupBeforeLocal.boardJson).not.toContain('Local Only');

    // Execute mode: 'remote' -> local replaced with remote.
    const remoteWins = await runRemoteSync('webdav', { mode: 'remote', storeOverride: store });
    expect(remoteWins.status).toBe('synced');
    expect(await getSavedPage(localItem.id)).toBeUndefined();
    expect((await getSavedPage('remote-only-id'))?.title).toBe('Remote Only');

    // Add a new local item and execute mode: 'local' -> remote overwritten with local.
    await db.items.clear();
    await savePage({
      url: 'https://fresh-local.example.com/',
      title: 'Fresh Local Authoritative',
      summary: '',
      siteName: 'fresh-local.example.com',
      coverUrl: '',
      faviconUrl: '',
    }, null);
    const localWins = await runRemoteSync('webdav', { mode: 'local', storeOverride: store });
    expect(localWins.status).toBe('synced');
    expect(localWins.boardPushed).toBe(true);
    const finalRemote = JSON.parse(store.files.get(REMOTE_BOARD_STATE_FILENAME)!.content) as RemoteBoardStateFile;
    expect(finalRemote.items.map(i => i.title)).toEqual(['Fresh Local Authoritative']);
  });

  it('quick-skips on alarm poll when peekRevision matches lastBoardRev with zero read() calls', async () => {
    const store = new MemoryRemoteBlobStore('webdav');
    await configureWebDav();

    expect((await testRemoteConnection('webdav', store)).ok).toBe(true);

    await savePage({
      url: 'https://quickskip.example.com/',
      title: 'Quick Skip Item',
      summary: '',
      siteName: 'quickskip.example.com',
      coverUrl: '',
      faviconUrl: '',
    }, null);

    const first = await runRemoteSync('webdav', { source: 'manual', storeOverride: store });
    expect(first.status).toBe('synced');

    // Reset counters and trigger an alarm poll with no local or remote changes.
    store.peekCalls = 0;
    store.readCalls = 0;
    store.writeCalls = 0;

    const alarmSkip = await runRemoteSync('webdav', { source: 'alarm', storeOverride: store });
    expect(alarmSkip.status).toBe('unchanged');
    expect(store.peekCalls).toBe(1);
    expect(store.readCalls).toBe(0);
    expect(store.writeCalls).toBe(0);

    // If remote revision changes, alarm poll DOES perform a read().
    const current = JSON.parse(store.files.get(REMOTE_BOARD_STATE_FILENAME)!.content) as RemoteBoardStateFile;
    store.seed(REMOTE_BOARD_STATE_FILENAME, JSON.stringify({ ...current, updatedAt: Date.now() + 5000 }));
    const alarmPull = await runRemoteSync('webdav', { source: 'alarm', storeOverride: store });
    expect(alarmPull.status).toBe('unchanged');
    expect(store.readCalls).toBe(1);
  });

  it('does not create false note conflict copies on single-device edits, legacy upgrades, or sequential multi-device edits, while preserving true concurrent conflicts', async () => {
    const store = new MemoryRemoteBlobStore('git');
    await saveGitConfig({
      provider: 'github',
      apiBaseUrl: 'https://api.github.com',
      owner: 'alice',
      repo: 'dotmark-sync',
      branch: 'main',
      pathPrefix: 'dotmark',
      token: 'ghp_test',
      scope: { ...DEFAULT_REMOTE_SYNC_SCOPE, syncBoard: true, syncBookmarks: false },
    });

    const item = await savePage({
      url: 'https://github.com/nodelan/DotMark',
      title: 'DotMark',
      summary: '',
      siteName: 'github.com',
      coverUrl: '',
      faviconUrl: '',
    }, null);
    await saveItemNote(item.id, { handwrittenMd: '## 核心摘要\n\n第一版笔记内容。', displayMode: 'text' });

    // 1. Initial push to Git
    const s1 = await runRemoteSync('git', { storeOverride: store });
    expect(s1.status).toBe('synced');
    expect(s1.boardNoteConflicts).toBe(0);

    // 2. Edit same note locally on same device and sync again -> MUST NOT produce conflictCopyMd!
    await saveItemNote(item.id, { handwrittenMd: '## 核心摘要\n\n第二版笔记内容（单设备修改）。', displayMode: 'text' });
    const s2 = await runRemoteSync('git', { storeOverride: store });
    expect(s2.status).toBe('synced');
    expect(s2.boardNoteConflicts).toBe(0);
    expect(s2.boardPushed).toBe(true);
    const afterS2 = await getItemNote(item.id);
    expect(afterS2?.handwrittenMd).toBe('## 核心摘要\n\n第二版笔记内容（单设备修改）。');
    expect(afterS2?.conflictCopyMd ?? null).toBeNull();

    // 3. Upgrade resilience: wipe local baseline handle (simulating upgrade from v1.4.2), edit again -> same-device HLC causality still prevents false conflict!
    await deleteLocalHandle('remote-sync-note-baselines-git');
    await saveItemNote(item.id, { handwrittenMd: '## 核心摘要\n\n第三版笔记内容（升级后无基线兜底）。', displayMode: 'text' });
    const s3 = await runRemoteSync('git', { storeOverride: store });
    expect(s3.status).toBe('synced');
    expect(s3.boardNoteConflicts).toBe(0);
    const afterS3 = await getItemNote(item.id);
    expect(afterS3?.handwrittenMd).toBe('## 核心摘要\n\n第三版笔记内容（升级后无基线兜底）。');
    expect(afterS3?.conflictCopyMd ?? null).toBeNull();

    // 4. Sequential edit from Device B: remote advances with Device B's HLC while local is unchanged at baseline -> adopts Device B cleanly with 0 conflicts!
    const remoteState = JSON.parse(store.files.get(REMOTE_BOARD_STATE_FILENAME)!.content) as RemoteBoardStateFile;
    const remoteNote = remoteState.notes.find(n => n.itemId === item.id)!;
    const devBTs = Date.now() + 5000;
    const devBClock = `${String(devBTs).padStart(13, '0')}:0001:dev-b`;
    remoteState.notes = remoteState.notes.map(n => (n.id === remoteNote.id ? {
      ...n,
      handwrittenMd: '## 核心摘要\n\n第四版笔记内容（设备 B 顺序修改）。',
      updatedAt: devBTs,
      fieldClock: { ...(n.fieldClock ?? {}), handwrittenMd: devBClock },
    } : n));
    store.seed(REMOTE_BOARD_STATE_FILENAME, JSON.stringify({ ...remoteState, updatedAt: devBTs, updatedBy: 'dev-b' }));

    const s4 = await runRemoteSync('git', { storeOverride: store });
    expect(s4.status).toBe('synced');
    expect(s4.boardNoteConflicts).toBe(0);
    const afterS4 = await getItemNote(item.id);
    expect(afterS4?.handwrittenMd).toBe('## 核心摘要\n\n第四版笔记内容（设备 B 顺序修改）。');
    expect(afterS4?.conflictCopyMd ?? null).toBeNull();

    // 5. True concurrent offline edits by Device A and Device B from the same V4 baseline -> MUST still preserve conflictCopyMd (zero data loss)!
    await saveItemNote(item.id, { handwrittenMd: '## 核心摘要\n\n设备 A 离线修改。', displayMode: 'text' });
    const concurrentState = JSON.parse(store.files.get(REMOTE_BOARD_STATE_FILENAME)!.content) as RemoteBoardStateFile;
    const devBTs2 = Date.now() + 20_000;
    const devBClock2 = `${String(devBTs2).padStart(13, '0')}:0002:dev-b`;
    concurrentState.notes = concurrentState.notes.map(n => (n.id === remoteNote.id ? {
      ...n,
      handwrittenMd: '## 核心摘要\n\n设备 B 离线并发修改。',
      updatedAt: devBTs2,
      fieldClock: { ...(n.fieldClock ?? {}), handwrittenMd: devBClock2 },
    } : n));
    store.seed(REMOTE_BOARD_STATE_FILENAME, JSON.stringify({ ...concurrentState, updatedAt: devBTs2, updatedBy: 'dev-b' }));

    const s5 = await runRemoteSync('git', { storeOverride: store });
    expect(s5.status).toBe('synced');
    expect(s5.boardNoteConflicts).toBe(1);
    const afterS5 = await getItemNote(item.id);
    expect(afterS5?.handwrittenMd).toBe('## 核心摘要\n\n设备 B 离线并发修改。');
    expect(afterS5?.conflictCopyMd).toContain('设备 A 离线修改');
  });
});
