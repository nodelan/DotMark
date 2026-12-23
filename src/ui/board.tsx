import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import {
  clearCachedBoardLens, collectFolderScopeForAi, collectLooseRootBookmarksAndFolders, computeBoardLensFingerprint,
  computeBookmarkLensFingerprint, getAiBookmarkLensConsent, getCachedBoardLens, getCachedBookmarkLens,
  saveCachedBoardLens, saveCachedBookmarkLens, setAiBookmarkLensConsent,
  type AiBoardLensItemInput, type AiBoardLensPlan, type AiBoardLensProjectInput, type AiBoardLensVirtualFolder,
  type AiBookmarkLensFolderInput, type AiBookmarkLensItemInput, type AiBookmarkLensPlan,
} from '../core/ai';
import { restoreTrashedBookmark } from '../core/bookmark-trash';
import { db } from '../core/db/database';
import {
  archiveSavedPages, createProject, listProjects, moveProjectOrder, moveSavedPages,
  moveSavedPagesOrder, moveSavedPagesToGroup, renameBoardGroup, restoreSavedPage, setBoardGroupCollapsed,
  setSavedPageReadState, setSavedPagesDashboard, shiftBoardGroupOrder, sortSavedPages, trashProject,
} from '../core/db/library';
import type { BoardGroup, Item, Note, Project, Sort } from '../core/db/types';
import { canonicalKey } from '../core/lateron/url';
import { matchesItemWords, tokenizeQuery } from '../core/search';
import { BoardAiBookmarkView } from './ai-bookmark-lens-view';
import { BoardAiPerspectiveBar, type BoardAiLensError } from './board-ai-lens';
import { boardAiLensMessages } from './board-ai-lens-messages';
import {
  BookmarkFolderAiModal, undoBookmarkFolderOrganization, type BookmarkFolderAiUndoSnapshot,
} from './bookmark-folder-ai-modal';
import type { BoardSection } from './board-card';
import { BoardDialogs, BoardDragGhost, useBoardDirectoryMenu, useBoardDragGhost } from './board-dialogs';
import { DASHBOARD_DROP, useBoardCardDrag, useProjectOrderDrag } from './board-drag';
import {
  BoardBookmarkTrashList, BoardGrid, filterTrashedBookmarks, saveBookmarkToBoard, useTrashedBookmarks,
} from './board-grid';
import { boardMessages } from './board-messages';
import { BoardSidebar, useBoardSidePanel } from './board-sidebar';
import { BoardContextBar, BoardTopbar, computeBoardHeading } from './board-toolbar';
import {
  computeActiveItemCounts, partitionBoardItems, reconcileNotesMap,
  type BoardConfirmation, type BoardFeedback, type BoardMenu, type BoardReadFilter,
  type BoardRestoreTarget, type BoardView,
} from './board-types';
import {
  bookmarkBarNode, bookmarkFolderLabel, BrowserBookmarks, useBoardBookmarkDrag,
  type BookmarkSort, type BrowserBookmarkItem,
} from './browser-bookmarks';
import {
  matchesBoardCategory, useAutoDismiss, useBusyTask, useLibraryMeta, useLiveSubscription, useMountedRef,
  useSettingsDocumentSync, type BoardCategory,
} from './library-hooks';
import { browserLanguage, messages } from './messages';
import { DialogFooter, PopupDialog } from './popup-panels';
import { isMacPlatform, PopupIcon } from './popup-parts';

export { BOARD_BATCH_STEP, BOARD_INITIAL_BATCH_SIZE } from './board-grid';
export { computeActiveItemCounts, getBoardItemHaystack, reconcileNotesMap } from './board-types';

const EMPTY_PROJECTS: Project[] = [];
const EMPTY_GROUPS: BoardGroup[] = [];
const AI_PERSPECTIVE_SCOPE_KEY = 'ai-perspective';
const AI_BOOKMARK_PERSPECTIVE_SCOPE_KEY = 'ai-bookmarks-perspective';
const ignoreCurrentBookmark = () => {};

type BoardLensReply =
  | { ok: true; data: { plan: AiBoardLensPlan; fromCache: boolean } }
  | { ok: false; error: string; detail?: string };

type BookmarkLensReply =
  | { ok: true; data: { plan: AiBookmarkLensPlan; fromCache: boolean } }
  | { ok: false; error: string; detail?: string };

interface AiBoardAdoptUndo {
  kind: 'board';
  snapshots: Array<{ itemId: string; previousProjectId: string | null; previousGroupId: string | null }>;
  createdProjectIds: string[];
}

type AiLensAdoptUndo =
  | AiBoardAdoptUndo
  | {
    kind: 'bookmark-folder';
    snapshot: BookmarkFolderAiUndoSnapshot;
  };

async function fetchBrowserBookmarkRoots(): Promise<chrome.bookmarks.BookmarkTreeNode[] | undefined> {
  if (typeof chrome.bookmarks?.getTree !== 'function') return undefined;
  if (typeof chrome.permissions?.contains === 'function') {
    const allowed = await chrome.permissions.contains({ permissions: ['bookmarks'] }).catch(() => false);
    if (!allowed) return undefined;
  }
  try {
    const tree = await chrome.bookmarks.getTree();
    return tree.flatMap(root => root.children ?? []);
  } catch {
    return undefined;
  }
}

function findBookmarkFolderNode(
  roots: readonly chrome.bookmarks.BookmarkTreeNode[] | undefined,
  folderId: string | undefined,
): chrome.bookmarks.BookmarkTreeNode | undefined {
  if (!roots?.length || !folderId) return undefined;
  const walk = (nodes: readonly chrome.bookmarks.BookmarkTreeNode[]): chrome.bookmarks.BookmarkTreeNode | undefined => {
    for (const node of nodes) {
      if (node.id === folderId && node.url === undefined) return node;
      if (node.children?.length) {
        const match = walk(node.children);
        if (match) return match;
      }
    }
    return undefined;
  };
  return walk(roots);
}

async function requestBookmarkLens(message: {
  type: 'DOTMARK_AI_BOOKMARK_LENS';
  scopeKey: string;
  items: AiBookmarkLensItemInput[];
  folders: AiBookmarkLensFolderInput[];
  force?: boolean;
}): Promise<BookmarkLensReply> {
  if (typeof chrome.runtime?.sendMessage !== 'function') {
    return { ok: false, error: 'AI_UNAVAILABLE' };
  }
  const raw = await chrome.runtime.sendMessage(message);
  if (raw && typeof raw === 'object' && 'ok' in raw) {
    const record = raw as Record<string, unknown>;
    if (record.ok === true && record.data && typeof record.data === 'object') {
      const data = record.data as { plan?: AiBookmarkLensPlan; fromCache?: boolean };
      if (data.plan) return { ok: true, data: { plan: data.plan, fromCache: Boolean(data.fromCache) } };
    }
    if (record.ok === false) {
      return {
        ok: false,
        error: typeof record.error === 'string' && record.error ? record.error : 'AI_NETWORK_ERROR',
        detail: typeof record.detail === 'string' ? record.detail : undefined,
      };
    }
  }
  return { ok: false, error: 'AI_INVALID_RESPONSE' };
}

interface AiLensToastState {
  text: string;
  error?: boolean;
  undo?: AiLensAdoptUndo;
}

function normalizeAdoptedTitle(raw: string, fallback: string): string {
  const truncated = Array.from(raw.trim()).slice(0, 28).join('').trim();
  return truncated || fallback;
}

async function requestBoardLens(message: {
  type: 'DOTMARK_AI_BOARD_LENS';
  scopeKey: string;
  items: AiBoardLensItemInput[];
  projects: AiBoardLensProjectInput[];
  force?: boolean;
}): Promise<BoardLensReply> {
  if (typeof chrome.runtime?.sendMessage !== 'function') {
    return { ok: false, error: 'AI_UNAVAILABLE' };
  }
  const raw = await chrome.runtime.sendMessage(message);
  if (raw && typeof raw === 'object' && 'ok' in raw) {
    const record = raw as Record<string, unknown>;
    if (record.ok === true && record.data && typeof record.data === 'object') {
      const data = record.data as { plan?: AiBoardLensPlan; fromCache?: boolean };
      if (data.plan) {
        return { ok: true, data: { plan: data.plan, fromCache: Boolean(data.fromCache) } };
      }
    }
    if (record.ok === false) {
      return {
        ok: false,
        error: typeof record.error === 'string' && record.error ? record.error : 'AI_NETWORK_ERROR',
        detail: typeof record.detail === 'string' ? record.detail : undefined,
      };
    }
  }
  return { ok: false, error: 'AI_INVALID_RESPONSE' };
}

function AiLensToast({
  toast,
  busy,
  inert,
  undoLabel,
  closeLabel,
  onUndo,
  onDismiss,
}: {
  toast: AiLensToastState;
  busy: boolean;
  inert: boolean;
  undoLabel: string;
  closeLabel: string;
  onUndo: () => void;
  onDismiss: () => void;
}) {
  useAutoDismiss(toast, onDismiss, 8000);
  return (
    <div
      className="board-feedback liquid-glass-panel"
      data-testid="board-ai-lens-toast"
      data-error={toast.error || undefined}
      inert={inert}
    >
      <span role="status">{toast.text}</span>
      {toast.undo && (
        <button type="button" data-testid="board-ai-lens-undo" disabled={busy} onClick={onUndo}>
          {undoLabel}
        </button>
      )}
      <button type="button" aria-label={closeLabel} title={closeLabel} onClick={onDismiss}>
        <PopupIcon name="close" />
      </button>
    </div>
  );
}

export function Board() {
  const [allItems, setAllItems] = useState<Item[]>();
  const [notes, setNotes] = useState<Map<string, Note>>(() => new Map());
  const [loadFailed, setLoadFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [view, setView] = useState<BoardView>('boards');
  const [section, setSection] = useState<BoardSection>('active');
  const [trashView, setTrashView] = useState<BoardView>('boards');
  const [category, setCategory] = useState<BoardCategory>('dashboard');
  const [readFilter, setReadFilter] = useState<BoardReadFilter>();
  const [query, setQuery] = useState('');
  const deferredQuery = useDeferredValue(query);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [selecting, setSelecting] = useState(false);
  const [statusOpen, setStatusOpen] = useState<string>();
  const [menu, setMenu] = useState<BoardMenu>();
  const [creating, setCreating] = useState(false);
  const [creatingGroup, setCreatingGroup] = useState(false);
  const [noteId, setNoteId] = useState<string>();
  const [confirmation, setConfirmation] = useState<BoardConfirmation>();
  const [restoreTarget, setRestoreTarget] = useState<BoardRestoreTarget>();
  const [feedback, setFeedback] = useState<BoardFeedback>();
  const [bookmarkRoots, setBookmarkRoots] = useState<chrome.bookmarks.BookmarkTreeNode[]>();
  const [bookmarkFolder, setBookmarkFolder] = useState<string>();
  const [bookmarkCount, setBookmarkCount] = useState<number>();
  const [boardSort, setBoardSort] = useState<Sort>('custom');
  const [bookmarkSort, setBookmarkSort] = useState<BookmarkSort>('custom');
  const [editingItem, setEditingItem] = useState<Item>();
  const [editingBookmark, setEditingBookmark] = useState<BrowserBookmarkItem>();
  const [aiMode, setAiMode] = useState(false);
  const [selectedAiFolderId, setSelectedAiFolderId] = useState<string>();
  const [aiLensPlan, setAiLensPlan] = useState<AiBoardLensPlan | null>(null);
  const [aiLensLoading, setAiLensLoading] = useState(false);
  const [aiLensFromCache, setAiLensFromCache] = useState(false);
  const [aiLensError, setAiLensError] = useState<BoardAiLensError>();
  const [selectedAiBookmarkFolderId, setSelectedAiBookmarkFolderId] = useState<string>();
  const [aiBookmarkLensPlan, setAiBookmarkLensPlan] = useState<AiBookmarkLensPlan | null>(null);
  const [aiBookmarkLensLoading, setAiBookmarkLensLoading] = useState(false);
  const [aiBookmarkLensFromCache, setAiBookmarkLensFromCache] = useState(false);
  const [aiBookmarkLensError, setAiBookmarkLensError] = useState<BoardAiLensError>();
  const [aiBookmarkConsent, setAiBookmarkConsent] = useState<'unknown' | 'granted' | 'declined'>('unknown');
  const [bookmarkConsentDialogOpen, setBookmarkConsentDialogOpen] = useState(false);
  const [aiOrganizingFolder, setAiOrganizingFolder] = useState<chrome.bookmarks.BookmarkTreeNode>();
  const [adoptingFolderId, setAdoptingFolderId] = useState<string | null>(null);
  const [adoptingAll, setAdoptingAll] = useState(false);
  const [lensToast, setLensToast] = useState<AiLensToastState>();
  const [lensUndoing, setLensUndoing] = useState(false);

  const search = useRef<HTMLInputElement>(null);
  const lensSeqRef = useRef(0);
  const bookmarkLensSeqRef = useRef(0);
  const adoptingLensRef = useRef(false);
  const mountedRef = useMountedRef();
  const onLoadError = useCallback(() => setLoadFailed(true), []);
  const { busy, busyRef, run: runBusy } = useBusyTask();
  const meta = useLibraryMeta({ retry, onError: onLoadError });
  const projects = meta?.projects ?? EMPTY_PROJECTS;
  const boardGroups = meta?.boardGroups ?? EMPTY_GROUPS;
  const aiVerified = meta?.aiVerified ?? false;
  const ready = Boolean(meta) && allItems !== undefined;

  useLiveSubscription(() => db.items.toArray(), [retry], { onNext: value => { setAllItems(value); setLoadFailed(false); }, onError: onLoadError });

  const settings = useSettingsDocumentSync({ titleFor: lang => `DotMark · ${boardMessages[lang].boardTitle}`, onError: onLoadError });
  const locale = settings?.language ?? browserLanguage();
  const t = boardMessages[locale];
  const lensT = boardAiLensMessages[locale];
  const shared = messages[locale];
  const trashRetentionDays = settings?.trashCleanDays ?? 30;
  const trashedBookmarks = useTrashedBookmarks(trashRetentionDays);
  const ghost = useBoardDragGhost();
  const sidePanel = useBoardSidePanel({
    onClearFeedback: () => setFeedback(undefined), onOpenError: () => setFeedback({ text: t.openFailed, error: true }),
    onOpenFallbackNote: setNoteId, onCloseFallbackNote: () => setNoteId(undefined),
  });
  const bookmarkDrag = useBoardBookmarkDrag();

  const run = useCallback((work: () => Promise<unknown>, success?: string) => runBusy(work, {
    onStart: () => setFeedback(undefined),
    onSuccess: () => { if (success) setFeedback({ text: success }); },
    onError: () => setFeedback({ text: t.updateFailed, error: true }),
  }), [runBusy, t.updateFailed]);

  const projectDrag = useProjectOrderDrag((source, target, direction) => run(() => moveProjectOrder(source, target, direction)));
  const drag = useBoardCardDrag({
    onReorder: (ids, target, direction) => run(() => moveSavedPagesOrder(ids, target, direction)),
    onMove: (ids, project) => {
      if (project === DASHBOARD_DROP) { void changeDashboardMembership(ids, true); return; }
      void run(() => moveSavedPages(ids, project), t.updated).then(ok => { if (ok && selecting) finishSelection(); });
    },
    onMoveGroup: (ids, groupId, placement) => {
      void run(() => moveSavedPagesToGroup(ids, groupId, placement), t.updated).then(ok => { if (ok && selecting) finishSelection(); });
    },
    onDragMove: ghost.onDragMove,
  });

  const itemsList = allItems ?? [];
  const { activeItems, archivedItems, trashedItems, savedByUrl, archivedByUrl, trashedByUrl } = useMemo(
    () => partitionBoardItems(itemsList, trashRetentionDays), [itemsList, trashRetentionDays],
  );
  const activeCounts = useMemo(() => computeActiveItemCounts(activeItems), [activeItems]);
  const sectionItems = section === 'archive' ? archivedItems : section === 'trash' ? trashedItems : activeItems;
  const names = useMemo(() => new Map(projects.map(p => [p.id, p.name])), [projects]);
  const words = useMemo(() => tokenizeQuery(deferredQuery, locale), [deferredQuery, locale]);
  const bookmarkBarId = bookmarkBarNode(bookmarkRoots ?? [])?.id;
  const updateBookmarkRoots = useCallback((roots: chrome.bookmarks.BookmarkTreeNode[] | undefined) => setBookmarkRoots(roots), []);

  const unsortedActiveItems = useMemo(
    () => activeItems.filter(item => item.projectId === null),
    [activeItems],
  );
  const existingProjectIds = useMemo(() => new Set(projects.map(project => project.id)), [projects]);
  const unsortedActiveIds = useMemo(() => new Set(unsortedActiveItems.map(item => item.id)), [unsortedActiveItems]);

  const boardGroupById = useMemo(() => new Map(boardGroups.map(group => [group.id, group])), [boardGroups]);
  const {
    effectiveExistingAssignments,
    effectiveExistingGroupAssignments,
    aiAssignedCountsByProject,
    effectiveVirtualFolders,
    aiVirtualFolderNameByItemId,
    aiAssignedCount,
  } = useMemo(() => {
    const existingMap = new Map<string, string>();
    const existingGroupMap = new Map<string, string>();
    const countsByProject = new Map<string, number>();
    const folders: AiBoardLensVirtualFolder[] = [];
    const folderNameByItem = new Map<string, string>();
    const assigned = new Set<string>();

    if (aiMode && aiLensPlan) {
      for (const [itemId, targetProjectId] of Object.entries(aiLensPlan.existingAssignments)) {
        if (!unsortedActiveIds.has(itemId) || !existingProjectIds.has(targetProjectId)) continue;
        existingMap.set(itemId, targetProjectId);
        assigned.add(itemId);
        countsByProject.set(targetProjectId, (countsByProject.get(targetProjectId) ?? 0) + 1);
        const targetGroupId = aiLensPlan.existingGroupAssignments?.[itemId];
        if (targetGroupId) {
          const group = boardGroupById.get(targetGroupId);
          if (group && group.projectId === targetProjectId) {
            existingGroupMap.set(itemId, group.id);
          }
        }
      }

      for (const folder of aiLensPlan.virtualFolders) {
        const seen = new Set<string>();
        const validIds: string[] = [];
        for (const itemId of folder.itemIds) {
          if (seen.has(itemId) || assigned.has(itemId) || !unsortedActiveIds.has(itemId)) continue;
          seen.add(itemId);
          assigned.add(itemId);
          validIds.push(itemId);
          folderNameByItem.set(itemId, folder.name);
        }
        if (validIds.length > 0) {
          folders.push({ ...folder, itemIds: validIds });
        }
      }
    }

    return {
      effectiveExistingAssignments: existingMap,
      effectiveExistingGroupAssignments: existingGroupMap,
      aiAssignedCountsByProject: countsByProject,
      effectiveVirtualFolders: folders,
      aiVirtualFolderNameByItemId: folderNameByItem,
      aiAssignedCount: assigned.size,
    };
  }, [aiMode, aiLensPlan, boardGroupById, existingProjectIds, unsortedActiveIds]);

  const selectedAiFolder = useMemo(
    () => (aiMode && selectedAiFolderId
      ? effectiveVirtualFolders.find(folder => folder.id === selectedAiFolderId)
      : undefined),
    [aiMode, effectiveVirtualFolders, selectedAiFolderId],
  );
  const selectedAiFolderItemIds = useMemo(
    () => (selectedAiFolder ? new Set(selectedAiFolder.itemIds) : undefined),
    [selectedAiFolder],
  );

  useEffect(() => {
    if (selectedAiFolderId && !selectedAiFolder) {
      setSelectedAiFolderId(undefined);
    }
  }, [selectedAiFolder, selectedAiFolderId]);

  const scopedItems = useMemo(() => sectionItems.filter(item => {
    if (section === 'active') {
      if (aiMode && view === 'boards') {
        if (selectedAiFolderItemIds) {
          if (!selectedAiFolderItemIds.has(item.id)) return false;
        } else if (category === 'dashboard') {
          if (!item.inDashboard) return false;
        } else if (typeof category === 'object' && category !== null) {
          const matchesOwnProject = item.projectId === category.projectId;
          const matchesAiProject = item.projectId === null
            && effectiveExistingAssignments.get(item.id) === category.projectId;
          if (!matchesOwnProject && !matchesAiProject) return false;
        }
      } else if (!matchesBoardCategory(item, category)) {
        return false;
      }
    }
    const effectiveProjectLabel = item.projectId
      ? (names.get(item.projectId) ?? '')
      : aiMode
        ? (names.get(effectiveExistingAssignments.get(item.id) ?? '') ?? aiVirtualFolderNameByItemId.get(item.id) ?? '')
        : '';
    return matchesItemWords(item, words, effectiveProjectLabel, locale);
  }), [
    aiMode, aiVirtualFolderNameByItemId, category, effectiveExistingAssignments, locale,
    names, section, sectionItems, selectedAiFolderItemIds, view, words,
  ]);
  const items = useMemo(
    () => sortSavedPages(scopedItems.filter(item => section !== 'active' || !readFilter || item.readState === readFilter), boardSort, locale),
    [scopedItems, section, readFilter, boardSort, locale],
  );
  const filteredTrashedBookmarks = useMemo(() => filterTrashedBookmarks(trashedBookmarks, words, locale), [trashedBookmarks, words, locale]);

  const projectId = typeof category === 'object' ? category?.projectId : undefined;
  const showingDashboard = section === 'active' && view === 'boards' && !selectedAiFolder && category === 'dashboard';
  const showProjectGroups = section === 'active' && view === 'boards' && Boolean(projectId) && !selectedAiFolder;
  const canManageGroups = showProjectGroups && !aiMode;
  const projectGroups = useMemo(
    () => (showProjectGroups ? boardGroups.filter(group => group.projectId === projectId) : EMPTY_GROUPS),
    [boardGroups, showProjectGroups, projectId],
  );
  const gridItems = useMemo(() => {
    if (!aiMode || !showProjectGroups || !projectId || effectiveExistingGroupAssignments.size === 0) return items;
    return items.map(item => {
      if (item.projectId !== null) return item;
      const projectedGroupId = effectiveExistingGroupAssignments.get(item.id) ?? null;
      return item.groupId === projectedGroupId ? item : { ...item, groupId: projectedGroupId };
    });
  }, [aiMode, effectiveExistingGroupAssignments, items, projectId, showProjectGroups]);
  const hasFilters = words.length > 0 || readFilter !== undefined;
  const currentBookmarkFolder = bookmarkFolderLabel(bookmarkRoots ?? [], bookmarkFolder);
  const selectedBookmarkFolder = currentBookmarkFolder === undefined ? undefined : bookmarkFolder;
  const bookmarkLensScope = useMemo(
    () => collectLooseRootBookmarksAndFolders(bookmarkRoots ?? []),
    [bookmarkRoots],
  );
  const selectedAiBookmarkFolder = aiMode && view === 'bookmarks' && selectedAiBookmarkFolderId
    ? aiBookmarkLensPlan?.virtualFolders.find(folder => folder.id === selectedAiBookmarkFolderId)
    : undefined;
  const activeBookmarkFolderNode = useMemo(() => {
    const targetId = selectedBookmarkFolder ?? bookmarkBarId;
    const node = findBookmarkFolderNode(bookmarkRoots, targetId);
    if (!node || node.unmodifiable) return undefined;
    return collectFolderScopeForAi(node).bookmarks.length > 0 ? node : undefined;
  }, [bookmarkBarId, bookmarkRoots, selectedBookmarkFolder]);
  const canOrganizeBookmarkFolder = view === 'bookmarks' && section === 'active' && !aiMode && aiVerified && Boolean(activeBookmarkFolderNode);
  const showingBookmarkTrash = section === 'trash' && trashView === 'bookmarks';
  const heading = computeBoardHeading({
    section, view, category, showingDashboard, showingBookmarkTrash,
    currentProjectName: projects.find(p => p.id === projectId)?.name,
    currentBookmarkFolder, aiVirtualFolderName: selectedAiFolder?.name,
    aiBookmarkFolderName: selectedAiBookmarkFolder?.name,
    hasWords: words.length > 0, messages: t, shared,
  });

  const visibleItemIdSet = useMemo(() => new Set(items.map(item => item.id)), [items]);
  const selectedIds = useMemo(() => [...selected].filter(id => visibleItemIdSet.has(id)), [selected, visibleItemIdSet]);
  const selectedBookmarkTrashIds = useMemo(() => filteredTrashedBookmarks.filter(e => selected.has(e.id)).map(e => e.id), [filteredTrashedBookmarks, selected]);
  const activeSelectedIds = showingBookmarkTrash ? selectedBookmarkTrashIds : selectedIds;
  const visibleSelectionItems = showingBookmarkTrash ? filteredTrashedBookmarks : items;
  const noteItem = noteId ? itemsList.find(item => item.id === noteId) : undefined;
  const allVisibleSelected = visibleSelectionItems.length > 0 && visibleSelectionItems.length === activeSelectedIds.length;
  const categoryKey = selectedAiFolder
    ? `ai-folder:${selectedAiFolder.id}`
    : typeof category === 'object' && category !== null
      ? `project:${category.projectId}`
      : String(category);
  const lensItems = useMemo<AiBoardLensItemInput[]>(() => unsortedActiveItems.map(item => ({
    id: item.id,
    title: item.title,
    url: item.url,
    summary: item.summary,
    projectId: item.projectId,
    readState: item.readState,
    updatedAt: item.updatedAt,
  })), [unsortedActiveItems]);
  const lensProjects = useMemo<AiBoardLensProjectInput[]>(() => {
    const groupsByProject = new Map<string, Array<{ id: string; name: string }>>();
    for (const group of boardGroups) {
      const list = groupsByProject.get(group.projectId) ?? [];
      list.push({ id: group.id, name: group.name });
      groupsByProject.set(group.projectId, list);
    }
    return projects.map(project => {
      const groups = groupsByProject.get(project.id);
      return {
        id: project.id,
        name: project.name,
        ...(project.description ? { description: project.description } : {}),
        ...(groups?.length ? { groups } : {}),
      };
    });
  }, [boardGroups, projects]);
  const lensFingerprint = useMemo(
    () => computeBoardLensFingerprint(lensItems, lensProjects, locale),
    [lensItems, lensProjects, locale],
  );
  const batchKey = `${view}|${section}|${aiMode ? 'ai' : 'classic'}|${categoryKey}|${deferredQuery}|${readFilter ?? ''}|${boardSort}`;

  const noteTargetIdsKey = useMemo(() => {
    const ids = !showingBookmarkTrash && view === 'boards' && section !== 'trash' ? items.map(item => item.id) : [];
    if (noteId && !ids.includes(noteId)) ids.push(noteId);
    return ids.length ? ids.sort().join('\0') : '';
  }, [items, noteId, section, showingBookmarkTrash, view]);

  useLiveSubscription(
    async () => (noteTargetIdsKey ? (await db.notes.where('itemId').anyOf(noteTargetIdsKey.split('\0')).toArray()).filter(n => n.deletedAt === null) : []),
    [noteTargetIdsKey, retry],
    { onNext: rows => setNotes(prev => (rows.length ? reconcileNotesMap(prev, rows) : prev.size ? new Map() : prev)), onError: onLoadError },
  );

  const finishSelection = () => { setSelecting(false); setSelected(new Set()); };
  const dismissLensToast = useCallback(() => setLensToast(undefined), []);
  const exitAiMode = useCallback(() => {
    lensSeqRef.current += 1;
    bookmarkLensSeqRef.current += 1;
    setAiMode(false);
    setSelectedAiFolderId(undefined);
    setSelectedAiBookmarkFolderId(undefined);
    setAiLensLoading(false);
    setAiLensError(undefined);
    setAiBookmarkLensLoading(false);
    setAiBookmarkLensError(undefined);
    setBookmarkConsentDialogOpen(false);
  }, []);

  useEffect(() => {
    if (aiMode && !aiVerified) exitAiMode();
  }, [aiMode, aiVerified, exitAiMode]);

  useEffect(() => {
    if (feedback) setLensToast(undefined);
  }, [feedback]);

  const loadBoardLens = useCallback(async (force: boolean) => {
    const seq = ++lensSeqRef.current;
    const itemsSnapshot = lensItems;
    const projectsSnapshot = lensProjects;
    const fingerprint = lensFingerprint;

    setAiLensError(undefined);
    if (itemsSnapshot.length === 0) {
      setAiLensPlan({
        scopeKey: AI_PERSPECTIVE_SCOPE_KEY,
        fingerprint,
        generatedAt: Date.now(),
        existingAssignments: {},
        virtualFolders: [],
        itemNotes: {},
      });
      setAiLensFromCache(false);
      setAiLensLoading(false);
      setSelectedAiFolderId(undefined);
      return;
    }

    if (!force) {
      try {
        const cached = await getCachedBoardLens(AI_PERSPECTIVE_SCOPE_KEY, fingerprint);
        if (!mountedRef.current || lensSeqRef.current !== seq) return;
        if (cached) {
          setAiLensPlan(cached);
          setAiLensFromCache(true);
          setAiLensLoading(false);
          return;
        }
      } catch {
        // Fall through to background generation if cache read fails.
      }
      if (!mountedRef.current || lensSeqRef.current !== seq) return;
      setAiLensPlan(prev => (prev && prev.scopeKey === AI_PERSPECTIVE_SCOPE_KEY && prev.fingerprint === fingerprint ? prev : null));
    }

    setAiLensLoading(true);
    try {
      const reply = await requestBoardLens({
        type: 'DOTMARK_AI_BOARD_LENS',
        scopeKey: AI_PERSPECTIVE_SCOPE_KEY,
        items: itemsSnapshot,
        projects: projectsSnapshot,
        ...(force ? { force: true } : {}),
      });
      if (!mountedRef.current || lensSeqRef.current !== seq) return;
      if (!reply.ok) {
        setAiLensError({ code: reply.error, detail: reply.detail });
        return;
      }
      const nextPlan: AiBoardLensPlan = {
        ...reply.data.plan,
        scopeKey: reply.data.plan.scopeKey || AI_PERSPECTIVE_SCOPE_KEY,
        fingerprint: reply.data.plan.fingerprint || fingerprint,
      };
      if (!reply.data.fromCache) {
        try {
          await saveCachedBoardLens(nextPlan);
        } catch {
          // Cache write failure should not block rendering the generated perspective.
        }
      }
      if (!mountedRef.current || lensSeqRef.current !== seq) return;
      setAiLensPlan(nextPlan);
      setAiLensFromCache(reply.data.fromCache);
      setAiLensError(undefined);
    } catch (error) {
      if (!mountedRef.current || lensSeqRef.current !== seq) return;
      setAiLensError({
        code: 'AI_NETWORK_ERROR',
        detail: error instanceof Error ? error.message : undefined,
      });
    } finally {
      if (mountedRef.current && lensSeqRef.current === seq) setAiLensLoading(false);
    }
  }, [lensFingerprint, lensItems, lensProjects, mountedRef]);

  const loadBookmarkLens = useCallback(async (force: boolean) => {
    const seq = ++bookmarkLensSeqRef.current;
    setAiBookmarkLensError(undefined);

    const liveRoots = await fetchBrowserBookmarkRoots();
    if (!mountedRef.current || bookmarkLensSeqRef.current !== seq) return;
    const effectiveRoots = liveRoots ?? bookmarkRoots;
    if (liveRoots) setBookmarkRoots(liveRoots);

    if (!effectiveRoots) {
      setAiBookmarkLensPlan(null);
      setAiBookmarkLensFromCache(false);
      setAiBookmarkLensLoading(false);
      return;
    }

    const { looseBookmarks, existingFolders } = collectLooseRootBookmarksAndFolders(effectiveRoots);
    const fingerprint = computeBookmarkLensFingerprint(looseBookmarks, existingFolders, locale);

    if (looseBookmarks.length === 0) {
      setAiBookmarkLensPlan({
        scopeKey: AI_BOOKMARK_PERSPECTIVE_SCOPE_KEY,
        fingerprint,
        generatedAt: Date.now(),
        existingAssignments: {},
        virtualFolders: [],
      });
      setAiBookmarkLensFromCache(false);
      setAiBookmarkLensLoading(false);
      setSelectedAiBookmarkFolderId(undefined);
      return;
    }

    if (!force) {
      try {
        const cached = await getCachedBookmarkLens(AI_BOOKMARK_PERSPECTIVE_SCOPE_KEY, fingerprint);
        if (!mountedRef.current || bookmarkLensSeqRef.current !== seq) return;
        if (cached) {
          setAiBookmarkLensPlan(cached);
          setAiBookmarkLensFromCache(true);
          setAiBookmarkLensLoading(false);
          return;
        }
      } catch {
        // Fall through to background incremental/full generation.
      }
      if (!mountedRef.current || bookmarkLensSeqRef.current !== seq) return;
      setAiBookmarkLensPlan(prev => (
        prev && prev.scopeKey === AI_BOOKMARK_PERSPECTIVE_SCOPE_KEY && prev.fingerprint === fingerprint ? prev : null
      ));
    }

    setAiBookmarkLensLoading(true);
    try {
      const reply = await requestBookmarkLens({
        type: 'DOTMARK_AI_BOOKMARK_LENS',
        scopeKey: AI_BOOKMARK_PERSPECTIVE_SCOPE_KEY,
        items: looseBookmarks,
        folders: existingFolders,
        ...(force ? { force: true } : {}),
      });
      if (!mountedRef.current || bookmarkLensSeqRef.current !== seq) return;
      if (!reply.ok) {
        setAiBookmarkLensError({ code: reply.error, detail: reply.detail });
        return;
      }
      const nextPlan: AiBookmarkLensPlan = {
        ...reply.data.plan,
        scopeKey: reply.data.plan.scopeKey || AI_BOOKMARK_PERSPECTIVE_SCOPE_KEY,
        fingerprint: reply.data.plan.fingerprint || fingerprint,
      };
      if (!reply.data.fromCache) {
        try {
          await saveCachedBookmarkLens(nextPlan);
        } catch {
          // Cache write failure should not block rendering.
        }
      }
      if (!mountedRef.current || bookmarkLensSeqRef.current !== seq) return;
      setAiBookmarkLensPlan(nextPlan);
      setAiBookmarkLensFromCache(reply.data.fromCache);
      setAiBookmarkLensError(undefined);
    } catch (error) {
      if (!mountedRef.current || bookmarkLensSeqRef.current !== seq) return;
      setAiBookmarkLensError({
        code: 'AI_NETWORK_ERROR',
        detail: error instanceof Error ? error.message : undefined,
      });
    } finally {
      if (mountedRef.current && bookmarkLensSeqRef.current === seq) setAiBookmarkLensLoading(false);
    }
  }, [bookmarkRoots, locale, mountedRef]);

  const enterAiBookmarksView = useCallback(async () => {
    const seq = ++bookmarkLensSeqRef.current;
    const granted = await getAiBookmarkLensConsent().catch(() => false);
    if (!mountedRef.current || bookmarkLensSeqRef.current !== seq) return;
    if (granted) {
      setAiBookmarkConsent('granted');
      setBookmarkConsentDialogOpen(false);
      void loadBookmarkLens(false);
      return;
    }
    setAiBookmarkConsent('declined');
    setAiBookmarkLensPlan(null);
    setAiBookmarkLensError(undefined);
    setAiBookmarkLensLoading(false);
    setBookmarkConsentDialogOpen(true);
    void fetchBrowserBookmarkRoots().then(roots => {
      if (mountedRef.current && roots) setBookmarkRoots(roots);
    });
  }, [loadBookmarkLens, mountedRef]);

  const confirmAiBookmarkConsent = useCallback(async () => {
    await setAiBookmarkLensConsent(true).catch(() => {});
    if (!mountedRef.current) return;
    setAiBookmarkConsent('granted');
    setBookmarkConsentDialogOpen(false);
    void loadBookmarkLens(false);
  }, [loadBookmarkLens, mountedRef]);

  const changeAiMode = useCallback((next: boolean) => {
    if (!next) {
      exitAiMode();
      return;
    }
    if (!aiVerified || aiLensLoading || aiBookmarkLensLoading || aiMode) return;
    projectDrag.end();
    bookmarkDrag?.end();
    bookmarkDrag?.cancelFolderMove();
    finishSelection();
    setStatusOpen(undefined);
    setMenu(undefined);
    setCreatingGroup(false);
    setSelectedAiFolderId(undefined);
    setSelectedAiBookmarkFolderId(undefined);
    setSection('active');
    setAiMode(true);
    if (view === 'bookmarks') {
      setBookmarkFolder(undefined);
      void enterAiBookmarksView();
    } else {
      setView('boards');
      setCategory(prev => (prev === null ? 'all' : prev));
      void loadBoardLens(false);
    }
  }, [aiBookmarkLensLoading, aiLensLoading, aiMode, aiVerified, bookmarkDrag, enterAiBookmarksView, exitAiMode, loadBoardLens, projectDrag, view]);

  const openAiSettings = useCallback(() => {
    const url = typeof chrome.runtime?.getURL === 'function'
      ? chrome.runtime.getURL('options.html#ai')
      : 'options.html#ai';
    if (typeof chrome.tabs?.create === 'function') {
      void Promise.resolve(chrome.tabs.create({ url })).catch(() => { window.open(url, '_blank'); });
      return;
    }
    window.open(url, '_blank');
  }, []);

  const adoptAllAiPerspective = useCallback(async () => {
    if (adoptingLensRef.current || (effectiveExistingAssignments.size === 0 && effectiveVirtualFolders.length === 0)) return;
    adoptingLensRef.current = true;
    setAdoptingAll(true);

    try {
      const itemById = new Map(unsortedActiveItems.map(item => [item.id, item]));
      const existingProjects = await listProjects();
      const existingById = new Set(existingProjects.map(project => project.id));
      const existingByLower = new Map(existingProjects.map(project => [project.name.trim().toLocaleLowerCase(), project]));
      const recordedIds = new Set<string>();
      const snapshots: AiBoardAdoptUndo['snapshots'] = [];
      const createdProjectIds: string[] = [];
      const movesByProject = new Map<string, string[]>();

      for (const [itemId, targetProjectId] of effectiveExistingAssignments) {
        const item = itemById.get(itemId);
        if (!item || item.deletedAt !== null || item.projectId !== null || !existingById.has(targetProjectId)) continue;
        if (recordedIds.has(itemId)) continue;
        recordedIds.add(itemId);
        snapshots.push({
          itemId,
          previousProjectId: item.projectId,
          previousGroupId: item.groupId ?? null,
        });
        const bucket = movesByProject.get(targetProjectId) ?? [];
        bucket.push(itemId);
        movesByProject.set(targetProjectId, bucket);
      }

      for (const folder of effectiveVirtualFolders) {
        const validIds = [...new Set(folder.itemIds)].filter(id => {
          if (recordedIds.has(id)) return false;
          const item = itemById.get(id);
          return Boolean(item && item.deletedAt === null && item.projectId === null);
        });
        if (validIds.length === 0) continue;

        const targetName = normalizeAdoptedTitle(folder.name, lensT.fallbackGroupName);
        const lower = targetName.toLocaleLowerCase();
        let targetProject = existingByLower.get(lower);
        if (!targetProject) {
          targetProject = await createProject(targetName);
          existingByLower.set(lower, targetProject);
          existingById.add(targetProject.id);
          createdProjectIds.push(targetProject.id);
        }

        const bucket = movesByProject.get(targetProject.id) ?? [];
        for (const id of validIds) {
          const item = itemById.get(id)!;
          recordedIds.add(id);
          snapshots.push({
            itemId: id,
            previousProjectId: item.projectId,
            previousGroupId: item.groupId ?? null,
          });
          bucket.push(id);
        }
        movesByProject.set(targetProject.id, bucket);
      }

      let movedCount = 0;
      for (const [targetProjectId, ids] of movesByProject) {
        await moveSavedPages(ids, targetProjectId);
        movedCount += ids.length;
      }

      const movesByGroup = new Map<string, string[]>();
      for (const [itemId, targetGroupId] of effectiveExistingGroupAssignments) {
        if (!recordedIds.has(itemId)) continue;
        const group = boardGroupById.get(targetGroupId);
        if (!group || effectiveExistingAssignments.get(itemId) !== group.projectId) continue;
        const bucket = movesByGroup.get(targetGroupId) ?? [];
        bucket.push(itemId);
        movesByGroup.set(targetGroupId, bucket);
      }
      for (const [targetGroupId, ids] of movesByGroup) {
        await moveSavedPagesToGroup(ids, targetGroupId);
      }

      await clearCachedBoardLens(AI_PERSPECTIVE_SCOPE_KEY).catch(() => {});
      if (!mountedRef.current || movedCount === 0) return;

      setSelectedAiFolderId(undefined);
      setAiLensFromCache(false);
      setFeedback(undefined);
      setLensToast({
        text: lensT.adoptedPerspective(movedCount, createdProjectIds.length),
        undo: { kind: 'board', snapshots, createdProjectIds },
      });
    } catch {
      if (mountedRef.current) {
        setFeedback(undefined);
        setLensToast({ text: lensT.adoptFailed, error: true });
      }
    } finally {
      adoptingLensRef.current = false;
      if (mountedRef.current) setAdoptingAll(false);
    }
  }, [boardGroupById, effectiveExistingAssignments, effectiveExistingGroupAssignments, effectiveVirtualFolders, lensT, mountedRef, unsortedActiveItems]);

  const adoptAiVirtualFolder = useCallback(async (folder: AiBoardLensVirtualFolder) => {
    if (adoptingLensRef.current) return;
    adoptingLensRef.current = true;
    setAdoptingFolderId(folder.id);

    try {
      const itemById = new Map(unsortedActiveItems.map(item => [item.id, item]));
      const validIds = [...new Set(folder.itemIds)].filter(id => {
        const item = itemById.get(id);
        return Boolean(item && item.deletedAt === null && item.projectId === null);
      });
      if (validIds.length === 0) return;

      const existingProjects = await listProjects();
      const existingByLower = new Map(existingProjects.map(project => [project.name.trim().toLocaleLowerCase(), project]));
      const targetName = normalizeAdoptedTitle(folder.name, lensT.fallbackGroupName);
      const lower = targetName.toLocaleLowerCase();
      const createdProjectIds: string[] = [];

      let targetProject = existingByLower.get(lower);
      if (!targetProject) {
        targetProject = await createProject(targetName);
        createdProjectIds.push(targetProject.id);
      }

      const snapshots: AiBoardAdoptUndo['snapshots'] = validIds.map(id => {
        const item = itemById.get(id)!;
        return {
          itemId: id,
          previousProjectId: item.projectId,
          previousGroupId: item.groupId ?? null,
        };
      });

      await moveSavedPages(validIds, targetProject.id);
      await clearCachedBoardLens(AI_PERSPECTIVE_SCOPE_KEY).catch(() => {});
      if (!mountedRef.current) return;

      setSelectedAiFolderId(undefined);
      setCategory({ projectId: targetProject.id });
      setAiLensFromCache(false);
      setFeedback(undefined);
      setLensToast({
        text: lensT.adoptedGroup(targetProject.name, validIds.length),
        undo: { kind: 'board', snapshots, createdProjectIds },
      });
    } catch {
      if (mountedRef.current) {
        setFeedback(undefined);
        setLensToast({ text: lensT.adoptFailed, error: true });
      }
    } finally {
      adoptingLensRef.current = false;
      if (mountedRef.current) setAdoptingFolderId(null);
    }
  }, [lensT, mountedRef, unsortedActiveItems]);

  const undoAiLensAdopt = useCallback(async () => {
    const undo = lensToast?.undo;
    if (!undo || lensUndoing) return;
    setLensUndoing(true);
    try {
      if (undo.kind === 'bookmark-folder') {
        await undoBookmarkFolderOrganization(undo.snapshot);
        const refreshedRoots = await fetchBrowserBookmarkRoots();
        if (!mountedRef.current) return;
        if (refreshedRoots) setBookmarkRoots(refreshedRoots);
        setLensToast(undefined);
        setFeedback({ text: t.aiFolderUndone });
        return;
      }

      const liveRows = await db.items.bulkGet(undo.snapshots.map(snap => snap.itemId));
      const liveById = new Map<string, Item>();
      for (const row of liveRows) {
        if (row && row.deletedAt === null) liveById.set(row.id, row);
      }

      const byProject = new Map<string | null, string[]>();
      const byGroup = new Map<string, { projectId: string | null; ids: string[] }>();

      for (const snap of undo.snapshots) {
        const live = liveById.get(snap.itemId);
        if (!live) continue;
        const bucket = byProject.get(snap.previousProjectId) ?? [];
        bucket.push(snap.itemId);
        byProject.set(snap.previousProjectId, bucket);
        if (snap.previousGroupId && live.archivedAt === null) {
          const entry = byGroup.get(snap.previousGroupId) ?? { projectId: snap.previousProjectId, ids: [] };
          entry.ids.push(snap.itemId);
          byGroup.set(snap.previousGroupId, entry);
        }
      }

      for (const [prevProjectId, ids] of byProject) {
        await moveSavedPages(ids, prevProjectId);
      }
      for (const [prevGroupId, { projectId: expectedProjectId, ids }] of byGroup) {
        const group = await db.boardGroups.get(prevGroupId);
        if (group && group.deletedAt === null && group.projectId === expectedProjectId) {
          await moveSavedPagesToGroup(ids, prevGroupId);
        }
      }
      const trashedProjectIds = new Set<string>();
      for (const createdProjectId of undo.createdProjectIds) {
        const remaining = await db.items.where('projectId').equals(createdProjectId).filter(row => row.deletedAt === null).count();
        if (remaining === 0) {
          await trashProject(createdProjectId);
          trashedProjectIds.add(createdProjectId);
        }
      }

      await clearCachedBoardLens(AI_PERSPECTIVE_SCOPE_KEY).catch(() => {});
      if (!mountedRef.current) return;
      if (projectId && trashedProjectIds.has(projectId)) {
        setCategory('all');
      }
      setLensToast(undefined);
      setFeedback({ text: lensT.adoptUndone });
    } catch {
      if (mountedRef.current) setFeedback({ text: t.updateFailed, error: true });
    } finally {
      if (mountedRef.current) setLensUndoing(false);
    }
  }, [lensT.adoptUndone, lensToast, lensUndoing, mountedRef, projectId, t.aiFolderUndone, t.updateFailed]);

  const resetSectionContext = () => {
    bookmarkDrag?.end();
    bookmarkDrag?.cancelFolderMove();
    exitAiMode();
    setCategory('dashboard');
    setReadFilter(undefined);
    finishSelection();
    setStatusOpen(undefined);
    setMenu(undefined);
    setCreatingGroup(false);
  };
  function changeView(next: BoardView) {
    projectDrag.end();
    if (aiMode) {
      bookmarkDrag?.end();
      bookmarkDrag?.cancelFolderMove();
      finishSelection();
      setStatusOpen(undefined);
      setMenu(undefined);
      setCreatingGroup(false);
      setReadFilter(undefined);
      setSelectedAiFolderId(undefined);
      setSelectedAiBookmarkFolderId(undefined);
      setView(next);
      setSection('active');
      setBookmarkFolder(undefined);
      setBookmarkCount(undefined);
      if (next === 'bookmarks') {
        void enterAiBookmarksView();
      } else {
        setBookmarkConsentDialogOpen(false);
        setCategory(prev => (prev === null ? 'all' : prev));
        void loadBoardLens(false);
      }
      return;
    }
    resetSectionContext();
    setView(next);
    setSection('active');
    setBookmarkFolder(undefined);
    setBookmarkCount(undefined);
  }
  function changeSection(next: BoardSection) {
    resetSectionContext();
    if (next === 'trash') setTrashView(view);
    else setView('boards');
    setSection(next);
  }
  function clearFilters() {
    setQuery('');
    setReadFilter(undefined);
    if (!showingDashboard && !selectedAiFolder) setCategory('all');
    setBookmarkFolder(undefined);
  }
  const selectProject = (next: BoardCategory) => {
    if (aiMode && view === 'boards' && section === 'active') {
      setSelectedAiFolderId(undefined);
      setCategory(next === null ? 'all' : next);
      setReadFilter(undefined);
      finishSelection();
      setStatusOpen(undefined);
      setMenu(undefined);
      setCreatingGroup(false);
      return;
    }
    changeSection('active');
    setCategory(next);
  };
  const selectAiFolder = (folderId: string) => {
    if (!aiMode) return;
    setView('boards');
    setSection('active');
    setSelectedAiFolderId(folderId);
    setReadFilter(undefined);
    finishSelection();
    setStatusOpen(undefined);
    setMenu(undefined);
    setCreatingGroup(false);
  };
  const toggleSelected = (id: string) => setSelected(prev => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  });

  async function changeDashboardMembership(ids: string[], included: boolean) {
    if (await run(() => setSavedPagesDashboard(ids, included), included ? t.dashboardAdded : t.dashboardRemoved) && selecting) finishSelection();
  }
  async function restore(ids: string[]) {
    if (!await run(async () => { for (const id of ids) await restoreSavedPage(id); }, t.restored)) return;
    if (section === 'trash') finishSelection(); else setSelected(new Set());
  }
  async function archive(ids: string[]) {
    if (!await run(() => archiveSavedPages(ids))) return;
    finishSelection();
    setFeedback({ text: t.archived(ids.length), unarchiveIds: ids });
  }
  async function restoreArchived(ids: string[]) {
    if (await run(() => archiveSavedPages(ids, false), t.restored) && section === 'archive') finishSelection();
  }
  async function restoreBookmarks(ids: string[]) {
    if (await run(async () => { for (const id of ids) await restoreTrashedBookmark(id, bookmarkBarId); }, t.bookmarkRestored) && showingBookmarkTrash) finishSelection();
  }

  async function addBookmarkToBoard(bookmark: BrowserBookmarkItem) {
    if (busyRef.current) return;
    const key = canonicalKey(bookmark.url);
    if (!key) { setFeedback({ text: t.updateFailed, error: true }); return; }
    if (savedByUrl.has(key)) { setFeedback({ text: t.bookmarkAlreadyInBoard }); return; }
    const existing = trashedByUrl.get(key) ? { item: trashedByUrl.get(key)!, source: 'trash' as const }
      : archivedByUrl.get(key) ? { item: archivedByUrl.get(key)!, source: 'archive' as const } : undefined;
    if (existing) { setRestoreTarget(existing); return; }
    let alreadyInBoard = false;
    if (await run(async () => { alreadyInBoard = (await saveBookmarkToBoard(bookmark)).alreadyInBoard; })) {
      setFeedback({ text: alreadyInBoard ? t.bookmarkAlreadyInBoard : t.bookmarkAddedToBoard });
    }
  }

  const directory = useBoardDirectoryMenu({
    projectId, bookmarkFolder, searchRef: search, messages: t,
    onClearMenus: () => { setMenu(undefined); setStatusOpen(undefined); },
    onSelectProject: selectProject, onClearBookmarkFolder: () => setBookmarkFolder(undefined), onFeedback: setFeedback,
  });
  const handleCloseStatus = useCallback(() => setStatusOpen(undefined), []);
  const handleResetSortOnVisible = useCallback(() => {
    setBoardSort('custom');
    setBookmarkSort('custom');
    setMenu(current => (current === 'sort' ? undefined : current));
  }, []);

  return (
    <div className="board-shell"
      onKeyDown={event => {
        if (event.key !== 'Escape') return;
        if (statusOpen) setStatusOpen(undefined); else if (menu) setMenu(undefined); else if (selecting) finishSelection();
      }}
      onPointerDownCapture={event => { if (event.button === 0) ghost.recordPointer(event.clientX, event.clientY); }}>
      <BoardSidebar
        inert={Boolean(noteItem)} aiVerified={aiVerified} aiMode={aiMode} aiLoading={aiLensLoading || aiBookmarkLensLoading}
        aiAssignedCountsByProject={aiAssignedCountsByProject} aiVirtualFolders={effectiveVirtualFolders}
        selectedAiFolderId={selectedAiFolder?.id}
        aiBookmarkFolders={bookmarkLensScope.existingFolders} aiBookmarkPlan={aiBookmarkLensPlan}
        aiBookmarkConsentGranted={aiBookmarkConsent === 'granted'}
        selectedAiBookmarkFolderId={selectedAiBookmarkFolder?.id}
        view={view} section={section} category={category}
        showingDashboard={showingDashboard} projectId={projectId} projects={projects} activeItemCount={activeItems.length}
        activeCounts={activeCounts} dragProject={drag.project} projectDragOrder={projectDrag.order}
        projectDragSource={projectDrag.source} bookmarkRoots={bookmarkRoots} selectedBookmarkFolder={selectedBookmarkFolder}
        bookmarkBarId={bookmarkBarId} words={words} locale={locale} messages={t} shared={shared}
        onReturnToSidePanel={sidePanel.returnToSidePanelView} onChangeAiMode={changeAiMode}
        onChangeView={changeView} onChangeSection={changeSection}
        onSelectProject={selectProject} onSelectAiFolder={selectAiFolder} onStartProjectDrag={projectDrag.start}
        onSelectBookmarkFolder={id => {
          setView('bookmarks');
          setSection('active');
          setSelectedAiBookmarkFolderId(undefined);
          setBookmarkFolder(id);
          finishSelection();
          setStatusOpen(undefined);
          setMenu(undefined);
        }}
        onSelectAiBookmarkFolder={id => {
          setView('bookmarks');
          setSection('active');
          setBookmarkFolder(undefined);
          setSelectedAiBookmarkFolderId(id);
          finishSelection();
          setStatusOpen(undefined);
          setMenu(undefined);
        }}
        onShowDirectoryMenu={directory.showMenu} onStartCreate={() => setCreating(true)}
      />

      <main className="board-main" inert={Boolean(noteItem)}>
        <BoardTopbar
          searchRef={search} query={query} view={view} mac={isMacPlatform()} messages={t} shared={shared}
          onQueryChange={value => { setQuery(value); if (view === 'bookmarks') setBookmarkFolder(undefined); }}
          onClearSearch={() => { setQuery(''); if (view === 'bookmarks') setBookmarkFolder(undefined); search.current?.focus(); }}
        />

        <section className="board-workspace" aria-labelledby="board-view-title">
          <BoardContextBar
            heading={heading} view={view} section={section} showingDashboard={showingDashboard}
            showingBookmarkTrash={showingBookmarkTrash} canManageGroups={canManageGroups} projectGroups={projectGroups}
            itemCount={items.length} scopedCount={scopedItems.length} bookmarkCount={bookmarkCount}
            trashedItemCount={trashedItems.length} trashedBookmarkCount={trashedBookmarks.length}
            filteredTrashedBookmarkCount={filteredTrashedBookmarks.length} trashRetentionDays={trashRetentionDays}
            readFilter={readFilter} selecting={selecting} busy={busy} selectedIds={selectedIds} activeSelectedIds={activeSelectedIds}
            visibleSelectionItems={visibleSelectionItems} allVisibleSelected={allVisibleSelected}
            projects={projects} menu={menu} activeBoardSort={boardSort === 'domain' ? 'name' : boardSort}
            bookmarkSort={bookmarkSort} aiMode={aiMode}
            canOrganizeBookmarkFolder={canOrganizeBookmarkFolder}
            onStartBookmarkFolderAiOrganize={() => { if (activeBookmarkFolderNode) setAiOrganizingFolder(activeBookmarkFolderNode); }}
            messages={t} shared={shared} onReadFilterChange={setReadFilter} onMenuChange={setMenu}
            onToggleSelectAll={() => setSelected(new Set(allVisibleSelected ? [] : visibleSelectionItems.map(item => item.id)))}
            onToggleSelecting={() => { setSelecting(!selecting); setSelected(new Set()); setMenu(undefined); }}
            onStartCreateGroup={() => setCreatingGroup(true)}
            onChangeDashboardMembership={(ids, included) => void changeDashboardMembership(ids, included)}
            onMoveSelected={targetProjectId => {
              void run(() => moveSavedPages(selectedIds, targetProjectId), t.updated).then(ok => {
                if (ok) finishSelection();
              });
            }}
            onMoveSelectedToGroup={groupId => {
              void run(() => moveSavedPagesToGroup(selectedIds, groupId), t.updated).then(ok => {
                if (ok) finishSelection();
              });
            }}
            onArchiveSelected={() => void archive(selectedIds)}
            onRestoreSelected={() => void (section === 'archive' ? restoreArchived(selectedIds) : showingBookmarkTrash ? restoreBookmarks(selectedBookmarkTrashIds) : restore(selectedIds))}
            onConfirm={setConfirmation}
            onChangeTrashView={next => { if (next !== trashView) { setTrashView(next); finishSelection(); } }}
            onBoardSortChange={setBoardSort} onBookmarkSortChange={setBookmarkSort} onResetSortOnVisible={handleResetSortOnVisible}
          />

          {ready && !loadFailed && view === 'boards' && section === 'active' && aiMode && (
            <BoardAiPerspectiveBar
              locale={locale}
              unsortedCount={unsortedActiveItems.length}
              assignedCount={aiAssignedCount}
              virtualFolderCount={effectiveVirtualFolders.length}
              selectedVirtualFolder={selectedAiFolder}
              loading={aiLensLoading}
              fromCache={aiLensFromCache}
              error={aiLensError}
              adoptingAll={adoptingAll}
              adoptingFolderId={adoptingFolderId}
              onReclassify={() => void loadBoardLens(true)}
              onAdoptAll={() => void adoptAllAiPerspective()}
              onAdoptFolder={folder => void adoptAiVirtualFolder(folder)}
              onOpenSettings={openAiSettings}
            />
          )}

          {loadFailed && (
            <div className="board-empty liquid-glass-card">
              <PopupIcon name="help" /><strong>{t.loadFailed}</strong>
              <button type="button" className="board-secondary-button" onClick={() => { setLoadFailed(false); setRetry(v => v + 1); }}>{t.retry}</button>
            </div>
          )}
          {!ready && !loadFailed && <div className="board-empty liquid-glass-card" role="status"><span className="board-loader" />{t.loading}</div>}

          {ready && section !== 'trash' && view === 'bookmarks' && aiMode && (
            <BoardAiBookmarkView
              roots={bookmarkRoots}
              looseBookmarks={bookmarkLensScope.looseBookmarks}
              existingFolders={bookmarkLensScope.existingFolders}
              plan={aiBookmarkLensPlan}
              consentGranted={aiBookmarkConsent === 'granted'}
              loading={aiBookmarkLensLoading}
              fromCache={aiBookmarkLensFromCache}
              error={aiBookmarkLensError}
              selectedFolderId={selectedBookmarkFolder}
              selectedAiFolderId={selectedAiBookmarkFolder?.id}
              words={words}
              bookmarkSort={bookmarkSort}
              saved={savedByUrl}
              locale={locale}
              shared={shared}
              onSelectFolder={id => { setSelectedAiBookmarkFolderId(undefined); setBookmarkFolder(id); }}
              onSelectAiFolder={id => { setBookmarkFolder(undefined); setSelectedAiBookmarkFolderId(id); }}
              onReclassify={() => void loadBookmarkLens(true)}
              onRequestOrganize={() => setBookmarkConsentDialogOpen(true)}
              onOpenSettings={openAiSettings}
              onOpenUrl={sidePanel.openUrl}
              onAddBookmarkToBoard={bookmark => void addBookmarkToBoard(bookmark)}
            />
          )}

          {ready && section !== 'trash' && view === 'bookmarks' && !aiMode && (
            <BrowserBookmarks
              locale={locale} messages={shared} saved={savedByUrl} words={words} sort={boardSort}
              bookmarkSort={bookmarkSort} currentKey={null}
              folderId={words.length ? selectedBookmarkFolder : (selectedBookmarkFolder ?? bookmarkBarId)}
              onRootsChange={updateBookmarkRoots}
              board={{ onSelectFolder: setBookmarkFolder, onFolderMoved: () => setFeedback({ text: t.bookmarkFolderMoved }) }}
              onAddBookmarkToBoard={bookmark => void addBookmarkToBoard(bookmark)} onEditBookmark={setEditingBookmark}
              onDeleteBookmark={bookmark => setConfirmation({ kind: 'trash-bookmark', bookmark, title: bookmark.title })}
              onVisibleCountChange={setBookmarkCount} onOpen={sidePanel.openUrl} onClear={clearFilters}
              onCurrentBookmarkChange={ignoreCurrentBookmark} onError={() => setFeedback({ text: t.updateFailed, error: true })}
            />
          )}

          {showingBookmarkTrash && (
            <BoardBookmarkTrashList
              ready={ready} loadFailed={loadFailed} entries={filteredTrashedBookmarks} hasQuery={words.length > 0}
              locale={locale} messages={t} shared={shared} selecting={selecting} selected={selected} busy={busy}
              onClearFilters={clearFilters} onToggleSelect={toggleSelected} onOpenUrl={sidePanel.openUrl}
              onRestoreBookmark={id => void restoreBookmarks([id])}
              onConfirmPermanentDelete={entry => setConfirmation({ kind: 'permanent-bookmark', ids: [entry.id], title: entry.title })}
            />
          )}

          {!showingBookmarkTrash && (section === 'trash' || view === 'boards') && (
            <BoardGrid
              ready={ready} loadFailed={loadFailed} items={gridItems} notes={notes} projectNames={names} locale={locale}
              messages={t} section={section} category={category} showingDashboard={showingDashboard}
              canManageGroups={showProjectGroups} readOnlyGroups={aiMode} projectGroups={projectGroups} hasFilters={hasFilters}
              trashRetentionDays={trashRetentionDays} selecting={selecting} selected={selected} statusOpen={statusOpen}
              busy={busy} disableDrag={aiMode} batchKey={batchKey} gridRef={drag.grid} dragPreview={drag.preview}
              draggedItem={drag.draggedItem} dragGroupDrop={drag.groupDrop}
              onCloseStatus={handleCloseStatus} onClearFilters={clearFilters}
              onSelectAllProjects={() => { clearFilters(); selectProject('all'); }}
              groupActions={{
                onToggleCollapse: group => { void run(() => setBoardGroupCollapsed(group.id, !group.collapsed)); },
                onRenameInline: async (groupId, name) => {
                  await renameBoardGroup(groupId, name);
                  setFeedback({ text: t.groupUpdated });
                },
                onShiftOrder: (groupId, direction) => { void run(() => shiftBoardGroupOrder(groupId, direction)); },
                onShowMenu: directory.showMenu,
                onDelete: (event, group) => directory.openAction(event.currentTarget, { kind: 'group', id: group.id, title: group.name }, 'delete'),
              }}
              actions={{
                open: sidePanel.openItem, openNote: sidePanel.openNote, toggleSelect: toggleSelected, edit: setEditingItem,
                toggleStatus: item => setStatusOpen(current => (current === item.id ? undefined : item.id)),
                readState: (state, item) => { setStatusOpen(undefined); void run(() => setSavedPageReadState(item.id, state)); },
                dragPointerDown: (event, item) => {
                  if (aiMode) return;
                  ghost.recordPointer(event.clientX, event.clientY);
                  const draggedIds = selecting && selected.has(item.id) && selectedIds.length > 0 ? selectedIds : [item.id];
                  drag.start(event, item, { ids: draggedIds, canReorder: boardSort === 'custom' });
                },
                archive: item => { void archive([item.id]); },
                removeFromDashboard: item => { void changeDashboardMembership([item.id], false); },
                deleteItem: item => setConfirmation({ kind: 'trash', ids: [item.id], title: item.title }),
                restore: item => { void (section === 'trash' ? restore([item.id]) : restoreArchived([item.id])); },
                permanentDelete: item => setConfirmation({ kind: 'permanent', ids: [item.id], title: item.title }),
              }}
            />
          )}
        </section>
      </main>

      <BoardDialogs
        view={view} locale={locale} messages={t} busy={busy} projects={projects} boardGroups={boardGroups}
        currentProjectId={projectId} bookmarkBarId={bookmarkBarId}
        bookmarkRoots={bookmarkRoots} feedback={feedback} directory={directory} creating={creating} creatingGroup={creatingGroup}
        editingItem={editingItem} editingBookmark={editingBookmark} confirmation={confirmation}
        restoreTarget={restoreTarget} noteItem={noteItem} note={noteItem ? notes.get(noteItem.id) : undefined} run={run}
        onSetFeedback={setFeedback} onRestoreItems={restore} onRestoreArchived={restoreArchived}
        onRestoreBookmarks={restoreBookmarks} onCloseCreate={() => setCreating(false)} onCloseCreateGroup={() => setCreatingGroup(false)}
        onSelectBookmarkFolder={setBookmarkFolder} onSelectProject={selectProject}
        onCloseEditItem={() => setEditingItem(undefined)} onCloseEditBookmark={() => setEditingBookmark(undefined)}
        onCloseConfirmation={() => setConfirmation(undefined)}
        onAfterTrashItems={() => { if (selecting) finishSelection(); else setSelected(new Set()); }}
        onAfterPurge={() => { setNoteId(undefined); finishSelection(); }}
        onCloseRestoreTarget={() => setRestoreTarget(undefined)} onCloseNote={sidePanel.closeNote} onOpenUrl={sidePanel.openUrl}
      />

      {bookmarkConsentDialogOpen && (
        <PopupDialog
          id="ai-bookmark-consent-dialog"
          title={lensT.bookmarkConsentTitle}
          closeLabel={t.close}
          busy={false}
          onClose={() => {
            setBookmarkConsentDialogOpen(false);
            setAiBookmarkConsent(prev => (prev === 'granted' ? prev : 'declined'));
          }}
        >
          <div className="popup-dialog-field" data-testid="ai-bookmark-consent-dialog">
            <div className="ai-folder-warning-box" role="alert">
              <p className="ai-folder-warning-lead">{lensT.bookmarkConsentBody}</p>
            </div>
          </div>
          <DialogFooter
            cancelLabel={lensT.bookmarkConsentDecline}
            submitLabel={lensT.bookmarkConsentConfirm}
            busy={false}
            onCancel={() => {
              setBookmarkConsentDialogOpen(false);
              setAiBookmarkConsent(prev => (prev === 'granted' ? prev : 'declined'));
            }}
            onConfirm={() => void confirmAiBookmarkConsent()}
          />
        </PopupDialog>
      )}

      {aiOrganizingFolder && (
        <BookmarkFolderAiModal
          folder={aiOrganizingFolder}
          locale={locale}
          messages={t}
          onClose={() => setAiOrganizingFolder(undefined)}
          onOpenSettings={openAiSettings}
          onApplied={({ movedCount, createdCount, undo }) => {
            setAiOrganizingFolder(undefined);
            void fetchBrowserBookmarkRoots().then(roots => { if (mountedRef.current && roots) setBookmarkRoots(roots); });
            setFeedback(undefined);
            setLensToast({
              text: t.aiFolderApplied(movedCount, createdCount),
              undo: undo.moves.length > 0 || undo.createdFolderIds.length > 0
                ? { kind: 'bookmark-folder', snapshot: undo }
                : undefined,
            });
          }}
        />
      )}

      {lensToast && (
        <AiLensToast
          toast={lensToast}
          busy={lensUndoing}
          inert={Boolean(noteItem)}
          undoLabel={lensT.undo}
          closeLabel={t.close}
          onUndo={() => void undoAiLensAdopt()}
          onDismiss={dismissLensToast}
        />
      )}

      <BoardDragGhost
        controller={ghost} draggedItem={drag.draggedItem} dragCount={drag.preview?.ids.length ?? 1}
        draggedBookmark={bookmarkDrag?.dragged} draggedProject={projects.find(p => p.id === projectDrag.source)}
        projectPointer={projectDrag.pointer} bookmarkPointer={bookmarkDrag?.pointer} messages={t}
      />
    </div>
  );
}
