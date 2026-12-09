import {
  createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState,
  type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent, type ReactNode,
} from 'react';
import { logDiagnostic, webUrl } from '../core/db/library';
import type { Item, Language, Sort } from '../core/db/types';
import { canonicalKey } from '../core/lateron/url';
import { DRAG_THRESHOLD_PX, elementsAtPoint, setDocumentDragging, suppressNextClick } from './board-drag';
import type { PopupMessages } from './messages';
import { Cover, PopupIcon, savedDate, sourceLabel } from './popup-parts';
import './board-bookmarks.css';

type Node = chrome.bookmarks.BookmarkTreeNode;
export type BookmarkSort = 'custom' | 'date' | 'kind';
export type BookmarkFolderOption = { id: string; label: string };
export type BrowserBookmarkItem = {
  id: string;
  parentId: string;
  parentTitle: string;
  index: number;
  title: string;
  url: string;
  domain: string;
  added?: number;
  writable: boolean;
};
type Bookmark = BrowserBookmarkItem;
type Folder = { id: string; title: string; children: Entry[]; count: number; added?: number; writable: boolean; editable: boolean };
type Entry = Folder | Bookmark;
type BookmarkState =
  | { kind: 'loading' | 'permission' | 'error' }
  | { kind: 'ready'; roots: Node[] };

const bookmarkPermission: chrome.permissions.Permissions = { permissions: ['bookmarks'] };

function useBrowserBookmarks() {
  const [state, setState] = useState<BookmarkState>({ kind: 'loading' });
  const [retry, setRetry] = useState(0);
  const [requesting, setRequesting] = useState(false);

  useEffect(() => {
    let live = true;
    let revision = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopWatching: (() => void) | undefined;

    function watch(api: typeof chrome.bookmarks) {
      const events = [
        api.onCreated, api.onRemoved, api.onChanged, api.onMoved, api.onChildrenReordered, api.onImportEnded,
      ];
      for (const event of events) event.addListener(scheduleRefresh);
      return () => { for (const event of events) event.removeListener(scheduleRefresh); };
    }

    async function refresh() {
      const request = ++revision;
      try {
        const allowed = await chrome.permissions.contains(bookmarkPermission);
        if (!live || request !== revision) return;
        if (!allowed) {
          stopWatching?.();
          stopWatching = undefined;
          setState({ kind: 'permission' });
          return;
        }
        const api = chrome.bookmarks;
        stopWatching ??= watch(api);
        const roots = (await api.getTree()).flatMap(root => root.children ?? []);
        if (live && request === revision) setState({ kind: 'ready', roots });
      } catch {
        if (live && request === revision) {
          setState({ kind: 'error' });
          void logDiagnostic('bookmarks', 'read-failed');
        }
      }
    }

    function scheduleRefresh() {
      clearTimeout(timer);
      timer = setTimeout(() => void refresh(), 40);
    }

    function permissionChanged(permission: chrome.permissions.Permissions) {
      if (permission.permissions?.includes('bookmarks')) void refresh();
    }

    chrome.permissions.onAdded.addListener(permissionChanged);
    chrome.permissions.onRemoved.addListener(permissionChanged);
    void refresh();
    return () => {
      live = false;
      clearTimeout(timer);
      stopWatching?.();
      chrome.permissions.onAdded.removeListener(permissionChanged);
      chrome.permissions.onRemoved.removeListener(permissionChanged);
    };
  }, [retry]);

  async function request() {
    setRequesting(true);
    try {
      if (await chrome.permissions.request(bookmarkPermission)) setRetry(value => value + 1);
    } catch {
      setState({ kind: 'error' });
      void logDiagnostic('bookmarks', 'permission-failed');
    } finally {
      setRequesting(false);
    }
  }

  return { state, requesting, request, retry: () => setRetry(value => value + 1) };
}

export function visibleFolders(
  roots: Node[],
  words: string[],
  sort: Sort,
  locale: Language,
  keepEmptyRoots = false,
  bookmarkSort: BookmarkSort = 'custom',
  matchLinksOnly = false,
) {
  const collator = new Intl.Collator(locale, { numeric: true, sensitivity: 'base' });
  const matches = (text: string) => words.every(word => text.toLocaleLowerCase(locale).includes(word));

  function folder(node: Node, parent = '', parentWritable = true): Folder {
    const path = `${parent} ${node.title}`;
    const writable = parentWritable && !node.unmodifiable;
    const children = (node.children ?? []).flatMap((child): Entry[] => {
      if (child.url === undefined) {
        const branch = folder(child, path, writable);
        const keep = !words.length || branch.count > 0
          || (!matchLinksOnly && (branch.children.length > 0 || matches(`${path} ${child.title}`)));
        return keep ? [branch] : [];
      }
      const url = webUrl(child.url);
      if (!url || !matches(`${path} ${child.title} ${url.href}`)) return [];
      return [{
        id: child.id, parentId: node.id, parentTitle: node.title, index: child.index ?? 0,
        title: child.title || url.href, url: url.href,
        domain: url.hostname.replace(/^www\./, ''), added: child.dateAdded, writable,
      }];
    });

    if (bookmarkSort === 'kind') {
      const subFolders = children.filter(isFolder);
      const links = children.filter((child): child is Bookmark => 'url' in child);
      children.splice(0, children.length, ...subFolders, ...links);
    } else if (bookmarkSort === 'date') {
      children.sort((first, second) => (second.added ?? 0) - (first.added ?? 0));
    } else if (sort !== 'custom') {
      const links = children.filter((child): child is Bookmark => 'url' in child);
      links.sort((first, second) => {
        const dateOrder = (second.added ?? 0) - (first.added ?? 0);
        if (sort === 'name') return collator.compare(first.title, second.title) || dateOrder;
        return (sort === 'domain' ? collator.compare(first.domain, second.domain) : 0) || dateOrder;
      });
      const sorted = links.values();
      for (const [index, child] of children.entries()) {
        if ('url' in child) children[index] = sorted.next().value!;
      }
    }
    return {
      id: node.id, title: node.title, children, added: node.dateAdded ?? node.dateGroupModified,
      writable, editable: writable && !node.folderType,
      count: children.reduce((sum, child) => sum + ('url' in child ? 1 : child.count), 0),
    };
  }

  return roots.map(root => folder(root))
    .filter(root => keepEmptyRoots || (matchLinksOnly ? root.count > 0 : root.children.length > 0));
}

export function folderContainsCurrent(folder: Folder, currentKey: string | null | undefined): boolean {
  return Boolean(currentKey && folder.children.some(child => 'url' in child
    ? canonicalKey(child.url) === currentKey
    : folderContainsCurrent(child, currentKey)));
}

export function findCurrentBookmark(roots: Node[], currentKey: string | null | undefined): Node | undefined {
  if (!currentKey) return undefined;
  for (const root of roots) {
    if (root.url && canonicalKey(root.url) === currentKey) return root;
    const match = findCurrentBookmark(root.children ?? [], currentKey);
    if (match) return match;
  }
  return undefined;
}

function walkBookmarkPaths(
  roots: Node[],
  useIdForUntitled: boolean,
  visit: (node: Node, trail: string[], writable: boolean) => string | null | void,
): string | undefined {
  function walk(nodes: Node[], trail: string[], writable: boolean): string | null | undefined {
    for (const node of nodes) {
      if (node.url !== undefined) {
        visit(node, trail, writable);
        continue;
      }
      const title = node.title.trim() || (useIdForUntitled ? node.id : '');
      const next = title || useIdForUntitled ? [...trail, title] : trail;
      const childWritable = writable && !node.unmodifiable;
      const result = visit(node, next, childWritable);
      // null stops this branch when the matching folder has no named path.
      if (result !== undefined) return result;
      if (node.children?.length) {
        const match = walk(node.children, next, childWritable);
        if (match) return match;
      }
    }
  }
  return walk(roots, [], true) ?? undefined;
}

export function bookmarkFolderPathsForKey(roots: Node[], currentKey: string | null | undefined): string[] {
  if (!currentKey) return [];
  const paths = new Set<string>();
  walkBookmarkPaths(roots, false, (node, trail) => {
    if (node.url !== undefined && canonicalKey(node.url) === currentKey && trail.length > 0) {
      paths.add(trail.join(' / '));
    }
  });
  return [...paths];
}

export function bookmarkFolderPathById(roots: Node[], folderId: string | undefined): string | undefined {
  if (!folderId) return undefined;
  return walkBookmarkPaths(roots, false, (node, trail) => {
    if (node.url === undefined && node.id === folderId) return trail.length > 0 ? trail.join(' / ') : null;
  });
}

export function bookmarkFolderOptions(roots: Node[]): BookmarkFolderOption[] {
  const bar = findBookmarkNode(roots, '1');
  return (bar?.children ?? []).filter(node => !node.url).map(node => ({ id: node.id, label: node.title }));
}

export function editableBookmarkFolderOptions(roots: Node[]): BookmarkFolderOption[] {
  const options: BookmarkFolderOption[] = [];
  walkBookmarkPaths(roots, true, (node, trail, writable) => {
    if (node.url === undefined && writable) options.push({ id: node.id, label: trail.join(' / ') });
  });
  return options;
}

export function bookmarkBarNode(roots: Node[]): Node | undefined {
  return roots.find(root => root.folderType === 'bookmarks-bar') ?? findBookmarkNode(roots, '1');
}

function isFolder(entry: Entry): entry is Folder {
  return !('url' in entry);
}

export function boardBookmarkView(
  roots: Node[],
  folderId: string | undefined,
  words: string[],
  sort: Sort,
  locale: Language,
  bookmarkSort: BookmarkSort = 'custom',
) {
  const bar = bookmarkBarNode(roots);
  if (words.length > 0) {
    if (folderId && folderId !== bar?.id) {
      const selected = findBookmarkNode(roots, folderId);
      if (selected && selected.url === undefined) {
        const [folder] = visibleFolders([selected], words, sort, locale, false, bookmarkSort, true);
        return { kind: 'tree' as const, folders: folder ? [folder] : [] };
      }
    }
    return { kind: 'tree' as const, folders: visibleFolders(roots, words, sort, locale, false, bookmarkSort, true) };
  }
  const selected = (folderId && findBookmarkNode(roots, folderId)) || bar;
  const [folder] = selected && selected.url === undefined
    ? visibleFolders([selected], words, sort, locale, true, bookmarkSort)
    : [];
  if (folder && folder.id !== bar?.id) return { kind: 'tree' as const, folders: [folder] };
  return { kind: 'overview' as const, folders: folder?.children.filter(isFolder) ?? [] };
}

export function bookmarkFolderLabel(roots: Node[], folderId: string | undefined) {
  const node = folderId ? findBookmarkNode(roots, folderId) : undefined;
  return node?.url === undefined ? node?.title : undefined;
}

function findBookmarkNode(roots: Node[], id: string): Node | undefined {
  for (const root of roots) {
    if (root.id === id) return root;
    const match = findBookmarkNode(root.children ?? [], id);
    if (match) return match;
  }
  return undefined;
}

export function bookmarkDestination(_source: Bookmark, target: Pick<Bookmark, 'parentId' | 'index'>, after: boolean) {
  return { parentId: target.parentId, index: target.index + Number(after) };
}

type BookmarkSlot = Pick<Bookmark, 'id' | 'index' | 'parentId'>;
type BookmarkDropTarget = BookmarkSlot & { kind: 'bookmark'; after: boolean };
type DropTarget = BookmarkDropTarget | { kind: 'folder'; id: string; pane: 'sidebar' | 'tree' };
type BookmarkDragGhost = {
  bookmark: Bookmark;
  x: number;
  y: number;
  width: number;
};
type BookmarkDrag = {
  dragged?: Bookmark;
  ghost?: BookmarkDragGhost;
  target?: DropTarget;
  moving: boolean;
  start: (
    event: ReactPointerEvent<HTMLLIElement>,
    bookmark: Bookmark,
    onError: () => void,
    options: { boardTree: boolean; sortable: boolean },
  ) => void;
  folder: (id: string, pane: 'sidebar' | 'tree', writable: boolean) => FolderDropProps;
  end: () => void;
};

type FolderDropProps = {
  'data-bookmark-drop'?: true;
  'data-bookmark-drop-folder'?: string;
  'data-bookmark-drop-pane'?: 'sidebar' | 'tree';
};

const BoardBookmarkDrag = createContext<BookmarkDrag | undefined>(undefined);

export function previewBookmarkOrder(ids: string[], source: string, target: string, after: boolean): string[] {
  if (source === target || !ids.includes(source) || !ids.includes(target)) return ids;
  const order = ids.filter(id => id !== source);
  order.splice(order.indexOf(target) + Number(after), 0, source);
  return order;
}

function readBookmarkSlots(list: HTMLElement | null, parentId: string) {
  if (!list) return undefined;
  const top = list.getBoundingClientRect().top;
  const entries = Array.from(list.children).flatMap(element => {
    if (!(element instanceof HTMLElement) || !element.dataset.bookmarkId) return [];
    const bounds = element.getBoundingClientRect();
    return [{
      id: element.dataset.bookmarkId, index: Number(element.dataset.bookmarkIndex), parentId,
      top: bounds.top - top, bottom: bounds.bottom - top,
    }];
  });
  return { list, entries };
}

function LocateIcon() {
  return <svg className="bookmark-locate-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <circle cx="12" cy="12" r="5" />
    <circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none" />
    <line x1="12" y1="2" x2="12" y2="5" />
    <line x1="12" y1="19" x2="12" y2="22" />
    <line x1="2" y1="12" x2="5" y2="12" />
    <line x1="19" y1="12" x2="22" y2="12" />
  </svg>;
}

function useBookmarkDrag(preview = false): BookmarkDrag {
  type ActiveBookmarkDrag = {
    pointerId: number;
    bookmark: Bookmark;
    onError: () => void;
    boardTree: boolean;
    sortable: boolean;
    width: number;
    slots?: ReturnType<typeof readBookmarkSlots>;
    target?: DropTarget;
  };
  const activeRef = useRef<ActiveBookmarkDrag | undefined>(undefined);
  const cleanupRef = useRef<(() => void) | undefined>(undefined);
  const writing = useRef(false);
  const [dragged, setDragged] = useState<Bookmark>();
  const [ghost, setGhost] = useState<BookmarkDragGhost>();
  const [target, setTarget] = useState<DropTarget>();
  const [moving, setMoving] = useState(false);

  function end() {
    cleanupRef.current?.();
    cleanupRef.current = undefined;
    activeRef.current = undefined;
    setDocumentDragging(false);
    setDragged(undefined);
    setGhost(undefined);
    setTarget(undefined);
  }

  useEffect(() => () => {
    cleanupRef.current?.();
    setDocumentDragging(false);
  }, []);

  function sameTarget(a?: DropTarget, b?: DropTarget) {
    if (!a && !b) return true;
    if (!a || !b || a.kind !== b.kind) return false;
    if (a.kind === 'folder' && b.kind === 'folder') return a.id === b.id && a.pane === b.pane;
    if (a.kind === 'bookmark' && b.kind === 'bookmark') return a.id === b.id && a.after === b.after;
    return false;
  }

  function listDropPositionAt(list: HTMLElement, parentId: string, clientY: number, original?: ReturnType<typeof readBookmarkSlots>): BookmarkDropTarget | undefined {
    const slots = original?.list === list ? original : readBookmarkSlots(list, parentId);
    const y = clientY - list.getBoundingClientRect().top;
    const slot = slots?.entries.find(entry => y >= entry.top && y <= entry.bottom);
    if (!slot) return undefined;
    return {
      kind: 'bookmark',
      id: slot.id,
      index: slot.index,
      parentId: slot.parentId,
      after: y >= (slot.top + slot.bottom) / 2,
    };
  }

  function resolveDropTarget(clientX: number, clientY: number, active: ActiveBookmarkDrag): DropTarget | undefined {
    const stack = elementsAtPoint(clientX, clientY);
    for (const node of stack) {
      const folderEl = node.closest<HTMLElement>('[data-bookmark-drop-folder]');
      if (folderEl?.dataset.bookmarkDropFolder) {
        const pane = folderEl.dataset.bookmarkDropPane === 'sidebar' ? 'sidebar' : 'tree';
        return { kind: 'folder', id: folderEl.dataset.bookmarkDropFolder, pane };
      }
    }
    if (!active.sortable) return undefined;
    if (active.boardTree) {
      for (const node of stack) {
        const listEl = node.closest<HTMLElement>('[data-bookmark-list-parent]');
        if (listEl?.dataset.bookmarkListParent) {
          const next = listDropPositionAt(listEl, listEl.dataset.bookmarkListParent, clientY, active.slots);
          if (next && next.id !== active.bookmark.id) return next;
        }
      }
      return undefined;
    }
    for (const node of stack) {
      const rowEl = node.closest<HTMLElement>('[data-bookmark-id]');
      if (rowEl?.dataset.bookmarkId && rowEl.dataset.bookmarkId !== active.bookmark.id) {
        const parentId = rowEl.dataset.bookmarkParentId;
        const index = Number(rowEl.dataset.bookmarkIndex);
        if (!parentId || !Number.isFinite(index)) continue;
        const bounds = rowEl.getBoundingClientRect();
        return {
          kind: 'bookmark',
          id: rowEl.dataset.bookmarkId,
          index,
          parentId,
          after: clientY >= bounds.top + bounds.height / 2,
        };
      }
    }
    return undefined;
  }

  async function commitMove(bookmark: Bookmark, onError: () => void, destination: Parameters<typeof chrome.bookmarks.move>[1]) {
    if (writing.current) return;
    writing.current = true;
    setMoving(true);
    try {
      await chrome.bookmarks.move(bookmark.id, destination);
    } catch {
      onError();
    } finally {
      writing.current = false;
      setMoving(false);
    }
  }

  return {
    dragged,
    ghost,
    target,
    moving,
    start(event, bookmark, onError, options) {
      if (event.button !== 0 || writing.current || (event.target instanceof Element && event.target.closest('.pin-actions'))) {
        return;
      }
      const startX = event.clientX;
      const startY = event.clientY;
      const pointerId = event.pointerId;
      const itemEl = event.currentTarget;
      const parentEl = itemEl.parentElement;
      const width = itemEl.getBoundingClientRect().width;
      cleanupRef.current?.();

      const handleMove = (moveEvent: PointerEvent) => {
        if (moveEvent.pointerId !== pointerId) return;
        let active = activeRef.current;
        if (!active) {
          if (Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY) < DRAG_THRESHOLD_PX) return;
          active = {
            pointerId,
            bookmark,
            onError,
            boardTree: options.boardTree,
            sortable: options.sortable,
            width,
            slots: preview ? readBookmarkSlots(parentEl, bookmark.parentId) : undefined,
          };
          activeRef.current = active;
          setDocumentDragging(true);
          setDragged(bookmark);
          setTarget(undefined);
        }

        moveEvent.preventDefault();
        if (!preview) {
          setGhost({ bookmark, x: moveEvent.clientX, y: moveEvent.clientY, width: active.width });
        }
        const next = resolveDropTarget(moveEvent.clientX, moveEvent.clientY, active);
        if (!sameTarget(active.target, next)) {
          active.target = next;
          setTarget(next);
        }
      };

      const handleUp = (upEvent: PointerEvent) => {
        if (upEvent.pointerId !== pointerId) return;
        const active = activeRef.current;
        if (!active) {
          end();
          return;
        }
        suppressNextClick();
        const dropTarget = active.target;
        const moved = active.bookmark;
        const reportError = active.onError;
        end();
        if (!dropTarget) return;
        if (dropTarget.kind === 'folder') {
          void commitMove(moved, reportError, { parentId: dropTarget.id });
        } else if (dropTarget.id !== moved.id) {
          void commitMove(moved, reportError, bookmarkDestination(moved, dropTarget, dropTarget.after));
        }
      };

      const handleCancel = () => { end(); };
      const handleKeyDown = (keyEvent: KeyboardEvent) => {
        if (keyEvent.key === 'Escape') end();
      };

      window.addEventListener('pointermove', handleMove);
      window.addEventListener('pointerup', handleUp);
      window.addEventListener('pointercancel', handleCancel);
      window.addEventListener('keydown', handleKeyDown);
      window.addEventListener('blur', handleCancel);
      cleanupRef.current = () => {
        window.removeEventListener('pointermove', handleMove);
        window.removeEventListener('pointerup', handleUp);
        window.removeEventListener('pointercancel', handleCancel);
        window.removeEventListener('keydown', handleKeyDown);
        window.removeEventListener('blur', handleCancel);
      };
    },
    folder(id, pane, writable) {
      if (!writable) return {};
      const matches = (item: DropTarget | undefined) => item?.kind === 'folder' && item.id === id && item.pane === pane;
      return {
        'data-bookmark-drop': matches(target) || undefined,
        'data-bookmark-drop-folder': id,
        'data-bookmark-drop-pane': pane,
      };
    },
    end,
  };
}

export function BoardBookmarkDragProvider({ children }: { children: ReactNode }) {
  return <BoardBookmarkDrag.Provider value={useBookmarkDrag(true)}>{children}</BoardBookmarkDrag.Provider>;
}

export function useBoardBookmarkDragState() {
  return useContext(BoardBookmarkDrag)?.dragged;
}

type BookmarkMenuFolder = { id: string; title: string };

function findFolderTrail(root: Folder | undefined, targetId: string | undefined): string[] {
  if (!root || !targetId) return [];
  function walk(folder: Folder, trail: string[]): string[] | undefined {
    const next = [...trail, folder.id];
    if (folder.id === targetId) return next;
    for (const child of folder.children) {
      if (isFolder(child)) {
        const match = walk(child, next);
        if (match) return match;
      }
    }
    return undefined;
  }
  for (const child of root.children) {
    if (isFolder(child)) {
      const match = walk(child, []);
      if (match) return match;
    }
  }
  return [];
}

export function BoardBookmarkSidebar({
  roots, selectedFolder, active = true, words, locale = 'en',
  onSelectFolder, onFolderContextMenu, onFolderMenuKeyDown, barLabel, expandLabel, collapseLabel,
}: {
  roots?: Node[];
  selectedFolder?: string;
  active?: boolean;
  words?: string[];
  locale?: Language;
  onSelectFolder: (id?: string) => void;
  onFolderContextMenu?: (event: ReactMouseEvent<HTMLButtonElement>, folder: BookmarkMenuFolder) => void;
  onFolderMenuKeyDown?: (event: ReactKeyboardEvent<HTMLButtonElement>, folder: BookmarkMenuFolder) => void;
  barLabel: string;
  expandLabel?: (name: string) => string;
  collapseLabel?: (name: string) => string;
}) {
  const drag = useContext(BoardBookmarkDrag);
  const bar = bookmarkBarNode(roots ?? []);
  const searching = Boolean(words?.length);
  const searchKey = words?.join(' ') ?? '';
  const [tree] = useMemo(
    () => bar ? visibleFolders([bar], words ?? [], 'custom', locale, true, 'custom', searching) : [],
    [bar, words, locale, searching],
  );
  const selectedTrail = useMemo(() => findFolderTrail(tree, selectedFolder), [tree, selectedFolder]);
  const [manualPath, setManualPath] = useState<{ selected: string | undefined; path: string[] }>();
  const [searchExpanded, setSearchExpanded] = useState<{ key: string; map: Record<string, boolean> }>({ key: '', map: {} });
  const activePath = manualPath && manualPath.selected === selectedFolder ? manualPath.path : selectedTrail;

  function isExpanded(folderId: string) {
    if (searching) {
      if (searchExpanded.key === searchKey && folderId in searchExpanded.map) return Boolean(searchExpanded.map[folderId]);
      return true;
    }
    return activePath.includes(folderId);
  }

  function toggleFolder(folderId: string) {
    if (searching) {
      const next = !isExpanded(folderId);
      setSearchExpanded(current => ({
        key: searchKey,
        map: { ...(current.key === searchKey ? current.map : {}), [folderId]: next },
      }));
      return;
    }
    const index = activePath.indexOf(folderId);
    const nextPath = index >= 0 ? activePath.slice(0, index) : findFolderTrail(tree, folderId);
    setManualPath({ selected: selectedFolder, path: nextPath });
  }

  function chooseFolder(folderId: string) {
    if (!searching) {
      setManualPath({ selected: folderId, path: findFolderTrail(tree, folderId) });
    }
    onSelectFolder(folderId);
  }

  function chooseBookmarkBar() {
    setManualPath({ selected: undefined, path: [] });
    onSelectFolder();
  }

  function branch(folders: Folder[]) {
    return <ul className="board-bookmark-sidebar-tree">{folders.map(folder => {
      const subFolders = folder.children.filter(isFolder);
      const hasSubFolders = subFolders.length > 0;
      const expanded = hasSubFolders && isExpanded(folder.id);
      const contextMenu = folder.editable && onFolderContextMenu;
      const keyboardMenu = folder.editable && onFolderMenuKeyDown;
      const entry = { id: folder.id, title: folder.title };
      const toggleText = expanded
        ? collapseLabel?.(folder.title) ?? `Collapse ${folder.title}`
        : expandLabel?.(folder.title) ?? `Expand ${folder.title}`;
      return <li key={folder.id}>
        <div className="board-bookmark-tree-row">
          {hasSubFolders
            ? <button type="button" className="board-bookmark-tree-toggle" aria-expanded={expanded}
                aria-label={toggleText} title={toggleText}
                data-bookmark-toggle-id={folder.id}
                onClick={event => { event.stopPropagation(); toggleFolder(folder.id); }}>
                <PopupIcon name="expand_more" />
              </button>
            : <span className="board-bookmark-tree-spacer" aria-hidden="true" />}
          <button type="button" className="board-nav-item" data-bookmark-folder-id={folder.id} title={folder.title}
            aria-current={active && selectedFolder === folder.id ? 'page' : undefined} onClick={() => chooseFolder(folder.id)}
            aria-haspopup={contextMenu || keyboardMenu ? 'menu' : undefined}
            onContextMenu={contextMenu ? event => contextMenu(event, entry) : undefined}
            onKeyDown={keyboardMenu ? event => keyboardMenu(event, entry) : undefined}
            {...drag?.folder(folder.id, 'sidebar', folder.writable)}>
            <PopupIcon name="folder" /><span>{folder.title}</span><span className="board-nav-count">{folder.count}</span>
          </button>
        </div>
        {expanded && branch(subFolders)}
      </li>;
    })}</ul>;
  }

  const rootSubFolders = tree?.children.filter(isFolder) ?? [];
  return <>
    <button type="button" className="board-nav-item" aria-current={active && !selectedFolder ? 'page' : undefined}
      data-bookmark-folder-id={tree?.id} onClick={chooseBookmarkBar}
      {...(tree && drag?.folder(tree.id, 'sidebar', tree.writable))}>
      <PopupIcon name="folder_open" /><span>{barLabel}</span>
      {searching && tree && <span className="board-nav-count">{tree.count}</span>}
    </button>
    {rootSubFolders.length > 0 && branch(rootSubFolders)}
  </>;
}

type TreeProps = {
  locale: Language;
  messages: PopupMessages;
  saved: Map<string, Item>;
  currentKey: string | null | undefined;
  locateSignal?: number;
  onOpen: (url: string) => void;
  onEditBookmark?: (bookmark: BrowserBookmarkItem) => void;
  onDeleteBookmark?: (bookmark: BrowserBookmarkItem) => void;
  onError: () => void;
  searching: boolean;
  drag?: BookmarkDrag;
  boardTree?: boolean;
  sortable?: boolean;
};

function BookmarkBranch({ folder, depth, order, ...props }: TreeProps & { folder: Folder; depth: number; order?: number }) {
  const [expanded, setExpanded] = useState<boolean>();
  const containsCurrent = folderContainsCurrent(folder, props.currentKey);
  const open = expanded ?? (props.searching || (!props.boardTree && containsCurrent));
  const { drag, boardTree, locateSignal } = props;
  const drop = drag?.folder(folder.id, 'tree', folder.writable);
  const rows = useRef<HTMLUListElement>(null);
  const lastRows = useRef(new Map<Element, number>());
  const target = drag?.target;
  const dragged = drag?.dragged;
  const previewOrder = dragged?.parentId === folder.id && target?.kind === 'bookmark' && target.parentId === folder.id
    ? new Map(previewBookmarkOrder(folder.children.map(child => child.id), dragged.id, target.id, target.after)
        .map((id, index) => [id, index]))
    : undefined;

  useEffect(() => {
    if (locateSignal) setExpanded(undefined);
  }, [locateSignal]);

  useLayoutEffect(() => {
    if (!boardTree || !rows.current) return;
    const previous = lastRows.current;
    const positions = new Map<Element, number>();
    const animated = Boolean(dragged && !window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    for (const element of rows.current.children) {
      if (!(element instanceof HTMLElement)) continue;
      const y = element.offsetTop;
      positions.set(element, y);
      const from = previous.get(element);
      if (animated && from !== undefined && from !== y) {
        for (const animation of element.getAnimations()) animation.cancel();
        element.animate([{ transform: `translateY(${from - y}px)` }, { transform: 'none' }],
          { duration: 160, easing: 'cubic-bezier(.2, 0, 0, 1)' });
      }
    }
    lastRows.current = positions;
  });

  const children = <ul ref={rows} className="bookmark-tree-children"
    data-bookmark-list-parent={boardTree && props.sortable && folder.writable ? folder.id : undefined}>
    {folder.children.map(child => 'url' in child
      ? <BookmarkEntry key={child.id} bookmark={child} order={previewOrder?.get(child.id)} {...props} />
      : <BookmarkBranch key={child.id} folder={child} depth={depth + 1} order={previewOrder?.get(child.id)} {...props} />)}
    {!folder.children.length && <li className="bookmark-empty-folder">{props.messages.emptyFolder}</li>}
  </ul>;

  return <li className="bookmark-tree-folder" style={order === undefined ? undefined : { order }}>
    {depth === 0
      ? <div className="bookmark-tree-root" data-active={containsCurrent || undefined} data-bookmark-folder-id={folder.id} {...drop}>
        <PopupIcon name="folder_open" />{folder.title}
      </div>
      : <button className="bookmark-tree-toggle" type="button" aria-expanded={open} data-active={containsCurrent || undefined}
        data-bookmark-folder-id={folder.id} onClick={() => setExpanded(!open)} {...drop}>
          <PopupIcon name="expand_more" className="bookmark-folder-chevron" />
          <PopupIcon name="folder" />
          <span className="bookmark-folder-name">{folder.title}</span>
          <span className="bookmark-folder-count">{folder.count}</span>
        </button>}
    {(depth === 0 || open) && children}
  </li>;
}

function BookmarkEntry({ bookmark, order, ...props }: TreeProps & { bookmark: Bookmark; order?: number }) {
  const drag = props.drag;
  const target = drag?.target?.kind === 'bookmark' && drag.target.id === bookmark.id ? drag.target : undefined;
  const current = canonicalKey(bookmark.url) === props.currentKey;
  const canDrag = Boolean(drag) && !drag?.moving;
  return <li className="bookmark-tree-item" style={order === undefined ? undefined : { order }}
    data-drop={!props.boardTree && target ? target.after ? 'after' : 'before' : undefined}
    data-bookmark-placeholder={props.boardTree && drag?.dragged?.id === bookmark.id || undefined}
    data-bookmark-destination={props.boardTree && Boolean(target && drag?.dragged?.parentId !== bookmark.parentId) || undefined}
    data-draggable={canDrag || undefined}
    data-bookmark-id={bookmark.id}
    data-bookmark-parent-id={bookmark.parentId}
    data-bookmark-index={bookmark.index}
    onPointerDown={canDrag ? event => drag?.start(event, bookmark, props.onError, {
      boardTree: Boolean(props.boardTree),
      sortable: Boolean(props.sortable),
    }) : undefined}>
    <BookmarkCard bookmark={bookmark} item={props.saved.get(canonicalKey(bookmark.url) ?? '')}
      locale={props.locale} messages={props.messages} current={current} locateSignal={props.locateSignal}
      onOpen={props.onOpen} onEdit={props.onEditBookmark} onDelete={props.onDeleteBookmark} />
  </li>;
}

export function browserFavicon(url: string) {
  const icon = new URL('/_favicon/', chrome.runtime.getURL(''));
  icon.searchParams.set('pageUrl', url);
  icon.searchParams.set('size', '64');
  return icon.href;
}

function BookmarkCard({ bookmark, item, locale, messages, current, locateSignal, onOpen, onEdit, onDelete }: {
  bookmark: Bookmark;
  item?: Item;
  locale: Language;
  messages: PopupMessages;
  current: boolean;
  locateSignal?: number;
  onOpen: TreeProps['onOpen'];
  onEdit?: TreeProps['onEditBookmark'];
  onDelete?: TreeProps['onDeleteBookmark'];
}) {
  const ref = useRef<HTMLButtonElement>(null);
  const date = bookmark.added ? savedDate(locale, bookmark.added) : undefined;
  const showActions = bookmark.writable && Boolean(onEdit || onDelete);
  useEffect(() => {
    if (current) ref.current?.scrollIntoView({ block: 'nearest' });
  }, [current]);
  useEffect(() => {
    if (!current || !locateSignal) return;
    const frame = requestAnimationFrame(() => {
      ref.current?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    });
    return () => cancelAnimationFrame(frame);
  }, [current, locateSignal]);
  return <article className="bookmark-tree-card liquid-glass-card" data-current={current || undefined}
    data-has-actions={showActions || undefined}>
    <button ref={ref} className="bookmark-card-open" type="button" aria-label={bookmark.title}
      aria-current={current ? 'page' : undefined} title={bookmark.title} onClick={() => onOpen(bookmark.url)} />
    <Cover key={`${item?.faviconUrl}|${bookmark.url}`} url={bookmark.url} coverEdited
      faviconUrl={item?.faviconUrl || browserFavicon(bookmark.url)} variant="card" />
    <span className="bookmark-card-content">
      <strong>{bookmark.title}</strong>
      <span className="bookmark-card-meta">
        <span title={bookmark.domain}>{sourceLabel(bookmark.url)}</span>
        <span className="pin-date-actions bookmark-date-actions">
          {date && <time dateTime={date.iso} title={date.full}>{date.short}</time>}
          {showActions && <span className="pin-actions bookmark-actions">
            {onEdit && <button type="button" className="pin-action" aria-label={messages.edit} title={messages.edit}
              onClick={() => onEdit(bookmark)}>
              <PopupIcon name="edit" />
            </button>}
            {onDelete && <button type="button" className="pin-action pin-action-delete" aria-label={messages.remove}
              title={messages.remove} onClick={() => onDelete(bookmark)}>
              <PopupIcon name="delete" />
            </button>}
          </span>}
        </span>
      </span>
    </span>
  </article>;
}

export function BrowserBookmarks({
  words, sort, bookmarkSort = 'custom', onClear, onCurrentBookmarkChange, folderId, onRootsChange, onStateChange, onVisibleCountChange, board, ...props
}: Omit<TreeProps, 'searching' | 'drag' | 'boardTree' | 'sortable' | 'locateSignal'> & {
  words: string[];
  sort: Sort;
  bookmarkSort?: BookmarkSort;
  onClear: () => void;
  onCurrentBookmarkChange: (bookmark: { key: string; id: string; parentId?: string } | undefined) => void;
  folderId?: string;
  onRootsChange?: (roots: Node[] | undefined) => void;
  onStateChange?: (kind: BookmarkState['kind']) => void;
  onVisibleCountChange?: (count: number | undefined) => void;
  board?: { onSelectFolder: (id: string) => void };
}) {
  const { state, requesting, request, retry } = useBrowserBookmarks();
  const { messages: t, locale } = props;
  const roots = state.kind === 'ready' ? state.roots : undefined;
  const fullScreen = Boolean(board);
  const view = useMemo(() => {
    if (!roots) return undefined;
    return fullScreen ? boardBookmarkView(roots, folderId, words, 'custom', locale, bookmarkSort)
      : { kind: 'tree' as const, folders: visibleFolders(roots, words, sort, locale) };
  }, [roots, fullScreen, folderId, words, sort, locale, bookmarkSort]);
  const folders = view?.folders;
  const currentBookmark = roots && findCurrentBookmark(roots, props.currentKey);
  useEffect(() => onStateChange?.(state.kind), [state.kind, onStateChange]);
  useEffect(() => onRootsChange?.(roots), [roots, onRootsChange]);
  useEffect(() => onVisibleCountChange?.(folders?.reduce((sum, folder) => sum + folder.count, 0)), [folders, onVisibleCountChange]);
  useEffect(() => {
    onCurrentBookmarkChange(currentBookmark && props.currentKey
      ? { key: props.currentKey, id: currentBookmark.id, parentId: currentBookmark.parentId }
      : undefined);
  }, [currentBookmark?.id, currentBookmark?.parentId, props.currentKey, onCurrentBookmarkChange]);
  const boardDrag = useContext(BoardBookmarkDrag);
  const localDrag = useBookmarkDrag();
  const [locateSignal, setLocateSignal] = useState(0);
  const [locateTooltipHidden, setLocateTooltipHidden] = useState(false);
  const sortable = (fullScreen ? bookmarkSort === 'custom' : sort === 'custom') && !words.length;
  const drag = !roots ? undefined : fullScreen ? boardDrag : localDrag;

  function locateCurrentBookmark(event: ReactMouseEvent<HTMLButtonElement>) {
    setLocateTooltipHidden(true);
    event.currentTarget.blur();
    if (!currentBookmark) return;
    if (words.length) onClear();
    setLocateSignal(count => count + 1);
  }

  return <div className="bookmark-view-shell">
    <div className="pin-list" aria-label={t.bookmarks}>
      {state.kind === 'loading' && <p className="popup-empty liquid-glass-card" role="status">{t.bookmarksLoading}</p>}
      {state.kind === 'permission' && <div className="popup-empty liquid-glass-card">
        <PopupIcon name="folder_open" />
        <strong>{t.bookmarksPermission}</strong>
        <button type="button" className="popup-classify" disabled={requesting} onClick={() => void request()}>{t.allowBookmarks}</button>
      </div>}
      {state.kind === 'error' && <div className="popup-empty liquid-glass-card">
        <p role="status">{t.bookmarksFailed}</p>
        <button type="button" className="popup-classify" onClick={retry}>{t.retry}</button>
      </div>}
      {folders?.length === 0 && <div className="popup-empty liquid-glass-card">
        <PopupIcon name="inbox" />
        <strong>{words.length ? t.noResults : t.noBookmarks}</strong>
        {words.length > 0 && <button type="button" className="popup-classify" onClick={onClear}>{t.clearSearch}</button>}
      </div>}
      {board && view?.kind === 'overview' && view.folders.length > 0 && <ul className="board-bookmark-overview">
        {view.folders.map(folder => <li key={folder.id}>
          <button type="button" className="board-bookmark-folder liquid-glass-card"
            data-bookmark-folder-id={folder.id} onClick={() => board.onSelectFolder(folder.id)}
            {...drag?.folder(folder.id, 'tree', folder.writable)}>
            <PopupIcon name="folder" /><span className="bookmark-folder-name">{folder.title}</span>
            <span className="bookmark-folder-count">{folder.count}</span>
          </button>
        </li>)}
      </ul>}
      {view?.kind === 'tree' && view.folders.length > 0 && <ul className="bookmark-tree" data-board-bookmark-tree={fullScreen || undefined}
        data-bookmark-dragging={Boolean(drag?.dragged) || undefined}>
        {view.folders.map(folder => <BookmarkBranch key={`${folder.id}:${Boolean(words.length)}:${props.currentKey ?? ''}`}
          folder={folder} depth={0} searching={Boolean(words.length)} drag={drag} boardTree={fullScreen} sortable={sortable}
          locateSignal={locateSignal} {...props} />)}
      </ul>}
    </div>
    {!fullScreen && state.kind === 'ready' && <div className="bookmark-locate-bar">
      <div className="bookmark-locate-wrap" data-tooltip-hidden={locateTooltipHidden || undefined}
        onMouseLeave={() => setLocateTooltipHidden(false)}>
        <button type="button" className="bookmark-locate-button liquid-glass-card"
          aria-label={currentBookmark ? t.locateBookmark : t.locateBookmarkUnavailable}
          disabled={!currentBookmark}
          onBlur={() => setLocateTooltipHidden(false)}
          onClick={locateCurrentBookmark}>
          <LocateIcon />
        </button>
        <span className="bookmark-locate-tooltip" role="tooltip">
          {currentBookmark ? t.locateBookmark : t.locateBookmarkUnavailable}
        </span>
      </div>
    </div>}
    {!fullScreen && localDrag.ghost && (
      <div
        className="bookmark-drag-ghost liquid-glass-panel"
        style={{
          transform: `translate3d(${localDrag.ghost.x}px, ${localDrag.ghost.y}px, 0)`,
          width: `${Math.min(localDrag.ghost.width || 280, 320)}px`,
        }}
        aria-hidden="true"
      >
        <Cover url={localDrag.ghost.bookmark.url} coverEdited faviconUrl={browserFavicon(localDrag.ghost.bookmark.url)} variant="card" />
        <span className="bookmark-drag-ghost-title">{localDrag.ghost.bookmark.title}</span>
      </div>
    )}
  </div>;
}
