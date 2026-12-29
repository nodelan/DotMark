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
import {
  beginOmniboxSession, endOmniboxSession, invalidateOmniboxCache, invalidateOmniboxPrivacyStatus,
  isItemBlockedByPrivacyLock, searchLibrary, suggestion,
} from '../background/omnibox';
import { operationError, parseNonNegativeId } from '../background/operation-input';
import { mountSaveToast, showSaveErrorToast, showSaveToast, toastDurationMs } from '../background/save-toast';
import { recoverWindowCaptures, saveWindow, windowCaptureAlarm } from '../background/window-capture';
import {
  computeBookmarkLensFingerprint, generateBookmarkLens, generateBookmarkLensIncremental,
  getAiBookmarkLensConsent, getLatestCachedBookmarkLens, planSingleFolderBookmarkOrganization,
  saveCachedBookmarkLens,
} from '../core/ai/bookmark-lens';
import { hasAiHostPermission, isAiConfigReady, isValidAiProviderKind, normalizeAiConfig } from '../core/ai/config';
import {
  computeAiConfigFingerprint, getAiHealth, isAiActionableErrorCode, isAiHealthVerified,
  probeAiHealthLightweight, recordAiHealthFailure, recordAiHealthSuccess,
} from '../core/ai/health';
import {
  computeBoardLensFingerprint, generateBoardLens, generateBoardLensIncremental,
  getLatestCachedBoardLens, planProjectGroupAssignments, saveCachedBoardLens,
} from '../core/ai/lens';
import { isAiModelsEndpointReady, listAiModels } from '../core/ai/models';
import { getPrivateBookmarkFolderIds, getPrivateProjectIds } from '../core/ai/privacy-folders';
import { MAX_ORGANIZE_BOARD_ITEMS } from '../core/ai/prompts';
import {
  classifyPageToProject, generateAnchoredNote, generatePageSummary,
  planBoardOrganization, planBookmarkOrganization, testAiConnection,
} from '../core/ai/provider';
import {
  AiError, redactAiSecret,
  type AiBoardLensGroupInput, type AiBoardLensItemInput, type AiBoardLensProjectInput, type AiBookmarkLensFolderInput,
  type AiBookmarkLensItemInput, type AiConfig, type AiErrorCode, type AiFolderBookmarkInput,
  type AiFolderSubfolderInput, type AiOrganizeBookmarkFolderInput, type AiOrganizeBookmarkInput,
} from '../core/ai/types';
import {
  appendItemNoteAnchor, applyAiSummary, enrichSavedPage, fillMissingCover, findSavedPage, getAiSecret, getSavedPage,
  getSettings, hasLocalHandle, listActiveLibrarySnapshot, listBoardGroups, listProjects, logCapture, logDiagnostic, logRuntimeErrors,
  markReading, moveSavedPages, onLibraryMutated, readCleanupAlarm, readCleanupIntervalMinutes, recentPages,
  refreshSavedPageMetadata, runAutoReadCleanup, runAutoTrashCleanup, saveAiGeneratedNote, saveItemNote, savePage,
  savePageWithAiNote, savePageWithAnchor, savePageWithNote, setLocalHandle, setSavedPageAiSuggestion, trackScroll,
  trashCleanupAlarm, trashCleanupIntervalMinutes, webUrl, type ManualNoteEdits, type PageCaptureMetadata,
} from '../core/db/library';
import { detectBrowserLanguage, type Item, type Language, type NoteAnchor, type Theme } from '../core/db/types';
import type { DiagnosticDetail, DiagnosticEvent } from '../core/diagnostics';
import {
  buildManualSelectionAnchor, captureTabAnchor, extractTabBlocks, jumpTabToAnchor, type AnchorMatchTier,
} from '../core/lateron/anchors';
import { startReadingPosition } from '../core/lateron/reading-position';
import { findMatchingTabs, openSavedTab } from '../core/lateron/tab-navigation';
import { canonicalKey, youtubeThumbnailUrls } from '../core/lateron/url';
import { getNoteSplitTab } from '../core/note-split';
import {
  filterVisibleBoardItems, getPrivacyLockStatus, isPrivateContentLocked,
  PRIVACY_LOCK_CHANGED_MESSAGE, PRIVACY_UNLOCK_UNTIL_STORAGE_KEY,
} from '../core/privacy-lock';
import { getReadingPosition } from '../core/reading-positions';
import { initBrowserBookmarkChangeTracking } from '../core/sync/bookmark-changelog';
import {
  bootstrapGitSyncRepo, pollGitHubDeviceFlowOnce, startGitHubDeviceFlow, type GitBootstrapInput,
} from '../core/sync/git-quick-connect';
import {
  bumpLocalBoardEpoch, hasRemoteSyncPending, markRemoteSyncPending, readRemoteAutoSyncEligibility,
  REMOTE_SYNC_ALARM_NAME, REMOTE_SYNC_MSG_BACKUP, REMOTE_SYNC_MSG_GIT_BOOTSTRAP,
  REMOTE_SYNC_MSG_GITHUB_DEVICE_POLL, REMOTE_SYNC_MSG_GITHUB_DEVICE_START, REMOTE_SYNC_MSG_INSPECT,
  REMOTE_SYNC_MSG_RUN, REMOTE_SYNC_MSG_TEST, REMOTE_SYNC_MSG_TRIGGER_AUTO, syncRemoteSyncAlarmLightweight,
  type RemoteAutoSyncReason,
} from '../core/sync/remote-auto-sync-client';
import {
  buildPreRemoteSyncBackup, inspectRemoteInitialSync, runRemoteAutoSyncIfReady, runRemoteSync, testRemoteConnection,
} from '../core/sync/remote-sync';
import type { GitProviderKind, RemoteInitialSyncMode, RemoteProviderKind } from '../core/sync/remote-types';
import {
  createPendingSyncToken, createSyncScheduler, decodeNoteAnchor, notifyLibraryChanged, OBSIDIAN_SYNC_MESSAGE,
} from '../core/sync/shared';
import { clearAvailableUpdate, recordStoreUpdateAvailable } from '../core/update';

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

const MENU_TITLES: Record<Language, {
  savePage: string;
  saveLink: string;
  quoteSelection: string;
  openSidePanel: string;
}> = {
  'zh-CN': {
    savePage: '收藏网页到 DotMark',
    saveLink: '收藏链接到 DotMark',
    quoteSelection: '引用选中段落到 DotMark 笔记',
    openSidePanel: '打开 DotMark 侧边栏',
  },
  'zh-TW': {
    savePage: '收藏網頁到 DotMark',
    saveLink: '收藏連結到 DotMark',
    quoteSelection: '引用選取段落到 DotMark 筆記',
    openSidePanel: '開啟 DotMark 側邊欄',
  },
  en: {
    savePage: 'Save page to DotMark',
    saveLink: 'Save link to DotMark',
    quoteSelection: 'Quote selection to DotMark note',
    openSidePanel: 'Open DotMark side panel',
  },
  ja: {
    savePage: 'DotMark にページを保存',
    saveLink: 'DotMark にリンクを保存',
    quoteSelection: '選択箇所を DotMark ノートに引用',
    openSidePanel: 'DotMark サイドパネルを開く',
  },
  es: {
    savePage: 'Guardar página en DotMark',
    saveLink: 'Guardar enlace en DotMark',
    quoteSelection: 'Citar selección en nota de DotMark',
    openSidePanel: 'Abrir panel lateral de DotMark',
  },
};

const OMNIBOX_SUGGESTION: Record<Language, string> = {
  'zh-CN': '搜索 DotMark 收藏网页',
  'zh-TW': '搜尋 DotMark 收藏網頁',
  en: 'Search your DotMark pages',
  ja: 'DotMark の保存ページを検索',
  es: 'Buscar en tus páginas de DotMark',
};

async function installMenus() {
  const { language } = await getSettings();
  const titles = MENU_TITLES[language] ?? MENU_TITLES.en;
  await chrome.contextMenus.removeAll();
  const specs: Array<[string, string, `${chrome.contextMenus.ContextType}`]> = [
    [savePageMenu, titles.savePage, 'page'],
    [saveLinkMenu, titles.saveLink, 'link'],
    [quoteSelectionMenu, titles.quoteSelection, 'selection'],
    [openSidePanelMenu, titles.openSidePanel, 'action'],
  ];
  for (const [id, title, context] of specs) {
    chrome.contextMenus.create({ id, title, contexts: [context] });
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

const hasCompleteMetadata = (item: Item) =>
  Boolean(item.title && item.title !== item.url)
  && Boolean(item.summary || item.summaryEdited)
  && Boolean(item.coverUrl || item.coverEdited);

function maybeEnrichFromTab(tabId: number, url: string, item: Item, tab?: chrome.tabs.Tab) {
  if (item.deletedAt !== null || item.archivedAt !== null || (item.titleEdited && item.summaryEdited && item.coverEdited)) return;
  if (hasCompleteMetadata(item)) return;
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
  void enrich(item, () => inspectPage(target, false), async ({ canReadPage, metadata }) => {
    if (!canReadPage) {
      return needsMetadataEnrichment(item) && enrichSavedPage(item.id, { ...metadata, faviconUrl: target.favIconUrl || '' });
    }
    // Preserve AI-generated or already-populated summaries and existing covers (AGENTS.md: only backfill missing covers).
    const latest = (await getSavedPage(item.id)) ?? item;
    const preserveSummary = Boolean(latest.summary);
    const preserveCover = Boolean(latest.coverUrl);
    return refreshSavedPageMetadata(item.id, {
      ...metadata,
      ...(preserveSummary ? { summary: '' } : {}),
      ...(preserveCover ? { coverUrl: '' } : {}),
    });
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
  if (await isItemBlockedByPrivacyLock(item)) return;
  if (!options?.skipEnrich) maybeEnrichFromTab(tabId, url, item, options?.tab);
  const [{ language, theme }, savedY] = await Promise.all([getSettings(), getReadingPosition(item)]);
  await startReadingPosition(tabId, { itemId: item.id, url, savedY, language, theme });
}

async function openItem(item: Item, active = true, options?: { windowId?: number; sameWindowOnly?: boolean }) {
  if (!webUrl(item.url) || item.deletedAt !== null) throw new Error('NO_WEB_PAGE');
  if (await isItemBlockedByPrivacyLock(item)) throw new Error('NO_WEB_PAGE');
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
    if (!item || !webUrl(item.url) || item.deletedAt !== null || await isItemBlockedByPrivacyLock(item)) {
      throw new Error('NO_WEB_PAGE');
    }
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
  if (projectId && await isItemBlockedByPrivacyLock({ projectId })) throw new Error('CAPTURE_FAILED');
  const existing = await findSavedPage(url.href);
  if (existing && await isItemBlockedByPrivacyLock(existing)) throw new Error('CAPTURE_FAILED');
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

async function captureCurrent(tab?: chrome.tabs.Tab, projectId?: string | null, notifyToast = false, refreshExisting = false) {
  if (!tab) throw new Error('NO_WEB_PAGE');
  const target = withTabUrl(tab);
  if (projectId && await isItemBlockedByPrivacyLock({ projectId })) throw new Error('CAPTURE_FAILED');
  const existing = target.url ? await findSavedPage(target.url) : undefined;
  if (existing && await isItemBlockedByPrivacyLock(existing)) throw new Error('CAPTURE_FAILED');
  if (refreshExisting && target.id !== undefined) invalidateCapturePreview(target.id);
  const quick = await inspectQuickCapture(target);
  const item = await savePage(quick.initial.metadata, projectId, refreshExisting ? { refreshExisting: true } : undefined);
  const queued = finalizeQuickCapture(quick, item);
  if (notifyToast) void showSaveToast(target, { kind: 'page', title: item.title }).catch(() => {});
  afterCapture(target, item);
  void maybeRunPostCaptureAi(target, item, projectId).catch(() => {});
  return { count: 1, title: item.title, coverUrl: item.coverUrl, coverPending: queued && !item.coverUrl && !item.coverEdited };
}

async function repairCurrentCover(tab: chrome.tabs.Tab) {
  const target = withTabUrl(tab);
  const item = target.url && await findSavedPage(target.url);
  if (!item || item.deletedAt !== null || item.archivedAt !== null || await isItemBlockedByPrivacyLock(item)) {
    throw new Error('NO_WEB_PAGE');
  }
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
  if (metadata.coverUrl) {
    const existing = await findSavedPage(metadata.url);
    if (!existing || !(await isItemBlockedByPrivacyLock(existing))) {
      await fillMissingCover(metadata.url, metadata.coverUrl);
    }
  }
  return { ...metadata, canReadPage };
}

async function captureCurrentAnchor(
  tab: chrome.tabs.Tab | undefined,
  options?: { itemId?: string; projectId?: string | null; fallbackSelectionText?: string; windowId?: number },
) {
  if (options?.projectId && await isItemBlockedByPrivacyLock({ projectId: options.projectId })) {
    throw new Error('CAPTURE_FAILED');
  }
  let target = tab;
  const existingItem = options?.itemId ? await getSavedPage(options.itemId) : undefined;
  if (existingItem && await isItemBlockedByPrivacyLock(existingItem)) {
    throw new Error('CAPTURE_FAILED');
  }
  if (existingItem?.deletedAt === null) {
    const currentUrl = tabUrl(target);
    if (!currentUrl || canonicalKey(currentUrl) !== existingItem.canonicalKey) {
      target = await findMatchingOpenTab(existingItem.url, options?.windowId ?? tab?.windowId);
    }
  }
  const url = tabUrl(target);
  if (!target || !url || !webUrl(url)) throw new Error('NO_WEB_PAGE');
  const existingByUrl = existingItem ?? await findSavedPage(url);
  if (existingByUrl && await isItemBlockedByPrivacyLock(existingByUrl)) {
    throw new Error('CAPTURE_FAILED');
  }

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
  if (savedItem && await isItemBlockedByPrivacyLock(savedItem)) throw new Error('NO_WEB_PAGE');
  const targetUrl = webUrl(options.url)?.href ?? webUrl(savedItem?.url)?.href ?? webUrl(options.anchor.textFragmentUrl)?.href;
  if (!targetUrl) throw new Error('NO_WEB_PAGE');
  if (!savedItem) {
    const byUrl = await findSavedPage(targetUrl);
    if (byUrl && await isItemBlockedByPrivacyLock(byUrl)) throw new Error('NO_WEB_PAGE');
  }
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

type ActionableAiErrorCode = 'AI_QUOTA_EXCEEDED' | 'AI_CONTEXT_TOO_LONG' | 'AI_AUTH_FAILED' | 'AI_RATE_LIMITED';

function sanitizeAiErrorDetail(raw: string, code: string, apiKey?: string): string | undefined {
  const cleaned = redactAiSecret(raw, apiKey)
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160)
    .trim();
  return cleaned && cleaned !== code ? cleaned : undefined;
}

function aiDiagnosticForError(code?: AiErrorCode): DiagnosticDetail<'ai'> {
  if (code === 'AI_NOT_CONFIGURED') return 'not-configured';
  if (code === 'AI_FEATURE_DISABLED') return 'disabled';
  if (code === 'AI_PERMISSION_DENIED') return 'permission-denied';
  if (code === 'AI_QUOTA_EXCEEDED') return 'quota-exceeded';
  if (code === 'AI_CONTEXT_TOO_LONG') return 'context-too-long';
  return 'failed';
}

const AI_ALERT_COPY: Record<Language, Record<ActionableAiErrorCode, string> & { closeLabel: string }> = {
  'zh-CN': {
    AI_QUOTA_EXCEEDED: 'AI 额度或余额不足，请检查设置 → AI',
    AI_CONTEXT_TOO_LONG: '内容超出模型 Token 上限，请检查设置 → AI',
    AI_AUTH_FAILED: 'AI API Key 无效或未授权，请检查设置 → AI',
    AI_RATE_LIMITED: 'AI 请求过于频繁，请稍后重试或检查设置 → AI',
    closeLabel: '关闭',
  },
  'zh-TW': {
    AI_QUOTA_EXCEEDED: 'AI 額度或餘額不足，請檢查設定 → AI',
    AI_CONTEXT_TOO_LONG: '內容超出模型 Token 上限，請檢查設定 → AI',
    AI_AUTH_FAILED: 'AI API Key 無效或未授權，請檢查設定 → AI',
    AI_RATE_LIMITED: 'AI 請求過於頻繁，請稍後重試或檢查設定 → AI',
    closeLabel: '關閉',
  },
  en: {
    AI_QUOTA_EXCEEDED: 'AI quota or balance exhausted — check Settings → AI',
    AI_CONTEXT_TOO_LONG: 'Content exceeds model token limit — check Settings → AI',
    AI_AUTH_FAILED: 'AI API key invalid or unauthorized — check Settings → AI',
    AI_RATE_LIMITED: 'AI rate limit reached — retry later or check Settings → AI',
    closeLabel: 'Dismiss',
  },
  ja: {
    AI_QUOTA_EXCEEDED: 'AI の利用枠または残高が不足しています（設定 → AI）',
    AI_CONTEXT_TOO_LONG: '内容がモデルのトークン上限を超えています（設定 → AI）',
    AI_AUTH_FAILED: 'AI の API キーが無効または未認証です（設定 → AI）',
    AI_RATE_LIMITED: 'AI のレート制限に達しました。少し待つか設定 → AI を確認してください',
    closeLabel: '閉じる',
  },
  es: {
    AI_QUOTA_EXCEEDED: 'Cuota o saldo de IA agotado — revisa Ajustes → IA',
    AI_CONTEXT_TOO_LONG: 'El contenido supera el límite de tokens — revisa Ajustes → IA',
    AI_AUTH_FAILED: 'Clave API de IA inválida o no autorizada — revisa Ajustes → IA',
    AI_RATE_LIMITED: 'Límite de solicitudes de IA alcanzado — reintenta o revisa Ajustes → IA',
    closeLabel: 'Cerrar',
  },
};

async function showAiAlertToast(
  tab: Pick<chrome.tabs.Tab, 'id' | 'url'> | undefined,
  code: ActionableAiErrorCode,
): Promise<void> {
  if (tab?.id === undefined || !webUrl(tab.url)) return;
  const executeScript = typeof chrome !== 'undefined' ? chrome.scripting?.executeScript : undefined;
  if (typeof executeScript !== 'function') return;
  const settings = await getSettings().catch(() => ({ language: detectBrowserLanguage(), theme: 'system' as Theme }));
  const copy = AI_ALERT_COPY[settings.language] ?? AI_ALERT_COPY.en;
  const message = copy[code];
  const { closeLabel } = copy;
  try {
    await executeScript({
      target: { tabId: tab.id },
      func: mountSaveToast,
      args: [{ message, tone: 'error', theme: settings.theme, closeLabel, durationMs: Math.max(toastDurationMs, 4500) }],
    });
  } catch {
    // Restricted pages or missing host access skip the webpage overlay silently.
  }
}

async function trackAiOperation<T>(
  config: AiConfig,
  work: () => Promise<T>,
  resolveToastTab?: () => Promise<chrome.tabs.Tab | undefined> | chrome.tabs.Tab | undefined,
): Promise<T> {
  try {
    const result = await work();
    await recordAiHealthSuccess(config).catch(() => {});
    return result;
  } catch (error) {
    if (error instanceof AiError) {
      const safeDetail = sanitizeAiErrorDetail(error.message, error.code, config.apiKey);
      await recordAiHealthFailure(config, error.code, safeDetail ?? error.code).catch(() => {});
      if (isAiActionableErrorCode(error.code) && resolveToastTab) {
        const actionableCode = error.code;
        void Promise.resolve(resolveToastTab())
          .then(tab => (tab ? showAiAlertToast(tab, actionableCode) : undefined))
          .catch(() => {});
      }
      throw new AiError(error.code, safeDetail ?? error.code);
    }
    throw error;
  }
}

async function requireReadyAi(feature?: 'summary' | 'noteGen' | 'organizeBoard' | 'organizeBookmarks') {
  const [secret, settings, health] = await Promise.all([getAiSecret(), getSettings(), getAiHealth()]);
  if (!secret || !isAiConfigReady(secret)) throw new AiError('AI_NOT_CONFIGURED');
  if (feature && !settings.aiFeatures[feature]) throw new AiError('AI_FEATURE_DISABLED');
  if (!isAiHealthVerified(secret, health)) {
    const sameConfig = Boolean(health && computeAiConfigFingerprint(secret) === health.configFingerprint);
    throw new AiError(sameConfig && health?.healthStatus === 'auth_failed' ? 'AI_AUTH_FAILED' : 'AI_NOT_CONFIGURED');
  }
  const config = normalizeAiConfig(secret);
  if (!await hasAiHostPermission(config)) throw new AiError('AI_PERMISSION_DENIED');
  return { config, settings };
}

async function listVisibleRecentPages(): Promise<Item[]> {
  const [pages, lockStatus] = await Promise.all([recentPages(), getPrivacyLockStatus()]);
  if (!isPrivateContentLocked(lockStatus)) return pages;
  const privateIds = await getPrivateProjectIds();
  return filterVisibleBoardItems(pages, new Set(privateIds), true);
}

async function resolvePrivateBookmarkState(): Promise<{ privateFolderIds: Set<string>; privateBookmarkIds: Set<string> }> {
  // Fail closed on IndexedDB errors so private bookmark folders can never be exposed to AI.
  const directIds = await getPrivateBookmarkFolderIds();
  const privateFolderIds = new Set(directIds);
  const privateBookmarkIds = new Set<string>();
  if (!privateFolderIds.size || typeof chrome.bookmarks?.getTree !== 'function') {
    return { privateFolderIds, privateBookmarkIds };
  }
  const tree = await chrome.bookmarks.getTree();
  const walk = (nodes: readonly chrome.bookmarks.BookmarkTreeNode[], insidePrivate: boolean) => {
    for (const node of nodes) {
      if (node.url !== undefined) {
        if (insidePrivate) privateBookmarkIds.add(node.id);
        continue;
      }
      const isPriv = insidePrivate || privateFolderIds.has(node.id);
      if (isPriv) privateFolderIds.add(node.id);
      if (node.children?.length) walk(node.children, isPriv);
    }
  };
  walk(tree, false);
  return { privateFolderIds, privateBookmarkIds };
}

async function maybeRunPostCaptureAi(target: chrome.tabs.Tab, item: Item, explicitProjectId?: string | null) {
  if (item.deletedAt !== null || item.archivedAt !== null) return;
  if (item.titleEdited || item.summaryEdited || item.coverEdited) return;
  const [secret, settings, health, privateProjectIds] = await Promise.all([
    getAiSecret(), getSettings(), getAiHealth(), getPrivateProjectIds(),
  ]);
  if (!secret || !isAiConfigReady(secret) || !isAiHealthVerified(secret, health)) return;
  const privateProjectSet = new Set(privateProjectIds);
  const targetProjectId = explicitProjectId ?? item.projectId;
  if (targetProjectId && privateProjectSet.has(targetProjectId)) return;
  const wantSummary = settings.aiFeatures.summary && !item.summaryEdited;
  const wantClassify = settings.aiFeatures.autoClassify === 'auto' && explicitProjectId == null && item.projectId === null;
  if (!wantSummary && !wantClassify) return;
  const config = normalizeAiConfig(secret);
  if (!await hasAiHostPermission(config)) return;

  if (wantSummary) {
    try {
      const blocks = target.id !== undefined && target.url
        ? await extractTabBlocks(target.id, target.url).catch(() => [])
        : [];
      const { summary } = await trackAiOperation(
        config,
        () => generatePageSummary(config, {
          title: item.title, url: item.url, summary: item.summary,
          blocks: blocks.length ? blocks : undefined, language: settings.language,
        }),
        () => target,
      );
      const latest = await getSavedPage(item.id);
      if (latest && (latest.titleEdited || latest.summaryEdited || latest.coverEdited)) return;
      if (await applyAiSummary(item.id, summary)) {
        notifyLibraryChanged();
        await logDiagnostic('ai', 'summary');
      }
    } catch (error) {
      await logDiagnostic('ai', error instanceof AiError ? aiDiagnosticForError(error.code) : 'failed');
    }
  }

  if (wantClassify) {
    try {
      const projects = (await listProjects()).filter(p => !privateProjectSet.has(p.id));
      if (!projects.length) return;
      const result = await trackAiOperation(
        config,
        () => classifyPageToProject(config, {
          title: item.title, url: item.url, summary: item.summary,
          projects: projects.map(p => ({ id: p.id, name: p.name, description: p.description })),
          language: settings.language,
        }),
        () => target,
      );
      if (!result.projectId) return;
      const latest = await getSavedPage(item.id);
      if (!latest || latest.deletedAt !== null || latest.archivedAt !== null
        || latest.titleEdited || latest.summaryEdited || latest.coverEdited) return;
      await setSavedPageAiSuggestion(item.id, { ...(latest.aiSuggestion ?? {}), projectId: result.projectId });
      if (latest.projectId === null) {
        await moveSavedPages([item.id], result.projectId);
      }
      notifyLibraryChanged();
      await logDiagnostic('ai', 'classify');
    } catch (error) {
      await logDiagnostic('ai', error instanceof AiError ? aiDiagnosticForError(error.code) : 'failed');
    }
  }
}

async function handleAiTest(rawConfig: unknown) {
  const config = normalizeAiConfig(rawConfig && typeof rawConfig === 'object' ? rawConfig as Partial<AiConfig> : undefined);
  if (!isAiConfigReady(config)) {
    await logDiagnostic('ai', 'not-configured');
    return { ok: false, errorCode: 'AI_NOT_CONFIGURED' as const, detail: 'AI provider is not configured' };
  }
  if (!await hasAiHostPermission(config)) {
    await logDiagnostic('ai', 'permission-denied');
    return { ok: false, errorCode: 'AI_PERMISSION_DENIED' as const, detail: 'Host permission not granted' };
  }
  const result = await testAiConnection(config);
  const safeDetail = result.detail
    ? (sanitizeAiErrorDetail(result.detail, result.errorCode ?? '', config.apiKey) ?? result.detail)
    : undefined;
  const saved = await getAiSecret();
  const matchesSaved = Boolean(saved && computeAiConfigFingerprint(saved) === computeAiConfigFingerprint(config));
  if (result.ok) {
    if (matchesSaved) await recordAiHealthSuccess(config).catch(() => {});
    await logDiagnostic('ai', 'test-ok');
  } else {
    if (matchesSaved && result.errorCode) {
      await recordAiHealthFailure(config, result.errorCode, safeDetail).catch(() => {});
    }
    const diagnostic = result.errorCode === 'AI_QUOTA_EXCEEDED' ? 'quota-exceeded'
      : result.errorCode === 'AI_CONTEXT_TOO_LONG' ? 'context-too-long'
      : 'test-failed';
    await logDiagnostic('ai', diagnostic);
  }
  return safeDetail !== undefined ? { ...result, detail: safeDetail } : result;
}

async function handleAiListModels(rawConfig: unknown) {
  const partial = rawConfig && typeof rawConfig === 'object' ? rawConfig as Partial<AiConfig> : undefined;
  if (!partial || !isValidAiProviderKind(partial.provider) || !isAiModelsEndpointReady(partial)) {
    await logDiagnostic('ai', 'not-configured');
    return { ok: false as const, errorCode: 'AI_NOT_CONFIGURED' as const, detail: 'AI provider is not configured' };
  }
  const config = normalizeAiConfig(partial);
  if (!await hasAiHostPermission(config)) {
    await logDiagnostic('ai', 'permission-denied');
    return { ok: false as const, errorCode: 'AI_PERMISSION_DENIED' as const, detail: 'Host permission not granted' };
  }
  const result = await listAiModels(config);
  if (!result.ok) {
    const safeDetail = result.detail
      ? (sanitizeAiErrorDetail(result.detail, result.errorCode, config.apiKey) ?? result.detail)
      : undefined;
    await logDiagnostic('ai', aiDiagnosticForError(result.errorCode));
    return safeDetail !== undefined ? { ...result, detail: safeDetail } : result;
  }
  return result;
}

async function handleAiProbeHealth() {
  const secret = await getAiSecret();
  if (!secret || !isAiConfigReady(secret)) throw new AiError('AI_NOT_CONFIGURED');
  const config = normalizeAiConfig(secret);
  if (!await hasAiHostPermission(config)) throw new AiError('AI_PERMISSION_DENIED');
  const currentHealth = await getAiHealth();
  const alreadyVerified = isAiHealthVerified(secret, currentHealth);
  const hasCompletionFailure = currentHealth?.healthStatus === 'quota_exceeded'
    || currentHealth?.healthStatus === 'context_too_long';
  const result = await probeAiHealthLightweight(config);
  const safeDetail = result.detail
    ? (sanitizeAiErrorDetail(result.detail, result.errorCode ?? '', config.apiKey) ?? result.detail)
    : undefined;
  if (!result.ok && result.errorCode) {
    await recordAiHealthFailure(config, result.errorCode, safeDetail).catch(() => {});
  } else if (result.ok && !result.skipped && alreadyVerified && !hasCompletionFailure) {
    await recordAiHealthSuccess(config).catch(() => {});
  }
  await logDiagnostic('ai', 'health-probe');
  const health = await getAiHealth();
  return { ...result, ...(safeDetail !== undefined ? { detail: safeDetail } : {}), health };
}

async function handleAiBoardLens(rawScopeKey: unknown, rawItems: unknown, rawProjects?: unknown, force?: boolean) {
  const scopeKey = typeof rawScopeKey === 'string' ? rawScopeKey.trim() : '';
  if (!scopeKey || !Array.isArray(rawItems)) throw new Error('CAPTURE_FAILED');
  const [{ config, settings }, privateProjectIds] = await Promise.all([
    requireReadyAi(),
    getPrivateProjectIds(),
  ]);
  const privateProjectSet = new Set(privateProjectIds);

  const items: AiBoardLensItemInput[] = rawItems.flatMap(entry => {
    if (!entry || typeof entry !== 'object') return [];
    const rec = entry as Record<string, unknown>;
    if (typeof rec.id !== 'string' || !rec.id || typeof rec.url !== 'string') return [];
    const itemProjectId = typeof rec.projectId === 'string' ? rec.projectId : null;
    if (itemProjectId && privateProjectSet.has(itemProjectId)) return [];
    return [{
      id: rec.id,
      title: typeof rec.title === 'string' ? rec.title : rec.url,
      url: rec.url,
      summary: typeof rec.summary === 'string' ? rec.summary : '',
      projectId: itemProjectId,
      readState: typeof rec.readState === 'string' ? rec.readState : 'unread',
      updatedAt: typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt) ? rec.updatedAt : 0,
    }];
  });

  const projects: AiBoardLensProjectInput[] = (Array.isArray(rawProjects)
    ? rawProjects.flatMap(entry => {
      if (!entry || typeof entry !== 'object') return [];
      const rec = entry as Record<string, unknown>;
      if (typeof rec.id !== 'string' || !rec.id || typeof rec.name !== 'string' || !rec.name.trim()) return [];
      const groups = Array.isArray(rec.groups)
        ? rec.groups.flatMap(g => {
          if (!g || typeof g !== 'object') return [];
          const gr = g as Record<string, unknown>;
          return typeof gr.id === 'string' && gr.id && typeof gr.name === 'string' && gr.name.trim()
            ? [{ id: gr.id, name: gr.name.trim() }]
            : [];
        })
        : [];
      return [{
        id: rec.id,
        name: rec.name,
        ...(typeof rec.description === 'string' && rec.description ? { description: rec.description } : {}),
        ...(groups.length > 0 ? { groups } : {}),
      }];
    })
    : await (async () => {
      const [storedProjects, storedGroups] = await Promise.all([listProjects(), listBoardGroups()]);
      const groupsByProject = new Map<string, Array<{ id: string; name: string }>>();
      for (const group of storedGroups) {
        const list = groupsByProject.get(group.projectId) ?? [];
        list.push({ id: group.id, name: group.name });
        groupsByProject.set(group.projectId, list);
      }
      return storedProjects.map(p => {
        const groups = groupsByProject.get(p.id);
        return {
          id: p.id,
          name: p.name,
          ...(p.description ? { description: p.description } : {}),
          ...(groups?.length ? { groups } : {}),
        };
      });
    })()).filter(p => !privateProjectSet.has(p.id));

  if (items.length === 0) {
    const plan = await generateBoardLens(config, { scopeKey, items, projects, language: settings.language });
    return { plan, fromCache: false };
  }

  const fingerprint = computeBoardLensFingerprint(items, projects, settings.language);
  if (force !== true) {
    const latestCached = await getLatestCachedBoardLens(scopeKey);
    if (latestCached?.fingerprint === fingerprint) {
      return { plan: latestCached, fromCache: true };
    }
    if (latestCached) {
      const { plan, fromCache } = await trackAiOperation(config, () =>
        generateBoardLensIncremental(config, { scopeKey, items, projects, language: settings.language }, latestCached),
      );
      await saveCachedBoardLens(plan).catch(() => {});
      if (!fromCache) await logDiagnostic('ai', 'board-lens');
      return { plan, fromCache };
    }
  }

  const plan = await trackAiOperation(config, () =>
    generateBoardLens(config, { scopeKey, items, projects, language: settings.language }),
  );
  await saveCachedBoardLens(plan).catch(() => {});
  await logDiagnostic('ai', 'board-lens');
  return { plan, fromCache: false };
}

async function handleAiBookmarkLens(rawScopeKey: unknown, rawItems: unknown, rawFolders: unknown, force?: boolean) {
  const scopeKey = typeof rawScopeKey === 'string' ? rawScopeKey.trim() : '';
  if (!scopeKey || !Array.isArray(rawItems) || !Array.isArray(rawFolders)) throw new Error('CAPTURE_FAILED');
  const [{ config, settings }, hasConsent, { privateFolderIds, privateBookmarkIds }] = await Promise.all([
    requireReadyAi(),
    getAiBookmarkLensConsent().catch(() => false),
    resolvePrivateBookmarkState(),
  ]);
  if (!hasConsent) {
    throw new AiError('AI_FEATURE_DISABLED', 'Bookmark AI consent not granted');
  }

  const items: AiBookmarkLensItemInput[] = rawItems.flatMap(entry => {
    if (!entry || typeof entry !== 'object') return [];
    const rec = entry as Record<string, unknown>;
    if (typeof rec.id !== 'string' || !rec.id || typeof rec.url !== 'string') return [];
    const parentId = typeof rec.parentId === 'string' ? rec.parentId : '';
    if (privateBookmarkIds.has(rec.id) || (parentId && privateFolderIds.has(parentId))) return [];
    return [{
      id: rec.id,
      title: typeof rec.title === 'string' ? rec.title : rec.url,
      url: rec.url,
      parentId,
      ...(typeof rec.added === 'number' && Number.isFinite(rec.added) ? { added: rec.added } : {}),
    }];
  });

  const folders: AiBookmarkLensFolderInput[] = rawFolders.flatMap(entry => {
    if (!entry || typeof entry !== 'object') return [];
    const rec = entry as Record<string, unknown>;
    if (typeof rec.id !== 'string' || !rec.id || typeof rec.title !== 'string' || !rec.title.trim()) return [];
    if (privateFolderIds.has(rec.id)) return [];
    return [{
      id: rec.id,
      title: rec.title,
      path: typeof rec.path === 'string' && rec.path.trim() ? rec.path : rec.title,
    }];
  });

  if (items.length === 0) {
    const plan = await generateBookmarkLens(config, { scopeKey, items, folders, language: settings.language });
    return { plan, fromCache: false };
  }

  const fingerprint = computeBookmarkLensFingerprint(items, folders, settings.language);
  if (force !== true) {
    const latestCached = await getLatestCachedBookmarkLens(scopeKey);
    if (latestCached?.fingerprint === fingerprint) return { plan: latestCached, fromCache: true };
    if (latestCached) {
      const { plan, fromCache } = await trackAiOperation(config, () =>
        generateBookmarkLensIncremental(config, { scopeKey, items, folders, language: settings.language }, latestCached),
      );
      await saveCachedBookmarkLens(plan).catch(() => {});
      if (!fromCache) await logDiagnostic('ai', 'organize-bookmarks');
      return { plan, fromCache };
    }
  }

  const plan = await trackAiOperation(config, () =>
    generateBookmarkLens(config, { scopeKey, items, folders, language: settings.language }),
  );
  await saveCachedBookmarkLens(plan).catch(() => {});
  await logDiagnostic('ai', 'organize-bookmarks');
  return { plan, fromCache: false };
}

async function handleAiGroupProject(rawProjectId: unknown, rawProjectName: unknown, rawItems: unknown, rawGroups: unknown) {
  const projectId = typeof rawProjectId === 'string' ? rawProjectId.trim() : '';
  const projectName = typeof rawProjectName === 'string' ? rawProjectName.trim() : '';
  if (!projectId || !projectName || !Array.isArray(rawItems) || !Array.isArray(rawGroups)) {
    throw new Error('CAPTURE_FAILED');
  }
  const [{ config, settings }, privateProjectIds] = await Promise.all([
    requireReadyAi(),
    getPrivateProjectIds(),
  ]);
  if (privateProjectIds.includes(projectId)) {
    return { projectId, projectName, moves: [] };
  }

  const items = rawItems.flatMap(entry => {
    if (!entry || typeof entry !== 'object') return [];
    const rec = entry as Record<string, unknown>;
    if (typeof rec.id !== 'string' || !rec.id || typeof rec.url !== 'string') return [];
    return [{
      id: rec.id,
      title: typeof rec.title === 'string' ? rec.title : rec.url,
      url: rec.url,
      summary: typeof rec.summary === 'string' ? rec.summary : '',
    }];
  });
  const groups: AiBoardLensGroupInput[] = rawGroups.flatMap(entry => {
    if (!entry || typeof entry !== 'object') return [];
    const rec = entry as Record<string, unknown>;
    return typeof rec.id === 'string' && rec.id && typeof rec.name === 'string' && rec.name.trim()
      ? [{ id: rec.id, name: rec.name.trim() }]
      : [];
  });

  const plan = await trackAiOperation(config, () =>
    planProjectGroupAssignments(config, {
      projectId,
      projectName,
      items,
      groups,
      language: settings.language,
    }),
  );
  await logDiagnostic('ai', 'organize-board');
  return plan;
}

async function handleAiOrganizeFolder(rawFolderId: unknown, rawFolderTitle: unknown, rawBookmarks: unknown, rawSubfolders: unknown) {
  const folderId = typeof rawFolderId === 'string' ? rawFolderId.trim() : '';
  const folderTitle = typeof rawFolderTitle === 'string' ? rawFolderTitle.trim() : '';
  if (!folderId || !folderTitle || !Array.isArray(rawBookmarks)) throw new Error('CAPTURE_FAILED');
  const [{ config, settings }, { privateFolderIds, privateBookmarkIds }] = await Promise.all([
    requireReadyAi(),
    resolvePrivateBookmarkState(),
  ]);
  if (privateFolderIds.has(folderId)) {
    return { folderId, folderTitle, groups: [] };
  }

  const bookmarks: AiFolderBookmarkInput[] = rawBookmarks.flatMap(entry => {
    if (!entry || typeof entry !== 'object') return [];
    const rec = entry as Record<string, unknown>;
    if (typeof rec.id !== 'string' || !rec.id || typeof rec.url !== 'string') return [];
    const parentId = typeof rec.parentId === 'string' ? rec.parentId : folderId;
    if (privateBookmarkIds.has(rec.id) || privateFolderIds.has(parentId)) return [];
    return [{
      id: rec.id,
      title: typeof rec.title === 'string' ? rec.title : rec.url,
      url: rec.url,
      parentId,
      subfolderPath: typeof rec.subfolderPath === 'string' ? rec.subfolderPath : '',
    }];
  });

  const existingSubfolders: AiFolderSubfolderInput[] = Array.isArray(rawSubfolders)
    ? rawSubfolders.flatMap(entry => {
      if (!entry || typeof entry !== 'object') return [];
      const rec = entry as Record<string, unknown>;
      if (typeof rec.id !== 'string' || !rec.id || typeof rec.title !== 'string' || !rec.title.trim()) return [];
      if (privateFolderIds.has(rec.id)) return [];
      return [{
        id: rec.id,
        title: rec.title,
        path: typeof rec.path === 'string' && rec.path.trim() ? rec.path : rec.title,
      }];
    })
    : [];

  if (bookmarks.length === 0) {
    return { folderId, folderTitle, groups: [] };
  }

  const plan = await trackAiOperation(config, () =>
    planSingleFolderBookmarkOrganization(config, {
      folderId,
      folderTitle,
      bookmarks,
      existingSubfolders,
      language: settings.language,
    }),
  );
  await logDiagnostic('ai', 'organize-bookmarks');
  return plan;
}

async function handleAiSummarizeItem(options: { itemId?: string; tabId?: unknown; url?: unknown; windowId?: number; apply?: boolean }) {
  if (!options.itemId) throw new Error('NO_WEB_PAGE');
  const [{ config, settings }, privateProjectIds] = await Promise.all([
    requireReadyAi('summary'),
    getPrivateProjectIds(),
  ]);
  const item = await getSavedPage(options.itemId);
  if (!item || item.deletedAt !== null) throw new Error('NO_WEB_PAGE');
  if (item.projectId && privateProjectIds.includes(item.projectId)) {
    throw new AiError('AI_FEATURE_DISABLED', 'Private board is excluded from AI');
  }

  let matchingTab: chrome.tabs.Tab | undefined;
  if (options.tabId !== undefined || options.url !== undefined) {
    matchingTab = await requestedTab(options.windowId, options.tabId, options.url).catch(() => undefined);
    const matchingUrl = tabUrl(matchingTab);
    if (!matchingUrl || canonicalKey(matchingUrl) !== item.canonicalKey) matchingTab = undefined;
  }
  matchingTab ??= await findMatchingOpenTab(item.url, options.windowId);
  const matchingUrl = tabUrl(matchingTab);
  const blocks = matchingTab?.id !== undefined && matchingUrl
    ? await extractTabBlocks(matchingTab.id, matchingUrl).catch(() => [])
    : [];

  const { summary } = await trackAiOperation(
    config,
    () => generatePageSummary(config, {
      title: item.title, url: item.url, summary: item.summary,
      blocks: blocks.length ? blocks : undefined, language: settings.language,
    }),
    () => matchingTab,
  );
  if (options.apply === false) {
    await logDiagnostic('ai', 'summary');
    return { item, summary };
  }
  const updated = (await applyAiSummary(item.id, summary)) ?? item;
  notifyLibraryChanged();
  await logDiagnostic('ai', 'summary');
  return { item: updated, summary };
}

async function handleAiClassifyItem(options: { itemId?: string; tabId?: unknown; url?: unknown; windowId?: number }) {
  const [{ config, settings }, privateProjectIds] = await Promise.all([
    requireReadyAi(),
    getPrivateProjectIds(),
  ]);
  const privateProjectSet = new Set(privateProjectIds);
  let item = options.itemId ? await getSavedPage(options.itemId) : undefined;
  if (item?.deletedAt !== null) item = undefined;

  let targetTab: chrome.tabs.Tab | undefined;
  if (!item) {
    targetTab = options.tabId !== undefined || options.url !== undefined
      ? await requestedTab(options.windowId, options.tabId, options.url)
      : await activeTab(options.windowId);
    const targetUrl = tabUrl(targetTab);
    if (!targetTab || !targetUrl || !webUrl(targetUrl)) throw new Error('NO_WEB_PAGE');
    const found = await findSavedPage(targetUrl);
    if (found?.deletedAt === null) item = found;
  }

  if (item?.projectId && privateProjectSet.has(item.projectId)) {
    return {
      itemId: item.id,
      projectId: null,
      projectName: '',
      reason: '',
      appliedAuto: false,
      previousProjectId: item.projectId,
    };
  }

  const pageUrl = item?.url ?? tabUrl(targetTab);
  if (!pageUrl || !webUrl(pageUrl)) throw new Error('NO_WEB_PAGE');
  const title = item?.title || targetTab?.title || pageUrl;
  const projects = (await listProjects()).filter(p => !privateProjectSet.has(p.id));
  if (projects.length === 0) {
    return {
      itemId: item?.id,
      projectId: null,
      projectName: '',
      reason: '',
      appliedAuto: false,
      previousProjectId: item?.projectId ?? null,
    };
  }
  const result = await trackAiOperation(
    config,
    () => classifyPageToProject(config, {
      title, url: pageUrl, summary: item?.summary ?? '',
      projects: projects.map(p => ({ id: p.id, name: p.name, description: p.description })),
      language: settings.language,
    }),
    async () => targetTab ?? await findMatchingOpenTab(pageUrl, options.windowId),
  );

  let appliedAuto = false;
  const previousProjectId = item?.projectId ?? null;
  if (item && result.projectId) {
    await setSavedPageAiSuggestion(item.id, { ...(item.aiSuggestion ?? {}), projectId: result.projectId });
    if (settings.aiFeatures.autoClassify === 'auto' && item.projectId === null) {
      await moveSavedPages([item.id], result.projectId);
      appliedAuto = true;
    }
    notifyLibraryChanged();
  }
  await logDiagnostic('ai', 'classify');
  return {
    itemId: item?.id,
    projectId: result.projectId,
    projectName: result.projectName,
    reason: result.reason,
    appliedAuto,
    previousProjectId,
  };
}

async function handleAiGenerateNote(options: {
  itemId?: string; tabId?: unknown; url?: unknown; windowId?: number; projectId?: string | null;
}) {
  const [{ config, settings }, privateProjectIds] = await Promise.all([
    requireReadyAi('noteGen'),
    getPrivateProjectIds(),
  ]);
  const rawExisting = options.itemId ? await getSavedPage(options.itemId) : undefined;
  const existingItem = rawExisting?.deletedAt === null ? rawExisting : undefined;
  const preProjectId = existingItem?.projectId ?? options.projectId ?? null;
  if (preProjectId && privateProjectIds.includes(preProjectId)) {
    throw new AiError('AI_FEATURE_DISABLED', 'Private board is excluded from AI');
  }

  let target: chrome.tabs.Tab | undefined;
  if (options.tabId !== undefined) {
    target = await requestedTab(options.windowId, options.tabId, options.url);
  } else if (existingItem) {
    const current = await activeTab(options.windowId);
    const currentUrl = tabUrl(current);
    target = current && currentUrl && canonicalKey(currentUrl) === existingItem.canonicalKey
      ? current
      : await findMatchingOpenTab(existingItem.url, options.windowId);
  } else if (options.url !== undefined) {
    target = await requestedTab(options.windowId, undefined, options.url);
  } else {
    target = await activeTab(options.windowId);
  }

  const targetUrl = tabUrl(target);
  if (!target || target.id === undefined || !targetUrl || !webUrl(targetUrl)) throw new Error('NO_WEB_PAGE');
  const blocks = await extractTabBlocks(target.id, targetUrl);
  if (!blocks.length) throw new Error('CAPTURE_FAILED');

  const resolvedItem = existingItem ?? await findSavedPage(targetUrl);
  const activeItem = resolvedItem?.deletedAt === null && resolvedItem.canonicalKey === canonicalKey(targetUrl)
    ? resolvedItem
    : undefined;
  const effectiveProjectId = activeItem?.projectId ?? options.projectId ?? null;
  if (effectiveProjectId && privateProjectIds.includes(effectiveProjectId)) {
    throw new AiError('AI_FEATURE_DISABLED', 'Private board is excluded from AI');
  }
  const generated = await trackAiOperation(
    config,
    () => generateAnchoredNote(config, {
      pageUrl: targetUrl,
      title: activeItem?.title || target.title || targetUrl,
      blocks,
      language: settings.language,
    }),
    () => target,
  );

  if (activeItem) {
    const note = await saveAiGeneratedNote(activeItem.id, {
      generatedMd: generated.aiSummaryMd,
      anchors: generated.anchors,
    });
    afterCapture(target, activeItem);
    await logDiagnostic('ai', 'note-gen');
    return {
      item: activeItem, note, generatedMd: generated.aiSummaryMd,
      verifiedCount: generated.verifiedCount, droppedCount: generated.droppedCount,
    };
  }

  const { item, note } = await captureAndSave(target, metadata =>
    savePageWithAiNote(
      metadata,
      { generatedMd: generated.aiSummaryMd, anchors: generated.anchors },
      options.projectId,
    ),
  );
  await logDiagnostic('ai', 'note-gen');
  return {
    item, note, generatedMd: generated.aiSummaryMd,
    verifiedCount: generated.verifiedCount, droppedCount: generated.droppedCount,
  };
}

async function handleAiOrganizeBoard(projectId?: string | null) {
  const [{ config, settings }, privateProjectIds] = await Promise.all([
    requireReadyAi('organizeBoard'),
    getPrivateProjectIds(),
  ]);
  const privateProjectSet = new Set(privateProjectIds);
  if (typeof projectId === 'string' && privateProjectSet.has(projectId)) {
    return { moves: [], newProjects: [] };
  }
  const { projects: allProjects, items } = await listActiveLibrarySnapshot();
  const projects = allProjects.filter(p => !privateProjectSet.has(p.id));
  const activeItems = items.filter(item => item.archivedAt === null && !(item.projectId && privateProjectSet.has(item.projectId)));
  const scoped = typeof projectId === 'string'
    ? activeItems.filter(item => item.projectId === projectId)
    : activeItems.filter(item => item.projectId === null);
  const candidates = scoped.slice(0, MAX_ORGANIZE_BOARD_ITEMS);
  if (candidates.length === 0) return { moves: [], newProjects: [] };

  const plan = await trackAiOperation(config, () =>
    planBoardOrganization(config, {
      items: candidates.map(item => ({
        id: item.id, title: item.title, url: item.url, summary: item.summary, projectId: item.projectId,
      })),
      projects: projects.map(p => ({ id: p.id, name: p.name, description: p.description })),
      language: settings.language,
    }),
  );
  await logDiagnostic('ai', 'organize-board');
  return plan;
}

async function handleAiOrganizeBookmarks(rawBookmarks: unknown, rawFolders: unknown) {
  const [{ config, settings }, { privateFolderIds, privateBookmarkIds }] = await Promise.all([
    requireReadyAi('organizeBookmarks'),
    resolvePrivateBookmarkState(),
  ]);
  if (!Array.isArray(rawBookmarks) || !Array.isArray(rawFolders)) throw new Error('CAPTURE_FAILED');

  const bookmarks: AiOrganizeBookmarkInput[] = rawBookmarks.flatMap(entry => {
    if (!entry || typeof entry !== 'object') return [];
    const rec = entry as Record<string, unknown>;
    if (typeof rec.id !== 'string' || typeof rec.url !== 'string' || typeof rec.parentId !== 'string') return [];
    if (privateBookmarkIds.has(rec.id) || privateFolderIds.has(rec.parentId)) return [];
    return [{
      id: rec.id,
      title: typeof rec.title === 'string' ? rec.title : rec.url,
      url: rec.url,
      parentId: rec.parentId,
      folderPath: typeof rec.folderPath === 'string' ? rec.folderPath : '',
    }];
  });
  const folders: AiOrganizeBookmarkFolderInput[] = rawFolders.flatMap(entry => {
    if (!entry || typeof entry !== 'object') return [];
    const rec = entry as Record<string, unknown>;
    if (typeof rec.id !== 'string' || typeof rec.title !== 'string') return [];
    if (privateFolderIds.has(rec.id)) return [];
    return [{
      id: rec.id,
      title: rec.title,
      path: typeof rec.path === 'string' && rec.path.trim() ? rec.path : rec.title,
    }];
  });

  if (bookmarks.length === 0) return { moves: [], newFolders: [] };

  const plan = await trackAiOperation(config, () =>
    planBookmarkOrganization(config, { bookmarks, folders, language: settings.language }),
  );
  await logDiagnostic('ai', 'organize-bookmarks');
  return plan;
}

function replyAi(operation: Promise<unknown>, send: (result: unknown) => void) {
  void operation.then(
    data => send({ ok: true, data }),
    async (error: unknown) => {
      if (error instanceof AiError) {
        void logDiagnostic('ai', aiDiagnosticForError(error.code));
        const activeApiKey = await getAiSecret().then(s => s?.apiKey, () => undefined);
        const detail = sanitizeAiErrorDetail(error.message, error.code, activeApiKey);
        send(detail ? { ok: false, error: error.code, detail } : { ok: false, error: error.code });
        return;
      }
      const code = operationError(error);
      void logDiagnostic('ai', 'failed');
      send({ ok: false, error: code });
    },
  );
  return true;
}

function parseRemoteProvider(value: unknown): RemoteProviderKind | undefined {
  return value === 'webdav' || value === 'git' ? value : undefined;
}

function parseGitProvider(value: unknown): GitProviderKind | undefined {
  return value === 'github' || value === 'gitea' || value === 'gitlab' ? value : undefined;
}

function parseRemoteSyncMode(value: unknown): RemoteInitialSyncMode | undefined {
  return value === 'merge' || value === 'remote' || value === 'local' ? value : undefined;
}

function replyRemoteSync(operation: Promise<unknown>, send: (result: unknown) => void) {
  void operation.then(
    data => send({ ok: true, data }),
    (error: unknown) => {
      const code = error instanceof Error && error.message ? error.message : 'REMOTE_SYNC_FAILED';
      void logDiagnostic('obsidian-export', 'failed');
      send({ ok: false, error: code });
    },
  );
  return true;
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
  const remoteAutoSync = createSyncScheduler({
    defaultDelayMs: 1_200,
    run: async () => {
      const state = await readRemoteAutoSyncEligibility();
      if (!state.autoSync) return undefined;
      return runRemoteAutoSyncIfReady('auto');
    },
  });
  const remotePullCooldownMs = 2_000;
  let lastBackgroundRemotePullAt = 0;
  const triggerBackgroundRemoteAutoSync = (reason: RemoteAutoSyncReason) => {
    if (reason === 'mutation') {
      remoteAutoSync.schedule({ delayMs: 1_200 });
      return;
    }
    void readRemoteAutoSyncEligibility().then(async state => {
      if (!state.autoSync) return;
      if (await hasRemoteSyncPending()) {
        remoteAutoSync.schedule({ delayMs: 150 });
        return;
      }
      const now = Date.now();
      if (now - lastBackgroundRemotePullAt < remotePullCooldownMs) return;
      lastBackgroundRemotePullAt = now;
      remoteAutoSync.schedule({ delayMs: 150 });
    }).catch(() => {});
  };
  // Keep FileSystemDirectoryHandle out of the Service Worker: mark pending sync and notify open extension windows.
  onLibraryMutated(origin => {
    invalidateOmniboxCache();
    if (origin !== 'remote-obsidian') {
      void hasLocalHandle('obsidian-vault').then(async connected => {
        if (!connected) return;
        await setLocalHandle('obsidian-sync-pending', createPendingSyncToken());
        void chrome.runtime.sendMessage({ type: OBSIDIAN_SYNC_MESSAGE }).catch(() => {});
      }).catch(() => {});
    }
    if (origin !== 'remote-cloud') {
      void bumpLocalBoardEpoch().catch(() => {});
      void readRemoteAutoSyncEligibility().then(async state => {
        if (!state.enabled) return;
        await markRemoteSyncPending();
        if (state.autoSync) remoteAutoSync.schedule();
      }).catch(() => {});
    }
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
    void syncRemoteSyncAlarmLightweight().catch(() => {});
    triggerBackgroundRemoteAutoSync('mount');
    runCleanup(runAutoTrashCleanup);
    runCleanup(runAutoReadCleanup);
  };

  chrome.runtime.onInstalled.addListener(() => { void clearAvailableUpdate().catch(() => {}); refresh(); });
  chrome.runtime.onStartup.addListener(refresh);
  chrome.runtime.onUpdateAvailable?.addListener(details => { void recordStoreUpdateAvailable(details?.version, { readyToReload: true }).catch(() => {}); });
  void hydrateNoteSplitCache().catch(() => {});
  void hydrateOpenPanels().catch(() => {});

  void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
  chrome.action?.onClicked?.addListener(tab => { void showSidePanel(tab).catch(() => {}); });
  chrome.sidePanel.onOpened?.addListener(({ windowId }) => {
    markPanelOpen(windowId);
    triggerBackgroundRemoteAutoSync('focus');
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
        const existing = await findSavedPage(info.linkUrl!);
        if (existing && await isItemBlockedByPrivacyLock(existing)) throw new Error('CAPTURE_FAILED');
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
    else if (alarm.name === REMOTE_SYNC_ALARM_NAME) {
      void readRemoteAutoSyncEligibility().then(async state => {
        if (!state.autoSync) return;
        await runRemoteAutoSyncIfReady('alarm');
      }).catch(() => {});
    }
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
    beginOmniboxSession();
    void getSettings().then(({ language }) => chrome.omnibox.setDefaultSuggestion({
      description: OMNIBOX_SUGGESTION[language] ?? OMNIBOX_SUGGESTION.en,
    })).catch(() => {});
  });
  chrome.omnibox.onInputChanged.addListener((text, suggest) => {
    const generation = ++searchGeneration;
    void searchLibrary(text).then(items => { if (generation === searchGeneration) suggest(items.map(suggestion)); })
      .catch(() => { if (generation === searchGeneration) suggest([]); });
  });
  chrome.omnibox.onInputCancelled.addListener(() => {
    searchGeneration++;
    endOmniboxSession();
  });
  chrome.storage?.onChanged?.addListener((changes, area) => {
    if (area === 'session' && PRIVACY_UNLOCK_UNTIL_STORAGE_KEY in changes) {
      invalidateOmniboxPrivacyStatus();
    }
  });

  chrome.omnibox.onInputEntered.addListener((text, disposition) => {
    searchGeneration++;
    void (async () => {
      try {
        const picked = webUrl(text) ? await findSavedPage(text) : undefined;
        const allowedPicked = picked && picked.deletedAt === null && !(await isItemBlockedByPrivacyLock(picked))
          ? picked
          : undefined;
        const item = allowedPicked || (await searchLibrary(text))[0];
        if (item) await openItem(item, disposition !== 'newBackgroundTab');
      } finally {
        endOmniboxSession();
      }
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
      case PRIVACY_LOCK_CHANGED_MESSAGE:
        invalidateOmniboxPrivacyStatus();
        send({ ok: true, data: { updated: true } });
        return;
      case 'DOTMARK_PRIVATE_PROJECTS_CHANGED':
        invalidateOmniboxCache();
        send({ ok: true, data: { updated: true } });
        return;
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
          return captureCurrent(tab, projectId, notifyToast, message.refreshExisting === true).catch(error => {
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
        if (typeof message.handwrittenMd !== 'string' || (message.displayMode !== 'text' && message.displayMode !== 'rich')) return;
        const changes: ManualNoteEdits = { handwrittenMd: message.handwrittenMd, displayMode: message.displayMode };
        const explicitItemId = nonEmptyString(message.itemId);
        if (explicitItemId) {
          return reply((async () => {
            const existing = await getSavedPage(explicitItemId);
            if (existing && await isItemBlockedByPrivacyLock(existing)) throw new Error('CAPTURE_FAILED');
            const note = await saveItemNote(explicitItemId, changes);
            notifyLibraryChanged();
            return note;
          })(), send, 'save-note');
        }
        if (typeof message.tabId !== 'number' || typeof message.url !== 'string') return;
        return reply(requestedTab(windowId, message.tabId, message.url)
          .then(async tab => {
            if (projectId && await isItemBlockedByPrivacyLock({ projectId })) throw new Error('CAPTURE_FAILED');
            const url = tabUrl(tab);
            const existing = url ? await findSavedPage(url) : undefined;
            if (existing && await isItemBlockedByPrivacyLock(existing)) throw new Error('CAPTURE_FAILED');
            return captureAndSave(tab, metadata => savePageWithNote(metadata, changes, projectId)).then(({ note }) => note);
          }), send, 'save-note');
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
      case 'DOTMARK_LIST_RECENT': return reply(listVisibleRecentPages(), send, 'library');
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
      case 'DOTMARK_AI_TEST':
        return replyAi(handleAiTest(message.config), send);
      case 'DOTMARK_AI_LIST_MODELS':
        return replyAi(handleAiListModels(message.config), send);
      case 'DOTMARK_AI_PROBE_HEALTH':
        return replyAi(handleAiProbeHealth(), send);
      case 'DOTMARK_AI_BOARD_LENS':
        return replyAi(handleAiBoardLens(message.scopeKey, message.items, message.projects, message.force === true), send);
      case 'DOTMARK_AI_BOOKMARK_LENS':
        return replyAi(handleAiBookmarkLens(message.scopeKey, message.items, message.folders, message.force === true), send);
      case 'DOTMARK_AI_ORGANIZE_FOLDER':
        return replyAi(handleAiOrganizeFolder(message.folderId, message.folderTitle, message.bookmarks, message.existingSubfolders), send);
      case 'DOTMARK_AI_GROUP_PROJECT':
        return replyAi(handleAiGroupProject(message.projectId, message.projectName, message.items, message.groups), send);
      case 'DOTMARK_AI_SUMMARIZE_ITEM':
        return replyAi(handleAiSummarizeItem({
          itemId: nonEmptyString(message.itemId), tabId: message.tabId, url: message.url, windowId,
          apply: message.apply === false ? false : true,
        }), send);
      case 'DOTMARK_AI_CLASSIFY_ITEM':
        return replyAi(handleAiClassifyItem({
          itemId: nonEmptyString(message.itemId), tabId: message.tabId, url: message.url, windowId,
        }), send);
      case 'DOTMARK_AI_GENERATE_NOTE':
        return replyAi(handleAiGenerateNote({
          itemId: nonEmptyString(message.itemId), tabId: message.tabId, url: message.url, windowId, projectId,
        }), send);
      case 'DOTMARK_AI_ORGANIZE_BOARD':
        return replyAi(handleAiOrganizeBoard(projectId), send);
      case 'DOTMARK_AI_ORGANIZE_BOOKMARKS':
        return replyAi(handleAiOrganizeBookmarks(message.bookmarks, message.folders), send);
      case REMOTE_SYNC_MSG_TEST: {
        const provider = parseRemoteProvider(message.provider);
        if (!provider) return;
        return replyRemoteSync(testRemoteConnection(provider), send);
      }
      case REMOTE_SYNC_MSG_INSPECT: {
        const provider = parseRemoteProvider(message.provider);
        if (!provider) return;
        return replyRemoteSync(inspectRemoteInitialSync(provider), send);
      }
      case REMOTE_SYNC_MSG_RUN: {
        const provider = parseRemoteProvider(message.provider);
        if (!provider) return;
        const mode = parseRemoteSyncMode(message.mode);
        const source = message.source === 'auto' || message.source === 'alarm' ? message.source : 'manual';
        return replyRemoteSync(runRemoteSync(provider, { ...(mode ? { mode } : {}), source }), send);
      }
      case REMOTE_SYNC_MSG_BACKUP: {
        const provider = parseRemoteProvider(message.provider);
        const mode = message.mode === 'remote' || message.mode === 'local' ? message.mode : undefined;
        if (!provider || !mode) return;
        return replyRemoteSync(buildPreRemoteSyncBackup(provider, mode), send);
      }
      case REMOTE_SYNC_MSG_TRIGGER_AUTO: {
        const reason: RemoteAutoSyncReason = message.reason === 'mutation'
          || message.reason === 'mount'
          || message.reason === 'focus'
          || message.reason === 'visible'
          || message.reason === 'poll'
          ? message.reason
          : 'focus';
        triggerBackgroundRemoteAutoSync(reason);
        send({ ok: true, data: { scheduled: true } });
        return;
      }
      case REMOTE_SYNC_MSG_GIT_BOOTSTRAP: {
        const raw = message.input && typeof message.input === 'object'
          ? message.input as Record<string, unknown>
          : undefined;
        const provider = parseGitProvider(raw?.provider);
        if (!raw || !provider || typeof raw.token !== 'string') return;
        const input: GitBootstrapInput = {
          provider,
          token: raw.token,
          ...(typeof raw.apiBaseUrl === 'string' ? { apiBaseUrl: raw.apiBaseUrl } : {}),
          ...(typeof raw.preferredRepo === 'string' ? { preferredRepo: raw.preferredRepo } : {}),
          ...(typeof raw.pathPrefix === 'string' ? { pathPrefix: raw.pathPrefix } : {}),
          ...(typeof raw.timeoutMs === 'number' && Number.isFinite(raw.timeoutMs) && raw.timeoutMs > 0
            ? { timeoutMs: raw.timeoutMs }
            : {}),
        };
        return replyRemoteSync(bootstrapGitSyncRepo(input), send);
      }
      case REMOTE_SYNC_MSG_GITHUB_DEVICE_START: {
        if (typeof message.clientId !== 'string') return;
        return replyRemoteSync(startGitHubDeviceFlow(message.clientId), send);
      }
      case REMOTE_SYNC_MSG_GITHUB_DEVICE_POLL: {
        if (typeof message.clientId !== 'string' || typeof message.deviceCode !== 'string') return;
        const currentInterval = typeof message.currentInterval === 'number'
          && Number.isFinite(message.currentInterval)
          && message.currentInterval > 0
          ? message.currentInterval
          : undefined;
        return replyRemoteSync(pollGitHubDeviceFlowOnce(message.clientId, message.deviceCode, currentInterval), send);
      }
    }
  });
});
