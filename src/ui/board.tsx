import { liveQuery } from 'dexie';
import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { restoreTrashedBookmark } from '../core/bookmark-trash';
import { db } from '../core/db/database';
import {
  archiveSavedPages, listProjects, moveProjectOrder, moveSavedPages, moveSavedPagesOrder, restoreSavedPage,
  setSavedPageReadState, setSavedPagesDashboard, sortSavedPages,
} from '../core/db/library';
import type { Item, Note, Project, Sort } from '../core/db/types';
import { canonicalKey } from '../core/lateron/url';
import { matchesItemWords, tokenizeQuery } from '../core/search';
import type { BoardSection } from './board-card';
import { BoardDialogs, BoardDragGhost, useBoardDirectoryMenu, useBoardDragGhost } from './board-dialogs';
import { DASHBOARD_DROP, useBoardCardDrag, useProjectOrderDrag } from './board-drag';
import {
  BoardBookmarkTrashList, BoardGrid, filterTrashedBookmarks, saveBookmarkToBoard, useTrashedBookmarks,
} from './board-grid';
import { boardMessages } from './board-messages';
import { BoardSidebar, useBoardSidePanel } from './board-sidebar';
import { BoardContextBar, BoardTopbar, computeBoardHeading } from './board-toolbar';
import {
  computeActiveItemCounts, partitionBoardItems, reconcileNotesMap,
  type BoardConfirmation, type BoardFeedback, type BoardMenu, type BoardReadFilter,
  type BoardRestoreTarget, type BoardView,
} from './board-types';
import {
  bookmarkBarNode, bookmarkFolderLabel, BrowserBookmarks, useBoardBookmarkDrag,
  type BookmarkSort, type BrowserBookmarkItem,
} from './browser-bookmarks';
import { matchesBoardCategory, useSettingsDocumentSync, type BoardCategory } from './library-hooks';
import { browserLanguage, messages } from './messages';
import { PopupIcon } from './popup-parts';

export { BOARD_BATCH_STEP, BOARD_INITIAL_BATCH_SIZE } from './board-grid';
export { computeActiveItemCounts, getBoardItemHaystack, reconcileNotesMap } from './board-types';

const ignoreCurrentBookmark = () => {};

export function Board() {
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectsLoaded, setProjectsLoaded] = useState(false);
  const [allItems, setAllItems] = useState<Item[]>([]);
  const [itemsLoaded, setItemsLoaded] = useState(false);
  const [aiConfigured, setAiConfigured] = useState(false);
  const [notes, setNotes] = useState<Map<string, Note>>(() => new Map());
  const [loadFailed, setLoadFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [view, setView] = useState<BoardView>('boards');
  const [section, setSection] = useState<BoardSection>('active');
  const [trashView, setTrashView] = useState<BoardView>('boards');
  const [category, setCategory] = useState<BoardCategory>('dashboard');
  const [readFilter, setReadFilter] = useState<BoardReadFilter>();
  const [query, setQuery] = useState('');
  const deferredQuery = useDeferredValue(query);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [selecting, setSelecting] = useState(false);
  const [statusOpen, setStatusOpen] = useState<string>();
  const [menu, setMenu] = useState<BoardMenu>();
  const [creating, setCreating] = useState(false);
  const [noteId, setNoteId] = useState<string>();
  const [confirmation, setConfirmation] = useState<BoardConfirmation>();
  const [restoreTarget, setRestoreTarget] = useState<BoardRestoreTarget>();
  const [feedback, setFeedback] = useState<BoardFeedback>();
  const [busy, setBusy] = useState(false);
  const [bookmarkRoots, setBookmarkRoots] = useState<chrome.bookmarks.BookmarkTreeNode[]>();
  const [bookmarkFolder, setBookmarkFolder] = useState<string>();
  const [bookmarkCount, setBookmarkCount] = useState<number>();
  const [boardSort, setBoardSort] = useState<Sort>('custom');
  const [bookmarkSort, setBookmarkSort] = useState<BookmarkSort>('custom');
  const [editingItem, setEditingItem] = useState<Item>();
  const [editingBookmark, setEditingBookmark] = useState<BrowserBookmarkItem>();

  const search = useRef<HTMLInputElement>(null);
  const ready = projectsLoaded && itemsLoaded;
  const settings = useSettingsDocumentSync({
    titleFor: value => `DotMark · ${boardMessages[value.language].boardTitle}`,
    onError: () => setLoadFailed(true),
  });
  const locale = settings?.language ?? browserLanguage();
  const t = boardMessages[locale];
  const shared = messages[locale];
  const sort = boardSort;
  const mac = /Mac/i.test(navigator.platform);
  const trashRetentionDays = settings?.trashCleanDays ?? 30;
  const trashedBookmarks = useTrashedBookmarks(trashRetentionDays);
  const ghost = useBoardDragGhost();
  const sidePanel = useBoardSidePanel({
    onClearFeedback: () => setFeedback(undefined),
    onOpenError: () => setFeedback({ text: t.openFailed, error: true }),
    onOpenFallbackNote: setNoteId,
    onCloseFallbackNote: () => setNoteId(undefined),
  });

  const bookmarkDrag = useBoardBookmarkDrag();
  const projectDrag = useProjectOrderDrag((source, target, direction) => run(async () => {
    await moveProjectOrder(source, target, direction);
    setProjects(await listProjects());
  }));
  const drag = useBoardCardDrag({
    onReorder: (ids, target, direction) => run(() => moveSavedPagesOrder(ids, target, direction)),
    onMove: (ids, project) => {
      if (project === DASHBOARD_DROP) {
        void changeDashboardMembership(ids, true);
        return;
      }
      void run(() => moveSavedPages(ids, project), t.updated).then(ok => {
        if (ok && selecting) finishSelection();
      });
    },
    onDragMove: ghost.onDragMove,
  });

  useEffect(() => {
    const subs = [
      liveQuery(listProjects).subscribe({
        next: value => { setProjects(value); setProjectsLoaded(true); setLoadFailed(false); },
        error: () => setLoadFailed(true),
      }),
      liveQuery(async () => {
        const ai = await db.localSecrets.get('ai');
        return Boolean(ai && (ai.provider === 'chrome' || ai.apiKey));
      }).subscribe({ next: setAiConfigured, error: () => setLoadFailed(true) }),
      liveQuery(() => db.items.toArray()).subscribe({
        next: value => { setAllItems(value); setItemsLoaded(true); setLoadFailed(false); },
        error: () => setLoadFailed(true),
      }),
    ];
    return () => { for (const sub of subs) sub.unsubscribe(); };
  }, [retry]);

  const { activeItems, archivedItems, trashedItems, savedByUrl, archivedByUrl, trashedByUrl } = useMemo(
    () => partitionBoardItems(allItems, trashRetentionDays),
    [allItems, trashRetentionDays],
  );
  const activeCounts = useMemo(() => computeActiveItemCounts(activeItems), [activeItems]);
  const sectionItems = section === 'archive' ? archivedItems : section === 'trash' ? trashedItems : activeItems;
  const names = useMemo(() => new Map(projects.map(project => [project.id, project.name])), [projects]);
  const words = useMemo(() => tokenizeQuery(deferredQuery, locale), [deferredQuery, locale]);
  const bookmarkBarId = bookmarkBarNode(bookmarkRoots ?? [])?.id;
  const updateBookmarkRoots = useCallback((roots: chrome.bookmarks.BookmarkTreeNode[] | undefined) => setBookmarkRoots(roots), []);

  const scopedItems = useMemo(() => sectionItems.filter(item => {
    if (section === 'active' && !matchesBoardCategory(item, category)) return false;
    return matchesItemWords(item, words, names.get(item.projectId ?? '') ?? '', locale);
  }), [sectionItems, section, category, words, names, locale]);
  const items = useMemo(
    () => sortSavedPages(scopedItems.filter(item => section !== 'active' || !readFilter || item.readState === readFilter), sort, locale),
    [scopedItems, section, readFilter, sort, locale],
  );
  const filteredTrashedBookmarks = useMemo(
    () => filterTrashedBookmarks(trashedBookmarks, words, locale),
    [trashedBookmarks, words, locale],
  );

  const projectId = typeof category === 'object' ? category?.projectId : undefined;
  const currentProject = projects.find(project => project.id === projectId);
  const draggedProject = projects.find(project => project.id === projectDrag.source);
  const showingDashboard = section === 'active' && view === 'boards' && category === 'dashboard';
  const hasFilters = words.length > 0 || readFilter !== undefined;
  const currentBookmarkFolder = bookmarkFolderLabel(bookmarkRoots ?? [], bookmarkFolder);
  const selectedBookmarkFolder = currentBookmarkFolder === undefined ? undefined : bookmarkFolder;
  const showingBookmarkTrash = section === 'trash' && trashView === 'bookmarks';
  const heading = computeBoardHeading({
    section, view, category, showingDashboard, showingBookmarkTrash,
    currentProjectName: currentProject?.name, currentBookmarkFolder, hasWords: words.length > 0, messages: t, shared,
  });

  const visibleItemIdSet = useMemo(() => new Set(items.map(item => item.id)), [items]);
  const selectedIds = useMemo(() => [...selected].filter(id => visibleItemIdSet.has(id)), [selected, visibleItemIdSet]);
  const selectedBookmarkTrashIds = useMemo(
    () => filteredTrashedBookmarks.filter(entry => selected.has(entry.id)).map(entry => entry.id),
    [filteredTrashedBookmarks, selected],
  );
  const activeSelectedIds = showingBookmarkTrash ? selectedBookmarkTrashIds : selectedIds;
  const visibleSelectionItems = showingBookmarkTrash ? filteredTrashedBookmarks : items;
  const noteItem = noteId ? allItems.find(item => item.id === noteId) : undefined;
  const allVisibleSelected = visibleSelectionItems.length > 0 && visibleSelectionItems.length === activeSelectedIds.length;
  const categoryKey = typeof category === 'object' && category !== null ? `project:${category.projectId}` : String(category);
  const batchKey = `${view}|${section}|${categoryKey}|${deferredQuery}|${readFilter ?? ''}|${sort}`;

  const noteTargetIdsKey = useMemo(() => {
    const ids = !showingBookmarkTrash && view === 'boards' && section !== 'trash' ? items.map(item => item.id) : [];
    if (noteId && !ids.includes(noteId)) ids.push(noteId);
    return ids.length ? ids.sort().join('\0') : '';
  }, [items, noteId, section, showingBookmarkTrash, view]);

  useEffect(() => {
    if (!noteTargetIdsKey) {
      setNotes(previous => (previous.size === 0 ? previous : new Map()));
      return;
    }
    const targetIds = noteTargetIdsKey.split('\0');
    const subscription = liveQuery(async () => {
      const rows = await db.notes.where('itemId').anyOf(targetIds).toArray();
      return rows.filter(note => note.deletedAt === null);
    }).subscribe({
      next: rows => setNotes(previous => reconcileNotesMap(previous, rows)),
      error: () => setLoadFailed(true),
    });
    return () => subscription.unsubscribe();
  }, [noteTargetIdsKey, retry]);

  function finishSelection() { setSelecting(false); setSelected(new Set()); }

  function resetSectionContext() {
    bookmarkDrag?.end();
    bookmarkDrag?.cancelFolderMove();
    setCategory('dashboard');
    setReadFilter(undefined);
    finishSelection();
    setStatusOpen(undefined);
  }

  function changeView(next: BoardView) {
    projectDrag.end();
    resetSectionContext();
    setView(next);
    setSection('active');
    setBookmarkFolder(undefined);
    setBookmarkCount(undefined);
    setMenu(undefined);
  }

  function changeSection(next: BoardSection) {
    resetSectionContext();
    if (next === 'trash') setTrashView(view);
    if (next !== 'trash') setView('boards');
    setSection(next);
  }

  function clearFilters() {
    setQuery('');
    setReadFilter(undefined);
    if (!showingDashboard) setCategory('all');
    setBookmarkFolder(undefined);
  }

  function selectProject(next: BoardCategory) { changeSection('active'); setCategory(next); }

  function keys(event: React.KeyboardEvent) {
    if (event.key !== 'Escape') return;
    if (statusOpen) setStatusOpen(undefined);
    else if (menu) setMenu(undefined);
    else if (selecting) finishSelection();
  }

  async function run(work: () => Promise<unknown>, success?: string) {
    if (busy) return false;
    setBusy(true);
    setFeedback(undefined);
    try {
      await work();
      if (success) setFeedback({ text: success });
      return true;
    } catch {
      setFeedback({ text: t.updateFailed, error: true });
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function changeDashboardMembership(ids: string[], included: boolean) {
    const succeeded = await run(() => setSavedPagesDashboard(ids, included), included ? t.dashboardAdded : t.dashboardRemoved);
    if (succeeded && selecting) finishSelection();
  }

  function toggleSelected(id: string) {
    setSelected(previous => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function restore(ids: string[]) {
    if (!await run(async () => { for (const id of ids) await restoreSavedPage(id); }, t.restored)) return;
    if (section === 'trash') finishSelection();
    else setSelected(new Set());
  }

  async function archive(ids: string[]) {
    if (!await run(() => archiveSavedPages(ids))) return;
    finishSelection();
    setFeedback({ text: t.archived(ids.length), unarchiveIds: ids });
  }

  async function restoreArchived(ids: string[]) {
    if (await run(() => archiveSavedPages(ids, false), t.restored) && section === 'archive') finishSelection();
  }

  async function restoreBookmarks(ids: string[]) {
    const ok = await run(async () => { for (const id of ids) await restoreTrashedBookmark(id, bookmarkBarId); }, t.bookmarkRestored);
    if (ok && showingBookmarkTrash) finishSelection();
  }

  async function addBookmarkToBoard(bookmark: BrowserBookmarkItem) {
    if (busy) return;
    const key = canonicalKey(bookmark.url);
    if (!key) { setFeedback({ text: t.updateFailed, error: true }); return; }
    if (savedByUrl.has(key)) { setFeedback({ text: t.bookmarkAlreadyInBoard }); return; }
    const trashed = trashedByUrl.get(key);
    if (trashed) { setRestoreTarget({ item: trashed, source: 'trash' }); return; }
    const archived = archivedByUrl.get(key);
    if (archived) { setRestoreTarget({ item: archived, source: 'archive' }); return; }
    let alreadyInBoard = false;
    const succeeded = await run(async () => { alreadyInBoard = (await saveBookmarkToBoard(bookmark)).alreadyInBoard; });
    if (succeeded) setFeedback({ text: alreadyInBoard ? t.bookmarkAlreadyInBoard : t.bookmarkAddedToBoard });
  }

  const directory = useBoardDirectoryMenu({
    projectId, bookmarkFolder, searchRef: search, messages: t,
    onClearMenus: () => { setMenu(undefined); setStatusOpen(undefined); },
    onSelectProject: selectProject, onClearBookmarkFolder: () => setBookmarkFolder(undefined), onFeedback: setFeedback,
  });
  const handleCloseStatus = useCallback(() => setStatusOpen(undefined), []);
  const handleResetSortOnVisible = useCallback(() => {
    setBoardSort('custom');
    setBookmarkSort('custom');
    setMenu(current => current === 'sort' ? undefined : current);
  }, []);

  return (
    <div className="board-shell" onKeyDown={keys}
      onPointerDownCapture={event => { if (event.button === 0) ghost.recordPointer(event.clientX, event.clientY); }}>
      <BoardSidebar
        inert={Boolean(noteItem)} aiConfigured={aiConfigured} view={view} section={section} category={category}
        showingDashboard={showingDashboard} projectId={projectId} projects={projects} activeItemCount={activeItems.length}
        activeCounts={activeCounts} dragProject={drag.project} projectDragOrder={projectDrag.order}
        projectDragSource={projectDrag.source} bookmarkRoots={bookmarkRoots} selectedBookmarkFolder={selectedBookmarkFolder}
        bookmarkBarId={bookmarkBarId} words={words} locale={locale} messages={t} shared={shared}
        onReturnToSidePanel={sidePanel.returnToSidePanelView} onChangeView={changeView} onChangeSection={changeSection}
        onSelectProject={selectProject} onStartProjectDrag={projectDrag.start}
        onSelectBookmarkFolder={id => {
          setView('bookmarks'); setSection('active'); setBookmarkFolder(id);
          finishSelection(); setStatusOpen(undefined); setMenu(undefined);
        }}
        onShowDirectoryMenu={directory.showMenu} onStartCreate={() => setCreating(true)}
      />

      <main className="board-main" inert={Boolean(noteItem)}>
        <BoardTopbar
          searchRef={search} query={query} view={view} section={section} readFilter={readFilter}
          scopedCount={scopedItems.length} mac={mac} messages={t} shared={shared}
          onQueryChange={value => { setQuery(value); if (view === 'bookmarks') setBookmarkFolder(undefined); }}
          onClearSearch={() => { setQuery(''); if (view === 'bookmarks') setBookmarkFolder(undefined); search.current?.focus(); }}
          onReadFilterChange={setReadFilter}
        />

        <section className="board-workspace" aria-labelledby="board-view-title">
          <BoardContextBar
            heading={heading} view={view} section={section} showingDashboard={showingDashboard}
            showingBookmarkTrash={showingBookmarkTrash} itemCount={items.length} bookmarkCount={bookmarkCount}
            trashedItemCount={trashedItems.length} trashedBookmarkCount={trashedBookmarks.length}
            filteredTrashedBookmarkCount={filteredTrashedBookmarks.length} trashRetentionDays={trashRetentionDays}
            selecting={selecting} busy={busy} selectedIds={selectedIds} activeSelectedIds={activeSelectedIds}
            visibleSelectionItems={visibleSelectionItems} allVisibleSelected={allVisibleSelected}
            projects={projects} menu={menu} activeBoardSort={sort === 'domain' ? 'name' : sort} bookmarkSort={bookmarkSort}
            messages={t} shared={shared} onMenuChange={setMenu}
            onToggleSelectAll={() => setSelected(new Set(allVisibleSelected ? [] : visibleSelectionItems.map(item => item.id)))}
            onToggleSelecting={() => { setSelecting(!selecting); setSelected(new Set()); setMenu(undefined); }}
            onChangeDashboardMembership={(ids, included) => void changeDashboardMembership(ids, included)}
            onMoveSelected={targetProjectId => {
              void run(() => moveSavedPages(selectedIds, targetProjectId), t.updated).then(ok => { if (ok) finishSelection(); });
            }}
            onArchiveSelected={() => void archive(selectedIds)}
            onRestoreSelected={() => void (section === 'archive' ? restoreArchived(selectedIds) : showingBookmarkTrash ? restoreBookmarks(selectedBookmarkTrashIds) : restore(selectedIds))}
            onConfirm={setConfirmation}
            onChangeTrashView={next => { if (next !== trashView) { setTrashView(next); finishSelection(); } }}
            onBoardSortChange={setBoardSort} onBookmarkSortChange={setBookmarkSort}
            onResetSortOnVisible={handleResetSortOnVisible}
          />

          {loadFailed && <div className="board-empty liquid-glass-card"><PopupIcon name="help" /><strong>{t.loadFailed}</strong>
            <button type="button" className="board-secondary-button" onClick={() => { setLoadFailed(false); setRetry(value => value + 1); }}>{t.retry}</button></div>}
          {!ready && !loadFailed && <div className="board-empty liquid-glass-card" role="status"><span className="board-loader" />{t.loading}</div>}

          {ready && section !== 'trash' && view === 'bookmarks' && <BrowserBookmarks locale={locale} messages={shared} saved={savedByUrl} words={words} sort={sort}
            bookmarkSort={bookmarkSort} currentKey={null} folderId={words.length ? selectedBookmarkFolder : (selectedBookmarkFolder ?? bookmarkBarId)} onRootsChange={updateBookmarkRoots}
            board={{ onSelectFolder: setBookmarkFolder, onFolderMoved: () => setFeedback({ text: t.bookmarkFolderMoved }) }}
            onAddBookmarkToBoard={bookmark => void addBookmarkToBoard(bookmark)} onEditBookmark={setEditingBookmark}
            onDeleteBookmark={bookmark => setConfirmation({ kind: 'trash-bookmark', bookmark, title: bookmark.title })}
            onVisibleCountChange={setBookmarkCount} onOpen={sidePanel.openUrl} onClear={clearFilters}
            onCurrentBookmarkChange={ignoreCurrentBookmark} onError={() => setFeedback({ text: t.updateFailed, error: true })} />}

          {showingBookmarkTrash && <BoardBookmarkTrashList
            ready={ready} loadFailed={loadFailed} entries={filteredTrashedBookmarks} hasQuery={words.length > 0}
            locale={locale} messages={t} shared={shared} selecting={selecting} selected={selected} busy={busy}
            onClearFilters={clearFilters} onToggleSelect={toggleSelected} onOpenUrl={sidePanel.openUrl}
            onRestoreBookmark={id => void restoreBookmarks([id])}
            onConfirmPermanentDelete={entry => setConfirmation({ kind: 'permanent-bookmark', ids: [entry.id], title: entry.title })}
          />}

          {!showingBookmarkTrash && (section === 'trash' || view === 'boards') && <BoardGrid
            ready={ready} loadFailed={loadFailed} items={items} notes={notes} projectNames={names} locale={locale}
            messages={t} section={section} category={category} showingDashboard={showingDashboard} hasFilters={hasFilters}
            trashRetentionDays={trashRetentionDays} selecting={selecting} selected={selected} statusOpen={statusOpen}
            busy={busy} batchKey={batchKey} gridRef={drag.grid} dragPreview={drag.preview}
            onCloseStatus={handleCloseStatus} onClearFilters={clearFilters}
            onSelectAllProjects={() => { clearFilters(); selectProject('all'); }}
            actions={{
              open: sidePanel.openItem, openNote: sidePanel.openNote, toggleSelect: toggleSelected, edit: setEditingItem,
              toggleStatus: item => setStatusOpen(current => (current === item.id ? undefined : item.id)),
              readState: (state, item) => { setStatusOpen(undefined); void run(() => setSavedPageReadState(item.id, state)); },
              dragPointerDown: (event, item) => {
                ghost.recordPointer(event.clientX, event.clientY);
                const draggedIds = selecting && selected.has(item.id) && selectedIds.length > 0 ? selectedIds : [item.id];
                drag.start(event, item, { ids: draggedIds, canReorder: sort === 'custom' });
              },
              archive: item => { void archive([item.id]); },
              removeFromDashboard: item => { void changeDashboardMembership([item.id], false); },
              deleteItem: item => setConfirmation({ kind: 'trash', ids: [item.id], title: item.title }),
              restore: item => { if (section === 'trash') void restore([item.id]); else void restoreArchived([item.id]); },
              permanentDelete: item => setConfirmation({ kind: 'permanent', ids: [item.id], title: item.title }),
            }}
          />}
        </section>
      </main>

      <BoardDialogs
        view={view} locale={locale} messages={t} busy={busy} projects={projects} bookmarkBarId={bookmarkBarId}
        bookmarkRoots={bookmarkRoots} feedback={feedback} directory={directory} creating={creating}
        editingItem={editingItem} editingBookmark={editingBookmark} confirmation={confirmation}
        restoreTarget={restoreTarget} noteItem={noteItem} note={noteItem ? notes.get(noteItem.id) : undefined} run={run}
        onSetFeedback={setFeedback} onRestoreItems={restore} onRestoreArchived={restoreArchived}
        onRestoreBookmarks={restoreBookmarks} onCloseCreate={() => setCreating(false)}
        onSelectBookmarkFolder={setBookmarkFolder} onSelectProject={selectProject}
        onCloseEditItem={() => setEditingItem(undefined)} onCloseEditBookmark={() => setEditingBookmark(undefined)}
        onCloseConfirmation={() => setConfirmation(undefined)}
        onAfterTrashItems={() => { if (selecting) finishSelection(); else setSelected(new Set()); }}
        onAfterPurge={() => { setNoteId(undefined); finishSelection(); }}
        onCloseRestoreTarget={() => setRestoreTarget(undefined)} onCloseNote={sidePanel.closeNote} onOpenUrl={sidePanel.openUrl}
      />

      <BoardDragGhost
        controller={ghost} draggedItem={drag.draggedItem} dragCount={drag.preview?.ids.length ?? 1}
        draggedBookmark={bookmarkDrag?.dragged} draggedProject={draggedProject}
        projectPointer={projectDrag.pointer} bookmarkPointer={bookmarkDrag?.pointer} messages={t}
      />
    </div>
  );
}
