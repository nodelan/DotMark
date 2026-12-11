import { liveQuery } from 'dexie';
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type MouseEvent } from 'react';
import {
  bookmarkTrashStorageKey, listTrashedBookmarks, parseBookmarkTrash, removeTrashedBookmark, restoreTrashedBookmark,
  trashBrowserBookmark, trashBrowserBookmarkFolder, type TrashedBookmark,
} from '../core/bookmark-trash';
import { db } from '../core/db/database';
import {
  archiveSavedPages, createProject, moveProjectOrder, moveSavedPages,
  moveSavedPagesOrder, permanentlyDeleteSavedPage, renameProject, resolveItemNoteConflict, restoreSavedPage,
  saveItemNote, savePage, setSavedPageReadState, setSavedPagesDashboard, sortSavedPages, trashProject, trashSavedPage, updateSavedPage, webUrl,
} from '../core/db/library';
import type { Item, ReadState, Sort } from '../core/db/types';
import { canonicalKey, youtubeThumbnailUrls } from '../core/lateron/url';
import {
  clearPendingNotePanel, lastSidePanelTabsStorageKey, parseLastSidePanelTabs, readLastSidePanelTabs,
  setPendingNotePanel,
} from '../core/note-split';
import { BoardCard, ReadStateDot, type BoardSection } from './board-card';
import { BoardDirectoryDialog, BoardDirectoryMenu, type DirectoryAction, type DirectoryAnchor, type DirectoryTarget } from './board-directory-menu';
import { boardDragOrder, DASHBOARD_DROP, elementsAtPoint, useBoardCardDrag, useProjectOrderDrag } from './board-drag';
import { boardMessages, type BoardMessages } from './board-messages';
import { BoardNoteDrawer } from './board-note';
import {
  BoardBookmarkSidebar, bookmarkBarNode, bookmarkFolderLabel, BrowserBookmarks, browserFavicon,
  editableBookmarkFolderOptions, useBoardBookmarkDrag, type BookmarkSort, type BrowserBookmarkItem,
} from './browser-bookmarks';
import {
  loadLibraryBase, matchesBoardCategory, toBookmarkTrashInput, updateBrowserBookmark, useSettingsDocumentSync, type BoardCategory,
} from './library-hooks';
import { browserLanguage, messages } from './messages';
import { PopupBookmarkEditDialog, PopupDialog, PopupEditDialog } from './popup-panels';
import { Cover, DashboardIcon, DashboardRemoveIcon, PopupIcon, SourceMark, savedDate, sourceLabel } from './popup-parts';
import { requestOriginPermission } from './site-permissions';

type Reply<T> = { ok: true; data: T } | { ok: false; error: string };
type Library = Awaited<ReturnType<typeof loadLibrary>>;
type View = 'boards' | 'bookmarks';
type ReadFilter = ReadState | undefined;
type Menu = 'sort' | 'move';
type Confirmation =
  | { kind: 'trash' | 'permanent'; ids: string[]; title: string }
  | { kind: 'trash-bookmark'; bookmark: BrowserBookmarkItem; title: string }
  | { kind: 'permanent-bookmark'; id: string; title: string };
type Feedback = { text: string; error?: boolean; restoreIds?: string[]; unarchiveIds?: string[]; restoreBookmarkId?: string };
const readStates: ReadState[] = ['unread', 'reading', 'read'];
const ignoreCurrentBookmark = () => {};

async function loadLibrary() {
  const [items, base] = await Promise.all([db.items.toArray(), loadLibraryBase()]);
  return { ...base, items };
}

function SettingsIcon() {
  return <svg className="board-settings-icon" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    <path d="M19.43 12.98c.04-.32.07-.65.07-.98s-.03-.66-.07-.98l2.11-1.65c.19-.15.24-.42.12-.64l-2-3.46c-.12-.22-.37-.31-.6-.26l-2.49 1c-.52-.4-1.08-.73-1.69-.98L14.5 2.42C14.47 2.18 14.25 2 14 2h-4c-.25 0-.46.18-.5.42L9.12 5.07c-.61.25-1.17.59-1.69.98l-2.49-1c-.23-.05-.48.04-.6.26l-2 3.46c-.12.22-.07.49.12.64l2.11 1.65c-.04.32-.07.65-.07.98s.03.66.07.98l-2.11 1.65c-.19.15-.24.42-.12.64l2 3.46c.12.22.37.31.6.26l2.49-1c.52.4 1.08.73 1.69.98l.38 2.65c.04.24.25.42.5.42h4c.25 0 .46-.18.5-.42l.38-2.65c.61-.25 1.17-.59 1.69-.98l2.49 1c.23.05.48-.04.6-.26l2-3.46c.12-.22.07-.49-.12-.64l-2.11-1.65ZM12 15.5A3.5 3.5 0 1 1 12 8a3.5 3.5 0 0 1 0 7.5Z" />
  </svg>;
}

function SidePanelIcon() {
  return <svg className="board-sidepanel-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect x="3" y="4" width="18" height="16" rx="3" />
    <line x1="15" y1="4" x2="15" y2="20" />
    <polyline points="10 9 13 12 10 15" />
  </svg>;
}

function CreateItemDialog({ mode, messages: t, onClose, onCreate }: {
  mode: View;
  messages: BoardMessages;
  onClose: () => void;
  onCreate: (name: string) => Promise<void>;
}) {
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const boards = mode === 'boards';

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || !name.trim()) return;
    setBusy(true);
    setFailed(false);
    try {
      await onCreate(name);
      onClose();
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  return <PopupDialog id="create-item-modal" title={boards ? t.newBoard : t.newFolder} closeLabel={t.close} busy={busy} onClose={onClose}>
    <form className="popup-dialog-stack" onSubmit={event => void submit(event)}>
      <div className="popup-dialog-field">
        <label htmlFor="create-item-name">{boards ? t.boardName : t.folderName}</label>
        <input id="create-item-name" className="popup-edit-input" value={name} required maxLength={boards ? 28 : 80} autoFocus
          placeholder={boards ? t.boardNamePlaceholder : t.folderNamePlaceholder} disabled={busy}
          onChange={event => setName(event.currentTarget.value)} />
        <p className="board-create-hint">{boards ? t.boardCreateHint : t.folderCreateHint}</p>
      </div>
      {failed && <p className="popup-panel-error" role="alert">{t.createFailed}</p>}
      <div className="popup-panel-actions">
        <button type="button" className="popup-panel-button popup-panel-secondary" disabled={busy} onClick={onClose}>{t.cancel}</button>
        <button type="submit" className="popup-panel-button popup-panel-primary" disabled={busy || !name.trim()}>
          {busy ? t.saving : boards ? t.createBoard : t.createFolder}
        </button>
      </div>
    </form>
  </PopupDialog>;
}

export function Board() {
  const [library, setLibrary] = useState<Library>();
  const [loadFailed, setLoadFailed] = useState(false);
  const settings = useSettingsDocumentSync({
    titleFor: value => `DotMark · ${boardMessages[value.language].boardTitle}`,
    onError: () => setLoadFailed(true),
  });
  const [retry, setRetry] = useState(0);
  const [view, setView] = useState<View>('boards');
  const [section, setSection] = useState<BoardSection>('active');
  const [trashView, setTrashView] = useState<View>('boards');
  const [category, setCategory] = useState<BoardCategory>('dashboard');
  const [readFilter, setReadFilter] = useState<ReadFilter>();
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [selecting, setSelecting] = useState(false);
  const [statusOpen, setStatusOpen] = useState<string>();
  const [menu, setMenu] = useState<Menu>();
  const [directoryMenu, setDirectoryMenu] = useState<DirectoryAnchor>();
  const [directoryEdit, setDirectoryEdit] = useState<{ anchor: DirectoryAnchor; action: DirectoryAction }>();
  const [creating, setCreating] = useState(false);
  const [noteId, setNoteId] = useState<string>();
  const [confirmation, setConfirmation] = useState<Confirmation>();
  const [feedback, setFeedback] = useState<Feedback>();
  const [busy, setBusy] = useState(false);
  const [bookmarkRoots, setBookmarkRoots] = useState<chrome.bookmarks.BookmarkTreeNode[]>();
  const [bookmarkFolder, setBookmarkFolder] = useState<string>();
  const [bookmarkCount, setBookmarkCount] = useState<number>();
  const [boardSort, setBoardSort] = useState<Sort>('custom');
  const [bookmarkSort, setBookmarkSort] = useState<BookmarkSort>('custom');
  const [trashedBookmarks, setTrashedBookmarks] = useState<TrashedBookmark[]>([]);
  const [editingItem, setEditingItem] = useState<Item>();
  const [editingBookmark, setEditingBookmark] = useState<BrowserBookmarkItem>();
  const [ghostCompact, setGhostCompact] = useState(false);
  const [ghostVisible, setGhostVisible] = useState(false);
  const search = useRef<HTMLInputElement>(null);
  const noteTrigger = useRef<HTMLElement | null>(null);
  const boardWindowId = useRef<number | undefined>(undefined);
  const boardTabId = useRef<number | undefined>(undefined);
  const returnTargetTabId = useRef<number | undefined>(undefined);
  const dragGhostRef = useRef<HTMLDivElement>(null);
  const dragPointerRef = useRef<{ x: number; y: number }>({ x: -9999, y: -9999 });
  const locale = settings?.language ?? browserLanguage();
  const t = boardMessages[locale];
  const shared = messages[locale];
  const sort = boardSort;
  const mac = /Mac/i.test(navigator.platform);
  const bookmarkDrag = useBoardBookmarkDrag();
  const draggedBookmark = bookmarkDrag?.dragged;
  const projectDrag = useProjectOrderDrag((source, target, direction) => {
    void run(() => moveProjectOrder(source, target, direction));
  });
  const drag = useBoardCardDrag({
    onReorder: (ids, target, direction) => run(() => moveSavedPagesOrder(ids, target, direction)),
    onMove: (ids, project) => {
      if (project === DASHBOARD_DROP) {
        void changeDashboardMembership(ids, true);
        return;
      }
      void run(() => moveSavedPages(ids, project), t.updated).then(ok => {
        if (ok && selecting) {
          setSelected(new Set());
          setSelecting(false);
        }
      });
    },
    onDragMove: frame => {
      dragPointerRef.current = { x: frame.x, y: frame.y };
      if (dragGhostRef.current) {
        dragGhostRef.current.style.transform = `translate3d(${frame.x}px, ${frame.y}px, 0)`;
      }
      setGhostVisible(true);
      setGhostCompact(current => current === frame.inSidebar ? current : frame.inSidebar);
    },
  });
  const activeGhost = drag.draggedItem
    ? {
      kind: 'card' as const,
      title: drag.draggedItem.title,
      url: drag.draggedItem.url,
      coverUrl: drag.draggedItem.coverUrl,
      coverEdited: drag.draggedItem.coverEdited,
      faviconUrl: drag.draggedItem.faviconUrl,
      count: drag.preview?.ids.length ?? 1,
    }
    : draggedBookmark
    ? {
      kind: 'bookmark' as const,
      title: draggedBookmark.title,
      url: 'url' in draggedBookmark ? draggedBookmark.url : undefined,
      faviconUrl: 'url' in draggedBookmark ? browserFavicon(draggedBookmark.url) : undefined,
      count: 1,
    }
    : undefined;

  useEffect(() => {
    if (!activeGhost) {
      setGhostCompact(false);
      setGhostVisible(false);
      return;
    }
    const { x, y } = dragPointerRef.current;
    if (dragGhostRef.current && x > -9000) {
      dragGhostRef.current.style.transform = `translate3d(${x}px, ${y}px, 0)`;
      setGhostVisible(true);
    }
    const onPointerMove = (event: PointerEvent) => {
      dragPointerRef.current = { x: event.clientX, y: event.clientY };
      if (dragGhostRef.current) {
        dragGhostRef.current.style.transform = `translate3d(${event.clientX}px, ${event.clientY}px, 0)`;
      }
      setGhostVisible(true);
      const inSidebar = elementsAtPoint(event.clientX, event.clientY).some(node => Boolean(node.closest('.board-sidebar')));
      setGhostCompact(current => current === inSidebar ? current : inSidebar);
    };
    window.addEventListener('pointermove', onPointerMove);
    return () => { window.removeEventListener('pointermove', onPointerMove); };
  }, [activeGhost]);

  useEffect(() => {
    let active = true;
    const boardUrlPrefix = chrome.runtime?.getURL?.('board.html') ?? '';

    async function refreshReturnTarget(preferredMap?: Record<string, number>) {
      const windowId = boardWindowId.current;
      if (windowId === undefined) return;
      const map = preferredMap ?? await readLastSidePanelTabs();
      const stored = map[String(windowId)];
      const tabs = await chrome.tabs?.query?.({ windowId }).catch(() => []) ?? [];
      if (!active) return;
      const regularTabs = tabs.filter(tab => tab.id !== undefined && tab.id !== boardTabId.current
        && tab.url?.split(/[?#]/, 1)[0] !== boardUrlPrefix);
      const storedMatch = stored !== undefined ? regularTabs.find(tab => tab.id === stored) : undefined;
      if (storedMatch?.id !== undefined) {
        returnTargetTabId.current = storedMatch.id;
        return;
      }
      const fallback = [...regularTabs].sort((first, second) => (second.lastAccessed ?? 0) - (first.lastAccessed ?? 0))[0];
      returnTargetTabId.current = fallback?.id;
    }

    void chrome.tabs?.getCurrent?.().then(tab => {
      if (!active || !tab) return;
      boardTabId.current = tab.id;
      if (tab.windowId !== undefined && tab.windowId >= 0) boardWindowId.current = tab.windowId;
      void refreshReturnTarget();
    }).catch(() => {});
    void chrome.windows?.getCurrent?.().then(win => {
      if (!active || win?.id === undefined || win.id < 0) return;
      if (boardWindowId.current === undefined) boardWindowId.current = win.id;
      void refreshReturnTarget();
    }).catch(() => {});
    const onAttached = (tabId: number, { newWindowId }: { newWindowId: number }) => {
      if (boardTabId.current !== undefined && tabId === boardTabId.current && newWindowId >= 0) {
        boardWindowId.current = newWindowId;
        void refreshReturnTarget();
      }
    };
    const onTabsChanged = () => { void refreshReturnTarget(); };
    const onStorageChanged: Parameters<typeof chrome.storage.onChanged.addListener>[0] = (changes, area) => {
      if (area === 'session' && lastSidePanelTabsStorageKey in changes) {
        void refreshReturnTarget(parseLastSidePanelTabs(changes[lastSidePanelTabsStorageKey]?.newValue));
      }
    };
    chrome.tabs?.onAttached?.addListener(onAttached);
    chrome.tabs?.onRemoved?.addListener(onTabsChanged);
    chrome.tabs?.onCreated?.addListener(onTabsChanged);
    chrome.tabs?.onActivated?.addListener(onTabsChanged);
    chrome.storage?.onChanged?.addListener(onStorageChanged);
    return () => {
      active = false;
      chrome.tabs?.onAttached?.removeListener(onAttached);
      chrome.tabs?.onRemoved?.removeListener(onTabsChanged);
      chrome.tabs?.onCreated?.removeListener(onTabsChanged);
      chrome.tabs?.onActivated?.removeListener(onTabsChanged);
      chrome.storage?.onChanged?.removeListener(onStorageChanged);
    };
  }, []);

  const trashRetentionDays = settings?.trashCleanDays ?? 30;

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

  useEffect(() => {
    const subscription = liveQuery(loadLibrary).subscribe({
      next: value => { setLibrary(value); setLoadFailed(false); },
      error: () => setLoadFailed(true),
    });
    return () => subscription.unsubscribe();
  }, [retry]);

  useEffect(() => {
    function focusSearch(event: globalThis.KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || !(event.metaKey || event.ctrlKey)
        || event.altKey || event.shiftKey || event.key.toLowerCase() !== 'k'
        || document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]')) return;
      event.preventDefault();
      search.current?.focus();
    }
    document.addEventListener('keydown', focusSearch);
    return () => document.removeEventListener('keydown', focusSearch);
  }, []);

  useEffect(() => {
    let wasHidden = document.visibilityState === 'hidden';
    function handleVisibilityChange() {
      if (document.visibilityState === 'hidden') {
        wasHidden = true;
        return;
      }
      if (wasHidden) {
        wasHidden = false;
        setBoardSort('custom');
        setBookmarkSort('custom');
        setMenu(current => current === 'sort' ? undefined : current);
      }
    }
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => document.removeEventListener('visibilitychange', handleVisibilityChange);
  }, []);

  useEffect(() => {
    if (!feedback) return;
    const timer = window.setTimeout(() => setFeedback(undefined), 5200);
    return () => window.clearTimeout(timer);
  }, [feedback]);

  useEffect(() => {
    if (!statusOpen) return;
    function close(event: PointerEvent) {
      if (event.target instanceof Element && !event.target.closest('[data-status-root]')) setStatusOpen(undefined);
    }
    window.addEventListener('pointerdown', close);
    return () => window.removeEventListener('pointerdown', close);
  }, [statusOpen]);

  useEffect(() => {
    if (!menu) return;
    function close(event: PointerEvent) {
      if (event.target instanceof Element && !event.target.closest('[data-board-menu]')) setMenu(undefined);
    }
    window.addEventListener('pointerdown', close);
    return () => window.removeEventListener('pointerdown', close);
  }, [menu]);

  const projects = useMemo(() => library?.projects ?? [], [library?.projects]);
  const allItems = useMemo(() => library?.items ?? [], [library?.items]);
  const activeItems = useMemo(() => allItems.filter(item => item.deletedAt === null && item.archivedAt === null), [allItems]);
  const dashboardCount = activeItems.filter(item => item.inDashboard).length;
  const archivedItems = useMemo(() => allItems.filter(item => item.deletedAt === null && item.archivedAt !== null), [allItems]);
  const trashedItems = useMemo(() => {
    const cutoff = Date.now() - trashRetentionDays * 24 * 60 * 60 * 1000;
    return allItems.filter(item => item.deletedAt !== null && item.deletedAt >= cutoff);
  }, [allItems, trashRetentionDays]);
  const sectionItems = section === 'archive' ? archivedItems : section === 'trash' ? trashedItems : activeItems;
  const names = useMemo(() => new Map(projects.map(project => [project.id, project.name])), [projects]);
  const words = useMemo(() => query.trim().toLocaleLowerCase(locale).split(/\s+/).filter(Boolean), [query, locale]);
  const bookmarkBar = bookmarkBarNode(bookmarkRoots ?? []);
  const bookmarkBarId = bookmarkBar?.id;
  const updateBookmarkRoots = useCallback((roots: chrome.bookmarks.BookmarkTreeNode[] | undefined) => setBookmarkRoots(roots), []);

  const scopedItems = useMemo(() => sectionItems.filter(item => {
    if (section === 'active' && !matchesBoardCategory(item, category)) return false;
    if (!words.length) return true;
    const haystack = [item.title, item.summary, item.url, item.siteName, names.get(item.projectId ?? '')]
      .join(' ').toLocaleLowerCase(locale);
    return words.every(word => haystack.includes(word));
  }), [sectionItems, section, category, words, names, locale]);
  const items = useMemo(() => sortSavedPages(scopedItems.filter(item => section !== 'active' || !readFilter || item.readState === readFilter), sort, locale),
    [scopedItems, section, readFilter, sort, locale]);
  const filteredTrashedBookmarks = useMemo(() => {
    if (!words.length) return trashedBookmarks;
    return trashedBookmarks.filter(entry => {
      const haystack = `${entry.title} ${entry.domain} ${entry.url} ${entry.parentTitle}`.toLocaleLowerCase(locale);
      return words.every(word => haystack.includes(word));
    });
  }, [trashedBookmarks, words, locale]);
  const savedByUrl = useMemo(() => new Map(activeItems.map(item => [item.canonicalKey, item])), [activeItems]);
  const projectId = typeof category === 'object' ? category?.projectId : undefined;
  const currentProject = projects.find(project => project.id === projectId);
  const showingDashboard = section === 'active' && view === 'boards' && category === 'dashboard';
  const hasFilters = words.length > 0 || readFilter !== undefined;
  const currentBookmarkFolder = bookmarkFolderLabel(bookmarkRoots ?? [], bookmarkFolder);
  const selectedBookmarkFolder = currentBookmarkFolder === undefined ? undefined : bookmarkFolder;
  const showingBookmarkTrash = section === 'trash' && trashView === 'bookmarks';
  const heading = section === 'trash'
    ? showingBookmarkTrash ? `${t.trash} · ${shared.bookmarks}` : t.trash
    : view === 'bookmarks'
      ? currentBookmarkFolder ? `${shared.bookmarks} · ${currentBookmarkFolder}` : words.length ? shared.bookmarks : t.bookmarkBar
    : section === 'archive' ? t.archive
    : showingDashboard ? t.dashboard
    : category === null ? t.inbox : currentProject?.name ?? t.allProjects;
  const selectedIds = [...selected].filter(id => items.some(item => item.id === id));
  const noteItem = noteId ? allItems.find(item => item.id === noteId) : undefined;
  const allVisibleSelected = Boolean(items.length && items.every(item => selected.has(item.id)));
  const dragSource = drag.preview ? items.findIndex(item => item.id === drag.preview?.id) : -1;

  function changeView(next: View) {
    projectDrag.end();
    bookmarkDrag?.end();
    bookmarkDrag?.cancelFolderMove();
    setView(next);
    setSection('active');
    setCategory('dashboard');
    setBookmarkFolder(undefined);
    setBookmarkCount(undefined);
    setReadFilter(undefined);
    setSelected(new Set());
    setSelecting(false);
    setStatusOpen(undefined);
    setMenu(undefined);
  }

  function changeSection(next: BoardSection) {
    bookmarkDrag?.end();
    bookmarkDrag?.cancelFolderMove();
    if (next === 'trash') setTrashView(view);
    if (next !== 'trash') setView('boards');
    setSection(next);
    setCategory('dashboard');
    setReadFilter(undefined);
    setSelected(new Set());
    setSelecting(false);
    setStatusOpen(undefined);
  }

  function clearFilters() {
    setQuery('');
    setReadFilter(undefined);
    if (!showingDashboard) setCategory('all');
    setBookmarkFolder(undefined);
  }

  function keys(event: React.KeyboardEvent) {
    if (event.key !== 'Escape') return;
    if (statusOpen) setStatusOpen(undefined);
    else if (menu) setMenu(undefined);
    else if (selecting) { setSelecting(false); setSelected(new Set()); }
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
    if (succeeded && selecting) {
      setSelected(new Set());
      setSelecting(false);
    }
  }

  function open(item: Item) {
    setFeedback(undefined);
    void (chrome.runtime.sendMessage({ type: 'DOTMARK_OPEN_ITEM', itemId: item.id }) as Promise<Reply<unknown>>)
      .then(reply => { if (!reply?.ok) throw new Error(reply?.error); })
      .catch(() => setFeedback({ text: t.openFailed, error: true }));
  }

  function openUrl(url: string) {
    void chrome.tabs.create({ url }).catch(() => setFeedback({ text: t.openFailed, error: true }));
  }

  function returnToSidePanelView() {
    setFeedback(undefined);
    const windowId = boardWindowId.current;
    const currentBoardTabId = boardTabId.current;
    const targetTabId = returnTargetTabId.current;
    if (typeof chrome.sidePanel?.open === 'function' && windowId !== undefined) {
      if (targetTabId !== undefined && targetTabId !== currentBoardTabId) {
        void chrome.sidePanel.setOptions?.({ tabId: targetTabId, enabled: true, path: 'sidepanel.html' }).catch(() => {});
        void chrome.sidePanel.open({ tabId: targetTabId }).catch(() => {
          if (currentBoardTabId !== undefined) {
            void chrome.sidePanel.setOptions?.({ tabId: currentBoardTabId, enabled: true, path: 'sidepanel.html' }).catch(() => {});
          }
          return chrome.sidePanel.open({ windowId });
        }).catch(() => {});
      } else {
        if (currentBoardTabId !== undefined) {
          void chrome.sidePanel.setOptions?.({ tabId: currentBoardTabId, enabled: true, path: 'sidepanel.html' }).catch(() => {});
        }
        void chrome.sidePanel.open({ windowId }).catch(() => {});
      }
    }
    void (chrome.runtime.sendMessage({
      type: 'DOTMARK_RETURN_TO_SIDEPANEL',
      windowId,
      boardTabId: currentBoardTabId,
      targetTabId,
    }) as Promise<Reply<unknown>>)
      .then(reply => { if (!reply?.ok) throw new Error(reply?.error); })
      .catch(() => setFeedback({ text: t.openFailed, error: true }));
  }

  function openNote(item: Item) {
    noteTrigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setFeedback(undefined);
    const windowId = boardWindowId.current;
    const currentBoardTabId = boardTabId.current;
    if (typeof chrome.sidePanel?.open === 'function' && windowId !== undefined && item.url && item.deletedAt === null) {
      void setPendingNotePanel({
        itemId: item.id,
        url: item.url,
        canonicalKey: item.canonicalKey,
        windowId,
        at: Date.now(),
      });
      if (currentBoardTabId !== undefined) {
        void chrome.sidePanel.setOptions?.({
          tabId: currentBoardTabId,
          enabled: true,
          path: 'sidepanel.html',
        }).catch(() => {});
      }
      let openTab: Promise<Reply<{ tabId?: number; windowId?: number }>>;
      try {
        openTab = chrome.runtime.sendMessage({
          type: 'DOTMARK_OPEN_NOTE',
          itemId: item.id,
          windowId,
          boardTabId: currentBoardTabId,
        }) as Promise<Reply<{ tabId?: number; windowId?: number }>>;
      } catch (error) {
        openTab = Promise.reject(error);
      }
      let openPanel: Promise<void>;
      try {
        openPanel = Promise.resolve(chrome.sidePanel.open({ windowId }));
      } catch (error) {
        openPanel = Promise.reject(error);
      }
      void Promise.allSettled([openPanel, openTab]).then(([panelResult, tabResult]) => {
        const tabOk = tabResult.status === 'fulfilled' && Boolean(tabResult.value?.ok);
        if (panelResult.status === 'rejected') {
          void clearPendingNotePanel(item.id);
          setNoteId(item.id);
          return;
        }
        if (!tabOk) {
          void clearPendingNotePanel(item.id);
          setFeedback({ text: t.openFailed, error: true });
        }
      });
      return;
    }
    setNoteId(item.id);
  }

  function closeNote() {
    setNoteId(undefined);
    window.setTimeout(() => noteTrigger.current?.focus(), 0);
  }

  function toggleSelected(id: string) {
    setSelected(previous => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function remove(ids: string[]) {
    const succeeded = await run(async () => { for (const id of ids) await trashSavedPage(id); });
    if (!succeeded) return;
    setConfirmation(undefined);
    setSelected(new Set());
    setFeedback({ text: t.removed, restoreIds: ids });
  }

  async function restore(ids: string[]) {
    const succeeded = await run(async () => { for (const id of ids) await restoreSavedPage(id); }, t.restored);
    if (succeeded) setSelected(new Set());
  }

  async function archive(ids: string[]) {
    const succeeded = await run(() => archiveSavedPages(ids));
    if (!succeeded) return;
    setSelected(new Set());
    setSelecting(false);
    setFeedback({ text: t.archived(ids.length), unarchiveIds: ids });
  }

  async function restoreArchived(ids: string[]) {
    await run(() => archiveSavedPages(ids, false), t.restored);
  }

  async function permanentlyDelete(id: string) {
    const succeeded = await run(() => permanentlyDeleteSavedPage(id), t.updated);
    if (succeeded) { setConfirmation(undefined); setNoteId(undefined); }
  }

  async function updateBookmark(bookmark: BrowserBookmarkItem, values: { title: string; url: string; parentId?: string }) {
    await updateBrowserBookmark(bookmark, values);
    setFeedback({ text: t.bookmarkUpdated });
  }

  async function addBookmarkToBoard(bookmark: BrowserBookmarkItem) {
    if (busy) return;
    const key = canonicalKey(bookmark.url);
    if (!key) {
      setFeedback({ text: t.updateFailed, error: true });
      return;
    }
    if (savedByUrl.has(key)) {
      setFeedback({ text: t.bookmarkAlreadyInBoard });
      return;
    }
    // Request single-origin access synchronously inside the click gesture before any await.
    await requestOriginPermission(bookmark.url);
    let alreadyInBoard = false;
    const succeeded = await run(async () => {
      if (typeof chrome.runtime?.sendMessage === 'function') {
        const reply = await chrome.runtime.sendMessage({
          type: 'DOTMARK_SAVE_BOOKMARK',
          url: bookmark.url,
          title: bookmark.title || bookmark.url,
          projectId: null,
        }) as Reply<{ itemId: string; alreadyInBoard?: boolean }>;
        if (!reply?.ok) throw new Error(reply?.error || 'CAPTURE_FAILED');
        alreadyInBoard = Boolean(reply.data?.alreadyInBoard);
        return;
      }
      await savePage({
        url: bookmark.url,
        title: bookmark.title || bookmark.url,
        summary: '',
        siteName: webUrl(bookmark.url)?.hostname ?? bookmark.domain,
        coverUrl: youtubeThumbnailUrls(bookmark.url)[0] ?? '',
        faviconUrl: '',
      }, null);
    });
    if (succeeded) {
      setFeedback({ text: alreadyInBoard ? t.bookmarkAlreadyInBoard : t.bookmarkAddedToBoard });
    }
  }

  async function removeBookmark(bookmark: BrowserBookmarkItem) {
    let trashedId: string | undefined;
    const succeeded = await run(async () => {
      const trashed = await trashBrowserBookmark(toBookmarkTrashInput(bookmark));
      trashedId = trashed?.id;
    });
    if (!succeeded) return;
    setConfirmation(undefined);
    setFeedback({ text: t.bookmarkRemoved, restoreBookmarkId: trashedId });
  }

  async function restoreBookmark(id: string) {
    await run(() => restoreTrashedBookmark(id, bookmarkBarId), t.bookmarkRestored);
  }

  async function permanentlyDeleteBookmark(id: string) {
    const succeeded = await run(() => removeTrashedBookmark(id), t.updated);
    if (succeeded) setConfirmation(undefined);
  }

  function selectBookmarkFolder(id?: string) {
    setView('bookmarks');
    setSection('active');
    setBookmarkFolder(id);
    setSelected(new Set());
    setSelecting(false);
    setStatusOpen(undefined);
    setMenu(undefined);
  }

  function selectProject(next: BoardCategory) {
    changeSection('active');
    setCategory(next);
  }

  function showDirectoryMenu(event: MouseEvent<HTMLButtonElement> | KeyboardEvent<HTMLButtonElement>, target: DirectoryTarget) {
    if ('key' in event && event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
    event.preventDefault();
    event.stopPropagation();
    const trigger = event.currentTarget;
    const rect = trigger.getBoundingClientRect();
    const pointer = 'clientX' in event && (event.clientX !== 0 || event.clientY !== 0);
    setMenu(undefined);
    setStatusOpen(undefined);
    setDirectoryMenu({ target, trigger, x: pointer ? event.clientX : rect.left, y: pointer ? event.clientY : rect.bottom });
  }

  function closeDirectoryMenu(restoreFocus: boolean) {
    if (restoreFocus) directoryMenu?.trigger.focus({ preventScroll: true });
    setDirectoryMenu(undefined);
  }

  function closeDirectoryDialog(removed = false) {
    const trigger = directoryEdit?.anchor.trigger;
    setDirectoryEdit(undefined);
    window.requestAnimationFrame(() => {
      const next = !removed && trigger?.isConnected ? trigger : search.current;
      next?.focus({ preventScroll: true });
    });
  }

  async function saveDirectoryChange(name: string) {
    if (!directoryEdit) return;
    const { anchor: { target }, action } = directoryEdit;
    if (target.kind === 'project') {
      if (action === 'rename') await renameProject(target.id, name);
      else {
        await trashProject(target.id);
        if (projectId === target.id) selectProject(null);
      }
    } else {
      const [folder] = await chrome.bookmarks.get(target.id);
      if (!folder || folder.url !== undefined || !folder.parentId || folder.parentId === '0' || folder.folderType || folder.unmodifiable) {
        throw new Error('BOOKMARK_FOLDER_UNAVAILABLE');
      }
      if (action === 'rename') await chrome.bookmarks.update(target.id, { title: name });
      else {
        await trashBrowserBookmarkFolder(target.id);
        if (bookmarkFolder === target.id) setBookmarkFolder(undefined);
      }
    }
    setFeedback({ text: target.kind === 'project' ? t.updated : t.folderUpdated });
    closeDirectoryDialog(action === 'delete');
  }

  const activeBoardSort = sort === 'domain' ? 'name' : sort;

  return (
    <div className="board-shell" onKeyDown={keys}
      onPointerDownCapture={event => {
        if (event.button === 0) dragPointerRef.current = { x: event.clientX, y: event.clientY };
      }}>
      <aside className="board-sidebar liquid-glass-panel" aria-label={t.library} inert={Boolean(noteItem)}>
        <div className="board-sidebar-content">
          <div className="board-brand">
            <span className="board-brand-mark"><span className="dotmark-logo" aria-hidden="true" /></span>
            <h1>DotMark</h1>
            <button type="button" className="board-return-button" aria-label={t.returnToSidePanel}
              title={t.returnToSidePanel} onClick={returnToSidePanelView}>
              <SidePanelIcon />
            </button>
          </div>
          <div className="board-ai-hub">
            <div className="board-ai-status">
              <span>{library?.aiConfigured ? t.aiReady : t.aiNotConnected}</span>
              <a href="options.html#ai" aria-label={t.aiSettings} title={t.aiSettings}><SettingsIcon /></a>
            </div>
            <div className="board-ai-actions">
              <button type="button" disabled title={t.aiUnavailable} aria-label={`${t.organizeBoard}：${t.aiUnavailable}`}>
                <PopupIcon name="auto_awesome" />{t.organizeBoard}
              </button>
              <button type="button" disabled title={t.aiUnavailable} aria-label={`${t.organizeBookmarks}：${t.aiUnavailable}`}>
                <PopupIcon name="folder" />{t.organizeBookmarks}
              </button>
            </div>
          </div>

          <div className="board-view-switch" role="group" aria-label={shared.collectionViews}>
            <button type="button" aria-pressed={view === 'boards'} onClick={() => changeView('boards')}>{t.viewBoards}</button>
            <button type="button" aria-pressed={view === 'bookmarks'} onClick={() => changeView('bookmarks')}>{t.viewFavorites}</button>
          </div>

          <nav className="board-navigation">
            {view === 'boards' && <>
              <button type="button" className="board-nav-item" aria-current={showingDashboard ? 'page' : undefined}
                onClick={() => selectProject('dashboard')} data-project-drop="dashboard" data-dashboard-drop
                data-drop-target={drag.project === DASHBOARD_DROP || undefined}>
                <DashboardIcon /><span>{t.dashboard}</span><span className="board-nav-count">{dashboardCount}</span>
              </button>
              <button type="button" className="board-nav-item" aria-current={section === 'active' && category === null ? 'page' : undefined}
                onClick={() => selectProject(null)} data-project-drop="inbox" data-drop-target={drag.project === null || undefined}>
                <PopupIcon name="inbox" /><span>{t.inbox}</span><span className="board-nav-count">{activeItems.filter(item => item.projectId === null).length}</span>
              </button>
              <button type="button" className="board-nav-item board-all-projects" aria-current={section === 'active' && category === 'all' ? 'page' : undefined}
                onClick={() => selectProject('all')}>
                <PopupIcon name="description" /><span>{t.allProjects}</span><span className="board-nav-count">{activeItems.length}</span>
              </button>
              <div className="board-project-tree">
                {projects.map(project => {
                  const current = section === 'active' && projectId === project.id;
                  const target: DirectoryTarget = { kind: 'project', id: project.id, title: project.name };
                  return <div key={project.id} data-directory-insertion={projectDrag.insertion?.id === project.id
                    ? projectDrag.insertion.direction : undefined}>
                    <button type="button" className="board-nav-item" title={project.description || project.name}
                      aria-current={current ? 'page' : undefined} aria-haspopup="menu" aria-keyshortcuts="Shift+F10"
                      onContextMenu={event => showDirectoryMenu(event, target)} onKeyDown={event => showDirectoryMenu(event, target)}
                      onClick={() => selectProject({ projectId: project.id })} data-project-drop={project.id}
                      onPointerDown={event => projectDrag.start(event, project.id)}
                      data-project-order-id={project.id} data-directory-placeholder={projectDrag.source === project.id || undefined}
                      data-drop-target={drag.project === project.id || undefined}>
                      <PopupIcon name={project.icon || 'folder'} /><span>{project.name}</span>
                      <span className="board-nav-count">{activeItems.filter(item => item.projectId === project.id).length}</span>
                    </button>
                  </div>;
                })}
              </div>
            </>}
            {view === 'bookmarks' && <BoardBookmarkSidebar roots={bookmarkRoots} selectedFolder={selectedBookmarkFolder}
              active={section === 'active'} words={words} locale={locale}
              onSelectFolder={selectBookmarkFolder} barLabel={t.bookmarkBar}
              expandLabel={t.expandFolder} collapseLabel={t.collapseFolder}
              onFolderContextMenu={(event, folder) => showDirectoryMenu(event, { ...folder, kind: 'bookmark' })}
              onFolderMenuKeyDown={(event, folder) => showDirectoryMenu(event, { ...folder, kind: 'bookmark' })} />}
            <button type="button" className="board-new-project" disabled={view === 'bookmarks' && !bookmarkBarId} onClick={() => setCreating(true)}>
              <span className="board-plus" aria-hidden="true">+</span>{view === 'boards' ? t.newBoard : t.newFolder}
            </button>
          </nav>
        </div>

        <div className="board-sidebar-footer">
          <button type="button" className="board-nav-item" aria-current={section === 'archive' ? 'page' : undefined} onClick={() => changeSection('archive')}>
            <PopupIcon name="folder" /><span>{t.archive}</span>
          </button>
          <button type="button" className="board-nav-item" aria-current={section === 'trash' ? 'page' : undefined} onClick={() => changeSection('trash')}>
            <PopupIcon name="delete" /><span>{t.trash}</span>
          </button>
          <a href="options.html" className="board-nav-item">
            <SettingsIcon /><span>{t.settings}</span>
          </a>
        </div>
      </aside>

      <main className="board-main" inert={Boolean(noteItem)}>
        <header className="board-topbar">
          <form className="board-search liquid-glass-card" role="search" onSubmit={event => event.preventDefault()}>
            <input ref={search} type="search" value={query} placeholder={view === 'bookmarks' ? shared.bookmarksSearch : t.boardSearch}
              aria-label={view === 'bookmarks' ? shared.bookmarks : shared.searchLabel} aria-keyshortcuts={mac ? 'Meta+k' : 'Control+k'}
              onChange={event => {
                setQuery(event.currentTarget.value);
                if (view === 'bookmarks') setBookmarkFolder(undefined);
              }} />
            {query
              ? <button type="button" className="board-search-clear" aria-label={t.clearSearch} title={t.clearSearch}
                  onClick={() => {
                    setQuery('');
                    if (view === 'bookmarks') setBookmarkFolder(undefined);
                    search.current?.focus();
                  }}>
                  <PopupIcon name="close" />
                </button>
              : <kbd aria-hidden="true">{mac ? '⌘K' : 'Ctrl+K'}</kbd>}
            <button type="submit" aria-label={shared.submitSearch} title={shared.submitSearch}><PopupIcon name="search" /></button>
          </form>
          {view === 'boards' && section === 'active' && <div className="board-filters" aria-label={shared.collection}>
            {readStates.map(state => <button type="button" className="board-filter-chip" key={state}
              aria-pressed={readFilter === state} onClick={() => setReadFilter(readFilter === state ? undefined : state)}>
              <ReadStateDot state={state} />{t.stateOptions[state]}
            </button>)}
            <button type="button" className="board-filter-chip" aria-pressed={readFilter === undefined}
              onClick={() => setReadFilter(undefined)}>{t.all} <span>({scopedItems.length})</span></button>
          </div>}
        </header>

        <section className="board-workspace" aria-labelledby="board-view-title">
          <div className="board-context-bar">
            <div className="board-context-title"><h2 id="board-view-title">{heading}</h2>
              {section === 'trash'
                ? <span>{showingBookmarkTrash ? t.bookmarkCount(filteredTrashedBookmarks.length) : t.itemCount(items.length)}</span>
                : view === 'boards' ? <span>{t.itemCount(items.length)}</span>
                : bookmarkCount !== undefined && <span>{t.itemCount(bookmarkCount)}</span>}
              {selecting && <span className="board-selected-count">{t.selected(selectedIds.length)}</span>}
            </div>
            {section === 'trash' && <div className="board-context-actions">
              <div className="board-segmented board-trash-switch" role="group" aria-label={shared.collectionViews}>
                <button type="button" aria-pressed={!showingBookmarkTrash} onClick={() => setTrashView('boards')}>
                  {shared.projectBoards}
                  <span className="board-nav-count">{trashedItems.length}</span>
                </button>
                <button type="button" aria-pressed={showingBookmarkTrash} onClick={() => setTrashView('bookmarks')}>
                  {shared.bookmarks}
                  <span className="board-nav-count">{trashedBookmarks.length}</span>
                </button>
              </div>
            </div>}
            {section !== 'trash' && view === 'boards' && <div className="board-context-actions">
              {section === 'active' && <>
                {selecting && <div className="board-multi-actions">
                  <button type="button" className="board-secondary-button board-multi-action" onClick={() => {
                    setSelected(allVisibleSelected ? new Set() : new Set(items.map(item => item.id)));
                  }}>{allVisibleSelected ? t.clearSelection : t.selectAll}</button>
                  {showingDashboard && <button type="button" className="board-secondary-button board-multi-action"
                    disabled={!selectedIds.length || busy}
                    onClick={() => void changeDashboardMembership(selectedIds, false)}>
                    <DashboardRemoveIcon />{t.dashboardRemove}
                  </button>}
                  <div className="board-sort" data-board-menu>
                    <button type="button" className="board-secondary-button board-multi-action" disabled={!selectedIds.length || busy}
                      aria-expanded={menu === 'move'} onClick={() => setMenu(menu === 'move' ? undefined : 'move')}>
                      <PopupIcon name="folder" />{t.moveTo}
                    </button>
                    {menu === 'move' && <div className="board-menu board-move-menu liquid-glass-panel" role="group" aria-label={t.moveTo}>
                      {!showingDashboard && <button type="button" onClick={() => {
                        setMenu(undefined);
                        void changeDashboardMembership(selectedIds, true);
                      }}>{t.dashboardAdd}</button>}
                      {projects.map(project => <button type="button" key={project.id} onClick={() => {
                        setMenu(undefined);
                        void run(() => moveSavedPages(selectedIds, project.id), t.updated)
                          .then(ok => { if (ok) { setSelected(new Set()); setSelecting(false); } });
                      }}>{project.name}</button>)}
                      <button type="button" onClick={() => {
                        setMenu(undefined);
                        void run(() => moveSavedPages(selectedIds, null), t.updated)
                          .then(ok => { if (ok) { setSelected(new Set()); setSelecting(false); } });
                      }}>{t.moveToInbox}</button>
                    </div>}
                  </div>
                  <button type="button" className="board-secondary-button board-multi-action" disabled={!selectedIds.length || busy}
                    onClick={() => setConfirmation({ kind: 'trash', ids: selectedIds, title: t.selected(selectedIds.length) })}>
                    <PopupIcon name="delete" />{t.deleteAction}
                  </button>
                  <button type="button" className="board-secondary-button board-multi-action" disabled={!selectedIds.length || busy}
                    onClick={() => void archive(selectedIds)}><PopupIcon name="folder" />{t.archiveAction}</button>
                </div>}
                <button type="button" className="board-secondary-button" aria-pressed={selecting} onClick={() => {
                  setSelecting(!selecting); setSelected(new Set()); setMenu(undefined);
                }}><span className="board-checkbox-icon" aria-hidden="true">{selecting && <PopupIcon name="check" />}</span>
                  {selecting ? t.finishSelecting : t.multiSelect}</button>
                <div className="board-sort" data-board-menu>
                  <button type="button" className="board-icon-button liquid-glass-card" aria-label={t.sorting} title={t.sorting}
                    aria-expanded={menu === 'sort'} onClick={() => setMenu(menu === 'sort' ? undefined : 'sort')}><PopupIcon name="swap_vert" /></button>
                  {menu === 'sort' && <div className="board-menu board-sort-menu liquid-glass-panel" role="group" aria-label={t.sorting}>
                    {(['custom', 'time', 'name'] as Sort[]).map(mode => <button type="button" key={mode} aria-pressed={activeBoardSort === mode}
                      onClick={() => { setBoardSort(mode); setMenu(undefined); }}>
                      {t.sortOptions[mode]}{activeBoardSort === mode && <PopupIcon name="check" />}
                    </button>)}
                  </div>}
                </div>
              </>}
            </div>}
            {section !== 'trash' && view === 'bookmarks' && <div className="board-context-actions">
              <div className="board-sort" data-board-menu>
                <button type="button" className="board-icon-button liquid-glass-card" aria-label={t.sorting} title={t.sorting}
                  aria-expanded={menu === 'sort'} onClick={() => setMenu(menu === 'sort' ? undefined : 'sort')}><PopupIcon name="swap_vert" /></button>
                {menu === 'sort' && <div className="board-menu board-sort-menu liquid-glass-panel" role="group" aria-label={t.sorting}>
                  {(['custom', 'date', 'kind'] as BookmarkSort[]).map(mode => <button type="button" key={mode} aria-pressed={bookmarkSort === mode}
                    onClick={() => { setBookmarkSort(mode); setMenu(undefined); }}>
                    {t.bookmarkSortOptions[mode]}{bookmarkSort === mode && <PopupIcon name="check" />}
                  </button>)}
                </div>}
              </div>
            </div>}
          </div>
          {section === 'trash' && <p className="board-trash-hint">
            <PopupIcon name="help" />{showingBookmarkTrash ? t.bookmarkTrashHint(trashRetentionDays) : t.trashHint(trashRetentionDays)}
          </p>}

          {loadFailed && <div className="board-empty liquid-glass-card"><PopupIcon name="help" /><strong>{t.loadFailed}</strong>
            <button type="button" className="board-secondary-button" onClick={() => { setLoadFailed(false); setRetry(value => value + 1); }}>{t.retry}</button></div>}
          {!library && !loadFailed && <div className="board-empty liquid-glass-card" role="status"><span className="board-loader" />{t.loading}</div>}

          {library && section !== 'trash' && view === 'bookmarks' && <BrowserBookmarks locale={locale} messages={shared} saved={savedByUrl} words={words} sort={sort}
            bookmarkSort={bookmarkSort} currentKey={null} folderId={words.length ? selectedBookmarkFolder : (selectedBookmarkFolder ?? bookmarkBarId)} onRootsChange={updateBookmarkRoots}
            board={{ onSelectFolder: setBookmarkFolder, onFolderMoved: () => setFeedback({ text: t.bookmarkFolderMoved }) }}
            onAddBookmarkToBoard={bookmark => void addBookmarkToBoard(bookmark)}
            onEditBookmark={bookmark => setEditingBookmark(bookmark)}
            onDeleteBookmark={bookmark => setConfirmation({ kind: 'trash-bookmark', bookmark, title: bookmark.title })}
            onVisibleCountChange={setBookmarkCount} onOpen={openUrl} onClear={clearFilters}
            onCurrentBookmarkChange={ignoreCurrentBookmark} onError={() => setFeedback({ text: t.updateFailed, error: true })} />}

          {library && showingBookmarkTrash && !loadFailed && filteredTrashedBookmarks.length === 0 && <div className="board-empty liquid-glass-card">
            <PopupIcon name="delete" />
            <strong>{words.length ? t.noResults : t.emptyBookmarkTrash}</strong>
            {words.length > 0 && <button type="button" className="board-secondary-button" onClick={clearFilters}>{t.clearFilters}</button>}
          </div>}

          {library && showingBookmarkTrash && filteredTrashedBookmarks.length > 0 && <ul className="bookmark-tree board-bookmark-trash-list"
            data-board-bookmark-tree="true" aria-label={shared.bookmarks}>
            {filteredTrashedBookmarks.map(entry => {
              const deleted = savedDate(locale, entry.deletedAt);
              return <li key={entry.id} className="bookmark-tree-item">
                <article className="bookmark-tree-card board-bookmark-trash-card liquid-glass-card">
                  <button type="button" className="bookmark-card-open" aria-label={entry.title} title={entry.title}
                    onClick={() => openUrl(entry.url)} />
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
                  <div className="board-bookmark-trash-actions">
                    <button type="button" disabled={busy} onClick={() => void restoreBookmark(entry.id)}>
                      <PopupIcon name="arrow_upward" />{t.restore}
                    </button>
                    <button type="button" className="board-danger" disabled={busy}
                      onClick={() => setConfirmation({ kind: 'permanent-bookmark', id: entry.id, title: entry.title })}>
                      <PopupIcon name="delete" />{t.permanentDelete}
                    </button>
                  </div>
                </article>
              </li>;
            })}
          </ul>}

          {library && !showingBookmarkTrash && (section === 'trash' || view === 'boards') && !loadFailed && items.length === 0 && <div className="board-empty liquid-glass-card">
            {showingDashboard ? <DashboardIcon /> : <PopupIcon name={section === 'trash' ? 'delete' : section === 'archive' ? 'folder' : 'inbox'} />}
            <strong>{section === 'trash' ? t.emptyTrash : section === 'archive' ? t.emptyArchive
              : showingDashboard && !hasFilters ? t.emptyDashboard
              : hasFilters || category !== 'all' ? t.noResults : t.emptyTitle}</strong>
            {showingDashboard && !hasFilters && <p>{t.dashboardHint}</p>}
            {showingDashboard && <button type="button" className="board-secondary-button" onClick={() => {
              clearFilters();
              selectProject('all');
            }}>{t.allProjects}</button>}
            {(hasFilters || !showingDashboard && section === 'active' && category !== 'all')
              ? <button type="button" className="board-secondary-button" onClick={clearFilters}>{t.clearFilters}</button>
              : section === 'active' && !showingDashboard && <p>{t.emptyHint}</p>}
          </div>}

          {!showingBookmarkTrash && (section === 'trash' || view === 'boards') && items.length > 0 && <div className="board-grid" aria-label={t.gridView} ref={drag.grid}
            data-dragging={Boolean(drag.preview) || undefined}>
            {items.map((item, index) => <BoardCard key={item.id} item={item} note={library?.notes.get(item.id)}
              projectName={item.projectId ? names.get(item.projectId) : undefined} locale={locale} messages={t}
              section={section} trashRetentionDays={trashRetentionDays} selecting={selecting && section === 'active'} selected={selected.has(item.id)} statusOpen={statusOpen === item.id}
              draggable={section === 'active' && !busy}
              order={drag.preview?.placeholder && dragSource >= 0 ? boardDragOrder(index, dragSource, Math.min(drag.preview.slot, items.length - 1)) : undefined}
              dragPlaceholder={Boolean(drag.preview?.placeholder && drag.preview.id === item.id)}
              dragBundled={Boolean(drag.preview && (!drag.preview.placeholder || drag.preview.id !== item.id) && drag.preview.ids.includes(item.id))}
              onOpen={() => open(item)} onNote={() => openNote(item)} onSelect={() => toggleSelected(item.id)}
              onToggleStatus={() => setStatusOpen(statusOpen === item.id ? undefined : item.id)}
              onReadState={state => {
                setStatusOpen(undefined);
                void run(() => setSavedPageReadState(item.id, state));
              }}
              onDragPointerDown={event => {
                dragPointerRef.current = { x: event.clientX, y: event.clientY };
                const draggedIds = selecting && selected.has(item.id) && selectedIds.length > 0 ? selectedIds : [item.id];
                drag.start(event, item, { ids: draggedIds, canReorder: sort === 'custom' });
              }}
              onEdit={() => setEditingItem(item)}
              onArchive={() => void archive([item.id])}
              onRemoveFromDashboard={showingDashboard ? () => void changeDashboardMembership([item.id], false) : undefined}
              onDelete={() => setConfirmation({ kind: 'trash', ids: [item.id], title: item.title })}
              onRestore={() => section === 'trash' ? void restore([item.id]) : void restoreArchived([item.id])}
              onPermanentDelete={() => setConfirmation({ kind: 'permanent', ids: [item.id], title: item.title })} />)}
          </div>}
        </section>
      </main>

      {feedback && <div className="board-feedback liquid-glass-panel" data-error={feedback.error || undefined} inert={Boolean(noteItem)}>
        <span role="status">{feedback.text}</span>
        {feedback.restoreIds && <button type="button" onClick={() => void restore(feedback.restoreIds!)}>{t.undo}</button>}
        {feedback.unarchiveIds && <button type="button" onClick={() => void restoreArchived(feedback.unarchiveIds!)}>{t.undo}</button>}
        {feedback.restoreBookmarkId && <button type="button" onClick={() => void restoreBookmark(feedback.restoreBookmarkId!)}>{t.undo}</button>}
        <button type="button" aria-label={t.close} title={t.close} onClick={() => setFeedback(undefined)}><PopupIcon name="close" /></button>
      </div>}
      {directoryMenu && <BoardDirectoryMenu anchor={directoryMenu} messages={t} onClose={closeDirectoryMenu} onChoose={action => {
        setDirectoryEdit({ anchor: directoryMenu, action });
        closeDirectoryMenu(false);
      }} />}
      {directoryEdit && <BoardDirectoryDialog target={directoryEdit.anchor.target} action={directoryEdit.action}
        messages={t} onSave={saveDirectoryChange} onClose={() => closeDirectoryDialog()} />}
      {creating && <CreateItemDialog mode={view} messages={t} onClose={() => setCreating(false)} onCreate={async name => {
        if (view === 'bookmarks') {
          if (!bookmarkBarId) throw new Error('BOOKMARKS_BAR_UNAVAILABLE');
          const folder = await chrome.bookmarks.create({ parentId: bookmarkBarId, title: name.trim() });
          setBookmarkFolder(folder.id);
          setFeedback({ text: t.folderCreated });
        } else {
          const project = await createProject(name);
          selectProject({ projectId: project.id });
          setFeedback({ text: t.boardCreated });
        }
      }} />}
      {editingItem && <PopupEditDialog key={editingItem.id} item={editingItem} projects={projects} locale={locale}
        coverCandidates={youtubeThumbnailUrls(editingItem.url)}
        onClose={() => setEditingItem(undefined)}
        onSave={async values => {
          await updateSavedPage(editingItem.id, values);
          setFeedback({ text: t.updated });
        }} />}
      {editingBookmark && <PopupBookmarkEditDialog key={editingBookmark.id} bookmark={editingBookmark}
        folders={editableBookmarkFolderOptions(bookmarkRoots ?? [])} locale={locale}
        onClose={() => setEditingBookmark(undefined)} onSave={values => updateBookmark(editingBookmark, values)} />}
      {confirmation && <PopupDialog id="board-confirm-dialog"
        title={confirmation.kind === 'trash' ? t.deleteTitle
          : confirmation.kind === 'trash-bookmark' ? t.bookmarkDeleteTitle
          : confirmation.kind === 'permanent-bookmark' ? t.bookmarkPermanentDeleteTitle
          : t.permanentDeleteTitle}
        closeLabel={t.close} busy={busy} onClose={() => setConfirmation(undefined)}>
        <div className="popup-dialog-field">
          <p>{confirmation.kind === 'trash' ? t.deleteDescription
            : confirmation.kind === 'trash-bookmark' ? t.bookmarkDeleteDescription
            : confirmation.kind === 'permanent-bookmark' ? t.bookmarkPermanentDeleteDescription
            : t.permanentDeleteDescription}</p>
          <p className="popup-delete-target">{confirmation.title}</p>
        </div>
        <div className="popup-panel-actions">
          <button type="button" className="popup-panel-button popup-panel-secondary" disabled={busy} onClick={() => setConfirmation(undefined)}>{
            t.cancel
          }</button>
          <button type="button" className="popup-panel-button popup-panel-danger" disabled={busy} onClick={() => {
            if (confirmation.kind === 'trash') void remove(confirmation.ids);
            else if (confirmation.kind === 'trash-bookmark') void removeBookmark(confirmation.bookmark);
            else if (confirmation.kind === 'permanent-bookmark') void permanentlyDeleteBookmark(confirmation.id);
            else void permanentlyDelete(confirmation.ids[0]!);
          }}>{confirmation.kind === 'trash' || confirmation.kind === 'trash-bookmark' ? t.deleteConfirm : t.permanentDelete}</button>
        </div>
      </PopupDialog>}
      {noteItem && <BoardNoteDrawer key={noteItem.id} item={noteItem} note={library?.notes.get(noteItem.id)} messages={t}
        onClose={closeNote} onOpen={openUrl} onSave={async (handwrittenMd, displayMode) => {
          await saveItemNote(noteItem.id, { handwrittenMd, displayMode });
        }} onResolveConflict={async (handwrittenMd, displayMode) => {
          await resolveItemNoteConflict(noteItem.id, { handwrittenMd, displayMode });
        }} />}
      {activeGhost && <div
        ref={dragGhostRef}
        className="board-drag-ghost-stack"
        data-kind={activeGhost.kind}
        data-compact={ghostCompact || undefined}
        data-stacked={activeGhost.count > 1 || undefined}
        data-visible={ghostVisible || undefined}
        aria-hidden="true"
      >
        {activeGhost.count >= 3 && <div className="board-drag-ghost-layer board-drag-ghost-layer-2 liquid-glass-panel" />}
        {activeGhost.count >= 2 && <div className="board-drag-ghost-layer board-drag-ghost-layer-1 liquid-glass-panel" />}
        <div className="board-drag-ghost-card liquid-glass-panel">
          {activeGhost.kind === 'card' && !ghostCompact && <div className="board-drag-ghost-cover">
            <Cover url={activeGhost.url} coverUrl={activeGhost.coverUrl} coverEdited={activeGhost.coverEdited}
              faviconUrl={activeGhost.faviconUrl} variant="card" />
          </div>}
          <div className="board-drag-ghost-body">
            <span className="board-drag-ghost-icon">
              {activeGhost.url ? <SourceMark url={activeGhost.url} faviconUrl={activeGhost.faviconUrl} />
                : <PopupIcon name="folder" />}
            </span>
            <span className="board-drag-ghost-title">{activeGhost.title}</span>
            {activeGhost.count > 1 && <span className="board-drag-ghost-count">{t.draggingCount(activeGhost.count)}</span>}
          </div>
          {activeGhost.kind === 'bookmark' && <span className="bookmark-drag-warning">{t.bookmarkDragWarning}</span>}
        </div>
      </div>}
    </div>
  );
}
