import 'fake-indexeddb/auto';
import { parseHTML } from 'linkedom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AI_BOARD_LENS_CACHE_HANDLE_ID } from '../src/core/ai/lens';
import { AI_HEALTH_HANDLE_ID, recordAiHealthSuccess } from '../src/core/ai/health';
import {
  bookmarkTrashStorageKey, listTrashedBookmarks, pruneTrashedBookmarks, recordTrashedBookmarks,
  restoreTrashedBookmarks, trashBrowserBookmarkFolder, type TrashedBookmark,
} from '../src/core/bookmark-trash';
import { buildBookmarkTreeIndex, type BookmarkTreeNode } from '../src/core/bookmark-tree-index';
import { db } from '../src/core/db/database';
import {
  applyAiSummary, applyRemoteBoardMerge, BOARD_HLC_FLOOR_HANDLE_ID, changeSettings, clearAiSecret,
  createBoardGroup, createProject, exportLibraryData, getBoardSyncSnapshot, getItemNote, getSavedPage,
  getSettings, getTrashCleanupStats, importLibraryData, listActiveLibrarySnapshot, moveSavedPagesOrder,
  moveSavedPagesToGroup, onLibraryMutated, permanentlyDeleteSavedPages, refreshSavedPageMetadata,
  replaceLibraryData, restoreSavedPage, restoreSavedPages, restoreTrashedPageToInbox, runAutoTrashCleanup,
  saveAiSecret, savePage, savePageWithNote, setSavedPagesDashboard, sortSavedPages, trashBoardGroup,
  trashProject, trashSavedPage, trashSavedPages,
} from '../src/core/db/library';
import { missingCaptureFields } from '../src/core/db/items';
import {
  buildTextFragmentUrl, captureSelectionOrVisibleAnchor, extractPageBlocks, locateAnchorInDocument,
} from '../src/core/lateron/anchors';
import { extractServerMetadata } from '../src/core/lateron/metadata';
import { canonicalKey } from '../src/core/lateron/url';
import {
  bindNoteSplitTab, clearPendingNotePanel, noteSplitTabsStorageKey, pendingNoteStorageKey,
  setPendingNotePanel, type NoteSplitTabBinding,
} from '../src/core/note-split';
import {
  clearReadingPositions, getReadingPosition, READING_POSITIONS_STORAGE_KEY,
  remapReadingPositions, setReadingPosition,
} from '../src/core/reading-positions';
import { getItemSearchHaystack, matchesItemWords, tokenizeQuery } from '../src/core/search';
import { mergeBoardSnapshots, resetHlcState } from '../src/core/sync/board-merge';
import { DAY_MS } from '../src/core/sync/shared';
import { checkOnlineGitHubUpdate, compareVersions } from '../src/core/update';

const baseMeta = {
  url: 'https://example.com/audit-page',
  title: 'Audit Page',
  summary: '',
  siteName: 'Example',
  coverUrl: '',
  faviconUrl: '',
};

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetHlcState();
  await clearReadingPositions();
  await Promise.all([
    db.items.clear(),
    db.notes.clear(),
    db.projects.clear(),
    db.boardGroups.clear(),
    db.settings.clear(),
    db.localHandles.clear(),
    db.localSecrets.clear(),
    db.diagnostics.clear(),
    db.outbox.clear(),
  ]);
});

describe('BUG-DB-01 / BUG-DB-10 / PERF-DB-03: bookmark-trash read-only listing, explicit pruning, rollback & batch restore', () => {
  it('listTrashedBookmarks is pure read-only and never wipes 31-90d bookmarks when called with default 30d window', async () => {
    const now = Date.parse('2026-12-20T12:00:00Z');
    const store: Record<string, unknown> = {};
    const set = vi.fn(async (items: Record<string, unknown>) => { Object.assign(store, items); });
    const get = vi.fn(async (key: string) => ({ [key]: structuredClone(store[key]) }));
    vi.stubGlobal('chrome', { storage: { local: { get, set } } });

    await recordTrashedBookmarks([
      { id: 'old-45', parentId: '1', title: '45d Old', url: 'https://example.org/45d' },
    ], now - 45 * DAY_MS);
    await recordTrashedBookmarks([
      { id: 'recent-5', parentId: '1', title: '5d Old', url: 'https://example.org/5d' },
    ], now - 5 * DAY_MS);

    set.mockClear();
    // Unhydrated Board initial mount passes 30d -> must filter in memory without calling storage.set!
    const listed30 = await listTrashedBookmarks(now, 30);
    expect(listed30.map(e => e.originalId)).toEqual(['recent-5']);
    expect(set).not.toHaveBeenCalled();

    // Once settings hydrate to 90d, the 45d-old bookmark is still intact!
    const listed90 = await listTrashedBookmarks(now, 90);
    expect(listed90.map(e => e.originalId)).toEqual(['recent-5', 'old-45']);

    // Explicit pruneTrashedBookmarks removes expired items cleanly.
    expect(await pruneTrashedBookmarks(30, now)).toBe(1);
    expect(set).toHaveBeenCalledTimes(1);
    expect((await listTrashedBookmarks(now, 90)).map(e => e.originalId)).toEqual(['recent-5']);

    // runAutoTrashCleanup uses confirmed settings.trashCleanDays to prune expired trashed bookmarks too.
    await recordTrashedBookmarks([
      { id: 'old-10', parentId: '1', title: '10d Old', url: 'https://example.org/10d' },
    ], now - 10 * DAY_MS);
    await changeSettings({ trashCleanDays: 7 });
    await runAutoTrashCleanup(now);
    expect((await listTrashedBookmarks(now, 90)).map(e => e.originalId)).toEqual(['recent-5']);
  });

  it('restores evicted pre-existing trash entries past the 500 cap when chrome.bookmarks.removeTree fails', async () => {
    const now = Date.parse('2026-12-20T12:00:00Z');
    const preExisting: TrashedBookmark[] = Array.from({ length: 498 }, (_, i) => ({
      id: `prev-${i}`,
      originalId: `orig-${i}`,
      parentId: '1',
      parentTitle: 'Bar',
      index: i,
      title: `Prev ${i}`,
      url: `https://example.org/prev/${i}`,
      domain: 'example.org',
      deletedAt: now - (i + 10) * 1000,
    }));
    const store: Record<string, unknown> = { [bookmarkTrashStorageKey]: preExisting };
    const folder: chrome.bookmarks.BookmarkTreeNode = {
      id: 'f-fail',
      parentId: '1',
      title: 'Doomed',
      syncing: false,
      children: Array.from({ length: 10 }, (_, i) => ({
        id: `new-${i}`,
        parentId: 'f-fail',
        index: i,
        title: `New ${i}`,
        url: `https://example.org/new/${i}`,
        syncing: false,
      })),
    };
    vi.stubGlobal('chrome', {
      storage: {
        local: {
          get: vi.fn(async (key: string) => ({ [key]: structuredClone(store[key]) })),
          set: vi.fn(async (items: Record<string, unknown>) => { Object.assign(store, structuredClone(items)); }),
        },
      },
      bookmarks: {
        getSubTree: vi.fn(async () => [folder]),
        removeTree: vi.fn(async () => { throw new Error('removeTree failed'); }),
      },
    });

    await expect(trashBrowserBookmarkFolder('f-fail', now)).rejects.toThrow('removeTree failed');
    const afterRollback = await listTrashedBookmarks(now, 90);
    expect(afterRollback).toHaveLength(498);
    expect(afterRollback.some(entry => entry.id === 'prev-497')).toBe(true);
    expect(afterRollback.some(entry => entry.originalId.startsWith('new-'))).toBe(false);
  });

  it('restores multiple trashed bookmarks in a single lock/write via restoreTrashedBookmarks', async () => {
    const now = Date.now();
    const store: Record<string, unknown> = {};
    const set = vi.fn(async (items: Record<string, unknown>) => { Object.assign(store, structuredClone(items)); });
    const get = vi.fn(async (key: string) => ({ [key]: structuredClone(store[key]) }));
    const bar: chrome.bookmarks.BookmarkTreeNode = { id: '1', title: 'Bar', folderType: 'bookmarks-bar', children: [], syncing: false };
    const folder: chrome.bookmarks.BookmarkTreeNode = { id: 'f1', parentId: '1', title: 'Tech', children: [], syncing: false };
    const getBookmark = vi.fn(async (id: string) => (id === 'f1' ? [folder] : []));
    const getChildren = vi.fn(async () => []);
    const getTree = vi.fn(async () => [{ id: '0', title: '', children: [bar, folder], syncing: false }]);
    let nextId = 1;
    const create = vi.fn(async (details: chrome.bookmarks.CreateDetails) => ({
      id: `created-${nextId++}`,
      parentId: details.parentId,
      index: details.index ?? 0,
      title: details.title ?? '',
      url: details.url,
      syncing: false,
    }));
    vi.stubGlobal('chrome', {
      storage: { local: { get, set } },
      bookmarks: { get: getBookmark, getChildren, getTree, create },
    });

    const recorded = await recordTrashedBookmarks([
      { id: 'b1', parentId: 'f1', index: 0, title: 'One', url: 'https://example.org/1' },
      { id: 'b2', parentId: 'f1', index: 1, title: 'Two', url: 'https://example.org/2' },
      { id: 'b3', parentId: 'missing-folder', index: 0, title: 'Three', url: 'https://example.org/3' },
    ], now);

    set.mockClear();
    getBookmark.mockClear();
    getChildren.mockClear();
    getTree.mockClear();

    const restored = await restoreTrashedBookmarks(recorded.map(r => r.id));
    expect(restored).toHaveLength(3);
    expect(set).toHaveBeenCalledTimes(1);
    expect(getChildren).toHaveBeenCalledTimes(1);
    expect(getTree).toHaveBeenCalledTimes(1);
    expect(await listTrashedBookmarks(now)).toEqual([]);
  });
});

describe('BUG-DB-02 / PERF-DB-04: reading-positions error safety, cache sync & batch remap', () => {
  it('aborts write without wiping other saved positions on transient storage.local.get failure', async () => {
    const backing = new Map<string, unknown>([
      [READING_POSITIONS_STORAGE_KEY, { 'item-keep': 900 }],
    ]);
    let failNextGet = true;
    const get = vi.fn(async (key: string) => {
      if (failNextGet) {
        failNextGet = false;
        throw new Error('transient storage error');
      }
      return backing.has(key) ? { [key]: structuredClone(backing.get(key)) } : {};
    });
    const set = vi.fn(async (items: Record<string, unknown>) => {
      for (const [k, v] of Object.entries(items)) backing.set(k, structuredClone(v));
    });
    const remove = vi.fn(async (key: string) => { backing.delete(key); });
    vi.stubGlobal('chrome', { storage: { local: { get, set, remove } } });

    await setReadingPosition('item-new', 420);
    expect(set).not.toHaveBeenCalled();
    expect(await getReadingPosition({ id: 'item-keep', scrollY: 0 })).toBe(900);

    // A Web Lock rejection inside drainPendingQueue must not leak an unhandled rejection.
    vi.stubGlobal('navigator', {
      locks: {
        request: vi.fn().mockRejectedValueOnce(new Error('lock aborted')),
      },
    });
    await expect(setReadingPosition('item-after-lock-err', 120)).resolves.toBeUndefined();
    expect(await getReadingPosition({ id: 'item-keep', scrollY: 0 })).toBe(900);
  });

  it('caches reads via chrome.storage.onChanged and remaps + deletes in a single storage write', async () => {
    const backing = new Map<string, unknown>();
    const listeners = new Set<(changes: Record<string, chrome.storage.StorageChange>, area: string) => void>();
    const emit = (key: string, oldValue: unknown, newValue: unknown) => {
      for (const listener of listeners) listener({ [key]: { oldValue, newValue } }, 'local');
    };
    const get = vi.fn(async (key: string) => (backing.has(key) ? { [key]: structuredClone(backing.get(key)) } : {}));
    const set = vi.fn(async (items: Record<string, unknown>) => {
      for (const [k, v] of Object.entries(items)) {
        const oldVal = backing.get(k);
        backing.set(k, structuredClone(v));
        emit(k, oldVal, structuredClone(v));
      }
    });
    const remove = vi.fn(async (key: string) => {
      const oldVal = backing.get(key);
      backing.delete(key);
      emit(key, oldVal, undefined);
    });
    vi.stubGlobal('chrome', {
      storage: {
        local: { get, set, remove },
        onChanged: {
          addListener: (fn: (changes: Record<string, chrome.storage.StorageChange>, area: string) => void) => listeners.add(fn),
          removeListener: (fn: (changes: Record<string, chrome.storage.StorageChange>, area: string) => void) => listeners.delete(fn),
        },
      },
    });

    await Promise.all([
      setReadingPosition('old-1', 300),
      setReadingPosition('old-2', 650),
      setReadingPosition('drop-3', 999),
    ]);
    get.mockClear();
    set.mockClear();

    // Cached reads do not hit chrome.storage.local.get again.
    expect(await getReadingPosition({ id: 'old-1', scrollY: 0 })).toBe(300);
    expect(await getReadingPosition({ id: 'old-2', scrollY: 0 })).toBe(650);
    expect(get).not.toHaveBeenCalled();

    // External cross-tab change updates the cache immediately.
    backing.set(READING_POSITIONS_STORAGE_KEY, { 'old-1': 444, 'old-2': 650, 'drop-3': 999 });
    emit(READING_POSITIONS_STORAGE_KEY, undefined, { 'old-1': 444, 'old-2': 650, 'drop-3': 999 });
    expect(await getReadingPosition({ id: 'old-1', scrollY: 0 })).toBe(444);

    // Batched remap + delete executes in ONE storage.set call.
    await remapReadingPositions(
      [{ oldId: 'old-1', newId: 'new-1' }, { oldId: 'old-2', newId: 'new-2' }],
      ['old-1', 'old-2', 'drop-3'],
    );
    expect(set).toHaveBeenCalledTimes(1);
    expect(await getReadingPosition({ id: 'new-1', scrollY: 0 })).toBe(444);
    expect(await getReadingPosition({ id: 'new-2', scrollY: 0 })).toBe(650);
    expect(await getReadingPosition({ id: 'old-1', scrollY: 0 })).toBe(0);
    expect(await getReadingPosition({ id: 'drop-3', scrollY: 0 })).toBe(0);
  });
});

describe('BUG-DB-03 / BUG-DB-04: transactional HLC floor allocation & atomic snapshot reads', () => {
  it('serializes purge and concurrent savePage via db.localHandles so re-saved URL survives sync merge', async () => {
    const saved = await savePage(baseMeta);
    await trashSavedPage(saved.id);

    // Run purge and re-save concurrently; tx serialization guarantees re-saved timestamp > purgedAt.
    const [, resaved] = await Promise.all([
      permanentlyDeleteSavedPages([saved.id]),
      savePage(baseMeta),
    ]);
    const snapshot = await getBoardSyncSnapshot();
    const purge = snapshot.purges.find(p => p.entity === 'items' && p.canonicalKey === saved.canonicalKey);
    expect(purge).toBeDefined();
    expect(resaved.updatedAt).toBeGreaterThan(purge!.purgedAt);
    expect(Number((await db.localHandles.get(BOARD_HLC_FLOOR_HANDLE_ID))?.value)).toBeGreaterThan(purge!.purgedAt);

    // Merging with itself or a peer carrying the purge tombstone must NOT purge the re-saved item!
    const merged = mergeBoardSnapshots(snapshot, snapshot);
    expect(merged.snapshot.items.some(i => i.canonicalKey === saved.canonicalKey)).toBe(true);
  });

  it('listActiveLibrarySnapshot scans db.projects only once inside a read transaction', async () => {
    const activeProject = await createProject('Active');
    const trashedProject = await createProject('Trashed');
    await trashProject(trashedProject.id);
    await savePage(baseMeta, activeProject.id);

    const toArraySpy = vi.spyOn(db.projects, 'toArray');
    const snapshot = await listActiveLibrarySnapshot();
    expect(toArraySpy).toHaveBeenCalledTimes(1);
    expect(snapshot.projects.map(p => p.id)).toEqual([activeProject.id]);
    expect(snapshot.deletedProjects.map(p => p.id)).toEqual([trashedProject.id]);
    expect(await exportLibraryData({ includePreferences: true })).toMatchObject({
      projects: [expect.objectContaining({ id: activeProject.id })],
      items: [expect.objectContaining({ url: baseMeta.url })],
    });
  });
});

describe('BUG-DB-05 / BUG-DB-06 / PERF-DB-06: SPA hash-route anchors, multi-article, >200 scroll, headings & CJK', () => {
  it('preserves SPA hash routes in buildTextFragmentUrl and strips :~: directives in canonicalKey', () => {
    const spaUrl = 'https://app.example.com/#/docs/guide';
    const fragmentUrl = buildTextFragmentUrl(spaUrl, { exactQuote: 'Quick Start' });
    expect(fragmentUrl).toBe('https://app.example.com/#/docs/guide:~:text=Quick%20Start');
    expect(canonicalKey(fragmentUrl)).toBe(canonicalKey(spaUrl));

    // Re-building from an already-fragmented SPA URL does not duplicate :~:.
    const rebuilt = buildTextFragmentUrl(fragmentUrl, { exactQuote: 'Next Step' });
    expect(rebuilt).toBe('https://app.example.com/#/docs/guide:~:text=Next%20Step');

    const hashbangUrl = 'https://app.example.com/#!/post/42';
    const hashbangFragment = buildTextFragmentUrl(hashbangUrl, { exactQuote: 'Hello' });
    expect(hashbangFragment).toBe('https://app.example.com/#!/post/42:~:text=Hello');
    expect(canonicalKey(hashbangFragment)).toBe(canonicalKey(hashbangUrl));
  });

  it('handles multi-<article> pages, >200 block visible capture, headings, short CJK paragraphs, and div layouts', () => {
    // 1. Multi-article page without <main>
    const multiArticle = parseHTML(`<!doctype html><html><body>
      <div class="feed">
        <article><p>${'First comment body with plenty of detail to exceed 120 characters comfortably. '.repeat(3)}</p></article>
        <article><p id="c2">Second article comment holds the target sentence we quoted later.</p></article>
      </div>
    </body></html>`).document;
    const blocks = extractPageBlocks(multiArticle, 'https://forum.example/thread');
    expect(blocks.some(b => b.text.includes('Second article comment'))).toBe(true);
    const locatedComment = locateAnchorInDocument(multiArticle, {
      blockId: 'B2',
      point: 'Second article',
      exactQuote: 'Second article comment holds the target sentence we quoted later.',
      textFragmentUrl: 'https://forum.example/thread#:~:text=Second',
    });
    expect(locatedComment.degraded).toBe(false);
    expect(locatedComment.element?.id).toBe('c2');

    // 2. Visible capture past block #200 must NOT fall back to block #1!
    const longHtml = Array.from({ length: 240 }, (_, i) => `<p id="p-${i + 1}">Paragraph number ${i + 1} with enough content here.</p>`).join('');
    const { document: longDoc, window: longWin } = parseHTML(`<!doctype html><html><body><main>${longHtml}</main></body></html>`);
    Object.defineProperty(longWin, 'innerHeight', { value: 800, configurable: true });
    for (let i = 1; i <= 240; i++) {
      const el = longDoc.getElementById(`p-${i}`)!;
      const top = i === 230 ? 200 : (i < 230 ? -500 : 2000);
      Object.defineProperty(el, 'getBoundingClientRect', {
        value: () => ({ top, bottom: top + 40, height: 40, left: 0, right: 500, width: 500 }),
      });
    }
    const visibleAnchor = captureSelectionOrVisibleAnchor(longDoc, longWin, 'https://example.com/long');
    expect(visibleAnchor?.exactQuote).toContain('Paragraph number 230');

    // Early-stop extractPageBlocks still includes suffix context on the last block.
    const limited = extractPageBlocks(longDoc, 'https://example.com/long', 5);
    expect(limited).toHaveLength(5);
    expect(limited[4]?.suffix).toContain('Paragraph number 6');

    // 3. Headings, short CJK paragraphs (<8 chars), and leaf div/section layouts locate with degraded=false.
    const richDoc = parseHTML(`<!doctype html><html><body>
      <h2 id="h-core">核心架构</h2>
      <p id="p-short">核心结论</p>
      <section><div id="d-leaf">Non-semantic rich text paragraph inside a div container.</div></section>
    </body></html>`).document;
    expect(locateAnchorInDocument(richDoc, {
      blockId: 'M-1', point: '核心架构', exactQuote: '核心架构', textFragmentUrl: 'https://example.com/#:~:text=1',
    })).toMatchObject({ degraded: false, element: richDoc.getElementById('h-core') });
    expect(locateAnchorInDocument(richDoc, {
      blockId: 'M-2', point: '核心结论', exactQuote: '核心结论', textFragmentUrl: 'https://example.com/#:~:text=2',
    })).toMatchObject({ degraded: false, element: richDoc.getElementById('p-short') });
    expect(locateAnchorInDocument(richDoc, {
      blockId: 'M-3', point: 'div quote', exactQuote: 'Non-semantic rich text paragraph', textFragmentUrl: 'https://example.com/#:~:text=3',
    })).toMatchObject({ degraded: false, element: richDoc.getElementById('d-leaf') });
  });
});

describe('BUG-DB-07: note-split cross-tab lock & storage read failure guard', () => {
  it('uses navigator.locks and does not clobber storage on session.get rejection', async () => {
    const requestedLocks: string[] = [];
    vi.stubGlobal('navigator', {
      locks: {
        request: vi.fn(async (name: string, fn: () => Promise<unknown>) => {
          requestedLocks.push(name);
          return fn();
        }),
      },
    });
    const set = vi.fn().mockResolvedValue(undefined);
    const remove = vi.fn().mockResolvedValue(undefined);
    const get = vi.fn().mockRejectedValue(new Error('transient session get error'));
    vi.stubGlobal('chrome', { storage: { session: { get, set, remove } } });

    const binding: NoteSplitTabBinding = {
      tabId: 1, windowId: 1, itemId: 'i1', url: 'https://example.com/', canonicalKey: 'https://example.com/', boundAt: 1,
    };
    await bindNoteSplitTab(binding);
    await clearPendingNotePanel('item-a');
    await setPendingNotePanel({ itemId: 'item-b', url: 'https://example.com/', canonicalKey: 'https://example.com/', at: Date.now() });

    expect(requestedLocks).toContain(noteSplitTabsStorageKey);
    expect(requestedLocks).toContain(pendingNoteStorageKey);
    expect(set).toHaveBeenCalledTimes(1); // Only setPendingNotePanel wrote; bindNoteSplitTab aborted on get error.
    expect(remove).not.toHaveBeenCalled(); // clearPendingNotePanel('item-a') aborted on get error.
  });
});

describe('BUG-DB-08 / AI-Seam / PERF-DB-03: replaceLibraryData dedupe + cache clear + restore validation + batch trash/restore', () => {
  it('deduplicates colliding project names in replaceLibraryData, clears AI lens cache, and bulk-ingests cleanly', async () => {
    await db.localHandles.put({ id: AI_BOARD_LENS_CACHE_HANDLE_ID, value: '{"stale":true}' });
    const result = await replaceLibraryData({
      projects: [
        { id: 'p1', name: 'Research' },
        { id: 'p2', name: 'research' },
      ],
      boardGroups: [
        { id: 'g1', projectId: 'p1', name: 'Papers' },
        { id: 'g2', projectId: 'p2', name: 'Notes' },
      ],
      items: [
        { id: 'i1', url: 'https://example.com/1', title: 'One', projectId: 'p1', groupId: 'g1' },
        { id: 'i2', url: 'https://example.com/2', title: 'Two', projectId: 'p2', groupId: 'g2' },
      ],
      notes: [
        { id: 'n1', itemId: 'i1', sourceUrl: 'https://example.com/1', handwrittenMd: 'Note 1' },
      ],
    });

    expect(result.projectsRestored).toBe(1);
    expect(result.groupsRestored).toBe(2);
    expect(result.itemsRestored).toBe(2);
    expect(result.notesRestored).toBe(1);
    expect(await db.projects.toArray()).toHaveLength(1);
    expect((await db.items.get('i2'))?.projectId).toBe('p1');
    expect((await db.items.get('i2'))?.groupId).toBe('g2');
    expect(await db.localHandles.get(AI_BOARD_LENS_CACHE_HANDLE_ID)).toBeUndefined();

    // Also test importLibraryData merging duplicate URLs within the same batch.
    const merged = await importLibraryData({
      projects: [],
      items: [
        { url: 'https://example.com/dup-in-batch', title: '' },
        { url: 'https://example.com/dup-in-batch?utm_source=x', title: 'Enriched Title', summary: 'Enriched Summary' },
      ],
    });
    expect(merged.itemsAdded).toBe(1);
    expect(merged.itemsUpdated).toBe(1);
    const dupRow = await db.items.where('canonicalKey').equals('https://example.com/dup-in-batch').first();
    expect(dupRow).toMatchObject({ title: 'Enriched Title', summary: 'Enriched Summary' });
  });

  it('clears inDashboard on restoreTrashedPageToInbox, clears stale project/group on restoreSavedPages, and batches trash/restore', async () => {
    const proj = await createProject('Work');
    const grp = await createBoardGroup(proj.id, 'Sprint');
    const a = await savePage({ ...baseMeta, url: 'https://example.com/a' }, proj.id);
    const b = await savePage({ ...baseMeta, url: 'https://example.com/b' }, proj.id);
    await moveSavedPagesToGroup([a.id, b.id], grp.id);
    await setSavedPagesDashboard([a.id], true);

    const mutated = vi.fn();
    const unsub = onLibraryMutated(mutated);
    try {
      expect(await trashSavedPages([a.id, b.id])).toBe(2);
      expect(mutated).toHaveBeenCalledTimes(1);

      // Simulate archived project + deleted group leaving stale refs on trashed item b (e.g. post-sync).
      await db.projects.update(proj.id, { archivedAt: Date.now() });
      await db.items.update(b.id, { projectId: proj.id, groupId: grp.id });

      expect(await restoreSavedPages([b.id])).toBe(1);
      expect(mutated).toHaveBeenCalledTimes(2);
      const restoredB = await db.items.get(b.id);
      expect(restoredB).toMatchObject({ deletedAt: null, projectId: null, groupId: null });
      expect(restoredB?.fieldClock?.projectId).toBeTruthy();
      expect(restoredB?.fieldClock?.groupId).toBeTruthy();

      // restoreTrashedPageToInbox must clear inDashboard and stamp its clock.
      await restoreTrashedPageToInbox(a.id);
      const restoredA = await db.items.get(a.id);
      expect(restoredA).toMatchObject({ deletedAt: null, projectId: null, groupId: null, inDashboard: false });
      expect(restoredA?.fieldClock?.inDashboard).toBeTruthy();

      // Valid active project/group refs stay intact on restoreSavedPage.
      const activeProj = await createProject('ActiveProj');
      const activeGrp = await createBoardGroup(activeProj.id, 'ActiveGrp');
      const c = await savePage({ ...baseMeta, url: 'https://example.com/c' }, activeProj.id);
      await moveSavedPagesToGroup([c.id], activeGrp.id);
      await trashSavedPage(c.id);
      expect(await restoreSavedPage(c.id)).toBe(true);
      expect(await db.items.get(c.id)).toMatchObject({ deletedAt: null, projectId: activeProj.id, groupId: activeGrp.id });

      // Cleanup group -> restoring an item pointing to deleted group clears only groupId.
      await trashSavedPage(c.id);
      await trashBoardGroup(activeGrp.id);
      await db.items.update(c.id, { groupId: activeGrp.id });
      await restoreSavedPage(c.id);
      expect(await db.items.get(c.id)).toMatchObject({ deletedAt: null, projectId: activeProj.id, groupId: null });
    } finally {
      unsub();
    }
  });
});

describe('BUG-DB-09: update.ts SemVer 2.0 comparison, pre-release filtering & paginated GitHub tags', () => {
  it('handles +build metadata and SemVer 2.0 pre-release precedence accurately', () => {
    expect(compareVersions('0.2.0+build.1', '0.2.0')).toBe(0);
    expect(compareVersions('0.2.0-beta.1', '0.2.0')).toBe(-1);
    expect(compareVersions('0.2.0', '0.2.0-beta.1')).toBe(1);
    expect(compareVersions('0.2.0-alpha.2', '0.2.0-alpha.10')).toBe(-1);
    expect(compareVersions('0.2.0-alpha.1', '0.2.0-beta.1')).toBe(-1);
    expect(compareVersions('0.2.0-1', '0.2.0-alpha')).toBe(-1);
  });

  it('paginates GitHub /tags via Link rel=next (bounded) and filters pre-release tags for stable installs', async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/releases/latest')) return new Response(null, { status: 404 });
      if (url.includes('/tags?per_page=100') && !url.includes('&page=')) {
        return new Response(
          JSON.stringify([{ name: 'v0.1.96' }, { name: 'v0.2.0-beta.1' }]),
          {
            status: 200,
            headers: {
              'content-type': 'application/json',
              link: '<https://api.github.com/repos/nodelan/DotMark/tags?per_page=100&page=2>; rel="next"',
            },
          },
        );
      }
      if (url.includes('&page=2')) {
        return new Response(
          JSON.stringify([{ name: 'v0.1.100' }, { name: 'v0.1.10' }]),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(null, { status: 404 });
    }) as unknown as typeof fetch;

    // Stable user on 0.1.96 skips v0.2.0-beta.1 and discovers v0.1.100 on page 2!
    expect(await checkOnlineGitHubUpdate({ runningVersion: '0.1.96', fetchImpl })).toEqual({
      status: 'online_update_available',
      currentVersion: '0.1.96',
      latestVersion: '0.1.100',
      releaseUrl: 'https://github.com/nodelan/DotMark/releases/tag/v0.1.100',
    });

    // Pagination is strictly capped at 5 pages even if Link rel="next" continues infinitely.
    let tagPagesFetched = 0;
    const infinitePagesFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/releases/latest')) return new Response(null, { status: 404 });
      if (url.includes('/tags')) {
        tagPagesFetched++;
        return new Response(
          JSON.stringify([{ name: `v0.1.${tagPagesFetched}` }]),
          {
            status: 200,
            headers: {
              'content-type': 'application/json',
              link: `<https://api.github.com/repos/nodelan/DotMark/tags?per_page=100&page=${tagPagesFetched + 1}>; rel="next"`,
            },
          },
        );
      }
      return new Response(null, { status: 404 });
    }) as unknown as typeof fetch;
    const bounded = await checkOnlineGitHubUpdate({ runningVersion: '0.1.1', fetchImpl: infinitePagesFetch });
    expect(tagPagesFetched).toBe(5);
    expect(bounded).toMatchObject({ status: 'online_update_available', latestVersion: '0.1.5' });

    // User running a pre-release IS notified when stable 0.2.0 ships.
    const stableReleaseFetch = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/releases/latest')) {
        return new Response(JSON.stringify({ tag_name: 'v0.2.0', html_url: 'https://github.com/nodelan/DotMark/releases/tag/v0.2.0' }), { status: 200 });
      }
      return new Response(null, { status: 404 });
    }) as unknown as typeof fetch;
    expect(await checkOnlineGitHubUpdate({ runningVersion: '0.2.0-beta.1', fetchImpl: stableReleaseFetch })).toMatchObject({
      status: 'online_update_available',
      latestVersion: '0.2.0',
    });
  });
});

describe('BUG-DB-10 / SYNC-BUG-03: atomic AI secret CRUD, Settings HLC, metadata self-closing tags & refreshSavedPageMetadata', () => {
  it('stamps Settings.updatedAt & fieldClock in changeSettings and atomically clears stale health on saveAiSecret/clearAiSecret', async () => {
    await changeSettings({ language: 'ja', theme: 'dark' });
    const settings = await getSettings();
    expect(settings.updatedAt).toBeGreaterThan(0);
    expect(settings.fieldClock?.language).toBeTruthy();
    expect(settings.fieldClock?.theme).toBeTruthy();

    const secret = await saveAiSecret({ provider: 'openai', apiKey: 'sk-key-1', baseUrl: '', model: 'gpt-4o-mini' });
    await recordAiHealthSuccess(secret);
    expect(await db.localHandles.get(AI_HEALTH_HANDLE_ID)).toBeDefined();

    // Changing apiKey atomically clears stale AI health handle.
    await saveAiSecret({ provider: 'openai', apiKey: 'sk-key-2', baseUrl: '', model: 'gpt-4o-mini' });
    expect(await db.localHandles.get(AI_HEALTH_HANDLE_ID)).toBeUndefined();

    await recordAiHealthSuccess({ provider: 'openai', apiKey: 'sk-key-2', baseUrl: '', model: 'gpt-4o-mini' });
    await db.localHandles.put({ id: AI_BOARD_LENS_CACHE_HANDLE_ID, value: '{}' });
    await clearAiSecret();
    expect(await db.localHandles.get(AI_HEALTH_HANDLE_ID)).toBeUndefined();
    expect(await db.localHandles.get(AI_BOARD_LENS_CACHE_HANDLE_ID)).toBeUndefined();
  });

  it('strips trailing slash on self-closing unquoted HTML tags in extractServerMetadata', () => {
    const html = '<head><link rel=icon href=/favicon.ico/><meta name=description content=Hello/></head>';
    const meta = extractServerMetadata(html, 'https://example.test/page');
    expect(meta.faviconUrl).toBe('https://example.test/favicon.ico');
    expect(meta.summary).toBe('Hello');
  });

  it('protects AI summaries & existing covers in refreshSavedPageMetadata and avoids no-op title churn in missingCaptureFields', async () => {
    const item = await savePage({ ...baseMeta, title: baseMeta.url, coverUrl: 'https://example.com/existing-cover.jpg' });
    expect(missingCaptureFields(item, {
      title: baseMeta.url, summary: '', siteName: item.siteName, coverUrl: '', faviconUrl: '',
    })).toEqual({});

    await applyAiSummary(item.id, 'Concise AI summary that must survive page revisits.');
    const changed = await refreshSavedPageMetadata(item.id, {
      url: baseMeta.url,
      title: 'Real Page Title',
      summary: 'Generic meta description from page',
      siteName: 'Example Brand',
      coverUrl: 'https://example.com/churned-signed-cover.jpg',
      faviconUrl: 'https://example.com/icon.png',
    });
    expect(changed).toBe(true);
    expect(await db.items.get(item.id)).toMatchObject({
      title: 'Real Page Title',
      summary: 'Concise AI summary that must survive page revisits.',
      coverUrl: 'https://example.com/existing-cover.jpg',
      siteName: 'Example Brand',
      faviconUrl: 'https://example.com/icon.png',
    });
  });
});

describe('PERF-DB-01..06: indexed cleanup stats, single-pass reorder, shallow remote diff, lazy bookmark tree & fast search', () => {
  it('computes trash cleanup stats via deletedAt index and reorders via single-pass neighbor lookup including tie fallback', async () => {
    const a = await savePage({ ...baseMeta, url: 'https://example.com/o1', title: 'O1' });
    const b = await savePage({ ...baseMeta, url: 'https://example.com/o2', title: 'O2' });
    const c = await savePage({ ...baseMeta, url: 'https://example.com/o3', title: 'O3' });
    await db.items.bulkUpdate([
      { key: a.id, changes: { sortOrder: 300 } },
      { key: b.id, changes: { sortOrder: 200 } },
      { key: c.id, changes: { sortOrder: 100 } },
    ]);

    const mutated = vi.fn();
    const unsub = onLibraryMutated(mutated);
    try {
      // No-op move (b is already right before c) must not write or emit!
      await moveSavedPagesOrder([b.id], c.id, 'before');
      expect(mutated).not.toHaveBeenCalled();

      // Normal fast-path move places c between a (300) and b (200) -> sortOrder = 250.
      await moveSavedPagesOrder([c.id], a.id, 'after');
      expect(mutated).toHaveBeenCalledTimes(1);
      expect((await db.items.get(c.id))?.sortOrder).toBe(250);
      expect(sortSavedPages(await db.items.toArray(), 'custom').map(i => i.id)).toEqual([a.id, c.id, b.id]);

      // Group placement + reorder together.
      const proj = await createProject('P');
      const grp = await createBoardGroup(proj.id, 'G');
      await moveSavedPagesToGroup([b.id], grp.id, { targetId: a.id, direction: 'before' });
      expect(sortSavedPages(await db.items.toArray(), 'custom').map(i => i.id)).toEqual([b.id, a.id, c.id]);
      expect((await db.items.get(b.id))?.groupId).toBe(grp.id);
    } finally {
      unsub();
    }

    await trashSavedPage(c.id);
    expect(await getTrashCleanupStats(0)).toEqual({ matched: 1, total: 1 });
  });

  it('applyRemoteBoardMerge shallow equality skips no-op writes and detects single-field diffs', async () => {
    const proj = await createProject('SyncProj');
    const { item, note } = await savePageWithNote(baseMeta, { handwrittenMd: 'Hello', displayMode: 'text' }, proj.id);
    const snapshot = await getBoardSyncSnapshot();

    const noop = await applyRemoteBoardMerge(snapshot, { origin: 'remote-obsidian' });
    expect(noop).toMatchObject({ changed: false, projectsWritten: 0, itemsWritten: 0, notesWritten: 0 });

    const modified = structuredClone(snapshot);
    modified.notes[0]!.handwrittenMd = 'Hello updated';
    modified.items[0]!.title = 'Updated remotely';
    const applied = await applyRemoteBoardMerge(modified, { origin: 'remote-obsidian' });
    expect(applied).toMatchObject({ changed: true, projectsWritten: 0, itemsWritten: 1, notesWritten: 1 });
    expect((await getSavedPage(item.id))?.title).toBe('Updated remotely');
    expect((await getItemNote(item.id))?.id).toBe(note.id);
    expect((await getItemNote(item.id))?.handwrittenMd).toBe('Hello updated');
  });

  it('lazily computes URL canonical keys in buildBookmarkTreeIndex only when pathsByKey/firstNodeByKey are accessed', () => {
    const bar: BookmarkTreeNode = {
      id: '1',
      title: 'Bookmarks Bar',
      folderType: 'bookmarks-bar',
      syncing: false,
      children: Array.from({ length: 50 }, (_, i) => ({
        id: `bm-${i}`,
        parentId: '1',
        title: `Site ${i}`,
        url: `https://example.com/item/${i}?utm_source=test`,
        syncing: false,
      })),
    };
    const urlCtorSpy = vi.spyOn(globalThis, 'URL');
    const index = buildBookmarkTreeIndex([bar]);
    expect(index.bookmarkBar).toBe(bar);
    expect(index.byId.get('bm-0')?.title).toBe('Site 0');
    expect(index.editableFolders).toEqual([{ id: '1', label: 'Bookmarks Bar' }]);
    // Zero URL parsing occurred for folder/id/bar operations!
    expect(urlCtorSpy).not.toHaveBeenCalled();

    // Accessing firstNodeByKey triggers lazy URL indexing once and caches it.
    const key = canonicalKey('https://example.com/item/7')!;
    urlCtorSpy.mockClear();
    expect(index.firstNodeByKey.get(key)?.id).toBe('bm-7');
    const callsAfterFirst = urlCtorSpy.mock.calls.length;
    expect(callsAfterFirst).toBeGreaterThan(0);
    expect(index.pathsByKey.get(key)).toEqual(['Bookmarks Bar']);
    expect(urlCtorSpy.mock.calls.length).toBe(callsAfterFirst);
  });

  it('matches items cleanly using fast lowercasing across supported locales', () => {
    const item = { title: 'DotMark 设计', summary: 'Fast Search', url: 'https://example.com/Guide', siteName: 'Docs' };
    expect(getItemSearchHaystack(item, 'Core', 'zh-CN')).toContain('dotmark 设计');
    expect(matchesItemWords(item, tokenizeQuery('DOTMARK fast core', 'en'), 'Core', 'en')).toBe(true);
  });
});
