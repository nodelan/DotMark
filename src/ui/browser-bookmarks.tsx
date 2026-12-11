import {
  createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState,
  type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent, type ReactNode,
} from 'react';
import { logDiagnostic, webUrl } from '../core/db/library';
import type { Item, Language, Sort } from '../core/db/types';
import { canonicalKey } from '../core/lateron/url';
import {
  createBookmarkFolderMovePlanner, moveBrowserBookmarkFolder, type BookmarkFolderMove, type BookmarkFolderMovePosition,
} from '../core/sync/bookmark-folder-move';
import {
  boardSlotAt, DRAG_THRESHOLD_PX, elementsAtPoint, measureDragSlot, setDocumentDragging, stableVerticalSlot,
  suppressNextClick, useSiblingDragFlip, verticalSlotAt,
} from './board-drag';
import { boardMessages } from './board-messages';
import type { PopupMessages } from './messages';
import { PopupDialog } from './popup-panels';
import { AddToBoardIcon, Cover, PopupIcon, savedDate, sourceLabel } from './popup-parts';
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
type Folder = { id: string; title: string; index: number; children: Entry[]; count: number; added?: number; writable: boolean; editable: boolean };
type Entry = Folder | Bookmark;
type BookmarkState =
  | { kind: 'loading' | 'permission' | 'error' }
  | { kind: 'ready'; roots: Node[] };

const bookmarkPermission: chrome.permissions.Permissions = { permissions: ['bookmarks'] };

function useBrowserBookmarks() {
  const [state, setState] = useState<BookmarkState>({ kind: 'loading' });
  const [retry, setRetry] = useState(0);
  const [requesting, setRequesting] = useState(false);
  const refreshRef = useRef<() => Promise<void>>(undefined);
  const refreshTree = useCallback(() => refreshRef.current?.(), []);

  useEffect(() => {
    let live = true;
    let revision = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopWatching: (() => void) | undefined;
    let resolveRefresh: (() => void) | undefined;

    function watch(api: typeof chrome.bookmarks) {
      const events = [
        api.onCreated, api.onRemoved, api.onChanged, api.onMoved, api.onChildrenReordered, api.onImportEnded,
      ];
      for (const event of events) event.addListener(scheduleRefresh);
      return () => { for (const event of events) event.removeListener(scheduleRefresh); };
    }

    async function readTree(request: number) {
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
      } finally {
        if (live && request === revision) {
          resolveRefresh?.();
          resolveRefresh = undefined;
        }
      }
    }

    function refresh() {
      clearTimeout(timer);
      void readTree(++revision);
    }

    refreshRef.current = () => new Promise<void>(resolve => {
      resolveRefresh?.();
      resolveRefresh = resolve;
      refresh();
    });

    function scheduleRefresh() {
      clearTimeout(timer);
      timer = setTimeout(refresh, 40);
    }

    function permissionChanged(permission: chrome.permissions.Permissions) {
      if (permission.permissions?.includes('bookmarks')) refresh();
    }

    chrome.permissions.onAdded.addListener(permissionChanged);
    chrome.permissions.onRemoved.addListener(permissionChanged);
    refresh();
    return () => {
      live = false;
      refreshRef.current = undefined;
      resolveRefresh?.();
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

  return { state, requesting, request, refreshTree, retry: () => setRetry(value => value + 1) };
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

  function folder(node: Node, parent = '', parentWritable = true, index = node.index ?? 0): Folder {
    const path = `${parent} ${node.title}`;
    const writable = parentWritable && !node.unmodifiable;
    const children = (node.children ?? []).flatMap((child, nativeIndex): Entry[] => {
      if (child.url === undefined) {
        const branch = folder(child, path, writable, child.index ?? nativeIndex);
        const keep = !words.length || branch.count > 0
          || (!matchLinksOnly && (branch.children.length > 0 || matches(`${path} ${child.title}`)));
        return keep ? [branch] : [];
      }
      const url = webUrl(child.url);
      if (!url || !matches(`${path} ${child.title} ${url.href}`)) return [];
      return [{
        id: child.id, parentId: node.id, parentTitle: node.title, index: child.index ?? nativeIndex,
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
      id: node.id, title: node.title, index, children, added: node.dateAdded ?? node.dateGroupModified,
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
  // Chromium adjusts same-folder indexes after removing the source.
  return { parentId: target.parentId, index: target.index + Number(after) };
}

type BookmarkSlot = Pick<Bookmark, 'id' | 'index' | 'parentId'>;
type BookmarkDropTarget = BookmarkSlot & { kind: 'bookmark'; after: boolean };
type BookmarkReorder = { source: Bookmark; target: BookmarkDropTarget };
type FolderPane = 'sidebar' | 'tree';
type FolderDropTarget = { kind: 'folder'; id: string; pane: FolderPane; position: BookmarkFolderMovePosition };
type DropTarget = BookmarkDropTarget | FolderDropTarget;
type DraggedBookmark = Bookmark | Pick<Folder, 'id' | 'title'> & { pane: FolderPane };
type FolderOrder = { list: HTMLElement; pane: FolderPane; order: Map<string, number> };
type PendingFolderMove = BookmarkFolderMove & { sourceTitle: string; targetTitle: string };
type BookmarkDragGhost = {
  bookmark: Bookmark;
  x: number;
  y: number;
  width: number;
};
type BookmarkDrag = {
  dragged?: DraggedBookmark;
  ghost?: BookmarkDragGhost;
  pointer: { current: { x: number; y: number; pointerId: number } | undefined };
  target?: DropTarget;
  settled?: BookmarkReorder;
  folderOrder?: FolderOrder;
  moving: boolean;
  pendingFolderMove?: PendingFolderMove;
  cancelFolderMove: () => void;
  confirmFolderMove: (onMoved: () => void, onError: () => void) => Promise<void>;
  start: (
    event: ReactPointerEvent<HTMLLIElement>,
    bookmark: Bookmark,
    onError: () => void,
    sortable: boolean,
    refreshTree: () => Promise<void> | undefined,
  ) => void;
  folder: (folder: Folder, pane: FolderPane, roots?: Node[]) => FolderDropProps;
  validateGesture: () => void;
  end: () => void;
};

type FolderDropProps = {
  'data-bookmark-drop'?: true;
  'data-bookmark-drop-folder'?: string;
  'data-bookmark-drop-pane'?: FolderPane;
  'data-bookmark-placeholder'?: true;
  'data-bookmark-folder-draggable'?: true;
  onPointerDown?: (event: ReactPointerEvent<HTMLElement>) => void;
};

const BoardBookmarkDrag = createContext<BookmarkDrag | undefined>(undefined);

export function previewBookmarkOrder(ids: string[], source: string, target: string, after: boolean): string[] {
  if (source === target || !ids.includes(source) || !ids.includes(target)) return ids;
  const order = ids.filter(id => id !== source);
  order.splice(order.indexOf(target) + Number(after), 0, source);
  return order;
}

const BOOKMARK_MOVE_TIMEOUT_MS = 5_000;

function readBookmarkSlots(list: HTMLElement | null) {
  if (!list) return undefined;
  const entries = Array.from(list.children).flatMap(element => {
    if (!(element instanceof HTMLElement)) return [];
    const id = element.dataset.bookmarkId ?? element.dataset.bookmarkFolderRow;
    if (!id) return [];
    const header = element.querySelector<HTMLElement>('[data-bookmark-drop-folder]');
    return [{
      ...measureDragSlot(element, id), index: Number(element.dataset.bookmarkIndex),
      dropHeaderHeight: header?.dataset.bookmarkDropFolder === id ? header.offsetHeight : 0,
    }];
  });
  return { list, entries };
}

function inSlotCenter(value: number, start: number, end: number) {
  const size = end - start;
  return size > 0 && value >= start + size * .25 && value <= start + size * .75;
}

function sameBookmarkTarget(previous: DropTarget | undefined, next: DropTarget | undefined) {
  if (!previous || !next) return previous === next;
  if (previous.id !== next.id) return false;
  return previous.kind === 'bookmark' && next.kind === 'bookmark'
    ? previous.after === next.after && previous.parentId === next.parentId && previous.index === next.index
    : previous.kind === 'folder' && next.kind === 'folder'
      && previous.position === next.position && previous.pane === next.pane;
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

function useBookmarkDrag(showLocalGhost = false): BookmarkDrag {
  const gesture = useRef<{ stop: (keepOrder?: boolean) => void; validate: () => void }>(undefined);
  const writing = useRef(false);
  const pointer = useRef<{ x: number; y: number; pointerId: number }>(undefined);
  const capturePositions = useSiblingDragFlip();
  const [dragged, setDragged] = useState<DraggedBookmark>();
  const [ghost, setGhost] = useState<BookmarkDragGhost>();
  const [target, setTarget] = useState<DropTarget>();
  const [settled, setSettled] = useState<BookmarkReorder>();
  const [folderOrder, setFolderOrder] = useState<FolderOrder>();
  const [moving, setMoving] = useState(false);
  const [pendingFolderMove, setPendingFolderMove] = useState<PendingFolderMove>();

  const cancelGesture = useCallback(() => gesture.current?.stop(), []);
  const validateGesture = useCallback(() => gesture.current?.validate(), []);
  const cancelFolderMove = useCallback(() => setPendingFolderMove(undefined), []);
  const end = useCallback(() => {
    cancelGesture();
    cancelFolderMove();
    setSettled(undefined);
  }, [cancelGesture, cancelFolderMove]);

  useEffect(() => cancelGesture, [cancelGesture]);

  async function commitMove(work: (signal: AbortSignal) => Promise<void>, onError: () => void) {
    const controller = new AbortController();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    writing.current = true;
    setMoving(true);
    try {
      await Promise.race([
        work(controller.signal),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => {
            controller.abort();
            reject(controller.signal.reason);
          }, BOOKMARK_MOVE_TIMEOUT_MS);
        }),
      ]);
      return true;
    } catch {
      onError();
      return false;
    } finally {
      clearTimeout(timeout);
      writing.current = false;
      setMoving(false);
    }
  }

  function startDrag(
    event: ReactPointerEvent<HTMLElement>,
    source: DraggedBookmark,
    link?: { sortable: boolean; onError: () => void; refreshTree: () => Promise<void> | undefined },
    folderRoots?: Node[],
  ) {
    if (event.button !== 0 || event.isPrimary === false || writing.current || pendingFolderMove
      || (event.target instanceof Element && event.target.closest('.pin-actions'))) return;
    // A new primary press supersedes a gesture whose terminal event never arrived.
    cancelGesture();
    const { clientX: startX, clientY: startY, pointerId, currentTarget, nativeEvent } = event;
    const folder = 'pane' in source ? source : undefined;
    const bookmark = 'url' in source ? source : undefined;
    const sourceRow = folder ? currentTarget.closest<HTMLElement>('[data-bookmark-folder-row]') : currentTarget;
    const sourceList = sourceRow?.parentElement;
    const axis = sourceList?.matches('.board-bookmark-overview') ? 'grid' : 'vertical';
    let originalSlots: ReturnType<typeof readBookmarkSlots>;
    let sourceSlotIndex = -1;
    let activeSameListSlot: number | undefined;
    let activeTarget: DropTarget | undefined;
    let planner: ReturnType<typeof createBookmarkFolderMovePlanner> | undefined;
    let width = 0;
    let dragging = false;

    function resolveFolderTarget(x: number, y: number, stack: Element[], element: HTMLElement | undefined): FolderDropTarget | undefined {
      if (!planner || !folder) return;
      const list = originalSlots?.list;
      if (element && (!list || element.closest('[data-bookmark-folder-row]')?.parentElement !== list)) {
        activeSameListSlot = undefined;
        const id = element.dataset.bookmarkDropFolder!;
        const pane = element.dataset.bookmarkDropPane === 'sidebar' ? 'sidebar' : 'tree';
        if (planner.plan(id, 'into')) return { kind: 'folder', id, pane, position: 'into' };
        return;
      }
      if (!originalSlots || !list || sourceSlotIndex < 0 || !stack.some(node => list.contains(node))) {
        activeSameListSlot = undefined;
        return;
      }
      const { entries } = originalSlots;
      const bounds = list.getBoundingClientRect();
      const left = x - bounds.left;
      const top = y - bounds.top;
      const nearest = axis === 'grid' ? boardSlotAt(entries, left, top) : verticalSlotAt(entries, top);
      const slot = entries[nearest];
      if (slot && inSlotCenter(top, slot.top, slot.top + slot.dropHeaderHeight)
        && (axis === 'vertical' || inSlotCenter(left, slot.left, slot.right)) && planner.plan(slot.id, 'into')) {
        activeSameListSlot = undefined;
        return { kind: 'folder', id: slot.id, pane: folder.pane, position: 'into' };
      }
      const index = axis === 'grid' ? nearest : stableVerticalSlot(entries, top, activeSameListSlot ?? sourceSlotIndex);
      activeSameListSlot = index;
      const sibling = entries[index];
      if (!sibling || index === sourceSlotIndex) return;
      const position = index > sourceSlotIndex ? 'after' : 'before';
      if (planner.plan(sibling.id, position)) return { kind: 'folder', id: sibling.id, pane: folder.pane, position };
    }

    function resolveTarget(x: number, y: number): DropTarget | undefined {
      const stack = elementsAtPoint(x, y);
      const folderElement = stack.map(node => node.closest<HTMLElement>('[data-bookmark-drop-folder]')).find(node => node !== null);
      if (folder) return resolveFolderTarget(x, y, stack, folderElement);
      // Direct siblings are hit-tested at their saved slots as the preview moves their rows.
      if (folderElement?.dataset.bookmarkDropFolder
        && (!originalSlots || folderElement.parentElement?.parentElement !== originalSlots.list)) {
        activeSameListSlot = undefined;
        const id = folderElement.dataset.bookmarkDropFolder;
        const pane = folderElement.dataset.bookmarkDropPane === 'sidebar' ? 'sidebar' : 'tree';
        return { kind: 'folder', id, pane, position: 'into' };
      }
      if (!link?.sortable) return;
      for (const node of stack) {
        const list = node.closest<HTMLElement>('[data-bookmark-list-parent]');
        const parentId = list?.dataset.bookmarkListParent;
        if (!list || !parentId) continue;
        const sameList = originalSlots?.list === list;
        const slots = sameList ? originalSlots : readBookmarkSlots(list);
        if (!slots?.entries.length) continue;
        const offset = y - list.getBoundingClientRect().top;
        if (sameList && sourceSlotIndex >= 0) {
          const slotIndex = stableVerticalSlot(slots.entries, offset, activeSameListSlot ?? sourceSlotIndex);
          if (slotIndex < 0) continue;
          activeSameListSlot = slotIndex;
          if (slotIndex === sourceSlotIndex) return;
          const slot = slots.entries[slotIndex]!;
          const headerY = offset - slot.top;
          if (slot.dropHeaderHeight && headerY >= slot.dropHeaderHeight * .25 && headerY <= slot.dropHeaderHeight * .75) {
            return { kind: 'folder', id: slot.id, pane: 'tree', position: 'into' };
          }
          return { kind: 'bookmark', id: slot.id, index: slot.index, parentId, after: slotIndex > sourceSlotIndex };
        }
        activeSameListSlot = undefined;
        const slotIndex = verticalSlotAt(slots.entries, offset);
        const slot = slotIndex >= 0 ? slots.entries[slotIndex] : undefined;
        if (slot && slot.id !== source.id) {
          return { kind: 'bookmark', id: slot.id, index: slot.index, parentId, after: offset >= (slot.top + slot.bottom) / 2 };
        }
      }
      activeSameListSlot = undefined;
    }

    function reorderFor(drop: DropTarget | undefined): BookmarkReorder | undefined {
      if (bookmark && drop?.kind === 'bookmark' && drop.parentId === bookmark.parentId) {
        return { source: bookmark, target: drop };
      }
    }

    function rememberRows() {
      if (originalSlots?.list.isConnected && sourceRow) capturePositions(originalSlots.list, sourceRow, axis);
    }

    function showTarget(next: DropTarget | undefined) {
      if (sameBookmarkTarget(activeTarget, next)) return;
      if (reorderFor(activeTarget) || reorderFor(next)) rememberRows();
      if (folder && originalSlots) {
        const previous = activeTarget?.kind === 'folder' && activeTarget.position !== 'into';
        const reorder = next?.kind === 'folder' && next.position !== 'into' ? next : undefined;
        if (previous || reorder) {
          rememberRows();
          const { list, entries } = originalSlots;
          const order = reorder && previewBookmarkOrder(entries.map(entry => entry.id), folder.id, reorder.id, reorder.position === 'after');
          setFolderOrder(order ? { list, pane: folder.pane, order: new Map(order.map((id, index) => [id, index])) } : undefined);
        }
      }
      activeTarget = next;
      setTarget(next);
    }

    const handleMove = (moveEvent: PointerEvent) => {
      if (moveEvent.pointerId !== pointerId) return;
      if (moveEvent.buttons === 0 || !currentTarget.isConnected) { cancelGesture(); return; }
      if (!dragging) {
        if (Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY) < DRAG_THRESHOLD_PX) return;
        if (folderRoots) {
          planner = createBookmarkFolderMovePlanner(folderRoots, source.id);
          if (!planner.canMove) { cancelGesture(); return; }
        }
        if (link?.sortable || (folder && sourceList?.matches('.board-bookmark-sidebar-tree, .board-bookmark-overview, .bookmark-tree-children'))) {
          originalSlots = readBookmarkSlots(sourceList ?? null);
          sourceSlotIndex = originalSlots?.entries.findIndex(entry => entry.id === source.id) ?? -1;
        }
        if (showLocalGhost) width = currentTarget.getBoundingClientRect().width;
        try {
          currentTarget.setPointerCapture?.(pointerId);
        } catch {
          // The window listeners still handle a release if the pointer is no longer capturable.
        }
        dragging = true;
        setDocumentDragging(true);
        setDragged(source);
      }

      moveEvent.preventDefault();
      pointer.current = { x: moveEvent.clientX, y: moveEvent.clientY, pointerId };
      if (showLocalGhost && bookmark) {
        setGhost({ bookmark, x: moveEvent.clientX, y: moveEvent.clientY, width });
      }
      showTarget(resolveTarget(moveEvent.clientX, moveEvent.clientY));
    };

    const handleUp = (upEvent: PointerEvent) => {
      if (upEvent.pointerId !== pointerId) return;
      const drop = dragging && currentTarget.isConnected ? resolveTarget(upEvent.clientX, upEvent.clientY) : undefined;
      if (dragging) suppressNextClick();
      const reorder = reorderFor(drop);
      if (reorder) {
        showTarget(drop);
        setSettled(reorder);
      }
      gesture.current?.stop(Boolean(reorder));
      if (!drop) return;
      if (bookmark && link) {
        const destination = drop.kind === 'folder' ? { parentId: drop.id } : bookmarkDestination(bookmark, drop, drop.after);
        void commitMove(async signal => {
          await chrome.bookmarks.move(bookmark.id, destination);
          signal.throwIfAborted();
          await link.refreshTree();
        }, link.onError).finally(() => {
          if (reorder) {
            rememberRows();
            setSettled(current => current === reorder ? undefined : current);
          }
        });
      } else if (planner && drop.kind === 'folder') {
        const move = planner.plan(drop.id, drop.position);
        if (move) {
          setPendingFolderMove({
            sourceId: source.id, targetId: drop.id, position: drop.position,
            sourceTitle: move.sourceTitle, targetTitle: move.targetTitle,
          });
        }
      }
    };

    const handleKeyDown = (event: KeyboardEvent) => { if (event.key === 'Escape') cancelGesture(); };
    const handleNewPress = (event: PointerEvent) => {
      if (event !== nativeEvent && event.button === 0 && event.isPrimary !== false) cancelGesture();
    };
    const handleVisibility = () => { if (document.hidden) cancelGesture(); };
    const handleLostCapture = (event: PointerEvent) => {
      if (event.target === currentTarget && event.pointerId === pointerId) cancelGesture();
    };
    const handleNativeDrag = (event: DragEvent) => {
      event.preventDefault();
      cancelGesture();
    };
    window.addEventListener('pointermove', handleMove, true);
    window.addEventListener('pointerup', handleUp, true);
    window.addEventListener('pointercancel', cancelGesture, true);
    window.addEventListener('pointerdown', handleNewPress, true);
    window.addEventListener('keydown', handleKeyDown, true);
    window.addEventListener('contextmenu', cancelGesture, true);
    window.addEventListener('dragstart', handleNativeDrag, true);
    window.addEventListener('blur', cancelGesture);
    window.addEventListener('pagehide', cancelGesture);
    document.addEventListener('visibilitychange', handleVisibility);
    currentTarget.addEventListener('lostpointercapture', handleLostCapture);
    function stop(keepOrder?: boolean) {
      window.removeEventListener('pointermove', handleMove, true);
      window.removeEventListener('pointerup', handleUp, true);
      window.removeEventListener('pointercancel', cancelGesture, true);
      window.removeEventListener('pointerdown', handleNewPress, true);
      window.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('contextmenu', cancelGesture, true);
      window.removeEventListener('dragstart', handleNativeDrag, true);
      window.removeEventListener('blur', cancelGesture);
      window.removeEventListener('pagehide', cancelGesture);
      document.removeEventListener('visibilitychange', handleVisibility);
      currentTarget.removeEventListener('lostpointercapture', handleLostCapture);
      gesture.current = undefined;
      if (currentTarget.hasPointerCapture?.(pointerId)) currentTarget.releasePointerCapture(pointerId);
      if (dragging) setDocumentDragging(false);
      if (!keepOrder) showTarget(undefined);
      else setTarget(undefined);
      setDragged(undefined);
      setGhost(undefined);
      pointer.current = undefined;
    }

    gesture.current = {
      stop,
      validate() {
        if (!currentTarget.isConnected) { cancelGesture(); return; }
        if (!originalSlots) return;
        const slots = readBookmarkSlots(originalSlots.list)?.entries;
        if (!slots || slots.length !== originalSlots.entries.length || originalSlots.entries.some((slot, index) =>
          slot.id !== slots[index]?.id || slot.index !== slots[index]?.index)) cancelGesture();
      },
    };
  }

  return {
    dragged,
    ghost,
    pointer,
    target,
    settled,
    folderOrder,
    moving,
    pendingFolderMove,
    validateGesture,
    cancelFolderMove,
    async confirmFolderMove(onMoved, onError) {
      if (!pendingFolderMove || writing.current) return;
      const moved = await commitMove(async signal => {
        const api = chrome.bookmarks;
        await moveBrowserBookmarkFolder({
          getTree: () => api.getTree(),
          move: (id, destination) => {
            signal.throwIfAborted();
            return api.move(id, destination);
          },
        }, pendingFolderMove);
      }, onError);
      if (moved) onMoved();
      setPendingFolderMove(current => current === pendingFolderMove ? undefined : current);
    },
    start: (event, bookmark, onError, sortable, refreshTree) => startDrag(event, bookmark, { sortable, onError, refreshTree }),
    folder(folder, pane, roots) {
      if (!folder.writable) return {};
      const { id, title } = folder;
      const drop = target?.kind === 'folder' && target.id === id && target.pane === pane ? target : undefined;
      const movable = Boolean(roots && folder.editable && !roots.some(root => root.id === id));
      return {
        'data-bookmark-drop': drop?.position === 'into' || undefined,
        'data-bookmark-drop-folder': id,
        'data-bookmark-drop-pane': pane,
        'data-bookmark-placeholder': dragged?.id === id && 'pane' in dragged && dragged.pane === pane || undefined,
        'data-bookmark-folder-draggable': movable || undefined,
        onPointerDown: movable ? event => startDrag(event, { id, title, pane }, undefined, roots) : undefined,
      };
    },
    end,
  };
}

export function BoardBookmarkDragProvider({ children }: { children: ReactNode }) {
  return <BoardBookmarkDrag.Provider value={useBookmarkDrag()}>{children}</BoardBookmarkDrag.Provider>;
}

export function useBoardBookmarkDrag() {
  return useContext(BoardBookmarkDrag);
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
    const order = drag?.folderOrder?.pane === 'sidebar' ? drag.folderOrder.order : undefined;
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
      return <li key={folder.id} data-bookmark-folder-row={folder.id} data-bookmark-index={folder.index}
        style={order?.has(folder.id) ? { order: order.get(folder.id) } : undefined}>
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
            {...drag?.folder(folder, 'sidebar', roots)}>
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
      {...(tree && drag?.folder(tree, 'sidebar'))}>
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
  onAddBookmarkToBoard?: (bookmark: BrowserBookmarkItem) => void;
  onEditBookmark?: (bookmark: BrowserBookmarkItem) => void;
  onDeleteBookmark?: (bookmark: BrowserBookmarkItem) => void;
  onError: () => void;
  searching: boolean;
  refreshTree: () => Promise<void> | undefined;
  drag?: BookmarkDrag;
  folderDragRoots?: Node[];
  boardTree?: boolean;
  sortable?: boolean;
};

function BookmarkBranch({ folder, depth, order, ...props }: TreeProps & { folder: Folder; depth: number; order?: number }) {
  const [expanded, setExpanded] = useState<boolean>();
  const containsCurrent = folderContainsCurrent(folder, props.currentKey);
  const open = expanded ?? (props.searching || (!props.boardTree && containsCurrent));
  const { drag, folderDragRoots, locateSignal } = props;
  const drop = drag?.folder(folder, 'tree', folderDragRoots);
  const rows = useRef<HTMLUListElement>(null);
  const folderOrder = drag?.folderOrder?.list === rows.current ? drag?.folderOrder?.order : undefined;
  const target = drag?.settled?.target ?? drag?.target;
  const dragged = drag?.settled?.source ?? (drag?.dragged && 'url' in drag.dragged ? drag.dragged : undefined);
  const previewOrder = useMemo(() => {
    if (dragged?.parentId !== folder.id || target?.kind !== 'bookmark' || target.parentId !== folder.id) return;
    const order = previewBookmarkOrder(folder.children.map(child => child.id), dragged.id, target.id, target.after);
    return new Map(order.map((id, index) => [id, index]));
  }, [dragged, target, folder.id, folder.children]);

  useEffect(() => {
    if (locateSignal) setExpanded(undefined);
  }, [locateSignal]);

  const children = <ul ref={rows} className="bookmark-tree-children"
    data-bookmark-list-parent={props.sortable && folder.writable ? folder.id : undefined}>
    {folder.children.map(child => 'url' in child
      ? <BookmarkEntry key={child.id} bookmark={child} order={(folderOrder ?? previewOrder)?.get(child.id)} {...props} />
      : <BookmarkBranch key={child.id} folder={child} depth={depth + 1} order={(folderOrder ?? previewOrder)?.get(child.id)} {...props} />)}
    {!folder.children.length && <li className="bookmark-empty-folder">{props.messages.emptyFolder}</li>}
  </ul>;

  return <li className="bookmark-tree-folder" style={order === undefined ? undefined : { order }}
    data-bookmark-folder-row={folder.id} data-bookmark-index={folder.index}>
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
  const dragged = drag?.dragged && 'url' in drag.dragged ? drag.dragged : undefined;
  const canDrag = bookmark.writable && Boolean(drag) && !drag?.moving;
  return <li className="bookmark-tree-item" style={order === undefined ? undefined : { order }}
    data-bookmark-placeholder={dragged?.id === bookmark.id || undefined}
    data-bookmark-destination={Boolean(target && dragged?.parentId !== bookmark.parentId) || undefined}
    data-draggable={canDrag || undefined}
    data-bookmark-id={bookmark.id}
    data-bookmark-parent-id={bookmark.parentId}
    data-bookmark-index={bookmark.index}
    onPointerDown={canDrag ? event => drag?.start(event, bookmark, props.onError, Boolean(props.sortable), props.refreshTree) : undefined}>
    <BookmarkCard bookmark={bookmark} item={props.saved.get(canonicalKey(bookmark.url) ?? '')}
      locale={props.locale} messages={props.messages} current={current} locateSignal={props.locateSignal}
      onOpen={props.onOpen} onAddToBoard={props.onAddBookmarkToBoard} onEdit={props.onEditBookmark} onDelete={props.onDeleteBookmark} />
  </li>;
}

export function browserFavicon(url: string) {
  const icon = new URL('/_favicon/', chrome.runtime.getURL(''));
  icon.searchParams.set('pageUrl', url);
  icon.searchParams.set('size', '64');
  return icon.href;
}

function BookmarkCard({ bookmark, item, locale, messages, current, locateSignal, onOpen, onAddToBoard, onEdit, onDelete }: {
  bookmark: Bookmark;
  item?: Item;
  locale: Language;
  messages: PopupMessages;
  current: boolean;
  locateSignal?: number;
  onOpen: TreeProps['onOpen'];
  onAddToBoard?: TreeProps['onAddBookmarkToBoard'];
  onEdit?: TreeProps['onEditBookmark'];
  onDelete?: TreeProps['onDeleteBookmark'];
}) {
  const ref = useRef<HTMLButtonElement>(null);
  const date = bookmark.added ? savedDate(locale, bookmark.added) : undefined;
  const savedToBoard = Boolean(item);
  const showActions = Boolean(onAddToBoard) || (bookmark.writable && Boolean(onEdit || onDelete));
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
    data-has-actions={showActions || undefined} data-has-board-action={Boolean(onAddToBoard) || undefined}>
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
            {onAddToBoard && <button type="button" className="pin-action pin-action-board"
              data-saved={savedToBoard || undefined} disabled={savedToBoard}
              aria-label={savedToBoard ? messages.bookmarkInBoard : messages.addBookmarkToBoard}
              title={savedToBoard ? messages.bookmarkInBoard : messages.addBookmarkToBoard}
              onClick={() => onAddToBoard(bookmark)}>
              {savedToBoard ? <PopupIcon name="check" /> : <AddToBoardIcon />}
            </button>}
            {bookmark.writable && onEdit && <button type="button" className="pin-action" aria-label={messages.edit} title={messages.edit}
              onClick={() => onEdit(bookmark)}>
              <PopupIcon name="edit" />
            </button>}
            {bookmark.writable && onDelete && <button type="button" className="pin-action pin-action-delete" aria-label={messages.remove}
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
}: Omit<TreeProps, 'searching' | 'drag' | 'boardTree' | 'sortable' | 'locateSignal' | 'folderDragRoots' | 'refreshTree'> & {
  words: string[];
  sort: Sort;
  bookmarkSort?: BookmarkSort;
  onClear: () => void;
  onCurrentBookmarkChange: (bookmark: { key: string; id: string; parentId?: string } | undefined) => void;
  folderId?: string;
  onRootsChange?: (roots: Node[] | undefined) => void;
  onStateChange?: (kind: BookmarkState['kind']) => void;
  onVisibleCountChange?: (count: number | undefined) => void;
  board?: { onSelectFolder: (id: string) => void; onFolderMoved?: () => void };
}) {
  const { state, requesting, request, refreshTree, retry } = useBrowserBookmarks();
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
  const localDrag = useBookmarkDrag(true);
  const [locateSignal, setLocateSignal] = useState(0);
  const [locateTooltipHidden, setLocateTooltipHidden] = useState(false);
  const sortable = (fullScreen ? bookmarkSort === 'custom' : sort === 'custom') && !words.length;
  const activeDrag = fullScreen ? boardDrag : localDrag;
  const drag = roots ? activeDrag : undefined;
  const endDrag = activeDrag?.end;
  const validateGesture = activeDrag?.validateGesture;
  const searchKey = JSON.stringify(words);
  useLayoutEffect(() => endDrag, [endDrag, folderId, searchKey, sortable, sort, bookmarkSort, props.currentKey, state.kind, view?.kind]);
  useLayoutEffect(() => { validateGesture?.(); }, [validateGesture, roots]);
  const pendingFolderMove = boardDrag?.pendingFolderMove;
  const overviewOrder = drag?.folderOrder?.pane === 'tree' ? drag.folderOrder.order : undefined;
  const boardLabels = boardMessages[locale];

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
        {view.folders.map(folder => <li key={folder.id} data-bookmark-folder-row={folder.id} data-bookmark-index={folder.index}
          style={overviewOrder?.has(folder.id) ? { order: overviewOrder.get(folder.id) } : undefined}>
          <button type="button" className="board-bookmark-folder liquid-glass-card"
            data-bookmark-folder-id={folder.id} onClick={() => board.onSelectFolder(folder.id)}
            {...drag?.folder(folder, 'tree', roots)}>
            <PopupIcon name="folder" /><span className="bookmark-folder-name">{folder.title}</span>
            <span className="bookmark-folder-count">{folder.count}</span>
          </button>
        </li>)}
      </ul>}
      {view?.kind === 'tree' && view.folders.length > 0 && <ul className="bookmark-tree" data-board-bookmark-tree={fullScreen || undefined}
        data-bookmark-dragging={Boolean(drag?.dragged) || undefined}>
        {view.folders.map(folder => <BookmarkBranch key={`${folder.id}:${Boolean(words.length)}:${props.currentKey ?? ''}`}
          folder={folder} depth={0} searching={Boolean(words.length)} drag={drag} boardTree={fullScreen} sortable={sortable}
          folderDragRoots={board ? roots : undefined} locateSignal={locateSignal} refreshTree={refreshTree} {...props} />)}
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
        <span className="bookmark-drag-ghost-text">
          <span className="bookmark-drag-ghost-title">{localDrag.ghost.bookmark.title}</span>
          <span className="bookmark-drag-warning">{t.bookmarkDragWarning}</span>
        </span>
      </div>
    )}
    {board && boardDrag && pendingFolderMove && <PopupDialog id="board-bookmark-move-dialog" title={t.bookmarkFolderMoveTitle}
      closeLabel={boardLabels.close} busy={boardDrag.moving} onClose={boardDrag.cancelFolderMove}>
      <div className="popup-dialog-field">
        <p className="popup-delete-description">{{
          into: t.bookmarkFolderMoveInto, before: t.bookmarkFolderMoveBefore, after: t.bookmarkFolderMoveAfter,
        }[pendingFolderMove.position](pendingFolderMove.sourceTitle, pendingFolderMove.targetTitle)}</p>
        <p className="bookmark-move-warning">{t.bookmarkFolderMoveWarning}</p>
      </div>
      <div className="popup-panel-actions">
        <button type="button" className="popup-panel-button popup-panel-secondary" disabled={boardDrag.moving}
          onClick={boardDrag.cancelFolderMove}>{boardLabels.cancel}</button>
        <button type="button" className="popup-panel-button popup-panel-primary" disabled={boardDrag.moving}
          onClick={() => void boardDrag.confirmFolderMove(() => board.onFolderMoved?.(), props.onError)}>
          {t.bookmarkFolderMoveConfirm}
        </button>
      </div>
    </PopupDialog>}
  </div>;
}
