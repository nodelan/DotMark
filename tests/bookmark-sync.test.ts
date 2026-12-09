import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { db } from '../src/core/db/database';
import { createProject, getDeviceId, listBookmarkMaps, savePage } from '../src/core/db/library';
import {
  BOOKMARK_SYNC_LOCK_NAME, clearBrowserBookmarkChangeLog, isCrossTabBookmarkSyncActive,
  pruneBrowserBookmarkChangeLog, setEchoGuard,
} from '../src/core/sync/bookmark-changelog';
import {
  DEVICE_ID_HANDLE_ID, compareEntryRecency, getBookmarkSyncDeviceId, locationKey, normalizeFolderPath,
  normalizeRootFolder, sanitizeLocalEntry, syncHash,
} from '../src/core/sync/bookmark-store';
import {
  DEVICE_ID_HANDLE_ID as REEXPORTED_DEVICE_ID_HANDLE_ID,
  absorbBrowserBookmarkChanges, buildPreSyncBackupHtml, getBookmarkSyncDeviceId as reexportedGetDeviceId,
  getBrowserBookmarkChangeLog, getLastBookmarkSync, getLocalBookmarksBackupHtml, getLocalBookmarksBackupInfo,
  getLocalBookmarksStore, getPreSyncSafetyBackup, hasCompletedBookmarkSync, initBrowserBookmarkChangeTracking,
  inspectInitialBookmarkSync, isBookmarkSyncLocked, mergeBookmarkStores, mergeIntoLocalBookmarksStore,
  previewBookmarkSync, recordBrowserBookmarkEvent, removeFromLocalBookmarksStore, runBookmarkSync,
  runInitialBookmarkSync, saveLocalBookmarksStore, savePreSyncSafetyBackup, updateLocalBookmarkEntry,
} from '../src/core/sync/bookmarks';

type Node = chrome.bookmarks.BookmarkTreeNode;

function createMockBookmarks() {
  let nextId = 100;
  const bar: Node = { id: '1', parentId: '0', title: 'Bookmarks Bar', folderType: 'bookmarks-bar', syncing: false, children: [] };
  const other: Node = { id: '2', parentId: '0', title: 'Other Bookmarks', folderType: 'other', syncing: false, children: [] };
  const root: Node = { id: '0', title: '', syncing: false, children: [bar, other] };
  const byId = new Map<string, Node>([['0', root], ['1', bar], ['2', other]]);

  function clone(node: Node): Node {
    return { ...node, ...(node.children ? { children: node.children.map(clone) } : {}) };
  }

  function detach(id: string) {
    const node = byId.get(id);
    if (!node?.parentId) return;
    const parent = byId.get(node.parentId);
    if (parent?.children) parent.children = parent.children.filter(child => child.id !== id);
  }

  function removeRecursive(id: string) {
    const node = byId.get(id);
    if (!node) return;
    for (const child of [...(node.children ?? [])]) removeRecursive(child.id);
    detach(id);
    byId.delete(id);
  }

  const api = {
    getTree: vi.fn(async () => [clone(root)]),
    getSubTree: vi.fn(async (id: string) => {
      const node = byId.get(id);
      if (!node) throw new Error('NOT_FOUND');
      return [clone(node)];
    }),
    create: vi.fn(async (details: chrome.bookmarks.CreateDetails) => {
      const parent = byId.get(details.parentId ?? '2');
      if (!parent) throw new Error('NO_PARENT');
      const id = String(++nextId);
      const created: Node = {
        id,
        parentId: parent.id,
        title: details.title ?? '',
        syncing: false,
        ...(details.url !== undefined ? { url: details.url } : { children: [] }),
      };
      parent.children ??= [];
      parent.children.push(created);
      byId.set(id, created);
      return clone(created);
    }),
    update: vi.fn(async (id: string, changes: chrome.bookmarks.UpdateChanges) => {
      const node = byId.get(id);
      if (!node) throw new Error('NOT_FOUND');
      if (changes.title !== undefined) node.title = changes.title;
      if (changes.url !== undefined) node.url = changes.url;
      return clone(node);
    }),
    move: vi.fn(async (id: string, destination: chrome.bookmarks.MoveDestination) => {
      const node = byId.get(id);
      const target = destination.parentId ? byId.get(destination.parentId) : undefined;
      if (!node || !target) throw new Error('NOT_FOUND');
      detach(id);
      node.parentId = target.id;
      target.children ??= [];
      target.children.push(node);
      return clone(node);
    }),
    remove: vi.fn(async (id: string) => {
      if (!byId.has(id)) throw new Error('NOT_FOUND');
      removeRecursive(id);
    }),
    removeTree: vi.fn(async (id: string) => {
      if (!byId.has(id)) throw new Error('NOT_FOUND');
      removeRecursive(id);
    }),
  } as unknown as typeof chrome.bookmarks;

  return { api, root, bar, other, byId, removeExternal: removeRecursive };
}

afterEach(async () => {
  await Promise.all([
    db.projects.clear(), db.items.clear(), db.notes.clear(),
    db.bookmarkMap.clear(), db.localHandles.clear(), db.diagnostics.clear(),
  ]);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const baseMeta = { summary: '', siteName: 'example.org', coverUrl: '', faviconUrl: '' };

describe('built-in local bookmark backup file sync with browser bookmarks', () => {
  it('syncs DotMark built-in local bookmark backup file against native browser bookmarks across roots, ignoring Project Boards', async () => {
    const mock = createMockBookmarks();
    // Seed Project Boards data that MUST NOT participate in bookmark sync.
    const project = await createProject('Board Only Project');
    await savePage({ ...baseMeta, url: 'https://board.example.org/item', title: 'Board Card' }, project.id);

    // Seed DotMark's built-in local bookmark backup file.
    await mergeIntoLocalBookmarksStore([
      { title: 'Bar Paper', url: 'https://example.org/bar-paper', rootFolder: 'bookmarks-bar', folderPath: ['Research', 'Papers'] },
      { title: 'Other Root', url: 'https://example.org/other-root', rootFolder: 'other', folderPath: [] },
    ]);

    // Seed native browser bookmarks directly under Bookmarks Bar and Other Bookmarks.
    const workFolder = await mock.api.create({ parentId: '1', title: 'Work' });
    await mock.api.create({ parentId: workFolder.id, title: 'Browser Work Doc', url: 'https://example.org/work' });
    await mock.api.create({ parentId: '2', title: 'Browser Other Link', url: 'https://example.org/other-chrome' });

    const preview = await previewBookmarkSync(mock.api);
    expect(preview.rootTitles).toEqual(['Bookmarks Bar', 'Other Bookmarks']);
    expect(preview.pullFromChrome.map(entry => entry.title)).toEqual(['Browser Work Doc', 'Browser Other Link']);
    expect(preview.pushToChrome.map(entry => entry.title)).toEqual(['Bar Paper', 'Other Root']);
    expect(preview.pushToChrome.some(entry => entry.url.includes('board.example.org'))).toBe(false);
    expect(preview.updated).toHaveLength(0);

    const first = await runBookmarkSync(mock.api);
    expect(first).toMatchObject({
      pulled: 2, pushed: 2, updated: 0, unchanged: 0, localTotal: 4,
    });

    // Local backup file now holds all 4 bookmarks with valid Netscape HTML; Project Boards stay untouched (1 item).
    const store = await getLocalBookmarksStore();
    expect(store.bookmarks.map(b => b.title).sort()).toEqual([
      'Bar Paper', 'Browser Other Link', 'Browser Work Doc', 'Other Root',
    ]);
    const backupHtml = await getLocalBookmarksBackupHtml();
    expect(backupHtml).toContain('<!DOCTYPE NETSCAPE-Bookmark-file-1>');
    expect(backupHtml).toContain('PERSONAL_TOOLBAR_FOLDER="true"');
    expect(backupHtml).toContain('Browser Work Doc');
    expect(backupHtml).not.toContain('board.example.org');
    expect(await getLocalBookmarksBackupInfo()).toMatchObject({ count: 4, hasBackupFile: true });
    expect(await db.items.count()).toBe(1);

    // Verify pushed Bar Paper landed under Bookmarks Bar / Research / Papers (not a DotMark subfolder!).
    const barChildren = mock.bar.children ?? [];
    expect(barChildren.some(child => child.title === 'Research')).toBe(true);
    expect(barChildren.some(child => child.title === 'DotMark')).toBe(false);

    // Second sync is 100% idempotent.
    const secondPreview = await previewBookmarkSync(mock.api);
    expect(secondPreview).toMatchObject({
      pullFromChrome: [], pushToChrome: [], updated: [], unchangedCount: 4, externalChanges: 0,
    });
    const second = await runBookmarkSync(mock.api);
    expect(second).toMatchObject({ pulled: 0, pushed: 0, updated: 0, unchanged: 4, localTotal: 4 });
    expect(await getLastBookmarkSync()).toMatchObject({ pulled: 0, pushed: 0, updated: 0, unchanged: 4, localTotal: 4 });
  });

  it('stays idempotent when the browser contains duplicate URLs in different folders', async () => {
    const mock = createMockBookmarks();
    const folderA = await mock.api.create({ parentId: '1', title: 'Folder A' });
    const folderB = await mock.api.create({ parentId: '2', title: 'Folder B' });
    await mock.api.create({ parentId: folderA.id, title: 'Shared Link A', url: 'https://example.org/shared' });
    await mock.api.create({ parentId: folderB.id, title: 'Shared Link B', url: 'https://example.org/shared' });

    const first = await runBookmarkSync(mock.api);
    expect(first).toMatchObject({ pulled: 2, pushed: 0, updated: 0, localTotal: 2 });

    const second = await runBookmarkSync(mock.api);
    expect(second).toMatchObject({ pulled: 0, pushed: 0, updated: 0, unchanged: 2, localTotal: 2 });
  });

  it('propagates browser bookmark deletions to local store as tombstones, unless local has a newer edit', async () => {
    const mock = createMockBookmarks();
    const baseTime = 1_750_000_000_000;
    await mergeIntoLocalBookmarksStore([
      { title: 'Delete Me In Browser', url: 'https://example.org/del-browser', rootFolder: 'bookmarks-bar', folderPath: ['Saved'] },
      { title: 'Edited After Delete', url: 'https://example.org/edit-wins', rootFolder: 'bookmarks-bar', folderPath: ['Saved'] },
    ], baseTime);
    await runBookmarkSync(mock.api, { now: baseTime + 100 });

    const store = await getLocalBookmarksStore();
    const delEntry = store.bookmarks.find(b => b.url === 'https://example.org/del-browser')!;
    const editEntry = store.bookmarks.find(b => b.url === 'https://example.org/edit-wins')!;

    // Both bookmarks are removed in the browser at t+500.
    mock.removeExternal(delEntry.chromeBookmarkId!);
    await recordBrowserBookmarkEvent(delEntry.chromeBookmarkId!, 'removed', baseTime + 500);
    mock.removeExternal(editEntry.chromeBookmarkId!);
    await recordBrowserBookmarkEvent(editEntry.chromeBookmarkId!, 'removed', baseTime + 500);

    // Meanwhile, editEntry receives a NEWER local edit at t+800 -> newer edit must win over older browser delete!
    await updateLocalBookmarkEntry(editEntry.id, { title: 'Edited After Delete (Newer)' }, baseTime + 800);

    const preview = await previewBookmarkSync(mock.api, { now: baseTime + 1000 });
    expect(preview.externalChanges).toBe(2);
    expect(preview.deleteFromLocal).toHaveLength(1);
    expect(preview.deleteFromLocal[0]!.localId).toBe(delEntry.id);
    expect(preview.pushToChrome).toHaveLength(1);
    expect(preview.pushToChrome[0]!.localId).toBe(editEntry.id);

    const synced = await runBookmarkSync(mock.api, { now: baseTime + 1000 });
    expect(synced).toMatchObject({
      pulled: 0, pushed: 1, updated: 0, deletedLocal: 1, deletedChrome: 0, externalChanges: 2, localTotal: 1,
    });

    const refreshed = await getLocalBookmarksStore();
    const tombstoned = refreshed.bookmarks.find(b => b.id === delEntry.id)!;
    expect(tombstoned.deletedAt).toBe(baseTime + 500);
    expect(tombstoned.chromeBookmarkId).toBeUndefined();
    const recreated = refreshed.bookmarks.find(b => b.id === editEntry.id)!;
    expect(recreated.deletedAt).toBeNull();
    expect(recreated.title).toBe('Edited After Delete (Newer)');
    expect(recreated.chromeBookmarkId).toBeDefined();

    // Backup HTML excludes tombstoned entries.
    const backupHtml = await getLocalBookmarksBackupHtml();
    expect(backupHtml).not.toContain('del-browser');
    expect(backupHtml).toContain('Edited After Delete (Newer)');
    expect((await getLocalBookmarksBackupInfo()).count).toBe(1);

    // Follow-up sync stays 100% idempotent (tombstone does not keep showing diffs).
    const nextPreview = await previewBookmarkSync(mock.api, { now: baseTime + 1500 });
    expect(nextPreview).toMatchObject({
      pullFromChrome: [], pushToChrome: [], updated: [], deleteFromLocal: [], deleteFromChrome: [], unchangedCount: 1,
    });
  });

  it('propagates local deletions to browser Chrome bookmarks and revives tombstones on newer browser edits', async () => {
    const mock = createMockBookmarks();
    const baseTime = 1_750_000_000_000;
    await mergeIntoLocalBookmarksStore([
      { title: 'Remove From Plugin', url: 'https://example.org/del-local', rootFolder: 'bookmarks-bar', folderPath: [] },
      { title: 'Revive From Browser', url: 'https://example.org/revive', rootFolder: 'bookmarks-bar', folderPath: [] },
    ], baseTime);
    await runBookmarkSync(mock.api, { now: baseTime + 100 });

    const store = await getLocalBookmarksStore();
    const delEntry = store.bookmarks.find(b => b.url === 'https://example.org/del-local')!;
    const reviveEntry = store.bookmarks.find(b => b.url === 'https://example.org/revive')!;

    // Delete both locally at t+400.
    await removeFromLocalBookmarksStore(delEntry.id, baseTime + 400);
    await removeFromLocalBookmarksStore(reviveEntry.id, baseTime + 400);

    // Browser edits reviveEntry AFTER local deletion at t+700 -> browser edit wins and revives tombstone!
    await mock.api.update(reviveEntry.chromeBookmarkId!, { title: 'Revived In Browser' });
    await recordBrowserBookmarkEvent(reviveEntry.chromeBookmarkId!, 'changed', baseTime + 700);

    const preview = await previewBookmarkSync(mock.api, { now: baseTime + 1000 });
    expect(preview.deleteFromChrome).toHaveLength(1);
    expect(preview.deleteFromChrome[0]!.localId).toBe(delEntry.id);
    expect(preview.pullFromChrome).toHaveLength(1);
    expect(preview.pullFromChrome[0]!.title).toBe('Revived In Browser');

    const synced = await runBookmarkSync(mock.api, { now: baseTime + 1000 });
    expect(synced).toMatchObject({
      pulled: 1, pushed: 0, updated: 0, deletedLocal: 0, deletedChrome: 1, localTotal: 1,
    });

    expect(mock.byId.has(delEntry.chromeBookmarkId!)).toBe(false);
    const refreshed = await getLocalBookmarksStore();
    const revived = refreshed.bookmarks.find(b => b.id === reviveEntry.id)!;
    expect(revived.deletedAt).toBeNull();
    expect(revived.title).toBe('Revived In Browser');
    expect(await listBookmarkMaps('browser-native')).toHaveLength(1);
  });

  it('resolves concurrent edits on both sides by latest modification timestamp', async () => {
    const mock = createMockBookmarks();
    const baseTime = 1_750_000_000_000;
    await mergeIntoLocalBookmarksStore([
      { title: 'Race Local Wins', url: 'https://example.org/race-a', rootFolder: 'bookmarks-bar', folderPath: [] },
      { title: 'Race Browser Wins', url: 'https://example.org/race-b', rootFolder: 'bookmarks-bar', folderPath: [] },
    ], baseTime);
    await runBookmarkSync(mock.api, { now: baseTime + 100 });

    const store = await getLocalBookmarksStore();
    const raceA = store.bookmarks.find(b => b.url === 'https://example.org/race-a')!;
    const raceB = store.bookmarks.find(b => b.url === 'https://example.org/race-b')!;

    // Race A: Browser edited at t+400, Local edited LATER at t+600 -> Local wins.
    await mock.api.update(raceA.chromeBookmarkId!, { title: 'Race A Browser Older' });
    await recordBrowserBookmarkEvent(raceA.chromeBookmarkId!, 'changed', baseTime + 400);
    await updateLocalBookmarkEntry(raceA.id, { title: 'Race A Local Newer' }, baseTime + 600);

    // Race B: Local edited at t+400, Browser edited LATER at t+700 -> Browser wins.
    await updateLocalBookmarkEntry(raceB.id, { title: 'Race B Local Older' }, baseTime + 400);
    await mock.api.update(raceB.chromeBookmarkId!, { title: 'Race B Browser Newer' });
    await recordBrowserBookmarkEvent(raceB.chromeBookmarkId!, 'changed', baseTime + 700);

    const summary = await runBookmarkSync(mock.api, { now: baseTime + 1000 });
    expect(summary).toMatchObject({ updated: 2, deletedLocal: 0, deletedChrome: 0, localTotal: 2 });

    const refreshed = await getLocalBookmarksStore();
    expect(mock.byId.get(raceA.chromeBookmarkId!)?.title).toBe('Race A Local Newer');
    expect(refreshed.bookmarks.find(b => b.id === raceA.id)?.title).toBe('Race A Local Newer');
    expect(mock.byId.get(raceB.chromeBookmarkId!)?.title).toBe('Race B Browser Newer');
    expect(refreshed.bookmarks.find(b => b.id === raceB.id)?.title).toBe('Race B Browser Newer');
  });

  it('converges multi-device concurrent cloud edits and deletions deterministically and propagates tombstones to Chrome', async () => {
    const mockDeviceB = createMockBookmarks();
    const baseTime = 1_750_000_000_000;

    // Device B starts with two synced bookmarks.
    await mergeIntoLocalBookmarksStore([
      { title: 'Shared Doc', url: 'https://example.org/doc', rootFolder: 'bookmarks-bar', folderPath: ['Team'] },
      { title: 'Old Link', url: 'https://example.org/old', rootFolder: 'bookmarks-bar', folderPath: ['Team'] },
    ], baseTime);
    await runBookmarkSync(mockDeviceB.api, { now: baseTime + 100 });
    const initialStoreB = await getLocalBookmarksStore();
    const doc = initialStoreB.bookmarks.find(b => b.url === 'https://example.org/doc')!;
    const oldLink = initialStoreB.bookmarks.find(b => b.url === 'https://example.org/old')!;

    // Simulate two devices diverging offline from the same baseline:
    // Device A: edits doc at t+2000 (newer) and deletes oldLink at t+2100 (newer).
    const storeDeviceA = {
      updatedAt: baseTime + 2100,
      deviceId: 'device-a',
      bookmarks: [
        { ...doc, title: 'Shared Doc (Device A Latest)', updatedAt: baseTime + 2000, updatedBy: 'device-a', syncVersion: 3, chromeBookmarkId: 'a-1' },
        { ...oldLink, deletedAt: baseTime + 2100, updatedAt: baseTime + 2100, updatedBy: 'device-a', syncVersion: 3, chromeBookmarkId: undefined },
      ],
    };

    // Device B: edits doc at t+1500 (older), edits oldLink at t+1800 (older), and adds newLink at t+2200.
    const storeDeviceB = {
      updatedAt: baseTime + 2200,
      deviceId: 'device-b',
      bookmarks: [
        { ...doc, title: 'Shared Doc (Device B Stale)', updatedAt: baseTime + 1500, updatedBy: 'device-b', syncVersion: 2 },
        { ...oldLink, title: 'Old Link (Device B Stale)', updatedAt: baseTime + 1800, updatedBy: 'device-b', syncVersion: 2 },
        {
          id: 'local-b-new',
          title: 'Added On Device B',
          url: 'https://example.org/new-b',
          canonicalKey: 'https://example.org/new-b',
          rootFolder: 'other' as const,
          folderPath: [],
          addedAt: baseTime + 2200,
          updatedAt: baseTime + 2200,
          deletedAt: null,
          updatedBy: 'device-b',
          syncVersion: 1,
        },
      ],
    };

    // Commutativity: merge(A, B) and merge(B, A) produce identical logical bookmark states.
    const mergedBA = mergeBookmarkStores(storeDeviceB, storeDeviceA, { now: baseTime + 3000 });
    const mergedAB = mergeBookmarkStores(storeDeviceA, storeDeviceB, { now: baseTime + 3000 });
    const normalize = (list: typeof mergedBA.store.bookmarks) => list
      .map(({ id, title, url, deletedAt, updatedAt }) => ({ id, title, url, deletedAt, updatedAt }))
      .sort((x, y) => x.id.localeCompare(y.id));
    expect(normalize(mergedBA.store.bookmarks)).toEqual(normalize(mergedAB.store.bookmarks));
    expect(mergedBA.conflictsResolvedByTime).toBe(2);

    // Idempotency: merging again produces the exact same entries.
    const mergedAgain = mergeBookmarkStores(mergedBA.store, storeDeviceA, { now: baseTime + 3100 });
    expect(normalize(mergedAgain.store.bookmarks)).toEqual(normalize(mergedBA.store.bookmarks));

    // Device B persists the cloud-merged store and runs browser sync:
    // - oldLink tombstone from Device A deletes oldLink from Device B's Chrome!
    // - Shared Doc updates in Device B's Chrome to Device A's newer title!
    // - Added On Device B pushes to Device B's Chrome!
    await saveLocalBookmarksStore(mergedBA.store, { now: baseTime + 3000 });
    const syncedB = await runBookmarkSync(mockDeviceB.api, { now: baseTime + 3200 });
    expect(syncedB).toMatchObject({
      pushed: 1, updated: 1, deletedChrome: 1, deletedLocal: 0, localTotal: 2,
    });
    expect(mockDeviceB.byId.has(oldLink.chromeBookmarkId!)).toBe(false);
    expect(mockDeviceB.byId.get(doc.chromeBookmarkId!)?.title).toBe('Shared Doc (Device A Latest)');
  });

  it('tracks live browser bookmark events via initBrowserBookmarkChangeTracking', async () => {
    const listeners: Record<string, ((...args: unknown[]) => void)[]> = {
      onCreated: [], onChanged: [], onMoved: [], onRemoved: [],
    };
    const fakeApi = {
      onCreated: { addListener: (fn: (...args: unknown[]) => void) => listeners.onCreated!.push(fn), removeListener: vi.fn() },
      onChanged: { addListener: (fn: (...args: unknown[]) => void) => listeners.onChanged!.push(fn), removeListener: vi.fn() },
      onMoved: { addListener: (fn: (...args: unknown[]) => void) => listeners.onMoved!.push(fn), removeListener: vi.fn() },
      onRemoved: { addListener: (fn: (...args: unknown[]) => void) => listeners.onRemoved!.push(fn), removeListener: vi.fn() },
    } as unknown as typeof chrome.bookmarks;

    const stop = initBrowserBookmarkChangeTracking(fakeApi);
    listeners.onRemoved![0]!('folder-1', {
      node: {
        id: 'folder-1',
        title: 'Deleted Folder',
        children: [{ id: 'bm-99', title: 'Nested', url: 'https://example.org/nested' }],
      },
    });
    await new Promise(resolve => setTimeout(resolve, 20));
    stop();
    expect(fakeApi.onRemoved.removeListener).toHaveBeenCalledTimes(1);
  });

  it('reconciles both local backup updates and external browser edits cleanly and stays idempotent', async () => {
    const mock = createMockBookmarks();
    await mergeIntoLocalBookmarksStore([
      { title: 'Entry One', url: 'https://example.org/1', rootFolder: 'bookmarks-bar', folderPath: ['Alpha'] },
      { title: 'Entry Two', url: 'https://example.org/2', rootFolder: 'other', folderPath: ['Alpha'] },
    ]);
    await runBookmarkSync(mock.api);

    // Edit Entry One in DotMark local backup (title + folderPath).
    const store = await getLocalBookmarksStore();
    const firstEntry = store.bookmarks.find(b => b.url === 'https://example.org/1')!;
    const secondEntry = store.bookmarks.find(b => b.url === 'https://example.org/2')!;
    firstEntry.title = 'Entry One Local Rename';
    firstEntry.folderPath = ['Beta'];
    await saveLocalBookmarksStore(store);

    // Edit Entry Two externally in browser.
    await mock.api.update(secondEntry.chromeBookmarkId!, { title: 'Entry Two Chrome Rename' });

    const preview = await previewBookmarkSync(mock.api);
    expect(preview.updated).toHaveLength(2);
    expect(preview.externalChanges).toBe(1);

    const summary = await runBookmarkSync(mock.api);
    expect(summary).toMatchObject({ pulled: 0, pushed: 0, updated: 2, unchanged: 0, externalChanges: 1 });

    // Local backup got Chrome's edit on Entry Two; Chrome got Local's edit on Entry One under Bookmarks Bar / Beta.
    const refreshedStore = await getLocalBookmarksStore();
    expect(refreshedStore.bookmarks.find(b => b.url === 'https://example.org/2')?.title).toBe('Entry Two Chrome Rename');
    const chromeOne = mock.byId.get(firstEntry.chromeBookmarkId!);
    expect(chromeOne?.title).toBe('Entry One Local Rename');
    expect(mock.byId.get(chromeOne!.parentId!)?.title).toBe('Beta');
    expect(mock.byId.get(chromeOne!.parentId!)?.parentId).toBe('1');

    // Follow-up sync is completely idempotent.
    expect(await runBookmarkSync(mock.api)).toMatchObject({ pulled: 0, pushed: 0, updated: 0, unchanged: 2 });
  });

  it('blocks concurrent re-entrant bookmark sync runs with sync lock', async () => {
    const mock = createMockBookmarks();
    await mergeIntoLocalBookmarksStore([
      { title: 'Locked', url: 'https://example.org/lock', rootFolder: 'other', folderPath: [] },
    ]);

    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const originalCreate = mock.api.create;
    mock.api.create = vi.fn(async (details: chrome.bookmarks.CreateDetails) => {
      await gate;
      return originalCreate(details);
    }) as unknown as typeof chrome.bookmarks.create;

    expect(isBookmarkSyncLocked()).toBe(false);
    const first = runBookmarkSync(mock.api);
    await vi.waitFor(() => expect(mock.api.create).toHaveBeenCalledTimes(1));
    expect(isBookmarkSyncLocked()).toBe(true);
    await expect(runBookmarkSync(mock.api)).rejects.toThrow('SYNC_IN_PROGRESS');
    release();
    await expect(first).resolves.toMatchObject({ pushed: 1 });
    expect(isBookmarkSyncLocked()).toBe(false);
  });

  it('supports first-time sync with browser baseline, backing up DotMark bookmarks and replacing local store', async () => {
    const mock = createMockBookmarks();
    expect(await hasCompletedBookmarkSync()).toBe(false);

    await mergeIntoLocalBookmarksStore([
      { title: 'Old DotMark Only', url: 'https://dotmark.example.org/old', rootFolder: 'bookmarks-bar', folderPath: ['Old'] },
    ]);
    await mock.api.create({ parentId: '1', title: 'Browser Primary', url: 'https://browser.example.org/one' });
    await mock.api.create({ parentId: '2', title: 'Browser Secondary', url: 'https://browser.example.org/two' });

    const ctx = await inspectInitialBookmarkSync(mock.api);
    expect(ctx).toMatchObject({ browserCount: 2, localCount: 1 });

    // Pre-sync safety backup captures the overwritten DotMark bookmarks.
    const backup = await buildPreSyncBackupHtml('browser', mock.api);
    expect(backup.source).toBe('dotmark');
    expect(backup.count).toBe(1);
    expect(backup.html).toContain('Old DotMark Only');
    expect(backup.html).not.toContain('Browser Primary');

    const summary = await runInitialBookmarkSync('browser', mock.api);
    expect(summary).toMatchObject({
      pulled: 2, pushed: 0, deletedLocal: 1, deletedChrome: 0, localTotal: 2,
    });
    expect(await hasCompletedBookmarkSync()).toBe(true);

    const store = await getLocalBookmarksStore();
    expect(store.bookmarks.map(b => b.title).sort()).toEqual(['Browser Primary', 'Browser Secondary']);
    // Subsequent bidirectional sync is 100% idempotent.
    expect(await runBookmarkSync(mock.api)).toMatchObject({ pulled: 0, pushed: 0, updated: 0, unchanged: 2 });
  });

  it('supports first-time sync with DotMark baseline, backing up browser bookmarks and replacing browser tree', async () => {
    const mock = createMockBookmarks();
    await mergeIntoLocalBookmarksStore([
      { title: 'DotMark Keep A', url: 'https://dotmark.example.org/a', rootFolder: 'bookmarks-bar', folderPath: ['Work'] },
      { title: 'DotMark Keep B', url: 'https://dotmark.example.org/b', rootFolder: 'other', folderPath: [] },
    ]);
    const oldFolder = await mock.api.create({ parentId: '1', title: 'Old Browser Folder' });
    await mock.api.create({ parentId: oldFolder.id, title: 'Old Browser Bookmark', url: 'https://browser.example.org/stale' });

    // Pre-sync safety backup captures the overwritten browser bookmarks.
    const backup = await buildPreSyncBackupHtml('dotmark', mock.api);
    expect(backup.source).toBe('browser');
    expect(backup.count).toBe(1);
    expect(backup.html).toContain('Old Browser Bookmark');

    const summary = await runInitialBookmarkSync('dotmark', mock.api);
    expect(summary).toMatchObject({
      pulled: 0, pushed: 2, deletedLocal: 0, deletedChrome: 1, localTotal: 2,
    });
    expect(await hasCompletedBookmarkSync()).toBe(true);

    // Old browser folder and bookmark were removed; only DotMark's bookmarks exist in Chrome now.
    expect([...mock.byId.values()].some(node => node.url === 'https://browser.example.org/stale')).toBe(false);
    expect([...mock.byId.values()].some(node => node.title === 'Old Browser Folder')).toBe(false);
    expect([...mock.byId.values()].filter(node => node.url).map(node => node.title).sort()).toEqual([
      'DotMark Keep A', 'DotMark Keep B',
    ]);
    // Subsequent bidirectional sync is 100% idempotent.
    expect(await runBookmarkSync(mock.api)).toMatchObject({ pulled: 0, pushed: 0, updated: 0, unchanged: 2 });
  });

  it('converges strictly commutatively when two devices independently add the same URL at the same location with different IDs', () => {
    const baseTime = 1_750_000_000_000;
    const storeA = {
      updatedAt: baseTime + 1000,
      deviceId: 'dev-a',
      bookmarks: [{
        id: 'id-a',
        title: 'From Device A',
        url: 'https://example.org/same',
        canonicalKey: 'https://example.org/same',
        rootFolder: 'bookmarks-bar' as const,
        folderPath: ['Work'],
        addedAt: baseTime + 100,
        updatedAt: baseTime + 1000,
        deletedAt: null,
        updatedBy: 'dev-a',
        syncVersion: 1,
        chromeBookmarkId: 'chrome-a-1',
      }],
    };
    const storeB = {
      updatedAt: baseTime + 2000,
      deviceId: 'dev-b',
      bookmarks: [{
        id: 'id-b',
        title: 'From Device B (Newer)',
        url: 'https://example.org/same',
        canonicalKey: 'https://example.org/same',
        rootFolder: 'bookmarks-bar' as const,
        folderPath: ['Work'],
        addedAt: baseTime + 500,
        updatedAt: baseTime + 2000,
        deletedAt: null,
        updatedBy: 'dev-b',
        syncVersion: 2,
        chromeBookmarkId: 'chrome-b-9',
      }],
    };

    const ab = mergeBookmarkStores(storeA, storeB, { now: baseTime + 3000, pruneTombstones: false });
    const ba = mergeBookmarkStores(storeB, storeA, { now: baseTime + 3000, pruneTombstones: false });

    expect(ab.store.bookmarks).toHaveLength(1);
    expect(ba.store.bookmarks).toHaveLength(1);
    // Both sides converge on the exact same canonical ID, title, updatedAt AND earliest addedAt!
    expect(ab.store.bookmarks[0]).toMatchObject({
      id: 'id-b',
      title: 'From Device B (Newer)',
      addedAt: baseTime + 100,
      updatedAt: baseTime + 2000,
      chromeBookmarkId: 'chrome-a-1',
    });
    expect(ba.store.bookmarks[0]).toMatchObject({
      id: 'id-b',
      title: 'From Device B (Newer)',
      addedAt: baseTime + 100,
      updatedAt: baseTime + 2000,
      chromeBookmarkId: 'chrome-b-9',
    });
  });

  it('tracks folder rename/move recursively, preserves unnamed Chrome folders, avoids cross-folder hijacking, and absorbs read-only for cloud Step 1', async () => {
    const mock = createMockBookmarks();
    const unnamedFolder = await mock.api.create({ parentId: '1', title: '' });
    const insideUnnamed = await mock.api.create({ parentId: unnamedFolder.id, title: 'Inside Unnamed', url: 'https://example.org/unnamed' });
    const folderA = await mock.api.create({ parentId: '1', title: 'FolderA' });
    await mock.api.create({ parentId: folderA.id, title: 'Dup In A', url: 'https://example.org/dup-folder' });

    // Local has the same URL in a DIFFERENT folder (unmapped) -> must NOT hijack FolderA's Chrome bookmark.
    await mergeIntoLocalBookmarksStore([
      { title: 'Dup In B', url: 'https://example.org/dup-folder', rootFolder: 'bookmarks-bar', folderPath: ['FolderB'] },
    ]);

    // Step 1 read-only absorption pulls browser bookmarks without mutating Chrome.
    const createCountBeforeAbsorb = (mock.api.create as ReturnType<typeof vi.fn>).mock.calls.length;
    const absorbed = await absorbBrowserBookmarkChanges(mock.api);
    expect((mock.api.create as ReturnType<typeof vi.fn>).mock.calls.length).toBe(createCountBeforeAbsorb);
    expect(absorbed.pulled).toBe(2);
    expect(absorbed.store.bookmarks.some(entry => entry.url === 'https://example.org/unnamed')).toBe(true);

    // Full sync pushes Dup In B to FolderB while keeping Dup In A intact in FolderA.
    await runBookmarkSync(mock.api);
    const dupNodes = [...mock.byId.values()].filter(node => node.url === 'https://example.org/dup-folder');
    expect(dupNodes).toHaveLength(2);

    // Folder onChanged / onMoved recursively records child bookmark IDs in changelog.
    const listeners: Record<string, ((...args: unknown[]) => void)[]> = {
      onCreated: [], onChanged: [], onMoved: [], onRemoved: [],
    };
    const fakeEventsApi = {
      ...mock.api,
      onCreated: { addListener: (fn: (...args: unknown[]) => void) => listeners.onCreated!.push(fn), removeListener: vi.fn() },
      onChanged: { addListener: (fn: (...args: unknown[]) => void) => listeners.onChanged!.push(fn), removeListener: vi.fn() },
      onMoved: { addListener: (fn: (...args: unknown[]) => void) => listeners.onMoved!.push(fn), removeListener: vi.fn() },
      onRemoved: { addListener: (fn: (...args: unknown[]) => void) => listeners.onRemoved!.push(fn), removeListener: vi.fn() },
    } as unknown as typeof chrome.bookmarks;

    const stop = initBrowserBookmarkChangeTracking(fakeEventsApi);
    listeners.onChanged![0]!(unnamedFolder.id);
    await new Promise(resolve => setTimeout(resolve, 25));
    stop();

    const changeLog = await getBrowserBookmarkChangeLog();
    expect(changeLog[insideUnnamed.id]?.kind).toBe('changed');

    await savePreSyncSafetyBackup('<!DOCTYPE NETSCAPE-Bookmark-file-1>');
    expect(await getPreSyncSafetyBackup()).toContain('NETSCAPE-Bookmark-file-1');
  });

  it('delegates bookmark device ID to unified getDeviceId and preserves modular store/changelog contracts', async () => {
    const unifiedId = await getDeviceId();
    expect(await getBookmarkSyncDeviceId()).toBe(unifiedId);
    expect(await reexportedGetDeviceId()).toBe(unifiedId);
    expect(REEXPORTED_DEVICE_ID_HANDLE_ID).toBe(DEVICE_ID_HANDLE_ID);

    // Pure store helpers work standalone without chrome.bookmarks.
    expect(normalizeRootFolder('bookmarks-bar')).toBe('bookmarks-bar');
    expect(normalizeRootFolder('invalid')).toBeUndefined();
    expect(normalizeFolderPath(['  Work  ', '', 123, 'Docs'])).toEqual(['Work', 'Docs']);
    expect(locationKey('https://example.org/a', 'other', ['Work'])).toBe('https://example.org/a\0other\0work');
    expect(syncHash('T', 'https://example.org/a', 'other', ['Work'])).toBe(
      JSON.stringify(['T', 'https://example.org/a', 'other', ['work']]),
    );
    const sanitized = sanitizeLocalEntry({ url: 'https://example.org/a?utm_source=x', title: 'A' }, 1000);
    expect(sanitized).toMatchObject({
      url: 'https://example.org/a?utm_source=x',
      canonicalKey: 'https://example.org/a',
      title: 'A',
      deletedAt: null,
    });
    expect(compareEntryRecency(
      { ...sanitized!, id: 'a', updatedAt: 1000, deletedAt: null },
      { ...sanitized!, id: 'b', updatedAt: 1000, deletedAt: 1000 },
    )).toBeLessThan(0);

    // Echo guard suppresses exact expected self-writes and lets subsequent user edits through.
    await setEchoGuard([{ id: 'bm-echo', kind: 'changed' }], { now: Date.now() });
    await recordBrowserBookmarkEvent('bm-echo', 'changed', 2000);
    expect(await getBrowserBookmarkChangeLog()).toEqual({});
    await recordBrowserBookmarkEvent('bm-echo', 'changed', 2500);
    expect((await getBrowserBookmarkChangeLog())['bm-echo']).toEqual({ kind: 'changed', at: 2500 });

    await pruneBrowserBookmarkChangeLog(['bm-echo']);
    expect(await getBrowserBookmarkChangeLog()).toEqual({});
    await recordBrowserBookmarkEvent('bm-clear', 'created', 3000);
    await clearBrowserBookmarkChangeLog();
    expect(await getBrowserBookmarkChangeLog()).toEqual({});

    // Cross-tab Web Lock detection suppresses changelog writes and rejects concurrent sync with SYNC_IN_PROGRESS.
    vi.stubGlobal('navigator', {
      locks: {
        request: vi.fn(async (
          name: string,
          optsOrCb: { ifAvailable?: boolean } | ((lock: unknown) => Promise<unknown>),
          maybeCb?: (lock: unknown) => Promise<unknown>,
        ) => {
          const cb = typeof optsOrCb === 'function' ? optsOrCb : maybeCb!;
          const opts = typeof optsOrCb === 'function' ? undefined : optsOrCb;
          if (name === BOOKMARK_SYNC_LOCK_NAME && opts?.ifAvailable) {
            return cb(null);
          }
          return cb({ name });
        }),
        query: vi.fn(async () => ({ held: [{ name: BOOKMARK_SYNC_LOCK_NAME }] })),
      },
    });

    expect(await isCrossTabBookmarkSyncActive()).toBe(true);
    await recordBrowserBookmarkEvent('bm-ignored', 'changed', 4000);
    expect(await getBrowserBookmarkChangeLog()).toEqual({});

    const mock = createMockBookmarks();
    await expect(runBookmarkSync(mock.api)).rejects.toThrow('SYNC_IN_PROGRESS');
  });
});
