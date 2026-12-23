import { memo, useEffect, useMemo, useRef, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { webUrl } from '../core/db/library';
import type { Item, Language, Note, ReadState } from '../core/db/types';
import { DAY_MS } from '../core/sync/shared';
import type { BoardMessages } from './board-messages';
import { handleRovingMenuKey, localeColon } from './board-types';
import { ArchiveIcon, Cover, DashboardIcon, DashboardRemoveIcon, PopupIcon, SourceMark, savedDate } from './popup-parts';

const readStates: ReadState[] = ['unread', 'reading', 'read'];
const TRASH_RETENTION_DAYS = 30;
export type BoardSection = 'active' | 'archive' | 'trash';

export function trashDaysRemaining(deletedAt: number, now = Date.now(), retentionDays = TRASH_RETENTION_DAYS) {
  const days = Math.max(1, retentionDays);
  return Math.min(days, Math.max(1, Math.ceil((deletedAt + days * DAY_MS - now) / DAY_MS)));
}
export const archivedDaysElapsed = (archivedAt: number, now = Date.now()) => Math.floor(Math.max(0, now - archivedAt) / DAY_MS);

const InlineAction = ({ label, danger, onClick, children }: { label: string; danger?: boolean; onClick: () => void; children: ReactNode }) => (
  <button type="button" className={`board-inline-action${danger ? ' board-inline-action-delete' : ''}`} aria-label={label} title={label} onClick={onClick}>{children}</button>
);

export const ReadStateDot = ({ state }: { state: ReadState }) => (
  <span className={`board-status-dot${state === 'reading' ? ' reading-glow-dot' : ''}`} data-state={state} aria-hidden="true" />
);

interface BoardCardProps {
  item: Item; note?: Note; projectName?: string; locale: Language; messages: BoardMessages; section: BoardSection;
  trashRetentionDays?: number; selecting: boolean; selected: boolean; statusOpen: boolean; draggable: boolean;
  order?: number; dragPlaceholder: boolean; dragBundled?: boolean;
  onOpen: (item: Item) => void; onNote: (item: Item) => void; onSelect: (item: Item) => void;
  onToggleStatus: (item: Item) => void; onReadState: (state: ReadState, item: Item) => void;
  onDragPointerDown: (event: ReactPointerEvent<HTMLElement>, item: Item) => void;
  onEdit?: (item: Item) => void; onArchive?: (item: Item) => void;
  onRemoveFromDashboard?: (item: Item) => void; onDelete: (item: Item) => void;
  onRestore: (item: Item) => void; onPermanentDelete: (item: Item) => void;
}

export const BoardCard = memo(function BoardCard({
  item, note, projectName, locale, messages: t, section, trashRetentionDays = TRASH_RETENTION_DAYS,
  selecting, selected, statusOpen, draggable, order, dragPlaceholder, dragBundled,
  onOpen, onNote, onSelect, onToggleStatus, onReadState, onDragPointerDown,
  onEdit, onArchive, onRemoveFromDashboard, onDelete, onRestore, onPermanentDelete,
}: BoardCardProps) {
  const date = useMemo(() => savedDate(locale, item.savedAt), [locale, item.savedAt]);
  const domain = useMemo(() => webUrl(item.url)?.hostname.replace(/^www\./, '') || item.siteName, [item.url, item.siteName]);
  const trashDays = section === 'trash' && item.deletedAt !== null ? trashDaysRemaining(item.deletedAt, Date.now(), trashRetentionDays) : undefined;
  const archiveDays = section === 'archive' && item.archivedAt !== null ? archivedDaysElapsed(item.archivedAt) : undefined;
  const showMetaActions = section !== 'active' && !selecting;
  const showDashboardBadge = section === 'active' && Boolean(item.inDashboard);
  const folderName = section === 'active' ? projectName?.trim() : undefined;
  const statusButton = useRef<HTMLButtonElement>(null);
  const statusMenu = useRef<HTMLDivElement>(null);
  const handwritten = note?.handwrittenMd.trim() ?? '';
  const aiSummary = note?.aiSummaryMd.trim() ?? '';
  const noteText = handwritten || aiSummary;

  useEffect(() => {
    if (!statusOpen) return;
    statusMenu.current?.querySelector<HTMLButtonElement>('[aria-checked="true"]')?.focus();
    return () => {
      const active = document.activeElement;
      if (!active || active === document.body || active === document.documentElement || !active.isConnected) statusButton.current?.focus();
    };
  }, [statusOpen]);

  function statusKeys(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onToggleStatus(item); return; }
    handleRovingMenuKey(event, '[role="menuitemradio"]');
  }

  const open = () => (selecting ? onSelect(item) : onOpen(item));
  return (
    <article className="board-card liquid-glass-card" data-card-id={item.id} data-selected={selected || undefined}
      data-drag-placeholder={dragPlaceholder || undefined} data-drag-bundled={dragBundled || undefined}
      style={order === undefined ? undefined : { order }} data-draggable={draggable || undefined}
      onPointerDown={draggable ? event => onDragPointerDown(event, item) : undefined}>
      <div className="board-card-cover">
        <button type="button" className="board-card-open" aria-label={item.title} title={item.title} onClick={open}>
          <Cover key={`${item.coverUrl}|${item.coverEdited}`} url={item.url} coverUrl={item.coverUrl} coverEdited={item.coverEdited} faviconUrl={item.faviconUrl} variant="card" />
        </button>
        {(showDashboardBadge || folderName) && (
          <div className="board-card-badges">
            {showDashboardBadge && <span className="board-card-dashboard-badge" title={t.dashboard} aria-label={t.dashboard}><DashboardIcon /></span>}
            {folderName && <span className="board-card-folder" title={folderName}><span>{folderName}</span></span>}
          </div>
        )}
        {archiveDays !== undefined && <span className="board-archive-days" title={t.archiveDaysTitle(archiveDays)}>{t.archiveDaysElapsed(archiveDays)}</span>}
        {trashDays !== undefined && <span className="board-trash-days" title={t.trashDaysTitle(trashDays)}>{t.trashDaysLeft(trashDays)}</span>}
        {selecting && (
          <button type="button" className="board-select-button" role="checkbox" aria-checked={selected}
            aria-label={t.selectItem(item.title)} onClick={() => onSelect(item)}>{selected && <PopupIcon name="check" />}</button>
        )}
      </div>
      <div className="board-card-content">
        <button type="button" className="board-card-title" onClick={open}><h3>{item.title}</h3></button>
        {item.summary && <p className="board-card-summary">{item.summary}</p>}
        {noteText && section !== 'trash' && (
          <button type="button" className="board-note-preview" onClick={() => onNote(item)} title={t.note}>
            <span>{!handwritten && aiSummary && <strong>{`${t.aiSummary}${localeColon(locale)}`}</strong>}{noteText}</span>
            <span className="board-note-chip">{t.note}</span>
          </button>
        )}
        <div className="board-card-meta" data-has-meta-actions={showMetaActions || undefined}>
          <span className="board-card-source" title={domain}>
            <span className="board-source-icon"><SourceMark key={item.faviconUrl} url={item.url} faviconUrl={item.faviconUrl} /></span>
            <span>{domain}</span>
          </span>
          <div className="board-card-tools">
            <div className="board-card-tool-slot" data-has-inline-actions={(section === 'active' && !selecting) || undefined}
              data-dashboard-action={Boolean(onRemoveFromDashboard) || undefined}>
              <time dateTime={date.iso} title={date.full} aria-label={date.full}>{date.short}</time>
              {section === 'active' && !selecting && (
                <div className="board-inline-actions">
                  {onEdit && <InlineAction label={t.edit} onClick={() => onEdit(item)}><PopupIcon name="edit" /></InlineAction>}
                  {onRemoveFromDashboard && <InlineAction label={t.dashboardRemove} onClick={() => onRemoveFromDashboard(item)}><DashboardRemoveIcon /></InlineAction>}
                  {onArchive && <InlineAction label={t.archiveAction} onClick={() => onArchive(item)}><ArchiveIcon /></InlineAction>}
                  <InlineAction label={t.deleteAction} danger onClick={() => onDelete(item)}><PopupIcon name="delete" /></InlineAction>
                </div>
              )}
            </div>
            {section === 'active' && (
              <div className="board-status" data-status-root data-open={statusOpen || undefined}>
                <button ref={statusButton} type="button" className="board-status-button"
                  aria-label={t.statusLabel(t.stateOptions[item.readState])} aria-haspopup="menu" aria-expanded={statusOpen} onClick={() => onToggleStatus(item)}>
                  <ReadStateDot state={item.readState} />
                </button>
                {!statusOpen && <span className="board-status-tooltip" role="tooltip">{t.statusTooltip(t.stateOptions[item.readState])}</span>}
                {statusOpen && (
                  <div ref={statusMenu} className="board-status-menu liquid-glass-panel" role="menu" aria-label={t.changeReadState} onKeyDown={statusKeys}>
                    {readStates.map(state => (
                      <button key={state} type="button" role="menuitemradio" aria-checked={item.readState === state} onClick={() => onReadState(state, item)}>
                        <ReadStateDot state={state} /><span>{t.stateOptions[state]}</span>{item.readState === state && <PopupIcon name="check" />}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
          {showMetaActions && (
            <div className="board-card-actions">
              <button type="button" onClick={() => onRestore(item)}><PopupIcon name="arrow_upward" />{t.restore}</button>
              {section === 'archive'
                ? <button type="button" className="board-card-action-delete" aria-label={t.deleteAction} title={t.deleteAction} onClick={() => onDelete(item)}><PopupIcon name="delete" /></button>
                : <button type="button" className="board-danger" onClick={() => onPermanentDelete(item)}><PopupIcon name="delete" />{t.permanentDelete}</button>}
            </div>
          )}
        </div>
      </div>
    </article>
  );
});
