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
import { useBusyFeedbackTask } from './library-hooks';
import { SettingsBackupCard } from './settings-backup-card';
import { SettingsBoardCleanup } from './settings-cleanup';
import {
  SettingsFeedbackLine, SettingsInsetCard, SettingsModalShell, SettingsRow, SyncChoiceModal,
  type SyncChoiceNotice, type SyncChoiceOption,
} from './settings-confirm-modal';
import { dateStamp, dateTimeStamp, downloadBlob, downloadTextFile, previewDotMarkJsonFile } from './settings-transfer-helpers';

type SyncTab = 'obsidian' | 'git' | 'webdav';
type ObsidianSyncResult = Awaited<ReturnType<typeof exportToObsidianDirectory>>;
type PendingInitialObsidianSync = { context: ObsidianInitialSyncContext; mode: ObsidianInitialSyncMode; backupFilename: string };

export function SettingsProjectBoards({ locale, settings }: { locale: Language; settings?: Settings }) {
  const t = settingsMessages[locale];
  const configureTriggerRef = useRef<HTMLButtonElement>(null);
  const initialSyncTriggerRef = useRef<HTMLButtonElement>(null);
  const chooseVaultRef = useRef<HTMLButtonElement>(null);
  const { busy: obsidianBusy, mountedRef, feedback: obsidianFeedback, setFeedback: setObsidianFeedback, run: runTask } = useBusyFeedbackTask();
  const [modalOpen, setModalOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<SyncTab>('obsidian');
  const [vaultState, setVaultState] = useState<ObsidianVaultState>(() => ({ supported: supportsDirectoryPicker(), connected: false, subdir: 'DotMark' }));
  const [subdirInput, setSubdirInput] = useState('DotMark');
  const [pendingInitialObsidian, setPendingInitialObsidian] = useState<PendingInitialObsidianSync>();
  const [backupBusy, setBackupBusy] = useState(false);
  const [cleanupBusy, setCleanupBusy] = useState(false);

  const jsonTransferError = (error: unknown) => {
    const code = error instanceof Error ? error.message : '';
    return code === 'UNSUPPORTED_VERSION' ? t.transferUnsupportedVersion
      : code === 'INVALID_JSON' || code === 'INVALID_FORMAT' ? t.transferInvalidJson : t.transferFailed;
  };

  useEffect(() => {
    let alive = true;
    void getObsidianVaultState().then(state => { if (alive) { setVaultState(state); setSubdirInput(state.subdir); } }, () => {});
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
      setPendingInitialObsidian({ context, mode: 'merge', backupFilename: `dotmark-pre-obsidian-sync-${dateTimeStamp()}.dotmark.json` });
      return;
    }
    const result = await exportToObsidianDirectory(undefined, subdir, { source: 'manual' });
    if (!mountedRef.current) return;
    const refreshed = await getObsidianVaultState();
    if (mountedRef.current) applyObsidianSyncResult(result, refreshed, subdir);
  }

  function handleConfirmInitialObsidianSync() {
    if (!pendingInitialObsidian) return;
    const { context, mode, backupFilename } = pendingInitialObsidian;
    void runObsidianTask(async () => {
      if (mode === 'vault' || mode === 'local') {
        const backup = await buildPreObsidianSyncBackup(mode, context);
        if (!mountedRef.current) return;
        downloadTextFile(backup.json, 'application/json', backupFilename);
      }
      const result = await runInitialObsidianSync(mode, undefined, context.subdir);
      if (!mountedRef.current) return;
      const refreshed = await getObsidianVaultState();
      if (!mountedRef.current) return;
      setPendingInitialObsidian(undefined);
      applyObsidianSyncResult(result, refreshed, context.subdir, mode === 'merge' ? undefined : t.obsidianInitialDoneBackup(mode, backupFilename));
    });
  }

  const handleChooseVault = (trigger: HTMLButtonElement) => {
    initialSyncTriggerRef.current = trigger;
    void runObsidianTask(async () => {
      const next = await chooseObsidianVault();
      if (!mountedRef.current) return;
      setVaultState(next);
      setSubdirInput(next.subdir);
      if (next.connected && next.permission === 'granted') await runOrPromptObsidianSync(next.subdir);
    }, true);
  };

  const handleReauthorize = () => void runObsidianTask(async () => {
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
    void runObsidianTask(async () => { const subdir = await commitSubdir(); if (mountedRef.current) await runOrPromptObsidianSync(subdir); });
  };

  const handleExportZip = () => void runObsidianTask(async () => {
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

  const vaultStatusText = !vaultState.connected ? t.obsidianNotConnected
    : vaultState.permission === 'granted' ? t.obsidianConnected(vaultState.vaultName ?? '') : t.obsidianNeedsReauth(vaultState.vaultName ?? '');
  const boardSyncBadge = !vaultState.connected ? t.boardSyncNotConnected
    : vaultState.permission === 'granted' ? t.boardSyncConnected : t.boardSyncNeedsReauth;
  const obsidianQuickUri = buildObsidianOpenUri({ vault: vaultState.vaultName, file: `${vaultState.subdir}/${OBSIDIAN_INDEX_FILE}` });
  const upcomingTabs = { git: { title: t.gitTab, description: t.gitDescription }, webdav: { title: t.webdavTab, description: t.webdavDescription } };

  return (
    <section className="settings-card liquid-glass-card" aria-labelledby="settings-boards">
      <div className="settings-section-heading">
        <div className="settings-row-copy"><h2 id="settings-boards">{t.projectBoardsSection}</h2><p>{t.projectBoardsSectionDescription}</p></div>
      </div>

      <SettingsInsetCard
        testId="board-sync-card" icon="folder" title={t.boardSync}
        badge={boardSyncBadge} badgeActive={Boolean(vaultState.connected && vaultState.permission === 'granted')}
      >
        <SettingsRow description={vaultState.connected ? vaultStatusText : t.boardSyncDescription}>
          <button ref={configureTriggerRef} className="settings-button" type="button" disabled={backupBusy} onClick={() => setModalOpen(true)}>{t.configure}</button>
        </SettingsRow>
        {vaultState.lastSync && (
          <p className="settings-meta-line">{t.boardSyncLastSynced(new Date(vaultState.lastSync.at).toLocaleString(locale), `${vaultState.lastSync.vaultName} / ${vaultState.lastSync.subdir}`)}</p>
        )}
      </SettingsInsetCard>

      <SettingsBackupCard
        locale={locale} testId="backup-boards" icon="description" title={t.boardBackupTitle}
        description={t.boardBackupDescription} accept=".json,.dotmark.json,application/json"
        inputLabel={t.restoreBoardBackupAria} disabled={cleanupBusy || modalOpen} onBusyChange={busy => { if (mountedRef.current) setBackupBusy(busy); }}
        backup={{
          filename: () => `dotmark-boards-backup-${dateStamp()}.dotmark.json`,
          title: t.confirmBackupBoardsTitle, description: t.confirmBackupBoardsDescription,
          run: async filename => {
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
            const r = await importDotMarkJson(text);
            const base = t.importSummary(r.itemsRestored, r.projectsRestored, r.notesRestored, r.clearedItems, r.clearedProjects, r.clearedNotes);
            return r.preferencesApplied ? `${base}${t.importPreferencesApplied}` : base;
          },
          error: jsonTransferError,
        }}
      />

      <SettingsBoardCleanup locale={locale} settings={settings} disabled={backupBusy} onBusyChange={busy => { if (mountedRef.current) setCleanupBusy(busy); }} />

      <SettingsModalShell open={modalOpen} title={t.boardSync} titleId="sync-methods-modal-title" closeLabel={t.close}
        busy={obsidianBusy} escapeDisabled={Boolean(pendingInitialObsidian)} returnFocusRef={configureTriggerRef} onClose={() => setModalOpen(false)}>
        <div className="settings-segments" role="tablist" aria-label={t.boardSync}>
          {([['obsidian', t.obsidianTab], ['git', t.gitTab], ['webdav', t.webdavTab]] as const).map(([tab, label]) => (
            <button key={tab} type="button" role="tab" aria-selected={activeTab === tab} aria-pressed={activeTab === tab} onClick={() => setActiveTab(tab)}>{label}</button>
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
          <div className="settings-inset" role="tabpanel">
            <div className="settings-inset-header"><h4>{upcomingTabs[activeTab].title}</h4><span className="settings-status">{t.phase2Badge}</span></div>
            <p className="settings-meta-line">{upcomingTabs[activeTab].description}</p>
          </div>
        )}
      </SettingsModalShell>

      <SyncChoiceModal
        open={Boolean(pendingInitialObsidian)} testId="initial-obsidian-sync-modal" titleId="initial-obsidian-sync-title"
        radioName="initial-obsidian-sync-mode" title={t.obsidianInitialTitle}
        titleBadge={pendingInitialObsidian?.context.isLegacyVault ? t.obsidianInitialLegacyBadge : undefined}
        description={t.obsidianInitialDescription} options={initialObsidianOptions}
        selected={pendingInitialObsidian?.mode ?? 'merge'} notice={initialObsidianNotice}
        confirmLabel={obsidianBusy ? t.obsidianExporting
          : pendingInitialObsidian?.mode === 'merge' ? t.obsidianInitialConfirmMerge : t.obsidianInitialConfirmOverwrite}
        cancelLabel={t.cancel} closeLabel={t.close} busy={obsidianBusy} returnFocusRef={initialSyncTriggerRef}
        onSelect={mode => setPendingInitialObsidian(curr => curr ? { ...curr, mode } : curr)}
        onConfirm={handleConfirmInitialObsidianSync} onCancel={() => { if (!obsidianBusy) setPendingInitialObsidian(undefined); }}
      />
    </section>
  );
}
