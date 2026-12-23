import { parseHTML } from 'linkedom';
import { act, createElement, Fragment } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import {
  BoardBookmarkDragProvider, BoardBookmarkSidebar, BrowserBookmarks, bookmarkDestination, bookmarkFolderLabel, bookmarkFolderOptions,
  bookmarkFolderPathById, bookmarkFolderPathsForKey, boardBookmarkView, editableBookmarkFolderOptions,
  findCurrentBookmark, folderContainsCurrent, previewBookmarkOrder, visibleFolders,
} from '../src/ui/browser-bookmarks';
import { PopupBookmarkEditDialog } from '../src/ui/popup-panels';
import { createBookmarkFolderMovePlanner, moveBrowserBookmarkFolder } from '../src/core/sync/bookmark-folder-move';
import { canonicalKey } from '../src/core/lateron/url';
import { messages } from '../src/ui/messages';

type Node = chrome.bookmarks.BookmarkTreeNode;

function link(id: string, index: number, url: string): Node {
  return { id, parentId: 'folder', index, title: id, url, syncing: false };
}

function folder(id: string, children: Node[]): Node {
  return { id, title: id, children, syncing: false };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

async function mountBookmarkDrag(children: Node[], fullScreen = true) {
  const { document, window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  const event = { addListener: vi.fn(), removeListener: vi.fn() };
  const onMoved = { addListener: vi.fn<(callback: () => void) => void>(), removeListener: vi.fn() };
  const tree = (nodes: Node[]) => [folder('0', [folder('1', [folder('selected', nodes), folder('elsewhere', [])])])];
  const getTree = vi.fn().mockResolvedValue(tree(children));
  const move = vi.fn().mockResolvedValue(undefined);
  const onError = vi.fn();
  const onOpen = vi.fn();
  vi.stubGlobal('window', window);
  vi.stubGlobal('document', document);
  vi.stubGlobal('HTMLElement', window.HTMLElement);
  vi.stubGlobal('Element', window.Element);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('chrome', {
    runtime: { getURL: () => 'chrome-extension://test-extension/' },
    permissions: { contains: async () => true, onAdded: event, onRemoved: event },
    bookmarks: {
      getTree, move, onCreated: event, onRemoved: event, onChanged: event, onMoved,
      onChildrenReordered: event, onImportEnded: event,
    },
  });
  const root = createRoot(document.getElementById('root')!);
  const pointer = (type: string, y: number, pointerId = 1, buttons = type === 'pointerup' ? 0 : 1) =>
    Object.assign(new window.Event(type, { bubbles: true, cancelable: true }), {
      button: 0, buttons, pointerId, isPrimary: true, clientX: 30, clientY: y,
    });

  const common = {
    words: [], sort: 'custom' as const, onClear: () => undefined, onCurrentBookmarkChange: () => undefined,
    locale: 'en' as const, messages: messages.en, saved: new Map(), currentKey: null, onOpen, onError,
  };
  let list: HTMLElement | undefined;
  let hit: HTMLElement | undefined;
  const shifts = new Map<HTMLElement, number>();
  const rows = () => Array.from(list?.children ?? []) as HTMLElement[];
  const order = (entries = rows()) => entries.sort((a, b) => Number(a.style.order) - Number(b.style.order));
  const rowId = (row: HTMLElement) => row.dataset.bookmarkId ?? (row.firstElementChild as HTMLElement).dataset.bookmarkFolderId;
  const rowHeight = (row: HTMLElement) => row.dataset.bookmarkId ? 60 : 40;
  const layoutTop = (row: HTMLElement, entries: HTMLElement[]) => {
    const ordered = order([...entries]);
    return ordered.slice(0, ordered.indexOf(row)).reduce((top, entry) => top + rowHeight(entry) + 8, 0);
  };
  const measure = (target: HTMLElement, listTop: number) => {
    Object.defineProperty(target, 'getBoundingClientRect', { configurable: true, value: () => ({ top: listTop }) });
    const entries = () => Array.from(target.children) as HTMLElement[];
    for (const row of entries()) {
      Object.defineProperty(row, 'offsetTop', { configurable: true, get: () => layoutTop(row, entries()) });
      Object.defineProperty(row, 'offsetHeight', { configurable: true, get: () => rowHeight(row) });
      Object.defineProperty(row, 'getBoundingClientRect', {
        configurable: true, value: () => ({ top: listTop + row.offsetTop + (shifts.get(row) ?? 0), width: 280 }),
      });
      if (!row.dataset.bookmarkId) {
        Object.defineProperty(row.firstElementChild, 'offsetHeight', { configurable: true, value: 40 });
      }
    }
  };
  Object.defineProperty(document, 'elementsFromPoint', {
    value: () => [hit ?? list].filter(Boolean), configurable: true,
  });

  const render = async (folderId = 'selected') => {
    await act(async () => {
      const bookmarks = createElement(BrowserBookmarks, fullScreen
        ? { ...common, folderId, board: { onSelectFolder: () => undefined } } : common);
      root.render(fullScreen ? createElement(BoardBookmarkDragProvider, null, bookmarks) : bookmarks);
    });
    if (!fullScreen) {
      const toggle = document.querySelector<HTMLButtonElement>('.bookmark-tree-toggle[data-bookmark-folder-id="selected"]')!;
      if (toggle.getAttribute('aria-expanded') === 'false') await act(async () => toggle.click());
    }
    list = document.querySelector<HTMLElement>('[data-bookmark-folder-id="selected"] + .bookmark-tree-children') ?? undefined;
    if (list) measure(list, 100);
  };
  await render();
  return {
    document, window, pointer, render, measure, getTree, move, tree, onError, onOpen, shifts,
    row: (id: string) => rows().find(row => rowId(row) === id)!,
    visualOrder: () => order().map(rowId),
    hit: (target?: HTMLElement) => { hit = target; },
    notifyMoved: () => onMoved.addListener.mock.lastCall?.[0](),
    async dispose() {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    },
  };
}

describe('browser bookmark tree', () => {
  const roots = [folder('bar', [
    folder('research', [folder('nested', [link('current', 0, 'https://www.example.com/article#section')])]),
    folder('other', [link('other', 0, 'https://other.example/')]),
  ])];

  it('finds the current bookmark through nested folders and canonical URL variants', () => {
    const [bar] = visibleFolders(roots, [], 'custom', 'en');
    const currentKey = canonicalKey('https://example.com/article');
    expect(folderContainsCurrent(bar!, currentKey)).toBe(true);
    const other = bar!.children.find(child => !('url' in child) && child.id === 'other');
    expect(other && !('url' in other) && folderContainsCurrent(other, currentKey)).toBe(false);
  });

  it('does not expand branches for an unrelated or unavailable current page', () => {
    const [bar] = visibleFolders(roots, [], 'custom', 'en');
    expect(folderContainsCurrent(bar!, canonicalKey('https://unrelated.example/'))).toBe(false);
    expect(folderContainsCurrent(bar!, null)).toBe(false);
  });

  it('locates the native bookmark id for adding and removing the current page', () => {
    expect(findCurrentBookmark(roots, canonicalKey('https://example.com/article'))?.id).toBe('current');
    expect(findCurrentBookmark(roots, canonicalKey('https://unrelated.example/'))).toBeUndefined();
    expect(findCurrentBookmark(roots, undefined)).toBeUndefined();
  });

  it('resolves deduplicated folder paths for the current bookmark across nested folders and virtual roots', () => {
    const wrapped: Node[] = [{
      id: '0',
      title: '',
      syncing: false,
      children: [
        folder('Bookmarks Bar', [
          link('direct', 0, 'https://direct.example/'),
          folder('AI Tools', [
            link('dup-a', 0, 'https://www.example.com/article?utm_source=test'),
            link('dup-b', 1, 'https://example.com/article#top'),
          ]),
          folder('Reading', [
            folder('Deep', [link('deep-copy', 0, 'https://example.com/article')]),
          ]),
        ]),
      ],
    }];

    expect(bookmarkFolderPathsForKey(wrapped, canonicalKey('https://example.com/article'))).toEqual([
      'Bookmarks Bar / AI Tools',
      'Bookmarks Bar / Reading / Deep',
    ]);
    expect(bookmarkFolderPathsForKey(wrapped, canonicalKey('https://direct.example/'))).toEqual(['Bookmarks Bar']);
    expect(bookmarkFolderPathById(wrapped, 'Deep')).toBe('Bookmarks Bar / Reading / Deep');
    expect(bookmarkFolderPathById(wrapped, 'missing')).toBeUndefined();
  });

  it('only offers direct children of the bookmarks bar for the add-bookmark dialog', () => {
    const bar = folder('1', [
      folder('research', [folder('nested', [])]),
      folder('tools', []),
    ]);
    const other = folder('2', [folder('other-child', [])]);
    expect(bookmarkFolderOptions([{ id: '0', title: '', children: [bar, other], syncing: false }])).toEqual([
      { id: 'research', label: 'research' },
      { id: 'tools', label: 'tools' },
    ]);
  });

  it('shows only direct folders of the bookmarks bar in the board overview', () => {
    const bar = folder('1', [
      link('direct', 0, 'https://direct.example/'),
      folder('research', [link('first', 0, 'https://first.example/'), folder('nested', [link('second', 0, 'https://second.example/')])]),
      folder('tools', []),
    ]);
    const other = folder('2', [folder('other-child', [link('third', 0, 'https://third.example/')])]);
    const view = boardBookmarkView([bar, other], '1', [], 'custom', 'en');

    expect(view.kind).toBe('overview');
    expect(view.folders.map(({ id, title, count }) => ({ id, title, count }))).toEqual([
      { id: 'research', title: 'research', count: 2 },
      { id: 'tools', title: 'tools', count: 0 },
    ]);
  });

  it('uses the native bookmark bar type and only counts web links shown in the board', () => {
    const bar: Node = {
      ...folder('42', [
        folder('research', [link('website', 0, 'https://example.com/'), link('settings', 1, 'chrome://settings/')]),
      ]),
      folderType: 'bookmarks-bar',
    };
    const other = folder('1', [folder('unrelated', [])]);

    const view = boardBookmarkView([other, bar], undefined, [], 'custom', 'en');

    expect(view.kind).toBe('overview');
    expect(view.folders.map(({ id, count }) => ({ id, count }))).toEqual([{ id: 'research', count: 1 }]);
  });

  it('keeps ancestor and empty headers as valid folders in the selected bookmark tree', () => {
    const bar = folder('1', [
      folder('parent', [folder('child', [link('page', 0, 'https://child.example/')]), folder('empty', [])]),
    ]);

    const tree = boardBookmarkView([bar], 'parent', [], 'custom', 'en');
    expect(tree).toMatchObject({
      kind: 'tree',
      folders: [{ id: 'parent', count: 1, writable: true, children: [
        { id: 'child', count: 1, children: [{ id: 'page', parentId: 'child' }] },
        { id: 'empty', count: 0, children: [] },
      ] }],
    });
    expect(bookmarkFolderLabel([bar], 'child')).toBe('child');
    expect(boardBookmarkView([bar], 'empty', [], 'custom', 'en')).toMatchObject({
      kind: 'tree',
      folders: [{ id: 'empty', count: 0, writable: true, children: [] }],
    });
  });

  it('initially renders only immediate entries in the board and only exposes editable folders to context menus', async () => {
    const { document, window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
    const bar = folder('1', [
      folder('selected', [
        link('immediate', 0, 'https://immediate.example/'),
        folder('nested', [link('deep', 0, 'https://deep.example/')]),
      ]),
      { ...folder('managed', [folder('managed-child', [])]), unmodifiable: 'managed' },
      { ...folder('built-in', []), folderType: 'other' },
    ]);
    const event = { addListener: vi.fn(), removeListener: vi.fn() };
    vi.stubGlobal('window', window);
    vi.stubGlobal('document', document);
    vi.stubGlobal('HTMLElement', window.HTMLElement);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('chrome', {
      runtime: { getURL: () => 'chrome-extension://test-extension/' },
      permissions: { contains: async () => true, onAdded: event, onRemoved: event },
      bookmarks: {
        getTree: async () => [folder('0', [bar])],
        onCreated: event, onRemoved: event, onChanged: event, onMoved: event, onChildrenReordered: event, onImportEnded: event,
      },
    });
    const root = createRoot(document.getElementById('root')!);
    try {
      const folderMenu = vi.fn();
      const folderKeys = vi.fn();
      await act(async () => {
        root.render(createElement(Fragment, null,
          createElement(BoardBookmarkSidebar, {
            roots: [bar], barLabel: 'Bookmarks bar', selectedFolder: 'selected',
            onSelectFolder: () => undefined, onFolderContextMenu: folderMenu, onFolderMenuKeyDown: folderKeys,
          }),
          createElement(BrowserBookmarks, {
            words: [], sort: 'custom', onClear: () => undefined, onCurrentBookmarkChange: () => undefined,
            folderId: 'selected', board: { onSelectFolder: () => undefined },
            locale: 'en', messages: messages.en, saved: new Map(), currentKey: null,
            onOpen: () => undefined, onError: () => undefined,
          })));
      });

      const nested = document.querySelector<HTMLButtonElement>('.bookmark-tree-toggle[data-bookmark-folder-id="nested"]')!;
      expect(nested.getAttribute('aria-expanded')).toBe('false');
      expect(document.querySelector('[data-bookmark-id="immediate"]')).not.toBeNull();
      expect(document.querySelector('[data-bookmark-id="deep"]')).toBeNull();
      await act(async () => nested.click());
      expect(nested.getAttribute('aria-expanded')).toBe('true');
      expect(document.querySelector('[data-bookmark-id="deep"]')).not.toBeNull();

      // When "selected" is active, its child folder "nested" is expanded; toggling collapses/re-expands it.
      const sidebarToggle = document.querySelector<HTMLButtonElement>('[data-bookmark-toggle-id="selected"]')!;
      expect(sidebarToggle.getAttribute('aria-expanded')).toBe('true');

      const rows = [...document.querySelectorAll<HTMLButtonElement>('.board-nav-item[data-bookmark-folder-id]')];
      for (const row of rows) {
        row.dispatchEvent(new window.Event('contextmenu', { bubbles: true }));
        row.dispatchEvent(new window.Event('keydown', { bubbles: true }));
      }
      expect(rows.filter(row => row.getAttribute('aria-haspopup') === 'menu').map(row => row.dataset.bookmarkFolderId))
        .toEqual(['1', 'selected', 'nested']);
      expect(folderMenu.mock.calls.map(([, folder]) => folder))
        .toEqual([
          { id: '1', title: '1', canEdit: false },
          { id: 'selected', title: 'selected' },
          { id: 'nested', title: 'nested' },
        ]);
      expect(folderKeys.mock.calls.map(([, folder]) => folder))
        .toEqual([
          { id: '1', title: '1', canEdit: false },
          { id: 'selected', title: 'selected' },
          { id: 'nested', title: 'nested' },
        ]);

      await act(async () => { sidebarToggle.click(); });
      expect(sidebarToggle.getAttribute('aria-expanded')).toBe('false');
      expect(document.querySelector('.board-nav-item[data-bookmark-folder-id="nested"]')).toBeNull();
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it('passes pre-removal insertion indexes when reordering within one folder', () => {
    const [bar] = visibleFolders([folder('bar', [
      link('first', 0, 'https://first.example/'),
      link('second', 1, 'https://second.example/'),
      link('third', 2, 'https://third.example/'),
    ])], [], 'custom', 'en');
    const [first, , third] = bar!.children;
    expect(first && 'url' in first && third && 'url' in third && bookmarkDestination(first, third, true))
      .toEqual({ parentId: 'bar', index: 3 });
    expect(first && 'url' in first && third && 'url' in third && bookmarkDestination(first, third, false))
      .toEqual({ parentId: 'bar', index: 2 });
    expect(first && 'url' in first && third && 'url' in third && bookmarkDestination(third, first, true))
      .toEqual({ parentId: 'bar', index: 1 });
  });

  it('uses the target native index when moving into another folder', () => {
    const [bar] = visibleFolders([folder('bar', [
      link('source', 0, 'https://source.example/'),
      folder('destination', [link('target', 1, 'https://target.example/')]),
    ])], [], 'custom', 'en');
    const source = bar!.children[0];
    const destination = bar!.children[1];
    const target = destination && !('url' in destination) ? destination.children[0] : undefined;
    expect(source && 'url' in source && target && 'url' in target && bookmarkDestination(source, target, true))
      .toEqual({ parentId: 'destination', index: 2 });
  });

  it('moves the bookmark placeholder around sibling folders in the same native order', () => {
    const order = ['first', 'folder', 'second', 'third'];

    expect(previewBookmarkOrder(order, 'first', 'second', true)).toEqual(['folder', 'second', 'first', 'third']);
    expect(previewBookmarkOrder(order, 'third', 'first', false)).toEqual(['third', 'first', 'folder', 'second']);
    expect(previewBookmarkOrder(order, 'first', 'missing', false)).toBe(order);
  });

  it('recovers an interrupted full-screen bookmark drag and cancels when the folder changes', async () => {
    const drag = await mountBookmarkDrag([
      link('first', 0, 'https://first.example/'), link('second', 1, 'https://second.example/'),
    ]);
    const { document, window, pointer } = drag;
    let source = drag.row('first');
    const active = () => document.documentElement.dataset.dotmarkDragging === 'true';
    const start = (id: number) => act(async () => {
      source.dispatchEvent(pointer('pointerdown', 130, id));
      window.dispatchEvent(pointer('pointermove', 200, id));
    });
    try {
      await start(1);
      expect(active()).toBe(true);
      // No terminal event was delivered for the first pointer.
      await start(2);
      expect(active()).toBe(true);
      expect(source.getAttribute('data-bookmark-placeholder')).toBe('true');
      await act(async () => window.dispatchEvent(pointer('pointercancel', 200, 99)));
      expect(active()).toBe(false);

      for (const [index, event] of ['blur', 'contextmenu', 'dragstart', 'lostpointercapture', 'pointermove'].entries()) {
        const id = index + 3;
        await start(id);
        expect(active()).toBe(true);
        const interrupted = pointer(event, 200, id, 0);
        await act(async () => {
          if (event === 'lostpointercapture') source.dispatchEvent(interrupted);
          else window.dispatchEvent(interrupted);
        });
        expect(active()).toBe(false);
        expect(interrupted.defaultPrevented).toBe(event === 'dragstart');
        expect(source.hasAttribute('data-bookmark-placeholder')).toBe(false);
      }

      await start(8);
      expect(active()).toBe(true);
      await drag.render('elsewhere');
      expect(active()).toBe(false);
      await drag.render();
      source = drag.row('first');
      await start(9);
      expect(active()).toBe(true);
      await act(async () => window.dispatchEvent(pointer('pointercancel', 200, 9)));
      await act(async () => source.querySelector<HTMLButtonElement>('.bookmark-card-open')?.click());
      expect(drag.onOpen).toHaveBeenCalledWith('https://first.example/');
      expect(drag.move).not.toHaveBeenCalled();
    } finally {
      await drag.dispose();
    }
  });

  it('holds each full-screen reorder until the native tree refreshes and uses mixed sibling insertion indexes', async () => {
    vi.useFakeTimers();
    const first = link('first', 0, 'https://first.example/');
    const sub = folder('sub', []);
    const hidden = link('hidden', 2, 'chrome://settings/');
    const second = link('second', 3, 'https://second.example/');
    const third = link('third', 4, 'https://third.example/');
    const drag = await mountBookmarkDrag([first, sub, hidden, second, third]);
    const { document, window, pointer } = drag;
    const source = drag.row('first');
    const nativeMove = deferred<void>();
    const nativeTree = deferred<Node[]>();
    drag.move.mockReturnValueOnce(nativeMove.promise);
    drag.getTree.mockReturnValueOnce(nativeTree.promise);
    const moveTo = (y: number) => act(async () => window.dispatchEvent(pointer('pointermove', y)));
    try {
      await act(async () => source.dispatchEvent(pointer('pointerdown', 130)));
      for (let i = 0; i < 3; i += 1) {
        await moveTo(314);
        expect(drag.visualOrder()).toEqual(['sub', 'second', 'third', 'first']);
        await moveTo(130);
        expect(drag.visualOrder()).toEqual(['first', 'sub', 'second', 'third']);
      }
      await moveTo(184);
      expect(drag.row('sub').firstElementChild?.getAttribute('data-bookmark-drop')).toBe('true');
      await moveTo(205);
      expect(drag.visualOrder()).toEqual(['sub', 'first', 'second', 'third']);
      await act(async () => window.dispatchEvent(pointer('pointerup', 205)));
      expect(drag.move).toHaveBeenLastCalledWith('first', { parentId: 'selected', index: 2 });
      expect(document.documentElement.dataset.dotmarkDragging).toBeUndefined();
      expect(source.hasAttribute('data-bookmark-placeholder')).toBe(false);
      expect(drag.visualOrder()).toEqual(['sub', 'first', 'second', 'third']);

      await act(async () => nativeMove.resolve(undefined));
      expect(drag.getTree).toHaveBeenCalledTimes(2);
      expect(drag.visualOrder()).toEqual(['sub', 'first', 'second', 'third']);
      expect(source.hasAttribute('data-draggable')).toBe(false);

      const reordered = drag.tree([
        sub, { ...first, index: 1 }, hidden, second, third,
      ]);
      // A native event can deliver a newer tree while the explicit refresh is still stalled.
      drag.getTree.mockResolvedValueOnce(reordered);
      await act(async () => {
        drag.notifyMoved();
        await vi.advanceTimersByTimeAsync(40);
      });
      expect(drag.visualOrder()).toEqual(['sub', 'first', 'second', 'third']);
      expect(source.style.order).toBe('');
      expect(source.dataset.bookmarkIndex).toBe('1');
      expect(source.dataset.draggable).toBe('true');

      await act(async () => source.dispatchEvent(pointer('pointerdown', 178)));
      await moveTo(105);
      expect(drag.visualOrder()).toEqual(['first', 'sub', 'second', 'third']);
      drag.getTree.mockResolvedValueOnce(reordered);
      await act(async () => {
        nativeTree.resolve(drag.tree([first, sub, hidden, second, third]));
        drag.notifyMoved();
        await vi.advanceTimersByTimeAsync(40);
      });
      expect(source.getAttribute('data-bookmark-placeholder')).toBe('true');
      expect(source.dataset.bookmarkIndex).toBe('1');
      drag.getTree.mockResolvedValueOnce(drag.tree([first, sub, hidden, second, third]));
      await act(async () => window.dispatchEvent(pointer('pointerup', 105)));
      expect(drag.move).toHaveBeenLastCalledWith('first', { parentId: 'selected', index: 0 });
      expect(drag.visualOrder()).toEqual(['first', 'sub', 'second', 'third']);
      expect(drag.onError).not.toHaveBeenCalled();
    } finally {
      await drag.dispose();
      vi.useRealTimers();
    }
  });

  it('uses the nested list native index when dropping across folders', async () => {
    const nested = folder('sub', [
      link('hidden', 0, 'chrome://settings/'), folder('inner', []), link('peer', 2, 'https://peer.example/'),
    ]);
    const drag = await mountBookmarkDrag([link('first', 0, 'https://first.example/'), nested]);
    const { window, pointer } = drag;
    try {
      const header = drag.row('sub').firstElementChild as HTMLButtonElement;
      await act(async () => header.click());
      const list = header.nextElementSibling as HTMLElement;
      drag.measure(list, 208);
      drag.hit(list);
      await act(async () => {
        drag.row('first').dispatchEvent(pointer('pointerdown', 130));
        window.dispatchEvent(pointer('pointermove', 302));
      });
      expect(list.querySelector('[data-bookmark-id="peer"]')?.getAttribute('data-bookmark-destination')).toBe('true');
      await act(async () => window.dispatchEvent(pointer('pointerup', 302)));
      expect(drag.move).toHaveBeenCalledWith('first', { parentId: 'sub', index: 3 });
    } finally {
      await drag.dispose();
    }
  });

  it('clears settled previews and permits another drag after a rejected or stalled native move', async () => {
    vi.useFakeTimers();
    const drag = await mountBookmarkDrag([
      link('first', 0, 'https://first.example/'), link('second', 1, 'https://second.example/'),
    ]);
    const { document, window, pointer } = drag;
    const source = drag.row('first');
    const drop = async () => {
      await act(async () => {
        source.dispatchEvent(pointer('pointerdown', 130));
        window.dispatchEvent(pointer('pointermove', 200));
        window.dispatchEvent(pointer('pointerup', 200));
      });
      expect(drag.visualOrder()).toEqual(['second', 'first']);
    };
    try {
      const rejected = deferred<void>();
      drag.move.mockReturnValueOnce(rejected.promise);
      await drop();
      await act(async () => rejected.reject(new Error('Native move rejected')));
      expect(drag.visualOrder()).toEqual(['first', 'second']);
      expect(source.dataset.draggable).toBe('true');

      const stalled = deferred<void>();
      drag.move.mockReturnValueOnce(stalled.promise);
      await drop();
      await act(async () => vi.advanceTimersByTimeAsync(5_000));
      expect(drag.visualOrder()).toEqual(['first', 'second']);
      expect(source.dataset.draggable).toBe('true');
      expect(drag.onError).toHaveBeenCalledTimes(2);

      await act(async () => {
        source.dispatchEvent(pointer('pointerdown', 130));
        window.dispatchEvent(pointer('pointermove', 200));
      });
      await act(async () => stalled.resolve(undefined));
      expect(document.documentElement.dataset.dotmarkDragging).toBe('true');
      expect(source.getAttribute('data-bookmark-placeholder')).toBe('true');
      expect(drag.getTree).toHaveBeenCalledTimes(1);
    } finally {
      await drag.dispose();
      vi.useRealTimers();
    }
  });

  it('animates sibling rows from their current visual position and ignores ghost-only renders', async () => {
    const drag = await mountBookmarkDrag([
      link('first', 0, 'https://first.example/'), link('second', 1, 'https://second.example/'),
    ], false);
    const { document, window, pointer } = drag;
    const source = drag.row('first');
    const peer = drag.row('second');
    const cancel = vi.fn(() => drag.shifts.delete(peer));
    const animatePeer = vi.fn().mockReturnValue({ cancel });
    const animateSource = vi.fn();
    Object.defineProperty(peer, 'animate', { value: animatePeer });
    Object.defineProperty(source, 'animate', { value: animateSource });
    const moveTo = (y: number) => act(async () => window.dispatchEvent(pointer('pointermove', y)));
    try {
      await act(async () => source.dispatchEvent(pointer('pointerdown', 130)));
      await moveTo(200);
      expect(animatePeer.mock.calls[0]?.[0]).toEqual([{ transform: 'translateY(68px)' }, { transform: 'none' }]);
      const ghost = document.querySelector<HTMLElement>('.bookmark-drag-ghost')!;
      const firstPosition = ghost.style.transform;
      drag.shifts.set(peer, 24);
      await moveTo(220);
      await moveTo(173);
      expect(ghost.style.transform).not.toBe(firstPosition);
      expect(animatePeer).toHaveBeenCalledTimes(1);
      expect(cancel).not.toHaveBeenCalled();

      await moveTo(130);
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(animatePeer.mock.calls[1]?.[0]).toEqual([{ transform: 'translateY(-44px)' }, { transform: 'none' }]);
      expect(animateSource).not.toHaveBeenCalled();
    } finally {
      await drag.dispose();
    }
  });

  it('validates native folder destinations against the latest ancestry and preserves mixed sibling indexes', async () => {
    const bar = folder('1', [
      folder('source', [folder('child', [folder('descendant', [])])]),
      link('interleaved', 1, 'https://example.com/'),
      folder('target', []),
      { ...folder('managed', [folder('managed-child', [])]), unmodifiable: 'managed' },
    ]);
    const planner = createBookmarkFolderMovePlanner([bar], 'source');
    expect(planner.plan('source', 'into')).toBeUndefined();
    expect(planner.plan('child', 'into')).toBeUndefined();
    expect(planner.plan('descendant', 'into')).toBeUndefined();
    expect(planner.plan('descendant', 'before')).toBeUndefined();
    expect(planner.plan('managed-child', 'into')).toBeUndefined();
    expect(createBookmarkFolderMovePlanner([bar], '1').canMove).toBe(false);
    expect(createBookmarkFolderMovePlanner([bar], 'managed-child').canMove).toBe(false);
    expect(planner.plan('target', 'after')).toMatchObject({ destination: { parentId: '1', index: 3 } });
    expect(planner.plan('target', 'into')).toMatchObject({ destination: { parentId: 'target' } });

    const move = vi.fn();
    const treeAfterDrag = folder('1', [folder('source', [folder('target', [])])]);
    await expect(moveBrowserBookmarkFolder({ getTree: async () => [folder('0', [treeAfterDrag])], move }, {
      sourceId: 'source', targetId: 'target', position: 'into',
    })).rejects.toThrow('INVALID_BOOKMARK_FOLDER_MOVE');
    expect(move).not.toHaveBeenCalled();
  });

  it.each([
    { view: 'overview grid', selector: '.board-bookmark-folder', folderId: undefined, source: 'source', target: 'third',
      grid: true, destination: { parentId: '1', index: 3 }, transform: 'translate(-112px, 48px)' },
    { view: 'left tree', selector: '.board-bookmark-sidebar-tree .board-nav-item', folderId: undefined, source: 'source', target: 'target',
      grid: false, destination: { parentId: '1', index: 2 }, transform: 'translateY(48px)' },
    { view: 'main tree', selector: '.bookmark-tree-toggle', folderId: 'source', source: 'nested', target: 'sibling',
      grid: false, destination: { parentId: 'source', index: 3 }, transform: 'translateY(48px)' },
  ])('previews and confirms folder moves in the $view', async ({ selector, folderId, source, target, grid, destination, transform }) => {
    const { document, window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
    const proto = window.HTMLDialogElement?.prototype ?? window.HTMLElement.prototype;
    Object.defineProperty(proto, 'showModal', { value: vi.fn(), configurable: true });
    Object.defineProperty(proto, 'close', { value: vi.fn(), configurable: true });
    const bar = folder('1', [
      folder('source', [folder('nested', []), link('interleaved', 1, 'https://example.com/'), folder('sibling', [])]),
      folder('target', []), folder('third', []),
    ]);
    const event = { addListener: vi.fn(), removeListener: vi.fn() };
    const move = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('document', document);
    vi.stubGlobal('window', window);
    vi.stubGlobal('Element', window.Element);
    vi.stubGlobal('HTMLElement', window.HTMLElement);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('chrome', {
      runtime: { getURL: () => 'chrome-extension://test-extension/' },
      permissions: { contains: async () => true, onAdded: event, onRemoved: event },
      bookmarks: {
        getTree: async () => [folder('0', [bar])], move,
        onCreated: event, onRemoved: event, onChanged: event, onMoved: event, onChildrenReordered: event, onImportEnded: event,
      },
    });
    const root = createRoot(document.getElementById('root')!);
    const onFolderMoved = vi.fn();
    const onError = vi.fn();
    const pointer = (type: string, clientX: number, clientY: number) => Object.assign(new window.Event(type, { bubbles: true, cancelable: true }), {
      button: 0, buttons: type === 'pointerup' ? 0 : 1, pointerId: 1, clientX, clientY,
    });
    const dialog = () => document.querySelector<HTMLDialogElement>('#board-bookmark-move-dialog');
    try {
      await act(async () => root.render(createElement(BoardBookmarkDragProvider, {
        children: createElement(Fragment, null,
          createElement(BoardBookmarkSidebar, {
            roots: [bar], barLabel: 'Bookmarks bar', onSelectFolder: () => undefined,
          }),
          createElement(BrowserBookmarks, {
            words: [], sort: 'custom', onClear: () => undefined, onCurrentBookmarkChange: () => undefined, folderId,
            board: { onSelectFolder: () => undefined, onFolderMoved },
            locale: 'en', messages: messages.en, saved: new Map(), currentKey: null, onOpen: () => undefined, onError,
          })),
      })));
      const sourceFolder = document.querySelector<HTMLButtonElement>(`${selector}[data-bookmark-folder-id="${source}"]`)!;
      const targetFolder = document.querySelector<HTMLButtonElement>(`${selector}[data-bookmark-folder-id="${target}"]`)!;
      const barButton = document.querySelector<HTMLElement>('[data-bookmark-folder-id="1"]')!;
      expect(barButton?.hasAttribute('data-bookmark-folder-draggable')).toBe(false);
      expect(sourceFolder.dataset.bookmarkFolderDraggable).toBe('true');
      const sourceRow = sourceFolder.closest<HTMLElement>('[data-bookmark-folder-row]')!;
      const targetRow = targetFolder.closest<HTMLElement>('[data-bookmark-folder-row]')!;
      const list = sourceRow.parentElement!;
      const rows = Array.from(list.children) as HTMLElement[];
      const targetIndex = rows.indexOf(targetRow);
      const ordered = () => [...rows].sort((a, b) => Number(a.style.order) - Number(b.style.order));
      const order = () => rows.map(row => Number(row.style.order));
      const xAt = (index: number) => grid ? (index % 2) * 112 : 0;
      const yAt = (index: number) => (grid ? Math.floor(index / 2) : index) * 48;
      const animate = vi.fn().mockReturnValue({ cancel: vi.fn() });
      Object.defineProperty(targetRow, 'animate', { value: animate });
      Object.defineProperty(list, 'getBoundingClientRect', { value: () => ({ top: 0, left: 0 }) });
      for (const row of rows) {
        Object.defineProperties(row, {
          offsetLeft: { get: () => xAt(ordered().indexOf(row)) },
          offsetTop: { get: () => yAt(ordered().indexOf(row)) },
          offsetWidth: { value: 100 },
          offsetHeight: { value: 40 },
          getBoundingClientRect: { value: () => ({ top: row.offsetTop, left: row.offsetLeft }) },
        });
        const header = row.querySelector('[data-bookmark-folder-id]');
        if (header) Object.defineProperty(header, 'offsetHeight', { value: 40 });
      }
      let crossTarget: HTMLElement | undefined;
      Object.defineProperty(document, 'elementsFromPoint', { value: (x: number, y: number) => {
        const row = ordered().find((_, index) => y >= yAt(index) && y < yAt(index) + 40
          && x >= xAt(index) && x < xAt(index) + 100);
        return [crossTarget ?? row?.querySelector('[data-bookmark-folder-id]') ?? list, list];
      } });
      const start = () => act(async () => sourceFolder.dispatchEvent(pointer('pointerdown', 50, 20)));
      const moveTo = (x: number, y: number) => act(async () => window.dispatchEvent(pointer('pointermove', x, y)));
      const edge = { x: xAt(targetIndex) + (grid ? 8 : 50), y: yAt(targetIndex) + (grid ? 20 : 36) };
      const center = { x: xAt(targetIndex) + 50, y: yAt(targetIndex) + 20 };
      const clearOrder = [0, 0, 0];
      const reordered = targetIndex === 1 ? [1, 0, 2] : [2, 0, 1];

      function expectReorder() {
        expect(sourceFolder.getAttribute('data-bookmark-placeholder')).toBe('true');
        expect(document.documentElement.dataset.dotmarkDragging).toBe('true');
        expect(order()).toEqual(reordered);
        expect(targetFolder.hasAttribute('data-bookmark-drop')).toBe(false);
        expect(document.querySelector('[data-directory-insertion]')).toBeNull();
        expect(document.querySelectorAll('[data-bookmark-placeholder]')).toHaveLength(1);
      }

      async function drop({ x, y }: { x: number; y: number }, action: string) {
        await act(async () => {
          window.dispatchEvent(pointer('pointerup', x, y));
          window.dispatchEvent(new window.Event('click', { cancelable: true }));
        });
        expect(dialog()?.textContent).toContain(`“${source}” ${action}`);
        expect(dialog()?.textContent).toContain(target);
        expect(dialog()?.textContent).toContain(messages.en.bookmarkFolderMoveWarning);
        expect(move).not.toHaveBeenCalled();
        expect(document.documentElement.dataset.dotmarkDragging).toBeUndefined();
        expect(document.querySelector('[data-bookmark-placeholder], [data-bookmark-drop="true"]')).toBeNull();
        expect(order()).toEqual(clearOrder);
      }

      await start();
      if (!folderId && !grid) {
        await moveTo(50, yAt(targetIndex) + 1);
        expect(order()).toEqual(clearOrder);
      }
      await moveTo(edge.x, edge.y);
      expectReorder();
      expect(animate.mock.calls[0]?.[0]).toEqual([{ transform }, { transform: 'none' }]);
      await moveTo(edge.x, edge.y + 1);
      expectReorder();
      expect(animate).toHaveBeenCalledOnce();
      if (!folderId && !grid) {
        crossTarget = barButton;
        await moveTo(50, -20);
        expect(barButton.getAttribute('data-bookmark-drop')).toBe('true');
        expect(order()).toEqual(clearOrder);
        crossTarget = undefined;
      }
      await moveTo(center.x, center.y);
      expect(targetFolder.getAttribute('data-bookmark-drop')).toBe('true');
      expect(order()).toEqual(clearOrder);
      await drop(center, 'into');
      // A native modal emits cancel when Escape is pressed.
      await act(async () => dialog()?.dispatchEvent(new window.Event('cancel', { cancelable: true })));
      expect(dialog()).toBeNull();
      await start();
      await moveTo(edge.x, edge.y);
      await drop(edge, 'after');
      await act(async () => dialog()?.querySelector<HTMLButtonElement>('.popup-panel-secondary')?.click());
      expect(dialog()).toBeNull();
      await start();
      await moveTo(edge.x, edge.y);
      await drop(edge, 'after');
      await act(async () => dialog()?.querySelector<HTMLButtonElement>('.popup-panel-primary')?.click());
      expect(move).toHaveBeenCalledExactlyOnceWith(source, destination);
      expect(onFolderMoved).toHaveBeenCalledOnce();
      expect(onError).not.toHaveBeenCalled();
      expect(dialog()).toBeNull();
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it('renders edit and delete actions on writable bookmark cards and omits them on managed bookmarks', async () => {
    const { document, window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
    const bar = folder('1', [
      folder('tools', [link('editable', 0, 'https://editable.example/')]),
      { ...folder('managed', [link('locked', 0, 'https://locked.example/')]), unmodifiable: 'managed' },
    ]);
    const event = { addListener: vi.fn(), removeListener: vi.fn() };
    vi.stubGlobal('window', window);
    vi.stubGlobal('document', document);
    vi.stubGlobal('HTMLElement', window.HTMLElement);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('chrome', {
      runtime: { getURL: () => 'chrome-extension://test-extension/' },
      permissions: { contains: async () => true, onAdded: event, onRemoved: event },
      bookmarks: {
        getTree: async () => [folder('0', [bar])],
        onCreated: event, onRemoved: event, onChanged: event, onMoved: event, onChildrenReordered: event, onImportEnded: event,
      },
    });
    const root = createRoot(document.getElementById('root')!);
    const onEdit = vi.fn();
    const onDelete = vi.fn();
    try {
      await act(async () => {
        root.render(createElement(BrowserBookmarks, {
          words: [], sort: 'custom', onClear: () => undefined, onCurrentBookmarkChange: () => undefined,
          locale: 'en', messages: messages.en, saved: new Map(), currentKey: null,
          onOpen: () => undefined, onEditBookmark: onEdit, onDeleteBookmark: onDelete, onError: () => undefined,
        }));
      });

      const toggles = [...document.querySelectorAll<HTMLButtonElement>('.bookmark-tree-toggle')];
      for (const toggle of toggles) {
        await act(async () => { toggle.click(); });
      }

      const editableCard = document.querySelector('[data-bookmark-id="editable"]')!;
      const lockedCard = document.querySelector('[data-bookmark-id="locked"]')!;
      const editBtn = editableCard.querySelector<HTMLButtonElement>(`button[aria-label="${messages.en.edit}"]`)!;
      const deleteBtn = editableCard.querySelector<HTMLButtonElement>(`button[aria-label="${messages.en.remove}"]`)!;
      expect(editBtn).not.toBeNull();
      expect(deleteBtn).not.toBeNull();
      expect(lockedCard.querySelector('.bookmark-actions')).toBeNull();

      await act(async () => { editBtn.click(); deleteBtn.click(); });
      expect(onEdit).toHaveBeenCalledWith(expect.objectContaining({ id: 'editable', parentTitle: 'tools' }));
      expect(onDelete).toHaveBeenCalledWith(expect.objectContaining({ id: 'editable', parentTitle: 'tools' }));
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it('supports locating the current bookmark and dropping bookmarks into folders in the side panel', async () => {
    const { document, window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
    const bar = folder('1', [
      folder('tools', [link('current', 0, 'https://current.example/'), link('peer', 1, 'https://peer.example/')]),
      folder('target', [link('other', 0, 'https://other.example/')]),
    ]);
    const event = { addListener: vi.fn(), removeListener: vi.fn() };
    const move = vi.fn().mockResolvedValue(undefined);
    const scrollIntoView = vi.fn();
    Object.defineProperty(window.HTMLElement.prototype, 'scrollIntoView', { value: scrollIntoView, configurable: true });
    vi.stubGlobal('window', window);
    vi.stubGlobal('document', document);
    vi.stubGlobal('HTMLElement', window.HTMLElement);
    vi.stubGlobal('Element', window.Element);
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { cb(0); return 1; });
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('chrome', {
      runtime: { getURL: () => 'chrome-extension://test-extension/' },
      permissions: { contains: async () => true, onAdded: event, onRemoved: event },
      bookmarks: {
        getTree: async () => [folder('0', [bar])],
        move,
        onCreated: event, onRemoved: event, onChanged: event, onMoved: event, onChildrenReordered: event, onImportEnded: event,
      },
    });
    const root = createRoot(document.getElementById('root')!);
    try {
      await act(async () => {
        root.render(createElement(BrowserBookmarks, {
          words: [], sort: 'custom', onClear: () => undefined, onCurrentBookmarkChange: () => undefined,
          locale: 'zh-CN', messages: messages['zh-CN'], saved: new Map(),
          currentKey: canonicalKey('https://current.example/'),
          onOpen: () => undefined, onError: () => undefined,
        }));
      });

      const toolsToggle = document.querySelector<HTMLButtonElement>('.bookmark-tree-toggle[data-bookmark-folder-id="tools"]')!;
      const targetToggle = document.querySelector<HTMLButtonElement>('.bookmark-tree-toggle[data-bookmark-folder-id="target"]')!;
      expect(toolsToggle.getAttribute('aria-expanded')).toBe('true');

      // Collapse current folder manually, then click the locate icon button ("书签居中") to restore & center it.
      await act(async () => { toolsToggle.click(); });
      expect(toolsToggle.getAttribute('aria-expanded')).toBe('false');
      scrollIntoView.mockClear();

      const locateWrap = document.querySelector<HTMLDivElement>('.bookmark-locate-wrap')!;
      const locateBtn = document.querySelector<HTMLButtonElement>('.bookmark-locate-button')!;
      const locateTooltip = document.querySelector<HTMLSpanElement>('.bookmark-locate-tooltip')!;
      expect(locateBtn.getAttribute('aria-label')).toBe('书签居中');
      expect(locateBtn.getAttribute('title')).toBeNull();
      expect(locateTooltip.textContent).toBe('书签居中');
      expect(locateBtn.disabled).toBe(false);
      await act(async () => { locateBtn.click(); });
      expect(locateWrap.dataset.tooltipHidden).toBe('true');
      expect(toolsToggle.getAttribute('aria-expanded')).toBe('true');
      expect(scrollIntoView).toHaveBeenCalledWith({ block: 'center', behavior: 'smooth' });
      await act(async () => {
        locateWrap.dispatchEvent(new window.Event('mouseout', { bubbles: true }));
      });
      expect(locateWrap.getAttribute('data-tooltip-hidden')).toBeNull();

      const cardRow = document.querySelector<HTMLLIElement>('[data-bookmark-id="current"]')!;
      const peerRow = document.querySelector<HTMLLIElement>('[data-bookmark-id="peer"]')!;
      const folderList = cardRow.parentElement!;
      const animatePeer = vi.fn();
      Object.defineProperty(folderList, 'getBoundingClientRect', { value: () => ({ top: 0 }) });
      for (const [index, row] of [cardRow, peerRow].entries()) {
        const top = () => Number(row.style.order || index) * 60;
        Object.defineProperty(row, 'offsetTop', { get: top });
        Object.defineProperty(row, 'offsetHeight', { value: 60 });
        Object.defineProperty(row, 'getBoundingClientRect', {
          value: () => ({ top: top(), bottom: top() + 60, height: 60, width: 280 }),
        });
      }
      Object.defineProperty(peerRow, 'animate', { value: animatePeer });
      let hit: Element = peerRow;
      Object.defineProperty(document, 'elementsFromPoint', {
        value: () => [hit],
        configurable: true,
      });
      const pointerEvent = (type: string, clientX: number, clientY: number) => Object.assign(
        new window.Event(type, { bubbles: true, cancelable: true }),
        { button: 0, pointerId: 1, clientX, clientY },
      );
      // The source row becomes a placeholder in the destination slot before the native tree changes.
      await act(async () => {
        cardRow.dispatchEvent(pointerEvent('pointerdown', 40, 40));
        window.dispatchEvent(pointerEvent('pointermove', 50, 40));
      });
      // Moving into the upper half, midline, lower half, and boundary deadzone of peerRow holds a stable slot without oscillating.
      await act(async () => {
        window.dispatchEvent(pointerEvent('pointermove', 40, 72));
      });
      expect(cardRow.getAttribute('data-bookmark-placeholder')).toBe('true');
      expect(cardRow.style.order).toBe('1');
      expect(peerRow.style.order).toBe('0');
      await act(async () => {
        window.dispatchEvent(pointerEvent('pointermove', 40, 90));
        window.dispatchEvent(pointerEvent('pointermove', 40, 110));
        window.dispatchEvent(pointerEvent('pointermove', 40, 62));
      });
      expect(cardRow.style.order).toBe('1');
      expect(peerRow.style.order).toBe('0');
      expect(animatePeer).toHaveBeenCalled();
      await act(async () => window.dispatchEvent(pointerEvent('pointercancel', 40, 110)));
      expect(move).not.toHaveBeenCalled();

      // Dragging a bookmark onto another folder toggle in the side panel moves it into that folder.
      hit = targetToggle;
      await act(async () => {
        cardRow.dispatchEvent(pointerEvent('pointerdown', 40, 40));
        window.dispatchEvent(pointerEvent('pointermove', 40, 60));
      });
      expect(document.documentElement.dataset.dotmarkDragging).toBe('true');
      expect(cardRow.getAttribute('data-bookmark-placeholder')).toBe('true');
      expect(targetToggle.getAttribute('data-bookmark-drop')).toBe('true');
      expect(document.querySelector('.bookmark-drag-warning')?.textContent).toBe(messages['zh-CN'].bookmarkDragWarning);
      await act(async () => {
        window.dispatchEvent(pointerEvent('pointerup', 40, 60));
      });
      expect(document.documentElement.dataset.dotmarkDragging).toBeUndefined();
      expect(cardRow.getAttribute('data-bookmark-placeholder')).toBeNull();
      expect(move).toHaveBeenCalledWith('current', { parentId: 'target' });
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it('places folders before web bookmarks when bookmarkSort is kind', () => {
    const bar = folder('1', [
      folder('mixed', [
        link('first-page', 0, 'https://first.example/'),
        folder('sub-a', [link('inside-a', 0, 'https://a.example/')]),
        link('second-page', 1, 'https://second.example/'),
        folder('sub-b', [link('inside-b', 0, 'https://b.example/')]),
      ]),
    ]);

    const customTree = boardBookmarkView([bar], 'mixed', [], 'custom', 'zh-CN', 'custom');
    expect(customTree.folders[0]?.children.map(child => child.id)).toEqual([
      'first-page', 'sub-a', 'second-page', 'sub-b',
    ]);

    const kindTree = boardBookmarkView([bar], 'mixed', [], 'custom', 'zh-CN', 'kind');
    expect(kindTree.folders[0]?.children.map(child => child.id)).toEqual([
      'sub-a', 'sub-b', 'first-page', 'second-page',
    ]);
  });

  it('sorts bookmark folders and web links newest-first when bookmarkSort is date', () => {
    const bar = folder('1', [
      { ...folder('older-dir', [link('older-child', 0, 'https://older.example/')]), dateAdded: 100 },
      {
        ...folder('newer-dir', [
          { ...link('old-page', 0, 'https://old.example/'), dateAdded: 200 },
          { ...folder('mid-sub', []), dateAdded: 350 },
          { ...link('new-page', 1, 'https://new.example/'), dateAdded: 500 },
        ]),
        dateAdded: 400,
      },
    ]);

    const overview = boardBookmarkView([bar], '1', [], 'custom', 'zh-CN', 'date');
    expect(overview.kind).toBe('overview');
    expect(overview.folders.map(item => item.id)).toEqual(['newer-dir', 'older-dir']);

    const tree = boardBookmarkView([bar], 'newer-dir', [], 'custom', 'zh-CN', 'date');
    expect(tree.kind).toBe('tree');
    expect(tree.folders[0]?.children.map(child => child.id)).toEqual(['new-page', 'mid-sub', 'old-page']);
  });

  it('collects writable nested bookmark folders with path labels and lets the edit dialog change folders', async () => {
    const bar = folder('1', [
      folder('design', [folder('inspiration', [])]),
      { ...folder('managed', [folder('locked-child', [])]), unmodifiable: 'managed' },
    ]);
    const other = folder('2', [folder('reading', [])]);
    const options = editableBookmarkFolderOptions([bar, other]);
    expect(options).toEqual([
      { id: '1', label: '1' },
      { id: 'design', label: '1 / design' },
      { id: 'inspiration', label: '1 / design / inspiration' },
      { id: '2', label: '2' },
      { id: 'reading', label: '2 / reading' },
    ]);

    const { document, window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
    const proto = window.HTMLDialogElement?.prototype ?? window.HTMLElement.prototype;
    Object.defineProperty(proto, 'showModal', { value: vi.fn(), configurable: true });
    Object.defineProperty(proto, 'close', { value: vi.fn(), configurable: true });
    vi.stubGlobal('window', window);
    vi.stubGlobal('document', document);
    vi.stubGlobal('HTMLElement', window.HTMLElement);
    vi.stubGlobal('Node', window.Node);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

    const onSave = vi.fn().mockResolvedValue(undefined);
    const onClose = vi.fn();
    const root = createRoot(document.getElementById('root')!);
    try {
      await act(async () => {
        root.render(createElement(PopupBookmarkEditDialog, {
          bookmark: { title: 'Example', url: 'https://example.com', parentId: 'design' },
          folders: options,
          locale: 'zh-CN',
          onSave,
          onClose,
        }));
      });
      const trigger = document.querySelector<HTMLButtonElement>('#edit-bookmark-folder-select')!;
      expect(trigger.dataset.value).toBe('design');
      await act(async () => { trigger.click(); });
      const option = document.querySelector<HTMLButtonElement>('[data-option-value="reading"]')!;
      expect(option).not.toBeNull();
      await act(async () => { option.click(); });
      expect(trigger.dataset.value).toBe('reading');
      const form = document.querySelector<HTMLFormElement>('#edit-bookmark-form')!;
      await act(async () => {
        form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
      });
      expect(onSave).toHaveBeenCalledWith({
        title: 'Example',
        url: 'https://example.com/',
        parentId: 'reading',
      });
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it('expands clicked sidebar folder in accordion mode and resets on clicking the bookmarks bar', async () => {
    const bar = folder('1', [
      folder('alpha', [folder('alpha-child', [link('a', 0, 'https://a.example/')])]),
      folder('beta', [folder('beta-child', [link('b', 0, 'https://b.example/')])]),
    ]);
    const { document, window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
    vi.stubGlobal('window', window);
    vi.stubGlobal('document', document);
    vi.stubGlobal('HTMLElement', window.HTMLElement);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

    let selected: string | undefined;
    const root = createRoot(document.getElementById('root')!);
    const renderSidebar = () => root.render(createElement(BoardBookmarkSidebar, {
      roots: [bar],
      barLabel: '书签栏',
      selectedFolder: selected,
      locale: 'zh-CN',
      onSelectFolder: (id) => {
        selected = id;
        renderSidebar();
      },
    }));

    try {
      await act(async () => { renderSidebar(); });
      // Initial bookmarks bar state shows only direct folders, all subtrees collapsed.
      expect(document.querySelector('.board-nav-item[data-bookmark-folder-id="alpha-child"]')).toBeNull();
      expect(document.querySelector('.board-nav-item[data-bookmark-folder-id="beta-child"]')).toBeNull();

      // Clicking "alpha" expands alpha-child.
      await act(async () => {
        document.querySelector<HTMLButtonElement>('.board-nav-item[data-bookmark-folder-id="alpha"]')!.click();
      });
      expect(document.querySelector('.board-nav-item[data-bookmark-folder-id="alpha-child"]')).not.toBeNull();
      expect(document.querySelector('.board-nav-item[data-bookmark-folder-id="beta-child"]')).toBeNull();

      // Clicking "beta" collapses alpha-child and expands beta-child.
      await act(async () => {
        document.querySelector<HTMLButtonElement>('.board-nav-item[data-bookmark-folder-id="beta"]')!.click();
      });
      expect(document.querySelector('.board-nav-item[data-bookmark-folder-id="alpha-child"]')).toBeNull();
      expect(document.querySelector('.board-nav-item[data-bookmark-folder-id="beta-child"]')).not.toBeNull();

      // Clicking the bookmarks bar collapses everything back to the original state.
      await act(async () => {
        document.querySelector<HTMLButtonElement>('.board-nav-item[data-bookmark-folder-id="1"]')!.click();
      });
      expect(document.querySelector('.board-nav-item[data-bookmark-folder-id="alpha-child"]')).toBeNull();
      expect(document.querySelector('.board-nav-item[data-bookmark-folder-id="beta-child"]')).toBeNull();
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it('searches across all bookmarks and filters sidebar folders to matching link counts', async () => {
    const bar = folder('1', [
      folder('work', [
        link('github-repo', 0, 'https://github.com/dotmark/app'),
        folder('deep', [link('github-docs', 0, 'https://docs.github.com/en')]),
      ]),
      folder('github-empty', []),
      folder('music', [link('songs', 0, 'https://music.example/')]),
    ]);
    const other = folder('2', [link('other-github', 0, 'https://github.com/other/repo')]);

    const globalView = boardBookmarkView([bar, other], undefined, ['github'], 'custom', 'zh-CN');
    expect(globalView.kind).toBe('tree');
    expect(globalView.folders.map(item => ({ id: item.id, count: item.count }))).toEqual([
      { id: '1', count: 2 },
      { id: '2', count: 1 },
    ]);

    const { document, window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
    vi.stubGlobal('window', window);
    vi.stubGlobal('document', document);
    vi.stubGlobal('HTMLElement', window.HTMLElement);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const root = createRoot(document.getElementById('root')!);
    try {
      await act(async () => {
        root.render(createElement(BoardBookmarkSidebar, {
          roots: [bar, other],
          barLabel: '书签栏',
          words: ['github'],
          locale: 'zh-CN',
          onSelectFolder: () => undefined,
        }));
      });
      const items = [...document.querySelectorAll<HTMLButtonElement>('.board-nav-item[data-bookmark-folder-id]')].map(btn => ({
        id: btn.dataset.bookmarkFolderId,
        count: btn.querySelector('.board-nav-count')?.textContent,
      }));
      expect(items).toEqual([
        { id: '1', count: '2' },
        { id: 'work', count: '2' },
        { id: 'deep', count: '1' },
      ]);
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it('renders add-to-board action in full-screen bookmarks with saved and read-only states', async () => {
    const savedUrl = 'https://saved.example/post';
    const unsavedUrl = 'https://new.example/post';
    const managedUrl = 'https://managed.example/doc';
    const event = { addListener: vi.fn(), removeListener: vi.fn() };
    const tree = [folder('0', [folder('1', [folder('work', [
      link('unsaved', 0, unsavedUrl),
      link('saved', 1, savedUrl),
      { ...folder('managed', [link('ro', 0, managedUrl)]), unmodifiable: 'managed' },
    ])])])];
    const { document, window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
    vi.stubGlobal('window', window);
    vi.stubGlobal('document', document);
    vi.stubGlobal('HTMLElement', window.HTMLElement);
    vi.stubGlobal('Element', window.Element);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('chrome', {
      runtime: { getURL: (path: string) => `chrome-extension://dotmark/${path}` },
      permissions: { contains: vi.fn().mockResolvedValue(true), onAdded: event, onRemoved: event },
      bookmarks: {
        getTree: vi.fn().mockResolvedValue(tree),
        onCreated: event, onRemoved: event, onChanged: event, onMoved: event, onChildrenReordered: event, onImportEnded: event,
      },
    });

    const onAddBookmarkToBoard = vi.fn();
    const saved = new Map([[canonicalKey(savedUrl)!, {
      id: 'item-1', url: savedUrl, canonicalKey: canonicalKey(savedUrl)!, title: 'Saved',
      summary: '', siteName: 'saved.example', coverUrl: '', faviconUrl: '',
      entryType: 'webpage' as const, titleEdited: false, summaryEdited: false,
      projectId: 'proj-1', readState: 'unread' as const, readAt: null, scrollY: 0,
      sortOrder: 1, savedAt: 1, createdAt: 1, updatedAt: 1, archivedAt: null, deletedAt: null, aiSuggestion: null,
    }]]);

    const root = createRoot(document.getElementById('root')!);
    try {
      await act(async () => {
        root.render(createElement(BrowserBookmarks, {
          locale: 'zh-CN',
          messages: messages['zh-CN'],
          saved,
          words: [],
          sort: 'custom',
          folderId: 'work',
          currentKey: null,
          board: { onSelectFolder: () => undefined },
          onAddBookmarkToBoard,
          onEditBookmark: () => undefined,
          onDeleteBookmark: () => undefined,
          onOpen: () => undefined,
          onClear: () => undefined,
          onCurrentBookmarkChange: () => undefined,
          onError: () => undefined,
        }));
      });

      // Expand managed subfolder so its read-only bookmark card renders.
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-bookmark-folder-id="managed"]')!.click();
      });

      const unsavedButtons = [...document.querySelectorAll<HTMLButtonElement>('[data-bookmark-id="unsaved"] .bookmark-actions > button')];
      expect(unsavedButtons.map(button => button.getAttribute('aria-label'))).toEqual(['添加到项目看板', '修改', '删除']);
      expect(unsavedButtons[0]?.disabled).toBe(false);
      expect(unsavedButtons[0]?.querySelector('svg.add-to-board-icon')).not.toBeNull();
      await act(async () => { unsavedButtons[0]!.click(); });
      expect(onAddBookmarkToBoard).toHaveBeenCalledWith(expect.objectContaining({ id: 'unsaved', url: unsavedUrl }));

      const savedButtons = [...document.querySelectorAll<HTMLButtonElement>('[data-bookmark-id="saved"] .bookmark-actions > button')];
      expect(savedButtons.map(button => button.getAttribute('aria-label'))).toEqual(['已在项目看板', '修改', '删除']);
      expect(savedButtons[0]?.disabled).toBe(true);
      expect(savedButtons[0]?.dataset.saved).toBe('true');

      const roButtons = [...document.querySelectorAll<HTMLButtonElement>('[data-bookmark-id="ro"] .bookmark-actions > button')];
      expect(roButtons.map(button => button.getAttribute('aria-label'))).toEqual(['添加到项目看板']);
      expect(roButtons[0]?.disabled).toBe(false);

      // Without onAddBookmarkToBoard (side panel mode), only Edit and Delete appear.
      await act(async () => {
        root.render(createElement(BrowserBookmarks, {
          locale: 'zh-CN',
          messages: messages['zh-CN'],
          saved,
          words: [],
          sort: 'custom',
          currentKey: null,
          onEditBookmark: () => undefined,
          onDeleteBookmark: () => undefined,
          onOpen: () => undefined,
          onClear: () => undefined,
          onCurrentBookmarkChange: () => undefined,
          onError: () => undefined,
        }));
      });
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-bookmark-folder-id="work"]')!.click();
      });
      const sidePanelButtons = [...document.querySelectorAll<HTMLButtonElement>('[data-bookmark-id="unsaved"] .bookmark-actions > button')];
      expect(sidePanelButtons.map(button => button.getAttribute('aria-label'))).toEqual(['修改', '删除']);
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it('throttles pointermove hit-testing to one requestAnimationFrame per frame and cancels cleanly on up and cancel', async () => {
    const drag = await mountBookmarkDrag([
      link('first', 0, 'https://first.example/'),
      link('second', 1, 'https://second.example/'),
      link('third', 2, 'https://third.example/'),
    ], false);
    const { document, window, pointer } = drag;
    const frames = new Map<number, FrameRequestCallback>();
    let nextFrameId = 1;
    const cancelAnimationFrame = vi.fn((id: number) => { frames.delete(id); });
    const requestAnimationFrame = vi.fn((cb: FrameRequestCallback) => {
      const id = nextFrameId++;
      frames.set(id, cb);
      return id;
    });
    const elementsFromPoint = vi.fn(() => [document.querySelector('[data-bookmark-folder-id="selected"] + .bookmark-tree-children')!]);
    vi.stubGlobal('requestAnimationFrame', requestAnimationFrame);
    vi.stubGlobal('cancelAnimationFrame', cancelAnimationFrame);
    Object.defineProperty(document, 'elementsFromPoint', { value: elementsFromPoint, configurable: true });

    const flushFrame = () => act(async () => {
      const queued = [...frames.entries()];
      frames.clear();
      for (const [, cb] of queued) cb(16);
    });

    const source = drag.row('first');
    try {
      await act(async () => {
        source.dispatchEvent(pointer('pointerdown', 130));
        window.dispatchEvent(pointer('pointermove', 190));
        window.dispatchEvent(pointer('pointermove', 220));
        window.dispatchEvent(pointer('pointermove', 260));
      });
      // Three pointermove events within one frame coalesce into a single scheduled rAF and zero hit-tests before flush.
      expect(requestAnimationFrame).toHaveBeenCalledTimes(1);
      expect(elementsFromPoint).not.toHaveBeenCalled();

      // Ghost element is positioned via DOM ref immediately on mount and moves on every pointermove without React re-renders.
      const ghost = document.querySelector<HTMLElement>('.bookmark-drag-ghost')!;
      expect(ghost.style.transform).toBe('translate3d(30px, 260px, 0)');

      await flushFrame();
      expect(elementsFromPoint).toHaveBeenCalledTimes(1);
      expect(elementsFromPoint).toHaveBeenLastCalledWith(30, 260);
      expect(drag.visualOrder()).toEqual(['second', 'third', 'first']);

      // Moving the ghost updates style.transform directly via ref while coalescing hit-tests into one frame.
      await act(async () => {
        window.dispatchEvent(pointer('pointermove', 262));
        window.dispatchEvent(pointer('pointermove', 265));
      });
      expect(ghost.style.transform).toBe('translate3d(30px, 265px, 0)');
      expect(requestAnimationFrame).toHaveBeenCalledTimes(2);
      expect(elementsFromPoint).toHaveBeenCalledTimes(1);

      // pointercancel cancels the pending animation frame cleanly so no stale hit-test runs afterwards.
      await act(async () => {
        window.dispatchEvent(pointer('pointercancel', 265));
      });
      expect(cancelAnimationFrame).toHaveBeenCalledTimes(1);
      expect(frames.size).toBe(0);
      expect(document.querySelector('.bookmark-drag-ghost')).toBeNull();

      // pointerup cancels any pending animation frame and resolves the final drop target synchronously.
      await act(async () => {
        source.dispatchEvent(pointer('pointerdown', 130));
        window.dispatchEvent(pointer('pointermove', 260));
      });
      expect(frames.size).toBe(1);
      await act(async () => {
        window.dispatchEvent(pointer('pointerup', 260));
      });
      expect(cancelAnimationFrame).toHaveBeenCalledTimes(2);
      expect(frames.size).toBe(0);
      expect(drag.move).toHaveBeenCalledWith('first', { parentId: 'selected', index: 3 });
    } finally {
      await drag.dispose();
    }
  });
});
