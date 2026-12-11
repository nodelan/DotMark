import 'fake-indexeddb/auto';
import { liveQuery } from 'dexie';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { db } from '../src/core/db/database';
import {
  applyRemoteBoardMerge, cleanupTrashedPages, getSavedPage, permanentlyDeleteSavedPages,
  replaceLibraryData, savePage, trackScroll, trashSavedPage,
} from '../src/core/db/library';
import {
  clearReadingPositions, deleteReadingPositions, getReadingPosition, READING_POSITIONS_STORAGE_KEY,
  setReadingPosition,
} from '../src/core/reading-positions';
import { resetHlcState } from '../src/core/sync/board-merge';

function createChromeLocalStorageStub(delayMs = 0) {
  const store = new Map<string, unknown>();
  const get = vi.fn(async (key: string) => {
    if (delayMs > 0) await new Promise(resolve => setTimeout(resolve, delayMs));
    return store.has(key) ? { [key]: structuredClone(store.get(key)) } : {};
  });
  const set = vi.fn(async (items: Record<string, unknown>) => {
    if (delayMs > 0) await new Promise(resolve => setTimeout(resolve, delayMs));
    for (const [key, value] of Object.entries(items)) {
      store.set(key, structuredClone(value));
    }
  });
  const remove = vi.fn(async (key: string) => {
    if (delayMs > 0) await new Promise(resolve => setTimeout(resolve, delayMs));
    store.delete(key);
  });
  return { store, get, set, remove, area: { get, set, remove } };
}

const basePage = {
  url: 'https://example.com/reading-article',
  title: 'Long Article',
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
    db.settings.clear(),
    db.localHandles.clear(),
    db.diagnostics.clear(),
    db.outbox.clear(),
  ]);
});

describe('reading-positions decoupling (P0·4)', () => {
  it('triggers 0 re-queries on liveQuery(() => db.items.toArray()) when trackScroll runs', async () => {
    const storage = createChromeLocalStorageStub();
    vi.stubGlobal('chrome', { storage: { local: storage.area } });

    const saved = await savePage(basePage);
    const originalRow = await db.items.get(saved.id);

    const emissions: number[] = [];
    let resolveInitial!: () => void;
    const initialReady = new Promise<void>(resolve => { resolveInitial = resolve; });

    const subscription = liveQuery(() => db.items.toArray()).subscribe({
      next: rows => {
        emissions.push(rows.length);
        if (emissions.length === 1) resolveInitial();
      },
    });

    try {
      await initialReady;
      expect(emissions).toEqual([1]);

      expect(await trackScroll(saved.id, saved.url, 320)).toBe(true);
      expect(await trackScroll(saved.id, `${saved.url}#section-2`, 840)).toBe(true);
      expect(await trackScroll(saved.id, saved.url, 1520)).toBe(true);

      // Give Dexie liveQuery microtasks/timers a generous window to emit if db.items had been touched.
      await new Promise(resolve => setTimeout(resolve, 40));

      expect(emissions).toEqual([1]);
      expect(await db.items.get(saved.id)).toEqual(originalRow);
      expect(await getReadingPosition(originalRow!)).toBe(1520);
      expect(await getSavedPage(saved.id)).toMatchObject({ id: saved.id, scrollY: 1520 });
      expect(await db.localHandles.get(READING_POSITIONS_STORAGE_KEY)).toBeUndefined();
    } finally {
      subscription.unsubscribe();
    }
  });

  it('triggers 0 liveQuery(db.items) emissions even when chrome.storage.local is absent', async () => {
    const saved = await savePage(basePage);
    const emissions: number[] = [];
    let resolveInitial!: () => void;
    const initialReady = new Promise<void>(resolve => { resolveInitial = resolve; });

    const subscription = liveQuery(() => db.items.toArray()).subscribe({
      next: rows => {
        emissions.push(rows.length);
        if (emissions.length === 1) resolveInitial();
      },
    });

    try {
      await initialReady;
      expect(await trackScroll(saved.id, saved.url, 600)).toBe(true);
      expect(await trackScroll(saved.id, saved.url, 900)).toBe(true);
      await new Promise(resolve => setTimeout(resolve, 40));

      expect(emissions).toEqual([1]);
      expect((await db.items.get(saved.id))?.scrollY).toBe(0);
      expect(await getReadingPosition({ id: saved.id, scrollY: 0 })).toBe(900);
    } finally {
      subscription.unsubscribe();
    }
  });

  it('falls back to legacy item.scrollY and respects explicit 0 written to new storage', async () => {
    const storage = createChromeLocalStorageStub();
    vi.stubGlobal('chrome', { storage: { local: storage.area } });

    expect(await getReadingPosition({ id: 'legacy-1', scrollY: 740 })).toBe(740);
    expect(await getReadingPosition({ id: 'legacy-invalid', scrollY: -10 })).toBe(0);
    expect(await getReadingPosition({ id: 'legacy-nan', scrollY: Number.NaN })).toBe(0);

    await setReadingPosition('legacy-1', 0);
    expect(await getReadingPosition({ id: 'legacy-1', scrollY: 740 })).toBe(0);

    await setReadingPosition('legacy-1', 1280);
    expect(await getReadingPosition({ id: 'legacy-1', scrollY: 740 })).toBe(1280);
  });

  it('coalesces and serializes concurrent writes across tabs without losing updates', async () => {
    const storage = createChromeLocalStorageStub(5);
    vi.stubGlobal('chrome', { storage: { local: storage.area } });

    await Promise.all([
      setReadingPosition('tab-a', 120),
      setReadingPosition('tab-b', 450),
      setReadingPosition('tab-c', 780),
      setReadingPosition('tab-a', 360),
    ]);

    expect(storage.set).toHaveBeenCalledTimes(1);
    expect(storage.store.get(READING_POSITIONS_STORAGE_KEY)).toEqual({
      'tab-a': 360,
      'tab-b': 450,
      'tab-c': 780,
    });

    // Queue a second wave while a slow write is in flight.
    const firstWave = setReadingPosition('tab-d', 100);
    await new Promise(resolve => setTimeout(resolve, 2));
    const secondWave = Promise.all([
      setReadingPosition('tab-e', 250),
      deleteReadingPositions(['tab-b']),
    ]);
    await Promise.all([firstWave, secondWave]);

    expect(await getReadingPosition({ id: 'tab-a', scrollY: 0 })).toBe(360);
    expect(await getReadingPosition({ id: 'tab-b', scrollY: 0 })).toBe(0);
    expect(await getReadingPosition({ id: 'tab-c', scrollY: 0 })).toBe(780);
    expect(await getReadingPosition({ id: 'tab-d', scrollY: 0 })).toBe(100);
    expect(await getReadingPosition({ id: 'tab-e', scrollY: 0 })).toBe(250);
  });

  it('rejects invalid scrollY, mismatched canonical URL, or trashed items in trackScroll', async () => {
    const storage = createChromeLocalStorageStub();
    vi.stubGlobal('chrome', { storage: { local: storage.area } });

    const saved = await savePage(basePage);
    expect(await trackScroll(saved.id, saved.url, -1)).toBe(false);
    expect(await trackScroll(saved.id, saved.url, Number.POSITIVE_INFINITY)).toBe(false);
    expect(await trackScroll(saved.id, 'https://example.com/other', 200)).toBe(false);
    expect(await trackScroll('non-existent', saved.url, 200)).toBe(false);

    await trashSavedPage(saved.id);
    expect(await trackScroll(saved.id, saved.url, 200)).toBe(false);
    expect(storage.set).not.toHaveBeenCalled();
  });

  it('cleans up reading positions on permanentlyDeleteSavedPages, cleanupTrashedPages, replaceLibraryData, and applyRemoteBoardMerge', async () => {
    const storage = createChromeLocalStorageStub();
    vi.stubGlobal('chrome', { storage: { local: storage.area } });

    const first = await savePage({ ...basePage, url: 'https://example.com/one', title: 'One' });
    const second = await savePage({ ...basePage, url: 'https://example.com/two', title: 'Two' });
    const third = await savePage({ ...basePage, url: 'https://example.com/three', title: 'Three' });
    await trackScroll(first.id, first.url, 300);
    await trackScroll(second.id, second.url, 500);
    await trackScroll(third.id, third.url, 700);

    // 1. permanentlyDeleteSavedPages removes first's reading position only.
    await trashSavedPage(first.id);
    await permanentlyDeleteSavedPages([first.id]);
    expect(await getReadingPosition({ id: first.id, scrollY: 0 })).toBe(0);
    expect(await getReadingPosition({ id: second.id, scrollY: 0 })).toBe(500);

    // 2. cleanupTrashedPages removes second's reading position only.
    await trashSavedPage(second.id);
    expect(await cleanupTrashedPages(0)).toBe(1);
    expect(await getReadingPosition({ id: second.id, scrollY: 0 })).toBe(0);
    expect(await getReadingPosition({ id: third.id, scrollY: 0 })).toBe(700);

    // 3. applyRemoteBoardMerge migrates reading position across canonicalKey ID remap and deletes removed items.
    const fourth = await savePage({ ...basePage, url: 'https://example.com/four', title: 'Four' });
    await trackScroll(fourth.id, fourth.url, 950);
    await applyRemoteBoardMerge({
      projects: [],
      items: [{
        id: 'remapped-third-id',
        entryType: 'webpage',
        url: third.url,
        canonicalKey: third.canonicalKey,
        title: third.title,
        summary: third.summary,
        siteName: third.siteName,
        coverUrl: third.coverUrl,
        faviconUrl: third.faviconUrl,
        titleEdited: false,
        summaryEdited: false,
        projectId: null,
        readState: 'unread',
        readAt: null,
        sortOrder: third.sortOrder,
        savedAt: third.savedAt,
        createdAt: third.createdAt,
        updatedAt: third.updatedAt + 10,
        archivedAt: null,
        deletedAt: null,
        aiSuggestion: null,
      }],
      notes: [],
      purges: [],
    }, { origin: 'remote-obsidian' });

    expect(await getReadingPosition({ id: third.id, scrollY: 0 })).toBe(0);
    expect(await getReadingPosition({ id: 'remapped-third-id', scrollY: 0 })).toBe(700);
    expect(await getReadingPosition({ id: fourth.id, scrollY: 0 })).toBe(0);

    // 4. replaceLibraryData clears all reading positions.
    await replaceLibraryData({ projects: [], items: [{ url: 'https://example.com/fresh', title: 'Fresh' }] });
    expect(await getReadingPosition({ id: 'remapped-third-id', scrollY: 0 })).toBe(0);
    expect(storage.store.has(READING_POSITIONS_STORAGE_KEY)).toBe(false);
  });
});
