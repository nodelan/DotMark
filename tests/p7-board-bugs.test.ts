import 'fake-indexeddb/auto';
import { parseHTML } from 'linkedom';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { bookmarkTrashStorageKey, type TrashedBookmark } from '../src/core/bookmark-trash';
import { db } from '../src/core/db/database';
import * as library from '../src/core/db/library';
import { createProject, savePage } from '../src/core/db/library';
import type { Item, Note } from '../src/core/db/types';
import { Board } from '../src/ui/board';
import { BoardCard } from '../src/ui/board-card';
import { startPointerDragSession, useBoardCardDrag, useProjectOrderDrag } from '../src/ui/board-drag';
import { useTrashedBookmarks } from '../src/ui/board-grid';
import { boardMessages } from '../src/ui/board-messages';
import { BoardSidebar, useBoardSidePanel } from '../src/ui/board-sidebar';
import { messages } from '../src/ui/messages';
import { reconcileNotesMap } from '../src/ui/board-types';

const basePage = {
  url: 'https://example.com/p7-item',
  title: 'P7 Item',
  summary: 'Summary',
  siteName: 'Example',
  coverUrl: '',
  faviconUrl: '',
};

afterEach(async () => {
  await Promise.all([db.items.clear(), db.notes.clear(), db.projects.clear(), db.localSecrets.clear()]);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function createDom() {
  const { document, window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', window);
  vi.stubGlobal('document', document);
  vi.stubGlobal('Element', window.Element);
  vi.stubGlobal('HTMLElement', window.HTMLElement);
  vi.stubGlobal('Node', window.Node);
  vi.stubGlobal('navigator', { language: 'en', platform: 'MacIntel' });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  return { document, window };
}

describe('P7 bug regressions', () => {
  it('Bug 1: startPointerDragSession does not schedule an orphan rAF when onMoveFrame aborts synchronously', () => {
    const { window } = createDom();
    const rafCalls: FrameRequestCallback[] = [];
    const requestAnimationFrame = vi.fn((cb: FrameRequestCallback) => {
      rafCalls.push(cb);
      return rafCalls.length;
    });
    const cancelAnimationFrame = vi.fn();
    vi.stubGlobal('requestAnimationFrame', requestAnimationFrame);
    vi.stubGlobal('cancelAnimationFrame', cancelAnimationFrame);

    const onAbort = vi.fn();
    const abortDrag = startPointerDragSession({
      pointerId: 1,
      startX: 0,
      startY: 0,
      onActivate: () => true,
      onMoveFrame: () => { abortDrag(); },
      onDrop: vi.fn(),
      onAbort,
    });

    const move = Object.assign(new window.Event('pointermove', { bubbles: true, cancelable: true }), {
      pointerId: 1, button: 0, buttons: 1, clientX: 20, clientY: 20,
    });
    window.dispatchEvent(move);

    expect(onAbort).toHaveBeenCalledTimes(1);
    expect(requestAnimationFrame).not.toHaveBeenCalled();
  });

  it('Bug 2: useBoardCardDrag does not let a finishing prior reorder clobber a newer drag preview or leak rejections', async () => {
    const { document, window } = createDom();
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    const itemA = await savePage({ ...basePage, url: 'https://example.com/a', title: 'A' });
    const itemB = await savePage({ ...basePage, url: 'https://example.com/b', title: 'B' });

    let resolveFirstReorder!: () => void;
    let rejectSecond = false;
    const onReorder = vi.fn(() => {
      if (rejectSecond) return Promise.reject(new Error('WRITE_FAILED'));
      return new Promise<void>(resolve => { resolveFirstReorder = resolve; });
    });

    let latestDrag: ReturnType<typeof useBoardCardDrag> | undefined;
    function Harness({ items }: { items: Item[] }) {
      const drag = useBoardCardDrag({ onReorder });
      latestDrag = drag;
      return createElement('div', { ref: drag.grid, id: 'grid' }, items.map(item => createElement('article', {
        key: item.id,
        'data-card-id': item.id,
        onPointerDown: (e: React.PointerEvent<HTMLElement>) => drag.start(e, item, { ids: [item.id], canReorder: true }),
      })));
    }

    const root = createRoot(document.getElementById('root')!);
    const pointer = (type: string, x: number, y: number, pointerId = 1) => Object.assign(
      new window.Event(type, { bubbles: true, cancelable: true }),
      { button: 0, buttons: type === 'pointerup' ? 0 : 1, pointerId, isPrimary: true, clientX: x, clientY: y },
    );

    try {
      await act(async () => root.render(createElement(Harness, { items: [itemA, itemB] })));
      const grid = document.getElementById('grid')!;
      const cards = [...grid.querySelectorAll<HTMLElement>('[data-card-id]')];
      cards.forEach((card, i) => {
        Object.defineProperties(card, {
          offsetLeft: { value: i * 220, configurable: true },
          offsetTop: { value: 0, configurable: true },
          offsetWidth: { value: 200, configurable: true },
          offsetHeight: { value: 300, configurable: true },
        });
      });
      Object.defineProperty(grid, 'getBoundingClientRect', {
        value: () => ({ left: 0, top: 0, right: 440, bottom: 300, width: 440, height: 300, x: 0, y: 0, toJSON: () => ({}) }),
        configurable: true,
      });
      Object.defineProperty(document, 'elementsFromPoint', { value: () => [grid], configurable: true });

      // Drag 1: move A onto B and drop while onReorder stays pending.
      await act(async () => {
        cards[0]!.dispatchEvent(pointer('pointerdown', 20, 20, 1));
        window.dispatchEvent(pointer('pointermove', 260, 20, 1));
        window.dispatchEvent(pointer('pointerup', 260, 20, 1));
      });
      expect(onReorder).toHaveBeenCalledTimes(1);
      expect(latestDrag?.preview).toMatchObject({ id: itemA.id, placeholder: false });

      // Drag 2 starts BEFORE drag 1's onReorder resolves.
      await act(async () => {
        cards[1]!.dispatchEvent(pointer('pointerdown', 260, 20, 2));
        window.dispatchEvent(pointer('pointermove', 280, 20, 2));
      });
      expect(latestDrag?.preview).toMatchObject({ id: itemB.id, placeholder: true });

      // Drag 1's onReorder now resolves — must NOT wipe out drag 2's active preview!
      await act(async () => {
        resolveFirstReorder();
        await Promise.resolve();
      });
      expect(latestDrag?.preview).toMatchObject({ id: itemB.id, placeholder: true });

      // Abort drag 2, then verify a rejecting onReorder clears preview without unhandled rejection.
      await act(async () => {
        window.dispatchEvent(Object.assign(new window.Event('keydown', { cancelable: true }), { key: 'Escape' }));
      });
      rejectSecond = true;
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
      process.on('unhandledRejection', onUnhandled);
      try {
        await act(async () => {
          cards[0]!.dispatchEvent(pointer('pointerdown', 20, 20, 3));
          window.dispatchEvent(pointer('pointermove', 260, 20, 3));
          window.dispatchEvent(pointer('pointerup', 260, 20, 3));
          await new Promise(resolve => setTimeout(resolve, 10));
        });
        expect(latestDrag?.preview).toBeUndefined();
        expect(unhandled).toEqual([]);
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('Bug 3: useProjectOrderDrag invokes the latest onMove callback if parent re-renders mid-drag', async () => {
    const { document, window } = createDom();
    vi.stubGlobal('matchMedia', () => ({ matches: true }));

    const staleMove = vi.fn().mockResolvedValue(undefined);
    const freshMove = vi.fn().mockResolvedValue(undefined);

    function Harness({ onMove }: { onMove: (s: string, t: string, d: 'before' | 'after') => Promise<unknown> }) {
      const drag = useProjectOrderDrag(onMove);
      return createElement('div', { className: 'board-project-tree' },
        ['p1', 'p2'].map(id => createElement('div', { key: id, 'data-project-row-id': id },
          createElement('button', {
            type: 'button',
            'data-project-order-id': id,
            onPointerDown: (e: React.PointerEvent<HTMLButtonElement>) => drag.start(e, id),
          }, id),
        )),
      );
    }

    const root = createRoot(document.getElementById('root')!);
    const pointer = (type: string, y: number) => Object.assign(
      new window.Event(type, { bubbles: true, cancelable: true }),
      { button: 0, buttons: type === 'pointerup' ? 0 : 1, pointerId: 1, isPrimary: true, clientX: 10, clientY: y },
    );

    try {
      await act(async () => root.render(createElement(Harness, { onMove: staleMove })));
      const tree = document.querySelector<HTMLElement>('.board-project-tree')!;
      const rows = [...tree.children] as HTMLElement[];
      Object.defineProperty(tree, 'getBoundingClientRect', {
        value: () => ({ top: 0, left: 0, right: 200, bottom: 80 }),
        configurable: true,
      });
      rows.forEach((row, index) => {
        Object.defineProperties(row, {
          offsetTop: { value: index * 30, configurable: true },
          offsetHeight: { value: 24, configurable: true },
          offsetLeft: { value: 0, configurable: true },
          offsetWidth: { value: 200, configurable: true },
        });
      });

      const firstBtn = rows[0]!.querySelector('button')!;
      await act(async () => {
        firstBtn.dispatchEvent(pointer('pointerdown', 10));
        window.dispatchEvent(pointer('pointermove', 45));
      });

      // Parent re-renders with a fresh callback before drop.
      await act(async () => root.render(createElement(Harness, { onMove: freshMove })));

      await act(async () => {
        window.dispatchEvent(pointer('pointerup', 45));
      });

      expect(staleMove).not.toHaveBeenCalled();
      expect(freshMove).toHaveBeenCalledWith('p1', 'p2', 'after');
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('Bug 4: useBoardCardDrag ignores non-primary pointerdown so secondary touch cannot cancel an active drag', async () => {
    const { document, window } = createDom();
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    const itemA = await savePage({ ...basePage, url: 'https://example.com/p1', title: 'P1' });
    let latestDrag: ReturnType<typeof useBoardCardDrag> | undefined;

    function Harness() {
      const drag = useBoardCardDrag({ onReorder: vi.fn().mockResolvedValue(undefined) });
      latestDrag = drag;
      return createElement('div', { ref: drag.grid, id: 'grid' },
        createElement('article', {
          'data-card-id': itemA.id,
          onPointerDown: (e: React.PointerEvent<HTMLElement>) => drag.start(e, itemA),
        }),
      );
    }

    const root = createRoot(document.getElementById('root')!);
    try {
      await act(async () => root.render(createElement(Harness)));
      const grid = document.getElementById('grid')!;
      const card = grid.querySelector<HTMLElement>('[data-card-id]')!;
      Object.defineProperty(document, 'elementsFromPoint', { value: () => [grid], configurable: true });

      await act(async () => {
        card.dispatchEvent(Object.assign(new window.Event('pointerdown', { bubbles: true, cancelable: true }), {
          button: 0, buttons: 1, pointerId: 1, isPrimary: true, clientX: 10, clientY: 10,
        }));
        window.dispatchEvent(Object.assign(new window.Event('pointermove', { bubbles: true, cancelable: true }), {
          button: 0, buttons: 1, pointerId: 1, isPrimary: true, clientX: 30, clientY: 10,
        }));
      });
      expect(latestDrag?.draggedItem?.id).toBe(itemA.id);

      // Secondary finger touches the card -> must NOT abort the primary drag.
      await act(async () => {
        card.dispatchEvent(Object.assign(new window.Event('pointerdown', { bubbles: true, cancelable: true }), {
          button: 0, buttons: 1, pointerId: 2, isPrimary: false, clientX: 15, clientY: 15,
        }));
      });
      expect(latestDrag?.draggedItem?.id).toBe(itemA.id);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('Bug 5: useBoardSidePanel guards refreshReturnTarget against out-of-order tabs.query', async () => {
    const { document } = createDom();
    const removedListeners: Array<() => void> = [];
    const slowResolvers: Array<(tabs: chrome.tabs.Tab[]) => void> = [];
    let phase: 'initial' | 'after-remove' = 'initial';

    const tabsQuery = vi.fn(() => {
      if (phase === 'initial') {
        return new Promise<chrome.tabs.Tab[]>(resolve => { slowResolvers.push(resolve); });
      }
      return Promise.resolve([{ id: 20, windowId: 1, url: 'https://fresh.example', lastAccessed: 200 } as chrome.tabs.Tab]);
    });
    const sendMessage = vi.fn().mockResolvedValue({ ok: true, data: {} });
    const sidePanelOpen = vi.fn().mockResolvedValue(undefined);

    vi.stubGlobal('chrome', {
      runtime: { getURL: (p: string) => `chrome-extension://dotmark/${p}`, sendMessage },
      sidePanel: { open: sidePanelOpen, setOptions: vi.fn().mockResolvedValue(undefined) },
      storage: { session: { get: vi.fn().mockResolvedValue({}) }, onChanged: { addListener: vi.fn(), removeListener: vi.fn() } },
      windows: { getCurrent: vi.fn().mockResolvedValue({ id: 1 }) },
      tabs: {
        getCurrent: vi.fn().mockResolvedValue({ id: 99, windowId: 1 }),
        query: tabsQuery,
        onAttached: { addListener: vi.fn(), removeListener: vi.fn() },
        onRemoved: { addListener: (fn: () => void) => removedListeners.push(fn), removeListener: vi.fn() },
        onCreated: { addListener: vi.fn(), removeListener: vi.fn() },
        onActivated: { addListener: vi.fn(), removeListener: vi.fn() },
      },
    });

    let api!: ReturnType<typeof useBoardSidePanel>;
    function Harness() {
      api = useBoardSidePanel({
        onClearFeedback: vi.fn(),
        onOpenError: vi.fn(),
        onOpenFallbackNote: vi.fn(),
        onCloseFallbackNote: vi.fn(),
      });
      return null;
    }

    const root = createRoot(document.getElementById('root')!);
    try {
      await act(async () => root.render(createElement(Harness)));
      await vi.waitFor(() => expect(slowResolvers.length).toBeGreaterThanOrEqual(1));

      // Trigger a newer refresh (e.g. tab removed) that resolves immediately with tab 20.
      phase = 'after-remove';
      await act(async () => {
        removedListeners[0]?.();
        await Promise.resolve();
        await Promise.resolve();
      });

      // Now the OLDER slow queries resolve with a closed tab 10 — must NOT overwrite tab 20!
      await act(async () => {
        for (const resolve of slowResolvers) {
          resolve([{ id: 10, windowId: 1, url: 'https://closed.example', lastAccessed: 500 } as chrome.tabs.Tab]);
        }
        await Promise.resolve();
      });

      api.returnToSidePanelView();
      expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({
        type: 'DOTMARK_RETURN_TO_SIDEPANEL',
        targetTabId: 20,
      }));
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('Bug 6: useBoardSidePanel handles synchronous sendMessage errors by reporting onOpenError', async () => {
    const { document } = createDom();
    const onOpenError = vi.fn();
    vi.stubGlobal('chrome', {
      runtime: {
        getURL: (p: string) => `chrome-extension://dotmark/${p}`,
        sendMessage: vi.fn(() => { throw new Error('EXT_RELOADED'); }),
      },
    });
    let api!: ReturnType<typeof useBoardSidePanel>;
    function Harness() {
      api = useBoardSidePanel({
        onClearFeedback: vi.fn(),
        onOpenError,
        onOpenFallbackNote: vi.fn(),
        onCloseFallbackNote: vi.fn(),
      });
      return null;
    }
    const root = createRoot(document.getElementById('root')!);
    try {
      await act(async () => root.render(createElement(Harness)));
      expect(() => api.openItem({
        ...basePage,
        id: 'i1', entryType: 'webpage', canonicalKey: 'example.com/p7-item', projectId: null,
        readState: 'unread', readAt: null, scrollY: 0, savedAt: 1, createdAt: 1, updatedAt: 1,
        sortOrder: 1, deletedAt: null, archivedAt: null, titleEdited: false, summaryEdited: false,
        coverEdited: false, aiSuggestion: null,
      })).not.toThrow();
      await vi.waitFor(() => expect(onOpenError).toHaveBeenCalledTimes(1));
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('Bug 7: BoardCard status menu close does not steal focus from another focused element', async () => {
    const { document } = createDom();
    const item = await savePage(basePage);
    const noop = () => undefined;

    function Harness({ statusOpen }: { statusOpen: boolean }) {
      return createElement('div', null,
        createElement('input', { id: 'external-search' }),
        createElement(BoardCard, {
          item, locale: 'en', messages: boardMessages.en, section: 'active',
          selecting: false, selected: false, statusOpen, draggable: false, dragPlaceholder: false,
          onOpen: noop, onNote: noop, onSelect: noop, onToggleStatus: noop, onReadState: noop,
          onDragPointerDown: noop, onDelete: noop, onRestore: noop, onPermanentDelete: noop,
        }),
      );
    }

    const root = createRoot(document.getElementById('root')!);
    try {
      await act(async () => root.render(createElement(Harness, { statusOpen: true })));
      const search = document.getElementById('external-search') as HTMLInputElement;
      const statusBtn = document.querySelector<HTMLButtonElement>('.board-status-button')!;
      const statusFocusSpy = vi.spyOn(statusBtn, 'focus');

      // Simulate browser focus having moved to the external search input before menu unmounts.
      Object.defineProperty(document, 'activeElement', { value: search, configurable: true });
      await act(async () => root.render(createElement(Harness, { statusOpen: false })));

      expect(statusFocusSpy).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('Bug 8: BoardCard AI summary prefix uses English colon in en locale and BoardSidebar renders Classic | AI switch without legacy AI hub', async () => {
    const { document } = createDom();
    const item = await savePage(basePage);
    const note: Note = {
      id: 'n1', itemId: item.id, sourceUrl: item.url, handwrittenMd: '', aiSummaryMd: 'Summary body',
      displayMode: 'text', anchors: [], createdAt: 1, updatedAt: 1, deletedAt: null,
    };
    const noop = () => undefined;
    const root = createRoot(document.getElementById('root')!);
    try {
      await act(async () => root.render(createElement('div', null,
        createElement(BoardCard, {
          item, note, locale: 'en', messages: boardMessages.en, section: 'active',
          selecting: false, selected: false, statusOpen: false, draggable: false, dragPlaceholder: false,
          onOpen: noop, onNote: noop, onSelect: noop, onToggleStatus: noop, onReadState: noop,
          onDragPointerDown: noop, onDelete: noop, onRestore: noop, onPermanentDelete: noop,
        }),
        createElement(BoardSidebar, {
          inert: false, aiVerified: false, aiMode: false, view: 'boards', section: 'active', category: 'dashboard',
          showingDashboard: true, projects: [], activeItemCount: 1,
          activeCounts: { dashboardCount: 0, inboxCount: 1, byProject: new Map() },
          dragProject: undefined, words: [], locale: 'en', messages: boardMessages.en, shared: messages.en,
          onReturnToSidePanel: noop, onChangeAiMode: noop, onChangeView: noop, onChangeSection: noop, onSelectProject: noop,
          onStartProjectDrag: noop, onSelectBookmarkFolder: noop, onShowDirectoryMenu: noop, onStartCreate: noop,
        }),
      )));
      expect(document.querySelector('.board-note-preview strong')?.textContent).toBe('AI summary: ');
      expect(document.querySelector('.board-ai-hub')).toBeNull();
      expect(document.querySelector('[data-testid="board-mode-classic"]')?.textContent).toBe('Classic');
      expect(document.querySelector<HTMLButtonElement>('[data-testid="board-mode-ai"]')?.disabled).toBe(true);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('Bug 9: useTrashedBookmarks does not let stale initial storage read overwrite newer onChanged updates', async () => {
    const { document } = createDom();
    let resolveInitialGet!: (val: Record<string, unknown>) => void;
    const listeners: Array<(changes: Record<string, { newValue?: unknown }>, area: string) => void> = [];
    const now = Date.now();
    const oldEntry: TrashedBookmark = {
      id: 'old', originalId: '1', parentId: '1', parentTitle: 'Bar', index: 0,
      title: 'Old', url: 'https://old.example', domain: 'old.example', deletedAt: now,
    };
    const newEntry: TrashedBookmark = {
      id: 'new', originalId: '2', parentId: '1', parentTitle: 'Bar', index: 1,
      title: 'New', url: 'https://new.example', domain: 'new.example', deletedAt: now,
    };

    vi.stubGlobal('chrome', {
      storage: {
        local: { get: vi.fn(() => new Promise(resolve => { resolveInitialGet = resolve; })) },
        onChanged: {
          addListener: (fn: (changes: Record<string, { newValue?: unknown }>, area: string) => void) => listeners.push(fn),
          removeListener: vi.fn(),
        },
      },
    });

    let latest: TrashedBookmark[] = [];
    function Harness() {
      latest = useTrashedBookmarks(30);
      return null;
    }
    const root = createRoot(document.getElementById('root')!);
    try {
      await act(async () => root.render(createElement(Harness)));
      // Newer storage update arrives BEFORE initial get resolves.
      await act(async () => {
        listeners[0]?.({ [bookmarkTrashStorageKey]: { newValue: [newEntry] } }, 'local');
      });
      expect(latest.map(e => e.id)).toEqual(['new']);

      // Stale initial get resolves later — must NOT clobber newer state.
      await act(async () => {
        resolveInitialGet({ [bookmarkTrashStorageKey]: [oldEntry] });
        await Promise.resolve();
      });
      expect(latest.map(e => e.id)).toEqual(['new']);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('Bug 10: Board.run() prevents same-tick concurrent mutations via synchronous busyRef', async () => {
    const { document } = createDom();
    const project = await createProject('P1');
    const item = await savePage(basePage, project.id);
    await library.setSavedPagesDashboard([item.id], true);
    const permissionEvent = { addListener: vi.fn(), removeListener: vi.fn() };
    vi.stubGlobal('chrome', {
      permissions: { contains: async () => false, onAdded: permissionEvent, onRemoved: permissionEvent },
    });

    let resolveArchive!: () => void;
    const archiveSpy = vi.spyOn(library, 'archiveSavedPages').mockImplementation(
      () => new Promise<void>(resolve => { resolveArchive = resolve; }),
    );

    const root = createRoot(document.getElementById('root')!);
    try {
      await act(async () => root.render(createElement(Board)));
      await vi.waitFor(() => expect(document.querySelector(`.board-card[data-card-id="${item.id}"]`)).not.toBeNull());

      const archiveBtn = document.querySelector<HTMLButtonElement>(`.board-card[data-card-id="${item.id}"] [aria-label="Archive"]`)!;
      await act(async () => {
        archiveBtn.click();
        archiveBtn.click();
      });
      expect(archiveSpy).toHaveBeenCalledTimes(1);
      await act(async () => {
        resolveArchive();
        await Promise.resolve();
      });
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('Bug 11: Board changeSection / selectProject closes open sort menu', async () => {
    const { document } = createDom();
    const project = await createProject('P1');
    const item = await savePage(basePage, project.id);
    await library.setSavedPagesDashboard([item.id], true);
    const permissionEvent = { addListener: vi.fn(), removeListener: vi.fn() };
    vi.stubGlobal('chrome', {
      permissions: { contains: async () => false, onAdded: permissionEvent, onRemoved: permissionEvent },
    });

    const root = createRoot(document.getElementById('root')!);
    try {
      await act(async () => root.render(createElement(Board)));
      await vi.waitFor(() => expect(document.querySelector(`.board-card[data-card-id="${item.id}"]`)).not.toBeNull());

      const sortBtn = document.querySelector<HTMLButtonElement>('.board-sort .board-icon-button')!;
      await act(async () => { sortBtn.click(); });
      expect(document.querySelector('.board-sort-menu')).not.toBeNull();
      const projectBtn = document.querySelector<HTMLButtonElement>(`[data-project-order-id="${project.id}"]`)!;
      await act(async () => { projectBtn.click(); });
      expect(document.querySelector('.board-sort-menu')).toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('Bug 12: reconcileNotesMap detects anchor content changes even when updatedAt and anchors.length are equal', () => {
    const baseNote: Note = {
      id: 'n1', itemId: 'i1', sourceUrl: 'https://example.com', handwrittenMd: 'Hi', aiSummaryMd: '',
      displayMode: 'text', createdAt: 100, updatedAt: 200, deletedAt: null,
      anchors: [{
        blockId: 'B1', heading: 'Intro', point: 'Old point', exactQuote: 'Old quote',
        prefix: '', suffix: '', textFragmentUrl: 'https://example.com#:~:text=Old',
      }],
    };
    const updatedNote: Note = {
      ...baseNote,
      anchors: [{
        blockId: 'B2', heading: 'Next', point: 'New point', exactQuote: 'New quote',
        prefix: '', suffix: '', textFragmentUrl: 'https://example.com#:~:text=New',
      }],
    };
    const prev = new Map<string, Note>([['i1', baseNote]]);
    const next = reconcileNotesMap(prev, [updatedNote]);
    expect(next).not.toBe(prev);
    expect(next.get('i1')?.anchors[0]?.blockId).toBe('B2');
  });
});
