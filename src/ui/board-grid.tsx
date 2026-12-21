import {
  useCallback, useEffect, useMemo, useRef, useState,
  type PointerEvent as ReactPointerEvent, type RefObject,
} from 'react';
import {
  bookmarkTrashStorageKey, listTrashedBookmarks, parseBookmarkTrash, type TrashedBookmark,
} from '../core/bookmark-trash';
import { savePage, webUrl } from '../core/db/library';
import type { Item, Language, Note, ReadState } from '../core/db/types';
import { youtubeThumbnailUrls } from '../core/lateron/url';
import { BoardCard, type BoardSection } from './board-card';
import { boardDragOrder } from './board-drag';
import type { BoardMessages } from './board-messages';
import type { BoardDragPreview, BoardGridActions, Reply, SharedMessages } from './board-types';
import { browserFavicon, type BrowserBookmarkItem } from './browser-bookmarks';
import type { BoardCategory } from './library-hooks';
import { Cover, DashboardIcon, PopupIcon, savedDate, sourceLabel } from './popup-parts';

export const BOARD_INITIAL_BATCH_SIZE = 48;
export const BOARD_BATCH_STEP = 48;

export function filterTrashedBookmarks(entries: TrashedBookmark[], words: string[], locale: Language) {
  if (!words.length) return entries;
  return entries.filter(entry => {
    const haystack = `${entry.title} ${entry.domain} ${entry.url} ${entry.parentTitle}`.toLocaleLowerCase(locale);
    return words.every(word => haystack.includes(word));
  });
}

export async function saveBookmarkToBoard(bookmark: BrowserBookmarkItem): Promise<{ alreadyInBoard: boolean }> {
  if (typeof chrome.runtime?.sendMessage === 'function') {
    const reply = await chrome.runtime.sendMessage({
      type: 'DOTMARK_SAVE_BOOKMARK',
      url: bookmark.url,
      title: bookmark.title || bookmark.url,
      projectId: null,
    }) as Reply<{ itemId: string; alreadyInBoard?: boolean }>;
    if (!reply?.ok) throw new Error(reply?.error || 'CAPTURE_FAILED');
    return { alreadyInBoard: Boolean(reply.data?.alreadyInBoard) };
  }
  await savePage({
    url: bookmark.url,
    title: bookmark.title || bookmark.url,
    summary: '',
    siteName: webUrl(bookmark.url)?.hostname ?? bookmark.domain,
    coverUrl: youtubeThumbnailUrls(bookmark.url)[0] ?? '',
    faviconUrl: '',
  }, null);
  return { alreadyInBoard: false };
}

export function useTrashedBookmarks(trashRetentionDays: number) {
  const [trashedBookmarks, setTrashedBookmarks] = useState<TrashedBookmark[]>([]);

  useEffect(() => {
    let active = true;
    void listTrashedBookmarks(Date.now(), trashRetentionDays).then(entries => {
      if (active) setTrashedBookmarks(entries);
    });
    const onStorageChanged: Parameters<typeof chrome.storage.onChanged.addListener>[0] = (changes, area) => {
      if (area !== 'local' || !(bookmarkTrashStorageKey in changes)) return;
      setTrashedBookmarks(parseBookmarkTrash(changes[bookmarkTrashStorageKey]?.newValue, Date.now(), trashRetentionDays));
    };
    chrome.storage?.onChanged?.addListener(onStorageChanged);
    return () => {
      active = false;
      chrome.storage?.onChanged?.removeListener(onStorageChanged);
    };
  }, [trashRetentionDays]);

  return trashedBookmarks;
}

export interface BoardGridProps {
  ready: boolean;
  loadFailed: boolean;
  items: Item[];
  notes: Map<string, Note>;
  projectNames: Map<string, string>;
  locale: Language;
  messages: BoardMessages;
  section: BoardSection;
  category: BoardCategory;
  showingDashboard: boolean;
  hasFilters: boolean;
  trashRetentionDays: number;
  selecting: boolean;
  selected: Set<string>;
  statusOpen?: string;
  busy: boolean;
  batchKey: string;
  gridRef: RefObject<HTMLDivElement | null>;
  dragPreview?: BoardDragPreview;
  actions: BoardGridActions;
  onCloseStatus: () => void;
  onClearFilters: () => void;
  onSelectAllProjects: () => void;
}

export function BoardGrid({
  ready, loadFailed, items, notes, projectNames, locale, messages: t, section, category, showingDashboard,
  hasFilters, trashRetentionDays, selecting, selected, statusOpen, busy, batchKey, gridRef, dragPreview,
  actions, onCloseStatus, onClearFilters, onSelectAllProjects,
}: BoardGridProps) {
  const [mountBatch, setMountBatch] = useState({ key: batchKey, count: BOARD_INITIAL_BATCH_SIZE });
  const effectiveMountedCount = mountBatch.key === batchKey ? mountBatch.count : BOARD_INITIAL_BATCH_SIZE;
  const renderedItems = useMemo(
    () => (items.length > effectiveMountedCount ? items.slice(0, effectiveMountedCount) : items),
    [items, effectiveMountedCount],
  );
  const isGridDragging = Boolean(dragPreview);
  const draggedIdSet = useMemo(() => new Set(dragPreview?.ids ?? []), [dragPreview?.ids]);
  const dragSource = useMemo(
    () => (dragPreview ? renderedItems.findIndex(item => item.id === dragPreview.id) : -1),
    [dragPreview, renderedItems],
  );

  useEffect(() => {
    if (isGridDragging || effectiveMountedCount >= items.length) return;
    const advance = () => {
      setMountBatch(current => {
        const base = current.key === batchKey ? current.count : BOARD_INITIAL_BATCH_SIZE;
        const next = Math.min(items.length, base + BOARD_BATCH_STEP);
        return current.key === batchKey && current.count === next ? current : { key: batchKey, count: next };
      });
    };
    const hasRaf = typeof globalThis.requestAnimationFrame === 'function';
    const id = hasRaf
      ? globalThis.requestAnimationFrame(advance)
      : window.setTimeout(advance, 0);
    return () => {
      if (hasRaf) globalThis.cancelAnimationFrame?.(id);
      else window.clearTimeout(id);
    };
  }, [batchKey, effectiveMountedCount, isGridDragging, items.length]);

  useEffect(() => {
    if (!statusOpen) return;
    function close(event: PointerEvent) {
      if (event.target instanceof Element && !event.target.closest('[data-status-root]')) onCloseStatus();
    }
    window.addEventListener('pointerdown', close);
    return () => window.removeEventListener('pointerdown', close);
  }, [statusOpen, onCloseStatus]);

  const actionsRef = useRef(actions);
  actionsRef.current = actions;

  const handleCardOpen = useCallback((item: Item) => actionsRef.current.open(item), []);
  const handleCardNote = useCallback((item: Item) => actionsRef.current.openNote(item), []);
  const handleCardSelect = useCallback((item: Item) => actionsRef.current.toggleSelect(item.id), []);
  const handleCardToggleStatus = useCallback((item: Item) => actionsRef.current.toggleStatus(item), []);
  const handleCardReadState = useCallback((state: ReadState, item: Item) => actionsRef.current.readState(state, item), []);
  const handleCardDragPointerDown = useCallback((event: ReactPointerEvent<HTMLElement>, item: Item) => {
    actionsRef.current.dragPointerDown(event, item);
  }, []);
  const handleCardEdit = useCallback((item: Item) => actionsRef.current.edit(item), []);
  const handleCardArchive = useCallback((item: Item) => actionsRef.current.archive(item), []);
  const handleCardRemoveFromDashboard = useCallback((item: Item) => actionsRef.current.removeFromDashboard(item), []);
  const handleCardDelete = useCallback((item: Item) => actionsRef.current.deleteItem(item), []);
  const handleCardRestore = useCallback((item: Item) => actionsRef.current.restore(item), []);
  const handleCardPermanentDelete = useCallback((item: Item) => actionsRef.current.permanentDelete(item), []);

  return <>
    {ready && !loadFailed && items.length === 0 && <div className="board-empty liquid-glass-card">
      {showingDashboard ? <DashboardIcon /> : <PopupIcon name={section === 'trash' ? 'delete' : section === 'archive' ? 'folder' : 'inbox'} />}
      <strong>{section === 'trash' ? t.emptyTrash : section === 'archive' ? t.emptyArchive
        : showingDashboard && !hasFilters ? t.emptyDashboard
        : hasFilters || category !== 'all' ? t.noResults : t.emptyTitle}</strong>
      {showingDashboard && !hasFilters && <p>{t.dashboardHint}</p>}
      {showingDashboard && <button type="button" className="board-secondary-button" onClick={onSelectAllProjects}>{t.allProjects}</button>}
      {(hasFilters || !showingDashboard && section === 'active' && category !== 'all')
        ? <button type="button" className="board-secondary-button" onClick={onClearFilters}>{t.clearFilters}</button>
        : section === 'active' && !showingDashboard && <p>{t.emptyHint}</p>}
    </div>}

    {renderedItems.length > 0 && <div className="board-grid" aria-label={t.gridView} ref={gridRef}
      data-dragging={Boolean(dragPreview) || undefined}>
      {renderedItems.map((item, index) => <BoardCard key={item.id} item={item} note={notes.get(item.id)}
        projectName={item.projectId ? projectNames.get(item.projectId) : undefined} locale={locale} messages={t}
        section={section} trashRetentionDays={trashRetentionDays} selecting={selecting} selected={selected.has(item.id)} statusOpen={statusOpen === item.id}
        draggable={section === 'active' && !busy}
        order={dragPreview?.placeholder && dragSource >= 0 ? boardDragOrder(index, dragSource, Math.min(dragPreview.slot, renderedItems.length - 1)) : undefined}
        dragPlaceholder={Boolean(dragPreview?.placeholder && dragPreview.id === item.id)}
        dragBundled={Boolean(dragPreview && (!dragPreview.placeholder || dragPreview.id !== item.id) && draggedIdSet.has(item.id))}
        onOpen={handleCardOpen} onNote={handleCardNote} onSelect={handleCardSelect}
        onToggleStatus={handleCardToggleStatus}
        onReadState={handleCardReadState}
        onDragPointerDown={handleCardDragPointerDown}
        onEdit={handleCardEdit}
        onArchive={handleCardArchive}
        onRemoveFromDashboard={showingDashboard ? handleCardRemoveFromDashboard : undefined}
        onDelete={handleCardDelete}
        onRestore={handleCardRestore}
        onPermanentDelete={handleCardPermanentDelete} />)}
    </div>}
  </>;
}

export interface BoardBookmarkTrashListProps {
  ready: boolean;
  loadFailed: boolean;
  entries: TrashedBookmark[];
  hasQuery: boolean;
  locale: Language;
  messages: BoardMessages;
  shared: SharedMessages;
  selecting: boolean;
  selected: Set<string>;
  busy: boolean;
  onClearFilters: () => void;
  onToggleSelect: (id: string) => void;
  onOpenUrl: (url: string) => void;
  onRestoreBookmark: (id: string) => void;
  onConfirmPermanentDelete: (entry: TrashedBookmark) => void;
}

export function BoardBookmarkTrashList({
  ready, loadFailed, entries, hasQuery, locale, messages: t, shared, selecting, selected, busy,
  onClearFilters, onToggleSelect, onOpenUrl, onRestoreBookmark, onConfirmPermanentDelete,
}: BoardBookmarkTrashListProps) {
  return <>
    {ready && !loadFailed && entries.length === 0 && <div className="board-empty liquid-glass-card">
      <PopupIcon name="delete" />
      <strong>{hasQuery ? t.noResults : t.emptyBookmarkTrash}</strong>
      {hasQuery && <button type="button" className="board-secondary-button" onClick={onClearFilters}>{t.clearFilters}</button>}
    </div>}

    {ready && entries.length > 0 && <ul className="bookmark-tree board-bookmark-trash-list"
      data-board-bookmark-tree="true" aria-label={shared.bookmarks}>
      {entries.map(entry => {
        const deleted = savedDate(locale, entry.deletedAt);
        const checked = selecting && selected.has(entry.id);
        return <li key={entry.id} className="bookmark-tree-item">
          <article className="bookmark-tree-card board-bookmark-trash-card liquid-glass-card" data-selected={checked || undefined}>
            {selecting
              ? <button type="button" className="bookmark-card-open board-bookmark-select-button" role="checkbox"
                  aria-checked={checked} aria-label={t.selectItem(entry.title)} onClick={() => onToggleSelect(entry.id)}>
                  <span aria-hidden="true">{checked && <PopupIcon name="check" />}</span>
                </button>
              : <button type="button" className="bookmark-card-open" aria-label={entry.title} title={entry.title}
                  onClick={() => onOpenUrl(entry.url)} />}
            <Cover key={entry.url} url={entry.url} coverEdited faviconUrl={browserFavicon(entry.url)} variant="card" />
            <span className="bookmark-card-content">
              <strong>{entry.title}</strong>
              <span className="bookmark-card-meta">
                <span className="board-bookmark-trash-origin">
                  <span title={entry.domain}>{sourceLabel(entry.url)}</span>
                  {entry.parentTitle && <span className="board-bookmark-trash-folder" title={entry.parentTitle}>
                    · {t.bookmarkFromFolder(entry.parentTitle)}
                  </span>}
                </span>
                <time dateTime={deleted.iso} title={deleted.full}>{deleted.short}</time>
              </span>
            </span>
            {!selecting && <div className="board-bookmark-trash-actions">
              <button type="button" disabled={busy} onClick={() => onRestoreBookmark(entry.id)}>
                <PopupIcon name="arrow_upward" />{t.restore}
              </button>
              <button type="button" className="board-danger" disabled={busy}
                onClick={() => onConfirmPermanentDelete(entry)}>
                <PopupIcon name="delete" />{t.permanentDelete}
              </button>
            </div>}
          </article>
        </li>;
      })}
    </ul>}
  </>;
}
