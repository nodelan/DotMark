import { useEffect, useRef, useState } from 'react';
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
import { SettingsBackupCard } from './settings-backup-card';
import { SettingsBoardCleanup } from './settings-cleanup';
import {
  SettingsModalShell, SyncChoiceModal, type SyncChoiceNotice, type SyncChoiceOption,
} from './settings-confirm-modal';
import {
  dateStamp, dateTimeStamp, downloadBlob, downloadTextFile, previewDotMarkJsonFile,
  type SettingsFeedback,
} from './settings-transfer-helpers';

type SyncTab = 'obsidian' | 'git' | 'webdav';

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
  const initialSyncTriggerRef = useRef<HTMLButtonElement>(null);
  const chooseVaultRef = useRef<HTMLButtonElement>(null);
  const mountedRef = useRef(true);

  const [backupBusy, setBackupBusy] = useState(false);
  const [cleanupBusy, setCleanupBusy] = useState(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);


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
    if (!mountedRef.current) return;
    if (context.needsChoice) {
      setPendingInitialObsidian({
        context,
        mode: 'merge',
        backupFilename: `dotmark-pre-obsidian-sync-${dateTimeStamp()}.dotmark.json`,
      });
      return;
    }
    const result = await exportToObsidianDirectory(undefined, subdir, { source: 'manual' });
    if (!mountedRef.current) return;
    const refreshed = await getObsidianVaultState();
    if (!mountedRef.current) return;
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
        if (!mountedRef.current) return;
        downloadTextFile(backup.json, 'application/json', backupFilename);
      }
      const result = await runInitialObsidianSync(mode, undefined, context.subdir);
      if (!mountedRef.current) return;
      const refreshed = await getObsidianVaultState();
      if (!mountedRef.current) return;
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
      if (mountedRef.current) setObsidianFeedback({ kind: 'error', text: t.obsidianExportFailed });
    } finally {
      if (mountedRef.current) setObsidianBusy(false);
    }
  }

  async function handleChooseVault(trigger: HTMLButtonElement) {
    initialSyncTriggerRef.current = trigger;
    setObsidianBusy(true);
    setObsidianFeedback(undefined);
    try {
      const next = await chooseObsidianVault();
      if (!mountedRef.current) return;
      setVaultState(next);
      setSubdirInput(next.subdir);
      if (next.connected && next.permission === 'granted') {
        await runOrPromptObsidianSync(next.subdir);
      }
    } catch (error) {
      if (mountedRef.current && !(error instanceof DOMException && error.name === 'AbortError')) {
        setObsidianFeedback({ kind: 'error', text: t.obsidianExportFailed });
      }
    } finally {
      if (mountedRef.current) setObsidianBusy(false);
    }
  }

  async function handleReauthorize() {
    setObsidianBusy(true);
    setObsidianFeedback(undefined);
    try {
      const next = await reauthorizeObsidianVault();
      if (!mountedRef.current) return;
      setVaultState(next);
      if (next.connected && next.permission === 'granted') {
        initialSyncTriggerRef.current = chooseVaultRef.current;
        await runOrPromptObsidianSync(next.subdir);
      }
    } catch {
      if (mountedRef.current) setObsidianFeedback({ kind: 'error', text: t.obsidianExportFailed });
    } finally {
      if (mountedRef.current) setObsidianBusy(false);
    }
  }

  async function handleDisconnect() {
    await disconnectObsidianVault();
    if (!mountedRef.current) return;
    const next = await getObsidianVaultState();
    if (!mountedRef.current) return;
    setVaultState(next);
    setPendingInitialObsidian(undefined);
    setObsidianFeedback(undefined);
  }

  async function commitSubdir(): Promise<string> {
    const previous = vaultState.subdir;
    const saved = await saveObsidianSubdir(subdirInput);
    if (!mountedRef.current) return saved;
    setSubdirInput(saved);
    setVaultState(prev => ({ ...prev, subdir: saved }));
    if (saved !== previous && vaultState.connected && vaultState.permission === 'granted') {
      scheduleObsidianAutoSync({ delayMs: 150, subdir: saved });
    }
    return saved;
  }

  async function handleExportVault(trigger: HTMLButtonElement) {
    initialSyncTriggerRef.current = trigger;
    setObsidianBusy(true);
    setObsidianFeedback(undefined);
    try {
      const subdir = await commitSubdir();
      if (!mountedRef.current) return;
      await runOrPromptObsidianSync(subdir);
    } catch {
      if (mountedRef.current) setObsidianFeedback({ kind: 'error', text: t.obsidianExportFailed });
    } finally {
      if (mountedRef.current) setObsidianBusy(false);
    }
  }

  async function handleExportZip() {
    setObsidianBusy(true);
    setObsidianFeedback(undefined);
    try {
      const subdir = await commitSubdir();
      if (!mountedRef.current) return;
      const { blob, fileCount } = await exportObsidianZip(subdir);
      if (!mountedRef.current) return;
      downloadBlob(blob, `dotmark-obsidian-${dateStamp()}.zip`);
      setObsidianFeedback({ kind: 'ok', text: t.obsidianZipSummary(fileCount) });
    } catch {
      if (mountedRef.current) setObsidianFeedback({ kind: 'error', text: t.obsidianExportFailed });
    } finally {
      if (mountedRef.current) setObsidianBusy(false);
    }
  }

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
          <button ref={configureTriggerRef} className="settings-button" type="button" disabled={backupBusy}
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

    <SettingsBackupCard
      locale={locale}
      testId="backup-boards"
      icon="description"
      title={t.boardBackupTitle}
      description={t.boardBackupDescription}
      accept=".json,.dotmark.json,application/json"
      inputLabel={t.restoreBoardBackupAria}
      disabled={cleanupBusy || modalOpen}
      onBusyChange={busy => { if (mountedRef.current) setBackupBusy(busy); }}
      backup={{
        filename: () => `dotmark-boards-backup-${dateStamp()}.dotmark.json`,
        title: t.confirmBackupBoardsTitle,
        description: t.confirmBackupBoardsDescription,
        run: async filename => {
          const snapshot = await exportDotMarkJson({ includePreferences: true, includeNotes: true });
          if (mountedRef.current) {
            downloadTextFile(JSON.stringify(snapshot, null, 2), 'application/json', filename);
          }
          return t.backupExported(snapshot.items.length, snapshot.projects.length, snapshot.notes.length);
        },
      }}
      restore={{
        parse: previewDotMarkJsonFile,
        title: t.confirmRestoreBoardsTitle,
        description: t.confirmRestoreBoardsDescription,
        warning: () => ({
          lead: t.confirmRestoreBoardsWarningLead,
          body: t.confirmRestoreBoardsWarningBody,
        }),
        danger: true,
        details: preview => [
          t.confirmBoardsSummary(preview.projectCount, preview.itemCount, preview.noteCount),
          preview.hasPreferences ? t.confirmIncludesPreferences : t.confirmNoPreferences,
        ],
        run: async text => {
          const result = await importDotMarkJson(text);
          const base = t.importSummary(
            result.itemsRestored, result.projectsRestored, result.notesRestored,
            result.clearedItems, result.clearedProjects, result.clearedNotes,
          );
          return result.preferencesApplied ? `${base}${t.importPreferencesApplied}` : base;
        },
        error: jsonTransferError,
      }}
    />

    <SettingsBoardCleanup
      locale={locale}
      settings={settings}
      disabled={backupBusy}
      onBusyChange={busy => { if (mountedRef.current) setCleanupBusy(busy); }}
    />

    <SettingsModalShell
      open={modalOpen}
      title={t.boardSync}
      titleId="sync-methods-modal-title"
      closeLabel={t.close}
      busy={obsidianBusy}
      escapeDisabled={Boolean(pendingInitialObsidian)}
      returnFocusRef={configureTriggerRef}
      onClose={() => setModalOpen(false)}
    >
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
              <button ref={chooseVaultRef} className="settings-button" type="button" disabled={obsidianBusy || !vaultState.supported}
                onClick={event => void handleChooseVault(event.currentTarget)}>{t.obsidianChooseVault}</button>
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
            onClick={event => void handleExportVault(event.currentTarget)}>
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
    </SettingsModalShell>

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
      returnFocusRef={initialSyncTriggerRef}
      onSelect={mode => setPendingInitialObsidian(curr => curr ? { ...curr, mode } : curr)}
      onConfirm={() => void handleConfirmInitialObsidianSync()}
      onCancel={() => {
        if (!obsidianBusy) setPendingInitialObsidian(undefined);
      }}
    />
  </section>;
}
