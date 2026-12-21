import { useEffect, type RefObject } from 'react';
import type { Project, ReadState, Sort } from '../core/db/types';
import { ReadStateDot, type BoardSection } from './board-card';
import type { BoardMessages } from './board-messages';
import type { BoardConfirmation, BoardMenu, BoardReadFilter, BoardView, SharedMessages } from './board-types';
import type { BookmarkSort } from './browser-bookmarks';
import type { BoardCategory } from './library-hooks';
import { DashboardRemoveIcon, PopupIcon } from './popup-parts';

const readStates: ReadState[] = ['unread', 'reading', 'read'];

export function computeBoardHeading({
  section, view, category, showingDashboard, showingBookmarkTrash, currentProjectName, currentBookmarkFolder, hasWords, messages: t, shared,
}: {
  section: BoardSection;
  view: BoardView;
  category: BoardCategory;
  showingDashboard: boolean;
  showingBookmarkTrash: boolean;
  currentProjectName?: string;
  currentBookmarkFolder?: string;
  hasWords: boolean;
  messages: BoardMessages;
  shared: SharedMessages;
}) {
  if (section === 'trash') return showingBookmarkTrash ? `${t.trash} · ${shared.bookmarks}` : t.trash;
  if (view === 'bookmarks') {
    return currentBookmarkFolder ? `${shared.bookmarks} · ${currentBookmarkFolder}` : hasWords ? shared.bookmarks : t.bookmarkBar;
  }
  if (section === 'archive') return t.archive;
  if (showingDashboard) return t.dashboard;
  return category === null ? t.inbox : currentProjectName ?? t.allProjects;
}

export interface BoardTopbarProps {
  searchRef: RefObject<HTMLInputElement | null>;
  query: string;
  view: BoardView;
  section: BoardSection;
  readFilter: BoardReadFilter;
  scopedCount: number;
  mac: boolean;
  messages: BoardMessages;
  shared: SharedMessages;
  onQueryChange: (value: string) => void;
  onClearSearch: () => void;
  onReadFilterChange: (next: BoardReadFilter) => void;
}

export function BoardTopbar({
  searchRef, query, view, section, readFilter, scopedCount, mac, messages: t, shared,
  onQueryChange, onClearSearch, onReadFilterChange,
}: BoardTopbarProps) {
  useEffect(() => {
    function focusSearch(event: globalThis.KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || !(event.metaKey || event.ctrlKey)
        || event.altKey || event.shiftKey || event.key.toLowerCase() !== 'k'
        || document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]')) return;
      event.preventDefault();
      searchRef.current?.focus();
    }
    document.addEventListener('keydown', focusSearch);
    return () => document.removeEventListener('keydown', focusSearch);
  }, [searchRef]);

  return (
    <header className="board-topbar">
      <form className="board-search liquid-glass-card" role="search" onSubmit={event => event.preventDefault()}>
        <input ref={searchRef} type="search" value={query} placeholder={view === 'bookmarks' ? shared.bookmarksSearch : t.boardSearch}
          aria-label={view === 'bookmarks' ? shared.bookmarks : shared.searchLabel} aria-keyshortcuts={mac ? 'Meta+k' : 'Control+k'}
          onChange={event => onQueryChange(event.currentTarget.value)} />
        {query
          ? <button type="button" className="board-search-clear" aria-label={t.clearSearch} title={t.clearSearch}
              onClick={onClearSearch}>
              <PopupIcon name="close" />
            </button>
          : <kbd aria-hidden="true">{mac ? '⌘K' : 'Ctrl+K'}</kbd>}
        <button type="submit" aria-label={shared.submitSearch} title={shared.submitSearch}><PopupIcon name="search" /></button>
      </form>
      {view === 'boards' && section === 'active' && <div className="board-filters" aria-label={shared.collection}>
        {readStates.map(state => <button type="button" className="board-filter-chip" key={state}
          aria-pressed={readFilter === state} onClick={() => onReadFilterChange(readFilter === state ? undefined : state)}>
          <ReadStateDot state={state} />{t.stateOptions[state]}
        </button>)}
        <button type="button" className="board-filter-chip" aria-pressed={readFilter === undefined}
          onClick={() => onReadFilterChange(undefined)}>{t.all} <span>({scopedCount})</span></button>
      </div>}
    </header>
  );
}

export interface BoardContextBarProps {
  heading: string;
  view: BoardView;
  section: BoardSection;
  showingDashboard: boolean;
  showingBookmarkTrash: boolean;
  itemCount: number;
  bookmarkCount?: number;
  trashedItemCount: number;
  trashedBookmarkCount: number;
  filteredTrashedBookmarkCount: number;
  trashRetentionDays: number;
  selecting: boolean;
  busy: boolean;
  selectedIds: string[];
  activeSelectedIds: string[];
  visibleSelectionItems: ReadonlyArray<{ id: string; title: string }>;
  allVisibleSelected: boolean;
  projects: Project[];
  menu?: BoardMenu;
  activeBoardSort: Sort;
  bookmarkSort: BookmarkSort;
  messages: BoardMessages;
  shared: SharedMessages;
  onMenuChange: (menu: BoardMenu | undefined) => void;
  onToggleSelectAll: () => void;
  onToggleSelecting: () => void;
  onChangeDashboardMembership: (ids: string[], included: boolean) => void;
  onMoveSelected: (projectId: string | null) => void;
  onArchiveSelected: () => void;
  onRestoreSelected: () => void;
  onConfirm: (confirmation: BoardConfirmation) => void;
  onChangeTrashView: (next: BoardView) => void;
  onBoardSortChange: (mode: Sort) => void;
  onBookmarkSortChange: (mode: BookmarkSort) => void;
  onResetSortOnVisible: () => void;
}

export function BoardContextBar({
  heading, view, section, showingDashboard, showingBookmarkTrash, itemCount, bookmarkCount,
  trashedItemCount, trashedBookmarkCount, filteredTrashedBookmarkCount, trashRetentionDays,
  selecting, busy, selectedIds, activeSelectedIds, visibleSelectionItems, allVisibleSelected,
  projects, menu, activeBoardSort, bookmarkSort, messages: t, shared,
  onMenuChange, onToggleSelectAll, onToggleSelecting, onChangeDashboardMembership, onMoveSelected,
  onArchiveSelected, onRestoreSelected, onConfirm,
  onChangeTrashView, onBoardSortChange, onBookmarkSortChange, onResetSortOnVisible,
}: BoardContextBarProps) {
  function confirmSelectedRemoval() {
    if (section === 'archive') {
      onConfirm({ kind: 'trash', ids: selectedIds, title: t.selected(selectedIds.length) });
      return;
    }
    const singleTarget = activeSelectedIds.length === 1
      ? visibleSelectionItems.find(item => item.id === activeSelectedIds[0])
      : undefined;
    onConfirm({
      kind: showingBookmarkTrash ? 'permanent-bookmark' : 'permanent',
      ids: activeSelectedIds,
      title: singleTarget?.title ?? t.selected(activeSelectedIds.length),
    });
  }
  useEffect(() => {
    let wasHidden = document.visibilityState === 'hidden';
    function handleVisibilityChange() {
      if (document.visibilityState === 'hidden') {
        wasHidden = true;
        return;
      }
      if (wasHidden) {
        wasHidden = false;
        onResetSortOnVisible();
      }
    }
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => document.removeEventListener('visibilitychange', handleVisibilityChange);
  }, [onResetSortOnVisible]);

  useEffect(() => {
    if (!menu) return;
    function close(event: PointerEvent) {
      if (event.target instanceof Element && !event.target.closest('[data-board-menu]')) onMenuChange(undefined);
    }
    window.addEventListener('pointerdown', close);
    return () => window.removeEventListener('pointerdown', close);
  }, [menu, onMenuChange]);

  return <>
    <div className="board-context-bar">
      <div className="board-context-title"><h2 id="board-view-title">{heading}</h2>
        {section === 'trash'
          ? <span>{showingBookmarkTrash ? t.bookmarkCount(filteredTrashedBookmarkCount) : t.itemCount(itemCount)}</span>
          : view === 'boards' ? <span>{t.itemCount(itemCount)}</span>
          : bookmarkCount !== undefined && <span>{t.itemCount(bookmarkCount)}</span>}
        {selecting && <span className="board-selected-count">{t.selected(activeSelectedIds.length)}</span>}
      </div>
      {(section === 'trash' || view === 'boards') && <div className="board-context-actions">
        {selecting && <div className="board-multi-actions">
          <button type="button" className="board-secondary-button board-multi-action" disabled={!visibleSelectionItems.length || busy}
            onClick={onToggleSelectAll}>
            {allVisibleSelected ? t.clearSelection : t.selectAll}
          </button>
          {section === 'active' ? <>
            {showingDashboard && <button type="button" className="board-secondary-button board-multi-action"
              disabled={!selectedIds.length || busy}
              onClick={() => onChangeDashboardMembership(selectedIds, false)}>
              <DashboardRemoveIcon />{t.dashboardRemove}
            </button>}
            <div className="board-sort" data-board-menu>
              <button type="button" className="board-secondary-button board-multi-action" disabled={!selectedIds.length || busy}
                aria-expanded={menu === 'move'} onClick={() => onMenuChange(menu === 'move' ? undefined : 'move')}>
                <PopupIcon name="folder" />{t.moveTo}
              </button>
              {menu === 'move' && <div className="board-menu board-move-menu liquid-glass-panel" role="group" aria-label={t.moveTo}>
                {!showingDashboard && <button type="button" onClick={() => {
                  onMenuChange(undefined);
                  onChangeDashboardMembership(selectedIds, true);
                }}>{t.dashboardAdd}</button>}
                {projects.map(project => <button type="button" key={project.id} onClick={() => {
                  onMenuChange(undefined);
                  onMoveSelected(project.id);
                }}>{project.name}</button>)}
                <button type="button" onClick={() => {
                  onMenuChange(undefined);
                  onMoveSelected(null);
                }}>{t.moveToInbox}</button>
              </div>}
            </div>
            <button type="button" className="board-secondary-button board-multi-action" disabled={!selectedIds.length || busy}
              onClick={() => onConfirm({ kind: 'trash', ids: selectedIds, title: t.selected(selectedIds.length) })}>
              <PopupIcon name="delete" />{t.deleteAction}
            </button>
            <button type="button" className="board-secondary-button board-multi-action" disabled={!selectedIds.length || busy}
              onClick={onArchiveSelected}><PopupIcon name="folder" />{t.archiveAction}</button>
          </> : <>
            <button type="button" className="board-secondary-button board-multi-action" disabled={!activeSelectedIds.length || busy}
              onClick={onRestoreSelected}><PopupIcon name="arrow_upward" />{t.restore}</button>
            <button type="button" className={`board-secondary-button board-multi-action${section === 'trash' ? ' board-danger-button' : ''}`}
              disabled={!activeSelectedIds.length || busy} onClick={confirmSelectedRemoval}>
              <PopupIcon name="delete" />{section === 'trash' ? t.permanentDelete : t.deleteAction}
            </button>
          </>}
        </div>}
        {section === 'trash' && <button type="button" className="board-secondary-button board-danger-button"
          disabled={!(showingBookmarkTrash ? trashedBookmarkCount : trashedItemCount) || busy}
          onClick={() => onConfirm({ kind: showingBookmarkTrash ? 'clear-trash-bookmarks' : 'clear-trash-boards' })}>
          {t.clearTrash}
        </button>}
        <button type="button" className="board-secondary-button" aria-pressed={selecting} disabled={busy} onClick={onToggleSelecting}>
          <span className="board-checkbox-icon" aria-hidden="true">{selecting && <PopupIcon name="check" />}</span>
          {selecting ? t.finishSelecting : t.multiSelect}
        </button>
        {section === 'trash' && <div className="board-segmented board-trash-switch" role="group" aria-label={shared.collectionViews}>
          <button type="button" aria-pressed={!showingBookmarkTrash} onClick={() => onChangeTrashView('boards')}>
            {shared.projectBoards}
            <span className="board-nav-count">{trashedItemCount}</span>
          </button>
          <button type="button" aria-pressed={showingBookmarkTrash} onClick={() => onChangeTrashView('bookmarks')}>
            {shared.bookmarks}
            <span className="board-nav-count">{trashedBookmarkCount}</span>
          </button>
        </div>}
        {section === 'active' && <div className="board-sort" data-board-menu>
          <button type="button" className="board-icon-button liquid-glass-card" aria-label={t.sorting} title={t.sorting}
            aria-expanded={menu === 'sort'} onClick={() => onMenuChange(menu === 'sort' ? undefined : 'sort')}><PopupIcon name="swap_vert" /></button>
          {menu === 'sort' && <div className="board-menu board-sort-menu liquid-glass-panel" role="group" aria-label={t.sorting}>
            {(['custom', 'time', 'name'] as Sort[]).map(mode => <button type="button" key={mode} aria-pressed={activeBoardSort === mode}
              onClick={() => { onBoardSortChange(mode); onMenuChange(undefined); }}>
              {t.sortOptions[mode]}{activeBoardSort === mode && <PopupIcon name="check" />}
            </button>)}
          </div>}
        </div>}
      </div>}
      {section !== 'trash' && view === 'bookmarks' && <div className="board-context-actions">
        <div className="board-sort" data-board-menu>
          <button type="button" className="board-icon-button liquid-glass-card" aria-label={t.sorting} title={t.sorting}
            aria-expanded={menu === 'sort'} onClick={() => onMenuChange(menu === 'sort' ? undefined : 'sort')}><PopupIcon name="swap_vert" /></button>
          {menu === 'sort' && <div className="board-menu board-sort-menu liquid-glass-panel" role="group" aria-label={t.sorting}>
            {(['custom', 'date', 'kind'] as BookmarkSort[]).map(mode => <button type="button" key={mode} aria-pressed={bookmarkSort === mode}
              onClick={() => { onBookmarkSortChange(mode); onMenuChange(undefined); }}>
              {t.bookmarkSortOptions[mode]}{bookmarkSort === mode && <PopupIcon name="check" />}
            </button>)}
          </div>}
        </div>
      </div>}
    </div>
    {section === 'trash' && <p className="board-trash-hint">
      <PopupIcon name="help" />{showingBookmarkTrash ? t.bookmarkTrashHint(trashRetentionDays) : t.trashHint(trashRetentionDays)}
    </p>}
  </>;
}
