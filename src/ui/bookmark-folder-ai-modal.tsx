import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import {
  collectFolderScopeForAi, isAiActionableErrorCode,
  type AiFolderBookmarkInput, type AiFolderOrganizeGroup, type AiFolderOrganizePlan,
} from '../core/ai';
import type { Language } from '../core/db/types';
import type { BoardMessages } from './board-messages';
import {
  sendRuntimeMessage, useBackdropClose, useEscapeToClose, useMountedRef,
} from './library-hooks';
import { DialogFooter, PopupDialog } from './popup-panels';
import { AiFolderIcon, PopupIcon, sourceLabel } from './popup-parts';

export interface BookmarkFolderAiUndoSnapshot {
  moves: Array<{ bookmarkId: string; previousParentId: string; previousIndex?: number }>;
  createdFolderIds: string[];
}

type ModalPhase =
  | { status: 'loading' }
  | { status: 'error'; message: string; detail?: string; errorCode?: string }
  | { status: 'empty' }
  | { status: 'preview'; plan: AiFolderOrganizePlan };

function resolveErrorCopy(code: string | undefined, t: BoardMessages): string {
  switch (code) {
    case 'AI_QUOTA_EXCEEDED': return t.aiErrorQuotaExceeded;
    case 'AI_CONTEXT_TOO_LONG': return t.aiErrorContextTooLong;
    case 'AI_AUTH_FAILED': return t.aiErrorAuthFailed;
    case 'AI_RATE_LIMITED': return t.aiErrorRateLimited;
    default: return t.aiOrganizeFailed;
  }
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
  folder: chrome.bookmarks.BookmarkTreeNode;
  locale: Language;
  messages: BoardMessages;
  onClose: () => void;
  onOpenSettings: () => void;
  onApplied: (result: { movedCount: number; createdCount: number; undo: BookmarkFolderAiUndoSnapshot }) => void;
}) {
  const titleId = useId();
  const mountedRef = useMountedRef();
  const scope = useMemo(() => collectFolderScopeForAi(folder), [folder]);
  const bookmarkById = useMemo(() => new Map(scope.bookmarks.map(bm => [bm.id, bm])), [scope.bookmarks]);
  const [phase, setPhase] = useState<ModalPhase>(() => (scope.bookmarks.length === 0 ? { status: 'empty' } : { status: 'loading' }));
  const [groupNames, setGroupNames] = useState<Record<string, string>>({});
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [applying, setApplying] = useState(false);
  const [applyError, setApplyError] = useState<string>();

  const requestPlan = useCallback(async () => {
    if (scope.bookmarks.length === 0) {
      setPhase({ status: 'empty' });
      return;
    }
    setPhase({ status: 'loading' });
    setApplyError(undefined);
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
      setGroupNames(Object.fromEntries(plan.groups.map(group => [group.key, group.name])));
      setPhase({ status: 'preview', plan });
    } catch (error) {
      if (!mountedRef.current) return;
      setPhase({
        status: 'error',
        message: t.aiOrganizeFailed,
        detail: error instanceof Error ? error.message : undefined,
      });
    }
  }, [folder.id, folder.title, mountedRef, scope.bookmarks, scope.existingSubfolders, t]);

  useEffect(() => {
    void requestPlan();
  }, [requestPlan]);

  useEscapeToClose(!confirmOpen, onClose, applying);
  const backdropClose = useBackdropClose(onClose, applying || confirmOpen);

  // Left pane: current organization inside the selected folder.
  const currentSections = useMemo(() => {
    const groups = new Map<string, { label: string; isDirect: boolean; bookmarks: AiFolderBookmarkInput[] }>();
    for (const bm of scope.bookmarks) {
      const key = bm.subfolderPath || '__direct__';
      const existing = groups.get(key);
      if (existing) {
        existing.bookmarks.push(bm);
      } else {
        groups.set(key, {
          label: bm.subfolderPath || t.aiFolderDirectGroup,
          isDirect: !bm.subfolderPath,
          bookmarks: [bm],
        });
      }
    }
    return [...groups.values()].sort((a, b) => Number(b.isDirect) - Number(a.isDirect));
  }, [scope.bookmarks, t.aiFolderDirectGroup]);

  const proposedGroups: AiFolderOrganizeGroup[] = phase.status === 'preview' ? phase.plan.groups : [];
  const hasInvalidName = proposedGroups.some(group => !(groupNames[group.key] ?? group.name).trim());

  // Compute exact impact preview for the secondary confirmation warning modal.
  const plannedImpact = useMemo(() => {
    if (phase.status !== 'preview') return { newFolderCount: 0, movedCount: 0 };
    const existingByLower = new Map(scope.existingSubfolders.map(sub => [sub.title.trim().toLowerCase(), sub.id]));
    const newFolderKeys = new Set<string>();
    let movedCount = 0;

    for (const group of phase.plan.groups) {
      const editedName = (groupNames[group.key] ?? group.name).trim();
      if (!editedName) continue;
      const lower = editedName.toLowerCase();
      const matchedExistingId = (group.existingFolderId && scope.existingSubfolders.some(s => s.id === group.existingFolderId && s.title.trim().toLowerCase() === lower))
        ? group.existingFolderId
        : existingByLower.get(lower);

      if (!matchedExistingId) newFolderKeys.add(lower);

      for (const bmId of group.bookmarkIds) {
        const bm = bookmarkById.get(bmId);
        if (!bm) continue;
        if (!matchedExistingId || bm.parentId !== matchedExistingId) {
          movedCount += 1;
        }
      }
    }
    return { newFolderCount: newFolderKeys.size, movedCount };
  }, [bookmarkById, groupNames, phase, scope.existingSubfolders]);

  const applyConfirmed = async () => {
    if (phase.status !== 'preview' || applying) return;
    setApplying(true);
    setApplyError(undefined);
    try {
      const existingByLower = new Map(scope.existingSubfolders.map(sub => [sub.title.trim().toLowerCase(), sub.id]));
      const createdByLower = new Map<string, string>();
      const createdFolderIds: string[] = [];
      const undoMoves: BookmarkFolderAiUndoSnapshot['moves'] = [];

      // Capture exact original indices for lossless undo before any move.
      const indexById = new Map<string, number>();
      const captureIndices = (node: chrome.bookmarks.BookmarkTreeNode) => {
        for (const [idx, child] of (node.children ?? []).entries()) {
          if (child.url !== undefined) indexById.set(child.id, child.index ?? idx);
          else captureIndices(child);
        }
      };
      captureIndices(folder);

      for (const group of phase.plan.groups) {
        const targetName = (groupNames[group.key] ?? group.name).trim();
        if (!targetName || !group.bookmarkIds.length) continue;
        const lower = targetName.toLowerCase();
        let targetFolderId = (group.existingFolderId && scope.existingSubfolders.some(s => s.id === group.existingFolderId && s.title.trim().toLowerCase() === lower))
          ? group.existingFolderId
          : (createdByLower.get(lower) ?? existingByLower.get(lower));

        if (!targetFolderId) {
          const created = await chrome.bookmarks.create({ parentId: folder.id, title: targetName });
          targetFolderId = created.id;
          createdByLower.set(lower, created.id);
          createdFolderIds.push(created.id);
        }

        for (const bmId of group.bookmarkIds) {
          const bm = bookmarkById.get(bmId);
          if (!bm || bm.parentId === targetFolderId) continue;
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

  const folderDisplayTitle = folder.title || t.bookmarkBar;
  const actionableError = phase.status === 'error' && isAiActionableErrorCode(phase.errorCode);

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
            <div className="ai-folder-split" data-locale={locale}>
              <section className="ai-folder-pane" aria-label={t.aiFolderCurrentPane}>
                <header className="ai-folder-pane-head">
                  <h3>{t.aiFolderCurrentPane}</h3>
                  <span>{t.bookmarkCount(scope.bookmarks.length)}</span>
                </header>
                <div className="ai-folder-pane-body">
                  {currentSections.map(section => (
                    <div key={section.label} className="ai-folder-group-card">
                      <div className="ai-folder-group-head">
                        <PopupIcon name={section.isDirect ? 'folder_open' : 'folder'} />
                        <span className="ai-folder-group-title">{section.label}</span>
                        <span className="ai-folder-group-count">{section.bookmarks.length}</span>
                      </div>
                      <ul className="ai-folder-bookmark-list">
                        {section.bookmarks.map(bm => (
                          <li key={bm.id} title={bm.url}>
                            <span className="ai-folder-bm-title">{bm.title}</span>
                            <span className="ai-folder-bm-domain">{sourceLabel(bm.url)}</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  ))}
                </div>
              </section>

              <section className="ai-folder-pane" aria-label={t.aiFolderProposedPane}>
                <header className="ai-folder-pane-head">
                  <h3>{t.aiFolderProposedPane}</h3>
                  <span>{t.bookmarkCount(scope.bookmarks.length)}</span>
                </header>
                <div className="ai-folder-pane-body">
                  {proposedGroups.map(group => {
                    const value = groupNames[group.key] ?? group.name;
                    const isExisting = Boolean(group.existingFolderId);
                    return (
                      <div key={group.key} className="ai-folder-group-card" data-ai-proposed-group={group.key}>
                        <div className="ai-folder-group-head ai-folder-group-head-editable">
                          {isExisting ? <PopupIcon name="folder" /> : <AiFolderIcon />}
                          <input
                            type="text"
                            className="ai-folder-name-input"
                            data-testid="ai-folder-name-input"
                            aria-label={t.aiFolderRenameLabel}
                            placeholder={t.aiFolderRenamePlaceholder}
                            maxLength={40}
                            value={value}
                            disabled={applying}
                            onChange={event => {
                              const next = event.currentTarget.value;
                              setGroupNames(prev => ({ ...prev, [group.key]: next }));
                            }}
                          />
                          <span className="ai-bookmark-added-badge">
                            {isExisting ? t.aiFolderExistingBadge : t.aiFolderNewBadge}
                          </span>
                          <span className="ai-folder-group-count">{group.bookmarkIds.length}</span>
                        </div>
                        <ul className="ai-folder-bookmark-list">
                          {group.bookmarkIds.map(id => {
                            const bm = bookmarkById.get(id);
                            if (!bm) return null;
                            return (
                              <li key={bm.id} title={bm.url}>
                                <span className="ai-folder-bm-title">{bm.title}</span>
                                <span className="ai-folder-bm-domain">{sourceLabel(bm.url)}</span>
                              </li>
                            );
                          })}
                        </ul>
                      </div>
                    );
                  })}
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
