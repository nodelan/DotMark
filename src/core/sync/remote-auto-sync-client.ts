// Lightweight UI-side remote auto-sync client.
// Deliberately avoids importing heavy network/crypto/sync engines (git-store, webdav-store, e2ee, bookmarks)
// so foreground extension bundles stay lean.

import { getLocalHandle, onLibraryMutated, readJsonLocalHandle, setLocalHandle } from '../db/clock';
import type { RemoteProviderKind } from './remote-types';
import { asBoolean, asRecord, createPendingSyncToken, isPendingSyncToken } from './shared';

export const REMOTE_SYNC_CONFIG_HANDLE_ID = 'remote-sync-config';
export const REMOTE_SYNC_PENDING_HANDLE_ID = 'remote-sync-pending';
export const REMOTE_SYNC_ALARM_NAME = 'dotmark:remote-sync-poll';
export const REMOTE_SYNC_POLL_MINUTES = 2;
export const REMOTE_SYNC_MSG_TEST = 'DOTMARK_REMOTE_SYNC_TEST';
export const REMOTE_SYNC_MSG_INSPECT = 'DOTMARK_REMOTE_SYNC_INSPECT';
export const REMOTE_SYNC_MSG_RUN = 'DOTMARK_REMOTE_SYNC_RUN';
export const REMOTE_SYNC_MSG_BACKUP = 'DOTMARK_REMOTE_SYNC_BACKUP';
export const REMOTE_SYNC_MSG_TRIGGER_AUTO = 'DOTMARK_REMOTE_SYNC_TRIGGER_AUTO';
export const REMOTE_SYNC_MSG_GIT_BOOTSTRAP = 'DOTMARK_REMOTE_SYNC_GIT_BOOTSTRAP';
export const REMOTE_SYNC_MSG_GITHUB_DEVICE_START = 'DOTMARK_REMOTE_SYNC_GITHUB_DEVICE_START';
export const REMOTE_SYNC_MSG_GITHUB_DEVICE_POLL = 'DOTMARK_REMOTE_SYNC_GITHUB_DEVICE_POLL';
export const REMOTE_LOCAL_BOARD_EPOCH_HANDLE_ID = 'remote-sync-local-board-epoch';
export const REMOTE_LOCAL_BOOKMARKS_EPOCH_HANDLE_ID = 'remote-sync-local-bookmarks-epoch';

export type RemoteAutoSyncReason = 'mutation' | 'mount' | 'focus' | 'visible' | 'poll';

export const DEFAULT_REMOTE_PULL_COOLDOWN_MS = 2_000;
export const DEFAULT_REMOTE_POLL_INTERVAL_MS = 30_000;

let lastRemoteAutoPullCheckAt = 0;

export async function markRemoteSyncPending(): Promise<void> {
  await setLocalHandle(REMOTE_SYNC_PENDING_HANDLE_ID, createPendingSyncToken());
}

export async function hasRemoteSyncPending(): Promise<boolean> {
  return isPendingSyncToken(await getLocalHandle<string>(REMOTE_SYNC_PENDING_HANDLE_ID));
}

export async function bumpLocalBoardEpoch(): Promise<string> {
  const token = createPendingSyncToken();
  await setLocalHandle(REMOTE_LOCAL_BOARD_EPOCH_HANDLE_ID, token);
  return token;
}

export async function getLocalBoardEpoch(): Promise<string> {
  const raw = await getLocalHandle<string>(REMOTE_LOCAL_BOARD_EPOCH_HANDLE_ID);
  return typeof raw === 'string' ? raw : '';
}

export async function bumpLocalBookmarksEpoch(): Promise<string> {
  const token = createPendingSyncToken();
  await setLocalHandle(REMOTE_LOCAL_BOOKMARKS_EPOCH_HANDLE_ID, token);
  return token;
}

export async function getLocalBookmarksEpoch(): Promise<string> {
  const raw = await getLocalHandle<string>(REMOTE_LOCAL_BOOKMARKS_EPOCH_HANDLE_ID);
  return typeof raw === 'string' ? raw : '';
}

export async function requestRemoteAutoSync(reason: RemoteAutoSyncReason): Promise<void> {
  const sendMessage = globalThis.chrome?.runtime?.sendMessage;
  if (typeof sendMessage !== 'function') return;
  try {
    await sendMessage({ type: REMOTE_SYNC_MSG_TRIGGER_AUTO, reason });
  } catch {
    // Ignore when background Service Worker is unavailable (e.g. unit tests or reload transition).
  }
}

export interface InitRemoteAutoSyncOptions {
  pullCooldownMs?: number;
  pollIntervalMs?: number;
  enableAutoPull?: boolean;
  trigger?: (reason: RemoteAutoSyncReason) => void | Promise<void>;
}

export function resetRemoteAutoSyncState(): void {
  lastRemoteAutoPullCheckAt = 0;
}

export async function readRemoteAutoSyncEligibility(): Promise<{ enabled: boolean; connected: boolean; autoSync: boolean }> {
  const raw = asRecord(await readJsonLocalHandle<unknown>(REMOTE_SYNC_CONFIG_HANDLE_ID));
  if (!raw) return { enabled: false, connected: false, autoSync: false };
  const active: RemoteProviderKind | null =
    raw.activeProvider === 'webdav' || raw.activeProvider === 'git' ? raw.activeProvider : null;
  if (!active) return { enabled: false, connected: false, autoSync: false };
  const meta = asRecord(raw[active]);
  const scope = asRecord(meta?.scope);
  const enabled = Boolean(meta?.enabled);
  const connected = Boolean(meta?.connected);
  const autoSyncFlag = asBoolean(scope?.autoSync) ?? true;
  return {
    enabled,
    connected,
    autoSync: enabled && connected && autoSyncFlag,
  };
}

export async function syncRemoteSyncAlarmLightweight(): Promise<void> {
  const alarms = globalThis.chrome?.alarms;
  if (!alarms) return;
  const state = await readRemoteAutoSyncEligibility();
  if (state.autoSync) {
    await alarms.create?.(REMOTE_SYNC_ALARM_NAME, { periodInMinutes: REMOTE_SYNC_POLL_MINUTES });
  } else {
    await alarms.clear?.(REMOTE_SYNC_ALARM_NAME);
  }
}

/**
 * Window-side auto-sync coordinator for Git / WebDAV remote sync:
 * 1) Forwards UI-context IndexedDB mutations (board edits, drags, notes, deletes) to the background SW.
 * 2) Triggers lightweight pull/flush checks on mount, window focus, tab visibility, and active foreground poll.
 * Only triggers automatic remote sync once the active provider has completed initial pairing (`connected: true`).
 */
export function initRemoteAutoSync(
  context: 'window',
  options: InitRemoteAutoSyncOptions = {},
): () => void {
  const pullCooldownMs = options.pullCooldownMs ?? DEFAULT_REMOTE_PULL_COOLDOWN_MS;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_REMOTE_POLL_INTERVAL_MS;
  const enableAutoPull = options.enableAutoPull ?? true;
  const dispatchTrigger = options.trigger ?? ((reason: RemoteAutoSyncReason) => requestRemoteAutoSync(reason));
  let disposed = false;

  const unsubscribeMutation = onLibraryMutated(origin => {
    // Strict anti-loop guard: changes pulled from remote cloud never re-trigger a remote push.
    if (origin === 'remote-cloud' || disposed) return;
    void bumpLocalBoardEpoch().catch(() => {});
    void readRemoteAutoSyncEligibility().then(async state => {
      if (disposed || !state.enabled) return;
      await markRemoteSyncPending();
      if (!disposed && state.autoSync) {
        await dispatchTrigger('mutation');
      }
    }).catch(() => {});
  });

  const triggerPullCheck = (reason: Exclude<RemoteAutoSyncReason, 'mutation'>, respectCooldown: boolean) => {
    if (disposed || context !== 'window' || !enableAutoPull) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    const now = Date.now();
    if (respectCooldown && now - lastRemoteAutoPullCheckAt < pullCooldownMs) return;
    lastRemoteAutoPullCheckAt = now;
    void readRemoteAutoSyncEligibility().then(async state => {
      if (!disposed && state.autoSync) {
        await dispatchTrigger(reason);
      }
    }).catch(() => {});
  };

  const onFocus = () => { triggerPullCheck('focus', true); };
  const onVisibilityChange = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
      triggerPullCheck('visible', true);
    }
  };

  const cleanups: Array<() => void> = [unsubscribeMutation];
  if (context === 'window') {
    void hasRemoteSyncPending().then(async pending => {
      if (disposed) return;
      if (pending) {
        const state = await readRemoteAutoSyncEligibility();
        if (!disposed && state.autoSync) {
          await dispatchTrigger('mutation');
        }
        return;
      }
      triggerPullCheck('mount', true);
    }).catch(() => {});

    if (enableAutoPull) {
      const targetWindow = typeof window !== 'undefined' ? window : globalThis;
      targetWindow.addEventListener?.('focus', onFocus);
      cleanups.push(() => targetWindow.removeEventListener?.('focus', onFocus));
      if (typeof document !== 'undefined') {
        document.addEventListener?.('visibilitychange', onVisibilityChange);
        cleanups.push(() => document.removeEventListener?.('visibilitychange', onVisibilityChange));
      }
      if (pollIntervalMs > 0) {
        const pollTimer = setInterval(() => { triggerPullCheck('poll', false); }, pollIntervalMs);
        cleanups.push(() => clearInterval(pollTimer));
      }
    }
  }

  return () => {
    disposed = true;
    for (const fn of cleanups) fn();
  };
}
