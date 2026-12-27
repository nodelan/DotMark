import {
  createContext, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState,
  type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent, type ReactNode,
} from 'react';
import { hasPrivateBookmarkDescendant, isBookmarkFolderPrivate } from '../core/ai/privacy-folders';
import { getBookmarkTreeIndex, type BookmarkFolderOption } from '../core/bookmark-tree-index';
import { logDiagnostic, webUrl } from '../core/db/library';
import type { Item, Language, Sort } from '../core/db/types';
import { getCollator } from '../core/formatters';
import { canonicalKey } from '../core/lateron/url';
import { stripLockedPrivateBookmarkNodes } from '../core/privacy-lock';
import {
  createBookmarkFolderMovePlanner, moveBrowserBookmarkFolder, type BookmarkFolderMove, type BookmarkFolderMovePosition,
} from '../core/sync/bookmark-folder-move';
import {
  boardSlotAt, createContainerMetrics, elementsAtPoint, measureDragSlot, setDocumentDragging, stableVerticalSlot,
  startPointerDragSession, suppressNextClick, useSiblingDragFlip, verticalSlotAt, type ContainerMetrics,
} from './board-drag';
import { listenEvents, scheduleFrame, useMountedRef, useProgressiveCount } from './library-hooks';
import type { PopupMessages } from './messages';
import { DialogFooter, PopupDialog } from './popup-panels';
import { AddToBoardIcon, Cover, InlineSvg, LockIcon, PopupIcon, savedDate, sourceLabel } from './popup-parts';
import './board-bookmarks.css';

type Node = chrome.bookmarks.BookmarkTreeNode;
export type BookmarkSort = 'custom' | 'date' | 'kind';
export type { BookmarkFolderOption };
export type BrowserBookmarkItem = {
  id: string; parentId: string; parentTitle: string; index: number; title: string;
  url: string; domain: string; added?: number; writable: boolean;
};
type Bookmark = BrowserBookmarkItem;
type Folder = {
  id: string; title: string; index: number; children: Entry[]; count: number;
  added?: number; writable: boolean; editable: boolean;
};
type Entry = Folder | Bookmark;
type BookmarkState = { kind: 'loading' | 'permission' | 'error' } | { kind: 'ready'; roots: Node[] };
type BookmarkDropTarget = Pick<Bookmark, 'id' | 'index' | 'parentId'> & { kind: 'bookmark'; after: boolean };
type BookmarkReorder = { source: Bookmark; target: BookmarkDropTarget };
type FolderPane = 'sidebar' | 'tree';
type FolderDropTarget = { kind: 'folder'; id: string; pane: FolderPane; position: BookmarkFolderMovePosition };
type DropTarget = BookmarkDropTarget | FolderDropTarget;
type DraggedBookmark = Bookmark | (Pick<Folder, 'id' | 'title'> & { pane: FolderPane });
type FolderOrder = { list: HTMLElement; pane: FolderPane; order: Map<string, number> };
type PendingFolderMove = BookmarkFolderMove & { sourceTitle: string; targetTitle: string };
type BookmarkMenuFolder = { id: string; title: string; isPrivate?: boolean; canEdit?: boolean };

const bookmarkPermission: chrome.permissions.Permissions = { permissions: ['bookmarks'] };
const BOOKMARK_MOVE_TIMEOUT_MS = 5_000;
export const BOOKMARK_INITIAL_BATCH_SIZE = 60;
export const BOOKMARK_BATCH_STEP = 60;
const EMPTY_STRING_SET: ReadonlySet<string> = new Set();
const isFolder = (entry: Entry): entry is Folder => !('url' in entry);
const isLink = (entry: Entry): entry is Bookmark => 'url' in entry;
const findBookmarkNode = (roots: Node[], id: string) => getBookmarkTreeIndex(roots).byId.get(id);
const dropPaneOf = (el: HTMLElement): FolderPane => (el.dataset.bookmarkDropPane === 'sidebar' ? 'sidebar' : 'tree');

interface CachedBookmarkNodeMeta {
  locale: string;
  titleLower: string;
  urlHref?: string;
  domain?: string;
  linkLower?: string;
  canonical?: string | null;
}
const bookmarkNodeMetaCache = new WeakMap<Node, CachedBookmarkNodeMeta>();

function getBookmarkNodeMeta(node: Node, locale: Language): CachedBookmarkNodeMeta {
  const existing = bookmarkNodeMetaCache.get(node);
  if (existing && existing.locale === locale) return existing;
  const titleLower = (node.title ?? '').toLocaleLowerCase(locale);
  if (node.url === undefined) {
    const meta: CachedBookmarkNodeMeta = { locale, titleLower };
    bookmarkNodeMetaCache.set(node, meta);
    return meta;
  }
  const url = webUrl(node.url);
  if (!url) {
    const meta: CachedBookmarkNodeMeta = { locale, titleLower };
    bookmarkNodeMetaCache.set(node, meta);
    return meta;
  }
  const urlHref = url.href;
  const domain = url.hostname.replace(/^www\./, '');
  const linkLower = `${titleLower} ${urlHref.toLocaleLowerCase(locale)}`;
  const meta: CachedBookmarkNodeMeta = { locale, titleLower, urlHref, domain, linkLower, canonical: canonicalKey(urlHref) };
  bookmarkNodeMetaCache.set(node, meta);
  return meta;
}

function buildCurrentAncestorFolderIds(roots: Node[] | undefined, currentKey: string | null | undefined): ReadonlySet<string> {
  if (!roots?.length || !currentKey) return EMPTY_STRING_SET;
  const index = getBookmarkTreeIndex(roots);
  const nodeIds = index.nodeIdsByKey.get(currentKey);
  if (!nodeIds?.length) return EMPTY_STRING_SET;
  const ancestors = new Set<string>();
  for (const nodeId of nodeIds) {
    let cursor = index.parentById.get(nodeId);
    while (cursor && !ancestors.has(cursor)) {
      ancestors.add(cursor);
      cursor = index.parentById.get(cursor);
    }
  }
  return ancestors;
}

function useBrowserBookmarks() {
  const [state, setState] = useState<BookmarkState>({ kind: 'loading' });
  const [retry, setRetry] = useState(0);
  const [requesting, setRequesting] = useState(false);
  const mountedRef = useMountedRef();
  const refreshRef = useRef<() => Promise<void>>(undefined);
  const refreshTree = useCallback(() => refreshRef.current?.(), []);

  useEffect(() => {
    let live = true;
    let revision = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopWatching: (() => void) | undefined;
    let resolveRefresh: (() => void) | undefined;

    const refresh = () => { clearTimeout(timer); void readTree(++revision); };
    const scheduleRefresh = () => { clearTimeout(timer); timer = setTimeout(refresh, 40); };

    async function readTree(request: number) {
      try {
        const allowed = await chrome.permissions.contains(bookmarkPermission);
        if (!live || request !== revision) return;
        if (!allowed) { stopWatching?.(); stopWatching = undefined; setState({ kind: 'permission' }); return; }
        const api = chrome.bookmarks;
        stopWatching ??= listenEvents(
          [api.onCreated, api.onRemoved, api.onChanged, api.onMoved, api.onChildrenReordered, api.onImportEnded],
          scheduleRefresh,
        );
        const roots = (await api.getTree()).flatMap(root => root.children ?? []);
        if (live && request === revision) setState({ kind: 'ready', roots });
      } catch {
        if (live && request === revision) { setState({ kind: 'error' }); void logDiagnostic('bookmarks', 'read-failed'); }
      } finally {
        if (live && request === revision) { resolveRefresh?.(); resolveRefresh = undefined; }
      }
    }

    refreshRef.current = () => new Promise<void>(resolve => { resolveRefresh?.(); resolveRefresh = resolve; refresh(); });
    const stopPerm = listenEvents([chrome.permissions?.onAdded, chrome.permissions?.onRemoved], (p: chrome.permissions.Permissions) => {
      if (p.permissions?.includes('bookmarks')) refresh();
    });
    refresh();
    return () => {
      live = false;
      refreshRef.current = undefined;
      resolveRefresh?.();
      clearTimeout(timer);
      stopWatching?.();
      stopPerm();
    };
  }, [retry]);

  async function request() {
    setRequesting(true);
    try {
      if (await chrome.permissions.request(bookmarkPermission) && mountedRef.current) setRetry(v => v + 1);
    } catch {
      if (mountedRef.current) setState({ kind: 'error' });
      void logDiagnostic('bookmarks', 'permission-failed');
    } finally { if (mountedRef.current) setRequesting(false); }
  }

  return { state, requesting, request, refreshTree, retry: () => setRetry(v => v + 1) };
}

export function visibleFolders(
  roots: Node[], words: string[], sort: Sort, locale: Language,
  keepEmptyRoots = false, bookmarkSort: BookmarkSort = 'custom', matchLinksOnly = false,
) {
  const collator = sort === 'name' || sort === 'domain' ? getCollator(locale) : undefined;
  const hasWords = words.length > 0;
  const matchesLower = (lower: string) => words.every(word => lower.includes(word));

  function folder(node: Node, parentPathLower = '', parentWritable = true, index = node.index ?? 0): Folder {
    const nodeMeta = getBookmarkNodeMeta(node, locale);
    const pathLower = parentPathLower ? `${parentPathLower} ${nodeMeta.titleLower}` : nodeMeta.titleLower;
    const writable = parentWritable && !node.unmodifiable;
    const children = (node.children ?? []).flatMap((child, nativeIndex): Entry[] => {
      if (child.url === undefined) {
        const branch = folder(child, pathLower, writable, child.index ?? nativeIndex);
        if (!hasWords || branch.count > 0) return [branch];
        if (!matchLinksOnly) {
          if (branch.children.length > 0) return [branch];
          const childMeta = getBookmarkNodeMeta(child, locale);
          if (matchesLower(`${pathLower} ${childMeta.titleLower}`)) return [branch];
        }
        return [];
      }
      const childMeta = getBookmarkNodeMeta(child, locale);
      if (!childMeta.urlHref || !childMeta.domain) return [];
      if (hasWords && !matchesLower(`${pathLower} ${childMeta.linkLower!}`)) return [];
      return [{
        id: child.id, parentId: node.id, parentTitle: node.title, index: child.index ?? nativeIndex,
        title: child.title || childMeta.urlHref, url: childMeta.urlHref, domain: childMeta.domain,
        added: child.dateAdded, writable,
      }];
    });

    if (bookmarkSort === 'kind') children.splice(0, children.length, ...children.filter(isFolder), ...children.filter(isLink));
    else if (bookmarkSort === 'date') children.sort((a, b) => (b.added ?? 0) - (a.added ?? 0));
    else if (sort !== 'custom') {
      const links = children.filter(isLink).sort((a, b) => {
        const byDate = (b.added ?? 0) - (a.added ?? 0);
        if (sort === 'name') return (collator?.compare(a.title, b.title) ?? 0) || byDate;
        return (sort === 'domain' ? (collator?.compare(a.domain, b.domain) ?? 0) : 0) || byDate;
      });
      const sorted = links.values();
      for (const [i, child] of children.entries()) if (isLink(child)) children[i] = sorted.next().value!;
    }

    return {
      id: node.id, title: node.title, index, children, added: node.dateAdded ?? node.dateGroupModified,
      writable, editable: writable && !node.folderType,
      count: children.reduce((sum, child) => sum + (isLink(child) ? 1 : child.count), 0),
    };
  }

  return roots.map(root => folder(root))
    .filter(root => keepEmptyRoots || (matchLinksOnly ? root.count > 0 : root.children.length > 0));
}

export function folderContainsCurrent(folder: Folder, currentKey: string | null | undefined): boolean {
  return Boolean(currentKey && folder.children.some(child => isLink(child)
    ? canonicalKey(child.url) === currentKey : folderContainsCurrent(child, currentKey)));
}

export const findCurrentBookmark = (roots: Node[], currentKey: string | null | undefined): Node | undefined =>
  (currentKey ? getBookmarkTreeIndex(roots).firstNodeByKey.get(currentKey) : undefined);
export const bookmarkFolderPathsForKey = (roots: Node[], currentKey: string | null | undefined): string[] =>
  (currentKey ? [...(getBookmarkTreeIndex(roots).pathsByKey.get(currentKey) ?? [])] : []);
export const bookmarkFolderPathById = (roots: Node[], folderId: string | undefined): string | undefined =>
  (folderId ? getBookmarkTreeIndex(roots).folderPathById.get(folderId) : undefined);
export const bookmarkBarNode = (roots: Node[]): Node | undefined => getBookmarkTreeIndex(roots).bookmarkBar;
export const bookmarkFolderOptions = (roots: Node[]): BookmarkFolderOption[] =>
  (bookmarkBarNode(roots)?.children ?? []).filter(n => n.url === undefined).map(n => ({ id: n.id, label: n.title }));
export const editableBookmarkFolderOptions = (roots: Node[]): BookmarkFolderOption[] =>
  [...getBookmarkTreeIndex(roots).editableFolders];
export const bookmarkFolderLabel = (roots: Node[], folderId: string | undefined) => {
  const node = folderId ? findBookmarkNode(roots, folderId) : undefined;
  return node?.url === undefined ? node?.title : undefined;
};
export const bookmarkDestination = (_source: Bookmark, target: Pick<Bookmark, 'parentId' | 'index'>, after: boolean) =>
  ({ parentId: target.parentId, index: target.index + Number(after) });

export function boardBookmarkView(
  roots: Node[], folderId: string | undefined, words: string[], sort: Sort,
  locale: Language, bookmarkSort: BookmarkSort = 'custom',
) {
  const bar = bookmarkBarNode(roots);
  if (words.length > 0) {
    const selected = folderId && folderId !== bar?.id ? findBookmarkNode(roots, folderId) : undefined;
    const scope = selected && selected.url === undefined ? [selected] : roots;
    return { kind: 'tree' as const, folders: visibleFolders(scope, words, sort, locale, false, bookmarkSort, true) };
  }
  const selected = (folderId && findBookmarkNode(roots, folderId)) || bar;
  const [folder] = selected && selected.url === undefined ? visibleFolders([selected], words, sort, locale, true, bookmarkSort) : [];
  if (folder && folder.id !== bar?.id) return { kind: 'tree' as const, folders: [folder] };
  return { kind: 'overview' as const, folders: folder?.children.filter(isFolder) ?? [] };
}

export function previewBookmarkOrder(ids: string[], source: string, target: string, after: boolean): string[] {
  if (source === target || !ids.includes(source) || !ids.includes(target)) return ids;
  const order = ids.filter(id => id !== source);
  order.splice(order.indexOf(target) + Number(after), 0, source);
  return order;
}

function readBookmarkSlots(list: HTMLElement | null) {
  if (!list) return undefined;
  const entries = Array.from(list.children).flatMap(element => {
    if (!(element instanceof HTMLElement)) return [];
    const id = element.dataset.bookmarkId ?? element.dataset.bookmarkFolderRow;
    if (!id) return [];
    const header = element.querySelector<HTMLElement>('[data-bookmark-drop-folder]');
    return [{
      ...measureDragSlot(element, id),
      index: Number(element.dataset.bookmarkIndex),
      dropHeaderHeight: header?.dataset.bookmarkDropFolder === id ? header.offsetHeight : 0,
    }];
  });
  return { list, entries };
}

const inSlotCenter = (value: number, start: number, end: number) =>
  end > start && value >= start + (end - start) * .25 && value <= start + (end - start) * .75;

function sameBookmarkTarget(prev?: DropTarget, next?: DropTarget) {
  if (!prev || !next) return prev === next;
  if (prev.id !== next.id || prev.kind !== next.kind) return false;
  return prev.kind === 'bookmark' && next.kind === 'bookmark'
    ? prev.after === next.after && prev.parentId === next.parentId && prev.index === next.index
    : prev.kind === 'folder' && next.kind === 'folder' && prev.position === next.position && prev.pane === next.pane;
}

const LocateIcon = () => (
  <InlineSvg className="bookmark-locate-icon" strokeWidth={1.9}>
    <circle cx="12" cy="12" r="5" /><circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none" />
    <line x1="12" y1="2" x2="12" y2="5" /><line x1="12" y1="19" x2="12" y2="22" />
    <line x1="2" y1="12" x2="5" y2="12" /><line x1="19" y1="12" x2="22" y2="12" />
  </InlineSvg>
);

function useBookmarkDrag(showLocalGhost = false) {
  const gesture = useRef<{ abort: () => void; validate: () => void }>(undefined);
  const writing = useRef(false);
  const mountedRef = useMountedRef();
  const ghostRef = useRef<HTMLDivElement>(null);
  const pointer = useRef<{ x: number; y: number; pointerId: number }>(undefined);
  const capturePositions = useSiblingDragFlip();
  const [dragged, setDragged] = useState<DraggedBookmark>();
  const [ghost, setGhost] = useState<{ bookmark: Bookmark; width: number }>();
  const [target, setTarget] = useState<DropTarget>();
  const [settled, setSettled] = useState<BookmarkReorder>();
  const [folderOrder, setFolderOrder] = useState<FolderOrder>();
  const [moving, setMoving] = useState(false);
  const [pendingFolderMove, setPendingFolderMove] = useState<PendingFolderMove>();

  useLayoutEffect(() => {
    if (ghost && ghostRef.current && pointer.current) {
      ghostRef.current.style.transform = `translate3d(${pointer.current.x}px, ${pointer.current.y}px, 0)`;
    }
  }, [ghost]);

  const cancelGesture = useCallback(() => gesture.current?.abort(), []);
  const validateGesture = useCallback(() => gesture.current?.validate(), []);
  const cancelFolderMove = useCallback(() => setPendingFolderMove(undefined), []);
  const end = useCallback(() => { cancelGesture(); cancelFolderMove(); setSettled(undefined); }, [cancelGesture, cancelFolderMove]);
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
          timeout = setTimeout(() => { controller.abort(); reject(controller.signal.reason); }, BOOKMARK_MOVE_TIMEOUT_MS);
        }),
      ]);
      return true;
    } catch { onError(); return false; }
    finally { clearTimeout(timeout); writing.current = false; if (mountedRef.current) setMoving(false); }
  }

  const pendingFolderMoveRef = useRef(pendingFolderMove);
  pendingFolderMoveRef.current = pendingFolderMove;

  const startDrag = useCallback((
    event: ReactPointerEvent<HTMLElement>,
    source: DraggedBookmark,
    link?: { sortable: boolean; onError: () => void; refreshTree: () => Promise<void> | undefined },
    folderRoots?: Node[],
  ) => {
    if (event.button !== 0 || event.isPrimary === false || writing.current || pendingFolderMoveRef.current
      || (event.target instanceof Element && event.target.closest('.pin-actions'))) return;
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
    let dragging = false;
    const listCache = new Map<HTMLElement, { metrics: ContainerMetrics; slots: ReturnType<typeof readBookmarkSlots> }>();

    function getListMetrics(list: HTMLElement, reuseOriginal: boolean) {
      const existing = listCache.get(list);
      if (existing) return existing;
      const entry = {
        metrics: createContainerMetrics(list),
        slots: reuseOriginal ? originalSlots : readBookmarkSlots(list),
      };
      listCache.set(list, entry);
      return entry;
    }

    function disposeListCache() {
      for (const entry of listCache.values()) entry.metrics.dispose();
      listCache.clear();
    }

    function resolveFolderTarget(x: number, y: number, stack: Element[], el?: HTMLElement): FolderDropTarget | undefined {
      if (!planner || !folder) return;
      const list = originalSlots?.list;
      if (el && (!list || el.closest('[data-bookmark-folder-row]')?.parentElement !== list)) {
        activeSameListSlot = undefined;
        const id = el.dataset.bookmarkDropFolder!;
        return planner.plan(id, 'into') ? { kind: 'folder', id, pane: dropPaneOf(el), position: 'into' } : undefined;
      }
      if (!originalSlots || !list || sourceSlotIndex < 0 || !stack.some(node => list.contains(node))) {
        activeSameListSlot = undefined;
        return;
      }
      const { entries } = originalSlots;
      const bounds = getListMetrics(list, true).metrics.rect();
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
      return planner.plan(sibling.id, position) ? { kind: 'folder', id: sibling.id, pane: folder.pane, position } : undefined;
    }

    function resolveTarget(x: number, y: number): DropTarget | undefined {
      const stack = elementsAtPoint(x, y);
      const folderEl = stack.map(node => node.closest<HTMLElement>('[data-bookmark-drop-folder]')).find(node => node !== null);
      if (folder) return resolveFolderTarget(x, y, stack, folderEl);
      if (folderEl?.dataset.bookmarkDropFolder && (!originalSlots || folderEl.parentElement?.parentElement !== originalSlots.list)) {
        if (folderEl.dataset.bookmarkDropFolder === bookmark?.parentId) {
          activeSameListSlot = undefined;
          return;
        }
        activeSameListSlot = undefined;
        return { kind: 'folder', id: folderEl.dataset.bookmarkDropFolder, pane: dropPaneOf(folderEl), position: 'into' };
      }
      if (!link?.sortable) return;
      for (const node of stack) {
        const list = node.closest<HTMLElement>('[data-bookmark-list-parent]');
        const parentId = list?.dataset.bookmarkListParent;
        if (!list || !parentId) continue;
        const sameList = originalSlots?.list === list;
        const cached = getListMetrics(list, sameList);
        const slots = sameList ? originalSlots : cached.slots;
        if (!slots?.entries.length) continue;
        const offset = y - cached.metrics.rect().top;
        if (sameList && sourceSlotIndex >= 0) {
          const slotIndex = stableVerticalSlot(slots.entries, offset, activeSameListSlot ?? sourceSlotIndex);
          if (slotIndex < 0) continue;
          activeSameListSlot = slotIndex;
          if (slotIndex === sourceSlotIndex) return;
          const slot = slots.entries[slotIndex]!;
          if (inSlotCenter(offset, slot.top, slot.top + slot.dropHeaderHeight)) return { kind: 'folder', id: slot.id, pane: 'tree', position: 'into' };
          return { kind: 'bookmark', id: slot.id, index: slot.index, parentId, after: slotIndex > sourceSlotIndex };
        }
        activeSameListSlot = undefined;
        const slot = slots.entries[verticalSlotAt(slots.entries, offset)];
        if (slot && slot.id !== source.id) {
          return { kind: 'bookmark', id: slot.id, index: slot.index, parentId, after: offset >= (slot.top + slot.bottom) / 2 };
        }
      }
      activeSameListSlot = undefined;
    }

    const reorderFor = (drop?: DropTarget): BookmarkReorder | undefined =>
      (bookmark && drop?.kind === 'bookmark' && drop.parentId === bookmark.parentId ? { source: bookmark, target: drop } : undefined);
    const rememberRows = () => { if (originalSlots?.list.isConnected && sourceRow) capturePositions(originalSlots.list, sourceRow, axis); };

    function showTarget(next?: DropTarget) {
      if (sameBookmarkTarget(activeTarget, next)) return;
      if (reorderFor(activeTarget) || reorderFor(next)) rememberRows();
      if (folder && originalSlots) {
        const previous = activeTarget?.kind === 'folder' && activeTarget.position !== 'into';
        const reorder = next?.kind === 'folder' && next.position !== 'into' ? next : undefined;
        if (previous || reorder) {
          rememberRows();
          const { list, entries } = originalSlots;
          const order = reorder && previewBookmarkOrder(entries.map(e => e.id), folder.id, reorder.id, reorder.position === 'after');
          setFolderOrder(order ? { list, pane: folder.pane, order: new Map(order.map((id, i) => [id, i])) } : undefined);
        }
      }
      activeTarget = next;
      setTarget(next);
    }

    function cleanupDrag(keepOrder: boolean) {
      gesture.current = undefined;
      disposeListCache();
      if (dragging) setDocumentDragging(false);
      if (!keepOrder) showTarget(undefined);
      else setTarget(undefined);
      setDragged(undefined);
      setGhost(undefined);
      pointer.current = undefined;
    }

    const abortSession = startPointerDragSession({
      pointerId, startX, startY, capture: true, initialEvent: nativeEvent,
      abortOnSecondaryInterrupt: true, abortOnLifecycle: true, captureTarget: currentTarget, deferFirstFrame: true,
      onActivate: moveEvent => {
        if (folderRoots) {
          planner = createBookmarkFolderMovePlanner(folderRoots, source.id);
          if (!planner.canMove) return false;
        }
        if (link?.sortable || (folder && sourceList?.matches('.board-bookmark-sidebar-tree, .board-bookmark-overview, .bookmark-tree-children'))) {
          originalSlots = readBookmarkSlots(sourceList ?? null);
          sourceSlotIndex = originalSlots?.entries.findIndex(entry => entry.id === source.id) ?? -1;
        }
        const width = showLocalGhost ? currentTarget.getBoundingClientRect().width : 0;
        try { currentTarget.setPointerCapture?.(pointerId); } catch { /* window listeners handle release */ }
        dragging = true;
        setDocumentDragging(true);
        setDragged(source);
        pointer.current = { x: moveEvent.clientX, y: moveEvent.clientY, pointerId };
        if (showLocalGhost && bookmark) setGhost({ bookmark, width });
        return true;
      },
      onPointerMove: moveEvent => {
        pointer.current = { x: moveEvent.clientX, y: moveEvent.clientY, pointerId };
        if (showLocalGhost && ghostRef.current) {
          ghostRef.current.style.transform = `translate3d(${moveEvent.clientX}px, ${moveEvent.clientY}px, 0)`;
        }
      },
      onMoveFrame: moveEvent => { if (currentTarget.isConnected) showTarget(resolveTarget(moveEvent.clientX, moveEvent.clientY)); },
      onDrop: upEvent => {
        const drop = currentTarget.isConnected ? resolveTarget(upEvent.clientX, upEvent.clientY) : undefined;
        suppressNextClick();
        const reorder = reorderFor(drop);
        if (reorder) { showTarget(drop); setSettled(reorder); }
        cleanupDrag(Boolean(reorder));
        if (!drop) return;
        if (bookmark && link) {
          if (drop.kind === 'folder' && drop.id === bookmark.parentId) return;
          const destination = drop.kind === 'folder' ? { parentId: drop.id } : bookmarkDestination(bookmark, drop, drop.after);
          void commitMove(async signal => {
            await chrome.bookmarks.move(bookmark.id, destination);
            signal.throwIfAborted();
            await link.refreshTree();
          }, link.onError).finally(() => {
            if (reorder) { rememberRows(); if (mountedRef.current) setSettled(current => current === reorder ? undefined : current); }
          });
        } else if (planner && drop.kind === 'folder') {
          const move = planner.plan(drop.id, drop.position);
          if (move) setPendingFolderMove({ sourceId: source.id, targetId: drop.id, position: drop.position, sourceTitle: move.sourceTitle, targetTitle: move.targetTitle });
        }
      },
      onAbort: () => cleanupDrag(false),
    });

    gesture.current = {
      abort: abortSession,
      validate() {
        if (!currentTarget.isConnected) { abortSession(); return; }
        if (!originalSlots) return;
        const slots = readBookmarkSlots(originalSlots.list)?.entries;
        if (!slots || slots.length !== originalSlots.entries.length || originalSlots.entries.some((slot, i) =>
          slot.id !== slots[i]?.id || slot.index !== slots[i]?.index)) abortSession();
      },
    };
  }, [cancelGesture, capturePositions, mountedRef, showLocalGhost]);

  const confirmFolderMove = useCallback(async (onMoved: () => void, onError: () => void) => {
    const pending = pendingFolderMoveRef.current;
    if (!pending || writing.current) return;
    const moved = await commitMove(async signal => {
      const api = chrome.bookmarks;
      await moveBrowserBookmarkFolder({
        getTree: () => api.getTree(),
        move: (id, destination) => { signal.throwIfAborted(); return api.move(id, destination); },
      }, pending);
    }, onError);
    if (moved) onMoved();
    if (mountedRef.current) setPendingFolderMove(current => current === pending ? undefined : current);
  }, [mountedRef]);

  const start = useCallback((
    event: ReactPointerEvent<HTMLLIElement>, bookmark: Bookmark, onError: () => void,
    sortable: boolean, refreshTree: () => Promise<void> | undefined,
  ) => {
    startDrag(event, bookmark, { sortable, onError, refreshTree });
  }, [startDrag]);

  const startFolderDrag = useCallback((
    event: ReactPointerEvent<HTMLElement>, folderInfo: Pick<Folder, 'id' | 'title'> & { pane: FolderPane }, roots: Node[],
  ) => {
    startDrag(event, folderInfo, undefined, roots);
  }, [startDrag]);

  const actions = useMemo(() => ({
    pointer, validateGesture, cancelFolderMove, end, confirmFolderMove, start, startFolderDrag,
  }), [cancelFolderMove, confirmFolderMove, end, start, startFolderDrag, validateGesture]);

  const session = useMemo(() => ({
    dragged, moving, pendingFolderMove, ghost, ghostRef,
  }), [dragged, ghost, moving, pendingFolderMove]);

  const hover = useMemo(() => ({
    target, settled, folderOrder,
  }), [folderOrder, settled, target]);

  return { actions, session, hover };
}

type BookmarkDragController = ReturnType<typeof useBookmarkDrag>;
type BookmarkDragActions = BookmarkDragController['actions'];
type BookmarkDragSession = BookmarkDragController['session'];
type BookmarkDragHover = BookmarkDragController['hover'];

const BoardBookmarkDragActionsContext = createContext<BookmarkDragActions | undefined>(undefined);
const BoardBookmarkDragSessionContext = createContext<BookmarkDragSession | undefined>(undefined);
const BoardBookmarkDragHoverContext = createContext<BookmarkDragHover | undefined>(undefined);

function buildFolderDropProps(
  folder: Folder, pane: FolderPane, roots: Node[] | undefined,
  actions: BookmarkDragActions | undefined, dragged: DraggedBookmark | undefined, target: DropTarget | undefined,
  folderLocked = false, folderDragBlocked = false,
) {
  if (!folder.writable || !actions || folderLocked) return {};
  const { id, title } = folder;
  const drop = target?.kind === 'folder' && target.id === id && target.pane === pane ? target : undefined;
  const movable = Boolean(!folderDragBlocked && roots && folder.editable && !roots.some(root => root.id === id));
  return {
    'data-bookmark-drop': drop?.position === 'into' || undefined,
    'data-bookmark-drop-folder': id,
    'data-bookmark-drop-pane': pane,
    'data-bookmark-placeholder': (dragged?.id === id && 'pane' in dragged && dragged.pane === pane) || undefined,
    'data-bookmark-folder-draggable': movable || undefined,
    onPointerDown: movable ? (event: ReactPointerEvent<HTMLElement>) => actions.startFolderDrag(event, { id, title, pane }, roots!) : undefined,
  };
}

export const BoardBookmarkDragProvider = ({ children }: { children: ReactNode }) => {
  const { actions, session, hover } = useBookmarkDrag();
  return (
    <BoardBookmarkDragActionsContext.Provider value={actions}>
      <BoardBookmarkDragSessionContext.Provider value={session}>
        <BoardBookmarkDragHoverContext.Provider value={hover}>
          {children}
        </BoardBookmarkDragHoverContext.Provider>
      </BoardBookmarkDragSessionContext.Provider>
    </BoardBookmarkDragActionsContext.Provider>
  );
};

// Subscribes ONLY to stable actions + start/end session state (never hover target changes), so Board skips hover-frame re-renders.
export function useBoardBookmarkDrag() {
  const actions = useContext(BoardBookmarkDragActionsContext);
  const session = useContext(BoardBookmarkDragSessionContext);
  return useMemo(() => (actions && session ? {
    dragged: session.dragged,
    pointer: actions.pointer,
    end: actions.end,
    cancelFolderMove: actions.cancelFolderMove,
  } : undefined), [actions, session]);
}

function findFolderTrail(root: Folder | undefined, targetId: string | undefined): string[] {
  if (!root || !targetId) return [];
  const walk = (folder: Folder, trail: string[]): string[] | undefined => {
    const next = [...trail, folder.id];
    if (folder.id === targetId) return next;
    for (const child of folder.children) {
      const match = isFolder(child) ? walk(child, next) : undefined;
      if (match) return match;
    }
    return undefined;
  };
  for (const child of root.children) {
    const match = isFolder(child) ? walk(child, []) : undefined;
    if (match) return match;
  }
  return [];
}

export function BoardBookmarkSidebar({
  roots, selectedFolder, active = true, words, locale = 'en', privateFolderIds, privateTooltip,
  privacyLocked = false, onLockedFolderExpand,
  onSelectFolder, onCreateFolder, onFolderContextMenu, onFolderMenuKeyDown,
  barLabel, newFolderLabel, expandLabel, collapseLabel,
}: {
  roots?: Node[]; selectedFolder?: string; active?: boolean; words?: string[]; locale?: Language;
  privateFolderIds?: ReadonlySet<string>; privateTooltip?: string;
  privacyLocked?: boolean;
  onLockedFolderExpand?: (folderId: string, folderTitle: string, afterUnlock: () => void) => void;
  onSelectFolder: (id?: string) => void;
  onCreateFolder?: () => void;
  onFolderContextMenu?: (event: ReactMouseEvent<HTMLButtonElement>, folder: BookmarkMenuFolder) => void;
  onFolderMenuKeyDown?: (event: ReactKeyboardEvent<HTMLButtonElement>, folder: BookmarkMenuFolder) => void;
  barLabel: string; newFolderLabel?: string; expandLabel?: (name: string) => string; collapseLabel?: (name: string) => string;
}) {
  const dragActions = useContext(BoardBookmarkDragActionsContext);
  const dragSession = useContext(BoardBookmarkDragSessionContext);
  const dragHover = useContext(BoardBookmarkDragHoverContext);
  const searching = Boolean(words?.length);
  const effectiveRoots = useMemo(
    () => (roots && searching && privacyLocked && privateFolderIds?.size
      ? stripLockedPrivateBookmarkNodes(roots, privateFolderIds, true)
      : roots),
    [roots, searching, privacyLocked, privateFolderIds],
  );
  const bar = bookmarkBarNode(effectiveRoots ?? []);
  const searchKey = words?.join(' ') ?? '';
  const [tree] = useMemo(
    () => bar ? visibleFolders([bar], words ?? [], 'custom', locale, true, 'custom', searching) : [],
    [bar, words, locale, searching],
  );
  const selectedTrail = useMemo(() => findFolderTrail(tree, selectedFolder), [tree, selectedFolder]);
  const [manualPath, setManualPath] = useState<{ selected: string | undefined; path: string[] }>();
  const [searchExpanded, setSearchExpanded] = useState<{ key: string; map: Record<string, boolean> }>({ key: '', map: {} });
  const activePath = manualPath && manualPath.selected === selectedFolder ? manualPath.path : selectedTrail;
  const isExpanded = (folderId: string) => (searching
    ? (searchExpanded.key === searchKey && folderId in searchExpanded.map ? Boolean(searchExpanded.map[folderId]) : true)
    : activePath.includes(folderId));

  function toggleFolder(folderId: string) {
    if (searching) {
      const next = !isExpanded(folderId);
      setSearchExpanded(curr => ({ key: searchKey, map: { ...(curr.key === searchKey ? curr.map : {}), [folderId]: next } }));
      return;
    }
    const index = activePath.indexOf(folderId);
    setManualPath({ selected: selectedFolder, path: index >= 0 ? activePath.slice(0, index) : findFolderTrail(tree, folderId) });
  }

  function branch(folders: Folder[], parentPrivate = false) {
    const order = dragHover?.folderOrder?.pane === 'sidebar' ? dragHover.folderOrder.order : undefined;
    return (
      <ul className="board-bookmark-sidebar-tree">
        {folders.map(folder => {
          const subFolders = folder.children.filter(isFolder);
          const selfPrivate = Boolean(privateFolderIds?.has(folder.id));
          const inheritedPrivate = parentPrivate || selfPrivate;
          const folderLocked = privacyLocked && inheritedPrivate;
          const folderDragBlocked = folderLocked
            || Boolean(privacyLocked && hasPrivateBookmarkDescendant(roots, folder.id, privateFolderIds));
          const expanded = !folderLocked && subFolders.length > 0 && isExpanded(folder.id);
          const contextMenu = folder.editable && onFolderContextMenu;
          const keyboardMenu = folder.editable && onFolderMenuKeyDown;
          const entry: BookmarkMenuFolder = selfPrivate
            ? { id: folder.id, title: folder.title, isPrivate: true }
            : { id: folder.id, title: folder.title };
          const toggleText = expanded ? collapseLabel?.(folder.title) ?? `Collapse ${folder.title}` : expandLabel?.(folder.title) ?? `Expand ${folder.title}`;
          const buttonTitle = inheritedPrivate && privateTooltip ? `${folder.title} · ${privateTooltip}` : folder.title;
          return (
            <li key={folder.id} data-bookmark-folder-row={folder.id} data-bookmark-index={folder.index}
              style={order?.has(folder.id) ? { order: order.get(folder.id) } : undefined}>
              <div className="board-bookmark-tree-row">
                {subFolders.length > 0 ? (
                  <button type="button" className="board-bookmark-tree-toggle" aria-expanded={expanded}
                    aria-label={toggleText} title={toggleText} data-bookmark-toggle-id={folder.id}
                    onClick={event => {
                      event.stopPropagation();
                      if (folderLocked && onLockedFolderExpand) {
                        onLockedFolderExpand(folder.id, folder.title, () => toggleFolder(folder.id));
                        return;
                      }
                      toggleFolder(folder.id);
                    }}>
                    <PopupIcon name="expand_more" />
                  </button>
                ) : <span className="board-bookmark-tree-spacer" aria-hidden="true" />}
                <button type="button" className="board-nav-item" data-bookmark-folder-id={folder.id}
                  data-private-folder={inheritedPrivate || undefined} title={buttonTitle}
                  aria-current={active && selectedFolder === folder.id ? 'page' : undefined}
                  aria-haspopup={contextMenu || keyboardMenu ? 'menu' : undefined}
                  onClick={() => {
                    if (!searching && !folderLocked) setManualPath({ selected: folder.id, path: findFolderTrail(tree, folder.id) });
                    onSelectFolder(folder.id);
                  }}
                  onContextMenu={contextMenu ? event => contextMenu(event, entry) : undefined}
                  onKeyDown={keyboardMenu ? event => keyboardMenu(event, entry) : undefined}
                  {...buildFolderDropProps(folder, 'sidebar', roots, dragActions, dragSession?.dragged, dragHover?.target, folderLocked, folderDragBlocked)}>
                  <PopupIcon name="folder" /><span>{folder.title}</span>
                  <span className="board-nav-trailing">
                    {inheritedPrivate && <LockIcon className="board-private-lock-icon" />}
                    <span className="board-nav-count">{folder.count}</span>
                  </span>
                </button>
              </div>
              {expanded && branch(subFolders, inheritedPrivate)}
            </li>
          );
        })}
      </ul>
    );
  }

  const rootSubFolders = tree?.children.filter(isFolder) ?? [];
  const rootMenuEntry: BookmarkMenuFolder | undefined = tree?.writable
    ? { id: tree.id, title: tree.title || barLabel, canEdit: false }
    : undefined;
  const rootContextMenu = rootMenuEntry && onFolderContextMenu;
  const rootKeyboardMenu = rootMenuEntry && onFolderMenuKeyDown;
  return <>
    <div className="board-bookmark-root-row">
      <button type="button" className="board-nav-item" aria-current={active && !selectedFolder ? 'page' : undefined}
        data-bookmark-folder-id={tree?.id}
        aria-haspopup={rootContextMenu || rootKeyboardMenu ? 'menu' : undefined}
        onClick={() => { setManualPath({ selected: undefined, path: [] }); onSelectFolder(); }}
        onContextMenu={rootContextMenu ? event => rootContextMenu(event, rootMenuEntry) : undefined}
        onKeyDown={rootKeyboardMenu ? event => rootKeyboardMenu(event, rootMenuEntry) : undefined}
        {...(tree ? buildFolderDropProps(tree, 'sidebar', undefined, dragActions, dragSession?.dragged, dragHover?.target) : {})}>
        <PopupIcon name="folder_open" /><span>{barLabel}</span>
        {searching && tree && <span className="board-nav-count">{tree.count}</span>}
      </button>
      {tree?.writable && onCreateFolder && (
        <button type="button" className="board-bookmark-root-add" data-testid="sidebar-new-bookmark-folder"
          aria-label={newFolderLabel ?? 'New folder'} title={newFolderLabel ?? 'New folder'} onClick={onCreateFolder}>
          <span aria-hidden="true">+</span>
        </button>
      )}
    </div>
    {rootSubFolders.length > 0 && branch(rootSubFolders)}
  </>;
}

type TreeProps = {
  locale: Language; messages: PopupMessages; saved: Map<string, Item>; currentKey: string | null | undefined;
  currentAncestorIds?: ReadonlySet<string>;
  privateFolderIds?: ReadonlySet<string>;
  privacyLocked?: boolean;
  onRequestUnlockFolder?: (folderId: string, folderTitle: string, afterUnlock: () => void) => void;
  locateSignal?: number; onOpen: (url: string) => void; onAddBookmarkToBoard?: (bookmark: BrowserBookmarkItem) => void;
  onEditBookmark?: (bookmark: BrowserBookmarkItem) => void; onDeleteBookmark?: (bookmark: BrowserBookmarkItem) => void;
  onError: () => void; searching: boolean; refreshTree: () => Promise<void> | undefined;
  dragActions?: BookmarkDragActions; dragSession?: BookmarkDragSession; dragHover?: BookmarkDragHover;
  folderDragRoots?: Node[]; boardTree?: boolean; sortable?: boolean;
};

function BookmarkBranch({ folder, depth, order, parentPrivate = false, ...props }: TreeProps & { folder: Folder; depth: number; order?: number; parentPrivate?: boolean }) {
  const [expanded, setExpanded] = useState<boolean>();
  const inheritedPrivate = parentPrivate || Boolean(props.privateFolderIds?.has(folder.id));
  const folderLocked = Boolean(props.privacyLocked && inheritedPrivate);
  const containsCurrent = !folderLocked && (props.currentAncestorIds
    ? props.currentAncestorIds.has(folder.id)
    : folderContainsCurrent(folder, props.currentKey));
  const open = folderLocked ? false : (expanded ?? (props.searching || (!props.boardTree && containsCurrent)));
  const { dragActions, dragSession, dragHover, folderDragRoots, locateSignal } = props;
  const folderDragBlocked = folderLocked
    || Boolean(props.privacyLocked && hasPrivateBookmarkDescendant(folderDragRoots, folder.id, props.privateFolderIds));
  const drop = buildFolderDropProps(folder, 'tree', folderDragRoots, dragActions, dragSession?.dragged, dragHover?.target, folderLocked, folderDragBlocked);
  const rows = useRef<HTMLUListElement>(null);
  const folderOrder = dragHover?.folderOrder?.list === rows.current ? dragHover?.folderOrder?.order : undefined;
  const target = dragHover?.settled?.target ?? dragHover?.target;
  const dragged = dragHover?.settled?.source ?? (dragSession?.dragged && 'url' in dragSession.dragged ? dragSession.dragged : undefined);
  const isDragging = Boolean(dragSession?.dragged);
  const previewOrder = useMemo(() => {
    if (dragged?.parentId !== folder.id || target?.kind !== 'bookmark' || target.parentId !== folder.id) return;
    return new Map(previewBookmarkOrder(folder.children.map(c => c.id), dragged.id, target.id, target.after).map((id, i) => [id, i]));
  }, [dragged, target, folder.id, folder.children]);

  useEffect(() => { if (locateSignal) setExpanded(undefined); }, [locateSignal]);
  useEffect(() => { if (folderLocked) setExpanded(false); }, [folderLocked]);
  const activeOrder = folderOrder ?? previewOrder;
  const isVisible = !folderLocked && (depth === 0 || open);
  const mountedCount = useProgressiveCount(
    folder.children.length, BOOKMARK_INITIAL_BATCH_SIZE, `${folder.id}|${props.searching}|${folder.children.length}`,
    { enabled: isVisible && !isDragging, step: BOOKMARK_BATCH_STEP },
  );
  const currentChildIndex = useMemo(() => {
    if (!isVisible || !props.currentKey || folder.children.length <= mountedCount) return -1;
    return folder.children.findIndex(child => (isLink(child)
      ? canonicalKey(child.url) === props.currentKey
      : Boolean(props.currentAncestorIds?.has(child.id))));
  }, [folder.children, isVisible, mountedCount, props.currentAncestorIds, props.currentKey]);
  const effectiveCount = currentChildIndex >= 0 ? Math.max(mountedCount, currentChildIndex + 1) : mountedCount;
  const visibleChildren = folder.children.length > effectiveCount ? folder.children.slice(0, effectiveCount) : folder.children;

  const activeDraggedLink = dragSession?.dragged && 'url' in dragSession.dragged ? dragSession.dragged : undefined;
  const targetBookmark = dragHover?.target?.kind === 'bookmark' ? dragHover.target : undefined;
  const canDragLinks = Boolean(dragActions) && !dragSession?.moving;

  return (
    <li className="bookmark-tree-folder" style={order === undefined ? undefined : { order }}
      data-bookmark-folder-row={folder.id} data-bookmark-index={folder.index}>
      {depth === 0 ? (
        <div className="bookmark-tree-root" data-active={containsCurrent || undefined} data-bookmark-folder-id={folder.id}
          data-private-folder={inheritedPrivate || undefined} {...drop}>
          <PopupIcon name="folder_open" />{folder.title}
        </div>
      ) : (
        <button className="bookmark-tree-toggle" type="button" aria-expanded={open} data-active={containsCurrent || undefined}
          data-bookmark-folder-id={folder.id} data-private-folder={inheritedPrivate || undefined}
          onClick={() => {
            if (folderLocked && props.onRequestUnlockFolder) {
              props.onRequestUnlockFolder(folder.id, folder.title, () => setExpanded(true));
              return;
            }
            setExpanded(!open);
          }} {...drop}>
          <PopupIcon name="expand_more" className="bookmark-folder-chevron" /><PopupIcon name="folder" />
          <span className="bookmark-folder-name">{folder.title}</span>
          {inheritedPrivate && <LockIcon className="board-private-lock-icon" />}
          <span className="bookmark-folder-count">{folder.count}</span>
        </button>
      )}
      {isVisible && (
        <ul ref={rows} className="bookmark-tree-children" data-bookmark-list-parent={props.sortable && folder.writable ? folder.id : undefined}>
          {visibleChildren.map(child => {
            if (!isLink(child)) {
              return <BookmarkBranch key={child.id} folder={child} depth={depth + 1} order={activeOrder?.get(child.id)} parentPrivate={inheritedPrivate} {...props} />;
            }
            const key = canonicalKey(child.url);
            const isCurrent = Boolean(key && key === props.currentKey);
            const savedItem = key ? props.saved.get(key) : undefined;
            const isPlaceholder = activeDraggedLink?.id === child.id;
            const isDestination = Boolean(targetBookmark?.id === child.id && activeDraggedLink?.parentId !== child.parentId);
            return (
              <BookmarkEntry
                key={child.id} bookmark={child} order={activeOrder?.get(child.id)} locale={props.locale} messages={props.messages}
                savedItem={savedItem} isCurrent={isCurrent} locateSignal={isCurrent ? locateSignal : 0}
                isPlaceholder={isPlaceholder} isDestination={isDestination} canDrag={child.writable && canDragLinks}
                sortable={Boolean(props.sortable)} onStartDrag={dragActions?.start} onError={props.onError}
                refreshTree={props.refreshTree} onOpen={props.onOpen} onAddBookmarkToBoard={props.onAddBookmarkToBoard}
                onEditBookmark={props.onEditBookmark} onDeleteBookmark={props.onDeleteBookmark}
              />
            );
          })}
          {!folder.children.length && <li className="bookmark-empty-folder">{props.messages.emptyFolder}</li>}
        </ul>
      )}
    </li>
  );
}

export function browserFavicon(url: string) {
  const icon = new URL('/_favicon/', chrome.runtime.getURL(''));
  icon.searchParams.set('pageUrl', url);
  icon.searchParams.set('size', '64');
  return icon.href;
}

interface BookmarkEntryProps {
  bookmark: Bookmark; order?: number; locale: Language; messages: PopupMessages;
  savedItem?: Item; isCurrent: boolean; locateSignal?: number;
  isPlaceholder: boolean; isDestination: boolean; canDrag: boolean; sortable: boolean;
  onStartDrag?: BookmarkDragActions['start']; onError: () => void; refreshTree: () => Promise<void> | undefined;
  onOpen: (url: string) => void; onAddBookmarkToBoard?: (bookmark: BrowserBookmarkItem) => void;
  onEditBookmark?: (bookmark: BrowserBookmarkItem) => void; onDeleteBookmark?: (bookmark: BrowserBookmarkItem) => void;
}

const BookmarkEntry = memo(function BookmarkEntry({
  bookmark, order, locale, messages, savedItem, isCurrent, locateSignal,
  isPlaceholder, isDestination, canDrag, sortable, onStartDrag, onError, refreshTree,
  onOpen, onAddBookmarkToBoard, onEditBookmark, onDeleteBookmark,
}: BookmarkEntryProps) {
  const ref = useRef<HTMLButtonElement>(null);
  const date = useMemo(() => (bookmark.added ? savedDate(locale, bookmark.added) : undefined), [locale, bookmark.added]);
  const label = useMemo(() => sourceLabel(bookmark.url), [bookmark.url]);
  const savedToBoard = Boolean(savedItem);
  const showActions = Boolean(onAddBookmarkToBoard) || (bookmark.writable && Boolean(onEditBookmark || onDeleteBookmark));
  const boardLabel = savedToBoard ? messages.bookmarkInBoard : messages.addBookmarkToBoard;

  useEffect(() => { if (isCurrent) ref.current?.scrollIntoView?.({ block: 'nearest' }); }, [isCurrent]);
  useEffect(() => {
    if (!isCurrent || !locateSignal) return;
    return scheduleFrame(() => { ref.current?.scrollIntoView?.({ block: 'center', behavior: 'smooth' }); });
  }, [isCurrent, locateSignal]);

  return (
    <li className="bookmark-tree-item" style={order === undefined ? undefined : { order }}
      data-bookmark-placeholder={isPlaceholder || undefined}
      data-bookmark-destination={isDestination || undefined}
      data-draggable={canDrag || undefined}
      data-bookmark-id={bookmark.id} data-bookmark-parent-id={bookmark.parentId} data-bookmark-index={bookmark.index}
      onPointerDown={canDrag && onStartDrag ? event => onStartDrag(event, bookmark, onError, sortable, refreshTree) : undefined}>
      <article className="bookmark-tree-card liquid-glass-card" data-current={isCurrent || undefined}
        data-has-actions={showActions || undefined} data-has-board-action={Boolean(onAddBookmarkToBoard) || undefined}>
        <button ref={ref} className="bookmark-card-open" type="button" aria-label={bookmark.title}
          aria-current={isCurrent ? 'page' : undefined} title={bookmark.title} onClick={() => onOpen(bookmark.url)} />
        <Cover key={`${savedItem?.faviconUrl}|${bookmark.url}`} url={bookmark.url} coverEdited
          faviconUrl={savedItem?.faviconUrl || browserFavicon(bookmark.url)} variant="card" />
        <span className="bookmark-card-content">
          <strong>{bookmark.title}</strong>
          <span className="bookmark-card-meta">
            <span title={bookmark.domain}>{label}</span>
            <span className="pin-date-actions bookmark-date-actions">
              {date && <time dateTime={date.iso} title={date.full}>{date.short}</time>}
              {showActions && (
                <span className="pin-actions bookmark-actions">
                  {onAddBookmarkToBoard && (
                    <button type="button" className="pin-action pin-action-board" data-saved={savedToBoard || undefined}
                      disabled={savedToBoard} aria-label={boardLabel} title={boardLabel} onClick={() => onAddBookmarkToBoard(bookmark)}>
                      {savedToBoard ? <PopupIcon name="check" /> : <AddToBoardIcon />}
                    </button>
                  )}
                  {bookmark.writable && onEditBookmark && (
                    <button type="button" className="pin-action" aria-label={messages.edit} title={messages.edit}
                      onClick={() => onEditBookmark(bookmark)}><PopupIcon name="edit" /></button>
                  )}
                  {bookmark.writable && onDeleteBookmark && (
                    <button type="button" className="pin-action pin-action-delete" aria-label={messages.remove}
                      title={messages.remove} onClick={() => onDeleteBookmark(bookmark)}><PopupIcon name="delete" /></button>
                  )}
                </span>
              )}
            </span>
          </span>
        </span>
      </article>
    </li>
  );
});

export function BrowserBookmarks({
  words, sort, bookmarkSort = 'custom', onClear, onCurrentBookmarkChange, folderId,
  onRootsChange, onStateChange, onVisibleCountChange, privateFolderIds, privacyLocked = false,
  onRequestUnlockFolder, board, ...props
}: Omit<TreeProps, 'searching' | 'dragActions' | 'dragSession' | 'dragHover' | 'currentAncestorIds' | 'boardTree' | 'sortable' | 'locateSignal' | 'folderDragRoots' | 'refreshTree' | 'privateFolderIds' | 'privacyLocked' | 'onRequestUnlockFolder'> & {
  words: string[]; sort: Sort; bookmarkSort?: BookmarkSort; onClear: () => void;
  onCurrentBookmarkChange: (bookmark: { key: string; id: string; parentId?: string; locked?: boolean } | undefined) => void;
  folderId?: string; onRootsChange?: (roots: Node[] | undefined) => void;
  onStateChange?: (kind: BookmarkState['kind']) => void; onVisibleCountChange?: (count: number | undefined) => void;
  privateFolderIds?: ReadonlySet<string>;
  privacyLocked?: boolean;
  onRequestUnlockFolder?: (folderId: string, folderTitle: string, afterUnlock: () => void) => void;
  board?: {
    onSelectFolder: (id: string) => void;
    onFolderMoved?: () => void;
    privateFolderIds?: ReadonlySet<string>;
    privateTooltip?: string;
  };
}) {
  const { state, requesting, request, refreshTree, retry } = useBrowserBookmarks();
  const { messages: t, locale } = props;
  const roots = state.kind === 'ready' ? state.roots : undefined;
  const fullScreen = Boolean(board);
  const effectivePrivateFolderIds = privateFolderIds ?? board?.privateFolderIds;
  const searchSafeRoots = useMemo(
    () => (roots && privacyLocked && effectivePrivateFolderIds?.size
      ? stripLockedPrivateBookmarkNodes(roots, effectivePrivateFolderIds, true)
      : roots),
    [roots, privacyLocked, effectivePrivateFolderIds],
  );
  const view = useMemo(() => {
    if (!roots) return undefined;
    if (words.length > 0) {
      const scoped = searchSafeRoots ?? [];
      return fullScreen
        ? boardBookmarkView(scoped, folderId, words, 'custom', locale, bookmarkSort)
        : { kind: 'tree' as const, folders: visibleFolders(scoped, words, sort, locale) };
    }
    if (fullScreen && privacyLocked && folderId && isBookmarkFolderPrivate(roots, folderId, effectivePrivateFolderIds)) {
      return { kind: 'tree' as const, folders: [] };
    }
    return fullScreen
      ? boardBookmarkView(roots, folderId, words, 'custom', locale, bookmarkSort)
      : { kind: 'tree' as const, folders: visibleFolders(roots, words, sort, locale) };
  }, [roots, searchSafeRoots, fullScreen, folderId, words, sort, locale, bookmarkSort, privacyLocked, effectivePrivateFolderIds]);
  const folders = view?.folders;
  const currentBookmark = roots && findCurrentBookmark(roots, props.currentKey);
  const currentBookmarkLocked = Boolean(
    privacyLocked && currentBookmark && isBookmarkFolderPrivate(roots, currentBookmark.parentId, effectivePrivateFolderIds),
  );
  const currentAncestorIds = useMemo(
    () => buildCurrentAncestorFolderIds(privacyLocked ? searchSafeRoots : roots, props.currentKey),
    [privacyLocked, searchSafeRoots, roots, props.currentKey],
  );

  useEffect(() => onStateChange?.(state.kind), [state.kind, onStateChange]);
  useEffect(() => onRootsChange?.(roots), [roots, onRootsChange]);
  useEffect(() => onVisibleCountChange?.(folders?.reduce((sum, f) => sum + f.count, 0)), [folders, onVisibleCountChange]);
  useEffect(() => {
    onCurrentBookmarkChange(currentBookmark && props.currentKey
      ? {
        key: props.currentKey,
        id: currentBookmark.id,
        parentId: currentBookmark.parentId,
        ...(currentBookmarkLocked ? { locked: true } : {}),
      }
      : undefined);
  }, [currentBookmark?.id, currentBookmark?.parentId, currentBookmarkLocked, props.currentKey, onCurrentBookmarkChange]);

  const boardDragActions = useContext(BoardBookmarkDragActionsContext);
  const boardDragSession = useContext(BoardBookmarkDragSessionContext);
  const boardDragHover = useContext(BoardBookmarkDragHoverContext);
  const localDrag = useBookmarkDrag(true);
  const [locateSignal, setLocateSignal] = useState(0);
  const [locateTooltipHidden, setLocateTooltipHidden] = useState(false);
  const sortable = (fullScreen ? bookmarkSort === 'custom' : sort === 'custom') && !words.length;
  const activeActions = fullScreen ? boardDragActions : localDrag.actions;
  const activeSession = fullScreen ? boardDragSession : localDrag.session;
  const activeHover = fullScreen ? boardDragHover : localDrag.hover;
  const dragActions = roots ? activeActions : undefined;
  const dragSession = roots ? activeSession : undefined;
  const dragHover = roots ? activeHover : undefined;
  const endDrag = activeActions?.end;
  const validateGesture = activeActions?.validateGesture;
  const searchKey = JSON.stringify(words);

  useLayoutEffect(() => endDrag, [endDrag, folderId, searchKey, sortable, sort, bookmarkSort, props.currentKey, state.kind, view?.kind]);
  useLayoutEffect(() => { validateGesture?.(); }, [validateGesture, roots]);

  const pendingFolderMove = boardDragSession?.pendingFolderMove;
  const overviewOrder = dragHover?.folderOrder?.pane === 'tree' ? dragHover.folderOrder.order : undefined;
  const locateText = currentBookmark && !currentBookmarkLocked ? t.locateBookmark : t.locateBookmarkUnavailable;

  function locateCurrentBookmark(event: ReactMouseEvent<HTMLButtonElement>) {
    setLocateTooltipHidden(true);
    event.currentTarget.blur();
    if (!currentBookmark || currentBookmarkLocked) return;
    if (words.length) onClear();
    setLocateSignal(count => count + 1);
  }

  return (
    <div className="bookmark-view-shell">
      <div className="pin-list" aria-label={t.bookmarks}>
        {state.kind === 'loading' && <p className="popup-empty liquid-glass-card" role="status">{t.bookmarksLoading}</p>}
        {(state.kind === 'permission' || state.kind === 'error' || folders?.length === 0) && (
          <div className="popup-empty liquid-glass-card">
            {state.kind === 'permission' && <><PopupIcon name="folder_open" /><strong>{t.bookmarksPermission}</strong><button type="button" className="popup-classify" disabled={requesting} onClick={() => void request()}>{t.allowBookmarks}</button></>}
            {state.kind === 'error' && <><p role="status">{t.bookmarksFailed}</p><button type="button" className="popup-classify" onClick={retry}>{t.retry}</button></>}
            {state.kind === 'ready' && folders?.length === 0 && <><PopupIcon name="inbox" /><strong>{words.length ? t.noResults : t.noBookmarks}</strong>{words.length > 0 && <button type="button" className="popup-classify" onClick={onClear}>{t.clearSearch}</button>}</>}
          </div>
        )}
        {board && view?.kind === 'overview' && view.folders.length > 0 && (
          <ul className="board-bookmark-overview">
            {view.folders.map(folder => {
              const isPrivate = Boolean(board.privateFolderIds?.has(folder.id));
              const folderLocked = Boolean(privacyLocked && isPrivate);
              const folderDragBlocked = folderLocked
                || Boolean(privacyLocked && hasPrivateBookmarkDescendant(roots, folder.id, effectivePrivateFolderIds));
              return (
                <li key={folder.id} data-bookmark-folder-row={folder.id} data-bookmark-index={folder.index}
                  style={overviewOrder?.has(folder.id) ? { order: overviewOrder.get(folder.id) } : undefined}>
                  <button type="button" className="board-bookmark-folder liquid-glass-card"
                    data-bookmark-folder-id={folder.id} data-private-folder={isPrivate || undefined}
                    title={isPrivate && board.privateTooltip ? `${folder.title} · ${board.privateTooltip}` : folder.title}
                    onClick={() => board.onSelectFolder(folder.id)}
                    {...buildFolderDropProps(folder, 'tree', roots, dragActions, dragSession?.dragged, dragHover?.target, folderLocked, folderDragBlocked)}>
                    <PopupIcon name="folder" /><span className="bookmark-folder-name">{folder.title}</span>
                    <span className="board-nav-trailing">
                      {isPrivate && <LockIcon className="board-private-lock-icon" />}
                      <span className="bookmark-folder-count">{folder.count}</span>
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        {view?.kind === 'tree' && view.folders.length > 0 && (
          <ul className="bookmark-tree" data-board-bookmark-tree={fullScreen || undefined}
            data-bookmark-dragging={Boolean(dragSession?.dragged) || undefined}>
            {view.folders.map(folder => (
              <BookmarkBranch key={`${folder.id}:${Boolean(words.length)}:${props.currentKey ?? ''}`}
                folder={folder} depth={0} searching={Boolean(words.length)}
                currentAncestorIds={currentAncestorIds}
                privateFolderIds={effectivePrivateFolderIds}
                privacyLocked={privacyLocked}
                onRequestUnlockFolder={onRequestUnlockFolder}
                dragActions={dragActions} dragSession={dragSession} dragHover={dragHover}
                boardTree={fullScreen} sortable={sortable} folderDragRoots={board ? roots : undefined}
                locateSignal={locateSignal} refreshTree={refreshTree} {...props} />
            ))}
          </ul>
        )}
      </div>

      {!fullScreen && state.kind === 'ready' && (
        <div className="bookmark-locate-bar">
          <div className="bookmark-locate-wrap" data-tooltip-hidden={locateTooltipHidden || undefined} onMouseLeave={() => setLocateTooltipHidden(false)}>
            <button type="button" className="bookmark-locate-button liquid-glass-card" aria-label={locateText}
              disabled={!currentBookmark || currentBookmarkLocked} onBlur={() => setLocateTooltipHidden(false)} onClick={locateCurrentBookmark}>
              <LocateIcon />
            </button>
            <span className="bookmark-locate-tooltip" role="tooltip">{locateText}</span>
          </div>
        </div>
      )}

      {!fullScreen && localDrag.session.ghost && (
        <div ref={localDrag.session.ghostRef} className="bookmark-drag-ghost liquid-glass-panel"
          style={{ width: `${Math.min(localDrag.session.ghost.width || 280, 320)}px` }} aria-hidden="true">
          <Cover url={localDrag.session.ghost.bookmark.url} coverEdited faviconUrl={browserFavicon(localDrag.session.ghost.bookmark.url)} variant="card" />
          <span className="bookmark-drag-ghost-text">
            <span className="bookmark-drag-ghost-title">{localDrag.session.ghost.bookmark.title}</span>
            <span className="bookmark-drag-warning">{t.bookmarkDragWarning}</span>
          </span>
        </div>
      )}

      {board && boardDragActions && boardDragSession && pendingFolderMove && (
        <PopupDialog id="board-bookmark-move-dialog" title={t.bookmarkFolderMoveTitle}
          closeLabel={t.close} busy={boardDragSession.moving} onClose={boardDragActions.cancelFolderMove}>
          <div className="popup-dialog-field">
            <p className="popup-delete-description">{{
              into: t.bookmarkFolderMoveInto, before: t.bookmarkFolderMoveBefore, after: t.bookmarkFolderMoveAfter,
            }[pendingFolderMove.position](pendingFolderMove.sourceTitle, pendingFolderMove.targetTitle)}</p>
            <p className="bookmark-move-warning">{t.bookmarkFolderMoveWarning}</p>
          </div>
          <DialogFooter cancelLabel={t.cancel} submitLabel={t.bookmarkFolderMoveConfirm}
            busy={boardDragSession.moving} onCancel={boardDragActions.cancelFolderMove}
            onConfirm={() => void boardDragActions.confirmFolderMove(() => board.onFolderMoved?.(), props.onError)} />
        </PopupDialog>
      )}
    </div>
  );
}
