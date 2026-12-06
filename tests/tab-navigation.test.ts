import { afterEach, describe, expect, it, vi } from 'vitest';
import { openSavedTab } from '../src/core/lateron/tab-navigation';

const savedUrl = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
const tabList = (properties: Pick<chrome.tabs.Tab, 'id' | 'windowId'> & Partial<chrome.tabs.Tab>): chrome.tabs.Tab => ({
  active: false, autoDiscardable: true, discarded: false, frozen: false, highlighted: false, index: 0,
  groupId: -1, incognito: false, lastAccessed: 0, pinned: false, selected: false, ...properties,
});

function stubNavigation(tabs: chrome.tabs.Tab[], focused = { id: 1, incognito: false }) {
  const query = vi.fn(async () => [...tabs]);
  const update = vi.fn(async (id: number) => tabs.find((tab) => tab.id === id));
  const focus = vi.fn().mockResolvedValue(undefined);
  const create = vi.fn(async ({ url, windowId }: chrome.tabs.CreateProperties) => {
    const tab = tabList({ id: 10, windowId: windowId ?? 1, pendingUrl: url, active: true });
    tabs.push(tab);
    return tab;
  });
  vi.stubGlobal('chrome', {
    tabs: { query, update, create },
    windows: {
      update: focus,
      get: vi.fn(async (id: number) => ({ id, incognito: tabs.find((tab) => tab.windowId === id)?.incognito ?? false })),
      getLastFocused: vi.fn(async () => focused),
    },
  });
  return { query, update, create, focus };
}

afterEach(() => vi.unstubAllGlobals());

describe('openSavedTab', () => {
  it('reuses the same video across windows and different YouTube URL forms', async () => {
    const open = tabList({ id: 3, windowId: 8, url: 'https://youtu.be/dQw4w9WgXcQ?t=5' });
    const chrome = stubNavigation([open]);

    expect(await openSavedTab(savedUrl, 1)).toEqual(open);
    expect(chrome.update).toHaveBeenCalledWith(3, { active: true });
    expect(chrome.focus).toHaveBeenCalledWith(8, { focused: true });
    expect(chrome.create).not.toHaveBeenCalled();
  });

  it('prefers the originating window when it already has a copy', async () => {
    const first = tabList({ id: 3, windowId: 8, url: savedUrl, active: true });
    const preferred = tabList({ id: 4, windowId: 1, url: savedUrl });
    stubNavigation([first, preferred]);

    expect(await openSavedTab(savedUrl, 1)).toEqual(preferred);
  });

  it('does not reuse a tab with another pending navigation', async () => {
    const leaving = tabList({ id: 3, windowId: 8, url: savedUrl, pendingUrl: 'https://example.net/' });
    const chrome = stubNavigation([leaving]);

    expect((await openSavedTab(savedUrl, 1)).pendingUrl).toBe(savedUrl);
    expect(chrome.update).not.toHaveBeenCalled();
    expect(chrome.create).toHaveBeenCalledWith({ url: savedUrl, windowId: 1 });
  });

  it('skips a tab that begins navigating between discovery and activation', async () => {
    const open = tabList({ id: 3, windowId: 8, url: savedUrl, active: true });
    const chrome = stubNavigation([open]);
    chrome.update.mockResolvedValueOnce({ ...open, pendingUrl: 'https://example.net/' });

    expect((await openSavedTab(savedUrl)).pendingUrl).toBe(savedUrl);
    expect(chrome.focus).not.toHaveBeenCalled();
  });

  it('reuses the pending new tab for simultaneous open requests', async () => {
    const chrome = stubNavigation([]);

    const opened = await Promise.all([openSavedTab(savedUrl), openSavedTab('https://youtu.be/dQw4w9WgXcQ')]);
    expect(opened[0]).toEqual(opened[1]);
    expect(chrome.create).toHaveBeenCalledTimes(1);
  });

  it('does not reuse a tab from a different incognito scope', async () => {
    const privateTab = tabList({ id: 3, windowId: 8, url: savedUrl, incognito: true });
    const chrome = stubNavigation([privateTab]);

    expect((await openSavedTab(savedUrl)).id).toBe(10);
    expect(chrome.update).not.toHaveBeenCalled();
  });

  it('keeps an open started from an incognito window in its own browsing scope', async () => {
    const regularTab = tabList({ id: 3, windowId: 1, url: savedUrl });
    const chrome = stubNavigation([regularTab], { id: 8, incognito: true });

    expect((await openSavedTab(savedUrl)).windowId).toBe(8);
    expect(chrome.create).toHaveBeenCalledWith({ url: savedUrl, windowId: 8 });
    expect(chrome.update).not.toHaveBeenCalled();
  });
});
