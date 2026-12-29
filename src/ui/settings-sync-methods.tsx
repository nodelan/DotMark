import { useCallback, useEffect, useRef, useState } from 'react';
import { logDiagnostic } from '../core/db/library';
import type { Language, Settings } from '../core/db/types';
import { getPrivacyLockStatus, isPrivateContentLocked } from '../core/privacy-lock';
import type { ParsedAiSyncConfig } from '../core/sync/ai-setup-prompt';
import { BOOKMARK_PERMISSION, getLocalBookmarksBackupInfo } from '../core/sync/bookmarks';
import {
  buildObsidianOpenUri, buildPreObsidianSyncBackup, chooseObsidianVault, disconnectObsidianVault, exportObsidianZip,
  exportToObsidianDirectory, getObsidianVaultState, inspectObsidianInitialSync, OBSIDIAN_INDEX_FILE,
  reauthorizeObsidianVault, runInitialObsidianSync, saveObsidianSubdir, scheduleObsidianAutoSync,
  supportsDirectoryPicker, type ObsidianVaultState,
} from '../core/sync/obsidian';
import {
  DEFAULT_REMOTE_SYNC_SCOPE,
  getRemoteSyncConfig,
  requestRemotePreSyncBackup,
  requestRemoteSyncRun,
  type RemoteSyncConfigExportDraft,
} from '../core/sync/remote-sync';
import type {
  RemoteInitialSyncContext,
  RemoteInitialSyncMode,
  RemoteProviderKind,
  RemoteSyncConfigState,
} from '../core/sync/remote-types';
import type { SyncProfilePayload } from '../core/sync/sync-profile-file';
import { exportBookmarkHtml, exportDotMarkJson, importBookmarkHtml, importDotMarkJson } from '../core/sync/transfer';
import type { ObsidianInitialSyncContext, ObsidianInitialSyncMode } from '../core/sync/types';
import { settingsMessages } from './board-messages';
import { listenEvents, useBusyFeedbackTask } from './library-hooks';
import { PrivacyUnlockModal, usePrivacyLockStatus } from './privacy-lock-modal';
import { SettingsBackupCard } from './settings-backup-card';
import { SettingsBoardCleanup } from './settings-cleanup';
import {
  SettingsFeedbackLine, SettingsInsetCard, SettingsModalShell, SettingsRow, SyncChoiceModal,
  type SyncChoiceBackupStep, type SyncChoiceNotice, type SyncChoiceOption,
} from './settings-confirm-modal';
import {
  SettingsRemoteConfigExportModal,
  type PendingRemoteConfigExport,
} from './settings-remote-config-export-modal';
import {
  formatRemoteSyncError,
  formatRemoteSyncResult,
  SettingsRemoteSyncTab,
  type ImportedSyncProfileSignal,
} from './settings-remote-sync';
import {
  SettingsSyncProfileExportModal,
  SettingsSyncProfileUnlockModal,
  type PendingSyncProfileExport,
  type PendingSyncProfileUnlock,
} from './settings-sync-profile-modal';
import { settingsSyncPromptMessages } from './settings-sync-prompt-messages';
import {
  dateStamp, dateTimeStamp, downloadBlob, downloadTextFile, previewBookmarkHtmlFile, previewDotMarkJsonFile,
  type SettingsFeedback,
} from './settings-transfer-helpers';

type SyncTab = 'git' | 'webdav' | 'obsidian';
type ObsidianSyncResult = Awaited<ReturnType<typeof exportToObsidianDirectory>>;
type PendingInitialObsidianSync = {
  context: ObsidianInitialSyncContext;
  mode: ObsidianInitialSyncMode;
  backupFilename: string;
  backupDownloadedForMode?: 'vault' | 'local';
};
type PendingInitialRemoteSync = {
  provider: RemoteProviderKind;
  context: RemoteInitialSyncContext;
  mode: RemoteInitialSyncMode;
  boardBackupFilename: string;
  bookmarksBackupFilename: string;
  backupDownloadedForMode?: 'remote' | 'local';
  downloadedBackupLabel?: string;
};

function createEmptyRemoteConfig(): RemoteSyncConfigState {
  return {
    activeProvider: null,
    webdav: {
      enabled: false,
      connected: false,
      endpoint: '',
      username: '',
      remoteDir: 'DotMark',
      hasPassword: false,
      hasE2eePassphrase: false,
      scope: { ...DEFAULT_REMOTE_SYNC_SCOPE },
    },
    git: {
      enabled: false,
      connected: false,
      provider: 'github',
      apiBaseUrl: 'https://api.github.com',
      owner: '',
      repo: '',
      branch: 'main',
      pathPrefix: 'dotmark',
      hasToken: false,
      hasE2eePassphrase: false,
      scope: { ...DEFAULT_REMOTE_SYNC_SCOPE },
    },
  };
}

export function SettingsProjectBoards({ locale, settings }: { locale: Language; settings?: Settings }) {
  const t = settingsMessages[locale];
  const configureTriggerRef = useRef<HTMLButtonElement>(null);
  const initialSyncTriggerRef = useRef<HTMLButtonElement>(null);
  const exportConfigTriggerRef = useRef<HTMLButtonElement>(null);
  const exportProfileTriggerRef = useRef<HTMLButtonElement>(null);
  const unlockProfileTriggerRef = useRef<HTMLElement | null>(null);
  const importedProfileSeqRef = useRef(0);
  const copiedConfigSeqRef = useRef(0);
  const chooseVaultRef = useRef<HTMLButtonElement>(null);
  const { busy: obsidianBusy, mountedRef, feedback: obsidianFeedback, setFeedback: setObsidianFeedback, run: runTask } = useBusyFeedbackTask();
  const { status: privacyStatus, locked: privacyLocked, loaded: privacyLoaded } = usePrivacyLockStatus();
  const privacyStatusRef = useRef(privacyStatus);
  privacyStatusRef.current = privacyStatus;
  const privacyLockedRef = useRef(privacyLocked);
  privacyLockedRef.current = privacyLocked;
  const privacyLoadedRef = useRef(privacyLoaded);
  privacyLoadedRef.current = privacyLoaded;
  const [privacyUnlockOpen, setPrivacyUnlockOpen] = useState(false);
  const privacyUnlockResolversRef = useRef<Array<(unlocked: boolean) => void>>([]);
  const bookmarksPermittedRef = useRef(false);
  const remoteBusyRef = useRef(false);
  const [modalOpen, setModalOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<SyncTab>('git');
  const [vaultState, setVaultState] = useState<ObsidianVaultState>(() => ({ supported: supportsDirectoryPicker(), connected: false, subdir: 'DotMark' }));
  const [subdirInput, setSubdirInput] = useState('DotMark');
  const [pendingInitialObsidian, setPendingInitialObsidian] = useState<PendingInitialObsidianSync>();
  const [initialObsidianError, setInitialObsidianError] = useState<string>();
  const [remoteConfig, setRemoteConfig] = useState<RemoteSyncConfigState>(createEmptyRemoteConfig);
  const [remoteBusy, setRemoteBusy] = useState(false);
  const [remoteFeedback, setRemoteFeedback] = useState<{ provider: RemoteProviderKind; feedback: SettingsFeedback }>();
  const [pendingInitialRemote, setPendingInitialRemote] = useState<PendingInitialRemoteSync>();
  const [initialRemoteError, setInitialRemoteError] = useState<string>();
  const [pendingExportConfig, setPendingExportConfig] = useState<PendingRemoteConfigExport>();
  const [pendingExportProfile, setPendingExportProfile] = useState<PendingSyncProfileExport>();
  const [pendingUnlockProfile, setPendingUnlockProfile] = useState<PendingSyncProfileUnlock>();
  const [importedProfileEvent, setImportedProfileEvent] = useState<ImportedSyncProfileSignal>();
  const [copiedConfigEvent, setCopiedConfigEvent] = useState<{ id: number; provider: RemoteProviderKind }>();
  const [boardBackupBusy, setBoardBackupBusy] = useState(false);
  const [bookmarkBackupBusy, setBookmarkBackupBusy] = useState(false);
  const [bookmarkBackupCount, setBookmarkBackupCount] = useState(0);
  const [cleanupBusy, setCleanupBusy] = useState(false);
  const backupBusy = boardBackupBusy || bookmarkBackupBusy;

  useEffect(() => () => {
    for (const resolve of privacyUnlockResolversRef.current.splice(0)) resolve(false);
  }, []);

  const isPrivacyLockedNow = useCallback(() => {
    const status = privacyStatusRef.current;
    return privacyLockedRef.current
      || isPrivateContentLocked(status)
      || (status.enabled && status.unlockExpiresAt !== null && Date.now() >= status.unlockExpiresAt);
  }, []);

  const ensurePrivacyUnlocked = useCallback(async (strict = false): Promise<boolean> => {
    if (privacyLoadedRef.current && !strict && !isPrivacyLockedNow() && !privacyStatusRef.current.enabled) {
      return true;
    }
    const liveStatus = await getPrivacyLockStatus().catch(() => null);
    if (liveStatus) {
      privacyStatusRef.current = liveStatus;
      privacyLockedRef.current = isPrivateContentLocked(liveStatus);
      privacyLoadedRef.current = true;
      if (!isPrivateContentLocked(liveStatus)) return true;
    }
    if (!mountedRef.current) return false;
    return new Promise<boolean>(resolve => {
      privacyUnlockResolversRef.current.push(resolve);
      setPrivacyUnlockOpen(true);
    });
  }, [isPrivacyLockedNow, mountedRef]);

  const finishPrivacyUnlock = (unlocked: boolean) => {
    if (unlocked) {
      privacyLockedRef.current = false;
      privacyStatusRef.current = { ...privacyStatusRef.current, unlocked: true, unlockExpiresAt: null };
    }
    setPrivacyUnlockOpen(false);
    for (const resolve of privacyUnlockResolversRef.current.splice(0)) resolve(unlocked);
  };

  const jsonTransferError = (error: unknown) => {
    const code = error instanceof Error ? error.message : '';
    return code === 'UNSUPPORTED_VERSION' ? t.transferUnsupportedVersion
      : code === 'INVALID_JSON' || code === 'INVALID_FORMAT' ? t.transferInvalidJson : t.transferFailed;
  };
  const htmlTransferError = (error: unknown) => {
    const code = error instanceof Error ? error.message : '';
    return code === 'BOOKMARK_PERMISSION_DENIED' ? t.bookmarkPermissionDenied : code === 'INVALID_HTML' ? t.transferInvalidHtml : t.transferFailed;
  };

  useEffect(() => {
    let alive = true;
    const syncBookmarkPerm = () => {
      void globalThis.chrome?.permissions?.contains?.(BOOKMARK_PERMISSION).then(granted => {
        if (alive) bookmarksPermittedRef.current = Boolean(granted);
      }).catch(() => {});
    };
    const stop = listenEvents(
      [globalThis.chrome?.permissions?.onAdded, globalThis.chrome?.permissions?.onRemoved],
      syncBookmarkPerm,
    );
    syncBookmarkPerm();
    return () => { alive = false; stop(); };
  }, []);

  async function ensureBookmarkPermission(): Promise<boolean> {
    if (bookmarksPermittedRef.current) return true;
    try {
      const request = globalThis.chrome?.permissions?.request;
      if (typeof request === 'function') {
        // Call request() synchronously in the user click turn so Chrome preserves the user gesture.
        const granted = await request(BOOKMARK_PERMISSION);
        bookmarksPermittedRef.current = Boolean(granted);
        if (!granted) void logDiagnostic('bookmark-sync', 'permission-denied');
        return Boolean(granted);
      }
      const granted = await globalThis.chrome?.permissions?.contains?.(BOOKMARK_PERMISSION) ?? false;
      bookmarksPermittedRef.current = Boolean(granted);
      if (!granted) void logDiagnostic('bookmark-sync', 'permission-denied');
      return Boolean(granted);
    } catch {
      void logDiagnostic('bookmark-sync', 'permission-denied');
      return false;
    }
  }

  useEffect(() => {
    let alive = true;
    void getObsidianVaultState().then(state => { if (alive) { setVaultState(state); setSubdirInput(state.subdir); } }, () => {});
    void getRemoteSyncConfig().then(next => { if (alive) setRemoteConfig(next); }, () => {});
    void getLocalBookmarksBackupInfo().then(info => { if (alive) setBookmarkBackupCount(info.count); }, () => {});
    return () => { alive = false; };
  }, [modalOpen]);

  function applyObsidianSyncResult(result: ObsidianSyncResult, refreshed: ObsidianVaultState, subdir: string, overrideDoneText?: string) {
    setVaultState(refreshed);
    if (result.status === 'permission-needed') {
      setObsidianFeedback({ kind: 'error', text: t.obsidianNeedsReauth(refreshed.vaultName ?? '') });
    } else if (result.status === 'busy') {
      setObsidianFeedback({ kind: 'ok', text: t.obsidianSyncBusy });
      scheduleObsidianAutoSync({ delayMs: 500, subdir });
    } else if (overrideDoneText) {
      setObsidianFeedback({ kind: 'ok', text: overrideDoneText });
    } else if (result.status === 'exported') {
      const pulled = result.pulledItems ?? 0;
      const conflicts = result.noteConflicts ?? 0;
      setObsidianFeedback({
        kind: 'ok',
        text: pulled > 0 || conflicts > 0
          ? t.obsidianBidirectionalSummary(pulled, result.created, result.updated, result.moved, result.unchanged, conflicts)
          : t.obsidianExportSummary(result.created, result.updated, result.moved, result.unchanged),
      });
    }
  }

  const runObsidianTask = (work: () => Promise<void>, ignoreAbort = false) => runTask(
    work, t.obsidianExportFailed, ignoreAbort ? error => error instanceof DOMException && error.name === 'AbortError' : undefined,
  );

  async function runOrPromptObsidianSync(subdir: string) {
    const context = await inspectObsidianInitialSync(undefined, subdir);
    if (!mountedRef.current) return;
    if (context.needsChoice) {
      setInitialObsidianError(undefined);
      setPendingInitialObsidian({ context, mode: 'merge', backupFilename: `dotmark-pre-obsidian-sync-${dateTimeStamp()}.dotmark.json` });
      return;
    }
    const result = await exportToObsidianDirectory(undefined, subdir, { source: 'manual' });
    if (!mountedRef.current) return;
    const refreshed = await getObsidianVaultState();
    if (mountedRef.current) applyObsidianSyncResult(result, refreshed, subdir);
  }

  function handleBackupInitialObsidianSync() {
    if (!pendingInitialObsidian) return;
    const { context, mode, backupFilename } = pendingInitialObsidian;
    if (mode !== 'vault' && mode !== 'local') return;
    setInitialObsidianError(undefined);
    void runObsidianTask(async () => {
      if (!await ensurePrivacyUnlocked() || !mountedRef.current) return;
      try {
        const backup = await buildPreObsidianSyncBackup(mode, context);
        if (!mountedRef.current) return;
        downloadTextFile(backup.json, 'application/json', backupFilename);
        setPendingInitialObsidian(curr => (curr && curr.mode === mode ? { ...curr, backupDownloadedForMode: mode } : curr));
      } catch (error) {
        if (mountedRef.current) setInitialObsidianError(t.obsidianExportFailed);
        throw error;
      }
    });
  }

  function handleConfirmInitialObsidianSync() {
    if (!pendingInitialObsidian) return;
    const { context, mode, backupFilename, backupDownloadedForMode } = pendingInitialObsidian;
    if ((mode === 'vault' || mode === 'local') && backupDownloadedForMode !== mode) return;
    setInitialObsidianError(undefined);
    void runObsidianTask(async () => {
      if (!await ensurePrivacyUnlocked() || !mountedRef.current) return;
      try {
        const result = await runInitialObsidianSync(mode, undefined, context.subdir);
        if (!mountedRef.current) return;
        const refreshed = await getObsidianVaultState();
        if (!mountedRef.current) return;
        setPendingInitialObsidian(undefined);
        applyObsidianSyncResult(result, refreshed, context.subdir, mode === 'merge' ? undefined : t.obsidianInitialDoneBackup(mode, backupFilename));
      } catch (error) {
        if (mountedRef.current) setInitialObsidianError(t.obsidianExportFailed);
        throw error;
      }
    });
  }

  function handleRequestRemoteInitialChoice(provider: RemoteProviderKind, context: RemoteInitialSyncContext) {
    const stamp = dateTimeStamp();
    setInitialRemoteError(undefined);
    setPendingInitialRemote({
      provider,
      context,
      mode: 'merge',
      boardBackupFilename: `dotmark-pre-${provider}-sync-${stamp}.dotmark.json`,
      bookmarksBackupFilename: `dotmark-pre-${provider}-bookmarks-${stamp}.html`,
    });
  }

  function handleRequestExportConfig(
    provider: RemoteProviderKind,
    targetLabel: string,
    draft: RemoteSyncConfigExportDraft,
    trigger: HTMLButtonElement,
  ) {
    exportConfigTriggerRef.current = trigger;
    setPendingExportConfig({ provider, targetLabel, draft });
  }

  function handleExportConfigCopied(provider: RemoteProviderKind) {
    copiedConfigSeqRef.current += 1;
    setCopiedConfigEvent({ id: copiedConfigSeqRef.current, provider });
  }

  function handleRequestExportProfile(
    provider: RemoteProviderKind,
    targetLabel: string,
    draft: RemoteSyncConfigExportDraft,
    trigger: HTMLButtonElement,
  ) {
    exportProfileTriggerRef.current = trigger;
    void (async () => {
      if (!await ensurePrivacyUnlocked() || !mountedRef.current) return;
      setPendingExportProfile({ provider, targetLabel, draft });
    })();
  }

  function handleProfileExported(provider: RemoteProviderKind, filename: string, encrypted: boolean) {
    const pm = settingsSyncPromptMessages[locale];
    setRemoteFeedback({
      provider,
      feedback: { kind: 'ok', text: pm.profileExportSuccess(filename, encrypted) },
    });
  }

  function handleRequestUnlockProfile(
    rawText: string,
    provider: RemoteProviderKind,
    label: string,
    trigger: HTMLElement | null,
  ) {
    unlockProfileTriggerRef.current = trigger;
    setPendingUnlockProfile({ rawText, provider, label });
  }

  function handleProfileUnlocked(payload: SyncProfilePayload, label: string) {
    setPendingUnlockProfile(undefined);
    setRemoteFeedback(undefined);
    setActiveTab(payload.provider);
    importedProfileSeqRef.current += 1;
    setImportedProfileEvent({
      id: importedProfileSeqRef.current,
      provider: payload.provider,
      payload,
      label,
    });
  }

  function handleImportCrossProviderProfile(
    targetProvider: RemoteProviderKind,
    data: { payload?: SyncProfilePayload; parsed?: ParsedAiSyncConfig; label?: string },
  ) {
    setRemoteFeedback(undefined);
    setActiveTab(targetProvider);
    importedProfileSeqRef.current += 1;
    setImportedProfileEvent({
      id: importedProfileSeqRef.current,
      provider: targetProvider,
      ...data,
    });
  }

  function handleBackupInitialRemoteSync() {
    if (!pendingInitialRemote || remoteBusy || remoteBusyRef.current) return;
    const { provider, mode, boardBackupFilename, bookmarksBackupFilename } = pendingInitialRemote;
    if (mode !== 'remote' && mode !== 'local') return;
    remoteBusyRef.current = true;
    setRemoteBusy(true);
    setRemoteFeedback(undefined);
    setInitialRemoteError(undefined);
    void (async () => {
      try {
        if (!await ensurePrivacyUnlocked() || !mountedRef.current) return;
        const downloadedNames: string[] = [];
        const backup = await requestRemotePreSyncBackup(provider, mode);
        if (!mountedRef.current) return;
        if (backup.boardJson) {
          downloadTextFile(backup.boardJson, 'application/json', boardBackupFilename);
          downloadedNames.push(boardBackupFilename);
        }
        if (backup.bookmarksHtml) {
          downloadTextFile(backup.bookmarksHtml, 'text/html;charset=utf-8', bookmarksBackupFilename);
          downloadedNames.push(bookmarksBackupFilename);
        }
        const label = downloadedNames.join(', ') || boardBackupFilename;
        setPendingInitialRemote(curr => (curr && curr.mode === mode
          ? { ...curr, backupDownloadedForMode: mode, downloadedBackupLabel: label }
          : curr));
      } catch (error) {
        if (mountedRef.current) {
          const code = error instanceof Error ? error.message : undefined;
          const text = formatRemoteSyncError(code, undefined, t, 'sync');
          setInitialRemoteError(text);
          setRemoteFeedback({ provider, feedback: { kind: 'error', text } });
        }
      } finally {
        remoteBusyRef.current = false;
        if (mountedRef.current) setRemoteBusy(false);
      }
    })();
  }

  function handleConfirmInitialRemoteSync() {
    if (!pendingInitialRemote || remoteBusy || remoteBusyRef.current) return;
    const { provider, mode, boardBackupFilename, backupDownloadedForMode, downloadedBackupLabel } = pendingInitialRemote;
    if ((mode === 'remote' || mode === 'local') && backupDownloadedForMode !== mode) return;
    const providerLabel = provider === 'git' ? t.gitTab : t.webdavTab;
    remoteBusyRef.current = true;
    setRemoteBusy(true);
    setRemoteFeedback(undefined);
    setInitialRemoteError(undefined);
    void (async () => {
      try {
        if (!await ensurePrivacyUnlocked() || !mountedRef.current) return;
        const result = await requestRemoteSyncRun(provider, { mode, source: 'manual' });
        if (!mountedRef.current) return;
        const refreshed = await getRemoteSyncConfig().catch(() => remoteConfig);
        if (!mountedRef.current) return;
        setRemoteConfig(refreshed);
        if (result.status === 'error') {
          const formatted = formatRemoteSyncResult(result, t);
          setInitialRemoteError(formatted.text);
          setRemoteFeedback({ provider, feedback: formatted });
          return;
        }
        setPendingInitialRemote(undefined);
        if (result.status === 'synced' && (mode === 'remote' || mode === 'local')) {
          setRemoteFeedback({
            provider,
            feedback: {
              kind: 'ok',
              text: t.remoteInitialDoneBackup(mode, providerLabel, downloadedBackupLabel || boardBackupFilename),
            },
          });
        } else {
          setRemoteFeedback({ provider, feedback: formatRemoteSyncResult(result, t) });
        }
      } catch (error) {
        if (mountedRef.current) {
          const code = error instanceof Error ? error.message : undefined;
          const text = formatRemoteSyncError(code, undefined, t, 'sync');
          setInitialRemoteError(text);
          setRemoteFeedback({ provider, feedback: { kind: 'error', text } });
        }
      } finally {
        remoteBusyRef.current = false;
        if (mountedRef.current) setRemoteBusy(false);
      }
    })();
  }

  const handleChooseVault = (trigger: HTMLButtonElement) => {
    initialSyncTriggerRef.current = trigger;
    void runObsidianTask(async () => {
      if ((isPrivacyLockedNow() || privacyStatusRef.current.enabled) && (!await ensurePrivacyUnlocked() || !mountedRef.current)) return;
      const next = await chooseObsidianVault();
      if (!mountedRef.current) return;
      setVaultState(next);
      setSubdirInput(next.subdir);
      if (next.connected && next.permission === 'granted') await runOrPromptObsidianSync(next.subdir);
    }, true);
  };

  const handleReauthorize = () => void runObsidianTask(async () => {
    if (!await ensurePrivacyUnlocked() || !mountedRef.current) return;
    const next = await reauthorizeObsidianVault();
    if (!mountedRef.current) return;
    setVaultState(next);
    if (next.connected && next.permission === 'granted') {
      initialSyncTriggerRef.current = chooseVaultRef.current;
      await runOrPromptObsidianSync(next.subdir);
    }
  });

  const handleDisconnect = () => void runObsidianTask(async () => {
    await disconnectObsidianVault();
    if (!mountedRef.current) return;
    const next = await getObsidianVaultState();
    if (!mountedRef.current) return;
    setVaultState(next);
    setPendingInitialObsidian(undefined);
    setInitialObsidianError(undefined);
  });

  async function commitSubdir(): Promise<string> {
    const previous = vaultState.subdir;
    const saved = await saveObsidianSubdir(subdirInput);
    if (!mountedRef.current) return saved;
    setSubdirInput(saved);
    setVaultState(prev => ({ ...prev, subdir: saved }));
    if (saved !== previous && vaultState.connected && vaultState.permission === 'granted') scheduleObsidianAutoSync({ delayMs: 150, subdir: saved });
    return saved;
  }

  const handleExportVault = (trigger: HTMLButtonElement) => {
    initialSyncTriggerRef.current = trigger;
    void runObsidianTask(async () => {
      if (!await ensurePrivacyUnlocked() || !mountedRef.current) return;
      const subdir = await commitSubdir();
      if (mountedRef.current) await runOrPromptObsidianSync(subdir);
    });
  };

  const handleExportZip = () => void runObsidianTask(async () => {
    if (!await ensurePrivacyUnlocked(true) || !mountedRef.current) return;
    const subdir = await commitSubdir();
    if (!mountedRef.current) return;
    const { blob, fileCount } = await exportObsidianZip(subdir);
    if (!mountedRef.current) return;
    downloadBlob(blob, `dotmark-obsidian-${dateStamp()}.zip`);
    setObsidianFeedback({ kind: 'ok', text: t.obsidianZipSummary(fileCount) });
  });

  const initialObsidianOptions: readonly SyncChoiceOption<ObsidianInitialSyncMode>[] = pendingInitialObsidian ? (() => {
    const { vaultCounts: vc, localCounts: lc } = pendingInitialObsidian.context;
    return [
      { value: 'merge', title: t.obsidianInitialMergeTitle, description: t.obsidianInitialMergeDesc },
      { value: 'vault', title: t.obsidianInitialVaultTitle, badge: t.obsidianInitialCounts(vc.projects, vc.items, vc.notes), description: t.obsidianInitialVaultDesc(lc.items, lc.projects) },
      { value: 'local', title: t.obsidianInitialLocalTitle, badge: t.obsidianInitialCounts(lc.projects, lc.items, lc.notes), description: t.obsidianInitialLocalDesc(vc.items, vc.projects) },
    ];
  })() : [];

  const initialObsidianNotice: SyncChoiceNotice | undefined = pendingInitialObsidian && (
    pendingInitialObsidian.mode === 'merge' ? { kind: 'info', text: t.obsidianInitialMergeNote } : {
      kind: 'warning', lead: t.obsidianInitialOverwriteWarning(pendingInitialObsidian.mode),
      body: t.obsidianInitialBackupNotice(pendingInitialObsidian.backupFilename, pendingInitialObsidian.mode),
      hint: t.confirmBrowserDownloadHint,
    }
  );

  const pendingRemoteProviderLabel = pendingInitialRemote?.provider === 'git' ? t.gitTab : t.webdavTab;
  const initialRemoteOptions: readonly SyncChoiceOption<RemoteInitialSyncMode>[] = pendingInitialRemote ? (() => {
    const { localBoardCounts: lc, remoteBoardCounts: rc, localBookmarkCount: lb, remoteBookmarkCount: rb } = pendingInitialRemote.context;
    return [
      { value: 'merge', title: t.remoteInitialMergeTitle, description: t.remoteInitialMergeDesc },
      {
        value: 'remote',
        title: t.remoteInitialRemoteTitle(pendingRemoteProviderLabel),
        badge: t.remoteInitialCounts(rc.projects, rc.items, rc.notes, rb),
        description: t.remoteInitialRemoteDesc(lc.projects, lc.items, lb),
      },
      {
        value: 'local',
        title: t.remoteInitialLocalTitle,
        badge: t.remoteInitialCounts(lc.projects, lc.items, lc.notes, lb),
        description: t.remoteInitialLocalDesc(rc.projects, rc.items, rb),
      },
    ];
  })() : [];

  const pendingRemoteScope = pendingInitialRemote ? remoteConfig[pendingInitialRemote.provider].scope : undefined;
  const pendingRemoteBackupLabel = pendingInitialRemote
    ? [
      ...(pendingRemoteScope?.syncBoard !== false ? [pendingInitialRemote.boardBackupFilename] : []),
      ...(pendingRemoteScope?.syncBookmarks ? [pendingInitialRemote.bookmarksBackupFilename] : []),
    ].join(', ') || pendingInitialRemote.boardBackupFilename
    : '';

  const initialRemoteNotice: SyncChoiceNotice | undefined = pendingInitialRemote && (
    pendingInitialRemote.mode === 'merge' ? { kind: 'info', text: t.remoteInitialMergeNote } : {
      kind: 'warning',
      lead: t.remoteInitialOverwriteWarning(pendingInitialRemote.mode, pendingRemoteProviderLabel),
      body: t.remoteInitialBackupNotice(pendingRemoteBackupLabel, pendingInitialRemote.mode),
      hint: t.confirmBrowserDownloadHint,
    }
  );

  const vaultStatusText = !vaultState.connected ? t.obsidianNotConnected
    : vaultState.permission === 'granted' ? t.obsidianConnected(vaultState.vaultName ?? '') : t.obsidianNeedsReauth(vaultState.vaultName ?? '');
  const obsidianReady = Boolean(vaultState.connected && vaultState.permission === 'granted');
  const obsidianNeedsReauth = Boolean(vaultState.connected && vaultState.permission !== 'granted');
  const gitReady = Boolean(remoteConfig.git.connected && remoteConfig.git.enabled);
  const webdavReady = Boolean(remoteConfig.webdav.connected && remoteConfig.webdav.enabled);
  const anySyncConnected = obsidianReady || gitReady || webdavReady;

  const boardSyncBadge = anySyncConnected ? t.boardSyncConnected
    : obsidianNeedsReauth ? t.boardSyncNeedsReauth : t.boardSyncNotConnected;

  const connectedTargets: string[] = [];
  if (obsidianReady) connectedTargets.push(vaultState.vaultName || t.obsidianTab);
  if (gitReady) {
    const repoLabel = remoteConfig.git.owner && remoteConfig.git.repo
      ? `${remoteConfig.git.owner}/${remoteConfig.git.repo}`
      : '';
    connectedTargets.push(repoLabel ? `${t.gitTab} (${repoLabel})` : t.gitTab);
  }
  if (webdavReady) {
    const dirLabel = remoteConfig.webdav.remoteDir || '';
    connectedTargets.push(dirLabel ? `${t.webdavTab} (${dirLabel})` : t.webdavTab);
  }

  const cardDescription = (gitReady || webdavReady)
    ? t.remoteSyncConnectedSummary(connectedTargets)
    : vaultState.connected ? vaultStatusText : t.boardSyncDescription;

  const lastSyncEntries: Array<{ at: number; target: string }> = [];
  if (vaultState.lastSync) {
    lastSyncEntries.push({ at: vaultState.lastSync.at, target: `${vaultState.lastSync.vaultName} / ${vaultState.lastSync.subdir}` });
  }
  if (remoteConfig.git.lastSyncedAt) {
    const gitTarget = remoteConfig.git.owner && remoteConfig.git.repo
      ? `${t.gitTab} · ${remoteConfig.git.owner}/${remoteConfig.git.repo}`
      : t.gitTab;
    lastSyncEntries.push({ at: remoteConfig.git.lastSyncedAt, target: gitTarget });
  }
  if (remoteConfig.webdav.lastSyncedAt) {
    const davTarget = remoteConfig.webdav.remoteDir
      ? `${t.webdavTab} · ${remoteConfig.webdav.remoteDir}`
      : t.webdavTab;
    lastSyncEntries.push({ at: remoteConfig.webdav.lastSyncedAt, target: davTarget });
  }
  lastSyncEntries.sort((a, b) => b.at - a.at);
  const latestSync = lastSyncEntries[0];

  const initialObsidianBackupStep: SyncChoiceBackupStep | undefined = pendingInitialObsidian && pendingInitialObsidian.mode !== 'merge'
    ? {
      completed: pendingInitialObsidian.backupDownloadedForMode === pendingInitialObsidian.mode,
      actionLabel: t.syncStepBackupAction,
      retryLabel: t.syncStepBackupRetry,
      completedHint: t.syncStepBackupDone(pendingInitialObsidian.backupFilename),
      onBackup: handleBackupInitialObsidianSync,
    }
    : undefined;

  const initialRemoteBackupStep: SyncChoiceBackupStep | undefined = pendingInitialRemote && pendingInitialRemote.mode !== 'merge'
    ? {
      completed: pendingInitialRemote.backupDownloadedForMode === pendingInitialRemote.mode,
      actionLabel: t.syncStepBackupAction,
      retryLabel: t.syncStepBackupRetry,
      completedHint: t.syncStepBackupDone(pendingInitialRemote.downloadedBackupLabel || pendingRemoteBackupLabel),
      onBackup: handleBackupInitialRemoteSync,
    }
    : undefined;

  const obsidianQuickUri = buildObsidianOpenUri({ vault: vaultState.vaultName, file: `${vaultState.subdir}/${OBSIDIAN_INDEX_FILE}` });
  const modalBusy = obsidianBusy || remoteBusy;

  return (
    <section className="settings-card liquid-glass-card" aria-labelledby="settings-boards">
      <div className="settings-section-heading">
        <div className="settings-row-copy"><h2 id="settings-boards">{t.projectBoardsSection}</h2><p>{t.projectBoardsSectionDescription}</p></div>
      </div>

      <SettingsInsetCard
        testId="board-sync-card" icon="folder" title={t.boardSync}
        badge={boardSyncBadge} badgeActive={anySyncConnected}
      >
        <SettingsRow description={cardDescription}>
          <button ref={configureTriggerRef} className="settings-button" type="button" disabled={backupBusy} onClick={() => setModalOpen(true)}>{t.configure}</button>
        </SettingsRow>
        {latestSync && (
          <p className="settings-meta-line">{t.boardSyncLastSynced(new Date(latestSync.at).toLocaleString(locale), latestSync.target)}</p>
        )}
      </SettingsInsetCard>

      <SettingsInsetCard testId="local-backup-card" icon="description" title={t.localBackupTitle}>
        <div className="settings-rows settings-backup-rows">
          <SettingsBackupCard
            locale={locale} testId="backup-boards" embedded title={t.boardBackupTitle}
            description={t.boardBackupDescription} accept=".json,.dotmark.json,application/json"
            inputLabel={t.restoreBoardBackupAria} disabled={cleanupBusy || modalOpen || bookmarkBackupBusy}
            onBusyChange={busy => { if (mountedRef.current) setBoardBackupBusy(busy); }}
            backup={{
              filename: () => `dotmark-boards-backup-${dateStamp()}.dotmark.json`,
              title: t.confirmBackupBoardsTitle, description: t.confirmBackupBoardsDescription,
              run: async filename => {
                if (!await ensurePrivacyUnlocked(true)) throw new Error('PRIVACY_LOCK_REQUIRED');
                const snapshot = await exportDotMarkJson({ includePreferences: true, includeNotes: true });
                if (mountedRef.current) downloadTextFile(JSON.stringify(snapshot, null, 2), 'application/json', filename);
                return t.backupExported(snapshot.items.length, snapshot.projects.length, snapshot.notes.length);
              },
            }}
            restore={{
              parse: previewDotMarkJsonFile, title: t.confirmRestoreBoardsTitle, description: t.confirmRestoreBoardsDescription,
              warning: () => ({ lead: t.confirmRestoreBoardsWarningLead, body: t.confirmRestoreBoardsWarningBody }),
              danger: true,
              details: preview => [t.confirmBoardsSummary(preview.projectCount, preview.itemCount, preview.noteCount), preview.hasPreferences ? t.confirmIncludesPreferences : t.confirmNoPreferences],
              run: async text => {
                if (!await ensurePrivacyUnlocked(true)) throw new Error('PRIVACY_LOCK_REQUIRED');
                const r = await importDotMarkJson(text);
                const base = t.importSummary(r.itemsRestored, r.projectsRestored, r.notesRestored, r.clearedItems, r.clearedProjects, r.clearedNotes);
                return r.preferencesApplied ? `${base}${t.importPreferencesApplied}` : base;
              },
              error: jsonTransferError,
            }}
          />

          <SettingsBackupCard
            locale={locale} testId="backup-bookmarks" embedded title={t.bookmarkBackupTitle}
            description={t.bookmarkBackupDescription} accept=".html,.htm,text/html"
            inputLabel={t.restoreBookmarkBackupAria} disabled={cleanupBusy || modalOpen || boardBackupBusy}
            onBusyChange={busy => { if (mountedRef.current) setBookmarkBackupBusy(busy); }}
            backup={{
              filename: () => `dotmark-bookmarks-backup-${dateStamp()}.html`,
              title: t.confirmBackupBookmarksTitle, description: t.confirmBackupBookmarksDescription,
              run: async filename => {
                if (!await ensurePrivacyUnlocked(true)) throw new Error('PRIVACY_LOCK_REQUIRED');
                const html = await exportBookmarkHtml();
                if (mountedRef.current) downloadTextFile(html, 'text/html;charset=utf-8', filename);
                return t.bookmarkBackupExported((html.match(/<DT><A\s/g) ?? []).length);
              },
            }}
            restore={{
              parse: previewBookmarkHtmlFile, title: t.confirmRestoreBookmarksTitle, description: t.confirmRestoreBookmarksDescription,
              warning: () => ({ lead: t.confirmRestoreBookmarksWarningLead, body: t.confirmRestoreBookmarksWarningBody(bookmarkBackupCount) }),
              danger: true, details: parsed => [t.confirmBookmarksSummary(parsed.bookmarkCount, parsed.folderCount)],
              run: async text => {
                // Request bookmarks permission synchronously before awaiting privacy unlock so Chrome keeps the user gesture.
                if (!await ensureBookmarkPermission()) throw new Error('BOOKMARK_PERMISSION_DENIED');
                if (!await ensurePrivacyUnlocked(true)) throw new Error('PRIVACY_LOCK_REQUIRED');
                const result = await importBookmarkHtml(text, { bookmarksApi: chrome.bookmarks });
                const refreshedInfo = await getLocalBookmarksBackupInfo().catch(() => null);
                if (mountedRef.current && refreshedInfo) setBookmarkBackupCount(refreshedInfo.count);
                return t.htmlRestoreSummary(result.restored, result.removed, result.browserRemoved, result.skipped);
              },
              error: htmlTransferError,
            }}
          />
        </div>
      </SettingsInsetCard>

      <SettingsBoardCleanup locale={locale} settings={settings} disabled={backupBusy} onBusyChange={busy => { if (mountedRef.current) setCleanupBusy(busy); }} />

      <SettingsModalShell open={modalOpen} title={t.boardSync} titleId="sync-methods-modal-title" closeLabel={t.close}
        wide busy={modalBusy}
        escapeDisabled={Boolean(
          pendingInitialObsidian
          || pendingInitialRemote
          || pendingExportConfig
          || pendingExportProfile
          || pendingUnlockProfile
          || privacyUnlockOpen
        )}
        returnFocusRef={configureTriggerRef}
        onClose={() => { setCopiedConfigEvent(undefined); setImportedProfileEvent(undefined); setModalOpen(false); }}>
        <div className="settings-segments" role="tablist" aria-label={t.boardSync}>
          {([
            ['git', t.gitTab],
            ['webdav', t.webdavTab],
            ['obsidian', t.obsidianTab],
          ] as const).map(([tab, label]) => (
            <button key={tab} type="button" role="tab" aria-selected={activeTab === tab} aria-pressed={activeTab === tab} disabled={modalBusy}
              onClick={() => { setCopiedConfigEvent(undefined); setImportedProfileEvent(undefined); setActiveTab(tab); }}>{label}</button>
          ))}
        </div>

        {activeTab === 'obsidian' ? (
          <div className="settings-rows" role="tabpanel">
            <div className="settings-inset">
              <SettingsRow label={t.obsidianVault} description={vaultStatusText}>
                {vaultState.connected && vaultState.permission !== 'granted' && (
                  <button className="settings-button settings-primary" type="button" disabled={obsidianBusy} onClick={handleReauthorize}>{t.obsidianReauthorize}</button>
                )}
                <button ref={chooseVaultRef} className="settings-button" type="button" disabled={obsidianBusy || !vaultState.supported}
                  onClick={event => handleChooseVault(event.currentTarget)}>{t.obsidianChooseVault}</button>
                {vaultState.connected && <button className="settings-button" type="button" disabled={obsidianBusy} onClick={handleDisconnect}>{t.obsidianDisconnect}</button>}
              </SettingsRow>
              {vaultState.lastSync && <p className="settings-meta-line">{t.obsidianLastSynced(new Date(vaultState.lastSync.at).toLocaleString(locale))}</p>}
              {!vaultState.supported && <p className="settings-meta-line">{t.obsidianUnsupported}</p>}
            </div>
            <div className="settings-field">
              <label htmlFor="obsidian-subdir-input">{t.obsidianSubdir}</label>
              <input id="obsidian-subdir-input" className="settings-input" type="text" maxLength={80}
                value={subdirInput} onChange={event => setSubdirInput(event.target.value)} onBlur={() => void commitSubdir().catch(() => {})} />
            </div>
            <p className="settings-muted">{t.obsidianPrivacyNote}</p>
            <div className="settings-modal-footer">
              <a className="settings-button" href={obsidianQuickUri}>{t.obsidianOpenUri}</a>
              <button className="settings-button" type="button" disabled={obsidianBusy} onClick={handleExportZip}>{t.obsidianDownloadZip}</button>
              <button className="settings-button settings-primary" type="button"
                disabled={obsidianBusy || !vaultState.connected || vaultState.permission !== 'granted'}
                onClick={event => handleExportVault(event.currentTarget)}>{obsidianBusy ? t.obsidianExporting : t.obsidianExportNow}</button>
            </div>
            <SettingsFeedbackLine feedback={obsidianFeedback} spaced />
          </div>
        ) : (
          <SettingsRemoteSyncTab
            provider={activeTab}
            locale={locale}
            config={remoteConfig}
            busy={remoteBusy}
            externalFeedback={remoteFeedback?.provider === activeTab ? remoteFeedback.feedback : undefined}
            configCopiedSignal={copiedConfigEvent?.provider === activeTab ? copiedConfigEvent.id : 0}
            importedProfile={importedProfileEvent?.provider === activeTab ? importedProfileEvent : undefined}
            onConfigChange={next => { if (mountedRef.current) setRemoteConfig(next); }}
            onBusyChange={nextBusy => { if (mountedRef.current) setRemoteBusy(nextBusy); }}
            onRequestInitialChoice={handleRequestRemoteInitialChoice}
            onRequestExportConfig={handleRequestExportConfig}
            onRequestExportProfile={handleRequestExportProfile}
            onRequestUnlockProfile={handleRequestUnlockProfile}
            onImportCrossProviderProfile={handleImportCrossProviderProfile}
          />
        )}
      </SettingsModalShell>

      <SyncChoiceModal
        open={Boolean(pendingInitialObsidian)} testId="initial-obsidian-sync-modal" titleId="initial-obsidian-sync-title"
        radioName="initial-obsidian-sync-mode" title={t.obsidianInitialTitle}
        titleBadge={pendingInitialObsidian?.context.isLegacyVault ? t.obsidianInitialLegacyBadge : undefined}
        description={t.obsidianInitialDescription} options={initialObsidianOptions}
        selected={pendingInitialObsidian?.mode ?? 'merge'} notice={initialObsidianNotice}
        backupStep={initialObsidianBackupStep} error={initialObsidianError}
        confirmLabel={obsidianBusy ? t.obsidianExporting
          : pendingInitialObsidian?.mode === 'merge' ? t.obsidianInitialConfirmMerge : t.syncStepStartSync}
        cancelLabel={t.cancel} closeLabel={t.close} busy={obsidianBusy} returnFocusRef={initialSyncTriggerRef}
        onSelect={mode => {
          setInitialObsidianError(undefined);
          setPendingInitialObsidian(curr => curr ? {
            ...curr,
            mode,
            backupDownloadedForMode: curr.backupDownloadedForMode === mode ? curr.backupDownloadedForMode : undefined,
          } : curr);
        }}
        onConfirm={handleConfirmInitialObsidianSync} onCancel={() => { if (!obsidianBusy) { setInitialObsidianError(undefined); setPendingInitialObsidian(undefined); } }}
      />

      <SyncChoiceModal
        open={Boolean(pendingInitialRemote)} testId="initial-remote-sync-modal" titleId="initial-remote-sync-title"
        radioName="initial-remote-sync-mode" title={t.remoteInitialTitle(pendingRemoteProviderLabel)}
        description={t.remoteInitialDescription(pendingInitialRemote?.context.remoteLabel ?? pendingRemoteProviderLabel)}
        options={initialRemoteOptions}
        selected={pendingInitialRemote?.mode ?? 'merge'} notice={initialRemoteNotice}
        backupStep={initialRemoteBackupStep} error={initialRemoteError}
        confirmLabel={remoteBusy ? t.remoteSyncSyncing
          : pendingInitialRemote?.mode === 'merge' ? t.remoteInitialConfirmMerge : t.syncStepStartSync}
        cancelLabel={t.cancel} closeLabel={t.close} busy={remoteBusy}
        onSelect={mode => {
          setInitialRemoteError(undefined);
          setPendingInitialRemote(curr => curr ? {
            ...curr,
            mode,
            backupDownloadedForMode: curr.backupDownloadedForMode === mode ? curr.backupDownloadedForMode : undefined,
          } : curr);
        }}
        onConfirm={handleConfirmInitialRemoteSync} onCancel={() => { if (!remoteBusy) { setInitialRemoteError(undefined); setPendingInitialRemote(undefined); } }}
      />

      <SettingsRemoteConfigExportModal
        pending={pendingExportConfig}
        locale={locale}
        returnFocusRef={exportConfigTriggerRef}
        onCopied={handleExportConfigCopied}
        onClose={() => setPendingExportConfig(undefined)}
      />

      <SettingsSyncProfileExportModal
        pending={pendingExportProfile}
        locale={locale}
        returnFocusRef={exportProfileTriggerRef}
        onExported={handleProfileExported}
        onClose={() => setPendingExportProfile(undefined)}
      />

      <SettingsSyncProfileUnlockModal
        pending={pendingUnlockProfile}
        locale={locale}
        returnFocusRef={unlockProfileTriggerRef}
        onUnlocked={handleProfileUnlocked}
        onClose={() => setPendingUnlockProfile(undefined)}
      />

      <PrivacyUnlockModal
        open={privacyUnlockOpen}
        locale={locale}
        reason="modify"
        onUnlocked={() => finishPrivacyUnlock(true)}
        onCancel={() => finishPrivacyUnlock(false)}
      />
    </section>
  );
}
