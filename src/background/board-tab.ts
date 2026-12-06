import { panelHandoffTtlMs, readPendingNotePanel } from '../core/note-split';

const boardPage = 'board.html';
const sidePanelPage = 'sidepanel.html';
const panelHandoffs = new Map<number, number>();

export function markPanelHandoff(windowId?: number, ttlMs = panelHandoffTtlMs) {
  if (windowId === undefined || windowId < 0) return;
  panelHandoffs.set(windowId, Date.now() + ttlMs);
}

export function clearPanelHandoff(windowId?: number) {
  if (windowId === undefined) return;
  panelHandoffs.delete(windowId);
}

export function resetPanelHandoffs() {
  panelHandoffs.clear();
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

// Chrome versions without close() can hide the global panel by disabling it
// only on the board tab. Leaving the board restores the same panel page.
async function syncLegacyPanel(tab: chrome.tabs.Tab) {
  if (tab.id === undefined || !tab.url) return;
  const tabId = tab.id;
  const { enabled } = await chrome.sidePanel.getOptions({ tabId });
  const board = isBoardTab(tab);
  if (board && enabled !== false) {
    await chrome.sidePanel.setOptions({ tabId, enabled: false });
  } else if (!board && enabled === false) {
    await chrome.sidePanel.setOptions({ tabId, enabled: true, path: sidePanelPage });
  }
}

export async function syncBoardPanel(tab: chrome.tabs.Tab) {
  const board = isBoardTab(tab);
  if (!board && tab.active) clearPanelHandoff(tab.windowId);
  if (typeof chrome.sidePanel.close === 'function') {
    if (tab.active && board && !await hasPanelHandoff(tab.windowId)) {
      await closePanel(tab.windowId);
    }
  } else {
    if (tab.active && board && await hasPanelHandoff(tab.windowId)) return;
    await syncLegacyPanel(tab);
  }
}

export async function syncRestoredBoards() {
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

  if (typeof chrome.sidePanel.close === 'function') {
    const windows = new Set([sourceWindow ?? board.windowId, board.windowId]);
    await Promise.all([...windows].map(closePanel));
  } else {
    await syncLegacyPanel({ ...board, url }).catch(() => {});
  }
  await chrome.tabs.update(board.id, { active: true });
  if (existing) await chrome.windows.update(existing.windowId, { focused: true });
}
