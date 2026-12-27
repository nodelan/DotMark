import 'fake-indexeddb/auto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseHTML } from 'linkedom';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resetPanelHandoffs } from '../src/background/board-tab';
import { invalidateCapturePreview } from '../src/background/collector';
import {
  beginOmniboxSession, endOmniboxSession, invalidateOmniboxPrivacyStatus,
  isItemBlockedByPrivacyLock, searchLibrary,
} from '../src/background/omnibox';
import { resetSaveToastBadge } from '../src/background/save-toast';
import {
  AI_BOARD_LENS_CACHE_HANDLE_ID as LENS_BOARD_CACHE_ID,
  AI_BOOKMARK_CONSENT_HANDLE_ID as LENS_BM_CONSENT_ID,
  AI_BOOKMARK_LENS_CACHE_HANDLE_ID as LENS_BM_CACHE_ID,
  AI_PRIVATE_BOOKMARK_FOLDERS_HANDLE_ID as LENS_PRIVATE_BM_ID,
  AI_PRIVATE_PROJECTS_HANDLE_ID as LENS_PRIVATE_PROJ_ID,
  getPrivateBookmarkFolderIds,
  setPrivateBookmarkFolder,
  setPrivateProject,
} from '../src/core/ai';
import {
  bookmarkTrashStorageKey, recordTrashedBookmarks, restoreTrashedBookmarks, trashBrowserBookmark,
} from '../src/core/bookmark-trash';
import { db } from '../src/core/db/database';
import {
  AI_BOARD_LENS_CACHE_HANDLE_ID,
  AI_BOOKMARK_CONSENT_HANDLE_ID,
  AI_BOOKMARK_LENS_CACHE_HANDLE_ID,
  AI_PRIVATE_BOOKMARK_FOLDERS_HANDLE_ID,
  AI_PRIVATE_PROJECTS_HANDLE_ID,
} from '../src/core/db/handle-ids';
import {
  archiveSavedPages, changeSettings, createProject, getItemNote, getPrivacyLockSecret,
  savePage, savePageWithNote, trashSavedPage,
} from '../src/core/db/library';
import {
  changePrivacyPassword, disablePrivacyLock, enablePrivacyLock, getPrivacyLockCooldownRemainingMs,
  getPrivacyLockStatus, lockPrivacyMode, PRIVACY_LOCK_ATTEMPTS_HANDLE_ID,
  PRIVACY_LOCK_CHANGED_MESSAGE, PRIVACY_LOCK_CONFIG_HANDLE_ID, PRIVACY_LOCK_LONG_COOLDOWN_MS,
  PRIVACY_LOCK_MAX_FREE_ATTEMPTS, PRIVACY_LOCK_SHORT_COOLDOWN_MS, PRIVACY_UNLOCK_UNTIL_STORAGE_KEY,
  resetPrivacyLockSessionMemory, unlockPrivacyMode, verifyCurrentPrivacyPassword,
} from '../src/core/privacy-lock';
import {
  checkStoreUpdate, CHROME_WEB_STORE_URL, clearAvailableUpdate, detectAvailableUpdate,
  getAvailableUpdate, recordStoreUpdateAvailable, STORE_UPDATE_COOLDOWN_MS,
} from '../src/core/update';
import background from '../src/entrypoints/background';
import { usePrivacyLockStatus } from '../src/ui/privacy-lock-modal';
import { SettingsPrivacyLockCard } from '../src/ui/settings-privacy-lock';

const extensionId = 'dotmark-audit-test';
const extensionOrigin = `chrome-extension://${extensionId}/`;
const noopEvent = () => ({ addListener: vi.fn(), removeListener: vi.fn() });

type MessageListener = Parameters<typeof chrome.runtime.onMessage.addListener>[0];
type CommandListener = Parameters<typeof chrome.commands.onCommand.addListener>[0];
type TabUpdatedListener = Parameters<typeof chrome.tabs.onUpdated.addListener>[0];
type ContextMenuListener = Parameters<typeof chrome.contextMenus.onClicked.addListener>[0];

function setupDom(lang: 'en' | 'zh-CN' = 'en') {
  const { document, window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  Object.defineProperty(window, 'location', { value: { hash: '' }, configurable: true });
  vi.stubGlobal('window', window);
  vi.stubGlobal('document', document);
  vi.stubGlobal('HTMLElement', window.HTMLElement);
  vi.stubGlobal('Element', window.Element);
  vi.stubGlobal('Node', window.Node);
  vi.stubGlobal('navigator', { language: lang, platform: 'MacIntel' });
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0));
  vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id));
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const DialogProto = (window as unknown as { HTMLDialogElement?: { prototype: Record<string, unknown> } }).HTMLDialogElement?.prototype
    ?? window.HTMLElement.prototype as unknown as Record<string, unknown>;
  DialogProto.showModal ??= function showModal(this: HTMLElement) { this.setAttribute('open', ''); };
  DialogProto.close ??= function close(this: HTMLElement) { this.removeAttribute('open'); };
  return { document, window, container: document.getElementById('root')! };
}

function createSessionStorageMock() {
  const store = new Map<string, unknown>();
  const listeners = new Set<(changes: Record<string, chrome.storage.StorageChange>, area: string) => void>();
  return {
    store,
    session: {
      get: vi.fn(async (keys?: string | string[] | Record<string, unknown> | null) => {
        if (typeof keys === 'string') return store.has(keys) ? { [keys]: store.get(keys) } : {};
        const out: Record<string, unknown> = {};
        for (const [k, v] of store.entries()) out[k] = v;
        return out;
      }),
      set: vi.fn(async (items: Record<string, unknown>) => {
        const changes: Record<string, chrome.storage.StorageChange> = {};
        for (const [k, v] of Object.entries(items)) {
          changes[k] = { oldValue: store.get(k), newValue: v };
          store.set(k, v);
        }
        for (const fn of listeners) fn(changes, 'session');
      }),
      remove: vi.fn(async (keys: string | string[]) => {
        const list = Array.isArray(keys) ? keys : [keys];
        const changes: Record<string, chrome.storage.StorageChange> = {};
        for (const k of list) {
          if (store.has(k)) {
            changes[k] = { oldValue: store.get(k), newValue: undefined };
            store.delete(k);
          }
        }
        if (Object.keys(changes).length > 0) {
          for (const fn of listeners) fn(changes, 'session');
        }
      }),
    },
    onChanged: {
      addListener: vi.fn((fn: (changes: Record<string, chrome.storage.StorageChange>, area: string) => void) => {
        listeners.add(fn);
      }),
      removeListener: vi.fn((fn: (changes: Record<string, chrome.storage.StorageChange>, area: string) => void) => {
        listeners.delete(fn);
      }),
    },
  };
}

async function flushUi(ticks = 6) {
  for (let i = 0; i < ticks; i += 1) {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  }
}

async function waitForUi<T>(assertion: () => T | Promise<T>, timeoutMs = 4_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      let result!: T;
      await act(async () => { result = await assertion(); });
      return result;
    } catch (err) {
      lastError = err;
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 15)); });
    }
  }
  throw lastError;
}

function setupBackgroundWorker(initialTabs: chrome.tabs.Tab[]) {
  const sessionMock = createSessionStorageMock();
  const tabsById = new Map<number, chrome.tabs.Tab>(initialTabs.map(t => [t.id!, t]));
  let onMessage: MessageListener | undefined;
  let onCommand: CommandListener | undefined;
  let onUpdated: TabUpdatedListener | undefined;
  let onContextMenu: ContextMenuListener | undefined;

  const executeScript = vi.fn().mockResolvedValue([{ frameId: 0, documentId: 'doc-1' }]);
  const tabsSendMessage = vi.fn().mockResolvedValue(true);
  const tabsCreate = vi.fn().mockImplementation(async ({ url, windowId }: chrome.tabs.CreateProperties) => ({
    id: 500, url, windowId: windowId ?? 1, active: true, status: 'complete',
  }));
  const tabsUpdate = vi.fn().mockResolvedValue(undefined);
  const query = vi.fn().mockImplementation(async (filter?: chrome.tabs.QueryInfo) =>
    [...tabsById.values()].filter(t => {
      if (filter?.windowId !== undefined && t.windowId !== filter.windowId) return false;
      if (filter?.active !== undefined && t.active !== filter.active) return false;
      return true;
    }));

  vi.stubGlobal('chrome', {
    runtime: {
      id: extensionId,
      getURL: (p: string) => `${extensionOrigin}${p}`,
      onInstalled: noopEvent(),
      onStartup: noopEvent(),
      sendMessage: vi.fn().mockResolvedValue(undefined),
      onMessage: { addListener: (fn: MessageListener) => { onMessage = fn; } },
    },
    action: { onClicked: noopEvent() },
    sidePanel: {
      open: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
      getOptions: vi.fn().mockResolvedValue({ enabled: true }),
      setOptions: vi.fn().mockResolvedValue(undefined),
      setPanelBehavior: vi.fn().mockResolvedValue(undefined),
      onOpened: noopEvent(),
      onClosed: noopEvent(),
    },
    commands: { onCommand: { addListener: (fn: CommandListener) => { onCommand = fn; } } },
    contextMenus: { onClicked: { addListener: (fn: ContextMenuListener) => { onContextMenu = fn; } } },
    alarms: { create: vi.fn().mockResolvedValue(undefined), onAlarm: noopEvent() },
    tabs: {
      query,
      get: vi.fn(async (id: number) => {
        const found = tabsById.get(id);
        if (!found) throw new Error('missing');
        return found;
      }),
      update: tabsUpdate,
      create: tabsCreate,
      sendMessage: tabsSendMessage,
      onCreated: noopEvent(),
      onUpdated: { addListener: (fn: TabUpdatedListener) => { onUpdated = fn; } },
      onRemoved: noopEvent(),
      onAttached: noopEvent(),
      onActivated: noopEvent(),
    },
    windows: { update: vi.fn().mockResolvedValue(undefined) },
    storage: {
      session: sessionMock.session,
      onChanged: sessionMock.onChanged,
    },
    scripting: { executeScript },
    permissions: { contains: vi.fn().mockResolvedValue(false), onAdded: noopEvent(), onRemoved: noopEvent() },
    omnibox: { onInputStarted: noopEvent(), onInputChanged: noopEvent(), onInputCancelled: noopEvent(), onInputEntered: noopEvent() },
  });

  background.main();

  const sendMessage = (message: object, senderUrl = `${extensionOrigin}sidepanel.html`) =>
    new Promise<unknown>((resolve, reject) => {
      const handled = onMessage?.(message, { id: extensionId, url: senderUrl }, resolve);
      if (!handled) reject(new Error('Background did not handle message'));
    });

  return {
    sessionMock,
    executeScript,
    tabsSendMessage,
    tabsCreate,
    tabsUpdate,
    sendMessage,
    triggerCommand: (command: string, tab?: chrome.tabs.Tab) => onCommand?.(command, tab),
    triggerTabUpdated: (tabId: number, changeInfo: chrome.tabs.OnUpdatedInfo, tab: chrome.tabs.Tab) =>
      onUpdated?.(tabId, changeInfo, tab),
    triggerContextMenu: (info: chrome.contextMenus.OnClickData, tab?: chrome.tabs.Tab) =>
      onContextMenu?.(info, tab),
  };
}

afterEach(async () => {
  endOmniboxSession();
  resetPrivacyLockSessionMemory();
  resetSaveToastBadge();
  resetPanelHandoffs();
  invalidateCapturePreview();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  await Promise.all([
    db.projects.clear(),
    db.boardGroups.clear(),
    db.items.clear(),
    db.notes.clear(),
    db.settings.clear(),
    db.bookmarkMap.clear(),
    db.localHandles.clear(),
    db.localSecrets.clear(),
    db.diagnostics.clear(),
  ]);
});

describe('B2: Atomic enablePrivacyLock / disablePrivacyLock + Setup modal auto-close race', () => {
  it('strictly rejects enablePrivacyLock when already enabled (including concurrent races) and disables atomically', async () => {
    const first = await enablePrivacyLock('first-pass', 15, { iterations: 10_000, now: 1_000 });
    expect(first.enabled).toBe(true);

    // Calling enablePrivacyLock again must throw PRIVACY_LOCK_ALREADY_ENABLED and keep original password.
    await expect(enablePrivacyLock('attacker-pw', 5, { iterations: 10_000, now: 2_000 }))
      .rejects.toThrow('PRIVACY_LOCK_ALREADY_ENABLED');
    expect(await unlockPrivacyMode('attacker-pw', 3_000)).toBe(false);
    expect(await unlockPrivacyMode('first-pass', 3_000)).toBe(true);

    // Disable atomically removes secret and sets enabled=false.
    const disabled = await disablePrivacyLock('first-pass', 4_000);
    expect(disabled.enabled).toBe(false);
    expect(await getPrivacyLockSecret()).toBeUndefined();
    expect(JSON.parse((await db.localHandles.get(PRIVACY_LOCK_CONFIG_HANDLE_ID))?.value as string)).toEqual({
      enabled: false,
      autoLockMinutes: 15,
    });

    // Concurrent enablePrivacyLock race: exactly one succeeds and the second throws PRIVACY_LOCK_ALREADY_ENABLED.
    const results = await Promise.allSettled([
      enablePrivacyLock('race-a-1234', 15, { iterations: 10_000, now: 5_000 }),
      enablePrivacyLock('race-b-5678', 15, { iterations: 10_000, now: 5_000 }),
    ]);
    const fulfilled = results.filter(r => r.status === 'fulfilled');
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0]!.reason as Error).message).toBe('PRIVACY_LOCK_ALREADY_ENABLED');
  });

  it('auto-closes an open Setup modal in SettingsPrivacyLockCard if another tab enables privacy lock', async () => {
    const { document, container } = setupDom('en');
    const sessionMock = createSessionStorageMock();
    vi.stubGlobal('chrome', {
      runtime: { id: extensionId, sendMessage: vi.fn(async () => ({ ok: true })), onMessage: noopEvent() },
      storage: { session: sessionMock.session, onChanged: sessionMock.onChanged },
    });
    await changeSettings({ language: 'en' });

    const root = createRoot(container);
    try {
      await act(async () => root.render(createElement(SettingsPrivacyLockCard, { locale: 'en' })));
      await waitForUi(() => {
        expect(document.querySelector('[data-testid="privacy-lock-toggle"]')).not.toBeNull();
      });

      // Open setup modal in Tab A.
      await act(async () => {
        document.querySelector<HTMLInputElement>('[data-testid="privacy-lock-toggle"]')!.click();
      });
      expect(document.querySelector('[data-testid="privacy-lock-setup-modal"]')).not.toBeNull();

      // Another tab enables privacy lock -> Tab A's setup modal must close automatically.
      await act(async () => {
        await enablePrivacyLock('other-tab-pw', 15, { iterations: 10_000 });
      });
      await waitForUi(() => {
        expect(document.querySelector('[data-testid="privacy-lock-setup-modal"]')).toBeNull();
        expect(document.querySelector<HTMLInputElement>('[data-testid="privacy-lock-toggle"]')?.checked).toBe(true);
      });
    } finally {
      await act(async () => root.unmount());
    }
  });
});

describe('B8: Brute-force cooldown lockout & storage.session.set failure consistency', () => {
  it('enforces progressive brute-force cooldown after 5 and 10 failed attempts and resets on valid password', async () => {
    await enablePrivacyLock('correct-99', 15, { iterations: 10_000, now: 1_000 });

    const base = 100_000;
    // 4 wrong attempts succeed in checking (return false, no cooldown yet).
    for (let i = 0; i < PRIVACY_LOCK_MAX_FREE_ATTEMPTS - 1; i++) {
      expect(await unlockPrivacyMode('wrong', base + i * 100)).toBe(false);
      expect(await getPrivacyLockCooldownRemainingMs(base + i * 100)).toBe(0);
    }

    // 5th consecutive failure triggers 30s lockout.
    expect(await unlockPrivacyMode('wrong', base + 1_000)).toBe(false);
    expect(await getPrivacyLockCooldownRemainingMs(base + 1_000)).toBe(PRIVACY_LOCK_SHORT_COOLDOWN_MS);

    // During lockout, all verification entry points reject immediately with PRIVACY_LOCK_RATE_LIMITED (even with right password).
    await expect(unlockPrivacyMode('correct-99', base + 5_000)).rejects.toThrow('PRIVACY_LOCK_RATE_LIMITED');
    await expect(verifyCurrentPrivacyPassword('correct-99', base + 5_000)).rejects.toThrow('PRIVACY_LOCK_RATE_LIMITED');
    await expect(changePrivacyPassword('correct-99', 'new-pass', { iterations: 10_000, now: base + 5_000 }))
      .rejects.toThrow('PRIVACY_LOCK_RATE_LIMITED');
    await expect(disablePrivacyLock('correct-99', base + 5_000)).rejects.toThrow('PRIVACY_LOCK_RATE_LIMITED');

    // Push consecutive failures to 10 -> triggers 5m long cooldown.
    let ts = base + 1_000 + PRIVACY_LOCK_SHORT_COOLDOWN_MS + 1;
    for (let i = 5; i < 10; i++) {
      expect(await unlockPrivacyMode('wrong', ts)).toBe(false);
      ts += PRIVACY_LOCK_SHORT_COOLDOWN_MS + 1;
    }
    expect(await getPrivacyLockCooldownRemainingMs(ts - PRIVACY_LOCK_SHORT_COOLDOWN_MS - 1))
      .toBe(PRIVACY_LOCK_LONG_COOLDOWN_MS);

    // After long cooldown expires, valid password succeeds and clears attempt counter.
    const afterLong = ts + PRIVACY_LOCK_LONG_COOLDOWN_MS;
    expect(await unlockPrivacyMode('correct-99', afterLong)).toBe(true);
    expect(await db.localHandles.get(PRIVACY_LOCK_ATTEMPTS_HANDLE_ID)).toBeUndefined();
    expect(await getPrivacyLockCooldownRemainingMs(afterLong)).toBe(0);
  });

  it('keeps unlockPrivacyMode and getPrivacyLockStatus consistent if chrome.storage.session.set fails', async () => {
    const store = new Map<string, unknown>();
    vi.stubGlobal('chrome', {
      runtime: { id: extensionId, sendMessage: vi.fn(async () => ({ ok: true })) },
      storage: {
        session: {
          get: vi.fn(async (key: string) => (store.has(key) ? { [key]: store.get(key) } : {})),
          set: vi.fn(async () => { throw new Error('QUOTA_BYTES exceeded'); }),
          remove: vi.fn(async (key: string) => { store.delete(key); }),
        },
      },
    });

    await enablePrivacyLock('fallback-pw', 15, { iterations: 10_000, now: 10_000 });
    expect(await unlockPrivacyMode('fallback-pw', 20_000)).toBe(true);
    // Must read memory fallback consistently instead of returning unlocked=false.
    const status = await getPrivacyLockStatus(25_000);
    expect(status.unlocked).toBe(true);
    expect(status.unlockExpiresAt).toBe(20_000 + 15 * 60_000);

    await lockPrivacyMode();
    expect((await getPrivacyLockStatus(25_000)).unlocked).toBe(false);
  });
});

describe('B3: Background Privacy Lock enforcement (attachReading, Alt+S/save, notes, recent, open)', () => {
  it('blocks trashed/archived/active private item resurrection, toast title leak, reading-position pill, note writes, open & recent list while locked', async () => {
    const privateProj = await createProject('Top Secret Board');
    const publicProj = await createProject('Public Board');
    await setPrivateProject(privateProj.id, true);

    const meta = { summary: '', siteName: 'secret.example', coverUrl: '', faviconUrl: '' };
    const { item: activeSecret } = await savePageWithNote(
      { ...meta, url: 'https://secret.example/active', title: 'Private Custom Secret Title' },
      { handwrittenMd: 'CONFIDENTIAL_ACTIVE_NOTE', displayMode: 'text' },
      privateProj.id,
    );
    const { item: trashedSecret } = await savePageWithNote(
      { ...meta, url: 'https://secret.example/trashed', title: 'Trashed Secret Plan' },
      { handwrittenMd: 'CONFIDENTIAL_TRASHED_NOTE', displayMode: 'text' },
      privateProj.id,
    );
    await trashSavedPage(trashedSecret.id);

    const archivedSecret = await savePage(
      { ...meta, url: 'https://secret.example/archived', title: 'Archived Secret' },
      privateProj.id,
    );
    await archiveSavedPages([archivedSecret.id], true);

    const publicItem = await savePage(
      { ...meta, url: 'https://public.example/ok', title: 'Public Guide' },
      publicProj.id,
    );

    await enablePrivacyLock('bg-guard-pw', 15, { iterations: 10_000 });

    const trashedTab = { id: 101, windowId: 1, url: trashedSecret.url, title: 'Browser Tab Title', active: true, status: 'complete' } as chrome.tabs.Tab;
    const activeTab = { id: 102, windowId: 2, url: activeSecret.url, title: 'Generic Title', active: true, status: 'complete' } as chrome.tabs.Tab;
    const worker = setupBackgroundWorker([trashedTab, activeTab]);

    // 1. Alt+S / DOTMARK_SAVE_CURRENT on trashed private item MUST NOT resurrect item + note into public Inbox.
    const saveTrashedReply = await worker.sendMessage({
      type: 'DOTMARK_SAVE_CURRENT', tabId: trashedTab.id, windowId: trashedTab.windowId, url: trashedTab.url,
    });
    expect(saveTrashedReply).toEqual({ ok: false, error: 'CAPTURE_FAILED' });
    const stillTrashed = await db.items.get(trashedSecret.id);
    expect(stillTrashed?.deletedAt).not.toBeNull();
    expect(stillTrashed?.projectId).toBe(privateProj.id);

    // 2. Context-menu / Alt+S on active private tab MUST NOT leak private custom title in toast or move it.
    worker.triggerCommand('save-current', activeTab);
    await new Promise(resolve => setTimeout(resolve, 40));
    const scriptArgs = JSON.stringify(worker.executeScript.mock.calls);
    expect(scriptArgs).not.toContain('Private Custom Secret Title');

    // 3. Visiting an active locked private tab MUST NOT inject reading-position.js ("Continue reading" pill leak).
    worker.executeScript.mockClear();
    worker.triggerTabUpdated(activeTab.id!, { status: 'complete' }, activeTab);
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(worker.executeScript).not.toHaveBeenCalledWith(expect.objectContaining({ files: ['reading-position.js'] }));

    // 4. DOTMARK_SAVE_BOOKMARK on archived/trashed private URL is rejected without resurrecting.
    const bmSaveReply = await worker.sendMessage({
      type: 'DOTMARK_SAVE_BOOKMARK', url: archivedSecret.url, title: 'Archived', projectId: null,
    });
    expect(bmSaveReply).toEqual({ ok: false, error: 'CAPTURE_FAILED' });
    expect((await db.items.get(archivedSecret.id))?.archivedAt).not.toBeNull();

    // 5. DOTMARK_SAVE_NOTE & DOTMARK_CAPTURE_ANCHOR on locked private item are rejected.
    const saveNoteReply = await worker.sendMessage({
      type: 'DOTMARK_SAVE_NOTE', itemId: activeSecret.id, handwrittenMd: 'OVERWRITE', displayMode: 'text',
    });
    expect(saveNoteReply).toEqual({ ok: false, error: 'CAPTURE_FAILED' });
    expect((await getItemNote(activeSecret.id))?.handwrittenMd).toBe('CONFIDENTIAL_ACTIVE_NOTE');

    const anchorReply = await worker.sendMessage({
      type: 'DOTMARK_CAPTURE_ANCHOR', itemId: activeSecret.id, windowId: activeTab.windowId,
    });
    expect(anchorReply).toEqual({ ok: false, error: 'CAPTURE_FAILED' });

    // 6. DOTMARK_OPEN_ITEM & DOTMARK_OPEN_NOTE on locked private item are rejected.
    expect(await worker.sendMessage({ type: 'DOTMARK_OPEN_ITEM', itemId: activeSecret.id }))
      .toEqual({ ok: false, error: 'NO_WEB_PAGE' });
    expect(await worker.sendMessage({ type: 'DOTMARK_OPEN_NOTE', itemId: activeSecret.id, windowId: 2 }))
      .toEqual({ ok: false, error: 'NO_WEB_PAGE' });
    expect(worker.tabsCreate).not.toHaveBeenCalled();

    // 7. DOTMARK_LIST_RECENT filters out locked private items while keeping public items.
    const recentReply = await worker.sendMessage({ type: 'DOTMARK_LIST_RECENT' }) as { ok: true; data: Array<{ id: string }> };
    expect(recentReply.ok).toBe(true);
    expect(recentReply.data.map(i => i.id)).toEqual([publicItem.id]);

    // 8. After unlocking, DOTMARK_LIST_RECENT includes private item again and DOTMARK_OPEN_ITEM succeeds.
    expect(await unlockPrivacyMode('bg-guard-pw')).toBe(true);
    const unlockedRecent = await worker.sendMessage({ type: 'DOTMARK_LIST_RECENT' }) as { ok: true; data: Array<{ id: string }> };
    expect(unlockedRecent.data.map(i => i.id)).toContain(activeSecret.id);
    expect(unlockedRecent.data.map(i => i.id)).toContain(publicItem.id);
  });
});

describe('B4 + P5: Fail-closed usePrivacyLockStatus hydration & decoupled liveQuery without [tick] teardown', () => {
  it('starts fail-closed (locked=true, loaded=false) before async hydration and avoids re-querying IDB on session storage changes or non-expired focus', async () => {
    const { container } = setupDom('en');
    const sessionMock = createSessionStorageMock();
    vi.stubGlobal('chrome', {
      runtime: { id: extensionId, sendMessage: vi.fn(async () => ({ ok: true })), onMessage: noopEvent() },
      storage: { session: sessionMock.session, onChanged: sessionMock.onChanged },
    });
    await enablePrivacyLock('hook-pw', 15, { iterations: 10_000 });

    const observed: Array<{ locked: boolean; loaded: boolean; enabled: boolean; unlocked: boolean }> = [];
    function Probe() {
      const { status, locked, loaded } = usePrivacyLockStatus();
      observed.push({ locked, loaded, enabled: status.enabled, unlocked: status.unlocked });
      return createElement('div', { 'data-locked': String(locked), 'data-loaded': String(loaded) });
    }

    const secretGetSpy = vi.spyOn(db.localSecrets, 'get');
    const root = createRoot(container);
    try {
      await act(async () => root.render(createElement(Probe)));
      // Very first synchronous render MUST be fail-closed (locked=true, loaded=false).
      expect(observed[0]).toEqual({ locked: true, loaded: false, enabled: false, unlocked: false });

      await waitForUi(() => {
        expect(observed.at(-1)).toEqual({ locked: true, loaded: true, enabled: true, unlocked: false });
      });

      const idbReadsAfterHydration = secretGetSpy.mock.calls.length;

      // Unlocking via session storage change updates hook instantaneously without tearing down Dexie liveQuery.
      await act(async () => {
        await sessionMock.session.set({ [PRIVACY_UNLOCK_UNTIL_STORAGE_KEY]: Date.now() + 10 * 60_000 });
      });
      await waitForUi(() => {
        expect(observed.at(-1)?.unlocked).toBe(true);
        expect(observed.at(-1)?.locked).toBe(false);
      });

      // Focusing window before expiry does NOT hit IndexedDB again.
      await act(async () => {
        window.dispatchEvent(new window.Event('focus'));
      });
      await flushUi(3);
      expect(secretGetSpy.mock.calls.length).toBe(idbReadsAfterHydration);
    } finally {
      await act(async () => root.unmount());
    }
  });
});

describe('B6 + P3: Private bookmark trash recovery folder, O(depth) ancestor check & fail-closed privacy read', () => {
  it('recreates a private recovery folder (marked private before inserting bookmarks) when restoring isPrivate trashed bookmarks whose parent was deleted', async () => {
    const localStore: Record<string, unknown> = {};
    const bar: chrome.bookmarks.BookmarkTreeNode = {
      id: '1', title: 'Bookmarks Bar', folderType: 'bookmarks-bar', children: [], syncing: false,
    };
    const createOrder: string[] = [];
    let nextId = 100;
    const create = vi.fn(async (details: chrome.bookmarks.CreateDetails): Promise<chrome.bookmarks.BookmarkTreeNode> => {
      const id = `new-${nextId++}`;
      createOrder.push(`${details.url ? 'bm' : 'folder'}:${details.parentId}:${details.title ?? ''}`);
      return { id, parentId: details.parentId, title: details.title ?? '', url: details.url, syncing: false };
    });

    vi.stubGlobal('chrome', {
      storage: {
        local: {
          get: vi.fn(async (key: string) => ({ [key]: localStore[key] })),
          set: vi.fn(async (items: Record<string, unknown>) => { Object.assign(localStore, items); }),
        },
      },
      bookmarks: {
        get: vi.fn(async () => { throw new Error('deleted parent'); }),
        getTree: vi.fn(async () => [{ id: '0', title: '', children: [bar], syncing: false }]),
        getChildren: vi.fn(async () => []),
        create,
        remove: vi.fn(async () => {}),
        removeTree: vi.fn(async () => {}),
      },
    });

    const [a, b] = await recordTrashedBookmarks([
      { id: 'bm-p1', parentId: 'deleted-secret-dir', parentTitle: 'Secret Vault', title: 'Bank', url: 'https://bank.example/', isPrivate: true },
      { id: 'bm-p2', parentId: 'deleted-secret-dir', parentTitle: 'Secret Vault', title: 'Taxes', url: 'https://tax.example/', isPrivate: true },
    ], 50_000);

    const restored = await restoreTrashedBookmarks([a!.id, b!.id]);
    expect(restored).toHaveLength(2);
    // Both restored into ONE recreated private folder (new-100), NEVER directly onto Bookmarks Bar ('1').
    expect(restored[0]?.parentId).toBe('new-100');
    expect(restored[1]?.parentId).toBe('new-100');
    expect(createOrder).toEqual([
      'folder:1:Secret Vault',
      'bm:new-100:Bank',
      'bm:new-100:Taxes',
    ]);
    expect(await getPrivateBookmarkFolderIds()).toContain('new-100');
  });

  it('uses O(depth) chrome.bookmarks.get ancestor walk instead of getTree() on public bookmark delete and fails closed on IDB errors', async () => {
    const localStore: Record<string, unknown> = {};
    await setPrivateBookmarkFolder('f-priv', true);

    const nodes = new Map<string, chrome.bookmarks.BookmarkTreeNode>([
      ['1', { id: '1', parentId: '0', title: 'Bar', syncing: false }],
      ['f-pub', { id: 'f-pub', parentId: '1', title: 'Public', syncing: false }],
      ['f-priv', { id: 'f-priv', parentId: '1', title: 'Private', syncing: false }],
      ['f-priv-child', { id: 'f-priv-child', parentId: 'f-priv', title: 'Nested', syncing: false }],
    ]);
    const get = vi.fn(async (id: string) => {
      const found = nodes.get(id);
      if (!found) throw new Error('missing');
      return [found];
    });
    const getTree = vi.fn(async () => []);
    const remove = vi.fn(async () => {});

    vi.stubGlobal('chrome', {
      storage: {
        local: {
          get: vi.fn(async (key: string) => ({ [key]: localStore[key] })),
          set: vi.fn(async (items: Record<string, unknown>) => { Object.assign(localStore, items); }),
        },
      },
      bookmarks: { get, getTree, remove },
    });

    // Public bookmark deletion walks up via bookmarks.get() and NEVER calls getTree().
    const pubTrashed = await trashBrowserBookmark({
      id: 'bm-1', parentId: 'f-pub', parentTitle: 'Public', title: 'Docs', url: 'https://docs.example/',
    }, 10_000);
    expect(pubTrashed?.isPrivate).toBeUndefined();
    expect(getTree).not.toHaveBeenCalled();
    expect(get).toHaveBeenCalledWith('f-pub');

    // Nested private bookmark deletion detects private ancestor via bookmarks.get() without getTree().
    const privTrashed = await trashBrowserBookmark({
      id: 'bm-2', parentId: 'f-priv-child', parentTitle: 'Nested', title: 'Vault', url: 'https://vault.example/',
    }, 11_000);
    expect(privTrashed?.isPrivate).toBe(true);
    expect(getTree).not.toHaveBeenCalled();

    // Fail-closed: if reading private folder IDs from IndexedDB fails, trashBrowserBookmark rejects instead of treating as public.
    vi.spyOn(db.localHandles, 'get').mockRejectedValueOnce(new Error('IDB read failed'));
    await expect(trashBrowserBookmark({
      id: 'bm-3', parentId: 'f-priv-child', parentTitle: 'Nested', title: 'Secret', url: 'https://secret.example/',
    }, 12_000)).rejects.toThrow('IDB read failed');
    expect(remove).toHaveBeenCalledTimes(2);
    expect(localStore[bookmarkTrashStorageKey]).toBeDefined();
  });
});

describe('B7 + P1: update.ts readyToReload preservation, 4-part CRX version normalization, CORS guard & zero-write focus', () => {
  it('preserves readyToReload=true when requestUpdateCheck resolves after onUpdateAvailable and normalizes 4-part CRX versions', async () => {
    // 1. onUpdateAvailable records readyToReload=true for 4-part manifest version "1.4.3.0".
    await recordStoreUpdateAvailable('1.5.0.0', {
      store: 'chrome',
      runningVersion: '1.4.3.0',
      now: 1_000,
      readyToReload: true,
    });
    expect(await getAvailableUpdate({ runningVersion: '1.4.3' })).toMatchObject({
      store: 'chrome',
      currentVersion: '1.4.3',
      nextVersion: '1.5.0',
      readyToReload: true,
    });

    // 2. Subsequent recordStoreUpdateAvailable with readyToReload=false for same version MUST NOT downgrade readyToReload!
    const afterRace = await recordStoreUpdateAvailable('1.5.0', {
      store: 'chrome',
      runningVersion: '1.4.3',
      now: 2_000,
      readyToReload: false,
    });
    expect(afterRace.readyToReload).toBe(true);
    expect((await getAvailableUpdate({ runningVersion: '1.4.3.0' }))?.readyToReload).toBe(true);
  });

  it('skips non-CORS direct store fetch when host permission is not granted', async () => {
    vi.stubGlobal('chrome', {
      permissions: { contains: vi.fn(async () => false) },
    });
    const fetchSpy = vi.fn(async () => new Response('', { status: 200 })) as unknown as typeof fetch;

    const result = await checkStoreUpdate({
      store: 'chrome',
      runningVersion: '1.4.18',
      requestUpdateCheck: async () => ({ status: 'throttled' }),
      fetchImpl: fetchSpy,
    });
    expect(result).toEqual({
      status: 'store_throttled',
      store: 'chrome',
      currentVersion: '1.4.18',
      storeUrl: CHROME_WEB_STORE_URL,
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('performs zero IDB writes and at most one getSelf() call in detectAvailableUpdate on focus (github & store cooldown)', async () => {
    const deleteSpy = vi.spyOn(db.localHandles, 'delete');
    const bulkDeleteSpy = vi.spyOn(db.localHandles, 'bulkDelete');
    const putSpy = vi.spyOn(db.localHandles, 'put');

    // Community / unpacked build: 0 writes and 1 getSelf() call.
    const devGetSelf = vi.fn(async () => ({ installType: 'development' }));
    expect(await detectAvailableUpdate({
      runningVersion: '1.4.18',
      now: 1_000,
      getSelf: devGetSelf,
    })).toBeNull();
    expect(devGetSelf).toHaveBeenCalledTimes(1);
    expect(deleteSpy).not.toHaveBeenCalled();
    expect(bulkDeleteSpy).not.toHaveBeenCalled();
    expect(putSpy).not.toHaveBeenCalled();

    // Store build: first call writes cooldown timestamp; repeated focus calls during cooldown do 0 writes & 1 getSelf() each.
    const storeGetSelf = vi.fn(async () => ({ installType: 'normal' }));
    const reqCheck = vi.fn(async () => ({ status: 'no_update' as const }));
    const t0 = 1_700_000_000_000;
    await detectAvailableUpdate({
      store: 'chrome',
      runningVersion: '1.4.18',
      now: t0,
      getSelf: storeGetSelf,
      requestUpdateCheck: reqCheck,
    });
    expect(storeGetSelf).toHaveBeenCalledTimes(1);

    deleteSpy.mockClear();
    bulkDeleteSpy.mockClear();
    putSpy.mockClear();
    storeGetSelf.mockClear();

    expect(await detectAvailableUpdate({
      store: 'chrome',
      runningVersion: '1.4.18',
      now: t0 + STORE_UPDATE_COOLDOWN_MS - 1_000,
      getSelf: storeGetSelf,
      requestUpdateCheck: reqCheck,
    })).toBeNull();
    expect(storeGetSelf).toHaveBeenCalledTimes(1);
    expect(deleteSpy).not.toHaveBeenCalled();
    expect(bulkDeleteSpy).not.toHaveBeenCalled();
    expect(putSpy).not.toHaveBeenCalled();

    // clearAvailableUpdate on empty table also performs 0 writes.
    await clearAvailableUpdate();
    expect(deleteSpy).not.toHaveBeenCalled();
    expect(bulkDeleteSpy).not.toHaveBeenCalled();
  });
});

describe('B10 + P2: Omnibox cached PrivacyLockStatus (0 IDB reads per keystroke) & fail-closed privacy IDs', () => {
  it('uses cached lock status with 0 IDB reads across keystrokes and reacts to lock/unlock without rebuilding index', async () => {
    const privateProject = await createProject('Private');
    const publicProject = await createProject('Public');
    await setPrivateProject(privateProject.id, true);
    const meta = { summary: '', siteName: 'example.org', coverUrl: '', faviconUrl: '' };
    const secretItem = await savePage({ ...meta, url: 'https://priv.example/doc', title: 'Alpha Secret' }, privateProject.id);
    const publicItem = await savePage({ ...meta, url: 'https://pub.example/doc', title: 'Alpha Public' }, publicProject.id);
    await enablePrivacyLock('omni-perf-pw', 15, { iterations: 10_000 });

    beginOmniboxSession();
    // First keystroke warms index and lock status cache.
    expect((await searchLibrary('a')).map(i => i.id)).toEqual([publicItem.id]);

    const itemsFilterSpy = vi.spyOn(db.items, 'filter');
    const secretsGetSpy = vi.spyOn(db.localSecrets, 'get');
    const handlesGetSpy = vi.spyOn(db.localHandles, 'get');

    // Subsequent keystrokes during session perform ZERO IndexedDB reads.
    expect((await searchLibrary('al')).map(i => i.id)).toEqual([publicItem.id]);
    expect((await searchLibrary('alp')).map(i => i.id)).toEqual([publicItem.id]);
    expect((await searchLibrary('alpha')).map(i => i.id)).toEqual([publicItem.id]);
    expect(itemsFilterSpy).not.toHaveBeenCalled();
    expect(secretsGetSpy).not.toHaveBeenCalled();
    expect(handlesGetSpy).not.toHaveBeenCalled();

    // Unlocking updates lock status cache without forcing a full items index rebuild.
    expect(await unlockPrivacyMode('omni-perf-pw')).toBe(true);
    itemsFilterSpy.mockClear();
    const unlockedIds = (await searchLibrary('alpha')).map(i => i.id);
    expect(unlockedIds).toContain(secretItem.id);
    expect(unlockedIds).toContain(publicItem.id);
    expect(itemsFilterSpy).not.toHaveBeenCalled();

    // invalidateOmniboxPrivacyStatus forces fresh lock check without dropping cachedIndex.
    invalidateOmniboxPrivacyStatus();
    expect((await searchLibrary('alpha')).map(i => i.id)).toContain(secretItem.id);
    expect(itemsFilterSpy).not.toHaveBeenCalled();

    // Toggling project privacy in db.localHandles DOES invalidate cachedIndex so newly-private items hide when locked.
    await setPrivateProject(publicProject.id, true);
    await lockPrivacyMode();
    expect((await searchLibrary('alpha')).map(i => i.id)).toEqual([]);
    expect(itemsFilterSpy).toHaveBeenCalledTimes(1);
    endOmniboxSession();
  });

  it('fails closed when getPrivateProjectIds rejects in searchLibrary and isItemBlockedByPrivacyLock', async () => {
    const privateProject = await createProject('Private FailClosed');
    await setPrivateProject(privateProject.id, true);
    const item = await savePage({
      url: 'https://failclosed.example/', title: 'Secret Doc', summary: '', siteName: 'failclosed.example', coverUrl: '', faviconUrl: '',
    }, privateProject.id);
    await enablePrivacyLock('fc-pass', 15, { iterations: 10_000 });

    vi.spyOn(db.localHandles, 'get').mockRejectedValue(new Error('IDB offline'));
    expect(await isItemBlockedByPrivacyLock(item)).toBe(true);
    await expect(searchLibrary('Secret')).rejects.toThrow('IDB offline');
  });

  it('does not clobber cached omnibox index when PRIVACY_LOCK_CHANGED_MESSAGE arrives in background', async () => {
    const worker = setupBackgroundWorker([]);
    const privateProject = await createProject('Vault');
    await setPrivateProject(privateProject.id, true);
    const publicItem = await savePage({
      url: 'https://pub.example/x', title: 'Searchable Item', summary: '', siteName: 'pub.example', coverUrl: '', faviconUrl: '',
    }, null);
    await enablePrivacyLock('msg-pw', 15, { iterations: 10_000 });

    beginOmniboxSession();
    expect((await searchLibrary('Searchable')).map(i => i.id)).toEqual([publicItem.id]);

    const itemsFilterSpy = vi.spyOn(db.items, 'filter');
    const reply = await worker.sendMessage({ type: PRIVACY_LOCK_CHANGED_MESSAGE });
    expect(reply).toEqual({ ok: true, data: { updated: true } });

    expect((await searchLibrary('Searchable')).map(i => i.id)).toEqual([publicItem.id]);
    expect(itemsFilterSpy).not.toHaveBeenCalled();
  });
});

describe('S4 & B11: handle-ids.ts parity and publish-stores.yml hardening', () => {
  it('exports identical AI handle ID constants from zero-dependency src/core/db/handle-ids.ts', () => {
    expect(AI_BOARD_LENS_CACHE_HANDLE_ID).toBe(LENS_BOARD_CACHE_ID);
    expect(AI_BOOKMARK_LENS_CACHE_HANDLE_ID).toBe(LENS_BM_CACHE_ID);
    expect(AI_BOOKMARK_CONSENT_HANDLE_ID).toBe(LENS_BM_CONSENT_ID);
    expect(AI_PRIVATE_PROJECTS_HANDLE_ID).toBe(LENS_PRIVATE_PROJ_ID);
    expect(AI_PRIVATE_BOOKMARK_FOLDERS_HANDLE_ID).toBe(LENS_PRIVATE_BM_ID);
  });

  it('guards publish-stores.yml against pre-releases, restores dry-run/draft status, and binds tag/paths via env', () => {
    const workflow = readFileSync(resolve(import.meta.dirname, '../.github/workflows/publish-stores.yml'), 'utf8');
    // Both store publish jobs exclude prereleases.
    expect(workflow.match(/!github\.event\.release\.prerelease/g)?.length).toBe(2);
    // Dry-run and draft status summaries are restored.
    expect(workflow).toContain('status=dry-run passed (API v2)');
    expect(workflow).toContain('status=uploaded draft (API v2)');
    expect(workflow).toContain('status=dry-run passed (API v1.1)');
    expect(workflow).toContain('status=uploaded draft (API v1.1)');
    expect(workflow).toContain('status=dry-run passed');
    expect(workflow).toContain('status=uploaded draft');
    // No raw shell interpolation of github.event.release.tag_name inside run commands.
    expect(workflow).not.toMatch(/gh release upload "\$\{\{ github\.event\.release\.tag_name \}\}"/);
    expect(workflow).not.toMatch(/TAG="\$\{\{ github\.event\.release\.tag_name \}\}"/);
  });
});
