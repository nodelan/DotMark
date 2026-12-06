import { afterEach, describe, expect, it, vi } from 'vitest';
import { openSavedTab } from '../src/core/lateron/tab-navigation';
import {
  bindNoteSplitTab, clearPendingNotePanel, getNoteSplitTab, hasNoteSplitTabsInWindow,
  isFreshPendingNote, matchesPendingNoteWindow, noteSplitTabsStorageKey, panelHandoffTtlMs,
  parseNoteSplitTabs, pendingNoteStorageKey, pendingNoteTtlMs, readNoteSplitTabs,
  readPendingNotePanel, setPendingNotePanel, unbindNoteSplitTab, updateNoteSplitTabWindow,
  type NoteSplitTabBinding, type PendingNotePanel,
} from '../src/core/note-split';

const sampleUrl = 'https://example.com/posts/split-view';

function makePending(overrides: Partial<PendingNotePanel> = {}): PendingNotePanel {
  return {
    itemId: 'item-1',
    url: sampleUrl,
    canonicalKey: sampleUrl,
    windowId: 5,
    at: 10_000,
    ...overrides,
  };
}

function stubSessionStorage(initial: Record<string, unknown> = {}) {
  const store: Record<string, unknown> = { ...initial };
  const get = vi.fn(async (key: string) => ({ [key]: store[key] }));
  const set = vi.fn(async (items: Record<string, unknown>) => { Object.assign(store, items); });
  const remove = vi.fn(async (key: string) => { delete store[key]; });
  vi.stubGlobal('chrome', {
    storage: { session: { get, set, remove } },
  });
  return { store, get, set, remove };
}

const tabList = (properties: Pick<chrome.tabs.Tab, 'id' | 'windowId'> & Partial<chrome.tabs.Tab>): chrome.tabs.Tab => ({
  active: false, autoDiscardable: true, discarded: false, frozen: false, highlighted: false, index: 0,
  groupId: -1, incognito: false, lastAccessed: 0, pinned: false, selected: false, ...properties,
});

function stubNavigation(tabs: chrome.tabs.Tab[], focused = { id: 1, incognito: false }) {
  const query = vi.fn(async () => [...tabs]);
  const update = vi.fn(async (id: number) => tabs.find((tab) => tab.id === id));
  const focus = vi.fn().mockResolvedValue(undefined);
  const create = vi.fn(async ({ url, windowId }: chrome.tabs.CreateProperties) => {
    const tab = tabList({ id: 20, windowId: windowId ?? 1, pendingUrl: url, active: true });
    tabs.push(tab);
    return tab;
  });
  vi.stubGlobal('chrome', {
    tabs: { query, update, create },
    windows: {
      update: focus,
      get: vi.fn(async (id: number) => ({ id, incognito: tabs.find((tab) => tab.windowId === id)?.incognito ?? false })),
      getLastFocused: vi.fn(async () => focused),
    },
  });
  return { query, update, create, focus };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('note-split helpers', () => {
  it('validates freshness and shape in isFreshPendingNote', () => {
    const pending = makePending({ at: 10_000 });
    expect(isFreshPendingNote(pending, 10_000)).toBe(true);
    expect(isFreshPendingNote(pending, 10_000 + pendingNoteTtlMs - 1)).toBe(true);
    expect(isFreshPendingNote(pending, 10_000 + pendingNoteTtlMs)).toBe(false);
    expect(isFreshPendingNote(pending, 10_000 + panelHandoffTtlMs, panelHandoffTtlMs)).toBe(false);
    expect(isFreshPendingNote(pending, 9_999)).toBe(false);

    expect(isFreshPendingNote(null, 10_000)).toBe(false);
    expect(isFreshPendingNote({ ...pending, itemId: '' }, 10_000)).toBe(false);
    expect(isFreshPendingNote({ ...pending, url: '' }, 10_000)).toBe(false);
    expect(isFreshPendingNote({ ...pending, canonicalKey: '' }, 10_000)).toBe(false);
    expect(isFreshPendingNote({ ...pending, at: Number.NaN }, 10_000)).toBe(false);
    expect(isFreshPendingNote({ ...pending, windowId: -1 }, 10_000)).toBe(false);
    expect(isFreshPendingNote({ ...pending, windowId: undefined }, 10_000)).toBe(true);
  });

  it('matches window ids permissively when either side is undefined', () => {
    const bound = makePending({ windowId: 5 });
    const unbound = makePending({ windowId: undefined });

    expect(matchesPendingNoteWindow(bound, 5)).toBe(true);
    expect(matchesPendingNoteWindow(bound, 6)).toBe(false);
    expect(matchesPendingNoteWindow(bound, undefined)).toBe(true);
    expect(matchesPendingNoteWindow(unbound, 5)).toBe(true);
    expect(matchesPendingNoteWindow(unbound, undefined)).toBe(true);
  });

  it('stores, reads, filters by window/ttl, and conditionally clears pending notes', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const { store, remove } = stubSessionStorage();
    const pending = makePending({ itemId: 'item-a', windowId: 5, at: 10_000 });

    await setPendingNotePanel(pending);
    expect(store[pendingNoteStorageKey]).toEqual(pending);
    expect(await readPendingNotePanel(5)).toEqual(pending);
    expect(await readPendingNotePanel(9)).toBeUndefined();
    expect(await readPendingNotePanel()).toEqual(pending);

    // Clearing another itemId leaves a fresh handoff intact.
    await clearPendingNotePanel('item-b');
    expect(remove).not.toHaveBeenCalled();
    expect(store[pendingNoteStorageKey]).toEqual(pending);

    // Clearing the matching itemId removes it.
    await clearPendingNotePanel('item-a');
    expect(remove).toHaveBeenCalledWith(pendingNoteStorageKey);
    expect(store[pendingNoteStorageKey]).toBeUndefined();

    // Clearing with an itemId still removes stale entries.
    await setPendingNotePanel(pending);
    vi.advanceTimersByTime(pendingNoteTtlMs);
    expect(await readPendingNotePanel(5)).toBeUndefined();
    await clearPendingNotePanel('other-item');
    expect(store[pendingNoteStorageKey]).toBeUndefined();

    // Unconditional clear always removes the key.
    await setPendingNotePanel(makePending({ itemId: 'item-c', at: Date.now() }));
    await clearPendingNotePanel();
    expect(store[pendingNoteStorageKey]).toBeUndefined();
  });

  it('handles missing or rejecting chrome.storage.session gracefully', async () => {
    const pending = makePending({ at: Date.now() });
    await expect(setPendingNotePanel(pending)).resolves.toBeUndefined();
    await expect(readPendingNotePanel(5)).resolves.toBeUndefined();
    await expect(clearPendingNotePanel('item-1')).resolves.toBeUndefined();

    vi.stubGlobal('chrome', {
      storage: {
        session: {
          get: vi.fn().mockRejectedValue(new Error('denied')),
          set: vi.fn().mockRejectedValue(new Error('denied')),
          remove: vi.fn().mockRejectedValue(new Error('denied')),
        },
      },
    });
    await expect(setPendingNotePanel(pending)).resolves.toBeUndefined();
    await expect(readPendingNotePanel(5)).resolves.toBeUndefined();
    await expect(clearPendingNotePanel()).resolves.toBeUndefined();
  });

  it('binds, reads, updates window, and unbinds tab-scoped note split entries', async () => {
    const { store, remove } = stubSessionStorage();
    const bindingA: NoteSplitTabBinding = {
      tabId: 101,
      windowId: 5,
      itemId: 'item-a',
      url: sampleUrl,
      canonicalKey: sampleUrl,
      boundAt: 1000,
    };
    const bindingB: NoteSplitTabBinding = {
      tabId: 102,
      windowId: 5,
      itemId: 'item-b',
      url: 'https://example.com/posts/second',
      canonicalKey: 'https://example.com/posts/second',
      boundAt: 2000,
    };

    await bindNoteSplitTab(bindingA);
    await bindNoteSplitTab(bindingB);

    expect(await getNoteSplitTab(101)).toEqual(bindingA);
    expect(await getNoteSplitTab(999)).toBeUndefined();
    expect(await hasNoteSplitTabsInWindow(5)).toBe(true);
    expect(await hasNoteSplitTabsInWindow(8)).toBe(false);

    await updateNoteSplitTabWindow(101, 9);
    expect(await getNoteSplitTab(101)).toMatchObject({ tabId: 101, windowId: 9 });
    expect(await hasNoteSplitTabsInWindow(9)).toBe(true);

    const firstRemoval = await unbindNoteSplitTab(101);
    expect(firstRemoval.removed).toMatchObject({ tabId: 101, windowId: 9 });
    expect(await hasNoteSplitTabsInWindow(9)).toBe(false);
    expect(await readNoteSplitTabs()).toEqual({ '102': bindingB });

    const secondRemoval = await unbindNoteSplitTab(102);
    expect(secondRemoval.removed).toEqual(bindingB);
    expect(remove).toHaveBeenCalledWith(noteSplitTabsStorageKey);
    expect(store[noteSplitTabsStorageKey]).toBeUndefined();
  });

  it('filters malformed entries when parsing note split tabs', () => {
    expect(parseNoteSplitTabs(null)).toEqual({});
    expect(parseNoteSplitTabs({
      '10': { tabId: 10, windowId: 1, itemId: 'ok', url: sampleUrl, canonicalKey: sampleUrl, boundAt: 1 },
      '11': { tabId: 99, windowId: 1, itemId: 'mismatch', url: sampleUrl, canonicalKey: sampleUrl, boundAt: 1 },
      '12': { tabId: 12, windowId: -1, itemId: 'bad-win', url: sampleUrl, canonicalKey: sampleUrl, boundAt: 1 },
    })).toEqual({
      '10': { tabId: 10, windowId: 1, itemId: 'ok', url: sampleUrl, canonicalKey: sampleUrl, boundAt: 1 },
    });
  });
});

describe('openSavedTab with sameWindowOnly', () => {
  it('creates a new tab in preferredWindowId instead of reusing a tab in another window', async () => {
    const otherWindowTab = tabList({ id: 3, windowId: 8, url: sampleUrl, active: true });
    const chrome = stubNavigation([otherWindowTab]);

    const opened = await openSavedTab(sampleUrl, 2, { sameWindowOnly: true });
    expect(opened.windowId).toBe(2);
    expect(chrome.update).not.toHaveBeenCalled();
    expect(chrome.create).toHaveBeenCalledWith({ url: sampleUrl, windowId: 2 });
  });

  it('reuses a matching tab when it already exists in preferredWindowId', async () => {
    const otherWindowTab = tabList({ id: 3, windowId: 8, url: sampleUrl, active: true });
    const sameWindowTab = tabList({ id: 4, windowId: 2, url: sampleUrl });
    const chrome = stubNavigation([otherWindowTab, sameWindowTab]);

    const opened = await openSavedTab(sampleUrl, 2, { sameWindowOnly: true });
    expect(opened).toEqual(sameWindowTab);
    expect(chrome.update).toHaveBeenCalledWith(4, { active: true });
    expect(chrome.focus).toHaveBeenCalledWith(2, { focused: true });
    expect(chrome.create).not.toHaveBeenCalled();
  });

  it('still reuses across windows when sameWindowOnly is false or preferredWindowId is omitted', async () => {
    const otherWindowTab = tabList({ id: 3, windowId: 8, url: sampleUrl });
    const chrome = stubNavigation([otherWindowTab]);

    expect(await openSavedTab(sampleUrl, 2, { sameWindowOnly: false })).toEqual(otherWindowTab);
    expect(await openSavedTab(sampleUrl, undefined, { sameWindowOnly: true })).toEqual(otherWindowTab);
    expect(chrome.create).not.toHaveBeenCalled();
  });
});
