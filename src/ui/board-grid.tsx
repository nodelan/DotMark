import { useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type RefObject } from 'react';
import {
  bookmarkTrashStorageKey, listTrashedBookmarks, parseBookmarkTrash, type TrashedBookmark,
} from '../core/bookmark-trash';
import { savePage, webUrl } from '../core/db/library';
import type { BoardGroup, Item, Language, Note, ReadState } from '../core/db/types';
import { youtubeThumbnailUrls } from '../core/lateron/url';
import { BoardCard, type BoardSection } from './board-card';
import type { DirectoryTarget } from './board-directory-menu';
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

function GroupHeader({
  group, index, total, canReorder = true, readOnly = false, isAiVirtual = false, itemCount, busy, messages: t, onToggleCollapse, onRenameInline, onShiftOrder, onShowMenu, onDelete,
}: {
  group: BoardGroup; index: number; total: number; canReorder?: boolean; readOnly?: boolean; isAiVirtual?: boolean; itemCount: number; busy: boolean; messages: BoardMessages;
  onToggleCollapse: (group: BoardGroup) => void;
  onRenameInline: (groupId: string, name: string) => Promise<void>;
  onShiftOrder: (groupId: string, direction: 'up' | 'down') => void;
  onShowMenu: (event: ReactMouseEvent<HTMLButtonElement> | ReactKeyboardEvent<HTMLButtonElement>, target: DirectoryTarget) => void;
  onDelete: (event: ReactMouseEvent<HTMLButtonElement>, group: BoardGroup) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(group.name);
  const [error, setError] = useState('');
  const savingRef = useRef(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (editing) {
      inputRef.current?.focus();
      inputRef.current?.select();
    }
  }, [editing]);

  function startEdit() {
    if (busy || readOnly) return;
    setDraft(group.name);
    setError('');
    setEditing(true);
  }

  function cancelEdit() {
    setError('');
    setDraft(group.name);
    setEditing(false);
  }

  async function commitEdit() {
    if (savingRef.current) return;
    const trimmed = draft.trim();
    if (!trimmed || trimmed === group.name) {
      cancelEdit();
      return;
    }
    savingRef.current = true;
    try {
      await onRenameInline(group.id, trimmed);
      setEditing(false);
      setError('');
    } catch (err) {
      const reason = err instanceof Error ? err.message : '';
      setError(reason === 'GROUP_NAME_TAKEN' ? t.groupNameTaken : reason === 'INVALID_GROUP_NAME' ? t.invalidGroupName : t.directoryUpdateFailed);
    } finally {
      savingRef.current = false;
    }
  }

  function handleSubmit(event: FormEvent) {
    event.preventDefault();
    void commitEdit();
  }

  const menuTarget: DirectoryTarget = { kind: 'group', id: group.id, title: group.name };
  const toggleLabel = group.collapsed ? t.expandGroup(group.name) : t.collapseGroup(group.name);

  return (
    <div className="board-group-header">
      <div className="board-group-heading">
        <button type="button" className="board-group-toggle" aria-expanded={!group.collapsed}
          aria-label={toggleLabel} title={toggleLabel} disabled={busy}
          onClick={() => onToggleCollapse(group)}>
          <PopupIcon name="expand_more" className={group.collapsed ? 'board-group-chevron-collapsed' : 'board-group-chevron'} />
        </button>
        {editing ? (
          <form className="board-group-inline-form" onSubmit={handleSubmit}>
            <input ref={inputRef} type="text" className="board-group-inline-input" value={draft}
              maxLength={28} aria-label={t.groupName} aria-invalid={Boolean(error) || undefined}
              onChange={event => { setDraft(event.currentTarget.value); setError(''); }}
              onBlur={() => void commitEdit()}
              onKeyDown={event => {
                if (event.key === 'Escape') {
                  event.preventDefault();
                  event.stopPropagation();
                  cancelEdit();
                }
              }} />
            {error && <span className="board-group-inline-error" role="alert">{error}</span>}
          </form>
        ) : readOnly ? (
          <span className="board-group-title" title={group.name}>
            {isAiVirtual && <span className="ai-bookmark-added-badge">{t.aiVirtualGroupBadge}</span>}
            <span className="board-group-name">{group.name}</span>
          </span>
        ) : (
          <button type="button" className="board-group-title" title={group.name}
            onDoubleClick={startEdit}
            onContextMenu={event => onShowMenu(event, menuTarget)}
            onKeyDown={event => onShowMenu(event, menuTarget)}>
            <span>{group.name}</span>
          </button>
        )}
        <span className="board-group-count">{t.itemCount(itemCount)}</span>
      </div>
      {!editing && !readOnly && (
        <div className="board-group-actions">
          <button type="button" aria-label={t.moveGroupUp} title={t.moveGroupUp}
            disabled={busy || !canReorder || index <= 0} onClick={() => onShiftOrder(group.id, 'up')}>
            <PopupIcon name="arrow_upward" />
          </button>
          <button type="button" aria-label={t.moveGroupDown} title={t.moveGroupDown}
            disabled={busy || !canReorder || index >= total - 1} onClick={() => onShiftOrder(group.id, 'down')}>
            <PopupIcon name="arrow_downward" />
          </button>
          <button type="button" aria-label={t.renameGroup} title={t.renameGroup}
            disabled={busy} onClick={startEdit}>
            <PopupIcon name="edit" />
          </button>
          <button type="button" className="board-card-action-delete" aria-label={t.deleteGroup} title={t.deleteGroup}
            disabled={busy} onClick={event => onDelete(event, group)}>
            <PopupIcon name="delete" />
          </button>
        </div>
      )}
    </div>
  );
}

export function BoardGrid({
  ready, loadFailed, items, notes, projectNames, locale, messages: t, section, category, showingDashboard,
  canManageGroups = false, readOnlyGroups = false, aiVirtualGroupIds, projectGroups = [], hasFilters, trashRetentionDays, selecting, selected, statusOpen,
  busy, disableDrag = false, batchKey, gridRef, dragPreview, draggedItem, dragGroupDrop,
  actions, groupActions, onCloseStatus, onClearFilters, onSelectAllProjects,
}: {
  ready: boolean; loadFailed: boolean; items: Item[]; notes: Map<string, Note>; projectNames: Map<string, string>;
  locale: Language; messages: BoardMessages; section: BoardSection; category: BoardCategory; showingDashboard: boolean;
  canManageGroups?: boolean; readOnlyGroups?: boolean; aiVirtualGroupIds?: ReadonlySet<string>; projectGroups?: BoardGroup[];
  hasFilters: boolean; trashRetentionDays: number; selecting: boolean; selected: Set<string>; statusOpen?: string;
  busy: boolean; disableDrag?: boolean; batchKey: string; gridRef: RefObject<HTMLDivElement | null>; dragPreview?: BoardDragPreview;
  draggedItem?: Item; dragGroupDrop?: string | null;
  actions: BoardGridActions;
  groupActions?: {
    onToggleCollapse: (group: BoardGroup) => void;
    onRenameInline: (groupId: string, name: string) => Promise<void>;
    onShiftOrder: (groupId: string, direction: 'up' | 'down') => void;
    onShowMenu: (event: ReactMouseEvent<HTMLButtonElement> | ReactKeyboardEvent<HTMLButtonElement>, target: DirectoryTarget) => void;
    onDelete: (event: ReactMouseEvent<HTMLButtonElement>, group: BoardGroup) => void;
  };
  onCloseStatus: () => void; onClearFilters: () => void; onSelectAllProjects: () => void;
}) {
  const isGridDragging = Boolean(dragPreview);
  const groupedMode = canManageGroups && projectGroups.length > 0;
  const mountedCount = useProgressiveCount(items.length, BOARD_INITIAL_BATCH_SIZE, batchKey, { enabled: !isGridDragging, step: BOARD_BATCH_STEP });
  const renderedItems = useMemo(() => (!groupedMode && items.length > mountedCount ? items.slice(0, mountedCount) : items), [groupedMode, items, mountedCount]);
  const draggedIdSet = useMemo(() => new Set(dragPreview?.ids ?? []), [dragPreview?.ids]);
  const dragSource = useMemo(() => (dragPreview ? renderedItems.findIndex(item => item.id === dragPreview.id) : -1), [dragPreview, renderedItems]);

  const groupedBuckets = useMemo(() => {
    if (!groupedMode) return undefined;
    const validGroupIds = new Set(projectGroups.map(group => group.id));
    const ungrouped: Item[] = [];
    const byGroup = new Map<string, Item[]>(projectGroups.map(group => [group.id, []]));
    for (const item of items) {
      if (item.groupId && validGroupIds.has(item.groupId)) byGroup.get(item.groupId)!.push(item);
      else ungrouped.push(item);
    }
    return { ungrouped, byGroup };
  }, [groupedMode, items, projectGroups]);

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

  const renderCards = (list: Item[]) => {
    const localDragSource = dragPreview ? list.findIndex(item => item.id === dragPreview.id) : -1;
    const hideOrder = Boolean(dragGroupDrop !== undefined);
    return list.map((item, index) => (
      <BoardCard key={item.id} item={item} note={notes.get(item.id)}
        projectName={item.projectId ? projectNames.get(item.projectId) : undefined} locale={locale} messages={t}
        section={section} trashRetentionDays={trashRetentionDays} selecting={selecting} selected={selected.has(item.id)}
        statusOpen={statusOpen === item.id} draggable={!disableDrag && section === 'active' && !busy}
        order={!hideOrder && dragPreview?.placeholder && localDragSource >= 0
          ? boardDragOrder(index, localDragSource, Math.min(dragPreview.slot, list.length - 1)) : undefined}
        dragPlaceholder={Boolean(dragPreview?.placeholder && dragPreview.id === item.id)}
        dragBundled={Boolean(dragPreview && (!dragPreview.placeholder || dragPreview.id !== item.id) && draggedIdSet.has(item.id))}
        {...cardHandlers} onRemoveFromDashboard={showingDashboard ? handleRemoveFromDashboard : undefined} />
    ));
  };

  if (groupedMode && groupedBuckets && groupActions) {
    const draggingGroupedCard = Boolean(isGridDragging && draggedItem?.groupId);
    const showUngrouped = groupedBuckets.ungrouped.length > 0 || (!hasFilters && draggingGroupedCard);
    const showFilteredEmpty = ready && !loadFailed && hasFilters && items.length === 0;
    const visibleGroups = hasFilters
      ? projectGroups.filter(group => (groupedBuckets.byGroup.get(group.id)?.length ?? 0) > 0)
      : projectGroups;
    let remainingBudget = mountedCount;
    const ungroupedSlice = groupedBuckets.ungrouped.length > remainingBudget
      ? groupedBuckets.ungrouped.slice(0, remainingBudget)
      : groupedBuckets.ungrouped;
    remainingBudget = Math.max(0, remainingBudget - ungroupedSlice.length);

    return <>
      {showFilteredEmpty && (
        <div className="board-empty liquid-glass-card">
          <PopupIcon name="inbox" />
          <strong>{t.noResults}</strong>
          <button type="button" className="board-secondary-button" onClick={onClearFilters}>{t.clearFilters}</button>
        </div>
      )}
      {!showFilteredEmpty && (
        <div className="board-groups-stack" ref={gridRef} data-dragging={isGridDragging || undefined}>
          {showUngrouped && (
            <section className="board-ungrouped-section" data-group-drop="ungrouped"
              data-drop-target={dragGroupDrop === null || undefined} aria-label={t.ungroupedSection}>
              <div className="board-ungrouped-header">
                <span>{t.ungroupedSection}</span>
                <span className="board-group-count">{t.itemCount(groupedBuckets.ungrouped.length)}</span>
              </div>
              {groupedBuckets.ungrouped.length > 0 ? (
                <div className="board-grid" data-group-id="ungrouped" aria-label={t.ungroupedSection}
                  data-dragging={isGridDragging || undefined}>
                  {renderCards(ungroupedSlice)}
                </div>
              ) : (
                <div className="board-ungrouped-drop-strip" role="note">
                  <PopupIcon name="inbox" />{t.ungroupDropHint}
                </div>
              )}
            </section>
          )}
          {visibleGroups.map(group => {
            const groupItems = groupedBuckets.byGroup.get(group.id) ?? [];
            const groupSlice = !group.collapsed && groupItems.length > 0
              ? (groupItems.length > remainingBudget ? groupItems.slice(0, remainingBudget) : groupItems)
              : [];
            if (!group.collapsed) remainingBudget = Math.max(0, remainingBudget - groupSlice.length);
            const realIndex = projectGroups.findIndex(entry => entry.id === group.id);
            const isAiVirtual = Boolean(aiVirtualGroupIds?.has(group.id));
            return (
              <section key={group.id} className="board-group-section" data-group-id={group.id}
                data-ai-group={isAiVirtual || undefined}
                data-group-drop={group.id} data-drop-target={dragGroupDrop === group.id || undefined}
                data-collapsed={group.collapsed || undefined} aria-label={group.name}>
                <GroupHeader group={group} index={realIndex} total={projectGroups.length} canReorder={!hasFilters && !readOnlyGroups}
                  readOnly={readOnlyGroups} isAiVirtual={isAiVirtual} itemCount={groupItems.length} busy={busy} messages={t}
                  onToggleCollapse={groupActions.onToggleCollapse}
                  onRenameInline={groupActions.onRenameInline}
                  onShiftOrder={groupActions.onShiftOrder}
                  onShowMenu={groupActions.onShowMenu}
                  onDelete={groupActions.onDelete} />
                {!group.collapsed && (
                  groupItems.length > 0 ? (
                    <div className="board-grid" data-group-id={group.id} aria-label={group.name}
                      data-dragging={isGridDragging || undefined}>
                      {renderCards(groupSlice)}
                    </div>
                  ) : !readOnlyGroups ? (
                    <div className="board-group-empty" role="note">
                      <PopupIcon name="inbox" />{t.emptyGroupDropHint}
                    </div>
                  ) : null
                )}
              </section>
            );
          })}
        </div>
      )}
    </>;
  }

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
            statusOpen={statusOpen === item.id} draggable={!disableDrag && section === 'active' && !busy}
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
