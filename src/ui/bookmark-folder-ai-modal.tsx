import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  collectFolderScopeForAi, isAiActionableErrorCode,
  type AiFolderBookmarkInput, type AiFolderOrganizePlan,
} from '../core/ai';
import { webUrl } from '../core/db/library';
import type { Language } from '../core/db/types';
import { computeTreeMultiSelect, usePaneMarqueeSelect, useRightPaneMultiDrag, useTreeConnector } from './ai-tree-connector';
import type { BoardMessages } from './board-messages';
import {
  sendRuntimeMessage, useBackdropClose, useEscapeToClose, useMountedRef, useOutsidePointerDismiss, useReturnFocus,
} from './library-hooks';
import { DialogFooter, PopupDialog } from './popup-panels';
import { AiFolderIcon, MoveToFolderIcon, PopupIcon, sourceLabel } from './popup-parts';

type Node = chrome.bookmarks.BookmarkTreeNode;

const ROOT_TARGET_KEY = '__root__';

export interface BookmarkFolderAiUndoSnapshot {
  moves: Array<{ bookmarkId: string; previousParentId: string; previousIndex?: number }>;
  createdFolderIds: string[];
}

type ModalPhase =
  | { status: 'loading' }
  | { status: 'error'; message: string; detail?: string; errorCode?: string }
  | { status: 'empty' }
  | { status: 'preview'; plan: AiFolderOrganizePlan };

interface AiProposedFolder {
  key: string;
  name: string;
  existingFolderId?: string;
}

type TreeContextMenu =
  | { kind: 'folder'; key: string; x: number; y: number }
  | { kind: 'bookmark'; bookmarkIds: string[]; x: number; y: number };

function resolveErrorCopy(code: string | undefined, t: BoardMessages): string {
  switch (code) {
    case 'AI_QUOTA_EXCEEDED': return t.aiErrorQuotaExceeded;
    case 'AI_CONTEXT_TOO_LONG': return t.aiErrorContextTooLong;
    case 'AI_AUTH_FAILED': return t.aiErrorAuthFailed;
    case 'AI_RATE_LIMITED': return t.aiErrorRateLimited;
    default: return t.aiOrganizeFailed;
  }
}

function buildFolderBookmarkCounts(root: Node, privateFolderIds?: ReadonlySet<string>): Map<string, number> {
  const counts = new Map<string, number>();
  const walk = (node: Node): number => {
    if (privateFolderIds?.has(node.id)) {
      counts.set(node.id, 0);
      return 0;
    }
    let total = 0;
    for (const child of node.children ?? []) {
      if (child.url !== undefined) {
        if (webUrl(child.url)) total += 1;
      } else if (!privateFolderIds?.has(child.id)) {
        total += walk(child);
      }
    }
    counts.set(node.id, total);
    return total;
  };
  walk(root);
  return counts;
}

export async function undoBookmarkFolderOrganization(snapshot: BookmarkFolderAiUndoSnapshot): Promise<void> {
  if (typeof chrome.bookmarks?.move !== 'function') return;
  for (const move of snapshot.moves) {
    try {
      await chrome.bookmarks.move(move.bookmarkId, {
        parentId: move.previousParentId,
        ...(typeof move.previousIndex === 'number' ? { index: move.previousIndex } : {}),
      });
    } catch {
      try {
        await chrome.bookmarks.move(move.bookmarkId, { parentId: move.previousParentId });
      } catch {
        // Ignore bookmarks deleted in the meantime.
      }
    }
  }
  if (typeof chrome.bookmarks.getSubTree === 'function' && typeof chrome.bookmarks.remove === 'function') {
    for (const folderId of [...snapshot.createdFolderIds].reverse()) {
      try {
        const [node] = await chrome.bookmarks.getSubTree(folderId);
        if (node && node.url === undefined && (node.children?.length ?? 0) === 0) {
          await chrome.bookmarks.remove(folderId);
        }
      } catch {
        // Folder already removed or non-empty.
      }
    }
  }
}

export function BookmarkFolderAiModal({
  folder,
  privateFolderIds,
  locale,
  messages: t,
  onClose,
  onOpenSettings,
  onApplied,
}: {
  folder: Node;
  privateFolderIds?: ReadonlySet<string>;
  locale: Language;
  messages: BoardMessages;
  onClose: () => void;
  onOpenSettings: () => void;
  onApplied: (result: { movedCount: number; createdCount: number; undo: BookmarkFolderAiUndoSnapshot }) => void;
}) {
  const titleId = useId();
  const mountedRef = useMountedRef();
  const stageRef = useRef<HTMLDivElement>(null);
  const leftPaneRef = useRef<HTMLDivElement>(null);
  const rightPaneRef = useRef<HTMLDivElement>(null);
  const renameInputRef = useRef<HTMLInputElement>(null);

  const scope = useMemo(() => collectFolderScopeForAi(folder, privateFolderIds), [folder, privateFolderIds]);
  const directSubfolders = useMemo(
    () => (folder.children ?? []).filter(child => child.url === undefined && !privateFolderIds?.has(child.id)),
    [folder, privateFolderIds],
  );
  const bookmarkById = useMemo(() => new Map(scope.bookmarks.map(bm => [bm.id, bm])), [scope.bookmarks]);
  const folderCountById = useMemo(
    () => buildFolderBookmarkCounts(folder, privateFolderIds),
    [folder, privateFolderIds],
  );
  const totalFolderBookmarks = folderCountById.get(folder.id) ?? 0;

  const [phase, setPhase] = useState<ModalPhase>(() => (scope.bookmarks.length === 0 ? { status: 'empty' } : { status: 'loading' }));
  const [aiFolders, setAiFolders] = useState<AiProposedFolder[]>([]);
  const [assignments, setAssignments] = useState<Record<string, string>>({});
  const [selectedBookmarkId, setSelectedBookmarkId] = useState<string>();
  const [selectedBookmarkIds, setSelectedBookmarkIds] = useState<ReadonlySet<string>>(() => new Set());
  const [hoveredBookmarkId, setHoveredBookmarkId] = useState<string>();
  const [leftExpanded, setLeftExpanded] = useState<Record<string, boolean>>({});
  const [rightExpanded, setRightExpanded] = useState<Record<string, boolean>>({});
  const [renamingKey, setRenamingKey] = useState<string>();
  const [renameDraft, setRenameDraft] = useState('');
  const [contextMenu, setContextMenu] = useState<TreeContextMenu>();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [applying, setApplying] = useState(false);
  const [applyError, setApplyError] = useState<string>();
  const [partialUndo, setPartialUndo] = useState<BookmarkFolderAiUndoSnapshot>();
  const [undoingPartial, setUndoingPartial] = useState(false);
  const [layoutRev, setLayoutRev] = useState(0);

  const requestSeqRef = useRef(0);
  const applyingRef = useRef(false);
  const requestParamsRef = useRef({ folder, scope, bookmarkById, t });
  requestParamsRef.current = { folder, scope, bookmarkById, t };

  useReturnFocus(true);
  useOutsidePointerDismiss(Boolean(contextMenu), '[data-ai-tree-menu]', () => setContextMenu(undefined));

  const requestPlan = useCallback(async () => {
    const { folder: liveFolder, scope: liveScope, bookmarkById: liveBookmarkById, t: liveT } = requestParamsRef.current;
    const seq = ++requestSeqRef.current;
    if (liveScope.bookmarks.length === 0) {
      setPhase({ status: 'empty' });
      return;
    }
    setPhase({ status: 'loading' });
    setApplyError(undefined);
    setPartialUndo(undefined);
    setSelectedBookmarkId(undefined);
    setSelectedBookmarkIds(new Set());
    setRenamingKey(undefined);
    setContextMenu(undefined);
    try {
      const reply = await sendRuntimeMessage<AiFolderOrganizePlan>({
        type: 'DOTMARK_AI_ORGANIZE_FOLDER',
        folderId: liveFolder.id,
        folderTitle: liveFolder.title || liveT.bookmarkBar,
        bookmarks: liveScope.bookmarks,
        existingSubfolders: liveScope.existingSubfolders,
      });
      if (!mountedRef.current || requestSeqRef.current !== seq) return;
      if (!reply?.ok) {
        const code = reply?.error;
        const detail = typeof (reply as { detail?: unknown })?.detail === 'string'
          ? (reply as { detail?: string }).detail
          : undefined;
        setPhase({ status: 'error', message: resolveErrorCopy(code, requestParamsRef.current.t), detail, errorCode: code });
        return;
      }
      const plan = reply.data;
      if (!plan.groups.length) {
        setPhase({ status: 'empty' });
        return;
      }

      const nextFolders: AiProposedFolder[] = [];
      const nextAssignments: Record<string, string> = {};
      const nextRightExpanded: Record<string, boolean> = {};
      for (const group of plan.groups) {
        if (!group.existingFolderId) {
          nextFolders.push({ key: group.key, name: group.name });
          nextRightExpanded[group.key] = true;
        } else {
          nextRightExpanded[`existing:${group.existingFolderId}`] = true;
        }
        const targetKey = group.existingFolderId ? `existing:${group.existingFolderId}` : group.key;
        for (const bmId of group.bookmarkIds) {
          if (liveBookmarkById.has(bmId) && !(bmId in nextAssignments)) {
            nextAssignments[bmId] = targetKey;
          }
        }
      }
      for (const bm of liveScope.bookmarks) {
        if (!(bm.id in nextAssignments)) nextAssignments[bm.id] = ROOT_TARGET_KEY;
      }

      setAiFolders(nextFolders);
      setAssignments(nextAssignments);
      setRightExpanded(nextRightExpanded);
      setLayoutRev(r => r + 1);
      setPhase({ status: 'preview', plan });
    } catch (error) {
      if (!mountedRef.current || requestSeqRef.current !== seq) return;
      setPhase({
        status: 'error',
        message: requestParamsRef.current.t.aiOrganizeFailed,
        detail: error instanceof Error ? error.message : undefined,
      });
    }
  }, [mountedRef]);

  useEffect(() => {
    void requestPlan();
    return () => { requestSeqRef.current += 1; };
  }, [folder.id, requestPlan]);

  useEffect(() => {
    if (renamingKey) {
      renameInputRef.current?.focus?.();
      renameInputRef.current?.select?.();
    }
  }, [renamingKey]);

  useEscapeToClose(Boolean(contextMenu), () => setContextMenu(undefined));
  useEscapeToClose(!confirmOpen && !renamingKey && !contextMenu && selectedBookmarkIds.size > 0, () => {
    setSelectedBookmarkIds(new Set());
    setSelectedBookmarkId(undefined);
  }, applying);
  useEscapeToClose(!confirmOpen && !renamingKey && !contextMenu && selectedBookmarkIds.size === 0, onClose, applying);
  const backdropClose = useBackdropClose(onClose, applying || confirmOpen);

  const aiFolderByKey = useMemo(() => new Map(aiFolders.map(f => [f.key, f])), [aiFolders]);
  const existingSubById = useMemo(() => new Map(scope.existingSubfolders.map(s => [s.id, s])), [scope.existingSubfolders]);

  const assignedByTarget = useMemo(() => {
    const map = new Map<string, AiFolderBookmarkInput[]>();
    for (const bm of scope.bookmarks) {
      const key = assignments[bm.id] ?? ROOT_TARGET_KEY;
      const list = map.get(key) ?? [];
      list.push(bm);
      map.set(key, list);
    }
    return map;
  }, [assignments, scope.bookmarks]);

  const layoutKey = `${phase.status}|${layoutRev}`;
  const { connectors, recompute: computeConnector, scrollCounterpartIntoView } = useTreeConnector({
    stageRef,
    leftBodyRef: leftPaneRef,
    rightBodyRef: rightPaneRef,
    selectedId: selectedBookmarkId,
    selectedIds: selectedBookmarkIds,
    hoveredId: hoveredBookmarkId,
    leftAttr: 'data-left-bm-id',
    rightAttr: 'data-right-bm-id',
    layoutKey,
  });

  const expandTargetsFor = useCallback((ids: Iterable<string>) => {
    let changed = false;
    setRightExpanded(prev => {
      const next = { ...prev };
      for (const id of ids) {
        const targetKey = assignments[id];
        if (targetKey && targetKey !== ROOT_TARGET_KEY && !next[targetKey]) {
          next[targetKey] = true;
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    if (changed) setLayoutRev(r => r + 1);
  }, [assignments]);

  const leftMarquee = usePaneMarqueeSelect({
    paneRef: leftPaneRef,
    rowAttr: 'data-left-bm-id',
    baseSelectedIds: selectedBookmarkIds,
    disabled: applying,
    onSelectChange: (ids, lastId, finished) => {
      const nextSet = new Set(ids);
      setSelectedBookmarkIds(nextSet);
      setSelectedBookmarkId(lastId);
      if (ids.length > 0) expandTargetsFor(ids);
      if (finished && lastId) scrollCounterpartIntoView(lastId, 'left');
    },
  });

  const leftOrderedIds = useMemo(() => scope.bookmarks.map(bm => bm.id), [scope.bookmarks]);
  const rightOrderedIds = useMemo(() => {
    const ordered: string[] = [];
    for (const sub of directSubfolders) {
      const targetKey = `existing:${sub.id}`;
      if (rightExpanded[targetKey]) {
        for (const bm of assignedByTarget.get(targetKey) ?? []) ordered.push(bm.id);
      }
    }
    for (const aiFolder of aiFolders) {
      if (rightExpanded[aiFolder.key]) {
        for (const bm of assignedByTarget.get(aiFolder.key) ?? []) ordered.push(bm.id);
      }
    }
    for (const bm of assignedByTarget.get(ROOT_TARGET_KEY) ?? []) ordered.push(bm.id);
    return ordered;
  }, [aiFolders, assignedByTarget, directSubfolders, rightExpanded]);

  const selectBookmark = (
    bookmarkId: string,
    side: 'left' | 'right',
    mode: 'single' | 'toggle' | 'range' = 'single',
  ) => {
    const ordered = side === 'left' ? leftOrderedIds : rightOrderedIds;
    const nextSelected = computeTreeMultiSelect(selectedBookmarkIds, selectedBookmarkId, bookmarkId, ordered, mode);
    setSelectedBookmarkIds(nextSelected);
    const nextActive = nextSelected.has(bookmarkId)
      ? bookmarkId
      : [...nextSelected].at(-1);
    setSelectedBookmarkId(nextActive);
    if (nextSelected.size > 0) expandTargetsFor(nextSelected);
    if (nextActive) scrollCounterpartIntoView(nextActive, side);
  };

  const resolveEventSelectMode = (
    event: { shiftKey?: boolean },
  ): 'toggle' | 'range' => (event.shiftKey ? 'range' : 'toggle');

  const toggleGroupSelection = (targetKey: string, groupItems: readonly AiFolderBookmarkInput[]) => {
    if (applying || groupItems.length === 0) return;
    const ids = groupItems.map(bm => bm.id);
    const allChecked = ids.every(id => selectedBookmarkIds.has(id));
    setSelectedBookmarkIds(prev => {
      const next = new Set(prev);
      if (allChecked) {
        for (const id of ids) next.delete(id);
      } else {
        for (const id of ids) next.add(id);
      }
      return next;
    });
    if (allChecked) {
      setSelectedBookmarkId(prev => (prev && ids.includes(prev) ? undefined : prev));
    } else {
      const lastId = ids[ids.length - 1];
      setSelectedBookmarkId(lastId);
      setRightExpanded(prev => (prev[targetKey] ? prev : { ...prev, [targetKey]: true }));
      setLayoutRev(r => r + 1);
      if (lastId) scrollCounterpartIntoView(lastId, 'right');
    }
  };

  const moveBookmarksToTarget = (bookmarkIds: readonly string[], targetKey: string) => {
    const validIds = bookmarkIds.filter(id => bookmarkById.has(id));
    if (validIds.length === 0) return;
    setAssignments(prev => {
      const next = { ...prev };
      for (const id of validIds) next[id] = targetKey;
      return next;
    });
    if (targetKey !== ROOT_TARGET_KEY) {
      setRightExpanded(prev => ({ ...prev, [targetKey]: true }));
    }
    setLayoutRev(r => r + 1);
    setSelectedBookmarkId(validIds[validIds.length - 1]);
    setSelectedBookmarkIds(prev => {
      const next = new Set(prev);
      for (const id of validIds) next.add(id);
      return next;
    });
    setContextMenu(undefined);
  };

  const rightDrag = useRightPaneMultiDrag({
    paneRef: rightPaneRef,
    disabled: applying,
    onDrop: (ids, targetKey) => moveBookmarksToTarget(ids, targetKey),
  });

  const startRenameAiFolder = (key: string) => {
    const target = aiFolderByKey.get(key);
    if (!target || applying) return;
    setContextMenu(undefined);
    setRenamingKey(key);
    setRenameDraft(target.name);
  };

  const commitRenameAiFolder = () => {
    if (!renamingKey) return;
    const trimmed = renameDraft.trim();
    if (trimmed) {
      setAiFolders(prev => prev.map(f => (f.key === renamingKey ? { ...f, name: trimmed } : f)));
      setLayoutRev(r => r + 1);
    }
    setRenamingKey(undefined);
  };

  const movableBookmarkIds = useMemo(
    () => scope.bookmarks.filter(bm => (assignments[bm.id] ?? ROOT_TARGET_KEY) !== ROOT_TARGET_KEY).map(bm => bm.id),
    [assignments, scope.bookmarks],
  );
  const allMovableSelected = movableBookmarkIds.length > 0 && movableBookmarkIds.every(id => selectedBookmarkIds.has(id));

  const toggleSelectAll = useCallback(() => {
    if (applying || movableBookmarkIds.length === 0) return;
    if (allMovableSelected) {
      setSelectedBookmarkIds(new Set());
      setSelectedBookmarkId(undefined);
      return;
    }
    setSelectedBookmarkIds(new Set(movableBookmarkIds));
    setSelectedBookmarkId(movableBookmarkIds[movableBookmarkIds.length - 1]);
    expandTargetsFor(movableBookmarkIds);
  }, [allMovableSelected, applying, expandTargetsFor, movableBookmarkIds]);

  useEffect(() => {
    if (phase.status !== 'preview' || applying || renamingKey || confirmOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.key.toLowerCase() !== 'a') return;
      const target = event.target as HTMLElement | null;
      if (typeof target?.closest === 'function' && target.closest('input, textarea, [contenteditable="true"]')) return;
      if (movableBookmarkIds.length === 0) return;
      event.preventDefault();
      setSelectedBookmarkIds(new Set(movableBookmarkIds));
      setSelectedBookmarkId(movableBookmarkIds[movableBookmarkIds.length - 1]);
      expandTargetsFor(movableBookmarkIds);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [applying, confirmOpen, expandTargetsFor, movableBookmarkIds, phase.status, renamingKey]);

  const hasInvalidName = aiFolders.some(
    f => (assignedByTarget.get(f.key)?.some(bm => selectedBookmarkIds.has(bm.id)) ?? false) && !f.name.trim(),
  );

  const plannedImpact = useMemo(() => {
    if (phase.status !== 'preview') return { newFolderCount: 0, movedCount: 0 };
    const existingByLower = new Map(scope.existingSubfolders.map(sub => [sub.title.trim().toLowerCase(), sub.id]));
    const newFolderKeys = new Set<string>();
    let movedCount = 0;

    for (const [targetKey, items] of assignedByTarget) {
      if (!items.length || targetKey === ROOT_TARGET_KEY) continue;
      const selectedItems = items.filter(bm => selectedBookmarkIds.has(bm.id));
      if (selectedItems.length === 0) continue;
      if (targetKey.startsWith('existing:')) {
        const subId = targetKey.slice('existing:'.length);
        if (existingSubById.has(subId)) {
          movedCount += selectedItems.filter(bm => bm.parentId !== subId).length;
        }
        continue;
      }
      const aiFolder = aiFolderByKey.get(targetKey);
      const name = aiFolder?.name.trim() ?? '';
      if (!name) continue;
      const lower = name.toLowerCase();
      if (!existingByLower.has(lower)) newFolderKeys.add(lower);
      movedCount += selectedItems.length;
    }

    return { newFolderCount: newFolderKeys.size, movedCount };
  }, [aiFolderByKey, assignedByTarget, existingSubById, phase.status, scope.existingSubfolders, selectedBookmarkIds]);

  const applyConfirmed = async () => {
    if (phase.status !== 'preview' || applyingRef.current) return;
    applyingRef.current = true;
    setApplying(true);
    setApplyError(undefined);
    setPartialUndo(undefined);
    const createdFolderIds: string[] = [];
    const undoMoves: BookmarkFolderAiUndoSnapshot['moves'] = [];
    try {
      const existingByLower = new Map(scope.existingSubfolders.map(sub => [sub.title.trim().toLowerCase(), sub.id]));
      const createdByLower = new Map<string, string>();

      const indexById = new Map<string, number>();
      for (const [idx, child] of (folder.children ?? []).entries()) {
        if (child.url !== undefined) indexById.set(child.id, child.index ?? idx);
      }

      for (const [targetKey, items] of assignedByTarget) {
        if (!items.length || targetKey === ROOT_TARGET_KEY) continue;
        const selectedItems = items.filter(bm => selectedBookmarkIds.has(bm.id));
        if (selectedItems.length === 0) continue;
        let targetFolderId: string | undefined;

        if (targetKey.startsWith('existing:')) {
          const subId = targetKey.slice('existing:'.length);
          if (existingSubById.has(subId)) targetFolderId = subId;
        } else {
          const aiFolder = aiFolderByKey.get(targetKey);
          const name = aiFolder?.name.trim() ?? '';
          if (!name) continue;
          const lower = name.toLowerCase();
          targetFolderId = createdByLower.get(lower) ?? existingByLower.get(lower);
          if (!targetFolderId) {
            const created = await chrome.bookmarks.create({ parentId: folder.id, title: name });
            targetFolderId = created.id;
            createdByLower.set(lower, created.id);
            createdFolderIds.push(created.id);
          }
        }

        if (!targetFolderId) continue;
        for (const bm of selectedItems) {
          if (bm.parentId === targetFolderId) continue;
          await chrome.bookmarks.move(bm.id, { parentId: targetFolderId });
          undoMoves.push({
            bookmarkId: bm.id,
            previousParentId: bm.parentId,
            previousIndex: indexById.get(bm.id),
          });
        }
      }

      if (!mountedRef.current) return;
      setConfirmOpen(false);
      onApplied({
        movedCount: undoMoves.length,
        createdCount: createdFolderIds.length,
        undo: { moves: undoMoves, createdFolderIds },
      });
    } catch {
      if (mountedRef.current) {
        setConfirmOpen(false);
        setApplyError(t.updateFailed);
        if (undoMoves.length > 0 || createdFolderIds.length > 0) {
          setPartialUndo({ moves: undoMoves, createdFolderIds });
        }
      }
    } finally {
      applyingRef.current = false;
      if (mountedRef.current) setApplying(false);
    }
  };

  const handlePartialUndo = async () => {
    if (!partialUndo || undoingPartial) return;
    setUndoingPartial(true);
    try {
      await undoBookmarkFolderOrganization(partialUndo);
      if (mountedRef.current) {
        setPartialUndo(undefined);
        setApplyError(undefined);
      }
    } finally {
      if (mountedRef.current) setUndoingPartial(false);
    }
  };

  const renderNestedExistingChildren = (node: Node, side: 'left' | 'right', expandedMap: Record<string, boolean>, toggle: (id: string) => void) => {
    const children = node.children ?? [];
    if (!children.length) return null;
    return (
      <ul className="ai-tree-list ai-tree-children">
        {children.map(child => {
          if (child.url !== undefined) {
            const parsed = webUrl(child.url);
            if (!parsed) return null;
            return (
              <li key={child.id} className="ai-tree-node">
                <div className="ai-tree-bm-row" data-muted="true" title={parsed.href}>
                  <span className="ai-tree-bm-dot" aria-hidden="true" />
                  <span className="ai-folder-bm-title">{(child.title || parsed.href).trim()}</span>
                  <span className="ai-folder-bm-domain">{sourceLabel(parsed.href)}</span>
                </div>
              </li>
            );
          }
          if (privateFolderIds?.has(child.id)) return null;
          const subKey = `${side}-sub:${child.id}`;
          const expanded = Boolean(expandedMap[subKey]);
          const count = folderCountById.get(child.id) ?? 0;
          return (
            <li key={child.id} className="ai-tree-node">
              <div className="ai-tree-folder-row" onClick={() => toggle(subKey)}>
                <button
                  type="button"
                  className="ai-tree-toggle"
                  aria-expanded={expanded}
                  onClick={e => { e.stopPropagation(); toggle(subKey); }}
                >
                  <PopupIcon name="expand_more" />
                </button>
                <PopupIcon name="folder" />
                <span className="ai-tree-folder-label">{child.title.trim() || child.id}</span>
                <span className="ai-tree-count">{count}</span>
              </div>
              {expanded && renderNestedExistingChildren(child, side, expandedMap, toggle)}
            </li>
          );
        })}
      </ul>
    );
  };

  const renderRightMovableBookmark = (bm: AiFolderBookmarkInput, isMoved: boolean) => {
    const isSelected = selectedBookmarkIds.has(bm.id);
    const isUnchecked = isMoved && selectedBookmarkIds.size > 0 && !isSelected;
    const isDraggingThis = Boolean(rightDrag.dragState?.ids.includes(bm.id));
    const actionIds = isSelected && selectedBookmarkIds.size > 1 ? [...selectedBookmarkIds] : [bm.id];
    return (
    <li key={bm.id} className="ai-tree-node">
      <div
        className="ai-tree-bm-row"
        data-right-bm-id={bm.id}
        data-movable="true"
        data-moved={isMoved || undefined}
        data-selected={isSelected || undefined}
        data-unchecked={isUnchecked || undefined}
        data-dragging={isDraggingThis || undefined}
        title={bm.url}
        onPointerDown={event => rightDrag.startRowDrag(event, bm.id, bm.title, selectedBookmarkIds)}
        onPointerEnter={() => setHoveredBookmarkId(bm.id)}
        onPointerLeave={() => setHoveredBookmarkId(prev => (prev === bm.id ? undefined : prev))}
        onClick={event => {
          if (rightDrag.consumeSuppressedClick()) return;
          selectBookmark(bm.id, 'right', resolveEventSelectMode(event));
        }}
        onContextMenu={event => {
          event.preventDefault();
          event.stopPropagation();
          if (!isSelected) {
            setSelectedBookmarkId(bm.id);
            setSelectedBookmarkIds(new Set([bm.id]));
          }
          setContextMenu({ kind: 'bookmark', bookmarkIds: actionIds, x: event.clientX, y: event.clientY });
        }}
      >
        <button
          type="button"
          className="ai-tree-check"
          role="checkbox"
          aria-checked={isSelected}
          aria-label={t.aiFolderSelectItem}
          data-testid={`ai-select-right-bm-${bm.id}`}
          onClick={event => {
            event.stopPropagation();
            selectBookmark(bm.id, 'right', event.shiftKey ? 'range' : 'toggle');
          }}
        >
          <span className="ai-tree-check-box" aria-hidden="true">{isSelected && <PopupIcon name="check" />}</span>
        </button>
        <span className="ai-tree-bm-dot" aria-hidden="true" />
        <span className="ai-folder-bm-title">{bm.title}</span>
        {isMoved && <span className="ai-bookmark-added-badge">{t.aiFolderMovedBadge}</span>}
        <span className="ai-folder-bm-domain">{sourceLabel(bm.url)}</span>
        <button
          type="button"
          className="ai-tree-move-btn"
          data-testid={`ai-move-bm-${bm.id}`}
          aria-label={t.aiFolderMoveTo}
          title={t.aiFolderMoveTo}
          onClick={event => {
            event.stopPropagation();
            const rect = event.currentTarget.getBoundingClientRect();
            if (!isSelected) {
              setSelectedBookmarkId(bm.id);
              setSelectedBookmarkIds(new Set([bm.id]));
            }
            setContextMenu({ kind: 'bookmark', bookmarkIds: actionIds, x: rect.left, y: rect.bottom + 4 });
          }}
        >
          <MoveToFolderIcon />
        </button>
      </div>
    </li>
    );
  };

  const folderDisplayTitle = folder.title || t.bookmarkBar;
  const actionableError = phase.status === 'error' && isAiActionableErrorCode(phase.errorCode);
  const rootRemainingBookmarks = assignedByTarget.get(ROOT_TARGET_KEY) ?? [];
  const toggleLeft = (key: string) => {
    setLeftExpanded(prev => ({ ...prev, [key]: !prev[key] }));
    setLayoutRev(r => r + 1);
  };
  const toggleRight = (key: string) => {
    setRightExpanded(prev => ({ ...prev, [key]: !prev[key] }));
    setLayoutRev(r => r + 1);
  };

  return (
    <div className="ai-organize-backdrop" role="presentation" {...backdropClose}>
      <div
        id="bookmark-folder-ai-modal"
        className="ai-organize-modal ai-folder-modal liquid-glass-panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-busy={phase.status === 'loading' || applying}
        data-testid="bookmark-folder-ai-modal"
      >
        <div className="ai-organize-header">
          <div className="ai-organize-heading">
            <PopupIcon name="auto_awesome" />
            <h2 id={titleId}>{t.aiFolderModalTitle(folderDisplayTitle)}</h2>
          </div>
          <button
            type="button"
            className="popup-panel-icon popup-dialog-close"
            aria-label={t.close}
            title={t.close}
            disabled={applying}
            onClick={() => { if (!applying) onClose(); }}
          >
            <PopupIcon name="close" />
          </button>
        </div>

        {phase.status === 'loading' && (
          <div className="ai-organize-state" role="status">
            <span className="board-loader" aria-hidden="true" />
            <p>{t.aiFolderLoading}</p>
          </div>
        )}

        {phase.status === 'empty' && (
          <div className="ai-organize-state">
            <PopupIcon name="inbox" />
            <p>{t.aiFolderEmpty}</p>
            <div className="ai-organize-footer">
              <button type="button" className="board-secondary-button" onClick={onClose}>{t.close}</button>
            </div>
          </div>
        )}

        {phase.status === 'error' && (
          <div className="ai-organize-state" role="alert">
            <PopupIcon name="error" />
            <p>{phase.detail ? `${phase.message} (${phase.detail})` : phase.message}</p>
            <div className="ai-organize-footer">
              {actionableError && (
                <button type="button" className="board-secondary-button" onClick={onOpenSettings}>{t.aiCheckApi}</button>
              )}
              <button type="button" className="board-secondary-button" onClick={() => void requestPlan()}>{t.retry}</button>
              <button type="button" className="board-secondary-button" onClick={onClose}>{t.close}</button>
            </div>
          </div>
        )}

        {phase.status === 'preview' && (
          <>
            <p className="ai-folder-header-hint">{t.aiFolderTreeHint}</p>
            <div className="ai-folder-stage" ref={stageRef} data-locale={locale}>
              <section className="ai-folder-pane" aria-label={t.aiFolderCurrentPane}>
                <header className="ai-folder-pane-head">
                  <h3>{t.aiFolderCurrentPane}</h3>
                  <div className="ai-folder-pane-head-actions">
                    {movableBookmarkIds.length > 0 && (
                      <button
                        type="button"
                        className="ai-tree-batch-btn"
                        data-testid="ai-folder-select-all-btn"
                        disabled={applying}
                        onClick={toggleSelectAll}
                      >
                        {allMovableSelected ? t.aiFolderClearSelected : t.aiOrganizeSelectAll}
                      </button>
                    )}
                    <span>{t.bookmarkCount(totalFolderBookmarks)}</span>
                  </div>
                </header>
                <div
                  className="ai-folder-pane-body"
                  ref={leftPaneRef}
                  data-marquee-active={leftMarquee.marquee ? 'true' : undefined}
                  onPointerDown={leftMarquee.handlePointerDown}
                  onScroll={computeConnector}
                >
                  {leftMarquee.marquee && (
                    <div
                      className="ai-tree-marquee-box"
                      data-testid="ai-folder-marquee-box"
                      style={{
                        left: `${leftMarquee.marquee.left}px`,
                        top: `${leftMarquee.marquee.top}px`,
                        width: `${leftMarquee.marquee.width}px`,
                        height: `${leftMarquee.marquee.height}px`,
                      }}
                      aria-hidden="true"
                    />
                  )}
                  <div className="ai-tree-folder-row">
                    <PopupIcon name="folder_open" />
                    <span className="ai-tree-folder-label">{folderDisplayTitle}</span>
                    <span className="ai-tree-count">{totalFolderBookmarks}</span>
                  </div>
                  <ul className="ai-tree-list ai-tree-children">
                    {directSubfolders.map(sub => {
                      const subKey = `left:${sub.id}`;
                      const expanded = Boolean(leftExpanded[subKey]);
                      const count = folderCountById.get(sub.id) ?? 0;
                      return (
                        <li key={sub.id} className="ai-tree-node">
                          <div className="ai-tree-folder-row" onClick={() => toggleLeft(subKey)}>
                            <button
                              type="button"
                              className="ai-tree-toggle"
                              aria-expanded={expanded}
                              onClick={e => { e.stopPropagation(); toggleLeft(subKey); }}
                            >
                              <PopupIcon name="expand_more" />
                            </button>
                            <PopupIcon name="folder" />
                            <span className="ai-tree-folder-label">{sub.title.trim() || sub.id}</span>
                            <span className="ai-tree-count">{count}</span>
                          </div>
                          {expanded && renderNestedExistingChildren(sub, 'left', leftExpanded, toggleLeft)}
                        </li>
                      );
                    })}
                    {scope.bookmarks.map(bm => {
                      const moved = (assignments[bm.id] ?? ROOT_TARGET_KEY) !== ROOT_TARGET_KEY;
                      const isSelected = selectedBookmarkIds.has(bm.id);
                      return (
                        <li key={bm.id} className="ai-tree-node">
                          <div
                            className="ai-tree-bm-row"
                            data-left-bm-id={bm.id}
                            data-moved={moved || undefined}
                            data-selected={isSelected || undefined}
                            title={bm.url}
                            onPointerEnter={() => setHoveredBookmarkId(bm.id)}
                            onPointerLeave={() => setHoveredBookmarkId(prev => (prev === bm.id ? undefined : prev))}
                            onClick={event => {
                              if (leftMarquee.consumeSuppressedClick()) return;
                              selectBookmark(bm.id, 'left', resolveEventSelectMode(event));
                            }}
                          >
                            <button
                              type="button"
                              className="ai-tree-check"
                              role="checkbox"
                              aria-checked={isSelected}
                              aria-label={t.aiFolderSelectItem}
                              data-testid={`ai-select-left-bm-${bm.id}`}
                              onClick={event => {
                                event.stopPropagation();
                                selectBookmark(bm.id, 'left', event.shiftKey ? 'range' : 'toggle');
                              }}
                            >
                              <span className="ai-tree-check-box" aria-hidden="true">{isSelected && <PopupIcon name="check" />}</span>
                            </button>
                            <span className="ai-tree-bm-dot" aria-hidden="true" />
                            <span className="ai-folder-bm-title">{bm.title}</span>
                            <span className="ai-folder-bm-domain">{sourceLabel(bm.url)}</span>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              </section>

              <div className="ai-folder-gutter" aria-hidden="true" />

              {connectors.length > 0 && (
                <svg className="ai-folder-connector-svg" data-testid="ai-folder-connector-svg" aria-hidden="true">
                  {connectors.map(line => (
                    <g key={line.id} data-connector-id={line.id} data-active={line.active || undefined}>
                      <path
                        className="ai-folder-connector-path"
                        data-active={line.active || undefined}
                        data-dimmed={line.dimmed || undefined}
                        d={`M ${line.x1} ${line.y1} C ${line.x1 + 36} ${line.y1}, ${line.x2 - 36} ${line.y2}, ${line.x2} ${line.y2}`}
                      />
                      <circle className="ai-folder-connector-dot" data-active={line.active || undefined} data-dimmed={line.dimmed || undefined} cx={line.x1} cy={line.y1} r={line.active ? 3.5 : 2.8} />
                      <circle className="ai-folder-connector-dot" data-active={line.active || undefined} data-dimmed={line.dimmed || undefined} cx={line.x2} cy={line.y2} r={line.active ? 3.5 : 2.8} />
                    </g>
                  ))}
                </svg>
              )}

              <section className="ai-folder-pane" aria-label={t.aiFolderProposedPane}>
                <header className="ai-folder-pane-head">
                  <h3>{t.aiFolderProposedPane}</h3>
                  {selectedBookmarkIds.size > 0 ? (
                    <div className="ai-tree-batch-bar" data-testid="ai-folder-batch-bar">
                      <span className="ai-tree-batch-count">{t.selected(selectedBookmarkIds.size)}</span>
                      <button
                        type="button"
                        className="ai-tree-batch-btn"
                        data-testid="ai-folder-batch-move-btn"
                        disabled={applying}
                        onClick={event => {
                          const rect = event.currentTarget.getBoundingClientRect();
                          setContextMenu({ kind: 'bookmark', bookmarkIds: [...selectedBookmarkIds], x: rect.left, y: rect.bottom + 4 });
                        }}
                      >
                        <MoveToFolderIcon />
                        <span>{t.aiFolderMoveTo}</span>
                      </button>
                      <button
                        type="button"
                        className="ai-tree-batch-btn"
                        data-testid="ai-folder-batch-clear-btn"
                        disabled={applying}
                        onClick={() => { setSelectedBookmarkIds(new Set()); setSelectedBookmarkId(undefined); }}
                      >
                        {t.aiFolderClearSelected}
                      </button>
                    </div>
                  ) : (
                    <span>{t.bookmarkCount(totalFolderBookmarks)}</span>
                  )}
                </header>
                <div className="ai-folder-pane-body" ref={rightPaneRef} onScroll={computeConnector}>
                  <div
                    className="ai-tree-folder-row"
                    data-drop-target-key={ROOT_TARGET_KEY}
                    data-drop-over={rightDrag.dragState?.overTargetKey === ROOT_TARGET_KEY || undefined}
                  >
                    <PopupIcon name="folder_open" />
                    <span className="ai-tree-folder-label">{folderDisplayTitle}</span>
                    <span className="ai-tree-count">{totalFolderBookmarks}</span>
                  </div>
                  <ul className="ai-tree-list ai-tree-children">
                    {directSubfolders.map(sub => {
                      const targetKey = `existing:${sub.id}`;
                      const addedItems = assignedByTarget.get(targetKey) ?? [];
                      const selectedAddedCount = selectedBookmarkIds.size > 0
                        ? addedItems.filter(bm => selectedBookmarkIds.has(bm.id)).length
                        : addedItems.length;
                      const expanded = Boolean(rightExpanded[targetKey]);
                      const baseCount = folderCountById.get(sub.id) ?? 0;
                      const isOver = rightDrag.dragState?.overTargetKey === targetKey;
                      return (
                        <li
                          key={sub.id}
                          className="ai-tree-node"
                          data-ai-proposed-group={targetKey}
                          data-drop-target-key={targetKey}
                          data-drop-over={isOver || undefined}
                        >
                          <div
                            className="ai-tree-folder-row"
                            data-ai-added={selectedAddedCount > 0 || undefined}
                            data-drop-over={isOver || undefined}
                            onClick={() => toggleRight(targetKey)}
                          >
                            <button
                              type="button"
                              className="ai-tree-toggle"
                              aria-expanded={expanded}
                              onClick={e => { e.stopPropagation(); toggleRight(targetKey); }}
                            >
                              <PopupIcon name="expand_more" />
                            </button>
                            {addedItems.length > 0 && (() => {
                              const checkedInSub = addedItems.filter(bm => selectedBookmarkIds.has(bm.id)).length;
                              const checkState = checkedInSub === 0 ? false : checkedInSub === addedItems.length ? true : 'mixed';
                              return (
                                <button
                                  type="button"
                                  className="ai-tree-check ai-tree-folder-check"
                                  role="checkbox"
                                  aria-checked={checkState}
                                  aria-label={t.aiFolderSelectGroup}
                                  data-testid={`ai-select-group-${targetKey}`}
                                  onClick={e => { e.stopPropagation(); toggleGroupSelection(targetKey, addedItems); }}
                                >
                                  <span className="ai-tree-check-box" aria-hidden="true">
                                    {checkState === true ? <PopupIcon name="check" /> : checkState === 'mixed' ? <span className="ai-tree-check-mixed" /> : null}
                                  </span>
                                </button>
                              );
                            })()}
                            <PopupIcon name="folder" />
                            <span className="ai-tree-folder-label">{sub.title.trim() || sub.id}</span>
                            <span className="board-nav-trailing">
                              {selectedAddedCount > 0 && (
                                <span className="ai-bookmark-added-badge">+{selectedAddedCount}</span>
                              )}
                              <span className="ai-tree-count">{baseCount + selectedAddedCount}</span>
                            </span>
                          </div>
                          {expanded && (
                            <>
                              {addedItems.length > 0 && (
                                <ul className="ai-tree-list ai-tree-children">
                                  {addedItems.map(bm => renderRightMovableBookmark(bm, true))}
                                </ul>
                              )}
                              {renderNestedExistingChildren(sub, 'right', rightExpanded, toggleRight)}
                            </>
                          )}
                        </li>
                      );
                    })}

                    {aiFolders.map(aiFolder => {
                      const items = assignedByTarget.get(aiFolder.key) ?? [];
                      const selectedInFolder = items.filter(bm => selectedBookmarkIds.has(bm.id)).length;
                      const isUncheckedGroup = selectedBookmarkIds.size > 0 && selectedInFolder === 0;
                      const expanded = Boolean(rightExpanded[aiFolder.key]);
                      const isRenaming = renamingKey === aiFolder.key;
                      const isOver = rightDrag.dragState?.overTargetKey === aiFolder.key;
                      return (
                        <li
                          key={aiFolder.key}
                          className="ai-tree-node"
                          data-ai-proposed-group={aiFolder.key}
                          data-drop-target-key={aiFolder.key}
                          data-drop-over={isOver || undefined}
                        >
                          <div
                            className="ai-tree-folder-row"
                            data-ai-folder="true"
                            data-unchecked={isUncheckedGroup || undefined}
                            data-drop-over={isOver || undefined}
                            title={t.aiFolderRenameHint}
                            onClick={() => { if (!isRenaming) toggleRight(aiFolder.key); }}
                            onDoubleClick={event => {
                              event.stopPropagation();
                              startRenameAiFolder(aiFolder.key);
                            }}
                            onContextMenu={event => {
                              event.preventDefault();
                              event.stopPropagation();
                              setContextMenu({ kind: 'folder', key: aiFolder.key, x: event.clientX, y: event.clientY });
                            }}
                          >
                            <button
                              type="button"
                              className="ai-tree-toggle"
                              aria-expanded={expanded}
                              onClick={e => { e.stopPropagation(); toggleRight(aiFolder.key); }}
                            >
                              <PopupIcon name="expand_more" />
                            </button>
                            {items.length > 0 && (() => {
                              const checkState = selectedInFolder === 0 ? false : selectedInFolder === items.length ? true : 'mixed';
                              return (
                                <button
                                  type="button"
                                  className="ai-tree-check ai-tree-folder-check"
                                  role="checkbox"
                                  aria-checked={checkState}
                                  aria-label={t.aiFolderSelectGroup}
                                  data-testid={`ai-select-group-${aiFolder.key}`}
                                  onClick={e => { e.stopPropagation(); toggleGroupSelection(aiFolder.key, items); }}
                                  onDoubleClick={e => e.stopPropagation()}
                                >
                                  <span className="ai-tree-check-box" aria-hidden="true">
                                    {checkState === true ? <PopupIcon name="check" /> : checkState === 'mixed' ? <span className="ai-tree-check-mixed" /> : null}
                                  </span>
                                </button>
                              );
                            })()}
                            <AiFolderIcon />
                            {isRenaming ? (
                              <input
                                ref={renameInputRef}
                                type="text"
                                className="ai-folder-name-input"
                                data-testid="ai-folder-name-input"
                                aria-label={t.aiFolderRenameLabel}
                                placeholder={t.aiFolderRenamePlaceholder}
                                maxLength={40}
                                value={renameDraft}
                                onClick={e => e.stopPropagation()}
                                onChange={e => setRenameDraft(e.currentTarget.value)}
                                onBlur={commitRenameAiFolder}
                                onKeyDown={e => {
                                  if (e.key === 'Enter') { e.preventDefault(); commitRenameAiFolder(); }
                                  else if (e.key === 'Escape') { e.preventDefault(); setRenamingKey(undefined); }
                                }}
                              />
                            ) : (
                              <span className="ai-tree-folder-label" data-ai-folder-label={aiFolder.key}>
                                {aiFolder.name}
                              </span>
                            )}
                            <span className="ai-tree-count">
                              {selectedBookmarkIds.size > 0 && selectedInFolder !== items.length
                                ? `${selectedInFolder}/${items.length}`
                                : items.length}
                            </span>
                          </div>
                          {expanded && items.length > 0 && (
                            <ul className="ai-tree-list ai-tree-children">
                              {items.map(bm => renderRightMovableBookmark(bm, true))}
                            </ul>
                          )}
                        </li>
                      );
                    })}

                    {rootRemainingBookmarks.map(bm => renderRightMovableBookmark(bm, false))}
                  </ul>
                </div>
              </section>
            </div>

            {applyError && (
              <div className="popup-panel-error" role="alert">
                <span>{applyError}</span>
                {partialUndo && (
                  <button
                    type="button"
                    className="board-secondary-button"
                    data-testid="ai-folder-partial-undo-btn"
                    disabled={undoingPartial}
                    onClick={() => void handlePartialUndo()}
                  >
                    {t.undo}
                  </button>
                )}
              </div>
            )}

            <div className="ai-organize-footer">
              <span className="ai-folder-footer-hint">
                {movableBookmarkIds.length === 0
                  ? t.aiFolderNoChanges
                  : plannedImpact.movedCount === 0
                    ? t.aiFolderSelectPrompt
                    : t.aiFolderWarningSummary(folderDisplayTitle, plannedImpact.newFolderCount, plannedImpact.movedCount)}
              </span>
              <div className="ai-folder-footer-actions">
                <button type="button" className="board-secondary-button" disabled={applying} onClick={onClose}>
                  {t.cancel}
                </button>
                <button
                  type="button"
                  className="board-primary-button"
                  data-testid="ai-folder-confirm-btn"
                  disabled={applying || hasInvalidName || plannedImpact.movedCount === 0}
                  onClick={() => setConfirmOpen(true)}
                >
                  {t.aiFolderConfirmButton}
                </button>
              </div>
            </div>
          </>
        )}
      </div>

      {rightDrag.dragState && (
        <div
          className="ai-tree-drag-ghost liquid-glass-panel"
          data-testid="ai-tree-drag-ghost"
          style={{ left: `${rightDrag.dragState.x + 14}px`, top: `${rightDrag.dragState.y + 12}px` }}
          aria-hidden="true"
        >
          <span className="ai-tree-drag-ghost-title">{rightDrag.dragState.label}</span>
          {rightDrag.dragState.ids.length > 1 && (
            <span className="ai-tree-drag-ghost-count">{t.selected(rightDrag.dragState.ids.length)}</span>
          )}
        </div>
      )}

      {contextMenu && (
        <div
          className="ai-tree-context-menu liquid-glass-panel"
          data-ai-tree-menu="true"
          role="menu"
          style={{ left: Math.min(contextMenu.x, Math.max(12, (window.innerWidth || 1280) - 220)), top: Math.min(contextMenu.y, Math.max(12, (window.innerHeight || 800) - 280)) }}
        >
          {contextMenu.kind === 'folder' ? (
            <button
              type="button"
              role="menuitem"
              data-testid="ai-folder-context-rename"
              onClick={() => startRenameAiFolder(contextMenu.key)}
            >
              <PopupIcon name="edit" />
              <span>{t.renameAction}</span>
            </button>
          ) : (
            <>
              <span className="ai-tree-context-label">
                {contextMenu.bookmarkIds.length > 1
                  ? t.aiFolderMoveSelectedLabel(contextMenu.bookmarkIds.length)
                  : t.aiFolderMoveTo}
              </span>
              <button
                type="button"
                role="menuitem"
                data-move-target={ROOT_TARGET_KEY}
                onClick={() => moveBookmarksToTarget(contextMenu.bookmarkIds, ROOT_TARGET_KEY)}
              >
                <PopupIcon name="folder_open" />
                <span>{t.aiFolderKeepAtRoot}</span>
              </button>
              {directSubfolders.map(sub => {
                const key = `existing:${sub.id}`;
                return (
                  <button
                    type="button"
                    key={key}
                    role="menuitem"
                    data-move-target={key}
                    onClick={() => moveBookmarksToTarget(contextMenu.bookmarkIds, key)}
                  >
                    <PopupIcon name="folder" />
                    <span>{sub.title.trim() || sub.id}</span>
                  </button>
                );
              })}
              {aiFolders.map(aiFolder => (
                <button
                  type="button"
                  key={aiFolder.key}
                  role="menuitem"
                  data-move-target={aiFolder.key}
                  onClick={() => moveBookmarksToTarget(contextMenu.bookmarkIds, aiFolder.key)}
                >
                  <AiFolderIcon />
                  <span>{aiFolder.name}</span>
                </button>
              ))}
            </>
          )}
        </div>
      )}

      {confirmOpen && (
        <PopupDialog
          id="bookmark-folder-ai-confirm-dialog"
          title={t.aiFolderWarningTitle}
          closeLabel={t.close}
          busy={applying}
          onClose={() => setConfirmOpen(false)}
        >
          <div className="popup-dialog-field" data-testid="bookmark-folder-ai-confirm-dialog">
            <div className="ai-folder-warning-box" role="alert">
              <p className="ai-folder-warning-lead">{t.aiFolderWarningBody}</p>
              <p className="ai-folder-warning-summary">
                {t.aiFolderWarningSummary(folderDisplayTitle, plannedImpact.newFolderCount, plannedImpact.movedCount)}
              </p>
            </div>
          </div>
          <DialogFooter
            cancelLabel={t.cancel}
            submitLabel={applying ? t.aiOrganizeApplying : t.aiFolderWarningConfirm}
            busy={applying}
            onCancel={() => setConfirmOpen(false)}
            onConfirm={() => void applyConfirmed()}
          />
        </PopupDialog>
      )}
    </div>
  );
}
