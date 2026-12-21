import { liveQuery } from 'dexie';
import {
  useCallback, useDeferredValue, useEffect, useEffectEvent, useMemo, useRef, useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { restoreTrashedBookmark, trashBrowserBookmark } from '../core/bookmark-trash';
import {
  archiveSavedPages, changeSettings, moveSavedPage, pageOriginPattern, removeItemNoteAnchor, resolveItemNoteConflict,
  restoreSavedPage, restoreTrashedPageToInbox, saveItemNote, sortSavedPages, trashSavedPage, updateSavedPage, webUrl,
  type PageCaptureMetadata,
} from '../core/db/library';
import type { Item, Note, NoteAnchor, Sort, Theme } from '../core/db/types';
import { canonicalKey, youtubeThumbnailUrls } from '../core/lateron/url';
import {
  clearPendingNotePanel, isFreshPendingNote, matchesPendingNoteWindow, noteSplitTabsStorageKey,
  parseNoteSplitTabs, pendingNoteStorageKey, readNoteSplitTabs, readPendingNotePanel,
  type NoteSplitTabMap, type PendingNotePanel,
} from '../core/note-split';
import { matchesItemWords, tokenizeQuery } from '../core/search';
import {
  detectAvailableUpdate, getAvailableUpdate, loadUpdateChannel, LOCAL_UPDATE_POLL_INTERVAL_MS,
  triggerLocalHotUpgrade, UPDATE_FOCUS_COOLDOWN_MS, type AvailableUpdateInfo,
} from '../core/update';
import { boardDragOrder, useBoardCardDrag } from './board-drag';
import {
  BrowserBookmarks, bookmarkFolderOptions, bookmarkFolderPathById, bookmarkFolderPathsForKey,
  editableBookmarkFolderOptions, findCurrentBookmark, type BrowserBookmarkItem,
} from './browser-bookmarks';
import {
  matchesBoardCategory, toBookmarkTrashInput, updateBrowserBookmark, useActiveItems,
  useCurrentPageState, useItemNote, useItemNotePresence, useLibraryMeta, useSettingsDocumentSync,
  type BoardCategory,
} from './library-hooks';
import { browserLanguage, messages, sidePanelSortModes } from './messages';
import { PopupBookmarkEditDialog, PopupBookmarkFolderDialog, PopupDeleteDialog, PopupEditDialog, PopupNoteView, PopupRestoreDialog } from './popup-panels';
import { Cover, DashboardIcon, PopupIcon, PopupPinCard, SourceMark, sourceLabel } from './popup-parts';
import { PureNotePanel } from './pure-note-panel';
import { hasAllSitePermissions, requestAllSitePermissions, shouldRequestSiteAccess } from './site-permissions';

type Reply<T> = { ok: true; data: T } | { ok: false; error: string };
type Feedback = { text: string; error?: boolean; restoreId?: string; restoreBookmarkId?: string };
type Modal =
  | { item: Item; kind: 'edit' | 'delete' | 'restore-trashed' | 'restore-archived' }
  | { bookmark: BrowserBookmarkItem; kind: 'edit-bookmark' | 'delete-bookmark' };
type PreviewMetadata = PageCaptureMetadata & { canReadPage: boolean };
type Preview = { key: string; tabId: number; metadata: PreviewMetadata };

const EMPTY_SAVED_MAP = new Map<string, Item>();
const INITIAL_VISIBLE_CARDS = 40;
const VISIBLE_CARDS_BATCH = 40;

function scheduleFrame(callback: () => void) {
  if (typeof requestAnimationFrame === 'function') {
    const id = requestAnimationFrame(callback);
    return () => cancelAnimationFrame(id);
  }
  const id = globalThis.setTimeout(callback, 0);
  return () => globalThis.clearTimeout(id);
}

function windowPatterns(tabs: chrome.tabs.Tab[]) {
  const patterns = new Set<string>();
  for (const tab of tabs) {
    const origin = pageOriginPattern(tab.url);
    if (origin) patterns.add(origin);
  }
  return [...patterns];
}

function sameActiveTab(a: chrome.tabs.Tab | undefined, b: chrome.tabs.Tab | undefined) {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.id === b.id
    && a.windowId === b.windowId
    && a.url === b.url
    && a.pendingUrl === b.pendingUrl
    && a.title === b.title
    && a.favIconUrl === b.favIconUrl
    && a.status === b.status;
}

function useActiveTab() {
  const [tab, setTab] = useState<chrome.tabs.Tab>();
  useEffect(() => {
    let request = 0;
    let activeTab: chrome.tabs.Tab | undefined;
    let activeTabId: number | undefined;
    let activeWindowId: number | undefined;
    const refresh = () => {
      const current = ++request;
      void chrome.tabs.query({ active: true, currentWindow: true }).then(result => {
        if (current !== request) return;
        const next = result.find(row => row.active) ?? result[0];
        activeTabId = next?.id;
        activeWindowId = next?.windowId;
        if (sameActiveTab(activeTab, next)) return;
        activeTab = next;
        setTab(next);
      }).catch(() => {
        if (current !== request) return;
        activeTabId = undefined;
        activeWindowId = undefined;
        if (activeTab === undefined) return;
        activeTab = undefined;
        setTab(undefined);
      });
    };
    const onUpdated: Parameters<typeof chrome.tabs.onUpdated.addListener>[0] = (tabId, info, updatedTab) => {
      if (!info.url && !info.title && !info.favIconUrl && info.status !== 'complete') return;
      if (updatedTab?.active === false) return;
      if (activeTabId !== undefined && tabId !== activeTabId) return;
      if (updatedTab?.windowId !== undefined && activeWindowId !== undefined && updatedTab.windowId !== activeWindowId) return;
      refresh();
    };
    const onActivated: Parameters<typeof chrome.tabs.onActivated.addListener>[0] = info => {
      if (activeWindowId !== undefined && info?.windowId !== undefined && info.windowId !== activeWindowId) return;
      refresh();
    };
    const onRemoved: Parameters<typeof chrome.tabs.onRemoved.addListener>[0] = tabId => {
      if (activeTabId !== undefined && tabId !== activeTabId) return;
      refresh();
    };
    const onAttached: Parameters<typeof chrome.tabs.onAttached.addListener>[0] = (_tabId, info) => {
      if (activeWindowId !== undefined && info?.newWindowId !== undefined && info.newWindowId !== activeWindowId) return;
      refresh();
    };
    const onDetached: Parameters<typeof chrome.tabs.onDetached.addListener>[0] = tabId => {
      if (activeTabId !== undefined && tabId !== activeTabId) return;
      refresh();
    };
    refresh();
    window.addEventListener('focus', refresh);
    chrome.tabs.onActivated?.addListener(onActivated);
    chrome.tabs.onRemoved?.addListener(onRemoved);
    chrome.tabs.onAttached?.addListener(onAttached);
    chrome.tabs.onDetached?.addListener(onDetached);
    chrome.tabs.onUpdated?.addListener(onUpdated);
    return () => {
      request++;
      window.removeEventListener('focus', refresh);
      chrome.tabs.onActivated?.removeListener(onActivated);
      chrome.tabs.onRemoved?.removeListener(onRemoved);
      chrome.tabs.onAttached?.removeListener(onAttached);
      chrome.tabs.onDetached?.removeListener(onDetached);
      chrome.tabs.onUpdated?.removeListener(onUpdated);
    };
  }, []);
  return tab;
}

const draftKey = (key: string) => `dotmark.popup.note.${key}`;

function useAvailableUpdate() {
  const [availableUpdate, setAvailableUpdateState] = useState<AvailableUpdateInfo | null>(null);
  const [updating, setUpdating] = useState(false);
  const lastCheckAtRef = useRef(0);

  useEffect(() => {
    let active = true;
    const check = async (force: boolean) => {
      const now = Date.now();
      if (!force && now - lastCheckAtRef.current < UPDATE_FOCUS_COOLDOWN_MS) return;
      lastCheckAtRef.current = now;
      try {
        const result = await detectAvailableUpdate({ now });
        if (active) setAvailableUpdateState(result);
      } catch {
        // Passive update checks must never disrupt side panel interactions.
      }
    };

    const subscription = liveQuery(() => getAvailableUpdate()).subscribe({
      next: value => {
        if (active) setAvailableUpdateState(value);
      },
      error: () => {},
    });

    void check(true);

    const onFocus = () => { void check(false); };
    const onVisibility = () => {
      if (document.visibilityState !== 'hidden') void check(false);
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibility);

    const timer = globalThis.setInterval(() => {
      if (document.visibilityState === 'hidden') return;
      void loadUpdateChannel().then(channel => {
        if (channel === 'local') void check(true);
      }).catch(() => {});
    }, LOCAL_UPDATE_POLL_INTERVAL_MS);

    return () => {
      active = false;
      subscription.unsubscribe();
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibility);
      globalThis.clearInterval(timer);
    };
  }, []);

  async function applyUpdate() {
    if (!availableUpdate || updating) return;
    if (availableUpdate.channel === 'local' || availableUpdate.readyToReload) {
      setUpdating(true);
      try {
        await triggerLocalHotUpgrade({
          targetVersion: availableUpdate.nextVersion,
          targetBuildId: availableUpdate.nextBuildId,
          reopenSettings: false,
        });
      } catch {
        setUpdating(false);
      }
      return;
    }
    try {
      await chrome.tabs.create({ url: chrome.runtime.getURL('options.html#updates') });
    } catch {
      // Ignore tab creation errors.
    }
  }

  return { availableUpdate, updating, applyUpdate };
}

export function Collection() {
  const settings = useSettingsDocumentSync();
  const { availableUpdate, updating, applyUpdate } = useAvailableUpdate();
  const [stage2Ready, setStage2Ready] = useState(false);
  const [listFailed, setListFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [preview, setPreview] = useState<Preview>();
  const [feedback, setFeedback] = useState<Feedback>();
  const [saving, setSaving] = useState(false);
  const [allSitesGranted, setAllSitesGranted] = useState(false);
  const [noteMode, setNoteMode] = useState(false);
  const [noteSplitTabs, setNoteSplitTabs] = useState<NoteSplitTabMap>({});
  const [pendingNote, setPendingNote] = useState<PendingNotePanel>();
  const [collectionView, setCollectionView] = useState<'boards' | 'bookmarks'>('boards');
  const [reordering, setReordering] = useState(false);
  const [moving, setMoving] = useState(false);
  const [drafts, setDrafts] = useState(new Map<string, string>());
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<BoardCategory>('dashboard');
  const [visibleState, setVisibleState] = useState<{ key: string; count: number }>({
    key: '',
    count: INITIAL_VISIBLE_CARDS,
  });
  const [selectedProject, setSelectedProject] = useState<{ key: string; id: string | null }>();
  const [browserBookmark, setBrowserBookmark] = useState<{ key: string; id: string; parentId?: string }>();
  const [bookmarkRoots, setBookmarkRoots] = useState<chrome.bookmarks.BookmarkTreeNode[]>();
  const [bookmarkState, setBookmarkState] = useState<'loading' | 'permission' | 'error' | 'ready'>('loading');
  const [bookmarkDialog, setBookmarkDialog] = useState<{
    key: string;
    title: string;
    url: string;
    roots: chrome.bookmarks.BookmarkTreeNode[];
  }>();
  const [menu, setMenu] = useState<'actions'>();
  const [modal, setModal] = useState<Modal>();
  const search = useRef<HTMLInputElement>(null);
  const quickCategoryRail = useRef<HTMLDivElement>(null);
  const categoryRail = useRef<HTMLDivElement>(null);
  const draftVersions = useRef(new Map<string, number>());
  const focusSearch = useRef(false);
  const quickCategoryDrag = useRef<{ id: number; x: number; scroll: number }>(undefined);
  const categoryDrag = useRef<{ id: number; x: number; scroll: number }>(undefined);
  const noteTabsRevisionRef = useRef(0);
  const windowIdRef = useRef<number | undefined>(undefined);
  const syncedCategoryRef = useRef<{ key: string; projectId: string | null; inDashboard: boolean }>(undefined);
  const currentUrlRef = useRef('');
  const tab = useActiveTab();
  const windowId = tab?.windowId;
  const tabId = tab?.id;
  const currentUrl = webUrl(tab?.url || tab?.pendingUrl)?.href ?? '';
  const currentKey = canonicalKey(currentUrl);
  windowIdRef.current = windowId;
  currentUrlRef.current = currentUrl;
  const boundNote = tabId !== undefined ? noteSplitTabs[String(tabId)] : undefined;
  const pendingMatchesTab = Boolean(
    pendingNote
    && isFreshPendingNote(pendingNote)
    && matchesPendingNoteWindow(pendingNote, windowId)
    && (!currentKey || pendingNote.canonicalKey === currentKey),
  );
  const splitNoteItemId = boundNote?.itemId ?? (pendingMatchesTab ? pendingNote?.itemId : undefined);
  const bookmarkedView = collectionView === 'bookmarks';
  const boardListActive = !noteMode && !bookmarkedView && !splitNoteItemId;

  useEffect(() => scheduleFrame(() => setStage2Ready(true)), []);

  const handleItemsSuccess = useCallback(() => setListFailed(false), []);
  const handleItemsError = useCallback(() => setListFailed(true), []);
  const meta = useLibraryMeta({ enabled: !splitNoteItemId, retry });
  const currentPage = useCurrentPageState(currentUrl, { enabled: !splitNoteItemId, retry });
  const splitNoteState = useItemNote(splitNoteItemId, { enabled: Boolean(splitNoteItemId), retry });
  const activeItems = useActiveItems({
    enabled: stage2Ready && !splitNoteItemId,
    retry,
    onSuccess: handleItemsSuccess,
    onError: handleItemsError,
  });
  const noteIds = useItemNotePresence(undefined, {
    enabled: stage2Ready && boardListActive,
    retry,
  });

  const current = currentPage.current;
  const noteOwner = currentPage.noteOwner;
  const metadata = preview?.key === currentKey && preview?.tabId === tabId ? preview?.metadata : undefined;
  const needsCover = Boolean(current && !current.coverUrl && !current.coverEdited);
  const projects = useMemo(() => meta?.projects ?? [], [meta?.projects]);
  const projectChoice = selectedProject?.key === currentKey ? selectedProject?.id : undefined;
  const projectId = projectChoice !== undefined ? projectChoice : current?.projectId ?? null;
  const note = currentPage.note;
  const locale = settings?.language ?? browserLanguage();
  const sort = settings?.defaultSort ?? 'custom';
  const bookmarkQuickMode = bookmarkedView && !noteMode;
  const currentBrowserBookmark = currentKey && browserBookmark?.key === currentKey ? browserBookmark : undefined;
  const currentAdded = bookmarkQuickMode ? Boolean(currentBrowserBookmark) : Boolean(current);
  const aiClassificationEnabled = Boolean(meta?.aiConfigured && settings?.aiFeatures.autoClassify && currentKey);
  const t = messages[locale];
  const mac = /Mac/i.test(navigator.platform);
  const shortcut = mac ? '⌘' : 'Ctrl+';
  const pinGhostRef = useRef<HTMLDivElement>(null);
  const pinGhostFrameRef = useRef<{ left: number; top: number; width: number } | undefined>(undefined);
  const drag = useBoardCardDrag({
    axis: 'vertical',
    ignoreSelector: 'input, textarea, select, .pin-actions, .pin-reorder, .pin-note-button, .pin-note-card',
    onReorder: (ids, target, direction) => moveByDrag(ids[0]!, target, direction),
    onDragMove: frame => {
      const left = frame.cardLeft;
      const top = frame.y - frame.offsetY;
      pinGhostFrameRef.current = { left, top, width: frame.cardWidth };
      if (pinGhostRef.current) {
        pinGhostRef.current.style.transform = `translate3d(${left}px, ${top}px, 0)`;
        pinGhostRef.current.style.width = `${frame.cardWidth}px`;
      }
    },
  });

  useEffect(() => {
    let stale = false;
    const syncPermissions = () => {
      void hasAllSitePermissions().then(granted => {
        if (!stale) setAllSitesGranted(granted);
      });
    };
    syncPermissions();
    chrome.permissions?.onAdded?.addListener(syncPermissions);
    chrome.permissions?.onRemoved?.addListener(syncPermissions);
    return () => {
      stale = true;
      chrome.permissions?.onAdded?.removeListener(syncPermissions);
      chrome.permissions?.onRemoved?.removeListener(syncPermissions);
    };
  }, []);

  useEffect(() => {
    let stale = false;
    const initialRevision = noteTabsRevisionRef.current;
    void readNoteSplitTabs().then(bindings => {
      if (!stale && noteTabsRevisionRef.current === initialRevision) setNoteSplitTabs(bindings);
    });
    void readPendingNotePanel(windowIdRef.current).then(pending => {
      if (!stale && pending) setPendingNote(pending);
    });

    const onStorageChanged: Parameters<typeof chrome.storage.onChanged.addListener>[0] = (changes, area) => {
      if (area !== 'session') return;
      if (noteSplitTabsStorageKey in changes) {
        noteTabsRevisionRef.current += 1;
        setNoteSplitTabs(parseNoteSplitTabs(changes[noteSplitTabsStorageKey]?.newValue));
      }
      if (pendingNoteStorageKey in changes) {
        const nextPending = changes[pendingNoteStorageKey]?.newValue;
        if (isFreshPendingNote(nextPending) && matchesPendingNoteWindow(nextPending, windowIdRef.current)) {
          setPendingNote(nextPending);
        } else if (nextPending === undefined) {
          setPendingNote(undefined);
        }
      }
    };

    const onMessage: Parameters<typeof chrome.runtime.onMessage.addListener>[0] = (message, sender) => {
      if (sender.id !== chrome.runtime.id) return;
      const activeWindowId = windowIdRef.current;
      if (message?.type === 'DOTMARK_CLOSE_SIDE_PANEL') {
        if (message.windowId === undefined || activeWindowId === undefined || message.windowId === activeWindowId) {
          window.close();
        }
        return;
      }
      if (message?.type !== 'DOTMARK_OPEN_NOTE_PANEL') return;
      if (message.windowId !== undefined && activeWindowId !== undefined && message.windowId !== activeWindowId) return;
      const itemId = typeof message.itemId === 'string' ? message.itemId : undefined;
      const key = typeof message.canonicalKey === 'string' ? message.canonicalKey : '';
      const targetWindow = typeof message.windowId === 'number' ? message.windowId : activeWindowId;
      if (typeof message.tabId === 'number' && itemId && key && targetWindow !== undefined) {
        noteTabsRevisionRef.current += 1;
        setNoteSplitTabs(previous => ({
          ...previous,
          [String(message.tabId)]: {
            tabId: message.tabId,
            windowId: targetWindow,
            itemId,
            url: currentUrlRef.current || previous[String(message.tabId)]?.url || '',
            canonicalKey: key,
            boundAt: Date.now(),
          },
        }));
        setPendingNote(undefined);
        void clearPendingNotePanel(itemId);
      } else if (itemId && key) {
        setPendingNote({
          itemId,
          url: currentUrlRef.current || key,
          canonicalKey: key,
          windowId: targetWindow,
          at: Date.now(),
        });
      }
    };

    chrome.storage?.onChanged?.addListener(onStorageChanged);
    chrome.runtime?.onMessage?.addListener(onMessage);
    return () => {
      stale = true;
      chrome.storage?.onChanged?.removeListener(onStorageChanged);
      chrome.runtime?.onMessage?.removeListener(onMessage);
    };
  }, []);

  useEffect(() => {
    if (windowId === undefined) return;
    void chrome.runtime?.sendMessage?.({ type: 'DOTMARK_SIDE_PANEL_READY', windowId }).catch(() => {});
  }, [windowId]);

  useEffect(() => {
    if (!pendingNote) return;
    const boundMatches = boundNote?.itemId === pendingNote.itemId;
    const wrongWindow = !matchesPendingNoteWindow(pendingNote, windowId);
    const wrongTab = Boolean(currentKey && pendingNote.canonicalKey !== currentKey);
    const expired = !isFreshPendingNote(pendingNote);
    if (boundMatches || wrongWindow || wrongTab || expired) {
      setPendingNote(undefined);
      if (boundMatches || expired) void clearPendingNotePanel(pendingNote.itemId);
    }
  }, [pendingNote, boundNote?.itemId, windowId, currentKey]);

  useEffect(() => {
    if (!currentPage.ready) return;
    if (!current || !currentKey) {
      syncedCategoryRef.current = undefined;
      return;
    }
    const prev = syncedCategoryRef.current;
    const { projectId } = current;
    const inDashboard = current.inDashboard === true;
    if (prev?.key === currentKey && prev.projectId === projectId && prev.inDashboard === inDashboard) return;
    syncedCategoryRef.current = { key: currentKey, projectId, inDashboard };
    setCategory(inDashboard ? 'dashboard' : projectId === null ? null : { projectId });
  }, [currentPage.ready, currentKey, current]);

  useEffect(() => {
    const activeChip = categoryRail.current?.querySelector<HTMLButtonElement>('button[aria-pressed="true"]');
    activeChip?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [category]);

  useEffect(() => {
    if (!currentKey || tabId === undefined || current?.coverUrl || current?.coverEdited) return;
    let sequence = 0;
    function refresh() {
      const request = ++sequence;
      void (chrome.runtime.sendMessage({
        type: 'DOTMARK_PREVIEW_CURRENT', tabId, url: currentUrl, windowId,
      }) as Promise<Reply<PreviewMetadata>>).then(result => {
        if (request === sequence && result?.ok && currentKey && tabId !== undefined) {
          setPreview({ key: currentKey, tabId, metadata: result.data });
        }
      }).catch(() => {});
    }
    const onMessage: Parameters<typeof chrome.runtime.onMessage.addListener>[0] = (message, sender) => {
      if (sender.id === chrome.runtime.id && message?.type === 'DOTMARK_REFRESH_PAGE_PREVIEW' && message.tabId === tabId) {
        setPreview(previous => previous?.tabId === tabId && previous.key === currentKey && !previous.metadata.canReadPage
          ? undefined : previous);
        refresh();
      }
    };
    chrome.runtime.onMessage.addListener(onMessage);
    refresh();
    return () => {
      sequence++;
      chrome.runtime.onMessage.removeListener(onMessage);
    };
  }, [currentKey, currentUrl, current?.coverUrl, current?.coverEdited, tabId, tab?.status, windowId]);

  useEffect(() => {
    if (!noteMode || !currentKey) return;
    let stale = false;
    const cachedKey = draftKey(currentKey);
    void chrome.storage.session.get(cachedKey).then(result => {
      const draft: unknown = result[cachedKey];
      if (!stale && typeof draft === 'string') {
        setDrafts(previous => previous.has(currentKey) ? previous : new Map(previous).set(currentKey, draft));
      }
    }).catch(() => {});
    return () => { stale = true; };
  }, [noteMode, currentKey]);

  useEffect(() => {
    if (!feedback) return;
    const timer = window.setTimeout(() => setFeedback(undefined), 5200);
    return () => window.clearTimeout(timer);
  }, [feedback]);

  useEffect(() => {
    if (!noteMode && focusSearch.current) {
      search.current?.focus();
      focusSearch.current = false;
    }
  }, [noteMode]);

  const handleShortcut = useEffectEvent((event: KeyboardEvent) => {
    if (event.defaultPrevented || event.isComposing || !(event.metaKey || event.ctrlKey)
      || event.altKey || event.shiftKey || modal || bookmarkDialog || splitNoteItemId) return;
    const key = event.key.toLowerCase();
    if (key === 'k') {
      event.preventDefault();
      if (noteMode) {
        focusSearch.current = true;
        setNoteMode(false);
      } else search.current?.focus();
    }
    if (key === 's') {
      event.preventDefault();
      if (!event.repeat && !currentAdded) primaryAction();
    }
  });

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => handleShortcut(event);
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, []);

  useEffect(() => {
    if (!menu) return;
    function closeOutside(event: PointerEvent) {
      if (event.target instanceof Element && !event.target.closest(`[data-menu-scope="${menu}"]`)) setMenu(undefined);
    }
    window.addEventListener('pointerdown', closeOutside);
    return () => window.removeEventListener('pointerdown', closeOutside);
  }, [menu]);

  useEffect(() => {
    const rails = [quickCategoryRail.current, categoryRail.current].filter(
      (rail): rail is HTMLDivElement => Boolean(rail),
    );
    if (!rails.length) return;
    const listeners = rails.map(rail => {
      function wheel(event: WheelEvent) {
        if (event.ctrlKey || event.shiftKey || Math.abs(event.deltaX) >= Math.abs(event.deltaY)) return;
        const position = rail.scrollLeft;
        rail.scrollLeft += event.deltaY * (event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : 1);
        if (rail.scrollLeft !== position) event.preventDefault();
      }
      rail.addEventListener('wheel', wheel, { passive: false });
      return () => rail.removeEventListener('wheel', wheel);
    });
    return () => { for (const stop of listeners) stop(); };
  }, [noteMode, bookmarkedView]);

  function requestCoverAccess() {
    if (!shouldRequestSiteAccess({
      allSitesGranted,
      hasCover: Boolean(noteOwner?.coverUrl),
      coverEdited: Boolean(noteOwner?.coverEdited),
      canReadPage: Boolean(metadata?.canReadPage),
      previewCoverUrl: metadata?.coverUrl ?? '',
      hasMetadata: Boolean(metadata),
      needsCover,
      hasWebUrl: Boolean(currentUrl),
    })) {
      return Promise.resolve(true);
    }

    // Chrome requires asking directly from the Save or Repair button's user gesture.
    return requestAllSitePermissions().then(granted => {
      if (granted) setAllSitesGranted(true);
      return granted;
    });
  }

  async function savePage() {
    if (saving || !currentUrl || (current && !needsCover)) return;
    if (!current && currentKey) {
      if (currentPage.trashed) {
        setModal({ item: currentPage.trashed, kind: 'restore-trashed' });
        return;
      }
      if (currentPage.archived) {
        setModal({ item: currentPage.archived, kind: 'restore-archived' });
        return;
      }
    }
    setSaving(true);
    setFeedback(undefined);
    try {
      const hasAccess = await requestCoverAccess();
      const reply = await chrome.runtime.sendMessage({
        type: 'DOTMARK_SAVE_CURRENT', tabId, url: currentUrl, windowId, projectId: current ? undefined : projectChoice,
        repairCover: needsCover,
      }) as Reply<{ count: number; coverUrl: string }>;
      if (!reply?.ok) throw new Error(reply?.error);
      if (current) {
        const text = reply.data.coverUrl ? t.coverRepaired : hasAccess ? t.noCoverFound : t.coverAccessDenied;
        setFeedback({ text });
      } else {
        setFeedback({ text: hasAccess || reply.data.coverUrl ? t.saved(reply.data.count) : t.savedLimited(reply.data.count) });
      }
    } catch {
      setFeedback({ text: t.saveFailed, error: true });
    } finally {
      setSaving(false);
    }
  }

  async function toggleBrowserBookmark() {
    if (saving || !currentUrl || !currentKey) return;
    setSaving(true);
    setFeedback(undefined);
    try {
      if (currentBrowserBookmark) {
        const [node] = await chrome.bookmarks.get(currentBrowserBookmark.id).catch(() => []);
        const [parent] = node?.parentId ? await chrome.bookmarks.get(node.parentId).catch(() => []) : [];
        if (node?.url) {
          const trashed = await trashBrowserBookmark({
            id: node.id,
            parentId: node.parentId ?? '1',
            parentTitle: parent?.title ?? '',
            index: node.index ?? 0,
            title: node.title || node.url,
            url: node.url,
            dateAdded: node.dateAdded,
          });
          setBrowserBookmark(undefined);
          setFeedback({ text: t.bookmarkRemoved, restoreBookmarkId: trashed?.id });
          return;
        }
        await chrome.bookmarks.remove(currentBrowserBookmark.id);
        setBrowserBookmark(undefined);
        setFeedback({ text: t.bookmarkRemoved });
        return;
      }
      const permission: chrome.permissions.Permissions = { permissions: ['bookmarks'] };
      if (!await chrome.permissions.contains(permission)
        && !await chrome.permissions.request(permission)) return;
      const roots = await chrome.bookmarks.getTree();
      const existing = findCurrentBookmark(roots, currentKey);
      if (existing) {
        setBrowserBookmark({ key: currentKey, id: existing.id, parentId: existing.parentId });
        return;
      }
      setBookmarkDialog({
        key: currentKey, title: tab?.title || sourceLabel(currentUrl), url: currentUrl, roots,
      });
    } catch {
      setFeedback({ text: t.bookmarkFailed, error: true });
    } finally {
      setSaving(false);
    }
  }

  async function createBookmark(folderId: string) {
    if (!bookmarkDialog || bookmarkDialog.key !== currentKey) throw new Error('STALE_PAGE');
    const created = await chrome.bookmarks.create({
      parentId: folderId, title: bookmarkDialog.title, url: bookmarkDialog.url,
    });
    if (!bookmarkRoots) setBookmarkRoots(bookmarkDialog.roots.flatMap(root => root.children ?? []));
    setBrowserBookmark({ key: bookmarkDialog.key, id: created.id, parentId: created.parentId ?? folderId });
    setFeedback({ text: t.bookmarkAdded });
  }

  function primaryAction() {
    if (bookmarkedView && !noteMode) {
      void toggleBrowserBookmark();
    } else if (current) {
      if (saving) return;
      setSaving(true);
      void removeItem(current).catch(() => setFeedback({ text: t.saveFailed, error: true }))
        .finally(() => setSaving(false));
    } else {
      void savePage();
    }
  }

  function classifyCurrent() {
    const suggestion = current?.aiSuggestion?.projectId;
    if (suggestion && projects.some(project => project.id === suggestion)) chooseProject(suggestion);
    else setFeedback({ text: t.classifyUnavailable });
  }

  async function saveWindow() {
    setMenu(undefined);
    if (saving) return;
    setSaving(true);
    setFeedback(undefined);
    try {
      const granted = allSitesGranted
        ? true
        : await chrome.tabs.query({ currentWindow: true })
            .then(windowTabs => (windowPatterns(windowTabs).length > 0
              ? requestAllSitePermissions().then(ok => {
                  if (ok) setAllSitesGranted(true);
                  return ok;
                })
              : false))
            .catch(() => false);
      const reply = await chrome.runtime.sendMessage({ type: 'DOTMARK_SAVE_WINDOW', windowId }) as Reply<{ count: number }>;
      if (!reply?.ok) {
        setFeedback({ text: reply?.error === 'NO_WEB_PAGE' ? t.noWebPage : t.saveFailed, error: true });
        return;
      }
      setFeedback({ text: granted ? t.saved(reply.data.count) : t.savedLimited(reply.data.count) });
    } catch {
      setFeedback({ text: t.saveFailed, error: true });
    } finally {
      setSaving(false);
    }
  }

  async function applyProject(id: string | null) {
    if (currentKey) {
      if (current) await updateSavedPage(current.id, { projectId: id });
      setSelectedProject({ key: currentKey, id });
    }
    setMenu(undefined);
  }

  function chooseProject(id: string | null) {
    void applyProject(id).catch(() => setFeedback({ text: t.projectFailed, error: true }));
  }

  function changeTheme(theme: Theme) {
    void changeSettings({ theme }).then(() => setMenu(undefined))
      .catch(() => setFeedback({ text: t.themeFailed, error: true }));
  }

  function changeSort(defaultSort: Sort) {
    void changeSettings({ defaultSort }).then(() => {
      setReordering(false);
      setMenu(undefined);
    }).catch(() => setFeedback({ text: t.sortFailed, error: true }));
  }

  async function moveByDrag(id: string, target: string, direction: 'before' | 'after') {
    setMoving(true);
    try {
      await moveSavedPage(id, target, direction);
    } catch {
      setFeedback({ text: t.sortFailed, error: true });
    } finally {
      setMoving(false);
    }
  }

  function move(item: Item, target: Item, direction: 'before' | 'after') {
    return moveByDrag(item.id, target.id, direction);
  }

  function changeDraft(value: string) {
    if (!currentKey) return;
    draftVersions.current.set(currentKey, (draftVersions.current.get(currentKey) ?? 0) + 1);
    setDrafts(previous => new Map(previous).set(currentKey, value));
    void chrome.storage.session.set({ [draftKey(currentKey)]: value }).catch(() => {});
  }

  const draft = currentKey && (drafts.get(currentKey) ?? note?.handwrittenMd) || '';

  async function saveNote() {
    if (!currentKey || tabId === undefined) return;
    const version = draftVersions.current.get(currentKey);
    const hasAccess = await requestCoverAccess();
    const reply = await chrome.runtime.sendMessage({
      type: 'DOTMARK_SAVE_NOTE', tabId, url: currentUrl, windowId, projectId: projectChoice,
      handwrittenMd: draft, displayMode: note?.displayMode ?? 'text',
    }) as Reply<Note>;
    if (!reply?.ok) throw new Error(reply?.error);
    if (!hasAccess) setFeedback({ text: t.noteSavedWithoutCover });
    if (version === draftVersions.current.get(currentKey)) {
      currentPage.setNote(reply.data);
      setDrafts(previous => {
        const next = new Map(previous);
        next.delete(currentKey);
        return next;
      });
      void chrome.storage.session.remove(draftKey(currentKey)).catch(() => {});
    }
  }

  async function captureAnchor(targetItemId?: string) {
    const reply = await chrome.runtime.sendMessage({
      type: 'DOTMARK_CAPTURE_ANCHOR',
      ...(targetItemId ? { itemId: targetItemId } : { tabId, url: currentUrl, projectId: projectChoice }),
      windowId,
    }) as Reply<{ item: Item; note: Note; anchor: NoteAnchor }>;
    if (!reply?.ok) throw new Error(reply?.error || 'CAPTURE_FAILED');
    if (targetItemId && targetItemId === splitNoteItemId) {
      splitNoteState.setNote(reply.data.note);
    } else {
      currentPage.setNote(reply.data.note);
    }
    return reply.data;
  }

  async function jumpToAnchor(anchor: NoteAnchor, targetItemId?: string, targetUrl?: string) {
    const reply = await chrome.runtime.sendMessage({
      type: 'DOTMARK_JUMP_TO_ANCHOR',
      itemId: targetItemId,
      url: targetUrl,
      anchor,
      windowId,
    }) as Reply<{ mode: string; tier: string; degraded: boolean }>;
    if (!reply?.ok) throw new Error(reply?.error || 'CAPTURE_FAILED');
    return reply.data;
  }

  async function removeAnchor(targetItemId: string, blockId: string, forSplitNote = false) {
    const updated = await removeItemNoteAnchor(targetItemId, blockId);
    if (!updated) return;
    if (forSplitNote) splitNoteState.setNote(updated);
    else currentPage.setNote(updated);
    void chrome.runtime?.sendMessage?.({ type: 'DOTMARK_LIBRARY_CHANGED' }).catch(() => {});
  }

  function openBoard(releaseNoteTabId?: number) {
    setFeedback(undefined);
    void (chrome.runtime.sendMessage({
      type: 'DOTMARK_OPEN_BOARD',
      windowId,
      ...(releaseNoteTabId === undefined ? {} : { releaseNoteTabId }),
    }) as Promise<Reply<void>>)
      .then(reply => { if (!reply?.ok) throw new Error(reply?.error); })
      .catch(() => setFeedback({ text: t.openFailed, error: true }));
  }

  function returnFromSplitNote() {
    const releaseId = tabId;
    setPendingNote(undefined);
    void clearPendingNotePanel();
    if (releaseId !== undefined) {
      setNoteSplitTabs(previous => {
        if (!(String(releaseId) in previous)) return previous;
        const next = { ...previous };
        delete next[String(releaseId)];
        return next;
      });
    }
    openBoard(releaseId);
  }

  function open(item: Item) {
    setFeedback(undefined);
    void (chrome.runtime.sendMessage({ type: 'DOTMARK_OPEN_ITEM', itemId: item.id }) as Promise<Reply<unknown>>)
      .then(reply => { if (!reply?.ok) throw new Error(reply?.error); })
      .catch(() => setFeedback({ text: t.openFailed, error: true }));
  }

  function openItemNote(item: Item) {
    setFeedback(undefined);
    if (currentKey && item.canonicalKey === currentKey) {
      setNoteMode(true);
      return;
    }
    void (chrome.runtime.sendMessage({ type: 'DOTMARK_OPEN_ITEM', itemId: item.id }) as Promise<Reply<unknown>>)
      .then(reply => {
        if (!reply?.ok) throw new Error(reply?.error);
        setNoteMode(true);
      })
      .catch(() => setFeedback({ text: t.openFailed, error: true }));
  }

  function openBookmark(url: string) {
    setFeedback(undefined);
    void chrome.tabs.create({ url, windowId }).catch(() => setFeedback({ text: t.openFailed, error: true }));
  }

  function clearSearch() {
    setQuery('');
    search.current?.focus();
  }

  async function removeItem(item: Item) {
    await trashSavedPage(item.id);
    setFeedback({ text: t.removed, restoreId: item.id });
  }

  function restoreItem(id: string) {
    void restoreSavedPage(id).then(() => setFeedback({ text: t.restored }))
      .catch(() => setFeedback({ text: t.restoreFailed, error: true }));
  }

  async function updateBookmark(bookmark: BrowserBookmarkItem, values: { title: string; url: string; parentId?: string }) {
    await updateBrowserBookmark(bookmark, values);
    setFeedback({ text: t.bookmarkUpdated });
  }

  async function removeBookmark(bookmark: BrowserBookmarkItem) {
    const trashed = await trashBrowserBookmark(toBookmarkTrashInput(bookmark));
    if (browserBookmark?.id === bookmark.id) setBrowserBookmark(undefined);
    setFeedback({ text: t.bookmarkRemoved, restoreBookmarkId: trashed?.id });
  }

  function restoreBookmark(id: string) {
    void restoreTrashedBookmark(id).then(() => setFeedback({ text: t.bookmarkRestored }))
      .catch(() => setFeedback({ text: t.bookmarkFailed, error: true }));
  }

  function onKeyDown(event: React.KeyboardEvent) {
    if (event.key === 'Escape' && menu) {
      setMenu(undefined);
      document.querySelector<HTMLElement>(`[data-menu-scope="${menu}"] button`)?.focus();
    }
  }

  function dragRail(
    ref: { current: { id: number; x: number; scroll: number } | undefined },
    event: ReactPointerEvent<HTMLDivElement>,
  ) {
    const state = ref.current;
    if (!state || !event.buttons || event.pointerId !== state.id) return;
    const delta = event.clientX - state.x;
    if (Math.abs(delta) < 5 && !event.currentTarget.hasPointerCapture(state.id)) return;
    event.currentTarget.setPointerCapture(state.id);
    event.currentTarget.scrollLeft = state.scroll - delta;
  }

  const openItemRef = useRef(open);
  openItemRef.current = open;
  const handleOpenItem = useCallback((item: Item) => {
    openItemRef.current(item);
  }, []);
  const openItemNoteRef = useRef(openItemNote);
  openItemNoteRef.current = openItemNote;
  const handleOpenItemNote = useCallback((item: Item) => {
    openItemNoteRef.current(item);
  }, []);
  const handleEditItem = useCallback((item: Item) => {
    setModal({ item, kind: 'edit' });
  }, []);
  const handleDeleteItem = useCallback((item: Item) => {
    setModal({ item, kind: 'delete' });
  }, []);
  const dragStartRef = useRef(drag.start);
  dragStartRef.current = drag.start;
  const handleCardDragPointerDown = useCallback((event: ReactPointerEvent<HTMLElement>, item: Item) => {
    dragStartRef.current(event, item);
  }, []);

  const currentBookmarkFolders = useMemo(() => {
    if (!currentKey || !currentBrowserBookmark) return [];
    const matched = bookmarkFolderPathsForKey(bookmarkRoots ?? [], currentKey);
    if (matched.length > 0) return matched;
    const fallback = bookmarkFolderPathById(bookmarkRoots ?? [], currentBrowserBookmark.parentId);
    return fallback ? [fallback] : [];
  }, [bookmarkRoots, currentKey, currentBrowserBookmark]);
  const bookmarkFolderMessage = bookmarkState === 'loading' ? t.bookmarksLoading
    : bookmarkState === 'permission' ? t.bookmarkFolderPermission
    : bookmarkState === 'error' ? t.bookmarksFailed
    : !currentKey ? t.bookmarkFolderUnavailable
    : t.locateBookmarkUnavailable;
  const deferredQuery = useDeferredValue(query);
  const names = useMemo(
    () => new Map(projects.map(project => [project.id, project.name])),
    [projects],
  );
  const words = useMemo(
    () => tokenizeQuery(deferredQuery, locale),
    [deferredQuery, locale],
  );
  const savedByUrl = useMemo(
    () => (bookmarkedView && activeItems ? new Map(activeItems.map(item => [item.canonicalKey, item])) : EMPTY_SAVED_MAP),
    [bookmarkedView, activeItems],
  );
  const matching = useMemo(() => {
    if (!boardListActive || !activeItems) return undefined;
    return activeItems.filter(item => {
      if (!matchesBoardCategory(item, category)) return false;
      return matchesItemWords(item, words, item.projectId ? names.get(item.projectId) : undefined, locale);
    });
  }, [boardListActive, activeItems, category, words, locale, names]);
  const items = useMemo(
    () => (boardListActive && matching ? sortSavedPages(matching, sort, locale) : undefined),
    [boardListActive, matching, sort, locale],
  );
  const categoryKey = typeof category === 'object' ? (category?.projectId ?? 'inbox') : category;
  const listResetKey = `${categoryKey}|${deferredQuery}|${sort}|${boardListActive}`;
  const effectiveVisibleCount = visibleState.key === listResetKey ? visibleState.count : INITIAL_VISIBLE_CARDS;
  const totalItems = items?.length ?? 0;

  useEffect(() => {
    if (!boardListActive || totalItems <= effectiveVisibleCount) return;
    return scheduleFrame(() => {
      setVisibleState(previous => {
        const currentCount = previous.key === listResetKey ? previous.count : INITIAL_VISIBLE_CARDS;
        const nextCount = Math.min(totalItems, currentCount + VISIBLE_CARDS_BATCH);
        return previous.key === listResetKey && previous.count === nextCount
          ? previous
          : { key: listResetKey, count: nextCount };
      });
    });
  }, [boardListActive, listResetKey, effectiveVisibleCount, totalItems]);

  const visibleItems = useMemo(
    () => (items && items.length > effectiveVisibleCount ? items.slice(0, effectiveVisibleCount) : items),
    [items, effectiveVisibleCount],
  );
  const dashboardEmpty = category === 'dashboard' && words.length === 0;
  const selectedCategoryProject = typeof category === 'object' ? category?.projectId : undefined;
  const dragSource = drag.preview && items ? items.findIndex(item => item.id === drag.preview?.id) : -1;
  const coverUrl = current?.coverEdited ? current.coverUrl : current?.coverUrl || metadata?.coverUrl;
  const faviconUrl = current?.faviconUrl || metadata?.faviconUrl || tab?.favIconUrl;
  const title = current?.title || metadata?.title || tab?.title || sourceLabel(currentUrl);
  const currentNotePreview = useMemo(() => {
    if (!note || note.deletedAt !== null) return '';
    const raw = note.handwrittenMd.trim() || note.aiSummaryMd.trim();
    if (raw) {
      const firstLine = raw.split('\n').map(line => line.trim()).find(Boolean) ?? '';
      return firstLine.replace(/^(?:#{1,6}\s+|>\s+|[-*]\s+)/, '').replace(/[*`]/g, '').trim() || raw;
    }
    const firstAnchor = note.anchors[0];
    return firstAnchor ? (firstAnchor.point || firstAnchor.exactQuote || firstAnchor.heading || '') : '';
  }, [note]);
  const hasCurrentNote = Boolean(currentUrl && currentNotePreview);
  const currentCardInBoardList = Boolean(
    boardListActive
    && hasCurrentNote
    && currentKey
    && visibleItems?.some(item => item.canonicalKey === currentKey),
  );

  if (splitNoteItemId) {
    return (
      <PureNotePanel
        key={splitNoteItemId}
        note={splitNoteState.note}
        messages={t}
        onBack={returnFromSplitNote}
        onSave={async (handwrittenMd, displayMode) => {
          const saved = await saveItemNote(splitNoteItemId, { handwrittenMd, displayMode });
          splitNoteState.setNote(saved);
          return saved;
        }}
        onResolveConflict={async (handwrittenMd, displayMode) => {
          const saved = await resolveItemNoteConflict(splitNoteItemId, { handwrittenMd, displayMode });
          if (saved) splitNoteState.setNote(saved);
          return saved;
        }}
        onCaptureAnchor={() => captureAnchor(splitNoteItemId)}
        onJumpAnchor={anchor => jumpToAnchor(anchor, splitNoteItemId, splitNoteState.note?.sourceUrl || currentUrl)}
        onRemoveAnchor={blockId => removeAnchor(splitNoteState.note?.itemId ?? splitNoteItemId, blockId, true)}
      />
    );
  }

  return (
    <div className="popup-shell" onKeyDown={onKeyDown}>
      <div className="popup-header-wrap">
        <header className="popup-header liquid-glass-panel">
          <div className="popup-brand" data-menu-scope="actions">
            <button type="button" className="popup-brand-tile" aria-label={t.actions} title={t.actions}
              aria-expanded={menu === 'actions'} onClick={() => setMenu(menu === 'actions' ? undefined : 'actions')}>
              <span className="dotmark-logo" aria-hidden="true" />
            </button>
            <h1>DotMark</h1>
            {availableUpdate && (
              <button
                type="button"
                className="popup-update-pill"
                data-testid="sidepanel-update-button"
                disabled={updating}
                title={t.updateAvailableTitle(availableUpdate.nextVersion)}
                aria-label={t.updateAvailableTitle(availableUpdate.nextVersion)}
                onClick={() => void applyUpdate()}
              >
                <span className="popup-update-dot reading-glow-dot" aria-hidden="true" />
                <span>{updating ? t.updatingNow : t.updateAvailableBadge}</span>
              </button>
            )}
            {menu === 'actions' && <div className="popup-menu popup-brand-menu liquid-glass-panel">
              <button className="popup-menu-option" type="button" onClick={() => void saveWindow()}>
                <PopupIcon name="library_add" />{t.saveWindow}
              </button>
              {!noteMode && <>
                <p className="popup-menu-group">{t.sorting}</p>
                {sidePanelSortModes.map(mode => <button className="popup-menu-option" key={mode} type="button"
                  data-sort={mode} aria-pressed={sort === mode} onClick={() => changeSort(mode)}>
                  {bookmarkedView && mode === 'custom' ? t.browserOrder : t.sortOptions[mode]}
                </button>)}
                {!bookmarkedView && sort === 'custom' && (reordering || (items?.length ?? 0) > 1) &&
                  <button className="popup-menu-option" type="button" data-action="reorder" onClick={() => {
                    setReordering(value => !value);
                    setMenu(undefined);
                  }}>
                    <PopupIcon name="swap_vert" />{reordering ? t.doneReordering : t.reorder}
                  </button>}
              </>}
              <p className="popup-menu-group">{t.appearance}</p>
              {(['system', 'light', 'dark'] as const).map((theme, index) => (
                <button className="popup-menu-option" key={theme} type="button"
                  aria-pressed={(settings?.theme ?? 'system') === theme} onClick={() => changeTheme(theme)}>
                  <PopupIcon name={['contrast', 'light_mode', 'dark_mode'][index] ?? 'contrast'} />
                  {t.themeOptions[theme]}
                </button>
              ))}
            </div>}
          </div>
          <div className="popup-header-actions">
            {!currentCardInBoardList && (
              <button className="popup-icon-button" type="button" aria-label={t.note} title={t.note}
                aria-pressed={noteMode} onClick={() => setNoteMode(value => !value)}>
                <PopupIcon name="description" />
                {hasCurrentNote && <span className="popup-note-dot" aria-label={t.hasNote} />}
              </button>
            )}
            <button className="popup-icon-button" type="button" aria-label={t.board} title={t.board} onClick={() => openBoard()}>
              <PopupIcon name="open_in_full" />
            </button>
          </div>
        </header>
      </div>

      <main className="popup-main">
        <section className="quick-save" aria-label={t.quickSave}>
          <div className="quick-save-card liquid-glass-panel">
            <div className="quick-save-photo">
              <Cover key={`${currentUrl}|${coverUrl}`} variant="quick" url={currentUrl} coverUrl={coverUrl}
                coverEdited={current?.coverEdited} faviconUrl={faviconUrl} />
              <span className="quick-save-scrim" aria-hidden="true" />
              {currentUrl && <div className="quick-save-source" title={webUrl(currentUrl)?.hostname}>
                <SourceMark key={`${currentUrl}|${faviconUrl}`} url={currentUrl} faviconUrl={faviconUrl} />
                <span>{sourceLabel(currentUrl)}</span>
              </div>}
              <div className="quick-save-title"><span>{currentUrl ? title : t.unavailable}</span></div>
              <button className="quick-save-add" type="button" data-saved={currentAdded} disabled={!currentUrl || saving}
                aria-keyshortcuts={currentAdded ? undefined : mac ? 'Meta+s' : 'Control+s'} onClick={primaryAction}>
                {saving ? t.saving : currentAdded ? t.alreadySaved : bookmarkQuickMode ? t.addBookmark : t.addBoard}
                {currentAdded ? <PopupIcon name="check" /> : !saving && <kbd>{shortcut}S</kbd>}
              </button>
            </div>
            <div className="quick-classification">
              {bookmarkQuickMode
                ? currentBookmarkFolders.length > 0
                  ? <div className="quick-bookmark-folders" aria-label={t.bookmarkFolder}>
                      {currentBookmarkFolders.map(path => (
                        <span className="quick-bookmark-folder" key={path} title={path}>
                          <PopupIcon name="folder" />
                          <span>{path}</span>
                        </span>
                      ))}
                    </div>
                  : <div className="quick-bookmark-status" title={bookmarkFolderMessage}>
                      <PopupIcon name="folder_open" />
                      <span>{bookmarkFolderMessage}</span>
                    </div>
                : <>
                    <button className="popup-classify liquid-glass-card" type="button" aria-label={t.classify}
                      disabled={!aiClassificationEnabled} onClick={classifyCurrent}>
                      <PopupIcon name="auto_awesome" />{t.classify}
                    </button>
                    <div className="popup-chips" ref={quickCategoryRail}
                      onPointerDown={event => {
                        if (event.pointerType === 'mouse') quickCategoryDrag.current = {
                          id: event.pointerId, x: event.clientX, scroll: event.currentTarget.scrollLeft,
                        };
                      }}
                      onPointerMove={event => dragRail(quickCategoryDrag, event)}
                      onPointerUp={() => { quickCategoryDrag.current = undefined; }}
                      onPointerCancel={() => { quickCategoryDrag.current = undefined; }}>
                      {projects.map(project => <button className="popup-chip" key={project.id} type="button"
                        aria-pressed={projectId === project.id} disabled={!currentKey} onClick={() => chooseProject(project.id)}>
                        {project.name}
                      </button>)}
                    </div>
                  </>}
            </div>
          </div>
        </section>

        {!noteMode && <form className="popup-search" role="search" onSubmit={event => { event.preventDefault(); }}>
          <input className="liquid-glass-card" type="search" ref={search} value={query}
            placeholder={bookmarkedView ? t.bookmarksSearch : t.search}
            aria-label={bookmarkedView ? t.bookmarks : t.searchLabel} aria-keyshortcuts={mac ? 'Meta+k' : 'Control+k'}
            onChange={event => setQuery(event.currentTarget.value)} />
          {query
            ? <button type="button" className="popup-search-clear" aria-label={t.clearSearch} title={t.clearSearch} onClick={clearSearch}>
                <PopupIcon name="close" />
              </button>
            : <kbd aria-hidden="true">{shortcut}K</kbd>}
          <button type="submit" className="popup-search-submit" aria-label={t.submitSearch} title={t.submitSearch}><PopupIcon name="search" /></button>
        </form>}

        {noteMode
          ? <PopupNoteView key={currentKey ?? 'empty'} locale={locale} value={draft} savedValue={note?.handwrittenMd ?? ''}
              hasSavedNote={Boolean(note)} anchors={note?.anchors} onChange={changeDraft} saved={Boolean(current)}
              pageAvailable={Boolean(currentKey)} onSave={saveNote}
              onCaptureAnchor={() => captureAnchor()}
              onJumpAnchor={anchor => jumpToAnchor(anchor, current?.id, currentUrl)}
              onRemoveAnchor={(note?.itemId ?? current?.id ?? currentPage.noteOwner?.id)
                ? blockId => removeAnchor((note?.itemId ?? current?.id ?? currentPage.noteOwner?.id)!, blockId)
                : undefined} />
          : <section className="popup-collections" aria-label={t.collection}>
              <div className="popup-view-switch" role="group" aria-label={t.collectionViews}>
                <button type="button" aria-pressed={!bookmarkedView} onClick={() => setCollectionView('boards')}>{t.projectBoards}</button>
                <button type="button" aria-pressed={bookmarkedView} onClick={() => setCollectionView('bookmarks')}>{t.bookmarks}</button>
              </div>
              {bookmarkedView
                ? <BrowserBookmarks locale={locale} messages={t} saved={savedByUrl} words={words} sort={sort}
                    currentKey={currentKey} onClear={clearSearch} onOpen={openBookmark}
                    onRootsChange={setBookmarkRoots}
                    onStateChange={setBookmarkState}
                    onEditBookmark={bookmark => setModal({ bookmark, kind: 'edit-bookmark' })}
                    onDeleteBookmark={bookmark => setModal({ bookmark, kind: 'delete-bookmark' })}
                    onCurrentBookmarkChange={setBrowserBookmark}
                    onError={() => setFeedback({ text: t.sortFailed, error: true })} />
                : <>
                  <div className="popup-chips popup-categories" ref={categoryRail}
                    onPointerDown={event => {
                      if (event.pointerType === 'mouse') categoryDrag.current = {
                        id: event.pointerId, x: event.clientX, scroll: event.currentTarget.scrollLeft,
                      };
                    }}
                    onPointerMove={event => dragRail(categoryDrag, event)} onPointerUp={() => { categoryDrag.current = undefined; }}
                    onPointerCancel={() => { categoryDrag.current = undefined; }}>
                    <button className="popup-chip" type="button" aria-pressed={category === 'dashboard'}
                      onClick={() => setCategory('dashboard')}><DashboardIcon />{t.dashboard}</button>
                    <button className="popup-chip" type="button" aria-pressed={category === 'all'}
                      onClick={() => setCategory('all')}>{t.all}</button>
                    <button className="popup-chip" type="button" aria-pressed={category === null}
                      onClick={() => setCategory(null)}>{t.inbox}</button>
                    {projects.map(project => <button className="popup-chip" key={project.id} type="button"
                      aria-pressed={selectedCategoryProject === project.id}
                      onClick={() => setCategory({ projectId: project.id })}>{project.name}</button>)}
                  </div>
                  <div className="pin-list" ref={drag.grid} data-dragging={drag.preview?.placeholder || undefined}>
                    {listFailed && <div className="popup-empty liquid-glass-card">
                      <p role="status">{t.listFailed}</p>
                      <button className="popup-classify" onClick={() => { setListFailed(false); setRetry(value => value + 1); }}>{t.retry}</button>
                    </div>}
                    {!activeItems && !listFailed && <p className="popup-empty liquid-glass-card" role="status">{t.loading}</p>}
                    {items?.length === 0 && !listFailed && <div className="popup-empty liquid-glass-card">
                      {category === 'dashboard' ? <DashboardIcon /> : <PopupIcon name="inbox" />}
                      <strong>{dashboardEmpty ? t.emptyDashboard : words.length || category !== 'all' ? t.noResults : t.emptyTitle}</strong>
                      {dashboardEmpty ? <>
                        <p>{t.dashboardHint}</p>
                        <button type="button" className="popup-classify" onClick={() => setCategory('all')}>{t.all}</button>
                      </> : words.length || category !== 'all'
                        ? <button type="button" className="popup-classify" onClick={() => {
                            if (category !== 'dashboard') setCategory('all');
                            clearSearch();
                          }}>{t.clearSearch}</button>
                        : <p>{t.emptyHint}</p>}
                    </div>}
                    {visibleItems?.map((item, index) => {
                      const before = items?.[index - 1];
                      const after = items?.[index + 1];
                      const isCurrent = Boolean(currentKey && item.canonicalKey === currentKey);
                      const itemHasNote = noteIds.has(item.id) || (isCurrent && hasCurrentNote);
                      return <PopupPinCard key={item.id} item={item} locale={locale} messages={t}
                        current={isCurrent}
                        hasNote={itemHasNote}
                        notePreview={isCurrent && hasCurrentNote ? currentNotePreview : undefined}
                        onOpen={handleOpenItem}
                        onOpenNote={handleOpenItemNote}
                        onEdit={handleEditItem} onDelete={handleDeleteItem}
                        draggable={sort === 'custom' && !reordering && !moving}
                        order={drag.preview && dragSource >= 0 && items
                          ? boardDragOrder(index, dragSource, Math.min(drag.preview.slot, items.length - 1)) : undefined}
                        dragPlaceholder={Boolean(drag.preview?.placeholder && drag.preview.id === item.id)}
                        onDragPointerDown={handleCardDragPointerDown}
                        reorder={reordering && sort === 'custom' ? {
                          busy: moving,
                          before: before && (() => void move(item, before, 'before')),
                          after: after && (() => void move(item, after, 'after')),
                        } : undefined} />;
                    })}
                  </div>
                </>}
            </section>}
      </main>
      {feedback && <div className="popup-feedback liquid-glass-panel" data-error={Boolean(feedback.error)}>
        <span role="status">{feedback.text}</span>
        {feedback.restoreId && <button type="button" onClick={() => restoreItem(feedback.restoreId!)}>{t.undo}</button>}
        {feedback.restoreBookmarkId && <button type="button" onClick={() => restoreBookmark(feedback.restoreBookmarkId!)}>{t.undo}</button>}
      </div>}
      {bookmarkDialog && <PopupBookmarkFolderDialog key={bookmarkDialog.key} title={bookmarkDialog.title} locale={locale}
        folders={bookmarkFolderOptions(bookmarkDialog.roots)} onClose={() => setBookmarkDialog(undefined)}
        onConfirm={createBookmark} />}
      {modal?.kind === 'edit' && <PopupEditDialog key={modal.item.id} item={modal.item} projects={projects} locale={locale} onClose={() => setModal(undefined)}
        coverCandidates={Array.from(new Set([
          ...(current?.id === modal.item.id && metadata?.coverUrl ? [metadata.coverUrl] : []),
          ...youtubeThumbnailUrls(modal.item.url),
        ]))} onSave={values => updateSavedPage(modal.item.id, values)} />}
      {modal?.kind === 'delete' && <PopupDeleteDialog key={modal.item.id} item={modal.item} locale={locale}
        onClose={() => setModal(undefined)} onConfirm={() => removeItem(modal.item)} />}
      {(modal?.kind === 'restore-trashed' || modal?.kind === 'restore-archived') && <PopupRestoreDialog key={modal.item.id}
        item={modal.item} locale={locale} source={modal.kind === 'restore-trashed' ? 'trash' : 'archive'}
        onClose={() => setModal(undefined)} onConfirm={async () => {
          if (modal.kind === 'restore-trashed') await restoreTrashedPageToInbox(modal.item.id);
          else await archiveSavedPages([modal.item.id], false);
          setFeedback({ text: t.restored });
        }} />}
      {modal?.kind === 'edit-bookmark' && <PopupBookmarkEditDialog key={modal.bookmark.id} bookmark={modal.bookmark}
        folders={editableBookmarkFolderOptions(bookmarkRoots ?? [])} locale={locale}
        onClose={() => setModal(undefined)} onSave={values => updateBookmark(modal.bookmark, values)} />}
      {modal?.kind === 'delete-bookmark' && <PopupDeleteDialog key={modal.bookmark.id} item={modal.bookmark} kind="bookmark" locale={locale}
        onClose={() => setModal(undefined)} onConfirm={() => removeBookmark(modal.bookmark)} />}
      {drag.draggedItem && (
        <div
          ref={pinGhostRef}
          className="pin-drag-ghost liquid-glass-panel"
          style={pinGhostFrameRef.current ? {
            transform: `translate3d(${pinGhostFrameRef.current.left}px, ${pinGhostFrameRef.current.top}px, 0)`,
            width: `${pinGhostFrameRef.current.width}px`,
          } : undefined}
          aria-hidden="true"
        >
          <Cover url={drag.draggedItem.url} coverUrl={drag.draggedItem.coverUrl} coverEdited={drag.draggedItem.coverEdited}
            faviconUrl={drag.draggedItem.faviconUrl} variant="card" />
          <div className="pin-content">
            <h3 className="pin-title">{drag.draggedItem.title}</h3>
            {drag.draggedItem.summary && <p className="pin-summary line-clamp-2">{drag.draggedItem.summary}</p>}
          </div>
        </div>
      )}
    </div>
  );
}
