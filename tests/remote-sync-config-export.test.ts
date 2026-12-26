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
const ALL_LOCALES: readonly Language[] = ['zh-CN', 'en', 'ja', 'es'];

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

async function openRemoteTab(document: Document, locale: Language, tabLabel: 'GitHub' | 'Git' | 'WebDAV') {
  const configureBtn = [...document.querySelectorAll<HTMLButtonElement>('[data-testid="board-sync-card"] button')]
    .find(btn => btn.textContent === settingsMessages[locale].configure)!;
  await act(async () => configureBtn.click());
  const dialog = document.querySelector('[aria-labelledby="sync-methods-modal-title"]')!;
  const tab = [...dialog.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
    .find(btn => btn.textContent === tabLabel)!;
  await act(async () => tab.click());
  return dialog;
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
      const dialog = await openRemoteTab(document, 'zh-CN', 'GitHub');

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
      const dialogB = await openRemoteTab(browserB.document, 'zh-CN', 'GitHub');

      // Copy button is disabled before GitHub config is filled; details start collapsed.
      expect(dialogB.querySelector<HTMLButtonElement>('[data-testid="remote-sync-copy-config-btn"]')!.disabled).toBe(true);
      expect(dialogB.querySelector('[data-testid="remote-sync-details-panel"]')).toBeNull();

      await act(async () => dialogB.querySelector<HTMLButtonElement>('[data-testid="remote-ai-paste-toggle-btn"]')!.click());
      expect(clipboardReadText).toHaveBeenCalledTimes(1);
      // Direct auto-paste fills everything silently with NO manual textarea popup and keeps details collapsed!
      expect(dialogB.querySelector('[data-testid="remote-ai-paste-panel"]')).toBeNull();
      expect(dialogB.querySelector('[data-testid="remote-sync-details-panel"]')).toBeNull();
      expect(dialogB.textContent).toContain('nodelan/dotmark-sync · main');

      // Expand details to inspect every auto-filled field.
      await act(async () => dialogB.querySelector<HTMLButtonElement>('[data-testid="remote-sync-details-toggle"]')!.click());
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
      const dialog = await openRemoteTab(document, 'zh-CN', 'GitHub');

      // Wait for saved config (hasToken === true) to hydrate.
      await waitForCondition(() => {
        expect(dialog.querySelector<HTMLButtonElement>('[data-testid="remote-sync-copy-config-btn"]')!.disabled).toBe(false);
      });

      await act(async () => dialog.querySelector<HTMLButtonElement>('[data-testid="remote-ai-paste-toggle-btn"]')!.click());
      const pasteInput = dialog.querySelector<HTMLTextAreaElement>('[data-testid="remote-ai-paste-input"]')!;
      await setControlValue(window, pasteInput, portableBlock);
      await act(async () => dialog.querySelector<HTMLButtonElement>('[data-testid="remote-ai-apply-btn"]')!.click());

      // Expand details to verify portable config overwrote stale token and E2EE passphrase.
      await act(async () => dialog.querySelector<HTMLButtonElement>('[data-testid="remote-sync-details-toggle"]')!.click());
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

  it('provides complete localized export copy across zh-CN, en, ja, and es', () => {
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
    }
  });
});
