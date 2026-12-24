import 'fake-indexeddb/auto';
import { parseHTML } from 'linkedom';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { db } from '../src/core/db/database';
import * as library from '../src/core/db/library';
import { Collection } from '../src/ui/collection';
import { useItemNotePresence } from '../src/ui/library-hooks';
import { messages } from '../src/ui/messages';
import { PopupPinCard, savedDate } from '../src/ui/popup-parts';

function createEventRegistry<T extends (...args: never[]) => void>() {
  const listeners = new Set<T>();
  return {
    listeners,
    api: {
      addListener: vi.fn((listener: T) => { listeners.add(listener); }),
      removeListener: vi.fn((listener: T) => { listeners.delete(listener); }),
    },
  };
}

function setupSidePanelTestEnv(options: {
  activeTab: chrome.tabs.Tab;
  windowTabs?: chrome.tabs.Tab[];
  allSitesGranted?: boolean;
  manualRaf?: boolean;
}) {
  const { document, window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  window.HTMLElement.prototype.scrollIntoView = vi.fn();
  Object.defineProperty(window.HTMLElement.prototype, 'showModal', {
    value(this: HTMLElement) { this.setAttribute('open', ''); },
    configurable: true,
  });
  Object.defineProperty(window.HTMLElement.prototype, 'close', {
    value(this: HTMLElement) { this.removeAttribute('open'); },
    configurable: true,
  });

  const rafQueue = new Map<number, FrameRequestCallback>();
  let nextFrameId = 1;
  if (options.manualRaf) {
    vi.stubGlobal('requestAnimationFrame', vi.fn((callback: FrameRequestCallback) => {
      const id = nextFrameId++;
      rafQueue.set(id, callback);
      return id;
    }));
    vi.stubGlobal('cancelAnimationFrame', vi.fn((id: number) => {
      rafQueue.delete(id);
    }));
  } else {
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      callback(0);
      return nextFrameId++;
    });
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
  }

  vi.stubGlobal('window', window);
  vi.stubGlobal('document', document);
  vi.stubGlobal('Element', window.Element);
  vi.stubGlobal('HTMLElement', window.HTMLElement);
  vi.stubGlobal('WheelEvent', window.WheelEvent ?? class {});
  vi.stubGlobal('navigator', { language: 'zh-CN', platform: 'MacIntel' });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

  const onUpdated = createEventRegistry<(tabId: number, info: chrome.tabs.OnUpdatedInfo, tab?: chrome.tabs.Tab) => void>();
  const onActivated = createEventRegistry<(info: chrome.tabs.OnActivatedInfo) => void>();
  const onRemoved = createEventRegistry<(tabId: number) => void>();
  const onAttached = createEventRegistry<(tabId: number, info: chrome.tabs.OnAttachedInfo) => void>();
  const onDetached = createEventRegistry<(tabId: number) => void>();

  const query = vi.fn(async (queryInfo: chrome.tabs.QueryInfo) => {
    if (queryInfo.active) return [{ ...options.activeTab }];
    return (options.windowTabs ?? [options.activeTab]).map(tab => ({ ...tab }));
  });
  const sendMessage = vi.fn().mockResolvedValue({ ok: false, error: 'NO_WEB_PAGE' });

  const noopEvent = () => ({ addListener: vi.fn(), removeListener: vi.fn() });
  vi.stubGlobal('chrome', {
    runtime: {
      id: 'dotmark-test',
      getURL: (path = '') => `chrome-extension://dotmark-test/${path.replace(/^\//, '')}`,
      sendMessage,
      onMessage: noopEvent(),
    },
    tabs: {
      query,
      create: vi.fn().mockResolvedValue({}),
      onActivated: onActivated.api,
      onRemoved: onRemoved.api,
      onAttached: onAttached.api,
      onDetached: onDetached.api,
      onUpdated: onUpdated.api,
    },
    permissions: {
      contains: vi.fn().mockResolvedValue(options.allSitesGranted ?? true),
      request: vi.fn().mockResolvedValue(true),
      onAdded: noopEvent(),
      onRemoved: noopEvent(),
    },
    storage: {
      session: {
        get: vi.fn().mockResolvedValue({}),
        set: vi.fn().mockResolvedValue(undefined),
        remove: vi.fn().mockResolvedValue(undefined),
      },
      onChanged: noopEvent(),
    },
    bookmarks: {
      getTree: vi.fn().mockResolvedValue([]),
      get: vi.fn().mockResolvedValue([]),
      remove: vi.fn().mockResolvedValue(undefined),
      onCreated: noopEvent(),
      onRemoved: noopEvent(),
      onChanged: noopEvent(),
      onMoved: noopEvent(),
      onChildrenReordered: noopEvent(),
      onImportEnded: noopEvent(),
    },
  });

  return {
    document,
    window,
    query,
    sendMessage,
    onUpdated,
    onActivated,
    async flushRaf() {
      const callbacks = [...rafQueue.entries()];
      rafQueue.clear();
      await act(async () => {
        for (const [, cb] of callbacks) cb(16);
      });
    },
  };
}

function makeTab(overrides: Partial<chrome.tabs.Tab> = {}): chrome.tabs.Tab {
  return {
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
    url: 'https://example.com/active',
    title: 'Active Page',
    status: 'complete',
    lastAccessed: Date.now(),
    ...overrides,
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
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await Promise.all([
    db.items.clear(),
    db.notes.clear(),
    db.projects.clear(),
    db.settings.clear(),
    db.localSecrets.clear(),
  ]);
});

describe('sidepanel performance optimizations', () => {
  it('caches Intl.DateTimeFormat per locale in savedDate and produces identical output', () => {
    const OriginalDateTimeFormat = Intl.DateTimeFormat;
    const ctorSpy = vi.fn(function (this: unknown, ...args: ConstructorParameters<typeof Intl.DateTimeFormat>) {
      return new OriginalDateTimeFormat(...args);
    });
    vi.spyOn(Intl, 'DateTimeFormat').mockImplementation(
      ctorSpy as unknown as typeof Intl.DateTimeFormat,
    );

    const ts1 = Date.UTC(2026, 2, 15, 12, 0, 0);
    const ts2 = Date.UTC(2026, 10, 8, 12, 0, 0);

    const en1 = savedDate('en', ts1);
    const en2 = savedDate('en', ts2);
    const en1Again = savedDate('en', ts1);
    const zh1 = savedDate('zh-CN', ts1);
    const zh2 = savedDate('zh-CN', ts2);

    // One formatter constructed per distinct locale (or 0 if already cached earlier in process).
    expect(ctorSpy.mock.calls.length).toBeLessThanOrEqual(2);
    const enCalls = ctorSpy.mock.calls.filter(([locale]) => locale === 'en');
    const zhCalls = ctorSpy.mock.calls.filter(([locale]) => locale === 'zh-CN');
    expect(enCalls.length).toBeLessThanOrEqual(1);
    expect(zhCalls.length).toBeLessThanOrEqual(1);

    expect(en1).toEqual(en1Again);
    expect(en1.full).toBe(new OriginalDateTimeFormat('en', { dateStyle: 'long' }).format(new Date(ts1)));
    expect(en2.full).toBe(new OriginalDateTimeFormat('en', { dateStyle: 'long' }).format(new Date(ts2)));
    expect(zh1.full).toBe(new OriginalDateTimeFormat('zh-CN', { dateStyle: 'long' }).format(new Date(ts1)));
    expect(zh2.full).toBe(new OriginalDateTimeFormat('zh-CN', { dateStyle: 'long' }).format(new Date(ts2)));
  });

  it('does not re-filter or re-sort board items while typing in note mode', async () => {
    const base = { summary: 'Summary', siteName: 'Example', coverUrl: '', faviconUrl: '' };
    const saved = await library.savePage({ ...base, url: 'https://example.com/active', title: 'Active Page' });
    await library.savePage({ ...base, url: 'https://example.com/two', title: 'Second Page' });
    await library.savePage({ ...base, url: 'https://example.com/three', title: 'Third Page' });
    await library.setSavedPagesDashboard([saved.id], true);

    const sortSpy = vi.spyOn(library, 'sortSavedPages');
    const { document } = setupSidePanelTestEnv({ activeTab: makeTab() });
    const root = createRoot(document.getElementById('root')!);

    try {
      await act(async () => root.render(createElement(Collection)));
      await flushUi();
      expect(sortSpy).toHaveBeenCalled();

      // Switch to note mode and enter edit mode.
      const noteToggle = document.querySelector<HTMLButtonElement>('.popup-header-actions button[aria-pressed]')!;
      await act(async () => noteToggle.click());
      await flushUi();
      await act(async () => document.querySelector<HTMLButtonElement>('[data-note-mode="edit"]')!.click());
      expect(document.querySelector('textarea#note-handwritten-input')).not.toBeNull();

      sortSpy.mockClear();

      // Simulate typing multiple characters into the note editor.
      const textarea = document.querySelector<HTMLTextAreaElement>('textarea#note-handwritten-input')!;
      const valueSetter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set
        ?? Object.getOwnPropertyDescriptor(Object.getPrototypeOf(textarea), 'value')?.set;
      for (const text of ['H', 'He', 'Hel', 'Hell', 'Hello note']) {
        await act(async () => {
          if (valueSetter) valueSetter.call(textarea, text);
          else textarea.value = text;
          textarea.dispatchEvent(new window.Event('input', { bubbles: true }));
        });
      }

      expect(sortSpy).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('ignores non-active tab onUpdated events without re-querying tabs or re-rendering', async () => {
    const activeTab = makeTab({ id: 11, windowId: 1, url: 'https://example.com/active' });
    const bgTab = makeTab({ id: 22, windowId: 1, active: false, url: 'https://example.com/bg', title: 'Bg' });
    const otherWindowTab = makeTab({ id: 33, windowId: 9, active: true, url: 'https://example.com/other-win' });

    const env = setupSidePanelTestEnv({ activeTab, windowTabs: [activeTab, bgTab] });
    const root = createRoot(env.document.getElementById('root')!);

    try {
      await act(async () => root.render(createElement(Collection)));
      await flushUi();

      // Initial startup queries ONLY `{ active: true, currentWindow: true }`.
      expect(env.query).toHaveBeenCalledTimes(1);
      expect(env.query).toHaveBeenCalledWith({ active: true, currentWindow: true });

      env.query.mockClear();

      // Non-active tab updates (with and without 3rd tab argument) must be ignored.
      await act(async () => {
        for (const listener of env.onUpdated.listeners) {
          listener(bgTab.id!, { title: 'Updated Bg', status: 'complete' }, bgTab);
          listener(bgTab.id!, { url: 'https://example.com/bg-2' });
          listener(otherWindowTab.id!, { title: 'Other Window', status: 'complete' }, otherWindowTab);
          // Irrelevant active tab change (no url/title/favIconUrl/complete) must also be ignored.
          listener(activeTab.id!, { audible: true }, activeTab);
        }
      });
      await flushUi(2);
      expect(env.query).not.toHaveBeenCalled();

      // Actual active tab title change DOES refresh once.
      activeTab.title = 'Renamed Active Page';
      await act(async () => {
        for (const listener of env.onUpdated.listeners) {
          listener(activeTab.id!, { title: 'Renamed Active Page' }, activeTab);
        }
      });
      await flushUi(2);
      expect(env.query).toHaveBeenCalledTimes(1);
      expect(env.query).toHaveBeenCalledWith({ active: true, currentWindow: true });
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('progressively mounts lists larger than 40 cards via requestAnimationFrame and resets on category change', async () => {
    const base = { summary: '', siteName: 'Example', coverUrl: '', faviconUrl: '' };
    const savedIds: string[] = [];
    for (let i = 0; i < 65; i++) {
      const item = await library.savePage({
        ...base,
        url: `https://example.com/item-${i}`,
        title: `Item ${i}`,
      });
      savedIds.push(item.id);
    }
    await library.setSavedPagesDashboard(savedIds, true);

    const env = setupSidePanelTestEnv({
      activeTab: makeTab({ url: 'https://example.com/not-saved' }),
      manualRaf: true,
    });
    const root = createRoot(env.document.getElementById('root')!);

    try {
      await act(async () => root.render(createElement(Collection)));
      // Flush Stage 2 rAF so active items load.
      await env.flushRaf();
      await flushUi(3);

      // First batch mounts 40 cards immediately before the progressive batch rAF runs.
      expect(env.document.querySelectorAll('.pin-card')).toHaveLength(40);

      // Next rAF reveals the remaining 25 cards (total 65).
      await env.flushRaf();
      expect(env.document.querySelectorAll('.pin-card')).toHaveLength(65);

      // Switching category resets progressive mounting back to 40, then reveals 65 on next rAF.
      const allChip = [...env.document.querySelectorAll<HTMLButtonElement>('.popup-categories .popup-chip')]
        .find(chip => chip.textContent === '全部')!;
      await act(async () => allChip.click());
      expect(env.document.querySelectorAll('.pin-card')).toHaveLength(40);

      await env.flushRaf();
      expect(env.document.querySelectorAll('.pin-card')).toHaveLength(65);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('keeps useItemNotePresence reference stable across edits to an existing note body', async () => {
    const saved = await library.savePageWithNote(
      {
        url: 'https://example.com/note-owner',
        title: 'Note Owner',
        summary: '',
        siteName: 'Example',
        coverUrl: '',
        faviconUrl: '',
      },
      { handwrittenMd: 'Initial note', displayMode: 'text' },
    );

    const { document, window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
    vi.stubGlobal('window', window);
    vi.stubGlobal('document', document);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

    const snapshots: ReadonlySet<string>[] = [];
    function Probe() {
      const ids = useItemNotePresence();
      snapshots.push(ids);
      return createElement('div', null, String(ids.size));
    }

    const root = createRoot(document.getElementById('root')!);
    try {
      await act(async () => root.render(createElement(Probe)));
      await flushUi(3);

      const loadedSet = snapshots.at(-1)!;
      expect(loadedSet.has(saved.item.id)).toBe(true);
      const countBeforeEdit = snapshots.length;

      // Updating the body of an existing non-empty note keeps the same Set reference (no extra render).
      await act(async () => {
        await library.saveItemNote(saved.item.id, { handwrittenMd: 'Updated note content', displayMode: 'text' });
      });
      await flushUi(3);
      expect(snapshots.length).toBe(countBeforeEdit);
      expect(snapshots.at(-1)).toBe(loadedSet);

      // Clearing the note body flips presence and emits a new Set without the item.
      await act(async () => {
        await library.saveItemNote(saved.item.id, { handwrittenMd: '', displayMode: 'text' });
      });
      await flushUi(3);
      expect(snapshots.at(-1)!.has(saved.item.id)).toBe(false);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('supports PopupPinCard memoized callbacks with item arguments', async () => {
    const { document, window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
    vi.stubGlobal('window', window);
    vi.stubGlobal('document', document);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

    const item = await library.savePage({
      url: 'https://www.example.com/article',
      title: 'Memo Card',
      summary: 'Summary',
      siteName: 'Example',
      coverUrl: '',
      faviconUrl: '',
    });

    const onOpen = vi.fn();
    const onEdit = vi.fn();
    const onDelete = vi.fn();
    const root = createRoot(document.getElementById('root')!);

    try {
      await act(async () => root.render(createElement(PopupPinCard, {
        item,
        locale: 'en',
        messages: messages.en,
        hasNote: false,
        onOpen,
        onEdit,
        onDelete,
      })));

      expect(document.querySelector('.pin-source')?.getAttribute('title')).toBe('www.example.com');
      expect(document.querySelector('.pin-source')?.textContent).toContain('example');

      await act(async () => document.querySelector<HTMLButtonElement>('.pin-open')!.click());
      await act(async () => document.querySelector<HTMLButtonElement>('.pin-actions button:first-child')!.click());
      await act(async () => document.querySelector<HTMLButtonElement>('.pin-action-delete')!.click());

      expect(onOpen).toHaveBeenCalledWith(item);
      expect(onEdit).toHaveBeenCalledWith(item);
      expect(onDelete).toHaveBeenCalledWith(item);
    } finally {
      await act(async () => root.unmount());
    }
  });
});
