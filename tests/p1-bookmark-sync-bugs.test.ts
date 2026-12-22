import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  bookmarkTrashRetentionMs, bookmarkTrashStorageKey, listTrashedBookmarks, recordTrashedBookmarks,
  removeTrashedBookmarks, restoreTrashedBookmark,
} from '../src/core/bookmark-trash';
import { buildBookmarkTreeIndex, type BookmarkTreeNode } from '../src/core/bookmark-tree-index';
import { db } from '../src/core/db/database';
import { listBookmarkMaps } from '../src/core/db/library';
import {
  getBrowserBookmarkChangeLog, initBrowserBookmarkChangeTracking, recordBrowserBookmarkEvent,
  setBookmarkSyncLocked,
} from '../src/core/sync/bookmark-changelog';
import {
  getLocalBookmarksBackupHtml, getLocalBookmarksStore, mergeBookmarkStores,
  mergeIntoLocalBookmarksStore, replaceLocalBookmarksStore, saveLocalBookmarksStore,
} from '../src/core/sync/bookmark-store';
import {
  absorbBrowserBookmarkChanges, overwriteBrowserBookmarksFromLocalStore, previewBookmarkSync,
  runBookmarkSync, updateLocalBookmarkEntry, removeFromLocalBookmarksStore,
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
        dateAdded: 1_750_000_000_000,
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

  return { api, root, bar, other, byId };
}

afterEach(async () => {
  await Promise.all([
    db.projects.clear(), db.items.clear(), db.notes.clear(),
    db.bookmarkMap.clear(), db.localHandles.clear(), db.diagnostics.clear(),
  ]);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('P1 bookmark sync regression tests', () => {
  it('stays idempotent when Chrome bookmark titles have leading/trailing whitespace, only whitespace, or exceed 500 chars', async () => {
    const mock = createMockBookmarks();
    await mock.api.create({ parentId: '1', title: '  GitHub  ', url: 'https://github.com/dotmark' });
    await mock.api.create({ parentId: '1', title: '   ', url: 'https://whitespace.example.org/' });
    await mock.api.create({ parentId: '1', title: 'A'.repeat(550), url: 'https://long-title.example.org/' });

    const first = await runBookmarkSync(mock.api, { now: 1_750_000_001_000 });
    expect(first).toMatchObject({ pulled: 3, pushed: 0, updated: 0, localTotal: 3 });

    const preview = await previewBookmarkSync(mock.api, { now: 1_750_000_002_000 });
    expect(preview).toMatchObject({
      pullFromChrome: [],
      pushToChrome: [],
      updated: [],
      deleteFromLocal: [],
      deleteFromChrome: [],
      unchangedCount: 3,
      externalChanges: 0,
    });
  });

  it('absorbBrowserBookmarkChanges does not prune changelog for unapplied pushUpdates or delete mappings for unapplied deleteChromes', async () => {
    const mock = createMockBookmarks();
    const baseTime = 1_750_000_000_000;
    await mergeIntoLocalBookmarksStore([
      { title: 'Conflict Item', url: 'https://example.org/conflict', rootFolder: 'bookmarks-bar', folderPath: [] },
      { title: 'Local Deleted', url: 'https://example.org/local-del', rootFolder: 'bookmarks-bar', folderPath: [] },
    ], baseTime);
    await runBookmarkSync(mock.api, { now: baseTime + 100 });

    const store = await getLocalBookmarksStore();
    const conflictEntry = store.bookmarks.find(b => b.url === 'https://example.org/conflict')!;
    const delEntry = store.bookmarks.find(b => b.url === 'https://example.org/local-del')!;

    // Browser edited conflictEntry at t+400; local edited it LATER at t+600 -> local edit MUST win!
    await mock.api.update(conflictEntry.chromeBookmarkId!, { title: 'Stale Chrome Edit' });
    await recordBrowserBookmarkEvent(conflictEntry.chromeBookmarkId!, 'changed', baseTime + 400);
    await updateLocalBookmarkEntry(conflictEntry.id, { title: 'Newer Local Edit' }, baseTime + 600);

    // Local tombstoned delEntry at t+500 (Chrome still has it).
    await removeFromLocalBookmarksStore(delEntry.id, baseTime + 500);

    // Phase 2 Step 1: read-only absorb MUST NOT destroy changelog for pushUpdates or bookmarkMap for deleteChromes.
    await absorbBrowserBookmarkChanges(mock.api, { now: baseTime + 1000 });

    expect((await getBrowserBookmarkChangeLog())[conflictEntry.chromeBookmarkId!]).toEqual({
      kind: 'changed',
      at: baseTime + 400,
    });
    const mapsAfterAbsorb = await listBookmarkMaps('browser-native');
    expect(mapsAfterAbsorb.some(m => m.chromeBookmarkId === delEntry.chromeBookmarkId)).toBe(true);

    // Phase 2 Step 3: runBookmarkSync at t+2000 MUST still let Newer Local Edit win over Stale Chrome Edit!
    await runBookmarkSync(mock.api, { now: baseTime + 2000 });
    const afterSync = await getLocalBookmarksStore();
    expect(afterSync.bookmarks.find(b => b.id === conflictEntry.id)?.title).toBe('Newer Local Edit');
    expect(mock.byId.get(conflictEntry.chromeBookmarkId!)?.title).toBe('Newer Local Edit');
    expect(mock.byId.has(delEntry.chromeBookmarkId!)).toBe(false);
  });

  it('does not allow an unmapped local entry to hijack a mapped entry Chrome bookmark and falsely tombstone it', async () => {
    const mock = createMockBookmarks();
    const baseTime = 1_750_000_000_000;
    await mergeIntoLocalBookmarksStore([
      { title: 'Mapped Bookmark', url: 'https://example.org/mapped', rootFolder: 'bookmarks-bar', folderPath: ['Work'] },
    ], baseTime);
    await runBookmarkSync(mock.api, { now: baseTime + 100 });

    const store = await getLocalBookmarksStore();
    const mappedEntry = store.bookmarks[0]!;
    // Prepend an unmapped duplicate entry at the exact same location BEFORE the mapped entry.
    await saveLocalBookmarksStore({
      updatedAt: baseTime + 200,
      deviceId: store.deviceId,
      bookmarks: [
        {
          id: 'unmapped-earlier-id',
          title: 'Unmapped Copy',
          url: 'https://example.org/mapped',
          canonicalKey: 'https://example.org/mapped',
          rootFolder: 'bookmarks-bar',
          folderPath: ['Work'],
          addedAt: baseTime + 200,
          updatedAt: baseTime + 200,
          deletedAt: null,
        },
        mappedEntry,
      ],
    }, { now: baseTime + 200 });

    const preview = await previewBookmarkSync(mock.api, { now: baseTime + 300 });
    expect(preview.deleteFromLocal).toHaveLength(0);
    expect(preview.pushToChrome).toHaveLength(1);
    expect(preview.pushToChrome[0]!.localId).toBe('unmapped-earlier-id');
  });

  it('overwriteBrowserBookmarksFromLocalStore reuses structure folders for fallback entries and preserves them in backupHtml', async () => {
    const mock = createMockBookmarks();
    const baseTime = 1_750_000_000_000;
    await saveLocalBookmarksStore({
      updatedAt: baseTime,
      bookmarks: [
        {
          id: 'in-struct',
          title: 'In Structure',
          url: 'https://example.org/in-struct',
          canonicalKey: 'https://example.org/in-struct',
          rootFolder: 'bookmarks-bar',
          folderPath: ['Work'],
          addedAt: baseTime,
          updatedAt: baseTime,
          deletedAt: null,
        },
        {
          id: 'missing-from-struct',
          title: 'Fallback Entry',
          url: 'https://example.org/fallback',
          canonicalKey: 'https://example.org/fallback',
          rootFolder: 'bookmarks-bar',
          folderPath: ['Work'],
          addedAt: baseTime,
          updatedAt: baseTime,
          deletedAt: null,
        },
      ],
      structure: {
        roots: {
          'bookmarks-bar': [
            {
              kind: 'folder',
              title: 'Work',
              children: [
                { kind: 'bookmark', title: 'In Structure', url: 'https://example.org/in-struct' },
              ],
            },
          ],
        },
      },
    }, { now: baseTime });

    await overwriteBrowserBookmarksFromLocalStore(mock.api, { now: baseTime + 100 });

    // Must NOT create two "Work" folders in Bookmarks Bar.
    const workFolders = (mock.bar.children ?? []).filter(n => n.title === 'Work');
    expect(workFolders).toHaveLength(1);
    expect(workFolders[0]!.children?.map(n => n.title)).toEqual(['In Structure', 'Fallback Entry']);

    // Rebuilt backupHtml MUST include the fallback bookmark too.
    const backupHtml = await getLocalBookmarksBackupHtml();
    expect(backupHtml).toContain('Fallback Entry');
  });

  it('preserves 31..90 day trashed bookmarks during record/remove/restore and prevents concurrent duplicate restores', async () => {
    const now = Date.parse('2026-12-06T12:00:00Z');
    const localStore: Record<string, unknown> = {};
    const bar: Node = { id: '1', title: 'Bookmarks Bar', folderType: 'bookmarks-bar', children: [], syncing: false };
    const create = vi.fn(async (details: chrome.bookmarks.CreateDetails): Promise<Node> => {
      await new Promise(resolve => setTimeout(resolve, 15));
      return {
        id: `restored-${create.mock.calls.length}`,
        parentId: details.parentId,
        title: details.title ?? '',
        url: details.url,
        syncing: false,
      };
    });
    vi.stubGlobal('chrome', {
      storage: {
        local: {
          get: vi.fn(async (key: string) => ({ [key]: localStore[key] })),
          set: vi.fn(async (items: Record<string, unknown>) => { Object.assign(localStore, items); }),
        },
      },
      bookmarks: {
        get: vi.fn(async (id: string) => (id === '1' ? [bar] : [])),
        getChildren: vi.fn(async () => []),
        getTree: vi.fn(async () => [{ id: '0', title: '', children: [bar], syncing: false }]),
        create,
      },
    });

    // Record a bookmark trashed 45 days ago (valid under 90-day retention).
    const [old45] = await recordTrashedBookmarks([
      { id: 'b-45', parentId: '1', title: 'Aged 45 Days', url: 'https://example.org/45d' },
    ], now - 45 * 24 * 60 * 60 * 1000);

    // Record another bookmark today (must NOT wipe the 45-day-old bookmark!).
    const [today] = await recordTrashedBookmarks([
      { id: 'b-now', parentId: '1', title: 'Trashed Today', url: 'https://example.org/today' },
    ], now);

    // Removing today's entry must NOT wipe the 45-day-old bookmark either!
    await removeTrashedBookmarks([today!.id]);
    const under90Days = await listTrashedBookmarks(now, 90);
    expect(under90Days.map(e => e.id)).toEqual([old45!.id]);

    // Restoring the 45-day-old bookmark (with default args, as board.tsx calls it) must SUCCEED!
    // And two concurrent restore calls for the same id must only create ONE bookmark!
    const [firstRestore, secondRestore] = await Promise.allSettled([
      restoreTrashedBookmark(old45!.id),
      restoreTrashedBookmark(old45!.id),
    ]);
    expect(firstRestore.status).toBe('fulfilled');
    expect(secondRestore.status).toBe('rejected');
    expect(create).toHaveBeenCalledTimes(1);
    expect(localStore[bookmarkTrashStorageKey]).toEqual([]);
    expect(bookmarkTrashRetentionMs).toBe(30 * 24 * 60 * 60 * 1000);
  });

  it('mergeIntoLocalBookmarksStore does not hijack bookmarks across different rootFolders or leave stale location indices', async () => {
    const baseTime = 1_750_000_000_000;
    await mergeIntoLocalBookmarksStore([
      { title: 'Bar Root Link', url: 'https://example.org/shared', rootFolder: 'bookmarks-bar', folderPath: [] },
    ], baseTime);

    // Import same URL into a DIFFERENT rootFolder ('other') with folderPath ['Archive'].
    const merged = await mergeIntoLocalBookmarksStore([
      { title: 'Other Archive Link', url: 'https://example.org/shared', rootFolder: 'other', folderPath: ['Archive'] },
    ], baseTime + 100);
    expect(merged).toMatchObject({ added: 1, updated: 0, total: 2 });

    const store = await getLocalBookmarksStore();
    expect(store.bookmarks.find(b => b.rootFolder === 'bookmarks-bar')?.folderPath).toEqual([]);
    expect(store.bookmarks.find(b => b.rootFolder === 'other')?.folderPath).toEqual(['Archive']);
  });

  it('mergeBookmarkStores accurately counts pure remote additions even when remote moved a local entry away from that location', () => {
    const baseTime = 1_750_000_000_000;
    const localStore = {
      updatedAt: baseTime + 100,
      deviceId: 'dev-local',
      bookmarks: [{
        id: 'id-1',
        title: 'Original At LocA',
        url: 'https://example.org/same',
        canonicalKey: 'https://example.org/same',
        rootFolder: 'bookmarks-bar' as const,
        folderPath: ['LocA'],
        addedAt: baseTime,
        updatedAt: baseTime + 100,
        deletedAt: null,
        updatedBy: 'dev-local',
        syncVersion: 1,
      }],
    };
    const remoteStore = {
      updatedAt: baseTime + 500,
      deviceId: 'dev-remote',
      bookmarks: [
        {
          id: 'id-1',
          title: 'Moved To LocB',
          url: 'https://example.org/same',
          canonicalKey: 'https://example.org/same',
          rootFolder: 'bookmarks-bar' as const,
          folderPath: ['LocB'],
          addedAt: baseTime,
          updatedAt: baseTime + 400,
          deletedAt: null,
          updatedBy: 'dev-remote',
          syncVersion: 2,
        },
        {
          id: 'id-2',
          title: 'Brand New At LocA',
          url: 'https://example.org/same',
          canonicalKey: 'https://example.org/same',
          rootFolder: 'bookmarks-bar' as const,
          folderPath: ['LocA'],
          addedAt: baseTime + 500,
          updatedAt: baseTime + 500,
          deletedAt: null,
          updatedBy: 'dev-remote',
          syncVersion: 1,
        },
      ],
    };

    const result = mergeBookmarkStores(localStore, remoteStore, { now: baseTime + 600 });
    expect(result.store.bookmarks).toHaveLength(2);
    // Both id-1 update AND id-2 pure remote addition must be counted!
    expect(result.appliedFromRemote).toBe(2);
  });

  it('replaceLocalBookmarksStore matches active entry over preceding tombstone at same location', async () => {
    const baseTime = 1_750_000_000_000;
    await saveLocalBookmarksStore({
      updatedAt: baseTime + 200,
      bookmarks: [
        {
          id: 'tomb-id',
          title: 'Old Deleted',
          url: 'https://example.org/keep',
          canonicalKey: 'https://example.org/keep',
          rootFolder: 'bookmarks-bar',
          folderPath: [],
          addedAt: baseTime,
          updatedAt: baseTime + 100,
          deletedAt: baseTime + 100,
        },
        {
          id: 'active-id',
          title: 'Live Entry',
          url: 'https://example.org/keep',
          canonicalKey: 'https://example.org/keep',
          rootFolder: 'bookmarks-bar',
          folderPath: [],
          addedAt: baseTime + 150,
          updatedAt: baseTime + 200,
          deletedAt: null,
        },
      ],
    }, { now: baseTime + 200 });

    const replaced = await replaceLocalBookmarksStore([
      { title: 'Live Entry', url: 'https://example.org/keep', rootFolder: 'bookmarks-bar', folderPath: [] },
    ], baseTime + 300);

    expect(replaced).toMatchObject({ restored: 1, removed: 0, total: 1 });
    const store = await getLocalBookmarksStore();
    expect(store.bookmarks.find(b => b.deletedAt === null)?.id).toBe('active-id');
  });

  it('buildBookmarkTreeIndex detects folderType bookmarks-bar even when wrapped inside Chrome virtual root 0', () => {
    const other: BookmarkTreeNode = { id: '1', title: 'Other Bookmarks', children: [], syncing: false };
    const bar: BookmarkTreeNode = { id: '42', title: 'Bookmarks Bar', folderType: 'bookmarks-bar', children: [], syncing: false };
    const wrapped: BookmarkTreeNode[] = [{ id: '0', title: '', children: [other, bar], syncing: false }];

    const index = buildBookmarkTreeIndex(wrapped);
    expect(index.bookmarkBar).toBe(bar);
  });

  it('initBrowserBookmarkChangeTracking ignores onChanged/onMoved events triggered while syncLocked is true even if getSubTree resolves after unlock', async () => {
    let resolveSubTree!: (nodes: Node[]) => void;
    const listeners: Array<(id: string) => void> = [];
    const fakeApi = {
      getSubTree: vi.fn(() => new Promise<Node[]>(resolve => { resolveSubTree = resolve; })),
      onCreated: { addListener: vi.fn(), removeListener: vi.fn() },
      onChanged: { addListener: (fn: (id: string) => void) => listeners.push(fn), removeListener: vi.fn() },
      onMoved: { addListener: vi.fn(), removeListener: vi.fn() },
      onRemoved: { addListener: vi.fn(), removeListener: vi.fn() },
    } as unknown as typeof chrome.bookmarks;

    const stop = initBrowserBookmarkChangeTracking(fakeApi);
    setBookmarkSyncLocked(true);
    listeners[0]!('folder-self-sync');
    setBookmarkSyncLocked(false);

    // If getSubTree was erroneously invoked during sync lock, resolve it now after unlock.
    resolveSubTree?.([{
      id: 'folder-self-sync',
      title: 'Synced Folder',
      syncing: false,
      children: [{ id: 'bm-self', title: 'Self', url: 'https://example.org/self', syncing: false }],
    }]);
    await new Promise(resolve => setTimeout(resolve, 20));
    stop();

    expect(await getBrowserBookmarkChangeLog()).toEqual({});
  });
});
