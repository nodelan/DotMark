import { useEffect, useRef, useState, type ChangeEvent } from 'react';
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
import { SettingsBoardCleanup } from './settings-cleanup';
import {
  SettingsConfirmModal, SyncChoiceModal, type SyncChoiceNotice, type SyncChoiceOption,
} from './settings-confirm-modal';
import {
  dateStamp, dateTimeStamp, downloadBlob, downloadTextFile, previewDotMarkJsonFile, type DotMarkJsonPreview,
  type SettingsFeedback,
} from './settings-transfer-helpers';

type SyncTab = 'obsidian' | 'git' | 'webdav';

type PendingBoardBackupAction =
  | { kind: 'backup'; filename: string }
  | { kind: 'restore'; filename: string; text: string; preview: DotMarkJsonPreview };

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
  const [obsidianFeedback, setObsidianFeedback] = useState<SettingsFeedback>();
  const [pendingInitialObsidian, setPendingInitialObsidian] = useState<PendingInitialObsidianSync>();
  const configureTriggerRef = useRef<HTMLButtonElement>(null);

  const [backupBusy, setBackupBusy] = useState(false);
  const [cleanupBusy, setCleanupBusy] = useState(false);
  const [backupFeedback, setBackupFeedback] = useState<SettingsFeedback>();
  const [pendingAction, setPendingAction] = useState<PendingBoardBackupAction>();
  const boardBackupInputRef = useRef<HTMLInputElement>(null);

  const actionBusy = backupBusy || cleanupBusy;

  function jsonTransferError(error: unknown): string {
    const code = error instanceof Error ? error.message : '';
    return code === 'UNSUPPORTED_VERSION' ? t.transferUnsupportedVersion
      : code === 'INVALID_JSON' || code === 'INVALID_FORMAT' ? t.transferInvalidJson
      : t.transferFailed;
  }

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
    if (!modalOpen || pendingInitialObsidian) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.preventDefault();
        setModalOpen(false);
        configureTriggerRef.current?.focus();
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [modalOpen, pendingInitialObsidian]);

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
        downloadTextFile(backup.json, 'application/json', backupFilename);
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
      setBackupFeedback({ kind: 'error', text: jsonTransferError(error) });
    }
  }

  async function handleConfirmAction() {
    const action = pendingAction;
    if (!action) return;

    setBackupBusy(true);
    setBackupFeedback(undefined);
    try {
      if (action.kind === 'backup') {
        const snapshot = await exportDotMarkJson({ includePreferences: true, includeNotes: true });
        downloadTextFile(JSON.stringify(snapshot, null, 2), 'application/json', action.filename);
        setBackupFeedback({
          kind: 'ok',
          text: t.backupExported(snapshot.items.length, snapshot.projects.length, snapshot.notes.length),
        });
        return;
      }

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
      setBackupFeedback({
        kind: 'error',
        text: action.kind === 'backup' ? t.transferFailed : jsonTransferError(error),
      });
    } finally {
      setBackupBusy(false);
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
    }
  })() : undefined;

  const initialObsidianOptions: readonly SyncChoiceOption<ObsidianInitialSyncMode>[] = pendingInitialObsidian ? [
    {
      value: 'merge',
      title: t.obsidianInitialMergeTitle,
      description: t.obsidianInitialMergeDesc,
    },
    {
      value: 'vault',
      title: t.obsidianInitialVaultTitle,
      badge: t.obsidianInitialCounts(
        pendingInitialObsidian.context.vaultCounts.projects,
        pendingInitialObsidian.context.vaultCounts.items,
        pendingInitialObsidian.context.vaultCounts.notes,
      ),
      description: t.obsidianInitialVaultDesc(
        pendingInitialObsidian.context.localCounts.items,
        pendingInitialObsidian.context.localCounts.projects,
      ),
    },
    {
      value: 'local',
      title: t.obsidianInitialLocalTitle,
      badge: t.obsidianInitialCounts(
        pendingInitialObsidian.context.localCounts.projects,
        pendingInitialObsidian.context.localCounts.items,
        pendingInitialObsidian.context.localCounts.notes,
      ),
      description: t.obsidianInitialLocalDesc(
        pendingInitialObsidian.context.vaultCounts.items,
        pendingInitialObsidian.context.vaultCounts.projects,
      ),
    },
  ] : [];

  const initialObsidianNotice: SyncChoiceNotice | undefined = pendingInitialObsidian
    ? pendingInitialObsidian.mode === 'merge'
      ? { kind: 'info', text: t.obsidianInitialMergeNote }
      : {
          kind: 'warning',
          lead: t.obsidianInitialOverwriteWarning(pendingInitialObsidian.mode),
          body: t.obsidianInitialBackupNotice(pendingInitialObsidian.backupFilename, pendingInitialObsidian.mode),
          hint: t.confirmBrowserDownloadHint,
        }
    : undefined;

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

    <SettingsBoardCleanup
      locale={locale}
      settings={settings}
      disabled={backupBusy}
      onBusyChange={setCleanupBusy}
    />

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

    <SyncChoiceModal
      open={Boolean(pendingInitialObsidian)}
      testId="initial-obsidian-sync-modal"
      titleId="initial-obsidian-sync-title"
      radioName="initial-obsidian-sync-mode"
      title={t.obsidianInitialTitle}
      titleBadge={pendingInitialObsidian?.context.isLegacyVault ? t.obsidianInitialLegacyBadge : undefined}
      description={t.obsidianInitialDescription}
      options={initialObsidianOptions}
      selected={pendingInitialObsidian?.mode ?? 'merge'}
      notice={initialObsidianNotice}
      confirmLabel={obsidianBusy
        ? t.obsidianExporting
        : pendingInitialObsidian?.mode === 'merge'
          ? t.obsidianInitialConfirmMerge
          : t.obsidianInitialConfirmOverwrite}
      cancelLabel={t.cancel}
      closeLabel={t.close}
      busy={obsidianBusy}
      onSelect={mode => setPendingInitialObsidian(curr => curr ? { ...curr, mode } : curr)}
      onConfirm={() => void handleConfirmInitialObsidianSync()}
      onCancel={() => {
        if (!obsidianBusy) setPendingInitialObsidian(undefined);
      }}
    />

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
