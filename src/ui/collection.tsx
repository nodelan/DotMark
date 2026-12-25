import {
  useCallback, useDeferredValue, useEffect, useMemo, useRef, useState,
  type PointerEvent as ReactPointerEvent, type RefObject,
} from 'react';
import {
  getAiHealth, getPrivateBookmarkFolderIds, getPrivateProjectIds, isAiActionableErrorCode,
  isAiHealthVerified, isBookmarkFolderPrivate,
} from '../core/ai';
import { restoreTrashedBookmark, trashBrowserBookmark } from '../core/bookmark-trash';
import {
  archiveSavedPages, changeSettings, getAiSecret, getSavedPage, moveSavedPage,
  removeItemNoteAnchor, resolveItemNoteConflict, restoreSavedPage, restoreTrashedPageToInbox, saveItemNote,
  sortSavedPages, trashSavedPage, updateSavedPage, webUrl,
  type PageCaptureMetadata,
} from '../core/db/library';
import type { Item, Note, NoteAnchor, Theme } from '../core/db/types';
import { canonicalKey, youtubeThumbnailUrls } from '../core/lateron/url';
import {
  clearPendingNotePanel, isFreshPendingNote, matchesPendingNoteWindow, noteSplitTabsStorageKey,
  parseNoteSplitTabs, pendingNoteStorageKey, readNoteSplitTabs, readPendingNotePanel,
  type NoteSplitTabMap, type PendingNotePanel,
} from '../core/note-split';
import { filterVisibleBoardItems, lockPrivacyMode, stripLockedPrivateBookmarkNodes } from '../core/privacy-lock';
import { matchesItemWords, tokenizeQuery } from '../core/search';
import { notifyLibraryChanged } from '../core/sync/shared';
import {
  detectAvailableUpdate, getAvailableUpdate, loadUpdateChannel, LOCAL_UPDATE_POLL_INTERVAL_MS,
  triggerLocalHotUpgrade, UPDATE_FOCUS_COOLDOWN_MS, type AvailableUpdateInfo,
} from '../core/update';
import { boardDragOrder, useBoardCardDrag } from './board-drag';
import {
  BrowserBookmarks, bookmarkFolderPathById, bookmarkFolderPathsForKey,
  editableBookmarkFolderOptions, findCurrentBookmark, type BrowserBookmarkItem,
} from './browser-bookmarks';
import {
  formatNotePreview, jumpToNoteAnchor, listenEvents, matchesBoardCategory, requireRuntimeMessage, scheduleFrame,
  sendRuntimeMessage, toBookmarkTrashInput, updateBrowserBookmark, useActiveItems, useAutoDismiss, useBusyTask,
  useCurrentPageState, useGlobalShortcut, useItemNote, useItemNotePresence, useLibraryMeta, useLiveSubscription,
  useMountedRef, useOutsidePointerDismiss, useProgressiveCount, useSettingsDocumentSync, useStableCallback,
  type BoardCategory, type RuntimeReply,
} from './library-hooks';
import { browserLanguage, messages, sidePanelSortModes } from './messages';
import {
  PopupBookmarkEditDialog, PopupBookmarkFolderDialog, PopupDeleteDialog, PopupEditDialog, PopupNoteView,
  PopupRestoreDialog,
} from './popup-panels';
import { Cover, DashboardIcon, FullscreenIcon, isMacPlatform, LockIcon, PopupIcon, PopupPinCard, SourceMark, sourceLabel } from './popup-parts';
import { privacyLockMessages } from './privacy-lock-messages';
import { PrivacyUnlockModal, usePrivacyLockStatus } from './privacy-lock-modal';
import { PureNotePanel } from './pure-note-panel';
import { hasAllSitePermissions, requestAllSitePermissions, shouldRequestSiteAccess } from './site-permissions';

type Feedback = {
  text: string;
  error?: boolean;
  undo?: () => void;
  action?: { label: string; testId?: string; onClick: () => void };
};

function openAiSettingsPage() {
  const url = typeof chrome !== 'undefined' && typeof chrome.runtime?.getURL === 'function'
    ? chrome.runtime.getURL('options.html#ai')
    : 'options.html#ai';
  if (typeof chrome !== 'undefined' && typeof chrome.tabs?.create === 'function') {
    void chrome.tabs.create({ url }).catch(() => {
      void chrome.runtime?.openOptionsPage?.();
    });
    return;
  }
  void chrome.runtime?.openOptionsPage?.();
}
type Modal =
  | { item: Item; kind: 'edit' | 'delete' | 'restore-trashed' | 'restore-archived' }
  | { bookmark: BrowserBookmarkItem; kind: 'edit-bookmark' | 'delete-bookmark' };
type PreviewMetadata = PageCaptureMetadata & { canReadPage: boolean };
type Preview = { key: string; tabId: number; metadata: PreviewMetadata };
type RailDragRef = { current: { id: number; x: number; scroll: number } | undefined };

const EMPTY_SAVED_MAP = new Map<string, Item>();
const INITIAL_VISIBLE_CARDS = 40;
const VISIBLE_CARDS_BATCH = 40;
const THEME_OPTIONS = [['system', 'contrast'], ['light', 'light_mode'], ['dark', 'dark_mode']] as const satisfies readonly (readonly [Theme, string])[];
const draftKey = (key: string) => `dotmark.popup.note.${key}`;

const sameActiveTab = (a: chrome.tabs.Tab | undefined, b: chrome.tabs.Tab | undefined) =>
  a === b || (Boolean(a && b) && a!.id === b!.id && a!.windowId === b!.windowId && a!.url === b!.url
    && a!.pendingUrl === b!.pendingUrl && a!.title === b!.title && a!.favIconUrl === b!.favIconUrl && a!.status === b!.status);

function railDragProps(ref: RailDragRef) {
  const clear = () => { ref.current = undefined; };
  return {
    onPointerDown: (e: ReactPointerEvent<HTMLDivElement>) => {
      if (e.pointerType === 'mouse') ref.current = { id: e.pointerId, x: e.clientX, scroll: e.currentTarget.scrollLeft };
    },
    onPointerMove: (e: ReactPointerEvent<HTMLDivElement>) => {
      const s = ref.current;
      if (!s || !e.buttons || e.pointerId !== s.id) return;
      const delta = e.clientX - s.x;
      if (Math.abs(delta) < 5 && !e.currentTarget.hasPointerCapture(s.id)) return;
      e.currentTarget.setPointerCapture(s.id);
      e.currentTarget.scrollLeft = s.scroll - delta;
    },
    onPointerUp: clear,
    onPointerCancel: clear,
  };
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
        if (!sameActiveTab(activeTab, next)) { activeTab = next; setTab(next); }
      }).catch(() => {
        if (current !== request) return;
        activeTabId = activeWindowId = undefined;
        if (activeTab !== undefined) { activeTab = undefined; setTab(undefined); }
      });
    };
    const matchWin = (winId?: number) => activeWindowId === undefined || winId === undefined || winId === activeWindowId;
    const stops = [
      listenEvents([chrome.tabs.onActivated], info => { if (matchWin(info?.windowId)) refresh(); }),
      listenEvents([chrome.tabs.onRemoved, chrome.tabs.onDetached], (id: number) => { if (activeTabId === undefined || id === activeTabId) refresh(); }),
      listenEvents([chrome.tabs.onAttached], (_id, info) => { if (matchWin(info?.newWindowId)) refresh(); }),
      listenEvents([chrome.tabs.onUpdated], (id, info, updated) => {
        if ((!info.url && !info.title && !info.favIconUrl && info.status !== 'complete') || updated?.active === false
          || (activeTabId !== undefined && id !== activeTabId) || !matchWin(updated?.windowId)) return;
        refresh();
      }),
    ];
    refresh();
    window.addEventListener('focus', refresh);
    return () => { request++; window.removeEventListener('focus', refresh); for (const stop of stops) stop(); };
  }, []);
  return tab;
}

function useAvailableUpdate() {
  const [availableUpdate, setAvailableUpdate] = useState<AvailableUpdateInfo | null>(null);
  const [updating, setUpdating] = useState(false);
  const lastCheckAtRef = useRef(0);
  useLiveSubscription(getAvailableUpdate, [], { onNext: setAvailableUpdate });

  useEffect(() => {
    let active = true;
    const check = async (force: boolean) => {
      const now = Date.now();
      if (!force && now - lastCheckAtRef.current < UPDATE_FOCUS_COOLDOWN_MS) return;
      lastCheckAtRef.current = now;
      try { const result = await detectAvailableUpdate({ now }); if (active) setAvailableUpdate(result); }
      catch { /* Passive update checks must never disrupt side panel interactions. */ }
    };
    void check(true);
    const onFocus = () => { void check(false); };
    const onVisibility = () => { if (document.visibilityState !== 'hidden') void check(false); };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibility);
    const timer = globalThis.setInterval(() => {
      if (document.visibilityState !== 'hidden') void loadUpdateChannel().then(c => { if (c === 'local') void check(true); }).catch(() => {});
    }, LOCAL_UPDATE_POLL_INTERVAL_MS);
    return () => {
      active = false;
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
        await triggerLocalHotUpgrade({ targetVersion: availableUpdate.nextVersion, targetBuildId: availableUpdate.nextBuildId, reopenSettings: false });
      } catch { setUpdating(false); }
      return;
    }
    try { await chrome.tabs.create({ url: chrome.runtime.getURL('options.html#updates') }); } catch { /* Ignore */ }
  }
  return { availableUpdate, updating, applyUpdate };
}

function useHorizontalWheel(refs: readonly RefObject<HTMLDivElement | null>[], deps: readonly unknown[]) {
  useEffect(() => {
    const rails = refs.map(ref => ref.current).filter((rail): rail is HTMLDivElement => Boolean(rail));
    if (!rails.length) return;
    const stops = rails.map(rail => {
      const wheel = (event: WheelEvent) => {
        if (event.ctrlKey || event.shiftKey || Math.abs(event.deltaX) >= Math.abs(event.deltaY)) return;
        const before = rail.scrollLeft;
        rail.scrollLeft += event.deltaY * (event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : 1);
        if (rail.scrollLeft !== before) event.preventDefault();
      };
      rail.addEventListener('wheel', wheel, { passive: false });
      return () => rail.removeEventListener('wheel', wheel);
    });
    return () => { for (const stop of stops) stop(); };
  }, deps);
}

export function Collection() {
  const settings = useSettingsDocumentSync();
  const { availableUpdate, updating, applyUpdate } = useAvailableUpdate();
  const { busy: saving, run: runBusySaving } = useBusyTask();
  const [stage2Ready, setStage2Ready] = useState(false);
  const [listFailed, setListFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [preview, setPreview] = useState<Preview>();
  const [feedback, setFeedback] = useState<Feedback>();
  const [allSitesGranted, setAllSitesGranted] = useState(false);
  const [bookmarksGranted, setBookmarksGranted] = useState(false);
  const [noteMode, setNoteMode] = useState(false);
  const [noteSplitTabs, setNoteSplitTabs] = useState<NoteSplitTabMap>({});
  const [pendingNote, setPendingNote] = useState<PendingNotePanel>();
  const [collectionView, setCollectionView] = useState<'boards' | 'bookmarks'>('boards');
  const [reordering, setReordering] = useState(false);
  const [moving, setMoving] = useState(false);
  const [classifying, setClassifying] = useState(false);
  const [splitAiConfigured, setSplitAiConfigured] = useState(false);
  const [splitNoteMeta, setSplitNoteMeta] = useState<{ itemId: string; ready: boolean; projectId: string | null }>();
  const [splitUnlockOpen, setSplitUnlockOpen] = useState(false);
  const [privateProjectIds, setPrivateProjectIds] = useState<ReadonlySet<string>>(() => new Set());
  const [privateBookmarkFolderIds, setPrivateBookmarkFolderIds] = useState<ReadonlySet<string>>(() => new Set());
  const [pendingUnlock, setPendingUnlock] = useState<
    | { kind: 'category'; projectId: string; targetName: string }
    | { kind: 'bookmark-folder'; folderId: string; targetName: string; onExpand: () => void }
    | { kind: 'choose-project'; projectId: string | null; targetName: string }
    | { kind: 'open-note'; targetName: string }
    | { kind: 'restore-current'; targetName: string }
    | { kind: 'reveal-current'; targetName: string }
  >();
  const { status: privacyLockStatus, locked: isPrivacyLocked } = usePrivacyLockStatus();
  const mountedRef = useMountedRef();
  const [drafts, setDrafts] = useState(new Map<string, string>());
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<BoardCategory>('dashboard');
  const [selectedProject, setSelectedProject] = useState<{ key: string; id: string | null }>();
  const [browserBookmark, setBrowserBookmark] = useState<{ key: string; id: string; parentId?: string; locked?: boolean }>();
  const [bookmarkRoots, setBookmarkRoots] = useState<chrome.bookmarks.BookmarkTreeNode[]>();
  const [bookmarkState, setBookmarkState] = useState<'loading' | 'permission' | 'error' | 'ready'>('loading');
  const [bookmarkDialog, setBookmarkDialog] = useState<{ key: string; title: string; url: string; roots: chrome.bookmarks.BookmarkTreeNode[] }>();
  const [menu, setMenu] = useState<'actions'>();
  const [modal, setModal] = useState<Modal>();

  const search = useRef<HTMLInputElement>(null);
  const quickCategoryRail = useRef<HTMLDivElement>(null);
  const categoryRail = useRef<HTMLDivElement>(null);
  const draftVersions = useRef(new Map<string, number>());
  const focusSearch = useRef(false);
  const quickCategoryDrag: RailDragRef = useRef(undefined);
  const categoryDrag: RailDragRef = useRef(undefined);
  const noteTabsRevisionRef = useRef(0);
  const windowIdRef = useRef<number | undefined>(undefined);
  const syncedCategoryRef = useRef<{ key: string; projectId: string | null; inDashboard: boolean }>(undefined);
  const currentUrlRef = useRef('');
  const pinGhostRef = useRef<HTMLDivElement>(null);
  const pinGhostFrameRef = useRef<{ left: number; top: number; width: number } | undefined>(undefined);

  const tab = useActiveTab();
  const windowId = tab?.windowId;
  const tabId = tab?.id;
  const currentUrl = webUrl(tab?.url || tab?.pendingUrl)?.href ?? '';
  const currentKey = canonicalKey(currentUrl);
  windowIdRef.current = windowId;
  currentUrlRef.current = currentUrl;

  const boundNote = tabId !== undefined ? noteSplitTabs[String(tabId)] : undefined;
  const pendingMatchesTab = Boolean(
    pendingNote && isFreshPendingNote(pendingNote) && matchesPendingNoteWindow(pendingNote, windowId)
    && (!currentKey || pendingNote.canonicalKey === currentKey),
  );
  const splitNoteItemId = boundNote?.itemId ?? (pendingMatchesTab ? pendingNote?.itemId : undefined);
  const bookmarkedView = collectionView === 'bookmarks';
  const boardListActive = !noteMode && !bookmarkedView && !splitNoteItemId;

  useEffect(() => scheduleFrame(() => setStage2Ready(true)), []);

  const handleItemsSuccess = useCallback(() => setListFailed(false), []);
  const handleItemsError = useCallback(() => setListFailed(true), []);
  const meta = useLibraryMeta({ enabled: !splitNoteItemId, retry });
  useLiveSubscription(
    () => Promise.all([
      getPrivateProjectIds().catch(() => []),
      getPrivateBookmarkFolderIds().catch(() => []),
    ]),
    [retry],
    {
      onNext: ([projectIds, folderIds]) => {
        setPrivateProjectIds(new Set(projectIds));
        setPrivateBookmarkFolderIds(new Set(folderIds));
      },
    },
  );
  useLiveSubscription(async () => {
    const [secret, aiHealth, splitItem] = await Promise.all([
      getAiSecret(),
      getAiHealth(),
      splitNoteItemId ? getSavedPage(splitNoteItemId) : Promise.resolve(undefined),
    ]);
    return { ready: isAiHealthVerified(secret, aiHealth), itemId: splitNoteItemId ?? '', projectId: splitItem?.projectId ?? null };
  }, [splitNoteItemId, retry], {
    enabled: Boolean(splitNoteItemId),
    onNext: next => {
      setSplitAiConfigured(prev => (prev === next.ready ? prev : next.ready));
      setSplitNoteMeta(prev => (
        prev?.itemId === next.itemId && prev.ready && prev.projectId === next.projectId
          ? prev
          : { itemId: next.itemId, ready: true, projectId: next.projectId }
      ));
    },
  });
  const currentPage = useCurrentPageState(currentUrl, { enabled: !splitNoteItemId, retry });
  const splitNoteState = useItemNote(splitNoteItemId, { enabled: Boolean(splitNoteItemId), retry });
  const activeItems = useActiveItems({ enabled: stage2Ready && !splitNoteItemId, retry, onSuccess: handleItemsSuccess, onError: handleItemsError });

  const { current, noteOwner, note } = currentPage;
  const splitNoteLoaded = Boolean(splitNoteItemId && splitNoteMeta?.itemId === splitNoteItemId && splitNoteMeta.ready);
  const splitNoteProjectId = splitNoteLoaded ? (splitNoteMeta?.projectId ?? null) : null;
  const splitNoteLocked = Boolean(
    splitNoteItemId && isPrivacyLocked && (!splitNoteLoaded || (splitNoteProjectId && privateProjectIds.has(splitNoteProjectId))),
  );
  const currentItemLocked = Boolean(isPrivacyLocked && current?.projectId && privateProjectIds.has(current.projectId));
  const noteOwnerLocked = Boolean(isPrivacyLocked && noteOwner?.projectId && privateProjectIds.has(noteOwner.projectId));
  const trashedItemLocked = Boolean(isPrivacyLocked && currentPage.trashed?.projectId && privateProjectIds.has(currentPage.trashed.projectId));
  const archivedItemLocked = Boolean(isPrivacyLocked && currentPage.archived?.projectId && privateProjectIds.has(currentPage.archived.projectId));
  const visibleCurrent = currentItemLocked ? undefined : current;
  const noteTargetItemId = note?.itemId ?? current?.id ?? noteOwner?.id;
  const metadata = preview?.key === currentKey && preview?.tabId === tabId ? preview?.metadata : undefined;
  const needsCover = Boolean(visibleCurrent && !visibleCurrent.coverUrl && !visibleCurrent.coverEdited);
  const projects = useMemo(() => meta?.projects ?? [], [meta?.projects]);
  const projectChoice = selectedProject?.key === currentKey ? selectedProject?.id : undefined;
  const projectId = projectChoice !== undefined ? projectChoice : current?.projectId ?? null;
  const visibleProjectId = currentItemLocked ? null : projectId;
  const locale = settings?.language ?? browserLanguage();
  const sort = settings?.defaultSort ?? 'custom';
  const bookmarkQuickMode = bookmarkedView && !noteMode;
  const currentBrowserBookmark = currentKey && browserBookmark?.key === currentKey ? browserBookmark : undefined;
  const currentBrowserBookmarkLocked = Boolean(
    isPrivacyLocked && currentBrowserBookmark && (
      currentBrowserBookmark.locked
      || isBookmarkFolderPrivate(bookmarkRoots, currentBrowserBookmark.parentId, privateBookmarkFolderIds)
    ),
  );
  const currentAdded = bookmarkQuickMode
    ? Boolean(currentBrowserBookmark && !currentBrowserBookmarkLocked)
    : Boolean(visibleCurrent);
  const aiVerified = splitNoteItemId ? splitAiConfigured : Boolean(meta?.aiVerified);
  const currentInPrivateProject = Boolean(
    splitNoteItemId
      ? (splitNoteProjectId && privateProjectIds.has(splitNoteProjectId))
      : (projectId && privateProjectIds.has(projectId)),
  );
  const aiNoteEnabled = Boolean(aiVerified && settings?.aiFeatures.noteGen && !currentInPrivateProject);
  const aiSummaryEnabled = Boolean(aiVerified && settings?.aiFeatures.summary);
  const aiClassificationEnabled = Boolean(meta?.aiVerified && currentKey && !classifying && !currentInPrivateProject && !currentItemLocked);
  const t = messages[locale];
  const privacyT = privacyLockMessages[locale];
  const mac = isMacPlatform();
  const shortcut = mac ? '⌘' : 'Ctrl+';

  const drag = useBoardCardDrag({
    axis: 'vertical',
    ignoreSelector: 'input, textarea, select, .pin-actions, .pin-reorder, .pin-note-button, .pin-note-card',
    onReorder: (ids, target, direction) => moveByDrag(ids[0]!, target, direction),
    onDragMove: frame => {
      const top = frame.y - frame.offsetY;
      pinGhostFrameRef.current = { left: frame.cardLeft, top, width: frame.cardWidth };
      if (pinGhostRef.current) {
        pinGhostRef.current.style.transform = `translate3d(${frame.cardLeft}px, ${top}px, 0)`;
        pinGhostRef.current.style.width = `${frame.cardWidth}px`;
      }
    },
  });

  useEffect(() => {
    let stale = false;
    const sync = () => {
      void hasAllSitePermissions().then(granted => { if (!stale) setAllSitesGranted(granted); });
      void Promise.resolve(chrome.permissions?.contains?.({ permissions: ['bookmarks'] }))
        .then(granted => { if (!stale) setBookmarksGranted(Boolean(granted)); })
        .catch(() => { if (!stale) setBookmarksGranted(false); });
    };
    sync();
    const stop = listenEvents([chrome.permissions?.onAdded, chrome.permissions?.onRemoved], sync);
    return () => { stale = true; stop(); };
  }, []);

  useEffect(() => {
    let stale = false;
    const initialRevision = noteTabsRevisionRef.current;
    void readNoteSplitTabs().then(bindings => { if (!stale && noteTabsRevisionRef.current === initialRevision) setNoteSplitTabs(bindings); });
    void readPendingNotePanel(windowIdRef.current).then(pending => { if (!stale && pending) setPendingNote(pending); });

    const stopStorage = listenEvents([chrome.storage?.onChanged], (changes, area) => {
      if (area !== 'session') return;
      if (noteSplitTabsStorageKey in changes) {
        noteTabsRevisionRef.current += 1;
        setNoteSplitTabs(parseNoteSplitTabs(changes[noteSplitTabsStorageKey]?.newValue));
      }
      if (pendingNoteStorageKey in changes) {
        const nextPending = changes[pendingNoteStorageKey]?.newValue;
        if (isFreshPendingNote(nextPending) && matchesPendingNoteWindow(nextPending, windowIdRef.current)) setPendingNote(nextPending);
        else if (nextPending === undefined) setPendingNote(undefined);
      }
    });
    const stopMessage = listenEvents([chrome.runtime?.onMessage], (message, sender) => {
      if (sender.id !== chrome.runtime.id) return;
      const activeWin = windowIdRef.current;
      const winMatches = message?.windowId === undefined || activeWin === undefined || message.windowId === activeWin;
      if (message?.type === 'DOTMARK_CLOSE_SIDE_PANEL') { if (winMatches) window.close(); return; }
      if (message?.type !== 'DOTMARK_OPEN_NOTE_PANEL' || !winMatches) return;
      const itemId = typeof message.itemId === 'string' ? message.itemId : undefined;
      const key = typeof message.canonicalKey === 'string' ? message.canonicalKey : '';
      const targetWindow = typeof message.windowId === 'number' ? message.windowId : activeWin;
      if (!itemId || !key) return;
      if (typeof message.tabId === 'number' && targetWindow !== undefined) {
        noteTabsRevisionRef.current += 1;
        setNoteSplitTabs(prev => ({
          ...prev,
          [String(message.tabId)]: {
            tabId: message.tabId, windowId: targetWindow, itemId,
            url: currentUrlRef.current || prev[String(message.tabId)]?.url || '', canonicalKey: key, boundAt: Date.now(),
          },
        }));
        setPendingNote(undefined);
        void clearPendingNotePanel(itemId);
      } else {
        setPendingNote({ itemId, url: currentUrlRef.current || key, canonicalKey: key, windowId: targetWindow, at: Date.now() });
      }
    });
    return () => { stale = true; stopStorage(); stopMessage(); };
  }, []);

  useEffect(() => {
    if (windowId !== undefined) void chrome.runtime?.sendMessage?.({ type: 'DOTMARK_SIDE_PANEL_READY', windowId }).catch(() => {});
  }, [windowId]);

  useEffect(() => {
    if (!pendingNote) return;
    const boundMatches = boundNote?.itemId === pendingNote.itemId;
    const expired = !isFreshPendingNote(pendingNote);
    if (boundMatches || expired || !matchesPendingNoteWindow(pendingNote, windowId) || Boolean(currentKey && pendingNote.canonicalKey !== currentKey)) {
      setPendingNote(undefined);
      if (boundMatches || expired) void clearPendingNotePanel(pendingNote.itemId);
    }
  }, [pendingNote, boundNote?.itemId, windowId, currentKey]);

  useEffect(() => {
    if (!currentPage.ready) return;
    if (!current || !currentKey) { syncedCategoryRef.current = undefined; return; }
    if (isPrivacyLocked && current.projectId && privateProjectIds.has(current.projectId)) return;
    const prev = syncedCategoryRef.current;
    const inDashboard = current.inDashboard === true;
    if (prev?.key === currentKey && prev.projectId === current.projectId && prev.inDashboard === inDashboard) return;
    syncedCategoryRef.current = { key: currentKey, projectId: current.projectId, inDashboard };
    setCategory(inDashboard ? 'dashboard' : current.projectId === null ? null : { projectId: current.projectId });
  }, [currentPage.ready, currentKey, current, isPrivacyLocked, privateProjectIds]);

  useEffect(() => {
    if (!isPrivacyLocked) return;
    if (typeof category === 'object' && category !== null && privateProjectIds.has(category.projectId)) {
      setCategory('dashboard');
    }
    if (noteMode && (noteOwnerLocked || currentItemLocked)) {
      setNoteMode(false);
    }
    if (modal) {
      if ('item' in modal && modal.item.projectId && privateProjectIds.has(modal.item.projectId)) {
        setModal(undefined);
      } else if ('bookmark' in modal && isBookmarkFolderPrivate(bookmarkRoots, modal.bookmark.parentId, privateBookmarkFolderIds)) {
        setModal(undefined);
      }
    }
  }, [
    bookmarkRoots, category, currentItemLocked, isPrivacyLocked, modal, noteMode,
    noteOwnerLocked, privateBookmarkFolderIds, privateProjectIds,
  ]);

  useEffect(() => {
    if (!splitNoteLocked) setSplitUnlockOpen(false);
  }, [splitNoteLocked]);

  useEffect(() => {
    categoryRail.current?.querySelector<HTMLButtonElement>('button[aria-pressed="true"]')
      ?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [category]);

  useEffect(() => {
    if (!currentKey || tabId === undefined || current?.coverUrl || current?.coverEdited) return;
    let sequence = 0;
    const refresh = () => {
      const request = ++sequence;
      void sendRuntimeMessage<PreviewMetadata>({ type: 'DOTMARK_PREVIEW_CURRENT', tabId, url: currentUrl, windowId }).then(result => {
        if (request === sequence && result?.ok && currentKey && tabId !== undefined) setPreview({ key: currentKey, tabId, metadata: result.data });
      }).catch(() => {});
    };
    const stop = listenEvents([chrome.runtime?.onMessage], (message, sender) => {
      if (sender.id === chrome.runtime.id && message?.type === 'DOTMARK_REFRESH_PAGE_PREVIEW' && message.tabId === tabId) {
        setPreview(prev => prev?.tabId === tabId && prev.key === currentKey && !prev.metadata.canReadPage ? undefined : prev);
        refresh();
      }
    });
    refresh();
    return () => { sequence++; stop(); };
  }, [currentKey, currentUrl, current?.coverUrl, current?.coverEdited, tabId, tab?.status, windowId]);

  useEffect(() => {
    if (!noteMode || !currentKey || noteOwnerLocked || currentItemLocked) return;
    let stale = false;
    const cachedKey = draftKey(currentKey);
    const startVersion = draftVersions.current.get(currentKey);
    void chrome.storage?.session?.get(cachedKey).then(result => {
      const cached: unknown = result[cachedKey];
      if (!stale && typeof cached === 'string' && draftVersions.current.get(currentKey) === startVersion) {
        setDrafts(previous => previous.has(currentKey) ? previous : new Map(previous).set(currentKey, cached));
      }
    }).catch(() => {});
    return () => { stale = true; };
  }, [noteMode, currentKey, noteOwnerLocked, currentItemLocked]);

  useAutoDismiss(feedback, () => setFeedback(undefined));
  useEffect(() => { if (!noteMode && focusSearch.current) { search.current?.focus(); focusSearch.current = false; } }, [noteMode]);

  useGlobalShortcut(event => {
    if (event.defaultPrevented || event.isComposing || !(event.metaKey || event.ctrlKey)
      || event.altKey || event.shiftKey || modal || bookmarkDialog || splitNoteItemId) return;
    const key = event.key.toLowerCase();
    if (key === 'k') {
      event.preventDefault();
      if (noteMode) { focusSearch.current = true; setNoteMode(false); }
      else search.current?.focus();
    } else if (key === 's') {
      event.preventDefault();
      if (!event.repeat && !currentAdded) primaryAction();
    }
  });

  useOutsidePointerDismiss(Boolean(menu), `[data-menu-scope="${menu}"]`, () => setMenu(undefined));
  useHorizontalWheel([quickCategoryRail, categoryRail], [noteMode, bookmarkedView]);

  const showError = (text: string) => setFeedback({ text, error: true });
  const showAiError = (error: unknown, fallbackText?: string): boolean => {
    const code = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
    if (isAiActionableErrorCode(code)) {
      const text = code === 'AI_QUOTA_EXCEEDED' ? t.aiErrorQuotaExceeded
        : code === 'AI_CONTEXT_TOO_LONG' ? t.aiErrorContextTooLong
        : code === 'AI_AUTH_FAILED' ? t.aiErrorAuthFailed
        : t.aiErrorRateLimited;
      setFeedback({
        text,
        error: true,
        action: { label: t.aiCheckApi, testId: 'ai-error-check-api-btn', onClick: openAiSettingsPage },
      });
      return true;
    }
    if (fallbackText) showError(fallbackText);
    return false;
  };
  const runUndo = (work: () => Promise<unknown>, okText: string, errText: string) => () => {
    void work().then(() => setFeedback({ text: okText })).catch(() => showError(errText));
  };
  const runSaving = (action: () => Promise<void>, errorText: string) => void runBusySaving(action, {
    onStart: () => setFeedback(undefined), onError: () => showError(errorText),
  });

  function requestCoverAccess() {
    if (!shouldRequestSiteAccess({
      allSitesGranted, hasCover: Boolean(noteOwner?.coverUrl), coverEdited: Boolean(noteOwner?.coverEdited),
      canReadPage: Boolean(metadata?.canReadPage), previewCoverUrl: metadata?.coverUrl ?? '',
      hasMetadata: Boolean(metadata), needsCover, hasWebUrl: Boolean(currentUrl),
    })) return Promise.resolve(true);
    return requestAllSitePermissions().then(granted => { if (granted) setAllSitesGranted(true); return granted; });
  }

  function savePage(bypassPrivacyGate = false) {
    if (saving || !currentUrl || (current && !needsCover)) return;
    if (!current && currentKey) {
      if (!bypassPrivacyGate && (trashedItemLocked || archivedItemLocked)) {
        const lockedItem = currentPage.trashed ?? currentPage.archived;
        setPendingUnlock({
          kind: 'restore-current',
          targetName: (lockedItem?.projectId ? names.get(lockedItem.projectId) : undefined) ?? title,
        });
        return;
      }
      if (currentPage.trashed) { setModal({ item: currentPage.trashed, kind: 'restore-trashed' }); return; }
      if (currentPage.archived) { setModal({ item: currentPage.archived, kind: 'restore-archived' }); return; }
    }
    runSaving(async () => {
      const hasAccess = await requestCoverAccess();
      const data = await requireRuntimeMessage<{ count: number; coverUrl: string }>({
        type: 'DOTMARK_SAVE_CURRENT', tabId, url: currentUrl, windowId,
        projectId: current ? undefined : projectChoice, repairCover: needsCover,
      });
      setFeedback({
        text: current ? (data.coverUrl ? t.coverRepaired : hasAccess ? t.noCoverFound : t.coverAccessDenied)
          : (hasAccess || data.coverUrl ? t.saved(data.count) : t.savedLimited(data.count)),
      });
    }, t.saveFailed);
  }

  function toggleBrowserBookmark() {
    if (saving || !currentUrl || !currentKey) return;
    if (currentBrowserBookmarkLocked) {
      setPendingUnlock({ kind: 'reveal-current', targetName: title });
      return;
    }
    const permission: chrome.permissions.Permissions = { permissions: ['bookmarks'] };
    // Call chrome.permissions.request synchronously in the click turn before any await to preserve user gesture.
    const permissionPromise = !currentBrowserBookmark && !bookmarksGranted
      ? Promise.resolve(chrome.permissions?.request?.(permission)).catch(() => false)
      : undefined;
    runSaving(async () => {
      if (currentBrowserBookmark) {
        const [node] = await chrome.bookmarks.get(currentBrowserBookmark.id).catch(() => []);
        const [parent] = node?.parentId ? await chrome.bookmarks.get(node.parentId).catch(() => []) : [];
        if (node?.url) {
          const trashed = await trashBrowserBookmark({
            id: node.id, parentId: node.parentId ?? '1', parentTitle: parent?.title ?? '',
            index: node.index ?? 0, title: node.title || node.url, url: node.url, dateAdded: node.dateAdded,
          });
          setBrowserBookmark(undefined);
          setFeedback({ text: t.bookmarkRemoved, undo: trashed?.id ? runUndo(() => restoreTrashedBookmark(trashed.id), t.bookmarkRestored, t.bookmarkFailed) : undefined });
          return;
        }
        await chrome.bookmarks.remove(currentBrowserBookmark.id);
        setBrowserBookmark(undefined);
        setFeedback({ text: t.bookmarkRemoved });
        return;
      }
      if (permissionPromise) {
        const granted = Boolean(await permissionPromise);
        if (mountedRef.current && granted) setBookmarksGranted(true);
        if (!granted) return;
      }
      const roots = (await chrome.bookmarks.getTree()).flatMap(root => root.children ?? []);
      const existing = findCurrentBookmark(roots, currentKey);
      if (existing) {
        const existingLocked = isPrivacyLocked && isBookmarkFolderPrivate(roots, existing.parentId, privateBookmarkFolderIds);
        setBrowserBookmark({
          key: currentKey,
          id: existing.id,
          parentId: existing.parentId,
          ...(existingLocked ? { locked: true } : {}),
        });
        if (existingLocked) {
          setPendingUnlock({ kind: 'reveal-current', targetName: title });
        }
        return;
      }
      setBookmarkDialog({ key: currentKey, title: tab?.title || sourceLabel(currentUrl), url: currentUrl, roots });
    }, t.bookmarkFailed);
  }

  async function createBookmark(folderId: string) {
    if (!bookmarkDialog || bookmarkDialog.key !== currentKey) throw new Error('STALE_PAGE');
    const created = await chrome.bookmarks.create({ parentId: folderId, title: bookmarkDialog.title, url: bookmarkDialog.url });
    if (!bookmarkRoots) setBookmarkRoots(bookmarkDialog.roots);
    setBrowserBookmark({ key: bookmarkDialog.key, id: created.id, parentId: created.parentId ?? folderId });
    setFeedback({ text: t.bookmarkAdded });
  }

  function primaryAction() {
    if (bookmarkQuickMode) {
      toggleBrowserBookmark();
    } else if (currentItemLocked) {
      setPendingUnlock({
        kind: 'reveal-current',
        targetName: (current?.projectId ? names.get(current.projectId) : undefined) ?? title,
      });
    } else if (current) {
      if (!saving) runSaving(() => removeItem(current), t.saveFailed);
    } else {
      savePage();
    }
  }

  function saveWindow() {
    setMenu(undefined);
    if (saving) return;
    // Request optional all-sites permission synchronously in the user gesture turn before any await.
    const sitePermissionPromise = allSitesGranted ? undefined : requestAllSitePermissions();
    runSaving(async () => {
      let granted = allSitesGranted;
      if (sitePermissionPromise) {
        granted = await sitePermissionPromise;
        if (granted && mountedRef.current) setAllSitesGranted(true);
      }
      const reply = await sendRuntimeMessage<{ count: number }>({ type: 'DOTMARK_SAVE_WINDOW', windowId }) as RuntimeReply<{ count: number }>;
      if (!reply?.ok) { showError(reply?.error === 'NO_WEB_PAGE' ? t.noWebPage : t.saveFailed); return; }
      setFeedback({ text: granted ? t.saved(reply.data.count) : t.savedLimited(reply.data.count) });
    }, t.saveFailed);
  }

  async function applyProjectChoice(id: string | null) {
    if (currentKey) { if (current) await updateSavedPage(current.id, { projectId: id }); setSelectedProject({ key: currentKey, id }); }
    setMenu(undefined);
  }

  function chooseProject(id: string | null) {
    if (currentItemLocked && current?.projectId) {
      setPendingUnlock({
        kind: 'choose-project',
        projectId: id,
        targetName: names.get(current.projectId) ?? current.projectId,
      });
      return;
    }
    void applyProjectChoice(id).catch(() => showError(t.projectFailed));
  }

  async function classifyCurrentPage() {
    if (!aiClassificationEnabled || !currentKey) return;
    const requestKey = currentKey;
    const previousProjectId = projectId;
    const applyClassified = async (targetId: string, alreadyApplied = false) => {
      const matched = projects.find(p => p.id === targetId);
      if (!matched) { setFeedback({ text: t.classifyUnavailable }); return; }
      if (!alreadyApplied) await applyProjectChoice(matched.id);
      else setSelectedProject({ key: requestKey, id: matched.id });
      if (!mountedRef.current || canonicalKey(currentUrlRef.current) !== requestKey) return;
      setFeedback({
        text: t.classifyApplied(matched.name),
        undo: previousProjectId !== matched.id
          ? () => { void applyProjectChoice(previousProjectId).catch(() => showError(t.projectFailed)); }
          : undefined,
      });
    };

    const cachedSuggestion = current?.aiSuggestion?.projectId;
    if (cachedSuggestion && cachedSuggestion !== projectId && !privateProjectIds.has(cachedSuggestion) && projects.some(p => p.id === cachedSuggestion)) {
      try { await applyClassified(cachedSuggestion); }
      catch { if (mountedRef.current) showError(t.projectFailed); }
      return;
    }

    setClassifying(true);
    setFeedback(undefined);
    try {
      const data = await requireRuntimeMessage<{ projectId?: string | null; projectName?: string; appliedAuto?: boolean }>({
        type: 'DOTMARK_AI_CLASSIFY_ITEM', itemId: current?.id, tabId, url: currentUrl, windowId,
      });
      if (!mountedRef.current || canonicalKey(currentUrlRef.current) !== requestKey) return;
      const suggestedId = typeof data?.projectId === 'string' ? data.projectId : '';
      if (!suggestedId) { setFeedback({ text: t.classifyUnavailable }); return; }
      await applyClassified(suggestedId, Boolean(data.appliedAuto));
    } catch (error) {
      if (mountedRef.current) showAiError(error, t.classifyFailed);
    } finally {
      if (mountedRef.current) setClassifying(false);
    }
  }

  async function moveByDrag(id: string, target: string, direction: 'before' | 'after') {
    setMoving(true);
    try { await moveSavedPage(id, target, direction); } catch { showError(t.sortFailed); } finally { setMoving(false); }
  }

  function changeDraft(value: string) {
    if (!currentKey) return;
    draftVersions.current.set(currentKey, (draftVersions.current.get(currentKey) ?? 0) + 1);
    setDrafts(previous => new Map(previous).set(currentKey, value));
    void chrome.storage?.session?.set({ [draftKey(currentKey)]: value }).catch(() => {});
  }

  const draft = currentKey && (drafts.get(currentKey) ?? note?.handwrittenMd) || '';

  async function saveNote(content?: string) {
    if (!currentKey || noteOwnerLocked || currentItemLocked) return;
    const text = content ?? draft;
    const version = draftVersions.current.get(currentKey);
    const displayMode = note?.displayMode ?? 'text';
    let savedNote: Note;
    if (noteTargetItemId) {
      // Persist directly to the known itemId so tab-switch unmount flushes never reject with STALE_PAGE.
      savedNote = await saveItemNote(noteTargetItemId, { handwrittenMd: text, displayMode });
      notifyLibraryChanged();
    } else {
      if (tabId === undefined) return;
      savedNote = await requireRuntimeMessage<Note>({
        type: 'DOTMARK_SAVE_NOTE', tabId, url: currentUrl, windowId, projectId: projectChoice,
        handwrittenMd: text, displayMode,
      });
    }
    if (version === draftVersions.current.get(currentKey)) {
      draftVersions.current.set(currentKey, (version ?? 0) + 1);
      currentPage.setNote(savedNote);
      setDrafts(previous => { const next = new Map(previous); next.delete(currentKey); return next; });
      void chrome.storage?.session?.remove(draftKey(currentKey)).catch(() => {});
    }
  }

  const applyNoteUpdate = (updated: Note, forSplit: boolean) => (forSplit ? splitNoteState : currentPage).setNote(updated);

  async function captureAnchor(targetItemId?: string) {
    const data = await requireRuntimeMessage<{ item: Item; note: Note; anchor: NoteAnchor }>({
      type: 'DOTMARK_CAPTURE_ANCHOR',
      ...(targetItemId ? { itemId: targetItemId } : { tabId, url: currentUrl, projectId: projectChoice }),
      windowId,
    });
    applyNoteUpdate(data.note, Boolean(targetItemId && targetItemId === splitNoteItemId));
    return data;
  }

  async function removeAnchor(targetItemId: string, blockId: string, forSplitNote = false) {
    const updated = await removeItemNoteAnchor(targetItemId, blockId);
    if (!updated) return;
    applyNoteUpdate(updated, forSplitNote);
    notifyLibraryChanged();
  }

  async function generateAiNote(targetItemId?: string) {
    const forSplit = Boolean(targetItemId && targetItemId === splitNoteItemId);
    const requestKey = !forSplit ? currentKey : undefined;
    let data: { item: Item; note: Note; generatedMd?: string; verifiedCount: number; droppedCount: number };
    try {
      data = await requireRuntimeMessage<{
        item: Item; note: Note; generatedMd?: string; verifiedCount: number; droppedCount: number;
      }>({
        type: 'DOTMARK_AI_GENERATE_NOTE',
        ...(targetItemId ? { itemId: targetItemId } : { tabId, url: currentUrl, projectId: projectChoice }),
        windowId,
      });
    } catch (error) {
      if (mountedRef.current) showAiError(error);
      throw error;
    }
    applyNoteUpdate(data.note, forSplit);
    if (!forSplit && requestKey) {
      draftVersions.current.set(requestKey, (draftVersions.current.get(requestKey) ?? 0) + 1);
      setDrafts(previous => {
        if (!previous.has(requestKey)) return previous;
        const next = new Map(previous);
        next.delete(requestKey);
        return next;
      });
      void chrome.storage?.session?.remove(draftKey(requestKey)).catch(() => {});
    }
    return {
      verifiedCount: data.verifiedCount, droppedCount: data.droppedCount,
      generatedMd: data.generatedMd, note: data.note,
    };
  }

  async function generateItemSummary(item: Item): Promise<string> {
    try {
      const data = await requireRuntimeMessage<{ summary: string }>({
        type: 'DOTMARK_AI_SUMMARIZE_ITEM', itemId: item.id, url: item.url, windowId, apply: false,
      });
      return data.summary;
    } catch (error) {
      if (mountedRef.current) showAiError(error);
      throw error;
    }
  }

  const openBoard = (releaseNoteTabId?: number) => {
    setFeedback(undefined);
    void requireRuntimeMessage<void>({ type: 'DOTMARK_OPEN_BOARD', windowId, ...(releaseNoteTabId === undefined ? {} : { releaseNoteTabId }) })
      .catch(() => showError(t.openFailed));
  };

  function returnFromSplitNote() {
    const releaseId = tabId;
    setPendingNote(undefined);
    void clearPendingNotePanel();
    if (releaseId !== undefined) {
      setNoteSplitTabs(prev => {
        if (!(String(releaseId) in prev)) return prev;
        const next = { ...prev };
        delete next[String(releaseId)];
        return next;
      });
    }
    openBoard(releaseId);
  }

  function openItem(item: Item, enterNote = false) {
    setFeedback(undefined);
    if (enterNote && currentKey && item.canonicalKey === currentKey) { setNoteMode(true); return; }
    void requireRuntimeMessage<unknown>({ type: 'DOTMARK_OPEN_ITEM', itemId: item.id })
      .then(() => { if (enterNote) setNoteMode(true); }).catch(() => showError(t.openFailed));
  }

  const clearSearch = () => { setQuery(''); search.current?.focus(); };
  async function removeItem(item: Item) {
    await trashSavedPage(item.id);
    setFeedback({ text: t.removed, undo: runUndo(() => restoreSavedPage(item.id), t.restored, t.restoreFailed) });
  }
  async function removeBookmark(bookmark: BrowserBookmarkItem) {
    const trashed = await trashBrowserBookmark(toBookmarkTrashInput(bookmark));
    if (browserBookmark?.id === bookmark.id) setBrowserBookmark(undefined);
    setFeedback({ text: t.bookmarkRemoved, undo: trashed?.id ? runUndo(() => restoreTrashedBookmark(trashed.id), t.bookmarkRestored, t.bookmarkFailed) : undefined });
  }

  const handleOpenItem = useStableCallback((item: Item) => openItem(item));
  const handleOpenItemNote = useStableCallback((item: Item) => openItem(item, true));
  const handleEditItem = useCallback((item: Item) => setModal({ item, kind: 'edit' }), []);
  const handleDeleteItem = useCallback((item: Item) => setModal({ item, kind: 'delete' }), []);
  const handleCardDragPointerDown = useStableCallback((event: ReactPointerEvent<HTMLElement>, item: Item) => drag.start(event, item));

  const currentBookmarkFolders = useMemo(() => {
    if (!currentKey || !currentBrowserBookmark || currentBrowserBookmarkLocked) return [];
    const rootsForPaths = stripLockedPrivateBookmarkNodes(bookmarkRoots ?? [], privateBookmarkFolderIds, isPrivacyLocked);
    const matched = bookmarkFolderPathsForKey(rootsForPaths, currentKey);
    if (matched.length > 0) return matched;
    const fallback = bookmarkFolderPathById(rootsForPaths, currentBrowserBookmark.parentId);
    return fallback ? [fallback] : [];
  }, [bookmarkRoots, currentKey, currentBrowserBookmark, currentBrowserBookmarkLocked, isPrivacyLocked, privateBookmarkFolderIds]);

  const bookmarkFolderMessage = bookmarkState === 'loading' ? t.bookmarksLoading
    : bookmarkState === 'permission' ? t.bookmarkFolderPermission
    : bookmarkState === 'error' ? t.bookmarksFailed
    : !currentKey ? t.bookmarkFolderUnavailable : t.locateBookmarkUnavailable;

  const deferredQuery = useDeferredValue(query);
  const names = useMemo(() => new Map(projects.map(project => [project.id, project.name])), [projects]);
  const words = useMemo(() => tokenizeQuery(deferredQuery, locale), [deferredQuery, locale]);
  const visibleActiveItems = useMemo(
    () => (activeItems ? filterVisibleBoardItems(activeItems, privateProjectIds, isPrivacyLocked) : undefined),
    [activeItems, privateProjectIds, isPrivacyLocked],
  );
  const savedByUrl = useMemo(() => (bookmarkedView && visibleActiveItems ? new Map(visibleActiveItems.map(item => [item.canonicalKey, item])) : EMPTY_SAVED_MAP), [bookmarkedView, visibleActiveItems]);
  const matching = useMemo(() => (!boardListActive || !visibleActiveItems ? undefined : visibleActiveItems.filter(item =>
    matchesBoardCategory(item, category) && matchesItemWords(item, words, item.projectId ? names.get(item.projectId) : undefined, locale),
  )), [boardListActive, visibleActiveItems, category, words, locale, names]);
  const items = useMemo(() => (boardListActive && matching ? sortSavedPages(matching, sort, locale) : undefined), [boardListActive, matching, sort, locale]);

  function selectCategoryChip(next: BoardCategory) {
    if (isPrivacyLocked && typeof next === 'object' && next !== null && privateProjectIds.has(next.projectId)) {
      setPendingUnlock({
        kind: 'category',
        projectId: next.projectId,
        targetName: names.get(next.projectId) ?? next.projectId,
      });
      return;
    }
    setCategory(next);
  }

  const [reopenEpoch, setReopenEpoch] = useState(0);
  const lastCenteredKeyRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') setReopenEpoch(epoch => epoch + 1);
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => document.removeEventListener('visibilitychange', onVisibilityChange);
  }, []);

  const categoryKey = typeof category === 'object' ? (category?.projectId ?? 'inbox') : category;
  const visibleCount = useProgressiveCount(items?.length ?? 0, INITIAL_VISIBLE_CARDS, `${categoryKey}|${deferredQuery}|${sort}|${boardListActive}`, {
    enabled: boardListActive && !drag.preview, step: VISIBLE_CARDS_BATCH,
  });
  const currentItemIndex = useMemo(
    () => (boardListActive && currentKey && items ? items.findIndex(item => item.canonicalKey === currentKey) : -1),
    [boardListActive, currentKey, items],
  );
  const effectiveVisibleCount = currentItemIndex >= 0 ? Math.max(visibleCount, currentItemIndex + 1) : visibleCount;
  const visibleItems = useMemo(
    () => (items && items.length > effectiveVisibleCount ? items.slice(0, effectiveVisibleCount) : items),
    [items, effectiveVisibleCount],
  );
  const visibleItemIds = useMemo(() => visibleItems?.map(item => item.id), [visibleItems]);
  const noteIds = useItemNotePresence(visibleItemIds, { enabled: stage2Ready && boardListActive && Boolean(visibleItemIds), retry });

  useEffect(() => {
    if (!boardListActive || !currentKey || currentItemIndex < 0) {
      lastCenteredKeyRef.current = undefined;
      return;
    }
    if (deferredQuery.trim()) return;
    const centerKey = `${reopenEpoch}|${currentKey}|${categoryKey}|${sort}`;
    if (lastCenteredKeyRef.current === centerKey) return;
    return scheduleFrame(() => {
      const card = drag.grid.current?.querySelector<HTMLElement>('.pin-card[data-current="true"]');
      if (!card) return;
      lastCenteredKeyRef.current = centerKey;
      card.scrollIntoView?.({ block: 'center', inline: 'nearest' });
    });
  }, [boardListActive, currentKey, currentItemIndex, deferredQuery, reopenEpoch, categoryKey, sort, drag.grid]);
  const dashboardEmpty = category === 'dashboard' && words.length === 0;
  const selectedCategoryProject = typeof category === 'object' ? category?.projectId : undefined;
  const dragSource = drag.preview && visibleItems ? visibleItems.findIndex(item => item.id === drag.preview?.id) : -1;
  const coverUrl = visibleCurrent?.coverEdited ? visibleCurrent.coverUrl : visibleCurrent?.coverUrl || metadata?.coverUrl;
  const faviconUrl = visibleCurrent?.faviconUrl || metadata?.faviconUrl || tab?.favIconUrl;
  const title = visibleCurrent?.title || metadata?.title || tab?.title || sourceLabel(currentUrl);
  const currentNotePreview = useMemo(() => formatNotePreview(note), [note]);
  const hasCurrentNote = Boolean(currentUrl && currentNotePreview && !noteOwnerLocked && !currentItemLocked);
  const showNoteMode = noteMode && !noteOwnerLocked && !currentItemLocked;
  const currentCardInBoardList = Boolean(boardListActive && hasCurrentNote && currentKey && visibleItems?.some(item => item.canonicalKey === currentKey));

  if (splitNoteItemId) {
    if (splitNoteLocked) {
      return (
        <div className="pure-note-shell" data-testid="split-note-locked-guard">
          <div className="split-note-locked-card liquid-glass-panel">
            <LockIcon className="split-note-locked-icon" />
            <strong>{privacyT.splitNoteLockedTitle}</strong>
            <p>{privacyT.splitNoteLockedDescription}</p>
            <div className="split-note-locked-actions">
              <button
                type="button"
                className="popup-panel-button popup-panel-secondary"
                data-testid="split-note-locked-back"
                onClick={returnFromSplitNote}
              >
                {t.board}
              </button>
              <button
                type="button"
                className="popup-panel-button popup-panel-primary"
                data-testid="split-note-locked-unlock"
                onClick={() => setSplitUnlockOpen(true)}
              >
                {privacyT.unlockAction}
              </button>
            </div>
          </div>
          <PrivacyUnlockModal
            open={splitUnlockOpen}
            locale={locale}
            onCancel={() => setSplitUnlockOpen(false)}
            onUnlocked={() => setSplitUnlockOpen(false)}
          />
        </div>
      );
    }
    return (
      <PureNotePanel
        key={splitNoteItemId} note={splitNoteState.note} messages={t} onBack={returnFromSplitNote}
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
        onJumpAnchor={anchor => jumpToNoteAnchor(anchor, { itemId: splitNoteItemId, url: splitNoteState.note?.sourceUrl || currentUrl, windowId })}
        onRemoveAnchor={blockId => removeAnchor(splitNoteState.note?.itemId ?? splitNoteItemId, blockId, true)}
        aiNoteEnabled={aiNoteEnabled}
        onGenerateAiNote={() => generateAiNote(splitNoteItemId)}
      />
    );
  }

  const closeModal = () => setModal(undefined);

  return (
    <div className="popup-shell" onKeyDown={event => {
      if (event.key !== 'Escape' || !menu) return;
      setMenu(undefined);
      document.querySelector<HTMLElement>(`[data-menu-scope="${menu}"] button`)?.focus();
    }}>
      <div className="popup-header-wrap">
        <header className="popup-header">
          <div className="popup-brand" data-menu-scope="actions">
            <button type="button" className="popup-brand-tile" aria-label={t.actions} title={t.actions}
              aria-expanded={menu === 'actions'} onClick={() => setMenu(menu === 'actions' ? undefined : 'actions')}>
              <span className="dotmark-logo" aria-hidden="true" />
            </button>
            <h1>DotMark</h1>
            {availableUpdate && (
              <button type="button" className="popup-update-pill" data-testid="sidepanel-update-button" disabled={updating}
                title={t.updateAvailableTitle(availableUpdate.nextVersion)} aria-label={t.updateAvailableTitle(availableUpdate.nextVersion)}
                onClick={() => void applyUpdate()}>
                <span className="popup-update-dot reading-glow-dot" aria-hidden="true" />
                <span>{updating ? t.updatingNow : t.updateAvailableBadge}</span>
              </button>
            )}
            {menu === 'actions' && (
              <div className="popup-menu popup-brand-menu liquid-glass-panel">
                <button className="popup-menu-option" type="button" onClick={saveWindow}><PopupIcon name="library_add" />{t.saveWindow}</button>
                {!noteMode && <>
                  <p className="popup-menu-group">{t.sorting}</p>
                  {sidePanelSortModes.map(mode => (
                    <button className="popup-menu-option" key={mode} type="button" data-sort={mode} aria-pressed={sort === mode}
                      onClick={() => {
                        void changeSettings({ defaultSort: mode })
                          .then(() => { setReordering(false); setMenu(undefined); })
                          .catch(() => showError(t.sortFailed));
                      }}>
                      {bookmarkedView && mode === 'custom' ? t.browserOrder : t.sortOptions[mode]}
                    </button>
                  ))}
                  {!bookmarkedView && sort === 'custom' && (reordering || (items?.length ?? 0) > 1) && (
                    <button className="popup-menu-option" type="button" data-action="reorder"
                      onClick={() => { setReordering(v => !v); setMenu(undefined); }}>
                      <PopupIcon name="swap_vert" />{reordering ? t.doneReordering : t.reorder}
                    </button>
                  )}
                </>}
                <p className="popup-menu-group">{t.appearance}</p>
                {THEME_OPTIONS.map(([theme, icon]) => (
                  <button className="popup-menu-option" key={theme} type="button" aria-pressed={(settings?.theme ?? 'system') === theme}
                    onClick={() => { void changeSettings({ theme }).then(() => setMenu(undefined)).catch(() => showError(t.themeFailed)); }}>
                    <PopupIcon name={icon} />{t.themeOptions[theme]}
                  </button>
                ))}
              </div>
            )}
          </div>
          <div className="popup-header-actions">
            {privacyLockStatus.enabled && privacyLockStatus.unlocked && (
              <button
                className="popup-icon-button"
                type="button"
                data-testid="sidepanel-privacy-lock-btn"
                aria-label={privacyT.lockNowTooltip}
                title={privacyT.lockNowTooltip}
                onClick={() => {
                  void lockPrivacyMode().then(() => setFeedback({ text: privacyT.feedbackLocked }));
                }}
              >
                <LockIcon className="popup-privacy-lock-icon" />
              </button>
            )}
            {!showNoteMode && !currentCardInBoardList && (
              <button
                className="popup-icon-button"
                type="button"
                aria-label={t.note}
                title={t.note}
                aria-pressed={showNoteMode}
                onClick={() => {
                  if (noteOwnerLocked || currentItemLocked) {
                    const lockedPid = noteOwner?.projectId ?? current?.projectId;
                    setPendingUnlock({
                      kind: 'open-note',
                      targetName: (lockedPid ? names.get(lockedPid) : undefined) ?? title,
                    });
                    return;
                  }
                  setNoteMode(v => !v);
                }}
              >
                <PopupIcon name="description" />
                {hasCurrentNote && <span className="popup-note-dot" aria-label={t.hasNote} />}
              </button>
            )}
            <button className="popup-icon-button" type="button" aria-label={t.board} title={t.board} onClick={() => openBoard()}>
              <FullscreenIcon />
            </button>
          </div>
        </header>
      </div>

      <main className="popup-main">
        <section className="quick-save" aria-label={t.quickSave}>
          <div className="quick-save-card liquid-glass-panel">
            <div className="quick-save-photo">
              <Cover variant="quick" url={currentUrl} coverUrl={coverUrl} coverEdited={visibleCurrent?.coverEdited} faviconUrl={faviconUrl} />
              <span className="quick-save-scrim" aria-hidden="true" />
              {currentUrl && <div className="quick-save-source" title={webUrl(currentUrl)?.hostname}><SourceMark url={currentUrl} faviconUrl={faviconUrl} /><span>{sourceLabel(currentUrl)}</span></div>}
              <div className="quick-save-title"><span>{currentUrl ? title : t.unavailable}</span></div>
              <button className="quick-save-add" type="button" data-saved={currentAdded} disabled={!currentUrl || saving}
                aria-keyshortcuts={currentAdded ? undefined : mac ? 'Meta+s' : 'Control+s'} onClick={primaryAction}>
                {saving ? t.saving : currentAdded ? t.alreadySaved : bookmarkQuickMode ? t.addBookmark : t.addBoard}
                {currentAdded ? <PopupIcon name="check" /> : !saving && <kbd>{shortcut}S</kbd>}
              </button>
            </div>
            <div className="quick-classification">
              {bookmarkQuickMode ? (
                currentBookmarkFolders.length > 0 ? (
                  <div className="quick-bookmark-folders" aria-label={t.bookmarkFolder}>
                    {currentBookmarkFolders.map(path => <span className="quick-bookmark-folder" key={path} title={path}><PopupIcon name="folder" /><span>{path}</span></span>)}
                  </div>
                ) : <div className="quick-bookmark-status" title={bookmarkFolderMessage}><PopupIcon name="folder_open" /><span>{bookmarkFolderMessage}</span></div>
              ) : <>
                <button className="popup-classify liquid-glass-card" type="button" aria-label={t.classify} disabled={!aiClassificationEnabled}
                  onClick={() => void classifyCurrentPage()}>
                  <PopupIcon name="auto_awesome" />{classifying ? t.classifying : t.classify}
                </button>
                <div className="popup-chips" ref={quickCategoryRail} {...railDragProps(quickCategoryDrag)}>
                  {projects.map(project => (
                    <button className="popup-chip" key={project.id} type="button" aria-pressed={visibleProjectId === project.id}
                      disabled={!currentKey} onClick={() => chooseProject(project.id)}>{project.name}</button>
                  ))}
                </div>
              </>}
            </div>
          </div>
        </section>

        {!showNoteMode && (
          <form className="popup-search" role="search" onSubmit={event => event.preventDefault()}>
            <input className="liquid-glass-card" type="search" ref={search} value={query} placeholder={bookmarkedView ? t.bookmarksSearch : t.search}
              aria-label={bookmarkedView ? t.bookmarks : t.searchLabel} aria-keyshortcuts={mac ? 'Meta+k' : 'Control+k'} onChange={event => setQuery(event.currentTarget.value)} />
            {query ? <button type="button" className="popup-search-clear" aria-label={t.clearSearch} title={t.clearSearch} onClick={clearSearch}><PopupIcon name="close" /></button>
              : <kbd aria-hidden="true">{shortcut}K</kbd>}
            <button type="submit" className="popup-search-submit" aria-label={t.submitSearch} title={t.submitSearch}><PopupIcon name="search" /></button>
          </form>
        )}

        {showNoteMode ? (
          <PopupNoteView
            key={currentKey ?? 'empty'} locale={locale} value={draft} savedValue={note?.handwrittenMd ?? ''} hasSavedNote={Boolean(note)}
            anchors={note?.anchors} conflictCopy={note?.conflictCopyMd?.trim() ? note.conflictCopyMd : ''}
            aiNoteEnabled={aiNoteEnabled}
            onChange={changeDraft} saved={Boolean(current)} pageAvailable={Boolean(currentKey)} onSave={saveNote}
            onResolveConflict={noteTargetItemId ? async (handwrittenMd, displayMode) => {
              const saved = await resolveItemNoteConflict(noteTargetItemId, { handwrittenMd, displayMode: displayMode ?? note?.displayMode ?? 'text' });
              if (saved) currentPage.setNote(saved);
              notifyLibraryChanged();
              if (currentKey && handwrittenMd !== undefined) {
                draftVersions.current.set(currentKey, (draftVersions.current.get(currentKey) ?? 0) + 1);
                setDrafts(previous => {
                  if (!previous.has(currentKey)) return previous;
                  const next = new Map(previous);
                  next.delete(currentKey);
                  return next;
                });
                void chrome.storage?.session?.remove(draftKey(currentKey)).catch(() => {});
              }
              return saved;
            } : undefined}
            onBack={() => setNoteMode(false)}
            onCaptureAnchor={() => captureAnchor()} onJumpAnchor={anchor => jumpToNoteAnchor(anchor, { itemId: noteTargetItemId, url: currentUrl, windowId })}
            onRemoveAnchor={noteTargetItemId ? blockId => removeAnchor(noteTargetItemId, blockId) : undefined}
            onGenerateAiNote={() => generateAiNote()}
          />
        ) : (
          <section className="popup-collections" aria-label={t.collection}>
            <div className="popup-view-switch" role="group" aria-label={t.collectionViews}>
              <button type="button" aria-pressed={!bookmarkedView} onClick={() => setCollectionView('boards')}>{t.projectBoards}</button>
              <button type="button" aria-pressed={bookmarkedView} onClick={() => setCollectionView('bookmarks')}>{t.bookmarks}</button>
            </div>
            {bookmarkedView ? (
              <BrowserBookmarks
                locale={locale} messages={t} saved={savedByUrl} words={words} sort={sort} currentKey={currentKey} onClear={clearSearch}
                privateFolderIds={privateBookmarkFolderIds}
                privacyLocked={isPrivacyLocked}
                onRequestUnlockFolder={(folderId, folderTitle, afterUnlock) => setPendingUnlock({
                  kind: 'bookmark-folder',
                  folderId,
                  targetName: folderTitle,
                  onExpand: afterUnlock,
                })}
                onOpen={url => { setFeedback(undefined); void chrome.tabs.create({ url, windowId }).catch(() => showError(t.openFailed)); }}
                onRootsChange={setBookmarkRoots} onStateChange={setBookmarkState}
                onEditBookmark={bookmark => setModal({ bookmark, kind: 'edit-bookmark' })}
                onDeleteBookmark={bookmark => setModal({ bookmark, kind: 'delete-bookmark' })}
                onCurrentBookmarkChange={setBrowserBookmark} onError={() => showError(t.sortFailed)}
              />
            ) : <>
              <div className="popup-chips popup-categories" ref={categoryRail} {...railDragProps(categoryDrag)}>
                <button className="popup-chip" type="button" aria-pressed={category === 'dashboard'} onClick={() => setCategory('dashboard')}><DashboardIcon />{t.dashboard}</button>
                <button className="popup-chip" type="button" aria-pressed={category === 'all'} onClick={() => setCategory('all')}>{t.all}</button>
                <button className="popup-chip" type="button" aria-pressed={category === null} onClick={() => setCategory(null)}>{t.inbox}</button>
                {projects.map(project => {
                  const isPrivate = privateProjectIds.has(project.id);
                  return (
                    <button
                      className="popup-chip"
                      key={project.id}
                      type="button"
                      data-private-folder={isPrivate || undefined}
                      aria-pressed={selectedCategoryProject === project.id}
                      onClick={() => selectCategoryChip({ projectId: project.id })}
                    >
                      {isPrivate && <LockIcon className="popup-chip-lock-icon" />}
                      {project.name}
                    </button>
                  );
                })}
              </div>
              <div className="pin-list" ref={drag.grid} data-dragging={drag.preview?.placeholder || undefined}>
                {listFailed && (
                  <div className="popup-empty liquid-glass-card">
                    <p role="status">{t.listFailed}</p>
                    <button className="popup-classify" onClick={() => { setListFailed(false); setRetry(v => v + 1); }}>{t.retry}</button>
                  </div>
                )}
                {!activeItems && !listFailed && <p className="popup-empty liquid-glass-card" role="status">{t.loading}</p>}
                {items?.length === 0 && !listFailed && (
                  <div className="popup-empty liquid-glass-card">
                    {category === 'dashboard' ? <DashboardIcon /> : <PopupIcon name="inbox" />}
                    <strong>{dashboardEmpty ? t.emptyDashboard : words.length || category !== 'all' ? t.noResults : t.emptyTitle}</strong>
                    {dashboardEmpty ? <>
                      <p>{t.dashboardHint}</p>
                      <button type="button" className="popup-classify" onClick={() => setCategory('all')}>{t.all}</button>
                    </> : words.length || category !== 'all' ? (
                      <button type="button" className="popup-classify" onClick={() => {
                        if (category !== 'dashboard') setCategory('all');
                        clearSearch();
                      }}>{t.clearSearch}</button>
                    ) : <p>{t.emptyHint}</p>}
                  </div>
                )}
                {visibleItems?.map((item, index) => {
                  const before = items?.[index - 1];
                  const after = items?.[index + 1];
                  const isCurrent = Boolean(currentKey && item.canonicalKey === currentKey);
                  return (
                    <PopupPinCard
                      key={item.id} item={item} locale={locale} messages={t} current={isCurrent}
                      hasNote={noteIds.has(item.id) || (isCurrent && hasCurrentNote)}
                      notePreview={isCurrent && hasCurrentNote ? currentNotePreview : undefined}
                      onOpen={handleOpenItem} onOpenNote={handleOpenItemNote} onEdit={handleEditItem} onDelete={handleDeleteItem}
                      draggable={sort === 'custom' && !reordering && !moving}
                      order={drag.preview && dragSource >= 0 && visibleItems ? boardDragOrder(index, dragSource, Math.min(drag.preview.slot, visibleItems.length - 1)) : undefined}
                      dragPlaceholder={Boolean(drag.preview?.placeholder && drag.preview.id === item.id)}
                      onDragPointerDown={handleCardDragPointerDown}
                      reorder={reordering && sort === 'custom' ? {
                        busy: moving,
                        before: before && (() => void moveByDrag(item.id, before.id, 'before')),
                        after: after && (() => void moveByDrag(item.id, after.id, 'after')),
                      } : undefined}
                    />
                  );
                })}
              </div>
            </>}
          </section>
        )}
      </main>

      {feedback && (
        <div className="popup-feedback liquid-glass-panel" data-error={Boolean(feedback.error)}>
          <span role="status">{feedback.text}</span>
          {feedback.undo && <button type="button" onClick={feedback.undo}>{t.undo}</button>}
          {feedback.action && (
            <button type="button" data-testid={feedback.action.testId} onClick={feedback.action.onClick}>
              {feedback.action.label}
            </button>
          )}
        </div>
      )}

      {bookmarkDialog && <PopupBookmarkFolderDialog key={bookmarkDialog.key} title={bookmarkDialog.title} locale={locale}
        folders={editableBookmarkFolderOptions(bookmarkDialog.roots)} onClose={() => setBookmarkDialog(undefined)} onConfirm={createBookmark} />}
      {modal?.kind === 'edit' && <PopupEditDialog key={modal.item.id} item={modal.item} projects={projects} groups={meta?.boardGroups} locale={locale} onClose={closeModal}
        coverCandidates={Array.from(new Set([...(current?.id === modal.item.id && metadata?.coverUrl ? [metadata.coverUrl] : []), ...youtubeThumbnailUrls(modal.item.url)]))}
        aiSummaryEnabled={aiSummaryEnabled && !(modal.item.projectId && privateProjectIds.has(modal.item.projectId))}
        onGenerateSummary={() => generateItemSummary(modal.item)}
        onSave={values => updateSavedPage(modal.item.id, values)} />}
      {modal?.kind === 'delete' && <PopupDeleteDialog key={modal.item.id} item={modal.item} locale={locale} onClose={closeModal} onConfirm={() => removeItem(modal.item)} />}
      {(modal?.kind === 'restore-trashed' || modal?.kind === 'restore-archived') && (
        <PopupRestoreDialog key={modal.item.id} item={modal.item} locale={locale} source={modal.kind === 'restore-trashed' ? 'trash' : 'archive'} onClose={closeModal}
          onConfirm={async () => {
            if (modal.kind === 'restore-trashed') {
              await restoreTrashedPageToInbox(modal.item.id);
              if (currentUrl) {
                void sendRuntimeMessage({
                  type: 'DOTMARK_SAVE_CURRENT',
                  tabId,
                  url: currentUrl,
                  windowId,
                  projectId: null,
                  refreshExisting: true,
                }).catch(() => {});
              }
            } else {
              await archiveSavedPages([modal.item.id], false);
            }
            setFeedback({ text: t.restored });
          }} />
      )}
      {modal?.kind === 'edit-bookmark' && <PopupBookmarkEditDialog key={modal.bookmark.id} bookmark={modal.bookmark}
        folders={editableBookmarkFolderOptions(bookmarkRoots ?? [])} locale={locale} onClose={closeModal}
        onSave={async values => { await updateBrowserBookmark(modal.bookmark, values); setFeedback({ text: t.bookmarkUpdated }); }} />}
      {modal?.kind === 'delete-bookmark' && <PopupDeleteDialog key={modal.bookmark.id} item={modal.bookmark} kind="bookmark" locale={locale}
        onClose={closeModal} onConfirm={() => removeBookmark(modal.bookmark)} />}

      <PrivacyUnlockModal
        open={Boolean(pendingUnlock)}
        locale={locale}
        targetName={pendingUnlock?.targetName}
        reason={pendingUnlock?.kind === 'choose-project' ? 'modify' : 'enter'}
        onCancel={() => setPendingUnlock(undefined)}
        onUnlocked={() => {
          const pending = pendingUnlock;
          setPendingUnlock(undefined);
          if (!pending) return;
          if (pending.kind === 'category') {
            setCategory({ projectId: pending.projectId });
          } else if (pending.kind === 'bookmark-folder') {
            pending.onExpand();
          } else if (pending.kind === 'choose-project') {
            void applyProjectChoice(pending.projectId).catch(() => showError(t.projectFailed));
          } else if (pending.kind === 'open-note') {
            setNoteMode(true);
          } else if (pending.kind === 'restore-current') {
            savePage(true);
          }
        }}
      />

      {drag.draggedItem && (
        <div ref={pinGhostRef} className="pin-drag-ghost liquid-glass-panel" aria-hidden="true"
          style={pinGhostFrameRef.current && { transform: `translate3d(${pinGhostFrameRef.current.left}px, ${pinGhostFrameRef.current.top}px, 0)`, width: `${pinGhostFrameRef.current.width}px` }}>
          <Cover url={drag.draggedItem.url} coverUrl={drag.draggedItem.coverUrl} coverEdited={drag.draggedItem.coverEdited} faviconUrl={drag.draggedItem.faviconUrl} variant="card" />
          <div className="pin-content">
            <h3 className="pin-title">{drag.draggedItem.title}</h3>
            {drag.draggedItem.summary && <p className="pin-summary line-clamp-2">{drag.draggedItem.summary}</p>}
          </div>
        </div>
      )}
    </div>
  );
}
