import 'fake-indexeddb/auto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseHTML } from 'linkedom';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { db } from '../src/core/db/database';
import {
  createProject, saveItemNote, savePage, setSavedPageReadState, setSavedPagesDashboard,
} from '../src/core/db/library';
import type { Item } from '../src/core/db/types';
import {
  Board, BOARD_BATCH_STEP, BOARD_INITIAL_BATCH_SIZE, computeActiveItemCounts, getBoardItemHaystack,
} from '../src/ui/board';
import { boardMessages } from '../src/ui/board-messages';
import * as popupParts from '../src/ui/popup-parts';

const basePage = {
  url: 'https://example.com/doc',
  title: 'Doc',
  summary: 'Summary text',
  siteName: 'Example',
  coverUrl: '',
  faviconUrl: '',
};

afterEach(async () => {
  await Promise.all([db.items.clear(), db.notes.clear(), db.projects.clear(), db.localSecrets.clear()]);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function setupDom(options?: { withRafQueue?: boolean }) {
  const { document, window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', window);
  vi.stubGlobal('document', document);
  vi.stubGlobal('Element', window.Element);
  vi.stubGlobal('HTMLElement', window.HTMLElement);
  vi.stubGlobal('Node', window.Node);
  vi.stubGlobal('navigator', { language: 'en', platform: 'MacIntel' });
  const permissionEvent = { addListener: vi.fn(), removeListener: vi.fn() };
  vi.stubGlobal('chrome', {
    permissions: { contains: async () => false, onAdded: permissionEvent, onRemoved: permissionEvent },
  });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

  let nextId = 1;
  const rafQueue = new Map<number, FrameRequestCallback>();
  if (options?.withRafQueue) {
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      const id = nextId++;
      rafQueue.set(id, cb);
      return id;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      rafQueue.delete(id);
    });
  }

  const flushRafStep = () => {
    const pending = [...rafQueue.entries()];
    rafQueue.clear();
    for (const [, cb] of pending) cb(performance.now());
    return pending.length;
  };

  return { document, window, rafQueue, flushRafStep };
}

describe('board O(N) helpers and WeakMap search cache', () => {
  it('computes dashboard, inbox, and per-project counts in a single pass', async () => {
    const p1 = await createProject('Alpha');
    const p2 = await createProject('Beta');
    const a = await savePage({ ...basePage, url: 'https://example.com/1' }, p1.id);
    const b = await savePage({ ...basePage, url: 'https://example.com/2' }, p1.id);
    const c = await savePage({ ...basePage, url: 'https://example.com/3' }, p2.id);
    const d = await savePage({ ...basePage, url: 'https://example.com/4' }, null);
    await setSavedPagesDashboard([a.id, d.id], true);

    const activeItems = await db.items.toArray();
    const counts = computeActiveItemCounts(activeItems);
    expect(counts.dashboardCount).toBe(2);
    expect(counts.inboxCount).toBe(1);
    expect(counts.byProject.get(p1.id)).toBe(2);
    expect(counts.byProject.get(p2.id)).toBe(1);
    expect(counts.byProject.get('missing')).toBeUndefined();
    expect([b.id, c.id]).toHaveLength(2);
  });

  it('caches lowercased item haystacks by item reference, project name, and locale', async () => {
    const item = await savePage({ ...basePage, url: 'https://example.com/guide', title: 'React Guide' });
    const spy = vi.spyOn(String.prototype, 'toLowerCase');

    const first = getBoardItemHaystack(item, 'Frontend', 'en');
    expect(first).toContain('react guide');
    expect(first).toContain('frontend');
    expect(spy).toHaveBeenCalledTimes(1);

    // Repeated lookup hits WeakMap cache with zero extra lowercasing.
    const second = getBoardItemHaystack(item, 'Frontend', 'en');
    expect(second).toBe(first);
    expect(spy).toHaveBeenCalledTimes(1);

    // Project rename or locale change invalidates cleanly.
    const renamed = getBoardItemHaystack(item, 'Design', 'en');
    expect(renamed).toContain('design');
    expect(spy).toHaveBeenCalledTimes(2);

    const zh = getBoardItemHaystack(item, 'Design', 'zh-CN');
    expect(zh).toContain('design');
    expect(spy).toHaveBeenCalledTimes(3);
  });
});

describe('board split liveQuery subscriptions', () => {
  it('updates note previews without re-querying db.items, and updates item readState without re-querying db.notes', async () => {
    const { document } = setupDom();
    const project = await createProject('Docs');
    const item = await savePage({ ...basePage, url: 'https://example.com/n1', title: 'Note Target' }, project.id);
    await setSavedPagesDashboard([item.id], true);

    const root = createRoot(document.getElementById('root')!);
    try {
      await act(async () => root.render(createElement(Board)));
      await vi.waitFor(() => expect(document.querySelector(`.board-card[data-card-id="${item.id}"]`)).not.toBeNull());

      // Wait for initial notes liveQuery subscription to settle before spying.
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });

      const itemsToArraySpy = vi.spyOn(db.items, 'toArray');
      const notesWhereSpy = vi.spyOn(db.notes, 'where');

      // 1. Saving a note must update the card's note preview without re-reading db.items.
      await act(async () => {
        await saveItemNote(item.id, { handwrittenMd: 'Updated note body', displayMode: 'text' });
      });
      await vi.waitFor(() => {
        expect(document.querySelector('.board-note-preview')?.textContent).toContain('Updated note body');
      });
      expect(itemsToArraySpy).not.toHaveBeenCalled();

      // 2. Updating item readState without changing visible item IDs must NOT re-query db.notes.
      notesWhereSpy.mockClear();
      await act(async () => {
        await setSavedPageReadState(item.id, 'reading');
      });
      await vi.waitFor(() => {
        expect(document.querySelector('.board-status-dot[data-state="reading"]')).not.toBeNull();
      });
      expect(notesWhereSpy).not.toHaveBeenCalled();

      // 3. Opening BoardNoteDrawer still receives live note content.
      await act(async () => {
        document.querySelector<HTMLButtonElement>('.board-note-preview')?.click();
      });
      await vi.waitFor(() => {
        expect(document.querySelector('.board-note-dialog')).not.toBeNull();
        expect(document.querySelector('.board-note-input-wrap')?.textContent).toContain('Updated note body');
      });
    } finally {
      await act(async () => root.unmount());
    }
  });
});

describe('BoardCard memoization and progressive batched mounting', () => {
  it('skips re-rendering sibling BoardCard instances inside Board when only one card changes selection or statusOpen', async () => {
    const { document } = setupDom();
    const itemA = await savePage({ ...basePage, url: 'https://example.com/a', title: 'Alpha' });
    const itemB = await savePage({ ...basePage, url: 'https://example.com/b', title: 'Beta' });
    const itemC = await savePage({ ...basePage, url: 'https://example.com/c', title: 'Gamma' });
    await db.items.bulkUpdate([
      { key: itemA.id, changes: { savedAt: 1_700_000_001_000, inDashboard: true } },
      { key: itemB.id, changes: { savedAt: 1_700_000_002_000, inDashboard: true } },
      { key: itemC.id, changes: { savedAt: 1_700_000_003_000, inDashboard: true } },
    ]);

    const savedDateSpy = vi.spyOn(popupParts, 'savedDate');
    const sourceMarkSpy = vi.spyOn(popupParts, 'SourceMark');
    const root = createRoot(document.getElementById('root')!);
    const t = boardMessages.en;
    const clickButton = (label: string, scope = '') => [...document.querySelectorAll<HTMLButtonElement>(`${scope} button`)]
      .find(button => button.textContent?.endsWith(label))?.click();

    try {
      await act(async () => root.render(createElement(Board)));
      await vi.waitFor(() => expect(document.querySelectorAll('.board-card')).toHaveLength(3));
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });

      // Open status menu on itemA: ONLY itemA's BoardCard should re-render, and savedDate stays memoized.
      savedDateSpy.mockClear();
      sourceMarkSpy.mockClear();
      await act(async () => {
        document.querySelector<HTMLButtonElement>(`.board-card[data-card-id="${itemA.id}"] .board-status-button`)?.click();
      });
      expect(sourceMarkSpy.mock.calls.map(call => call[0].url)).toEqual([itemA.url]);
      expect(savedDateSpy).not.toHaveBeenCalled();

      // Close status menu, enter multi-select, then toggle selection on itemB: ONLY itemB should re-render, and savedDate stays memoized.
      await act(async () => clickButton(t.multiSelect, '.board-context-actions'));
      savedDateSpy.mockClear();
      sourceMarkSpy.mockClear();
      await act(async () => {
        document.querySelector<HTMLButtonElement>(`.board-card[data-card-id="${itemB.id}"] .board-select-button`)?.click();
      });
      expect(sourceMarkSpy.mock.calls.map(call => call[0].url)).toEqual([itemB.url]);
      expect(savedDateSpy).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('mounts 48 cards initially for large lists, progressively reveals remaining chunks via rAF, preserves full Select All, and resets on view/category change', async () => {
    const { document, flushRafStep } = setupDom({ withRafQueue: true });
    const now = Date.now();
    const total = 120;
    await db.items.bulkAdd(Array.from({ length: total }, (_, index): Item => ({
      id: `item-${index + 1}`,
      entryType: 'webpage',
      url: `https://example.com/item-${index + 1}`,
      canonicalKey: `example.com/item-${index + 1}`,
      title: `Article ${index + 1}`,
      summary: `Summary ${index + 1}`,
      siteName: 'example.com',
      coverUrl: '',
      faviconUrl: '',
      projectId: null,
      inDashboard: true,
      readState: 'unread',
      readAt: null,
      scrollY: 0,
      savedAt: now - index * 1000,
      createdAt: now - index * 1000,
      updatedAt: now - index * 1000,
      sortOrder: (total - index) * 1000,
      deletedAt: null,
      archivedAt: null,
      titleEdited: false,
      summaryEdited: false,
      coverEdited: false,
      aiSuggestion: null,
    })));

    const root = createRoot(document.getElementById('root')!);
    const t = boardMessages.en;
    const clickButton = (label: string, scope = '') => [...document.querySelectorAll<HTMLButtonElement>(`${scope} button`)]
      .find(button => button.textContent?.endsWith(label))?.click();

    try {
      await act(async () => root.render(createElement(Board)));
      await vi.waitFor(() => expect(document.querySelectorAll('.board-card')).toHaveLength(BOARD_INITIAL_BATCH_SIZE));

      // Header reports all 120 items even while only the first 48 cards are mounted.
      expect(document.querySelector('.board-context-title')?.textContent).toContain(t.itemCount(total));

      // Select All selects all 120 items immediately without waiting for remaining batches to mount.
      await act(async () => clickButton(t.multiSelect, '.board-context-actions'));
      await act(async () => clickButton(t.selectAll, '.board-multi-actions'));
      expect(document.querySelector('.board-selected-count')?.textContent).toBe(t.selected(total));

      // Flush next rAF chunk -> 48 + 48 = 96 mounted cards.
      await act(async () => { flushRafStep(); });
      expect(document.querySelectorAll('.board-card')).toHaveLength(BOARD_INITIAL_BATCH_SIZE + BOARD_BATCH_STEP);

      // Flush final rAF chunk -> all 120 cards mounted.
      await act(async () => { flushRafStep(); });
      expect(document.querySelectorAll('.board-card')).toHaveLength(total);

      // Switching category resets batch size back to 48 on initial paint.
      await act(async () => {
        document.querySelector<HTMLButtonElement>('.board-all-projects')?.click();
      });
      expect(document.querySelectorAll('.board-card')).toHaveLength(BOARD_INITIAL_BATCH_SIZE);
    } finally {
      await act(async () => root.unmount());
    }
  });
});

describe('GPU and compositor CSS rules', () => {
  it('removes backdrop-filter from static high-volume cards, uses steady M3 Cool Indigo reading-glow-dot without aurora animation, and enables content-visibility on list cards', () => {
    const readCss = (rel: string) => readFileSync(resolve(process.cwd(), rel), 'utf8');
    const themeCss = readCss('src/ui/theme.css');
    const boardCss = readCss('src/ui/board.css');
    const shellCss = readCss('src/ui/shell.css');

    // .liquid-glass-panel keeps backdrop-filter for floating surfaces.
    const panelBlock = themeCss.match(/\.liquid-glass-panel\s*\{[\s\S]*?\n\}/)?.[0] ?? '';
    expect(panelBlock).toContain('backdrop-filter');

    // .liquid-glass-card must NOT apply backdrop-filter across hundreds of static cards.
    const cardBlock = themeCss.match(/\.liquid-glass-card\s*\{[\s\S]*?\n\}/)?.[0] ?? '';
    expect(cardBlock).not.toContain('backdrop-filter');

    // .reading-glow-dot uses steady M3 Cool Indigo token (--dotmark-reading) with zero rainbow/aurora animation.
    const readingDotBlock = themeCss.match(/\.reading-glow-dot\s*\{[\s\S]*?\n\}/)?.[0] ?? '';
    expect(readingDotBlock).toContain('var(--dotmark-reading)');
    expect(themeCss).not.toContain('@keyframes reading-aurora');

    // Static cards enable content-visibility: auto with visibility override for interaction/drag.
    expect(boardCss).toContain('content-visibility: auto;');
    expect(boardCss).toContain('contain-intrinsic-size: auto 300px;');
    expect(shellCss).toContain('content-visibility: auto;');
    expect(shellCss).toContain('contain-intrinsic-size: auto 112px;');
    expect(shellCss).toContain('contain-intrinsic-size: auto 56px;');
  });
});
