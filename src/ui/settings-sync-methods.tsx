import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import {
  changeSettings, cleanupReadPages, cleanupTrashedPages, getReadCleanupStats, getSettings, getTrashCleanupStats,
  logDiagnostic, readCleanupAlarm, readCleanupDayOptions, readCleanupIntervalMinutes, runAutoReadCleanup,
  runAutoTrashCleanup, trashCleanupAlarm, trashCleanupDayOptions, trashCleanupIntervalMinutes,
} from '../core/db/library';
import type { Language, Settings } from '../core/db/types';
import {
  buildObsidianOpenUri, buildPreObsidianSyncBackup, chooseObsidianVault, disconnectObsidianVault, exportObsidianZip,
  exportToObsidianDirectory, getObsidianVaultState, inspectObsidianInitialSync, OBSIDIAN_INDEX_FILE,
  reauthorizeObsidianVault, runInitialObsidianSync, saveObsidianSubdir, scheduleObsidianAutoSync,
  supportsDirectoryPicker, type ObsidianVaultState,
} from '../core/sync/obsidian';
import { exportDotMarkJson, importDotMarkJson } from '../core/sync/transfer';
import type { ObsidianInitialSyncContext, ObsidianInitialSyncMode } from '../core/sync/types';
import { settingsMessages } from './board-messages';
import { PopupIcon } from './popup-parts';
import { SettingsConfirmModal } from './settings-confirm-modal';
import {
  dateStamp, dateTimeStamp, downloadBlob, previewDotMarkJsonFile, type DotMarkJsonPreview,
} from './settings-transfer-helpers';

type SyncTab = 'obsidian' | 'git' | 'webdav';
type Feedback = { kind: 'ok' | 'error'; text: string };

type PendingBoardsAction =
  | { kind: 'backup'; filename: string }
  | { kind: 'restore'; filename: string; text: string; preview: DotMarkJsonPreview }
  | { kind: 'cleanup-trash'; total: number }
  | { kind: 'cleanup-read'; days: number; matched: number; total: number; clearAll: boolean };

type PendingInitialObsidianSync = {
  context: ObsidianInitialSyncContext;
  mode: ObsidianInitialSyncMode;
  backupFilename: string;
};

export function SettingsProjectBoards({ locale, settings }: { locale: Language; settings?: Settings }) {
  const t = settingsMessages[locale];
  const [modalOpen, setModalOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<SyncTab>('obsidian');
  const [vaultState, setVaultState] = useState<ObsidianVaultState>(() => ({
    supported: supportsDirectoryPicker(), connected: false, subdir: 'DotMark',
  }));
  const [subdirInput, setSubdirInput] = useState('DotMark');
  const [obsidianBusy, setObsidianBusy] = useState(false);
  const [obsidianFeedback, setObsidianFeedback] = useState<Feedback>();
  const [pendingInitialObsidian, setPendingInitialObsidian] = useState<PendingInitialObsidianSync>();
  const configureTriggerRef = useRef<HTMLButtonElement>(null);

  const [backupBusy, setBackupBusy] = useState(false);
  const [backupFeedback, setBackupFeedback] = useState<Feedback>();
  const [cleanupBusy, setCleanupBusy] = useState(false);
  const [trashRetentionFeedback, setTrashRetentionFeedback] = useState<Feedback>();
  const [trashCleanupFeedback, setTrashCleanupFeedback] = useState<Feedback>();
  const [readCleanupFeedback, setReadCleanupFeedback] = useState<Feedback>();
  const [pendingAction, setPendingAction] = useState<PendingBoardsAction>();
  const boardBackupInputRef = useRef<HTMLInputElement>(null);

  const actionBusy = backupBusy || cleanupBusy;
  const trashCleanDays = settings?.trashCleanDays ?? 30;
  const readCleanDays = settings?.readCleanDays ?? 90;
  const readCleanupMode = settings?.readCleanupMode ?? 'manual';

  useEffect(() => {
    let alive = true;
    void getObsidianVaultState().then(state => {
      if (!alive) return;
      setVaultState(state);
      setSubdirInput(state.subdir);
    });
    return () => { alive = false; };
  }, [modalOpen]);

  useEffect(() => {
    if (!modalOpen && !pendingInitialObsidian) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.preventDefault();
        if (pendingInitialObsidian) {
          if (!obsidianBusy) setPendingInitialObsidian(undefined);
          return;
        }
        setModalOpen(false);
        configureTriggerRef.current?.focus();
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [modalOpen, pendingInitialObsidian, obsidianBusy]);

  function closeModal() {
    setModalOpen(false);
    configureTriggerRef.current?.focus();
  }

  function formatObsidianSyncFeedback(result: Awaited<ReturnType<typeof exportToObsidianDirectory>>): string {
    const pulled = result.pulledItems ?? 0;
    const conflicts = result.noteConflicts ?? 0;
    if (pulled > 0 || conflicts > 0) {
      return t.obsidianBidirectionalSummary(
        pulled,
        result.created,
        result.updated,
        result.moved,
        result.unchanged,
        conflicts,
      );
    }
    return t.obsidianExportSummary(result.created, result.updated, result.moved, result.unchanged);
  }

  async function runOrPromptObsidianSync(subdir: string) {
    const context = await inspectObsidianInitialSync(undefined, subdir);
    if (context.needsChoice) {
      setPendingInitialObsidian({
        context,
        mode: 'merge',
        backupFilename: `dotmark-pre-obsidian-sync-${dateTimeStamp()}.dotmark.json`,
      });
      return;
    }
    const result = await exportToObsidianDirectory(undefined, subdir, { source: 'manual' });
    const refreshed = await getObsidianVaultState();
    setVaultState(refreshed);
    if (result.status === 'permission-needed') {
      setObsidianFeedback({ kind: 'error', text: t.obsidianNeedsReauth(refreshed.vaultName ?? '') });
      return;
    }
    if (result.status === 'busy') {
      setObsidianFeedback({ kind: 'ok', text: t.obsidianSyncBusy });
      scheduleObsidianAutoSync({ delayMs: 500, subdir });
      return;
    }
    if (result.status === 'exported') {
      setObsidianFeedback({ kind: 'ok', text: formatObsidianSyncFeedback(result) });
    }
  }

  async function handleConfirmInitialObsidianSync() {
    if (!pendingInitialObsidian) return;
    const { context, mode, backupFilename } = pendingInitialObsidian;
    setObsidianBusy(true);
    setObsidianFeedback(undefined);
    try {
      if (mode === 'vault' || mode === 'local') {
        const backup = await buildPreObsidianSyncBackup(mode, context);
        const blob = new Blob([backup.json], { type: 'application/json' });
        downloadBlob(blob, backupFilename);
      }
      const result = await runInitialObsidianSync(mode, undefined, context.subdir);
      const refreshed = await getObsidianVaultState();
      setVaultState(refreshed);
      setPendingInitialObsidian(undefined);
      if (result.status === 'busy') {
        setObsidianFeedback({ kind: 'ok', text: t.obsidianSyncBusy });
        scheduleObsidianAutoSync({ delayMs: 500, subdir: context.subdir });
        return;
      }
      if (result.status === 'permission-needed') {
        setObsidianFeedback({ kind: 'error', text: t.obsidianNeedsReauth(refreshed.vaultName ?? '') });
        return;
      }
      if (mode === 'vault' || mode === 'local') {
        setObsidianFeedback({ kind: 'ok', text: t.obsidianInitialDoneBackup(mode, backupFilename) });
      } else {
        setObsidianFeedback({ kind: 'ok', text: formatObsidianSyncFeedback(result) });
      }
    } catch {
      setObsidianFeedback({ kind: 'error', text: t.obsidianExportFailed });
    } finally {
      setObsidianBusy(false);
    }
  }

  async function handleChooseVault() {
    setObsidianBusy(true);
    setObsidianFeedback(undefined);
    try {
      const next = await chooseObsidianVault();
      setVaultState(next);
      setSubdirInput(next.subdir);
      if (next.connected && next.permission === 'granted') {
        await runOrPromptObsidianSync(next.subdir);
      }
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'AbortError')) {
        setObsidianFeedback({ kind: 'error', text: t.obsidianExportFailed });
      }
    } finally {
      setObsidianBusy(false);
    }
  }

  async function handleReauthorize() {
    setObsidianBusy(true);
    setObsidianFeedback(undefined);
    try {
      const next = await reauthorizeObsidianVault();
      setVaultState(next);
      if (next.connected && next.permission === 'granted') {
        await runOrPromptObsidianSync(next.subdir);
      }
    } catch {
      setObsidianFeedback({ kind: 'error', text: t.obsidianExportFailed });
    } finally {
      setObsidianBusy(false);
    }
  }

  async function handleDisconnect() {
    await disconnectObsidianVault();
    const next = await getObsidianVaultState();
    setVaultState(next);
    setPendingInitialObsidian(undefined);
    setObsidianFeedback(undefined);
  }

  async function commitSubdir(): Promise<string> {
    const previous = vaultState.subdir;
    const saved = await saveObsidianSubdir(subdirInput);
    setSubdirInput(saved);
    setVaultState(prev => ({ ...prev, subdir: saved }));
    if (saved !== previous && vaultState.connected && vaultState.permission === 'granted') {
      scheduleObsidianAutoSync({ delayMs: 150, subdir: saved });
    }
    return saved;
  }

  async function handleExportVault() {
    setObsidianBusy(true);
    setObsidianFeedback(undefined);
    try {
      const subdir = await commitSubdir();
      await runOrPromptObsidianSync(subdir);
    } catch {
      setObsidianFeedback({ kind: 'error', text: t.obsidianExportFailed });
    } finally {
      setObsidianBusy(false);
    }
  }

  async function handleExportZip() {
    setObsidianBusy(true);
    setObsidianFeedback(undefined);
    try {
      const subdir = await commitSubdir();
      const { blob, fileCount } = await exportObsidianZip(subdir);
      downloadBlob(blob, `dotmark-obsidian-${dateStamp()}.zip`);
      setObsidianFeedback({ kind: 'ok', text: t.obsidianZipSummary(fileCount) });
    } catch {
      setObsidianFeedback({ kind: 'error', text: t.obsidianExportFailed });
    } finally {
      setObsidianBusy(false);
    }
  }

  function openBackupConfirm() {
    setBackupFeedback(undefined);
    setPendingAction({ kind: 'backup', filename: `dotmark-boards-backup-${dateStamp()}.dotmark.json` });
  }

  async function handleBoardsFileSelected(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    setBackupFeedback(undefined);
    try {
      const text = await file.text();
      const parsed = previewDotMarkJsonFile(text);
      setPendingAction({ kind: 'restore', filename: file.name, text, preview: parsed });
    } catch (error) {
      const code = error instanceof Error ? error.message : '';
      const text = code === 'UNSUPPORTED_VERSION' ? t.transferUnsupportedVersion
        : code === 'INVALID_JSON' || code === 'INVALID_FORMAT' ? t.transferInvalidJson
        : t.transferFailed;
      setBackupFeedback({ kind: 'error', text });
    }
  }

  async function syncReadCleanupAlarm(enabled: boolean) {
    try {
      if (enabled) {
        await chrome.alarms?.create?.(readCleanupAlarm, { periodInMinutes: readCleanupIntervalMinutes });
      } else {
        await chrome.alarms?.clear?.(readCleanupAlarm);
      }
    } catch {
      // Alarms API may be unavailable in non-extension test environments.
    }
  }

  async function ensureTrashCleanupAlarm() {
    try {
      await chrome.alarms?.create?.(trashCleanupAlarm, { periodInMinutes: trashCleanupIntervalMinutes });
    } catch {
      // Alarms API may be unavailable in non-extension test environments.
    }
  }

  async function handleTrashDaysChange(rawValue: string) {
    const days = Number(rawValue);
    if (!trashCleanupDayOptions.includes(days as Settings['trashCleanDays'])) return;
    setCleanupBusy(true);
    setTrashRetentionFeedback(undefined);
    try {
      const typedDays = days as Settings['trashCleanDays'];
      await changeSettings({ trashCleanDays: typedDays });
      await ensureTrashCleanupAlarm();
      const cleaned = await runAutoTrashCleanup();
      setTrashRetentionFeedback({ kind: 'ok', text: t.trashAutoDeleteSaved(typedDays, cleaned) });
    } catch {
      setTrashRetentionFeedback({ kind: 'error', text: t.saveFailed });
      void logDiagnostic('settings', 'save-failed');
    } finally {
      setCleanupBusy(false);
    }
  }

  async function handleRequestTrashCleanup() {
    setCleanupBusy(true);
    setTrashCleanupFeedback(undefined);
    try {
      const stats = await getTrashCleanupStats(0);
      if (stats.total === 0) {
        setTrashCleanupFeedback({ kind: 'ok', text: t.trashCleanupEmpty });
        return;
      }
      setPendingAction({
        kind: 'cleanup-trash',
        total: stats.total,
      });
    } catch {
      setTrashCleanupFeedback({ kind: 'error', text: t.cleanupFailed });
      void logDiagnostic('cleanup', 'failed');
    } finally {
      setCleanupBusy(false);
    }
  }

  async function handleReadDaysChange(rawValue: string) {
    const days = Number(rawValue);
    if (!readCleanupDayOptions.includes(days as Settings['readCleanDays'])) return;
    setCleanupBusy(true);
    setReadCleanupFeedback(undefined);
    try {
      await changeSettings({ readCleanDays: days as Settings['readCleanDays'] });
      if ((await getSettings()).readCleanupMode === 'auto') {
        const cleaned = await runAutoReadCleanup();
        if (cleaned > 0) {
          setReadCleanupFeedback({ kind: 'ok', text: t.readCleanupDone(cleaned) });
        }
      }
    } catch {
      setReadCleanupFeedback({ kind: 'error', text: t.saveFailed });
      void logDiagnostic('settings', 'save-failed');
    } finally {
      setCleanupBusy(false);
    }
  }

  async function handleReadModeToggle(enabled: boolean) {
    setCleanupBusy(true);
    setReadCleanupFeedback(undefined);
    try {
      await changeSettings({ readCleanupMode: enabled ? 'auto' : 'manual' });
      await syncReadCleanupAlarm(enabled);
      if (enabled) {
        const days = (await getSettings()).readCleanDays;
        const cleaned = await runAutoReadCleanup();
        setReadCleanupFeedback({ kind: 'ok', text: t.readCleanupAutoEnabled(days, cleaned) });
      } else {
        setReadCleanupFeedback({ kind: 'ok', text: t.readCleanupAutoDisabled });
      }
    } catch {
      setReadCleanupFeedback({ kind: 'error', text: t.saveFailed });
      void logDiagnostic('settings', 'save-failed');
    } finally {
      setCleanupBusy(false);
    }
  }

  async function handleRequestReadCleanup() {
    setCleanupBusy(true);
    setReadCleanupFeedback(undefined);
    try {
      const days = (await getSettings()).readCleanDays;
      const stats = await getReadCleanupStats(days);
      if (stats.total === 0) {
        setReadCleanupFeedback({ kind: 'ok', text: t.readCleanupEmpty });
        return;
      }
      setPendingAction({
        kind: 'cleanup-read',
        days,
        matched: stats.matched,
        total: stats.total,
        clearAll: stats.matched === 0,
      });
    } catch {
      setReadCleanupFeedback({ kind: 'error', text: t.cleanupFailed });
      void logDiagnostic('cleanup', 'failed');
    } finally {
      setCleanupBusy(false);
    }
  }

  async function handleConfirmAction() {
    const action = pendingAction;
    if (!action) return;

    if (action.kind === 'backup') {
      setBackupBusy(true);
      setBackupFeedback(undefined);
      try {
        const snapshot = await exportDotMarkJson({ includePreferences: true, includeNotes: true });
        const blob = new Blob([JSON.stringify(snapshot, null, 2)], { type: 'application/json' });
        downloadBlob(blob, action.filename);
        setBackupFeedback({
          kind: 'ok',
          text: t.backupExported(snapshot.items.length, snapshot.projects.length, snapshot.notes.length),
        });
      } catch {
        setBackupFeedback({ kind: 'error', text: t.transferFailed });
      } finally {
        setBackupBusy(false);
        setPendingAction(undefined);
      }
      return;
    }

    if (action.kind === 'restore') {
      setBackupBusy(true);
      setBackupFeedback(undefined);
      try {
        const result = await importDotMarkJson(action.text);
        const base = t.importSummary(
          result.itemsAdded,
          result.itemsUpdated,
          result.itemsSkipped,
          result.projectsAdded,
          result.notesAdded,
          result.notesUpdated,
        );
        setBackupFeedback({
          kind: 'ok',
          text: result.preferencesApplied ? `${base}${t.importPreferencesApplied}` : base,
        });
      } catch (error) {
        const code = error instanceof Error ? error.message : '';
        const text = code === 'UNSUPPORTED_VERSION' ? t.transferUnsupportedVersion
          : code === 'INVALID_JSON' || code === 'INVALID_FORMAT' ? t.transferInvalidJson
          : t.transferFailed;
        setBackupFeedback({ kind: 'error', text });
      } finally {
        setBackupBusy(false);
        setPendingAction(undefined);
      }
      return;
    }

    if (action.kind === 'cleanup-trash') {
      setCleanupBusy(true);
      setTrashCleanupFeedback(undefined);
      try {
        const count = await cleanupTrashedPages(0);
        if (count > 0) await logDiagnostic('cleanup', 'trash-cleaned');
        setTrashCleanupFeedback({
          kind: 'ok',
          text: count > 0 ? t.trashCleanupDone(count) : t.trashCleanupEmpty,
        });
      } catch {
        setTrashCleanupFeedback({ kind: 'error', text: t.cleanupFailed });
        void logDiagnostic('cleanup', 'failed');
      } finally {
        setCleanupBusy(false);
        setPendingAction(undefined);
      }
      return;
    }

    setCleanupBusy(true);
    setReadCleanupFeedback(undefined);
    try {
      const count = await cleanupReadPages(action.clearAll ? 0 : action.days);
      if (count > 0) await logDiagnostic('cleanup', 'read-cleaned');
      setReadCleanupFeedback({
        kind: 'ok',
        text: count > 0 ? t.readCleanupDone(count) : t.readCleanupEmpty,
      });
    } catch {
      setReadCleanupFeedback({ kind: 'error', text: t.cleanupFailed });
      void logDiagnostic('cleanup', 'failed');
    } finally {
      setCleanupBusy(false);
      setPendingAction(undefined);
    }
  }

  const confirmModalCopy = pendingAction ? (() => {
    switch (pendingAction.kind) {
      case 'backup':
        return {
          title: t.confirmBackupBoardsTitle,
          description: t.confirmBackupBoardsDescription,
          details: [t.confirmTargetFile(pendingAction.filename), t.confirmBrowserDownloadHint],
          confirmLabel: actionBusy ? t.transferWorking : t.confirmBackupAction,
        };
      case 'restore':
        return {
          title: t.confirmRestoreBoardsTitle,
          description: t.confirmRestoreBoardsDescription,
          details: [
            t.confirmSourceFile(pendingAction.filename),
            t.confirmBoardsSummary(
              pendingAction.preview.projectCount,
              pendingAction.preview.itemCount,
              pendingAction.preview.noteCount,
            ),
            pendingAction.preview.hasPreferences ? t.confirmIncludesPreferences : t.confirmNoPreferences,
          ],
          confirmLabel: actionBusy ? t.transferWorking : t.confirmRestoreAction,
        };
      case 'cleanup-trash':
        return {
          title: t.confirmEmptyTrashTitle,
          description: t.confirmEmptyTrashDescription,
          details: [t.confirmEmptyTrashDetail(pendingAction.total), t.confirmCleanupTrashIrreversibleHint],
          confirmLabel: actionBusy ? t.transferWorking : t.confirmCleanupTrashAllAction,
        };
      case 'cleanup-read': {
        const kept = pendingAction.total - pendingAction.matched;
        const details = pendingAction.clearAll
          ? [t.confirmCleanupReadAllDetail(pendingAction.total), t.confirmCleanupRecoveryHint]
          : [
              t.confirmCleanupReadMatchedDetail(pendingAction.matched, pendingAction.days),
              ...(kept > 0 ? [t.confirmCleanupReadKeptDetail(kept, pendingAction.days)] : []),
              t.confirmCleanupRecoveryHint,
            ];
        return {
          title: pendingAction.clearAll ? t.confirmCleanupReadAllTitle : t.confirmCleanupReadTitle,
          description: pendingAction.clearAll
            ? t.confirmCleanupReadAllDescription(pendingAction.days, pendingAction.total)
            : t.confirmCleanupReadDescription(pendingAction.days),
          details,
          confirmLabel: actionBusy
            ? t.transferWorking
            : pendingAction.clearAll ? t.confirmCleanupAllAction : t.confirmCleanupAction,
        };
      }
    }
  })() : undefined;

  const vaultStatusText = !vaultState.connected
    ? t.obsidianNotConnected
    : vaultState.permission === 'granted'
      ? t.obsidianConnected(vaultState.vaultName ?? '')
      : t.obsidianNeedsReauth(vaultState.vaultName ?? '');

  const boardSyncBadge = !vaultState.connected
    ? t.boardSyncNotConnected
    : vaultState.permission === 'granted'
      ? t.boardSyncConnected
      : t.boardSyncNeedsReauth;

  const obsidianQuickUri = buildObsidianOpenUri({
    vault: vaultState.vaultName,
    file: `${vaultState.subdir}/${OBSIDIAN_INDEX_FILE}`,
  });

  return <section className="settings-card liquid-glass-card" aria-labelledby="settings-boards">
    <div className="settings-section-heading">
      <div className="settings-row-copy">
        <h2 id="settings-boards">{t.projectBoardsSection}</h2>
        <p>{t.projectBoardsSectionDescription}</p>
      </div>
    </div>

    <div className="settings-inset" data-testid="board-sync-card">
      <div className="settings-inset-header">
        <h3><PopupIcon name="folder" />{t.boardSync}</h3>
        <span className="settings-status">{boardSyncBadge}</span>
      </div>
      <div className="settings-row">
        <div className="settings-row-copy">
          <p>{vaultState.connected ? vaultStatusText : t.boardSyncDescription}</p>
        </div>
        <div className="settings-actions">
          <button ref={configureTriggerRef} className="settings-button" type="button"
            onClick={() => setModalOpen(true)}>{t.configure}</button>
        </div>
      </div>
      {vaultState.lastSync && (
        <p className="settings-meta-line">
          {t.boardSyncLastSynced(
            new Date(vaultState.lastSync.at).toLocaleString(locale),
            `${vaultState.lastSync.vaultName} / ${vaultState.lastSync.subdir}`,
          )}
        </p>
      )}
    </div>

    <div className="settings-inset" data-testid="backup-boards">
      <div className="settings-inset-header">
        <h3><PopupIcon name="description" />{t.boardBackupTitle}</h3>
      </div>
      <input ref={boardBackupInputRef} className="settings-sr-only" type="file" accept=".json,.dotmark.json,application/json"
        aria-label={t.restoreBoardBackupAria} onChange={event => void handleBoardsFileSelected(event)} />
      <div className="settings-row">
        <div className="settings-row-copy">
          <p>{t.boardBackupDescription}</p>
        </div>
        <div className="settings-actions">
          <button className="settings-button" type="button" disabled={actionBusy}
            onClick={() => boardBackupInputRef.current?.click()}>{t.restoreBackup}</button>
          <button className="settings-button" type="button" disabled={actionBusy}
            onClick={openBackupConfirm}>{t.exportBackup}</button>
        </div>
      </div>
      {backupFeedback && <p className={`settings-feedback ${backupFeedback.kind === 'error' ? 'settings-error' : 'settings-muted'}`}
        role={backupFeedback.kind === 'error' ? 'alert' : 'status'}>{backupFeedback.text}</p>}
    </div>

    <div className="settings-rows settings-cleanup-rows">
      <div className="settings-row" data-testid="trash-retention-row">
        <div className="settings-row-copy">
          <span>{t.trashAutoDelete}</span>
          <p>{t.trashAutoDeleteDescription(trashCleanDays)}</p>
          {trashRetentionFeedback && (
            <p className={trashRetentionFeedback.kind === 'error' ? 'settings-error' : 'settings-muted'}
              role={trashRetentionFeedback.kind === 'error' ? 'alert' : 'status'}>{trashRetentionFeedback.text}</p>
          )}
        </div>
        <div className="settings-actions">
          <select
            className="settings-period"
            aria-label={t.trashAutoDelete}
            value={trashCleanDays}
            disabled={!settings || actionBusy}
            onChange={event => void handleTrashDaysChange(event.target.value)}
          >
            {trashCleanupDayOptions.map(days => <option value={days} key={days}>{t.days(days)}</option>)}
          </select>
        </div>
      </div>

      <div className="settings-row" data-testid="trash-cleanup-row">
        <div className="settings-row-copy">
          <span>{t.trashClearNowTitle}</span>
          <p>{t.trashClearNowDescription}</p>
          {trashCleanupFeedback && (
            <p className={trashCleanupFeedback.kind === 'error' ? 'settings-error' : 'settings-muted'}
              role={trashCleanupFeedback.kind === 'error' ? 'alert' : 'status'}>{trashCleanupFeedback.text}</p>
          )}
        </div>
        <div className="settings-actions">
          <button
            className="settings-button"
            type="button"
            disabled={!settings || actionBusy}
            onClick={() => void handleRequestTrashCleanup()}
          >
            {t.clearNow}
          </button>
        </div>
      </div>

      <div className="settings-row" data-testid="read-cleanup-row">
        <div className="settings-row-copy">
          <span>{t.readCleanup}</span>
          <p>{readCleanupMode === 'auto' ? t.readCleanupAutoDescription(readCleanDays) : t.readCleanupDescription}</p>
          {readCleanupFeedback && (
            <p className={readCleanupFeedback.kind === 'error' ? 'settings-error' : 'settings-muted'}
              role={readCleanupFeedback.kind === 'error' ? 'alert' : 'status'}>{readCleanupFeedback.text}</p>
          )}
        </div>
        <div className="settings-actions">
          <select
            className="settings-period"
            aria-label={t.readCleanup}
            value={readCleanDays}
            disabled={!settings || actionBusy}
            onChange={event => void handleReadDaysChange(event.target.value)}
          >
            {readCleanupDayOptions.map(days => <option value={days} key={days}>{t.days(days)}</option>)}
          </select>
          <button
            className="settings-button"
            type="button"
            disabled={!settings || actionBusy}
            onClick={() => void handleRequestReadCleanup()}
          >
            {t.clearNow}
          </button>
          <input
            className="settings-switch"
            type="checkbox"
            role="switch"
            aria-label={t.readCleanupAutoToggle}
            checked={readCleanupMode === 'auto'}
            disabled={!settings || actionBusy}
            onChange={event => void handleReadModeToggle(event.target.checked)}
          />
        </div>
      </div>
    </div>

    {modalOpen && <div className="settings-modal-backdrop" role="presentation"
      onClick={event => { if (event.target === event.currentTarget) closeModal(); }}>
      <div className="settings-modal" role="dialog" aria-modal="true" aria-labelledby="sync-methods-modal-title">
        <div className="settings-section-heading">
          <h3 id="sync-methods-modal-title">{t.boardSync}</h3>
          <button className="settings-icon-button" type="button" aria-label={t.close} title={t.close} onClick={closeModal}>
            <PopupIcon name="close" />
          </button>
        </div>

        <div className="settings-segments" role="tablist" aria-label={t.boardSync}>
          {([
            ['obsidian', t.obsidianTab],
            ['git', t.gitTab],
            ['webdav', t.webdavTab],
          ] as const).map(([tab, label]) => (
            <button key={tab} type="button" role="tab" aria-selected={activeTab === tab}
              aria-pressed={activeTab === tab} onClick={() => setActiveTab(tab)}>{label}</button>
          ))}
        </div>

        {activeTab === 'obsidian' && <div className="settings-rows" role="tabpanel">
          <div className="settings-inset">
            <div className="settings-row">
              <div className="settings-row-copy">
                <span>{t.obsidianVault}</span>
                <p>{vaultStatusText}</p>
              </div>
              <div className="settings-actions">
                {vaultState.connected && vaultState.permission !== 'granted' && (
                  <button className="settings-button settings-primary" type="button" disabled={obsidianBusy}
                    onClick={() => void handleReauthorize()}>{t.obsidianReauthorize}</button>
                )}
                <button className="settings-button" type="button" disabled={obsidianBusy || !vaultState.supported}
                  onClick={() => void handleChooseVault()}>{t.obsidianChooseVault}</button>
                {vaultState.connected && (
                  <button className="settings-button" type="button" disabled={obsidianBusy}
                    onClick={() => void handleDisconnect()}>{t.obsidianDisconnect}</button>
                )}
              </div>
            </div>
            {vaultState.lastSync && (
              <p className="settings-meta-line">{t.obsidianLastSynced(new Date(vaultState.lastSync.at).toLocaleString(locale))}</p>
            )}
            {!vaultState.supported && <p className="settings-meta-line">{t.obsidianUnsupported}</p>}
          </div>

          <div className="settings-field">
            <label htmlFor="obsidian-subdir-input">{t.obsidianSubdir}</label>
            <input id="obsidian-subdir-input" className="settings-input" type="text" maxLength={80}
              value={subdirInput} onChange={event => setSubdirInput(event.target.value)}
              onBlur={() => void commitSubdir()} />
          </div>

          <p className="settings-muted">{t.obsidianPrivacyNote}</p>

          <div className="settings-modal-footer">
            <a className="settings-button" href={obsidianQuickUri}>{t.obsidianOpenUri}</a>
            <button className="settings-button" type="button" disabled={obsidianBusy}
              onClick={() => void handleExportZip()}>{t.obsidianDownloadZip}</button>
            <button className="settings-button settings-primary" type="button"
              disabled={obsidianBusy || !vaultState.connected || vaultState.permission !== 'granted'}
              onClick={() => void handleExportVault()}>
              {obsidianBusy ? t.obsidianExporting : t.obsidianExportNow}
            </button>
          </div>

          {obsidianFeedback && <p className={`settings-feedback ${obsidianFeedback.kind === 'error' ? 'settings-error' : 'settings-muted'}`}
            role={obsidianFeedback.kind === 'error' ? 'alert' : 'status'}>{obsidianFeedback.text}</p>}
        </div>}

        {activeTab === 'git' && <div className="settings-inset" role="tabpanel">
          <div className="settings-inset-header">
            <h4>{t.gitTab}</h4>
            <span className="settings-status">{t.phase2Badge}</span>
          </div>
          <p className="settings-meta-line">{t.gitDescription}</p>
        </div>}

        {activeTab === 'webdav' && <div className="settings-inset" role="tabpanel">
          <div className="settings-inset-header">
            <h4>{t.webdavTab}</h4>
            <span className="settings-status">{t.phase2Badge}</span>
          </div>
          <p className="settings-meta-line">{t.webdavDescription}</p>
        </div>}
      </div>
    </div>}

    {pendingInitialObsidian && <div
      className="settings-modal-backdrop"
      role="presentation"
      onClick={event => {
        if (event.target === event.currentTarget && !obsidianBusy) setPendingInitialObsidian(undefined);
      }}
    >
      <div
        className="settings-modal liquid-glass-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="initial-obsidian-sync-title"
        data-testid="initial-obsidian-sync-modal"
      >
        <div className="settings-inset-header">
          <div className="settings-inline">
            <h3 id="initial-obsidian-sync-title">{t.obsidianInitialTitle}</h3>
            {pendingInitialObsidian.context.isLegacyVault && (
              <span className="settings-status">{t.obsidianInitialLegacyBadge}</span>
            )}
          </div>
          <button
            className="settings-icon-button"
            type="button"
            aria-label={t.close}
            title={t.close}
            disabled={obsidianBusy}
            onClick={() => setPendingInitialObsidian(undefined)}
          >
            <PopupIcon name="close" />
          </button>
        </div>

        <p className="settings-muted">{t.obsidianInitialDescription}</p>

        <div className="settings-choice-list" role="radiogroup" aria-label={t.obsidianInitialTitle}>
          <label className={`settings-choice-card ${pendingInitialObsidian.mode === 'merge' ? 'is-selected' : ''}`}>
            <input
              type="radio"
              name="initial-obsidian-sync-mode"
              value="merge"
              checked={pendingInitialObsidian.mode === 'merge'}
              disabled={obsidianBusy}
              onChange={() => setPendingInitialObsidian(curr => curr ? { ...curr, mode: 'merge' } : curr)}
            />
            <div className="settings-choice-body">
              <div className="settings-choice-head">
                <strong>{t.obsidianInitialMergeTitle}</strong>
              </div>
              <p>{t.obsidianInitialMergeDesc}</p>
            </div>
          </label>

          <label className={`settings-choice-card ${pendingInitialObsidian.mode === 'vault' ? 'is-selected' : ''}`}>
            <input
              type="radio"
              name="initial-obsidian-sync-mode"
              value="vault"
              checked={pendingInitialObsidian.mode === 'vault'}
              disabled={obsidianBusy}
              onChange={() => setPendingInitialObsidian(curr => curr ? { ...curr, mode: 'vault' } : curr)}
            />
            <div className="settings-choice-body">
              <div className="settings-choice-head">
                <strong>{t.obsidianInitialVaultTitle}</strong>
                <span className="settings-status">
                  {t.obsidianInitialCounts(
                    pendingInitialObsidian.context.vaultCounts.projects,
                    pendingInitialObsidian.context.vaultCounts.items,
                    pendingInitialObsidian.context.vaultCounts.notes,
                  )}
                </span>
              </div>
              <p>{t.obsidianInitialVaultDesc(
                pendingInitialObsidian.context.localCounts.items,
                pendingInitialObsidian.context.localCounts.projects,
              )}</p>
            </div>
          </label>

          <label className={`settings-choice-card ${pendingInitialObsidian.mode === 'local' ? 'is-selected' : ''}`}>
            <input
              type="radio"
              name="initial-obsidian-sync-mode"
              value="local"
              checked={pendingInitialObsidian.mode === 'local'}
              disabled={obsidianBusy}
              onChange={() => setPendingInitialObsidian(curr => curr ? { ...curr, mode: 'local' } : curr)}
            />
            <div className="settings-choice-body">
              <div className="settings-choice-head">
                <strong>{t.obsidianInitialLocalTitle}</strong>
                <span className="settings-status">
                  {t.obsidianInitialCounts(
                    pendingInitialObsidian.context.localCounts.projects,
                    pendingInitialObsidian.context.localCounts.items,
                    pendingInitialObsidian.context.localCounts.notes,
                  )}
                </span>
              </div>
              <p>{t.obsidianInitialLocalDesc(
                pendingInitialObsidian.context.vaultCounts.items,
                pendingInitialObsidian.context.vaultCounts.projects,
              )}</p>
            </div>
          </label>
        </div>

        {pendingInitialObsidian.mode === 'merge' ? (
          <div className="settings-inset" role="note">
            <p className="settings-muted">{t.obsidianInitialMergeNote}</p>
          </div>
        ) : (
          <div className="settings-warning-box" role="note">
            <p className="settings-warning-lead">{t.obsidianInitialOverwriteWarning(pendingInitialObsidian.mode)}</p>
            <p className="settings-muted">
              {t.obsidianInitialBackupNotice(pendingInitialObsidian.backupFilename, pendingInitialObsidian.mode)}
            </p>
            <p className="settings-meta-line">{t.confirmBrowserDownloadHint}</p>
          </div>
        )}

        <div className="settings-modal-footer">
          <button
            className="settings-button"
            type="button"
            disabled={obsidianBusy}
            onClick={() => setPendingInitialObsidian(undefined)}
          >
            {t.cancel}
          </button>
          <button
            className="settings-button settings-primary"
            type="button"
            disabled={obsidianBusy}
            onClick={() => void handleConfirmInitialObsidianSync()}
          >
            {obsidianBusy
              ? t.obsidianExporting
              : pendingInitialObsidian.mode === 'merge'
                ? t.obsidianInitialConfirmMerge
                : t.obsidianInitialConfirmOverwrite}
          </button>
        </div>
      </div>
    </div>}

    <SettingsConfirmModal
      open={Boolean(confirmModalCopy)}
      title={confirmModalCopy?.title ?? ''}
      description={confirmModalCopy?.description ?? ''}
      details={confirmModalCopy?.details}
      confirmLabel={confirmModalCopy?.confirmLabel ?? ''}
      cancelLabel={t.cancel}
      closeLabel={t.close}
      busy={actionBusy}
      onConfirm={() => void handleConfirmAction()}
      onCancel={() => {
        if (!actionBusy) setPendingAction(undefined);
      }}
    />
  </section>;
}

export { SettingsProjectBoards as SettingsDataManagement };
