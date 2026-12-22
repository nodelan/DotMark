import { useMemo } from 'react';
import type { Item, Language, Note } from '../core/db/types';
import { boardAiLensMessages, type BoardAiLensMessages } from './board-ai-lens-messages';
import { InlineSvg, PopupIcon, SettingsIcon, SourceMark, savedDate } from './popup-parts';
import './board-ai-lens.css';

export interface BoardAiLensGroup {
  id: string;
  title: string;
  reason: string;
  itemIds: string[];
}

export interface BoardAiLensItemNote {
  summary?: string;
  reason?: string;
}

export interface BoardAiLensPlan {
  scopeKey: string;
  fingerprint: string;
  generatedAt: number;
  groups: BoardAiLensGroup[];
  itemNotes: Record<string, BoardAiLensItemNote>;
}

export interface BoardAiLensError {
  code?: string;
  detail?: string;
}

export interface BoardAiLensToggleProps {
  active: boolean;
  enabled: boolean;
  busy?: boolean;
  locale: Language;
  onToggle: () => void;
}

export interface BoardAiLensViewProps {
  locale: Language;
  items: Item[];
  notes: Map<string, Note>;
  projectNames: Map<string, string>;
  plan: BoardAiLensPlan | null;
  loading: boolean;
  fromCache: boolean;
  error?: BoardAiLensError;
  adoptingGroupId?: string | null;
  adoptingAll?: boolean;
  canAdoptAsSubGroups: boolean;
  onRegenerate: () => void;
  onExit: () => void;
  onAdoptGroup?: (group: BoardAiLensGroup) => void;
  onAdoptAll?: () => void;
  onOpenSettings?: () => void;
  onOpenItem: (item: Item) => void;
  onOpenNote: (item: Item) => void;
}

const RefreshIcon = () => (
  <InlineSvg className="board-ai-lens-svg" strokeWidth={1.9}>
    <path d="M21 12a9 9 0 1 1-2.64-6.36" />
    <polyline points="21 3 21 9 15 9" />
  </InlineSvg>
);

const ClassicViewIcon = () => (
  <InlineSvg className="board-ai-lens-svg" strokeWidth={1.9}>
    <line x1="19" y1="12" x2="5" y2="12" />
    <polyline points="11 6 5 12 11 18" />
  </InlineSvg>
);

function extractDomain(url: string, fallbackSiteName: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.hostname.replace(/^www\./, '');
    }
  } catch {
    // Fall back to saved siteName when URL is non-standard.
  }
  return fallbackSiteName.trim() || url;
}

function resolveAiLensErrorMessage(error: BoardAiLensError, t: BoardAiLensMessages): string {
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

export function BoardAiLensToggle({
  active,
  enabled,
  busy = false,
  locale,
  onToggle,
}: BoardAiLensToggleProps) {
  const t = boardAiLensMessages[locale];
  const tooltip = enabled ? t.toggleTooltip : t.toggleLockedTooltip;

  return (
    <button
      type="button"
      className="board-secondary-button board-ai-lens-toggle"
      data-testid="board-ai-lens-toggle"
      aria-pressed={active}
      disabled={!enabled || busy}
      title={tooltip}
      onClick={onToggle}
    >
      <PopupIcon name="auto_awesome" />
      <span>{t.toggleLabel}</span>
    </button>
  );
}

export function BoardAiLensView({
  locale,
  items,
  notes,
  projectNames,
  plan,
  loading,
  fromCache,
  error,
  adoptingGroupId,
  adoptingAll = false,
  canAdoptAsSubGroups,
  onRegenerate,
  onExit,
  onAdoptGroup,
  onAdoptAll,
  onOpenSettings,
  onOpenItem,
  onOpenNote,
}: BoardAiLensViewProps) {
  const t = boardAiLensMessages[locale];
  const adoptingAny = adoptingAll || Boolean(adoptingGroupId);

  const resolvedGroups = useMemo(() => {
    if (!plan || items.length === 0) return [];
    const itemById = new Map(items.map(item => [item.id, item]));
    const buckets: Array<{ group: BoardAiLensGroup; items: Item[] }> = [];
    for (const group of plan.groups) {
      const seen = new Set<string>();
      const groupItems: Item[] = [];
      for (const id of group.itemIds) {
        if (seen.has(id)) continue;
        seen.add(id);
        const item = itemById.get(id);
        if (item) groupItems.push(item);
      }
      if (groupItems.length > 0) {
        buckets.push({ group, items: groupItems });
      }
    }
    return buckets;
  }, [items, plan]);

  const errorMessage = error ? resolveAiLensErrorMessage(error, t) : undefined;
  const errorDetail = error?.detail?.trim() && error.detail.trim() !== error.code ? error.detail.trim() : undefined;
  const showAdoptAll = Boolean(plan && resolvedGroups.length > 0 && onAdoptAll);

  return (
    <section className="board-ai-lens" data-testid="board-ai-lens-view" aria-label={t.bannerBadge}>
      <div className="board-ai-lens-banner liquid-glass-card" data-testid="board-ai-lens-banner">
        <div className="board-ai-lens-banner-info">
          <span className="board-ai-lens-badge">
            <PopupIcon name="auto_awesome" />
            <span>{t.bannerBadge}</span>
          </span>
          <span className="board-ai-lens-banner-sep" aria-hidden="true">·</span>
          <span className="board-ai-lens-banner-notice">{t.bannerNotice}</span>
          {fromCache && plan && !loading && (
            <span className="board-ai-lens-cache-pill" data-testid="board-ai-lens-cached">
              <PopupIcon name="check_circle" />
              <span>{t.cachedHint}</span>
            </span>
          )}
        </div>

        <div className="board-ai-lens-banner-actions">
          <button
            type="button"
            className="board-secondary-button board-ai-lens-action"
            data-testid="board-ai-lens-regenerate"
            disabled={loading || adoptingAny || items.length === 0}
            onClick={onRegenerate}
          >
            <RefreshIcon />
            <span>{loading ? t.regenerating : t.regenerate}</span>
          </button>

          {showAdoptAll && (
            <button
              type="button"
              className="board-secondary-button board-ai-lens-action board-ai-lens-adopt-all"
              data-testid="board-ai-lens-adopt-all"
              disabled={loading || adoptingAny}
              title={!canAdoptAsSubGroups ? t.adoptAllUnavailableHint : undefined}
              onClick={onAdoptAll}
            >
              <PopupIcon name="library_add" />
              <span>{adoptingAll ? t.adopting : t.adoptAll}</span>
            </button>
          )}

          <button
            type="button"
            className="board-secondary-button board-ai-lens-action"
            data-testid="board-ai-lens-exit"
            onClick={onExit}
          >
            <ClassicViewIcon />
            <span>{t.backToClassic}</span>
          </button>
        </div>
      </div>

      {items.length === 0 ? (
        <div className="board-ai-lens-state liquid-glass-card" data-testid="board-ai-lens-empty" role="status">
          <PopupIcon name="inbox" />
          <strong>{t.empty}</strong>
        </div>
      ) : loading && !plan ? (
        <div
          className="board-ai-lens-state liquid-glass-card"
          data-testid="board-ai-lens-loading"
          role="status"
          aria-live="polite"
        >
          <span className="board-ai-lens-spinner" aria-hidden="true" />
          <strong>{t.regenerating}</strong>
          <p>{t.loading}</p>
        </div>
      ) : error && !plan ? (
        <div
          className="board-ai-lens-state board-ai-lens-state-error liquid-glass-card"
          data-testid="board-ai-lens-error"
          role="alert"
        >
          <PopupIcon name="error" />
          <strong>{errorMessage}</strong>
          {errorDetail && <p className="board-ai-lens-error-detail">{errorDetail}</p>}
          <div className="board-ai-lens-state-actions">
            <button
              type="button"
              className="board-secondary-button board-ai-lens-action"
              data-testid="board-ai-lens-retry"
              disabled={loading}
              onClick={onRegenerate}
            >
              <RefreshIcon />
              <span>{t.retryAction}</span>
            </button>
            <button
              type="button"
              className="board-secondary-button board-ai-lens-action"
              data-testid="board-ai-lens-check-api"
              disabled={!onOpenSettings}
              onClick={onOpenSettings}
            >
              <SettingsIcon />
              <span>{t.checkApiAction}</span>
            </button>
          </div>
        </div>
      ) : plan && resolvedGroups.length > 0 ? (
        <>
          {error && (
            <div className="board-ai-lens-inline-error" data-testid="board-ai-lens-error" role="alert">
              <span className="board-ai-lens-inline-error-copy">
                <PopupIcon name="error" />
                <span>{errorMessage}</span>
              </span>
              <div className="board-ai-lens-banner-actions">
                <button
                  type="button"
                  className="board-secondary-button board-ai-lens-action"
                  data-testid="board-ai-lens-retry"
                  disabled={loading}
                  onClick={onRegenerate}
                >
                  <RefreshIcon />
                  <span>{t.retryAction}</span>
                </button>
                <button
                  type="button"
                  className="board-secondary-button board-ai-lens-action"
                  data-testid="board-ai-lens-check-api"
                  disabled={!onOpenSettings}
                  onClick={onOpenSettings}
                >
                  <SettingsIcon />
                  <span>{t.checkApiAction}</span>
                </button>
              </div>
            </div>
          )}

          {!canAdoptAsSubGroups && onAdoptAll && (
            <p className="board-ai-lens-scope-hint" data-testid="board-ai-lens-scope-hint">
              {t.adoptAllUnavailableHint}
            </p>
          )}

          <div className="board-ai-lens-groups" data-testid="board-ai-lens-groups">
            {resolvedGroups.map(({ group, items: groupItems }) => {
              const adoptingThisGroup = adoptingGroupId === group.id;
              return (
                <section
                  key={group.id}
                  className="board-ai-lens-group"
                  data-testid="board-ai-lens-group"
                  data-lens-group-id={group.id}
                  aria-label={group.title}
                >
                  <header className="board-ai-lens-group-header">
                    <div className="board-ai-lens-group-heading">
                      <div className="board-ai-lens-group-title-row">
                        <h3 className="board-ai-lens-group-title">{group.title}</h3>
                        <span className="board-ai-lens-group-count">{t.itemCount(groupItems.length)}</span>
                      </div>
                      {group.reason.trim() && (
                        <p className="board-ai-lens-group-reason" data-testid="board-ai-lens-group-reason">
                          {group.reason}
                        </p>
                      )}
                    </div>

                    {onAdoptGroup && (
                      <div className="board-ai-lens-group-actions">
                        <button
                          type="button"
                          className="board-secondary-button board-ai-lens-action board-ai-lens-adopt-group"
                          data-testid="board-ai-lens-adopt-group"
                          data-group-id={group.id}
                          disabled={loading || adoptingAny}
                          onClick={() => onAdoptGroup(group)}
                        >
                          <PopupIcon name="folder" />
                          <span>{adoptingThisGroup ? t.adopting : t.adoptGroup}</span>
                        </button>
                      </div>
                    )}
                  </header>

                  <div className="board-ai-lens-grid" role="list" aria-label={group.title}>
                    {groupItems.map(item => {
                      const itemNote = plan.itemNotes?.[item.id];
                      const summary =
                        itemNote?.summary?.trim() ||
                        item.aiSuggestion?.summary?.trim() ||
                        item.summary.trim();
                      const reason = itemNote?.reason?.trim();
                      const domain = extractDomain(item.url, item.siteName);
                      const projectName = item.projectId ? projectNames.get(item.projectId)?.trim() : undefined;
                      const hasNote = notes.has(item.id);
                      const date = savedDate(locale, item.savedAt);

                      return (
                        <article
                          key={item.id}
                          role="listitem"
                          className="board-ai-lens-card liquid-glass-card"
                          data-testid="board-ai-lens-card"
                          data-item-id={item.id}
                        >
                          <div className="board-ai-lens-card-top">
                            <span className="board-ai-lens-source" title={domain}>
                              <span className="board-source-icon">
                                <SourceMark key={item.faviconUrl} url={item.url} faviconUrl={item.faviconUrl} />
                              </span>
                              <span>{domain}</span>
                            </span>
                            {projectName && (
                              <span
                                className="board-ai-lens-project-badge"
                                data-testid="board-ai-lens-project-badge"
                                title={projectName}
                              >
                                {projectName}
                              </span>
                            )}
                          </div>

                          <button
                            type="button"
                            className="board-ai-lens-card-title"
                            data-testid="board-ai-lens-open-item"
                            aria-label={`${t.openPage}: ${item.title}`}
                            title={item.title}
                            onClick={() => onOpenItem(item)}
                          >
                            <h4>{item.title}</h4>
                          </button>

                          {summary && (
                            <p
                              className="board-ai-lens-card-summary"
                              data-testid="board-ai-lens-summary"
                              title={summary}
                            >
                              {summary}
                            </p>
                          )}

                          {reason && (
                            <div
                              className="board-ai-lens-card-reason"
                              data-testid="board-ai-lens-reason"
                              title={`${t.reasonLabel}: ${reason}`}
                            >
                              <PopupIcon name="auto_awesome" />
                              <span>{reason}</span>
                            </div>
                          )}

                          <div className="board-ai-lens-card-footer">
                            <time dateTime={date.iso} title={date.full} aria-label={date.full}>
                              {date.short}
                            </time>
                            <button
                              type="button"
                              className="board-ai-lens-note-btn"
                              data-testid="board-ai-lens-open-note"
                              data-has-note={hasNote || undefined}
                              aria-label={`${t.openNote}: ${item.title}`}
                              title={t.openNote}
                              onClick={() => onOpenNote(item)}
                            >
                              <PopupIcon name="description" />
                              <span>{t.openNote}</span>
                            </button>
                          </div>
                        </article>
                      );
                    })}
                  </div>
                </section>
              );
            })}
          </div>
        </>
      ) : (
        <div className="board-ai-lens-state liquid-glass-card" data-testid="board-ai-lens-empty" role="status">
          <PopupIcon name="inbox" />
          <strong>{t.empty}</strong>
        </div>
      )}
    </section>
  );
}
