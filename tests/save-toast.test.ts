import 'fake-indexeddb/auto';
import { parseHTML } from 'linkedom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resetPanelHandoffs } from '../src/background/board-tab';
import { invalidateCapturePreview } from '../src/background/collector';
import { operationError, parseNonNegativeId } from '../src/background/operation-input';
import {
  badgeDurationMs, formatSaveToast, mountSaveToast, resetSaveToastBadge, saveErrorCode, showSaveErrorToast,
  showSaveToast, toastDurationMs, type InjectedToastOptions,
} from '../src/background/save-toast';
import { db } from '../src/core/db/database';
import { getSettings } from '../src/core/db/library';
import type { Language, Theme } from '../src/core/db/types';
import background from '../src/entrypoints/background';

const extensionId = 'dotmark-test';
const extensionOrigin = `chrome-extension://${extensionId}/`;
const pageUrl = 'https://example.com/article';
const secondUrl = 'https://example.com/guide';

type ToastScope = typeof globalThis & { __dotMarkSaveToastDismiss?: () => void };

async function setPreferences(language: Language, theme: Theme = 'system') {
  const current = await getSettings();
  await db.settings.put({ ...current, language, theme });
}

afterEach(async () => {
  const scope = globalThis as ToastScope;
  scope.__dotMarkSaveToastDismiss?.();
  delete scope.__dotMarkSaveToastDismiss;
  resetSaveToastBadge();
  resetPanelHandoffs();
  invalidateCapturePreview();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  await db.items.clear();
  await db.notes.clear();
  await db.settings.clear();
  await db.diagnostics.clear();
});

describe('formatSaveToast', () => {
  it('formats zh-CN and en messages for single page, window, link, and error cases', () => {
    expect(formatSaveToast({ kind: 'page', title: 'DotMark' }, 'zh-CN')).toEqual({
      tone: 'success',
      closeLabel: '关闭',
      message: '已收藏 · DotMark',
    });
    expect(formatSaveToast({ kind: 'page', title: '   ' }, 'zh-CN').message).toBe('已收藏当前网页');
    expect(formatSaveToast({ kind: 'page', title: 'DotMark' }, 'en')).toEqual({
      tone: 'success',
      closeLabel: 'Dismiss',
      message: 'Saved · DotMark',
    });
    expect(formatSaveToast({ kind: 'page' }, 'en').message).toBe('Saved current page');

    expect(formatSaveToast({ kind: 'window', count: 5 }, 'zh-CN').message).toBe('已收藏当前窗口 5 个网页');
    expect(formatSaveToast({ kind: 'window', count: 5 }, 'en').message).toBe('Saved 5 tabs in this window');

    expect(formatSaveToast({ kind: 'link' }, 'zh-CN').message).toBe('已收藏链接');
    expect(formatSaveToast({ kind: 'link' }, 'en').message).toBe('Saved link');

    expect(formatSaveToast({ kind: 'error', code: 'NO_WEB_PAGE' }, 'zh-CN')).toMatchObject({
      tone: 'error',
      message: '当前页面无法收藏',
    });
    expect(formatSaveToast({ kind: 'error', code: 'CAPTURE_FAILED' }, 'zh-CN')).toMatchObject({
      tone: 'error',
      message: '收藏失败，请重试',
    });
    expect(formatSaveToast({ kind: 'error', code: 'NO_WEB_PAGE' }, 'en')).toMatchObject({
      tone: 'error',
      message: 'Cannot save this page',
    });
    expect(formatSaveToast({ kind: 'error', code: 'CAPTURE_FAILED' }, 'en')).toMatchObject({
      tone: 'error',
      message: 'Could not save page',
    });
  });

  it('normalizes operationError, saveErrorCode, and parseNonNegativeId boundaries', () => {
    expect(operationError(new Error('NO_WEB_PAGE'))).toBe('NO_WEB_PAGE');
    expect(operationError(new Error('STALE_PAGE'))).toBe('STALE_PAGE');
    expect(operationError(new Error('OTHER'))).toBe('CAPTURE_FAILED');
    expect(operationError('NO_WEB_PAGE')).toBe('CAPTURE_FAILED');

    expect(saveErrorCode(new Error('NO_WEB_PAGE'))).toBe('NO_WEB_PAGE');
    expect(saveErrorCode(new Error('STALE_PAGE'))).toBe('CAPTURE_FAILED');
    expect(saveErrorCode(null)).toBe('CAPTURE_FAILED');

    expect(parseNonNegativeId(0)).toBe(0);
    expect(parseNonNegativeId(42)).toBe(42);
    expect(parseNonNegativeId(-1)).toBeUndefined();
    expect(parseNonNegativeId(1.5)).toBeUndefined();
    expect(parseNonNegativeId(Number.NaN)).toBeUndefined();
    expect(parseNonNegativeId('0')).toBeUndefined();
  });
});

describe('mountSaveToast Shadow DOM lifecycle', () => {
  function setupDom() {
    vi.useFakeTimers();
    const { document, HTMLElement } = parseHTML('<html><body></body></html>');
    const attachShadow = HTMLElement.prototype.attachShadow;
    vi.spyOn(HTMLElement.prototype, 'attachShadow').mockImplementation(function (this: HTMLElement) {
      return attachShadow.call(this, { mode: 'open' });
    });
    vi.stubGlobal('document', document);
    return { document };
  }

  it('renders a themed liquid glass pill with × close icon and auto-dismisses cleanly', () => {
    const { document } = setupDom();

    mountSaveToast({
      message: '已收藏 · 测试文章',
      tone: 'success',
      theme: 'dark',
      closeLabel: '关闭',
      durationMs: toastDurationMs,
    });

    const host = document.querySelector('[data-dotmark="save-toast"]') as HTMLElement | null;
    expect(host).toBeTruthy();
    expect(host?.dataset.theme).toBe('dark');
    const shadow = host?.shadowRoot;
    expect(shadow?.querySelector('.dot')).toBeTruthy();
    expect(shadow?.querySelector('.text')?.textContent).toBe('已收藏 · 测试文章');
    const closeBtn = shadow?.querySelector('button.close') as HTMLButtonElement | null;
    expect(closeBtn?.textContent).toBe('×');
    expect(closeBtn?.getAttribute('aria-label')).toBe('关闭');

    vi.advanceTimersByTime(toastDurationMs);
    expect(shadow?.querySelector('.pill')?.classList.contains('closing')).toBe(true);
    vi.advanceTimersByTime(180);
    expect(document.querySelector('[data-dotmark="save-toast"]')).toBeNull();
  });

  it('dismisses immediately when clicking × and replaces cleanly on repeated triggers', () => {
    const { document } = setupDom();

    mountSaveToast({
      message: 'Saved · First',
      tone: 'success',
      theme: 'light',
      closeLabel: 'Dismiss',
      durationMs: toastDurationMs,
    });
    vi.advanceTimersByTime(2500);

    mountSaveToast({
      message: 'Could not save page',
      tone: 'error',
      theme: 'system',
      closeLabel: 'Dismiss',
      durationMs: toastDurationMs,
    });

    const hosts = document.querySelectorAll('[data-dotmark="save-toast"]');
    expect(hosts).toHaveLength(1);
    const pill = hosts[0]?.shadowRoot?.querySelector('.pill') as HTMLElement | null;
    expect(pill?.dataset.tone).toBe('error');
    expect(pill?.getAttribute('role')).toBe('alert');
    expect(hosts[0]?.shadowRoot?.querySelector('.text')?.textContent).toBe('Could not save page');

    // The first toast's timer must not prematurely remove the replacement toast.
    vi.advanceTimersByTime(1000);
    expect(document.querySelectorAll('[data-dotmark="save-toast"]')).toHaveLength(1);

    const closeBtn = hosts[0]?.shadowRoot?.querySelector('button.close') as HTMLButtonElement | null;
    closeBtn?.click();
    expect(document.querySelector('[data-dotmark="save-toast"]')).toBeNull();
  });
});

describe('showSaveToast injection and badge fallback', () => {
  it('injects the toast via chrome.scripting.executeScript on http/https tabs', async () => {
    await setPreferences('en', 'dark');
    const executeScript = vi.fn().mockResolvedValue([]);
    const setBadgeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('chrome', {
      scripting: { executeScript },
      action: { setBadgeText },
    });

    const mode = await showSaveToast({ id: 7, url: pageUrl }, { kind: 'page', title: 'Hello' });

    expect(mode).toBe('toast');
    expect(executeScript).toHaveBeenCalledWith({
      target: { tabId: 7 },
      func: mountSaveToast,
      args: [{
        message: 'Saved · Hello',
        tone: 'success',
        theme: 'dark',
        closeLabel: 'Dismiss',
        durationMs: toastDurationMs,
      }],
    });
    expect(setBadgeText).not.toHaveBeenCalled();
  });

  it('falls back to a monochrome action badge when executeScript fails and clears it after 2.5s', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await setPreferences('zh-CN', 'system');
    const executeScript = vi.fn().mockRejectedValue(new Error('Cannot access contents of URL'));
    const setBadgeText = vi.fn().mockResolvedValue(undefined);
    const setBadgeBackgroundColor = vi.fn().mockResolvedValue(undefined);
    const setBadgeTextColor = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('chrome', {
      scripting: { executeScript },
      action: { setBadgeText, setBadgeBackgroundColor, setBadgeTextColor },
    });

    const mode = await showSaveToast({ id: 7, url: pageUrl }, { kind: 'page', title: 'Article' });

    expect(mode).toBe('badge');
    expect(setBadgeBackgroundColor).toHaveBeenCalledWith({ color: '#1B1B1B' });
    expect(setBadgeTextColor).toHaveBeenCalledWith({ color: '#FFFFFF' });
    expect(setBadgeText).toHaveBeenCalledWith({ text: '✓' });

    vi.advanceTimersByTime(badgeDurationMs);
    expect(setBadgeText).toHaveBeenLastCalledWith({ text: '' });
  });

  it('skips executeScript and flashes the error badge on non-web URLs like chrome://', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await setPreferences('en', 'light');
    const executeScript = vi.fn();
    const setBadgeText = vi.fn().mockResolvedValue(undefined);
    const setBadgeBackgroundColor = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('chrome', {
      scripting: { executeScript },
      action: { setBadgeText, setBadgeBackgroundColor },
    });

    const mode = await showSaveErrorToast(
      { id: 3, url: 'chrome://extensions/' },
      new Error('NO_WEB_PAGE'),
    );

    expect(mode).toBe('badge');
    expect(executeScript).not.toHaveBeenCalled();
    expect(setBadgeBackgroundColor).toHaveBeenCalledWith({ color: '#474747' });
    expect(setBadgeText).toHaveBeenCalledWith({ text: '!' });

    vi.advanceTimersByTime(badgeDurationMs);
    expect(setBadgeText).toHaveBeenLastCalledWith({ text: '' });
  });
});

function startBackgroundWorker(tabs: chrome.tabs.Tab[]) {
  const noopEvent = { addListener: vi.fn() };
  let onCommand: ((command: string, tab?: chrome.tabs.Tab) => void) | undefined;
  let onContextMenuClicked: ((info: chrome.contextMenus.OnClickData, tab?: chrome.tabs.Tab) => void) | undefined;
  let onMessage: Parameters<typeof chrome.runtime.onMessage.addListener>[0] | undefined;
  let onPanelOpened: ((info: { windowId: number }) => void) | undefined;
  let onPanelClosed: ((info: { windowId: number }) => void) | undefined;

  const setBadgeText = vi.fn().mockResolvedValue(undefined);
  const setBadgeBackgroundColor = vi.fn().mockResolvedValue(undefined);
  const setBadgeTextColor = vi.fn().mockResolvedValue(undefined);
  const query = vi.fn().mockImplementation(async (filter?: chrome.tabs.QueryInfo) => {
    return tabs.filter(tab => {
      if (filter?.windowId !== undefined && tab.windowId !== filter.windowId) return false;
      if (filter?.active !== undefined && tab.active !== filter.active) return false;
      return true;
    });
  });

  const executeScript = vi.fn().mockImplementation(async (injection: {
    target: { tabId: number };
    files?: string[];
    func?: unknown;
    args?: unknown[];
  }) => {
    if (injection.files?.includes('metadata-extractor.js')) {
      const targetTab = tabs.find(tab => tab.id === injection.target.tabId);
      return [{
        frameId: 0,
        result: {
          url: targetTab?.url ?? pageUrl,
          title: targetTab?.title ?? 'Article Headline',
          titleSource: 'dom-headline',
          summary: '',
          siteName: 'example.com',
          faviconUrl: '',
          coverUrl: 'https://example.com/cover.webp',
          coverSource: 'share',
        },
      }];
    }
    return [{ frameId: 0, documentId: 'doc-1' }];
  });

  const sessionStore: Record<string, unknown> = {};

  vi.stubGlobal('chrome', {
    runtime: {
      id: extensionId,
      getURL: (path: string) => `${extensionOrigin}${path}`,
      onInstalled: noopEvent,
      onStartup: noopEvent,
      sendMessage: vi.fn().mockResolvedValue(undefined),
      onMessage: { addListener: (listener: Parameters<typeof chrome.runtime.onMessage.addListener>[0]) => { onMessage = listener; } },
    },
    action: {
      onClicked: noopEvent,
      setBadgeText,
      setBadgeBackgroundColor,
      setBadgeTextColor,
    },
    sidePanel: {
      open: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
      getOptions: vi.fn().mockResolvedValue({ enabled: true }),
      setOptions: vi.fn().mockResolvedValue(undefined),
      setPanelBehavior: vi.fn().mockResolvedValue(undefined),
      onOpened: { addListener: (listener: (info: { windowId: number }) => void) => { onPanelOpened = listener; } },
      onClosed: { addListener: (listener: (info: { windowId: number }) => void) => { onPanelClosed = listener; } },
    },
    commands: { onCommand: { addListener: (listener: (command: string, tab?: chrome.tabs.Tab) => void) => { onCommand = listener; } } },
    contextMenus: {
      onClicked: { addListener: (listener: (info: chrome.contextMenus.OnClickData, tab?: chrome.tabs.Tab) => void) => { onContextMenuClicked = listener; } },
    },
    alarms: { create: vi.fn().mockResolvedValue(undefined), onAlarm: noopEvent },
    tabs: {
      query,
      sendMessage: vi.fn().mockResolvedValue(true),
      onCreated: noopEvent,
      onUpdated: noopEvent,
      onRemoved: noopEvent,
      onAttached: noopEvent,
      onActivated: noopEvent,
    },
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

  const toastInjections = () => executeScript.mock.calls
    .map(([injection]) => injection as { target: { tabId: number }; func?: unknown; args?: [InjectedToastOptions] })
    .filter(injection => injection.func === mountSaveToast);

  const sendMessage = (message: object) => new Promise<unknown>((resolve, reject) => {
    const handled = onMessage?.(message, { id: extensionId, url: `${extensionOrigin}sidepanel.html` }, resolve);
    if (!handled) reject(new Error('Background did not handle message'));
  });

  return {
    executeScript,
    toastInjections,
    setBadgeText,
    triggerCommand: (command: string, tab?: chrome.tabs.Tab) => onCommand?.(command, tab),
    triggerContextMenu: (info: Partial<chrome.contextMenus.OnClickData>, tab?: chrome.tabs.Tab) =>
      onContextMenuClicked?.(info as chrome.contextMenus.OnClickData, tab),
    triggerPanelOpened: (windowId: number) => onPanelOpened?.({ windowId }),
    triggerPanelClosed: (windowId: number) => onPanelClosed?.({ windowId }),
    sendMessage,
  };
}

describe('background save toast wiring', () => {
  it('injects localized toasts on shortcut save-current and save-window (zh-CN and en) and badge on error', async () => {
    await setPreferences('zh-CN', 'light');
    const tab1 = { id: 10, windowId: 2, url: pageUrl, title: '设计系统指南', active: true } as chrome.tabs.Tab;
    const tab2 = { id: 11, windowId: 2, url: secondUrl, title: '架构文档', active: false } as chrome.tabs.Tab;
    const worker = startBackgroundWorker([tab1, tab2]);

    worker.triggerCommand('save-current', tab1);
    await vi.waitFor(() => expect(worker.toastInjections()).toHaveLength(1));
    expect(worker.toastInjections()[0]?.args?.[0]).toMatchObject({
      message: '已收藏 · 设计系统指南',
      tone: 'success',
      theme: 'light',
    });

    await setPreferences('en', 'dark');
    worker.triggerCommand('save-window', tab1);
    await vi.waitFor(() => expect(worker.toastInjections()).toHaveLength(2));
    expect(worker.toastInjections()[1]?.args?.[0]).toMatchObject({
      message: 'Saved 2 tabs in this window',
      tone: 'success',
      theme: 'dark',
    });

    // Triggering save-current on a chrome:// page fails with NO_WEB_PAGE and falls back to '!' badge.
    const chromeTab = { id: 12, windowId: 2, url: 'chrome://settings', title: 'Settings', active: true } as chrome.tabs.Tab;
    worker.triggerCommand('save-current', chromeTab);
    await vi.waitFor(() => expect(worker.setBadgeText).toHaveBeenCalledWith({ text: '!' }));
  });

  it('injects toasts for context menu save-page and save-link on both success and failure', async () => {
    await setPreferences('en', 'system');
    const tab = { id: 20, windowId: 5, url: pageUrl, title: 'Release Notes', active: true } as chrome.tabs.Tab;
    const worker = startBackgroundWorker([tab]);

    worker.triggerContextMenu({ menuItemId: 'dotmark.save-page' }, tab);
    await vi.waitFor(() => expect(worker.toastInjections()).toHaveLength(1));
    expect(worker.toastInjections()[0]?.args?.[0]).toMatchObject({
      message: 'Saved · Release Notes',
      tone: 'success',
    });

    worker.triggerContextMenu({ menuItemId: 'dotmark.save-link', linkUrl: secondUrl }, tab);
    await vi.waitFor(() => expect(worker.toastInjections()).toHaveLength(2));
    expect(worker.toastInjections()[1]?.args?.[0]).toMatchObject({
      message: 'Saved link',
      tone: 'success',
    });

    // Invalid link protocol triggers error toast on the active web tab.
    worker.triggerContextMenu({ menuItemId: 'dotmark.save-link', linkUrl: 'javascript:void(0)' }, tab);
    await vi.waitFor(() => expect(worker.toastInjections()).toHaveLength(3));
    expect(worker.toastInjections()[2]?.args?.[0]).toMatchObject({
      message: 'Cannot save this page',
      tone: 'error',
    });
  });

  it('shows save toast for DOTMARK_SAVE_CURRENT and DOTMARK_SAVE_WINDOW only when the side panel is closed', async () => {
    await setPreferences('zh-CN', 'system');
    const tab = { id: 30, windowId: 8, url: pageUrl, title: '收藏测试页', active: true } as chrome.tabs.Tab;
    const worker = startBackgroundWorker([tab]);

    // Panel closed -> toast shown for single page and window saves.
    await worker.sendMessage({ type: 'DOTMARK_SAVE_CURRENT', tabId: tab.id, windowId: tab.windowId, url: pageUrl });
    await vi.waitFor(() => expect(worker.toastInjections()).toHaveLength(1));
    expect(worker.toastInjections()[0]?.args?.[0]).toMatchObject({
      message: '已收藏 · 收藏测试页',
      tone: 'success',
    });

    await worker.sendMessage({ type: 'DOTMARK_SAVE_WINDOW', windowId: tab.windowId });
    await vi.waitFor(() => expect(worker.toastInjections()).toHaveLength(2));
    expect(worker.toastInjections()[1]?.args?.[0]).toMatchObject({
      message: '已收藏当前窗口 1 个网页',
      tone: 'success',
    });

    // Panel open -> no duplicate toast injected.
    worker.triggerPanelOpened(tab.windowId);
    await worker.sendMessage({ type: 'DOTMARK_SAVE_CURRENT', tabId: tab.id, windowId: tab.windowId, url: pageUrl });
    await worker.sendMessage({ type: 'DOTMARK_SAVE_WINDOW', windowId: tab.windowId });
    expect(worker.toastInjections()).toHaveLength(2);
  });
});
