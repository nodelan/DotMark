import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import {
  collectLooseRootBookmarksAndFolders, computeBoardLensFingerprint,
  computeBookmarkLensFingerprint, getAiBookmarkLensConsent, getCachedBoardLens,
  getLatestCachedBoardLens, getLatestCachedBookmarkLens, getPrivateBookmarkFolderIds, getPrivateProjectIds,
  isBookmarkFolderPrivate, setAiBookmarkLensConsent,
  setPrivateBookmarkFolder, setPrivateProject,
  type AiBoardLensItemInput, type AiBoardLensPlan, type AiBoardLensProjectInput, type AiBoardLensVirtualFolder,
  type AiBoardLensVirtualGroup, type AiBookmarkLensFolderInput, type AiBookmarkLensItemInput, type AiBookmarkLensPlan,
  type AiOrganizeBoardMove, type AiOrganizeBoardPlan, type AiProjectGroupMove, type AiProjectGroupPlan,
} from '../core/ai';
import { hasPrivateBookmarkDescendant } from '../core/ai/bookmark-lens';
import { restoreTrashedBookmarks } from '../core/bookmark-trash';
import { db } from '../core/db/database';
import {
  archiveSavedPages, createProject, listProjects, moveProjectOrder, moveSavedPages,
  moveSavedPagesOrder, moveSavedPagesToGroup, renameBoardGroup, restoreSavedPages, setBoardGroupCollapsed,
  setSavedPageReadState, setSavedPagesDashboard, shiftBoardGroupOrder, sortSavedPages, trashProject, webUrl,
} from '../core/db/library';
import type { BoardGroup, Item, Note, Project, Sort } from '../core/db/types';
import { canonicalKey } from '../core/lateron/url';
import {
  filterVisibleBoardItems, filterVisibleTrashedBookmarks, isBookmarkFolderLocked,
  isProjectLocked, isTrashedBookmarkLocked, lockPrivacyMode,
} from '../core/privacy-lock';
import { matchesItemWords, tokenizeQuery } from '../core/search';
import { BoardAiBookmarkView } from './ai-bookmark-lens-view';
import type { AiOrganizeModalState } from './ai-organize-modal';
import { BoardAiPerspectiveBar, resolveAiLensErrorMessage, type BoardAiLensError } from './board-ai-lens';
import { boardAiLensMessages } from './board-ai-lens-messages';
import { BoardAiTreeModal } from './board-ai-tree-modal';
import {
  BookmarkFolderAiModal, undoBookmarkFolderOrganization, type BookmarkFolderAiUndoSnapshot,
} from './bookmark-folder-ai-modal';
import type { BoardSection } from './board-card';
import { BoardDialogs, BoardDragGhost, useBoardDirectoryMenu, useBoardDragGhost } from './board-dialogs';
import type { DirectoryAction, DirectoryAnchor } from './board-directory-menu';
import { DASHBOARD_DROP, useBoardCardDrag, useProjectOrderDrag } from './board-drag';
import {
  BoardBookmarkTrashList, BoardGrid, filterTrashedBookmarks, saveBookmarkToBoard, useTrashedBookmarks,
} from './board-grid';
import { boardMessages } from './board-messages';
import { BoardSidebar, useBoardSidePanel } from './board-sidebar';
import { BoardContextBar, BoardTopbar, computeBoardHeading, type BoardBreadcrumb } from './board-toolbar';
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
  listenEvents, matchesBoardCategory, reconcileItemsArray, useAutoDismiss, useBusyTask, useLibraryMeta,
  useLiveSubscription, useMountedRef, useSettingsDocumentSync, type BoardCategory,
} from './library-hooks';
import { browserLanguage, messages } from './messages';
import { isMacPlatform, LockIcon, PopupIcon } from './popup-parts';
import { privacyLockMessages } from './privacy-lock-messages';
import { PrivacyUnlockModal, usePrivacyLockStatus } from './privacy-lock-modal';

export { BOARD_BATCH_STEP, BOARD_INITIAL_BATCH_SIZE } from './board-grid';
export { computeActiveItemCounts, getBoardItemHaystack, reconcileNotesMap } from './board-types';

const EMPTY_PROJECTS: Project[] = [];
const EMPTY_GROUPS: BoardGroup[] = [];
const EMPTY_ITEMS: Item[] = [];
const EMPTY_LENS_ITEMS: AiBoardLensItemInput[] = [];
const EMPTY_LENS_PROJECTS: AiBoardLensProjectInput[] = [];
const EMPTY_BOOKMARK_LENS_SCOPE: {
  looseBookmarks: AiBookmarkLensItemInput[];
  existingFolders: AiBookmarkLensFolderInput[];
} = { looseBookmarks: [], existingFolders: [] };
const AI_PERSPECTIVE_SCOPE_KEY = 'ai-perspective';
const AI_INBOX_CLASSIFY_SCOPE_KEY = 'ai-inbox-classify';
const AI_BOOKMARK_PERSPECTIVE_SCOPE_KEY = 'ai-bookmarks-perspective';
const ignoreCurrentBookmark = () => {};

function setsEqualStrings(a: ReadonlySet<string>, b: readonly string[]): boolean {
  if (a.size !== b.length) return false;
  for (const id of b) if (!a.has(id)) return false;
  return true;
}

function buildBoardLensItems(
  activeItems: readonly Item[],
  unsortedActiveItems: readonly Item[],
  boardGroups: readonly BoardGroup[],
  existingProjectIds: ReadonlySet<string>,
  privateProjectIds: ReadonlySet<string>,
): AiBoardLensItemInput[] {
  const groupCountByProject = new Map<string, number>();
  for (const group of boardGroups) {
    groupCountByProject.set(group.projectId, (groupCountByProject.get(group.projectId) ?? 0) + 1);
  }
  const ungroupedByProject = new Map<string, Item[]>();
  for (const item of activeItems) {
    if (item.projectId && !item.groupId && existingProjectIds.has(item.projectId) && !privateProjectIds.has(item.projectId)) {
      const list = ungroupedByProject.get(item.projectId) ?? [];
      list.push(item);
      ungroupedByProject.set(item.projectId, list);
    }
  }
  const eligibleProjectItems: Item[] = [];
  for (const [pid, list] of ungroupedByProject) {
    if ((groupCountByProject.get(pid) ?? 0) > 0 || list.length >= 2) {
      eligibleProjectItems.push(...list);
    }
  }
  return [...unsortedActiveItems, ...eligibleProjectItems].map(item => ({
    id: item.id,
    title: item.title,
    url: item.url,
    summary: item.summary,
    projectId: item.projectId,
    readState: item.readState,
    updatedAt: item.updatedAt,
  }));
}

function buildBoardLensProjects(
  publicProjects: readonly Project[],
  boardGroups: readonly BoardGroup[],
): AiBoardLensProjectInput[] {
  const groupsByProject = new Map<string, Array<{ id: string; name: string }>>();
  for (const group of boardGroups) {
    const list = groupsByProject.get(group.projectId) ?? [];
    list.push({ id: group.id, name: group.name });
    groupsByProject.set(group.projectId, list);
  }
  return publicProjects.map(project => {
    const groups = groupsByProject.get(project.id);
    return {
      id: project.id,
      name: project.name,
      ...(project.description ? { description: project.description } : {}),
      ...(groups?.length ? { groups } : {}),
    };
  });
}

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

async function requestProjectGroups(message: {
  type: 'DOTMARK_AI_GROUP_PROJECT';
  projectId: string;
  projectName: string;
  items: Array<{ id: string; title: string; url: string; summary: string }>;
  groups: Array<{ id: string; name: string }>;
}): Promise<{ ok: true; data: AiProjectGroupPlan } | { ok: false; error: string; detail?: string }> {
  const send = chrome.runtime?.sendMessage;
  if (typeof send !== 'function') return { ok: false, error: 'AI_UNAVAILABLE' };
  const reply = await send(message);
  if (reply && typeof reply === 'object' && 'ok' in reply) {
    const rec = reply as { ok?: unknown; data?: unknown; error?: unknown; detail?: unknown };
    if (rec.ok === true && rec.data && typeof rec.data === 'object') {
      return { ok: true, data: rec.data as AiProjectGroupPlan };
    }
    return {
      ok: false,
      error: typeof rec.error === 'string' && rec.error ? rec.error : 'AI_INVALID_RESPONSE',
      detail: typeof rec.detail === 'string' && rec.detail ? rec.detail : undefined,
    };
  }
  return { ok: false, error: 'AI_INVALID_RESPONSE' };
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

type PendingPrivacyAction =
  | { kind: 'enter-project'; projectId: string; targetName: string }
  | { kind: 'enter-bookmark-folder'; folderId: string; targetName: string }
  | { kind: 'expand-bookmark-folder'; folderId: string; targetName: string; onExpand: () => void }
  | { kind: 'directory-action'; anchor: DirectoryAnchor; action: DirectoryAction; targetName: string }
  | { kind: 'add-bookmark-to-board'; bookmark: BrowserBookmarkItem; targetName?: string };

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
  const [privateBookmarkFolderIds, setPrivateBookmarkFolderIds] = useState<ReadonlySet<string>>(() => new Set());
  const [privateProjectIds, setPrivateProjectIds] = useState<ReadonlySet<string>>(() => new Set());
  const [pendingPrivacyAction, setPendingPrivacyAction] = useState<PendingPrivacyAction>();
  const { status: privacyLockStatus, locked: isPrivacyLocked } = usePrivacyLockStatus();
  const [aiOrganizingFolder, setAiOrganizingFolder] = useState<chrome.bookmarks.BookmarkTreeNode>();
  const [inboxClassifyModal, setInboxClassifyModal] = useState<AiOrganizeModalState>();
  const [inboxClassifyApplying, setInboxClassifyApplying] = useState(false);
  const [inboxClassifyError, setInboxClassifyError] = useState<string>();
  const [aiVirtualGroupCollapsed, setAiVirtualGroupCollapsed] = useState<Record<string, boolean>>({});
  const [lensToast, setLensToast] = useState<AiLensToastState>();
  const [lensUndoing, setLensUndoing] = useState(false);

  const search = useRef<HTMLInputElement>(null);
  const lensSeqRef = useRef(0);
  const bookmarkLensSeqRef = useRef(0);
  const inboxClassifySeqRef = useRef(0);
  const inboxClassifyGroupsRef = useRef<Record<string, string>>({});
  const aiLensPlanRef = useRef<AiBoardLensPlan | null>(null);
  const aiBookmarkLensPlanRef = useRef<AiBookmarkLensPlan | null>(null);
  const inboxClassifyCacheRef = useRef<{ fingerprint: string; plan: AiBoardLensPlan } | null>(null);
  const mountedRef = useMountedRef();
  const onLoadError = useCallback(() => setLoadFailed(true), []);
  const { busy, busyRef, run: runBusy } = useBusyTask();
  const meta = useLibraryMeta({ retry, onError: onLoadError });
  const projects = meta?.projects ?? EMPTY_PROJECTS;
  const boardGroups = meta?.boardGroups ?? EMPTY_GROUPS;
  const aiVerified = meta?.aiVerified ?? false;
  const ready = Boolean(meta) && allItems !== undefined;

  useLiveSubscription(() => db.items.toArray(), [retry], {
    onNext: value => {
      setAllItems(prev => reconcileItemsArray(prev, value));
      setLoadFailed(false);
    },
    onError: onLoadError,
  });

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
  const visibleActiveItems = useMemo(
    () => filterVisibleBoardItems(activeItems, privateProjectIds, isPrivacyLocked),
    [activeItems, privateProjectIds, isPrivacyLocked],
  );
  const visibleArchivedItems = useMemo(
    () => filterVisibleBoardItems(archivedItems, privateProjectIds, isPrivacyLocked),
    [archivedItems, privateProjectIds, isPrivacyLocked],
  );
  const visibleTrashedItems = useMemo(
    () => filterVisibleBoardItems(trashedItems, privateProjectIds, isPrivacyLocked),
    [trashedItems, privateProjectIds, isPrivacyLocked],
  );
  const visibleSavedByUrl = useMemo(
    () => (isPrivacyLocked && privateProjectIds.size > 0
      ? new Map(visibleActiveItems.map(item => [item.canonicalKey, item]))
      : savedByUrl),
    [isPrivacyLocked, privateProjectIds.size, savedByUrl, visibleActiveItems],
  );
  const visibleArchivedByUrl = useMemo(
    () => (isPrivacyLocked && privateProjectIds.size > 0
      ? new Map(visibleArchivedItems.map(item => [item.canonicalKey, item]))
      : archivedByUrl),
    [archivedByUrl, isPrivacyLocked, privateProjectIds.size, visibleArchivedItems],
  );
  const visibleTrashedByUrl = useMemo(
    () => (isPrivacyLocked && privateProjectIds.size > 0
      ? new Map(visibleTrashedItems.map(item => [item.canonicalKey, item]))
      : trashedByUrl),
    [isPrivacyLocked, privateProjectIds.size, trashedByUrl, visibleTrashedItems],
  );
  const visibleTrashedBookmarks = useMemo(
    () => (isPrivacyLocked && privateBookmarkFolderIds.size > 0 && !bookmarkRoots
      ? []
      : filterVisibleTrashedBookmarks(trashedBookmarks, bookmarkRoots, privateBookmarkFolderIds, isPrivacyLocked)),
    [bookmarkRoots, isPrivacyLocked, privateBookmarkFolderIds, trashedBookmarks],
  );
  const activeCounts = useMemo(() => {
    const visibleCounts = computeActiveItemCounts(visibleActiveItems);
    if (!isPrivacyLocked) return visibleCounts;
    const allCounts = computeActiveItemCounts(activeItems);
    return { ...visibleCounts, byProject: allCounts.byProject };
  }, [activeItems, isPrivacyLocked, visibleActiveItems]);
  const sectionItems = section === 'archive'
    ? visibleArchivedItems
    : section === 'trash'
      ? visibleTrashedItems
      : visibleActiveItems;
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
  const activeItemById = useMemo(() => new Map(activeItems.map(item => [item.id, item])), [activeItems]);
  const {
    effectiveExistingAssignments,
    effectiveExistingGroupAssignments,
    effectiveProjectGroupAssignments,
    effectiveVirtualGroupsByProject,
    aiVirtualGroupItemMap,
    aiAssignedCountsByProject,
    effectiveVirtualFolders,
    aiVirtualFolderNameByItemId,
    aiAssignedCount,
  } = useMemo(() => {
    const existingMap = new Map<string, string>();
    const existingGroupMap = new Map<string, string>();
    const projectGroupMap = new Map<string, string>();
    const virtualGroupsByProject = new Map<string, AiBoardLensVirtualGroup[]>();
    const vgItemMap = new Map<string, string>();
    const countsByProject = new Map<string, number>();
    const folders: AiBoardLensVirtualFolder[] = [];
    const folderNameByItem = new Map<string, string>();
    const assigned = new Set<string>();

    if (aiMode && aiLensPlan) {
      for (const [itemId, targetProjectId] of Object.entries(aiLensPlan.existingAssignments)) {
        if (!unsortedActiveIds.has(itemId) || !existingProjectIds.has(targetProjectId) || privateProjectIds.has(targetProjectId)) continue;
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

      for (const [itemId, targetGroupId] of Object.entries(aiLensPlan.projectGroupAssignments ?? {})) {
        const liveItem = activeItemById.get(itemId);
        const group = boardGroupById.get(targetGroupId);
        if (!liveItem || !liveItem.projectId || privateProjectIds.has(liveItem.projectId) || liveItem.groupId || !group || group.projectId !== liveItem.projectId) continue;
        projectGroupMap.set(itemId, group.id);
      }

      for (const vg of aiLensPlan.virtualGroups ?? []) {
        if (!existingProjectIds.has(vg.projectId) || privateProjectIds.has(vg.projectId)) continue;
        const validIds: string[] = [];
        const seen = new Set<string>();
        for (const itemId of vg.itemIds) {
          if (seen.has(itemId) || vgItemMap.has(itemId)) continue;
          const liveItem = activeItemById.get(itemId);
          if (!liveItem) continue;
          const isOwnUngrouped = liveItem.projectId === vg.projectId && !liveItem.groupId && !projectGroupMap.has(itemId);
          const isProjectedHere = liveItem.projectId === null && existingMap.get(itemId) === vg.projectId && !existingGroupMap.has(itemId);
          if (!isOwnUngrouped && !isProjectedHere) continue;
          seen.add(itemId);
          validIds.push(itemId);
        }
        if (validIds.length >= 2) {
          for (const itemId of validIds) vgItemMap.set(itemId, vg.id);
          const list = virtualGroupsByProject.get(vg.projectId) ?? [];
          list.push({ ...vg, itemIds: validIds });
          virtualGroupsByProject.set(vg.projectId, list);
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
      effectiveProjectGroupAssignments: projectGroupMap,
      effectiveVirtualGroupsByProject: virtualGroupsByProject,
      aiVirtualGroupItemMap: vgItemMap,
      aiAssignedCountsByProject: countsByProject,
      effectiveVirtualFolders: folders,
      aiVirtualFolderNameByItemId: folderNameByItem,
      aiAssignedCount: assigned.size,
    };
  }, [activeItemById, aiMode, aiLensPlan, boardGroupById, existingProjectIds, privateProjectIds, unsortedActiveIds]);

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

  const aiRemainingInboxCount = Math.max(0, unsortedActiveIds.size - aiAssignedCount);

  useEffect(() => {
    if (selectedAiFolderId && !selectedAiFolder) {
      setSelectedAiFolderId(undefined);
    }
  }, [selectedAiFolder, selectedAiFolderId]);

  useEffect(() => {
    if (
      aiMode
      && view === 'boards'
      && section === 'active'
      && !selectedAiFolderId
      && category === null
      && !aiLensLoading
      && aiRemainingInboxCount === 0
    ) {
      setCategory('all');
    }
  }, [aiLensLoading, aiMode, aiRemainingInboxCount, category, section, selectedAiFolderId, view]);

  const scopedItems = useMemo(() => sectionItems.filter(item => {
    if (isProjectLocked(item.projectId, privateProjectIds, isPrivacyLocked)) return false;
    if (section === 'active') {
      if (aiMode && view === 'boards') {
        if (selectedAiFolderItemIds) {
          if (!selectedAiFolderItemIds.has(item.id)) return false;
        } else if (category === 'dashboard') {
          if (!item.inDashboard) return false;
        } else if (category === null) {
          if (item.projectId !== null || effectiveExistingAssignments.has(item.id) || aiVirtualFolderNameByItemId.has(item.id)) return false;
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
    aiMode, aiVirtualFolderNameByItemId, category, effectiveExistingAssignments, isPrivacyLocked, locale,
    names, privateProjectIds, section, sectionItems, selectedAiFolderItemIds, view, words,
  ]);
  const items = useMemo(
    () => sortSavedPages(scopedItems.filter(item => section !== 'active' || !readFilter || item.readState === readFilter), boardSort, locale),
    [scopedItems, section, readFilter, boardSort, locale],
  );
  const filteredTrashedBookmarks = useMemo(() => filterTrashedBookmarks(visibleTrashedBookmarks, words, locale), [visibleTrashedBookmarks, words, locale]);

  const projectId = typeof category === 'object' ? category?.projectId : undefined;
  const showingDashboard = section === 'active' && view === 'boards' && !selectedAiFolder && category === 'dashboard';
  const showProjectGroups = section === 'active' && view === 'boards' && Boolean(projectId) && !selectedAiFolder;
  const canManageGroups = showProjectGroups && !aiMode;
  const projectGroups = useMemo(
    () => (showProjectGroups ? boardGroups.filter(group => group.projectId === projectId) : EMPTY_GROUPS),
    [boardGroups, showProjectGroups, projectId],
  );
  const { gridProjectGroups, aiVirtualGroupIds } = useMemo(() => {
    const idSet = new Set<string>();
    if (!aiMode || !showProjectGroups || !projectId) {
      return { gridProjectGroups: projectGroups, aiVirtualGroupIds: idSet };
    }
    const virtuals = effectiveVirtualGroupsByProject.get(projectId) ?? [];
    if (!virtuals.length) return { gridProjectGroups: projectGroups, aiVirtualGroupIds: idSet };
    const synthesized: BoardGroup[] = virtuals.map((vg, idx) => {
      idSet.add(vg.id);
      return {
        id: vg.id,
        projectId,
        name: vg.name,
        sortOrder: projectGroups.length + idx + 1,
        collapsed: Boolean(aiVirtualGroupCollapsed[vg.id]),
        createdAt: 0,
        updatedAt: 0,
        deletedAt: null,
      };
    });
    return { gridProjectGroups: [...projectGroups, ...synthesized], aiVirtualGroupIds: idSet };
  }, [aiMode, aiVirtualGroupCollapsed, effectiveVirtualGroupsByProject, projectGroups, projectId, showProjectGroups]);

  const ungroupedProjectItems = useMemo(
    () => (projectId && !aiMode ? activeItems.filter(item => item.projectId === projectId && !item.groupId) : EMPTY_ITEMS),
    [activeItems, aiMode, projectId],
  );
  const gridItems = useMemo(() => {
    if (!aiMode || !showProjectGroups || !projectId) return items;
    if (
      effectiveExistingGroupAssignments.size === 0
      && effectiveProjectGroupAssignments.size === 0
      && aiVirtualGroupItemMap.size === 0
    ) return items;
    return items.map(item => {
      if (item.projectId === null) {
        const projectedGroupId = effectiveExistingGroupAssignments.get(item.id)
          ?? aiVirtualGroupItemMap.get(item.id)
          ?? null;
        return item.groupId === projectedGroupId ? item : { ...item, groupId: projectedGroupId };
      }
      if (item.projectId === projectId && !item.groupId) {
        const projectedGroupId = effectiveProjectGroupAssignments.get(item.id)
          ?? aiVirtualGroupItemMap.get(item.id)
          ?? null;
        return projectedGroupId ? { ...item, groupId: projectedGroupId } : item;
      }
      return item;
    });
  }, [aiMode, aiVirtualGroupItemMap, effectiveExistingGroupAssignments, effectiveProjectGroupAssignments, items, projectId, showProjectGroups]);
  const hasFilters = words.length > 0 || readFilter !== undefined;
  const currentBookmarkFolder = bookmarkFolderLabel(bookmarkRoots ?? [], bookmarkFolder);
  const selectedBookmarkFolder = currentBookmarkFolder === undefined ? undefined : bookmarkFolder;
  const bookmarkLensScope = useMemo(
    () => (aiMode && view === 'bookmarks'
      ? collectLooseRootBookmarksAndFolders(bookmarkRoots ?? [], privateBookmarkFolderIds)
      : EMPTY_BOOKMARK_LENS_SCOPE),
    [aiMode, bookmarkRoots, privateBookmarkFolderIds, view],
  );
  const selectedAiBookmarkFolder = aiMode && view === 'bookmarks' && selectedAiBookmarkFolderId
    ? aiBookmarkLensPlan?.virtualFolders.find(folder => folder.id === selectedAiBookmarkFolderId)
    : undefined;
  const activeBookmarkFolderNode = useMemo(() => {
    if (view !== 'bookmarks' || section !== 'active' || aiMode || !aiVerified) return undefined;
    const targetId = selectedBookmarkFolder ?? bookmarkBarId;
    if (isBookmarkFolderPrivate(bookmarkRoots, targetId, privateBookmarkFolderIds)) return undefined;
    const node = findBookmarkFolderNode(bookmarkRoots, targetId);
    if (!node || node.unmodifiable) return undefined;
    return (node.children ?? []).some(child => child.url !== undefined && Boolean(webUrl(child.url))) ? node : undefined;
  }, [aiMode, aiVerified, bookmarkBarId, bookmarkRoots, privateBookmarkFolderIds, section, selectedBookmarkFolder, view]);
  const canOrganizeBookmarkFolder = view === 'bookmarks' && section === 'active' && !aiMode && aiVerified && Boolean(activeBookmarkFolderNode);
  const showingBookmarkTrash = section === 'trash' && trashView === 'bookmarks';

  useEffect(() => {
    if (!showingBookmarkTrash || !isPrivacyLocked || privateBookmarkFolderIds.size === 0 || bookmarkRoots) return;
    let active = true;
    void fetchBrowserBookmarkRoots().then(roots => {
      if (active && mountedRef.current && roots) setBookmarkRoots(roots);
    });
    return () => { active = false; };
  }, [bookmarkRoots, isPrivacyLocked, mountedRef, privateBookmarkFolderIds.size, showingBookmarkTrash]);
  const heading = computeBoardHeading({
    section, view, category, showingDashboard, showingBookmarkTrash,
    currentProjectName: projects.find(p => p.id === projectId)?.name,
    currentBookmarkFolder, aiVirtualFolderName: selectedAiFolder?.name,
    aiBookmarkFolderName: selectedAiBookmarkFolder?.name,
    hasWords: words.length > 0, messages: t, shared,
  });

  const headingBreadcrumbs = useMemo<BoardBreadcrumb[] | undefined>(() => {
    if (section === 'trash' || view !== 'bookmarks') return undefined;
    const findTrail = (folderId: string | undefined): Array<{ id: string; title: string }> => {
      if (!bookmarkRoots?.length || !folderId) return [];
      const walk = (
        nodes: readonly chrome.bookmarks.BookmarkTreeNode[],
        trail: Array<{ id: string; title: string }>,
      ): Array<{ id: string; title: string }> | undefined => {
        for (const node of nodes) {
          if (node.url !== undefined) continue;
          const next = [...trail, { id: node.id, title: node.title.trim() || node.id }];
          if (node.id === folderId) return next;
          if (node.children?.length) {
            const found = walk(node.children, next);
            if (found) return found;
          }
        }
        return undefined;
      };
      for (const root of bookmarkRoots) {
        if (root.url !== undefined) continue;
        if (root.id === folderId) return [];
        const found = walk(root.children ?? [], []);
        if (found) return found;
      }
      return [];
    };

    if (aiMode) {
      if (selectedAiBookmarkFolder) {
        const parentTrail = findTrail(selectedAiBookmarkFolder.parentFolderId);
        return [
          {
            id: 'root',
            label: shared.bookmarks,
            onClick: () => { setSelectedAiBookmarkFolderId(undefined); setBookmarkFolder(undefined); },
          },
          ...parentTrail.map(node => ({
            id: node.id,
            label: node.title,
            onClick: () => { setSelectedAiBookmarkFolderId(undefined); setBookmarkFolder(node.id); },
          })),
          { id: selectedAiBookmarkFolder.id, label: selectedAiBookmarkFolder.name },
        ];
      }
      if (selectedBookmarkFolder) {
        const trail = findTrail(selectedBookmarkFolder);
        const folders = trail.length > 0
          ? trail
          : currentBookmarkFolder ? [{ id: selectedBookmarkFolder, title: currentBookmarkFolder }] : [];
        if (folders.length === 0) return undefined;
        return [
          {
            id: 'root',
            label: shared.bookmarks,
            onClick: () => { setSelectedAiBookmarkFolderId(undefined); setBookmarkFolder(undefined); },
          },
          ...folders.map((node, index) => (
            index < folders.length - 1
              ? {
                id: node.id,
                label: node.title,
                onClick: () => { setSelectedAiBookmarkFolderId(undefined); setBookmarkFolder(node.id); },
              }
              : { id: node.id, label: node.title }
          )),
        ];
      }
      return undefined;
    }

    if (selectedBookmarkFolder && selectedBookmarkFolder !== bookmarkBarId) {
      const trail = findTrail(selectedBookmarkFolder);
      if (trail.length === 0) return undefined;
      return [
        {
          id: 'root',
          label: shared.bookmarks,
          onClick: () => setBookmarkFolder(bookmarkBarId),
        },
        ...trail.map((node, index) => (
          index < trail.length - 1
            ? { id: node.id, label: node.title, onClick: () => setBookmarkFolder(node.id) }
            : { id: node.id, label: node.title }
        )),
      ];
    }
    return undefined;
  }, [aiMode, bookmarkBarId, bookmarkRoots, currentBookmarkFolder, section, selectedAiBookmarkFolder, selectedBookmarkFolder, shared.bookmarks, view]);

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
  const publicProjects = useMemo(
    () => projects.filter(project => !privateProjectIds.has(project.id)),
    [privateProjectIds, projects],
  );
  const needBoardLensMemo = aiVerified && (aiMode || Boolean(inboxClassifyModal));
  const lensItems = useMemo<AiBoardLensItemInput[]>(
    () => (needBoardLensMemo
      ? buildBoardLensItems(activeItems, unsortedActiveItems, boardGroups, existingProjectIds, privateProjectIds)
      : EMPTY_LENS_ITEMS),
    [activeItems, boardGroups, existingProjectIds, needBoardLensMemo, privateProjectIds, unsortedActiveItems],
  );
  const lensProjects = useMemo<AiBoardLensProjectInput[]>(
    () => (needBoardLensMemo ? buildBoardLensProjects(publicProjects, boardGroups) : EMPTY_LENS_PROJECTS),
    [boardGroups, needBoardLensMemo, publicProjects],
  );
  const lensFingerprint = useMemo(
    () => (needBoardLensMemo ? computeBoardLensFingerprint(lensItems, lensProjects, locale) : ''),
    [lensItems, lensProjects, locale, needBoardLensMemo],
  );
  const batchKey = `${view}|${section}|${aiMode ? 'ai' : 'classic'}|${categoryKey}|${deferredQuery}|${readFilter ?? ''}|${boardSort}`;

  useLiveSubscription(
    () => db.notes.filter(n => n.deletedAt === null).toArray(),
    [retry],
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
  }, []);

  useLiveSubscription(
    () => Promise.all([
      getPrivateBookmarkFolderIds().catch(() => []),
      getPrivateProjectIds().catch(() => []),
    ]),
    [retry],
    {
      onNext: ([bookmarkIds, projectIds]) => {
        setPrivateBookmarkFolderIds(prev => (setsEqualStrings(prev, bookmarkIds) ? prev : new Set(bookmarkIds)));
        setPrivateProjectIds(prev => (setsEqualStrings(prev, projectIds) ? prev : new Set(projectIds)));
      },
    },
  );

  useEffect(() => {
    if (!aiVerified) {
      if (aiMode) exitAiMode();
      aiLensPlanRef.current = null;
      aiBookmarkLensPlanRef.current = null;
      inboxClassifyCacheRef.current = null;
      setAiLensPlan(null);
      setAiBookmarkLensPlan(null);
      setAiBookmarkConsent('unknown');
    }
  }, [aiMode, aiVerified, exitAiMode]);

  // Keep bookmarkRoots fresh while in AI Bookmarks mode (where <BrowserBookmarks> is unmounted).
  useEffect(() => {
    if (!aiMode || view !== 'bookmarks') return;
    const api = chrome.bookmarks;
    if (!api) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const scheduleRefresh = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        void fetchBrowserBookmarkRoots().then(roots => {
          if (active && mountedRef.current && roots) setBookmarkRoots(roots);
        });
      }, 40);
    };
    const stop = listenEvents(
      [api.onCreated, api.onRemoved, api.onChanged, api.onMoved, api.onChildrenReordered, api.onImportEnded],
      scheduleRefresh,
    );
    return () => { active = false; clearTimeout(timer); stop(); };
  }, [aiMode, mountedRef, view]);

  // Pre-warm local IndexedDB AI caches into memory (0 network, 0 tokens) for instant AI-mode switching.
  useEffect(() => {
    if (!aiVerified) return;
    let cancelled = false;
    void Promise.all([
      getLatestCachedBoardLens(AI_PERSPECTIVE_SCOPE_KEY).catch(() => null),
      getLatestCachedBookmarkLens(AI_BOOKMARK_PERSPECTIVE_SCOPE_KEY).catch(() => null),
      getAiBookmarkLensConsent().catch(() => false),
    ]).then(([cachedBoard, cachedBookmarks, granted]) => {
      if (cancelled || !mountedRef.current) return;
      if (cachedBoard && (!cachedBoard.language || cachedBoard.language === locale)) {
        if (!aiLensPlanRef.current) aiLensPlanRef.current = cachedBoard;
        setAiLensPlan(prev => prev ?? cachedBoard);
      }
      if (cachedBookmarks && (!cachedBookmarks.language || cachedBookmarks.language === locale)) {
        if (!aiBookmarkLensPlanRef.current) aiBookmarkLensPlanRef.current = cachedBookmarks;
        setAiBookmarkLensPlan(prev => prev ?? cachedBookmarks);
      }
      setAiBookmarkConsent(prev => (prev === 'unknown' ? (granted ? 'granted' : 'declined') : prev));
    });
    return () => { cancelled = true; };
  }, [aiVerified, locale, mountedRef]);

  useEffect(() => {
    if (feedback) setLensToast(undefined);
  }, [feedback]);

  const loadBoardLens = useCallback(async (force: boolean) => {
    const seq = ++lensSeqRef.current;
    const itemsSnapshot = needBoardLensMemo
      ? lensItems
      : buildBoardLensItems(activeItems, unsortedActiveItems, boardGroups, existingProjectIds, privateProjectIds);
    const projectsSnapshot = needBoardLensMemo
      ? lensProjects
      : buildBoardLensProjects(publicProjects, boardGroups);
    const fingerprint = needBoardLensMemo
      ? lensFingerprint
      : computeBoardLensFingerprint(itemsSnapshot, projectsSnapshot, locale);

    setAiLensError(undefined);
    if (itemsSnapshot.length === 0) {
      const emptyPlan: AiBoardLensPlan = {
        scopeKey: AI_PERSPECTIVE_SCOPE_KEY,
        fingerprint,
        generatedAt: Date.now(),
        existingAssignments: {},
        virtualFolders: [],
        itemNotes: {},
      };
      aiLensPlanRef.current = emptyPlan;
      setAiLensPlan(emptyPlan);
      setAiLensFromCache(false);
      setAiLensLoading(false);
      setSelectedAiFolderId(undefined);
      return;
    }

    if (!force) {
      const memPlan = aiLensPlanRef.current;
      if (memPlan && memPlan.fingerprint === fingerprint) {
        setAiLensPlan(memPlan);
        setAiLensFromCache(true);
        setAiLensLoading(false);
        return;
      }
      try {
        const latestCached = await getLatestCachedBoardLens(AI_PERSPECTIVE_SCOPE_KEY);
        if (!mountedRef.current || lensSeqRef.current !== seq) return;
        if (latestCached && latestCached.language === locale) {
          aiLensPlanRef.current = latestCached;
          setAiLensPlan(latestCached);
          if (latestCached.fingerprint === fingerprint) {
            setAiLensFromCache(true);
            setAiLensLoading(false);
            return;
          }
          // Stale-while-revalidate: keep showing the last cached layout immediately while incremental delta runs.
          setAiLensFromCache(false);
        }
      } catch {
        // Fall through to background generation if cache read fails.
      }
      if (!mountedRef.current || lensSeqRef.current !== seq) return;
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
      aiLensPlanRef.current = nextPlan;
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
  }, [activeItems, boardGroups, existingProjectIds, lensFingerprint, lensItems, lensProjects, locale, mountedRef, needBoardLensMemo, privateProjectIds, publicProjects, unsortedActiveItems]);

  const loadBookmarkLens = useCallback(async (force: boolean) => {
    const seq = ++bookmarkLensSeqRef.current;
    setAiBookmarkLensError(undefined);
    if (force) setAiBookmarkLensLoading(true);

    const [liveRoots, latestCached] = await Promise.all([
      fetchBrowserBookmarkRoots(),
      force ? Promise.resolve(null) : getLatestCachedBookmarkLens(AI_BOOKMARK_PERSPECTIVE_SCOPE_KEY).catch(() => null),
    ]);
    if (!mountedRef.current || bookmarkLensSeqRef.current !== seq) return;
    const effectiveRoots = liveRoots ?? bookmarkRoots;
    if (liveRoots) setBookmarkRoots(liveRoots);

    if (!effectiveRoots) {
      aiBookmarkLensPlanRef.current = null;
      setAiBookmarkLensPlan(null);
      setAiBookmarkLensFromCache(false);
      setAiBookmarkLensLoading(false);
      return;
    }

    const { looseBookmarks, existingFolders } = collectLooseRootBookmarksAndFolders(effectiveRoots, privateBookmarkFolderIds);
    const fingerprint = computeBookmarkLensFingerprint(looseBookmarks, existingFolders, locale);

    if (looseBookmarks.length === 0) {
      const emptyPlan: AiBookmarkLensPlan = {
        scopeKey: AI_BOOKMARK_PERSPECTIVE_SCOPE_KEY,
        fingerprint,
        generatedAt: Date.now(),
        existingAssignments: {},
        virtualFolders: [],
      };
      aiBookmarkLensPlanRef.current = emptyPlan;
      setAiBookmarkLensPlan(emptyPlan);
      setAiBookmarkLensFromCache(false);
      setAiBookmarkLensLoading(false);
      setSelectedAiBookmarkFolderId(undefined);
      return;
    }

    if (!force) {
      const candidate = aiBookmarkLensPlanRef.current?.fingerprint === fingerprint
        ? aiBookmarkLensPlanRef.current
        : (latestCached && latestCached.language === locale ? latestCached : null);
      if (candidate) {
        aiBookmarkLensPlanRef.current = candidate;
        setAiBookmarkLensPlan(candidate);
        if (candidate.fingerprint === fingerprint) {
          setAiBookmarkLensFromCache(true);
          setAiBookmarkLensLoading(false);
          return;
        }
        // Stale-while-revalidate: keep showing the last cached tree immediately while incremental delta runs.
        setAiBookmarkLensFromCache(false);
      }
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
      aiBookmarkLensPlanRef.current = nextPlan;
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
  }, [bookmarkRoots, locale, mountedRef, privateBookmarkFolderIds]);

  const enterAiBookmarksView = useCallback(async () => {
    if (aiBookmarkConsent === 'granted') {
      void loadBookmarkLens(false);
      return;
    }
    const seq = ++bookmarkLensSeqRef.current;
    const granted = await getAiBookmarkLensConsent().catch(() => false);
    if (!mountedRef.current || bookmarkLensSeqRef.current !== seq) return;
    if (granted) {
      setAiBookmarkConsent('granted');
      void loadBookmarkLens(false);
      return;
    }
    setAiBookmarkConsent('declined');
    setAiBookmarkLensPlan(null);
    setAiBookmarkLensError(undefined);
    setAiBookmarkLensLoading(false);
    void fetchBrowserBookmarkRoots().then(roots => {
      if (mountedRef.current && roots) setBookmarkRoots(roots);
    });
  }, [aiBookmarkConsent, loadBookmarkLens, mountedRef]);

  const confirmAiBookmarkConsent = useCallback(async () => {
    await setAiBookmarkLensConsent(true).catch(() => {});
    if (!mountedRef.current) return;
    setAiBookmarkConsent('granted');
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
      setCategory(prev => (prev === null && unsortedActiveIds.size === 0 ? 'all' : prev));
      void loadBoardLens(false);
    }
  }, [aiBookmarkLensLoading, aiLensLoading, aiMode, aiVerified, bookmarkDrag, enterAiBookmarksView, exitAiMode, loadBoardLens, projectDrag, unsortedActiveIds.size, view]);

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

  const closeInboxClassifyModal = useCallback(() => {
    inboxClassifySeqRef.current += 1;
    inboxClassifyGroupsRef.current = {};
    setInboxClassifyModal(undefined);
    setInboxClassifyError(undefined);
  }, []);

  const openInboxAiClassify = useCallback(() => {
    if (unsortedActiveItems.length === 0) return;
    const seq = ++inboxClassifySeqRef.current;
    inboxClassifyGroupsRef.current = {};
    const itemsSnapshot = unsortedActiveItems;
    const lensItemsSnapshot: AiBoardLensItemInput[] = unsortedActiveItems.map(item => ({
      id: item.id,
      title: item.title,
      url: item.url,
      summary: item.summary,
      projectId: item.projectId,
      readState: item.readState,
      updatedAt: item.updatedAt,
    }));
    const projectsSnapshot = publicProjects;
    const lensProjectsSnapshot = needBoardLensMemo ? lensProjects : buildBoardLensProjects(publicProjects, boardGroups);
    const fingerprint = computeBoardLensFingerprint(lensItemsSnapshot, lensProjectsSnapshot, locale);
    setInboxClassifyError(undefined);
    setInboxClassifyModal({ status: 'loading', mode: 'board' });

    void (async () => {
      try {
        let plan = inboxClassifyCacheRef.current?.fingerprint === fingerprint
          ? inboxClassifyCacheRef.current.plan
          : await getCachedBoardLens(AI_INBOX_CLASSIFY_SCOPE_KEY, fingerprint).catch(() => null);
        if (!mountedRef.current || inboxClassifySeqRef.current !== seq) return;

        if (!plan) {
          const reply = await requestBoardLens({
            type: 'DOTMARK_AI_BOARD_LENS',
            scopeKey: AI_INBOX_CLASSIFY_SCOPE_KEY,
            items: lensItemsSnapshot,
            projects: lensProjectsSnapshot,
          });
          if (!mountedRef.current || inboxClassifySeqRef.current !== seq) return;
          if (!reply.ok) {
            setInboxClassifyModal({
              status: 'error',
              mode: 'board',
              message: resolveAiLensErrorMessage({ code: reply.error, detail: reply.detail }, lensT),
              detail: reply.detail,
              errorCode: reply.error,
            });
            return;
          }
          plan = {
            ...reply.data.plan,
            scopeKey: reply.data.plan.scopeKey || AI_INBOX_CLASSIFY_SCOPE_KEY,
            fingerprint: reply.data.plan.fingerprint || fingerprint,
          };
        }
        inboxClassifyCacheRef.current = { fingerprint, plan };

        if (!mountedRef.current || inboxClassifySeqRef.current !== seq) return;
        const itemById = new Map(itemsSnapshot.map(item => [item.id, item]));
        const projectById = new Map(projectsSnapshot.map(project => [project.id, project]));
        const projectByLower = new Map(projectsSnapshot.map(project => [project.name.trim().toLocaleLowerCase(), project]));
        const seenItemIds = new Set<string>();
        const moves: AiOrganizeBoardMove[] = [];
        const newProjectNames = new Map<string, string>();

        for (const [itemId, targetProjectId] of Object.entries(plan.existingAssignments)) {
          const item = itemById.get(itemId);
          const targetProject = projectById.get(targetProjectId);
          if (!item || !targetProject || seenItemIds.has(itemId)) continue;
          seenItemIds.add(itemId);
          moves.push({
            itemId,
            title: item.title,
            url: item.url,
            fromProjectId: null,
            toProjectId: targetProject.id,
            toProjectName: targetProject.name,
            createProject: false,
            reason: plan.itemNotes?.[itemId]?.reason ?? '',
          });
        }

        for (const folder of plan.virtualFolders) {
          const targetName = normalizeAdoptedTitle(folder.name, lensT.fallbackGroupName);
          const lower = targetName.toLocaleLowerCase();
          const matchedExisting = projectByLower.get(lower);
          for (const itemId of folder.itemIds) {
            const item = itemById.get(itemId);
            if (!item || seenItemIds.has(itemId)) continue;
            seenItemIds.add(itemId);
            if (!matchedExisting && !newProjectNames.has(lower)) {
              newProjectNames.set(lower, targetName);
            }
            moves.push({
              itemId,
              title: item.title,
              url: item.url,
              fromProjectId: null,
              toProjectId: matchedExisting?.id ?? null,
              toProjectName: matchedExisting?.name ?? targetName,
              createProject: !matchedExisting,
              reason: plan.itemNotes?.[itemId]?.reason || folder.reason || '',
            });
          }
        }

        inboxClassifyGroupsRef.current = plan.existingGroupAssignments ?? {};
        if (moves.length === 0) {
          setInboxClassifyModal({ status: 'empty', mode: 'board' });
          return;
        }
        const organizePlan: AiOrganizeBoardPlan = {
          moves,
          newProjects: [...newProjectNames.values()],
        };
        setInboxClassifyModal({ status: 'preview', mode: 'board', plan: organizePlan });
      } catch (error) {
        if (!mountedRef.current || inboxClassifySeqRef.current !== seq) return;
        setInboxClassifyModal({
          status: 'error',
          mode: 'board',
          message: lensT.errorDefault,
          detail: error instanceof Error ? error.message : undefined,
        });
      }
    })();
  }, [boardGroups, lensProjects, lensT, locale, mountedRef, needBoardLensMemo, publicProjects, unsortedActiveItems]);

  const openProjectAiGroup = useCallback(() => {
    if (!projectId || privateProjectIds.has(projectId) || projectGroups.length === 0 || ungroupedProjectItems.length === 0) return;
    const projectName = projects.find(p => p.id === projectId)?.name ?? '';
    if (!projectName) return;
    const seq = ++inboxClassifySeqRef.current;
    setInboxClassifyError(undefined);
    setInboxClassifyModal({ status: 'loading', mode: 'groups', projectName });

    void (async () => {
      try {
        const reply = await requestProjectGroups({
          type: 'DOTMARK_AI_GROUP_PROJECT',
          projectId,
          projectName,
          items: ungroupedProjectItems.map(item => ({
            id: item.id, title: item.title, url: item.url, summary: item.summary,
          })),
          groups: projectGroups.map(group => ({ id: group.id, name: group.name })),
        });
        if (!mountedRef.current || inboxClassifySeqRef.current !== seq) return;
        if (!reply.ok) {
          setInboxClassifyModal({
            status: 'error',
            mode: 'groups',
            projectName,
            message: resolveAiLensErrorMessage({ code: reply.error, detail: reply.detail }, lensT),
            detail: reply.detail,
            errorCode: reply.error,
          });
          return;
        }
        if (reply.data.moves.length === 0) {
          setInboxClassifyModal({ status: 'empty', mode: 'groups', projectName });
          return;
        }
        setInboxClassifyModal({ status: 'preview', mode: 'groups', plan: reply.data });
      } catch (error) {
        if (!mountedRef.current || inboxClassifySeqRef.current !== seq) return;
        setInboxClassifyModal({
          status: 'error',
          mode: 'groups',
          projectName,
          message: lensT.errorDefault,
          detail: error instanceof Error ? error.message : undefined,
        });
      }
    })();
  }, [lensT, mountedRef, privateProjectIds, projectGroups, projectId, projects, ungroupedProjectItems]);

  const applyProjectAiGroup = useCallback(async (selectedMoves: AiProjectGroupMove[]) => {
    if (!selectedMoves.length || !projectId) return;
    setInboxClassifyApplying(true);
    setInboxClassifyError(undefined);
    try {
      const itemById = new Map(ungroupedProjectItems.map(item => [item.id, item]));
      const validGroupIds = new Set(projectGroups.map(group => group.id));
      const snapshots: AiBoardAdoptUndo['snapshots'] = [];
      const movesByGroup = new Map<string, string[]>();
      const seen = new Set<string>();

      for (const move of selectedMoves) {
        const item = itemById.get(move.itemId);
        if (!item || item.deletedAt !== null || item.projectId !== projectId || item.groupId || !validGroupIds.has(move.toGroupId) || seen.has(move.itemId)) {
          continue;
        }
        seen.add(move.itemId);
        snapshots.push({
          itemId: item.id,
          previousProjectId: item.projectId,
          previousGroupId: null,
        });
        const bucket = movesByGroup.get(move.toGroupId) ?? [];
        bucket.push(item.id);
        movesByGroup.set(move.toGroupId, bucket);
      }

      let movedCount = 0;
      for (const [targetGroupId, ids] of movesByGroup) {
        await moveSavedPagesToGroup(ids, targetGroupId);
        movedCount += ids.length;
      }

      if (!mountedRef.current) return;
      setInboxClassifyModal(undefined);
      setAiLensFromCache(false);
      setFeedback(undefined);
      setLensToast({
        text: t.aiGroupProjectApplied(movedCount),
        undo: snapshots.length > 0 ? { kind: 'board', snapshots, createdProjectIds: [] } : undefined,
      });
    } catch {
      if (mountedRef.current) setInboxClassifyError(t.updateFailed);
    } finally {
      if (mountedRef.current) setInboxClassifyApplying(false);
    }
  }, [mountedRef, projectGroups, projectId, t, ungroupedProjectItems]);

  const applyInboxAiClassify = useCallback(async (selectedMoves: AiOrganizeBoardMove[]) => {
    if (!selectedMoves.length) return;
    setInboxClassifyApplying(true);
    setInboxClassifyError(undefined);
    try {
      const itemById = new Map(unsortedActiveItems.map(item => [item.id, item]));
      const existingProjects = await listProjects();
      const existingById = new Set(existingProjects.map(project => project.id));
      const existingByLower = new Map(existingProjects.map(project => [project.name.trim().toLocaleLowerCase(), project]));
      const recordedIds = new Set<string>();
      const snapshots: AiBoardAdoptUndo['snapshots'] = [];
      const createdProjectIds: string[] = [];
      const movesByProject = new Map<string, string[]>();
      const assignedProjectByItem = new Map<string, string>();

      for (const move of selectedMoves) {
        const item = itemById.get(move.itemId);
        if (!item || item.deletedAt !== null || item.projectId !== null || recordedIds.has(move.itemId)) continue;

        let targetProjectId: string | undefined;
        if (!move.createProject && move.toProjectId && existingById.has(move.toProjectId)) {
          targetProjectId = move.toProjectId;
        } else {
          const targetName = normalizeAdoptedTitle(move.toProjectName, lensT.fallbackGroupName);
          const lower = targetName.toLocaleLowerCase();
          let targetProject = existingByLower.get(lower);
          if (!targetProject) {
            targetProject = await createProject(targetName);
            existingByLower.set(lower, targetProject);
            existingById.add(targetProject.id);
            createdProjectIds.push(targetProject.id);
          }
          targetProjectId = targetProject.id;
        }

        recordedIds.add(move.itemId);
        assignedProjectByItem.set(move.itemId, targetProjectId);
        snapshots.push({
          itemId: move.itemId,
          previousProjectId: item.projectId,
          previousGroupId: item.groupId ?? null,
        });
        const bucket = movesByProject.get(targetProjectId) ?? [];
        bucket.push(move.itemId);
        movesByProject.set(targetProjectId, bucket);
      }

      let movedCount = 0;
      for (const [targetProjectId, ids] of movesByProject) {
        await moveSavedPages(ids, targetProjectId);
        movedCount += ids.length;
      }

      const movesByGroup = new Map<string, string[]>();
      for (const [itemId, targetGroupId] of Object.entries(inboxClassifyGroupsRef.current)) {
        if (!recordedIds.has(itemId)) continue;
        const group = boardGroupById.get(targetGroupId);
        if (!group || assignedProjectByItem.get(itemId) !== group.projectId) continue;
        const bucket = movesByGroup.get(targetGroupId) ?? [];
        bucket.push(itemId);
        movesByGroup.set(targetGroupId, bucket);
      }
      for (const [targetGroupId, ids] of movesByGroup) {
        await moveSavedPagesToGroup(ids, targetGroupId);
      }
      inboxClassifyGroupsRef.current = {};

      if (!mountedRef.current) return;

      setInboxClassifyModal(undefined);
      setAiLensFromCache(false);
      setFeedback(undefined);
      setLensToast({
        text: t.aiOrganizeApplied(movedCount),
        undo: snapshots.length > 0 || createdProjectIds.length > 0
          ? { kind: 'board', snapshots, createdProjectIds }
          : undefined,
      });
    } catch {
      if (mountedRef.current) setInboxClassifyError(t.updateFailed);
    } finally {
      if (mountedRef.current) setInboxClassifyApplying(false);
    }
  }, [boardGroupById, lensT.fallbackGroupName, mountedRef, t, unsortedActiveItems]);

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
      const ungroupIds: string[] = [];

      for (const snap of undo.snapshots) {
        const live = liveById.get(snap.itemId);
        if (!live) continue;
        if (live.projectId !== snap.previousProjectId) {
          const bucket = byProject.get(snap.previousProjectId) ?? [];
          bucket.push(snap.itemId);
          byProject.set(snap.previousProjectId, bucket);
        }
        if (snap.previousGroupId && live.archivedAt === null) {
          const entry = byGroup.get(snap.previousGroupId) ?? { projectId: snap.previousProjectId, ids: [] };
          entry.ids.push(snap.itemId);
          byGroup.set(snap.previousGroupId, entry);
        } else if (snap.previousGroupId === null && live.archivedAt === null && live.projectId === snap.previousProjectId && live.groupId !== null) {
          ungroupIds.push(snap.itemId);
        }
      }

      for (const [prevProjectId, ids] of byProject) {
        await moveSavedPages(ids, prevProjectId);
      }
      if (ungroupIds.length > 0) {
        await moveSavedPagesToGroup(ungroupIds, null);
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
        setCategory(prev => (prev === null && unsortedActiveIds.size === 0 ? 'all' : prev));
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

  const enterProject = (next: BoardCategory) => {
    if (aiMode && view === 'boards' && section === 'active') {
      setSelectedAiFolderId(undefined);
      setCategory(next);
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
  const selectProject = (next: BoardCategory) => {
    if (isPrivacyLocked && typeof next === 'object' && next !== null && privateProjectIds.has(next.projectId)) {
      setPendingPrivacyAction({
        kind: 'enter-project',
        projectId: next.projectId,
        targetName: names.get(next.projectId) ?? next.projectId,
      });
      return;
    }
    enterProject(next);
  };
  const enterBookmarkFolder = (id?: string) => {
    setView('bookmarks');
    setSection('active');
    setSelectedAiBookmarkFolderId(undefined);
    setBookmarkFolder(id);
    finishSelection();
    setStatusOpen(undefined);
    setMenu(undefined);
  };
  const selectBookmarkFolder = (id?: string) => {
    if (id && isBookmarkFolderLocked(bookmarkRoots, id, privateBookmarkFolderIds, isPrivacyLocked)) {
      setPendingPrivacyAction({
        kind: 'enter-bookmark-folder',
        folderId: id,
        targetName: bookmarkFolderLabel(bookmarkRoots ?? [], id) ?? id,
      });
      return;
    }
    enterBookmarkFolder(id);
  };
  const requestUnlockBookmarkFolder = useCallback((folderId: string, folderTitle: string, afterUnlock: () => void) => {
    setPendingPrivacyAction({
      kind: 'expand-bookmark-folder',
      folderId,
      targetName: folderTitle,
      onExpand: afterUnlock,
    });
  }, []);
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
    if (!await run(() => restoreSavedPages(ids), t.restored)) return;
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
    if (await run(() => restoreTrashedBookmarks(ids, bookmarkBarId), t.bookmarkRestored) && showingBookmarkTrash) finishSelection();
  }

  async function addBookmarkToBoard(bookmark: BrowserBookmarkItem, bypassPrivacyGate = false) {
    if (busyRef.current) return;
    const key = canonicalKey(bookmark.url);
    if (!key) { setFeedback({ text: t.updateFailed, error: true }); return; }
    if (!bypassPrivacyGate && isPrivacyLocked) {
      const hiddenHit = savedByUrl.get(key) ?? trashedByUrl.get(key) ?? archivedByUrl.get(key);
      if (hiddenHit && isProjectLocked(hiddenHit.projectId, privateProjectIds, true)) {
        setPendingPrivacyAction({
          kind: 'add-bookmark-to-board',
          bookmark,
        });
        return;
      }
    }
    const activeUrlMap = bypassPrivacyGate ? savedByUrl : visibleSavedByUrl;
    const trashedUrlMap = bypassPrivacyGate ? trashedByUrl : visibleTrashedByUrl;
    const archivedUrlMap = bypassPrivacyGate ? archivedByUrl : visibleArchivedByUrl;
    if (activeUrlMap.has(key)) { setFeedback({ text: t.bookmarkAlreadyInBoard }); return; }
    const existing = trashedUrlMap.get(key) ? { item: trashedUrlMap.get(key)!, source: 'trash' as const }
      : archivedUrlMap.get(key) ? { item: archivedUrlMap.get(key)!, source: 'archive' as const } : undefined;
    if (existing) { setRestoreTarget(existing); return; }
    let alreadyInBoard = false;
    if (await run(async () => { alreadyInBoard = (await saveBookmarkToBoard(bookmark)).alreadyInBoard; })) {
      setFeedback({ text: alreadyInBoard ? t.bookmarkAlreadyInBoard : t.bookmarkAddedToBoard });
    }
  }

  const toggleBookmarkFolderPrivacy = useCallback(async (folderId: string) => {
    const nextPrivate = !privateBookmarkFolderIds.has(folderId);
    try {
      const nextIds = await setPrivateBookmarkFolder(folderId, nextPrivate);
      if (!mountedRef.current) return;
      const nextSet = new Set(nextIds);
      setPrivateBookmarkFolderIds(nextSet);
      if (nextPrivate && aiOrganizingFolder && isBookmarkFolderPrivate(bookmarkRoots, aiOrganizingFolder.id, nextSet)) {
        setAiOrganizingFolder(undefined);
      }
      setFeedback({ text: nextPrivate ? t.privateFolderEnabled : t.privateFolderDisabled });
    } catch {
      if (mountedRef.current) setFeedback({ text: t.updateFailed, error: true });
    }
  }, [aiOrganizingFolder, bookmarkRoots, mountedRef, privateBookmarkFolderIds, t.privateFolderDisabled, t.privateFolderEnabled, t.updateFailed]);

  const toggleProjectPrivacy = useCallback(async (targetProjectId: string) => {
    const nextPrivate = !privateProjectIds.has(targetProjectId);
    try {
      const nextIds = await setPrivateProject(targetProjectId, nextPrivate);
      if (!mountedRef.current) return;
      setPrivateProjectIds(new Set(nextIds));
      if (nextPrivate && inboxClassifyModal?.mode === 'groups' && projectId === targetProjectId) {
        setInboxClassifyModal(undefined);
      }
      setFeedback({ text: nextPrivate ? t.privateFolderEnabled : t.privateFolderDisabled });
    } catch {
      if (mountedRef.current) setFeedback({ text: t.updateFailed, error: true });
    }
  }, [inboxClassifyModal?.mode, mountedRef, privateProjectIds, projectId, t.privateFolderDisabled, t.privateFolderEnabled, t.updateFailed]);

  const directory = useBoardDirectoryMenu({
    projectId, bookmarkFolder, searchRef: search, messages: t,
    onClearMenus: () => { setMenu(undefined); setStatusOpen(undefined); },
    onSelectProject: selectProject, onClearBookmarkFolder: () => setBookmarkFolder(undefined),
    onSelectBookmarkFolder: setBookmarkFolder,
    onToggleBookmarkPrivacy: toggleBookmarkFolderPrivacy,
    onToggleProjectPrivacy: toggleProjectPrivacy,
    onGuardAction: (anchor, action) => {
      if (!isPrivacyLocked) return true;
      const { target } = anchor;
      if (target.kind === 'project' && privateProjectIds.has(target.id)) {
        setPendingPrivacyAction({ kind: 'directory-action', anchor, action, targetName: target.title });
        return false;
      }
      if (
        target.kind === 'bookmark'
        && (isBookmarkFolderPrivate(bookmarkRoots, target.id, privateBookmarkFolderIds)
          || hasPrivateBookmarkDescendant(bookmarkRoots, target.id, privateBookmarkFolderIds))
      ) {
        setPendingPrivacyAction({ kind: 'directory-action', anchor, action, targetName: target.title });
        return false;
      }
      return true;
    },
    onFeedback: setFeedback,
  });
  const closeDirectoryAll = directory.closeAll;
  const prevPrivacyLockedRef = useRef(isPrivacyLocked);
  useEffect(() => {
    const justLocked = !prevPrivacyLockedRef.current && isPrivacyLocked;
    prevPrivacyLockedRef.current = isPrivacyLocked;
    if (!isPrivacyLocked) return;
    const itemById = new Map(itemsList.map(item => [item.id, item]));
    const trashedBookmarkById = new Map(trashedBookmarks.map(entry => [entry.id, entry]));
    if (justLocked) {
      setMenu(undefined);
      setStatusOpen(undefined);
    }
    if (typeof category === 'object' && category !== null && privateProjectIds.has(category.projectId)) {
      setCategory('dashboard');
      setCreatingGroup(false);
    }
    if (bookmarkFolder && isBookmarkFolderPrivate(bookmarkRoots, bookmarkFolder, privateBookmarkFolderIds)) {
      setBookmarkFolder(undefined);
    }
    if (editingItem?.projectId && privateProjectIds.has(editingItem.projectId)) {
      setEditingItem(undefined);
    }
    if (editingBookmark && isBookmarkFolderPrivate(bookmarkRoots, editingBookmark.parentId, privateBookmarkFolderIds)) {
      setEditingBookmark(undefined);
    }
    if (noteId) {
      const target = itemById.get(noteId);
      if (target?.projectId && privateProjectIds.has(target.projectId)) {
        setNoteId(undefined);
      }
    }
    if (restoreTarget?.item.projectId && privateProjectIds.has(restoreTarget.item.projectId)) {
      setRestoreTarget(undefined);
    }
    if (confirmation) {
      let confirmationIsPrivate = false;
      if (confirmation.kind === 'trash' || confirmation.kind === 'permanent') {
        confirmationIsPrivate = confirmation.ids.some(id => {
          const item = itemById.get(id);
          return Boolean(item?.projectId && privateProjectIds.has(item.projectId));
        });
      } else if (confirmation.kind === 'trash-bookmark') {
        confirmationIsPrivate = isBookmarkFolderPrivate(bookmarkRoots, confirmation.bookmark.parentId, privateBookmarkFolderIds);
      } else if (confirmation.kind === 'permanent-bookmark') {
        confirmationIsPrivate = confirmation.ids.some(id => {
          const entry = trashedBookmarkById.get(id);
          return Boolean(entry && isTrashedBookmarkLocked(entry, bookmarkRoots, privateBookmarkFolderIds, true));
        });
      }
      if (confirmationIsPrivate) setConfirmation(undefined);
    }
    const dirTarget = directory.directoryEdit?.anchor.target
      ?? (justLocked ? directory.directoryMenu?.target : undefined);
    if (dirTarget) {
      const dirIsPrivate = (dirTarget.kind === 'project' && privateProjectIds.has(dirTarget.id))
        || (dirTarget.kind === 'bookmark' && (
          isBookmarkFolderPrivate(bookmarkRoots, dirTarget.id, privateBookmarkFolderIds)
          || hasPrivateBookmarkDescendant(bookmarkRoots, dirTarget.id, privateBookmarkFolderIds)
        ))
        || (dirTarget.kind === 'group' && Boolean(
          boardGroupById.get(dirTarget.id)?.projectId && privateProjectIds.has(boardGroupById.get(dirTarget.id)!.projectId),
        ));
      if (dirIsPrivate) closeDirectoryAll();
    }
    setSelected(prev => {
      if (prev.size === 0) return prev;
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        const item = itemById.get(id);
        if (item?.projectId && privateProjectIds.has(item.projectId)) { changed = true; continue; }
        const trashedBm = trashedBookmarkById.get(id);
        if (trashedBm && isTrashedBookmarkLocked(trashedBm, bookmarkRoots, privateBookmarkFolderIds, true)) { changed = true; continue; }
        next.add(id);
      }
      return changed ? next : prev;
    });
  }, [
    boardGroupById, bookmarkFolder, bookmarkRoots, category, closeDirectoryAll, confirmation,
    directory.directoryEdit?.anchor.target, directory.directoryMenu?.target, editingBookmark,
    editingItem?.projectId, isPrivacyLocked, itemsList, noteId, privateBookmarkFolderIds,
    privateProjectIds, restoreTarget?.item.projectId, trashedBookmarks,
  ]);
  const handleCloseStatus = useCallback(() => setStatusOpen(undefined), []);
  const handleResetSortOnVisible = useCallback(() => {
    setBoardSort('custom');
    setBookmarkSort('custom');
    setMenu(current => (current === 'sort' ? undefined : current));
  }, []);

  const activeBookmarkFolderForPrivacy = view === 'bookmarks' && section !== 'trash'
    ? (aiMode ? (selectedAiBookmarkFolder ? undefined : selectedBookmarkFolder) : (selectedBookmarkFolder ?? (words.length ? undefined : bookmarkBarId)))
    : undefined;
  const isCurrentViewPrivate = (view === 'boards' && section === 'active' && Boolean(projectId && privateProjectIds.has(projectId)))
    || (Boolean(activeBookmarkFolderForPrivacy) && isBookmarkFolderPrivate(bookmarkRoots, activeBookmarkFolderForPrivacy, privateBookmarkFolderIds));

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
        aiRemainingInboxCount={aiRemainingInboxCount}
        selectedAiFolderId={selectedAiFolder?.id}
        aiBookmarkFolders={bookmarkLensScope.existingFolders} aiBookmarkPlan={aiBookmarkLensPlan}
        aiBookmarkConsentGranted={aiBookmarkConsent === 'granted'}
        selectedAiBookmarkFolderId={selectedAiBookmarkFolder?.id}
        privateBookmarkFolderIds={privateBookmarkFolderIds}
        privateProjectIds={privateProjectIds}
        privacyLocked={isPrivacyLocked}
        onLockedFolderExpand={requestUnlockBookmarkFolder}
        view={view} section={section} category={category}
        showingDashboard={showingDashboard} projectId={projectId} projects={projects} activeItemCount={visibleActiveItems.length}
        activeCounts={activeCounts} dragProject={drag.project} projectDragOrder={projectDrag.order}
        projectDragSource={projectDrag.source} bookmarkRoots={bookmarkRoots} selectedBookmarkFolder={selectedBookmarkFolder}
        bookmarkBarId={bookmarkBarId} words={words} locale={locale} messages={t} shared={shared}
        onReturnToSidePanel={sidePanel.returnToSidePanelView} onChangeAiMode={changeAiMode}
        onChangeView={changeView} onChangeSection={changeSection}
        onSelectProject={selectProject} onSelectAiFolder={selectAiFolder} onStartProjectDrag={projectDrag.start}
        onSelectBookmarkFolder={selectBookmarkFolder}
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
          searchRef={search} query={query} view={view} mac={isMacPlatform()} locale={locale} messages={t} shared={shared}
          showPrivacyLock={privacyLockStatus.enabled && privacyLockStatus.unlocked}
          onLockPrivacy={() => {
            void lockPrivacyMode().then(() => setFeedback({ text: privacyLockMessages[locale].feedbackLocked }));
          }}
          onQueryChange={value => { setQuery(value); if (view === 'bookmarks') setBookmarkFolder(undefined); }}
          onClearSearch={() => { setQuery(''); if (view === 'bookmarks') setBookmarkFolder(undefined); search.current?.focus(); }}
        />

        <section className="board-workspace" aria-labelledby="board-view-title" data-private-view={isCurrentViewPrivate || undefined}>
          <BoardContextBar
            heading={heading} headingBreadcrumbs={headingBreadcrumbs} view={view} section={section} showingDashboard={showingDashboard}
            showingBookmarkTrash={showingBookmarkTrash} canManageGroups={canManageGroups} projectGroups={projectGroups}
            itemCount={items.length} bookmarkCount={bookmarkCount}
            trashedItemCount={visibleTrashedItems.length} trashedBookmarkCount={visibleTrashedBookmarks.length}
            filteredTrashedBookmarkCount={filteredTrashedBookmarks.length} trashRetentionDays={trashRetentionDays}
            readFilter={readFilter} selecting={selecting} busy={busy} selectedIds={selectedIds} activeSelectedIds={activeSelectedIds}
            visibleSelectionItems={visibleSelectionItems} allVisibleSelected={allVisibleSelected}
            projects={projects} privateProjectIds={privateProjectIds} privacyLocked={isPrivacyLocked}
            menu={menu} activeBoardSort={boardSort === 'domain' ? 'name' : boardSort}
            bookmarkSort={bookmarkSort} aiMode={aiMode} locale={locale}
            canClassifyInbox={view === 'boards' && section === 'active' && !aiMode && !showingDashboard && category === null && aiVerified && unsortedActiveItems.length > 0}
            classifyingInbox={inboxClassifyModal?.status === 'loading' && inboxClassifyModal.mode === 'board'}
            onClassifyInbox={openInboxAiClassify}
            canGroupProject={canManageGroups && Boolean(projectId && !privateProjectIds.has(projectId)) && aiVerified && projectGroups.length > 0 && ungroupedProjectItems.length > 0}
            groupingProject={inboxClassifyModal?.status === 'loading' && inboxClassifyModal.mode === 'groups'}
            onGroupProject={openProjectAiGroup}
            canReclassifyAi={view === 'bookmarks' ? aiBookmarkConsent === 'granted' : lensItems.length > 0}
            reclassifyingAi={view === 'bookmarks' ? aiBookmarkLensLoading : aiLensLoading}
            onReclassifyAi={view === 'bookmarks' ? (aiBookmarkConsent === 'granted' ? () => void loadBookmarkLens(true) : undefined) : () => void loadBoardLens(true)}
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
              unsortedCount={lensItems.length}
              assignedCount={aiAssignedCount}
              virtualFolderCount={effectiveVirtualFolders.length}
              selectedVirtualFolder={selectedAiFolder}
              loading={aiLensLoading}
              fromCache={aiLensFromCache}
              error={aiLensError}
              hideAdoptActions
              hideReclassifyAction
              onReclassify={() => void loadBoardLens(true)}
              onOpenSettings={openAiSettings}
            />
          )}

          {ready && !loadFailed && isCurrentViewPrivate && (
            <div className="board-private-banner" data-testid="board-private-banner" role="note">
              <span className="board-private-banner-badge">
                <LockIcon className="board-private-banner-icon" />
                <span>{t.privateBannerTitle}</span>
              </span>
              <span className="board-private-banner-text">{t.privateBannerBody}</span>
            </div>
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
              hideReclassifyAction
              loading={aiBookmarkLensLoading}
              fromCache={aiBookmarkLensFromCache}
              error={aiBookmarkLensError}
              selectedFolderId={selectedBookmarkFolder}
              selectedAiFolderId={selectedAiBookmarkFolder?.id}
              privateFolderIds={privateBookmarkFolderIds}
              privateTooltip={t.privateFolderTooltip}
              privacyLocked={isPrivacyLocked}
              words={words}
              bookmarkSort={bookmarkSort}
              saved={visibleSavedByUrl}
              locale={locale}
              shared={shared}
              onSelectFolder={selectBookmarkFolder}
              onSelectAiFolder={id => { setBookmarkFolder(undefined); setSelectedAiBookmarkFolderId(id); }}
              onReclassify={() => void loadBookmarkLens(true)}
              onRequestOrganize={() => void confirmAiBookmarkConsent()}
              onOpenSettings={openAiSettings}
              onOpenUrl={sidePanel.openUrl}
              onAddBookmarkToBoard={bookmark => void addBookmarkToBoard(bookmark)}
            />
          )}

          {ready && section !== 'trash' && view === 'bookmarks' && !aiMode && (
            <BrowserBookmarks
              locale={locale} messages={shared} saved={visibleSavedByUrl} words={words} sort={boardSort}
              bookmarkSort={bookmarkSort} currentKey={null}
              folderId={words.length ? selectedBookmarkFolder : (selectedBookmarkFolder ?? bookmarkBarId)}
              onRootsChange={updateBookmarkRoots}
              privateFolderIds={privateBookmarkFolderIds}
              privacyLocked={isPrivacyLocked}
              onRequestUnlockFolder={requestUnlockBookmarkFolder}
              board={{
                onSelectFolder: selectBookmarkFolder,
                onFolderMoved: () => setFeedback({ text: t.bookmarkFolderMoved }),
                privateFolderIds: privateBookmarkFolderIds,
                privateTooltip: t.privateFolderTooltip,
              }}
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
              canManageGroups={showProjectGroups} readOnlyGroups={aiMode} aiVirtualGroupIds={aiVirtualGroupIds}
              projectGroups={gridProjectGroups} hasFilters={hasFilters}
              trashRetentionDays={trashRetentionDays} selecting={selecting} selected={selected} statusOpen={statusOpen}
              busy={busy} disableDrag={aiMode} batchKey={batchKey} gridRef={drag.grid} dragPreview={drag.preview}
              draggedItem={drag.draggedItem} dragGroupDrop={drag.groupDrop}
              onCloseStatus={handleCloseStatus} onClearFilters={clearFilters}
              onSelectAllProjects={() => { clearFilters(); selectProject('all'); }}
              groupActions={{
                onToggleCollapse: group => {
                  if (aiVirtualGroupIds.has(group.id)) {
                    setAiVirtualGroupCollapsed(prev => ({ ...prev, [group.id]: !prev[group.id] }));
                    return;
                  }
                  void run(() => setBoardGroupCollapsed(group.id, !group.collapsed));
                },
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
        privateProjectIds={privateProjectIds} privateBookmarkFolderIds={privateBookmarkFolderIds} privacyLocked={isPrivacyLocked}
        visibleTrashedItemIds={visibleTrashedItems.map(item => item.id)}
        visibleTrashedBookmarkIds={visibleTrashedBookmarks.map(entry => entry.id)}
        trashRetentionDays={trashRetentionDays}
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

      {inboxClassifyModal && (
        <BoardAiTreeModal
          state={inboxClassifyModal}
          locale={locale}
          projects={inboxClassifyModal.mode === 'board' ? publicProjects : projects}
          projectGroups={projectGroups}
          activeItems={activeItems}
          sourceItems={inboxClassifyModal.mode === 'groups' ? ungroupedProjectItems : unsortedActiveItems}
          messages={t}
          applying={inboxClassifyApplying}
          applyError={inboxClassifyError}
          onClose={closeInboxClassifyModal}
          onApplyBoard={moves => void applyInboxAiClassify(moves)}
          onApplyGroups={moves => void applyProjectAiGroup(moves)}
        />
      )}

      {aiOrganizingFolder && (
        <BookmarkFolderAiModal
          folder={aiOrganizingFolder}
          privateFolderIds={privateBookmarkFolderIds}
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

      <PrivacyUnlockModal
        open={Boolean(pendingPrivacyAction)}
        locale={locale}
        targetName={pendingPrivacyAction?.targetName}
        reason={pendingPrivacyAction?.kind === 'directory-action' ? 'modify' : 'enter'}
        onCancel={() => setPendingPrivacyAction(undefined)}
        onUnlocked={() => {
          const pending = pendingPrivacyAction;
          setPendingPrivacyAction(undefined);
          if (!pending) return;
          if (pending.kind === 'enter-project') {
            enterProject({ projectId: pending.projectId });
          } else if (pending.kind === 'enter-bookmark-folder') {
            enterBookmarkFolder(pending.folderId);
          } else if (pending.kind === 'expand-bookmark-folder') {
            pending.onExpand();
          } else if (pending.kind === 'directory-action') {
            directory.executeAction(pending.anchor, pending.action);
          } else if (pending.kind === 'add-bookmark-to-board') {
            void addBookmarkToBoard(pending.bookmark, true);
          }
        }}
      />

      <BoardDragGhost
        controller={ghost} draggedItem={drag.draggedItem} dragCount={drag.preview?.ids.length ?? 1}
        draggedBookmark={bookmarkDrag?.dragged} draggedProject={projects.find(p => p.id === projectDrag.source)}
        projectPointer={projectDrag.pointer} bookmarkPointer={bookmarkDrag?.pointer} messages={t}
      />
    </div>
  );
}
