import { memo, useEffect, useRef, type KeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { webUrl } from '../core/db/library';
import type { Item, Language, Note, ReadState } from '../core/db/types';
import type { BoardMessages } from './board-messages';
import { Cover, DashboardIcon, DashboardRemoveIcon, PopupIcon, SourceMark, savedDate } from './popup-parts';

const readStates: ReadState[] = ['unread', 'reading', 'read'];
const TRASH_RETENTION_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
export type BoardSection = 'active' | 'archive' | 'trash';

export function trashDaysRemaining(deletedAt: number, now = Date.now(), retentionDays = TRASH_RETENTION_DAYS) {
  const days = Math.max(1, retentionDays);
  const remaining = Math.ceil((deletedAt + days * DAY_MS - now) / DAY_MS);
  return Math.min(days, Math.max(1, remaining));
}

export function archivedDaysElapsed(archivedAt: number, now = Date.now()) {
  return Math.floor(Math.max(0, now - archivedAt) / DAY_MS);
}

function ArchiveIcon() {
  return <svg className="board-inline-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect x="3" y="4" width="18" height="4" rx="1" />
    <path d="M5 8v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8" />
    <line x1="10" y1="12" x2="14" y2="12" />
  </svg>;
}

export function ReadStateDot({ state }: { state: ReadState }) {
  return <span className={`board-status-dot${state === 'reading' ? ' reading-glow-dot' : ''}`} data-state={state} aria-hidden="true" />;
}

export interface BoardCardProps {
  item: Item;
  note?: Note;
  projectName?: string;
  locale: Language;
  messages: BoardMessages;
  section: BoardSection;
  trashRetentionDays?: number;
  selecting: boolean;
  selected: boolean;
  statusOpen: boolean;
  draggable: boolean;
  order?: number;
  dragPlaceholder: boolean;
  dragBundled?: boolean;
  onOpen: (item: Item) => void;
  onNote: (item: Item) => void;
  onSelect: (item: Item) => void;
  onToggleStatus: (item: Item) => void;
  onReadState: (state: ReadState, item: Item) => void;
  onDragPointerDown: (event: ReactPointerEvent<HTMLElement>, item: Item) => void;
  onEdit?: (item: Item) => void;
  onArchive?: (item: Item) => void;
  onRemoveFromDashboard?: (item: Item) => void;
  onDelete: (item: Item) => void;
  onRestore: (item: Item) => void;
  onPermanentDelete: (item: Item) => void;
}

export const BoardCard = memo(function BoardCard({
  item, note, projectName, locale, messages: t, section, trashRetentionDays = TRASH_RETENTION_DAYS, selecting, selected, statusOpen, draggable, order, dragPlaceholder, dragBundled,
  onOpen, onNote, onSelect, onToggleStatus, onReadState, onDragPointerDown,
  onEdit, onArchive, onRemoveFromDashboard, onDelete, onRestore, onPermanentDelete,
}: BoardCardProps) {
  const date = savedDate(locale, item.savedAt);
  const domain = webUrl(item.url)?.hostname.replace(/^www\./, '') || item.siteName;
  const trashDays = section === 'trash' && item.deletedAt !== null
    ? trashDaysRemaining(item.deletedAt, Date.now(), trashRetentionDays)
    : undefined;
  const archiveDays = section === 'archive' && item.archivedAt !== null ? archivedDaysElapsed(item.archivedAt) : undefined;
  const showMetaActions = section !== 'active' && !selecting;
  const showDashboardBadge = section === 'active' && Boolean(item.inDashboard);
  const folderName = section === 'active' ? projectName?.trim() : undefined;
  const statusButton = useRef<HTMLButtonElement>(null);
  const statusMenu = useRef<HTMLDivElement>(null);
  const noteText = note?.handwrittenMd.trim() || note?.aiSummaryMd.trim() || '';
  const isAiOnlyNote = !note?.handwrittenMd.trim() && Boolean(note?.aiSummaryMd.trim());

  useEffect(() => {
    if (!statusOpen) return;
    statusMenu.current?.querySelector<HTMLButtonElement>('[aria-checked="true"]')?.focus();
    return () => statusButton.current?.focus();
  }, [statusOpen]);

  function statusKeys(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onToggleStatus(item);
      return;
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const options = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'));
    const current = options.indexOf(document.activeElement as HTMLButtonElement);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? options.length - 1
      : (current + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length;
    options[next]?.focus();
  }

  function open() {
    if (selecting) onSelect(item);
    else onOpen(item);
  }

  return (
    <article
      className="board-card liquid-glass-card"
      data-card-id={item.id}
      data-selected={selected || undefined}
      data-drag-placeholder={dragPlaceholder || undefined}
      data-drag-bundled={dragBundled || undefined}
      style={order === undefined ? undefined : { order }}
      data-draggable={draggable || undefined}
      onPointerDown={draggable ? event => onDragPointerDown(event, item) : undefined}
    >
      <div className="board-card-cover">
        <button type="button" className="board-card-open" aria-label={item.title} title={item.title} onClick={open}>
          <Cover key={`${item.coverUrl}|${item.coverEdited}`} url={item.url} coverUrl={item.coverUrl}
            coverEdited={item.coverEdited} faviconUrl={item.faviconUrl} variant="card" />
        </button>
        {(showDashboardBadge || folderName) && (
          <div className="board-card-badges">
            {showDashboardBadge && (
              <span className="board-card-dashboard-badge" title={t.dashboard} aria-label={t.dashboard}>
                <DashboardIcon />
              </span>
            )}
            {folderName && (
              <span className="board-card-folder" title={folderName}>
                <span>{folderName}</span>
              </span>
            )}
          </div>
        )}
        {archiveDays !== undefined && <span className="board-archive-days" title={t.archiveDaysTitle(archiveDays)}>
          {t.archiveDaysElapsed(archiveDays)}
        </span>}
        {trashDays !== undefined && <span className="board-trash-days" title={t.trashDaysTitle(trashDays)}>
          {t.trashDaysLeft(trashDays)}
        </span>}
        {selecting && <button type="button" className="board-select-button" role="checkbox" aria-checked={selected}
          aria-label={t.selectItem(item.title)} onClick={() => onSelect(item)}>
          {selected && <PopupIcon name="check" />}
        </button>}
      </div>
      <div className="board-card-content">
        <button type="button" className="board-card-title" onClick={open}><h3>{item.title}</h3></button>
        {item.summary && <p className="board-card-summary">{item.summary}</p>}
        {noteText && section !== 'trash' && <button type="button" className="board-note-preview" onClick={() => onNote(item)} title={t.note}>
          <span>{isAiOnlyNote && <><strong>{t.aiSummary}：</strong></>}{noteText}</span><span className="board-note-chip">{t.note}</span>
        </button>}
        <div className="board-card-meta" data-has-meta-actions={showMetaActions || undefined}>
          <span className="board-card-source" title={domain}>
            <span className="board-source-icon"><SourceMark key={item.faviconUrl} url={item.url} faviconUrl={item.faviconUrl} /></span>
            <span>{domain}</span>
          </span>
          <div className="board-card-tools">
            <div className="board-card-tool-slot" data-has-inline-actions={section === 'active' && !selecting || undefined}
              data-dashboard-action={Boolean(onRemoveFromDashboard) || undefined}>
              <time dateTime={date.iso} title={date.full} aria-label={date.full}>{date.short}</time>
              {section === 'active' && !selecting && <div className="board-inline-actions">
                {onEdit && <button type="button" className="board-inline-action" aria-label={t.edit} title={t.edit} onClick={() => onEdit(item)}>
                  <PopupIcon name="edit" />
                </button>}
                {onRemoveFromDashboard && <button type="button" className="board-inline-action" aria-label={t.dashboardRemove}
                  title={t.dashboardRemove} onClick={() => onRemoveFromDashboard(item)}><DashboardRemoveIcon /></button>}
                {onArchive && <button type="button" className="board-inline-action" aria-label={t.archiveAction} title={t.archiveAction} onClick={() => onArchive(item)}>
                  <ArchiveIcon />
                </button>}
                <button type="button" className="board-inline-action board-inline-action-delete" aria-label={t.deleteAction}
                  title={t.deleteAction} onClick={() => onDelete(item)}>
                  <PopupIcon name="delete" />
                </button>
              </div>}
            </div>
            {section === 'active' && <div className="board-status" data-status-root data-open={statusOpen || undefined}>
              <button ref={statusButton} type="button" className="board-status-button" aria-label={t.statusLabel(t.stateOptions[item.readState])}
                aria-haspopup="menu" aria-expanded={statusOpen} onClick={() => onToggleStatus(item)}>
                <ReadStateDot state={item.readState} />
              </button>
              {!statusOpen && <span className="board-status-tooltip" role="tooltip">
                {t.statusTooltip(t.stateOptions[item.readState])}
              </span>}
              {statusOpen && <div ref={statusMenu} className="board-status-menu liquid-glass-panel" role="menu"
                aria-label={t.changeReadState} onKeyDown={statusKeys}>
                {readStates.map(state => <button key={state} type="button" role="menuitemradio" aria-checked={item.readState === state}
                  onClick={() => onReadState(state, item)}>
                  <ReadStateDot state={state} /><span>{t.stateOptions[state]}</span>
                  {item.readState === state && <PopupIcon name="check" />}
                </button>)}
              </div>}
            </div>}
          </div>
          {showMetaActions && <div className="board-card-actions">
            {section === 'archive' && <>
              <button type="button" onClick={() => onRestore(item)}><PopupIcon name="arrow_upward" />{t.restore}</button>
              <button type="button" className="board-card-action-delete" aria-label={t.deleteAction}
                title={t.deleteAction} onClick={() => onDelete(item)}><PopupIcon name="delete" /></button>
            </>}
            {section === 'trash' && <>
              <button type="button" onClick={() => onRestore(item)}><PopupIcon name="arrow_upward" />{t.restore}</button>
              <button type="button" className="board-danger" onClick={() => onPermanentDelete(item)}><PopupIcon name="delete" />{t.permanentDelete}</button>
            </>}
          </div>}
        </div>
      </div>
    </article>
  );
});
