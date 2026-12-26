import 'fake-indexeddb/auto';
import { parseHTML } from 'linkedom';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { db } from '../src/core/db/database';
import { getRemoteSyncSecret, readJsonLocalHandle, writeJsonLocalHandle } from '../src/core/db/library';
import {
  getRemoteSyncConfig,
  REMOTE_SYNC_CONFIG_HANDLE_ID,
  REMOTE_SYNC_MSG_BACKUP,
  REMOTE_SYNC_MSG_INSPECT,
  REMOTE_SYNC_MSG_RUN,
  REMOTE_SYNC_MSG_TEST,
  saveWebDavConfig,
} from '../src/core/sync/remote-sync';
import type { RemoteInitialSyncContext, RemoteSyncResult } from '../src/core/sync/remote-types';
import { settingsMessages } from '../src/ui/board-messages';
import { SettingsProjectBoards } from '../src/ui/settings-sync-methods';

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

  vi.stubGlobal('chrome', {
    permissions: {
      contains: permissionsContains,
      request: permissionsRequest,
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

  return { document, window, permissionsContains, permissionsRequest, sendMessage };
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
});
