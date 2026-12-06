import { liveQuery } from 'dexie';
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type MouseEvent } from 'react';
import { db } from '../core/db/database';
import {
  archiveSavedPages, changeSettings, createProject, getSettings, listProjects, moveSavedPage, moveSavedPages,
  permanentlyDeleteSavedPage, renameProject, restoreSavedPage, saveItemNote, setSavedPageReadState, sortSavedPages,
  trashProject, trashSavedPage,
} from '../core/db/library';
import type { Item, Note, Project, ReadState, Settings, Sort } from '../core/db/types';
import { clearPendingNotePanel, setPendingNotePanel } from '../core/note-split';
import { BoardCard, ReadStateDot, type BoardSection } from './board-card';
import { BoardDirectoryDialog, BoardDirectoryMenu, type DirectoryAction, type DirectoryAnchor, type DirectoryTarget } from './board-directory-menu';
import { boardDragOrder, useBoardCardDrag } from './board-drag';
import { boardMessages, type BoardMessages } from './board-messages';
import { BoardNoteDrawer } from './board-note';
import { BoardBookmarkSidebar, bookmarkBarNode, bookmarkFolderLabel, BrowserBookmarks } from './browser-bookmarks';
import { browserLanguage, messages } from './messages';
import { PopupDialog } from './popup-panels';
import { PopupIcon } from './popup-parts';

type Reply<T> = { ok: true; data: T } | { ok: false; error: string };
type Library = { items: Item[]; projects: Project[]; notes: Map<string, Note>; aiConfigured: boolean };
type View = 'boards' | 'bookmarks';
type ReadFilter = ReadState | undefined;
type Menu = 'sort' | 'move';
type Confirmation = { kind: 'trash' | 'permanent'; ids: string[]; title: string };
type Feedback = { text: string; error?: boolean; restoreIds?: string[] };
const readStates: ReadState[] = ['unread', 'reading', 'read'];
const ignoreCurrentBookmark = () => {};

async function loadLibrary(): Promise<Library> {
  const [items, projects, notes, ai] = await Promise.all([
    db.items.toArray(), listProjects(), db.notes.filter(note => note.deletedAt === null).toArray(), db.localSecrets.get('ai'),
  ]);
  return {
    items,
    projects,
    notes: new Map(notes.map(note => [note.itemId, note])),
    aiConfigured: Boolean(ai && (ai.provider === 'chrome' || ai.apiKey)),
  };
}

function SettingsIcon() {
  return <svg className="board-settings-icon" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    <path d="M19.43 12.98c.04-.32.07-.65.07-.98s-.03-.66-.07-.98l2.11-1.65c.19-.15.24-.42.12-.64l-2-3.46c-.12-.22-.37-.31-.6-.26l-2.49 1c-.52-.4-1.08-.73-1.69-.98L14.5 2.42C14.47 2.18 14.25 2 14 2h-4c-.25 0-.46.18-.5.42L9.12 5.07c-.61.25-1.17.59-1.69.98l-2.49-1c-.23-.05-.48.04-.6.26l-2 3.46c-.12.22-.07.49.12.64l2.11 1.65c-.04.32-.07.65-.07.98s.03.66.07.98l-2.11 1.65c-.19.15-.24.42-.12.64l2 3.46c.12.22.37.31.6.26l2.49-1c.52.4 1.08.73 1.69.98l.38 2.65c.04.24.25.42.5.42h4c.25 0 .46-.18.5-.42l.38-2.65c.61-.25 1.17-.59 1.69-.98l2.49 1c.23.05.48-.04.6-.26l2-3.46c.12-.22.07-.49-.12-.64l-2.11-1.65ZM12 15.5A3.5 3.5 0 1 1 12 8a3.5 3.5 0 0 1 0 7.5Z" />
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
  const [settings, setSettings] = useState<Settings>();
  const [library, setLibrary] = useState<Library>();
  const [loadFailed, setLoadFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [view, setView] = useState<View>('boards');
  const [section, setSection] = useState<BoardSection>('active');
  const [category, setCategory] = useState<string | null | undefined>();
  const [readFilter, setReadFilter] = useState<ReadFilter>();
  const [selectedTag, setSelectedTag] = useState<string>();
  const [tagsOpen, setTagsOpen] = useState(false);
  const [expandedProject, setExpandedProject] = useState<string>();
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
  const search = useRef<HTMLInputElement>(null);
  const noteTrigger = useRef<HTMLElement | null>(null);
  const boardWindowId = useRef<number | undefined>(undefined);
  const boardTabId = useRef<number | undefined>(undefined);
  const locale = settings?.language ?? browserLanguage();
  const t = boardMessages[locale];
  const shared = messages[locale];
  const sort = settings?.defaultSort ?? 'custom';
  const mac = /Mac/i.test(navigator.platform);
  const drag = useBoardCardDrag({
    onReorder: (id, target, direction) => run(() => moveSavedPage(id, target, direction)),
    onMove: (id, project) => { void run(() => moveSavedPages([id], project), t.updated); },
  });

  useEffect(() => {
    let active = true;
    void chrome.tabs?.getCurrent?.().then(tab => {
      if (!active || !tab) return;
      boardTabId.current = tab.id;
      if (tab.windowId !== undefined && tab.windowId >= 0) boardWindowId.current = tab.windowId;
    }).catch(() => {});
    void chrome.windows?.getCurrent?.().then(win => {
      if (!active || win?.id === undefined || win.id < 0) return;
      if (boardWindowId.current === undefined) boardWindowId.current = win.id;
    }).catch(() => {});
    const onAttached = (tabId: number, { newWindowId }: { newWindowId: number }) => {
      if (boardTabId.current !== undefined && tabId === boardTabId.current && newWindowId >= 0) {
        boardWindowId.current = newWindowId;
      }
    };
    chrome.tabs?.onAttached?.addListener(onAttached);
    return () => {
      active = false;
      chrome.tabs?.onAttached?.removeListener(onAttached);
    };
  }, []);

  useEffect(() => {
    const subscription = liveQuery(getSettings).subscribe({
      next: value => {
        setSettings(value);
        document.documentElement.lang = value.language;
        document.documentElement.dataset.theme = value.theme;
        document.title = `DotMark · ${boardMessages[value.language].boardTitle}`;
      },
      error: () => setLoadFailed(true),
    });
    return () => subscription.unsubscribe();
  }, []);

  useEffect(() => {
    const subscription = liveQuery(loadLibrary).subscribe({
      next: value => { setLibrary(value); setLoadFailed(false); },
      error: () => setLoadFailed(true),
    });
    return () => subscription.unsubscribe();
  }, [retry]);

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
  const archivedItems = useMemo(() => allItems.filter(item => item.deletedAt === null && item.archivedAt !== null), [allItems]);
  const trashedItems = useMemo(() => {
    const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
    return allItems.filter(item => item.deletedAt !== null && item.deletedAt >= cutoff);
  }, [allItems]);
  const sectionItems = section === 'archive' ? archivedItems : section === 'trash' ? trashedItems : activeItems;
  const names = useMemo(() => new Map(projects.map(project => [project.id, project.name])), [projects]);
  const words = useMemo(() => query.trim().toLocaleLowerCase(locale).split(/\s+/).filter(Boolean), [query, locale]);
  const { tags, projectTags } = useMemo(() => {
    const all = new Map<string, number>();
    const grouped = new Map<string, Map<string, number>>();
    const sorted = (counts: Map<string, number>) => [...counts]
      .sort((first, second) => second[1] - first[1] || first[0].localeCompare(second[0], locale))
      .map(([tag]) => tag);
    for (const item of activeItems) {
      let project = item.projectId ? grouped.get(item.projectId) : undefined;
      if (item.projectId && !project) {
        project = new Map<string, number>();
        grouped.set(item.projectId, project);
      }
      for (const tag of item.tags) {
        all.set(tag, (all.get(tag) ?? 0) + 1);
        if (project) project.set(tag, (project.get(tag) ?? 0) + 1);
      }
    }
    return { tags: sorted(all), projectTags: new Map([...grouped].map(([id, counts]) => [id, sorted(counts)])) };
  }, [activeItems, locale]);
  const bookmarkBar = bookmarkBarNode(bookmarkRoots ?? []);
  const bookmarkBarId = bookmarkBar?.id;
  const updateBookmarkRoots = useCallback((roots: chrome.bookmarks.BookmarkTreeNode[] | undefined) => setBookmarkRoots(roots), []);

  const scopedItems = useMemo(() => sectionItems.filter(item => {
    if (section === 'active' && category !== undefined && item.projectId !== category) return false;
    if (selectedTag && !item.tags.includes(selectedTag)) return false;
    if (!words.length) return true;
    const haystack = [item.title, item.summary, item.url, item.siteName, names.get(item.projectId ?? ''), ...item.tags]
      .join(' ').toLocaleLowerCase(locale);
    return words.every(word => haystack.includes(word));
  }), [sectionItems, section, category, selectedTag, words, names, locale]);
  const items = useMemo(() => sortSavedPages(scopedItems.filter(item => section !== 'active' || !readFilter || item.readState === readFilter), sort, locale),
    [scopedItems, section, readFilter, sort, locale]);
  const savedByUrl = useMemo(() => new Map(activeItems.map(item => [item.canonicalKey, item])), [activeItems]);
  const currentProject = projects.find(project => project.id === category);
  const currentBookmarkFolder = bookmarkFolderLabel(bookmarkRoots ?? [], bookmarkFolder);
  const selectedBookmarkFolder = currentBookmarkFolder === undefined ? undefined : bookmarkFolder;
  const heading = view === 'bookmarks' ? currentBookmarkFolder ? `${shared.bookmarks} · ${currentBookmarkFolder}` : t.bookmarkBar
    : section === 'archive' ? t.archive : section === 'trash' ? t.trash
    : category === null ? shared.inbox : currentProject?.name ?? t.allProjects;
  const selectedIds = [...selected].filter(id => items.some(item => item.id === id));
  const noteItem = noteId ? allItems.find(item => item.id === noteId) : undefined;
  const allVisibleSelected = Boolean(items.length && items.every(item => selected.has(item.id)));
  const dragSource = drag.preview ? items.findIndex(item => item.id === drag.preview?.id) : -1;

  function changeView(next: View) {
    setView(next);
    setSection('active');
    setCategory(undefined);
    setBookmarkFolder(undefined);
    setBookmarkCount(undefined);
    setSelectedTag(undefined);
    setReadFilter(undefined);
    setSelected(new Set());
    setSelecting(false);
    setStatusOpen(undefined);
    setMenu(undefined);
  }

  function changeSection(next: BoardSection) {
    setView('boards');
    setSection(next);
    setCategory(undefined);
    setSelectedTag(undefined);
    setReadFilter(undefined);
    setSelected(new Set());
    setSelecting(false);
    setStatusOpen(undefined);
  }

  function clearFilters() {
    setQuery('');
    setReadFilter(undefined);
    setSelectedTag(undefined);
    setCategory(undefined);
    setBookmarkFolder(undefined);
  }

  function keys(event: React.KeyboardEvent) {
    if (event.key === 'Escape') {
      if (statusOpen) setStatusOpen(undefined);
      else if (menu) setMenu(undefined);
      else if (selecting) { setSelecting(false); setSelected(new Set()); }
      return;
    }
    if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'k') {
      event.preventDefault();
      search.current?.focus();
    }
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

  function open(item: Item) {
    setFeedback(undefined);
    void (chrome.runtime.sendMessage({ type: 'DOTMARK_OPEN_ITEM', itemId: item.id }) as Promise<Reply<unknown>>)
      .then(reply => { if (!reply?.ok) throw new Error(reply?.error); })
      .catch(() => setFeedback({ text: t.openFailed, error: true }));
  }

  function openUrl(url: string) {
    void chrome.tabs.create({ url }).catch(() => setFeedback({ text: t.openFailed, error: true }));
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
    const succeeded = await run(() => archiveSavedPages(ids), t.archived(ids.length));
    if (succeeded) { setSelected(new Set()); setSelecting(false); }
  }

  async function restoreArchived(id: string) {
    await run(() => archiveSavedPages([id], false), t.restored);
  }

  async function permanentlyDelete(id: string) {
    const succeeded = await run(() => permanentlyDeleteSavedPage(id), t.updated);
    if (succeeded) { setConfirmation(undefined); setNoteId(undefined); }
  }

  function selectProject(id: string | null | undefined) {
    if (id && section === 'active' && category === id) {
      setExpandedProject(current => current === id ? undefined : id);
      return;
    }
    changeSection('active');
    setCategory(id);
    setExpandedProject(id ?? undefined);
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
        if (category === target.id) selectProject(null);
      }
    } else {
      const [folder] = await chrome.bookmarks.get(target.id);
      if (!folder || folder.url !== undefined || !folder.parentId || folder.parentId === '0' || folder.folderType || folder.unmodifiable) {
        throw new Error('BOOKMARK_FOLDER_UNAVAILABLE');
      }
      if (action === 'rename') await chrome.bookmarks.update(target.id, { title: name });
      else {
        await chrome.bookmarks.removeTree(target.id);
        if (bookmarkFolder === target.id) setBookmarkFolder(undefined);
      }
    }
    setFeedback({ text: target.kind === 'project' ? t.updated : t.folderUpdated });
    closeDirectoryDialog(action === 'delete');
  }

  function tagButtons(options: string[]) {
    return options.map(tag => <button type="button" key={tag} aria-pressed={selectedTag === tag}
      onClick={() => setSelectedTag(selectedTag === tag ? undefined : tag)}>{tag}</button>);
  }

  return (
    <div className="board-shell" onKeyDown={keys}>
      <aside className="board-sidebar liquid-glass-panel" aria-label={t.library} inert={Boolean(noteItem)}>
        <div className="board-sidebar-content">
          <div className="board-brand"><span className="board-brand-mark"><span className="dotmark-logo" aria-hidden="true" /></span><h1>DotMark</h1></div>
          <div className="board-ai-hub">
            <div className="board-ai-status">
              <span>{library?.aiConfigured ? t.aiReady : t.aiNotConnected}</span>
              <button type="button" disabled aria-label={t.aiSettings} title={t.settingsUnavailable}><SettingsIcon /></button>
            </div>
            <div className="board-ai-actions">
              <button type="button" disabled title={t.aiUnavailable} aria-label={`${t.organizeBoard}：${t.aiUnavailable}`}>
                <PopupIcon name="auto_awesome" />{t.organizeBoard}
              </button>
              <button type="button" disabled title={t.aiUnavailable} aria-label={`${t.smartTags}：${t.aiUnavailable}`}>
                <span className="board-tag-symbol" aria-hidden="true">#</span>{t.smartTags}
              </button>
            </div>
          </div>

          <div className="board-view-switch" role="group" aria-label={shared.collectionViews}>
            <button type="button" aria-pressed={view === 'boards'} onClick={() => changeView('boards')}>{shared.projectBoards}</button>
            <button type="button" aria-pressed={view === 'bookmarks'} onClick={() => changeView('bookmarks')}>{shared.bookmarks}</button>
          </div>

          <nav className="board-navigation">
            {view === 'boards' && <>
              <button type="button" className="board-nav-item" aria-current={section === 'active' && category === null ? 'page' : undefined}
                onClick={() => selectProject(null)} onDragOver={event => drag.overProject(event, null)}
                onDragLeave={event => drag.leaveProject(event, null)}
                onDrop={event => drag.dropProject(event, null)} data-drop-target={drag.project === null || undefined}>
                <PopupIcon name="inbox" /><span>{shared.inbox}</span><span className="board-nav-count">{activeItems.filter(item => item.projectId === null).length}</span>
              </button>
              <button type="button" className="board-nav-item board-all-projects" aria-current={section === 'active' && category === undefined ? 'page' : undefined}
                onClick={() => selectProject(undefined)}>
                <PopupIcon name="description" /><span>{t.allProjects}</span><span className="board-nav-count">{activeItems.length}</span>
              </button>
              <div className="board-project-tree">
                {projects.map(project => {
                  const current = section === 'active' && category === project.id;
                  const options = projectTags.get(project.id) ?? [];
                  const expanded = current && options.length > 0 && expandedProject === project.id;
                  const panelId = `board-project-tags-${project.id}`;
                  const target: DirectoryTarget = { kind: 'project', id: project.id, title: project.name };
                  return <div key={project.id}>
                    <button type="button" className="board-nav-item" title={project.description || project.name}
                      aria-current={current ? 'page' : undefined} aria-expanded={options.length ? expanded : undefined}
                      aria-controls={options.length ? panelId : undefined} aria-haspopup="menu" aria-keyshortcuts="Shift+F10"
                      onContextMenu={event => showDirectoryMenu(event, target)} onKeyDown={event => showDirectoryMenu(event, target)}
                      onClick={() => selectProject(project.id)} onDragOver={event => drag.overProject(event, project.id)}
                      onDragLeave={event => drag.leaveProject(event, project.id)} onDrop={event => drag.dropProject(event, project.id)}
                      data-drop-target={drag.project === project.id || undefined}>
                      <PopupIcon name={project.icon || 'folder'} /><span>{project.name}</span>
                      <span className="board-nav-count">{activeItems.filter(item => item.projectId === project.id).length}</span>
                    </button>
                    {options.length > 0 && <div id={panelId} className="board-tags-list" hidden={!expanded}>{expanded && tagButtons(options)}</div>}
                  </div>;
                })}
              </div>
            </>}
            {view === 'bookmarks' && <BoardBookmarkSidebar roots={bookmarkRoots} selectedFolder={selectedBookmarkFolder}
              onSelectFolder={setBookmarkFolder} barLabel={t.bookmarkBar}
              onFolderContextMenu={(event, folder) => showDirectoryMenu(event, { ...folder, kind: 'bookmark' })}
              onFolderMenuKeyDown={(event, folder) => showDirectoryMenu(event, { ...folder, kind: 'bookmark' })} />}
            <button type="button" className="board-new-project" disabled={view === 'bookmarks' && !bookmarkBarId} onClick={() => setCreating(true)}>
              <span className="board-plus" aria-hidden="true">+</span>{view === 'boards' ? t.newBoard : t.newFolder}
            </button>

            {view === 'boards' && <section className="board-tags">
              <button type="button" className="board-tags-toggle" aria-expanded={tagsOpen} aria-controls="board-tags-list" onClick={() => setTagsOpen(!tagsOpen)}>
                <span className="board-tag-symbol" aria-hidden="true">#</span><span>{t.tags}</span>
                <PopupIcon name="expand_more" className={tagsOpen ? 'board-tags-chevron open' : 'board-tags-chevron'} />
              </button>
              {tagsOpen && <div id="board-tags-list" className="board-tags-list">
                {tagButtons(tags)}
                {!tags.length && <span className="board-tags-empty">{t.noTags}</span>}
              </div>}
            </section>}
          </nav>
        </div>

        <div className="board-sidebar-footer">
          <button type="button" className="board-nav-item" aria-current={section === 'archive' ? 'page' : undefined} onClick={() => changeSection('archive')}>
            <PopupIcon name="folder" /><span>{t.archive}</span>
          </button>
          <button type="button" className="board-nav-item" aria-current={section === 'trash' ? 'page' : undefined} onClick={() => changeSection('trash')}>
            <PopupIcon name="delete" /><span>{t.trash}</span>
          </button>
          <button type="button" className="board-nav-item" disabled title={t.settingsUnavailable}>
            <SettingsIcon /><span>{t.settings}</span>
          </button>
        </div>
      </aside>

      <main className="board-main" inert={Boolean(noteItem)}>
        <header className="board-topbar">
          <form className="board-search liquid-glass-card" role="search" onSubmit={event => event.preventDefault()}>
            <input ref={search} type="search" value={query} placeholder={view === 'bookmarks' ? shared.bookmarksSearch : t.boardSearch}
              aria-label={view === 'bookmarks' ? shared.bookmarks : shared.searchLabel} aria-keyshortcuts={mac ? 'Meta+k' : 'Control+k'}
              onChange={event => setQuery(event.currentTarget.value)} />
            <kbd aria-hidden="true">{mac ? '⌘K' : 'Ctrl+K'}</kbd>
            <button type="submit" aria-label={shared.submitSearch} title={shared.submitSearch}><PopupIcon name="search" /></button>
          </form>
          {view === 'boards' && section === 'active' && <div className="board-filters" aria-label={shared.collection}>
            {readStates.map(state => <button type="button" className="board-filter-chip liquid-glass-card" key={state}
              aria-pressed={readFilter === state} onClick={() => setReadFilter(readFilter === state ? undefined : state)}>
              <ReadStateDot state={state} />{t.stateOptions[state]}
            </button>)}
            <button type="button" className="board-filter-chip liquid-glass-card" aria-pressed={readFilter === undefined}
              onClick={() => setReadFilter(undefined)}>{t.all} <span>({scopedItems.length})</span></button>
          </div>}
        </header>

        <section className="board-workspace" aria-labelledby="board-view-title">
          <div className="board-context-bar">
            <div className="board-context-title"><h2 id="board-view-title">{heading}</h2>
              {view === 'boards' ? <span>{t.itemCount(items.length)}</span>
                : bookmarkCount !== undefined && <span>{t.itemCount(bookmarkCount)}</span>}
              {selecting && <span className="board-selected-count">{t.selected(selectedIds.length)}</span>}
            </div>
            {view === 'boards' && <div className="board-context-actions">
              {section === 'active' && <>
                {selecting && <div className="board-multi-actions">
                  <button type="button" className="board-secondary-button board-multi-action" onClick={() => {
                    setSelected(allVisibleSelected ? new Set() : new Set(items.map(item => item.id)));
                  }}>{allVisibleSelected ? t.clearSelection : t.selectAll}</button>
                  <div className="board-sort" data-board-menu>
                    <button type="button" className="board-secondary-button board-multi-action" disabled={!selectedIds.length || busy}
                      aria-expanded={menu === 'move'} onClick={() => setMenu(menu === 'move' ? undefined : 'move')}>
                      <PopupIcon name="folder" />{t.moveTo}
                    </button>
                    {menu === 'move' && <div className="board-menu board-move-menu liquid-glass-panel" role="group" aria-label={t.moveTo}>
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
                    {(['custom', 'time', 'domain'] as Sort[]).map(mode => <button type="button" key={mode} aria-pressed={sort === mode}
                      onClick={() => void run(() => changeSettings({ defaultSort: mode })).then(ok => { if (ok) setMenu(undefined); })}>
                      {t.sortOptions[mode]}{sort === mode && <PopupIcon name="check" />}
                    </button>)}
                  </div>}
                </div>
              </>}
            </div>}
          </div>
          {section === 'trash' && <p className="board-trash-hint"><PopupIcon name="help" />{t.trashHint}</p>}

          {loadFailed && <div className="board-empty liquid-glass-card"><PopupIcon name="help" /><strong>{t.loadFailed}</strong>
            <button type="button" className="board-secondary-button" onClick={() => { setLoadFailed(false); setRetry(value => value + 1); }}>{t.retry}</button></div>}
          {!library && !loadFailed && <div className="board-empty liquid-glass-card" role="status"><span className="board-loader" />{t.loading}</div>}

          {library && view === 'bookmarks' && <BrowserBookmarks locale={locale} messages={shared} saved={savedByUrl} words={words} sort={sort}
            currentKey={null} folderId={selectedBookmarkFolder ?? bookmarkBarId} onRootsChange={updateBookmarkRoots}
            board={{ onSelectFolder: setBookmarkFolder }}
            onVisibleCountChange={setBookmarkCount} onOpen={openUrl} onClear={clearFilters}
            onCurrentBookmarkChange={ignoreCurrentBookmark} onError={() => setFeedback({ text: t.updateFailed, error: true })} />}

          {library && view === 'boards' && !loadFailed && items.length === 0 && <div className="board-empty liquid-glass-card">
            <PopupIcon name={section === 'trash' ? 'delete' : section === 'archive' ? 'folder' : 'inbox'} />
            <strong>{section === 'trash' ? t.emptyTrash : section === 'archive' ? t.emptyArchive
              : query || readFilter || selectedTag || category !== undefined ? t.noResults : t.emptyTitle}</strong>
            {(query || readFilter || selectedTag || category !== undefined)
              ? <button type="button" className="board-secondary-button" onClick={clearFilters}>{t.clearFilters}</button>
              : section === 'active' && <p>{t.emptyHint}</p>}
          </div>}

          {view === 'boards' && items.length > 0 && <div className="board-grid" aria-label={t.gridView} ref={drag.grid}
            data-dragging={drag.preview?.placeholder || undefined} onDragOver={drag.overGrid} onDrop={event => void drag.dropGrid(event)}>
            {items.map((item, index) => <BoardCard key={item.id} item={item} note={library?.notes.get(item.id)} locale={locale} messages={t}
              section={section} selecting={selecting && section === 'active'} selected={selected.has(item.id)} statusOpen={statusOpen === item.id}
              draggable={section === 'active' && sort === 'custom' && !selecting && !busy}
              order={drag.preview && dragSource >= 0 ? boardDragOrder(index, dragSource, Math.min(drag.preview.slot, items.length - 1)) : undefined}
              dragPlaceholder={Boolean(drag.preview?.placeholder && drag.preview.id === item.id)}
              onOpen={() => open(item)} onNote={() => openNote(item)} onSelect={() => toggleSelected(item.id)}
              onToggleStatus={() => setStatusOpen(statusOpen === item.id ? undefined : item.id)}
              onReadState={state => {
                setStatusOpen(undefined);
                void run(() => setSavedPageReadState(item.id, state));
              }}
              onDragStart={event => drag.start(event, item)} onDragEnd={drag.end}
              onDelete={() => setConfirmation({ kind: 'trash', ids: [item.id], title: item.title })}
              onRestore={() => section === 'trash' ? void restore([item.id]) : void restoreArchived(item.id)}
              onPermanentDelete={() => setConfirmation({ kind: 'permanent', ids: [item.id], title: item.title })} />)}
          </div>}
        </section>
      </main>

      {feedback && <div className="board-feedback liquid-glass-panel" data-error={feedback.error || undefined} inert={Boolean(noteItem)}>
        <span role="status">{feedback.text}</span>
        {feedback.restoreIds && <button type="button" onClick={() => void restore(feedback.restoreIds!)}>{t.undo}</button>}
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
          selectProject(project.id);
          setFeedback({ text: t.boardCreated });
        }
      }} />}
      {confirmation && <PopupDialog id="board-confirm-dialog"
        title={confirmation.kind === 'trash' ? t.deleteTitle : t.permanentDeleteTitle} closeLabel={t.close} busy={busy} onClose={() => setConfirmation(undefined)}>
        <div className="popup-dialog-field"><p>{confirmation.kind === 'trash' ? t.deleteDescription : t.permanentDeleteDescription}</p>
          <p className="popup-delete-target">{confirmation.title}</p></div>
        <div className="popup-panel-actions">
          <button type="button" className="popup-panel-button popup-panel-secondary" disabled={busy} onClick={() => setConfirmation(undefined)}>{
            t.cancel
          }</button>
          <button type="button" className="popup-panel-button popup-panel-danger" disabled={busy} onClick={() => {
            if (confirmation.kind === 'trash') void remove(confirmation.ids);
            else void permanentlyDelete(confirmation.ids[0]!);
          }}>{confirmation.kind === 'trash' ? t.deleteConfirm : t.permanentDelete}</button>
        </div>
      </PopupDialog>}
      {noteItem && <BoardNoteDrawer key={noteItem.id} item={noteItem} note={library?.notes.get(noteItem.id)} messages={t}
        onClose={closeNote} onOpen={openUrl} onSave={async (handwrittenMd, displayMode) => {
          await saveItemNote(noteItem.id, { handwrittenMd, displayMode });
        }} />}
    </div>
  );
}
