import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from 'react';
import {
  bookmarkTrashStorageKey, listTrashedBookmarks, parseBookmarkTrash, type TrashedBookmark,
} from '../core/bookmark-trash';
import { savePage, webUrl } from '../core/db/library';
import type { Item, Language, Note, ReadState } from '../core/db/types';
import { youtubeThumbnailUrls } from '../core/lateron/url';
import { BoardCard, type BoardSection } from './board-card';
import { boardDragOrder } from './board-drag';
import type { BoardMessages } from './board-messages';
import type { BoardDragPreview, BoardGridActions, SharedMessages } from './board-types';
import { browserFavicon, type BrowserBookmarkItem } from './browser-bookmarks';
import {
  listenEvents, requireRuntimeMessage, useOutsidePointerDismiss, useProgressiveCount, type BoardCategory,
} from './library-hooks';
import { Cover, DashboardIcon, PopupIcon, savedDate, sourceLabel } from './popup-parts';

export const BOARD_INITIAL_BATCH_SIZE = 48;
export const BOARD_BATCH_STEP = 48;

export function filterTrashedBookmarks(entries: TrashedBookmark[], words: string[], locale: Language) {
  if (!words.length) return entries;
  return entries.filter(e => words.every(w => `${e.title} ${e.domain} ${e.url} ${e.parentTitle}`.toLocaleLowerCase(locale).includes(w)));
}

export async function saveBookmarkToBoard(bookmark: BrowserBookmarkItem): Promise<{ alreadyInBoard: boolean }> {
  if (typeof chrome.runtime?.sendMessage === 'function') {
    const data = await requireRuntimeMessage<{ itemId: string; alreadyInBoard?: boolean }>({
      type: 'DOTMARK_SAVE_BOOKMARK', url: bookmark.url, title: bookmark.title || bookmark.url, projectId: null,
    });
    return { alreadyInBoard: Boolean(data?.alreadyInBoard) };
  }
  await savePage({
    url: bookmark.url, title: bookmark.title || bookmark.url, summary: '',
    siteName: webUrl(bookmark.url)?.hostname ?? bookmark.domain,
    coverUrl: youtubeThumbnailUrls(bookmark.url)[0] ?? '', faviconUrl: '',
  }, null);
  return { alreadyInBoard: false };
}

export function useTrashedBookmarks(trashRetentionDays: number) {
  const [trashedBookmarks, setTrashedBookmarks] = useState<TrashedBookmark[]>([]);
  useEffect(() => {
    let active = true;
    let sawStorageChange = false;
    void listTrashedBookmarks(Date.now(), trashRetentionDays)
      .then(entries => { if (active && !sawStorageChange) setTrashedBookmarks(entries); }).catch(() => {});
    const stop = listenEvents([chrome.storage?.onChanged], (changes, area) => {
      if (area !== 'local' || !(bookmarkTrashStorageKey in changes)) return;
      sawStorageChange = true;
      setTrashedBookmarks(parseBookmarkTrash(changes[bookmarkTrashStorageKey]?.newValue, Date.now(), trashRetentionDays));
    });
    return () => { active = false; stop(); };
  }, [trashRetentionDays]);
  return trashedBookmarks;
}

export function BoardGrid({
  ready, loadFailed, items, notes, projectNames, locale, messages: t, section, category, showingDashboard,
  hasFilters, trashRetentionDays, selecting, selected, statusOpen, busy, batchKey, gridRef, dragPreview,
  actions, onCloseStatus, onClearFilters, onSelectAllProjects,
}: {
  ready: boolean; loadFailed: boolean; items: Item[]; notes: Map<string, Note>; projectNames: Map<string, string>;
  locale: Language; messages: BoardMessages; section: BoardSection; category: BoardCategory; showingDashboard: boolean;
  hasFilters: boolean; trashRetentionDays: number; selecting: boolean; selected: Set<string>; statusOpen?: string;
  busy: boolean; batchKey: string; gridRef: RefObject<HTMLDivElement | null>; dragPreview?: BoardDragPreview;
  actions: BoardGridActions; onCloseStatus: () => void; onClearFilters: () => void; onSelectAllProjects: () => void;
}) {
  const isGridDragging = Boolean(dragPreview);
  const mountedCount = useProgressiveCount(items.length, BOARD_INITIAL_BATCH_SIZE, batchKey, { enabled: !isGridDragging, step: BOARD_BATCH_STEP });
  const renderedItems = useMemo(() => (items.length > mountedCount ? items.slice(0, mountedCount) : items), [items, mountedCount]);
  const draggedIdSet = useMemo(() => new Set(dragPreview?.ids ?? []), [dragPreview?.ids]);
  const dragSource = useMemo(() => (dragPreview ? renderedItems.findIndex(item => item.id === dragPreview.id) : -1), [dragPreview, renderedItems]);

  useOutsidePointerDismiss(Boolean(statusOpen), '[data-status-root]', onCloseStatus);

  const actionsRef = useRef(actions);
  actionsRef.current = actions;
  const cardHandlers = useMemo(() => ({
    onOpen: (item: Item) => actionsRef.current.open(item),
    onNote: (item: Item) => actionsRef.current.openNote(item),
    onSelect: (item: Item) => actionsRef.current.toggleSelect(item.id),
    onToggleStatus: (item: Item) => actionsRef.current.toggleStatus(item),
    onReadState: (state: ReadState, item: Item) => actionsRef.current.readState(state, item),
    onDragPointerDown: (event: ReactPointerEvent<HTMLElement>, item: Item) => actionsRef.current.dragPointerDown(event, item),
    onEdit: (item: Item) => actionsRef.current.edit(item),
    onArchive: (item: Item) => actionsRef.current.archive(item),
    onDelete: (item: Item) => actionsRef.current.deleteItem(item),
    onRestore: (item: Item) => actionsRef.current.restore(item),
    onPermanentDelete: (item: Item) => actionsRef.current.permanentDelete(item),
  }), []);
  const handleRemoveFromDashboard = useMemo(() => (item: Item) => actionsRef.current.removeFromDashboard(item), []);

  return <>
    {ready && !loadFailed && items.length === 0 && (
      <div className="board-empty liquid-glass-card">
        {showingDashboard ? <DashboardIcon /> : <PopupIcon name={section === 'trash' ? 'delete' : section === 'archive' ? 'folder' : 'inbox'} />}
        <strong>{section === 'trash' ? t.emptyTrash : section === 'archive' ? t.emptyArchive
          : showingDashboard && !hasFilters ? t.emptyDashboard
          : hasFilters || category !== 'all' ? t.noResults : t.emptyTitle}</strong>
        {showingDashboard && !hasFilters && <p>{t.dashboardHint}</p>}
        {showingDashboard && <button type="button" className="board-secondary-button" onClick={onSelectAllProjects}>{t.allProjects}</button>}
        {(hasFilters || (!showingDashboard && section === 'active' && category !== 'all'))
          ? <button type="button" className="board-secondary-button" onClick={onClearFilters}>{t.clearFilters}</button>
          : section === 'active' && !showingDashboard && <p>{t.emptyHint}</p>}
      </div>
    )}
    {renderedItems.length > 0 && (
      <div className="board-grid" aria-label={t.gridView} ref={gridRef} data-dragging={isGridDragging || undefined}>
        {renderedItems.map((item, index) => (
          <BoardCard key={item.id} item={item} note={notes.get(item.id)}
            projectName={item.projectId ? projectNames.get(item.projectId) : undefined} locale={locale} messages={t}
            section={section} trashRetentionDays={trashRetentionDays} selecting={selecting} selected={selected.has(item.id)}
            statusOpen={statusOpen === item.id} draggable={section === 'active' && !busy}
            order={dragPreview?.placeholder && dragSource >= 0 ? boardDragOrder(index, dragSource, Math.min(dragPreview.slot, renderedItems.length - 1)) : undefined}
            dragPlaceholder={Boolean(dragPreview?.placeholder && dragPreview.id === item.id)}
            dragBundled={Boolean(dragPreview && (!dragPreview.placeholder || dragPreview.id !== item.id) && draggedIdSet.has(item.id))}
            {...cardHandlers} onRemoveFromDashboard={showingDashboard ? handleRemoveFromDashboard : undefined} />
        ))}
      </div>
    )}
  </>;
}

export function BoardBookmarkTrashList({
  ready, loadFailed, entries, hasQuery, locale, messages: t, shared, selecting, selected, busy,
  onClearFilters, onToggleSelect, onOpenUrl, onRestoreBookmark, onConfirmPermanentDelete,
}: {
  ready: boolean; loadFailed: boolean; entries: TrashedBookmark[]; hasQuery: boolean; locale: Language;
  messages: BoardMessages; shared: SharedMessages; selecting: boolean; selected: Set<string>; busy: boolean;
  onClearFilters: () => void; onToggleSelect: (id: string) => void; onOpenUrl: (url: string) => void;
  onRestoreBookmark: (id: string) => void; onConfirmPermanentDelete: (entry: TrashedBookmark) => void;
}) {
  return <>
    {ready && !loadFailed && entries.length === 0 && (
      <div className="board-empty liquid-glass-card">
        <PopupIcon name="delete" />
        <strong>{hasQuery ? t.noResults : t.emptyBookmarkTrash}</strong>
        {hasQuery && <button type="button" className="board-secondary-button" onClick={onClearFilters}>{t.clearFilters}</button>}
      </div>
    )}
    {ready && entries.length > 0 && (
      <ul className="bookmark-tree board-bookmark-trash-list" data-board-bookmark-tree="true" aria-label={shared.bookmarks}>
        {entries.map(entry => {
          const deleted = savedDate(locale, entry.deletedAt);
          const checked = selecting && selected.has(entry.id);
          return (
            <li key={entry.id} className="bookmark-tree-item">
              <article className="bookmark-tree-card board-bookmark-trash-card liquid-glass-card" data-selected={checked || undefined}>
                {selecting ? (
                  <button type="button" className="bookmark-card-open board-bookmark-select-button" role="checkbox"
                    aria-checked={checked} aria-label={t.selectItem(entry.title)} onClick={() => onToggleSelect(entry.id)}>
                    <span aria-hidden="true">{checked && <PopupIcon name="check" />}</span>
                  </button>
                ) : (
                  <button type="button" className="bookmark-card-open" aria-label={entry.title} title={entry.title} onClick={() => onOpenUrl(entry.url)} />
                )}
                <Cover key={entry.url} url={entry.url} coverEdited faviconUrl={browserFavicon(entry.url)} variant="card" />
                <span className="bookmark-card-content">
                  <strong>{entry.title}</strong>
                  <span className="bookmark-card-meta">
                    <span className="board-bookmark-trash-origin">
                      <span title={entry.domain}>{sourceLabel(entry.url)}</span>
                      {entry.parentTitle && <span className="board-bookmark-trash-folder" title={entry.parentTitle}>· {t.bookmarkFromFolder(entry.parentTitle)}</span>}
                    </span>
                    <time dateTime={deleted.iso} title={deleted.full}>{deleted.short}</time>
                  </span>
                </span>
                {!selecting && (
                  <div className="board-bookmark-trash-actions">
                    <button type="button" disabled={busy} onClick={() => onRestoreBookmark(entry.id)}><PopupIcon name="arrow_upward" />{t.restore}</button>
                    <button type="button" className="board-danger" disabled={busy} onClick={() => onConfirmPermanentDelete(entry)}>
                      <PopupIcon name="delete" />{t.permanentDelete}
                    </button>
                  </div>
                )}
              </article>
            </li>
          );
        })}
      </ul>
    )}
  </>;
}
