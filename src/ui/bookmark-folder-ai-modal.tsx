import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  collectFolderScopeForAi, isAiActionableErrorCode,
  type AiFolderBookmarkInput, type AiFolderOrganizePlan,
} from '../core/ai';
import { webUrl } from '../core/db/library';
import type { Language } from '../core/db/types';
import type { BoardMessages } from './board-messages';
import {
  sendRuntimeMessage, useBackdropClose, useEscapeToClose, useMountedRef, useOutsidePointerDismiss,
} from './library-hooks';
import { DialogFooter, PopupDialog } from './popup-panels';
import { AiFolderIcon, PopupIcon, sourceLabel } from './popup-parts';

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
  | { kind: 'bookmark'; bookmarkId: string; x: number; y: number };

interface ConnectorLine {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

function resolveErrorCopy(code: string | undefined, t: BoardMessages): string {
  switch (code) {
    case 'AI_QUOTA_EXCEEDED': return t.aiErrorQuotaExceeded;
    case 'AI_CONTEXT_TOO_LONG': return t.aiErrorContextTooLong;
    case 'AI_AUTH_FAILED': return t.aiErrorAuthFailed;
    case 'AI_RATE_LIMITED': return t.aiErrorRateLimited;
    default: return t.aiOrganizeFailed;
  }
}

function countTreeBookmarks(node: Node): number {
  let total = 0;
  for (const child of node.children ?? []) {
    if (child.url !== undefined) {
      if (webUrl(child.url)) total += 1;
    } else {
      total += countTreeBookmarks(child);
    }
  }
  return total;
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
  locale,
  messages: t,
  onClose,
  onOpenSettings,
  onApplied,
}: {
  folder: Node;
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

  const scope = useMemo(() => collectFolderScopeForAi(folder), [folder]);
  const directSubfolders = useMemo(() => (folder.children ?? []).filter(child => child.url === undefined), [folder]);
  const bookmarkById = useMemo(() => new Map(scope.bookmarks.map(bm => [bm.id, bm])), [scope.bookmarks]);
  const totalFolderBookmarks = useMemo(() => countTreeBookmarks(folder), [folder]);

  const [phase, setPhase] = useState<ModalPhase>(() => (scope.bookmarks.length === 0 ? { status: 'empty' } : { status: 'loading' }));
  const [aiFolders, setAiFolders] = useState<AiProposedFolder[]>([]);
  const [assignments, setAssignments] = useState<Record<string, string>>({});
  const [selectedBookmarkId, setSelectedBookmarkId] = useState<string>();
  const [leftExpanded, setLeftExpanded] = useState<Record<string, boolean>>({});
  const [rightExpanded, setRightExpanded] = useState<Record<string, boolean>>({});
  const [renamingKey, setRenamingKey] = useState<string>();
  const [renameDraft, setRenameDraft] = useState('');
  const [draggingBookmarkId, setDraggingBookmarkId] = useState<string>();
  const [dropTargetKey, setDropTargetKey] = useState<string>();
  const [contextMenu, setContextMenu] = useState<TreeContextMenu>();
  const [connector, setConnector] = useState<ConnectorLine | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [applying, setApplying] = useState(false);
  const [applyError, setApplyError] = useState<string>();

  useOutsidePointerDismiss(Boolean(contextMenu), '[data-ai-tree-menu]', () => setContextMenu(undefined));

  const requestPlan = useCallback(async () => {
    if (scope.bookmarks.length === 0) {
      setPhase({ status: 'empty' });
      return;
    }
    setPhase({ status: 'loading' });
    setApplyError(undefined);
    setSelectedBookmarkId(undefined);
    setRenamingKey(undefined);
    setContextMenu(undefined);
    try {
      const reply = await sendRuntimeMessage<AiFolderOrganizePlan>({
        type: 'DOTMARK_AI_ORGANIZE_FOLDER',
        folderId: folder.id,
        folderTitle: folder.title || t.bookmarkBar,
        bookmarks: scope.bookmarks,
        existingSubfolders: scope.existingSubfolders,
      });
      if (!mountedRef.current) return;
      if (!reply?.ok) {
        const code = reply?.error;
        const detail = typeof (reply as { detail?: unknown })?.detail === 'string'
          ? (reply as { detail?: string }).detail
          : undefined;
        setPhase({ status: 'error', message: resolveErrorCopy(code, t), detail, errorCode: code });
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
          if (bookmarkById.has(bmId) && !(bmId in nextAssignments)) {
            nextAssignments[bmId] = targetKey;
          }
        }
      }
      for (const bm of scope.bookmarks) {
        if (!(bm.id in nextAssignments)) nextAssignments[bm.id] = ROOT_TARGET_KEY;
      }

      setAiFolders(nextFolders);
      setAssignments(nextAssignments);
      setRightExpanded(nextRightExpanded);
      setPhase({ status: 'preview', plan });
    } catch (error) {
      if (!mountedRef.current) return;
      setPhase({
        status: 'error',
        message: t.aiOrganizeFailed,
        detail: error instanceof Error ? error.message : undefined,
      });
    }
  }, [bookmarkById, folder.id, folder.title, mountedRef, scope.bookmarks, scope.existingSubfolders, t]);

  useEffect(() => {
    void requestPlan();
  }, [requestPlan]);

  useEffect(() => {
    if (renamingKey) {
      renameInputRef.current?.focus?.();
      renameInputRef.current?.select?.();
    }
  }, [renamingKey]);

  useEscapeToClose(!confirmOpen && !renamingKey && !contextMenu, onClose, applying);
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

  const computeConnector = useCallback(() => {
    if (!selectedBookmarkId || !stageRef.current || !leftPaneRef.current || !rightPaneRef.current) {
      setConnector(null);
      return;
    }
    const leftEl = stageRef.current.querySelector<HTMLElement>(`[data-left-bm-id="${selectedBookmarkId}"]`);
    const rightEl = stageRef.current.querySelector<HTMLElement>(`[data-right-bm-id="${selectedBookmarkId}"]`);
    if (!leftEl || !rightEl) {
      setConnector(null);
      return;
    }
    const stageRect = stageRef.current.getBoundingClientRect();
    const leftPaneRect = leftPaneRef.current.getBoundingClientRect();
    const rightPaneRect = rightPaneRef.current.getBoundingClientRect();
    const leftRect = leftEl.getBoundingClientRect();
    const rightRect = rightEl.getBoundingClientRect();
    if (stageRect.width === 0 || leftRect.height === 0 || rightRect.height === 0) {
      setConnector(null);
      return;
    }
    const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
    const y1 = clamp(leftRect.top + leftRect.height / 2, leftPaneRect.top + 8, leftPaneRect.bottom - 8) - stageRect.top;
    const y2 = clamp(rightRect.top + rightRect.height / 2, rightPaneRect.top + 8, rightPaneRect.bottom - 8) - stageRect.top;
    const x1 = leftPaneRect.right - stageRect.left;
    const x2 = rightPaneRect.left - stageRect.left;
    setConnector({ x1, y1, x2, y2 });
  }, [selectedBookmarkId]);

  useLayoutEffect(() => {
    computeConnector();
  }, [computeConnector, assignments, leftExpanded, rightExpanded, aiFolders, phase]);

  useEffect(() => {
    if (!selectedBookmarkId) return;
    const onResize = () => computeConnector();
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [computeConnector, selectedBookmarkId]);

  const selectBookmark = (bookmarkId: string, side: 'left' | 'right') => {
    setSelectedBookmarkId(bookmarkId);
    const targetKey = assignments[bookmarkId];
    if (targetKey && targetKey !== ROOT_TARGET_KEY) {
      setRightExpanded(prev => (prev[targetKey] ? prev : { ...prev, [targetKey]: true }));
    }
    const schedule = typeof globalThis.requestAnimationFrame === 'function'
      ? globalThis.requestAnimationFrame
      : (cb: () => void) => setTimeout(cb, 0);
    schedule(() => {
      const counterpartSelector = side === 'left'
        ? `[data-right-bm-id="${bookmarkId}"]`
        : `[data-left-bm-id="${bookmarkId}"]`;
      const counterpart = stageRef.current?.querySelector<HTMLElement>(counterpartSelector);
      if (counterpart && typeof counterpart.scrollIntoView === 'function') {
        counterpart.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      }
      computeConnector();
    });
  };

  const moveBookmarkToTarget = (bookmarkId: string, targetKey: string) => {
    if (!bookmarkById.has(bookmarkId)) return;
    setAssignments(prev => ({ ...prev, [bookmarkId]: targetKey }));
    if (targetKey !== ROOT_TARGET_KEY) {
      setRightExpanded(prev => ({ ...prev, [targetKey]: true }));
    }
    setSelectedBookmarkId(bookmarkId);
    setContextMenu(undefined);
    setDropTargetKey(undefined);
    setDraggingBookmarkId(undefined);
  };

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
    }
    setRenamingKey(undefined);
  };

  const hasInvalidName = aiFolders.some(f => (assignedByTarget.get(f.key)?.length ?? 0) > 0 && !f.name.trim());

  const plannedImpact = useMemo(() => {
    if (phase.status !== 'preview') return { newFolderCount: 0, movedCount: 0 };
    const existingByLower = new Map(scope.existingSubfolders.map(sub => [sub.title.trim().toLowerCase(), sub.id]));
    const newFolderKeys = new Set<string>();
    let movedCount = 0;

    for (const [targetKey, items] of assignedByTarget) {
      if (!items.length || targetKey === ROOT_TARGET_KEY) continue;
      if (targetKey.startsWith('existing:')) {
        const subId = targetKey.slice('existing:'.length);
        if (existingSubById.has(subId)) {
          movedCount += items.length;
        }
        continue;
      }
      const aiFolder = aiFolderByKey.get(targetKey);
      const name = aiFolder?.name.trim() ?? '';
      if (!name) continue;
      const lower = name.toLowerCase();
      if (!existingByLower.has(lower)) newFolderKeys.add(lower);
      movedCount += items.length;
    }

    return { newFolderCount: newFolderKeys.size, movedCount };
  }, [aiFolderByKey, assignedByTarget, existingSubById, phase.status, scope.existingSubfolders]);

  const applyConfirmed = async () => {
    if (phase.status !== 'preview' || applying) return;
    setApplying(true);
    setApplyError(undefined);
    try {
      const existingByLower = new Map(scope.existingSubfolders.map(sub => [sub.title.trim().toLowerCase(), sub.id]));
      const createdByLower = new Map<string, string>();
      const createdFolderIds: string[] = [];
      const undoMoves: BookmarkFolderAiUndoSnapshot['moves'] = [];

      const indexById = new Map<string, number>();
      for (const [idx, child] of (folder.children ?? []).entries()) {
        if (child.url !== undefined) indexById.set(child.id, child.index ?? idx);
      }

      for (const [targetKey, items] of assignedByTarget) {
        if (!items.length || targetKey === ROOT_TARGET_KEY) continue;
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
        for (const bm of items) {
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
      }
    } finally {
      if (mountedRef.current) setApplying(false);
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
          const subKey = `${side}-sub:${child.id}`;
          const expanded = Boolean(expandedMap[subKey]);
          const count = countTreeBookmarks(child);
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

  const renderRightMovableBookmark = (bm: AiFolderBookmarkInput, isMoved: boolean) => (
    <li key={bm.id} className="ai-tree-node">
      <div
        className="ai-tree-bm-row"
        data-right-bm-id={bm.id}
        data-movable="true"
        data-moved={isMoved || undefined}
        data-selected={selectedBookmarkId === bm.id || undefined}
        draggable={!applying}
        title={bm.url}
        onClick={() => selectBookmark(bm.id, 'right')}
        onContextMenu={event => {
          event.preventDefault();
          event.stopPropagation();
          setSelectedBookmarkId(bm.id);
          setContextMenu({ kind: 'bookmark', bookmarkId: bm.id, x: event.clientX, y: event.clientY });
        }}
        onDragStart={event => {
          setDraggingBookmarkId(bm.id);
          setSelectedBookmarkId(bm.id);
          event.dataTransfer?.setData('text/plain', bm.id);
        }}
        onDragEnd={() => {
          setDraggingBookmarkId(undefined);
          setDropTargetKey(undefined);
        }}
      >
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
            setSelectedBookmarkId(bm.id);
            setContextMenu({ kind: 'bookmark', bookmarkId: bm.id, x: rect.left, y: rect.bottom + 4 });
          }}
        >
          <PopupIcon name="drive_file_move" />
        </button>
      </div>
    </li>
  );

  const dropHandlers = (targetKey: string) => ({
    onDragOver: (event: React.DragEvent) => {
      if (!draggingBookmarkId) return;
      event.preventDefault();
      if (dropTargetKey !== targetKey) setDropTargetKey(targetKey);
    },
    onDragLeave: () => {
      if (dropTargetKey === targetKey) setDropTargetKey(undefined);
    },
    onDrop: (event: React.DragEvent) => {
      event.preventDefault();
      const bmId = draggingBookmarkId || event.dataTransfer?.getData('text/plain');
      if (bmId) moveBookmarkToTarget(bmId, targetKey);
    },
  });

  const folderDisplayTitle = folder.title || t.bookmarkBar;
  const actionableError = phase.status === 'error' && isAiActionableErrorCode(phase.errorCode);
  const rootRemainingBookmarks = assignedByTarget.get(ROOT_TARGET_KEY) ?? [];
  const toggleLeft = (key: string) => setLeftExpanded(prev => ({ ...prev, [key]: !prev[key] }));
  const toggleRight = (key: string) => setRightExpanded(prev => ({ ...prev, [key]: !prev[key] }));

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
                  <span>{t.bookmarkCount(totalFolderBookmarks)}</span>
                </header>
                <div className="ai-folder-pane-body" ref={leftPaneRef} onScroll={computeConnector}>
                  <div className="ai-tree-folder-row">
                    <PopupIcon name="folder_open" />
                    <span className="ai-tree-folder-label">{folderDisplayTitle}</span>
                    <span className="ai-tree-count">{totalFolderBookmarks}</span>
                  </div>
                  <ul className="ai-tree-list ai-tree-children">
                    {directSubfolders.map(sub => {
                      const subKey = `left:${sub.id}`;
                      const expanded = Boolean(leftExpanded[subKey]);
                      const count = countTreeBookmarks(sub);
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
                      return (
                        <li key={bm.id} className="ai-tree-node">
                          <div
                            className="ai-tree-bm-row"
                            data-left-bm-id={bm.id}
                            data-moved={moved || undefined}
                            data-selected={selectedBookmarkId === bm.id || undefined}
                            title={bm.url}
                            onClick={() => selectBookmark(bm.id, 'left')}
                          >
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

              {connector && (
                <svg className="ai-folder-connector-svg" data-testid="ai-folder-connector-svg" aria-hidden="true">
                  <path
                    className="ai-folder-connector-path"
                    d={`M ${connector.x1} ${connector.y1} C ${connector.x1 + 36} ${connector.y1}, ${connector.x2 - 36} ${connector.y2}, ${connector.x2} ${connector.y2}`}
                  />
                  <circle className="ai-folder-connector-dot" cx={connector.x1} cy={connector.y1} r={3.5} />
                  <circle className="ai-folder-connector-dot" cx={connector.x2} cy={connector.y2} r={3.5} />
                </svg>
              )}

              <section className="ai-folder-pane" aria-label={t.aiFolderProposedPane}>
                <header className="ai-folder-pane-head">
                  <h3>{t.aiFolderProposedPane}</h3>
                  <span>{t.bookmarkCount(totalFolderBookmarks)}</span>
                </header>
                <div className="ai-folder-pane-body" ref={rightPaneRef} onScroll={computeConnector}>
                  <div
                    className="ai-tree-folder-row"
                    data-drop-target-key={ROOT_TARGET_KEY}
                    data-drop-over={dropTargetKey === ROOT_TARGET_KEY || undefined}
                    {...dropHandlers(ROOT_TARGET_KEY)}
                  >
                    <PopupIcon name="folder_open" />
                    <span className="ai-tree-folder-label">{folderDisplayTitle}</span>
                    <span className="ai-tree-count">{totalFolderBookmarks}</span>
                  </div>
                  <ul className="ai-tree-list ai-tree-children">
                    {directSubfolders.map(sub => {
                      const targetKey = `existing:${sub.id}`;
                      const addedItems = assignedByTarget.get(targetKey) ?? [];
                      const expanded = Boolean(rightExpanded[targetKey]);
                      const baseCount = countTreeBookmarks(sub);
                      return (
                        <li key={sub.id} className="ai-tree-node" data-ai-proposed-group={targetKey}>
                          <div
                            className="ai-tree-folder-row"
                            data-ai-added={addedItems.length > 0 || undefined}
                            data-drop-target-key={targetKey}
                            data-drop-over={dropTargetKey === targetKey || undefined}
                            onClick={() => toggleRight(targetKey)}
                            {...dropHandlers(targetKey)}
                          >
                            <button
                              type="button"
                              className="ai-tree-toggle"
                              aria-expanded={expanded}
                              onClick={e => { e.stopPropagation(); toggleRight(targetKey); }}
                            >
                              <PopupIcon name="expand_more" />
                            </button>
                            <PopupIcon name="folder" />
                            <span className="ai-tree-folder-label">{sub.title.trim() || sub.id}</span>
                            <span className="board-nav-trailing">
                              {addedItems.length > 0 && (
                                <span className="ai-bookmark-added-badge">+{addedItems.length}</span>
                              )}
                              <span className="ai-tree-count">{baseCount + addedItems.length}</span>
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
                      const expanded = Boolean(rightExpanded[aiFolder.key]);
                      const isRenaming = renamingKey === aiFolder.key;
                      return (
                        <li key={aiFolder.key} className="ai-tree-node" data-ai-proposed-group={aiFolder.key}>
                          <div
                            className="ai-tree-folder-row"
                            data-ai-folder="true"
                            data-drop-target-key={aiFolder.key}
                            data-drop-over={dropTargetKey === aiFolder.key || undefined}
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
                            {...dropHandlers(aiFolder.key)}
                          >
                            <button
                              type="button"
                              className="ai-tree-toggle"
                              aria-expanded={expanded}
                              onClick={e => { e.stopPropagation(); toggleRight(aiFolder.key); }}
                            >
                              <PopupIcon name="expand_more" />
                            </button>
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
                            <span className="ai-tree-count">{items.length}</span>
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

            {applyError && <p className="popup-panel-error" role="alert">{applyError}</p>}

            <div className="ai-organize-footer">
              <span className="ai-folder-footer-hint">
                {plannedImpact.movedCount === 0
                  ? t.aiFolderNoChanges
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

      {contextMenu && (
        <div
          className="ai-tree-context-menu liquid-glass-panel"
          data-ai-tree-menu="true"
          role="menu"
          style={{ left: Math.min(contextMenu.x, Math.max(12, window.innerWidth - 220)), top: Math.min(contextMenu.y, Math.max(12, window.innerHeight - 280)) }}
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
              <span className="ai-tree-context-label">{t.aiFolderMoveTo}</span>
              <button
                type="button"
                role="menuitem"
                data-move-target={ROOT_TARGET_KEY}
                onClick={() => moveBookmarkToTarget(contextMenu.bookmarkId, ROOT_TARGET_KEY)}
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
                    onClick={() => moveBookmarkToTarget(contextMenu.bookmarkId, key)}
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
                  onClick={() => moveBookmarkToTarget(contextMenu.bookmarkId, aiFolder.key)}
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
