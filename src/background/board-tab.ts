import {
  bindNoteSplitTab, getNoteSplitTab, hasNoteSplitTabsInWindow, panelHandoffTtlMs,
  readNoteSplitTabs, readPendingNotePanel, unbindNoteSplitTab, updateNoteSplitTabWindow,
  type NoteSplitTabBinding, type NoteSplitTabMap,
} from '../core/note-split';

const boardPage = 'board.html';
const sidePanelPage = 'sidepanel.html';
const panelHandoffs = new Map<number, number>();
const openingNoteWindows = new Set<number>();
const regularPanelWindows = new Set<number>();
const openPanelWindows = new Set<number>();
const boundTabIds = new Set<number>();
const windowNoteTabCounts = new Map<number, number>();

function syncBindingCache(tabs: NoteSplitTabMap) {
  boundTabIds.clear();
  windowNoteTabCounts.clear();
  for (const entry of Object.values(tabs)) {
    boundTabIds.add(entry.tabId);
    windowNoteTabCounts.set(entry.windowId, (windowNoteTabCounts.get(entry.windowId) ?? 0) + 1);
  }
}

export async function hydrateNoteSplitCache() {
  syncBindingCache(await readNoteSplitTabs());
}

export async function registerNoteSplitTab(binding: NoteSplitTabBinding) {
  const next = await bindNoteSplitTab(binding);
  syncBindingCache(next);
}

export async function removeNoteSplitTab(tabId: number) {
  const result = await unbindNoteSplitTab(tabId);
  syncBindingCache(result.remaining);
  return result;
}

export async function moveNoteSplitTab(tabId: number, windowId: number) {
  await updateNoteSplitTabWindow(tabId, windowId);
  await hydrateNoteSplitCache();
}

export function isCachedNoteSplitTab(tabId?: number) {
  return tabId !== undefined && boundTabIds.has(tabId);
}

export function hasCachedNoteSplitTabsInWindow(windowId?: number) {
  return windowId !== undefined && (windowNoteTabCounts.get(windowId) ?? 0) > 0;
}

export function markPanelOpen(windowId: number) {
  if (windowId >= 0) openPanelWindows.add(windowId);
}

export function markPanelClosed(windowId: number) {
  openPanelWindows.delete(windowId);
}

export function isPanelOpenInWindow(windowId: number) {
  return openPanelWindows.has(windowId);
}

export function setRegularPanelWindow(windowId: number, open: boolean) {
  if (windowId < 0) return;
  if (open) regularPanelWindows.add(windowId);
  else regularPanelWindows.delete(windowId);
}

export function isRegularPanelWindow(windowId: number) {
  return regularPanelWindows.has(windowId);
}

export function markPanelHandoff(windowId?: number, ttlMs = panelHandoffTtlMs) {
  if (windowId === undefined || windowId < 0) return;
  panelHandoffs.set(windowId, Date.now() + ttlMs);
}

export function clearPanelHandoff(windowId?: number) {
  if (windowId === undefined) return;
  panelHandoffs.delete(windowId);
}

export function hasActiveHandoffSync(windowId?: number) {
  if (windowId === undefined) return false;
  const expiresAt = panelHandoffs.get(windowId);
  if (expiresAt === undefined) return false;
  if (expiresAt > Date.now()) return true;
  panelHandoffs.delete(windowId);
  return false;
}

export function beginNoteSplitOpen(windowId?: number) {
  if (windowId === undefined || windowId < 0) return;
  openingNoteWindows.add(windowId);
  markPanelHandoff(windowId);
}

export function endNoteSplitOpen(windowId?: number) {
  if (windowId === undefined) return;
  openingNoteWindows.delete(windowId);
}

export function isOpeningNoteSplit(windowId?: number) {
  return windowId !== undefined && openingNoteWindows.has(windowId);
}

export function resetPanelHandoffs() {
  panelHandoffs.clear();
  openingNoteWindows.clear();
  regularPanelWindows.clear();
  openPanelWindows.clear();
  boundTabIds.clear();
  windowNoteTabCounts.clear();
}

async function hasPanelHandoff(windowId: number) {
  const expiresAt = panelHandoffs.get(windowId);
  if (expiresAt !== undefined) {
    if (expiresAt > Date.now()) return true;
    panelHandoffs.delete(windowId);
  }
  return Boolean(await readPendingNotePanel(windowId, panelHandoffTtlMs));
}

export function isBoardTab(tab: chrome.tabs.Tab) {
  return tab.url?.split(/[?#]/, 1)[0] === chrome.runtime.getURL(boardPage);
}

async function closePanel(windowId: number) {
  if (windowId >= 0) await chrome.sidePanel.close?.({ windowId }).catch(() => {});
}

async function setTabPanelEnabled(tabId: number, enabled: boolean) {
  const current = await chrome.sidePanel.getOptions?.({ tabId }).catch(() => undefined);
  if (enabled) {
    if (current?.enabled === false) {
      await chrome.sidePanel.setOptions({ tabId, enabled: true, path: sidePanelPage }).catch(() => {});
    }
  } else if (current?.enabled !== false) {
    await chrome.sidePanel.setOptions({ tabId, enabled: false }).catch(() => {});
  }
}

// Chrome versions without close() can hide the global panel by disabling it
// only on the board tab. Leaving the board restores the same panel page.
async function syncLegacyPanel(tab: chrome.tabs.Tab) {
  if (tab.id === undefined || !tab.url) return;
  await setTabPanelEnabled(tab.id, !isBoardTab(tab));
}

export async function syncBoardPanel(tab: chrome.tabs.Tab) {
  const board = isBoardTab(tab);
  if (isOpeningNoteSplit(tab.windowId)) return;
  if (!board && tab.active) clearPanelHandoff(tab.windowId);

  const hasNoteTabs = await hasNoteSplitTabsInWindow(tab.windowId);
  if (hasNoteTabs && tab.id !== undefined) {
    if (board) {
      if (tab.active && await hasPanelHandoff(tab.windowId)) return;
      await setTabPanelEnabled(tab.id, false);
      return;
    }
    const noteBinding = await getNoteSplitTab(tab.id);
    if (noteBinding || regularPanelWindows.has(tab.windowId)) {
      await setTabPanelEnabled(tab.id, true);
    } else {
      await setTabPanelEnabled(tab.id, false);
    }
    return;
  }

  if (typeof chrome.sidePanel.close === 'function') {
    if (tab.active && board && !await hasPanelHandoff(tab.windowId)) {
      await closePanel(tab.windowId);
      return;
    }
    if (!board && tab.id !== undefined) {
      await setTabPanelEnabled(tab.id, true);
    }
  } else {
    if (tab.active && board && await hasPanelHandoff(tab.windowId)) return;
    await syncLegacyPanel(tab);
  }
}

export async function syncRestoredBoards() {
  await hydrateNoteSplitCache();
  const boards = await chrome.tabs.query({ url: `${chrome.runtime.getURL(boardPage)}*` });
  await Promise.allSettled(boards.map(syncBoardPanel));
}

async function invokingWindow(sender: chrome.runtime.MessageSender, fallback?: number) {
  if (sender.documentId && typeof chrome.runtime.getContexts === 'function') {
    const [context] = await chrome.runtime.getContexts({
      contextTypes: ['SIDE_PANEL'], documentIds: [sender.documentId],
    }).catch(() => []);
    if (context && context.windowId >= 0) return context.windowId;
  }
  return sender.tab?.windowId ?? fallback;
}

export async function openBoardTab(sender: chrome.runtime.MessageSender, windowId?: number) {
  const sourceWindow = await invokingWindow(sender, windowId);
  const url = chrome.runtime.getURL(boardPage);
  const existing = (await chrome.tabs.query({ url: `${url}*` }))
    .find(tab => tab.id !== undefined && isBoardTab(tab));
  const board = existing ?? await chrome.tabs.create({ url, active: false, windowId: sourceWindow });
  if (board.id === undefined) throw new Error('NO_WEB_PAGE');

  const keepNotePanels = await hasNoteSplitTabsInWindow(board.windowId)
    || (sourceWindow !== undefined && sourceWindow !== board.windowId && await hasNoteSplitTabsInWindow(sourceWindow));

  if (keepNotePanels) {
    // Keep the window's global side panel alive for bound note tabs while hiding it on the board tab.
    await chrome.sidePanel.setOptions({ tabId: board.id, enabled: false }).catch(() => {});
  } else if (typeof chrome.sidePanel.close === 'function') {
    const windows = new Set([sourceWindow ?? board.windowId, board.windowId]);
    await Promise.all([...windows].map(closePanel));
  } else {
    await syncLegacyPanel({ ...board, url }).catch(() => {});
  }
  await chrome.tabs.update(board.id, { active: true });
  if (existing) await chrome.windows.update(existing.windowId, { focused: true });
}
