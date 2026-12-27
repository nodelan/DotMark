import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { isAiActionableErrorCode } from '../core/ai/health';
import { getPrivateBookmarkFolderIds } from '../core/ai/privacy-folders';
import type {
  AiOrganizeBoardMove, AiOrganizeBoardPlan, AiOrganizeBookmarkFolderInput,
  AiOrganizeBookmarkInput, AiOrganizeBookmarkMove, AiOrganizeBookmarkPlan,
  AiProjectGroupMove, AiProjectGroupPlan,
} from '../core/ai/types';
import { db } from '../core/db/database';
import {
  createProject, moveSavedPages, moveSavedPagesToGroup, trashProject, webUrl,
} from '../core/db/library';
import type { Item, Project } from '../core/db/types';
import type { BoardMessages } from './board-messages';
import type { BoardFeedback } from './board-types';
import { bookmarkBarNode } from './browser-bookmarks';
import {
  sendRuntimeMessage, useAutoDismiss, useBackdropClose, useEscapeToClose, useMountedRef, useReturnFocus,
} from './library-hooks';
import { PopupIcon, sourceLabel } from './popup-parts';

export type AiOrganizeMode = 'board' | 'bookmarks' | 'groups';

export type AiOrganizeModalState =
  | { status: 'loading'; mode: AiOrganizeMode; projectName?: string }
  | { status: 'error'; mode: AiOrganizeMode; message: string; detail?: string; errorCode?: string; projectName?: string }
  | { status: 'empty'; mode: AiOrganizeMode; projectName?: string }
  | { status: 'preview'; mode: 'board'; plan: AiOrganizeBoardPlan }
  | { status: 'preview'; mode: 'groups'; plan: AiProjectGroupPlan }
  | {
    status: 'preview';
    mode: 'bookmarks';
    plan: AiOrganizeBookmarkPlan;
    bookmarksBarId?: string;
    existingFolders?: AiOrganizeBookmarkFolderInput[];
  };

function openAiSettingsPage() {
  const url = typeof chrome !== 'undefined' && typeof chrome.runtime?.getURL === 'function'
    ? chrome.runtime.getURL('options.html#ai')
    : 'options.html#ai';
  if (typeof chrome !== 'undefined' && typeof chrome.tabs?.create === 'function') {
    void chrome.tabs.create({ url }).catch(() => {
      void chrome.runtime?.openOptionsPage?.();
    });
    return;
  }
  void chrome.runtime?.openOptionsPage?.();
}

function formatOrganizeError(code: string | undefined, t: BoardMessages): { message: string; detail?: string; errorCode?: string } {
  if (isAiActionableErrorCode(code)) {
    const detail = code === 'AI_QUOTA_EXCEEDED' ? t.aiErrorQuotaExceeded
      : code === 'AI_CONTEXT_TOO_LONG' ? t.aiErrorContextTooLong
      : code === 'AI_AUTH_FAILED' ? t.aiErrorAuthFailed
      : t.aiErrorRateLimited;
    return { message: t.aiOrganizeFailed, detail, errorCode: code };
  }
  return { message: t.aiOrganizeFailed };
}

export type AiOrganizeUndo =
  | {
    kind: 'board';
    snapshots: Array<{ itemId: string; previousProjectId: string | null; previousGroupId: string | null }>;
    createdProjectIds: string[];
  }
  | {
    kind: 'bookmarks';
    snapshots: Array<{ bookmarkId: string; previousParentId: string }>;
    createdFolderIds: string[];
  };

export interface AiOrganizeToastState {
  text: string;
  undo?: AiOrganizeUndo;
}

interface DiffRow {
  id: string;
  title: string;
  url: string;
  host: string;
  fromLabel: string;
  toLabel: string;
  isNewTarget: boolean;
  newTargetKey: string;
  reason: string;
}

const BOOKMARK_PERMISSION: chrome.permissions.Permissions = { permissions: ['bookmarks'] };

export function collectEditableBookmarksForAi(
  tree: readonly chrome.bookmarks.BookmarkTreeNode[],
  privateFolderIds?: ReadonlySet<string>,
): {
  bookmarks: AiOrganizeBookmarkInput[];
  folders: AiOrganizeBookmarkFolderInput[];
  bookmarksBarId: string | undefined;
} {
  const roots = tree.flatMap(node => (node.id === '0' && node.children ? node.children : [node]));
  const bookmarks: AiOrganizeBookmarkInput[] = [];
  const folders: AiOrganizeBookmarkFolderInput[] = [];

  function walk(
    nodes: readonly chrome.bookmarks.BookmarkTreeNode[],
    parentId: string | undefined,
    parentPath: string,
    writable: boolean,
  ) {
    for (const node of nodes) {
      const nodeWritable = writable && !node.unmodifiable;
      if (node.url !== undefined) {
        const parsed = webUrl(node.url);
        const resolvedParentId = node.parentId ?? parentId;
        if (!nodeWritable || !parsed || !resolvedParentId || resolvedParentId === '0') continue;
        bookmarks.push({
          id: node.id,
          title: (node.title || parsed.href).trim(),
          url: parsed.href,
          parentId: resolvedParentId,
          folderPath: parentPath,
        });
        continue;
      }

      if (privateFolderIds?.has(node.id)) continue;
      const title = (node.title ?? '').trim();
      const nextPath = title ? (parentPath ? `${parentPath} / ${title}` : title) : parentPath;
      if (nodeWritable && node.id !== '0') {
        folders.push({
          id: node.id,
          title: title || node.id,
          path: nextPath || title || node.id,
        });
      }
      if (node.children?.length) {
        walk(node.children, node.id, nextPath, nodeWritable);
      }
    }
  }

  walk(roots, undefined, '', true);
  const bar = bookmarkBarNode(roots) ?? roots.find(node => node.url === undefined && !node.unmodifiable);
  return { bookmarks, folders, bookmarksBarId: bar?.id };
}

async function ensureBookmarkPermission(): Promise<boolean> {
  try {
    const perms = chrome.permissions;
    if (typeof perms?.contains === 'function') {
      if (await perms.contains(BOOKMARK_PERMISSION)) return true;
      return typeof perms.request === 'function' ? Boolean(await perms.request(BOOKMARK_PERMISSION)) : false;
    }
    if (typeof perms?.request === 'function') {
      return Boolean(await perms.request(BOOKMARK_PERMISSION));
    }
    return typeof chrome.bookmarks?.getTree === 'function';
  } catch {
    return false;
  }
}

function buildDiffRows(
  state: Extract<AiOrganizeModalState, { status: 'preview' }>,
  projectNames: ReadonlyMap<string, string> | undefined,
  t: BoardMessages,
): DiffRow[] {
  if (state.mode === 'board') {
    return state.plan.moves.map(move => {
      const fromLabel = move.fromProjectId ? (projectNames?.get(move.fromProjectId) ?? t.moveToInbox) : t.moveToInbox;
      const toLabel = move.toProjectName.trim();
      const isNewTarget = Boolean(move.createProject || !move.toProjectId);
      return {
        id: move.itemId,
        title: move.title || move.url,
        url: move.url,
        host: sourceLabel(move.url),
        fromLabel,
        toLabel,
        isNewTarget,
        newTargetKey: isNewTarget ? toLabel.toLowerCase() : '',
        reason: move.reason,
      };
    });
  }

  if (state.mode === 'groups') {
    return state.plan.moves.map(move => ({
      id: move.itemId,
      title: move.title || move.url,
      url: move.url,
      host: sourceLabel(move.url),
      fromLabel: t.ungroupedSection,
      toLabel: move.toGroupName.trim(),
      isNewTarget: false,
      newTargetKey: '',
      reason: move.reason,
    }));
  }

  return state.plan.moves.map(move => {
    const fromLabel = move.fromFolderPath.trim() || t.bookmarkBar;
    const toLabel = move.toFolderName.trim();
    const isNewTarget = Boolean(move.createFolder || !move.toFolderId);
    return {
      id: move.bookmarkId,
      title: move.title || move.url,
      url: move.url,
      host: sourceLabel(move.url),
      fromLabel,
      toLabel,
      isNewTarget,
      newTargetKey: isNewTarget ? toLabel.toLowerCase() : '',
      reason: move.reason,
    };
  });
}

export interface AiOrganizeModalProps {
  state: AiOrganizeModalState;
  projectNames?: ReadonlyMap<string, string>;
  messages: BoardMessages;
  applying?: boolean;
  applyError?: string;
  onClose: () => void;
  onApplyBoard?: (moves: AiOrganizeBoardMove[]) => void | Promise<void>;
  onApplyGroups?: (moves: AiProjectGroupMove[]) => void | Promise<void>;
  onApplyBookmarks?: (moves: AiOrganizeBookmarkMove[]) => void | Promise<void>;
}

export function AiOrganizeModal({
  state,
  projectNames,
  messages: t,
  applying = false,
  applyError,
  onClose,
  onApplyBoard,
  onApplyGroups,
  onApplyBookmarks,
}: AiOrganizeModalProps) {
  const titleId = useId();
  useEscapeToClose(true, onClose, applying);
  useReturnFocus(true);

  const previewState = state.status === 'preview' ? state : undefined;
  const planRef = previewState?.plan;
  const rows = useMemo(
    () => (previewState ? buildDiffRows(previewState, projectNames, t) : []),
    [previewState, projectNames, t],
  );

  const [selectionState, setSelectionState] = useState<{ plan: unknown; ids: Set<string> }>(() => ({
    plan: planRef,
    ids: new Set(rows.map(row => row.id)),
  }));
  if (selectionState.plan !== planRef) {
    setSelectionState({ plan: planRef, ids: new Set(rows.map(row => row.id)) });
  }
  const selectedIds = useMemo(
    () => (selectionState.plan === planRef ? selectionState.ids : new Set(rows.map(row => row.id))),
    [selectionState, planRef, rows],
  );

  const selectedCount = selectedIds.size;
  const totalCount = rows.length;
  const allSelected = totalCount > 0 && selectedCount === totalCount;
  const newFoldersToCreateCount = useMemo(() => {
    const keys = new Set<string>();
    for (const row of rows) {
      if (selectedIds.has(row.id) && row.isNewTarget && row.newTargetKey) {
        keys.add(row.newTargetKey);
      }
    }
    return keys.size;
  }, [rows, selectedIds]);

  const toggleRow = (id: string) => {
    if (applying) return;
    const next = new Set(selectedIds);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setSelectionState({ plan: planRef, ids: next });
  };

  const toggleAll = () => {
    if (applying) return;
    setSelectionState({
      plan: planRef,
      ids: allSelected ? new Set() : new Set(rows.map(row => row.id)),
    });
  };

  const handleConfirm = () => {
    if (applying || !previewState || selectedCount === 0) return;
    if (previewState.mode === 'board') {
      const chosen = previewState.plan.moves.filter(move => selectedIds.has(move.itemId));
      void onApplyBoard?.(chosen);
    } else if (previewState.mode === 'groups') {
      const chosen = previewState.plan.moves.filter(move => selectedIds.has(move.itemId));
      void onApplyGroups?.(chosen);
    } else {
      const chosen = previewState.plan.moves.filter(move => selectedIds.has(move.bookmarkId));
      void onApplyBookmarks?.(chosen);
    }
  };

  const title = state.mode === 'board'
    ? t.aiOrganizeBoardTitle
    : state.mode === 'groups'
      ? (state.status === 'preview'
        ? t.aiGroupProjectTitle(state.plan.projectName)
        : state.projectName ? t.aiGroupProjectTitle(state.projectName) : t.aiGroupProject)
      : t.aiOrganizeBookmarksTitle;
  const backdropClose = useBackdropClose(onClose, applying);

  return (
    <div
      className="ai-organize-backdrop"
      role="presentation"
      {...backdropClose}
    >
      <div
        id="ai-organize-modal"
        className="ai-organize-modal liquid-glass-panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-busy={state.status === 'loading' || applying}
        data-ai-organize-mode={state.mode}
        data-ai-organize-status={state.status}
      >
        <div className="ai-organize-header">
          <div className="ai-organize-heading">
            <PopupIcon name={state.mode === 'bookmarks' ? 'folder' : 'auto_awesome'} />
            <h2 id={titleId}>{title}</h2>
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

        {state.status === 'loading' && (
          <>
            <div className="ai-organize-state" role="status">
              <span className="board-loader" aria-hidden="true" />
              <p>{t.aiOrganizeLoading}</p>
            </div>
            <div className="ai-organize-footer">
              <button
                type="button"
                className="popup-panel-button popup-panel-secondary"
                onClick={onClose}
              >
                {t.cancel}
              </button>
            </div>
          </>
        )}

        {state.status === 'error' && (
          <>
            <div className="ai-organize-state ai-organize-state-error" role="alert">
              <PopupIcon name="error" />
              <p>{state.message}</p>
              {state.detail && <p data-testid="ai-organize-error-detail">{state.detail}</p>}
            </div>
            <div className="ai-organize-footer">
              <button
                type="button"
                className="popup-panel-button popup-panel-secondary"
                onClick={onClose}
              >
                {t.close}
              </button>
              {isAiActionableErrorCode(state.errorCode) && (
                <button
                  type="button"
                  className="popup-panel-button popup-panel-primary"
                  data-testid="ai-error-check-api-btn"
                  onClick={openAiSettingsPage}
                >
                  {t.aiCheckApi}
                </button>
              )}
            </div>
          </>
        )}

        {state.status === 'empty' && (
          <>
            <div className="ai-organize-state" role="status">
              <PopupIcon name="check_circle" />
              <p>{state.mode === 'groups' ? t.aiGroupProjectEmpty : t.aiOrganizeEmpty}</p>
            </div>
            <div className="ai-organize-footer">
              <button
                type="button"
                className="popup-panel-button popup-panel-secondary"
                onClick={onClose}
              >
                {t.close}
              </button>
            </div>
          </>
        )}

        {state.status === 'preview' && (
          <>
            <div className="ai-organize-summary-bar">
              <span className="ai-organize-summary-text">
                {t.aiOrganizeSummary(selectedCount, totalCount, newFoldersToCreateCount)}
              </span>
              <button
                type="button"
                className="ai-organize-toggle-all"
                disabled={applying}
                onClick={toggleAll}
              >
                {allSelected ? t.aiOrganizeSelectNone : t.aiOrganizeSelectAll}
              </button>
            </div>

            <div className="ai-organize-list" role="list">
              {rows.map(row => {
                const checked = selectedIds.has(row.id);
                return (
                  <label
                    key={row.id}
                    className="ai-organize-row"
                    role="listitem"
                    data-unchecked={!checked || undefined}
                  >
                    <input
                      type="checkbox"
                      className="ai-organize-checkbox"
                      checked={checked}
                      disabled={applying}
                      aria-label={row.title}
                      onChange={() => toggleRow(row.id)}
                    />
                    <div className="ai-organize-row-body">
                      <div className="ai-organize-item-line">
                        <strong className="ai-organize-item-title">{row.title}</strong>
                        <span className="ai-organize-host" title={row.url}>{row.host}</span>
                      </div>
                      <div className="ai-organize-diff">
                        <span className="ai-organize-folder ai-organize-from">{row.fromLabel}</span>
                        <span className="ai-organize-arrow" aria-hidden="true">→</span>
                        <span className="ai-organize-folder ai-organize-to">{row.toLabel}</span>
                        {row.isNewTarget && (
                          <span className="ai-organize-new-badge">{t.aiOrganizeNewBadge}</span>
                        )}
                      </div>
                      {row.reason && <p className="ai-organize-reason">{row.reason}</p>}
                    </div>
                  </label>
                );
              })}
            </div>

            {applyError && (
              <p className="popup-panel-error ai-organize-apply-error" role="alert">{applyError}</p>
            )}

            <div className="ai-organize-footer">
              <button
                type="button"
                className="popup-panel-button popup-panel-secondary"
                disabled={applying}
                onClick={onClose}
              >
                {t.cancel}
              </button>
              <button
                type="button"
                className="popup-panel-button popup-panel-primary"
                disabled={applying || selectedCount === 0}
                onClick={handleConfirm}
              >
                {applying ? t.aiOrganizeApplying : t.aiOrganizeApply(selectedCount)}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

export function AiOrganizeToast({
  toast,
  busy,
  inert,
  messages: t,
  onUndo,
  onDismiss,
}: {
  toast: AiOrganizeToastState;
  busy: boolean;
  inert: boolean;
  messages: BoardMessages;
  onUndo: () => void;
  onDismiss: () => void;
}) {
  useAutoDismiss(toast, onDismiss, 8000);
  return (
    <div className="board-feedback liquid-glass-panel" data-ai-organize-toast="" inert={inert}>
      <span role="status">{toast.text}</span>
      {toast.undo && (
        <button type="button" disabled={busy} onClick={onUndo}>{t.undo}</button>
      )}
      <button type="button" aria-label={t.close} title={t.close} onClick={onDismiss}>
        <PopupIcon name="close" />
      </button>
    </div>
  );
}

async function removeEmptyCreatedBookmarkFolder(folderId: string): Promise<void> {
  const api = chrome.bookmarks;
  if (!api?.remove) return;
  try {
    if (typeof api.getChildren === 'function') {
      const children = await api.getChildren(folderId);
      if (children.length > 0) return;
    } else if (typeof api.getSubTree === 'function') {
      const [node] = await api.getSubTree(folderId);
      if (node?.children && node.children.length > 0) return;
    }
    await api.remove(folderId);
  } catch {
    // Ignore folders that were already deleted or are no longer empty.
  }
}

export function useAiOrganize({
  items,
  projects,
  projectId,
  messages: t,
  hasBoardFeedback,
  onClearBoardFeedback,
  onBoardFeedback,
}: {
  items: Item[];
  projects: Project[];
  projectId?: string;
  messages: BoardMessages;
  hasBoardFeedback: boolean;
  onClearBoardFeedback: () => void;
  onBoardFeedback: (feedback: BoardFeedback | undefined) => void;
}) {
  const [modal, setModal] = useState<AiOrganizeModalState>();
  const [applying, setApplying] = useState(false);
  const [applyError, setApplyError] = useState<string>();
  const [toast, setToast] = useState<AiOrganizeToastState>();
  const [undoing, setUndoing] = useState(false);
  const requestSeqRef = useRef(0);
  const applyingRef = useRef(false);
  const mountedRef = useMountedRef();
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const projectsRef = useRef(projects);
  projectsRef.current = projects;

  const dismissToast = useCallback(() => setToast(undefined), []);

  useEffect(() => {
    if (hasBoardFeedback) setToast(undefined);
  }, [hasBoardFeedback]);

  const closeModal = useCallback(() => {
    requestSeqRef.current += 1;
    setModal(undefined);
    setApplyError(undefined);
  }, []);

  const openBoardOrganize = useCallback(() => {
    const seq = ++requestSeqRef.current;
    setApplyError(undefined);
    setModal({ status: 'loading', mode: 'board' });
    void (async () => {
      try {
        const reply = await sendRuntimeMessage<AiOrganizeBoardPlan>({
          type: 'DOTMARK_AI_ORGANIZE_BOARD',
          projectId: projectId ?? undefined,
        });
        if (!mountedRef.current || requestSeqRef.current !== seq) return;
        if (!reply?.ok || !reply.data) {
          const err = formatOrganizeError(reply && !reply.ok ? reply.error : undefined, t);
          setModal({ status: 'error', mode: 'board', ...err });
          return;
        }
        if (reply.data.moves.length === 0) {
          setModal({ status: 'empty', mode: 'board' });
          return;
        }
        setModal({ status: 'preview', mode: 'board', plan: reply.data });
      } catch {
        if (!mountedRef.current || requestSeqRef.current !== seq) return;
        setModal({ status: 'error', mode: 'board', message: t.aiOrganizeFailed });
      }
    })();
  }, [mountedRef, projectId, t]);

  const openBookmarkOrganize = useCallback(() => {
    const seq = ++requestSeqRef.current;
    setApplyError(undefined);
    setModal({ status: 'loading', mode: 'bookmarks' });
    void (async () => {
      try {
        const permitted = await ensureBookmarkPermission();
        if (!mountedRef.current || requestSeqRef.current !== seq) return;
        if (!permitted || typeof chrome.bookmarks?.getTree !== 'function') {
          setModal({ status: 'error', mode: 'bookmarks', message: t.aiOrganizeNeedBookmarkPerm });
          return;
        }
        const [tree, privateIds] = await Promise.all([
          chrome.bookmarks.getTree(),
          getPrivateBookmarkFolderIds().catch(() => []),
        ]);
        if (!mountedRef.current || requestSeqRef.current !== seq) return;
        const { bookmarks, folders, bookmarksBarId } = collectEditableBookmarksForAi(tree, new Set(privateIds));
        if (bookmarks.length === 0) {
          setModal({ status: 'empty', mode: 'bookmarks' });
          return;
        }
        const reply = await sendRuntimeMessage<AiOrganizeBookmarkPlan>({
          type: 'DOTMARK_AI_ORGANIZE_BOOKMARKS',
          bookmarks,
          folders,
        });
        if (!mountedRef.current || requestSeqRef.current !== seq) return;
        if (!reply?.ok || !reply.data) {
          const err = formatOrganizeError(reply && !reply.ok ? reply.error : undefined, t);
          setModal({ status: 'error', mode: 'bookmarks', ...err });
          return;
        }
        if (reply.data.moves.length === 0) {
          setModal({ status: 'empty', mode: 'bookmarks' });
          return;
        }
        setModal({
          status: 'preview',
          mode: 'bookmarks',
          plan: reply.data,
          bookmarksBarId,
          existingFolders: folders,
        });
      } catch {
        if (!mountedRef.current || requestSeqRef.current !== seq) return;
        setModal({ status: 'error', mode: 'bookmarks', message: t.aiOrganizeFailed });
      }
    })();
  }, [mountedRef, t]);

  const applyBoardMoves = useCallback(async (selectedMoves: AiOrganizeBoardMove[]) => {
    if (!selectedMoves.length || applyingRef.current) return;
    applyingRef.current = true;
    setApplying(true);
    setApplyError(undefined);
    try {
      const currentItems = itemsRef.current;
      const currentProjects = projectsRef.current;
      const itemById = new Map(currentItems.map(item => [item.id, item]));
      const existingProjectIds = new Set(currentProjects.map(project => project.id));
      const existingByLower = new Map(currentProjects.map(project => [project.name.trim().toLowerCase(), project]));

      // Record undo snapshot BEFORE any mutation.
      const validMoves: Array<{ move: AiOrganizeBoardMove; item: Item }> = [];
      const snapshots: Extract<AiOrganizeUndo, { kind: 'board' }>['snapshots'] = [];
      for (const move of selectedMoves) {
        const item = itemById.get(move.itemId);
        if (!item || item.deletedAt !== null) continue;
        validMoves.push({ move, item });
        snapshots.push({
          itemId: move.itemId,
          previousProjectId: item.projectId,
          previousGroupId: item.groupId ?? null,
        });
      }

      const createdByLower = new Map<string, Project>();
      const createdProjectIds: string[] = [];
      const groupedIds = new Map<string | null, string[]>();

      for (const { move } of validMoves) {
        let targetProjectId: string | null = null;
        if (!move.createProject && move.toProjectId && existingProjectIds.has(move.toProjectId)) {
          targetProjectId = move.toProjectId;
        } else {
          const targetName = move.toProjectName.trim();
          if (!targetName) continue;
          const lower = targetName.toLowerCase();
          const existing = existingByLower.get(lower);
          if (existing) {
            targetProjectId = existing.id;
          } else {
            let created = createdByLower.get(lower);
            if (!created) {
              created = await createProject(targetName);
              createdByLower.set(lower, created);
              if (!existingProjectIds.has(created.id)) {
                createdProjectIds.push(created.id);
              }
            }
            targetProjectId = created.id;
          }
        }
        const bucket = groupedIds.get(targetProjectId) ?? [];
        bucket.push(move.itemId);
        groupedIds.set(targetProjectId, bucket);
      }

      let appliedCount = 0;
      for (const [targetProjectId, ids] of groupedIds) {
        await moveSavedPages(ids, targetProjectId);
        appliedCount += ids.length;
      }

      if (!mountedRef.current) return;
      const movedIds = new Set([...groupedIds.values()].flat());
      const appliedSnapshots = snapshots.filter(snap => movedIds.has(snap.itemId));
      setModal(undefined);
      onClearBoardFeedback();
      setToast({
        text: t.aiOrganizeApplied(appliedCount),
        undo: appliedSnapshots.length > 0 || createdProjectIds.length > 0
          ? { kind: 'board', snapshots: appliedSnapshots, createdProjectIds }
          : undefined,
      });
    } catch {
      if (mountedRef.current) setApplyError(t.updateFailed);
    } finally {
      applyingRef.current = false;
      if (mountedRef.current) setApplying(false);
    }
  }, [mountedRef, onClearBoardFeedback, t]);

  const applyBookmarkMoves = useCallback(async (selectedMoves: AiOrganizeBookmarkMove[]) => {
    if (!selectedMoves.length || applyingRef.current) return;
    applyingRef.current = true;
    setApplying(true);
    setApplyError(undefined);
    try {
      const preview = modal?.status === 'preview' && modal.mode === 'bookmarks' ? modal : undefined;
      let bookmarksBarId = preview?.bookmarksBarId;
      let existingFolders = preview?.existingFolders ?? [];
      if (!bookmarksBarId && typeof chrome.bookmarks?.getTree === 'function') {
        const [tree, privateIds] = await Promise.all([
          chrome.bookmarks.getTree(),
          getPrivateBookmarkFolderIds().catch(() => []),
        ]);
        const collected = collectEditableBookmarksForAi(tree, new Set(privateIds));
        bookmarksBarId = collected.bookmarksBarId;
        if (!existingFolders.length) existingFolders = collected.folders;
      }

      const existingFolderIds = new Set(existingFolders.map(folder => folder.id));
      const existingByLower = new Map<string, string>();
      for (const folder of existingFolders) {
        const titleKey = folder.title.trim().toLowerCase();
        if (titleKey && !existingByLower.has(titleKey)) existingByLower.set(titleKey, folder.id);
        const pathKey = folder.path.trim().toLowerCase();
        if (pathKey && !existingByLower.has(pathKey)) existingByLower.set(pathKey, folder.id);
      }

      // Record undo snapshot BEFORE any mutation.
      const plannedSnapshots = selectedMoves.map(move => ({
        bookmarkId: move.bookmarkId,
        previousParentId: move.fromParentId,
      }));
      const createdByLower = new Map<string, string>();
      const createdFolderIds: string[] = [];
      const appliedSnapshots: Array<{ bookmarkId: string; previousParentId: string }> = [];

      for (let i = 0; i < selectedMoves.length; i += 1) {
        const move = selectedMoves[i]!;
        let targetFolderId = !move.createFolder && move.toFolderId && (existingFolderIds.size === 0 || existingFolderIds.has(move.toFolderId))
          ? move.toFolderId
          : undefined;

        if (!targetFolderId) {
          const targetName = move.toFolderName.trim();
          if (!targetName) continue;
          const lower = targetName.toLowerCase();
          const reused = createdByLower.get(lower) ?? existingByLower.get(lower);
          if (reused) {
            targetFolderId = reused;
          } else {
            if (!bookmarksBarId) throw new Error('BOOKMARKS_BAR_UNAVAILABLE');
            const created = await chrome.bookmarks.create({ parentId: bookmarksBarId, title: targetName });
            targetFolderId = created.id;
            createdByLower.set(lower, created.id);
            createdFolderIds.push(created.id);
          }
        }

        if (targetFolderId === move.fromParentId) continue;
        await chrome.bookmarks.move(move.bookmarkId, { parentId: targetFolderId });
        appliedSnapshots.push(plannedSnapshots[i]!);
      }

      if (!mountedRef.current) return;
      setModal(undefined);
      onClearBoardFeedback();
      setToast({
        text: t.aiOrganizeApplied(appliedSnapshots.length),
        undo: appliedSnapshots.length > 0 || createdFolderIds.length > 0
          ? { kind: 'bookmarks', snapshots: appliedSnapshots, createdFolderIds }
          : undefined,
      });
    } catch {
      if (mountedRef.current) setApplyError(t.updateFailed);
    } finally {
      applyingRef.current = false;
      if (mountedRef.current) setApplying(false);
    }
  }, [modal, mountedRef, onClearBoardFeedback, t]);

  const undoLast = useCallback(async () => {
    const undo = toast?.undo;
    if (!undo || undoing) return;
    setUndoing(true);
    try {
      if (undo.kind === 'board') {
        const allIds = undo.snapshots.map(snap => snap.itemId);
        const liveRows = await db.items.bulkGet(allIds);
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
        for (const [groupId, { projectId: expectedProjectId, ids }] of byGroup) {
          const group = await db.boardGroups.get(groupId);
          if (group && group.deletedAt === null && group.projectId === expectedProjectId) {
            await moveSavedPagesToGroup(ids, groupId);
          }
        }
        for (const createdId of undo.createdProjectIds) {
          const remaining = await db.items.where('projectId').equals(createdId).filter(row => row.deletedAt === null).count();
          if (remaining === 0) await trashProject(createdId);
        }
      } else {
        for (const snap of undo.snapshots) {
          try {
            await chrome.bookmarks.move(snap.bookmarkId, { parentId: snap.previousParentId });
          } catch {
            // Ignore bookmarks deleted before undo so remaining bookmarks & empty folders still revert.
          }
        }
        for (const folderId of [...undo.createdFolderIds].reverse()) {
          await removeEmptyCreatedBookmarkFolder(folderId);
        }
      }

      if (!mountedRef.current) return;
      setToast(undefined);
      onBoardFeedback({ text: t.aiOrganizeUndone });
    } catch {
      if (mountedRef.current) onBoardFeedback({ text: t.updateFailed, error: true });
    } finally {
      if (mountedRef.current) setUndoing(false);
    }
  }, [mountedRef, onBoardFeedback, t.aiOrganizeUndone, t.updateFailed, toast, undoing]);

  return {
    modal,
    applying,
    applyError,
    toast,
    undoing,
    openBoardOrganize,
    openBookmarkOrganize,
    closeModal,
    applyBoardMoves,
    applyBookmarkMoves,
    undoLast,
    dismissToast,
  };
}
