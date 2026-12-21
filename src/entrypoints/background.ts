import { defineBackground } from 'wxt/utils/define-background';
import {
  beginNoteSplitOpen, clearPanelHandoff, endNoteSplitOpen, forgetSidePanelTab, hasActiveHandoffSync,
  hasBoardPanelHandoff, hasCachedNoteSplitTabsInWindow, hydrateNoteSplitCache, hydrateOpenPanels, isBoardTab,
  isCachedNoteSplitTab, isOpeningNoteSplit, isPanelOpenInWindow, isRegularPanelWindow, markPanelClosed, markPanelOpen,
  moveNoteSplitTab, openBoardTab, registerNoteSplitTab, rememberSidePanelTab, removeNoteSplitTab, returnToSidePanel,
  setBoardPanelWindow, setRegularPanelWindow, syncBoardPanel, syncRestoredBoards, toggleSidePanelByGesture,
} from '../background/board-tab';
import { capture, inspectBookmarkUrl, inspectPage, inspectQuickCapture, invalidateCapturePreview, type CaptureTarget } from '../background/collector';
import { searchLibrary, suggestion } from '../background/omnibox';
import { operationError, parseNonNegativeId } from '../background/operation-input';
import { showSaveErrorToast, showSaveToast } from '../background/save-toast';
import { recoverWindowCaptures, saveWindow, windowCaptureAlarm } from '../background/window-capture';
import {
  appendItemNoteAnchor, enrichSavedPage, fillMissingCover, findSavedPage, getSavedPage, getSettings, hasLocalHandle,
  logCapture, logDiagnostic, logRuntimeErrors, markReading, onLibraryMutated, readCleanupAlarm, readCleanupIntervalMinutes,
  recentPages, refreshSavedPageMetadata, runAutoReadCleanup, runAutoTrashCleanup, savePage, savePageWithAnchor,
  savePageWithNote, setLocalHandle, trackScroll, trashCleanupAlarm, trashCleanupIntervalMinutes, webUrl,
  type ManualNoteEdits,
} from '../core/db/library';
import type { Item, NoteAnchor } from '../core/db/types';
import type { DiagnosticEvent } from '../core/diagnostics';
import { getNoteSplitTab } from '../core/note-split';
import { getReadingPosition } from '../core/reading-positions';
import { clearAvailableUpdate, finalizePendingLocalHotUpgrade, recordCloudUpdateAvailable } from '../core/update';
import { initBrowserBookmarkChangeTracking } from '../core/sync/bookmark-changelog';
import { decodeNoteAnchor } from '../core/sync/shared';
import {
  buildManualSelectionAnchor, captureTabAnchor, extractTabBlocks, jumpTabToAnchor,
  type AnchorMatchTier,
} from '../core/lateron/anchors';
import { startReadingPosition } from '../core/lateron/reading-position';
import { openSavedTab } from '../core/lateron/tab-navigation';
import { canonicalKey, youtubeThumbnailUrls } from '../core/lateron/url';

const savePageMenu = 'dotmark.save-page';
const saveLinkMenu = 'dotmark.save-link';
const quoteSelectionMenu = 'dotmark.quote-selection';
const openSidePanelMenu = 'dotmark.open-side-panel';
const maxPendingEnrichments = 4;
const tabEnrichmentCooldownMs = 5 * 60_000;
const maxAttemptedTabEnrichments = 200;
const pendingEnrichments = new Map<string, Promise<boolean>>();
const attemptedTabEnrichments = new Map<string, number>();
const panelOpenFailed = () => logDiagnostic('side-panel', 'open-failed');

function notifyLibrary() {
  void chrome.runtime.sendMessage({ type: 'DOTMARK_LIBRARY_CHANGED' }).catch(() => {});
}

function showSidePanel(tab: chrome.tabs.Tab): Promise<void> {
  if (isBoardTab(tab)) {
    setBoardPanelWindow(tab.windowId, true);
    setRegularPanelWindow(tab.windowId, true);
    if (tab.id !== undefined) {
      void chrome.sidePanel.setOptions?.({ tabId: tab.id, enabled: true, path: 'sidepanel.html' }).catch(() => {});
    }
    return chrome.sidePanel.open({ windowId: tab.windowId }).then(() => {
      markPanelOpen(tab.windowId);
    }).catch(error => {
      void panelOpenFailed();
      throw error;
    });
  }
  if (tab.id !== undefined) {
    invalidateCapturePreview(tab.id);
    void rememberSidePanelTab(tab.windowId, tab.id).catch(() => {});
    if (!isCachedNoteSplitTab(tab.id)) setRegularPanelWindow(tab.windowId, true);
    void chrome.sidePanel.setOptions?.({ tabId: tab.id, enabled: true, path: 'sidepanel.html' }).catch(() => {});
  }
  return chrome.sidePanel.open({ windowId: tab.windowId }).then(() => {
    markPanelOpen(tab.windowId);
    if (tab.id !== undefined) {
      void chrome.runtime.sendMessage({ type: 'DOTMARK_REFRESH_PAGE_PREVIEW', tabId: tab.id }).catch(() => {});
    }
  }).catch(error => {
    void panelOpenFailed();
    throw error;
  });
}

function toggleSidePanelFromShortcut(tab: chrome.tabs.Tab) {
  const action = toggleSidePanelByGesture(tab, {
    onOpen: target => showSidePanel(target).then(
      () => { void logDiagnostic('shortcut-toggle-panel', 'opened'); },
      () => { void logDiagnostic('shortcut-toggle-panel', 'failed'); },
    ),
    onCloseFallback: async windowId => {
      await chrome.runtime.sendMessage({ type: 'DOTMARK_CLOSE_SIDE_PANEL', windowId }).catch(() => {
        void logDiagnostic('side-panel', 'close-failed');
      });
    },
  });
  if (action === 'closing') {
    void logDiagnostic('shortcut-toggle-panel', 'closed');
  }
}

async function installMenus() {
  const { language } = await getSettings();
  await chrome.contextMenus.removeAll();
  const english = language === 'en';
  chrome.contextMenus.create({
    id: savePageMenu, title: english ? 'Save page to DotMark' : '收藏网页到 DotMark', contexts: ['page'],
  });
  chrome.contextMenus.create({
    id: saveLinkMenu, title: english ? 'Save link to DotMark' : '收藏链接到 DotMark', contexts: ['link'],
  });
  chrome.contextMenus.create({
    id: quoteSelectionMenu,
    title: english ? 'Quote selection to DotMark note' : '引用选中段落到 DotMark 笔记',
    contexts: ['selection'],
  });
  chrome.contextMenus.create({
    id: openSidePanelMenu, title: english ? 'Open DotMark side panel' : '打开 DotMark 侧边栏', contexts: ['action'],
  });
}

async function activeTab(windowId?: number) {
  const [tab] = await chrome.tabs.query(windowId === undefined
    ? { active: true, lastFocusedWindow: true }
    : { active: true, windowId });
  return tab;
}

async function requestedTab(windowId: number | undefined, tabId: unknown, url: unknown) {
  const current = await activeTab(windowId);
  if (!current) throw new Error('NO_WEB_PAGE');
  if (tabId !== undefined && tabId !== current.id) throw new Error('STALE_PAGE');
  if (url !== undefined) {
    const expected = typeof url === 'string' && canonicalKey(url);
    const currentUrl = current.url || current.pendingUrl;
    if (!expected || !currentUrl || canonicalKey(currentUrl) !== expected) throw new Error('STALE_PAGE');
  }
  return current;
}

function needsMetadataEnrichment(item: Item) {
  if (item.deletedAt !== null || item.archivedAt !== null) return false;
  return (!item.coverUrl && !item.coverEdited) || (!item.summary && !item.summaryEdited);
}

function maybeEnrichFromTab(tabId: number, url: string, item: Item, tab?: chrome.tabs.Tab) {
  if (item.deletedAt !== null || item.archivedAt !== null || (item.titleEdited && item.summaryEdited && item.coverEdited)) return;
  if (tab?.discarded || pendingEnrichments.has(item.id) || pendingEnrichments.size >= maxPendingEnrichments) return;
  const now = Date.now();
  const lastAttempt = attemptedTabEnrichments.get(item.id);
  if (lastAttempt !== undefined && now - lastAttempt < tabEnrichmentCooldownMs) return;
  attemptedTabEnrichments.delete(item.id);
  attemptedTabEnrichments.set(item.id, now);
  if (attemptedTabEnrichments.size > maxAttemptedTabEnrichments) {
    const oldest = attemptedTabEnrichments.keys().next().value;
    if (oldest !== undefined) attemptedTabEnrichments.delete(oldest);
  }
  const target: CaptureTarget = {
    id: tabId,
    url,
    title: tab?.title,
    favIconUrl: tab?.favIconUrl,
    discarded: tab?.discarded,
  };
  void enrich(item, () => inspectPage(target, false), async ({ canReadPage, metadata }) => {
    if (canReadPage) return refreshSavedPageMetadata(item.id, metadata);
    return needsMetadataEnrichment(item)
      && enrichSavedPage(item.id, { ...metadata, faviconUrl: target.favIconUrl || '' });
  });
}

async function attachReading(
  tabId: number,
  url?: string,
  saved?: Item,
  options?: { tab?: chrome.tabs.Tab; skipEnrich?: boolean },
) {
  if (!url) return;
  const item = saved ?? await findSavedPage(url);
  if (!item || item.deletedAt !== null || item.archivedAt !== null) return;
  if (!options?.skipEnrich) maybeEnrichFromTab(tabId, url, item, options?.tab);
  const [{ language, theme }, savedY] = await Promise.all([
    getSettings(),
    getReadingPosition(item),
  ]);
  await startReadingPosition(tabId, { itemId: item.id, url, savedY, language, theme });
}

async function openItem(
  item: Item,
  active = true,
  options?: { windowId?: number; sameWindowOnly?: boolean },
) {
  if (!webUrl(item.url) || item.deletedAt !== null) throw new Error('NO_WEB_PAGE');
  attemptedTabEnrichments.delete(item.id);
  const settings = await getSettings();
  const tab = active
    ? await openSavedTab(item.url, options?.windowId, { sameWindowOnly: options?.sameWindowOnly })
    : await chrome.tabs.create({ url: item.url, active, ...(options?.windowId === undefined ? {} : { windowId: options.windowId }) });
  if (settings.autoMarkReading && await markReading(item.id)) notifyLibrary();
  if (tab.id !== undefined && tab.status === 'complete') {
    await attachReading(tab.id, tab.url, item, { tab });
  }
  return tab;
}

async function openNoteSplit(itemId: string, windowId?: number, boardTabId?: number) {
  beginNoteSplitOpen(windowId);
  let item: Item | undefined;
  let tab: chrome.tabs.Tab;
  try {
    item = await getSavedPage(itemId);
    if (!item || !webUrl(item.url) || item.deletedAt !== null) throw new Error('NO_WEB_PAGE');
    tab = await openItem(item, true, { windowId, sameWindowOnly: windowId !== undefined });
    const targetWindowId = tab.windowId ?? windowId;
    if (tab.id !== undefined && targetWindowId !== undefined) {
      await registerNoteSplitTab({
        tabId: tab.id,
        windowId: targetWindowId,
        itemId: item.id,
        url: item.url,
        canonicalKey: item.canonicalKey,
        boundAt: Date.now(),
      });
      await chrome.sidePanel.setOptions?.({ tabId: tab.id, enabled: true, path: 'sidepanel.html' }).catch(() => {});
    }
    if (boardTabId !== undefined && boardTabId !== tab.id) {
      await chrome.sidePanel.setOptions?.({ tabId: boardTabId, enabled: false }).catch(() => {});
    }
    void chrome.runtime.sendMessage({
      type: 'DOTMARK_OPEN_NOTE_PANEL',
      tabId: tab.id,
      itemId: item.id,
      canonicalKey: item.canonicalKey,
      windowId: targetWindowId,
    }).catch(() => {});
    return { tabId: tab.id, windowId: tab.windowId };
  } catch (error) {
    clearPanelHandoff(windowId);
    throw error;
  } finally {
    endNoteSplitOpen(windowId);
  }
}

function afterCapture(tab: chrome.tabs.Tab, item: Item) {
  notifyLibrary();
  if (tab.id !== undefined) void attachReading(tab.id, tab.url, item, { tab, skipEnrich: true }).catch(() => {});
}

function enrich(
  item: Item,
  inspect: () => ReturnType<typeof inspectPage>,
  update = ({ metadata }: Awaited<ReturnType<typeof inspectPage>>) => enrichSavedPage(item.id, metadata),
) {
  const task = inspect().then(async result => {
    if (await update(result)) {
      notifyLibrary();
      await logCapture(result.coverSource);
    }
    return result.canFetchCover;
  }).catch(async () => {
    await logDiagnostic('enrichment', 'failed');
    return false;
  }).finally(() => { pendingEnrichments.delete(item.id); });
  pendingEnrichments.set(item.id, task);
  return task;
}

function startEnrichment(item: Item, pending: Awaited<ReturnType<typeof inspectQuickCapture>>) {
  if (!pending.needsEnrichment || item.deletedAt !== null || item.archivedAt !== null) return false;
  if (pendingEnrichments.has(item.id)) return true;
  if (pendingEnrichments.size >= maxPendingEnrichments) return false;

  const previousTitle = pending.initial.metadata.title.trim().slice(0, 500);
  void enrich(item, pending.finish, ({ metadata }) => enrichSavedPage(item.id, metadata, previousTitle));
  return true;
}

async function saveBookmarkToBoard(rawUrl: string, rawTitle?: string, projectId?: string | null) {
  const url = webUrl(rawUrl);
  const key = url && canonicalKey(url.href);
  if (!url || !key) throw new Error('NO_WEB_PAGE');

  const existing = await findSavedPage(url.href);
  if (existing && existing.deletedAt === null && existing.archivedAt === null) {
    return { itemId: existing.id, alreadyInBoard: true };
  }

  const fallbackTitle = typeof rawTitle === 'string' ? rawTitle.trim() : '';
  const openTabs = typeof chrome.tabs?.query === 'function' ? await chrome.tabs.query({}).catch(() => []) : [];
  const matchingTab = openTabs.find(candidate => !candidate.discarded && candidate.id !== undefined
    && candidate.url && canonicalKey(candidate.url) === key);
  if (matchingTab) {
    const quick = await inspectQuickCapture(matchingTab);
    const metadata = {
      ...quick.initial.metadata,
      title: quick.initial.metadata.title || fallbackTitle || url.href,
    };
    const item = await savePage(metadata, projectId ?? null);
    void logCapture(quick.initial.coverSource);
    startEnrichment(item, quick);
    notifyLibrary();
    return { itemId: item.id, alreadyInBoard: false };
  }

  const videoCover = youtubeThumbnailUrls(url.href)[0] ?? '';
  const item = await savePage({
    url: url.href,
    title: fallbackTitle || url.href,
    summary: '',
    siteName: url.hostname,
    coverUrl: videoCover,
    faviconUrl: '',
  }, projectId ?? null);
  notifyLibrary();
  if (needsMetadataEnrichment(item) && !pendingEnrichments.has(item.id) && pendingEnrichments.size < maxPendingEnrichments) {
    void enrich(item, () => inspectBookmarkUrl(url.href, fallbackTitle || undefined));
  }
  return { itemId: item.id, alreadyInBoard: false };
}

async function captureCurrent(tab?: chrome.tabs.Tab, projectId?: string | null, notifyToast = false) {
  if (!tab) throw new Error('NO_WEB_PAGE');
  const capture = await inspectQuickCapture(tab);
  const item = await savePage(capture.initial.metadata, projectId);
  void logCapture(capture.initial.coverSource);
  const queued = startEnrichment(item, capture);
  if (notifyToast) void showSaveToast(tab, { kind: 'page', title: item.title }).catch(() => {});
  afterCapture(tab, item);
  return { count: 1, title: item.title, coverUrl: item.coverUrl, coverPending: queued && !item.coverUrl && !item.coverEdited };
}

async function repairCurrentCover(tab: chrome.tabs.Tab) {
  const item = tab.url && await findSavedPage(tab.url);
  if (!item || item.deletedAt !== null || item.archivedAt !== null) throw new Error('NO_WEB_PAGE');
  if (item.coverUrl || item.coverEdited) return { count: 1, coverUrl: item.coverUrl, coverPending: false };

  const pending = pendingEnrichments.get(item.id);
  const hadAccess = await pending;
  let saved = pending ? await getSavedPage(item.id) : item;
  // A repair can grant access after the background attempt already found the site unreadable.
  if (!hadAccess && saved?.deletedAt === null && saved.archivedAt === null && !saved.coverUrl && !saved.coverEdited) {
    if (tab.id !== undefined) invalidateCapturePreview(tab.id);
    await (pendingEnrichments.get(item.id) ?? enrich(item, () => inspectPage(tab, true)));
    saved = await getSavedPage(item.id);
  }
  return { count: 1, coverUrl: saved?.deletedAt === null ? saved.coverUrl : '', coverPending: false };
}

async function previewCurrent(tab: chrome.tabs.Tab) {
  const { metadata, canReadPage } = await inspectPage(tab);
  await requestedTab(tab.windowId, tab.id, metadata.url);
  if (metadata.coverUrl) await fillMissingCover(metadata.url, metadata.coverUrl);
  return { ...metadata, canReadPage };
}

async function captureCurrentNote(tab: chrome.tabs.Tab, changes: ManualNoteEdits, projectId?: string | null) {
  const url = tab.url || tab.pendingUrl;
  if (!url) throw new Error('NO_WEB_PAGE');
  const existing = await findSavedPage(url);
  const hasSavedCover = existing?.deletedAt === null && (existing.coverUrl || existing.coverEdited);
  const target = tab.url ? tab : { ...tab, url };
  const capture = hasSavedCover ? undefined : await inspectQuickCapture(target);
  const metadata = capture?.initial.metadata ?? existing;
  if (!metadata) throw new Error('NO_WEB_PAGE');
  const { item, note } = await savePageWithNote(metadata, changes, projectId);
  if (capture) {
    void logCapture(capture.initial.coverSource);
    startEnrichment(item, capture);
  }
  afterCapture(target, item);
  return note;
}

async function findMatchingOpenTab(url: string, preferredWindowId?: number): Promise<chrome.tabs.Tab | undefined> {
  const key = canonicalKey(url);
  if (!key || typeof chrome.tabs?.query !== 'function') return undefined;
  const tabs = await chrome.tabs.query({}).catch(() => []);
  const matches = tabs
    .filter(candidate => candidate.id !== undefined && !candidate.discarded
      && canonicalKey(candidate.pendingUrl || candidate.url || '') === key)
    .sort((a, b) => {
      const rank = (tab: chrome.tabs.Tab) => (tab.windowId === preferredWindowId ? 2 : 0) + (tab.active ? 1 : 0);
      return rank(b) - rank(a);
    });
  return matches[0];
}

async function captureCurrentAnchor(
  tab: chrome.tabs.Tab | undefined,
  options?: { itemId?: string; projectId?: string | null; fallbackSelectionText?: string },
) {
  let target = tab;
  if (!target && options?.itemId) {
    const saved = await getSavedPage(options.itemId);
    if (saved) target = await findMatchingOpenTab(saved.url);
  }
  const url = target?.url || target?.pendingUrl;
  if (!target || !url || !webUrl(url)) throw new Error('NO_WEB_PAGE');

  let anchor = target.id !== undefined ? await captureTabAnchor(target.id, url) : null;
  if (!anchor && options?.fallbackSelectionText?.trim()) {
    anchor = buildManualSelectionAnchor(url, options.fallbackSelectionText);
  }
  if (!anchor) throw new Error('CAPTURE_FAILED');

  if (options?.itemId) {
    const existingItem = await getSavedPage(options.itemId);
    if (existingItem && existingItem.deletedAt === null && existingItem.canonicalKey === canonicalKey(url)) {
      const note = await appendItemNoteAnchor(existingItem.id, anchor);
      afterCapture(target, existingItem);
      return { item: existingItem, note, anchor };
    }
  }

  const existing = await findSavedPage(url);
  const hasSavedCover = existing?.deletedAt === null && (existing.coverUrl || existing.coverEdited);
  const captureTarget = target.url ? target : { ...target, url };
  const quick = hasSavedCover ? undefined : await inspectQuickCapture(captureTarget);
  const metadata = quick?.initial.metadata ?? existing;
  if (!metadata) throw new Error('NO_WEB_PAGE');
  const { item, note } = await savePageWithAnchor(metadata, anchor, options?.projectId);
  if (quick) {
    void logCapture(quick.initial.coverSource);
    startEnrichment(item, quick);
  }
  afterCapture(captureTarget, item);
  return { item, note, anchor };
}

async function jumpToNoteAnchor(options: {
  itemId?: string;
  url?: string;
  anchor: NoteAnchor;
  windowId?: number;
}): Promise<{ mode: 'in-page' | 'text-fragment'; tier: AnchorMatchTier; degraded: boolean }> {
  const savedItem = options.itemId ? await getSavedPage(options.itemId) : undefined;
  const targetUrl = webUrl(options.url)?.href ?? webUrl(savedItem?.url)?.href ?? webUrl(options.anchor.textFragmentUrl)?.href;
  if (!targetUrl) throw new Error('NO_WEB_PAGE');
  const fragmentUrl = webUrl(options.anchor.textFragmentUrl)?.href ?? targetUrl;
  const openTab = await findMatchingOpenTab(targetUrl, options.windowId);

  if (openTab?.id !== undefined) {
    await chrome.tabs.update(openTab.id, { active: true }).catch(() => undefined);
    if (openTab.windowId !== undefined) {
      await chrome.windows?.update?.(openTab.windowId, { focused: true }).catch(() => undefined);
    }
    const { language, theme } = await getSettings();
    const outcome = await jumpTabToAnchor(openTab.id, options.anchor, { language, theme });
    if (outcome.ok) {
      void logDiagnostic('jump-anchor', outcome.degraded ? 'degraded' : 'in-page');
      return { mode: 'in-page', tier: outcome.tier, degraded: outcome.degraded };
    }
    if (fragmentUrl !== openTab.url && fragmentUrl.includes('#:~:text=')) {
      await chrome.tabs.update(openTab.id, { url: fragmentUrl, active: true }).catch(() => undefined);
    }
    void logDiagnostic('jump-anchor', 'text-fragment');
    return { mode: 'text-fragment', tier: 'not-found', degraded: true };
  }

  await chrome.tabs.create({
    url: fragmentUrl,
    active: true,
    ...(options.windowId === undefined ? {} : { windowId: options.windowId }),
  });
  void logDiagnostic('jump-anchor', 'text-fragment');
  return { mode: 'text-fragment', tier: 'exact-quote', degraded: false };
}

async function captureWindow(windowId?: number) {
  if (windowId === undefined) throw new Error('NO_WEB_PAGE');
  const count = await saveWindow(windowId);
  if (!count) throw new Error('NO_WEB_PAGE');
  void logDiagnostic('save-window', 'saved');
  notifyLibrary();
  return { count };
}

function reply(operation: Promise<unknown>, send: (result: unknown) => void, event: DiagnosticEvent) {
  void operation.then(
    data => send({ ok: true, data }),
    (error: unknown) => {
      const code = operationError(error);
      void logDiagnostic(event, code);
      send({ ok: false, error: code });
    },
  );
  return true;
}

export default defineBackground(() => {
  logRuntimeErrors('background');
  // Keep FileSystemDirectoryHandle out of the Service Worker: mark pending sync and notify open extension windows.
  onLibraryMutated(origin => {
    if (origin === 'remote-obsidian') return;
    void hasLocalHandle('obsidian-vault').then(async connected => {
      if (!connected) return;
      await setLocalHandle('obsidian-sync-pending', '1');
      void chrome.runtime.sendMessage({ type: 'DOTMARK_OBSIDIAN_SYNC_TRIGGER' }).catch(() => {});
    }).catch(() => {});
  });
  let menuRefresh: Promise<void> | undefined;
  const refreshMenus = () => {
    menuRefresh ??= installMenus().catch(() => logDiagnostic('background', 'menu-failed')).finally(() => { menuRefresh = undefined; });
  };
  const refresh = () => {
    refreshMenus();
    void syncRestoredBoards().catch(() => {});
    void chrome.alarms?.create?.(trashCleanupAlarm, { periodInMinutes: trashCleanupIntervalMinutes });
    void chrome.alarms?.create?.(readCleanupAlarm, { periodInMinutes: readCleanupIntervalMinutes });
    void runAutoTrashCleanup().then(cleaned => { if (cleaned > 0) notifyLibrary(); })
      .catch(() => logDiagnostic('cleanup', 'failed'));
    void runAutoReadCleanup().then(cleaned => { if (cleaned > 0) notifyLibrary(); })
      .catch(() => logDiagnostic('cleanup', 'failed'));
  };
  chrome.runtime.onInstalled.addListener(() => {
    void clearAvailableUpdate().catch(() => {});
    refresh();
  });
  chrome.runtime.onStartup.addListener(refresh);
  chrome.runtime.onUpdateAvailable?.addListener(details => {
    void recordCloudUpdateAvailable(details?.version).catch(() => {});
  });
  void hydrateNoteSplitCache().catch(() => {});
  void hydrateOpenPanels().catch(() => {});
  void finalizePendingLocalHotUpgrade().then(async finalized => {
    if (!finalized?.reopenSettings) return;
    const optionsUrl = chrome.runtime.getURL('options.html#updates');
    const baseOptionsUrl = chrome.runtime.getURL('options.html');
    const tabs = await chrome.tabs.query({});
    const existing = tabs.find(tab => tab.url?.startsWith(baseOptionsUrl)
      && (finalized.reopenWindowId === undefined || tab.windowId === finalized.reopenWindowId));
    if (existing?.id !== undefined) {
      await chrome.tabs.update(existing.id, { active: true, url: optionsUrl });
      if (existing.windowId !== undefined) {
        await chrome.windows?.update?.(existing.windowId, { focused: true }).catch(() => {});
      }
      return;
    }
    if (finalized.reopenWindowId !== undefined) {
      await chrome.tabs.create({ url: optionsUrl, windowId: finalized.reopenWindowId })
        .catch(() => chrome.tabs.create({ url: optionsUrl }));
      return;
    }
    await chrome.tabs.create({ url: optionsUrl });
  }).catch(() => {});
  void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
  chrome.action?.onClicked?.addListener(tab => {
    void showSidePanel(tab).catch(() => {});
  });
  chrome.sidePanel.onOpened?.addListener(({ windowId }) => {
    markPanelOpen(windowId);
    void activeTab(windowId).then(async tab => {
      if (!tab || !isPanelOpenInWindow(windowId)) return;
      if (isBoardTab(tab)) {
        if (isOpeningNoteSplit(windowId) || await hasBoardPanelHandoff(windowId)) return;
        if (!isPanelOpenInWindow(windowId)) return;
        setBoardPanelWindow(windowId, true);
        setRegularPanelWindow(windowId, true);
        return;
      }
      if (tab.id !== undefined) void rememberSidePanelTab(windowId, tab.id).catch(() => {});
      return syncBoardPanel(tab);
    }).catch(() => {});
  });
  chrome.sidePanel.onClosed?.addListener(({ windowId }) => {
    markPanelClosed(windowId);
    setBoardPanelWindow(windowId, false);
    void activeTab(windowId).then(async tab => {
      if (!tab || tab.id === undefined) {
        setRegularPanelWindow(windowId, false);
        return;
      }
      const binding = await getNoteSplitTab(tab.id);
      if (binding) {
        await removeNoteSplitTab(tab.id);
        await syncBoardPanel(tab);
      } else {
        setRegularPanelWindow(windowId, false);
      }
    }).catch(() => {});
  });

  chrome.commands.onCommand.addListener((command, tab) => {
    if (command === 'toggle-side-panel') {
      // Must call sidePanel.open() synchronously in the command user-gesture turn when tab is provided.
      if (tab) {
        toggleSidePanelFromShortcut(tab);
      } else {
        void activeTab().then(target => {
          if (target) toggleSidePanelFromShortcut(target);
        });
      }
      return;
    }
    if (command === 'save-current') {
      void (async () => {
        const target = tab ?? await activeTab();
        try {
          await captureCurrent(target, undefined, true);
          await logDiagnostic('shortcut-save-page', 'saved');
        } catch (error) {
          await logDiagnostic('shortcut-save-page', operationError(error));
          await showSaveErrorToast(target, error);
        }
      })();
    }
    if (command === 'save-window') {
      void (async () => {
        const target = tab ?? await activeTab();
        try {
          const { count } = await captureWindow(target?.windowId);
          await logDiagnostic('shortcut-save-window', 'saved');
          await showSaveToast(target, { kind: 'window', count });
        } catch (error) {
          await logDiagnostic('shortcut-save-window', operationError(error));
          await showSaveErrorToast(target, error);
        }
      })();
    }
  });

  chrome.contextMenus.onClicked.addListener((info, tab) => {
    if (info.menuItemId === openSidePanelMenu && tab) {
      void showSidePanel(tab).catch(() => {});
      return;
    }
    const logMenuFailure = (error: unknown) => logDiagnostic('context-menu', operationError(error));
    if (info.menuItemId === savePageMenu) {
      void (async () => {
        const target = tab ?? await activeTab();
        try {
          await captureCurrent(target, undefined, true);
        } catch (error) {
          await logMenuFailure(error);
          await showSaveErrorToast(target, error);
        }
      })();
    }
    if (info.menuItemId === saveLinkMenu && info.linkUrl) {
      void (async () => {
        const target = tab ?? await activeTab();
        try {
          await capture({ url: info.linkUrl });
          notifyLibrary();
          await showSaveToast(target, { kind: 'link' });
        } catch (error) {
          await logMenuFailure(error);
          await showSaveErrorToast(target, error);
        }
      })();
    }
    if (info.menuItemId === quoteSelectionMenu) {
      void (async () => {
        const target = tab ?? await activeTab();
        try {
          await captureCurrentAnchor(target, { fallbackSelectionText: info.selectionText });
          await showSaveToast(target, { kind: 'quote' });
        } catch (error) {
          await logMenuFailure(error);
          await showSaveErrorToast(target, error);
        }
      })();
    }
  });

  chrome.alarms.onAlarm.addListener(alarm => {
    if (alarm.name === windowCaptureAlarm) {
      void recoverWindowCaptures().then(changed => { if (changed) notifyLibrary(); })
        .catch(() => logDiagnostic('save-window', 'recovery-failed'));
    }
    if (alarm.name === trashCleanupAlarm) {
      void runAutoTrashCleanup().then(cleaned => { if (cleaned > 0) notifyLibrary(); })
        .catch(() => logDiagnostic('cleanup', 'failed'));
    }
    if (alarm.name === readCleanupAlarm) {
      void runAutoReadCleanup().then(cleaned => { if (cleaned > 0) notifyLibrary(); })
        .catch(() => logDiagnostic('cleanup', 'failed'));
    }
  });

  chrome.tabs.onCreated?.addListener(tab => {
    if (
      tab.id !== undefined
      && hasCachedNoteSplitTabsInWindow(tab.windowId)
      && !isRegularPanelWindow(tab.windowId)
      && !isOpeningNoteSplit(tab.windowId)
      && !hasActiveHandoffSync(tab.windowId)
      && !isCachedNoteSplitTab(tab.id)
    ) {
      void chrome.sidePanel.setOptions?.({ tabId: tab.id, enabled: false }).catch(() => {});
    }
  });
  chrome.tabs.onUpdated.addListener((tabId, changes, tab) => {
    if (changes.url || changes.status || changes.discarded) invalidateCapturePreview(tabId);
    if (changes.url || changes.status === 'complete') void syncBoardPanel(tab).catch(() => {});
    if (changes.status === 'complete' || (changes.url && tab.status === 'complete')) {
      void attachReading(tabId, tab.url, undefined, { tab }).catch(() => {});
    }
  });
  chrome.tabs.onRemoved.addListener(tabId => {
    invalidateCapturePreview(tabId);
    void forgetSidePanelTab(tabId).catch(() => {});
    void removeNoteSplitTab(tabId).then(({ removed }) => {
      if (!removed) return;
      return activeTab(removed.windowId).then(tab => tab && syncBoardPanel(tab));
    }).catch(() => {});
  });
  chrome.tabs.onAttached?.addListener((tabId, { newWindowId }) => {
    void moveNoteSplitTab(tabId, newWindowId).catch(() => {});
  });
  let stopBookmarkTracking = initBrowserBookmarkChangeTracking();
  const reattachBookmarkTracking = () => {
    stopBookmarkTracking();
    stopBookmarkTracking = initBrowserBookmarkChangeTracking();
  };
  chrome.permissions.onAdded?.addListener(permissions => {
    invalidateCapturePreview();
    attemptedTabEnrichments.clear();
    if (permissions?.permissions?.includes('bookmarks')) reattachBookmarkTracking();
  });
  chrome.permissions.onRemoved?.addListener(permissions => {
    invalidateCapturePreview();
    if (permissions?.permissions?.includes('bookmarks')) {
      stopBookmarkTracking();
      stopBookmarkTracking = () => {};
    }
  });
  chrome.tabs.onActivated.addListener(({ tabId }) => {
    void chrome.tabs.get(tabId).then(tab => {
      void syncBoardPanel(tab).catch(() => {});
      if (tab.status === 'complete') return attachReading(tabId, tab.url, undefined, { tab });
    }).catch(() => {});
  });

  let searchGeneration = 0;
  chrome.omnibox.onInputStarted.addListener(() => {
    void getSettings().then(({ language }) => chrome.omnibox.setDefaultSuggestion({
      description: language === 'en' ? 'Search your DotMark pages' : '搜索 DotMark 收藏的网页',
    })).catch(() => {});
  });
  chrome.omnibox.onInputChanged.addListener((text, suggest) => {
    const generation = ++searchGeneration;
    void searchLibrary(text).then(items => {
      if (generation === searchGeneration) suggest(items.map(suggestion));
    }).catch(() => { if (generation === searchGeneration) suggest([]); });
  });
  chrome.omnibox.onInputCancelled.addListener(() => { searchGeneration++; });
  chrome.omnibox.onInputEntered.addListener((text, disposition) => {
    searchGeneration++;
    void (async () => {
      const picked = webUrl(text) && await findSavedPage(text);
      const item = picked || (await searchLibrary(text))[0];
      if (item) await openItem(item, disposition !== 'newBackgroundTab');
    })().catch(() => {});
  });

  chrome.runtime.onMessage.addListener((message, sender, send) => {
    if (sender.id !== chrome.runtime.id || !message || typeof message !== 'object') return;
    if (message.type === 'DOTMARK_READING_POSITION') {
      const { itemId, url, scrollY } = message;
      if (!sender.tab || sender.frameId !== 0 || typeof itemId !== 'string'
        || typeof url !== 'string' || typeof scrollY !== 'number') return;
      const key = sender.url && canonicalKey(sender.url);
      if (!key || key !== canonicalKey(url)) return;
      return reply(trackScroll(itemId, url, scrollY), send, 'reading-position');
    }

    if (!sender.url?.startsWith(chrome.runtime.getURL(''))) return;
    const windowId = parseNonNegativeId(message.windowId);
    const selectedProject: unknown = message.projectId;
    const projectId = typeof selectedProject === 'string' || selectedProject === null ? selectedProject : undefined;
    if (message.type === 'DOTMARK_SIDE_PANEL_READY' && sender.url === chrome.runtime.getURL('sidepanel.html')) {
      if (windowId !== undefined) markPanelOpen(windowId);
      send({ ok: true, data: { tracked: windowId !== undefined } });
      return;
    }
    if (message.type === 'DOTMARK_OPEN_BOARD' && sender.url === chrome.runtime.getURL('sidepanel.html')) {
      const releaseNoteTabId = parseNonNegativeId(message.releaseNoteTabId);
      return reply(openBoardTab(sender, windowId, releaseNoteTabId), send, 'open-board');
    }
    if (message.type === 'DOTMARK_RETURN_TO_SIDEPANEL' && sender.url === chrome.runtime.getURL('board.html')) {
      const targetTabId = parseNonNegativeId(message.targetTabId);
      const boardTabId = parseNonNegativeId(message.boardTabId) ?? sender.tab?.id;
      const targetWindow = windowId ?? sender.tab?.windowId;
      if (targetWindow === undefined) return reply(Promise.reject(new Error('NO_WEB_PAGE')), send, 'side-panel');
      return reply(returnToSidePanel(targetWindow, boardTabId, targetTabId), send, 'side-panel');
    }
    if (message.type === 'DOTMARK_SAVE_CURRENT') {
      return reply(requestedTab(windowId, message.tabId, message.url)
        .then(tab => {
          if (message.repairCover === true) return repairCurrentCover(tab);
          const notifyToast = !isPanelOpenInWindow(tab.windowId);
          return captureCurrent(tab, projectId, notifyToast).catch(error => {
            if (notifyToast) void showSaveErrorToast(tab, error).catch(() => {});
            throw error;
          });
        }), send, 'save-page');
    }
    if (message.type === 'DOTMARK_SAVE_BOOKMARK' && typeof message.url === 'string') {
      const title = typeof message.title === 'string' ? message.title : undefined;
      return reply(saveBookmarkToBoard(message.url, title, projectId ?? null), send, 'save-page');
    }
    if (message.type === 'DOTMARK_PREVIEW_CURRENT' && typeof message.tabId === 'number' && typeof message.url === 'string') {
      return reply(requestedTab(windowId, message.tabId, message.url).then(previewCurrent), send, 'preview');
    }
    if (message.type === 'DOTMARK_SAVE_NOTE' && typeof message.tabId === 'number' && typeof message.url === 'string'
      && typeof message.handwrittenMd === 'string' && (message.displayMode === 'text' || message.displayMode === 'rich')) {
      const { handwrittenMd, displayMode } = message;
      return reply(requestedTab(windowId, message.tabId, message.url)
        .then(tab => captureCurrentNote(tab, { handwrittenMd, displayMode }, projectId)), send, 'save-note');
    }
    if (message.type === 'DOTMARK_SAVE_WINDOW') {
      return reply(activeTab(windowId).then(tab => {
        const targetWindowId = windowId ?? tab?.windowId;
        const notifyToast = targetWindowId !== undefined && !isPanelOpenInWindow(targetWindowId);
        return captureWindow(targetWindowId).then(result => {
          if (notifyToast) void showSaveToast(tab, { kind: 'window', count: result.count }).catch(() => {});
          return result;
        }, error => {
          if (notifyToast) void showSaveErrorToast(tab, error).catch(() => {});
          throw error;
        });
      }), send, 'save-window');
    }
    if (message.type === 'DOTMARK_LIST_RECENT') return reply(recentPages(), send, 'library');
    if (message.type === 'DOTMARK_OPEN_ITEM' && typeof message.itemId === 'string') {
      return reply(getSavedPage(message.itemId).then(item => {
        if (!item) throw new Error('NO_WEB_PAGE');
        return openItem(item);
      }), send, 'open-item');
    }
    if (message.type === 'DOTMARK_OPEN_NOTE' && typeof message.itemId === 'string') {
      const boardTabId = parseNonNegativeId(message.boardTabId);
      return reply(openNoteSplit(message.itemId, windowId, boardTabId), send, 'open-note');
    }
    if (message.type === 'DOTMARK_EXTRACT_BLOCKS') {
      return reply(requestedTab(windowId, message.tabId, message.url).then(tab => {
        const url = tab.url || tab.pendingUrl;
        if (tab.id === undefined || !url) throw new Error('NO_WEB_PAGE');
        return extractTabBlocks(tab.id, url);
      }), send, 'capture-anchor');
    }
    if (message.type === 'DOTMARK_CAPTURE_ANCHOR') {
      const itemId = typeof message.itemId === 'string' && message.itemId ? message.itemId : undefined;
      const targetPromise = message.tabId !== undefined || message.url !== undefined
        ? requestedTab(windowId, message.tabId, message.url)
        : activeTab(windowId);
      return reply(targetPromise.then(tab => captureCurrentAnchor(tab, { itemId, projectId })), send, 'capture-anchor');
    }
    if (message.type === 'DOTMARK_JUMP_TO_ANCHOR') {
      const anchor = decodeNoteAnchor(message.anchor);
      if (!anchor) return reply(Promise.reject(new Error('CAPTURE_FAILED')), send, 'jump-anchor');
      const itemId = typeof message.itemId === 'string' && message.itemId ? message.itemId : undefined;
      const url = typeof message.url === 'string' && message.url ? message.url : undefined;
      return reply(jumpToNoteAnchor({ itemId, url, anchor, windowId }), send, 'jump-anchor');
    }
  });
});
