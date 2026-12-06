import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  isBoardTab, markPanelHandoff, openBoardTab, registerNoteSplitTab, removeNoteSplitTab,
  resetPanelHandoffs, setRegularPanelWindow, syncBoardPanel, syncRestoredBoards,
} from '../src/background/board-tab';
import { panelHandoffTtlMs, pendingNoteStorageKey, type PendingNotePanel } from '../src/core/note-split';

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
    expect(mocks.close).toHaveBeenCalledWith({ windowId: 7 });
    expect(mocks.update).toHaveBeenCalledWith(42, { active: true });
    expect(mocks.focus).not.toHaveBeenCalled();
  });

  it('reuses an existing board tab in another window and closes both side panels', async () => {
    const existing = { id: 9, url: `${boardUrl}#section`, windowId: 12, active: false } as chrome.tabs.Tab;
    const mocks = stubChrome({ withClose: true, existing: [existing] });

    await openBoardTab({ tab: { windowId: 5 } as chrome.tabs.Tab });

    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.close).toHaveBeenCalledTimes(2);
    expect(mocks.close).toHaveBeenCalledWith({ windowId: 5 });
    expect(mocks.close).toHaveBeenCalledWith({ windowId: 12 });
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
});
