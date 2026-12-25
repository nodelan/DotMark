import 'fake-indexeddb/auto';
import { parseHTML } from 'linkedom';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { beginOmniboxSession, endOmniboxSession, searchLibrary } from '../src/background/omnibox';
import { setPrivateBookmarkFolder, setPrivateProject } from '../src/core/ai';
import {
  bookmarkTrashStorageKey, recordTrashedBookmarks, trashBrowserBookmark,
} from '../src/core/bookmark-trash';
import { db } from '../src/core/db/database';
import {
  changeSettings, createProject, exportLibraryData, getBoardSyncSnapshot,
  getPrivacyLockSecret, getSettings, savePage, savePageWithNote, setSavedPagesDashboard, trashSavedPage,
} from '../src/core/db/library';
import { SUPPORTED_LANGUAGES } from '../src/core/db/types';
import { noteSplitTabsStorageKey } from '../src/core/note-split';
import {
  changePrivacyPassword, constantTimeEqual, disablePrivacyLock, enablePrivacyLock,
  filterVisibleBoardItems, filterVisibleTrashedBookmarks, getPrivacyLockStatus, hashPrivacyPassword,
  isBookmarkFolderLocked, isPrivateContentLocked, isProjectLocked, isTrashedBookmarkLocked,
  lockPrivacyMode, PRIVACY_LOCK_CHANGED_MESSAGE, PRIVACY_LOCK_CONFIG_HANDLE_ID,
  PRIVACY_LOCK_ITERATIONS, PRIVACY_LOCK_SECRET_ID, PRIVACY_UNLOCK_UNTIL_STORAGE_KEY,
  resetPrivacyLockSessionMemory, setPrivacyAutoLockMinutes, stripLockedPrivateBookmarkNodes,
  unlockPrivacyMode, verifyPrivacyPassword,
} from '../src/core/privacy-lock';
import { exportDotMarkJson } from '../src/core/sync/transfer';
import { Board } from '../src/ui/board';
import { BoardBookmarkDragProvider } from '../src/ui/browser-bookmarks';
import { Collection } from '../src/ui/collection';
import { privacyLockMessages } from '../src/ui/privacy-lock-messages';
import { SettingsPage } from '../src/ui/settings-page';

afterEach(async () => {
  endOmniboxSession();
  resetPrivacyLockSessionMemory();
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
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const noopEvent = () => ({ addListener: vi.fn(), removeListener: vi.fn() });

function createSessionStorageMock() {
  const store = new Map<string, unknown>();
  const listeners = new Set<(changes: Record<string, chrome.storage.StorageChange>, area: string) => void>();
  return {
    store,
    session: {
      get: vi.fn(async (keys?: string | string[] | Record<string, unknown> | null) => {
        if (typeof keys === 'string') {
          return store.has(keys) ? { [keys]: store.get(keys) } : {};
        }
        const out: Record<string, unknown> = {};
        for (const [k, v] of store.entries()) out[k] = v;
        return out;
      }),
      set: vi.fn(async (items: Record<string, unknown>) => {
        const changes: Record<string, chrome.storage.StorageChange> = {};
        for (const [k, v] of Object.entries(items)) {
          const oldValue = store.get(k);
          store.set(k, v);
          changes[k] = { oldValue, newValue: v };
        }
        for (const fn of listeners) fn(changes, 'session');
      }),
      remove: vi.fn(async (keys: string | string[]) => {
        const list = Array.isArray(keys) ? keys : [keys];
        const changes: Record<string, chrome.storage.StorageChange> = {};
        for (const k of list) {
          if (store.has(k)) {
            const oldValue = store.get(k);
            store.delete(k);
            changes[k] = { oldValue, newValue: undefined };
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

function setupDom(lang: 'en' | 'zh-CN' = 'zh-CN') {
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
  if (!window.HTMLElement.prototype.scrollIntoView) {
    window.HTMLElement.prototype.scrollIntoView = () => {};
  }
  const InputProto = (window as unknown as { HTMLInputElement?: { prototype: Record<string, unknown> } }).HTMLInputElement?.prototype
    ?? window.HTMLElement.prototype as unknown as Record<string, unknown>;
  InputProto.select ??= () => {};
  const DialogProto = (window as unknown as { HTMLDialogElement?: { prototype: Record<string, unknown> } }).HTMLDialogElement?.prototype
    ?? window.HTMLElement.prototype as unknown as Record<string, unknown>;
  DialogProto.showModal ??= function showModal(this: HTMLElement) { this.setAttribute('open', ''); };
  DialogProto.close ??= function close(this: HTMLElement) { this.removeAttribute('open'); };
  return { document, window, container: document.getElementById('root')! };
}

async function flushUi(ticks = 8) {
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

async function setInputValue(window: { Event: typeof Event }, input: HTMLInputElement, value: string) {
  input.value = value;
  const propsKey = Object.keys(input).find(key => key.startsWith('__reactProps$'));
  const props = propsKey
    ? (input as unknown as Record<string, { onChange?: (e: { currentTarget: HTMLInputElement; target: HTMLInputElement }) => void }>)[propsKey]
    : undefined;
  await act(async () => {
    if (props?.onChange) props.onChange({ currentTarget: input, target: input });
    else input.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
}

async function submitForm(window: { Event: typeof Event }, form: HTMLFormElement) {
  await act(async () => {
    form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  });
}

describe('privacy lock core (PBKDF2-SHA256, session state, local-only isolation)', () => {
  it('hashes passwords with PBKDF2-SHA256 (250k default iterations, unique 16-byte salt) and constant-time verifies', async () => {
    const credA = await hashPrivacyPassword('my-secret-pass');
    const credB = await hashPrivacyPassword('my-secret-pass', { iterations: 10_000 });
    const credC = await hashPrivacyPassword('my-secret-pass', { iterations: 10_000 });

    expect(credA.iterations).toBe(PRIVACY_LOCK_ITERATIONS);
    expect(Buffer.from(credA.saltB64, 'base64').byteLength).toBe(16);
    expect(Buffer.from(credA.hashB64, 'base64').byteLength).toBe(32);
    expect(credB.saltB64).not.toBe(credC.saltB64);
    expect(credB.hashB64).not.toBe(credC.hashB64);

    expect(await verifyPrivacyPassword('my-secret-pass', credA)).toBe(true);
    expect(await verifyPrivacyPassword('wrong-password', credA)).toBe(false);
    expect(await verifyPrivacyPassword('', credA)).toBe(false);

    // Constant-time helper checks
    expect(constantTimeEqual(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 3]))).toBe(true);
    expect(constantTimeEqual(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 4]))).toBe(false);
    expect(constantTimeEqual(new Uint8Array([1, 2]), new Uint8Array([1, 2, 3]))).toBe(false);

    // Enforces minimum length >= 4 chars and rejects whitespace-only passwords
    await expect(hashPrivacyPassword('123')).rejects.toThrow('PRIVACY_LOCK_PASSWORD_TOO_SHORT');
    await expect(hashPrivacyPassword('    ')).rejects.toThrow('PRIVACY_LOCK_PASSWORD_TOO_SHORT');
  });

  it('manages enable, unlock, wrong password rejection, change password, disable, timeout expiry, and immediate re-lock', async () => {
    const sessionMock = createSessionStorageMock();
    const sendMessage = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal('chrome', {
      storage: { session: sessionMock.session, onChanged: sessionMock.onChanged },
      runtime: { id: 'ext-privacy-test', sendMessage },
    });

    const initial = await getPrivacyLockStatus(1_000);
    expect(initial).toEqual({
      enabled: false,
      hasPassword: false,
      unlocked: false,
      unlockExpiresAt: null,
      autoLockMinutes: 15,
    });
    expect(isPrivateContentLocked(initial)).toBe(false);

    // Enable privacy lock with 5 min timeout
    const enabled = await enablePrivacyLock('alpha-99', 5, { iterations: 10_000, now: 1_000 });
    expect(enabled).toEqual({
      enabled: true,
      hasPassword: true,
      unlocked: false,
      unlockExpiresAt: null,
      autoLockMinutes: 5,
    });
    expect(isPrivateContentLocked(enabled)).toBe(true);
    expect(sendMessage).toHaveBeenCalledWith({ type: PRIVACY_LOCK_CHANGED_MESSAGE });

    // Stored strictly in localSecrets & localHandles with zero plaintext
    const secret = await getPrivacyLockSecret();
    expect(secret?.id).toBe(PRIVACY_LOCK_SECRET_ID);
    expect(JSON.stringify(secret)).not.toContain('alpha-99');
    const handle = await db.localHandles.get(PRIVACY_LOCK_CONFIG_HANDLE_ID);
    expect(handle?.value).toBe(JSON.stringify({ enabled: true, autoLockMinutes: 5 }));

    // Wrong password rejected
    expect(await unlockPrivacyMode('wrong-pass', 2_000)).toBe(false);
    expect(isPrivateContentLocked(await getPrivacyLockStatus(2_000))).toBe(true);

    // Changing auto-lock timeout while locked is rejected (Finding #7 core guard)
    await expect(setPrivacyAutoLockMinutes(0, 2_000)).rejects.toThrow('PRIVACY_LOCK_LOCKED');
    expect((await getPrivacyLockStatus(2_000)).autoLockMinutes).toBe(5);

    // Correct password unlocks for 5 minutes and persists to chrome.storage.session
    const t0 = 100_000;
    expect(await unlockPrivacyMode('alpha-99', t0)).toBe(true);
    expect(sessionMock.store.get(PRIVACY_UNLOCK_UNTIL_STORAGE_KEY)).toBe(t0 + 5 * 60_000);

    const unlockedStatus = await getPrivacyLockStatus(t0 + 4 * 60_000);
    expect(unlockedStatus.unlocked).toBe(true);
    expect(unlockedStatus.unlockExpiresAt).toBe(t0 + 5 * 60_000);
    expect(isPrivateContentLocked(unlockedStatus)).toBe(false);

    // Auto-lock expiration after 5 minutes
    const expiredStatus = await getPrivacyLockStatus(t0 + 5 * 60_000);
    expect(expiredStatus.unlocked).toBe(false);
    expect(expiredStatus.unlockExpiresAt).toBeNull();
    expect(isPrivateContentLocked(expiredStatus)).toBe(true);

    // Re-unlock and switch to "Until browser closes" (0 minutes)
    expect(await unlockPrivacyMode('alpha-99', t0 + 6 * 60_000)).toBe(true);
    const sessionLong = await setPrivacyAutoLockMinutes(0, t0 + 6 * 60_000);
    expect(sessionLong.autoLockMinutes).toBe(0);
    expect(sessionLong.unlocked).toBe(true);
    expect(sessionLong.unlockExpiresAt).toBeNull();
    // Still unlocked far in the future until browser closes or explicit lock
    expect((await getPrivacyLockStatus(t0 + 10 * 24 * 60 * 60_000)).unlocked).toBe(true);

    // Immediate re-lock clears session storage
    await lockPrivacyMode();
    expect(sessionMock.store.has(PRIVACY_UNLOCK_UNTIL_STORAGE_KEY)).toBe(false);
    expect(isPrivateContentLocked(await getPrivacyLockStatus(t0 + 7 * 60_000))).toBe(true);

    // Changing password requires verifying current password
    await expect(changePrivacyPassword('wrong-current', 'beta-88', { iterations: 10_000 }))
      .rejects.toThrow('PRIVACY_LOCK_WRONG_PASSWORD');
    await expect(changePrivacyPassword('alpha-99', '12', { iterations: 10_000 }))
      .rejects.toThrow('PRIVACY_LOCK_PASSWORD_TOO_SHORT');

    const changed = await changePrivacyPassword('alpha-99', 'beta-88', { iterations: 10_000 });
    expect(changed.enabled).toBe(true);
    expect(changed.unlocked).toBe(false);
    expect(await unlockPrivacyMode('alpha-99')).toBe(false);
    expect(await unlockPrivacyMode('beta-88')).toBe(true);

    // Disabling requires verifying current password and removes credential
    await expect(disablePrivacyLock('alpha-99')).rejects.toThrow('PRIVACY_LOCK_WRONG_PASSWORD');
    const disabled = await disablePrivacyLock('beta-88');
    expect(disabled.enabled).toBe(false);
    expect(disabled.hasPassword).toBe(false);
    expect(disabled.unlocked).toBe(false);
    expect(await getPrivacyLockSecret()).toBeUndefined();
    expect(sessionMock.store.has(PRIVACY_UNLOCK_UNTIL_STORAGE_KEY)).toBe(false);
  });

  it('works with in-memory session fallback when chrome.storage.session is unavailable', async () => {
    await enablePrivacyLock('fallback-42', 15, { iterations: 10_000, now: 1_000 });
    expect(isPrivateContentLocked(await getPrivacyLockStatus(1_000))).toBe(true);
    expect(await unlockPrivacyMode('fallback-42', 10_000)).toBe(true);
    expect(isPrivateContentLocked(await getPrivacyLockStatus(10_000 + 60_000))).toBe(false);
    expect(isPrivateContentLocked(await getPrivacyLockStatus(10_000 + 15 * 60_000))).toBe(true);
    expect(await unlockPrivacyMode('fallback-42', 20_000)).toBe(true);
    await lockPrivacyMode();
    expect(isPrivateContentLocked(await getPrivacyLockStatus(20_000))).toBe(true);
  });

  it('strictly isolates privacy credentials & config from exportLibraryData, exportDotMarkJson, sync snapshots, and settings', async () => {
    await enablePrivacyLock('ultra-secret-pw', 30, { iterations: 10_000 });
    const project = await createProject('Vault');
    await savePage({
      url: 'https://example.org/doc',
      title: 'Doc',
      summary: 'Notes',
      siteName: 'example.org',
      coverUrl: '',
      faviconUrl: '',
    }, project.id);

    const secret = await getPrivacyLockSecret();
    expect(secret).toBeDefined();

    const [exportedLib, exportedJson, syncSnapshot, settings] = await Promise.all([
      exportLibraryData({ includePreferences: true, includeNotes: true }),
      exportDotMarkJson({ includePreferences: true, includeNotes: true }),
      getBoardSyncSnapshot(),
      getSettings(),
    ]);

    for (const payload of [exportedLib, exportedJson, syncSnapshot, settings]) {
      const serialized = JSON.stringify(payload);
      expect(serialized).not.toContain('ultra-secret-pw');
      expect(serialized).not.toContain(secret!.saltB64);
      expect(serialized).not.toContain(secret!.hashB64);
      expect(serialized).not.toContain(PRIVACY_LOCK_SECRET_ID);
      expect(serialized).not.toContain(PRIVACY_LOCK_CONFIG_HANDLE_ID);
    }
  });

  it('provides accurate anti-leakage filtering helpers for board items and bookmark trees', () => {
    const privateProjects = new Set(['p-priv']);
    const items = [
      { id: 'i1', projectId: 'p-priv' },
      { id: 'i2', projectId: 'p-pub' },
      { id: 'i3', projectId: null },
    ];
    expect(isProjectLocked('p-priv', privateProjects, true)).toBe(true);
    expect(isProjectLocked('p-priv', privateProjects, false)).toBe(false);
    expect(isProjectLocked('p-pub', privateProjects, true)).toBe(false);
    expect(filterVisibleBoardItems(items, privateProjects, true).map(i => i.id)).toEqual(['i2', 'i3']);
    expect(filterVisibleBoardItems(items, privateProjects, false).map(i => i.id)).toEqual(['i1', 'i2', 'i3']);

    const roots: chrome.bookmarks.BookmarkTreeNode[] = [
      {
        id: '1',
        title: 'Bookmarks Bar',
        folderType: 'bookmarks-bar',
        syncing: false,
        children: [
          {
            id: 'f-priv',
            parentId: '1',
            title: 'Private Docs',
            syncing: false,
            children: [
              {
                id: 'f-priv-child',
                parentId: 'f-priv',
                title: 'Nested Secret',
                syncing: false,
                children: [
                  { id: 'bm-secret', parentId: 'f-priv-child', title: 'Bank Login', url: 'https://bank.example', syncing: false },
                ],
              },
            ],
          },
          {
            id: 'f-pub',
            parentId: '1',
            title: 'Public',
            syncing: false,
            children: [
              { id: 'bm-pub', parentId: 'f-pub', title: 'MDN', url: 'https://mdn.example', syncing: false },
            ],
          },
        ],
      },
    ];
    const privateFolders = new Set(['f-priv']);
    expect(isBookmarkFolderLocked(roots, 'f-priv', privateFolders, true)).toBe(true);
    expect(isBookmarkFolderLocked(roots, 'f-priv-child', privateFolders, true)).toBe(true);
    expect(isBookmarkFolderLocked(roots, 'f-pub', privateFolders, true)).toBe(false);
    expect(isBookmarkFolderLocked(roots, 'f-priv', privateFolders, false)).toBe(false);

    const stripped = stripLockedPrivateBookmarkNodes(roots, privateFolders, true);
    expect(JSON.stringify(stripped)).not.toContain('Private Docs');
    expect(JSON.stringify(stripped)).not.toContain('Nested Secret');
    expect(JSON.stringify(stripped)).not.toContain('Bank Login');
    expect(JSON.stringify(stripped)).toContain('MDN');
  });

  it('maintains complete 4-language parity for privacyLockMessages (zh-CN / en / ja / es)', () => {
    const baseKeys = Object.keys(privacyLockMessages.en).sort();
    for (const lang of SUPPORTED_LANGUAGES) {
      const table = privacyLockMessages[lang] as Record<string, unknown>;
      expect(Object.keys(table).sort()).toEqual(baseKeys);
      for (const key of baseKeys) {
        const baseVal = (privacyLockMessages.en as Record<string, unknown>)[key];
        const val = table[key];
        expect(typeof val).toBe(typeof baseVal);
        if (typeof val === 'string') {
          expect(val.trim().length).toBeGreaterThan(0);
        } else if (typeof val === 'function') {
          expect((val as (s: string) => string)('Vault').trim().length).toBeGreaterThan(0);
        } else if (typeof val === 'object' && val !== null) {
          expect(Object.keys(val as Record<string, unknown>).sort())
            .toEqual(Object.keys(baseVal as Record<string, unknown>).sort());
        }
      }
    }
    expect(privacyLockMessages['zh-CN'].unlockAction).toBe('解锁');
    expect(privacyLockMessages.en.unlockAction).toBe('Unlock');
    expect(privacyLockMessages.ja.unlockAction).toBe('ロック解除');
    expect(privacyLockMessages.es.unlockAction).toBe('Desbloquear');
  });
});

describe('omnibox privacy lock anti-leakage', () => {
  it('excludes private board items from dm search suggestions while locked and restores them upon unlock', async () => {
    const privateProject = await createProject('Secret Vault');
    const publicProject = await createProject('Work');
    await setPrivateProject(privateProject.id, true);

    const meta = { summary: '', siteName: 'example.org', coverUrl: '', faviconUrl: '' };
    const secretItem = await savePage({ ...meta, url: 'https://vault.example/tax', title: 'Confidential Tax Return' }, privateProject.id);
    const publicItem = await savePage({ ...meta, url: 'https://work.example/tax', title: 'Public Tax Guide' }, publicProject.id);

    await enablePrivacyLock('omni-pass', 15, { iterations: 10_000 });

    beginOmniboxSession();
    const lockedHits = await searchLibrary('tax');
    expect(lockedHits.map(i => i.id)).toEqual([publicItem.id]);

    expect(await unlockPrivacyMode('omni-pass')).toBe(true);
    const unlockedHits = await searchLibrary('tax');
    expect(unlockedHits.map(i => i.id)).toContain(secretItem.id);
    expect(unlockedHits.map(i => i.id)).toContain(publicItem.id);

    await lockPrivacyMode();
    const relockedHits = await searchLibrary('tax');
    expect(relockedHits.map(i => i.id)).toEqual([publicItem.id]);
    endOmniboxSession();
  });
});

describe('SettingsPrivacyLockCard UI flows', () => {
  it('supports enabling, changing password, auto-lock timeout, Lock now, and password-gated disabling', async () => {
    const { document, window, container } = setupDom('en');
    const sessionMock = createSessionStorageMock();
    vi.stubGlobal('chrome', {
      commands: { getAll: vi.fn(async () => []) },
      permissions: { contains: vi.fn(async () => false), request: vi.fn(async () => false) },
      runtime: { id: 'ext-settings', getManifest: () => ({ version: '1.3.0' }), sendMessage: vi.fn(async () => ({ ok: true })), onMessage: noopEvent() },
      storage: { session: sessionMock.session, onChanged: sessionMock.onChanged },
      tabs: { create: vi.fn(async () => ({})) },
    });
    await changeSettings({ language: 'en' });

    const root = createRoot(container);
    try {
      await act(async () => root.render(createElement(SettingsPage)));
      await waitForUi(() => {
        expect(document.querySelector('[data-testid="settings-privacy-lock-card"]')).not.toBeNull();
      });

      const card = () => document.querySelector('[data-testid="settings-privacy-lock-card"]')!;
      const toggle = () => card().querySelector<HTMLInputElement>('[data-testid="privacy-lock-toggle"]')!;

      expect(toggle().checked).toBe(false);
      expect(card().querySelector('[data-testid="privacy-lock-status-badge"]')?.textContent).toBe('Off');

      // Turn ON -> opens setup modal
      await act(async () => { toggle().click(); });
      const setupModal = () => document.querySelector('[data-testid="privacy-lock-setup-modal"]')!;
      expect(setupModal()).not.toBeNull();

      // Short password validation
      await setInputValue(window, setupModal().querySelector<HTMLInputElement>('[data-testid="privacy-setup-password"]')!, '123');
      await setInputValue(window, setupModal().querySelector<HTMLInputElement>('[data-testid="privacy-setup-confirm"]')!, '123');
      await submitForm(window, setupModal().querySelector('form')!);
      expect(setupModal().querySelector('[data-testid="privacy-modal-error"]')?.textContent).toContain('at least 4');

      // Mismatch validation
      await setInputValue(window, setupModal().querySelector<HTMLInputElement>('[data-testid="privacy-setup-password"]')!, 'pass1234');
      await setInputValue(window, setupModal().querySelector<HTMLInputElement>('[data-testid="privacy-setup-confirm"]')!, 'pass9999');
      await submitForm(window, setupModal().querySelector('form')!);
      expect(setupModal().querySelector('[data-testid="privacy-modal-error"]')?.textContent).toContain('do not match');

      // Valid password enables protection
      await setInputValue(window, setupModal().querySelector<HTMLInputElement>('[data-testid="privacy-setup-confirm"]')!, 'pass1234');
      await submitForm(window, setupModal().querySelector('form')!);
      await waitForUi(() => {
        expect(document.querySelector('[data-testid="privacy-lock-setup-modal"]')).toBeNull();
        expect(toggle().checked).toBe(true);
        expect(card().querySelector('[data-testid="privacy-lock-status-badge"]')?.textContent).toBe('Locked');
      });

      // Attempting to change auto-lock timeout while locked requires password unlock first (Finding #7)
      const timeoutSelect = card().querySelector('[data-testid="privacy-lock-timeout-select"]')!;
      await act(async () => { timeoutSelect.querySelector<HTMLButtonElement>('.settings-select-trigger')!.click(); });
      await act(async () => { timeoutSelect.querySelector<HTMLButtonElement>('[data-autolock-minutes="30"]')!.click(); });
      const timeoutModal = () => document.querySelector('[data-testid="privacy-lock-timeout-unlock-modal"]')!;
      expect(timeoutModal()).not.toBeNull();
      expect((await getPrivacyLockStatus()).autoLockMinutes).toBe(15);

      // Wrong password rejected and timeout stays unchanged
      await setInputValue(window, timeoutModal().querySelector<HTMLInputElement>('[data-testid="privacy-timeout-unlock-password"]')!, 'bad-pw');
      await submitForm(window, timeoutModal().querySelector('form')!);
      await waitForUi(() => {
        expect(timeoutModal().querySelector('[data-testid="privacy-modal-error"]')?.textContent).toContain('Incorrect password');
      });
      expect((await getPrivacyLockStatus()).autoLockMinutes).toBe(15);

      // Right password unlocks session and applies 30 min timeout
      await setInputValue(window, timeoutModal().querySelector<HTMLInputElement>('[data-testid="privacy-timeout-unlock-password"]')!, 'pass1234');
      await submitForm(window, timeoutModal().querySelector('form')!);
      await waitForUi(async () => {
        expect(document.querySelector('[data-testid="privacy-lock-timeout-unlock-modal"]')).toBeNull();
        expect((await getPrivacyLockStatus()).autoLockMinutes).toBe(30);
        expect(card().querySelector('[data-testid="privacy-lock-now-btn"]')).not.toBeNull();
        expect(card().querySelector('[data-testid="privacy-lock-status-badge"]')?.textContent).toBe('Unlocked');
      });

      // Clicking "Lock now" immediately re-locks
      await act(async () => { card().querySelector<HTMLButtonElement>('[data-testid="privacy-lock-now-btn"]')!.click(); });
      await waitForUi(() => {
        expect(card().querySelector('[data-testid="privacy-lock-now-btn"]')).toBeNull();
        expect(card().querySelector('[data-testid="privacy-lock-status-badge"]')?.textContent).toBe('Locked');
      });

      // Change password modal rejects wrong current password, then updates on valid current + new password
      await act(async () => { card().querySelector<HTMLButtonElement>('[data-testid="privacy-lock-change-btn"]')!.click(); });
      const changeModal = () => document.querySelector('[data-testid="privacy-lock-change-modal"]')!;
      await setInputValue(window, changeModal().querySelector<HTMLInputElement>('[data-testid="privacy-change-current"]')!, 'bad-old');
      await setInputValue(window, changeModal().querySelector<HTMLInputElement>('[data-testid="privacy-change-next"]')!, 'next5678');
      await setInputValue(window, changeModal().querySelector<HTMLInputElement>('[data-testid="privacy-change-confirm"]')!, 'next5678');
      await submitForm(window, changeModal().querySelector('form')!);
      await waitForUi(() => {
        expect(changeModal().querySelector('[data-testid="privacy-modal-error"]')?.textContent).toContain('Incorrect password');
      });

      await setInputValue(window, changeModal().querySelector<HTMLInputElement>('[data-testid="privacy-change-current"]')!, 'pass1234');
      await submitForm(window, changeModal().querySelector('form')!);
      await waitForUi(() => {
        expect(document.querySelector('[data-testid="privacy-lock-change-modal"]')).toBeNull();
      });

      // Disable protection requires current password (now 'next5678')
      await act(async () => { toggle().click(); });
      const disableModal = () => document.querySelector('[data-testid="privacy-lock-disable-modal"]')!;
      expect(disableModal()).not.toBeNull();
      await setInputValue(window, disableModal().querySelector<HTMLInputElement>('[data-testid="privacy-disable-password"]')!, 'pass1234');
      await submitForm(window, disableModal().querySelector('form')!);
      await waitForUi(() => {
        expect(disableModal().querySelector('[data-testid="privacy-modal-error"]')?.textContent).toContain('Incorrect password');
      });

      await setInputValue(window, disableModal().querySelector<HTMLInputElement>('[data-testid="privacy-disable-password"]')!, 'next5678');
      await submitForm(window, disableModal().querySelector('form')!);
      await waitForUi(() => {
        expect(document.querySelector('[data-testid="privacy-lock-disable-modal"]')).toBeNull();
        expect(toggle().checked).toBe(false);
        expect(card().querySelector('[data-testid="privacy-lock-status-badge"]')?.textContent).toBe('Off');
      });
    } finally {
      await act(async () => root.unmount());
    }
  });
});

describe('Full-Screen Board & Side Panel entry gates and anti-leakage UI', () => {
  it('gates private boards, right-click privacy disable, search/Dashboard/All filtering, and 1-click Lock in Board', async () => {
    const { document, window, container } = setupDom('zh-CN');
    const sessionMock = createSessionStorageMock();
    await changeSettings({ language: 'zh-CN' });

    const privateProject = await createProject('绝密项目');
    const publicProject = await createProject('公开项目');
    const meta = { summary: '详情', siteName: 'example.org', coverUrl: '', faviconUrl: '' };
    const secretItem = await savePage({ ...meta, url: 'https://secret.example/plan', title: '绝密计划书' }, privateProject.id);
    const publicItem = await savePage({ ...meta, url: 'https://public.example/plan', title: '公开路线图' }, publicProject.id);
    await setSavedPagesDashboard([secretItem.id, publicItem.id], true);
    await setPrivateProject(privateProject.id, true);
    await enablePrivacyLock('board-pw', 15, { iterations: 10_000 });

    const bmTree: chrome.bookmarks.BookmarkTreeNode[] = [{
      id: '0',
      title: '',
      syncing: false,
      children: [{
        id: '1',
        parentId: '0',
        title: '书签栏',
        folderType: 'bookmarks-bar',
        syncing: false,
        children: [
          {
            id: 'f-bm-secret',
            parentId: '1',
            title: '隐私收藏',
            syncing: false,
            children: [
              {
                id: 'f-bm-nested',
                parentId: 'f-bm-secret',
                title: '二级私密',
                syncing: false,
                children: [
                  { id: 'bm-priv-1', parentId: 'f-bm-nested', title: '机密书签', url: 'https://secret-bm.example', syncing: false },
                ],
              },
              { id: 'bm-priv-direct', parentId: 'f-bm-secret', title: '私密账号', url: 'https://vault-bm.example', syncing: false },
            ],
          },
          {
            id: 'f-bm-pub',
            parentId: '1',
            title: '常用网站',
            syncing: false,
            children: [
              { id: 'bm-pub-1', parentId: 'f-bm-pub', title: '开源文档', url: 'https://public-bm.example', syncing: false },
            ],
          },
        ],
      }],
    }];
    await setPrivateBookmarkFolder('f-bm-secret', true);

    vi.stubGlobal('chrome', {
      runtime: { id: 'ext-board', getURL: (p: string) => `chrome-extension://ext-board/${p}`, sendMessage: vi.fn(async () => ({ ok: true })), onMessage: noopEvent() },
      permissions: { contains: vi.fn(async () => true), onAdded: noopEvent(), onRemoved: noopEvent() },
      storage: { session: sessionMock.session, onChanged: sessionMock.onChanged },
      tabs: { getCurrent: vi.fn(async () => undefined), query: vi.fn(async () => []), onAttached: noopEvent(), onRemoved: noopEvent(), onCreated: noopEvent(), onActivated: noopEvent() },
      windows: { getCurrent: vi.fn(async () => undefined) },
      bookmarks: {
        getTree: vi.fn(async () => structuredClone(bmTree)),
        onCreated: noopEvent(),
        onRemoved: noopEvent(),
        onChanged: noopEvent(),
        onMoved: noopEvent(),
        onChildrenReordered: noopEvent(),
        onImportEnded: noopEvent(),
      },
    });

    const root = createRoot(container);
    try {
      await act(async () => root.render(createElement(BoardBookmarkDragProvider, { children: createElement(Board) })));
      await waitForUi(() => {
        expect(document.querySelector(`[data-project-order-id="${privateProject.id}"]`)).not.toBeNull();
        expect(document.body.textContent).toContain('公开路线图');
      });

      // 1. Dashboard & All Projects hide private item while locked
      expect(document.body.textContent).not.toContain('绝密计划书');
      expect(document.querySelector('[data-testid="board-privacy-lock-btn"]')).toBeNull();

      await act(async () => { document.querySelector<HTMLButtonElement>('.board-all-projects')!.click(); });
      await flushUi();
      expect(document.body.textContent).toContain('公开路线图');
      expect(document.body.textContent).not.toContain('绝密计划书');

      // 2. Search hides private items while locked
      const searchInput = document.querySelector<HTMLInputElement>('.board-search input')!;
      await setInputValue(window, searchInput, '绝密');
      await flushUi();
      expect(document.body.textContent).not.toContain('绝密计划书');
      await setInputValue(window, searchInput, '');
      await flushUi();

      // 3. Right-click private board -> "关闭隐私模式" prompts unlock modal first (cannot bypass)
      const privateBtn = document.querySelector<HTMLButtonElement>(`[data-project-order-id="${privateProject.id}"]`)!;
      await act(async () => {
        privateBtn.dispatchEvent(Object.assign(new window.Event('contextmenu', { bubbles: true, cancelable: true }), { clientX: 40, clientY: 60 }));
      });
      await flushUi();
      await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="directory-menu-privacy"]')!.click(); });
      await flushUi();
      expect(document.querySelector('[data-testid="privacy-unlock-form"]')).not.toBeNull();
      // Cancel keeps project private
      await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="privacy-unlock-cancel"]')!.click(); });
      await flushUi();
      expect(privateBtn.getAttribute('data-private-folder')).toBe('true');

      // 4. Clicking private board opens unlock modal; wrong password shows error; right password unlocks & enters!
      await act(async () => { privateBtn.click(); });
      await flushUi();
      expect(document.querySelector('[data-testid="privacy-unlock-form"]')).not.toBeNull();
      expect(document.body.textContent).not.toContain('绝密计划书');

      await setInputValue(window, document.querySelector<HTMLInputElement>('[data-testid="privacy-unlock-input"]')!, 'wrong');
      await submitForm(window, document.querySelector<HTMLFormElement>('[data-testid="privacy-unlock-form"]')!);
      await waitForUi(() => {
        expect(document.querySelector('[data-testid="privacy-unlock-error"]')).not.toBeNull();
      });

      await setInputValue(window, document.querySelector<HTMLInputElement>('[data-testid="privacy-unlock-input"]')!, 'board-pw');
      await submitForm(window, document.querySelector<HTMLFormElement>('[data-testid="privacy-unlock-form"]')!);
      await waitForUi(() => {
        expect(document.querySelector('[data-testid="privacy-unlock-form"]')).toBeNull();
        expect(document.body.textContent).toContain('绝密计划书');
        expect(document.querySelector('[data-testid="board-privacy-lock-btn"]')).not.toBeNull();
      });

      // 5. Clicking 1-click Lock pill re-locks immediately and exits the private board
      await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="board-privacy-lock-btn"]')!.click(); });
      await waitForUi(() => {
        expect(document.querySelector('[data-testid="board-privacy-lock-btn"]')).toBeNull();
        expect(document.body.textContent).not.toContain('绝密计划书');
      });

      // 6. Full-Screen Favorites: clicking/expanding private bookmark folder while locked prompts unlock modal & search hides private bookmarks
      const favBtn = [...document.querySelectorAll<HTMLButtonElement>('.board-view-switch button')]
        .find(b => b.textContent?.includes('收藏夹'))!;
      await act(async () => { favBtn.click(); });
      await waitForUi(() => {
        expect(document.querySelector('[data-bookmark-folder-id="f-bm-secret"]')).not.toBeNull();
      });

      // Search hides private bookmarks
      await setInputValue(window, searchInput, '私密');
      await flushUi();
      expect(document.body.textContent).not.toContain('私密账号');
      expect(document.body.textContent).not.toContain('机密书签');
      await setInputValue(window, searchInput, '');
      await flushUi();

      // Clicking expand chevron on private bookmark folder prompts unlock instead of revealing nested subfolder
      const expandToggle = document.querySelector<HTMLButtonElement>('[data-bookmark-toggle-id="f-bm-secret"]')!;
      await act(async () => { expandToggle.click(); });
      await flushUi();
      expect(document.querySelector('[data-testid="privacy-unlock-form"]')).not.toBeNull();
      expect(document.querySelector('[data-bookmark-folder-id="f-bm-nested"]')).toBeNull();
      await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="privacy-unlock-cancel"]')!.click(); });
      await flushUi();

      // Clicking private bookmark folder opens unlock modal, and unlocks + enters after right password
      const secretBmBtn = document.querySelector<HTMLButtonElement>('.board-sidebar [data-bookmark-folder-id="f-bm-secret"]')!;
      await act(async () => { secretBmBtn.click(); });
      await flushUi();
      expect(document.querySelector('[data-testid="privacy-unlock-form"]')).not.toBeNull();
      await setInputValue(window, document.querySelector<HTMLInputElement>('[data-testid="privacy-unlock-input"]')!, 'board-pw');
      await submitForm(window, document.querySelector<HTMLFormElement>('[data-testid="privacy-unlock-form"]')!);
      await waitForUi(() => {
        expect(document.body.textContent).toContain('私密账号');
      });
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('gates private board chips & private bookmark folders and hides private items in Side Panel (Collection)', async () => {
    const { document, window, container } = setupDom('en');
    const sessionMock = createSessionStorageMock();
    await changeSettings({ language: 'en' });

    const privateProject = await createProject('Hidden Board');
    const publicProject = await createProject('General');
    const meta = { summary: '', siteName: 'example.org', coverUrl: '', faviconUrl: '' };
    const secretItem = await savePage({ ...meta, url: 'https://hidden.example/a', title: 'Hidden Secret Card' }, privateProject.id);
    const publicItem = await savePage({ ...meta, url: 'https://public.example/a', title: 'Visible Public Card' }, publicProject.id);
    await setSavedPagesDashboard([secretItem.id, publicItem.id], true);
    await setPrivateProject(privateProject.id, true);
    await setPrivateBookmarkFolder('f-sp-secret', true);
    await enablePrivacyLock('side-pw', 15, { iterations: 10_000 });

    const bmTree: chrome.bookmarks.BookmarkTreeNode[] = [{
      id: '0',
      title: '',
      syncing: false,
      children: [{
        id: '1',
        parentId: '0',
        title: 'Bookmarks Bar',
        folderType: 'bookmarks-bar',
        syncing: false,
        children: [
          {
            id: 'f-sp-secret',
            parentId: '1',
            title: 'Private Links',
            syncing: false,
            children: [
              { id: 'bm-sp-1', parentId: 'f-sp-secret', title: 'Secret Bookmark Entry', url: 'https://secret-link.example', syncing: false },
            ],
          },
          {
            id: 'f-sp-pub',
            parentId: '1',
            title: 'Open Links',
            syncing: false,
            children: [
              { id: 'bm-sp-2', parentId: 'f-sp-pub', title: 'Public Bookmark Entry', url: 'https://open-link.example', syncing: false },
            ],
          },
        ],
      }],
    }];

    vi.stubGlobal('chrome', {
      runtime: { id: 'ext-sp', getURL: (p: string) => `chrome-extension://ext-sp/${p}`, sendMessage: vi.fn(async () => ({ ok: true })), onMessage: noopEvent() },
      permissions: { contains: vi.fn(async () => true), request: vi.fn(async () => true), onAdded: noopEvent(), onRemoved: noopEvent() },
      storage: { session: sessionMock.session, onChanged: sessionMock.onChanged },
      tabs: {
        query: vi.fn(async () => [{ id: 1, windowId: 1, active: true, url: 'https://example.org', title: 'Example', status: 'complete' }]),
        create: vi.fn(async () => ({})),
        onActivated: noopEvent(),
        onRemoved: noopEvent(),
        onDetached: noopEvent(),
        onAttached: noopEvent(),
        onUpdated: noopEvent(),
      },
      bookmarks: {
        getTree: vi.fn(async () => structuredClone(bmTree)),
        onCreated: noopEvent(),
        onRemoved: noopEvent(),
        onChanged: noopEvent(),
        onMoved: noopEvent(),
        onChildrenReordered: noopEvent(),
        onImportEnded: noopEvent(),
      },
    });

    const root = createRoot(container);
    try {
      await act(async () => root.render(createElement(Collection)));
      await waitForUi(() => {
        expect(document.body.textContent).toContain('Visible Public Card');
      });

      // Hidden from Dashboard, All, and search while locked
      expect(document.body.textContent).not.toContain('Hidden Secret Card');
      const allChip = [...document.querySelectorAll<HTMLButtonElement>('.popup-categories .popup-chip')]
        .find(btn => btn.textContent === 'All')!;
      await act(async () => { allChip.click(); });
      await flushUi();
      expect(document.body.textContent).toContain('Visible Public Card');
      expect(document.body.textContent).not.toContain('Hidden Secret Card');

      // Clicking Private board chip prompts unlock modal
      const privateChip = [...document.querySelectorAll<HTMLButtonElement>('.popup-categories .popup-chip')]
        .find(btn => btn.textContent === 'Hidden Board')!;
      expect(privateChip.getAttribute('data-private-folder')).toBe('true');
      await act(async () => { privateChip.click(); });
      await flushUi();
      expect(document.querySelector('[data-testid="privacy-unlock-form"]')).not.toBeNull();
      expect(document.body.textContent).not.toContain('Hidden Secret Card');

      // Unlocking shows private board items and 1-click lock button in Side Panel header
      await setInputValue(window, document.querySelector<HTMLInputElement>('[data-testid="privacy-unlock-input"]')!, 'side-pw');
      await submitForm(window, document.querySelector<HTMLFormElement>('[data-testid="privacy-unlock-form"]')!);
      await waitForUi(() => {
        expect(document.body.textContent).toContain('Hidden Secret Card');
        expect(document.querySelector('[data-testid="sidepanel-privacy-lock-btn"]')).not.toBeNull();
      });

      // Click 1-click lock button in Side Panel header -> re-locks immediately
      await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="sidepanel-privacy-lock-btn"]')!.click(); });
      await waitForUi(() => {
        expect(document.querySelector('[data-testid="sidepanel-privacy-lock-btn"]')).toBeNull();
        expect(document.body.textContent).not.toContain('Hidden Secret Card');
      });

      // Switch to Bookmarks view: private folder is locked, search hides its bookmarks, clicking it prompts unlock modal
      const bookmarksTab = [...document.querySelectorAll<HTMLButtonElement>('.popup-view-switch button')][1]!;
      await act(async () => { bookmarksTab.click(); });
      await waitForUi(() => {
        expect(document.querySelector('[data-bookmark-folder-id="f-sp-secret"]')).not.toBeNull();
      });

      const searchInput = document.querySelector<HTMLInputElement>('.popup-search input')!;
      await setInputValue(window, searchInput, 'Secret Bookmark');
      await flushUi();
      expect(document.body.textContent).not.toContain('Secret Bookmark Entry');
      await setInputValue(window, searchInput, '');
      await flushUi();

      const secretFolderBtn = document.querySelector<HTMLButtonElement>('[data-bookmark-folder-id="f-sp-secret"]')!;
      await act(async () => { secretFolderBtn.click(); });
      await flushUi();
      expect(document.querySelector('[data-testid="privacy-unlock-form"]')).not.toBeNull();
      expect(document.body.textContent).not.toContain('Secret Bookmark Entry');

      await setInputValue(window, document.querySelector<HTMLInputElement>('[data-testid="privacy-unlock-input"]')!, 'side-pw');
      await submitForm(window, document.querySelector<HTMLFormElement>('[data-testid="privacy-unlock-form"]')!);
      await waitForUi(() => {
        expect(document.body.textContent).toContain('Secret Bookmark Entry');
      });
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('blocks Side Panel active-tab Quick-Save move/delete/restore/note & Split-Note bypasses (Findings #1 & #2)', async () => {
    const { document, window, container } = setupDom('en');
    const sessionMock = createSessionStorageMock();
    await changeSettings({ language: 'en' });

    const privateProject = await createProject('Vault Board');
    await createProject('Public Board');
    const meta = { summary: 'Private summary', siteName: 'secret.example', coverUrl: '', faviconUrl: '' };
    const { item: secretItem } = await savePageWithNote(
      { ...meta, url: 'https://secret.example/doc', title: 'Private Custom Title' },
      { handwrittenMd: 'TOP_SECRET_NOTE_BODY_XYZ', displayMode: 'text' },
      privateProject.id,
    );
    const trashedSecret = await savePage(
      { ...meta, url: 'https://secret.example/trashed', title: 'Trashed Private Item' },
      privateProject.id,
    );
    await trashSavedPage(trashedSecret.id);

    await setPrivateProject(privateProject.id, true);
    await setPrivateBookmarkFolder('f-bm-priv', true);
    await enablePrivacyLock('guard-pw', 15, { iterations: 10_000 });

    let activeUrl = 'https://secret.example/doc';
    const bmRemoveSpy = vi.fn(async () => {});
    const bmTree: chrome.bookmarks.BookmarkTreeNode[] = [{
      id: '0',
      title: '',
      syncing: false,
      children: [{
        id: '1',
        parentId: '0',
        title: 'Bookmarks Bar',
        folderType: 'bookmarks-bar',
        syncing: false,
        children: [{
          id: 'f-bm-priv',
          parentId: '1',
          title: 'Private BM Folder',
          syncing: false,
          children: [
            { id: 'bm-locked-1', parentId: 'f-bm-priv', title: 'Secret BM', url: 'https://secret.example/doc', syncing: false },
          ],
        }],
      }],
    }];

    vi.stubGlobal('chrome', {
      runtime: { id: 'ext-sp-guard', getURL: (p: string) => `chrome-extension://ext-sp-guard/${p}`, sendMessage: vi.fn(async () => ({ ok: true })), onMessage: noopEvent() },
      permissions: { contains: vi.fn(async () => true), request: vi.fn(async () => true), onAdded: noopEvent(), onRemoved: noopEvent() },
      storage: { session: sessionMock.session, onChanged: sessionMock.onChanged },
      tabs: {
        query: vi.fn(async () => [{ id: 10, windowId: 1, active: true, url: activeUrl, title: 'Browser Tab Title', status: 'complete' }]),
        create: vi.fn(async () => ({})),
        onActivated: noopEvent(),
        onRemoved: noopEvent(),
        onDetached: noopEvent(),
        onAttached: noopEvent(),
        onUpdated: noopEvent(),
      },
      bookmarks: {
        getTree: vi.fn(async () => structuredClone(bmTree)),
        get: vi.fn(async () => [{ id: 'bm-locked-1', parentId: 'f-bm-priv', title: 'Secret BM', url: 'https://secret.example/doc', syncing: false }]),
        remove: bmRemoveSpy,
        onCreated: noopEvent(),
        onRemoved: noopEvent(),
        onChanged: noopEvent(),
        onMoved: noopEvent(),
        onChildrenReordered: noopEvent(),
        onImportEnded: noopEvent(),
      },
    });

    const root = createRoot(container);
    try {
      await act(async () => root.render(createElement(Collection)));
      await waitForUi(() => {
        expect(document.querySelector('.quick-save-add')).not.toBeNull();
        expect(document.querySelectorAll('.quick-classification .popup-chip').length).toBe(2);
      });

      // 1a. Quick-Save hides private membership, private custom title, and note dot
      expect(document.querySelector('.quick-save-title')?.textContent).toBe('Browser Tab Title');
      expect(document.querySelector('.quick-save-add')?.getAttribute('data-saved')).toBe('false');
      expect(document.querySelector('.quick-classification .popup-chip[aria-pressed="true"]')).toBeNull();
      expect(document.querySelector('.popup-note-dot')).toBeNull();

      // 1b. Clicking a public board chip in Quick-Save prompts unlock instead of moving item out of private board
      const publicQuickChip = [...document.querySelectorAll<HTMLButtonElement>('.quick-classification .popup-chip')]
        .find(btn => btn.textContent === 'Public Board')!;
      await act(async () => { publicQuickChip.click(); });
      await flushUi();
      expect(document.querySelector('[data-testid="privacy-unlock-form"]')).not.toBeNull();
      expect((await db.items.get(secretItem.id))?.projectId).toBe(privateProject.id);
      await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="privacy-unlock-cancel"]')!.click(); });
      await flushUi();

      // 1c. Clicking Quick-Save primary button prompts unlock instead of trashing the private item
      await act(async () => { document.querySelector<HTMLButtonElement>('.quick-save-add')!.click(); });
      await flushUi();
      expect(document.querySelector('[data-testid="privacy-unlock-form"]')).not.toBeNull();
      expect((await db.items.get(secretItem.id))?.deletedAt).toBeNull();
      await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="privacy-unlock-cancel"]')!.click(); });
      await flushUi();

      // 1d. Clicking header Note button prompts unlock instead of revealing private note text
      const noteBtn = document.querySelector<HTMLButtonElement>('.popup-header-actions button[aria-pressed]')!;
      await act(async () => { noteBtn.click(); });
      await flushUi();
      expect(document.querySelector('[data-testid="privacy-unlock-form"]')).not.toBeNull();
      expect(document.body.textContent).not.toContain('TOP_SECRET_NOTE_BODY_XYZ');
      await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="privacy-unlock-cancel"]')!.click(); });
      await flushUi();

      // 1e. Bookmarks quick mode: locked private bookmark cannot be deleted without unlocking
      const bookmarksTab = [...document.querySelectorAll<HTMLButtonElement>('.popup-view-switch button')][1]!;
      await act(async () => { bookmarksTab.click(); });
      await flushUi();
      expect(document.querySelector('.quick-save-add')?.getAttribute('data-saved')).toBe('false');
      await act(async () => { document.querySelector<HTMLButtonElement>('.quick-save-add')!.click(); });
      await flushUi();
      expect(document.querySelector('[data-testid="privacy-unlock-form"]')).not.toBeNull();
      expect(bmRemoveSpy).not.toHaveBeenCalled();
      await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="privacy-unlock-cancel"]')!.click(); });
      await flushUi();

      // 1f. Active tab matching a trashed private item gates PopupRestoreDialog behind unlock modal
      activeUrl = 'https://secret.example/trashed';
      const boardsTab = [...document.querySelectorAll<HTMLButtonElement>('.popup-view-switch button')][0]!;
      await act(async () => { boardsTab.click(); });
      await act(async () => { window.dispatchEvent(new window.Event('focus')); });
      await flushUi();
      await act(async () => { document.querySelector<HTMLButtonElement>('.quick-save-add')!.click(); });
      await flushUi();
      expect(document.querySelector('[data-testid="privacy-unlock-form"]')).not.toBeNull();
      expect(document.body.textContent).not.toContain('Trashed Private Item');
      expect((await db.items.get(trashedSecret.id))?.deletedAt).not.toBeNull();
      await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="privacy-unlock-cancel"]')!.click(); });
      await flushUi();

      // 2. Split-Note (PureNotePanel) masks immediately on re-lock and restores after unlock (Finding #2)
      await act(async () => {
        await unlockPrivacyMode('guard-pw');
        await sessionMock.session.set({
          [noteSplitTabsStorageKey]: {
            10: {
              tabId: 10,
              windowId: 1,
              itemId: secretItem.id,
              url: secretItem.url,
              canonicalKey: secretItem.canonicalKey,
              boundAt: Date.now(),
            },
          },
        });
      });
      await waitForUi(() => {
        expect(document.body.textContent).toContain('TOP_SECRET_NOTE_BODY_XYZ');
        expect(document.querySelector('[data-testid="split-note-locked-guard"]')).toBeNull();
      });

      // Re-lock immediately masks PureNotePanel and removes secret text from DOM
      await act(async () => { await lockPrivacyMode(); });
      await waitForUi(() => {
        expect(document.querySelector('[data-testid="split-note-locked-guard"]')).not.toBeNull();
        expect(document.body.textContent).not.toContain('TOP_SECRET_NOTE_BODY_XYZ');
      });

      // Unlocking from Split-Note guard restores the private note
      await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="split-note-locked-unlock"]')!.click(); });
      await flushUi();
      await setInputValue(window, document.querySelector<HTMLInputElement>('[data-testid="privacy-unlock-input"]')!, 'guard-pw');
      await submitForm(window, document.querySelector<HTMLFormElement>('[data-testid="privacy-unlock-form"]')!);
      await waitForUi(() => {
        expect(document.querySelector('[data-testid="split-note-locked-guard"]')).toBeNull();
        expect(document.body.textContent).toContain('TOP_SECRET_NOTE_BODY_XYZ');
      });
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('hides trashed private bookmarks, filters savedByUrl, blocks locked folder drag, and closes open private dialogs on re-lock (Findings #3 & #4)', async () => {
    const { document, window, container } = setupDom('zh-CN');
    const sessionMock = createSessionStorageMock();
    const localStore = new Map<string, unknown>();
    await changeSettings({ language: 'zh-CN' });

    const privateProject = await createProject('绝密资料');
    const meta = { summary: '', siteName: 'example.org', coverUrl: '', faviconUrl: '' };
    await savePage({ ...meta, url: 'https://shared-url.example/page', title: '绝密页' }, privateProject.id);
    await setPrivateProject(privateProject.id, true);
    await setPrivateBookmarkFolder('f-priv-bm', true);
    await enablePrivacyLock('board-lock-pw', 15, { iterations: 10_000 });

    const bmTree: chrome.bookmarks.BookmarkTreeNode[] = [{
      id: '0',
      title: '',
      syncing: false,
      children: [{
        id: '1',
        parentId: '0',
        title: '书签栏',
        folderType: 'bookmarks-bar',
        syncing: false,
        children: [
          {
            id: 'f-priv-bm',
            parentId: '1',
            title: '隐私书签夹',
            syncing: false,
            children: [
              { id: 'f-priv-sub', parentId: 'f-priv-bm', title: '子目录', syncing: false, children: [] },
            ],
          },
          {
            id: 'f-pub-bm',
            parentId: '1',
            title: '公开书签夹',
            syncing: false,
            children: [
              { id: 'bm-public-shared', parentId: 'f-pub-bm', title: '同名公开书签', url: 'https://shared-url.example/page', syncing: false },
            ],
          },
        ],
      }],
    }];

    vi.stubGlobal('chrome', {
      runtime: { id: 'ext-board-hard', getURL: (p: string) => `chrome-extension://ext-board-hard/${p}`, sendMessage: vi.fn(async () => ({ ok: true })), onMessage: noopEvent() },
      permissions: { contains: vi.fn(async () => true), onAdded: noopEvent(), onRemoved: noopEvent() },
      storage: {
        session: sessionMock.session,
        local: {
          get: vi.fn(async (key?: string) => (key && localStore.has(key) ? { [key]: localStore.get(key) } : {})),
          set: vi.fn(async (items: Record<string, unknown>) => {
            for (const [k, v] of Object.entries(items)) localStore.set(k, v);
          }),
        },
        onChanged: sessionMock.onChanged,
      },
      tabs: { getCurrent: vi.fn(async () => undefined), query: vi.fn(async () => []), onAttached: noopEvent(), onRemoved: noopEvent(), onCreated: noopEvent(), onActivated: noopEvent() },
      windows: { getCurrent: vi.fn(async () => undefined) },
      bookmarks: {
        getTree: vi.fn(async () => structuredClone(bmTree)),
        remove: vi.fn(async () => {}),
        onCreated: noopEvent(),
        onRemoved: noopEvent(),
        onChanged: noopEvent(),
        onMoved: noopEvent(),
        onChildrenReordered: noopEvent(),
        onImportEnded: noopEvent(),
      },
    });

    // Seed trashed bookmarks: one from a private nested subfolder (stamped isPrivate via trashBrowserBookmark),
    // one direct private legacy entry (without isPrivate flag), and one public entry.
    await trashBrowserBookmark({
      id: 'bm-del-priv-nested',
      parentId: 'f-priv-sub',
      parentTitle: '子目录',
      title: '已删嵌套隐私书签',
      url: 'https://secret-trash.example/nested',
    });
    await recordTrashedBookmarks([
      { id: 'bm-del-priv-direct', parentId: 'f-priv-bm', parentTitle: '隐私书签夹', title: '已删直属隐私书签', url: 'https://secret-trash.example/direct' },
      { id: 'bm-del-pub', parentId: 'f-pub-bm', parentTitle: '公开书签夹', title: '已删公开书签', url: 'https://public-trash.example/ok' },
    ]);
    expect(localStore.has(bookmarkTrashStorageKey)).toBe(true);

    // Pure helper sanity check for trashed bookmark filtering
    const storedTrash = localStore.get(bookmarkTrashStorageKey) as Array<{ parentId: string; parentTitle: string; title: string; isPrivate?: boolean }>;
    expect(storedTrash.find(e => e.title === '已删嵌套隐私书签')?.isPrivate).toBe(true);
    expect(isTrashedBookmarkLocked(storedTrash.find(e => e.title === '已删直属隐私书签')!, bmTree[0]!.children, new Set(['f-priv-bm']), true)).toBe(true);
    expect(filterVisibleTrashedBookmarks(storedTrash, bmTree[0]!.children, new Set(['f-priv-bm']), true).map(e => e.title))
      .toEqual(['已删公开书签']);

    const root = createRoot(container);
    try {
      await act(async () => root.render(createElement(BoardBookmarkDragProvider, { children: createElement(Board) })));
      await waitForUi(() => {
        expect(document.querySelector(`[data-project-order-id="${privateProject.id}"]`)).not.toBeNull();
      });

      // 3. Board -> Trash -> Bookmarks hides private trashed bookmarks while locked (Finding #3)
      const trashNav = [...document.querySelectorAll<HTMLButtonElement>('.board-sidebar-footer .board-nav-item')]
        .find(btn => btn.textContent?.includes('近期删除'))!;
      await act(async () => { trashNav.click(); });
      await flushUi();
      const bmTrashSwitch = [...document.querySelectorAll<HTMLButtonElement>('.board-trash-switch button')][1]!;
      await act(async () => { bmTrashSwitch.click(); });
      await waitForUi(() => {
        expect(document.body.textContent).toContain('已删公开书签');
      });
      expect(document.body.textContent).not.toContain('已删嵌套隐私书签');
      expect(document.body.textContent).not.toContain('已删直属隐私书签');

      // 4a. Favorites while locked: locked private folder is NOT draggable & savedByUrl does not leak private membership
      const favBtn = [...document.querySelectorAll<HTMLButtonElement>('.board-view-switch button')]
        .find(btn => btn.textContent?.includes('收藏夹'))!;
      await act(async () => { favBtn.click(); });
      await waitForUi(() => {
        expect(document.querySelector('.board-sidebar [data-bookmark-folder-id="f-priv-bm"]')).not.toBeNull();
      });
      const lockedSidebarFolder = document.querySelector<HTMLButtonElement>('.board-sidebar [data-bookmark-folder-id="f-priv-bm"]')!;
      const publicSidebarFolder = document.querySelector<HTMLButtonElement>('.board-sidebar [data-bookmark-folder-id="f-pub-bm"]')!;
      expect(lockedSidebarFolder.hasAttribute('data-bookmark-folder-draggable')).toBe(false);
      expect(publicSidebarFolder.getAttribute('data-bookmark-folder-draggable')).toBe('true');

      const lockedOverviewFolder = document.querySelector<HTMLButtonElement>('.board-bookmark-overview [data-bookmark-folder-id="f-priv-bm"]')!;
      expect(lockedOverviewFolder.hasAttribute('data-bookmark-folder-draggable')).toBe(false);

      // Open public folder containing a bookmark whose URL is saved in a locked private board:
      // must NOT show data-saved="true", and clicking Add to Board prompts unlock modal instead of leaking!
      await act(async () => { publicSidebarFolder.click(); });
      await waitForUi(() => {
        expect(document.body.textContent).toContain('同名公开书签');
      });
      const addToBoardBtn = document.querySelector<HTMLButtonElement>('.pin-action-board')!;
      expect(addToBoardBtn.getAttribute('data-saved')).toBeNull();
      await act(async () => { addToBoardBtn.click(); });
      await flushUi();
      expect(document.querySelector('[data-testid="privacy-unlock-form"]')).not.toBeNull();
      await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="privacy-unlock-cancel"]')!.click(); });
      await flushUi();

      // 4b. Open rename dialog on private project while unlocked, then re-lock -> dialog immediately closes (Finding #4)
      await act(async () => { await unlockPrivacyMode('board-lock-pw'); });
      const boardsSwitch = [...document.querySelectorAll<HTMLButtonElement>('.board-view-switch button')][0]!;
      await act(async () => { boardsSwitch.click(); });
      await waitForUi(() => {
        expect(document.querySelector(`[data-project-order-id="${privateProject.id}"]`)).not.toBeNull();
      });
      const privProjectBtn = document.querySelector<HTMLButtonElement>(`[data-project-order-id="${privateProject.id}"]`)!;
      await act(async () => {
        privProjectBtn.dispatchEvent(Object.assign(new window.Event('contextmenu', { bubbles: true, cancelable: true }), { clientX: 40, clientY: 60 }));
      });
      await flushUi();
      const renameBtn = [...document.querySelectorAll<HTMLButtonElement>('.board-directory-menu button')]
        .find(btn => btn.textContent?.includes('重命名'))!;
      await act(async () => { renameBtn.click(); });
      await waitForUi(() => {
        expect(document.querySelector('#board-directory-dialog')).not.toBeNull();
      });

      await act(async () => { await lockPrivacyMode(); });
      await waitForUi(() => {
        expect(document.querySelector('#board-directory-dialog')).toBeNull();
      });
    } finally {
      await act(async () => root.unmount());
    }
  });
});
