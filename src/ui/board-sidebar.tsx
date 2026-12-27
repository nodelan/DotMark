import { useEffect, useRef, type KeyboardEvent, type MouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import type {
  AiBoardLensVirtualFolder, AiBookmarkLensFolderInput, AiBookmarkLensPlan,
} from '../core/ai';
import { webUrl } from '../core/db/library';
import type { Item, Language, Project } from '../core/db/types';
import {
  clearPendingNotePanel, lastSidePanelTabsStorageKey, parseLastSidePanelTabs, readLastSidePanelTabs,
  setPendingNotePanel,
} from '../core/note-split';
import { BoardAiBookmarkSidebar } from './ai-bookmark-lens-view';
import { boardAiLensMessages } from './board-ai-lens-messages';
import type { BoardSection } from './board-card';
import type { DirectoryTarget } from './board-directory-menu';
import { DASHBOARD_DROP } from './board-drag';
import type { BoardMessages } from './board-messages';
import type { BoardActiveCounts, BoardView, SharedMessages } from './board-types';
import { BoardBookmarkSidebar } from './browser-bookmarks';
import { listenEvents, sendRuntimeMessage, type BoardCategory } from './library-hooks';
import { AiFolderIcon, DashboardIcon, LockIcon, PopupIcon, SettingsIcon, SidePanelIcon } from './popup-parts';

const enableSidePanelForTab = (tabId: number | undefined) => {
  if (tabId !== undefined) void chrome.sidePanel?.setOptions?.({ tabId, enabled: true, path: 'sidepanel.html' })?.catch?.(() => {});
};

export function useBoardSidePanel({ onClearFeedback, onOpenError, onOpenFallbackNote, onCloseFallbackNote }: {
  onClearFeedback: () => void; onOpenError: () => void;
  onOpenFallbackNote: (itemId: string) => void; onCloseFallbackNote: () => void;
}) {
  const boardWindowId = useRef<number | undefined>(undefined);
  const boardTabId = useRef<number | undefined>(undefined);
  const returnTargetTabId = useRef<number | undefined>(undefined);
  const noteTrigger = useRef<HTMLElement | null>(null);
  const cbRef = useRef({ onClearFeedback, onOpenError, onOpenFallbackNote, onCloseFallbackNote });
  cbRef.current = { onClearFeedback, onOpenError, onOpenFallbackNote, onCloseFallbackNote };

  useEffect(() => {
    let active = true;
    let refreshSeq = 0;
    const boardUrlPrefix = chrome.runtime?.getURL?.('board.html') ?? '';

    async function refreshReturnTarget(preferredMap?: Record<string, number>) {
      const windowId = boardWindowId.current;
      if (windowId === undefined) return;
      const seq = ++refreshSeq;
      const map = preferredMap ?? await readLastSidePanelTabs();
      const tabs = await chrome.tabs?.query?.({ windowId }).catch(() => []) ?? [];
      if (!active || seq !== refreshSeq) return;
      const regularTabs = tabs.filter(tab => tab.id !== undefined && tab.id !== boardTabId.current
        && tab.url?.split(/[?#]/, 1)[0] !== boardUrlPrefix);
      const stored = map[String(windowId)];
      returnTargetTabId.current = (stored !== undefined ? regularTabs.find(tab => tab.id === stored) : undefined)?.id
        ?? [...regularTabs].sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0))[0]?.id;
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

    const stops = [
      listenEvents([chrome.tabs?.onAttached], (tabId, { newWindowId }) => {
        if (boardTabId.current !== undefined && tabId === boardTabId.current && newWindowId >= 0) {
          boardWindowId.current = newWindowId;
          void refreshReturnTarget();
        }
      }),
      listenEvents([chrome.tabs?.onRemoved, chrome.tabs?.onCreated, chrome.tabs?.onActivated], () => { void refreshReturnTarget(); }),
      listenEvents([chrome.storage?.onChanged], (changes, area) => {
        if (area === 'session' && lastSidePanelTabsStorageKey in changes) {
          void refreshReturnTarget(parseLastSidePanelTabs(changes[lastSidePanelTabsStorageKey]?.newValue));
        }
      }),
    ];
    return () => { active = false; for (const stop of stops) stop(); };
  }, []);

  const dispatchChecked = (message: Record<string, unknown>) => {
    void sendRuntimeMessage(message).then(reply => { if (!reply?.ok) throw new Error(reply?.error); })
      .catch(() => cbRef.current.onOpenError());
  };

  function returnToSidePanelView() {
    cbRef.current.onClearFeedback();
    const windowId = boardWindowId.current;
    const currentBoardTabId = boardTabId.current;
    const targetTabId = returnTargetTabId.current;
    if (typeof chrome.sidePanel?.open === 'function' && windowId !== undefined) {
      if (targetTabId !== undefined && targetTabId !== currentBoardTabId) {
        enableSidePanelForTab(targetTabId);
        void chrome.sidePanel.open({ tabId: targetTabId }).catch(() => {
          enableSidePanelForTab(currentBoardTabId);
          return chrome.sidePanel.open({ windowId });
        }).catch(() => {});
      } else {
        enableSidePanelForTab(currentBoardTabId);
        void chrome.sidePanel.open({ windowId }).catch(() => {});
      }
    }
    dispatchChecked({ type: 'DOTMARK_RETURN_TO_SIDEPANEL', windowId, boardTabId: currentBoardTabId, targetTabId });
  }

  function openNote(item: Item) {
    noteTrigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    cbRef.current.onClearFeedback();
    const windowId = boardWindowId.current;
    const currentBoardTabId = boardTabId.current;
    if (typeof chrome.sidePanel?.open === 'function' && windowId !== undefined && item.url && item.deletedAt === null) {
      void setPendingNotePanel({ itemId: item.id, url: item.url, canonicalKey: item.canonicalKey, windowId, at: Date.now() });
      enableSidePanelForTab(currentBoardTabId);
      const openTab = sendRuntimeMessage<{ tabId?: number; windowId?: number }>({
        type: 'DOTMARK_OPEN_NOTE', itemId: item.id, windowId, boardTabId: currentBoardTabId,
      });
      let openPanel: Promise<void>;
      try { openPanel = Promise.resolve(chrome.sidePanel.open({ windowId })); }
      catch (error) { openPanel = Promise.reject(error); }
      void Promise.allSettled([openPanel, openTab]).then(([panelResult, tabResult]) => {
        if (panelResult.status === 'rejected') {
          void clearPendingNotePanel(item.id);
          cbRef.current.onOpenFallbackNote(item.id);
        } else if (tabResult.status !== 'fulfilled' || !tabResult.value?.ok) {
          void clearPendingNotePanel(item.id);
          cbRef.current.onOpenError();
        }
      });
      return;
    }
    cbRef.current.onOpenFallbackNote(item.id);
  }

  return {
    returnToSidePanelView,
    openItem: (item: Item) => { cbRef.current.onClearFeedback(); dispatchChecked({ type: 'DOTMARK_OPEN_ITEM', itemId: item.id }); },
    openUrl: (url: string) => {
      const safe = webUrl(url)?.href;
      if (!safe) { cbRef.current.onOpenError(); return; }
      void chrome.tabs.create({ url: safe }).catch(() => cbRef.current.onOpenError());
    },
    openNote,
    closeNote: () => { cbRef.current.onCloseFallbackNote(); window.setTimeout(() => noteTrigger.current?.focus(), 0); },
  };
}

function NavButton({ active, className, count, icon, label, drop, dashboardDrop, dropTarget, onClick }: {
  active: boolean; className?: string; count?: number; icon: ReactNode; label: string;
  drop?: string; dashboardDrop?: boolean; dropTarget?: boolean; onClick: () => void;
}) {
  return (
    <button type="button" className={className ? `board-nav-item ${className}` : 'board-nav-item'}
      aria-current={active ? 'page' : undefined} onClick={onClick}
      data-project-drop={drop} data-dashboard-drop={dashboardDrop ? '' : undefined} data-drop-target={dropTarget || undefined}>
      {icon}<span>{label}</span>{count !== undefined && <span className="board-nav-count">{count}</span>}
    </button>
  );
}

export function BoardSidebar({
  inert, aiVerified, aiMode, aiLoading = false, aiAssignedCountsByProject, aiVirtualFolders, aiRemainingInboxCount = 0, selectedAiFolderId,
  aiBookmarkFolders, aiBookmarkPlan, aiBookmarkConsentGranted = true, selectedAiBookmarkFolderId,
  privateBookmarkFolderIds, privateProjectIds, privacyLocked = false, onLockedFolderExpand,
  view, section, category, showingDashboard, projectId, projects,
  activeItemCount, activeCounts, dragProject, projectDragOrder, projectDragSource, bookmarkRoots, selectedBookmarkFolder,
  bookmarkBarId, words, locale, messages: t, shared, onReturnToSidePanel, onChangeAiMode, onChangeView, onChangeSection,
  onSelectProject, onSelectAiFolder, onStartProjectDrag, onSelectBookmarkFolder, onSelectAiBookmarkFolder,
  onShowDirectoryMenu, onStartCreate,
}: {
  inert: boolean; aiVerified: boolean; aiMode: boolean; aiLoading?: boolean;
  aiAssignedCountsByProject?: ReadonlyMap<string, number>; aiVirtualFolders?: readonly AiBoardLensVirtualFolder[];
  aiRemainingInboxCount?: number;
  selectedAiFolderId?: string;
  aiBookmarkFolders?: readonly AiBookmarkLensFolderInput[]; aiBookmarkPlan?: AiBookmarkLensPlan | null;
  aiBookmarkConsentGranted?: boolean;
  selectedAiBookmarkFolderId?: string;
  privateBookmarkFolderIds?: ReadonlySet<string>;
  privateProjectIds?: ReadonlySet<string>;
  privacyLocked?: boolean;
  onLockedFolderExpand?: (folderId: string, folderTitle: string, afterUnlock: () => void) => void;
  view: BoardView; section: BoardSection; category: BoardCategory;
  showingDashboard: boolean; projectId?: string; projects: Project[]; activeItemCount: number;
  activeCounts: BoardActiveCounts; dragProject: string | symbol | null | undefined;
  projectDragOrder?: Map<string, number>; projectDragSource?: string;
  bookmarkRoots?: chrome.bookmarks.BookmarkTreeNode[]; selectedBookmarkFolder?: string; bookmarkBarId?: string;
  words: string[]; locale: Language; messages: BoardMessages; shared: SharedMessages;
  onReturnToSidePanel: () => void; onChangeAiMode: (next: boolean) => void;
  onChangeView: (view: BoardView) => void; onChangeSection: (section: BoardSection) => void;
  onSelectProject: (category: BoardCategory) => void; onSelectAiFolder?: (folderId: string) => void;
  onStartProjectDrag: (event: ReactPointerEvent<HTMLButtonElement>, projectId: string) => void;
  onSelectBookmarkFolder: (id?: string) => void; onSelectAiBookmarkFolder?: (folderId: string) => void;
  onShowDirectoryMenu: (event: MouseEvent<HTMLButtonElement> | KeyboardEvent<HTMLButtonElement>, target: DirectoryTarget) => void;
  onStartCreate: () => void;
}) {
  const lensT = boardAiLensMessages[locale];
  const aiButtonDisabled = !aiVerified || aiLoading;
  return (
    <aside className="board-sidebar liquid-glass-panel" aria-label={t.library} inert={inert}>
      <div className="board-sidebar-content">
        <div className="board-brand">
          <span className="board-brand-mark"><span className="dotmark-logo" aria-hidden="true" /></span>
          <h1>DotMark</h1>
          <button type="button" className="board-return-button" aria-label={t.returnToSidePanel}
            title={t.returnToSidePanel} onClick={onReturnToSidePanel}><SidePanelIcon /></button>
        </div>
        <div className="board-mode-switch" data-testid="board-mode-switch" role="group" aria-label={lensT.modeSwitchLabel}>
          <button
            type="button"
            data-testid="board-mode-classic"
            aria-pressed={!aiMode}
            onClick={() => onChangeAiMode(false)}
          >
            {lensT.modeClassic}
          </button>
          <button
            type="button"
            data-testid="board-mode-ai"
            aria-pressed={aiMode}
            disabled={aiButtonDisabled}
            title={!aiVerified ? lensT.toggleLockedTooltip : lensT.toggleTooltip}
            onClick={() => onChangeAiMode(true)}
          >
            <PopupIcon name="auto_awesome" />
            <span>{lensT.modeAi}</span>
          </button>
        </div>
        <div className="board-view-switch" role="group" aria-label={shared.collectionViews}>
          <button type="button" aria-pressed={view === 'boards'} onClick={() => onChangeView('boards')}>{t.viewBoards}</button>
          <button type="button" aria-pressed={view === 'bookmarks'} onClick={() => onChangeView('bookmarks')}>{t.viewFavorites}</button>
        </div>
        <nav className="board-navigation">
          {view === 'boards' ? <>
            <NavButton active={showingDashboard && !selectedAiFolderId} icon={<DashboardIcon />} label={t.dashboard} count={activeCounts.dashboardCount}
              drop={aiMode ? undefined : 'dashboard'} dashboardDrop={!aiMode} dropTarget={!aiMode && dragProject === DASHBOARD_DROP}
              onClick={() => onSelectProject('dashboard')} />
            {(!aiMode || aiRemainingInboxCount > 0) && (
              <NavButton active={section === 'active' && !selectedAiFolderId && category === null} icon={<PopupIcon name="inbox" />} label={t.inbox}
                count={aiMode ? aiRemainingInboxCount : activeCounts.inboxCount}
                drop={aiMode ? undefined : 'inbox'} dropTarget={!aiMode && dragProject === null} onClick={() => onSelectProject(null)} />
            )}
            <NavButton active={section === 'active' && !selectedAiFolderId && category === 'all'} className="board-all-projects"
              icon={<PopupIcon name="description" />} label={t.allProjects} count={activeItemCount} onClick={() => onSelectProject('all')} />
            <div className="board-project-tree">
              {projects.map(project => {
                const isPrivate = Boolean(privateProjectIds?.has(project.id));
                const projectLocked = Boolean(privacyLocked && isPrivate);
                const disableProjectDrag = aiMode || projectLocked;
                const target: DirectoryTarget = isPrivate
                  ? { kind: 'project', id: project.id, title: project.name, isPrivate: true }
                  : { kind: 'project', id: project.id, title: project.name };
                const baseCount = activeCounts.byProject.get(project.id) ?? 0;
                const aiAdded = aiMode && !isPrivate ? (aiAssignedCountsByProject?.get(project.id) ?? 0) : 0;
                const displayCount = baseCount + aiAdded;
                const buttonTitle = isPrivate
                  ? `${project.description || project.name} · ${t.privateBoardTooltip}`
                  : (project.description || project.name);
                return (
                  <div key={project.id} data-project-row-id={project.id} style={projectDragOrder ? { order: projectDragOrder.get(project.id) } : undefined}>
                    <button type="button" className="board-nav-item" title={buttonTitle}
                      data-ai-added={aiAdded > 0 || undefined}
                      data-private-folder={isPrivate || undefined}
                      aria-current={section === 'active' && !selectedAiFolderId && projectId === project.id ? 'page' : undefined}
                      aria-haspopup={aiMode ? undefined : 'menu'} aria-keyshortcuts={aiMode ? undefined : 'Shift+F10'}
                      onContextMenu={aiMode ? undefined : event => onShowDirectoryMenu(event, target)}
                      onKeyDown={aiMode ? undefined : event => onShowDirectoryMenu(event, target)}
                      onClick={() => onSelectProject({ projectId: project.id })}
                      data-project-drop={disableProjectDrag ? undefined : project.id}
                      onPointerDown={disableProjectDrag ? undefined : event => onStartProjectDrag(event, project.id)}
                      data-project-order-id={project.id} data-directory-placeholder={projectDragSource === project.id || undefined}
                      data-drop-target={!disableProjectDrag && dragProject === project.id || undefined}>
                      <PopupIcon name={project.icon || 'folder'} /><span>{project.name}</span>
                      <span className="board-nav-trailing">
                        {isPrivate && <LockIcon className="board-private-lock-icon" />}
                        {aiAdded > 0 && <span className="ai-bookmark-added-badge">+{aiAdded}</span>}
                        <span className="board-nav-count">{displayCount}</span>
                      </span>
                    </button>
                  </div>
                );
              })}
              {aiMode && aiVirtualFolders && aiVirtualFolders.map(folder => (
                <div key={folder.id} data-ai-folder-row-id={folder.id}>
                  <button
                    type="button"
                    className="board-nav-item"
                    data-ai-folder="true"
                    data-ai-folder-id={folder.id}
                    aria-current={section === 'active' && selectedAiFolderId === folder.id ? 'page' : undefined}
                    title={folder.reason || folder.name}
                    onClick={() => onSelectAiFolder?.(folder.id)}
                  >
                    <AiFolderIcon />
                    <span>{folder.name}</span>
                    <span className="board-nav-count">{folder.itemIds.length}</span>
                  </button>
                </div>
              ))}
            </div>
          </> : aiMode ? (
            <BoardAiBookmarkSidebar
              roots={bookmarkRoots}
              existingFolders={aiBookmarkFolders ?? []}
              plan={aiBookmarkPlan ?? null}
              consentGranted={aiBookmarkConsentGranted}
              selectedFolderId={selectedBookmarkFolder}
              selectedAiFolderId={selectedAiBookmarkFolderId}
              privateFolderIds={privateBookmarkFolderIds}
              privateTooltip={t.privateFolderTooltip}
              privacyLocked={privacyLocked}
              onLockedFolderExpand={onLockedFolderExpand}
              active={section === 'active'}
              locale={locale}
              expandLabel={t.expandFolder}
              collapseLabel={t.collapseFolder}
              onSelectOverview={() => onSelectBookmarkFolder(undefined)}
              onSelectFolder={id => onSelectBookmarkFolder(id)}
              onSelectAiFolder={id => onSelectAiBookmarkFolder?.(id)}
            />
          ) : (
            <BoardBookmarkSidebar roots={bookmarkRoots} selectedFolder={selectedBookmarkFolder} active={section === 'active'}
              words={words} locale={locale} privateFolderIds={privateBookmarkFolderIds} privateTooltip={t.privateFolderTooltip}
              privacyLocked={privacyLocked} onLockedFolderExpand={onLockedFolderExpand}
              onSelectFolder={onSelectBookmarkFolder}
              barLabel={t.bookmarkBar} newFolderLabel={t.newFolder}
              onCreateFolder={bookmarkBarId ? onStartCreate : undefined}
              expandLabel={t.expandFolder} collapseLabel={t.collapseFolder}
              onFolderContextMenu={(event, folder) => onShowDirectoryMenu(event, { ...folder, kind: 'bookmark' })}
              onFolderMenuKeyDown={(event, folder) => onShowDirectoryMenu(event, { ...folder, kind: 'bookmark' })} />
          )}
          {!aiMode && (
            <button type="button" className="board-new-project" disabled={view === 'bookmarks' && !bookmarkBarId} onClick={onStartCreate}>
              <span className="board-plus" aria-hidden="true">+</span>{view === 'boards' ? t.newBoard : t.newFolder}
            </button>
          )}
        </nav>
      </div>
      <div className="board-sidebar-footer">
        <NavButton active={section === 'archive'} icon={<PopupIcon name="folder" />} label={t.archive} onClick={() => onChangeSection('archive')} />
        <NavButton active={section === 'trash'} icon={<PopupIcon name="delete" />} label={t.trash} onClick={() => onChangeSection('trash')} />
        <a href="options.html" className="board-nav-item"><SettingsIcon /><span>{t.settings}</span></a>
      </div>
    </aside>
  );
}
