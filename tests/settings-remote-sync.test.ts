import 'fake-indexeddb/auto';
import { parseHTML } from 'linkedom';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { db } from '../src/core/db/database';
import { getRemoteSyncSecret, readJsonLocalHandle, writeJsonLocalHandle } from '../src/core/db/library';
import {
  getGitHubOAuthClientId,
  getRemoteSyncConfig,
  REMOTE_SYNC_CONFIG_HANDLE_ID,
  REMOTE_SYNC_MSG_BACKUP,
  REMOTE_SYNC_MSG_GIT_BOOTSTRAP,
  REMOTE_SYNC_MSG_GITHUB_DEVICE_POLL,
  REMOTE_SYNC_MSG_GITHUB_DEVICE_START,
  REMOTE_SYNC_MSG_INSPECT,
  REMOTE_SYNC_MSG_RUN,
  REMOTE_SYNC_MSG_TEST,
  saveGitHubOAuthClientId,
  saveWebDavConfig,
} from '../src/core/sync/remote-sync';
import type { RemoteInitialSyncContext, RemoteSyncResult } from '../src/core/sync/remote-types';
import { settingsMessages } from '../src/ui/board-messages';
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

function setupDom(options?: {
  permissionGranted?: boolean;
  permissionAlready?: boolean;
  sendMessage?: ReturnType<typeof vi.fn>;
}) {
  const { document, window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', window);
  vi.stubGlobal('document', document);
  vi.stubGlobal('HTMLElement', window.HTMLElement);
  vi.stubGlobal('Element', window.Element);
  vi.stubGlobal('Node', window.Node);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

  const permissionsContains = vi.fn().mockResolvedValue(options?.permissionAlready ?? false);
  const permissionsRequest = vi.fn().mockResolvedValue(options?.permissionGranted ?? true);
  const sendMessage = options?.sendMessage ?? vi.fn().mockResolvedValue({ ok: true, data: { ok: true } });
  const tabsCreate = vi.fn().mockResolvedValue({ id: 1 });
  const clipboardWriteText = vi.fn().mockResolvedValue(undefined);

  vi.stubGlobal('navigator', {
    platform: 'MacIntel',
    clipboard: { writeText: clipboardWriteText },
  });

  vi.stubGlobal('chrome', {
    permissions: {
      contains: permissionsContains,
      request: permissionsRequest,
    },
    tabs: {
      create: tabsCreate,
    },
    runtime: {
      sendMessage,
      getManifest: () => ({ version: '0.1.96' }),
    },
    alarms: {
      create: vi.fn().mockResolvedValue(undefined),
      clear: vi.fn().mockResolvedValue(true),
    },
  });

  return { document, window, permissionsContains, permissionsRequest, sendMessage, tabsCreate, clipboardWriteText };
}

async function markStoredProviderConnected(provider: 'webdav' | 'git', syncedAt = Date.now()) {
  const stored = await readJsonLocalHandle<Record<string, unknown>>(REMOTE_SYNC_CONFIG_HANDLE_ID);
  if (!stored) throw new Error('Expected stored remote sync config');
  const meta = stored[provider] as Record<string, unknown>;
  meta.connected = true;
  meta.lastSyncedAt = syncedAt;
  await writeJsonLocalHandle(REMOTE_SYNC_CONFIG_HANDLE_ID, stored);
}

async function waitForCondition(assertion: () => void | Promise<void>) {
  await vi.waitFor(async () => {
    await act(async () => {
      await Promise.resolve();
    });
    await assertion();
  });
}

async function setInputValue(
  window: { Event: typeof Event },
  input: HTMLInputElement,
  value: string,
) {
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

async function setSwitchChecked(
  window: { Event: typeof Event },
  input: HTMLInputElement,
  checked: boolean,
) {
  input.checked = checked;
  const propsKey = Object.keys(input).find(key => key.startsWith('__reactProps$'));
  const props = propsKey
    ? (input as unknown as Record<string, { onChange?: (e: { currentTarget: HTMLInputElement; target: HTMLInputElement }) => void }>)[propsKey]
    : undefined;
  await act(async () => {
    if (props?.onChange) props.onChange({ currentTarget: input, target: input });
    else input.dispatchEvent(new window.Event('change', { bubbles: true }));
  });
}

async function openBoardSyncTab(document: Document, tabLabel: 'Git' | 'WebDAV' | 'Obsidian') {
  const configureBtn = [...document.querySelectorAll<HTMLButtonElement>('[data-testid="board-sync-card"] button')]
    .find(btn => btn.textContent === settingsMessages.en.configure)!;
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

describe('SettingsRemoteSyncTab & SettingsProjectBoards remote sync UI', () => {
  it('configures WebDAV with minimal host permission, Exclude Private Mode, and E2EE passphrase, then saves & tests connection', async () => {
    const sendMessage = vi.fn(async (msg: { type: string; provider?: string }) => {
      if (msg.type === REMOTE_SYNC_MSG_TEST) {
        return { ok: true, data: { ok: true } };
      }
      return { ok: false, error: 'UNEXPECTED' };
    });
    const { document, window, permissionsRequest } = setupDom({ sendMessage });
    const root = createRoot(document.getElementById('root')!);

    try {
      await act(async () => root.render(createElement(SettingsProjectBoards, { locale: 'en' })));

      const dialog = await openBoardSyncTab(document, 'WebDAV');
      expect([...dialog.querySelectorAll<HTMLButtonElement>('[role="tab"]')].map(btn => btn.textContent))
        .toEqual(['Git', 'WebDAV', 'Obsidian']);
      expect(dialog.querySelector('[data-testid="remote-sync-panel-webdav"]')).not.toBeNull();
      expect(dialog.querySelector('[data-testid="remote-sync-details-panel"]')).toBeNull();
      expect(dialog.textContent).not.toContain('Phase 2');

      await expandSyncDetails(dialog);
      const endpointInput = dialog.querySelector<HTMLInputElement>('[data-testid="webdav-endpoint-input"]')!;
      const dirInput = dialog.querySelector<HTMLInputElement>('[data-testid="webdav-remote-dir-input"]')!;
      const userInput = dialog.querySelector<HTMLInputElement>('[data-testid="webdav-username-input"]')!;
      const passInput = dialog.querySelector<HTMLInputElement>('[data-testid="webdav-password-input"]')!;
      const excludePrivateSwitch = dialog.querySelector<HTMLInputElement>('[data-testid="remote-scope-exclude-private"]')!;
      const e2eeSwitch = dialog.querySelector<HTMLInputElement>('[data-testid="remote-scope-e2ee"]')!;

      expect(dialog.querySelector('[data-testid="remote-e2ee-passphrase-input"]')).toBeNull();

      await setInputValue(window, endpointInput, 'https://dav.example.com/dav/');
      await setInputValue(window, dirInput, 'DotMarkBackup');
      await setInputValue(window, userInput, 'alice@example.com');
      await setInputValue(window, passInput, 'app-secret-123');
      await setSwitchChecked(window, excludePrivateSwitch, true);
      await setSwitchChecked(window, e2eeSwitch, true);

      const passphraseInput = dialog.querySelector<HTMLInputElement>('[data-testid="remote-e2ee-passphrase-input"]')!;
      expect(passphraseInput).not.toBeNull();
      expect(passphraseInput.type).toBe('password');
      await setInputValue(window, passphraseInput, 'ultra-secret-passphrase');

      const testBtn = dialog.querySelector<HTMLButtonElement>('[data-testid="remote-sync-test-btn"]')!;
      await act(async () => testBtn.click());

      await waitForCondition(() => {
        expect(sendMessage).toHaveBeenCalledWith({ type: REMOTE_SYNC_MSG_TEST, provider: 'webdav' });
        expect(dialog.textContent).toContain(settingsMessages.en.remoteSyncTestSuccess);
      });

      expect(permissionsRequest).toHaveBeenCalledTimes(1);
      expect(permissionsRequest).toHaveBeenCalledWith({ origins: ['https://dav.example.com/*'] });

      const savedConfig = await getRemoteSyncConfig();
      expect(savedConfig.activeProvider).toBe('webdav');
      expect(savedConfig.webdav.endpoint).toBe('https://dav.example.com/dav');
      expect(savedConfig.webdav.remoteDir).toBe('DotMarkBackup');
      expect(savedConfig.webdav.username).toBe('alice@example.com');
      expect(savedConfig.webdav.hasPassword).toBe(true);
      expect(savedConfig.webdav.hasE2eePassphrase).toBe(true);
      expect(savedConfig.webdav.scope.excludePrivateFolders).toBe(true);
      expect(savedConfig.webdav.scope.e2eeEnabled).toBe(true);

      const secret = await getRemoteSyncSecret('sync-webdav');
      expect(secret?.password).toBe('app-secret-123');
      expect(secret?.e2eePassphrase).toBe('ultra-secret-passphrase');
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('aborts without firing network calls and shows localized error when host permission is denied', async () => {
    const sendMessage = vi.fn();
    const { document, window, permissionsRequest } = setupDom({
      permissionAlready: false,
      permissionGranted: false,
      sendMessage,
    });
    const root = createRoot(document.getElementById('root')!);

    try {
      await act(async () => root.render(createElement(SettingsProjectBoards, { locale: 'en' })));

      const dialog = await openBoardSyncTab(document, 'WebDAV');
      await expandSyncDetails(dialog);
      const endpointInput = dialog.querySelector<HTMLInputElement>('[data-testid="webdav-endpoint-input"]')!;
      await setInputValue(window, endpointInput, 'https://dav.denied.example/dav/');

      const testBtn = dialog.querySelector<HTMLButtonElement>('[data-testid="remote-sync-test-btn"]')!;
      await act(async () => testBtn.click());

      await waitForCondition(() => {
        expect(permissionsRequest).toHaveBeenCalledWith({ origins: ['https://dav.denied.example/*'] });
        expect(dialog.querySelector('[role="alert"]')?.textContent).toBe(settingsMessages.en.remoteSyncPermissionDenied);
      });
      expect(sendMessage).not.toHaveBeenCalled();
      expect(await getRemoteSyncSecret('sync-webdav')).toBeUndefined();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('switches Git platform default API URLs, opens 3-choice initial sync modal, and downloads backup before overwrite', async () => {
    const callOrder: string[] = [];
    const inspectResult: RemoteInitialSyncContext = {
      provider: 'git',
      remoteLabel: 'GitHub (steven/dotmark-vault)',
      needsChoice: true,
      remoteEncrypted: false,
      localBoardCounts: { projects: 2, items: 5, notes: 1 },
      remoteBoardCounts: { projects: 3, items: 8, notes: 2 },
      localBookmarkCount: 0,
      remoteBookmarkCount: 0,
    };
    const syncResult: RemoteSyncResult = {
      status: 'synced',
      provider: 'git',
      boardPulled: 8,
      boardPushed: false,
      syncedAt: Date.now(),
    };
    const sendMessage = vi.fn(async (msg: { type: string; provider?: string; mode?: string; source?: string }) => {
      callOrder.push(msg.type);
      if (msg.type === REMOTE_SYNC_MSG_INSPECT) {
        return { ok: true, data: inspectResult };
      }
      if (msg.type === REMOTE_SYNC_MSG_BACKUP) {
        return { ok: true, data: { boardJson: '{"format":"dotmark-export","version":3}' } };
      }
      if (msg.type === REMOTE_SYNC_MSG_RUN) {
        // Simulate connected state persisted by sync engine.
        await markStoredProviderConnected('git', syncResult.syncedAt);
        return { ok: true, data: syncResult };
      }
      return { ok: false, error: 'UNEXPECTED' };
    });

    const { document, window, permissionsRequest } = setupDom({ sendMessage });
    const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:remote-pre-sync');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const downloadedFiles: string[] = [];
    vi.spyOn(window.HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      downloadedFiles.push(this.download);
    });

    const root = createRoot(document.getElementById('root')!);

    try {
      await act(async () => root.render(createElement(SettingsProjectBoards, { locale: 'en' })));

      const dialog = await openBoardSyncTab(document, 'Git');
      // All 3 platform cards are directly selectable BEFORE expanding the details disclosure panel!
      expect(dialog.querySelector('[data-testid="remote-sync-details-panel"]')).toBeNull();
      const platformGroup = dialog.querySelector('[data-testid="git-platform-select"]')!;
      const githubBtn = platformGroup.querySelector<HTMLButtonElement>('button[value="github"]')!;
      const giteaBtn = platformGroup.querySelector<HTMLButtonElement>('button[value="gitea"]')!;
      const gitlabBtn = platformGroup.querySelector<HTMLButtonElement>('button[value="gitlab"]')!;
      expect([...platformGroup.querySelectorAll<HTMLButtonElement>('button')].map(btn => btn.getAttribute('value')))
        .toEqual(['github', 'gitea', 'gitlab']);
      expect(githubBtn.getAttribute('aria-pressed')).toBe('true');

      await act(async () => gitlabBtn.click());
      expect(gitlabBtn.getAttribute('aria-pressed')).toBe('true');

      await expandSyncDetails(dialog);
      const baseUrlInput = dialog.querySelector<HTMLInputElement>('[data-testid="git-api-base-url-input"]')!;
      expect(baseUrlInput.value).toBe('https://gitlab.com/api/v4');

      await act(async () => giteaBtn.click());
      expect(baseUrlInput.value).toBe('');

      await act(async () => githubBtn.click());
      expect(baseUrlInput.value).toBe('https://api.github.com');

      await setInputValue(window, dialog.querySelector<HTMLInputElement>('[data-testid="git-owner-input"]')!, 'steven');
      await setInputValue(window, dialog.querySelector<HTMLInputElement>('[data-testid="git-repo-input"]')!, 'dotmark-vault');
      await setInputValue(window, dialog.querySelector<HTMLInputElement>('[data-testid="git-token-input"]')!, 'github_pat_xyz');

      const syncNowBtn = dialog.querySelector<HTMLButtonElement>('[data-testid="remote-sync-now-btn"]')!;
      await act(async () => syncNowBtn.click());

      await waitForCondition(() => {
        expect(document.querySelector('[data-testid="initial-remote-sync-modal"]')).not.toBeNull();
      });
      expect(permissionsRequest).toHaveBeenCalledWith({ origins: ['https://api.github.com/*'] });
      expect(callOrder).toEqual([REMOTE_SYNC_MSG_INSPECT]);

      const choiceModal = document.querySelector('[data-testid="initial-remote-sync-modal"]')!;
      const radios = [...choiceModal.querySelectorAll<HTMLInputElement>('input[type="radio"]')];
      expect(radios.map(radio => radio.value)).toEqual(['merge', 'remote', 'local']);
      expect(radios[0]?.checked).toBe(true);

      // Select "Use Git data" overwrite option -> requires 2-step backup then sync (never simultaneously).
      const remoteRadio = radios[1]!;
      await setSwitchChecked(window, remoteRadio, true);
      expect(choiceModal.querySelector('.settings-warning-box')?.textContent).toContain('Warning');

      const backupBtn = choiceModal.querySelector<HTMLButtonElement>('[data-testid="sync-choice-backup-btn"]')!;
      const confirmBtn = choiceModal.querySelector<HTMLButtonElement>('[data-testid="sync-choice-confirm-btn"]')!;
      expect(backupBtn.textContent).toBe(settingsMessages.en.syncStepBackupAction);
      expect(confirmBtn.textContent).toBe(settingsMessages.en.syncStepStartSync);
      expect(confirmBtn.disabled).toBe(true);

      // Step 1: Download backup only — must NOT invoke REMOTE_SYNC_MSG_RUN yet.
      await act(async () => backupBtn.click());
      await waitForCondition(() => {
        expect(choiceModal.querySelector('[data-testid="sync-choice-backup-done"]')).not.toBeNull();
        expect(confirmBtn.disabled).toBe(false);
      });
      expect(callOrder).toEqual([REMOTE_SYNC_MSG_INSPECT, REMOTE_SYNC_MSG_BACKUP]);
      expect(createObjectURL).toHaveBeenCalledTimes(1);
      expect(downloadedFiles).toHaveLength(1);
      expect(downloadedFiles[0]).toMatch(/^dotmark-pre-git-sync-.*\.dotmark\.json$/);

      // Step 2: Click Start sync -> runs sync without re-downloading backup.
      await act(async () => confirmBtn.click());

      await waitForCondition(() => {
        expect(document.querySelector('[data-testid="initial-remote-sync-modal"]')).toBeNull();
        const badge = document.querySelector('[data-testid="board-sync-card"] .settings-status');
        expect(badge?.textContent).toBe(settingsMessages.en.boardSyncConnected);
        expect(badge?.getAttribute('data-active')).toBe('true');
      });

      expect(callOrder).toEqual([REMOTE_SYNC_MSG_INSPECT, REMOTE_SYNC_MSG_BACKUP, REMOTE_SYNC_MSG_RUN]);
      expect(createObjectURL).toHaveBeenCalledTimes(1);
      expect(downloadedFiles).toHaveLength(1);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('disconnects remote provider cleanly and displays E2EE decrypt errors clearly', async () => {
    const sendMessage = vi.fn(async (msg: { type: string }) => {
      if (msg.type === REMOTE_SYNC_MSG_INSPECT) {
        return { ok: false, error: 'E2EE_DECRYPT_FAILED' };
      }
      return { ok: true, data: { ok: true } };
    });
    const { document } = setupDom({ permissionAlready: true, sendMessage });

    // Seed saved WebDAV configuration with E2EE enabled.
    await saveWebDavConfig({
      endpoint: 'https://dav.example.com/dav/',
      username: 'alice',
      password: 'saved-password',
      remoteDir: 'DotMark',
      e2eePassphrase: 'wrong-passphrase',
      scope: {
        syncBoard: true,
        syncBookmarks: false,
        excludePrivateFolders: false,
        e2eeEnabled: true,
        autoSync: true,
      },
    });
    await markStoredProviderConnected('webdav');

    const root = createRoot(document.getElementById('root')!);

    try {
      await act(async () => root.render(createElement(SettingsProjectBoards, { locale: 'en' })));
      await waitForCondition(() => {
        const badgeBefore = document.querySelector('[data-testid="board-sync-card"] .settings-status');
        expect(badgeBefore?.textContent).toBe(settingsMessages.en.boardSyncConnected);
        expect(badgeBefore?.getAttribute('data-active')).toBe('true');
      });

      const dialog = await openBoardSyncTab(document, 'WebDAV');
      await expandSyncDetails(dialog);
      const passInput = dialog.querySelector<HTMLInputElement>('[data-testid="webdav-password-input"]')!;
      expect(passInput.placeholder).toBe(settingsMessages.en.remoteSecretSavedPlaceholder);

      // Sync attempt with wrong E2EE passphrase displays clear localized E2EE decrypt error.
      await act(async () => dialog.querySelector<HTMLButtonElement>('[data-testid="remote-sync-now-btn"]')!.click());
      await waitForCondition(() => {
        expect(dialog.querySelector('[role="alert"]')?.textContent).toBe(settingsMessages.en.remoteSyncErrorE2eeDecrypt);
      });

      // Disconnect clears credentials and resets provider state.
      const disconnectBtn = dialog.querySelector<HTMLButtonElement>('[data-testid="remote-sync-disconnect-btn"]')!;
      expect(disconnectBtn).not.toBeNull();
      await act(async () => disconnectBtn.click());

      await waitForCondition(async () => {
        expect(await getRemoteSyncSecret('sync-webdav')).toBeUndefined();
        expect(dialog.querySelector('[data-testid="remote-sync-disconnect-btn"]')).toBeNull();
        expect(dialog.textContent).toContain(settingsMessages.en.remoteSyncDisconnected);
      });
      const afterConfig = await getRemoteSyncConfig();
      expect(afterConfig.activeProvider).toBeNull();
      expect(afterConfig.webdav.connected).toBe(false);
      expect(afterConfig.webdav.enabled).toBe(false);
      expect(afterConfig.webdav.hasPassword).toBe(false);

      const badgeAfter = document.querySelector('[data-testid="board-sync-card"] .settings-status');
      expect(badgeAfter?.textContent).toBe(settingsMessages.en.boardSyncNotConnected);
      expect(badgeAfter?.getAttribute('data-active')).toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('runs GitHub Device Flow end-to-end: shows user code, handles slow_down, bootstraps recovered repo, auto-syncs, and keeps 1 primary CTA per state', async () => {
    await saveGitHubOAuthClientId('Ov23liTestClientId');
    let pollStep = 0;
    const syncedAt = Date.now();
    const sendMessage = vi.fn(async (msg: { type: string; clientId?: string; deviceCode?: string; input?: Record<string, unknown> }) => {
      if (msg.type === REMOTE_SYNC_MSG_GITHUB_DEVICE_START) {
        return {
          ok: true,
          data: {
            deviceCode: 'dev-code-xyz',
            userCode: 'ABCD-1234',
            verificationUri: 'https://github.com/login/device',
            expiresIn: 900,
            interval: 1,
          },
        };
      }
      if (msg.type === REMOTE_SYNC_MSG_GITHUB_DEVICE_POLL) {
        pollStep += 1;
        if (pollStep === 1) return { ok: true, data: { status: 'slow_down', interval: 1 } };
        return {
          ok: true,
          data: {
            status: 'authorized',
            accessToken: 'gho_device_flow_token_99',
            tokenType: 'bearer',
            scope: 'repo',
          },
        };
      }
      if (msg.type === REMOTE_SYNC_MSG_GIT_BOOTSTRAP) {
        return {
          ok: true,
          data: {
            ok: true,
            mode: 'recovered',
            provider: 'github',
            apiBaseUrl: 'https://api.github.com',
            owner: 'alice',
            repo: 'dotmark-sync',
            branch: 'main',
            pathPrefix: 'dotmark',
            hasExistingData: true,
          },
        };
      }
      if (msg.type === REMOTE_SYNC_MSG_INSPECT) {
        return {
          ok: true,
          data: {
            provider: 'git',
            remoteLabel: 'GitHub (alice/dotmark-sync)',
            needsChoice: false,
            remoteEncrypted: false,
            localBoardCounts: { projects: 0, items: 0, notes: 0 },
            remoteBoardCounts: { projects: 2, items: 6, notes: 1 },
            localBookmarkCount: 0,
            remoteBookmarkCount: 0,
          },
        };
      }
      if (msg.type === REMOTE_SYNC_MSG_RUN) {
        await markStoredProviderConnected('git', syncedAt);
        return {
          ok: true,
          data: {
            status: 'synced',
            provider: 'git',
            boardPulled: 6,
            boardPushed: false,
            syncedAt,
          },
        };
      }
      return { ok: true, data: { ok: true } };
    });

    const { document, permissionsRequest, tabsCreate, clipboardWriteText } = setupDom({ sendMessage });
    const root = createRoot(document.getElementById('root')!);

    try {
      await act(async () => root.render(createElement(SettingsProjectBoards, { locale: 'en' })));
      const dialog = await openBoardSyncTab(document, 'Git');

      // Wait for saved Client ID to hydrate before clicking so click handler stays synchronous.
      await act(async () => { await Promise.resolve(); });

      // Disconnected State 1: only 1 white primary CTA, no redundant Save & Test / Sync now footer.
      expect(dialog.querySelectorAll('.settings-primary')).toHaveLength(1);
      expect(dialog.querySelector('[data-testid="remote-sync-test-btn"]')).toBeNull();
      expect(dialog.querySelector('[data-testid="remote-sync-now-btn"]')).toBeNull();
      expect(dialog.querySelector('[data-testid="remote-sync-export-profile-btn"]')).toBeNull();

      vi.useFakeTimers();
      const quickConnectBtn = dialog.querySelector<HTMLButtonElement>('[data-testid="github-quick-connect-btn"]')!;
      await act(async () => { quickConnectBtn.click(); });
      await act(async () => { await Promise.resolve(); });

      expect(permissionsRequest).toHaveBeenCalledWith({
        origins: ['https://github.com/*', 'https://api.github.com/*'],
      });
      expect(clipboardWriteText).toHaveBeenCalledWith('ABCD-1234');
      expect(tabsCreate).toHaveBeenCalledWith({ url: 'https://github.com/login/device' });
      expect(dialog.querySelector('[data-testid="github-device-flow-panel"]')).not.toBeNull();
      expect(dialog.querySelector('[data-testid="github-device-user-code"]')?.textContent).toBe('ABCD-1234');

      // Poll #1 -> slow_down
      await act(async () => { await vi.advanceTimersByTimeAsync(1100); });
      expect(pollStep).toBe(1);
      expect(dialog.querySelector('[data-testid="github-device-flow-panel"]')).not.toBeNull();

      // Poll #2 -> authorized -> bootstraps, saves config, and auto-runs initial sync (Option A)
      await act(async () => { await vi.advanceTimersByTimeAsync(1100); });
      vi.useRealTimers();

      await waitForCondition(async () => {
        expect(dialog.querySelector('[data-testid="github-device-flow-panel"]')).toBeNull();
        expect(dialog.textContent).toContain(settingsSyncPromptMessages.en.gitBootstrapRecoveredWithData('alice/dotmark-sync'));
        expect(sendMessage).toHaveBeenCalledWith({ type: REMOTE_SYNC_MSG_INSPECT, provider: 'git' });
        expect(sendMessage).toHaveBeenCalledWith({ type: REMOTE_SYNC_MSG_RUN, provider: 'git', mode: 'merge', source: 'manual' });
        expect(dialog.querySelector('[data-testid="git-bootstrap-sync-now-btn"]')).toBeNull();
        expect(dialog.querySelector('[data-testid="remote-sync-recovery-tip"]')).not.toBeNull();

        // Connected State 2: badge shows Connected, ONLY bottom "Sync now" is primary, "Save & Test" hidden until details opened.
        expect(dialog.querySelector('[data-testid="remote-sync-hero-card"] .settings-status')?.textContent)
          .toBe(settingsMessages.en.boardSyncConnected);
        const primaryBtns = [...dialog.querySelectorAll<HTMLButtonElement>('.settings-primary')];
        expect(primaryBtns).toHaveLength(1);
        expect(primaryBtns[0]?.getAttribute('data-testid')).toBe('remote-sync-now-btn');
        expect(dialog.querySelector('[data-testid="remote-sync-test-btn"]')).toBeNull();
        expect(dialog.querySelector('[data-testid="github-quick-connect-btn"]')?.classList.contains('settings-primary')).toBe(false);

        const saved = await getRemoteSyncConfig();
        expect(saved.git.owner).toBe('alice');
        expect(saved.git.repo).toBe('dotmark-sync');
        expect(saved.git.hasToken).toBe(true);
        expect(saved.git.connected).toBe(true);
        expect((await getRemoteSyncSecret('sync-git'))?.token).toBe('gho_device_flow_token_99');
      });

      // Expanding advanced details reveals "Save & Test" on demand.
      await expandSyncDetails(dialog);
      expect(dialog.querySelector('[data-testid="remote-sync-test-btn"]')).not.toBeNull();
    } finally {
      vi.useRealTimers();
      await act(async () => root.unmount());
    }
  });

  it('opens inline GitHub Client ID setup panel when missing, refuses to persist invalid IDs, and recovers on retry', async () => {
    let attempt = 0;
    const sendMessage = vi.fn(async (msg: { type: string; clientId?: string }) => {
      if (msg.type === REMOTE_SYNC_MSG_GITHUB_DEVICE_START) {
        attempt += 1;
        if (msg.clientId === 'bad-typo-id') {
          return { ok: false, error: 'INVALID_CLIENT_ID' };
        }
        return {
          ok: true,
          data: {
            deviceCode: 'dev-code-2',
            userCode: 'WXYZ-5678',
            verificationUri: 'https://github.com/login/device',
            expiresIn: 900,
            interval: 10,
          },
        };
      }
      return { ok: true, data: { status: 'pending' } };
    });

    const { document, window, permissionsRequest } = setupDom({ sendMessage });
    const root = createRoot(document.getElementById('root')!);

    try {
      await act(async () => root.render(createElement(SettingsProjectBoards, { locale: 'en' })));
      const dialog = await openBoardSyncTab(document, 'Git');
      await waitForCondition(() => {
        expect(dialog.querySelector<HTMLButtonElement>('[data-testid="github-quick-connect-btn"]')!.disabled).toBe(false);
      });

      // No Client ID configured -> opens inline setup panel without requesting permissions yet.
      await act(async () => {
        dialog.querySelector<HTMLButtonElement>('[data-testid="github-quick-connect-btn"]')!.click();
      });
      expect(dialog.querySelector('[data-testid="github-client-id-panel"]')).not.toBeNull();
      expect(permissionsRequest).not.toHaveBeenCalled();

      // Mistyped Client ID fails -> must NOT persist bad ID and MUST keep panel open for editing.
      const clientIdInput = dialog.querySelector<HTMLInputElement>('[data-testid="github-client-id-input"]')!;
      await setInputValue(window, clientIdInput, 'bad-typo-id');
      await act(async () => {
        dialog.querySelector<HTMLButtonElement>('[data-testid="github-client-id-save-btn"]')!.click();
      });
      await waitForCondition(async () => {
        expect(attempt).toBe(1);
        expect(await getGitHubOAuthClientId()).toBe('');
        expect(dialog.querySelector('[data-testid="github-client-id-panel"]')).not.toBeNull();
        expect(dialog.querySelector<HTMLInputElement>('[data-testid="github-client-id-input"]')!.value).toBe('bad-typo-id');
        expect(dialog.querySelector('[role="alert"]')?.textContent)
          .toBe(settingsSyncPromptMessages.en.githubDeviceFlowInvalidClientId);
      });

      // Correct Client ID succeeds -> persists and starts Device Flow.
      await setInputValue(window, dialog.querySelector<HTMLInputElement>('[data-testid="github-client-id-input"]')!, 'Ov23liSavedFromUi');
      await act(async () => {
        dialog.querySelector<HTMLButtonElement>('[data-testid="github-client-id-save-btn"]')!.click();
      });

      await waitForCondition(async () => {
        expect(await getGitHubOAuthClientId()).toBe('Ov23liSavedFromUi');
        expect(dialog.querySelector('[data-testid="github-client-id-panel"]')).toBeNull();
        expect(dialog.querySelector('[data-testid="github-device-user-code"]')?.textContent).toBe('WXYZ-5678');
      });

      // Switching to Token quick connect cancels active Device Flow polling cleanly.
      await act(async () => {
        dialog.querySelector<HTMLButtonElement>('[data-testid="git-token-quick-toggle"]')!.click();
      });
      expect(dialog.querySelector('[data-testid="github-device-flow-panel"]')).toBeNull();
      expect(dialog.querySelector('[data-testid="git-token-quick-panel"]')).not.toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('supports 1-step Token quick connect on GitLab, Gitea permission fallback, and GitHub toggle', async () => {
    const sendMessage = vi.fn(async (msg: { type: string; input?: { provider?: string; apiBaseUrl?: string; token?: string } }) => {
      if (msg.type === REMOTE_SYNC_MSG_GIT_BOOTSTRAP) {
        if (msg.input?.provider === 'gitlab') {
          return {
            ok: true,
            data: {
              ok: true,
              mode: 'created',
              provider: 'gitlab',
              apiBaseUrl: 'https://gitlab.com/api/v4',
              owner: 'steven-gl',
              repo: 'dotmark-sync',
              branch: 'main',
              pathPrefix: 'dotmark',
              hasExistingData: false,
            },
          };
        }
        if (msg.input?.provider === 'gitea') {
          return {
            ok: true,
            data: {
              ok: false,
              error: 'REPO_CREATE_PERMISSION_DENIED',
              owner: 'gitea-user',
              status: 403,
            },
          };
        }
        return {
          ok: true,
          data: {
            ok: true,
            mode: 'recovered',
            provider: 'github',
            apiBaseUrl: 'https://api.github.com',
            owner: 'gh-user',
            repo: 'dotmark-sync',
            branch: 'main',
            pathPrefix: 'dotmark',
            hasExistingData: false,
          },
        };
      }
      return { ok: true, data: { ok: true } };
    });

    const { document, window, permissionsRequest } = setupDom({ sendMessage });
    const root = createRoot(document.getElementById('root')!);

    try {
      await act(async () => root.render(createElement(SettingsProjectBoards, { locale: 'en' })));
      const dialog = await openBoardSyncTab(document, 'Git');

      // 1. GitLab shows 1-step Token quick connect directly -> auto-creates private repo.
      await act(async () => {
        dialog.querySelector<HTMLButtonElement>('[data-testid="git-platform-select"] button[value="gitlab"]')!.click();
      });
      expect(dialog.querySelector('[data-testid="git-token-quick-panel"]')).not.toBeNull();
      await setInputValue(window, dialog.querySelector<HTMLInputElement>('[data-testid="git-quick-token-input"]')!, 'glpat-secret-123');
      await act(async () => {
        dialog.querySelector<HTMLButtonElement>('[data-testid="git-quick-bootstrap-btn"]')!.click();
      });

      await waitForCondition(async () => {
        expect(dialog.textContent).toContain(settingsSyncPromptMessages.en.gitBootstrapCreated('steven-gl/dotmark-sync'));
        const cfg = await getRemoteSyncConfig();
        expect(cfg.git.provider).toBe('gitlab');
        expect(cfg.git.owner).toBe('steven-gl');
        expect(cfg.git.repo).toBe('dotmark-sync');
        expect((await getRemoteSyncSecret('sync-git'))?.token).toBe('glpat-secret-123');
      });
      expect(permissionsRequest).toHaveBeenCalledWith({ origins: ['https://gitlab.com/*'] });

      // 2. Gitea REPO_CREATE_PERMISSION_DENIED auto-fills detected owner & opens details drawer.
      await act(async () => {
        dialog.querySelector<HTMLButtonElement>('[data-testid="git-platform-select"] button[value="gitea"]')!.click();
      });
      await setInputValue(window, dialog.querySelector<HTMLInputElement>('[data-testid="git-quick-base-url-input"]')!, 'https://git.self.example/api/v1');
      await setInputValue(window, dialog.querySelector<HTMLInputElement>('[data-testid="git-quick-token-input"]')!, 'gitea-limited-tok');
      await act(async () => {
        dialog.querySelector<HTMLButtonElement>('[data-testid="git-quick-bootstrap-btn"]')!.click();
      });

      await waitForCondition(() => {
        expect(dialog.querySelector('[role="alert"]')?.textContent)
          .toBe(settingsSyncPromptMessages.en.gitBootstrapPermissionDenied('gitea-user'));
        expect(dialog.querySelector('[data-testid="remote-sync-details-panel"]')).not.toBeNull();
        expect(dialog.querySelector<HTMLInputElement>('[data-testid="git-owner-input"]')!.value).toBe('gitea-user');
      });

      // 3. GitHub toggleable Token quick connect works too.
      await act(async () => {
        dialog.querySelector<HTMLButtonElement>('[data-testid="git-platform-select"] button[value="github"]')!.click();
      });
      expect(dialog.querySelector('[data-testid="git-token-quick-panel"]')).toBeNull();
      await act(async () => {
        dialog.querySelector<HTMLButtonElement>('[data-testid="git-token-quick-toggle"]')!.click();
      });
      expect(dialog.querySelector('[data-testid="git-token-quick-panel"]')).not.toBeNull();
      await setInputValue(window, dialog.querySelector<HTMLInputElement>('[data-testid="git-quick-token-input"]')!, 'ghp_quick_token_123');
      await act(async () => {
        dialog.querySelector<HTMLButtonElement>('[data-testid="git-quick-bootstrap-btn"]')!.click();
      });

      await waitForCondition(() => {
        expect(dialog.textContent).toContain(settingsSyncPromptMessages.en.gitBootstrapRecoveredEmpty('gh-user/dotmark-sync'));
      });
    } finally {
      await act(async () => root.unmount());
    }
  });
});
