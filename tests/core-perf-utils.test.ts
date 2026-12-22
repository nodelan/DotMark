import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { db } from '../src/core/db/database';
import {
  moveSavedPagesOrder, onLibraryMutated, savePage, sortSavedPages,
} from '../src/core/db/library';
import type { Item } from '../src/core/db/types';
import {
  formatSavedDate, getCollator, getLongDateFormatter, getNumberFormatter,
} from '../src/core/formatters';
import {
  getItemSearchHaystack, matchesItemWords, tokenizeQuery,
} from '../src/core/search';
import { resetHlcState } from '../src/core/sync/board-merge';

const baseMeta = {
  summary: 'Design system guidelines',
  siteName: 'Example Docs',
  coverUrl: '',
  faviconUrl: '',
};

afterEach(async () => {
  vi.restoreAllMocks();
  resetHlcState();
  await Promise.all([
    db.items.clear(),
    db.notes.clear(),
    db.projects.clear(),
    db.settings.clear(),
    db.localHandles.clear(),
  ]);
});

describe('formatters cache (P0·3)', () => {
  it('caches Intl.Collator, Intl.DateTimeFormat, and Intl.NumberFormat per locale', () => {
    expect(getCollator('en')).toBe(getCollator('en'));
    expect(getCollator('zh-CN')).toBe(getCollator('zh-CN'));
    expect(getCollator(undefined)).toBe(getCollator(undefined));
    expect(getCollator('en')).not.toBe(getCollator('zh-CN'));

    expect(getLongDateFormatter('en')).toBe(getLongDateFormatter('en'));
    expect(getLongDateFormatter('zh-CN')).toBe(getLongDateFormatter('zh-CN'));
    expect(getLongDateFormatter('en')).not.toBe(getLongDateFormatter('zh-CN'));

    expect(getNumberFormatter('en')).toBe(getNumberFormatter('en'));
    expect(getNumberFormatter('zh-CN')).toBe(getNumberFormatter('zh-CN'));
    expect(getNumberFormatter('en')).not.toBe(getNumberFormatter('zh-CN'));
  });

  it('formats saved dates with MM/DD in the same year and YYYY/MM in other years while keeping full iso/long dates', () => {
    const timestamp = new Date(2026, 3, 7, 14, 30, 0).getTime();
    const sameYearNow = new Date(2026, 11, 23, 2, 30, 0).getTime();
    const nextYearNow = new Date(2027, 0, 5, 9, 0, 0).getTime();
    const prevYearTs = new Date(2025, 11, 18, 12, 0, 0).getTime();

    for (const locale of ['en', 'zh-CN'] as const) {
      expect(formatSavedDate(locale, timestamp, sameYearNow)).toEqual({
        iso: '2026-04-07',
        full: new Intl.DateTimeFormat(locale, { dateStyle: 'long' }).format(new Date(timestamp)),
        short: '04/07',
      });
      expect(formatSavedDate(locale, timestamp, nextYearNow)).toEqual({
        iso: '2026-04-07',
        full: new Intl.DateTimeFormat(locale, { dateStyle: 'long' }).format(new Date(timestamp)),
        short: '2026/04',
      });
      expect(formatSavedDate(locale, prevYearTs, sameYearNow)).toEqual({
        iso: '2025-12-18',
        full: new Intl.DateTimeFormat(locale, { dateStyle: 'long' }).format(new Date(prevYearTs)),
        short: '2025/12',
      });
    }
  });

  it('reuses cached collator in sortSavedPages while preserving natural base-insensitive sorting', async () => {
    const ten = await savePage({ ...baseMeta, url: 'https://item10.example.com/10', title: 'Item 10' });
    const two = await savePage({ ...baseMeta, url: 'https://item2.example.com/2', title: 'item 2' });
    const one = await savePage({ ...baseMeta, url: 'https://item1.example.com/1', title: 'Item 1' });

    expect(sortSavedPages([ten, two, one], 'name', 'en').map(item => item.id)).toEqual([one.id, two.id, ten.id]);
    expect(sortSavedPages([ten, two, one], 'domain', 'en').map(item => item.id)).toEqual([one.id, two.id, ten.id]);
  });
});

describe('search helpers & WeakMap haystack cache (P0·3)', () => {
  function makeItem(overrides: Partial<Item> = {}): Item {
    const now = Date.now();
    return {
      id: 'item-1',
      entryType: 'webpage',
      url: 'https://docs.example.com/liquid-glass',
      canonicalKey: 'https://docs.example.com/liquid-glass',
      title: 'Liquid Glass Architecture',
      summary: 'High contrast neutral tokens',
      siteName: 'DotMark Docs',
      coverUrl: '',
      faviconUrl: '',
      titleEdited: false,
      summaryEdited: false,
      projectId: 'proj-1',
      readState: 'unread',
      readAt: null,
      scrollY: 0,
      sortOrder: now,
      savedAt: now,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      deletedAt: null,
      aiSuggestion: null,
      ...overrides,
    };
  }

  it('tokenizes whitespace-separated queries consistently with locale', () => {
    expect(tokenizeQuery('   ', 'en')).toEqual([]);
    expect(tokenizeQuery('  Liquid   GLASS\tTokens ', 'en')).toEqual(['liquid', 'glass', 'tokens']);
    expect(tokenizeQuery('液态 玻璃  UI', 'zh-CN')).toEqual(['液态', '玻璃', 'ui']);
  });

  it('caches item search haystack per (item, projectName, locale) and invalidates when projectName or locale changes', () => {
    const item = makeItem();
    const spy = vi.spyOn(String.prototype, 'toLocaleLowerCase');

    const first = getItemSearchHaystack(item, 'Design Systems', 'en');
    const second = getItemSearchHaystack(item, 'Design Systems', 'en');
    expect(second).toBe(first);
    expect(spy).toHaveBeenCalledTimes(1);

    // Changing projectName invalidates the cached haystack.
    const renamed = getItemSearchHaystack(item, 'Core UI', 'en');
    expect(renamed).toContain('core ui');
    expect(renamed).not.toContain('design systems');
    expect(spy).toHaveBeenCalledTimes(2);

    // Changing locale invalidates the cached haystack.
    const zh = getItemSearchHaystack(item, 'Core UI', 'zh-CN');
    expect(zh).toContain('core ui');
    expect(spy).toHaveBeenCalledTimes(3);
  });

  it('matches all query words across title, summary, url, siteName, and projectName', () => {
    const item = makeItem();
    const spy = vi.spyOn(String.prototype, 'toLocaleLowerCase');

    // Empty words short-circuit without building haystack.
    expect(matchesItemWords(item, [], 'Design Systems', 'en')).toBe(true);
    expect(spy).not.toHaveBeenCalled();

    expect(matchesItemWords(item, tokenizeQuery('liquid design docs', 'en'), 'Design Systems', 'en')).toBe(true);
    expect(matchesItemWords(item, tokenizeQuery('contrast neutral', 'en'), 'Design Systems', 'en')).toBe(true);
    expect(matchesItemWords(item, tokenizeQuery('liquid missing', 'en'), 'Design Systems', 'en')).toBe(false);
    expect(matchesItemWords(item, tokenizeQuery('design', 'en'), undefined, 'en')).toBe(false);
  });
});

describe('moveSavedPagesOrder interval-rank allocation (P1·5)', () => {
  it('updates ONLY the k moved items when interval gap suffices (middle, top, and bottom)', async () => {
    const a = await savePage({ ...baseMeta, url: 'https://example.com/a', title: 'A' });
    const b = await savePage({ ...baseMeta, url: 'https://example.com/b', title: 'B' });
    const c = await savePage({ ...baseMeta, url: 'https://example.com/c', title: 'C' });
    const d = await savePage({ ...baseMeta, url: 'https://example.com/d', title: 'D' });
    const e = await savePage({ ...baseMeta, url: 'https://example.com/e', title: 'E' });

    const baseUpdatedAt = 1_700_000_000_000;
    await db.items.bulkUpdate([
      { key: a.id, changes: { sortOrder: 500, updatedAt: baseUpdatedAt } },
      { key: b.id, changes: { sortOrder: 400, updatedAt: baseUpdatedAt } },
      { key: c.id, changes: { sortOrder: 300, updatedAt: baseUpdatedAt } },
      { key: d.id, changes: { sortOrder: 200, updatedAt: baseUpdatedAt } },
      { key: e.id, changes: { sortOrder: 100, updatedAt: baseUpdatedAt } },
    ]);
    const before = new Map((await db.items.toArray()).map(item => [item.id, item]));
    const bulkUpdateSpy = vi.spyOn(db.items, 'bulkUpdate');

    // Move [a, e] into the middle after b (between b=400 and c=300).
    await moveSavedPagesOrder([a.id, e.id], b.id, 'after');

    expect(bulkUpdateSpy).toHaveBeenCalledTimes(1);
    const middleUpdates = bulkUpdateSpy.mock.calls[0]![0];
    expect(middleUpdates).toHaveLength(2);
    expect(middleUpdates.map(entry => entry.key)).toEqual([a.id, e.id]);

    const afterMiddle = sortSavedPages(await db.items.toArray(), 'custom');
    expect(afterMiddle.map(item => item.id)).toEqual([b.id, a.id, e.id, c.id, d.id]);
    // Untouched items must keep exact sortOrder, updatedAt, and fieldClock.
    for (const untouchedId of [b.id, c.id, d.id]) {
      const row = await db.items.get(untouchedId);
      const prev = before.get(untouchedId)!;
      expect(row?.sortOrder).toBe(prev.sortOrder);
      expect(row?.updatedAt).toBe(prev.updatedAt);
      expect(row?.fieldClock).toEqual(prev.fieldClock);
    }
    // Moved items received strictly descending evenly-spaced ranks between 400 and 300.
    const movedA = await db.items.get(a.id);
    const movedE = await db.items.get(e.id);
    expect(movedA!.sortOrder).toBeCloseTo(300 + (100 * 2) / 3, 6);
    expect(movedE!.sortOrder).toBeCloseTo(300 + (100 * 1) / 3, 6);
    expect(movedA!.fieldClock?.sortOrder).not.toBe(before.get(a.id)!.fieldClock?.sortOrder);
    expect(movedA!.fieldClock?.title).toBe(before.get(a.id)!.fieldClock?.title);

    // Move [c, d] to the very top (before b).
    bulkUpdateSpy.mockClear();
    await moveSavedPagesOrder([c.id, d.id], b.id, 'before');
    expect(bulkUpdateSpy).toHaveBeenCalledTimes(1);
    expect(bulkUpdateSpy.mock.calls[0]![0]).toHaveLength(2);
    expect(sortSavedPages(await db.items.toArray(), 'custom').map(item => item.id)).toEqual([
      c.id, d.id, b.id, a.id, e.id,
    ]);

    // Move [c, b] to the very bottom (after e).
    bulkUpdateSpy.mockClear();
    await moveSavedPagesOrder([c.id, b.id], e.id, 'after');
    expect(bulkUpdateSpy).toHaveBeenCalledTimes(1);
    expect(bulkUpdateSpy.mock.calls[0]![0]).toHaveLength(2);
    expect(sortSavedPages(await db.items.toArray(), 'custom').map(item => item.id)).toEqual([
      d.id, a.id, e.id, c.id, b.id,
    ]);
  });

  it('falls back to reindexSortOrderInTx when gap is exhausted or legacy ranks tie', async () => {
    const first = await savePage({ ...baseMeta, url: 'https://example.com/1', title: '1' });
    const second = await savePage({ ...baseMeta, url: 'https://example.com/2', title: '2' });
    const third = await savePage({ ...baseMeta, url: 'https://example.com/3', title: '3' });
    const fourth = await savePage({ ...baseMeta, url: 'https://example.com/4', title: '4' });

    // Exhaust floating-point gap between second (1 + 2e-16) and third (1).
    await db.items.bulkUpdate([
      { key: first.id, changes: { sortOrder: 2 } },
      { key: second.id, changes: { sortOrder: 1 + Number.EPSILON } },
      { key: third.id, changes: { sortOrder: 1 } },
      { key: fourth.id, changes: { sortOrder: 0 } },
    ]);

    await moveSavedPagesOrder([first.id, fourth.id], second.id, 'after');
    const ordered = sortSavedPages(await db.items.toArray(), 'custom');
    expect(ordered.map(item => item.id)).toEqual([second.id, first.id, fourth.id, third.id]);
    // Ranks must be strictly descending after fallback reindex.
    for (let i = 1; i < ordered.length; i++) {
      expect(ordered[i - 1]!.sortOrder).toBeGreaterThan(ordered[i]!.sortOrder);
    }
  });

  it('skips DB writes and mutation notifications on a no-op batch reorder', async () => {
    const a = await savePage({ ...baseMeta, url: 'https://example.com/noop-a', title: 'A' });
    const b = await savePage({ ...baseMeta, url: 'https://example.com/noop-b', title: 'B' });
    const c = await savePage({ ...baseMeta, url: 'https://example.com/noop-c', title: 'C' });
    await db.items.bulkUpdate([
      { key: a.id, changes: { sortOrder: 300 } },
      { key: b.id, changes: { sortOrder: 200 } },
      { key: c.id, changes: { sortOrder: 100 } },
    ]);

    const bulkUpdateSpy = vi.spyOn(db.items, 'bulkUpdate');
    const listener = vi.fn();
    const unsub = onLibraryMutated(listener);
    try {
      await moveSavedPagesOrder([a.id, b.id], c.id, 'before');
      expect(bulkUpdateSpy).not.toHaveBeenCalled();
      expect(listener).not.toHaveBeenCalled();
    } finally {
      unsub();
    }
  });
});
