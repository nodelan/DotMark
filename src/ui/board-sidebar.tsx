import { useEffect, useRef, type KeyboardEvent, type MouseEvent, type PointerEvent as ReactPointerEvent } from 'react';
import type { Item, Language, Project } from '../core/db/types';
import {
  clearPendingNotePanel, lastSidePanelTabsStorageKey, parseLastSidePanelTabs, readLastSidePanelTabs,
  setPendingNotePanel,
} from '../core/note-split';
import type { BoardSection } from './board-card';
import type { DirectoryTarget } from './board-directory-menu';
import { DASHBOARD_DROP } from './board-drag';
import type { BoardMessages } from './board-messages';
import type { BoardActiveCounts, BoardView, Reply, SharedMessages } from './board-types';
import { BoardBookmarkSidebar } from './browser-bookmarks';
import type { BoardCategory } from './library-hooks';
import { DashboardIcon, PopupIcon } from './popup-parts';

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

export function useBoardSidePanel({ onClearFeedback, onOpenError, onOpenFallbackNote, onCloseFallbackNote }: {
  onClearFeedback: () => void;
  onOpenError: () => void;
  onOpenFallbackNote: (itemId: string) => void;
  onCloseFallbackNote: () => void;
}) {
  const boardWindowId = useRef<number | undefined>(undefined);
  const boardTabId = useRef<number | undefined>(undefined);
  const returnTargetTabId = useRef<number | undefined>(undefined);
  const noteTrigger = useRef<HTMLElement | null>(null);
  const callbacksRef = useRef({ onClearFeedback, onOpenError, onOpenFallbackNote, onCloseFallbackNote });
  callbacksRef.current = { onClearFeedback, onOpenError, onOpenFallbackNote, onCloseFallbackNote };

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

  function returnToSidePanelView() {
    callbacksRef.current.onClearFeedback();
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
      .catch(() => callbacksRef.current.onOpenError());
  }

  function openItem(item: Item) {
    callbacksRef.current.onClearFeedback();
    void (chrome.runtime.sendMessage({ type: 'DOTMARK_OPEN_ITEM', itemId: item.id }) as Promise<Reply<unknown>>)
      .then(reply => { if (!reply?.ok) throw new Error(reply?.error); })
      .catch(() => callbacksRef.current.onOpenError());
  }

  function openUrl(url: string) {
    void chrome.tabs.create({ url }).catch(() => callbacksRef.current.onOpenError());
  }

  function openNote(item: Item) {
    noteTrigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    callbacksRef.current.onClearFeedback();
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
          callbacksRef.current.onOpenFallbackNote(item.id);
          return;
        }
        if (!tabOk) {
          void clearPendingNotePanel(item.id);
          callbacksRef.current.onOpenError();
        }
      });
      return;
    }
    callbacksRef.current.onOpenFallbackNote(item.id);
  }

  function closeNote() {
    callbacksRef.current.onCloseFallbackNote();
    window.setTimeout(() => noteTrigger.current?.focus(), 0);
  }

  return { returnToSidePanelView, openItem, openUrl, openNote, closeNote };
}

export interface BoardSidebarProps {
  inert: boolean;
  aiConfigured: boolean;
  view: BoardView;
  section: BoardSection;
  category: BoardCategory;
  showingDashboard: boolean;
  projectId?: string;
  projects: Project[];
  activeItemCount: number;
  activeCounts: BoardActiveCounts;
  dragProject: string | symbol | null | undefined;
  projectDragOrder?: Map<string, number>;
  projectDragSource?: string;
  bookmarkRoots?: chrome.bookmarks.BookmarkTreeNode[];
  selectedBookmarkFolder?: string;
  bookmarkBarId?: string;
  words: string[];
  locale: Language;
  messages: BoardMessages;
  shared: SharedMessages;
  onReturnToSidePanel: () => void;
  onChangeView: (view: BoardView) => void;
  onChangeSection: (section: BoardSection) => void;
  onSelectProject: (category: BoardCategory) => void;
  onStartProjectDrag: (event: ReactPointerEvent<HTMLButtonElement>, projectId: string) => void;
  onSelectBookmarkFolder: (id?: string) => void;
  onShowDirectoryMenu: (event: MouseEvent<HTMLButtonElement> | KeyboardEvent<HTMLButtonElement>, target: DirectoryTarget) => void;
  onStartCreate: () => void;
}

export function BoardSidebar({
  inert, aiConfigured, view, section, category, showingDashboard, projectId, projects, activeItemCount, activeCounts,
  dragProject, projectDragOrder, projectDragSource, bookmarkRoots, selectedBookmarkFolder, bookmarkBarId, words, locale,
  messages: t, shared, onReturnToSidePanel, onChangeView, onChangeSection, onSelectProject, onStartProjectDrag,
  onSelectBookmarkFolder, onShowDirectoryMenu, onStartCreate,
}: BoardSidebarProps) {
  return (
    <aside className="board-sidebar liquid-glass-panel" aria-label={t.library} inert={inert}>
      <div className="board-sidebar-content">
        <div className="board-brand">
          <span className="board-brand-mark"><span className="dotmark-logo" aria-hidden="true" /></span>
          <h1>DotMark</h1>
          <button type="button" className="board-return-button" aria-label={t.returnToSidePanel}
            title={t.returnToSidePanel} onClick={onReturnToSidePanel}>
            <SidePanelIcon />
          </button>
        </div>
        <div className="board-ai-hub">
          <div className="board-ai-status">
            <span>{aiConfigured ? t.aiReady : t.aiNotConnected}</span>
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
          <button type="button" aria-pressed={view === 'boards'} onClick={() => onChangeView('boards')}>{t.viewBoards}</button>
          <button type="button" aria-pressed={view === 'bookmarks'} onClick={() => onChangeView('bookmarks')}>{t.viewFavorites}</button>
        </div>

        <nav className="board-navigation">
          {view === 'boards' && <>
            <button type="button" className="board-nav-item" aria-current={showingDashboard ? 'page' : undefined}
              onClick={() => onSelectProject('dashboard')} data-project-drop="dashboard" data-dashboard-drop
              data-drop-target={dragProject === DASHBOARD_DROP || undefined}>
              <DashboardIcon /><span>{t.dashboard}</span><span className="board-nav-count">{activeCounts.dashboardCount}</span>
            </button>
            <button type="button" className="board-nav-item" aria-current={section === 'active' && category === null ? 'page' : undefined}
              onClick={() => onSelectProject(null)} data-project-drop="inbox" data-drop-target={dragProject === null || undefined}>
              <PopupIcon name="inbox" /><span>{t.inbox}</span><span className="board-nav-count">{activeCounts.inboxCount}</span>
            </button>
            <button type="button" className="board-nav-item board-all-projects" aria-current={section === 'active' && category === 'all' ? 'page' : undefined}
              onClick={() => onSelectProject('all')}>
              <PopupIcon name="description" /><span>{t.allProjects}</span><span className="board-nav-count">{activeItemCount}</span>
            </button>
            <div className="board-project-tree">
              {projects.map(project => {
                const current = section === 'active' && projectId === project.id;
                const target: DirectoryTarget = { kind: 'project', id: project.id, title: project.name };
                return <div key={project.id} data-project-row-id={project.id}
                  style={projectDragOrder ? { order: projectDragOrder.get(project.id) } : undefined}>
                  <button type="button" className="board-nav-item" title={project.description || project.name}
                    aria-current={current ? 'page' : undefined} aria-haspopup="menu" aria-keyshortcuts="Shift+F10"
                    onContextMenu={event => onShowDirectoryMenu(event, target)} onKeyDown={event => onShowDirectoryMenu(event, target)}
                    onClick={() => onSelectProject({ projectId: project.id })} data-project-drop={project.id}
                    onPointerDown={event => onStartProjectDrag(event, project.id)}
                    data-project-order-id={project.id} data-directory-placeholder={projectDragSource === project.id || undefined}
                    data-drop-target={dragProject === project.id || undefined}>
                    <PopupIcon name={project.icon || 'folder'} /><span>{project.name}</span>
                    <span className="board-nav-count">{activeCounts.byProject.get(project.id) ?? 0}</span>
                  </button>
                </div>;
              })}
            </div>
          </>}
          {view === 'bookmarks' && <BoardBookmarkSidebar roots={bookmarkRoots} selectedFolder={selectedBookmarkFolder}
            active={section === 'active'} words={words} locale={locale}
            onSelectFolder={onSelectBookmarkFolder} barLabel={t.bookmarkBar}
            expandLabel={t.expandFolder} collapseLabel={t.collapseFolder}
            onFolderContextMenu={(event, folder) => onShowDirectoryMenu(event, { ...folder, kind: 'bookmark' })}
            onFolderMenuKeyDown={(event, folder) => onShowDirectoryMenu(event, { ...folder, kind: 'bookmark' })} />}
          <button type="button" className="board-new-project" disabled={view === 'bookmarks' && !bookmarkBarId} onClick={onStartCreate}>
            <span className="board-plus" aria-hidden="true">+</span>{view === 'boards' ? t.newBoard : t.newFolder}
          </button>
        </nav>
      </div>

      <div className="board-sidebar-footer">
        <button type="button" className="board-nav-item" aria-current={section === 'archive' ? 'page' : undefined} onClick={() => onChangeSection('archive')}>
          <PopupIcon name="folder" /><span>{t.archive}</span>
        </button>
        <button type="button" className="board-nav-item" aria-current={section === 'trash' ? 'page' : undefined} onClick={() => onChangeSection('trash')}>
          <PopupIcon name="delete" /><span>{t.trash}</span>
        </button>
        <a href="options.html" className="board-nav-item">
          <SettingsIcon /><span>{t.settings}</span>
        </a>
      </div>
    </aside>
  );
}
