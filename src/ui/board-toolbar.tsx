import { useEffect, type ReactNode, type RefObject } from 'react';
import type { BoardGroup, Project, ReadState, Sort } from '../core/db/types';
import { boardAiLensMessages } from './board-ai-lens-messages';
import { ReadStateDot, type BoardSection } from './board-card';
import type { BoardMessages } from './board-messages';
import type { BoardConfirmation, BoardMenu, BoardReadFilter, BoardView, SharedMessages } from './board-types';
import type { BookmarkSort } from './browser-bookmarks';
import { useGlobalShortcut, useOutsidePointerDismiss, type BoardCategory } from './library-hooks';
import { DashboardRemoveIcon, InlineSvg, LockIcon, PopupIcon } from './popup-parts';
import { privacyLockMessages } from './privacy-lock-messages';

const readStates: ReadState[] = ['unread', 'reading', 'read'];
const boardSortModes: Sort[] = ['custom', 'time', 'name'];
const bookmarkSortModes: BookmarkSort[] = ['custom', 'date', 'kind'];

const ReclassifyIcon = () => (
  <InlineSvg className="board-ai-lens-svg" strokeWidth={1.9}>
    <path d="M21 12a9 9 0 1 1-2.64-6.36" />
    <polyline points="21 3 21 9 15 9" />
  </InlineSvg>
);

export interface BoardBreadcrumb {
  id: string;
  label: string;
  onClick?: () => void;
}

export function computeBoardHeading({
  section, view, category, showingDashboard, showingBookmarkTrash, currentProjectName, currentBookmarkFolder,
  aiVirtualFolderName, aiBookmarkFolderName, hasWords, messages: t, shared,
}: {
  section: BoardSection; view: BoardView; category: BoardCategory; showingDashboard: boolean;
  showingBookmarkTrash: boolean; currentProjectName?: string; currentBookmarkFolder?: string;
  aiVirtualFolderName?: string; aiBookmarkFolderName?: string; hasWords: boolean; messages: BoardMessages; shared: SharedMessages;
}) {
  if (section === 'trash') return showingBookmarkTrash ? `${t.trash} · ${shared.bookmarks}` : t.trash;
  if (view === 'bookmarks') {
    if (aiBookmarkFolderName) return `${shared.bookmarks} / ${aiBookmarkFolderName}`;
    return currentBookmarkFolder ? `${shared.bookmarks} / ${currentBookmarkFolder}` : hasWords ? shared.bookmarks : t.bookmarkBar;
  }
  if (section === 'archive') return t.archive;
  if (aiVirtualFolderName) return aiVirtualFolderName;
  if (showingDashboard) return t.dashboard;
  return category === null ? t.inbox : currentProjectName ?? t.allProjects;
}

const MultiAction = ({ disabled, danger, expanded, onClick, children }: {
  disabled: boolean; danger?: boolean; expanded?: boolean; onClick: () => void; children: ReactNode;
}) => (
  <button type="button" className={`board-secondary-button board-multi-action${danger ? ' board-danger-button' : ''}`}
    disabled={disabled} aria-expanded={expanded} onClick={onClick}>{children}</button>
);

function BoardSortMenu<Mode extends string>({ open, label, modes, active, labels, onToggle, onSelect }: {
  open: boolean; label: string; modes: readonly Mode[]; active: Mode;
  labels: Record<Mode, string>; onToggle: () => void; onSelect: (mode: Mode) => void;
}) {
  return (
    <div className="board-sort" data-board-menu>
      <button type="button" className="board-icon-button liquid-glass-card" aria-label={label} title={label} aria-expanded={open} onClick={onToggle}>
        <PopupIcon name="swap_vert" />
      </button>
      {open && (
        <div className="board-menu board-sort-menu liquid-glass-panel" role="group" aria-label={label}>
          {modes.map(mode => (
            <button type="button" key={mode} aria-pressed={active === mode} onClick={() => onSelect(mode)}>
              {labels[mode]}{active === mode && <PopupIcon name="check" />}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export function BoardTopbar({
  searchRef, query, view, mac, locale = 'zh-CN', messages: t, shared,
  showPrivacyLock = false, onLockPrivacy,
  onQueryChange, onClearSearch,
}: {
  searchRef: RefObject<HTMLInputElement | null>; query: string; view: BoardView;
  mac: boolean; locale?: import('../core/db/types').Language; messages: BoardMessages; shared: SharedMessages;
  showPrivacyLock?: boolean; onLockPrivacy?: () => void;
  onQueryChange: (value: string) => void; onClearSearch: () => void;
}) {
  const lockT = privacyLockMessages[locale];
  useGlobalShortcut(event => {
    if (event.defaultPrevented || event.isComposing || !(event.metaKey || event.ctrlKey)
      || event.altKey || event.shiftKey || event.key.toLowerCase() !== 'k'
      || document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]')) return;
    event.preventDefault();
    searchRef.current?.focus();
  });

  return (
    <header className="board-topbar">
      <form className="board-search liquid-glass-card" role="search" onSubmit={event => event.preventDefault()}>
        <input ref={searchRef} type="search" value={query} placeholder={view === 'bookmarks' ? shared.bookmarksSearch : t.boardSearch}
          aria-label={view === 'bookmarks' ? shared.bookmarks : shared.searchLabel} aria-keyshortcuts={mac ? 'Meta+k' : 'Control+k'}
          onChange={event => onQueryChange(event.currentTarget.value)} />
        {query
          ? <button type="button" className="board-search-clear" aria-label={t.clearSearch} title={t.clearSearch} onClick={onClearSearch}><PopupIcon name="close" /></button>
          : <kbd aria-hidden="true">{mac ? '⌘K' : 'Ctrl+K'}</kbd>}
        <button type="submit" aria-label={shared.submitSearch} title={shared.submitSearch}><PopupIcon name="search" /></button>
      </form>
      {showPrivacyLock && onLockPrivacy && (
        <button
          type="button"
          className="board-privacy-lock-pill liquid-glass-card"
          data-testid="board-privacy-lock-btn"
          aria-label={lockT.lockNowTooltip}
          title={lockT.lockNowTooltip}
          onClick={onLockPrivacy}
        >
          <LockIcon className="board-privacy-lock-pill-icon" />
          <span>{lockT.lockNowShort}</span>
        </button>
      )}
    </header>
  );
}

export function BoardContextBar({
  heading, headingBreadcrumbs, view, section, showingDashboard, showingBookmarkTrash, canManageGroups, projectGroups, itemCount, bookmarkCount,
  trashedItemCount, trashedBookmarkCount, filteredTrashedBookmarkCount, trashRetentionDays,
  readFilter, selecting, busy, selectedIds, activeSelectedIds, visibleSelectionItems, allVisibleSelected,
  projects, privateProjectIds, privacyLocked = false, menu, activeBoardSort, bookmarkSort, aiMode = false,
  canClassifyInbox = false, classifyingInbox = false, onClassifyInbox,
  canGroupProject = false, groupingProject = false, onGroupProject,
  canReclassifyAi = false, reclassifyingAi = false, onReclassifyAi,
  canOrganizeBookmarkFolder = false, onStartBookmarkFolderAiOrganize,
  locale = 'zh-CN', messages: t, shared,
  onReadFilterChange, onMenuChange, onToggleSelectAll, onToggleSelecting, onStartCreateGroup, onChangeDashboardMembership,
  onMoveSelected, onMoveSelectedToGroup,
  onArchiveSelected, onRestoreSelected, onConfirm,
  onChangeTrashView, onBoardSortChange, onBookmarkSortChange, onResetSortOnVisible,
}: {
  heading: string; headingBreadcrumbs?: readonly BoardBreadcrumb[]; view: BoardView; section: BoardSection; showingDashboard: boolean; showingBookmarkTrash: boolean;
  canManageGroups: boolean; projectGroups: BoardGroup[];
  itemCount: number; bookmarkCount?: number; trashedItemCount: number; trashedBookmarkCount: number;
  filteredTrashedBookmarkCount: number; trashRetentionDays: number; readFilter: BoardReadFilter; selecting: boolean; busy: boolean;
  selectedIds: string[]; activeSelectedIds: string[]; visibleSelectionItems: ReadonlyArray<{ id: string; title: string }>;
  allVisibleSelected: boolean; projects: Project[]; privateProjectIds?: ReadonlySet<string>; privacyLocked?: boolean;
  menu?: BoardMenu; activeBoardSort: Sort; bookmarkSort: BookmarkSort;
  aiMode?: boolean; canClassifyInbox?: boolean; classifyingInbox?: boolean; onClassifyInbox?: () => void;
  canGroupProject?: boolean; groupingProject?: boolean; onGroupProject?: () => void;
  canReclassifyAi?: boolean; reclassifyingAi?: boolean; onReclassifyAi?: () => void;
  canOrganizeBookmarkFolder?: boolean; onStartBookmarkFolderAiOrganize?: () => void;
  locale?: import('../core/db/types').Language; messages: BoardMessages; shared: SharedMessages; onReadFilterChange: (next: BoardReadFilter) => void;
  onMenuChange: (menu: BoardMenu | undefined) => void;
  onToggleSelectAll: () => void; onToggleSelecting: () => void; onStartCreateGroup: () => void;
  onChangeDashboardMembership: (ids: string[], included: boolean) => void;
  onMoveSelected: (projectId: string | null) => void; onMoveSelectedToGroup: (groupId: string | null) => void;
  onArchiveSelected: () => void; onRestoreSelected: () => void; onConfirm: (confirmation: BoardConfirmation) => void;
  onChangeTrashView: (next: BoardView) => void; onBoardSortChange: (mode: Sort) => void;
  onBookmarkSortChange: (mode: BookmarkSort) => void; onResetSortOnVisible: () => void;
}) {
  useEffect(() => {
    let wasHidden = document.visibilityState === 'hidden';
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') { wasHidden = true; return; }
      if (wasHidden) { wasHidden = false; onResetSortOnVisible(); }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [onResetSortOnVisible]);

  useOutsidePointerDismiss(Boolean(menu), '[data-board-menu]', () => onMenuChange(undefined));

  function confirmSelectedRemoval() {
    if (section === 'archive') { onConfirm({ kind: 'trash', ids: selectedIds, title: t.selected(selectedIds.length) }); return; }
    const single = activeSelectedIds.length === 1 ? visibleSelectionItems.find(item => item.id === activeSelectedIds[0]) : undefined;
    onConfirm({ kind: showingBookmarkTrash ? 'permanent-bookmark' : 'permanent', ids: activeSelectedIds, title: single?.title ?? t.selected(activeSelectedIds.length) });
  }

  const toggleSort = () => onMenuChange(menu === 'sort' ? undefined : 'sort');
  const noSelection = !selectedIds.length || busy;
  const noActiveSelection = !activeSelectedIds.length || busy;
  const aiLensT = boardAiLensMessages[locale];
  const moveMenuProjects = privacyLocked && privateProjectIds?.size
    ? projects.filter(project => !privateProjectIds.has(project.id))
    : projects;

  return <>
    <div className="board-context-bar">
      <div className="board-context-title">
        {headingBreadcrumbs && headingBreadcrumbs.length > 0 ? (
          <h2 id="board-view-title" className="board-breadcrumbs" aria-label={heading}>
            {headingBreadcrumbs.map((crumb, index) => (
              <span key={crumb.id} className="board-breadcrumb-item">
                {index > 0 && <span className="board-breadcrumb-sep" aria-hidden="true">/</span>}
                {crumb.onClick ? (
                  <button
                    type="button"
                    className="board-breadcrumb-link"
                    data-breadcrumb-id={crumb.id}
                    onClick={crumb.onClick}
                  >
                    {crumb.label}
                  </button>
                ) : (
                  <span className="board-breadcrumb-current" data-breadcrumb-id={crumb.id}>{crumb.label}</span>
                )}
              </span>
            ))}
          </h2>
        ) : (
          <h2 id="board-view-title">{heading}</h2>
        )}
        {section === 'trash' ? <span>{showingBookmarkTrash ? t.bookmarkCount(filteredTrashedBookmarkCount) : t.itemCount(itemCount)}</span>
          : view === 'boards' ? <span>{t.itemCount(itemCount)}</span>
          : bookmarkCount !== undefined && <span>{t.itemCount(bookmarkCount)}</span>}
        {view === 'boards' && section === 'active' && !selecting && !aiMode && canClassifyInbox && onClassifyInbox && (
          <button
            type="button"
            className="board-secondary-button board-ai-classify-button"
            data-testid="inbox-ai-classify-btn"
            disabled={busy || classifyingInbox}
            onClick={onClassifyInbox}
          >
            <PopupIcon name="auto_awesome" />
            {classifyingInbox ? t.aiClassifyingInbox : t.aiClassifyInbox}
          </button>
        )}
        {view === 'boards' && section === 'active' && !selecting && !aiMode && canManageGroups && (
          <button type="button" className="board-secondary-button" data-testid="create-board-group-btn" disabled={busy} onClick={onStartCreateGroup}>
            <span className="board-plus" aria-hidden="true">+</span>{t.newGroup}
          </button>
        )}
        {view === 'boards' && section === 'active' && !selecting && !aiMode && canGroupProject && onGroupProject && (
          <button
            type="button"
            className="board-secondary-button board-ai-classify-button"
            data-testid="project-ai-group-btn"
            disabled={busy || groupingProject}
            onClick={onGroupProject}
          >
            <PopupIcon name="auto_awesome" />
            {groupingProject ? t.aiGroupingProject : t.aiGroupProject}
          </button>
        )}
        {section === 'active' && aiMode && onReclassifyAi && (
          <button
            type="button"
            className="board-secondary-button board-ai-classify-button"
            data-testid="board-ai-lens-regenerate"
            disabled={busy || reclassifyingAi || !canReclassifyAi}
            onClick={onReclassifyAi}
          >
            <ReclassifyIcon />
            {reclassifyingAi ? aiLensT.reclassifying : aiLensT.reclassify}
          </button>
        )}
        {view === 'bookmarks' && section !== 'trash' && !aiMode && canOrganizeBookmarkFolder && onStartBookmarkFolderAiOrganize && (
          <button
            type="button"
            className="board-secondary-button board-ai-classify-button"
            data-testid="bookmark-folder-ai-organize-btn"
            aria-label={t.aiOrganizeFolder}
            title={t.aiOrganizeFolder}
            disabled={busy}
            onClick={onStartBookmarkFolderAiOrganize}
          >
            <PopupIcon name="auto_awesome" />
            {t.aiOrganizeFolderButton}
          </button>
        )}
        {selecting && <span className="board-selected-count">{t.selected(activeSelectedIds.length)}</span>}
      </div>
      {(section === 'trash' || view === 'boards') ? (
        <div className="board-context-actions">
          {selecting && (
            <div className="board-multi-actions">
              <MultiAction disabled={!visibleSelectionItems.length || busy} onClick={onToggleSelectAll}>
                {allVisibleSelected ? t.clearSelection : t.selectAll}
              </MultiAction>
              {section === 'active' ? <>
                {showingDashboard && <MultiAction disabled={noSelection} onClick={() => onChangeDashboardMembership(selectedIds, false)}>
                  <DashboardRemoveIcon />{t.dashboardRemove}
                </MultiAction>}
                <div className="board-sort" data-board-menu>
                  <MultiAction disabled={noSelection} expanded={menu === 'move'} onClick={() => onMenuChange(menu === 'move' ? undefined : 'move')}>
                    <PopupIcon name="folder" />{t.moveTo}
                  </MultiAction>
                  {menu === 'move' && (
                    <div className="board-menu board-move-menu liquid-glass-panel" role="group" aria-label={t.moveTo}>
                      {canManageGroups && projectGroups.length > 0 && <>
                        <span className="board-menu-section-label">{t.moveToGroupHeader}</span>
                        {projectGroups.map(group => (
                          <button type="button" key={group.id} data-move-group-id={group.id} onClick={() => {
                            onMenuChange(undefined);
                            onMoveSelectedToGroup(group.id);
                          }}>{group.name}</button>
                        ))}
                        <button type="button" data-move-group-id="ungrouped" onClick={() => {
                          onMenuChange(undefined);
                          onMoveSelectedToGroup(null);
                        }}>{t.removeFromGroup}</button>
                        <hr className="board-menu-divider" />
                      </>}
                      {!showingDashboard && (
                        <button type="button" onClick={() => {
                          onMenuChange(undefined);
                          onChangeDashboardMembership(selectedIds, true);
                        }}>{t.dashboardAdd}</button>
                      )}
                      {moveMenuProjects.map(project => (
                        <button type="button" key={project.id} onClick={() => {
                          onMenuChange(undefined);
                          onMoveSelected(project.id);
                        }}>{project.name}</button>
                      ))}
                      <button type="button" onClick={() => {
                        onMenuChange(undefined);
                        onMoveSelected(null);
                      }}>{t.moveToInbox}</button>
                    </div>
                  )}
                </div>
                <MultiAction disabled={noSelection} onClick={() => onConfirm({ kind: 'trash', ids: selectedIds, title: t.selected(selectedIds.length) })}>
                  <PopupIcon name="delete" />{t.deleteAction}
                </MultiAction>
                <MultiAction disabled={noSelection} onClick={onArchiveSelected}><PopupIcon name="folder" />{t.archiveAction}</MultiAction>
              </> : <>
                <MultiAction disabled={noActiveSelection} onClick={onRestoreSelected}><PopupIcon name="arrow_upward" />{t.restore}</MultiAction>
                <MultiAction disabled={noActiveSelection} danger={section === 'trash'} onClick={confirmSelectedRemoval}>
                  <PopupIcon name="delete" />{section === 'trash' ? t.permanentDelete : t.deleteAction}
                </MultiAction>
              </>}
            </div>
          )}
          {section === 'trash' && (
            <button type="button" className="board-secondary-button board-danger-button"
              disabled={!(showingBookmarkTrash ? trashedBookmarkCount : trashedItemCount) || busy}
              onClick={() => onConfirm({ kind: showingBookmarkTrash ? 'clear-trash-bookmarks' : 'clear-trash-boards' })}>{t.clearTrash}</button>
          )}
          {view === 'boards' && section === 'active' && !selecting && (
            <div className="board-filters" aria-label={shared.collection}>
              {readStates.map(state => (
                <button type="button" className="board-filter-chip" key={state} data-read-state={state} aria-pressed={readFilter === state}
                  onClick={() => onReadFilterChange(readFilter === state ? undefined : state)}>
                  <ReadStateDot state={state} />{t.stateOptions[state]}
                </button>
              ))}
            </div>
          )}
          {!aiMode && (
            <button type="button" className="board-secondary-button" aria-pressed={selecting} disabled={busy} onClick={onToggleSelecting}>
              <span className="board-checkbox-icon" aria-hidden="true">{selecting && <PopupIcon name="check" />}</span>
              {selecting ? t.finishSelecting : t.multiSelect}
            </button>
          )}
          {section === 'trash' && (
            <div className="board-segmented board-trash-switch" role="group" aria-label={shared.collectionViews}>
              <button type="button" aria-pressed={!showingBookmarkTrash} onClick={() => onChangeTrashView('boards')}>
                {shared.projectBoards}<span className="board-nav-count">{trashedItemCount}</span>
              </button>
              <button type="button" aria-pressed={showingBookmarkTrash} onClick={() => onChangeTrashView('bookmarks')}>
                {shared.bookmarks}<span className="board-nav-count">{trashedBookmarkCount}</span>
              </button>
            </div>
          )}
          {section === 'active' && (
            <BoardSortMenu open={menu === 'sort'} label={t.sorting} modes={boardSortModes} active={activeBoardSort}
              labels={t.sortOptions} onToggle={toggleSort} onSelect={mode => { onBoardSortChange(mode); onMenuChange(undefined); }} />
          )}
        </div>
      ) : (
        <div className="board-context-actions">
          <BoardSortMenu open={menu === 'sort'} label={t.sorting} modes={bookmarkSortModes} active={bookmarkSort}
            labels={t.bookmarkSortOptions} onToggle={toggleSort} onSelect={mode => { onBookmarkSortChange(mode); onMenuChange(undefined); }} />
        </div>
      )}
    </div>
    {section === 'trash' && (
      <p className="board-trash-hint">
        <PopupIcon name="help" />{showingBookmarkTrash ? t.bookmarkTrashHint(trashRetentionDays) : t.trashHint(trashRetentionDays)}
      </p>
    )}
  </>;
}
