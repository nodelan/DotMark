// Lightweight window-side lazy bootstrap for Obsidian auto-sync.
// Keeps obsidian.ts, obsidian-vault-fs.ts, obsidian-markdown.ts, zip.ts, and board-merge.ts
// out of foreground extension shells unless an Obsidian Vault handle is actually connected.

import { hasLocalHandle, onLibraryMutated } from '../db/clock';
import { db } from '../db/database';
import { asRecord, LIBRARY_CHANGED_MESSAGE, OBSIDIAN_SYNC_MESSAGE } from './shared';

const OBSIDIAN_HANDLE_ID = 'obsidian-vault';

export function initObsidianAutoSyncLazy(context: 'window'): () => void {
  let disposed = false;
  let loaded = false;
  let loading: Promise<void> | undefined;
  let pendingTrigger = false;
  let retryCheck = false;
  let disposeObsidian: (() => void) | undefined;
  let pendingVaultTimer: ReturnType<typeof setTimeout> | undefined;
  let bootstrapCleanups: Array<() => void> = [];

  const teardownBootstrap = () => {
    if (pendingVaultTimer !== undefined) {
      globalThis.clearTimeout(pendingVaultTimer);
      pendingVaultTimer = undefined;
    }
    for (const fn of bootstrapCleanups.splice(0)) fn();
  };

  const attachIfConnected = (triggerAfterAttach: boolean) => {
    if (disposed || loaded) return;
    if (triggerAfterAttach) pendingTrigger = true;
    if (loading) {
      retryCheck = true;
      return;
    }
    loading = (async () => {
      const connected = await hasLocalHandle(OBSIDIAN_HANDLE_ID).catch(() => false);
      if (disposed || loaded) return;
      if (!connected) {
        if (!retryCheck) pendingTrigger = false;
        return;
      }
      const mod = await import('./obsidian');
      if (disposed || loaded) return;
      loaded = true;
      teardownBootstrap();
      disposeObsidian = mod.initObsidianAutoSync(context);
      if (pendingTrigger) {
        pendingTrigger = false;
        mod.scheduleObsidianAutoSync({ delayMs: 120, onlyIfPending: false });
      }
    })().catch(() => {}).finally(() => {
      loading = undefined;
      if (!disposed && !loaded && retryCheck) {
        retryCheck = false;
        attachIfConnected(pendingTrigger);
      }
    });
  };

  const unsubscribeMutation = onLibraryMutated(origin => {
    if (origin === 'remote-obsidian') return;
    attachIfConnected(true);
  });

  const onMessage = (message: unknown, sender: chrome.runtime.MessageSender) => {
    if (sender.id !== globalThis.chrome?.runtime?.id) return;
    const type = asRecord(message)?.type;
    if (type === OBSIDIAN_SYNC_MESSAGE) {
      attachIfConnected(true);
    } else if (type === LIBRARY_CHANGED_MESSAGE) {
      attachIfConnected(false);
    }
  };

  const onFocus = () => { attachIfConnected(false); };
  const onVisibilityChange = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
      attachIfConnected(false);
    }
  };

  const scheduleVaultCheck = () => {
    if (pendingVaultTimer !== undefined) return;
    pendingVaultTimer = globalThis.setTimeout(() => {
      pendingVaultTimer = undefined;
      attachIfConnected(false);
    }, 0);
  };
  const onHandleCreating = (primKey: unknown) => {
    if (primKey === OBSIDIAN_HANDLE_ID) scheduleVaultCheck();
  };
  const onHandleUpdating = (_mods: unknown, primKey: unknown) => {
    if (primKey === OBSIDIAN_HANDLE_ID) scheduleVaultCheck();
  };

  bootstrapCleanups = [unsubscribeMutation];
  if (globalThis.chrome?.runtime?.onMessage) {
    globalThis.chrome.runtime.onMessage.addListener(onMessage);
    bootstrapCleanups.push(() => globalThis.chrome?.runtime?.onMessage?.removeListener(onMessage));
  }
  const targetWindow = typeof window !== 'undefined' ? window : globalThis;
  if (typeof targetWindow.addEventListener === 'function') {
    targetWindow.addEventListener('focus', onFocus);
    bootstrapCleanups.push(() => targetWindow.removeEventListener?.('focus', onFocus));
  }
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', onVisibilityChange);
    bootstrapCleanups.push(() => document.removeEventListener?.('visibilitychange', onVisibilityChange));
  }
  db.localHandles.hook('creating', onHandleCreating);
  db.localHandles.hook('updating', onHandleUpdating);
  bootstrapCleanups.push(() => {
    db.localHandles.hook('creating').unsubscribe(onHandleCreating);
    db.localHandles.hook('updating').unsubscribe(onHandleUpdating);
  });

  attachIfConnected(false);

  return () => {
    disposed = true;
    teardownBootstrap();
    disposeObsidian?.();
    disposeObsidian = undefined;
  };
}
