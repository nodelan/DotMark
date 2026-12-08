import {
  bindNoteSplitTab, clearLastSidePanelTab, getNoteSplitTab, hasNoteSplitTabsInWindow, panelHandoffTtlMs,
  readLastSidePanelTabs, readNoteSplitTabs, readPendingNotePanel, setLastSidePanelTab, unbindNoteSplitTab,
  updateNoteSplitTabWindow, type LastSidePanelTabMap, type NoteSplitTabBinding, type NoteSplitTabMap,
} from '../core/note-split';

const boardPage = 'board.html';
const sidePanelPage = 'sidepanel.html';
const openPanelsStorageKey = 'dotmark.openSidePanelWindows';
const panelHandoffs = new Map<number, number>();
const openingNoteWindows = new Set<number>();
const regularPanelWindows = new Set<number>();
const boardPanelWindows = new Set<number>();
const openPanelWindows = new Set<number>();
const boundTabIds = new Set<number>();
const windowNoteTabCounts = new Map<number, number>();
const lastSidePanelTabs = new Map<number, number>();

function syncBindingCache(tabs: NoteSplitTabMap) {
  boundTabIds.clear();
  windowNoteTabCounts.clear();
  for (const entry of Object.values(tabs)) {
    boundTabIds.add(entry.tabId);
    windowNoteTabCounts.set(entry.windowId, (windowNoteTabCounts.get(entry.windowId) ?? 0) + 1);
  }
}

function syncLastSidePanelCache(tabs: LastSidePanelTabMap) {
  lastSidePanelTabs.clear();
  for (const [key, tabId] of Object.entries(tabs)) {
    const windowId = Number(key);
    if (Number.isInteger(windowId) && windowId >= 0) lastSidePanelTabs.set(windowId, tabId);
  }
}

export async function hydrateNoteSplitCache() {
  const [noteTabs, lastTabs] = await Promise.all([readNoteSplitTabs(), readLastSidePanelTabs()]);
  syncBindingCache(noteTabs);
  syncLastSidePanelCache(lastTabs);
}

function persistOpenPanelWindows() {
  void chrome.storage?.session?.set?.({ [openPanelsStorageKey]: [...openPanelWindows] }).catch(() => {});
}

export async function hydrateOpenPanels() {
  const [contexts, stored] = await Promise.all([
    typeof chrome.runtime?.getContexts === 'function'
      ? chrome.runtime.getContexts({ contextTypes: ['SIDE_PANEL'] }).catch(() => [])
      : Promise.resolve(null),
    chrome.storage?.session?.get?.(openPanelsStorageKey).catch(() => undefined),
  ]);
  const storedIds = Array.isArray(stored?.[openPanelsStorageKey])
    ? (stored[openPanelsStorageKey] as unknown[]).filter((id): id is number => typeof id === 'number' && Number.isInteger(id) && id >= 0)
    : [];
  if (Array.isArray(contexts)) {
    if (contexts.length === 0) {
      openPanelWindows.clear();
      persistOpenPanelWindows();
      return;
    }
    for (const context of contexts) {
      if (typeof context.windowId === 'number' && context.windowId >= 0) {
        openPanelWindows.add(context.windowId);
      }
    }
    // Chromium frequently reports windowId: -1 for SIDE_PANEL contexts; keep session-recorded open windows when a panel context exists.
    for (const windowId of storedIds) openPanelWindows.add(windowId);
    return;
  }
  for (const windowId of storedIds) openPanelWindows.add(windowId);
}

export async function rememberSidePanelTab(windowId?: number, tabId?: number) {
  if (windowId === undefined || windowId < 0 || tabId === undefined || tabId < 0) return;
  lastSidePanelTabs.set(windowId, tabId);
  await setLastSidePanelTab(windowId, tabId);
}

export async function forgetSidePanelTab(tabId: number) {
  for (const [windowId, storedTabId] of lastSidePanelTabs) {
    if (storedTabId === tabId) lastSidePanelTabs.delete(windowId);
  }
  await clearLastSidePanelTab(tabId);
}

export function getCachedLastSidePanelTab(windowId?: number) {
  return windowId !== undefined ? lastSidePanelTabs.get(windowId) : undefined;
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
  if (windowId >= 0) {
    openPanelWindows.add(windowId);
    persistOpenPanelWindows();
  }
}

export function markPanelClosed(windowId: number) {
  if (openPanelWindows.delete(windowId)) persistOpenPanelWindows();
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

export function setBoardPanelWindow(windowId: number, open: boolean) {
  if (windowId < 0) return;
  if (open) boardPanelWindows.add(windowId);
  else boardPanelWindows.delete(windowId);
}

export function isBoardPanelWindow(windowId: number) {
  return boardPanelWindows.has(windowId);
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
  boardPanelWindows.clear();
  openPanelWindows.clear();
  boundTabIds.clear();
  windowNoteTabCounts.clear();
  lastSidePanelTabs.clear();
}

export async function hasBoardPanelHandoff(windowId: number) {
  return hasPanelHandoff(windowId);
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

async function closePanel(windowId: number, tabId?: number) {
  if (typeof chrome.sidePanel.close !== 'function') return false;
  const attempts: Array<Promise<void>> = [];
  // Closing both tab-specific (bound via setOptions({ tabId, path })) and window-level panels ensures
  // the active side panel actually closes across Chromium versions.
  if (tabId !== undefined && tabId >= 0) attempts.push(chrome.sidePanel.close({ tabId }));
  if (windowId >= 0) attempts.push(chrome.sidePanel.close({ windowId }));
  if (!attempts.length) return false;
  const results = await Promise.allSettled(attempts);
  return results.some(result => result.status === 'fulfilled');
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
      if (tab.active && (isBoardPanelWindow(tab.windowId) || await hasPanelHandoff(tab.windowId))) {
        await setTabPanelEnabled(tab.id, true);
        return;
      }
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
    if (board) {
      if (tab.id !== undefined) await setTabPanelEnabled(tab.id, true);
      if (tab.active && (isBoardPanelWindow(tab.windowId) || await hasPanelHandoff(tab.windowId))) return;
      if (tab.active) await closePanel(tab.windowId, tab.id);
      return;
    }
    if (tab.id !== undefined) {
      await setTabPanelEnabled(tab.id, true);
      if (tab.active && isPanelOpenInWindow(tab.windowId)) {
        await rememberSidePanelTab(tab.windowId, tab.id);
      }
    }
  } else {
    if (tab.active && board && (isBoardPanelWindow(tab.windowId) || await hasPanelHandoff(tab.windowId))) {
      if (tab.id !== undefined) await setTabPanelEnabled(tab.id, true);
      return;
    }
    await syncLegacyPanel(tab);
    if (!board && tab.active && tab.id !== undefined && isPanelOpenInWindow(tab.windowId)) {
      await rememberSidePanelTab(tab.windowId, tab.id);
    }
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

async function enableRegularTabsInWindow(windowId: number, excludeTabId?: number) {
  const tabs = await chrome.tabs.query({ windowId }).catch(() => []);
  await Promise.allSettled(tabs.map(tab => {
    if (tab.id === undefined || tab.id === excludeTabId || isBoardTab(tab)) return Promise.resolve();
    return setTabPanelEnabled(tab.id, true);
  }));
}

export async function openBoardTab(
  sender: chrome.runtime.MessageSender,
  windowId?: number,
  releaseNoteTabId?: number,
) {
  const sourceWindow = await invokingWindow(sender, windowId);
  let sourceTabId = releaseNoteTabId;
  if (releaseNoteTabId !== undefined) {
    const { removed } = await removeNoteSplitTab(releaseNoteTabId);
    const noteWindow = removed?.windowId ?? sourceWindow;
    if (noteWindow !== undefined) await rememberSidePanelTab(noteWindow, releaseNoteTabId);
    await setTabPanelEnabled(releaseNoteTabId, true);
  } else if (sourceWindow !== undefined) {
    const [active] = await chrome.tabs.query({ active: true, windowId: sourceWindow }).catch(() => []);
    if (active?.id !== undefined && !isBoardTab(active)) {
      sourceTabId = active.id;
      await rememberSidePanelTab(sourceWindow, active.id);
    }
  }

  const url = chrome.runtime.getURL(boardPage);
  const existing = (await chrome.tabs.query({ url: `${url}*` }))
    .find(tab => tab.id !== undefined && isBoardTab(tab));
  const board = existing ?? await chrome.tabs.create({ url, active: false, windowId: sourceWindow });
  if (board.id === undefined) throw new Error('NO_WEB_PAGE');

  const keepNotePanels = await hasNoteSplitTabsInWindow(board.windowId)
    || (sourceWindow !== undefined && sourceWindow !== board.windowId && await hasNoteSplitTabsInWindow(sourceWindow));
  const windows = new Set([sourceWindow ?? board.windowId, board.windowId]);
  for (const id of windows) setBoardPanelWindow(id, false);

  if (keepNotePanels) {
    // Keep the window's global side panel alive for remaining bound note tabs.
    await setTabPanelEnabled(board.id, false);
  } else if (typeof chrome.sidePanel.close === 'function') {
    // Keep the board tab's side panel enabled so clicking the toolbar icon on the board
    // opens the side panel directly alongside the board without jumping away.
    await chrome.sidePanel.setOptions?.({ tabId: board.id, enabled: true, path: sidePanelPage }).catch(() => {});
    await Promise.all([...windows].map(id => closePanel(id, id === sourceWindow ? sourceTabId : board.id)));
    if (releaseNoteTabId !== undefined) {
      await Promise.all([...windows].map(id => enableRegularTabsInWindow(id, board.id)));
    }
  } else {
    await setTabPanelEnabled(board.id, false);
    if (releaseNoteTabId !== undefined) {
      await enableRegularTabsInWindow(board.windowId, board.id);
    }
  }
  await chrome.tabs.update(board.id, { active: true });
  if (existing) await chrome.windows.update(existing.windowId, { focused: true });
}

export function toggleSidePanelByGesture(
  tab: chrome.tabs.Tab,
  options: {
    onOpen: (tab: chrome.tabs.Tab) => Promise<void>;
    onCloseFallback?: (windowId: number) => Promise<void>;
  },
): 'opening' | 'closing' {
  if (isPanelOpenInWindow(tab.windowId)) {
    markPanelClosed(tab.windowId);
    setBoardPanelWindow(tab.windowId, false);
    setRegularPanelWindow(tab.windowId, false);
    if (typeof chrome.sidePanel.close === 'function') {
      void closePanel(tab.windowId, tab.id).then(closed => {
        if (!closed) return options.onCloseFallback?.(tab.windowId);
      });
    } else {
      void options.onCloseFallback?.(tab.windowId);
    }
    return 'closing';
  }
  void options.onOpen(tab).then(() => {
    markPanelOpen(tab.windowId);
  }).catch(() => {});
  return 'opening';
}

export async function resolveReturnTabId(
  windowId: number,
  boardTabId?: number,
  preferredTabId?: number,
): Promise<number | undefined> {
  const candidates: number[] = [];
  if (preferredTabId !== undefined && preferredTabId !== boardTabId) candidates.push(preferredTabId);
  const cached = getCachedLastSidePanelTab(windowId);
  if (cached !== undefined && cached !== boardTabId && !candidates.includes(cached)) candidates.push(cached);
  const stored = await readLastSidePanelTabs();
  const fromStorage = stored[String(windowId)];
  if (fromStorage !== undefined && fromStorage !== boardTabId && !candidates.includes(fromStorage)) {
    candidates.push(fromStorage);
  }

  for (const candidateId of candidates) {
    const candidate = await chrome.tabs.get?.(candidateId).catch(() => undefined);
    if (candidate?.id !== undefined && candidate.windowId === windowId && !isBoardTab(candidate)) {
      return candidate.id;
    }
  }

  const tabs = await chrome.tabs.query({ windowId }).catch(() => []);
  const fallback = tabs
    .filter(tab => tab.id !== undefined && tab.id !== boardTabId && !isBoardTab(tab))
    .sort((first, second) => (second.lastAccessed ?? 0) - (first.lastAccessed ?? 0))[0];
  return fallback?.id;
}

export async function returnToSidePanel(windowId: number, boardTabId?: number, preferredTabId?: number) {
  beginNoteSplitOpen(windowId);
  setBoardPanelWindow(windowId, false);
  setRegularPanelWindow(windowId, true);
  try {
    let targetTabId = await resolveReturnTabId(windowId, boardTabId, preferredTabId);
    if (targetTabId === undefined) {
      const created = await chrome.tabs.create({ windowId, active: true });
      targetTabId = created.id;
    }
    if (targetTabId !== undefined) {
      if (await getNoteSplitTab(targetTabId)) {
        await removeNoteSplitTab(targetTabId);
      }
      await setTabPanelEnabled(targetTabId, true);
      await chrome.tabs.update(targetTabId, { active: true });
      await rememberSidePanelTab(windowId, targetTabId);
    }
    if (boardTabId !== undefined && boardTabId !== targetTabId && typeof chrome.sidePanel.close !== 'function') {
      await setTabPanelEnabled(boardTabId, false);
    }
    return { tabId: targetTabId, windowId };
  } finally {
    endNoteSplitOpen(windowId);
  }
}
