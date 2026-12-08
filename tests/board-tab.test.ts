import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getCachedLastSidePanelTab, isBoardPanelWindow, isBoardTab, isCachedNoteSplitTab, markPanelHandoff, openBoardTab,
  registerNoteSplitTab, rememberSidePanelTab, removeNoteSplitTab, resetPanelHandoffs, returnToSidePanel,
  setBoardPanelWindow, setRegularPanelWindow, syncBoardPanel, syncRestoredBoards,
} from '../src/background/board-tab';
import { panelHandoffTtlMs, pendingNoteStorageKey, type PendingNotePanel } from '../src/core/note-split';
import background from '../src/entrypoints/background';

const origin = 'chrome-extension://dotmark-test/';
const boardUrl = `${origin}board.html`;

function stubChrome(options: {
  withClose: boolean;
  existing?: chrome.tabs.Tab[];
  sidePanelEnabled?: boolean;
  session?: Record<string, unknown>;
}) {
  const close = vi.fn().mockResolvedValue(undefined);
  const getOptions = vi.fn().mockResolvedValue({ enabled: options.sidePanelEnabled ?? true });
  const setOptions = vi.fn().mockResolvedValue(undefined);
  const query = vi.fn().mockResolvedValue(options.existing ?? []);
  const create = vi.fn().mockImplementation(async ({ url, windowId }: chrome.tabs.CreateProperties) => ({
    id: 42,
    url,
    windowId: windowId ?? 1,
    active: false,
  }));
  const update = vi.fn().mockResolvedValue(undefined);
  const focus = vi.fn().mockResolvedValue(undefined);
  const getContexts = vi.fn().mockResolvedValue([]);
  const sessionStore: Record<string, unknown> = { ...options.session };
  const sessionGet = vi.fn(async (key: string) => ({ [key]: sessionStore[key] }));
  const sessionSet = vi.fn(async (items: Record<string, unknown>) => { Object.assign(sessionStore, items); });
  const sessionRemove = vi.fn(async (key: string) => { delete sessionStore[key]; });

  vi.stubGlobal('chrome', {
    runtime: {
      getURL: (path: string) => `${origin}${path}`,
      getContexts,
    },
    tabs: { query, create, update },
    windows: { update: focus },
    storage: {
      session: { get: sessionGet, set: sessionSet, remove: sessionRemove },
    },
    sidePanel: options.withClose
      ? { close, getOptions, setOptions }
      : { getOptions, setOptions },
  });

  return { close, getOptions, setOptions, query, create, update, focus, getContexts, sessionStore };
}

afterEach(() => {
  resetPanelHandoffs();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('board tab side panel synchronization', () => {
  it('opens a new board tab and closes the side panel when sidePanel.close is available', async () => {
    const mocks = stubChrome({ withClose: true });
    mocks.getContexts.mockResolvedValue([{ windowId: 7 }]);

    await openBoardTab({ documentId: 'panel-doc' }, 3);

    expect(mocks.create).toHaveBeenCalledWith({ url: boardUrl, active: false, windowId: 7 });
    expect(mocks.setOptions).toHaveBeenCalledWith({ tabId: 42, enabled: true, path: 'sidepanel.html' });
    expect(mocks.setOptions).not.toHaveBeenCalledWith({ tabId: 42, enabled: false });
    expect(mocks.close).toHaveBeenCalledWith({ windowId: 7 });
    expect(mocks.update).toHaveBeenCalledWith(42, { active: true });
    expect(mocks.focus).not.toHaveBeenCalled();
  });

  it('reuses an existing board tab in another window and closes both side panels', async () => {
    const existing = { id: 9, url: `${boardUrl}#section`, windowId: 12, active: false } as chrome.tabs.Tab;
    const mocks = stubChrome({ withClose: true, existing: [existing] });

    await openBoardTab({ tab: { windowId: 5 } as chrome.tabs.Tab });

    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.close).toHaveBeenCalledWith({ windowId: 5 });
    expect(mocks.close).toHaveBeenCalledWith({ windowId: 12 });
    expect(mocks.close).toHaveBeenCalledWith({ tabId: 9 });
    expect(mocks.update).toHaveBeenCalledWith(9, { active: true });
    expect(mocks.focus).toHaveBeenCalledWith(12, { focused: true });
  });

  it('closes the side panel only for active board tabs when sidePanel.close is available', async () => {
    const mocks = stubChrome({ withClose: true });

    await syncBoardPanel({ id: 1, url: boardUrl, windowId: 4, active: false } as chrome.tabs.Tab);
    await syncBoardPanel({ id: 2, url: 'https://example.com/', windowId: 4, active: true } as chrome.tabs.Tab);
    expect(mocks.close).not.toHaveBeenCalled();

    await syncBoardPanel({ id: 1, url: `${boardUrl}?view=bookmarks`, windowId: 4, active: true } as chrome.tabs.Tab);
    expect(mocks.close).toHaveBeenCalledWith({ windowId: 4 });
    expect(mocks.setOptions).not.toHaveBeenCalledWith({ tabId: 1, enabled: false });
    expect(isBoardTab({ url: `${boardUrl}?view=bookmarks` } as chrome.tabs.Tab)).toBe(true);
    expect(isBoardTab({ url: `${origin}sidepanel.html` } as chrome.tabs.Tab)).toBe(false);
  });

  it('falls back to disabling the side panel on board tabs and re-enabling on other pages', async () => {
    const mocks = stubChrome({ withClose: false, sidePanelEnabled: true });

    await openBoardTab({}, 2);
    expect(mocks.setOptions).toHaveBeenCalledWith({ tabId: 42, enabled: false });

    mocks.getOptions.mockResolvedValue({ enabled: false });
    await syncBoardPanel({ id: 42, url: 'https://example.com/', windowId: 2, active: true } as chrome.tabs.Tab);
    expect(mocks.setOptions).toHaveBeenCalledWith({ tabId: 42, enabled: true, path: 'sidepanel.html' });
  });

  it('syncs restored board tabs on startup', async () => {
    const restored = { id: 15, url: boardUrl, windowId: 8, active: true } as chrome.tabs.Tab;
    const mocks = stubChrome({ withClose: true, existing: [restored] });

    await syncRestoredBoards();

    expect(mocks.query).toHaveBeenCalledWith({ url: `${boardUrl}*` });
    expect(mocks.close).toHaveBeenCalledWith({ windowId: 8 });
  });

  it('skips closing the side panel during an active handoff and resumes after a non-board tab activates', async () => {
    const mocks = stubChrome({ withClose: true });
    const boardTab = { id: 1, url: boardUrl, windowId: 4, active: true } as chrome.tabs.Tab;
    const webTab = { id: 2, url: 'https://example.com/', windowId: 4, active: true } as chrome.tabs.Tab;

    markPanelHandoff(4);
    await syncBoardPanel(boardTab);
    expect(mocks.close).not.toHaveBeenCalled();

    // Another window without a handoff still closes normally.
    await syncBoardPanel({ id: 3, url: boardUrl, windowId: 9, active: true } as chrome.tabs.Tab);
    expect(mocks.close).toHaveBeenCalledWith({ windowId: 9 });

    // Activating the webpage tab clears the handoff so returning to the board closes the side panel again.
    await syncBoardPanel(webTab);
    await syncBoardPanel(boardTab);
    expect(mocks.close).toHaveBeenCalledWith({ windowId: 4 });
  });

  it('resumes closing the side panel after an in-memory handoff expires', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-06T12:00:00Z'));
    const mocks = stubChrome({ withClose: true });
    const boardTab = { id: 1, url: boardUrl, windowId: 4, active: true } as chrome.tabs.Tab;

    markPanelHandoff(4, 1_500);
    await syncBoardPanel(boardTab);
    expect(mocks.close).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1_500);
    await syncBoardPanel(boardTab);
    expect(mocks.close).toHaveBeenCalledWith({ windowId: 4 });
  });

  it('skips closing the side panel when a fresh pending note exists in session storage', async () => {
    vi.useFakeTimers();
    const now = Date.parse('2026-12-06T12:00:00Z');
    vi.setSystemTime(now);
    const pending: PendingNotePanel = {
      itemId: 'item-1',
      url: 'https://example.com/article',
      canonicalKey: 'https://example.com/article',
      windowId: 4,
      at: now,
    };
    const mocks = stubChrome({ withClose: true, session: { [pendingNoteStorageKey]: pending } });
    const boardTab = { id: 1, url: boardUrl, windowId: 4, active: true } as chrome.tabs.Tab;

    await syncBoardPanel(boardTab);
    expect(mocks.close).not.toHaveBeenCalled();

    // Once the handoff window expires, closing resumes even if the pending note wasn't cleared yet.
    vi.advanceTimersByTime(panelHandoffTtlMs);
    await syncBoardPanel(boardTab);
    expect(mocks.close).toHaveBeenCalledWith({ windowId: 4 });
  });

  it('skips disabling the side panel in legacy mode during an active handoff', async () => {
    const mocks = stubChrome({ withClose: false, sidePanelEnabled: true });
    const boardTab = { id: 1, url: boardUrl, windowId: 4, active: true } as chrome.tabs.Tab;

    markPanelHandoff(4);
    await syncBoardPanel(boardTab);
    expect(mocks.setOptions).not.toHaveBeenCalled();
  });

  it('isolates tab-bound note split panels from other tabs and keeps them alive across board returns', async () => {
    const mocks = stubChrome({ withClose: true, sidePanelEnabled: true });
    const boardTab = { id: 1, url: boardUrl, windowId: 4, active: true } as chrome.tabs.Tab;
    const noteTab = { id: 10, url: 'https://example.com/article', windowId: 4, active: true } as chrome.tabs.Tab;
    const normalTab = { id: 20, url: 'https://example.com/other', windowId: 4, active: true } as chrome.tabs.Tab;

    await registerNoteSplitTab({
      tabId: 10,
      windowId: 4,
      itemId: 'item-1',
      url: 'https://example.com/article',
      canonicalKey: 'https://example.com/article',
      boundAt: Date.now(),
    });

    // Switching to another normal tab hides the side panel on that tab without closing the global panel.
    await syncBoardPanel(normalTab);
    expect(mocks.setOptions).toHaveBeenCalledWith({ tabId: 20, enabled: false });
    expect(mocks.close).not.toHaveBeenCalled();

    // Switching back to the bound note tab restores its enabled side panel.
    mocks.getOptions.mockResolvedValueOnce({ enabled: false });
    await syncBoardPanel(noteTab);
    expect(mocks.setOptions).toHaveBeenCalledWith({ tabId: 10, enabled: true, path: 'sidepanel.html' });

    // Switching back to the board hides the panel only on the board tab (preserving bound note tabs).
    mocks.setOptions.mockClear();
    await syncBoardPanel(boardTab);
    expect(mocks.setOptions).toHaveBeenCalledWith({ tabId: 1, enabled: false });
    expect(mocks.close).not.toHaveBeenCalled();

    // Returning to board via openBoardTab also hides on board tab without calling sidePanel.close().
    mocks.setOptions.mockClear();
    mocks.query.mockResolvedValue([boardTab]);
    await openBoardTab({}, 4);
    expect(mocks.setOptions).toHaveBeenCalledWith({ tabId: 1, enabled: false });
    expect(mocks.close).not.toHaveBeenCalled();

    // Opening the regular side panel explicitly on normal tabs keeps normal tabs enabled.
    mocks.setOptions.mockClear();
    setRegularPanelWindow(4, true);
    mocks.getOptions.mockResolvedValueOnce({ enabled: false });
    await syncBoardPanel(normalTab);
    expect(mocks.setOptions).toHaveBeenCalledWith({ tabId: 20, enabled: true, path: 'sidepanel.html' });

    // Once the bound note tab is removed, board returns resume closing the global panel normally.
    await removeNoteSplitTab(10);
    await openBoardTab({}, 4);
    expect(mocks.close).toHaveBeenCalledWith({ windowId: 4 });
  });

  it('releases the bound note tab when returning to board so revisiting it uses the regular side panel', async () => {
    const boardTab = { id: 1, url: boardUrl, windowId: 4, active: false } as chrome.tabs.Tab;
    const noteTab = { id: 10, url: 'https://example.com/article', windowId: 4, active: true } as chrome.tabs.Tab;
    const mocks = stubChrome({ withClose: true, existing: [boardTab, noteTab], sidePanelEnabled: false });
    mocks.query.mockImplementation(async (filter?: chrome.tabs.QueryInfo) => {
      if (filter?.url) return [boardTab];
      return [boardTab, noteTab];
    });

    await registerNoteSplitTab({
      tabId: 10,
      windowId: 4,
      itemId: 'item-1',
      url: 'https://example.com/article',
      canonicalKey: 'https://example.com/article',
      boundAt: Date.now(),
    });

    await openBoardTab({}, 4, 10);

    expect(isCachedNoteSplitTab(10)).toBe(false);
    expect(getCachedLastSidePanelTab(4)).toBe(10);
    expect(mocks.close).toHaveBeenCalledWith({ windowId: 4 });
    expect(mocks.setOptions).toHaveBeenCalledWith({ tabId: 10, enabled: true, path: 'sidepanel.html' });
    expect(mocks.update).toHaveBeenCalledWith(1, { active: true });
  });

  it('returns from board to the last sidepanel tab or falls back to the latest regular tab', async () => {
    const boardTab = { id: 1, url: boardUrl, windowId: 4, active: true, lastAccessed: 300 } as chrome.tabs.Tab;
    const prevTab = { id: 10, url: 'https://prev.example/', windowId: 4, active: false, lastAccessed: 100 } as chrome.tabs.Tab;
    const otherTab = { id: 20, url: 'https://other.example/', windowId: 4, active: false, lastAccessed: 200 } as chrome.tabs.Tab;
    const tabsById = new Map<number, chrome.tabs.Tab>([[1, boardTab], [10, prevTab], [20, otherTab]]);
    const mocks = stubChrome({ withClose: true, existing: [boardTab, prevTab, otherTab], sidePanelEnabled: false });
    (chrome.tabs as unknown as { get: (id: number) => Promise<chrome.tabs.Tab> }).get = vi.fn(async (id: number) => {
      const found = tabsById.get(id);
      if (!found) throw new Error('missing');
      return found;
    });
    mocks.query.mockImplementation(async () => [...tabsById.values()]);

    await rememberSidePanelTab(4, 10);
    const returned = await returnToSidePanel(4, 1);
    expect(returned).toEqual({ tabId: 10, windowId: 4 });
    expect(mocks.update).toHaveBeenCalledWith(10, { active: true });
    expect(mocks.setOptions).toHaveBeenCalledWith({ tabId: 10, enabled: true, path: 'sidepanel.html' });

    // If the remembered tab was closed, fall back to the most recently accessed non-board tab.
    tabsById.delete(10);
    const fallback = await returnToSidePanel(4, 1);
    expect(fallback).toEqual({ tabId: 20, windowId: 4 });
    expect(mocks.update).toHaveBeenCalledWith(20, { active: true });

    // If only the board tab remains in the window, create a new tab.
    tabsById.delete(20);
    const created = await returnToSidePanel(4, 1);
    expect(created).toEqual({ tabId: 42, windowId: 4 });
    expect(mocks.create).toHaveBeenCalledWith({ windowId: 4, active: true });
  });

  it('keeps the side panel open on the board tab while explicitly allowed and resumes auto-close afterwards', async () => {
    const mocks = stubChrome({ withClose: true, sidePanelEnabled: false });
    const boardTab = { id: 1, url: boardUrl, windowId: 4, active: true } as chrome.tabs.Tab;

    setBoardPanelWindow(4, true);
    await syncBoardPanel(boardTab);
    expect(mocks.close).not.toHaveBeenCalled();
    expect(mocks.setOptions).toHaveBeenCalledWith({ tabId: 1, enabled: true, path: 'sidepanel.html' });

    // Closing the side panel clears the board-panel allowance so switching back auto-closes again.
    setBoardPanelWindow(4, false);
    await syncBoardPanel(boardTab);
    expect(mocks.close).toHaveBeenCalledWith({ windowId: 4 });
    expect(mocks.setOptions).not.toHaveBeenCalledWith({ tabId: 1, enabled: false });
  });
});

function startBackgroundForBoardTests(initialTabs: chrome.tabs.Tab[]) {
  const tabsById = new Map<number, chrome.tabs.Tab>(initialTabs.map(tab => [tab.id!, tab]));
  const noopEvent = { addListener: vi.fn() };
  let onActionClicked: ((tab: chrome.tabs.Tab) => void) | undefined;
  let onCommand: ((command: string, tab?: chrome.tabs.Tab) => void) | undefined;
  let onPanelOpened: ((info: { windowId: number }) => void) | undefined;
  let onPanelClosed: ((info: { windowId: number }) => void) | undefined;
  let onTabUpdated: Parameters<typeof chrome.tabs.onUpdated.addListener>[0] | undefined;
  let onTabActivated: ((info: { tabId: number; windowId: number }) => void) | undefined;
  let onMessage: Parameters<typeof chrome.runtime.onMessage.addListener>[0] | undefined;

  const open = vi.fn().mockResolvedValue(undefined);
  const close = vi.fn().mockResolvedValue(undefined);
  const getOptions = vi.fn().mockResolvedValue({ enabled: true });
  const setOptions = vi.fn().mockResolvedValue(undefined);
  const update = vi.fn().mockImplementation(async (tabId: number, props: chrome.tabs.UpdateProperties) => {
    if (props.active) {
      const target = tabsById.get(tabId);
      if (target) {
        for (const tab of tabsById.values()) {
          if (tab.windowId === target.windowId) tab.active = tab.id === tabId;
        }
      }
    }
    return tabsById.get(tabId);
  });
  const create = vi.fn().mockResolvedValue({ id: 99, windowId: 4, active: true });
  const query = vi.fn().mockImplementation(async (filter?: chrome.tabs.QueryInfo) => {
    return [...tabsById.values()].filter(tab => {
      if (filter?.windowId !== undefined && tab.windowId !== filter.windowId) return false;
      if (filter?.active !== undefined && tab.active !== filter.active) return false;
      return true;
    });
  });
  const get = vi.fn().mockImplementation(async (tabId: number) => {
    const found = tabsById.get(tabId);
    if (!found) throw new Error('missing');
    return found;
  });
  const sessionStore: Record<string, unknown> = {};

  vi.stubGlobal('chrome', {
    runtime: {
      id: 'dotmark-test',
      getURL: (path: string) => `${origin}${path}`,
      onInstalled: noopEvent,
      onStartup: noopEvent,
      sendMessage: vi.fn().mockResolvedValue(undefined),
      onMessage: { addListener: (listener: Parameters<typeof chrome.runtime.onMessage.addListener>[0]) => { onMessage = listener; } },
    },
    action: {
      onClicked: { addListener: (listener: (tab: chrome.tabs.Tab) => void) => { onActionClicked = listener; } },
    },
    sidePanel: {
      open,
      close,
      getOptions,
      setOptions,
      setPanelBehavior: vi.fn().mockResolvedValue(undefined),
      onOpened: { addListener: (listener: (info: { windowId: number }) => void) => { onPanelOpened = listener; } },
      onClosed: { addListener: (listener: (info: { windowId: number }) => void) => { onPanelClosed = listener; } },
    },
    commands: { onCommand: { addListener: (listener: (command: string, tab?: chrome.tabs.Tab) => void) => { onCommand = listener; } } },
    contextMenus: { onClicked: noopEvent },
    alarms: { onAlarm: noopEvent },
    tabs: {
      query,
      get,
      update,
      create,
      onCreated: noopEvent,
      onUpdated: { addListener: (listener: Parameters<typeof chrome.tabs.onUpdated.addListener>[0]) => { onTabUpdated = listener; } },
      onRemoved: noopEvent,
      onAttached: noopEvent,
      onActivated: { addListener: (listener: (info: { tabId: number; windowId: number }) => void) => { onTabActivated = listener; } },
    },
    storage: {
      session: {
        get: vi.fn(async (key: string) => ({ [key]: sessionStore[key] })),
        set: vi.fn(async (items: Record<string, unknown>) => { Object.assign(sessionStore, items); }),
        remove: vi.fn(async (key: string) => { delete sessionStore[key]; }),
      },
    },
    permissions: { contains: vi.fn().mockResolvedValue(false), onAdded: noopEvent, onRemoved: noopEvent },
    omnibox: { onInputStarted: noopEvent, onInputChanged: noopEvent, onInputCancelled: noopEvent, onInputEntered: noopEvent },
  });

  background.main();

  const sendMessage = (message: object, senderUrl: string, senderTab?: chrome.tabs.Tab) =>
    new Promise<unknown>((resolve, reject) => {
      const handled = onMessage?.(message, { id: 'dotmark-test', url: senderUrl, tab: senderTab }, resolve);
      if (!handled) reject(new Error('Background did not handle test message'));
    });

  return {
    open,
    close,
    setOptions,
    update,
    triggerActionClick: (tab: chrome.tabs.Tab) => onActionClicked?.(tab),
    triggerCommand: (command: string, tab?: chrome.tabs.Tab) => onCommand?.(command, tab),
    triggerPanelOpened: (windowId: number) => onPanelOpened?.({ windowId }),
    triggerPanelClosed: (windowId: number) => onPanelClosed?.({ windowId }),
    triggerTabUpdated: (tabId: number, changes: chrome.tabs.OnUpdatedInfo, tab: chrome.tabs.Tab) =>
      onTabUpdated?.(tabId, changes, tab),
    triggerTabActivated: (tabId: number, windowId: number) => onTabActivated?.({ tabId, windowId }),
    sendMessage,
  };
}

describe('full-screen board side panel interaction in background', () => {
  it('opens the side panel directly on board.html without jumping back and keeps it open across onOpened and board updates', async () => {
    const boardTab = { id: 1, url: boardUrl, windowId: 4, active: true } as chrome.tabs.Tab;
    const prevTab = { id: 10, url: 'https://example.com/', windowId: 4, active: false } as chrome.tabs.Tab;
    const worker = startBackgroundForBoardTests([boardTab, prevTab]);
    await rememberSidePanelTab(4, 10);

    worker.triggerActionClick(boardTab);
    expect(worker.setOptions).toHaveBeenCalledWith({ tabId: 1, enabled: true, path: 'sidepanel.html' });
    expect(worker.open).toHaveBeenCalledWith({ windowId: 4 });
    expect(worker.update).not.toHaveBeenCalled();

    worker.triggerPanelOpened(4);
    await vi.waitFor(() => expect(isBoardPanelWindow(4)).toBe(true));
    expect(worker.close).not.toHaveBeenCalled();

    // Navigating or updating state inside board.html while side panel is open must not close it.
    worker.triggerTabUpdated(1, { url: `${boardUrl}?view=bookmarks` }, { ...boardTab, url: `${boardUrl}?view=bookmarks` });
    await Promise.resolve();
    expect(worker.close).not.toHaveBeenCalled();

    // Once the user closes the side panel, activating board.html resumes auto-closing on switch-in.
    worker.triggerPanelClosed(4);
    expect(isBoardPanelWindow(4)).toBe(false);
    worker.triggerTabActivated(1, 4);
    await vi.waitFor(() => expect(worker.close).toHaveBeenCalledWith({ windowId: 4 }));
  });

  it('keeps the side panel open when Chrome natively opens it on board.html via onOpened', async () => {
    const boardTab = { id: 1, url: boardUrl, windowId: 4, active: true } as chrome.tabs.Tab;
    const worker = startBackgroundForBoardTests([boardTab]);

    worker.triggerPanelOpened(4);
    await vi.waitFor(() => expect(isBoardPanelWindow(4)).toBe(true));
    expect(worker.close).not.toHaveBeenCalled();
    expect(worker.update).not.toHaveBeenCalled();
  });

  it('still jumps back to the previous tab when explicit DOTMARK_RETURN_TO_SIDEPANEL is sent from board.html', async () => {
    const boardTab = { id: 1, url: boardUrl, windowId: 4, active: true } as chrome.tabs.Tab;
    const prevTab = { id: 10, url: 'https://example.com/', windowId: 4, active: false } as chrome.tabs.Tab;
    const worker = startBackgroundForBoardTests([boardTab, prevTab]);
    await rememberSidePanelTab(4, 10);
    setBoardPanelWindow(4, true);

    const response = await worker.sendMessage(
      { type: 'DOTMARK_RETURN_TO_SIDEPANEL', windowId: 4, boardTabId: 1 },
      boardUrl,
      boardTab,
    );

    expect(response).toEqual({ ok: true, data: { tabId: 10, windowId: 4 } });
    expect(worker.update).toHaveBeenCalledWith(10, { active: true });
    expect(isBoardPanelWindow(4)).toBe(false);
  });

  it('toggles the DotMark side panel open and closed synchronously via the toggle-side-panel command', async () => {
    const webTab = { id: 10, url: 'https://example.com/', windowId: 7, active: true } as chrome.tabs.Tab;
    const worker = startBackgroundForBoardTests([webTab]);

    // Closed -> shortcut opens synchronously in the user-gesture turn.
    worker.triggerCommand('toggle-side-panel', webTab);
    expect(worker.open).toHaveBeenCalledTimes(1);
    expect(worker.open).toHaveBeenCalledWith({ windowId: 7 });
    expect(worker.close).not.toHaveBeenCalled();

    // Flush open resolution (marks window open even before onOpened arrives), then toggle again -> closes BOTH tab-specific and window-level panels!
    await Promise.resolve();
    await Promise.resolve();
    worker.triggerCommand('toggle-side-panel', webTab);
    expect(worker.close).toHaveBeenCalledWith({ tabId: 10 });
    expect(worker.close).toHaveBeenCalledWith({ windowId: 7 });

    // Press shortcut a third time -> opens again!
    worker.triggerCommand('toggle-side-panel', webTab);
    expect(worker.open).toHaveBeenCalledTimes(2);
  });

  it('tracks open panels from DOTMARK_SIDE_PANEL_READY even when Chrome omits windowId in getContexts', async () => {
    const webTab = { id: 12, url: 'https://example.com/', windowId: 9, active: true } as chrome.tabs.Tab;
    const worker = startBackgroundForBoardTests([webTab]);

    const reply = await worker.sendMessage(
      { type: 'DOTMARK_SIDE_PANEL_READY', windowId: 9 },
      chrome.runtime.getURL('sidepanel.html'),
    );
    expect(reply).toEqual({ ok: true, data: { tracked: true } });

    worker.triggerCommand('toggle-side-panel', webTab);
    expect(worker.close).toHaveBeenCalledWith({ tabId: 12 });
    expect(worker.close).toHaveBeenCalledWith({ windowId: 9 });
  });
});
