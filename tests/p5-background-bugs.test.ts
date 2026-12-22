import 'fake-indexeddb/auto';
import { parseHTML } from 'linkedom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  hydrateOpenPanels, isPanelOpenInWindow, markPanelOpen, rememberSidePanelTab, resetPanelHandoffs,
} from '../src/background/board-tab';
import { invalidateCapturePreview } from '../src/background/collector';
import { searchLibrary } from '../src/background/omnibox';
import { mountSaveToast, resetSaveToastBadge, toastDurationMs } from '../src/background/save-toast';
import { saveWindow } from '../src/background/window-capture';
import { db } from '../src/core/db/database';
import { getItemNote, savePage } from '../src/core/db/library';
import type { Project } from '../src/core/db/types';
import background from '../src/entrypoints/background';
import readingTracker from '../src/entrypoints/reading-position';

const extensionId = 'dotmark-test';
const extensionOrigin = `chrome-extension://${extensionId}/`;
const boardUrl = `${extensionOrigin}board.html`;

type MessageListener = Parameters<typeof chrome.runtime.onMessage.addListener>[0];
type TrackerScope = typeof globalThis & { dotMarkReadingTracker?: { dispose(): void } };
type ToastScope = typeof globalThis & { __dotMarkSaveToastDismiss?: () => void };

function setupBackgroundHarness(initialTabs: chrome.tabs.Tab[], options?: {
  openReject?: Error;
  executeScript?: ReturnType<typeof vi.fn>;
  tabsSendMessage?: ReturnType<typeof vi.fn>;
}) {
  const tabsById = new Map<number, chrome.tabs.Tab>(initialTabs.map(tab => [tab.id!, tab]));
  const noopEvent = { addListener: vi.fn() };
  let onCommand: ((command: string, tab?: chrome.tabs.Tab) => void) | undefined;
  let onMessage: MessageListener | undefined;

  const open = options?.openReject
    ? vi.fn().mockRejectedValueOnce(options.openReject).mockResolvedValue(undefined)
    : vi.fn().mockResolvedValue(undefined);
  const close = vi.fn().mockResolvedValue(undefined);
  const getOptions = vi.fn().mockResolvedValue({ enabled: true });
  const setOptions = vi.fn().mockResolvedValue(undefined);
  const query = vi.fn().mockImplementation(async (filter?: chrome.tabs.QueryInfo) =>
    [...tabsById.values()].filter(tab => {
      if (filter?.windowId !== undefined && tab.windowId !== filter.windowId) return false;
      if (filter?.active !== undefined && tab.active !== filter.active) return false;
      return true;
    }));
  const get = vi.fn().mockImplementation(async (tabId: number) => {
    const found = tabsById.get(tabId);
    if (!found) throw new Error('missing');
    return found;
  });
  const update = vi.fn().mockResolvedValue(undefined);
  const create = vi.fn().mockImplementation(async ({ url, windowId }: chrome.tabs.CreateProperties) => ({
    id: 99, url, windowId: windowId ?? 1, active: false,
  }));
  const executeScript = options?.executeScript ?? vi.fn().mockResolvedValue([{ frameId: 0, documentId: 'doc-1' }]);
  const tabsSendMessage = options?.tabsSendMessage ?? vi.fn().mockResolvedValue(true);
  const sessionStore: Record<string, unknown> = {};

  vi.stubGlobal('chrome', {
    runtime: {
      id: extensionId,
      getURL: (path: string) => `${extensionOrigin}${path}`,
      onInstalled: noopEvent,
      onStartup: noopEvent,
      sendMessage: vi.fn().mockResolvedValue(undefined),
      onMessage: { addListener: (listener: MessageListener) => { onMessage = listener; } },
    },
    action: { onClicked: noopEvent },
    sidePanel: {
      open,
      close,
      getOptions,
      setOptions,
      setPanelBehavior: vi.fn().mockResolvedValue(undefined),
      onOpened: noopEvent,
      onClosed: noopEvent,
    },
    commands: { onCommand: { addListener: (listener: (command: string, tab?: chrome.tabs.Tab) => void) => { onCommand = listener; } } },
    contextMenus: { onClicked: noopEvent },
    alarms: { create: vi.fn().mockResolvedValue(undefined), onAlarm: noopEvent },
    tabs: {
      query,
      get,
      update,
      create,
      sendMessage: tabsSendMessage,
      onCreated: noopEvent,
      onUpdated: noopEvent,
      onRemoved: noopEvent,
      onAttached: noopEvent,
      onActivated: noopEvent,
    },
    windows: { update: vi.fn().mockResolvedValue(undefined) },
    storage: {
      session: {
        get: vi.fn(async (key?: string) => (key ? { [key]: sessionStore[key] } : { ...sessionStore })),
        set: vi.fn(async (items: Record<string, unknown>) => { Object.assign(sessionStore, items); }),
        remove: vi.fn(async (key: string) => { delete sessionStore[key]; }),
      },
    },
    scripting: { executeScript },
    permissions: { contains: vi.fn().mockResolvedValue(false), onAdded: noopEvent, onRemoved: noopEvent },
    omnibox: { onInputStarted: noopEvent, onInputChanged: noopEvent, onInputCancelled: noopEvent, onInputEntered: noopEvent },
  });

  background.main();

  const sendMessage = (message: object, senderUrl = `${extensionOrigin}sidepanel.html`, senderTab?: chrome.tabs.Tab) =>
    new Promise<unknown>((resolve, reject) => {
      const handled = onMessage?.(message, { id: extensionId, url: senderUrl, tab: senderTab }, resolve);
      if (!handled) reject(new Error('Background did not handle message'));
    });

  return {
    open,
    close,
    update,
    create,
    executeScript,
    tabsSendMessage,
    triggerCommand: (command: string, tab?: chrome.tabs.Tab) => onCommand?.(command, tab),
    sendMessage,
  };
}

afterEach(async () => {
  const trackerScope = globalThis as TrackerScope;
  trackerScope.dotMarkReadingTracker?.dispose();
  delete trackerScope.dotMarkReadingTracker;
  const toastScope = globalThis as ToastScope;
  toastScope.__dotMarkSaveToastDismiss?.();
  delete toastScope.__dotMarkSaveToastDismiss;

  resetSaveToastBadge();
  resetPanelHandoffs();
  invalidateCapturePreview();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  await Promise.all([db.items.clear(), db.notes.clear(), db.projects.clear(), db.diagnostics.clear()]);
});

describe('P5 regression tests for background & entrypoints bugs', () => {
  it('Bug 1: does not mark side panel open when toggle-side-panel open fails', async () => {
    const webTab = { id: 10, windowId: 7, url: 'https://example.com/', active: true } as chrome.tabs.Tab;
    const worker = setupBackgroundHarness([webTab], { openReject: new Error('User gesture required') });

    worker.triggerCommand('toggle-side-panel', webTab);
    await vi.waitFor(() => expect(worker.open).toHaveBeenCalledTimes(1));
    await new Promise(resolve => setTimeout(resolve, 10));

    expect(isPanelOpenInWindow(7)).toBe(false);

    // Pressing shortcut again should retry opening, not attempt to close a panel that never opened.
    worker.triggerCommand('toggle-side-panel', webTab);
    expect(worker.open).toHaveBeenCalledTimes(2);
    expect(worker.close).not.toHaveBeenCalled();
  });

  it('Bug 2a: preserves persisted open panel windows when chrome.runtime.getContexts rejects', async () => {
    const sessionStore: Record<string, unknown> = { 'dotmark.openSidePanelWindows': [3, 8] };
    const sessionSet = vi.fn(async (items: Record<string, unknown>) => { Object.assign(sessionStore, items); });
    vi.stubGlobal('chrome', {
      runtime: {
        getContexts: vi.fn().mockRejectedValue(new Error('contexts unavailable')),
      },
      storage: {
        session: {
          get: vi.fn(async (key: string) => ({ [key]: sessionStore[key] })),
          set: sessionSet,
        },
      },
    });

    await hydrateOpenPanels();

    expect(isPanelOpenInWindow(3)).toBe(true);
    expect(isPanelOpenInWindow(8)).toBe(true);
    expect(sessionSet).not.toHaveBeenCalled();
  });

  it('Bug 2b: does not clobber panels marked open while hydrateOpenPanels is awaiting getContexts', async () => {
    const contextsDeferred = Promise.withResolvers<chrome.runtime.ExtensionContext[]>();
    const sessionStore: Record<string, unknown> = {};
    vi.stubGlobal('chrome', {
      runtime: {
        getContexts: vi.fn().mockReturnValue(contextsDeferred.promise),
      },
      storage: {
        session: {
          get: vi.fn(async (key: string) => ({ [key]: sessionStore[key] })),
          set: vi.fn(async (items: Record<string, unknown>) => { Object.assign(sessionStore, items); }),
        },
      },
    });

    const hydrating = hydrateOpenPanels();
    // Panel opens while hydration is still in flight.
    markPanelOpen(11);
    contextsDeferred.resolve([]);
    await hydrating;

    expect(isPanelOpenInWindow(11)).toBe(true);
  });

  it('Bug 3: targets the matching item tab (not board or unrelated active tab) when DOTMARK_CAPTURE_ANCHOR specifies itemId', async () => {
    const saved = await savePage({
      url: 'https://article.example/post',
      title: 'Saved Article',
      summary: '',
      siteName: 'article.example',
      coverUrl: 'https://article.example/cover.png',
      faviconUrl: '',
    });
    const anchor = {
      blockId: 'B1',
      point: 'Quoted passage',
      exactQuote: 'Quoted passage from saved article',
      textFragmentUrl: 'https://article.example/post#:~:text=Quoted%20passage',
    };
    const tabsSendMessage = vi.fn().mockResolvedValue({ ok: true, anchor });
    const otherTab = { id: 20, windowId: 4, url: 'https://other.example/unrelated', active: true } as chrome.tabs.Tab;
    const articleTab = { id: 21, windowId: 4, url: saved.url, active: false } as chrome.tabs.Tab;
    const worker = setupBackgroundHarness([otherTab, articleTab], { tabsSendMessage });

    const reply = await worker.sendMessage({
      type: 'DOTMARK_CAPTURE_ANCHOR',
      itemId: saved.id,
      windowId: 4,
    }) as { ok: boolean; data?: { item: { id: string } } };

    expect(reply.ok).toBe(true);
    expect(reply.data?.item.id).toBe(saved.id);
    expect(tabsSendMessage).toHaveBeenCalledWith(21, { type: 'DOTMARK_CAPTURE_ANCHOR', url: saved.url }, { documentId: 'doc-1' });
    expect(await db.items.count()).toBe(1);
    expect((await getItemNote(saved.id))?.anchors).toHaveLength(1);
  });

  it('Bug 4: accepts query/hash variants of board.html and sidepanel.html for extension-page-scoped messages', async () => {
    const boardTab = { id: 1, url: `${boardUrl}?view=bookmarks`, windowId: 4, active: true } as chrome.tabs.Tab;
    const webTab = { id: 10, url: 'https://example.com/', windowId: 4, active: false } as chrome.tabs.Tab;
    const worker = setupBackgroundHarness([boardTab, webTab]);
    await rememberSidePanelTab(4, 10);

    const returnReply = await worker.sendMessage(
      { type: 'DOTMARK_RETURN_TO_SIDEPANEL', windowId: 4, boardTabId: 1 },
      `${boardUrl}?view=bookmarks`,
      boardTab,
    );
    expect(returnReply).toEqual({ ok: true, data: { tabId: 10, windowId: 4 } });

    const openReply = await worker.sendMessage(
      { type: 'DOTMARK_OPEN_BOARD', windowId: 4 },
      `${extensionOrigin}sidepanel.html#notes`,
    );
    expect(openReply).toEqual({ ok: true, data: undefined });
  });

  it('Bug 5: supports pendingUrl-only navigating tabs in DOTMARK_SAVE_CURRENT, DOTMARK_PREVIEW_CURRENT, and saveWindow', async () => {
    const loadingUrl = 'https://loading.example/doc';
    const pendingTab = { id: 31, windowId: 6, url: '', pendingUrl: loadingUrl, title: 'Loading Doc', active: true } as chrome.tabs.Tab;
    const worker = setupBackgroundHarness([pendingTab], {
      executeScript: vi.fn().mockRejectedValue(new Error('Tab still loading')),
    });

    const preview = await worker.sendMessage({
      type: 'DOTMARK_PREVIEW_CURRENT',
      tabId: 31,
      windowId: 6,
      url: loadingUrl,
    });
    expect(preview).toMatchObject({ ok: true, data: { url: loadingUrl } });

    const saved = await worker.sendMessage({
      type: 'DOTMARK_SAVE_CURRENT',
      tabId: 31,
      windowId: 6,
      url: loadingUrl,
    });
    expect(saved).toMatchObject({ ok: true, data: { count: 1, title: 'Loading Doc' } });

    await db.items.clear();
    const count = await saveWindow(6);
    expect(count).toBe(1);
    expect((await db.items.toArray())[0]?.url).toBe(loadingUrl);
  });

  it('Bug 6: excludes items in trashed projects from omnibox searchLibrary', async () => {
    const now = Date.now();
    const trashedProject: Project = {
      id: 'proj-trashed',
      name: 'Secret Trashed Project',
      description: '',
      icon: 'folder',
      pinned: false,
      sortOrder: 1,
      coverItemIds: [],
      archivedAt: null,
      deletedAt: now,
      visibility: 'private',
      createdAt: now,
      updatedAt: now,
    };
    await db.projects.add(trashedProject);
    await db.items.add({
      id: 'item-in-trashed-proj',
      entryType: 'webpage',
      url: 'https://trashed.example/page',
      canonicalKey: 'https://trashed.example/page',
      title: 'Visible Title',
      summary: '',
      siteName: 'trashed.example',
      coverUrl: '',
      faviconUrl: '',
      titleEdited: false,
      summaryEdited: false,
      projectId: trashedProject.id,
      readState: 'unread',
      readAt: null,
      scrollY: 0,
      sortOrder: now,
      savedAt: now,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      deletedAt: null,
      aiSuggestion: null,
    });

    const matches = await searchLibrary('Secret');
    expect(matches).toEqual([]);
    const byTitle = await searchLibrary('Visible');
    expect(byTitle).toEqual([]);
  });

  it('Bug 7: allows clicking close button during save-toast fade-out to dismiss immediately', () => {
    vi.useFakeTimers();
    const { document, HTMLElement } = parseHTML('<html><body></body></html>');
    const attachShadow = HTMLElement.prototype.attachShadow;
    vi.spyOn(HTMLElement.prototype, 'attachShadow').mockImplementation(function (this: HTMLElement) {
      return attachShadow.call(this, { mode: 'open' });
    });
    vi.stubGlobal('document', document);

    mountSaveToast({
      message: 'Saved · Article',
      tone: 'success',
      theme: 'light',
      closeLabel: 'Dismiss',
      durationMs: toastDurationMs,
    });

    vi.advanceTimersByTime(toastDurationMs);
    const host = document.querySelector('[data-dotmark="save-toast"]') as HTMLElement | null;
    expect(host?.shadowRoot?.querySelector('.pill')?.classList.contains('closing')).toBe(true);

    const closeBtn = host?.shadowRoot?.querySelector('button.close') as HTMLButtonElement | null;
    closeBtn?.click();
    expect(document.querySelector('[data-dotmark="save-toast"]')).toBeNull();
  });

  it('Bug 8: reading-position falls back to <style> without CSSStyleSheet and rejects invalid non-web req.url', () => {
    vi.useFakeTimers();
    const { document, HTMLElement } = parseHTML('<html><body><article><p>Real content paragraph for testing extraction.</p></article></body></html>');
    const attachShadow = HTMLElement.prototype.attachShadow;
    vi.spyOn(HTMLElement.prototype, 'attachShadow').mockImplementation(function (this: HTMLElement) {
      return attachShadow.call(this, { mode: 'open' });
    });
    const windowEvents = new EventTarget();
    const listeners = new Set<MessageListener>();
    vi.stubGlobal('window', {
      addEventListener: windowEvents.addEventListener.bind(windowEvents),
      removeEventListener: windowEvents.removeEventListener.bind(windowEvents),
      setTimeout,
      clearTimeout,
      scrollY: 0,
      scrollTo: vi.fn(),
      matchMedia: () => ({ matches: false }),
    });
    vi.stubGlobal('location', new URL('https://example.com/article'));
    vi.stubGlobal('document', document);
    vi.stubGlobal('CSSStyleSheet', undefined);
    vi.stubGlobal('KeyboardEvent', class extends Event {});
    vi.stubGlobal('chrome', {
      runtime: {
        id: extensionId,
        sendMessage: vi.fn().mockResolvedValue(undefined),
        onMessage: {
          addListener: (listener: MessageListener) => listeners.add(listener),
          removeListener: (listener: MessageListener) => listeners.delete(listener),
        },
      },
    });

    readingTracker.main();
    const [listener] = [...listeners];

    // 8a: showOffer should not crash when CSSStyleSheet is unavailable.
    const startRespond = vi.fn();
    listener!({
      type: 'DOTMARK_START_READING',
      itemId: 'item-1',
      url: 'https://example.com/article',
      savedY: 400,
    }, { id: extensionId }, startRespond);
    expect(startRespond).toHaveBeenCalledWith(true);
    const offerShadow = document.querySelector('[data-dotmark="reading-position"]')?.shadowRoot;
    expect(offerShadow?.querySelector('style')).toBeTruthy();

    // 8b: DOTMARK_EXTRACT_BLOCKS and DOTMARK_CAPTURE_ANCHOR must reject invalid non-web req.url.
    const blocksRespond = vi.fn();
    listener!({ type: 'DOTMARK_EXTRACT_BLOCKS', url: 'chrome://settings' }, { id: extensionId }, blocksRespond);
    expect(blocksRespond).toHaveBeenCalledWith({ ok: false, blocks: [] });

    const anchorRespond = vi.fn();
    listener!({ type: 'DOTMARK_CAPTURE_ANCHOR', url: 'javascript:alert(1)' }, { id: extensionId }, anchorRespond);
    expect(anchorRespond).toHaveBeenCalledWith({ ok: false, anchor: null });
  });
});
