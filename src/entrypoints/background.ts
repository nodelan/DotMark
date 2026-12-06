import { defineBackground } from 'wxt/utils/define-background';
import {
  beginNoteSplitOpen, clearPanelHandoff, endNoteSplitOpen, forgetSidePanelTab, getCachedLastSidePanelTab,
  hasActiveHandoffSync, hasCachedNoteSplitTabsInWindow, hydrateNoteSplitCache, isBoardTab, isCachedNoteSplitTab,
  isOpeningNoteSplit, isRegularPanelWindow, markPanelClosed, markPanelOpen, moveNoteSplitTab, openBoardTab,
  registerNoteSplitTab, rememberSidePanelTab, removeNoteSplitTab, returnToSidePanel, setRegularPanelWindow,
  syncBoardPanel, syncRestoredBoards,
} from '../background/board-tab';
import { capture, inspectPage, inspectQuickCapture, invalidateCapturePreview } from '../background/collector';
import { searchLibrary, suggestion } from '../background/omnibox';
import { recoverWindowCaptures, saveWindow, windowCaptureAlarm } from '../background/window-capture';
import {
  enrichSavedPage, fillMissingCover, findSavedPage, getSavedPage, getSettings, logCapture, markReading,
  recentPages, savePage, savePageWithNote, trackScroll, webUrl, type ManualNoteEdits,
} from '../core/db/library';
import type { Item } from '../core/db/types';
import { getNoteSplitTab } from '../core/note-split';
import { startReadingPosition } from '../core/lateron/reading-position';
import { openSavedTab } from '../core/lateron/tab-navigation';
import { canonicalKey } from '../core/lateron/url';

const savePageMenu = 'dotmark.save-page';
const saveLinkMenu = 'dotmark.save-link';
const openSidePanelMenu = 'dotmark.open-side-panel';
const maxPendingEnrichments = 4;
const pendingEnrichments = new Map<string, Promise<boolean>>();

function notifyLibrary() {
  void chrome.runtime.sendMessage({ type: 'DOTMARK_LIBRARY_CHANGED' }).catch(() => {});
}

function showSidePanel(tab: chrome.tabs.Tab) {
  if (isBoardTab(tab)) {
    beginNoteSplitOpen(tab.windowId);
    setRegularPanelWindow(tab.windowId, true);
    const cachedTabId = getCachedLastSidePanelTab(tab.windowId);
    const targetTabId = cachedTabId !== undefined && cachedTabId !== tab.id ? cachedTabId : undefined;
    if (targetTabId !== undefined) {
      void chrome.sidePanel.setOptions?.({ tabId: targetTabId, enabled: true, path: 'sidepanel.html' }).catch(() => {});
      void chrome.sidePanel.open({ tabId: targetTabId }).catch(() => {
        if (tab.id !== undefined) {
          void chrome.sidePanel.setOptions?.({ tabId: tab.id, enabled: true, path: 'sidepanel.html' }).catch(() => {});
        }
        return chrome.sidePanel.open({ windowId: tab.windowId });
      }).catch(error => { console.warn('Could not open the DotMark side panel.', error); });
    } else {
      if (tab.id !== undefined) {
        void chrome.sidePanel.setOptions?.({ tabId: tab.id, enabled: true, path: 'sidepanel.html' }).catch(() => {});
      }
      void chrome.sidePanel.open({ windowId: tab.windowId })
        .catch(error => { console.warn('Could not open the DotMark side panel.', error); });
    }
    void returnToSidePanel(tab.windowId, tab.id, targetTabId).catch(() => {});
    return;
  }
  if (tab.id !== undefined) {
    invalidateCapturePreview(tab.id);
    void rememberSidePanelTab(tab.windowId, tab.id).catch(() => {});
    if (!isCachedNoteSplitTab(tab.id)) setRegularPanelWindow(tab.windowId, true);
    void chrome.sidePanel.setOptions?.({ tabId: tab.id, enabled: true, path: 'sidepanel.html' }).catch(() => {});
  }
  void chrome.sidePanel.open({ windowId: tab.windowId }).then(() => {
    if (tab.id !== undefined) {
      void chrome.runtime.sendMessage({ type: 'DOTMARK_REFRESH_PAGE_PREVIEW', tabId: tab.id }).catch(() => {});
    }
  }).catch(error => { console.warn('Could not open the DotMark side panel.', error); });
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

async function attachReading(tabId: number, url?: string, saved?: Item) {
  if (!url) return;
  const item = saved ?? await findSavedPage(url);
  if (!item || item.deletedAt !== null || item.archivedAt !== null) return;
  const { language, theme } = await getSettings();
  await startReadingPosition(tabId, { itemId: item.id, url, savedY: item.scrollY, language, theme });
}

async function openItem(
  item: Item,
  active = true,
  options?: { windowId?: number; sameWindowOnly?: boolean },
) {
  if (!webUrl(item.url) || item.deletedAt !== null) throw new Error('NO_WEB_PAGE');
  const settings = await getSettings();
  const tab = active
    ? await openSavedTab(item.url, options?.windowId, { sameWindowOnly: options?.sameWindowOnly })
    : await chrome.tabs.create({ url: item.url, active, ...(options?.windowId === undefined ? {} : { windowId: options.windowId }) });
  if (settings.autoMarkReading && await markReading(item.id)) notifyLibrary();
  if (tab.id !== undefined && tab.status === 'complete') {
    await attachReading(tab.id, tab.url, item);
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
  if (tab.id !== undefined) void attachReading(tab.id, tab.url, item).catch(() => {});
}

function enrich(item: Item, inspect: () => ReturnType<typeof inspectPage>, previousTitle?: string) {
  const task = inspect().then(async ({ metadata, coverSource, canFetchCover }) => {
    if (await enrichSavedPage(item.id, metadata, previousTitle)) {
      notifyLibrary();
      await logCapture(coverSource);
    }
    return canFetchCover;
  }).catch(() => false).finally(() => { pendingEnrichments.delete(item.id); });
  pendingEnrichments.set(item.id, task);
  return task;
}

function startEnrichment(item: Item, pending: Awaited<ReturnType<typeof inspectQuickCapture>>) {
  if (!pending.needsEnrichment || item.deletedAt !== null || item.archivedAt !== null) return false;
  if (pendingEnrichments.has(item.id)) return true;
  if (pendingEnrichments.size >= maxPendingEnrichments) return false;

  void enrich(item, pending.finish, pending.initial.metadata.title.trim().slice(0, 500));
  return true;
}

async function captureCurrent(tab?: chrome.tabs.Tab, projectId?: string | null) {
  if (!tab) throw new Error('NO_WEB_PAGE');
  const capture = await inspectQuickCapture(tab);
  const item = await savePage(capture.initial.metadata, projectId);
  void logCapture(capture.initial.coverSource).catch(() => {});
  const queued = startEnrichment(item, capture);
  afterCapture(tab, item);
  return { count: 1, coverUrl: item.coverUrl, coverPending: queued && !item.coverUrl && !item.coverEdited };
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
    void logCapture(capture.initial.coverSource).catch(() => {});
    startEnrichment(item, capture);
  }
  afterCapture(target, item);
  return note;
}

async function captureWindow(windowId?: number) {
  if (windowId === undefined) throw new Error('NO_WEB_PAGE');
  const count = await saveWindow(windowId);
  if (!count) throw new Error('NO_WEB_PAGE');
  notifyLibrary();
  return { count };
}

function reply(operation: Promise<unknown>, send: (result: unknown) => void) {
  void operation.then(
    data => send({ ok: true, data }),
    (error: unknown) => send({
      ok: false,
      error: error instanceof Error && (error.message === 'NO_WEB_PAGE' || error.message === 'STALE_PAGE')
        ? error.message : 'CAPTURE_FAILED',
    }),
  );
  return true;
}

export default defineBackground(() => {
  let menuRefresh: Promise<void> | undefined;
  const refreshMenus = () => {
    menuRefresh ??= installMenus().catch(() => {}).finally(() => { menuRefresh = undefined; });
  };
  const refresh = () => {
    refreshMenus();
    void syncRestoredBoards().catch(() => {});
  };
  chrome.runtime.onInstalled.addListener(refresh);
  chrome.runtime.onStartup.addListener(refresh);
  void hydrateNoteSplitCache().catch(() => {});
  void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
  chrome.action?.onClicked?.addListener(tab => {
    showSidePanel(tab);
  });
  chrome.sidePanel.onOpened?.addListener(({ windowId }) => {
    markPanelOpen(windowId);
    void activeTab(windowId).then(tab => {
      if (!tab) return;
      if (!isBoardTab(tab) && tab.id !== undefined) void rememberSidePanelTab(windowId, tab.id).catch(() => {});
      return syncBoardPanel(tab);
    }).catch(() => {});
  });
  chrome.sidePanel.onClosed?.addListener(({ windowId }) => {
    markPanelClosed(windowId);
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
    if (command === 'save-current') {
      void Promise.resolve(tab).then(value => value ?? activeTab()).then(captureCurrent).catch(() => {});
    }
    if (command === 'save-window') {
      void Promise.resolve(tab).then(value => value ?? activeTab()).then(value => captureWindow(value?.windowId))
        .catch(() => {});
    }
  });

  chrome.contextMenus.onClicked.addListener((info, tab) => {
    if (info.menuItemId === openSidePanelMenu && tab) {
      showSidePanel(tab);
      return;
    }
    if (info.menuItemId === savePageMenu) void captureCurrent(tab).catch(() => {});
    if (info.menuItemId === saveLinkMenu && info.linkUrl) {
      void capture({ url: info.linkUrl }).then(notifyLibrary).catch(() => {});
    }
  });

  chrome.alarms.onAlarm.addListener(alarm => {
    if (alarm.name === windowCaptureAlarm) {
      void recoverWindowCaptures().then(changed => { if (changed) notifyLibrary(); }).catch(() => {});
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
      void attachReading(tabId, tab.url).catch(() => {});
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
  chrome.permissions.onAdded?.addListener(() => { invalidateCapturePreview(); });
  chrome.permissions.onRemoved?.addListener(() => { invalidateCapturePreview(); });
  chrome.tabs.onActivated.addListener(({ tabId }) => {
    void chrome.tabs.get(tabId).then(tab => {
      void syncBoardPanel(tab).catch(() => {});
      if (tab.status === 'complete') return attachReading(tabId, tab.url);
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
      return reply(trackScroll(itemId, url, scrollY), send);
    }

    if (!sender.url?.startsWith(chrome.runtime.getURL(''))) return;
    const requestedWindow: unknown = message.windowId;
    const windowId = typeof requestedWindow === 'number' && Number.isInteger(requestedWindow) && requestedWindow >= 0
      ? requestedWindow : undefined;
    const selectedProject: unknown = message.projectId;
    const projectId = typeof selectedProject === 'string' || selectedProject === null ? selectedProject : undefined;
    if (message.type === 'DOTMARK_OPEN_BOARD' && sender.url === chrome.runtime.getURL('sidepanel.html')) {
      const requestedRelease: unknown = message.releaseNoteTabId;
      const releaseNoteTabId = typeof requestedRelease === 'number' && Number.isInteger(requestedRelease) && requestedRelease >= 0
        ? requestedRelease : undefined;
      return reply(openBoardTab(sender, windowId, releaseNoteTabId), send);
    }
    if (message.type === 'DOTMARK_RETURN_TO_SIDEPANEL' && sender.url === chrome.runtime.getURL('board.html')) {
      const requestedTarget: unknown = message.targetTabId;
      const targetTabId = typeof requestedTarget === 'number' && Number.isInteger(requestedTarget) && requestedTarget >= 0
        ? requestedTarget : undefined;
      const requestedBoard: unknown = message.boardTabId;
      const boardTabId = typeof requestedBoard === 'number' && Number.isInteger(requestedBoard) && requestedBoard >= 0
        ? requestedBoard : sender.tab?.id;
      const targetWindow = windowId ?? sender.tab?.windowId;
      if (targetWindow === undefined) return reply(Promise.reject(new Error('NO_WEB_PAGE')), send);
      return reply(returnToSidePanel(targetWindow, boardTabId, targetTabId), send);
    }
    if (message.type === 'DOTMARK_SAVE_CURRENT') {
      return reply(requestedTab(windowId, message.tabId, message.url)
        .then(tab => message.repairCover === true ? repairCurrentCover(tab) : captureCurrent(tab, projectId)), send);
    }
    if (message.type === 'DOTMARK_PREVIEW_CURRENT' && typeof message.tabId === 'number' && typeof message.url === 'string') {
      return reply(requestedTab(windowId, message.tabId, message.url).then(previewCurrent), send);
    }
    if (message.type === 'DOTMARK_SAVE_NOTE' && typeof message.tabId === 'number' && typeof message.url === 'string'
      && typeof message.handwrittenMd === 'string' && (message.displayMode === 'text' || message.displayMode === 'rich')) {
      const { handwrittenMd, displayMode } = message;
      return reply(requestedTab(windowId, message.tabId, message.url)
        .then(tab => captureCurrentNote(tab, { handwrittenMd, displayMode }, projectId)), send);
    }
    if (message.type === 'DOTMARK_SAVE_WINDOW') {
      if (windowId !== undefined) return reply(captureWindow(windowId), send);
      return reply(activeTab().then(tab => captureWindow(tab?.windowId)), send);
    }
    if (message.type === 'DOTMARK_LIST_RECENT') return reply(recentPages(), send);
    if (message.type === 'DOTMARK_OPEN_ITEM' && typeof message.itemId === 'string') {
      return reply(getSavedPage(message.itemId).then(item => {
        if (!item) throw new Error('NO_WEB_PAGE');
        return openItem(item);
      }), send);
    }
    if (message.type === 'DOTMARK_OPEN_NOTE' && typeof message.itemId === 'string') {
      const requestedBoardTab: unknown = message.boardTabId;
      const boardTabId = typeof requestedBoardTab === 'number' && Number.isInteger(requestedBoardTab) && requestedBoardTab >= 0
        ? requestedBoardTab : undefined;
      return reply(openNoteSplit(message.itemId, windowId, boardTabId), send);
    }
  });
});
