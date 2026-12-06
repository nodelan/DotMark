import { afterEach, describe, expect, it, vi } from 'vitest';
import { isBoardTab, openBoardTab, syncBoardPanel, syncRestoredBoards } from '../src/background/board-tab';

const origin = 'chrome-extension://dotmark-test/';
const boardUrl = `${origin}board.html`;

function stubChrome(options: { withClose: boolean; existing?: chrome.tabs.Tab[]; sidePanelEnabled?: boolean }) {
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

  vi.stubGlobal('chrome', {
    runtime: {
      getURL: (path: string) => `${origin}${path}`,
      getContexts,
    },
    tabs: { query, create, update },
    windows: { update: focus },
    sidePanel: options.withClose
      ? { close, getOptions, setOptions }
      : { getOptions, setOptions },
  });

  return { close, getOptions, setOptions, query, create, update, focus, getContexts };
}

afterEach(() => {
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
});
