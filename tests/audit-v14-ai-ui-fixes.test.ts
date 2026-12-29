import 'fake-indexeddb/auto';
import { parseHTML } from 'linkedom';
import { act, createElement, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AI_BOARD_LENS_CACHE_HANDLE_ID,
  AI_BOOKMARK_LENS_CACHE_HANDLE_ID,
  computeBoardLensFingerprint,
  computeBookmarkLensFingerprint,
  generateBoardLensIncremental,
  generateBookmarkLensIncremental,
  getCachedBoardLens,
  getCachedBookmarkLens,
  isDisallowedAiFolderName,
  recordAiHealthSuccess,
  setPrivateBookmarkFolder,
  setPrivateProject,
  type AiBoardLensPlan,
  type AiBookmarkLensPlan,
  type AiConfig,
} from '../src/core/ai';
import { hasPrivateBookmarkDescendant } from '../src/core/ai/bookmark-lens';
import { getBookmarkTreeIndex } from '../src/core/bookmark-tree-index';
import { trashBrowserBookmark } from '../src/core/bookmark-trash';
import { db } from '../src/core/db/database';
import {
  createProject,
  getRemoteSyncSecret,
  saveAiSecret,
  savePage,
  setLocalHandle,
  trashSavedPages,
  writeJsonLocalHandle,
} from '../src/core/db/library';
import type { BoardGroup, Item, Note, Project } from '../src/core/db/types';
import { enablePrivacyLock, lockPrivacyMode, unlockPrivacyMode } from '../src/core/privacy-lock';
import * as remoteSyncModule from '../src/core/sync/remote-sync';
import {
  DEFAULT_REMOTE_SYNC_SCOPE,
  getRemoteSyncConfig,
  REMOTE_SYNC_MSG_TEST,
  saveGitConfig,
  saveWebDavConfig,
} from '../src/core/sync/remote-sync';
import type { RemoteSyncConfigState } from '../src/core/sync/remote-types';
import * as updateModule from '../src/core/update';
import { BoardAiBookmarkView } from '../src/ui/ai-bookmark-lens-view';
import {
  TreeConnectorOverlay,
  usePaneMarqueeSelect,
  useRightPaneMultiDrag,
  type TreeConnectorHandle,
} from '../src/ui/ai-tree-connector';
import { Board } from '../src/ui/board';
import { BoardAiTreeModal } from '../src/ui/board-ai-tree-modal';
import { BoardDialogs, type useBoardDirectoryMenu } from '../src/ui/board-dialogs';
import { boardMessages, settingsMessages } from '../src/ui/board-messages';
import { BoardSidebar } from '../src/ui/board-sidebar';
import { BoardContextBar } from '../src/ui/board-toolbar';
import { undoBookmarkFolderOrganization } from '../src/ui/bookmark-folder-ai-modal';
import { BoardBookmarkDragProvider, BoardBookmarkSidebar, BrowserBookmarks } from '../src/ui/browser-bookmarks';
import { Collection } from '../src/ui/collection';
import { messages } from '../src/ui/messages';
import { NOTE_ANCHOR_SPLIT_HANDLE_ID, useNoteAnchorSplit } from '../src/ui/note-anchors';
import { privacyLockMessages } from '../src/ui/privacy-lock-messages';
import { PureNotePanel } from '../src/ui/pure-note-panel';
import { SettingsBoardCleanup } from '../src/ui/settings-cleanup';
import { SettingsCollection } from '../src/ui/settings-collection';
import { SyncChoiceModal } from '../src/ui/settings-confirm-modal';
import { SettingsDiagnostics } from '../src/ui/settings-diagnostics';
import { SettingsRemoteConfigExportModal } from '../src/ui/settings-remote-config-export-modal';
import { SettingsRemoteSyncTab } from '../src/ui/settings-remote-sync';
import { SettingsRemoteSyncAiHelper } from '../src/ui/settings-remote-sync-ai-helper';
import { SettingsProjectBoards } from '../src/ui/settings-sync-methods';
import { settingsSyncPromptMessages } from '../src/ui/settings-sync-prompt-messages';

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await Promise.all([
    db.settings.clear(),
    db.items.clear(),
    db.projects.clear(),
    db.boardGroups.clear(),
    db.notes.clear(),
    db.localHandles.clear(),
    db.localSecrets.clear(),
    db.diagnostics.clear(),
  ]);
});

function eventStub<T extends (...args: never[]) => void = () => void>() {
  const listeners = new Set<T>();
  return {
    addListener: vi.fn((fn: T) => { listeners.add(fn); }),
    removeListener: vi.fn((fn: T) => { listeners.delete(fn); }),
    emit: (...args: Parameters<T>) => { for (const fn of listeners) fn(...args); },
  };
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function setupDom(options: { withRafQueue?: boolean; clipboardReadText?: () => Promise<string> } = {}) {
  const { document, window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  window.HTMLElement.prototype.scrollIntoView = vi.fn();
  Object.defineProperty(window, 'location', { value: { hash: '' }, configurable: true });
  Object.defineProperty(window.HTMLElement.prototype, 'showModal', {
    value(this: HTMLElement) { this.setAttribute('open', ''); },
    configurable: true,
  });
  Object.defineProperty(window.HTMLElement.prototype, 'close', {
    value(this: HTMLElement) { this.removeAttribute('open'); },
    configurable: true,
  });
  const rafQueue: Array<{ id: number; cb: FrameRequestCallback }> = [];
  let nextRafId = 1;
  if (options.withRafQueue) {
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      const id = nextRafId++;
      rafQueue.push({ id, cb });
      return id;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      const idx = rafQueue.findIndex(entry => entry.id === id);
      if (idx >= 0) rafQueue.splice(idx, 1);
    });
  } else {
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { cb(0); return nextRafId++; });
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
  }
  vi.stubGlobal('window', window);
  vi.stubGlobal('document', document);
  vi.stubGlobal('HTMLElement', window.HTMLElement);
  vi.stubGlobal('Element', window.Element);
  vi.stubGlobal('Node', window.Node);
  vi.stubGlobal('navigator', {
    language: 'en',
    platform: 'MacIntel',
    ...(options.clipboardReadText ? { clipboard: { readText: options.clipboardReadText, writeText: vi.fn() } } : {}),
  });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

  const flushRaf = async () => {
    const batch = rafQueue.splice(0, rafQueue.length);
    await act(async () => { for (const entry of batch) entry.cb(Date.now()); });
  };

  return { document, window, container: document.getElementById('root')!, rafQueue, flushRaf };
}

function createSessionStorageStub() {
  const store = new Map<string, unknown>();
  const onChanged = eventStub<(changes: Record<string, { newValue?: unknown }>, area: string) => void>();
  return {
    store,
    onChanged,
    session: {
      get: vi.fn(async (key?: string | string[]) => {
        if (typeof key === 'string') return key in Object.fromEntries(store) ? { [key]: store.get(key) } : {};
        return Object.fromEntries(store);
      }),
      set: vi.fn(async (entries: Record<string, unknown>) => {
        const changes: Record<string, { newValue?: unknown }> = {};
        for (const [k, v] of Object.entries(entries)) {
          store.set(k, v);
          changes[k] = { newValue: v };
        }
        onChanged.emit(changes, 'session');
      }),
      remove: vi.fn(async (keys: string | string[]) => {
        const list = Array.isArray(keys) ? keys : [keys];
        const changes: Record<string, { newValue?: unknown }> = {};
        for (const k of list) {
          store.delete(k);
          changes[k] = { newValue: undefined };
        }
        onChanged.emit(changes, 'session');
      }),
    },
  };
}

function stubChrome(overrides: {
  sendMessage?: ReturnType<typeof vi.fn>;
  bookmarkRoots?: chrome.bookmarks.BookmarkTreeNode[];
  tabUrl?: string;
  runtimeId?: string;
  manifestVersion?: string;
  installType?: string;
  permissionsContains?: ReturnType<typeof vi.fn>;
  permissionsRequest?: ReturnType<typeof vi.fn>;
} = {}) {
  const storageStub = createSessionStorageStub();
  const sendMessage = overrides.sendMessage ?? vi.fn().mockResolvedValue({ ok: false, error: 'NO_WEB_PAGE' });
  const defaultRoots: chrome.bookmarks.BookmarkTreeNode[] = [
    {
      id: '0',
      title: '',
      syncing: false,
      children: [
        { id: '1', parentId: '0', title: 'Bookmarks Bar', folderType: 'bookmarks-bar', syncing: false, children: [] },
      ],
    },
  ];
  const tab = overrides.tabUrl
    ? { id: 10, windowId: 1, url: overrides.tabUrl, title: 'Current Page', active: true } as chrome.tabs.Tab
    : undefined;
  const chromeMock = {
    runtime: {
      id: overrides.runtimeId ?? 'dotmark-test-id',
      getManifest: () => ({ version: overrides.manifestVersion ?? '1.4.18' }),
      getURL: (path: string) => `chrome-extension://dotmark-test-id/${path}`,
      sendMessage,
      onMessage: eventStub(),
      reload: vi.fn(),
    },
    management: overrides.installType
      ? { getSelf: vi.fn().mockResolvedValue({ installType: overrides.installType }) }
      : undefined,
    permissions: {
      contains: overrides.permissionsContains ?? vi.fn().mockResolvedValue(true),
      request: overrides.permissionsRequest ?? vi.fn().mockResolvedValue(true),
      remove: vi.fn().mockResolvedValue(true),
      onAdded: eventStub(),
      onRemoved: eventStub(),
    },
    bookmarks: {
      getTree: vi.fn().mockResolvedValue(overrides.bookmarkRoots ?? defaultRoots),
      get: vi.fn().mockResolvedValue([]),
      create: vi.fn().mockResolvedValue({ id: 'created-1' }),
      move: vi.fn().mockResolvedValue({}),
      remove: vi.fn().mockResolvedValue(undefined),
      removeTree: vi.fn().mockResolvedValue(undefined),
      update: vi.fn().mockResolvedValue({}),
      onCreated: eventStub(),
      onRemoved: eventStub(),
      onChanged: eventStub(),
      onMoved: eventStub(),
      onChildrenReordered: eventStub(),
      onImportEnded: eventStub(),
    },
    tabs: {
      query: vi.fn().mockResolvedValue(tab ? [tab] : []),
      getCurrent: vi.fn().mockResolvedValue({ id: 99, windowId: 1 }),
      create: vi.fn().mockResolvedValue({}),
      onActivated: eventStub(),
      onRemoved: eventStub(),
      onDetached: eventStub(),
      onAttached: eventStub(),
      onUpdated: eventStub(),
      onCreated: eventStub(),
    },
    windows: {
      getCurrent: vi.fn().mockResolvedValue({ id: 1 }),
    },
    alarms: {
      create: vi.fn().mockResolvedValue(undefined),
      clear: vi.fn().mockResolvedValue(true),
    },
    storage: {
      session: storageStub.session,
      onChanged: storageStub.onChanged,
    },
  };
  vi.stubGlobal('chrome', chromeMock);
  return { chromeMock, storageStub, sendMessage };
}

async function setControlValue(
  window: { Event: typeof Event },
  el: HTMLInputElement | HTMLTextAreaElement,
  value: string,
) {
  el.value = value;
  const propsKey = Object.keys(el).find(key => key.startsWith('__reactProps$'));
  const props = propsKey
    ? (el as unknown as Record<string, { onChange?: (e: { currentTarget: typeof el; target: typeof el }) => void }>)[propsKey]
    : undefined;
  await act(async () => {
    if (props?.onChange) props.onChange({ currentTarget: el, target: el });
    else el.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
}

async function setCheckboxChecked(
  window: { Event: typeof Event },
  el: HTMLInputElement,
  checked: boolean,
) {
  el.checked = checked;
  const propsKey = Object.keys(el).find(key => key.startsWith('__reactProps$'));
  const props = propsKey
    ? (el as unknown as Record<string, { onChange?: (e: { currentTarget: HTMLInputElement; target: HTMLInputElement }) => void }>)[propsKey]
    : undefined;
  await act(async () => {
    if (props?.onChange) props.onChange({ currentTarget: el, target: el });
    else el.dispatchEvent(new window.Event('change', { bubbles: true }));
  });
}

async function waitForAct(assertion: () => void | Promise<void>, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 20));
    });
    try {
      await assertion();
      return;
    } catch {
      // Keep polling inside act() until condition settles or timeout expires.
    }
  }
  await assertion();
}

async function flushUi(ms = 25) {
  await act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });
}

function makeItem(id: string, overrides: Partial<Item> = {}): Item {
  const now = 1_700_000_000_000;
  return {
    id,
    entryType: 'webpage',
    url: `https://example.com/${id}`,
    canonicalKey: `example.com/${id}`,
    title: `Title ${id}`,
    summary: '',
    siteName: 'example.com',
    coverUrl: '',
    faviconUrl: '',
    projectId: null,
    groupId: null,
    inDashboard: false,
    readState: 'unread',
    readAt: null,
    scrollY: 0,
    createdAt: now,
    savedAt: now,
    updatedAt: now,
    archivedAt: null,
    deletedAt: null,
    sortOrder: 0,
    titleEdited: false,
    summaryEdited: false,
    coverEdited: false,
    aiSuggestion: null,
    ...overrides,
  };
}

function makeProject(id: string, name: string): Project {
  const now = 1_700_000_000_000;
  return {
    id,
    name,
    description: '',
    icon: 'folder',
    pinned: false,
    sortOrder: 0,
    coverItemIds: [],
    archivedAt: null,
    visibility: 'private',
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
  };
}

function makeGroup(id: string, projectId: string, name: string): BoardGroup {
  const now = 1_700_000_000_000;
  return {
    id,
    projectId,
    name,
    sortOrder: 0,
    collapsed: false,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
  };
}

describe('v1.4.19 AI, Privacy Lock, Remote Sync, and Performance fixes', () => {
  it('Item 1 (B1): gates Settings backups, Obsidian ZIP, and cleanup behind Privacy Lock when locked', async () => {
    const { document, window, container } = setupDom();
    stubChrome();
    const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:test');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const downloadSpy = vi.spyOn(window.HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    const privProj = await createProject('Secret Vault');
    await setPrivateProject(privProj.id, true);
    const saved = await savePage({
      url: 'https://secret.example/doc',
      title: 'Top Secret Doc',
      summary: '',
      siteName: 'secret.example',
      coverUrl: '',
      faviconUrl: '',
    }, privProj.id);
    await trashSavedPages([saved.id]);
    await enablePrivacyLock('pass1234');
    await lockPrivacyMode();

    const settings = {
      id: 'preferences' as const,
      language: 'en' as const,
      theme: 'system' as const,
      defaultSort: 'custom' as const,
      askFolderOnSingle: false,
      askFolderOnBatch: true,
      autoMarkReading: false,
      trashCleanDays: 30 as const,
      readCleanDays: 90 as const,
      readCleanupMode: 'manual' as const,
      aiFeatures: { autoClassify: 'manual' as const, summary: false, noteGen: false, organizeBookmarks: false, organizeBoard: false },
      updatedAt: Date.now(),
    };

    const root = createRoot(container);
    try {
      // 1. SettingsProjectBoards: Board Backup requires Privacy Unlock before exporting/downloading.
      await act(async () => { root.render(createElement(SettingsProjectBoards, { locale: 'en', settings })); });
      await flushUi();

      const boardBackupBtn = [...document.querySelectorAll<HTMLButtonElement>('[data-testid="backup-boards"] button')]
        .find(btn => btn.textContent === settingsMessages.en.exportBackup)!;
      await act(async () => { boardBackupBtn.click(); });
      await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="sync-choice-confirm-btn"]')!.click(); });
      await waitForAct(() => {
        expect(document.querySelector('[data-testid="privacy-unlock-form"]')).not.toBeNull();
      });
      expect(downloadSpy).not.toHaveBeenCalled();

      // Cancel unlock -> nothing downloaded, modal closed, backup busy cleared.
      await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="privacy-unlock-cancel"]')!.click(); });
      await flushUi();
      expect(document.querySelector('[data-testid="privacy-unlock-form"]')).toBeNull();
      expect(downloadSpy).not.toHaveBeenCalled();

      // 2. SettingsBoardCleanup: Clear Trash requires Privacy Unlock before revealing private trashed counts.
      const clearTrashBtn = document.querySelector<HTMLButtonElement>('[data-testid="trash-cleanup-row"] button.settings-button')!;
      expect(clearTrashBtn.disabled).toBe(false);
      await act(async () => { clearTrashBtn.click(); });
      await waitForAct(() => {
        expect(document.querySelector('[data-testid="privacy-unlock-form"]')).not.toBeNull();
      });
      // Confirm cleanup modal must NOT have opened yet (no private count leak).
      expect(document.querySelector('.settings-confirm-details')).toBeNull();
      await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="privacy-unlock-cancel"]')!.click(); });
      await flushUi();

      // 3. SettingsCollection: Bookmark Backup requires Privacy Unlock while locked, and exports once unlocked.
      await act(async () => { root.render(createElement(SettingsCollection, { locale: 'en' })); });
      await flushUi();
      const bmBackupBtn = [...document.querySelectorAll<HTMLButtonElement>('[data-testid="backup-bookmarks"] button')]
        .find(btn => btn.textContent === settingsMessages.en.exportBackup)!;
      await act(async () => { bmBackupBtn.click(); });
      await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="sync-choice-confirm-btn"]')!.click(); });
      await waitForAct(() => {
        expect(document.querySelector('[data-testid="privacy-unlock-form"]')).not.toBeNull();
      });
      expect(createObjectURL).not.toHaveBeenCalled();

      // Enter valid password -> unlocks and completes the bookmark backup download.
      const pwdInput = document.querySelector<HTMLInputElement>('[data-testid="privacy-unlock-input"]')!;
      await setControlValue(window, pwdInput, 'pass1234');
      await act(async () => {
        document.querySelector<HTMLFormElement>('[data-testid="privacy-unlock-form"]')!
          .dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
      });
      await waitForAct(() => {
        expect(document.querySelector('[data-testid="privacy-unlock-form"]')).toBeNull();
        expect(downloadSpy).toHaveBeenCalledTimes(1);
      });

      // Re-lock and verify SettingsBoardCleanup direct unlock path also succeeds.
      await act(async () => {
        await lockPrivacyMode();
        root.render(createElement(SettingsBoardCleanup, { locale: 'en', settings }));
      });
      await flushUi();
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-testid="trash-cleanup-row"] button.settings-button')!.click();
      });
      await waitForAct(() => {
        expect(document.querySelector('[data-testid="privacy-unlock-form"]')).not.toBeNull();
      });
    } finally {
      await act(async () => { root.unmount(); });
    }
  });

  it('Item 2 (BUG-2): isolates saved credentials across Git platforms/origins, resets apiBaseUrl, and clears E2EE passphrase cleanly', async () => {
    const sendMessage = vi.fn(async (msg: { type: string }) => {
      if (msg.type === REMOTE_SYNC_MSG_TEST) return { ok: true, data: { ok: true } };
      return { ok: true, data: {} };
    });
    const { document, window, container } = setupDom();
    stubChrome({ sendMessage, permissionsContains: vi.fn().mockResolvedValue(true) });

    await saveGitConfig({
      provider: 'github',
      apiBaseUrl: 'https://api.github.com',
      owner: 'alice',
      repo: 'dotmark',
      branch: 'main',
      pathPrefix: 'dotmark',
      token: 'ghp_saved_secret',
      e2eePassphrase: 'my-secret-passphrase',
      scope: { ...DEFAULT_REMOTE_SYNC_SCOPE, e2eeEnabled: true },
    });
    const initialConfig = await getRemoteSyncConfig();

    const root = createRoot(container);
    let latestConfig: RemoteSyncConfigState = initialConfig;
    try {
      await act(async () => {
        root.render(createElement(SettingsRemoteSyncTab, {
          provider: 'git',
          locale: 'en',
          config: latestConfig,
          busy: false,
          onConfigChange: next => { latestConfig = next; },
          onBusyChange: vi.fn(),
          onRequestInitialChoice: vi.fn(),
          onRequestExportConfig: vi.fn(),
        }));
      });

      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-testid="remote-sync-details-toggle"]')!.click();
      });
      // On saved GitHub host: saved token placeholder & export enabled.
      expect(document.querySelector<HTMLInputElement>('[data-testid="git-token-input"]')!.placeholder)
        .toBe(settingsMessages.en.remoteSecretSavedPlaceholder);
      expect(document.querySelector<HTMLButtonElement>('[data-testid="remote-sync-copy-config-btn"]')!.disabled).toBe(false);

      // Switch to Gitea and enter a custom self-hosted URL, then switch to GitLab -> apiBaseUrl MUST reset to GitLab default.
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-testid="git-platform-select"] button[value="gitea"]')!.click();
      });
      const baseUrlInput = document.querySelector<HTMLInputElement>('[data-testid="git-api-base-url-input"]')!;
      await setControlValue(window, baseUrlInput, 'https://git.internal.corp/api/v1');
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-testid="git-platform-select"] button[value="gitlab"]')!.click();
      });
      expect(baseUrlInput.value).toBe('https://gitlab.com/api/v4');

      // Inherited GitHub token MUST be invalidated for GitLab: export disabled, placeholder reset, test rejected locally.
      expect(document.querySelector<HTMLButtonElement>('[data-testid="remote-sync-copy-config-btn"]')!.disabled).toBe(true);
      expect(document.querySelector<HTMLInputElement>('[data-testid="git-token-input"]')!.placeholder)
        .toBe(settingsMessages.en.gitTokenPlaceholder);
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-testid="remote-sync-test-btn"]')!.click();
      });
      expect(sendMessage).not.toHaveBeenCalled();
      expect(document.querySelector('[role="alert"]')?.textContent).toBe(settingsMessages.en.remoteSyncValidationRequired);

      // Switch back to GitHub, toggle E2EE OFF -> re-toggling E2EE ON must NOT inherit old passphrase.
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-testid="git-platform-select"] button[value="github"]')!.click();
      });
      const e2eeSwitch = document.querySelector<HTMLInputElement>('[data-testid="remote-scope-e2ee"]')!;
      await setCheckboxChecked(window, e2eeSwitch, false);
      await setCheckboxChecked(window, e2eeSwitch, true);
      expect(document.querySelector<HTMLInputElement>('[data-testid="remote-e2ee-passphrase-input"]')!.placeholder)
        .toBe(settingsMessages.en.remoteSyncE2eePassphrasePlaceholder);
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-testid="remote-sync-test-btn"]')!.click();
      });
      expect(document.querySelector('[role="alert"]')?.textContent).toBe(settingsMessages.en.remoteSyncValidationPassphraseRequired);

      // Now turn E2EE OFF and save & test -> stored E2EE passphrase is cleared from localSecrets!
      await setCheckboxChecked(window, e2eeSwitch, false);
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-testid="remote-sync-test-btn"]')!.click();
        await new Promise(resolve => setTimeout(resolve, 40));
      });
      const secret = await getRemoteSyncSecret('sync-git');
      expect(secret?.e2eePassphrase).toBeUndefined();

      // Also verify WebDAV host origin change invalidates inherited password in validateDraft & canExportConfig.
      await saveWebDavConfig({
        endpoint: 'https://dav-a.example/dav',
        username: 'bob',
        password: 'dav-password-a',
        remoteDir: 'DotMark',
        scope: { ...DEFAULT_REMOTE_SYNC_SCOPE },
      });
      const davConfig = await getRemoteSyncConfig();
      await act(async () => {
        root.render(createElement(SettingsRemoteSyncTab, {
          provider: 'webdav',
          locale: 'en',
          config: davConfig,
          busy: false,
          onConfigChange: vi.fn(),
          onBusyChange: vi.fn(),
          onRequestInitialChoice: vi.fn(),
          onRequestExportConfig: vi.fn(),
        }));
      });
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-testid="remote-sync-details-toggle"]')!.click();
      });
      expect(document.querySelector<HTMLButtonElement>('[data-testid="remote-sync-copy-config-btn"]')!.disabled).toBe(false);
      await setControlValue(window, document.querySelector<HTMLInputElement>('[data-testid="webdav-endpoint-input"]')!, 'https://dav-b.example/dav');
      expect(document.querySelector<HTMLButtonElement>('[data-testid="remote-sync-copy-config-btn"]')!.disabled).toBe(true);
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-testid="remote-sync-test-btn"]')!.click();
      });
      expect(document.querySelector('[role="alert"]')?.textContent).toBe(settingsMessages.en.remoteSyncValidationRequired);
    } finally {
      await act(async () => { root.unmount(); });
    }
  });

  it('Item 3 (BUG-1): allows opening Unsorted/Inbox in AI Mode when unmatched items remain, and falls back when 0 remain', async () => {
    const { document, container } = setupDom();
    const aiCfg: AiConfig = { provider: 'openai', apiKey: 'sk-test', model: 'gpt-4o-mini', baseUrl: 'https://api.openai.com/v1' };
    await saveAiSecret(aiCfg);
    await recordAiHealthSuccess(aiCfg);

    const eng = await createProject('Engineering');
    const itemMatched = await savePage({
      url: 'https://matched.example', title: 'Matched Card', summary: '', siteName: 'matched.example', coverUrl: '', faviconUrl: '',
    }, null);
    const itemUnmatched = await savePage({
      url: 'https://unmatched.example', title: 'Unmatched Card', summary: '', siteName: 'unmatched.example', coverUrl: '', faviconUrl: '',
    }, null);

    let assignBoth = false;
    const sendMessage = vi.fn(async (msg: { type: string; scopeKey?: string }) => {
      if (msg.type === 'DOTMARK_AI_BOARD_LENS') {
        const plan: AiBoardLensPlan = {
          scopeKey: msg.scopeKey ?? 'ai-perspective',
          fingerprint: assignBoth ? 'fp-2' : 'fp-1',
          language: 'en',
          generatedAt: Date.now(),
          existingAssignments: assignBoth
            ? { [itemMatched.id]: eng.id, [itemUnmatched.id]: eng.id }
            : { [itemMatched.id]: eng.id },
          virtualFolders: [],
          itemNotes: {},
        };
        return { ok: true, data: { plan, fromCache: false } };
      }
      return { ok: false, error: 'NO_WEB_PAGE' };
    });
    stubChrome({ sendMessage });

    const root = createRoot(container);
    try {
      await act(async () => { root.render(createElement(Board)); });
      await waitForAct(() => {
        expect(document.querySelector<HTMLButtonElement>('[data-testid="board-mode-ai"]')?.disabled).toBe(false);
      });

      await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="board-mode-ai"]')!.click(); });
      await waitForAct(() => {
        const inboxBtn = [...document.querySelectorAll<HTMLButtonElement>('.board-navigation .board-nav-item')]
          .find(btn => btn.textContent?.includes(boardMessages.en.inbox));
        expect(inboxBtn).toBeDefined();
        expect(inboxBtn?.textContent).toContain('1');
      });

      // Click Inbox in AI mode -> must show Inbox view with ONLY Unmatched Card!
      const inboxBtn = [...document.querySelectorAll<HTMLButtonElement>('.board-navigation .board-nav-item')]
        .find(btn => btn.textContent?.includes(boardMessages.en.inbox))!;
      await act(async () => { inboxBtn.click(); });
      await waitForAct(() => {
        expect(document.getElementById('board-view-title')?.textContent).toBe(boardMessages.en.inbox);
        expect(document.body.textContent).toContain('Unmatched Card');
        expect(document.body.textContent).not.toContain('Matched Card');
      });

      // Reclassify so 0 unmatched items remain -> automatically falls back to All Boards.
      assignBoth = true;
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-testid="board-ai-lens-regenerate"]')!.click();
      });
      await waitForAct(() => {
        expect(document.getElementById('board-view-title')?.textContent).toBe(boardMessages.en.allProjects);
      });
    } finally {
      await act(async () => { root.unmount(); });
    }
  });

  it('Item 4 (BUG-3 & BUG-4): blocks 4-locale fallback folder variants and strips disallowed buckets from pre-v1.4.18 cached plans', async () => {
    const disallowed = [
      '其他书签分类', '其他网页收藏', '其他收藏夹', '其他类', '其他（待整理）', '其他/杂项', '📁 其他',
      'Other Websites', 'Other Resources', 'Other Sites', 'General Bookmarks', 'General Links', 'Unsorted Sites', 'Misc Stuff', 'Reading Inbox', 'Bookmark Inbox',
      '雑多なリンク', 'その他アイテム', 'その他のサイト', 'あとで読む', '後で読む',
      'Otras páginas', 'Otras carpetas', 'Para organizar', 'Elementos varios', 'Marcadores sin organizar',
    ];
    for (const name of disallowed) {
      expect(isDisallowedAiFolderName(name), `expected disallowed: ${name}`).toBe(true);
    }

    const allowed = ['开发工具', '前端框架', '通用工具', 'Frontend Frameworks', 'General Tools', '開発ツール', 'Herramientas', 'Desarrollo web'];
    for (const name of allowed) {
      expect(isDisallowedAiFolderName(name), `expected allowed: ${name}`).toBe(false);
    }

    // Pre-v1.4.18 cached Board lens plan containing disallowed virtualFolders & virtualGroups
    const boardItems = [
      { id: 'i1', title: 'React Docs', url: 'https://react.dev', summary: '', projectId: null, readState: 'unread' as const, updatedAt: 1 },
      { id: 'i2', title: 'Random Note', url: 'https://random.example', summary: '', projectId: null, readState: 'unread' as const, updatedAt: 1 },
      { id: 'i3', title: 'P1 Item A', url: 'https://a.example', summary: '', projectId: 'p1', readState: 'unread' as const, updatedAt: 1 },
      { id: 'i4', title: 'P1 Item B', url: 'https://b.example', summary: '', projectId: 'p1', readState: 'unread' as const, updatedAt: 1 },
    ];
    const boardProjects = [{ id: 'p1', name: 'Engineering' }];
    const boardFp = computeBoardLensFingerprint(boardItems, boardProjects, 'zh-CN');
    const staleBoardPlan: AiBoardLensPlan = {
      scopeKey: 'ai-perspective',
      fingerprint: boardFp,
      language: 'zh-CN',
      generatedAt: Date.now(),
      existingAssignments: { i1: 'p1' },
      virtualFolders: [
        { id: 'ai-folder-1', name: '其他书签分类', reason: '', itemIds: ['i2'] },
        { id: 'ai-folder-2', name: '前端框架', reason: '', itemIds: [] },
      ],
      virtualGroups: [
        { id: 'ai-group-1', projectId: 'p1', name: '杂项', itemIds: ['i3', 'i4'] },
      ],
      evaluatedItemIds: ['i1', 'i2', 'i3', 'i4'],
      itemNotes: {},
    };
    await writeJsonLocalHandle(AI_BOARD_LENS_CACHE_HANDLE_ID, { 'ai-perspective': staleBoardPlan });

    // decodeBoardLensPlan strips disallowed folders/groups and excludes their items from evaluatedItemIds.
    const decodedBoard = await getCachedBoardLens('ai-perspective', boardFp);
    expect(decodedBoard?.virtualFolders.map(f => f.name)).toEqual(['前端框架']);
    expect(decodedBoard?.virtualGroups).toEqual([]);
    expect(decodedBoard?.evaluatedItemIds).toEqual(['i1']);

    // generateBoardLensIncremental bypasses fast-return on in-memory stale plan with disallowed buckets,
    // re-evaluates invalidated items, and never feeds disallowed names into reusableFolders/reusableGroups.
    const capturedUserPayloads: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const parsedBody = JSON.parse(String(init?.body ?? '{}')) as { messages?: Array<{ role: string; content: string }> };
      const userMsg = parsedBody.messages?.find(msg => msg.role === 'user')?.content ?? '';
      capturedUserPayloads.push(userMsg);
      return new Response(JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ assignments: [] }) } }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }));
    const aiCfg: AiConfig = { provider: 'openai', apiKey: 'sk-test', model: 'gpt-4o-mini', baseUrl: 'https://api.openai.com/v1' };
    const incBoard = await generateBoardLensIncremental(aiCfg, {
      scopeKey: 'ai-perspective',
      items: boardItems,
      projects: boardProjects,
      language: 'zh-CN',
    }, staleBoardPlan);
    expect(incBoard.fromCache).toBe(false);
    expect(incBoard.plan.virtualFolders).toEqual([]);
    expect(incBoard.plan.virtualGroups).toEqual([]);
    expect(capturedUserPayloads.join('\n')).not.toContain('其他书签分类');
    expect(capturedUserPayloads.join('\n')).not.toContain('杂项');

    // Pre-v1.4.18 cached Bookmark lens plan containing disallowed virtualFolders
    const bmItems = [{ id: 'bm-1', title: 'Loose Link', url: 'https://loose.example', parentId: '1' }];
    const bmFolders = [{ id: 'f1', title: 'Docs', path: 'Docs' }];
    const bmFp = computeBookmarkLensFingerprint(bmItems, bmFolders, 'en');
    const staleBmPlan: AiBookmarkLensPlan = {
      scopeKey: 'ai-bm',
      fingerprint: bmFp,
      language: 'en',
      generatedAt: Date.now(),
      existingAssignments: {},
      virtualFolders: [{ id: 'ai-bm-1', name: 'Other Websites', itemIds: ['bm-1'] }],
      evaluatedItemIds: ['bm-1'],
    };
    await writeJsonLocalHandle(AI_BOOKMARK_LENS_CACHE_HANDLE_ID, { 'ai-bm': staleBmPlan });
    const decodedBm = await getCachedBookmarkLens('ai-bm', bmFp);
    expect(decodedBm?.virtualFolders).toEqual([]);
    expect(decodedBm?.evaluatedItemIds).toEqual([]);

    const bmUserPayloads: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const parsedBody = JSON.parse(String(init?.body ?? '{}')) as { messages?: Array<{ role: string; content: string }> };
      const userMsg = parsedBody.messages?.find(msg => msg.role === 'user')?.content ?? '';
      bmUserPayloads.push(userMsg);
      return new Response(JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ assignments: [] }) } }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }));
    const incBm = await generateBookmarkLensIncremental(aiCfg, {
      scopeKey: 'ai-bm',
      items: bmItems,
      folders: bmFolders,
      language: 'en',
    }, staleBmPlan);
    expect(incBm.fromCache).toBe(false);
    expect(incBm.plan.virtualFolders).toEqual([]);
    expect(bmUserPayloads.join('\n')).not.toContain('Other Websites');
  });

  it('Item 5 (BUG-5): preserves PureNotePanel Undo history when note.id transitions from undefined to saved UUID', async () => {
    const { document, window, container } = setupDom();
    stubChrome();
    const savedNote: Note = {
      id: 'note-uuid-1',
      itemId: 'item-1',
      sourceUrl: 'https://example.com/item-1',
      handwrittenMd: 'First draft',
      aiSummaryMd: '',
      displayMode: 'text',
      anchors: [],
      createdAt: 1,
      updatedAt: 1,
      deletedAt: null,
    };

    const root = createRoot(container);
    try {
      let currentNote: Note | undefined = undefined;
      const renderPanel = async () => {
        await act(async () => {
          root.render(createElement(PureNotePanel, {
            note: currentNote,
            messages: messages.en,
            onBack: vi.fn(),
            onSave: async md => {
              currentNote = { ...savedNote, handwrittenMd: md };
              return currentNote;
            },
            aiNoteEnabled: true,
            onGenerateAiNote: async () => {
              currentNote = { ...savedNote, handwrittenMd: 'AI generated body' };
              return { verifiedCount: 1, droppedCount: 0, generatedMd: 'AI generated body', note: currentNote };
            },
          }));
        });
      };

      await renderPanel();
      // Switch from default reading mode into edit mode
      const editModeBtn = document.querySelector<HTMLButtonElement>('button[data-note-mode="edit"]')!;
      await act(async () => { editModeBtn.click(); });
      const textarea = () => document.querySelector<HTMLTextAreaElement>('textarea.pure-note-input')!;
      const undoBtn = () => document.querySelector<HTMLButtonElement>('[data-testid="note-undo-btn"]')!;
      expect(undoBtn().disabled).toBe(true);

      await setControlValue(window, textarea(), 'First draft');
      expect(undoBtn().disabled).toBe(false);

      // Simulate autosave creating note row with new UUID -> Undo must stay enabled!
      currentNote = { ...savedNote, handwrittenMd: 'First draft' };
      await renderPanel();
      expect(undoBtn().disabled).toBe(false);

      // Click Undo -> restores empty draft before "First draft"
      await act(async () => { undoBtn().click(); });
      expect(textarea().value).toBe('');
    } finally {
      await act(async () => { root.unmount(); });
    }
  });

  it('Item 6 (BUG-6): opens manual paste panel when clipboard has unrelated text and ignores stale readText after tab switch', async () => {
    const pendingRead = deferred<string>();
    const readText = vi.fn<() => Promise<string>>()
      .mockResolvedValueOnce('just some random clipboard sentence')
      .mockReturnValueOnce(pendingRead.promise);
    const { document, container } = setupDom({ clipboardReadText: readText });
    const onApplyParsed = vi.fn(() => []);

    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(createElement(SettingsRemoteSyncAiHelper, {
          provider: 'git',
          gitProvider: 'github',
          locale: 'en',
          busy: false,
          existingSecrets: { password: false, token: false, e2eePassphrase: false },
          onApplyParsed,
        }));
      });

      // Unrelated clipboard text -> shows error AND opens manual paste panel!
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-testid="remote-ai-paste-toggle-btn"]')!.click();
      });
      await waitForAct(() => {
        expect(document.querySelector('[data-testid="remote-ai-paste-panel"]')).not.toBeNull();
        expect(document.querySelector('[data-testid="remote-ai-helper-feedback"]')?.getAttribute('role')).toBe('alert');
      });

      // Close manual panel, trigger second quick paste, then switch provider before clipboard resolves.
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-testid="remote-ai-paste-toggle-btn"]')!.click();
      });
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-testid="remote-ai-paste-toggle-btn"]')!.click();
      });
      await act(async () => {
        root.render(createElement(SettingsRemoteSyncAiHelper, {
          provider: 'webdav',
          gitProvider: 'github',
          locale: 'en',
          busy: false,
          existingSecrets: { password: false, token: false, e2eePassphrase: false },
          onApplyParsed,
        }));
      });
      await act(async () => {
        pendingRead.resolve('{"provider":"webdav","endpoint":"https://stale.example/dav"}');
      });
      // Stale readText from prior tab MUST be ignored.
      expect(onApplyParsed).not.toHaveBeenCalled();
      expect(document.querySelector('[data-testid="remote-ai-paste-panel"]')).toBeNull();
    } finally {
      await act(async () => { root.unmount(); });
    }
  });

  it('Item 7 (BUG-7 / B9 UI): maps PRIVACY_LOCK_ALREADY_ENABLED and PRIVACY_LOCK_NOT_ENABLED to operation-failed instead of wrong-password', async () => {
    const { document, window, container } = setupDom();
    stubChrome();
    vi.spyOn(remoteSyncModule, 'exportPortableRemoteSyncConfig')
      .mockRejectedValueOnce(new Error('PRIVACY_LOCK_ALREADY_ENABLED'));

    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(createElement(SettingsRemoteConfigExportModal, {
          pending: {
            provider: 'webdav',
            targetLabel: 'WebDAV',
            draft: { endpoint: 'https://dav.example/dav', username: 'u', remoteDir: 'DotMark' },
          },
          locale: 'en',
          onCopied: vi.fn(),
          onClose: vi.fn(),
        }));
      });

      await waitForAct(() => {
        expect(document.querySelector('[data-testid="remote-export-new-password-input"]')).not.toBeNull();
      });

      await setControlValue(window, document.querySelector<HTMLInputElement>('[data-testid="remote-export-new-password-input"]')!, 'pass1234');
      await setControlValue(window, document.querySelector<HTMLInputElement>('[data-testid="remote-export-confirm-password-input"]')!, 'pass1234');
      await act(async () => {
        document.querySelector<HTMLFormElement>('[data-testid="remote-export-password-form"]')!
          .dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
      });

      await waitForAct(() => {
        const err = document.querySelector('[data-testid="remote-export-error"]')?.textContent;
        expect(err).toBe(privacyLockMessages.en.errorOperationFailed);
        expect(err).not.toBe(privacyLockMessages.en.errorWrongPassword);
      });
    } finally {
      await act(async () => { root.unmount(); });
    }
  });

  it('Item 8 (BUG-8): renders SyncChoiceModal inline error, blocks remote-sync double-submit, and resets parent busy on unmount', async () => {
    const { document, container } = setupDom();
    const pendingTest = deferred<{ ok: boolean; data?: { ok: boolean } }>();
    const sendMessage = vi.fn(() => pendingTest.promise);
    stubChrome({ sendMessage, permissionsContains: vi.fn().mockResolvedValue(true) });

    const root = createRoot(container);
    try {
      // 1. SyncChoiceModal inline error rendering
      await act(async () => {
        root.render(createElement(SyncChoiceModal, {
          open: true,
          testId: 'choice-test',
          titleId: 'choice-title',
          radioName: 'choice-mode',
          title: 'Initial Sync',
          description: 'Pick mode',
          options: [{ value: 'merge', title: 'Merge', description: 'Smart merge' }],
          selected: 'merge',
          error: 'Backup download failed',
          confirmLabel: 'Confirm',
          cancelLabel: 'Cancel',
          closeLabel: 'Close',
          onSelect: vi.fn(),
          onConfirm: vi.fn(),
          onCancel: vi.fn(),
        }));
      });
      const errEl = document.querySelector('[data-testid="sync-choice-error"]');
      expect(errEl?.getAttribute('role')).toBe('alert');
      expect(errEl?.textContent).toBe('Backup download failed');

      // 2. SettingsRemoteSyncTab double-submit guard + unmount onBusyChange(false)
      await saveWebDavConfig({
        endpoint: 'https://dav.example/dav',
        username: 'alice',
        password: 'pw',
        remoteDir: 'DotMark',
        scope: { ...DEFAULT_REMOTE_SYNC_SCOPE },
      });
      const cfg = await getRemoteSyncConfig();
      const busyCalls: boolean[] = [];
      await act(async () => {
        root.render(createElement(SettingsRemoteSyncTab, {
          provider: 'webdav',
          locale: 'en',
          config: cfg,
          busy: false,
          onConfigChange: vi.fn(),
          onBusyChange: next => busyCalls.push(next),
          onRequestInitialChoice: vi.fn(),
        }));
      });

      // Expand details drawer so "Save & Test" is visible on demand.
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-testid="remote-sync-details-toggle"]')!.click();
      });
      const testBtn = document.querySelector<HTMLButtonElement>('[data-testid="remote-sync-test-btn"]')!;
      // Rapid double-click before React re-renders `busy` prop from parent
      await act(async () => {
        testBtn.click();
        testBtn.click();
        await new Promise(resolve => setTimeout(resolve, 35));
      });
      expect(sendMessage).toHaveBeenCalledTimes(1);
      expect(busyCalls).toEqual([true]);

      // Unmount while request is still pending -> MUST notify parent onBusyChange(false)!
      await act(async () => { root.unmount(); });
      expect(busyCalls).toEqual([true, false]);
      await act(async () => {
        pendingTest.resolve({ ok: true, data: { ok: true } });
        await Promise.resolve();
      });
    } finally {
      await act(async () => { root.unmount(); });
    }
  });

  it('Item 9 (B5 + B6 + B10): enforces Privacy Lock across edit/move dialogs, sidebar drag, descendant folder guards, fail-closed trash, and URL-match oracle removal', async () => {
    const { document, container } = setupDom();
    const pubProj = makeProject('p-pub', 'Public Board');
    const privProj = makeProject('p-priv', 'Hidden Secret Board');
    const pubGroup = makeGroup('g-pub', 'p-pub', 'Public Group');
    const privGroup = makeGroup('g-priv', 'p-priv', 'Secret SubGroup');
    const pubItem = makeItem('item-pub', { projectId: 'p-pub' });

    const bookmarkTree: chrome.bookmarks.BookmarkTreeNode[] = [
      {
        id: '1',
        parentId: '0',
        title: 'Bookmarks Bar',
        folderType: 'bookmarks-bar',
        syncing: false,
        children: [
          {
            id: 'f-work',
            parentId: '1',
            title: 'Work',
            syncing: false,
            children: [
              {
                id: 'f-secret',
                parentId: 'f-work',
                title: 'Secret Subfolder',
                syncing: false,
                children: [
                  { id: 'f-deep', parentId: 'f-secret', title: 'Deep Private', syncing: false, children: [] },
                ],
              },
            ],
          },
          { id: 'f-public', parentId: '1', title: 'Public Folder', syncing: false, children: [] },
        ],
      },
    ];
    const privateFolders = new Set(['f-secret']);

    // 1. hasPrivateBookmarkDescendant pure logic
    expect(hasPrivateBookmarkDescendant(bookmarkTree, 'f-work', privateFolders)).toBe(true);
    expect(hasPrivateBookmarkDescendant(bookmarkTree, '1', privateFolders)).toBe(true);
    expect(hasPrivateBookmarkDescendant(bookmarkTree, 'f-secret', privateFolders)).toBe(false);
    expect(hasPrivateBookmarkDescendant(bookmarkTree, 'f-public', privateFolders)).toBe(false);

    stubChrome({ bookmarkRoots: [{ id: '0', title: '', syncing: false, children: bookmarkTree }] });
    const root = createRoot(container);
    try {
      // 2. BoardDialogs filters locked private projects/groups from PopupEditDialog & strips locked bookmark subfolders
      const fakeDirectory = {
        directoryMenu: undefined,
        directoryEdit: undefined,
        showMenu: vi.fn(),
        closeMenu: vi.fn(),
        closeAll: vi.fn(),
        chooseAction: vi.fn(),
        executeAction: vi.fn(),
        openAction: vi.fn(),
        closeDialog: vi.fn(),
        saveChange: vi.fn(),
      } as unknown as ReturnType<typeof useBoardDirectoryMenu>;

      await act(async () => {
        root.render(createElement(BoardDialogs, {
          view: 'boards',
          locale: 'en',
          messages: boardMessages.en,
          busy: false,
          projects: [pubProj, privProj],
          boardGroups: [pubGroup, privGroup],
          privateProjectIds: new Set(['p-priv']),
          privateBookmarkFolderIds: privateFolders,
          privacyLocked: true,
          bookmarkRoots: bookmarkTree,
          directory: fakeDirectory,
          creating: false,
          creatingGroup: false,
          editingItem: pubItem,
          run: vi.fn().mockResolvedValue(true),
          onSetFeedback: vi.fn(),
          onRestoreItems: vi.fn(),
          onRestoreArchived: vi.fn(),
          onRestoreBookmarks: vi.fn(),
          onCloseCreate: vi.fn(),
          onCloseCreateGroup: vi.fn(),
          onSelectBookmarkFolder: vi.fn(),
          onSelectProject: vi.fn(),
          onCloseEditItem: vi.fn(),
          onCloseEditBookmark: vi.fn(),
          onCloseConfirmation: vi.fn(),
          onAfterTrashItems: vi.fn(),
          onAfterPurge: vi.fn(),
          onCloseRestoreTarget: vi.fn(),
          onCloseNote: vi.fn(),
          onOpenUrl: vi.fn(),
        }));
      });
      // Open the custom project select dropdown to inspect available project options
      await act(async () => {
        document.querySelector<HTMLButtonElement>('#edit-pin-project-select')!.click();
      });
      const projectSelectText = [...document.querySelectorAll('[role="option"]')].map(el => el.textContent ?? '').join(' | ');
      expect(projectSelectText).toContain('Public Board');
      expect(projectSelectText).not.toContain('Hidden Secret Board');
      // Open group select -> only Public Group is visible, never Secret SubGroup
      await act(async () => {
        document.querySelector<HTMLButtonElement>('#edit-pin-group-select')!.click();
      });
      const groupSelectText = [...document.querySelectorAll('[role="option"]')].map(el => el.textContent ?? '').join(' | ');
      expect(groupSelectText).toContain('Public Group');
      expect(groupSelectText).not.toContain('Secret SubGroup');

      // 3. PopupBookmarkEditDialog strips locked private bookmark folders & nested descendants
      await act(async () => {
        root.render(createElement(BoardDialogs, {
          view: 'bookmarks',
          locale: 'en',
          messages: boardMessages.en,
          busy: false,
          projects: [pubProj, privProj],
          boardGroups: [pubGroup, privGroup],
          privateProjectIds: new Set(['p-priv']),
          privateBookmarkFolderIds: privateFolders,
          privacyLocked: true,
          bookmarkRoots: bookmarkTree,
          directory: fakeDirectory,
          creating: false,
          creatingGroup: false,
          editingBookmark: {
            id: 'bm-pub', parentId: 'f-public', parentTitle: 'Public Folder', index: 0,
            title: 'Example', url: 'https://example.com', domain: 'example.com', writable: true,
          },
          run: vi.fn().mockResolvedValue(true),
          onSetFeedback: vi.fn(),
          onRestoreItems: vi.fn(),
          onRestoreArchived: vi.fn(),
          onRestoreBookmarks: vi.fn(),
          onCloseCreate: vi.fn(),
          onCloseCreateGroup: vi.fn(),
          onSelectBookmarkFolder: vi.fn(),
          onSelectProject: vi.fn(),
          onCloseEditItem: vi.fn(),
          onCloseEditBookmark: vi.fn(),
          onCloseConfirmation: vi.fn(),
          onAfterTrashItems: vi.fn(),
          onAfterPurge: vi.fn(),
          onCloseRestoreTarget: vi.fn(),
          onCloseNote: vi.fn(),
          onOpenUrl: vi.fn(),
        }));
      });
      await act(async () => {
        document.querySelector<HTMLButtonElement>('#edit-bookmark-folder-select')!.click();
      });
      const bmSelectText = [...document.querySelectorAll('[role="option"]')].map(el => el.textContent ?? '').join(' | ');
      expect(bmSelectText).toContain('Public Folder');
      expect(bmSelectText).not.toContain('Secret Subfolder');
      expect(bmSelectText).not.toContain('Deep Private');

      // 4. BoardContextBar Move menu hides locked private projects
      await act(async () => {
        root.render(createElement(BoardContextBar, {
          heading: 'All',
          view: 'boards',
          section: 'active',
          showingDashboard: false,
          showingBookmarkTrash: false,
          canManageGroups: false,
          projectGroups: [],
          itemCount: 1,
          trashedItemCount: 0,
          trashedBookmarkCount: 0,
          filteredTrashedBookmarkCount: 0,
          trashRetentionDays: 30,
          readFilter: undefined,
          selecting: true,
          busy: false,
          selectedIds: ['item-pub'],
          activeSelectedIds: ['item-pub'],
          visibleSelectionItems: [{ id: 'item-pub', title: 'Pub' }],
          allVisibleSelected: true,
          projects: [pubProj, privProj],
          privateProjectIds: new Set(['p-priv']),
          privacyLocked: true,
          menu: 'move',
          activeBoardSort: 'custom',
          bookmarkSort: 'custom',
          messages: boardMessages.en,
          shared: messages.en,
          onReadFilterChange: vi.fn(),
          onMenuChange: vi.fn(),
          onToggleSelectAll: vi.fn(),
          onToggleSelecting: vi.fn(),
          onStartCreateGroup: vi.fn(),
          onChangeDashboardMembership: vi.fn(),
          onMoveSelected: vi.fn(),
          onMoveSelectedToGroup: vi.fn(),
          onArchiveSelected: vi.fn(),
          onRestoreSelected: vi.fn(),
          onConfirm: vi.fn(),
          onChangeTrashView: vi.fn(),
          onBoardSortChange: vi.fn(),
          onBookmarkSortChange: vi.fn(),
          onResetSortOnVisible: vi.fn(),
        }));
      });
      const moveMenuText = document.querySelector('.board-move-menu')?.textContent ?? '';
      expect(moveMenuText).toContain('Public Board');
      expect(moveMenuText).not.toContain('Hidden Secret Board');

      // 5. BoardSidebar disables drag/drop attributes on locked projects, and BoardBookmarkSidebar blocks dragging public parent with private descendant
      const startProjectDrag = vi.fn();
      await act(async () => {
        root.render(createElement(BoardBookmarkDragProvider, null,
          createElement(BoardSidebar, {
            inert: false,
            aiVerified: false,
            aiMode: false,
            privateProjectIds: new Set(['p-priv']),
            privateBookmarkFolderIds: privateFolders,
            privacyLocked: true,
            view: 'boards',
            section: 'active',
            category: 'all',
            showingDashboard: false,
            projects: [pubProj, privProj],
            activeItemCount: 1,
            activeCounts: { dashboardCount: 0, inboxCount: 0, byProject: new Map() },
            dragProject: undefined,
            bookmarkRoots: bookmarkTree,
            words: [],
            locale: 'en',
            messages: boardMessages.en,
            shared: messages.en,
            onReturnToSidePanel: vi.fn(),
            onChangeAiMode: vi.fn(),
            onChangeView: vi.fn(),
            onChangeSection: vi.fn(),
            onSelectProject: vi.fn(),
            onStartProjectDrag: startProjectDrag,
            onSelectBookmarkFolder: vi.fn(),
            onShowDirectoryMenu: vi.fn(),
            onStartCreate: vi.fn(),
          }),
          createElement(BoardBookmarkSidebar, {
            roots: bookmarkTree,
            active: true,
            locale: 'en',
            privateFolderIds: privateFolders,
            privacyLocked: true,
            barLabel: 'Bookmarks Bar',
            onSelectFolder: vi.fn(),
          }),
        ));
      });
      const privProjBtn = document.querySelector<HTMLButtonElement>('[data-project-order-id="p-priv"]')!;
      const pubProjBtn = document.querySelector<HTMLButtonElement>('[data-project-order-id="p-pub"]')!;
      expect(privProjBtn.getAttribute('data-project-drop')).toBeNull();
      expect(pubProjBtn.getAttribute('data-project-drop')).toBe('p-pub');
      // Public parent folder 'f-work' has locked private descendant 'f-secret' -> NOT draggable; 'f-public' IS draggable.
      expect(document.querySelector('[data-bookmark-folder-id="f-work"]')?.getAttribute('data-bookmark-folder-draggable')).toBeNull();
      expect(document.querySelector('[data-bookmark-folder-id="f-public"]')?.getAttribute('data-bookmark-folder-draggable')).toBe('true');

      // 6. Collection URL-match PrivacyUnlockModal omits targetName (no private board-name oracle leak!)
      const secretBoard = await createProject('TopSecretOracleBoard');
      await setPrivateProject(secretBoard.id, true);
      await savePage({
        url: 'https://oracle.example/page',
        title: 'Secret Page',
        summary: '',
        siteName: 'oracle.example',
        coverUrl: '',
        faviconUrl: '',
      }, secretBoard.id);
      stubChrome({ tabUrl: 'https://oracle.example/page' });
      await enablePrivacyLock('pass1234');
      await lockPrivacyMode();

      await act(async () => { root.render(createElement(Collection)); });
      await waitForAct(() => {
        const addBtn = document.querySelector<HTMLButtonElement>('.quick-save-add');
        expect(addBtn).not.toBeNull();
        expect(addBtn?.disabled).toBe(false);
      });
      await flushUi(40);
      await act(async () => {
        document.querySelector<HTMLButtonElement>('.quick-save-add')!.click();
      });
      await waitForAct(() => {
        const desc = document.querySelector('.privacy-unlock-desc')?.textContent ?? '';
        expect(desc).toBe(privacyLockMessages.en.unlockModalDescription);
        expect(desc).not.toContain('TopSecretOracleBoard');
      });

      // Clear Collection before mutating privacy handles & rendering Board to avoid un-acted cross-mount updates
      await act(async () => { root.render(null); });

      // 7. Board bookmark trash fails closed while locked && privateBookmarkFolderIds.size > 0 && !bookmarkRoots
      await setPrivateBookmarkFolder('f-secret', true);
      await trashBrowserBookmark({
        id: 'bm-nested',
        parentId: 'f-deep',
        parentTitle: 'Deep Private',
        index: 0,
        title: 'Legacy Unflagged Secret Bookmark',
        url: 'https://deep-secret.example',
      });
      const pendingTree = deferred<chrome.bookmarks.BookmarkTreeNode[]>();
      const { chromeMock } = stubChrome();
      chromeMock.bookmarks.getTree = vi.fn(() => pendingTree.promise);

      await act(async () => { root.render(createElement(Board)); });
      await flushUi();
      const trashNav = [...document.querySelectorAll<HTMLButtonElement>('.board-sidebar-footer .board-nav-item')]
        .find(btn => btn.textContent?.includes(boardMessages.en.trash))!;
      await act(async () => { trashNav.click(); });
      await flushUi();
      const bmTrashTab = [...document.querySelectorAll<HTMLButtonElement>('.board-trash-switch button')]
        .find(btn => btn.textContent?.includes(messages.en.bookmarks))!;
      await act(async () => { bmTrashTab.click(); });
      await flushUi();
      expect(document.body.textContent).not.toContain('Legacy Unflagged Secret Bookmark');
      pendingTree.resolve([{ id: '0', title: '', syncing: false, children: bookmarkTree }]);
    } finally {
      await act(async () => { root.unmount(); });
    }
  });

  it('Item 10 (B7 UI): SettingsDiagnostics subscribes to getAvailableUpdate on mount, delegates channel detection, and keeps Check button on Community updates', async () => {
    const { document, container } = setupDom();
    stubChrome({ runtimeId: 'unpacked-community-id', manifestVersion: '1.4.18', installType: 'development' });
    await updateModule.recordStoreUpdateAvailable('1.5.0', {
      store: 'chrome',
      runningVersion: '1.4.18',
      readyToReload: true,
    });
    const checkSpy = vi.spyOn(updateModule, 'checkStoreUpdate').mockResolvedValue({
      status: 'store_update_available',
      store: 'github',
      currentVersion: '1.4.18',
      latestVersion: '1.5.0',
      storeUrl: 'https://github.com/nodelan/DotMark/releases/tag/v1.5.0',
      readyToReload: false,
    });

    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(createElement(SettingsDiagnostics, { locale: 'en' }));
      });
      await flushUi(50);
      // Mounted with pre-recorded ready update -> reload button shows immediately without clicking Check!
      expect(document.querySelector('[data-testid="store-reload-update-button"]')).not.toBeNull();

      const checkBtn = () => document.querySelector<HTMLButtonElement>('[data-testid="version-row"] dd button')!;
      await act(async () => {
        checkBtn().click();
        await new Promise(resolve => setTimeout(resolve, 25));
      });
      // Called without forcing a stale { store } parameter
      expect(checkSpy).toHaveBeenCalledWith();

      // Community download ready -> Check button stays accessible alongside Download link!
      expect(document.querySelector<HTMLAnchorElement>('[data-testid="store-update-link"]')?.getAttribute('href'))
        .toBe('https://github.com/nodelan/DotMark/releases/tag/v1.5.0');
      expect(checkBtn().textContent).toBe(settingsMessages.en.checkUpdate);
    } finally {
      await act(async () => { root.unmount(); });
    }
  });

  it('Item 11 & 12 (BUG-10, BUG-11, BUG-12, BUG-13, PERF-2): marquee cleanup/blur/rAF, ResizeObserver stability, zero parent hover re-render, React 19 expandTargetsFor, sorted undo, anchor clamp, and zh-CN copy', async () => {
    // 1. zh-CN copiedFeedback copy fix
    expect(settingsSyncPromptMessages['zh-CN'].copiedFeedback('GitHub')).toContain('「粘贴配置」');
    expect(settingsSyncPromptMessages['zh-CN'].copiedFeedback('GitHub')).not.toContain('「粘贴 AI 输出」');

    // 2. undoBookmarkFolderOrganization restores moves in ascending previousIndex order
    const { chromeMock } = stubChrome();
    const moveOrder: Array<{ id: string; index?: number }> = [];
    chromeMock.bookmarks.move = vi.fn(async (id: string, dest: { parentId?: string; index?: number }) => {
      moveOrder.push({ id, index: dest.index });
      return {};
    });
    await undoBookmarkFolderOrganization({
      moves: [
        { bookmarkId: 'bm-3', previousParentId: '1', previousIndex: 5 },
        { bookmarkId: 'bm-1', previousParentId: '1', previousIndex: 1 },
        { bookmarkId: 'bm-2', previousParentId: '1', previousIndex: 3 },
      ],
      createdFolderIds: [],
    });
    expect(moveOrder).toEqual([
      { id: 'bm-1', index: 1 },
      { id: 'bm-2', index: 3 },
      { id: 'bm-3', index: 5 },
    ]);

    // 3. ResizeObserver is NOT recreated across hover/selection changes & hover does not re-render parent
    const { document, window, container, flushRaf } = setupDom({ withRafQueue: true });
    let resizeObserverCreations = 0;
    class MockResizeObserver {
      observe = vi.fn();
      unobserve = vi.fn();
      disconnect = vi.fn();
      constructor() { resizeObserverCreations += 1; }
    }
    vi.stubGlobal('ResizeObserver', MockResizeObserver);

    let parentRenders = 0;
    const selectChangeSpy = vi.fn();
    function ConnectorHarness() {
      parentRenders += 1;
      const stageRef = useRef<HTMLDivElement>(null);
      const leftRef = useRef<HTMLDivElement>(null);
      const rightRef = useRef<HTMLDivElement>(null);
      const connectorRef = useRef<TreeConnectorHandle>(null);
      const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(() => new Set(['a', 'b']));
      const marquee = usePaneMarqueeSelect({
        paneRef: leftRef,
        rowAttr: 'data-left-id',
        baseSelectedIds: selectedIds,
        onSelectChange: (ids, lastId, finished) => {
          selectChangeSpy(ids, lastId, finished);
          if (finished) setSelectedIds(new Set(ids));
        },
      });
      const drag = useRightPaneMultiDrag({ paneRef: rightRef, onDrop: vi.fn() });
      return createElement('div', { ref: stageRef, className: 'ai-folder-stage' },
        createElement('div', { className: 'ai-folder-pane' },
          createElement('div', {
            ref: leftRef,
            className: 'ai-folder-pane-body',
            'data-testid': 'left-pane',
            onPointerDown: marquee.handlePointerDown,
          },
          marquee.marquee ? createElement('div', { 'data-testid': 'marquee-box' }) : null,
          createElement('div', {
            'data-left-id': 'a',
            onPointerEnter: () => connectorRef.current?.setHoveredId('a'),
          }, 'A'),
          createElement('div', { 'data-left-id': 'b' }, 'B'),
          ),
        ),
        createElement(TreeConnectorOverlay, {
          ref: connectorRef,
          stageRef,
          leftBodyRef: leftRef,
          rightBodyRef: rightRef,
          selectedId: 'b',
          selectedIds,
          leftAttr: 'data-left-id',
          rightAttr: 'data-right-id',
          layoutKey: 'preview|1',
          testId: 'test-connector-svg',
        }),
        createElement('div', { className: 'ai-folder-pane' },
          createElement('div', { ref: rightRef, className: 'ai-folder-pane-body', 'data-testid': 'right-pane' },
            createElement('div', {
              'data-drop-target-key': 'target-1',
              'data-right-id': 'a',
              onPointerDown: (e: unknown) => drag.startRowDrag(e as never, 'a', 'A', selectedIds),
            }, 'A'),
            createElement('div', { 'data-right-id': 'b' }, 'B'),
          ),
        ),
        drag.dragState ? createElement('div', { ref: drag.ghostRef, 'data-testid': 'drag-ghost' }, drag.dragState.label) : null,
      );
    }

    const root = createRoot(container);
    try {
      await act(async () => { root.render(createElement(ConnectorHarness)); });
      const rect = (left: number, top: number, width: number, height: number): DOMRect =>
        ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}) } as DOMRect);
      document.querySelector<HTMLElement>('.ai-folder-stage')!.getBoundingClientRect = () => rect(0, 0, 900, 400);
      const leftPane = document.querySelector<HTMLElement>('[data-testid="left-pane"]')!;
      const rightPane = document.querySelector<HTMLElement>('[data-testid="right-pane"]')!;
      leftPane.getBoundingClientRect = () => rect(0, 0, 400, 400);
      rightPane.getBoundingClientRect = () => rect(500, 0, 400, 400);
      const leftA = document.querySelector<HTMLElement>('[data-left-id="a"]')!;
      const leftB = document.querySelector<HTMLElement>('[data-left-id="b"]')!;
      const rightA = document.querySelector<HTMLElement>('[data-right-id="a"]')!;
      const rightB = document.querySelector<HTMLElement>('[data-right-id="b"]')!;
      leftA.getBoundingClientRect = () => rect(10, 40, 380, 30);
      leftB.getBoundingClientRect = () => rect(10, 80, 380, 30);
      rightA.getBoundingClientRect = () => rect(510, 40, 380, 30);
      rightB.getBoundingClientRect = () => rect(510, 80, 380, 30);

      expect(resizeObserverCreations).toBe(1);
      const rendersBeforeHover = parentRenders;

      // Hovering row 'a' updates SVG active connector with ZERO parent re-renders and ZERO ResizeObserver recreations!
      const propsKeyA = Object.keys(leftA).find(k => k.startsWith('__reactProps$'))!;
      await act(async () => {
        (leftA as unknown as Record<string, { onPointerEnter?: () => void }>)[propsKeyA]?.onPointerEnter?.();
      });
      expect(parentRenders).toBe(rendersBeforeHover);
      expect(resizeObserverCreations).toBe(1);
      expect(document.querySelector('[data-connector-id="a"]')?.getAttribute('data-active')).toBe('true');

      // Overlapping pointerdown + blur cancel cleans up marquee cleanly without stale listeners
      const panePropsKey = Object.keys(leftPane).find(k => k.startsWith('__reactProps$'))!;
      const paneProps = (leftPane as unknown as Record<string, { onPointerDown?: (e: unknown) => void }>)[panePropsKey]!;
      await act(async () => {
        paneProps.onPointerDown?.({ button: 0, clientX: 50, clientY: 35, target: leftPane });
        paneProps.onPointerDown?.({ button: 0, clientX: 50, clientY: 35, target: leftPane });
        window.dispatchEvent(Object.assign(new window.Event('pointermove'), { clientX: 50, clientY: 60 }));
      });
      expect(document.querySelector('[data-testid="marquee-box"]')).not.toBeNull();
      const countAfterFirstHit = selectChangeSpy.mock.calls.length;
      // Moving slightly within the same row hit set via rAF -> diffed out (0 extra onSelectChange calls!)
      await act(async () => {
        window.dispatchEvent(Object.assign(new window.Event('pointermove'), { clientX: 52, clientY: 62 }));
      });
      await flushRaf();
      expect(selectChangeSpy.mock.calls.length).toBe(countAfterFirstHit);
      // Window blur cancels marquee
      await act(async () => { window.dispatchEvent(new window.Event('blur')); });
      expect(document.querySelector('[data-testid="marquee-box"]')).toBeNull();

      // Right-pane drag updates ghost transform imperatively via ref & cancels cleanly on window blur
      const rightAPropsKey = Object.keys(rightA).find(k => k.startsWith('__reactProps$'))!;
      const rightAProps = (rightA as unknown as Record<string, { onPointerDown?: (e: unknown) => void }>)[rightAPropsKey]!;
      await act(async () => {
        rightAProps.onPointerDown?.({ button: 0, clientX: 550, clientY: 50, target: rightA });
        window.dispatchEvent(Object.assign(new window.Event('pointermove'), { clientX: 550, clientY: 65 }));
      });
      const ghostEl = document.querySelector<HTMLDivElement>('[data-testid="drag-ghost"]')!;
      expect(ghostEl.style.transform).toBe('translate3d(564px, 77px, 0)');
      const rendersDuringDrag = parentRenders;
      await act(async () => {
        window.dispatchEvent(Object.assign(new window.Event('pointermove'), { clientX: 560, clientY: 68 }));
      });
      await flushRaf();
      expect(ghostEl.style.transform).toBe('translate3d(574px, 80px, 0)');
      expect(parentRenders).toBe(rendersDuringDrag);
      await act(async () => { window.dispatchEvent(new window.Event('blur')); });
      expect(document.querySelector('[data-testid="drag-ghost"]')).toBeNull();
      expect(document.documentElement.dataset.dotmarkDragging).toBeUndefined();

      // 4. BoardAiTreeModal React 19 expandTargetsFor expands collapsed right group when selecting left item
      const item1 = makeItem('i1');
      await act(async () => {
        root.render(createElement(BoardAiTreeModal, {
          state: {
            mode: 'board',
            status: 'preview',
            plan: {
              moves: [{
                itemId: 'i1', title: 'Title i1', url: item1.url,
                fromProjectId: null, toProjectId: null, toProjectName: 'Topics', createProject: true, reason: '',
              }],
              newProjects: ['Topics'],
            },
          },
          locale: 'en',
          projects: [],
          projectGroups: [],
          activeItems: [item1],
          sourceItems: [item1],
          messages: boardMessages.en,
          onClose: vi.fn(),
          onApplyBoard: vi.fn(),
          onApplyGroups: vi.fn(),
        }));
      });
      // Collapse 'Topics' on right pane first
      const toggleBtn = document.querySelector<HTMLButtonElement>('[data-ai-proposed-group="new:topics"] .ai-tree-toggle')!;
      await act(async () => { toggleBtn.click(); });
      expect(toggleBtn.getAttribute('aria-expanded')).toBe('false');
      // Click item on left pane -> expandTargetsFor MUST re-expand 'Topics'
      await act(async () => { document.querySelector<HTMLElement>('[data-left-item-id="i1"]')!.click(); });
      expect(document.querySelector<HTMLButtonElement>('[data-ai-proposed-group="new:topics"] .ai-tree-toggle')?.getAttribute('aria-expanded')).toBe('true');

      // 5. useNoteAnchorSplit clamps tall stored height to smaller panel height on mount & resize
      await setLocalHandle(NOTE_ANCHOR_SPLIT_HANDLE_ID, '380');
      let currentPanelHeight = 360;
      let latestSplit: ReturnType<typeof useNoteAnchorSplit> | undefined;
      function SplitHarness() {
        const panelRef = useRef<HTMLDivElement>(null);
        latestSplit = useNoteAnchorSplit(panelRef);
        return createElement('div', {
          ref: (el: HTMLDivElement | null) => {
            panelRef.current = el;
            if (el) el.getBoundingClientRect = () => rect(0, 0, 320, currentPanelHeight);
          },
        });
      }
      await act(async () => { root.render(createElement(SplitHarness)); });
      await waitForAct(() => {
        expect(latestSplit?.maxHeight).toBe(150);
        expect(latestSplit?.height).toBe(150);
      });
      currentPanelHeight = 520;
      await act(async () => { window.dispatchEvent(new window.Event('resize')); });
      expect(latestSplit?.maxHeight).toBe(310);
      expect(latestSplit?.height).toBe(310);
    } finally {
      await act(async () => { root.unmount(); });
    }
  });

  it('Item 14 & 15 (PERF-4 & PERF-5): paginates unmovedRootEntries in BoardAiBookmarkView and indexes duplicate bookmark nodeIdsByKey', async () => {
    // PERF-5: nodeIdsByKey indexes all duplicate URL occurrences in O(1) lookup & expands all ancestor folders
    const dupTree: chrome.bookmarks.BookmarkTreeNode[] = [
      {
        id: '1',
        parentId: '0',
        title: 'Bookmarks Bar',
        folderType: 'bookmarks-bar',
        syncing: false,
        children: [
          {
            id: 'f-a',
            parentId: '1',
            title: 'Folder A',
            syncing: false,
            children: [{ id: 'bm-a', parentId: 'f-a', title: 'Same A', url: 'https://dup.example/page', syncing: false }],
          },
          {
            id: 'f-b',
            parentId: '1',
            title: 'Folder B',
            syncing: false,
            children: [{ id: 'bm-b', parentId: 'f-b', title: 'Same B', url: 'https://dup.example/page?utm_source=x', syncing: false }],
          },
        ],
      },
    ];
    const index = getBookmarkTreeIndex(dupTree);
    expect(index.nodeIdsByKey.get('https://dup.example/page')).toEqual(['bm-a', 'bm-b']);

    const { document, container } = setupDom({ withRafQueue: true });
    stubChrome({ bookmarkRoots: [{ id: '0', title: '', syncing: false, children: dupTree }] });

    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(createElement(BrowserBookmarks, {
          locale: 'en',
          messages: messages.en,
          saved: new Map(),
          words: [],
          sort: 'custom',
          currentKey: 'https://dup.example/page',
          onClear: vi.fn(),
          onCurrentBookmarkChange: vi.fn(),
          onOpen: vi.fn(),
          onError: vi.fn(),
        }));
      });
      await waitForAct(() => {
        const folderAToggle = document.querySelector<HTMLButtonElement>('[data-bookmark-folder-id="f-a"]');
        const folderBToggle = document.querySelector<HTMLButtonElement>('[data-bookmark-folder-id="f-b"]');
        expect(folderAToggle?.getAttribute('aria-expanded')).toBe('true');
        expect(folderBToggle?.getAttribute('aria-expanded')).toBe('true');
      });

      // PERF-4: BoardAiBookmarkView progressively mounts 150 unmovedRootEntries (initial batch = 60, not 150)
      const looseChildren: chrome.bookmarks.BookmarkTreeNode[] = Array.from({ length: 150 }, (_, i) => ({
        id: `loose-${i + 1}`,
        parentId: '1',
        title: `Loose Bookmark ${i + 1}`,
        url: `https://loose-${i + 1}.example/article`,
        syncing: false,
      }));
      const looseRoots: chrome.bookmarks.BookmarkTreeNode[] = [
        { id: '1', parentId: '0', title: 'Bookmarks Bar', folderType: 'bookmarks-bar', syncing: false, children: looseChildren },
      ];
      const savedMap = new Map<string, Item>([
        ['https://loose-1.example/article', makeItem('saved-1', { url: 'https://loose-1.example/article', canonicalKey: 'https://loose-1.example/article' })],
      ]);

      await act(async () => {
        root.render(createElement(BoardAiBookmarkView, {
          roots: looseRoots,
          looseBookmarks: looseChildren.map(c => ({ id: c.id, title: c.title, url: c.url!, parentId: '1' })),
          plan: {
            scopeKey: 'ai-bm',
            fingerprint: 'fp',
            generatedAt: Date.now(),
            existingAssignments: {},
            virtualFolders: [],
          },
          consentGranted: true,
          loading: false,
          fromCache: true,
          words: [],
          bookmarkSort: 'custom',
          saved: savedMap,
          locale: 'en',
          shared: messages.en,
          onSelectFolder: vi.fn(),
          onSelectAiFolder: vi.fn(),
          onReclassify: vi.fn(),
          onOpenSettings: vi.fn(),
          onOpenUrl: vi.fn(),
          onAddBookmarkToBoard: vi.fn(),
        }));
      });

      const mountedCards = document.querySelectorAll('.bookmark-tree-item');
      expect(mountedCards.length).toBe(60);
      // Cached canonicalKey correctly resolves saved-to-board state for loose-1
      expect(document.querySelector('.bookmark-tree-item .pin-action-board')?.getAttribute('data-saved')).toBe('true');
    } finally {
      await act(async () => { root.unmount(); });
    }
  });

  it('Item 13 (PERF-3 / P4): strips locked private items from large Board multi-selection in O(N+M) without slow quadratic scans', async () => {
    const { document, container } = setupDom();
    stubChrome();
    const pubProj = await createProject('Public');
    const privProj = await createProject('Private');
    await setPrivateProject(privProj.id, true);
    await enablePrivacyLock('pass1234');
    await unlockPrivacyMode('pass1234');

    const bulkItems: Item[] = [
      ...Array.from({ length: 250 }, (_, i) => makeItem(`pub-${i}`, { projectId: pubProj.id, inDashboard: true, sortOrder: i })),
      ...Array.from({ length: 250 }, (_, i) => makeItem(`priv-${i}`, { projectId: privProj.id, inDashboard: true, sortOrder: 250 + i })),
    ];
    await db.items.bulkAdd(bulkItems);

    const root = createRoot(container);
    try {
      await act(async () => { root.render(createElement(Board)); });
      await flushUi(50);

      // Enter multi-select and select all 500 items while unlocked
      const multiSelectBtn = [...document.querySelectorAll<HTMLButtonElement>('.board-context-actions button')]
        .find(btn => btn.textContent?.includes(boardMessages.en.multiSelect))!;
      await act(async () => { multiSelectBtn.click(); });
      const selectAllBtn = [...document.querySelectorAll<HTMLButtonElement>('.board-multi-actions button')]
        .find(btn => btn.textContent?.includes(boardMessages.en.selectAll))!;
      await act(async () => { selectAllBtn.click(); });
      expect(document.querySelector('.board-selected-count')?.textContent).toContain('500');

      // Lock Privacy Mode -> O(1) Map cleanup strips all 250 private IDs rapidly, leaving 250 public IDs
      const start = performance.now();
      await act(async () => {
        await lockPrivacyMode();
        await new Promise(resolve => setTimeout(resolve, 40));
      });
      const elapsed = performance.now() - start;
      expect(document.querySelector('.board-selected-count')?.textContent).toContain('250');
      expect(elapsed).toBeLessThan(1_000);
    } finally {
      await act(async () => { root.unmount(); });
    }
  });
});
