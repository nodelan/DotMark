import 'fake-indexeddb/auto';
import { parseHTML } from 'linkedom';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { db } from '../src/core/db/database';
import { archiveSavedPages, createProject, moveProjectOrder, savePage, savePageWithNote, setSavedPagesDashboard, trashSavedPage } from '../src/core/db/library';
import { noteSplitTabsStorageKey, pendingNoteStorageKey } from '../src/core/note-split';
import { Collection } from '../src/ui/collection';

type BookmarkNode = chrome.bookmarks.BookmarkTreeNode;

function eventStub() {
  return { addListener: vi.fn(), removeListener: vi.fn() };
}

function setupSidePanelEnv(options: {
  tabUrl: string;
  bookmarkTree: BookmarkNode[];
  bookmarksGranted?: boolean;
}) {
  const { document, window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  const scrollIntoView = vi.fn();
  window.HTMLElement.prototype.scrollIntoView = scrollIntoView;
  Object.defineProperty(window.HTMLElement.prototype, 'showModal', {
    value(this: HTMLElement) { this.setAttribute('open', ''); },
    configurable: true,
  });
  Object.defineProperty(window.HTMLElement.prototype, 'close', {
    value(this: HTMLElement) { this.removeAttribute('open'); },
    configurable: true,
  });
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    callback(0);
    return 1;
  });
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  vi.stubGlobal('window', window);
  vi.stubGlobal('document', document);
  vi.stubGlobal('Element', window.Element);
  vi.stubGlobal('HTMLElement', window.HTMLElement);
  vi.stubGlobal('WheelEvent', window.WheelEvent ?? class {});
  vi.stubGlobal('navigator', { language: 'zh-CN', platform: 'MacIntel' });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

  const tab: chrome.tabs.Tab = {
    id: 11,
    windowId: 1,
    index: 0,
    active: true,
    highlighted: true,
    pinned: false,
    incognito: false,
    selected: true,
    discarded: false,
    autoDiscardable: true,
    frozen: false,
    groupId: -1,
    url: options.tabUrl,
    title: 'Example Page',
    status: 'complete',
    lastAccessed: Date.now(),
  };

  const sendMessage = vi.fn<(message: { type: string }) => Promise<unknown>>()
    .mockResolvedValue({ ok: false, error: 'NO_WEB_PAGE' });
  vi.stubGlobal('chrome', {
    runtime: {
      id: 'dotmark-test',
      getURL: (path = '') => `chrome-extension://dotmark-test/${path.replace(/^\//, '')}`,
      sendMessage,
      onMessage: eventStub(),
    },
    tabs: {
      query: vi.fn(async () => [{ ...tab }]),
      create: vi.fn().mockResolvedValue({}),
      onActivated: eventStub(),
      onCreated: eventStub(),
      onRemoved: eventStub(),
      onAttached: eventStub(),
      onDetached: eventStub(),
      onUpdated: eventStub(),
    },
    permissions: {
      contains: vi.fn().mockImplementation(async (perm: chrome.permissions.Permissions) => {
        if (perm.permissions?.includes('bookmarks')) return options.bookmarksGranted ?? true;
        return true;
      }),
      request: vi.fn().mockResolvedValue(true),
      onAdded: eventStub(),
      onRemoved: eventStub(),
    },
    storage: {
      session: {
        get: vi.fn().mockResolvedValue({}),
        set: vi.fn().mockResolvedValue(undefined),
        remove: vi.fn().mockResolvedValue(undefined),
      },
      onChanged: eventStub(),
    },
    bookmarks: {
      getTree: vi.fn().mockResolvedValue(options.bookmarkTree),
      get: vi.fn().mockResolvedValue([]),
      remove: vi.fn().mockResolvedValue(undefined),
      onCreated: eventStub(),
      onRemoved: eventStub(),
      onChanged: eventStub(),
      onMoved: eventStub(),
      onChildrenReordered: eventStub(),
      onImportEnded: eventStub(),
    },
  });

  return {
    document, window, sendMessage, scrollIntoView,
    openTabUrl(url: string) {
      tab.url = url;
      window.dispatchEvent(new window.Event('focus'));
    },
  };
}

async function flushUi(rounds = 5) {
  for (let i = 0; i < rounds; i++) {
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 15));
    });
  }
}

afterEach(async () => {
  await Promise.all([db.items.clear(), db.notes.clear(), db.projects.clear(), db.settings.clear()]);
  vi.unstubAllGlobals();
});

describe('side panel quick classification bar', () => {
  it('defaults to Dashboard and highlights and scrolls the current card across matching categories', async () => {
    const project = await createProject('Reference');
    const anotherProject = await createProject('Other');
    const base = { summary: '', siteName: 'Example', coverUrl: '', faviconUrl: '' };
    const included = await savePage({ ...base, url: 'https://example.com/dashboard', title: 'Dashboard Page' }, project.id);
    const unsorted = await savePage({ ...base, url: 'https://example.com/inbox', title: 'Inbox Page' });
    await setSavedPagesDashboard([included.id], true);

    const { document, openTabUrl, scrollIntoView } = setupSidePanelEnv({
      tabUrl: 'https://example.com/not-saved', bookmarkTree: [],
    });
    const root = createRoot(document.getElementById('root')!);
    const chips = () => [...document.querySelectorAll<HTMLButtonElement>('.popup-categories .popup-chip')];
    const activeCategory = () => chips().find(chip => chip.getAttribute('aria-pressed') === 'true')?.textContent;
    const assertCurrent = (title: string) => {
      const current = document.querySelector('.pin-card[data-current="true"]');
      expect(current?.querySelector('.pin-open[aria-current="page"]')?.getAttribute('aria-label')).toBe(title);
    };

    try {
      await act(async () => root.render(createElement(Collection)));
      await flushUi();
      expect(chips().map(chip => chip.textContent)).toEqual(['Dashboard', '全部分类', '未整理', 'Reference', 'Other']);
      expect(chips()[0]?.querySelector('svg.dashboard-icon')).not.toBeNull();
      expect(activeCategory()).toBe('Dashboard');
      expect(document.querySelectorAll('.pin-card')).toHaveLength(1);
      expect(document.querySelector('.pin-card[data-current]')).toBeNull();

      await act(async () => { openTabUrl(unsorted.url); });
      await flushUi();
      expect(activeCategory()).toBe('未整理');
      assertCurrent('Inbox Page');
      scrollIntoView.mockClear();
      await act(async () => { openTabUrl(included.url); });
      await flushUi();
      expect(activeCategory()).toBe('Dashboard');
      assertCurrent('Dashboard Page');
      expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest', behavior: 'smooth' });

      for (const category of ['全部分类', 'Reference']) {
        await act(async () => chips().find(chip => chip.textContent === category)?.click());
        expect(activeCategory()).toBe(category);
        assertCurrent('Dashboard Page');
      }
      await act(async () => moveProjectOrder(anotherProject.id, project.id, 'before'));
      await flushUi();
      expect(chips().slice(-2).map(chip => chip.textContent)).toEqual(['Other', 'Reference']);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('activates clicked project chips in place without moving them to the front', async () => {
    const alpha = await createProject('Alpha');
    const beta = await createProject('Beta');
    const gamma = await createProject('Gamma');
    const delta = await createProject('Delta');
    await db.projects.bulkUpdate([
      { key: alpha.id, changes: { sortOrder: 10, updatedAt: 10 } },
      { key: beta.id, changes: { sortOrder: 20, updatedAt: 10 } },
      { key: gamma.id, changes: { sortOrder: 30, updatedAt: 10 } },
      { key: delta.id, changes: { sortOrder: 40, updatedAt: 10 } },
    ]);
    await savePage({
      url: 'https://example.com/article',
      title: 'Example Article',
      summary: 'Summary',
      siteName: 'Example',
      coverUrl: '',
      faviconUrl: '',
    }, alpha.id);

    const { document } = setupSidePanelEnv({
      tabUrl: 'https://example.com/article',
      bookmarkTree: [],
    });
    const root = createRoot(document.getElementById('root')!);

    try {
      await act(async () => {
        root.render(createElement(Collection));
      });
      await flushUi();

      const readQuickChips = () => [...document.querySelectorAll<HTMLButtonElement>('.quick-classification .popup-chip')]
        .map(button => ({ label: button.textContent, pressed: button.getAttribute('aria-pressed') }));

      expect(readQuickChips()).toEqual([
        { label: 'Alpha', pressed: 'true' },
        { label: 'Beta', pressed: 'false' },
        { label: 'Gamma', pressed: 'false' },
        { label: 'Delta', pressed: 'false' },
      ]);

      await act(async () => {
        document.querySelectorAll<HTMLButtonElement>('.quick-classification .popup-chip')[2]!.click();
      });
      await flushUi();

      expect(readQuickChips()).toEqual([
        { label: 'Alpha', pressed: 'false' },
        { label: 'Beta', pressed: 'false' },
        { label: 'Gamma', pressed: 'true' },
        { label: 'Delta', pressed: 'false' },
      ]);

      await act(async () => {
        document.querySelectorAll<HTMLButtonElement>('.quick-classification .popup-chip')[3]!.click();
      });
      await flushUi();

      expect(readQuickChips()).toEqual([
        { label: 'Alpha', pressed: 'false' },
        { label: 'Beta', pressed: 'false' },
        { label: 'Gamma', pressed: 'false' },
        { label: 'Delta', pressed: 'true' },
      ]);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('replaces the classify button and project chips with the current bookmark folder in bookmarks view', async () => {
    const project = await createProject('研发');
    await savePage({
      url: 'https://example.com/tool',
      title: 'AI Tool',
      summary: '',
      siteName: 'Example',
      coverUrl: '',
      faviconUrl: '',
    }, project.id);

    const bookmarkTree: BookmarkNode[] = [{
      id: '0',
      title: '',
      syncing: false,
      children: [{
        id: '1',
        title: '书签栏',
        folderType: 'bookmarks-bar',
        syncing: false,
        children: [{
          id: '10',
          parentId: '1',
          title: 'AI 工具',
          syncing: false,
          children: [{
            id: '100',
            parentId: '10',
            index: 0,
            title: 'AI Tool',
            url: 'https://example.com/tool',
            syncing: false,
          }],
        }],
      }],
    }];

    const { document, window } = setupSidePanelEnv({
      tabUrl: 'https://example.com/tool',
      bookmarkTree,
    });
    const root = createRoot(document.getElementById('root')!);

    try {
      await act(async () => {
        root.render(createElement(Collection));
      });
      await flushUi();

      expect(document.querySelector('.quick-classification .popup-classify')).not.toBeNull();
      expect(document.querySelectorAll('.quick-classification .popup-chip').length).toBe(1);

      const viewButtons = document.querySelectorAll<HTMLButtonElement>('.popup-view-switch button');
      await act(async () => {
        viewButtons[1]!.click();
      });
      await flushUi();

      expect(document.querySelector('.quick-classification .popup-classify')).toBeNull();
      expect(document.querySelectorAll('.quick-classification .popup-chip').length).toBe(0);
      expect([...document.querySelectorAll('.quick-bookmark-folder')].map(node => node.textContent))
        .toEqual(['folder书签栏 / AI 工具']);
      const button = document.querySelector<HTMLButtonElement>('.quick-save-add')!;
      expect(button.dataset.saved).toBe('true');
      await act(async () => {
        button.dispatchEvent(Object.assign(new window.Event('keydown', { bubbles: true, cancelable: true }), {
          key: 's', metaKey: true,
        }));
      });
      expect(chrome.bookmarks.remove).not.toHaveBeenCalled();
      expect(button.dataset.saved).toBe('true');

      // Switching back to project boards restores the classify button and project chips.
      await act(async () => {
        viewButtons[0]!.click();
      });
      await flushUi();

      expect(document.querySelector('.quick-classification .popup-classify')).not.toBeNull();
      expect(document.querySelectorAll('.quick-classification .popup-chip').length).toBe(1);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('saves with the shortcut and keeps the page saved on a second press', async () => {
    const page = {
      url: 'https://example.com/quick-save',
      title: 'Quick save',
      summary: '',
      siteName: '',
      coverUrl: '',
      faviconUrl: '',
    };
    const { document, window, sendMessage } = setupSidePanelEnv({ tabUrl: page.url, bookmarkTree: [] });
    sendMessage.mockImplementation(async message => {
      if (message.type !== 'DOTMARK_SAVE_CURRENT') return { ok: false, error: 'NO_WEB_PAGE' };
      await savePage(page);
      return { ok: true, data: { count: 1, coverUrl: '', coverPending: false } };
    });
    const root = createRoot(document.getElementById('root')!);

    try {
      await act(async () => root.render(createElement(Collection)));
      await flushUi();
      const button = document.querySelector<HTMLButtonElement>('.quick-save-add')!;
      const search = document.querySelector<HTMLInputElement>('.popup-search input')!;
      const focus = vi.spyOn(search, 'focus');
      await act(async () => {
        document.body.dispatchEvent(Object.assign(new window.Event('keydown', { bubbles: true, cancelable: true }), {
          key: 'k', ctrlKey: true,
        }));
      });
      expect(focus).toHaveBeenCalledTimes(1);

      const pressShortcut = () => act(async () => {
        document.body.dispatchEvent(Object.assign(new window.Event('keydown', { bubbles: true, cancelable: true }), {
          key: 's', ctrlKey: true,
        }));
      });

      await pressShortcut();
      await flushUi();
      expect(button.dataset.saved).toBe('true');
      const saved = (await db.items.toArray())[0]!;
      expect(saved.url).toBe(page.url);

      await pressShortcut();
      await flushUi();
      expect(button.dataset.saved).toBe('true');
      expect((await db.items.get(saved.id))?.deletedAt).toBeNull();
      expect(sendMessage.mock.calls.filter(([message]) => message.type === 'DOTMARK_SAVE_CURRENT')).toHaveLength(1);

      await act(async () => button.click());
      await flushUi();
      expect((await db.items.get(saved.id))?.deletedAt).toEqual(expect.any(Number));
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('shows a non-bookmarked status instead of project chips when current page is not in bookmarks', async () => {
    await createProject('工作');
    const bookmarkTree: BookmarkNode[] = [{
      id: '0',
      title: '',
      syncing: false,
      children: [{
        id: '1',
        title: '书签栏',
        folderType: 'bookmarks-bar',
        syncing: false,
        children: [{
          id: '101',
          parentId: '1',
          index: 0,
          title: 'Other Page',
          url: 'https://other.example/',
          syncing: false,
        }],
      }],
    }];

    const { document } = setupSidePanelEnv({
      tabUrl: 'https://unbookmarked.example/',
      bookmarkTree,
    });
    const root = createRoot(document.getElementById('root')!);

    try {
      await act(async () => {
        root.render(createElement(Collection));
      });
      await flushUi();

      const viewButtons = document.querySelectorAll<HTMLButtonElement>('.popup-view-switch button');
      await act(async () => {
        viewButtons[1]!.click();
      });
      await flushUi();

      expect(document.querySelector('.quick-classification .popup-classify')).toBeNull();
      expect(document.querySelector('.quick-bookmark-folder')).toBeNull();
      expect(document.querySelector('.quick-bookmark-status')?.textContent).toContain('当前网页尚未加入浏览器书签');
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('auto-switches the lower category rail to match the current saved page board, follows re-classification, and respects manual selection', async () => {
    const alpha = await createProject('Alpha');
    const beta = await createProject('Beta');
    await savePage({
      url: 'https://example.com/beta-doc',
      title: 'Beta Doc',
      summary: '',
      siteName: 'Example',
      coverUrl: '',
      faviconUrl: '',
    }, beta.id);
    await savePage({
      url: 'https://example.com/alpha-doc',
      title: 'Alpha Doc',
      summary: '',
      siteName: 'Example',
      coverUrl: '',
      faviconUrl: '',
    }, alpha.id);

    const { document } = setupSidePanelEnv({
      tabUrl: 'https://example.com/beta-doc',
      bookmarkTree: [],
    });
    const root = createRoot(document.getElementById('root')!);

    try {
      await act(async () => {
        root.render(createElement(Collection));
      });
      await flushUi();

      const activeCategory = () => document.querySelector<HTMLButtonElement>('.popup-categories .popup-chip[aria-pressed="true"]')?.textContent;
      const visibleTitles = () => [...document.querySelectorAll('.pin-card .pin-title')].map(node => node.textContent);

      // Automatically switched to Beta because the open tab is saved in Beta.
      expect(activeCategory()).toBe('Beta');
      expect(visibleTitles()).toEqual(['Beta Doc']);

      // Manually switching the lower category chip to Alpha stays on Alpha for the same tab.
      const alphaCategoryBtn = [...document.querySelectorAll<HTMLButtonElement>('.popup-categories .popup-chip')]
        .find(button => button.textContent === 'Alpha')!;
      await act(async () => alphaCategoryBtn.click());
      await flushUi();
      expect(activeCategory()).toBe('Alpha');
      expect(visibleTitles()).toEqual(['Alpha Doc']);

      // Re-classifying the current page to Alpha via the quick bar keeps the lower rail aligned.
      const quickBetaBtn = [...document.querySelectorAll<HTMLButtonElement>('.quick-classification .popup-chip')]
        .find(button => button.textContent === 'Alpha')!;
      await act(async () => quickBetaBtn.click());
      await flushUi();
      expect(activeCategory()).toBe('Alpha');
      expect(visibleTitles()).toContain('Beta Doc');
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('auto-switches the lower category rail to Unsorted when the current page is saved without a board', async () => {
    const alpha = await createProject('Alpha');
    await savePage({
      url: 'https://example.com/unsorted-page',
      title: 'Unsorted Page',
      summary: '',
      siteName: 'Example',
      coverUrl: '',
      faviconUrl: '',
    }, null);
    await savePage({
      url: 'https://example.com/alpha-page',
      title: 'Alpha Page',
      summary: '',
      siteName: 'Example',
      coverUrl: '',
      faviconUrl: '',
    }, alpha.id);

    const { document } = setupSidePanelEnv({
      tabUrl: 'https://example.com/unsorted-page',
      bookmarkTree: [],
    });
    const root = createRoot(document.getElementById('root')!);

    try {
      await act(async () => {
        root.render(createElement(Collection));
      });
      await flushUi();

      const activeCategory = document.querySelector<HTMLButtonElement>('.popup-categories .popup-chip[aria-pressed="true"]')?.textContent;
      expect(activeCategory).toBe('未整理');
      expect([...document.querySelectorAll('.pin-card .pin-title')].map(node => node.textContent)).toEqual(['Unsorted Page']);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('hides the header update button when up to date, shows it when a local update exists, and hot-reloads on click', async () => {
    const { document } = setupSidePanelEnv({
      tabUrl: 'https://example.com/update-check',
      bookmarkTree: [],
    });
    const reload = vi.fn();
    let diskVersion = '0.1.38';
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('manifest.json')) {
        return new Response(JSON.stringify({ version: diskVersion }), { status: 200 });
      }
      if (url.endsWith('build-meta.json')) {
        return new Response(JSON.stringify({ version: diskVersion, buildId: 'build-same' }), { status: 200 });
      }
      return new Response(null, { status: 404 });
    }));
    Object.assign(chrome, {
      management: { getSelf: vi.fn().mockResolvedValue({ installType: 'development' }) },
      runtime: {
        ...chrome.runtime,
        getManifest: () => ({ version: '0.1.38' }),
        getURL: (path: string) => `chrome-extension://dotmark-test/${path}`,
        reload,
      },
    });

    const root = createRoot(document.getElementById('root')!);
    try {
      await act(async () => { root.render(createElement(Collection)); });
      await flushUi();
      expect(document.querySelector('[data-testid="sidepanel-update-button"]')).toBeNull();

      // Simulate a new local version appearing on disk and reopening the side panel.
      diskVersion = '0.1.39';
      await act(async () => root.unmount());
      const nextRoot = createRoot(document.getElementById('root')!);
      try {
        await act(async () => { nextRoot.render(createElement(Collection)); });
        await vi.waitFor(async () => {
          await act(async () => {});
          expect(document.querySelector('[data-testid="sidepanel-update-button"]')).not.toBeNull();
        });
        const updateBtn = document.querySelector<HTMLButtonElement>('[data-testid="sidepanel-update-button"]')!;
        expect(updateBtn.previousElementSibling?.tagName).toBe('H1');
        expect(updateBtn.textContent).toContain('更新');
        expect(updateBtn.querySelector('.popup-update-dot')?.classList.contains('reading-glow-dot')).toBe(true);
        await act(async () => updateBtn.click());
        await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
      } finally {
        await act(async () => nextRoot.unmount());
      }
    } finally {
      try { await act(async () => root.unmount()); } catch { /* already unmounted */ }
    }
  });

  it('enters PureNotePanel in reading mode even when the target webpage tab is already active before noteSplitTabs resolves', async () => {
    const saved = await savePageWithNote({
      url: 'https://example.com/already-open',
      title: 'Already Open Page',
      summary: '',
      siteName: 'example.com',
      coverUrl: '',
      faviconUrl: '',
    }, { handwrittenMd: 'Split note body', displayMode: 'text' });

    const { document } = setupSidePanelEnv({
      tabUrl: 'https://example.com/already-open',
      bookmarkTree: [],
    });

    let resolveInitialNoteTabs: ((value: Record<string, unknown>) => void) | undefined;
    const storageListeners = new Set<(changes: Record<string, { newValue?: unknown }>, area: string) => void>();
    const pendingPayload = {
      itemId: saved.item.id,
      url: saved.item.url,
      canonicalKey: saved.item.canonicalKey,
      windowId: 1,
      at: Date.now(),
    };
    Object.assign(chrome, {
      storage: {
        session: {
          get: vi.fn((key: string) => {
            if (key === noteSplitTabsStorageKey) {
              return new Promise(resolve => { resolveInitialNoteTabs = resolve; });
            }
            if (key === pendingNoteStorageKey) {
              return Promise.resolve({ [pendingNoteStorageKey]: pendingPayload });
            }
            return Promise.resolve({});
          }),
          set: vi.fn().mockResolvedValue(undefined),
          remove: vi.fn().mockResolvedValue(undefined),
        },
        onChanged: {
          addListener: vi.fn((listener: (changes: Record<string, { newValue?: unknown }>, area: string) => void) => {
            storageListeners.add(listener);
          }),
          removeListener: vi.fn((listener: (changes: Record<string, { newValue?: unknown }>, area: string) => void) => {
            storageListeners.delete(listener);
          }),
        },
      },
    });

    const root = createRoot(document.getElementById('root')!);
    try {
      await act(async () => { root.render(createElement(Collection)); });
      await vi.waitFor(() => expect(document.querySelector('.pure-note-panel')).not.toBeNull());
      const read = document.querySelector<HTMLButtonElement>('.pure-note-panel .popup-note-segments [data-note-mode="read"]')!;
      const edit = document.querySelector<HTMLButtonElement>('.pure-note-panel .popup-note-segments [data-note-mode="edit"]')!;
      expect(document.querySelector('.pure-note-input')).toBeNull();
      expect(read.getAttribute('aria-pressed')).toBe('true');
      expect(edit.getAttribute('aria-pressed')).toBe('false');

      await act(async () => edit.click());
      expect(edit.getAttribute('aria-pressed')).toBe('true');
      expect(document.querySelector('.pure-note-input')).not.toBeNull();

      await act(async () => read.click());
      expect(read.getAttribute('aria-pressed')).toBe('true');
      expect(document.querySelector('.pure-note-input')).toBeNull();
      expect(document.querySelector('.pure-note-panel .popup-note-preview')).not.toBeNull();

      // Live binding arrives before stale initial readNoteSplitTabs() resolves with empty object.
      await act(async () => {
        for (const listener of storageListeners) {
          listener({
            [noteSplitTabsStorageKey]: {
              newValue: {
                '11': {
                  tabId: 11,
                  windowId: 1,
                  itemId: saved.item.id,
                  url: saved.item.url,
                  canonicalKey: saved.item.canonicalKey,
                  boundAt: Date.now(),
                },
              },
            },
          }, 'session');
        }
      });
      await act(async () => {
        resolveInitialNoteTabs?.({ [noteSplitTabsStorageKey]: {} });
      });
      await flushUi();
      expect(document.querySelector('.pure-note-panel')).not.toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('prompts to restore when quick-saving a page in Trash (to Unsorted) or Archive (to original folder)', async () => {
    const project = await createProject('工作资料');
    const trashedItem = await savePage({
      url: 'https://trashed-side.example/article',
      title: 'Trashed Side Page',
      summary: '',
      siteName: 'trashed-side.example',
      coverUrl: '',
      faviconUrl: '',
    }, project.id);
    await trashSavedPage(trashedItem.id);

    const archivedItem = await savePage({
      url: 'https://archived-side.example/article',
      title: 'Archived Side Page',
      summary: '',
      siteName: 'archived-side.example',
      coverUrl: '',
      faviconUrl: '',
    }, project.id);
    await archiveSavedPages([archivedItem.id], true);

    // 1. Trashed page in side panel -> prompts and restores to Unsorted.
    const envTrash = setupSidePanelEnv({ tabUrl: trashedItem.url, bookmarkTree: [] });
    const rootTrash = createRoot(envTrash.document.getElementById('root')!);
    try {
      await act(async () => { rootTrash.render(createElement(Collection)); });
      await flushUi();
      const addButton = envTrash.document.querySelector<HTMLButtonElement>('.quick-save-add')!;
      expect(addButton.dataset.saved).toBe('false');
      await act(async () => { addButton.click(); });
      const modal = envTrash.document.getElementById('restore-pin-modal')!;
      expect(modal).not.toBeNull();
      expect(modal.querySelector('h2')?.textContent).toBe('从近期删除中恢复？');
      expect(modal.querySelector('.popup-delete-description')?.textContent).toBe('该网页已收藏，目前位于「近期删除」中。是否立即恢复？');
      expect(envTrash.sendMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'DOTMARK_SAVE_CURRENT' }));
      await act(async () => {
        modal.querySelector<HTMLButtonElement>('.popup-panel-primary')!.click();
      });
      await flushUi();
      expect(await db.items.get(trashedItem.id)).toMatchObject({ deletedAt: null, archivedAt: null, projectId: null });
      expect(envTrash.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
        type: 'DOTMARK_SAVE_CURRENT',
        url: trashedItem.url,
        projectId: null,
        refreshExisting: true,
      }));
      expect(envTrash.document.querySelector<HTMLButtonElement>('.quick-save-add')?.dataset.saved).toBe('true');
    } finally {
      await act(async () => rootTrash.unmount());
    }

    // 2. Archived page in side panel -> prompts and restores to original project folder.
    vi.unstubAllGlobals();
    const envArchive = setupSidePanelEnv({ tabUrl: archivedItem.url, bookmarkTree: [] });
    const rootArchive = createRoot(envArchive.document.getElementById('root')!);
    try {
      await act(async () => { rootArchive.render(createElement(Collection)); });
      await flushUi();
      const addButton = envArchive.document.querySelector<HTMLButtonElement>('.quick-save-add')!;
      expect(addButton.dataset.saved).toBe('false');
      await act(async () => { addButton.click(); });
      const modal = envArchive.document.getElementById('restore-pin-modal')!;
      expect(modal).not.toBeNull();
      expect(modal.querySelector('h2')?.textContent).toBe('从归档中恢复？');
      expect(modal.querySelector('.popup-delete-description')?.textContent).toBe('该网页已收藏，目前位于「归档」中。是否立即恢复？');
      expect(envArchive.sendMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'DOTMARK_SAVE_CURRENT' }));
      await act(async () => {
        modal.querySelector<HTMLButtonElement>('.popup-panel-primary')!.click();
      });
      await flushUi();
      expect(await db.items.get(archivedItem.id)).toMatchObject({ deletedAt: null, archivedAt: null, projectId: project.id });
      expect(envArchive.document.querySelector<HTMLButtonElement>('.quick-save-add')?.dataset.saved).toBe('true');
    } finally {
      await act(async () => rootArchive.unmount());
    }
  });

  it('places clickable note badges at the top-right of board cards, shows the note strip only below the active page card, and restores the header note button in note mode', async () => {
    const project = await createProject('Research');
    const notedPage = await savePageWithNote({
      url: 'https://github.com/dotmark/noted',
      title: 'Noted Article',
      summary: 'Article summary',
      siteName: 'github.com',
      coverUrl: '',
      faviconUrl: '',
    }, { handwrittenMd: '## Key takeaway\nRemember this insight.', displayMode: 'text' }, project.id);
    const otherNotedPage = await savePageWithNote({
      url: 'https://example.com/other-noted',
      title: 'Other Noted Article',
      summary: 'Another note',
      siteName: 'example.com',
      coverUrl: '',
      faviconUrl: '',
    }, { handwrittenMd: 'Other note body', displayMode: 'text' }, project.id);
    const plainPage = await savePage({
      url: 'https://plain.example/article',
      title: 'Plain Article',
      summary: 'No note here',
      siteName: 'plain.example',
      coverUrl: '',
      faviconUrl: '',
    }, project.id);

    const { document, openTabUrl, sendMessage } = setupSidePanelEnv({
      tabUrl: plainPage.url,
      bookmarkTree: [],
    });
    sendMessage.mockImplementation(async message => {
      if (message.type === 'DOTMARK_OPEN_ITEM') return { ok: true, data: {} };
      return { ok: false, error: 'NO_WEB_PAGE' };
    });
    const root = createRoot(document.getElementById('root')!);

    try {
      await act(async () => { root.render(createElement(Collection)); });
      await flushUi();

      // Switch category to "all" so all three saved pages render in the project boards list.
      const allChip = [...document.querySelectorAll<HTMLButtonElement>('.popup-categories .popup-chip')]
        .find(button => button.textContent === '全部分类')!;
      await act(async () => { allChip.click(); });
      await flushUi();

      // Top quick-save card never renders a note button or note strip.
      expect(document.querySelector('.quick-save [data-testid="quick-save-note-button"]')).toBeNull();
      expect(document.querySelector('.quick-save [data-testid="quick-note-card"]')).toBeNull();

      // Active page has NO note: header note button stays visible; no note strip under any card;
      // cards WITH notes show clickable top-right .pin-note-button (and nothing after domain in .pin-source).
      expect(document.querySelector('.popup-header-actions button[aria-pressed]')).not.toBeNull();
      expect(document.querySelector('.pin-source .pin-note')).toBeNull();
      expect(document.querySelectorAll('[data-testid="current-pin-note-card"]')).toHaveLength(0);
      expect(document.querySelectorAll('.pin-card .pin-note-button')).toHaveLength(2);

      // Switch to a page WITH a note: header note button moves off the header,
      // the current card gets a top-right clickable button AND a note strip directly below it,
      // while the other noted card gets ONLY the top-right button (no bottom strip).
      await act(async () => { openTabUrl(notedPage.item.url); });
      await flushUi();
      expect(document.querySelector('.popup-header-actions button[aria-pressed]')).toBeNull();
      const currentCard = document.querySelector<HTMLElement>('.pin-card[data-current="true"]')!;
      const currentNoteButton = currentCard.querySelector<HTMLButtonElement>('[data-testid="current-pin-note-button"]')!;
      const currentNoteStrip = document.querySelector<HTMLButtonElement>('[data-testid="current-pin-note-card"]')!;
      expect(currentNoteButton).not.toBeNull();
      expect(currentNoteStrip).not.toBeNull();
      expect(currentCard.closest('.pin-card-group')?.contains(currentNoteStrip)).toBe(true);
      expect(currentNoteStrip.textContent).toContain('Key takeaway');
      expect(document.querySelectorAll('[data-testid="current-pin-note-card"]')).toHaveLength(1);
      expect(document.querySelectorAll('.pin-card .pin-note-button')).toHaveLength(2);

      // Clicking the note strip below the current card enters note mode; header note icon stays hidden and bottom-left Back exits note mode.
      await act(async () => { currentNoteStrip.click(); });
      await flushUi();
      expect(document.getElementById('popup-note-view')).not.toBeNull();
      expect(document.querySelector('.popup-header-actions button[aria-pressed]')).toBeNull();
      const noteBackButton = document.querySelector<HTMLButtonElement>('[data-testid="popup-note-back-btn"]')!;
      expect(noteBackButton).not.toBeNull();

      // Clicking the bottom-left Back button exits note mode back to the board list.
      await act(async () => { noteBackButton.click(); });
      await flushUi();
      expect(document.getElementById('popup-note-view')).toBeNull();
      expect(document.querySelector('.popup-header-actions button[aria-pressed]')).toBeNull();
      expect(document.querySelector('[data-testid="current-pin-note-card"]')).not.toBeNull();

      // Clicking the current card's top-right note icon enters note mode without restoring the header button.
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-testid="current-pin-note-button"]')!.click();
      });
      await flushUi();
      expect(document.getElementById('popup-note-view')).not.toBeNull();
      expect(document.querySelector('.popup-header-actions button[aria-pressed]')).toBeNull();

      // Return to list via bottom-left Back button and click another (non-current) noted card's top-right note button.
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-testid="popup-note-back-btn"]')!.click();
      });
      await flushUi();
      const otherNoteButton = document.querySelector<HTMLButtonElement>('[data-testid="pin-note-button"]')!;
      await act(async () => { otherNoteButton.click(); });
      await flushUi();
      expect(sendMessage).toHaveBeenCalledWith({ type: 'DOTMARK_OPEN_ITEM', itemId: otherNotedPage.item.id });
      expect(document.getElementById('popup-note-view')).not.toBeNull();
      expect(document.querySelector('.popup-header-actions button[aria-pressed]')).toBeNull();

      // Exit note mode via Back button and switch back to the plain page without a note: header note button is back, strip is gone.
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-testid="popup-note-back-btn"]')!.click();
      });
      await act(async () => { openTabUrl(plainPage.url); });
      await flushUi();
      expect(document.querySelector('.popup-header-actions button[aria-pressed]')).not.toBeNull();
      expect(document.querySelector('[data-testid="current-pin-note-card"]')).toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('renders the four-corner fullscreen icon and vertically centers the current saved card on open and reopen', async () => {
    const project = await createProject('LongList');
    const savedUrls: string[] = [];
    for (let i = 0; i < 45; i += 1) {
      const url = `https://center.example/article-${i}`;
      savedUrls.push(url);
      await savePage({
        url,
        title: `Article ${i}`,
        summary: `Summary ${i}`,
        siteName: 'center.example',
        coverUrl: '',
        faviconUrl: '',
      }, project.id);
    }
    // Index 0 was saved earliest so in default sort it appears past the initial 40-item progressive batch.
    const targetUrl = savedUrls[0]!;
    const { document, window } = setupSidePanelEnv({ tabUrl: targetUrl, bookmarkTree: [] });
    const scrollCalls: Array<{ current: string | undefined; options: unknown }> = [];
    window.HTMLElement.prototype.scrollIntoView = function scrollIntoView(this: HTMLElement, options?: unknown) {
      scrollCalls.push({ current: this.dataset?.current, options });
    };
    let visibilityState: DocumentVisibilityState = 'visible';
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => visibilityState,
    });

    const root = createRoot(document.getElementById('root')!);
    try {
      await act(async () => { root.render(createElement(Collection)); });
      await flushUi();

      // Scheme B header renders the four-corner viewfinder FullscreenIcon SVG on the Board button.
      const fullscreenSvg = document.querySelector<SVGSVGElement>('.popup-header-actions svg.popup-fullscreen-icon');
      expect(fullscreenSvg).not.toBeNull();
      expect(fullscreenSvg?.querySelectorAll('path')).toHaveLength(4);

      // The current card (even past the initial 40-card batch) is mounted and centered vertically.
      const currentCard = document.querySelector<HTMLElement>('.pin-card[data-current="true"]');
      expect(currentCard).not.toBeNull();
      const centerCallsBeforeReopen = scrollCalls.filter(call => call.current === 'true');
      expect(centerCallsBeforeReopen.length).toBeGreaterThanOrEqual(1);
      expect(centerCallsBeforeReopen.at(-1)?.options).toEqual({ block: 'center', inline: 'nearest' });

      // Simulating sidepanel hide -> reopen (visibilitychange -> 'visible') re-centers the current card.
      const countBeforeReopen = centerCallsBeforeReopen.length;
      await act(async () => {
        visibilityState = 'hidden';
        document.dispatchEvent(new window.Event('visibilitychange'));
      });
      await act(async () => {
        visibilityState = 'visible';
        document.dispatchEvent(new window.Event('visibilitychange'));
      });
      await flushUi();

      const centerCallsAfterReopen = scrollCalls.filter(call => call.current === 'true');
      expect(centerCallsAfterReopen.length).toBeGreaterThan(countBeforeReopen);
      expect(centerCallsAfterReopen.at(-1)?.options).toEqual({ block: 'center', inline: 'nearest' });
    } finally {
      await act(async () => root.unmount());
    }
  });
});
