import { defineBackground } from 'wxt/utils/define-background';
import {
  beginNoteSplitOpen, clearPanelHandoff, endNoteSplitOpen, forgetSidePanelTab, hasActiveHandoffSync,
  hasBoardPanelHandoff, hasCachedNoteSplitTabsInWindow, hydrateNoteSplitCache, hydrateOpenPanels, isBoardTab,
  isCachedNoteSplitTab, isExtensionPage, isOpeningNoteSplit, isPanelOpenInWindow, isRegularPanelWindow,
  markPanelClosed, markPanelOpen, moveNoteSplitTab, openBoardTab, registerNoteSplitTab, rememberSidePanelTab,
  removeNoteSplitTab, returnToSidePanel, setBoardPanelWindow, setRegularPanelWindow, syncBoardPanel,
  syncRestoredBoards, toggleSidePanelByGesture,
} from '../background/board-tab';
import { capture, inspectBookmarkUrl, inspectPage, inspectQuickCapture, invalidateCapturePreview, type CaptureTarget } from '../background/collector';
import { searchLibrary, suggestion } from '../background/omnibox';
import { operationError, parseNonNegativeId } from '../background/operation-input';
import { showSaveErrorToast, showSaveToast } from '../background/save-toast';
import { recoverWindowCaptures, saveWindow, windowCaptureAlarm } from '../background/window-capture';
import {
  appendItemNoteAnchor, enrichSavedPage, fillMissingCover, findSavedPage, getSavedPage, getSettings, hasLocalHandle,
  logCapture, logDiagnostic, logRuntimeErrors, markReading, onLibraryMutated, readCleanupAlarm,
  readCleanupIntervalMinutes, recentPages, refreshSavedPageMetadata, runAutoReadCleanup, runAutoTrashCleanup, savePage,
  savePageWithAnchor, savePageWithNote, setLocalHandle, trackScroll, trashCleanupAlarm, trashCleanupIntervalMinutes,
  webUrl, type ManualNoteEdits, type PageCaptureMetadata,
} from '../core/db/library';
import type { Item, NoteAnchor } from '../core/db/types';
import type { DiagnosticEvent } from '../core/diagnostics';
import {
  buildManualSelectionAnchor, captureTabAnchor, extractTabBlocks, jumpTabToAnchor, type AnchorMatchTier,
} from '../core/lateron/anchors';
import { startReadingPosition } from '../core/lateron/reading-position';
import { findMatchingTabs, openSavedTab } from '../core/lateron/tab-navigation';
import { canonicalKey, youtubeThumbnailUrls } from '../core/lateron/url';
import { getNoteSplitTab } from '../core/note-split';
import { getReadingPosition } from '../core/reading-positions';
import { initBrowserBookmarkChangeTracking } from '../core/sync/bookmark-changelog';
import { decodeNoteAnchor, notifyLibraryChanged, OBSIDIAN_SYNC_MESSAGE } from '../core/sync/shared';
import { clearAvailableUpdate, finalizePendingLocalHotUpgrade, recordCloudUpdateAvailable } from '../core/update';

const savePageMenu = 'dotmark.save-page';
const saveLinkMenu = 'dotmark.save-link';
const quoteSelectionMenu = 'dotmark.quote-selection';
const openSidePanelMenu = 'dotmark.open-side-panel';
const maxPendingEnrichments = 4;
const tabEnrichmentCooldownMs = 5 * 60_000;
const maxAttemptedTabEnrichments = 200;
const pendingEnrichments = new Map<string, Promise<boolean>>();
const attemptedTabEnrichments = new Map<string, number>();

const tabUrl = (tab?: chrome.tabs.Tab) => tab?.url || tab?.pendingUrl;
const withTabUrl = (tab: chrome.tabs.Tab): chrome.tabs.Tab => (tab.url ? tab : { ...tab, url: tab.pendingUrl });
const nonEmptyString = (value: unknown) => (typeof value === 'string' && value ? value : undefined);
const focusWindow = (windowId?: number) =>
  windowId !== undefined ? chrome.windows?.update?.(windowId, { focused: true }).catch(() => undefined) : Promise.resolve(undefined);

const findMatchingOpenTab = async (url: string, preferredWindowId?: number) =>
  (await findMatchingTabs(url, { preferredWindowId, skipDiscarded: true }))[0];

function showSidePanel(tab: chrome.tabs.Tab): Promise<void> {
  const board = isBoardTab(tab);
  if (board) {
    setBoardPanelWindow(tab.windowId, true);
    setRegularPanelWindow(tab.windowId, true);
  } else if (tab.id !== undefined) {
    invalidateCapturePreview(tab.id);
    void rememberSidePanelTab(tab.windowId, tab.id).catch(() => {});
    if (!isCachedNoteSplitTab(tab.id)) setRegularPanelWindow(tab.windowId, true);
  }
  if (tab.id !== undefined) {
    void chrome.sidePanel.setOptions?.({ tabId: tab.id, enabled: true, path: 'sidepanel.html' }).catch(() => {});
  }
  return chrome.sidePanel.open({ windowId: tab.windowId }).then(() => {
    markPanelOpen(tab.windowId);
    if (!board && tab.id !== undefined) {
      void chrome.runtime.sendMessage({ type: 'DOTMARK_REFRESH_PAGE_PREVIEW', tabId: tab.id }).catch(() => {});
    }
  }).catch(error => {
    void logDiagnostic('side-panel', 'open-failed');
    throw error;
  });
}

function toggleSidePanelFromShortcut(tab: chrome.tabs.Tab) {
  const action = toggleSidePanelByGesture(tab, {
    onOpen: target => showSidePanel(target).then(
      () => { void logDiagnostic('shortcut-toggle-panel', 'opened'); },
      error => { void logDiagnostic('shortcut-toggle-panel', 'failed'); throw error; },
    ),
    onCloseFallback: async windowId => {
      await chrome.runtime.sendMessage({ type: 'DOTMARK_CLOSE_SIDE_PANEL', windowId }).catch(() => {
        void logDiagnostic('side-panel', 'close-failed');
      });
    },
  });
  if (action === 'closing') void logDiagnostic('shortcut-toggle-panel', 'closed');
}

async function installMenus() {
  const en = (await getSettings()).language === 'en';
  await chrome.contextMenus.removeAll();
  const specs: Array<[string, string, string, `${chrome.contextMenus.ContextType}`]> = [
    [savePageMenu, 'Save page to DotMark', '收藏网页到 DotMark', 'page'],
    [saveLinkMenu, 'Save link to DotMark', '收藏链接到 DotMark', 'link'],
    [quoteSelectionMenu, 'Quote selection to DotMark note', '引用选中段落到 DotMark 笔记', 'selection'],
    [openSidePanelMenu, 'Open DotMark side panel', '打开 DotMark 侧边栏', 'action'],
  ];
  for (const [id, enTitle, zhTitle, context] of specs) {
    chrome.contextMenus.create({ id, title: en ? enTitle : zhTitle, contexts: [context] });
  }
}

async function activeTab(windowId?: number) {
  const [tab] = await chrome.tabs.query(windowId === undefined
    ? { active: true, lastFocusedWindow: true } : { active: true, windowId });
  return tab;
}

async function requestedTab(windowId: number | undefined, tabId: unknown, url: unknown) {
  const current = await activeTab(windowId);
  if (!current) throw new Error('NO_WEB_PAGE');
  if (tabId !== undefined && tabId !== current.id) throw new Error('STALE_PAGE');
  if (url !== undefined) {
    const expected = typeof url === 'string' && canonicalKey(url);
    const currentUrl = tabUrl(current);
    if (!expected || !currentUrl || canonicalKey(currentUrl) !== expected) throw new Error('STALE_PAGE');
  }
  return current;
}

const needsMetadataEnrichment = (item: Item) =>
  item.deletedAt === null && item.archivedAt === null
  && ((!item.coverUrl && !item.coverEdited) || (!item.summary && !item.summaryEdited));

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
  const target: CaptureTarget = { id: tabId, url, title: tab?.title, favIconUrl: tab?.favIconUrl, discarded: tab?.discarded };
  void enrich(item, () => inspectPage(target, false), async ({ canReadPage, metadata }) =>
    canReadPage
      ? refreshSavedPageMetadata(item.id, metadata)
      : needsMetadataEnrichment(item) && enrichSavedPage(item.id, { ...metadata, faviconUrl: target.favIconUrl || '' }),
  );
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
  const [{ language, theme }, savedY] = await Promise.all([getSettings(), getReadingPosition(item)]);
  await startReadingPosition(tabId, { itemId: item.id, url, savedY, language, theme });
}

async function openItem(item: Item, active = true, options?: { windowId?: number; sameWindowOnly?: boolean }) {
  if (!webUrl(item.url) || item.deletedAt !== null) throw new Error('NO_WEB_PAGE');
  attemptedTabEnrichments.delete(item.id);
  const settings = await getSettings();
  const tab = active
    ? await openSavedTab(item.url, options?.windowId, { sameWindowOnly: options?.sameWindowOnly })
    : await chrome.tabs.create({ url: item.url, active, ...(options?.windowId === undefined ? {} : { windowId: options.windowId }) });
  if (settings.autoMarkReading && await markReading(item.id)) notifyLibraryChanged();
  if (tab.id !== undefined && tab.status === 'complete') await attachReading(tab.id, tab.url, item, { tab });
  return tab;
}

async function openNoteSplit(itemId: string, windowId?: number, boardTabId?: number) {
  beginNoteSplitOpen(windowId);
  try {
    const item = await getSavedPage(itemId);
    if (!item || !webUrl(item.url) || item.deletedAt !== null) throw new Error('NO_WEB_PAGE');
    const tab = await openItem(item, true, { windowId, sameWindowOnly: windowId !== undefined });
    const targetWindowId = tab.windowId ?? windowId;
    if (tab.id !== undefined && targetWindowId !== undefined) {
      await registerNoteSplitTab({
        tabId: tab.id, windowId: targetWindowId, itemId: item.id,
        url: item.url, canonicalKey: item.canonicalKey, boundAt: Date.now(),
      });
      await chrome.sidePanel.setOptions?.({ tabId: tab.id, enabled: true, path: 'sidepanel.html' }).catch(() => {});
    }
    if (boardTabId !== undefined && boardTabId !== tab.id) {
      await chrome.sidePanel.setOptions?.({ tabId: boardTabId, enabled: false }).catch(() => {});
    }
    void chrome.runtime.sendMessage({
      type: 'DOTMARK_OPEN_NOTE_PANEL', tabId: tab.id, itemId: item.id,
      canonicalKey: item.canonicalKey, windowId: targetWindowId,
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
  notifyLibraryChanged();
  if (tab.id !== undefined) void attachReading(tab.id, tabUrl(tab), item, { tab, skipEnrich: true }).catch(() => {});
}

function enrich(
  item: Item,
  inspect: () => ReturnType<typeof inspectPage>,
  update = ({ metadata }: Awaited<ReturnType<typeof inspectPage>>) => enrichSavedPage(item.id, metadata),
) {
  const task = inspect().then(async result => {
    if (await update(result)) {
      notifyLibraryChanged();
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

function finalizeQuickCapture(quick: Awaited<ReturnType<typeof inspectQuickCapture>>, item: Item): boolean {
  void logCapture(quick.initial.coverSource);
  return startEnrichment(item, quick);
}

async function captureAndSave<T extends { item: Item }>(
  tab: chrome.tabs.Tab,
  save: (metadata: PageCaptureMetadata) => Promise<T>,
): Promise<T> {
  const url = tabUrl(tab);
  if (!url) throw new Error('NO_WEB_PAGE');
  const existing = await findSavedPage(url);
  const hasSavedCover = existing?.deletedAt === null && (existing.coverUrl || existing.coverEdited);
  const target = withTabUrl(tab);
  const quick = hasSavedCover ? undefined : await inspectQuickCapture(target);
  const metadata = quick?.initial.metadata ?? existing;
  if (!metadata) throw new Error('NO_WEB_PAGE');
  const result = await save(metadata);
  if (quick) finalizeQuickCapture(quick, result.item);
  afterCapture(target, result.item);
  return result;
}

async function saveBookmarkToBoard(rawUrl: string, rawTitle?: string, projectId?: string | null) {
  const url = webUrl(rawUrl);
  if (!url || !canonicalKey(url.href)) throw new Error('NO_WEB_PAGE');
  const existing = await findSavedPage(url.href);
  if (existing && existing.deletedAt === null && existing.archivedAt === null) {
    return { itemId: existing.id, alreadyInBoard: true };
  }

  const fallbackTitle = typeof rawTitle === 'string' ? rawTitle.trim() : '';
  const matchingTab = await findMatchingOpenTab(url.href);
  if (matchingTab) {
    const quick = await inspectQuickCapture(withTabUrl(matchingTab));
    const item = await savePage({
      ...quick.initial.metadata, title: quick.initial.metadata.title || fallbackTitle || url.href,
    }, projectId ?? null);
    finalizeQuickCapture(quick, item);
    notifyLibraryChanged();
    return { itemId: item.id, alreadyInBoard: false };
  }

  const item = await savePage({
    url: url.href, title: fallbackTitle || url.href, summary: '', siteName: url.hostname,
    coverUrl: youtubeThumbnailUrls(url.href)[0] ?? '', faviconUrl: '',
  }, projectId ?? null);
  notifyLibraryChanged();
  if (needsMetadataEnrichment(item) && !pendingEnrichments.has(item.id) && pendingEnrichments.size < maxPendingEnrichments) {
    void enrich(item, () => inspectBookmarkUrl(url.href, fallbackTitle || undefined));
  }
  return { itemId: item.id, alreadyInBoard: false };
}

async function captureCurrent(tab?: chrome.tabs.Tab, projectId?: string | null, notifyToast = false) {
  if (!tab) throw new Error('NO_WEB_PAGE');
  const target = withTabUrl(tab);
  const quick = await inspectQuickCapture(target);
  const item = await savePage(quick.initial.metadata, projectId);
  const queued = finalizeQuickCapture(quick, item);
  if (notifyToast) void showSaveToast(target, { kind: 'page', title: item.title }).catch(() => {});
  afterCapture(target, item);
  return { count: 1, title: item.title, coverUrl: item.coverUrl, coverPending: queued && !item.coverUrl && !item.coverEdited };
}

async function repairCurrentCover(tab: chrome.tabs.Tab) {
  const target = withTabUrl(tab);
  const item = target.url && await findSavedPage(target.url);
  if (!item || item.deletedAt !== null || item.archivedAt !== null) throw new Error('NO_WEB_PAGE');
  if (item.coverUrl || item.coverEdited) return { count: 1, coverUrl: item.coverUrl, coverPending: false };

  const pending = pendingEnrichments.get(item.id);
  const hadAccess = await pending;
  let saved = pending ? await getSavedPage(item.id) : item;
  // A repair can grant access after the background attempt already found the site unreadable.
  if (!hadAccess && saved?.deletedAt === null && saved.archivedAt === null && !saved.coverUrl && !saved.coverEdited) {
    if (target.id !== undefined) invalidateCapturePreview(target.id);
    await (pendingEnrichments.get(item.id) ?? enrich(item, () => inspectPage(target, true)));
    saved = await getSavedPage(item.id);
  }
  return { count: 1, coverUrl: saved?.deletedAt === null ? saved.coverUrl : '', coverPending: false };
}

async function previewCurrent(tab: chrome.tabs.Tab) {
  const target = withTabUrl(tab);
  const { metadata, canReadPage } = await inspectPage(target);
  await requestedTab(target.windowId, target.id, metadata.url);
  if (metadata.coverUrl) await fillMissingCover(metadata.url, metadata.coverUrl);
  return { ...metadata, canReadPage };
}

async function captureCurrentAnchor(
  tab: chrome.tabs.Tab | undefined,
  options?: { itemId?: string; projectId?: string | null; fallbackSelectionText?: string; windowId?: number },
) {
  let target = tab;
  const existingItem = options?.itemId ? await getSavedPage(options.itemId) : undefined;
  if (existingItem?.deletedAt === null) {
    const currentUrl = tabUrl(target);
    if (!currentUrl || canonicalKey(currentUrl) !== existingItem.canonicalKey) {
      target = await findMatchingOpenTab(existingItem.url, options?.windowId ?? tab?.windowId);
    }
  }
  const url = tabUrl(target);
  if (!target || !url || !webUrl(url)) throw new Error('NO_WEB_PAGE');

  let anchor = target.id !== undefined ? await captureTabAnchor(target.id, url) : null;
  if (!anchor && options?.fallbackSelectionText?.trim()) anchor = buildManualSelectionAnchor(url, options.fallbackSelectionText);
  if (!anchor) throw new Error('CAPTURE_FAILED');

  if (existingItem?.deletedAt === null && existingItem.canonicalKey === canonicalKey(url)) {
    const note = await appendItemNoteAnchor(existingItem.id, anchor);
    afterCapture(target, existingItem);
    return { item: existingItem, note, anchor };
  }
  const { item, note } = await captureAndSave(target, metadata => savePageWithAnchor(metadata, anchor, options?.projectId));
  return { item, note, anchor };
}

async function jumpToNoteAnchor(options: {
  itemId?: string; url?: string; anchor: NoteAnchor; windowId?: number;
}): Promise<{ mode: 'in-page' | 'text-fragment'; tier: AnchorMatchTier; degraded: boolean }> {
  const savedItem = options.itemId ? await getSavedPage(options.itemId) : undefined;
  const targetUrl = webUrl(options.url)?.href ?? webUrl(savedItem?.url)?.href ?? webUrl(options.anchor.textFragmentUrl)?.href;
  if (!targetUrl) throw new Error('NO_WEB_PAGE');
  const fragmentUrl = webUrl(options.anchor.textFragmentUrl)?.href ?? targetUrl;
  const openTab = await findMatchingOpenTab(targetUrl, options.windowId);

  if (openTab?.id !== undefined) {
    await chrome.tabs.update(openTab.id, { active: true }).catch(() => undefined);
    await focusWindow(openTab.windowId);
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

  await chrome.tabs.create({ url: fragmentUrl, active: true, ...(options.windowId === undefined ? {} : { windowId: options.windowId }) });
  void logDiagnostic('jump-anchor', 'text-fragment');
  return { mode: 'text-fragment', tier: 'exact-quote', degraded: false };
}

async function captureWindow(windowId?: number) {
  if (windowId === undefined) throw new Error('NO_WEB_PAGE');
  const count = await saveWindow(windowId);
  if (!count) throw new Error('NO_WEB_PAGE');
  void logDiagnostic('save-window', 'saved');
  notifyLibraryChanged();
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

function runUserAction(tab: chrome.tabs.Tab | undefined, event: DiagnosticEvent, action: (target?: chrome.tabs.Tab) => Promise<void>) {
  void (async () => {
    const target = tab ?? await activeTab();
    try { await action(target); } catch (error) {
      await logDiagnostic(event, operationError(error));
      await showSaveErrorToast(target, error);
    }
  })();
}

export default defineBackground(() => {
  logRuntimeErrors('background');
  // Keep FileSystemDirectoryHandle out of the Service Worker: mark pending sync and notify open extension windows.
  onLibraryMutated(origin => {
    if (origin === 'remote-obsidian') return;
    void hasLocalHandle('obsidian-vault').then(async connected => {
      if (!connected) return;
      await setLocalHandle('obsidian-sync-pending', '1');
      void chrome.runtime.sendMessage({ type: OBSIDIAN_SYNC_MESSAGE }).catch(() => {});
    }).catch(() => {});
  });

  let menuRefresh: Promise<void> | undefined;
  const runCleanup = (task: () => Promise<number>) => {
    void task().then(cleaned => { if (cleaned > 0) notifyLibraryChanged(); }).catch(() => logDiagnostic('cleanup', 'failed'));
  };
  const refresh = () => {
    menuRefresh ??= installMenus().catch(() => logDiagnostic('background', 'menu-failed')).finally(() => { menuRefresh = undefined; });
    void syncRestoredBoards().catch(() => {});
    void chrome.alarms?.create?.(trashCleanupAlarm, { periodInMinutes: trashCleanupIntervalMinutes });
    void chrome.alarms?.create?.(readCleanupAlarm, { periodInMinutes: readCleanupIntervalMinutes });
    runCleanup(runAutoTrashCleanup);
    runCleanup(runAutoReadCleanup);
  };

  chrome.runtime.onInstalled.addListener(() => { void clearAvailableUpdate().catch(() => {}); refresh(); });
  chrome.runtime.onStartup.addListener(refresh);
  chrome.runtime.onUpdateAvailable?.addListener(details => { void recordCloudUpdateAvailable(details?.version).catch(() => {}); });
  void hydrateNoteSplitCache().catch(() => {});
  void hydrateOpenPanels().catch(() => {});
  void finalizePendingLocalHotUpgrade().then(async finalized => {
    if (!finalized?.reopenSettings) return;
    const optionsUrl = chrome.runtime.getURL('options.html#updates');
    const baseOptionsUrl = chrome.runtime.getURL('options.html');
    const existing = (await chrome.tabs.query({})).find(tab => tab.url?.startsWith(baseOptionsUrl)
      && (finalized.reopenWindowId === undefined || tab.windowId === finalized.reopenWindowId));
    if (existing?.id !== undefined) {
      await chrome.tabs.update(existing.id, { active: true, url: optionsUrl });
      await focusWindow(existing.windowId);
      return;
    }
    await chrome.tabs.create({ url: optionsUrl, ...(finalized.reopenWindowId === undefined ? {} : { windowId: finalized.reopenWindowId }) })
      .catch(() => chrome.tabs.create({ url: optionsUrl }));
  }).catch(() => {});

  void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
  chrome.action?.onClicked?.addListener(tab => { void showSidePanel(tab).catch(() => {}); });
  chrome.sidePanel.onOpened?.addListener(({ windowId }) => {
    markPanelOpen(windowId);
    void activeTab(windowId).then(async tab => {
      if (!tab || !isPanelOpenInWindow(windowId)) return;
      if (isBoardTab(tab)) {
        if (isOpeningNoteSplit(windowId) || await hasBoardPanelHandoff(windowId) || !isPanelOpenInWindow(windowId)) return;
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
      if (tab?.id !== undefined && await getNoteSplitTab(tab.id)) {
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
      if (tab) toggleSidePanelFromShortcut(tab);
      else void activeTab().then(target => { if (target) toggleSidePanelFromShortcut(target); });
    } else if (command === 'save-current') {
      runUserAction(tab, 'shortcut-save-page', async target => {
        await captureCurrent(target, undefined, true);
        await logDiagnostic('shortcut-save-page', 'saved');
      });
    } else if (command === 'save-window') {
      runUserAction(tab, 'shortcut-save-window', async target => {
        const { count } = await captureWindow(target?.windowId);
        await logDiagnostic('shortcut-save-window', 'saved');
        await showSaveToast(target, { kind: 'window', count });
      });
    }
  });

  chrome.contextMenus.onClicked.addListener((info, tab) => {
    if (info.menuItemId === openSidePanelMenu && tab) void showSidePanel(tab).catch(() => {});
    else if (info.menuItemId === savePageMenu) runUserAction(tab, 'context-menu', async t => { await captureCurrent(t, undefined, true); });
    else if (info.menuItemId === saveLinkMenu && info.linkUrl) {
      runUserAction(tab, 'context-menu', async t => {
        await capture({ url: info.linkUrl });
        notifyLibraryChanged();
        await showSaveToast(t, { kind: 'link' });
      });
    } else if (info.menuItemId === quoteSelectionMenu) {
      runUserAction(tab, 'context-menu', async t => {
        await captureCurrentAnchor(t, { fallbackSelectionText: info.selectionText });
        await showSaveToast(t, { kind: 'quote' });
      });
    }
  });

  chrome.alarms.onAlarm.addListener(alarm => {
    if (alarm.name === windowCaptureAlarm) {
      void recoverWindowCaptures().then(changed => { if (changed) notifyLibraryChanged(); })
        .catch(() => logDiagnostic('save-window', 'recovery-failed'));
    } else if (alarm.name === trashCleanupAlarm) runCleanup(runAutoTrashCleanup);
    else if (alarm.name === readCleanupAlarm) runCleanup(runAutoReadCleanup);
  });

  chrome.tabs.onCreated?.addListener(tab => {
    if (tab.id !== undefined && hasCachedNoteSplitTabsInWindow(tab.windowId) && !isRegularPanelWindow(tab.windowId)
      && !isOpeningNoteSplit(tab.windowId) && !hasActiveHandoffSync(tab.windowId) && !isCachedNoteSplitTab(tab.id)) {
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
    void removeNoteSplitTab(tabId).then(({ removed }) =>
      removed ? activeTab(removed.windowId).then(tab => tab && syncBoardPanel(tab)) : undefined,
    ).catch(() => {});
  });
  chrome.tabs.onAttached?.addListener((tabId, { newWindowId }) => { void moveNoteSplitTab(tabId, newWindowId).catch(() => {}); });
  chrome.tabs.onActivated.addListener(({ tabId }) => {
    void chrome.tabs.get(tabId).then(tab => {
      void syncBoardPanel(tab).catch(() => {});
      if (tab.status === 'complete') return attachReading(tabId, tab.url, undefined, { tab });
    }).catch(() => {});
  });

  let stopBookmarkTracking = initBrowserBookmarkChangeTracking();
  const refreshBookmarkTracking = (permissions: chrome.permissions.Permissions | undefined, added: boolean) => {
    invalidateCapturePreview();
    if (added) attemptedTabEnrichments.clear();
    if (permissions?.permissions?.includes('bookmarks')) {
      stopBookmarkTracking();
      stopBookmarkTracking = added ? initBrowserBookmarkChangeTracking() : () => {};
    }
  };
  chrome.permissions.onAdded?.addListener(p => refreshBookmarkTracking(p, true));
  chrome.permissions.onRemoved?.addListener(p => refreshBookmarkTracking(p, false));

  let searchGeneration = 0;
  chrome.omnibox.onInputStarted.addListener(() => {
    void getSettings().then(({ language }) => chrome.omnibox.setDefaultSuggestion({
      description: language === 'en' ? 'Search your DotMark pages' : '搜索 DotMark 收藏的网页',
    })).catch(() => {});
  });
  chrome.omnibox.onInputChanged.addListener((text, suggest) => {
    const generation = ++searchGeneration;
    void searchLibrary(text).then(items => { if (generation === searchGeneration) suggest(items.map(suggestion)); })
      .catch(() => { if (generation === searchGeneration) suggest([]); });
  });
  chrome.omnibox.onInputCancelled.addListener(() => { searchGeneration++; });
  chrome.omnibox.onInputEntered.addListener((text, disposition) => {
    searchGeneration++;
    void (async () => {
      const picked = webUrl(text) ? await findSavedPage(text) : undefined;
      const item = (picked?.deletedAt === null ? picked : undefined) || (await searchLibrary(text))[0];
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
    const projectId = typeof message.projectId === 'string' || message.projectId === null ? message.projectId : undefined;

    switch (message.type) {
      case 'DOTMARK_SIDE_PANEL_READY':
        if (!isExtensionPage(sender.url, 'sidepanel.html')) return;
        if (windowId !== undefined) markPanelOpen(windowId);
        send({ ok: true, data: { tracked: windowId !== undefined } });
        return;
      case 'DOTMARK_OPEN_BOARD':
        if (!isExtensionPage(sender.url, 'sidepanel.html')) return;
        return reply(openBoardTab(sender, windowId, parseNonNegativeId(message.releaseNoteTabId)), send, 'open-board');
      case 'DOTMARK_RETURN_TO_SIDEPANEL': {
        if (!isExtensionPage(sender.url, 'board.html')) return;
        const targetWindow = windowId ?? sender.tab?.windowId;
        if (targetWindow === undefined) return reply(Promise.reject(new Error('NO_WEB_PAGE')), send, 'side-panel');
        return reply(returnToSidePanel(targetWindow, parseNonNegativeId(message.boardTabId) ?? sender.tab?.id, parseNonNegativeId(message.targetTabId)), send, 'side-panel');
      }
      case 'DOTMARK_SAVE_CURRENT':
        return reply(requestedTab(windowId, message.tabId, message.url).then(tab => {
          if (message.repairCover === true) return repairCurrentCover(tab);
          const notifyToast = !isPanelOpenInWindow(tab.windowId);
          return captureCurrent(tab, projectId, notifyToast).catch(error => {
            if (notifyToast) void showSaveErrorToast(tab, error).catch(() => {});
            throw error;
          });
        }), send, 'save-page');
      case 'DOTMARK_SAVE_BOOKMARK':
        return typeof message.url === 'string'
          ? reply(saveBookmarkToBoard(message.url, typeof message.title === 'string' ? message.title : undefined, projectId ?? null), send, 'save-page')
          : undefined;
      case 'DOTMARK_PREVIEW_CURRENT':
        return typeof message.tabId === 'number' && typeof message.url === 'string'
          ? reply(requestedTab(windowId, message.tabId, message.url).then(previewCurrent), send, 'preview')
          : undefined;
      case 'DOTMARK_SAVE_NOTE': {
        if (typeof message.tabId !== 'number' || typeof message.url !== 'string'
          || typeof message.handwrittenMd !== 'string' || (message.displayMode !== 'text' && message.displayMode !== 'rich')) return;
        const changes: ManualNoteEdits = { handwrittenMd: message.handwrittenMd, displayMode: message.displayMode };
        return reply(requestedTab(windowId, message.tabId, message.url)
          .then(tab => captureAndSave(tab, metadata => savePageWithNote(metadata, changes, projectId)).then(({ note }) => note)), send, 'save-note');
      }
      case 'DOTMARK_SAVE_WINDOW':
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
      case 'DOTMARK_LIST_RECENT': return reply(recentPages(), send, 'library');
      case 'DOTMARK_OPEN_ITEM':
        return typeof message.itemId === 'string'
          ? reply(getSavedPage(message.itemId).then(item => { if (!item) throw new Error('NO_WEB_PAGE'); return openItem(item); }), send, 'open-item')
          : undefined;
      case 'DOTMARK_OPEN_NOTE':
        return typeof message.itemId === 'string'
          ? reply(openNoteSplit(message.itemId, windowId ?? sender.tab?.windowId, parseNonNegativeId(message.boardTabId) ?? sender.tab?.id), send, 'open-note')
          : undefined;
      case 'DOTMARK_EXTRACT_BLOCKS':
        return reply(requestedTab(windowId, message.tabId, message.url).then(tab => {
          const url = tabUrl(tab);
          if (tab.id === undefined || !url) throw new Error('NO_WEB_PAGE');
          return extractTabBlocks(tab.id, url);
        }), send, 'capture-anchor');
      case 'DOTMARK_CAPTURE_ANCHOR': {
        const target = message.tabId !== undefined || message.url !== undefined ? requestedTab(windowId, message.tabId, message.url) : activeTab(windowId);
        return reply(target.then(tab => captureCurrentAnchor(tab, { itemId: nonEmptyString(message.itemId), projectId, windowId })), send, 'capture-anchor');
      }
      case 'DOTMARK_JUMP_TO_ANCHOR': {
        const anchor = decodeNoteAnchor(message.anchor);
        return reply(
          anchor ? jumpToNoteAnchor({ itemId: nonEmptyString(message.itemId), url: nonEmptyString(message.url), anchor, windowId }) : Promise.reject(new Error('CAPTURE_FAILED')),
          send, 'jump-anchor',
        );
      }
    }
  });
});
