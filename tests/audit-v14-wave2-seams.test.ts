import 'fake-indexeddb/auto';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseHTML } from 'linkedom';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getPrivateBookmarkFolderIds, setPrivateBookmarkFolder, setPrivateProject,
} from '../src/core/ai/privacy-folders';
import { emitLibraryMutated, listPurgeTombstones } from '../src/core/db/clock';
import { db } from '../src/core/db/database';
import {
  cleanupTrashedPages, createBoardGroup, createProject, permanentlyDeleteSavedPages, replaceLibraryData,
  savePage, savePageWithNote, trashSavedPage,
} from '../src/core/db/library';
import * as privacyLock from '../src/core/privacy-lock';
import { enablePrivacyLock, lockPrivacyMode, resetPrivacyLockSessionMemory } from '../src/core/privacy-lock';
import { resetHlcState } from '../src/core/sync/board-merge';
import * as obsidianModule from '../src/core/sync/obsidian';
import { initObsidianAutoSyncLazy } from '../src/core/sync/obsidian-auto-sync-client';
import { getLocalBoardEpoch, getLocalBookmarksEpoch } from '../src/core/sync/remote-auto-sync-client';
import {
  DEFAULT_REMOTE_SYNC_SCOPE, getRemoteSyncConfig, resetRemoteAutoSyncState, runRemoteSync, saveGitConfig,
  saveWebDavConfig,
} from '../src/core/sync/remote-sync';
import {
  REMOTE_BOARD_STATE_FILENAME, REMOTE_BOOKMARKS_STATE_FILENAME,
  type RemoteBlobStore, type RemoteBookmarksStateFile, type RemoteProviderKind, type RemoteRevision,
  type RemoteTestResult, type RemoteWriteResult,
} from '../src/core/sync/remote-types';
import { LIBRARY_CHANGED_MESSAGE } from '../src/core/sync/shared';
import background from '../src/entrypoints/background';
import { SettingsCollection } from '../src/ui/settings-collection';
import { SettingsRemoteConfigExportModal } from '../src/ui/settings-remote-config-export-modal';
import { SettingsRemoteSyncTab } from '../src/ui/settings-remote-sync';
import { SettingsProjectBoards } from '../src/ui/settings-sync-methods';

class MemoryRemoteStore implements RemoteBlobStore {
  readonly kind: RemoteProviderKind = 'webdav';
  readonly files = new Map<string, { rev: string; content: string }>();
  seq = 0;
  writeCalls = 0;

  async testConnection(): Promise<RemoteTestResult> {
    return { ok: true, status: 200 };
  }

  async peekRevision(filename: string): Promise<string | null> {
    return this.files.get(filename)?.rev ?? null;
  }

  async read(filename: string): Promise<RemoteRevision> {
    const entry = this.files.get(filename);
    return entry ? { rev: entry.rev, content: entry.content } : { rev: null, content: null };
  }

  async write(filename: string, content: string, expectedRev: string | null): Promise<RemoteWriteResult> {
    this.writeCalls += 1;
    const current = this.files.get(filename);
    if ((current?.rev ?? null) !== expectedRev) return { ok: false, conflict: true };
    const newRev = `rev-${++this.seq}`;
    this.files.set(filename, { rev: newRev, content });
    return { ok: true, newRev };
  }
}

function pageMeta(url: string, title: string) {
  return { url, title, summary: '', siteName: 'example.com', coverUrl: '', faviconUrl: '' };
}

async function clearDb() {
  await Promise.all([
    db.projects.clear(),
    db.boardGroups.clear(),
    db.items.clear(),
    db.notes.clear(),
    db.settings.clear(),
    db.bookmarkMap.clear(),
    db.localHandles.clear(),
    db.localSecrets.clear(),
    db.outbox.clear(),
    db.diagnostics.clear(),
  ]);
  resetHlcState();
  resetRemoteAutoSyncState();
  resetPrivacyLockSessionMemory();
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

describe('Wave 2 cross-layer seam regressions', () => {
  it('stamps PurgeTombstone.isPrivate on permanent delete, trash cleanup, and replaceLibraryData and excludes private tombstones from remote upload', async () => {
    const privateProj = await createProject('Private Vault');
    const publicProj = await createProject('Public Board');
    await setPrivateProject(privateProj.id, true);

    const { item: privItem, note: privNote } = await savePageWithNote(
      pageMeta('https://secret-purge.example/vault-doc', 'Secret Purge Doc'),
      { handwrittenMd: 'Private confidential note', displayMode: 'text' },
      privateProj.id,
    );
    const { item: pubItem, note: pubNote } = await savePageWithNote(
      pageMeta('https://public-purge.example/open-doc', 'Public Purge Doc'),
      { handwrittenMd: 'Public note', displayMode: 'text' },
      publicProj.id,
    );

    await trashSavedPage(privItem.id);
    await trashSavedPage(pubItem.id);
    await permanentlyDeleteSavedPages([privItem.id, pubItem.id]);

    // 1. Tombstones read via listPurgeTombstones() preserve isPrivate: true for private items & notes only.
    const tombstones = await listPurgeTombstones();
    const privItemTomb = tombstones.find(t => t.entity === 'items' && t.id === privItem.id);
    const privNoteTomb = tombstones.find(t => t.entity === 'notes' && t.id === privNote.id);
    const pubItemTomb = tombstones.find(t => t.entity === 'items' && t.id === pubItem.id);
    const pubNoteTomb = tombstones.find(t => t.entity === 'notes' && t.id === pubNote.id);

    expect(privItemTomb?.isPrivate).toBe(true);
    expect(privNoteTomb?.isPrivate).toBe(true);
    expect(pubItemTomb?.isPrivate).toBeUndefined();
    expect(pubNoteTomb?.isPrivate).toBeUndefined();

    // 2. Remote sync with excludePrivateFolders=true must strip private tombstones (and their canonicalKey) from upload.
    const store = new MemoryRemoteStore();
    await saveWebDavConfig({
      endpoint: 'https://dav.example.com/dav',
      username: 'alice',
      password: 'pw',
      remoteDir: 'DotMark',
      scope: { ...DEFAULT_REMOTE_SYNC_SCOPE, syncBoard: true, syncBookmarks: false, excludePrivateFolders: true },
    });
    const syncRes = await runRemoteSync('webdav', { storeOverride: store });
    expect(syncRes.status).toBe('synced');
    const uploaded = store.files.get(REMOTE_BOARD_STATE_FILENAME)!.content;
    expect(uploaded).not.toContain('secret-purge.example');
    expect(uploaded).not.toContain(privItem.id);
    expect(uploaded).not.toContain(privNote.id);
    expect(uploaded).toContain('public-purge.example/open-doc');

    // Local tombstones must retain the private purge entries after remote sync reattaches them.
    const afterSync = await listPurgeTombstones();
    expect(afterSync.find(t => t.entity === 'items' && t.id === privItem.id)?.isPrivate).toBe(true);
    expect(afterSync.find(t => t.entity === 'notes' && t.id === privNote.id)?.isPrivate).toBe(true);

    // 3. cleanupTrashedPages(0) also stamps isPrivate: true for trashed items in private projects.
    const privCleanupItem = await savePage(
      pageMeta('https://secret-cleanup.example/auto-purged', 'Auto Purged Secret'),
      privateProj.id,
    );
    await trashSavedPage(privCleanupItem.id);
    expect(await cleanupTrashedPages(0)).toBe(1);
    const afterCleanup = await listPurgeTombstones();
    expect(afterCleanup.find(t => t.entity === 'items' && t.id === privCleanupItem.id)?.isPrivate).toBe(true);

    // 4. replaceLibraryData stamps isPrivate: true on cleared private projects, groups, items, and notes.
    const privGroup = await createBoardGroup(privateProj.id, 'Secret Sub');
    const { item: replacedPrivItem, note: replacedPrivNote } = await savePageWithNote(
      pageMeta('https://secret-replace.example/wiped', 'Replaced Secret'),
      { handwrittenMd: 'Secret replaced note', displayMode: 'text' },
      privateProj.id,
    );
    await replaceLibraryData({ projects: [], boardGroups: [], items: [], notes: [] });
    const afterReplace = await listPurgeTombstones();
    expect(afterReplace.find(t => t.entity === 'projects' && t.id === privateProj.id)?.isPrivate).toBe(true);
    expect(afterReplace.find(t => t.entity === 'boardGroups' && t.id === privGroup.id)?.isPrivate).toBe(true);
    expect(afterReplace.find(t => t.entity === 'items' && t.id === replacedPrivItem.id)?.isPrivate).toBe(true);
    expect(afterReplace.find(t => t.entity === 'notes' && t.id === replacedPrivNote.id)?.isPrivate).toBe(true);
    expect(afterReplace.find(t => t.entity === 'projects' && t.id === publicProj.id)?.isPrivate).toBeUndefined();
  });

  it('couples setPrivateProject and setPrivateBookmarkFolder toggles to remote sync local epochs', async () => {
    const proj = await createProject('Toggle Board');
    const boardBefore = await getLocalBoardEpoch();
    await setPrivateProject(proj.id, true);
    const boardAfterEnable = await getLocalBoardEpoch();
    expect(boardAfterEnable).toBeTruthy();
    expect(boardAfterEnable).not.toBe(boardBefore);

    // No-op repeat call does not needlessly bump epoch.
    await setPrivateProject(proj.id, true);
    expect(await getLocalBoardEpoch()).toBe(boardAfterEnable);

    await setPrivateProject(proj.id, false);
    const boardAfterDisable = await getLocalBoardEpoch();
    expect(boardAfterDisable).not.toBe(boardAfterEnable);

    const bmBefore = await getLocalBookmarksEpoch();
    await setPrivateBookmarkFolder('folder-secret-1', true);
    const bmAfterEnable = await getLocalBookmarksEpoch();
    expect(bmAfterEnable).toBeTruthy();
    expect(bmAfterEnable).not.toBe(bmBefore);

    await setPrivateBookmarkFolder('folder-secret-1', false);
    const bmAfterDisable = await getLocalBookmarksEpoch();
    expect(bmAfterDisable).not.toBe(bmAfterEnable);

    // End-to-end: after initial remote sync with proj private, making proj public bumps localBoardEpoch
    // so the next auto-sync does NOT quick-skip and uploads the newly public project & item.
    const store = new MemoryRemoteStore();
    await saveWebDavConfig({
      endpoint: 'https://dav.example.com/dav',
      username: 'alice',
      password: 'pw',
      remoteDir: 'DotMark',
      scope: { ...DEFAULT_REMOTE_SYNC_SCOPE, syncBoard: true, syncBookmarks: false, excludePrivateFolders: true },
    });
    await setPrivateProject(proj.id, true);
    await savePage(pageMeta('https://toggle-sync.example/item', 'Toggle Sync Item'), proj.id);
    expect((await runRemoteSync('webdav', { storeOverride: store })).status).toBe('synced');
    expect(store.files.get(REMOTE_BOARD_STATE_FILENAME)!.content).not.toContain('toggle-sync.example/item');

    const writesAfterInitial = store.writeCalls;
    // Turn OFF privacy on proj -> localBoardEpoch bumps -> auto-sync must NOT quick-skip and uploads the item!
    await setPrivateProject(proj.id, false);
    const autoAfterToggle = await runRemoteSync('webdav', { source: 'auto', storeOverride: store });
    expect(autoAfterToggle.status).toBe('synced');
    expect(store.writeCalls).toBe(writesAfterInitial + 1);
    expect(store.files.get(REMOTE_BOARD_STATE_FILENAME)!.content).toContain('toggle-sync.example/item');
  });

  it('waits on privacyLock.loaded in SettingsRemoteConfigExportModal so it never flashes Setup controls while hydrating', async () => {
    await enablePrivacyLock('pw-verify-99', 15, { iterations: 10_000 });

    const { document, window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
    vi.stubGlobal('window', window);
    vi.stubGlobal('document', document);
    vi.stubGlobal('HTMLElement', window.HTMLElement);
    vi.stubGlobal('Element', window.Element);
    vi.stubGlobal('Node', window.Node);
    vi.stubGlobal('navigator', { language: 'en', platform: 'MacIntel' });
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

    let resolveCore!: (value: privacyLock.PrivacyLockCoreState) => void;
    const pendingCore = new Promise<privacyLock.PrivacyLockCoreState>(resolve => { resolveCore = resolve; });
    vi.spyOn(privacyLock, 'readPrivacyLockCoreState').mockImplementation(() => pendingCore);

    const root = createRoot(document.getElementById('root')!);
    try {
      await act(async () => {
        root.render(createElement(SettingsRemoteConfigExportModal, {
          pending: {
            provider: 'webdav',
            targetLabel: 'WebDAV',
            draft: { endpoint: 'https://dav.example/dav', username: 'alice', remoteDir: 'DotMark' },
          },
          locale: 'en',
          onCopied: vi.fn(),
          onClose: vi.fn(),
        }));
      });

      // While hydrating (!loaded), modal MUST show loading state and MUST NOT flash Setup password fields.
      expect(document.querySelector('[data-testid="remote-export-loading"]')).not.toBeNull();
      expect(document.querySelector('[data-testid="remote-export-new-password-input"]')).toBeNull();
      expect(document.querySelector('[data-testid="remote-export-confirm-password-input"]')).toBeNull();
      expect(document.querySelector('[data-testid="remote-export-password-form"]')).toBeNull();

      // Once hydrated with enabled=true, modal transitions straight into Verify mode.
      await act(async () => {
        resolveCore({ enabled: true, hasPassword: true, autoLockMinutes: 15 });
        await new Promise(resolve => setTimeout(resolve, 20));
      });
      await vi.waitFor(async () => {
        await act(async () => {});
        expect(document.querySelector('[data-testid="remote-export-loading"]')).toBeNull();
        expect(document.querySelector('[data-testid="remote-export-password-input"]')).not.toBeNull();
      });
      expect(document.querySelector('[data-testid="remote-export-new-password-input"]')).toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('initObsidianAutoSyncLazy stays idle when no vault handle is present, activates on post-open vault connect, and preserves in-flight mutation triggers', async () => {
    const initSpy = vi.spyOn(obsidianModule, 'initObsidianAutoSync').mockReturnValue(() => {});
    const schedSpy = vi.spyOn(obsidianModule, 'scheduleObsidianAutoSync').mockImplementation(() => {});

    const messageListeners = new Set<(message: unknown, sender: chrome.runtime.MessageSender) => void>();
    const extId = 'dotmark-obs-lazy-test';
    vi.stubGlobal('chrome', {
      runtime: {
        id: extId,
        onMessage: {
          addListener: (fn: (message: unknown, sender: chrome.runtime.MessageSender) => void) => messageListeners.add(fn),
          removeListener: (fn: (message: unknown, sender: chrome.runtime.MessageSender) => void) => messageListeners.delete(fn),
        },
      },
    });

    // 1. No vault handle on startup -> stays idle (never calls initObsidianAutoSync).
    const dispose1 = initObsidianAutoSyncLazy('window');
    await new Promise(resolve => setTimeout(resolve, 25));
    expect(initSpy).not.toHaveBeenCalled();

    // Post-open vault connection (e.g. from Settings tab writing localHandles['obsidian-vault'] + DOTMARK_LIBRARY_CHANGED)
    // activates initObsidianAutoSync without needing page reload.
    await db.localHandles.put({ id: 'obsidian-vault', value: { name: 'MyVault' } as unknown as FileSystemDirectoryHandle });
    for (const listener of messageListeners) {
      listener({ type: LIBRARY_CHANGED_MESSAGE }, { id: extId });
    }
    await vi.waitFor(() => {
      expect(initSpy).toHaveBeenCalledTimes(1);
    });
    dispose1();

    // 2. In-flight mutation race: mutation arrives while initial attachIfConnected(false) is still in flight ->
    // sticky pendingTrigger MUST invoke scheduleObsidianAutoSync once attach completes.
    initSpy.mockClear();
    schedSpy.mockClear();
    const dispose2 = initObsidianAutoSyncLazy('window');
    emitLibraryMutated('local');
    await vi.waitFor(() => {
      expect(initSpy).toHaveBeenCalledTimes(1);
      expect(schedSpy).toHaveBeenCalledTimes(1);
    });
    dispose2();
  });

  it('[#45-1] background SW bumps localBoardEpoch on local library mutations even before remote-sync is loaded', async () => {
    const noopEvent = () => ({ addListener: vi.fn(), removeListener: vi.fn() });
    vi.stubGlobal('chrome', {
      runtime: {
        id: 'dotmark-sw-epoch-test',
        getURL: (p: string) => `chrome-extension://dotmark-sw-epoch-test/${p}`,
        onInstalled: noopEvent(),
        onStartup: noopEvent(),
        sendMessage: vi.fn().mockResolvedValue(undefined),
        onMessage: noopEvent(),
      },
      action: { onClicked: noopEvent() },
      sidePanel: {
        open: vi.fn().mockResolvedValue(undefined),
        setOptions: vi.fn().mockResolvedValue(undefined),
        setPanelBehavior: vi.fn().mockResolvedValue(undefined),
        onOpened: noopEvent(),
        onClosed: noopEvent(),
      },
      commands: { onCommand: noopEvent() },
      contextMenus: { onClicked: noopEvent() },
      alarms: { create: vi.fn().mockResolvedValue(undefined), clear: vi.fn().mockResolvedValue(true), onAlarm: noopEvent() },
      tabs: {
        query: vi.fn().mockResolvedValue([]),
        onCreated: noopEvent(),
        onUpdated: noopEvent(),
        onRemoved: noopEvent(),
        onAttached: noopEvent(),
        onActivated: noopEvent(),
      },
      permissions: { contains: vi.fn().mockResolvedValue(false), onAdded: noopEvent(), onRemoved: noopEvent() },
      omnibox: { onInputStarted: noopEvent(), onInputChanged: noopEvent(), onInputCancelled: noopEvent(), onInputEntered: noopEvent() },
      storage: { onChanged: noopEvent() },
    });

    background.main();
    const before = await getLocalBoardEpoch();
    emitLibraryMutated('local');
    await vi.waitFor(async () => {
      const after = await getLocalBoardEpoch();
      expect(after).toBeTruthy();
      expect(after).not.toBe(before);
    });

    const afterLocal = await getLocalBoardEpoch();
    // Anti-loop: remote-cloud mutations MUST NOT bump localBoardEpoch.
    emitLibraryMutated('remote-cloud');
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(await getLocalBoardEpoch()).toBe(afterLocal);
  });

  it('[#45-3] mode="remote" bookmark overwrite re-binds recreated private Chrome folder IDs in AI_PRIVATE_BOOKMARK_FOLDERS_HANDLE_ID', async () => {
    type BmNode = chrome.bookmarks.BookmarkTreeNode;
    let nextId = 200;
    const bar: BmNode = { id: '1', parentId: '0', title: 'Bookmarks Bar', folderType: 'bookmarks-bar', syncing: false, children: [] };
    const other: BmNode = { id: '2', parentId: '0', title: 'Other Bookmarks', folderType: 'other', syncing: false, children: [] };
    const root: BmNode = { id: '0', title: '', syncing: false, children: [bar, other] };
    const byId = new Map<string, BmNode>([['0', root], ['1', bar], ['2', other]]);
    const clone = (node: BmNode): BmNode => ({ ...node, ...(node.children ? { children: node.children.map(clone) } : {}) });
    const detach = (id: string) => {
      const n = byId.get(id);
      const p = n?.parentId ? byId.get(n.parentId) : undefined;
      if (p?.children) p.children = p.children.filter(c => c.id !== id);
    };
    const removeRec = (n: BmNode) => {
      for (const c of [...(n.children ?? [])]) removeRec(c);
      byId.delete(n.id);
    };
    const bookmarksApi = {
      getTree: vi.fn(async () => [clone(root)]),
      getSubTree: vi.fn(async (id: string) => {
        const found = byId.get(id);
        if (!found) throw new Error('NOT_FOUND');
        return [clone(found)];
      }),
      get: vi.fn(async (id: string) => (byId.has(id) ? [clone(byId.get(id)!)] : [])),
      create: vi.fn(async (details: chrome.bookmarks.CreateDetails) => {
        const parentId = details.parentId ?? '2';
        const parent = byId.get(parentId)!;
        const id = String(++nextId);
        const node: BmNode = {
          id, parentId, title: details.title ?? '',
          ...(details.url !== undefined ? { url: details.url } : { children: [] }),
          dateAdded: Date.now(), syncing: false,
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
        const p = byId.get(dest.parentId ?? node.parentId ?? '2')!;
        node.parentId = p.id;
        p.children = p.children ?? [];
        p.children.push(node);
        return clone(node);
      }),
      remove: vi.fn(async (id: string) => { const n = byId.get(id); if (n) { detach(id); removeRec(n); } }),
      removeTree: vi.fn(async (id: string) => { const n = byId.get(id); if (n) { detach(id); removeRec(n); } }),
    } as unknown as typeof chrome.bookmarks;

    const privFolder = await bookmarksApi.create({ parentId: '1', title: 'Secret Vault' });
    await bookmarksApi.create({ parentId: privFolder.id, title: 'Private Doc', url: 'https://private-bm.example/doc' });
    await bookmarksApi.create({ parentId: '1', title: 'Old Local', url: 'https://old-local.example/' });
    await setPrivateBookmarkFolder(privFolder.id, true);

    vi.stubGlobal('chrome', {
      bookmarks: bookmarksApi,
      permissions: { contains: vi.fn(async () => true) },
    });

    const store = new MemoryRemoteStore();
    const now = Date.now();
    const remoteFile: RemoteBookmarksStateFile = {
      schemaVersion: 1,
      syncRootId: 'bm-remote-root',
      updatedAt: now,
      updatedBy: 'dev-remote',
      tombstoneWatermark: 0,
      store: {
        updatedAt: now,
        bookmarks: [{
          id: 'rem-pub-1',
          title: 'Remote Public',
          url: 'https://remote-pub.example/',
          canonicalKey: 'https://remote-pub.example/',
          rootFolder: 'bookmarks-bar',
          folderPath: [],
          addedAt: now,
          updatedAt: now,
          deletedAt: null,
          updatedBy: 'dev-remote',
          syncVersion: 1,
        }],
        structure: {
          roots: {
            'bookmarks-bar': [{ kind: 'bookmark', title: 'Remote Public', url: 'https://remote-pub.example/' }],
          },
        },
      },
    };
    store.files.set(REMOTE_BOOKMARKS_STATE_FILENAME, { rev: 'rev-1', content: JSON.stringify(remoteFile) });

    await saveWebDavConfig({
      endpoint: 'https://dav.example.com/dav',
      username: 'alice',
      password: 'pw',
      remoteDir: 'DotMark',
      scope: { ...DEFAULT_REMOTE_SYNC_SCOPE, syncBoard: false, syncBookmarks: true, excludePrivateFolders: true },
    });

    const res = await runRemoteSync('webdav', { mode: 'remote', storeOverride: store });
    expect(res.status).toBe('synced');

    // Recreated 'Secret Vault' folder has a brand-new Chrome folder ID and MUST be re-bound as private!
    const recreatedFolder = (bar.children ?? []).find(node => node.url === undefined && node.title === 'Secret Vault');
    expect(recreatedFolder).toBeDefined();
    expect(recreatedFolder!.id).not.toBe(privFolder.id);
    const updatedPrivateIds = await getPrivateBookmarkFolderIds();
    expect(updatedPrivateIds).toEqual([recreatedFolder!.id]);

    // Follow-up merge sync must keep private bookmark out of remote and avoid spurious writes.
    const writesBefore = store.writeCalls;
    const followUp = await runRemoteSync('webdav', { mode: 'merge', storeOverride: store });
    expect(followUp.bookmarksPushed).toBe(false);
    expect(store.writeCalls).toBe(writesBefore);
    expect(store.files.get(REMOTE_BOOKMARKS_STATE_FILENAME)!.content).not.toContain('private-bm.example');
  });

  it('[#45-4] requests bookmark permission synchronously before privacy unlock on HTML restore and treats PrivacyUnlockModal cancel cleanly without red error', async () => {
    const { document, window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
    Object.defineProperty(window.HTMLElement.prototype, 'showModal', {
      value(this: HTMLElement) { this.setAttribute('open', ''); },
      configurable: true,
    });
    Object.defineProperty(window.HTMLElement.prototype, 'close', {
      value(this: HTMLElement) { this.removeAttribute('open'); },
      configurable: true,
    });
    vi.stubGlobal('window', window);
    vi.stubGlobal('document', document);
    vi.stubGlobal('HTMLElement', window.HTMLElement);
    vi.stubGlobal('Element', window.Element);
    vi.stubGlobal('Node', window.Node);
    vi.stubGlobal('navigator', { language: 'en', platform: 'MacIntel' });
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

    const requestPerm = vi.fn(async () => true);
    const noopEvent = () => ({ addListener: vi.fn(), removeListener: vi.fn() });
    vi.stubGlobal('chrome', {
      runtime: { id: 'dotmark-restore-test', sendMessage: vi.fn(async () => ({ ok: true })), onMessage: noopEvent() },
      permissions: {
        contains: vi.fn(async () => false),
        request: requestPerm,
        remove: vi.fn(async () => true),
        onAdded: noopEvent(),
        onRemoved: noopEvent(),
      },
      bookmarks: {
        getTree: vi.fn(async () => [{
          id: '0', title: '', syncing: false,
          children: [{ id: '1', parentId: '0', title: 'Bookmarks Bar', folderType: 'bookmarks-bar', syncing: false, children: [] }],
        }]),
      },
      storage: { onChanged: noopEvent() },
    });

    await enablePrivacyLock('pw-restore-44', 15, { iterations: 10_000 });
    await lockPrivacyMode();

    const sampleHtml = '<!DOCTYPE NETSCAPE-Bookmark-file-1><DL><p><DT><A HREF="https://restored.example/">Restored</A></DL><p>';
    const triggerRestoreFile = async (card: Element) => {
      const input = card.querySelector<HTMLInputElement>('input[type="file"]')!;
      const fakeFile = { name: 'bookmarks.html', text: async () => sampleHtml };
      Object.defineProperty(input, 'files', { value: [fakeFile], configurable: true });
      const propsKey = Object.keys(input).find(key => key.startsWith('__reactProps$'))!;
      const props = (input as unknown as Record<string, { onChange?: (e: { currentTarget: HTMLInputElement }) => void }>)[propsKey]!;
      await act(async () => { props.onChange?.({ currentTarget: input }); });
      await vi.waitFor(async () => {
        await act(async () => {});
        expect(document.querySelector('[data-testid="sync-choice-confirm-btn"]')).not.toBeNull();
      });
    };

    const root = createRoot(document.getElementById('root')!);
    try {
      // 1. SettingsProjectBoards bookmark restore: chrome.permissions.request called synchronously before unlock modal,
      // and cancelling unlock produces NO red error banner.
      await act(async () => root.render(createElement(SettingsProjectBoards, { locale: 'en' })));
      await triggerRestoreFile(document.querySelector('[data-testid="backup-bookmarks"]')!);

      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-testid="sync-choice-confirm-btn"]')!.click();
      });
      // Synchronous in click turn: permission request fires BEFORE awaiting PrivacyUnlockModal!
      expect(requestPerm).toHaveBeenCalledTimes(1);
      await vi.waitFor(async () => {
        await act(async () => {});
        expect(document.querySelector('[data-testid="privacy-unlock-form"]')).not.toBeNull();
      });
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-testid="privacy-unlock-cancel"]')!.click();
      });
      await vi.waitFor(async () => {
        await act(async () => {});
        expect(document.querySelector('[data-testid="privacy-unlock-form"]')).toBeNull();
      });
      expect(document.querySelector('[data-testid="backup-bookmarks"] [role="alert"]')).toBeNull();

      // 2. SettingsCollection bookmark restore: same synchronous permission gesture + silent cancel.
      requestPerm.mockClear();
      await act(async () => root.render(createElement(SettingsCollection, { locale: 'en' })));
      await triggerRestoreFile(document.querySelector('[data-testid="backup-bookmarks"]')!);

      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-testid="sync-choice-confirm-btn"]')!.click();
      });
      expect(requestPerm).toHaveBeenCalledTimes(1);
      await vi.waitFor(async () => {
        await act(async () => {});
        expect(document.querySelector('[data-testid="privacy-unlock-form"]')).not.toBeNull();
      });
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-testid="privacy-unlock-cancel"]')!.click();
      });
      await vi.waitFor(async () => {
        await act(async () => {});
        expect(document.querySelector('[data-testid="privacy-unlock-form"]')).toBeNull();
      });
      expect(document.querySelector('[data-testid="backup-bookmarks"] [role="alert"]')).toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('[#45-5] applies pasted non-portable secret in SettingsRemoteSyncTab when switching to a different host or Git platform', async () => {
    const { document, window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
    vi.stubGlobal('window', window);
    vi.stubGlobal('document', document);
    vi.stubGlobal('HTMLElement', window.HTMLElement);
    vi.stubGlobal('Element', window.Element);
    vi.stubGlobal('Node', window.Node);
    vi.stubGlobal('navigator', { language: 'en', platform: 'MacIntel' });
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

    const setInputValue = async (el: HTMLInputElement | HTMLTextAreaElement, value: string) => {
      el.value = value;
      const propsKey = Object.keys(el).find(key => key.startsWith('__reactProps$'))!;
      const props = (el as unknown as Record<string, { onChange?: (e: { currentTarget: typeof el; target: typeof el }) => void }>)[propsKey];
      await act(async () => {
        props?.onChange?.({ currentTarget: el, target: el });
      });
    };

    // Save an existing GitHub config with a token and an existing WebDAV config with a password.
    await saveGitConfig({
      provider: 'github',
      apiBaseUrl: 'https://api.github.com',
      owner: 'alice',
      repo: 'sync',
      branch: 'main',
      pathPrefix: 'dotmark',
      token: 'ghp_OLD_GITHUB_SECRET',
      scope: { ...DEFAULT_REMOTE_SYNC_SCOPE },
    });
    await saveWebDavConfig({
      endpoint: 'https://dav-old.example/dav',
      username: 'alice',
      password: 'OLD_DAV_PASSWORD',
      remoteDir: 'DotMark',
      scope: { ...DEFAULT_REMOTE_SYNC_SCOPE },
    });
    const config = await getRemoteSyncConfig();

    const root = createRoot(document.getElementById('root')!);
    try {
      // 1. Git: paste non-portable AI block switching from GitHub -> Gitea with a new token -> token MUST be filled!
      await act(async () => {
        root.render(createElement(SettingsRemoteSyncTab, {
          provider: 'git',
          locale: 'en',
          config,
          busy: false,
          onConfigChange: vi.fn(),
          onBusyChange: vi.fn(),
          onRequestInitialChoice: vi.fn(),
          onRequestExportConfig: vi.fn(),
        }));
      });
      await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="remote-sync-details-toggle"]')!.click(); });
      await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="remote-ai-paste-toggle-btn"]')!.click(); });
      const gitPaste = document.querySelector<HTMLTextAreaElement>('[data-testid="remote-ai-paste-input"]')!;
      await setInputValue(gitPaste, JSON.stringify({
        provider: 'gitea',
        apiBaseUrl: 'https://git.other.example/api/v1',
        owner: 'bob',
        repo: 'notes',
        token: 'gitea_new_host_token_123',
      }));
      await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="remote-ai-apply-btn"]')!.click(); });
      expect(document.querySelector<HTMLInputElement>('[data-testid="git-token-input"]')!.value)
        .toBe('gitea_new_host_token_123');

      // 2. WebDAV: paste non-portable AI block switching to a different origin with a new password -> password MUST be filled!
      await act(async () => {
        root.render(createElement(SettingsRemoteSyncTab, {
          provider: 'webdav',
          locale: 'en',
          config,
          busy: false,
          onConfigChange: vi.fn(),
          onBusyChange: vi.fn(),
          onRequestInitialChoice: vi.fn(),
          onRequestExportConfig: vi.fn(),
        }));
      });
      await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="remote-sync-details-toggle"]')!.click(); });
      await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="remote-ai-paste-toggle-btn"]')!.click(); });
      const davPaste = document.querySelector<HTMLTextAreaElement>('[data-testid="remote-ai-paste-input"]')!;
      await setInputValue(davPaste, JSON.stringify({
        provider: 'webdav',
        endpoint: 'https://dav-new.example/dav',
        username: 'bob',
        password: 'NEW_DAV_HOST_PASSWORD',
      }));
      await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="remote-ai-apply-btn"]')!.click(); });
      expect(document.querySelector<HTMLInputElement>('[data-testid="webdav-password-input"]')!.value)
        .toBe('NEW_DAV_HOST_PASSWORD');
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('MV3 Service Worker compliance: background.ts and src/background/* contain zero dynamic import() calls', () => {
    // HTML / W3C Service Worker spec forbids dynamic import() inside ServiceWorkerGlobalScope in Chromium MV3.
    const root = resolve(import.meta.dirname, '..');
    const swFiles = [
      resolve(root, 'src/entrypoints/background.ts'),
      ...readdirSync(resolve(root, 'src/background'))
        .filter(name => name.endsWith('.ts'))
        .map(name => resolve(root, 'src/background', name)),
    ];
    for (const filePath of swFiles) {
      const source = readFileSync(filePath, 'utf8');
      expect(source, `${filePath} must not use dynamic import()`).not.toMatch(/\bimport\s*\(/);
    }
  });
});
