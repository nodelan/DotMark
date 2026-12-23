import {
  bindNoteSplitTab, clearLastSidePanelTab, getNoteSplitTab, hasNoteSplitTabsInWindow, panelHandoffTtlMs,
  readLastSidePanelTabs, readNoteSplitTabs, readPendingNotePanel, setLastSidePanelTab, unbindNoteSplitTab,
  updateNoteSplitTabWindow, type LastSidePanelTabMap, type NoteSplitTabBinding, type NoteSplitTabMap,
} from '../core/note-split';
import { parseNonNegativeId } from './operation-input';

const boardPage = 'board.html';
const sidePanelPage = 'sidepanel.html';
const openPanelsStorageKey = 'dotmark.openSidePanelWindows';
const panelHandoffs = new Map<number, number>();
const openingNoteWindows = new Map<number, number>();
const regularPanelWindows = new Set<number>();
const boardPanelWindows = new Set<number>();
const openPanelWindows = new Set<number>();
const boundTabIds = new Set<number>();
const windowNoteTabCounts = new Map<number, number>();
const lastSidePanelTabs = new Map<number, number>();
const knownEnabledPanelTabs = new Set<number>();
const disabledPanelTabs = new Set<number>();
const windowPanelMutationSeq = new Map<number, number>();
let openPanelMutationSeq = 0;
let openPanelsHydrated = false;
let noteSplitCacheHydrated = false;
let activeOpenPanelHydration: Promise<Set<number>> | undefined;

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
    const windowId = parseNonNegativeId(Number(key));
    if (windowId !== undefined) lastSidePanelTabs.set(windowId, tabId);
  }
}

const toggleWindowFlag = (set: Set<number>, windowId: number, open: boolean) => {
  if (windowId >= 0) if (open) set.add(windowId); else set.delete(windowId);
};
const persistOpenPanelWindows = () => {
  void chrome.storage?.session?.set?.({ [openPanelsStorageKey]: [...openPanelWindows] }).catch(() => {});
};

export async function hydrateNoteSplitCache() {
  const [noteTabs, lastTabs] = await Promise.all([readNoteSplitTabs(), readLastSidePanelTabs()]);
  syncBindingCache(noteTabs);
  syncLastSidePanelCache(lastTabs);
  noteSplitCacheHydrated = true;
}

export function hydrateOpenPanels(): Promise<void> {
  const startSeq = openPanelMutationSeq;
  const run = (async () => {
    const [contexts, stored] = await Promise.all([
      typeof chrome.runtime?.getContexts === 'function'
        ? chrome.runtime.getContexts({ contextTypes: ['SIDE_PANEL'] }).catch(() => null) : Promise.resolve(null),
      chrome.storage?.session?.get?.(openPanelsStorageKey).catch(() => undefined),
    ]);
    const storedIds = Array.isArray(stored?.[openPanelsStorageKey])
      ? (stored[openPanelsStorageKey] as unknown[]).map(parseNonNegativeId).filter((id): id is number => id !== undefined) : [];
    const hydratedOpen = new Set<number>();
    if (Array.isArray(contexts)) {
      if (contexts.length === 0) {
        if (openPanelMutationSeq === startSeq) { openPanelWindows.clear(); persistOpenPanelWindows(); }
        openPanelsHydrated = true;
        return hydratedOpen;
      }
      for (const c of contexts) if (typeof c.windowId === 'number' && c.windowId >= 0) hydratedOpen.add(c.windowId);
    }
    // Chromium frequently reports windowId: -1 for SIDE_PANEL contexts; keep session-recorded open windows.
    for (const windowId of storedIds) hydratedOpen.add(windowId);
    for (const windowId of hydratedOpen) {
      // Never resurrect a window whose open/close state mutated while hydration was in flight.
      if ((windowPanelMutationSeq.get(windowId) ?? 0) <= startSeq) openPanelWindows.add(windowId);
    }
    openPanelsHydrated = true;
    return hydratedOpen;
  })();
  activeOpenPanelHydration = run;
  return run.then(() => undefined);
}

export async function rememberSidePanelTab(windowId?: number, tabId?: number) {
  if (windowId === undefined || windowId < 0 || tabId === undefined || tabId < 0) return;
  if (lastSidePanelTabs.get(windowId) === tabId) return;
  lastSidePanelTabs.set(windowId, tabId);
  await setLastSidePanelTab(windowId, tabId);
}

export async function forgetSidePanelTab(tabId: number) {
  knownEnabledPanelTabs.delete(tabId);
  disabledPanelTabs.delete(tabId);
  for (const [windowId, storedTabId] of lastSidePanelTabs) if (storedTabId === tabId) lastSidePanelTabs.delete(windowId);
  await clearLastSidePanelTab(tabId);
}

export const getCachedLastSidePanelTab = (windowId?: number) =>
  (windowId !== undefined ? lastSidePanelTabs.get(windowId) : undefined);

export async function registerNoteSplitTab(binding: NoteSplitTabBinding) {
  syncBindingCache(await bindNoteSplitTab(binding));
  noteSplitCacheHydrated = true;
}

export async function removeNoteSplitTab(tabId: number) {
  const result = await unbindNoteSplitTab(tabId);
  syncBindingCache(result.remaining);
  noteSplitCacheHydrated = true;
  return result;
}

export async function moveNoteSplitTab(tabId: number, windowId: number) {
  await updateNoteSplitTabWindow(tabId, windowId);
  syncBindingCache(await readNoteSplitTabs());
  noteSplitCacheHydrated = true;
}

export const isCachedNoteSplitTab = (tabId?: number) => tabId !== undefined && boundTabIds.has(tabId);
export const hasCachedNoteSplitTabsInWindow = (windowId?: number) =>
  windowId !== undefined && (windowNoteTabCounts.get(windowId) ?? 0) > 0;

export function markPanelOpen(windowId: number) {
  if (windowId < 0) return;
  const seq = ++openPanelMutationSeq;
  windowPanelMutationSeq.set(windowId, seq);
  openPanelWindows.add(windowId);
  persistOpenPanelWindows();
}

export function markPanelClosed(windowId: number) {
  const seq = ++openPanelMutationSeq;
  if (windowId >= 0) windowPanelMutationSeq.set(windowId, seq);
  if (openPanelWindows.delete(windowId)) persistOpenPanelWindows();
}

export const isPanelOpenInWindow = (windowId: number) => openPanelWindows.has(windowId);
export const setRegularPanelWindow = (windowId: number, open: boolean) => toggleWindowFlag(regularPanelWindows, windowId, open);
export const isRegularPanelWindow = (windowId: number) => regularPanelWindows.has(windowId);
export const setBoardPanelWindow = (windowId: number, open: boolean) => toggleWindowFlag(boardPanelWindows, windowId, open);
export const isBoardPanelWindow = (windowId: number) => boardPanelWindows.has(windowId);

export const markPanelHandoff = (windowId?: number, ttlMs = panelHandoffTtlMs) => {
  if (windowId !== undefined && windowId >= 0) panelHandoffs.set(windowId, Date.now() + ttlMs);
};
export const clearPanelHandoff = (windowId?: number) => { if (windowId !== undefined) panelHandoffs.delete(windowId); };

export function hasActiveHandoffSync(windowId?: number) {
  const expiresAt = windowId === undefined ? undefined : panelHandoffs.get(windowId);
  if (expiresAt === undefined) return false;
  if (expiresAt > Date.now()) return true;
  panelHandoffs.delete(windowId!);
  return false;
}

export function beginNoteSplitOpen(windowId?: number) {
  if (windowId === undefined || windowId < 0) return;
  openingNoteWindows.set(windowId, (openingNoteWindows.get(windowId) ?? 0) + 1);
  markPanelHandoff(windowId);
}

export const endNoteSplitOpen = (windowId?: number) => {
  if (windowId === undefined) return;
  const next = (openingNoteWindows.get(windowId) ?? 0) - 1;
  if (next > 0) openingNoteWindows.set(windowId, next);
  else openingNoteWindows.delete(windowId);
};
export const isOpeningNoteSplit = (windowId?: number) => windowId !== undefined && (openingNoteWindows.get(windowId) ?? 0) > 0;

export function resetPanelHandoffs() {
  openPanelMutationSeq++;
  openPanelsHydrated = false;
  noteSplitCacheHydrated = false;
  activeOpenPanelHydration = undefined;
  for (const store of [panelHandoffs, openingNoteWindows, regularPanelWindows, boardPanelWindows, openPanelWindows,
    boundTabIds, windowNoteTabCounts, lastSidePanelTabs, knownEnabledPanelTabs, disabledPanelTabs, windowPanelMutationSeq]) store.clear();
}

export const hasBoardPanelHandoff = async (windowId: number) =>
  hasActiveHandoffSync(windowId) || Boolean(await readPendingNotePanel(windowId, panelHandoffTtlMs));
export const isExtensionPage = (url: string | undefined, page: string) =>
  url?.split(/[?#]/, 1)[0] === chrome.runtime.getURL(page);
export const isBoardTab = (tab: chrome.tabs.Tab) => isExtensionPage(tab.url, boardPage);

async function closePanel(windowId: number, tabId?: number) {
  if (typeof chrome.sidePanel.close !== 'function') return false;
  const attempts: Array<Promise<void>> = [];
  // Closing both tab-specific (bound via setOptions({ tabId, path })) and window-level panels ensures
  // the active side panel actually closes across Chromium versions.
  if (tabId !== undefined && tabId >= 0) attempts.push(chrome.sidePanel.close({ tabId }));
  if (windowId >= 0) attempts.push(chrome.sidePanel.close({ windowId }));
  return attempts.length > 0 && (await Promise.allSettled(attempts)).some(r => r.status === 'fulfilled');
}

async function setTabPanelEnabled(tabId: number, enabled: boolean) {
  if (enabled && knownEnabledPanelTabs.has(tabId) && !disabledPanelTabs.has(tabId)) return;
  const current = await chrome.sidePanel.getOptions?.({ tabId }).catch(() => undefined);
  if (enabled) {
    if (current?.enabled === false) {
      await chrome.sidePanel.setOptions({ tabId, enabled: true, path: sidePanelPage }).catch(() => {});
    }
    disabledPanelTabs.delete(tabId);
    knownEnabledPanelTabs.add(tabId);
  } else {
    if (current?.enabled !== false) {
      await chrome.sidePanel.setOptions({ tabId, enabled: false }).catch(() => {});
    }
    knownEnabledPanelTabs.delete(tabId);
    disabledPanelTabs.add(tabId);
  }
}

export async function syncBoardPanel(tab: chrome.tabs.Tab) {
  const board = isBoardTab(tab);
  if (isOpeningNoteSplit(tab.windowId)) return;
  if (!board && tab.active) clearPanelHandoff(tab.windowId);
  const keepBoardPanel = async () =>
    Boolean(tab.active) && (isBoardPanelWindow(tab.windowId) || await hasBoardPanelHandoff(tab.windowId));

  if (!noteSplitCacheHydrated) await hydrateNoteSplitCache();
  if (tab.id !== undefined && hasCachedNoteSplitTabsInWindow(tab.windowId)) {
    const enabled = board ? await keepBoardPanel() : isCachedNoteSplitTab(tab.id) || regularPanelWindows.has(tab.windowId);
    await setTabPanelEnabled(tab.id, enabled);
    return;
  }

  if (typeof chrome.sidePanel.close === 'function') {
    if (tab.id !== undefined) await setTabPanelEnabled(tab.id, true);
    if (board) { if (tab.active && !await keepBoardPanel()) await closePanel(tab.windowId, tab.id); return; }
  } else if (board && await keepBoardPanel()) {
    if (tab.id !== undefined) await setTabPanelEnabled(tab.id, true);
    return;
  } else if (tab.id !== undefined && tab.url) {
    await setTabPanelEnabled(tab.id, !board);
  }

  if (!board && tab.active && tab.id !== undefined && isPanelOpenInWindow(tab.windowId)) {
    await rememberSidePanelTab(tab.windowId, tab.id);
  }
}

export async function syncRestoredBoards() {
  await hydrateNoteSplitCache();
  await Promise.allSettled((await chrome.tabs.query({ url: `${chrome.runtime.getURL(boardPage)}*` })).map(syncBoardPanel));
}

async function invokingWindow(sender: chrome.runtime.MessageSender, fallback?: number) {
  if (sender.documentId && typeof chrome.runtime.getContexts === 'function') {
    const [context] = await chrome.runtime.getContexts({ contextTypes: ['SIDE_PANEL'], documentIds: [sender.documentId] }).catch(() => []);
    if (context && context.windowId >= 0) return context.windowId;
  }
  return sender.tab?.windowId ?? fallback;
}

async function enableRegularTabsInWindow(windowId: number, excludeTabId?: number) {
  const tabs = await chrome.tabs.query({ windowId }).catch(() => []);
  await Promise.allSettled(tabs.map(tab =>
    tab.id === undefined || tab.id === excludeTabId || isBoardTab(tab) ? Promise.resolve() : setTabPanelEnabled(tab.id, true),
  ));
}

export async function openBoardTab(sender: chrome.runtime.MessageSender, windowId?: number, releaseNoteTabId?: number) {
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
  const existing = (await chrome.tabs.query({ url: `${url}*` })).find(tab => tab.id !== undefined && isBoardTab(tab));
  const board = existing ?? await chrome.tabs.create({ url, active: false, windowId: sourceWindow });
  if (board.id === undefined) throw new Error('NO_WEB_PAGE');

  const keepNotePanels = await hasNoteSplitTabsInWindow(board.windowId)
    || (sourceWindow !== undefined && sourceWindow !== board.windowId && await hasNoteSplitTabsInWindow(sourceWindow));
  const windows = [...new Set([sourceWindow ?? board.windowId, board.windowId])];
  for (const id of windows) setBoardPanelWindow(id, false);

  if (!keepNotePanels && typeof chrome.sidePanel.close === 'function') {
    await chrome.sidePanel.setOptions?.({ tabId: board.id, enabled: true, path: sidePanelPage }).catch(() => {});
    await Promise.all(windows.map(id => closePanel(id, id === sourceWindow ? sourceTabId : board.id)));
    if (releaseNoteTabId !== undefined) await Promise.all(windows.map(id => enableRegularTabsInWindow(id, board.id)));
  } else {
    await setTabPanelEnabled(board.id, false);
    if (!keepNotePanels && releaseNoteTabId !== undefined) await enableRegularTabsInWindow(board.windowId, board.id);
  }
  await chrome.tabs.update(board.id, { active: true });
  if (existing) await chrome.windows.update(existing.windowId, { focused: true });
}

function closePanelForToggle(
  tab: chrome.tabs.Tab,
  onCloseFallback?: (windowId: number) => Promise<void>,
) {
  markPanelClosed(tab.windowId);
  setBoardPanelWindow(tab.windowId, false);
  setRegularPanelWindow(tab.windowId, false);
  if (typeof chrome.sidePanel.close === 'function') {
    void closePanel(tab.windowId, tab.id).then(closed => { if (!closed) return onCloseFallback?.(tab.windowId); });
  } else {
    void onCloseFallback?.(tab.windowId);
  }
}

export function toggleSidePanelByGesture(
  tab: chrome.tabs.Tab,
  options: { onOpen: (tab: chrome.tabs.Tab) => Promise<void>; onCloseFallback?: (windowId: number) => Promise<void> },
): 'opening' | 'closing' {
  if (isPanelOpenInWindow(tab.windowId)) {
    closePanelForToggle(tab, options.onCloseFallback);
    return 'closing';
  }
  // Invoke onOpen synchronously to preserve MV3 user-gesture activation if the panel is actually closed.
  const openTask = options.onOpen(tab);
  if (!openPanelsHydrated && activeOpenPanelHydration) {
    // Cold SW start: if pre-gesture hydration reveals the panel was already open, close it cleanly on the first press.
    void activeOpenPanelHydration.then(hydratedOpen => {
      if (hydratedOpen.has(tab.windowId)) {
        void openTask.catch(() => {});
        closePanelForToggle(tab, options.onCloseFallback);
        return;
      }
      return openTask.then(() => markPanelOpen(tab.windowId)).catch(() => {});
    }).catch(() => {
      void openTask.then(() => markPanelOpen(tab.windowId)).catch(() => {});
    });
    return 'opening';
  }
  void openTask.then(() => markPanelOpen(tab.windowId)).catch(() => {});
  return 'opening';
}

async function resolveReturnTabId(windowId: number, boardTabId?: number, preferredTabId?: number): Promise<number | undefined> {
  const stored = await readLastSidePanelTabs();
  const candidates = [...new Set([preferredTabId, getCachedLastSidePanelTab(windowId), stored[String(windowId)]])]
    .filter((id): id is number => id !== undefined && id !== boardTabId);
  for (const candidateId of candidates) {
    const candidate = await chrome.tabs.get?.(candidateId).catch(() => undefined);
    if (candidate?.id !== undefined && candidate.windowId === windowId && !isBoardTab(candidate)) return candidate.id;
  }
  const tabs = await chrome.tabs.query({ windowId }).catch(() => []);
  return tabs.filter(tab => tab.id !== undefined && tab.id !== boardTabId && !isBoardTab(tab))
    .sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0))[0]?.id;
}

export async function returnToSidePanel(windowId: number, boardTabId?: number, preferredTabId?: number) {
  beginNoteSplitOpen(windowId);
  setBoardPanelWindow(windowId, false);
  setRegularPanelWindow(windowId, true);
  try {
    let targetTabId = await resolveReturnTabId(windowId, boardTabId, preferredTabId);
    if (targetTabId === undefined) targetTabId = (await chrome.tabs.create({ windowId, active: true })).id;
    if (targetTabId !== undefined) {
      if (await getNoteSplitTab(targetTabId)) await removeNoteSplitTab(targetTabId);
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
