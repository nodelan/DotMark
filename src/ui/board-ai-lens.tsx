import type { AiBoardLensVirtualFolder } from '../core/ai';
import type { Language } from '../core/db/types';
import { boardAiLensMessages, type BoardAiLensMessages } from './board-ai-lens-messages';
import { AiFolderIcon, InlineSvg, PopupIcon, SettingsIcon } from './popup-parts';
import './board-ai-lens.css';

export interface BoardAiLensError {
  code?: string;
  detail?: string;
}

export interface BoardAiPerspectiveBarProps {
  locale: Language;
  unsortedCount: number;
  assignedCount: number;
  virtualFolderCount: number;
  selectedVirtualFolder?: AiBoardLensVirtualFolder;
  loading: boolean;
  fromCache: boolean;
  error?: BoardAiLensError;
  adoptingAll?: boolean;
  adoptingFolderId?: string | null;
  hideAdoptActions?: boolean;
  hideReclassifyAction?: boolean;
  allowEmptyReclassify?: boolean;
  noticeOverride?: string;
  loadingOverride?: string;
  onReclassify: () => void;
  onAdoptAll?: () => void;
  onAdoptFolder?: (folder: AiBoardLensVirtualFolder) => void;
  onOpenSettings?: () => void;
}

const RefreshIcon = () => (
  <InlineSvg className="board-ai-lens-svg" strokeWidth={1.9}>
    <path d="M21 12a9 9 0 1 1-2.64-6.36" />
    <polyline points="21 3 21 9 15 9" />
  </InlineSvg>
);

export function resolveAiLensErrorMessage(error: BoardAiLensError, t: BoardAiLensMessages): string {
  switch (error.code) {
    case 'AI_QUOTA_EXCEEDED':
      return t.errorQuota;
    case 'AI_CONTEXT_TOO_LONG':
      return t.errorContext;
    case 'AI_AUTH_FAILED':
      return t.errorAuth;
    case 'AI_RATE_LIMITED':
      return t.errorRateLimit;
    default:
      return t.errorDefault;
  }
}

export function BoardAiPerspectiveBar({
  locale,
  unsortedCount,
  assignedCount,
  virtualFolderCount,
  selectedVirtualFolder,
  loading,
  fromCache,
  error,
  adoptingAll = false,
  adoptingFolderId = null,
  hideAdoptActions = false,
  hideReclassifyAction = false,
  allowEmptyReclassify = false,
  noticeOverride,
  loadingOverride,
  onReclassify,
  onAdoptAll,
  onAdoptFolder,
  onOpenSettings,
}: BoardAiPerspectiveBarProps) {
  const t = boardAiLensMessages[locale];
  const adoptingAny = adoptingAll || Boolean(adoptingFolderId);
  const adoptingCurrentFolder = Boolean(selectedVirtualFolder && adoptingFolderId === selectedVirtualFolder.id);
  const errorMessage = error ? resolveAiLensErrorMessage(error, t) : undefined;
  const errorDetail = error?.detail?.trim() && error.detail.trim() !== error.code ? error.detail.trim() : undefined;
  const state = loading ? 'loading' : error ? 'error' : 'ready';
  const canAdoptAll = Boolean(!hideAdoptActions && !loading && !error && assignedCount > 0 && onAdoptAll);
  const canAdoptFolder = Boolean(!hideAdoptActions && !loading && !error && selectedVirtualFolder && selectedVirtualFolder.itemIds.length > 0 && onAdoptFolder);
  const noticeText = noticeOverride ?? t.aiPerspectiveNotice(assignedCount);
  const loadingText = loadingOverride ?? t.loadingUnsorted;

  return (
    <div
      className="board-ai-perspective-bar"
      data-testid="board-ai-lens-banner"
      data-state={state}
      role={state === 'error' ? 'alert' : 'status'}
      aria-live={state === 'loading' ? 'polite' : undefined}
    >
      <div className="board-ai-perspective-info">
        {loading ? (
          <>
            <span className="board-ai-perspective-spinner" data-testid="board-ai-lens-loading" aria-hidden="true" />
            <span className="board-ai-perspective-text">{loadingText}</span>
          </>
        ) : error ? (
          <>
            <span className="board-ai-perspective-icon" aria-hidden="true">
              <PopupIcon name="error" />
            </span>
            <span className="board-ai-perspective-text" data-testid="board-ai-lens-error" title={errorDetail || errorMessage}>
              {errorDetail ? `${errorMessage} (${errorDetail})` : errorMessage}
            </span>
          </>
        ) : (
          <>
            <span className="board-ai-perspective-icon" aria-hidden="true">
              <PopupIcon name="auto_awesome" />
            </span>
            <span className="board-ai-perspective-text" title={noticeText}>
              {noticeText}
            </span>
            {virtualFolderCount > 0 && (
              <span className="board-ai-perspective-cache" data-testid="board-ai-lens-folder-count">
                <AiFolderIcon className="board-ai-folder-icon" />
                <span>{t.aiFolderCount(virtualFolderCount)}</span>
              </span>
            )}
            {fromCache && assignedCount > 0 && (
              <span className="board-ai-perspective-cache" data-testid="board-ai-lens-cached">
                <PopupIcon name="check_circle" />
                <span>{t.cachedHint}</span>
              </span>
            )}
          </>
        )}
      </div>

      <div className="board-ai-perspective-actions">
        {error && onOpenSettings && (
          <button
            type="button"
            className="board-ai-perspective-btn"
            data-testid="board-ai-lens-check-api"
            onClick={onOpenSettings}
          >
            <SettingsIcon />
            <span>{t.checkApiAction}</span>
          </button>
        )}

        {!hideReclassifyAction && (
          <button
            type="button"
            className="board-ai-perspective-btn"
            data-testid="board-ai-lens-regenerate"
            disabled={loading || adoptingAny || (!allowEmptyReclassify && unsortedCount === 0)}
            onClick={onReclassify}
          >
            <RefreshIcon />
            <span>{loading ? t.reclassifying : t.reclassify}</span>
          </button>
        )}

        {canAdoptFolder && selectedVirtualFolder && onAdoptFolder && (
          <button
            type="button"
            className="board-ai-perspective-btn"
            data-testid="board-ai-lens-adopt-folder"
            data-folder-id={selectedVirtualFolder.id}
            disabled={loading || adoptingAny}
            onClick={() => onAdoptFolder(selectedVirtualFolder)}
          >
            <AiFolderIcon className="board-ai-folder-icon" />
            <span>{adoptingCurrentFolder ? t.adopting : t.adoptFolderLabel}</span>
          </button>
        )}

        {canAdoptAll && onAdoptAll && (
          <button
            type="button"
            className="board-ai-perspective-btn board-ai-perspective-btn-primary"
            data-testid="board-ai-lens-adopt-all"
            disabled={loading || adoptingAny}
            onClick={onAdoptAll}
          >
            <PopupIcon name="library_add" />
            <span>{adoptingAll ? t.adopting : t.adoptAllLabel}</span>
          </button>
        )}
      </div>
    </div>
  );
}
