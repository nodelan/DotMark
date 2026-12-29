import 'fake-indexeddb/auto';
import { parseHTML } from 'linkedom';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { db } from '../src/core/db/database';
import { getRemoteSyncSecret } from '../src/core/db/library';
import type { Language } from '../src/core/db/types';
import {
  enablePrivacyLock,
  getPrivacyLockStatus,
  resetPrivacyLockSessionMemory,
  unlockPrivacyMode,
  verifyCurrentPrivacyPassword,
} from '../src/core/privacy-lock';
import {
  buildPortableRemoteSyncConfigBlock,
  parseAiRemoteSyncConfig,
} from '../src/core/sync/ai-setup-prompt';
import {
  exportPortableRemoteSyncConfig,
  saveGitConfig,
  saveWebDavConfig,
} from '../src/core/sync/remote-sync';
import { settingsMessages } from '../src/ui/board-messages';
import { privacyLockMessages } from '../src/ui/privacy-lock-messages';
import { SettingsProjectBoards } from '../src/ui/settings-sync-methods';
import { settingsSyncPromptMessages } from '../src/ui/settings-sync-prompt-messages';

const FAST_PBKDF2_ITERATIONS = 10_000;
const ALL_LOCALES: readonly Language[] = ['zh-CN', 'zh-TW', 'en', 'ja', 'es'];

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetPrivacyLockSessionMemory();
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

function setupDom(options?: {
  clipboardWriteText?: ReturnType<typeof vi.fn> | null;
  clipboardReadText?: ReturnType<typeof vi.fn> | null;
}) {
  const { document, window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  const proto = window.HTMLElement.prototype as unknown as {
    showModal?: () => void;
    close?: () => void;
  };
  if (typeof proto.showModal !== 'function') proto.showModal = function () { (this as unknown as Element).setAttribute('open', ''); };
  if (typeof proto.close !== 'function') proto.close = function () { (this as unknown as Element).removeAttribute('open'); };
  vi.stubGlobal('window', window);
  vi.stubGlobal('document', document);
  vi.stubGlobal('HTMLElement', window.HTMLElement);
  vi.stubGlobal('Element', window.Element);
  vi.stubGlobal('Node', window.Node);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

  const clipboardWriteText = options?.clipboardWriteText === undefined
    ? vi.fn().mockResolvedValue(undefined)
    : options.clipboardWriteText;
  const clipboardReadText = options?.clipboardReadText ?? null;

  vi.stubGlobal('navigator', {
    platform: 'MacIntel',
    clipboard: clipboardWriteText || clipboardReadText
      ? {
        ...(clipboardWriteText ? { writeText: clipboardWriteText } : {}),
        ...(clipboardReadText ? { readText: clipboardReadText } : {}),
      }
      : undefined,
  });

  vi.stubGlobal('chrome', {
    permissions: {
      contains: vi.fn().mockResolvedValue(true),
      request: vi.fn().mockResolvedValue(true),
    },
    runtime: {
      id: 'dotmark-test-ext',
      sendMessage: vi.fn().mockResolvedValue({ ok: true, data: { ok: true } }),
      onMessage: {
        addListener: vi.fn(),
        removeListener: vi.fn(),
      },
      getManifest: () => ({ version: '1.4.5' }),
    },
    storage: {
      onChanged: {
        addListener: vi.fn(),
        removeListener: vi.fn(),
      },
    },
    alarms: {
      create: vi.fn().mockResolvedValue(undefined),
      clear: vi.fn().mockResolvedValue(true),
    },
  });

  return { document, window, clipboardWriteText };
}

async function waitForCondition(assertion: () => void | Promise<void>) {
  await vi.waitFor(async () => {
    await act(async () => {
      await Promise.resolve();
    });
    await assertion();
  });
}

async function setControlValue(
  window: { Event: typeof Event },
  element: HTMLInputElement | HTMLTextAreaElement,
  value: string,
) {
  element.value = value;
  const propsKey = Object.keys(element).find(key => key.startsWith('__reactProps$'));
  const props = propsKey
    ? (element as unknown as Record<string, { onChange?: (e: { currentTarget: typeof element; target: typeof element }) => void }>)[propsKey]
    : undefined;
  await act(async () => {
    if (props?.onChange) props.onChange({ currentTarget: element, target: element });
    else element.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
}

async function submitForm(form: HTMLFormElement) {
  const propsKey = Object.keys(form).find(key => key.startsWith('__reactProps$'));
  const props = propsKey
    ? (form as unknown as Record<string, { onSubmit?: (e: { preventDefault: () => void }) => void }>)[propsKey]
    : undefined;
  await act(async () => {
    if (props?.onSubmit) {
      props.onSubmit({ preventDefault: () => {} });
    } else {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    }
  });
}

async function openRemoteTab(document: Document, locale: Language, tabLabel: 'Git' | 'WebDAV') {
  const configureBtn = [...document.querySelectorAll<HTMLButtonElement>('[data-testid="board-sync-card"] button')]
    .find(btn => btn.textContent === settingsMessages[locale].configure)!;
  await act(async () => configureBtn.click());
  const dialog = document.querySelector('[aria-labelledby="sync-methods-modal-title"]')!;
  const tab = [...dialog.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
    .find(btn => btn.textContent === tabLabel)!;
  await act(async () => tab.click());
  return dialog;
}

async function expandSyncDetails(dialog: Element) {
  const toggle = dialog.querySelector<HTMLButtonElement>('[data-testid="remote-sync-details-toggle"]')!;
  if (toggle.getAttribute('aria-expanded') !== 'true') {
    await act(async () => toggle.click());
  }
}

async function selectFileInput(
  window: { Event: typeof Event },
  input: HTMLInputElement,
  file: { name: string; text: () => Promise<string> },
) {
  Object.defineProperty(input, 'files', {
    value: [file],
    configurable: true,
  });
  const propsKey = Object.keys(input).find(key => key.startsWith('__reactProps$'));
  const props = propsKey
    ? (input as unknown as Record<string, { onChange?: (e: { currentTarget: HTMLInputElement; target: HTMLInputElement }) => void }>)[propsKey]
    : undefined;
  await act(async () => {
    if (props?.onChange) props.onChange({ currentTarget: input, target: input });
    else input.dispatchEvent(new window.Event('change', { bubbles: true }));
    await Promise.resolve();
  });
}

describe('buildPortableRemoteSyncConfigBlock & exportPortableRemoteSyncConfig', () => {
  it('round-trips Git and WebDAV portable config blocks through parseAiRemoteSyncConfig', () => {
    const gitBlock = buildPortableRemoteSyncConfigBlock({
      provider: 'git',
      platform: 'github',
      apiBaseUrl: 'https://api.github.com/',
      owner: 'nodelan',
      repo: 'dotmark-sync',
      branch: 'main',
      remotePath: '/dotmark/',
      token: 'github_pat_11AAbbCCddEEff22334455',
      e2eeEnabled: true,
      e2eePassphrase: 'Correct-Horse-Battery-99!',
    });

    expect(gitBlock).toContain('```dotmark-sync-config');
    const parsedGit = parseAiRemoteSyncConfig(gitBlock, 'git');
    expect(parsedGit.ok).toBe(true);
    expect(parsedGit.git).toEqual({
      provider: 'github',
      apiBaseUrl: 'https://api.github.com',
      owner: 'nodelan',
      repo: 'dotmark-sync',
      branch: 'main',
      pathPrefix: 'dotmark',
      token: 'github_pat_11AAbbCCddEEff22334455',
      e2eeEnabled: true,
      e2eePassphrase: 'Correct-Horse-Battery-99!',
    });
    expect(parsedGit.requiredSecrets).toEqual([]);

    const webdavBlock = buildPortableRemoteSyncConfigBlock({
      provider: 'webdav',
      endpoint: 'https://dav.example.com/dav/',
      username: 'alice',
      remotePath: 'DotMark',
      password: 'app-pass-7f3d9a1c',
      e2eeEnabled: false,
      e2eePassphrase: 'should-be-omitted-when-disabled',
    });

    const parsedWebdav = parseAiRemoteSyncConfig(webdavBlock, 'webdav');
    expect(parsedWebdav.ok).toBe(true);
    expect(parsedWebdav.webdav).toEqual({
      endpoint: 'https://dav.example.com/dav',
      username: 'alice',
      remoteDir: 'DotMark',
      password: 'app-pass-7f3d9a1c',
      e2eeEnabled: false,
    });
    expect(webdavBlock).not.toContain('should-be-omitted-when-disabled');
  });

  it('requires fresh privacy password verification even when session is unlocked and blocks setup overwrite', async () => {
    await saveGitConfig({
      provider: 'github',
      apiBaseUrl: 'https://api.github.com',
      owner: 'nodelan',
      repo: 'dotmark-sync',
      branch: 'main',
      pathPrefix: 'dotmark',
      token: 'github_pat_11RealTokenValue9988',
      e2eePassphrase: 'vault-secret-passphrase',
      scope: {
        syncBoard: true,
        syncBookmarks: true,
        excludePrivateFolders: false,
        e2eeEnabled: true,
        autoSync: true,
      },
    });

    await expect(
      verifyCurrentPrivacyPassword('anything'),
    ).rejects.toThrow('PRIVACY_LOCK_NOT_ENABLED');

    await enablePrivacyLock('my-lock-pass', 15, { iterations: FAST_PBKDF2_ITERATIONS });
    expect(await unlockPrivacyMode('my-lock-pass')).toBe(true);
    expect((await getPrivacyLockStatus()).unlocked).toBe(true);

    // Wrong password must fail even though session is already unlocked.
    expect(await verifyCurrentPrivacyPassword('wrong-pass')).toBe(false);
    await expect(
      exportPortableRemoteSyncConfig('git', { mode: 'verify', password: 'wrong-pass' }),
    ).rejects.toThrow('PRIVACY_LOCK_WRONG_PASSWORD');

    // Setup mode must refuse to overwrite an already-enabled privacy lock.
    await expect(
      exportPortableRemoteSyncConfig('git', { mode: 'setup', password: 'new-attacker-pass' }),
    ).rejects.toThrow('PRIVACY_LOCK_ALREADY_ENABLED');

    // Correct password succeeds and returns full portable block.
    const exported = await exportPortableRemoteSyncConfig('git', { mode: 'verify', password: 'my-lock-pass' });
    const parsed = parseAiRemoteSyncConfig(exported, 'git');
    expect(parsed.ok).toBe(true);
    expect(parsed.git?.token).toBe('github_pat_11RealTokenValue9988');
    expect(parsed.git?.e2eeEnabled).toBe(true);
    expect(parsed.git?.e2eePassphrase).toBe('vault-secret-passphrase');
  });

  it('enables privacy lock on first setup export and validates incomplete configs', async () => {
    await saveWebDavConfig({
      endpoint: 'https://dav.example.com/dav',
      username: 'alice',
      password: 'dav-real-password',
      remoteDir: 'DotMark',
      scope: {
        syncBoard: true,
        syncBookmarks: false,
        excludePrivateFolders: false,
        e2eeEnabled: false,
        autoSync: true,
      },
    });

    await expect(
      exportPortableRemoteSyncConfig('webdav', { mode: 'setup', password: '123' }),
    ).rejects.toThrow('PRIVACY_LOCK_PASSWORD_TOO_SHORT');

    const exported = await exportPortableRemoteSyncConfig('webdav', { mode: 'setup', password: 'new-privacy-pass' });
    expect((await getPrivacyLockStatus()).enabled).toBe(true);
    expect(await verifyCurrentPrivacyPassword('new-privacy-pass')).toBe(true);

    const parsed = parseAiRemoteSyncConfig(exported, 'webdav');
    expect(parsed.ok).toBe(true);
    expect(parsed.webdav).toEqual({
      endpoint: 'https://dav.example.com/dav',
      username: 'alice',
      remoteDir: 'DotMark',
      password: 'dav-real-password',
      e2eeEnabled: false,
    });

    await expect(
      exportPortableRemoteSyncConfig('git', { mode: 'verify', password: 'new-privacy-pass' }),
    ).rejects.toThrow('REMOTE_SYNC_NOT_CONFIGURED');
  });
});

describe('SettingsRemoteConfigExportModal UI & cross-browser reuse flow', () => {
  it('supports inline privacy password setup, copies Git dotmark-sync-config, and auto-fills a fresh browser', async () => {
    await saveGitConfig({
      provider: 'github',
      apiBaseUrl: 'https://api.github.com',
      owner: 'nodelan',
      repo: 'dotmark-sync',
      branch: 'main',
      pathPrefix: 'dotmark',
      token: 'github_pat_11CrossBrowserToken7788',
      e2eePassphrase: 'MyE2EEPassphrase!42',
      scope: {
        syncBoard: true,
        syncBookmarks: true,
        excludePrivateFolders: false,
        e2eeEnabled: true,
        autoSync: true,
      },
    });

    const { document, window, clipboardWriteText } = setupDom();
    const root = createRoot(document.getElementById('root')!);

    let copiedPayload = '';
    try {
      await act(async () => root.render(createElement(SettingsProjectBoards, { locale: 'zh-CN' })));
      const dialog = await openRemoteTab(document, 'zh-CN', 'Git');
      await expandSyncDetails(dialog);

      const copyConfigBtn = dialog.querySelector<HTMLButtonElement>('[data-testid="remote-sync-copy-config-btn"]')!;
      await waitForCondition(() => {
        expect(copyConfigBtn.disabled).toBe(false);
      });
      await act(async () => copyConfigBtn.click());

      const exportModal = document.querySelector('[data-testid="remote-sync-export-modal"]')!;
      expect(exportModal).not.toBeNull();
      const newPassInput = exportModal.querySelector<HTMLInputElement>('[data-testid="remote-export-new-password-input"]')!;
      const confirmPassInput = exportModal.querySelector<HTMLInputElement>('[data-testid="remote-export-confirm-password-input"]')!;
      const form = exportModal.querySelector<HTMLFormElement>('[data-testid="remote-export-password-form"]')!;

      // Mismatched passwords show validation error without touching clipboard.
      await setControlValue(window, newPassInput, 'secret-1234');
      await setControlValue(window, confirmPassInput, 'different-1234');
      await submitForm(form);
      expect(exportModal.querySelector('[data-testid="remote-export-error"]')?.textContent)
        .toBe(privacyLockMessages['zh-CN'].errorPasswordMismatch);
      expect(clipboardWriteText).not.toHaveBeenCalled();

      // Matching password enables privacy lock and copies complete dotmark-sync-config.
      await setControlValue(window, confirmPassInput, 'secret-1234');
      await submitForm(form);

      await waitForCondition(() => {
        expect(clipboardWriteText).toHaveBeenCalledTimes(1);
        expect(document.querySelector('[data-testid="remote-sync-export-modal"]')).toBeNull();
      });

      copiedPayload = clipboardWriteText!.mock.calls[0]![0] as string;
      expect(copiedPayload).toContain('```dotmark-sync-config');
      expect(copiedPayload).toContain('github_pat_11CrossBrowserToken7788');
      expect(copiedPayload).toContain('MyE2EEPassphrase!42');
      expect((await getPrivacyLockStatus()).enabled).toBe(true);
      expect(dialog.querySelector('[data-testid="remote-ai-helper-feedback"]')?.textContent)
        .toContain('dotmark-sync-config');
    } finally {
      await act(async () => root.unmount());
    }

    // Simulate a brand-new browser (clean DB) clicking Paste config once — directly reads clipboard & auto-fills without opening a textarea box!
    await Promise.all([db.localHandles.clear(), db.localSecrets.clear()]);
    resetPrivacyLockSessionMemory();

    const clipboardReadText = vi.fn().mockResolvedValue(copiedPayload);
    const browserB = setupDom({ clipboardReadText });
    const rootB = createRoot(browserB.document.getElementById('root')!);
    try {
      await act(async () => rootB.render(createElement(SettingsProjectBoards, { locale: 'zh-CN' })));
      const dialogB = await openRemoteTab(browserB.document, 'zh-CN', 'Git');

      // Details start collapsed; expand to access secondary text config copy/paste inside AI helper.
      expect(dialogB.querySelector('[data-testid="remote-sync-details-panel"]')).toBeNull();
      await expandSyncDetails(dialogB);
      expect(dialogB.querySelector<HTMLButtonElement>('[data-testid="remote-sync-copy-config-btn"]')!.disabled).toBe(true);

      await act(async () => dialogB.querySelector<HTMLButtonElement>('[data-testid="remote-ai-paste-toggle-btn"]')!.click());
      expect(clipboardReadText).toHaveBeenCalledTimes(1);
      // Direct auto-paste fills everything silently with NO manual textarea popup!
      expect(dialogB.querySelector('[data-testid="remote-ai-paste-panel"]')).toBeNull();
      expect(dialogB.textContent).toContain('nodelan/dotmark-sync · main');

      expect(dialogB.querySelector<HTMLInputElement>('[data-testid="git-owner-input"]')!.value).toBe('nodelan');
      expect(dialogB.querySelector<HTMLInputElement>('[data-testid="git-repo-input"]')!.value).toBe('dotmark-sync');
      expect(dialogB.querySelector<HTMLInputElement>('[data-testid="git-branch-input"]')!.value).toBe('main');
      expect(dialogB.querySelector<HTMLInputElement>('[data-testid="git-path-prefix-input"]')!.value).toBe('dotmark');
      expect(dialogB.querySelector<HTMLInputElement>('[data-testid="git-token-input"]')!.value)
        .toBe('github_pat_11CrossBrowserToken7788');
      expect(dialogB.querySelector<HTMLInputElement>('[data-testid="remote-scope-e2ee"]')!.checked).toBe(true);
      expect(dialogB.querySelector<HTMLInputElement>('[data-testid="remote-e2ee-passphrase-input"]')!.value)
        .toBe('MyE2EEPassphrase!42');
    } finally {
      await act(async () => rootB.unmount());
    }
  });

  it('verifies existing privacy password and shows manual copy fallback for WebDAV when clipboard is blocked', async () => {
    await enablePrivacyLock('verify-pass-88', 15, { iterations: FAST_PBKDF2_ITERATIONS });
    await saveWebDavConfig({
      endpoint: 'https://dav.example.com/dav',
      username: 'alice',
      password: 'webdav-secret-password',
      remoteDir: 'DotMark',
      scope: {
        syncBoard: true,
        syncBookmarks: false,
        excludePrivateFolders: false,
        e2eeEnabled: false,
        autoSync: true,
      },
    });

    const { document, window } = setupDom({ clipboardWriteText: null });
    const root = createRoot(document.getElementById('root')!);

    try {
      await act(async () => root.render(createElement(SettingsProjectBoards, { locale: 'en' })));
      const dialog = await openRemoteTab(document, 'en', 'WebDAV');
      await expandSyncDetails(dialog);

      const copyConfigBtn = dialog.querySelector<HTMLButtonElement>('[data-testid="remote-sync-copy-config-btn"]')!;
      await waitForCondition(() => {
        expect(copyConfigBtn.disabled).toBe(false);
      });
      await act(async () => copyConfigBtn.click());

      await waitForCondition(() => {
        expect(document.querySelector('[data-testid="remote-export-password-input"]')).not.toBeNull();
      });

      const passInput = document.querySelector<HTMLInputElement>('[data-testid="remote-export-password-input"]')!;
      const form = document.querySelector<HTMLFormElement>('[data-testid="remote-export-password-form"]')!;

      // Wrong password shows alert error and clears input.
      await setControlValue(window, passInput, 'wrong-password');
      await submitForm(form);
      await waitForCondition(() => {
        expect(document.querySelector('[data-testid="remote-export-error"]')?.textContent)
          .toBe(privacyLockMessages.en.errorWrongPassword);
      });
      expect(passInput.value).toBe('');

      // Correct password triggers clipboard fallback textarea containing WebDAV config.
      await setControlValue(window, passInput, 'verify-pass-88');
      await submitForm(form);

      await waitForCondition(() => {
        expect(document.querySelector('[data-testid="remote-export-fallback-textarea"]')).not.toBeNull();
      });
      const fallbackArea = document.querySelector<HTMLTextAreaElement>('[data-testid="remote-export-fallback-textarea"]')!;
      const fallbackValue = fallbackArea.value || fallbackArea.defaultValue;
      expect(fallbackValue).toContain('```dotmark-sync-config');
      expect(fallbackValue).toContain('https://dav.example.com/dav');
      expect(fallbackValue).toContain('webdav-secret-password');

      // Closing clears and dismisses modal cleanly.
      await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="remote-export-fallback-close-btn"]')!.click());
      expect(document.querySelector('[data-testid="remote-sync-export-modal"]')).toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('overwrites stale saved Git token and E2EE passphrase when pasting a DotMark portable config into another browser', async () => {
    // Target browser already has a stale/broken token saved from an earlier failed attempt.
    await saveGitConfig({
      provider: 'github',
      apiBaseUrl: 'https://api.github.com',
      owner: 'nodelan',
      repo: 'dotmark-sync',
      branch: 'main',
      pathPrefix: 'dotmark',
      token: 'stale-broken-token-from-earlier',
      e2eePassphrase: 'old-broken-e2ee-pass',
      scope: {
        syncBoard: true,
        syncBookmarks: false,
        excludePrivateFolders: false,
        e2eeEnabled: true,
        autoSync: true,
      },
    });

    const portableBlock = buildPortableRemoteSyncConfigBlock({
      provider: 'git',
      platform: 'github',
      apiBaseUrl: 'https://api.github.com',
      owner: 'nodelan',
      repo: 'dotmark-sync',
      branch: 'main',
      remotePath: 'dotmark',
      token: 'github_pat_11WorkingTokenFromBrowserA',
      e2eeEnabled: true,
      e2eePassphrase: 'WorkingE2EEPassphrase!',
    });

    const { document, window } = setupDom();
    const root = createRoot(document.getElementById('root')!);

    try {
      await act(async () => root.render(createElement(SettingsProjectBoards, { locale: 'zh-CN' })));
      const dialog = await openRemoteTab(document, 'zh-CN', 'Git');
      await expandSyncDetails(dialog);

      // Wait for saved config (hasToken === true) to hydrate.
      await waitForCondition(() => {
        expect(dialog.querySelector<HTMLButtonElement>('[data-testid="remote-sync-copy-config-btn"]')!.disabled).toBe(false);
      });

      await act(async () => dialog.querySelector<HTMLButtonElement>('[data-testid="remote-ai-paste-toggle-btn"]')!.click());
      const pasteInput = dialog.querySelector<HTMLTextAreaElement>('[data-testid="remote-ai-paste-input"]')!;
      await setControlValue(window, pasteInput, portableBlock);
      await act(async () => dialog.querySelector<HTMLButtonElement>('[data-testid="remote-ai-apply-btn"]')!.click());

      expect(dialog.querySelector<HTMLInputElement>('[data-testid="git-token-input"]')!.value)
        .toBe('github_pat_11WorkingTokenFromBrowserA');
      expect(dialog.querySelector<HTMLInputElement>('[data-testid="remote-e2ee-passphrase-input"]')!.value)
        .toBe('WorkingE2EEPassphrase!');
      expect(dialog.querySelector('[data-testid="remote-ai-helper-feedback"]')?.textContent)
        .toContain('访问令牌（PAT）');

      // Saving & testing persists the new working token into localSecrets.
      await act(async () => dialog.querySelector<HTMLButtonElement>('[data-testid="remote-sync-test-btn"]')!.click());
      await waitForCondition(async () => {
        const storedSecret = await getRemoteSyncSecret('sync-git');
        expect(storedSecret?.token).toBe('github_pat_11WorkingTokenFromBrowserA');
        expect(storedSecret?.e2eePassphrase).toBe('WorkingE2EEPassphrase!');
      });
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('exports and imports encrypted & plaintext .dotmark-sync.json recovery files without Privacy Lock and auto-switches provider tabs', async () => {
    await saveWebDavConfig({
      endpoint: 'https://dav.profile.example/dav',
      username: 'alice',
      password: 'dav-profile-password-42',
      remoteDir: 'DotMarkVault',
      e2eePassphrase: 'dav-e2ee-secret-99',
      scope: {
        syncBoard: true,
        syncBookmarks: true,
        excludePrivateFolders: true,
        e2eeEnabled: true,
        autoSync: false,
      },
    });

    const capturedBlobs: Blob[] = [];
    const downloadedNames: string[] = [];
    vi.spyOn(URL, 'createObjectURL').mockImplementation((blob: Blob | MediaSource) => {
      if (blob instanceof Blob) capturedBlobs.push(blob);
      return `blob:profile-${capturedBlobs.length}`;
    });
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    const { document, window } = setupDom();
    vi.spyOn(window.HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      downloadedNames.push(this.download);
    });

    const root = createRoot(document.getElementById('root')!);
    let encryptedProfileJson = '';
    let plainProfileJson = '';

    try {
      await act(async () => root.render(createElement(SettingsProjectBoards, { locale: 'en' })));
      const dialog = await openRemoteTab(document, 'en', 'WebDAV');

      // 1. Export encrypted .dotmark-sync.json WITHOUT enabling Privacy Lock.
      const exportProfileBtn = dialog.querySelector<HTMLButtonElement>('[data-testid="remote-sync-export-profile-btn"]')!;
      await waitForCondition(() => {
        expect(exportProfileBtn.disabled).toBe(false);
      });
      await act(async () => exportProfileBtn.click());

      const exportModal = document.querySelector('[data-testid="sync-profile-export-modal"]')!;
      expect(exportModal).not.toBeNull();
      const passInput = exportModal.querySelector<HTMLInputElement>('[data-testid="profile-export-password-input"]')!;
      const confirmInput = exportModal.querySelector<HTMLInputElement>('[data-testid="profile-export-confirm-input"]')!;
      const form = exportModal.querySelector<HTMLFormElement>('[data-testid="sync-profile-export-form"]')!;

      // Mismatched recovery password shows error cleanly.
      await setControlValue(window, passInput, 'recover-1234');
      await setControlValue(window, confirmInput, 'wrong-confirm');
      await submitForm(form);
      expect(exportModal.querySelector('[data-testid="profile-export-error"]')?.textContent)
        .toBe(settingsSyncPromptMessages.en.profileExportErrorMismatch);

      // Matching recovery password downloads encrypted .dotmark-sync.json without touching Privacy Lock!
      await setControlValue(window, confirmInput, 'recover-1234');
      await submitForm(form);

      await waitForCondition(() => {
        expect(document.querySelector('[data-testid="sync-profile-export-modal"]')).toBeNull();
        expect(downloadedNames).toHaveLength(1);
      });
      expect(downloadedNames[0]).toMatch(/^dotmark-webdav-sync-profile-.*\.dotmark-sync\.json$/);
      expect((await getPrivacyLockStatus()).enabled).toBe(false);
      encryptedProfileJson = await capturedBlobs[0]!.text();
      expect(JSON.parse(encryptedProfileJson).encrypted).toBe(true);

      // 2. Export plaintext .dotmark-sync.json with security warning visible.
      await act(async () => exportProfileBtn.click());
      const plainModal = document.querySelector('[data-testid="sync-profile-export-modal"]')!;
      const plainRadio = plainModal.querySelector<HTMLInputElement>('[data-testid="profile-export-mode-plain"]')!;
      plainRadio.checked = true;
      const radioPropsKey = Object.keys(plainRadio).find(key => key.startsWith('__reactProps$'))!;
      await act(async () => {
        (plainRadio as unknown as Record<string, { onChange?: () => void }>)[radioPropsKey]?.onChange?.();
      });
      expect(plainModal.querySelector('[data-testid="profile-export-plain-warning"]')).not.toBeNull();
      await submitForm(plainModal.querySelector<HTMLFormElement>('[data-testid="sync-profile-export-form"]')!);

      await waitForCondition(() => {
        expect(document.querySelector('[data-testid="sync-profile-export-modal"]')).toBeNull();
        expect(downloadedNames).toHaveLength(2);
      });
      plainProfileJson = await capturedBlobs[1]!.text();
      expect(JSON.parse(plainProfileJson).encrypted).toBe(false);
      expect((await getPrivacyLockStatus()).enabled).toBe(false);
    } finally {
      await act(async () => root.unmount());
    }

    // 3. Reinstalled browser (clean DB) on Git tab -> imports ENCRYPTED WebDAV profile -> unlocks -> auto-switches to WebDAV tab!
    await Promise.all([db.localHandles.clear(), db.localSecrets.clear()]);
    const browserB = setupDom();
    const rootB = createRoot(browserB.document.getElementById('root')!);
    try {
      await act(async () => rootB.render(createElement(SettingsProjectBoards, { locale: 'en' })));
      const dialogB = await openRemoteTab(browserB.document, 'en', 'Git');
      expect(dialogB.querySelector('[data-testid="remote-sync-panel-git"]')).not.toBeNull();

      const fileInput = dialogB.querySelector<HTMLInputElement>('[data-testid="remote-sync-import-profile-input"]')!;
      await selectFileInput(browserB.window, fileInput, {
        name: 'backup.dotmark-sync.json',
        text: async () => encryptedProfileJson,
      });

      const unlockModal = browserB.document.querySelector('[data-testid="sync-profile-unlock-modal"]')!;
      expect(unlockModal).not.toBeNull();
      expect(unlockModal.querySelector('[data-testid="profile-unlock-label"]')?.textContent).toContain('WebDAV');

      const unlockInput = unlockModal.querySelector<HTMLInputElement>('[data-testid="profile-unlock-password-input"]')!;
      const unlockForm = unlockModal.querySelector<HTMLFormElement>('[data-testid="sync-profile-unlock-form"]')!;

      // Wrong password shows error & clears input.
      await setControlValue(browserB.window, unlockInput, 'wrong-pass');
      await submitForm(unlockForm);
      await waitForCondition(() => {
        expect(unlockModal.querySelector('[data-testid="profile-unlock-error"]')?.textContent)
          .toBe(settingsSyncPromptMessages.en.profileUnlockErrorWrongPassword);
      });
      expect(unlockInput.value).toBe('');

      // Correct password unlocks, closes modal, switches tab from Git -> WebDAV, and fills every field + scope!
      await setControlValue(browserB.window, unlockInput, 'recover-1234');
      await submitForm(unlockForm);

      await waitForCondition(() => {
        expect(browserB.document.querySelector('[data-testid="sync-profile-unlock-modal"]')).toBeNull();
        expect(dialogB.querySelector('[data-testid="remote-sync-panel-webdav"]')).not.toBeNull();
      });

      await expandSyncDetails(dialogB);
      expect(dialogB.querySelector<HTMLInputElement>('[data-testid="webdav-endpoint-input"]')!.value)
        .toBe('https://dav.profile.example/dav');
      expect(dialogB.querySelector<HTMLInputElement>('[data-testid="webdav-username-input"]')!.value).toBe('alice');
      expect(dialogB.querySelector<HTMLInputElement>('[data-testid="webdav-remote-dir-input"]')!.value).toBe('DotMarkVault');
      expect(dialogB.querySelector<HTMLInputElement>('[data-testid="webdav-password-input"]')!.value).toBe('dav-profile-password-42');
      expect(dialogB.querySelector<HTMLInputElement>('[data-testid="remote-scope-bookmarks"]')!.checked).toBe(true);
      expect(dialogB.querySelector<HTMLInputElement>('[data-testid="remote-scope-exclude-private"]')!.checked).toBe(true);
      expect(dialogB.querySelector<HTMLInputElement>('[data-testid="remote-scope-auto-sync"]')!.checked).toBe(false);
      expect(dialogB.querySelector<HTMLInputElement>('[data-testid="remote-scope-e2ee"]')!.checked).toBe(true);
      expect(dialogB.querySelector<HTMLInputElement>('[data-testid="remote-e2ee-passphrase-input"]')!.value)
        .toBe('dav-e2ee-secret-99');

      // 4. Plaintext cross-provider import from Git tab also switches directly to WebDAV tab.
      const gitTab = [...dialogB.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(btn => btn.textContent === 'Git')!;
      await act(async () => gitTab.click());
      expect(dialogB.querySelector('[data-testid="remote-sync-panel-git"]')).not.toBeNull();

      const gitFileInput = dialogB.querySelector<HTMLInputElement>('[data-testid="remote-sync-import-profile-input"]')!;
      await selectFileInput(browserB.window, gitFileInput, {
        name: 'plain.dotmark-sync.json',
        text: async () => plainProfileJson,
      });

      await waitForCondition(() => {
        expect(dialogB.querySelector('[data-testid="remote-sync-panel-webdav"]')).not.toBeNull();
      });
      await expandSyncDetails(dialogB);
      expect(dialogB.querySelector<HTMLInputElement>('[data-testid="webdav-password-input"]')!.value).toBe('dav-profile-password-42');
    } finally {
      await act(async () => rootB.unmount());
    }
  });

  it('honors an active locked Privacy Lock before opening the .dotmark-sync.json export modal', async () => {
    await enablePrivacyLock('lock-pass-77', 15, { iterations: FAST_PBKDF2_ITERATIONS });
    resetPrivacyLockSessionMemory();
    await saveWebDavConfig({
      endpoint: 'https://dav.locked.example/dav',
      username: 'alice',
      password: 'secret-dav-password',
      remoteDir: 'DotMark',
      scope: {
        syncBoard: true,
        syncBookmarks: false,
        excludePrivateFolders: false,
        e2eeEnabled: false,
        autoSync: true,
      },
    });

    const { document, window } = setupDom();
    const root = createRoot(document.getElementById('root')!);
    try {
      await act(async () => root.render(createElement(SettingsProjectBoards, { locale: 'en' })));
      const dialog = await openRemoteTab(document, 'en', 'WebDAV');

      const exportProfileBtn = dialog.querySelector<HTMLButtonElement>('[data-testid="remote-sync-export-profile-btn"]')!;
      await waitForCondition(() => {
        expect(exportProfileBtn.disabled).toBe(false);
      });

      // Clicking Save recovery file while Privacy Lock is locked opens PrivacyUnlockModal first!
      await act(async () => exportProfileBtn.click());
      await waitForCondition(() => {
        expect(document.querySelector('[data-testid="privacy-unlock-form"]')).not.toBeNull();
      });
      expect(document.querySelector('[data-testid="sync-profile-export-modal"]')).toBeNull();

      const unlockInput = document.querySelector<HTMLInputElement>('[data-testid="privacy-unlock-input"]')!;
      const unlockForm = document.querySelector<HTMLFormElement>('[data-testid="privacy-unlock-form"]')!;
      await setControlValue(window, unlockInput, 'lock-pass-77');
      await submitForm(unlockForm);

      await waitForCondition(() => {
        expect(document.querySelector('[data-testid="privacy-unlock-form"]')).toBeNull();
        expect(document.querySelector('[data-testid="sync-profile-export-modal"]')).not.toBeNull();
      });
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('provides complete localized export, quick-connect, and recovery-profile copy across all 5 locales', () => {
    for (const locale of ALL_LOCALES) {
      const m = settingsSyncPromptMessages[locale];
      expect(m.copyConfigButton.length).toBeGreaterThan(0);
      expect(m.copiedConfigButton.length).toBeGreaterThan(0);
      expect(m.copyConfigDisabledHint.length).toBeGreaterThan(0);
      expect(m.copyConfigModalVerifyTitle.length).toBeGreaterThan(0);
      expect(m.copyConfigModalVerifyDesc('GitHub').length).toBeGreaterThan(0);
      expect(m.copyConfigModalSetupTitle.length).toBeGreaterThan(0);
      expect(m.copyConfigModalSetupDesc('WebDAV').length).toBeGreaterThan(0);
      expect(m.copyConfigSecurityWarning.length).toBeGreaterThan(0);
      expect(m.copyConfigSubmitVerify.length).toBeGreaterThan(0);
      expect(m.copyConfigSubmitSetup.length).toBeGreaterThan(0);
      expect(m.copyConfigCopying.length).toBeGreaterThan(0);
      expect(m.copiedConfigFeedback('GitHub').length).toBeGreaterThan(0);
      expect(m.copyConfigFallbackFeedback.length).toBeGreaterThan(0);
      expect(m.copyConfigFallbackLabel.length).toBeGreaterThan(0);
      expect(m.copyConfigErrorNotConfigured.length).toBeGreaterThan(0);
      expect(m.githubQuickConnectButton.length).toBeGreaterThan(0);
      expect(m.githubReconnectButton.length).toBeGreaterThan(0);
      expect(m.githubDeviceFlowTitle.length).toBeGreaterThan(0);
      expect(m.githubClientIdTitle.length).toBeGreaterThan(0);
      expect(m.tokenQuickBootstrapButton.length).toBeGreaterThan(0);
      expect(m.gitBootstrapRecoveredWithData('a/b').length).toBeGreaterThan(0);
      expect(m.gitBootstrapCreated('a/b').length).toBeGreaterThan(0);
      expect(m.importProfileButton.length).toBeGreaterThan(0);
      expect(m.exportProfileButton.length).toBeGreaterThan(0);
      expect(m.profileExportModalTitle.length).toBeGreaterThan(0);
      expect(m.profileExportModalDesc('GitHub').length).toBeGreaterThan(0);
      expect(m.profileUnlockModalTitle.length).toBeGreaterThan(0);
      expect(m.profileImportSuccess('GitHub').length).toBeGreaterThan(0);
      expect(m.aiHelperSubpanelTitle.length).toBeGreaterThan(0);
    }
  });
});
