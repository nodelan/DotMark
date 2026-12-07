import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import type { Language, Settings } from '../core/db/types';
import {
  buildObsidianNewUri, chooseObsidianVault, disconnectObsidianVault, exportObsidianZip, exportToObsidianDirectory,
  getObsidianVaultState, reauthorizeObsidianVault, saveObsidianSubdir, type ObsidianVaultState,
} from '../core/sync/obsidian';
import { exportDotMarkJson, importDotMarkJson } from '../core/sync/transfer';
import { settingsMessages } from './board-messages';
import { dateStamp, downloadBlob } from './settings-collection';

type SyncTab = 'obsidian' | 'git' | 'webdav';
type Feedback = { kind: 'ok' | 'error'; text: string };

export function SettingsDataManagement({ locale, settings }: { locale: Language; settings?: Settings }) {
  const t = settingsMessages[locale];
  const [modalOpen, setModalOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<SyncTab>('obsidian');
  const [vaultState, setVaultState] = useState<ObsidianVaultState>({
    supported: false, connected: false, subdir: 'DotMark',
  });
  const [subdirInput, setSubdirInput] = useState('DotMark');
  const [obsidianBusy, setObsidianBusy] = useState(false);
  const [obsidianFeedback, setObsidianFeedback] = useState<Feedback>();
  const configureTriggerRef = useRef<HTMLButtonElement>(null);

  const [backupBusy, setBackupBusy] = useState(false);
  const [backupFeedback, setBackupFeedback] = useState<Feedback>();
  const backupInputRef = useRef<HTMLInputElement>(null);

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
    if (!modalOpen) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.preventDefault();
        setModalOpen(false);
        configureTriggerRef.current?.focus();
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [modalOpen]);

  function closeModal() {
    setModalOpen(false);
    configureTriggerRef.current?.focus();
  }

  async function handleChooseVault() {
    setObsidianBusy(true);
    setObsidianFeedback(undefined);
    try {
      const next = await chooseObsidianVault();
      setVaultState(next);
      setSubdirInput(next.subdir);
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
    setObsidianFeedback(undefined);
  }

  async function commitSubdir(): Promise<string> {
    const saved = await saveObsidianSubdir(subdirInput);
    setSubdirInput(saved);
    setVaultState(prev => ({ ...prev, subdir: saved }));
    return saved;
  }

  async function handleExportVault() {
    setObsidianBusy(true);
    setObsidianFeedback(undefined);
    try {
      const subdir = await commitSubdir();
      const result = await exportToObsidianDirectory(undefined, subdir);
      if (result.status === 'permission-needed') {
        const refreshed = await getObsidianVaultState();
        setVaultState(refreshed);
        setObsidianFeedback({ kind: 'error', text: t.obsidianNeedsReauth(refreshed.vaultName ?? '') });
        return;
      }
      setObsidianFeedback({
        kind: 'ok',
        text: t.obsidianExportSummary(result.created, result.updated, result.moved, result.unchanged),
      });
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

  async function handleBackupExport() {
    setBackupBusy(true);
    setBackupFeedback(undefined);
    try {
      const snapshot = await exportDotMarkJson({ includePreferences: true });
      const blob = new Blob([JSON.stringify(snapshot, null, 2)], { type: 'application/json' });
      downloadBlob(blob, `dotmark-backup-${dateStamp()}.dotmark.json`);
      setBackupFeedback({ kind: 'ok', text: t.backupExported(snapshot.items.length, snapshot.projects.length) });
    } catch {
      setBackupFeedback({ kind: 'error', text: t.transferFailed });
    } finally {
      setBackupBusy(false);
    }
  }

  async function handleBackupImport(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    setBackupBusy(true);
    setBackupFeedback(undefined);
    try {
      const result = await importDotMarkJson(await file.text());
      const base = t.importSummary(result.itemsAdded, result.itemsUpdated, result.itemsSkipped, result.projectsAdded);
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
    }
  }

  const vaultStatusText = !vaultState.connected
    ? t.obsidianNotConnected
    : vaultState.permission === 'granted'
      ? t.obsidianConnected(vaultState.vaultName ?? '')
      : t.obsidianNeedsReauth(vaultState.vaultName ?? '');

  const obsidianQuickUri = buildObsidianNewUri({
    vault: vaultState.vaultName,
    file: `${vaultState.subdir}/DotMark Index`,
    content: `# DotMark\n\nExported from DotMark (${dateStamp()}).\n`,
  });

  return <section className="settings-card liquid-glass-card" aria-labelledby="settings-data">
    <div className="settings-section-heading"><h2 id="settings-data">{t.dataManagement}</h2></div>
    <div className="settings-rows">
      <div className="settings-row">
        <div className="settings-row-copy">
          <span>{t.syncMethods}</span>
          <p>{vaultState.connected ? vaultStatusText : t.syncMethodsDescription}</p>
        </div>
        <div className="settings-actions">
          <button ref={configureTriggerRef} className="settings-button" type="button"
            onClick={() => setModalOpen(true)}>{t.configure}</button>
        </div>
      </div>

      <div className="settings-row">
        <div className="settings-row-copy">
          <span>{t.archiveCleanup}</span>
          <p>{t.archiveCleanupDescription}</p>
        </div>
        <div className="settings-actions">
          <select className="settings-period" aria-label={t.archiveCleanup} value={settings?.archiveCleanDays ?? 30} disabled>
            {[7, 30, 90].map(days => <option value={days} key={days}>{t.days(days)}</option>)}
          </select>
          <button className="settings-button" type="button" disabled>{t.clearNow}</button>
        </div>
      </div>

      <div className="settings-row">
        <div className="settings-row-copy">
          <span>{t.readCleanup}</span>
          <p>{t.readCleanupDescription}</p>
        </div>
        <div className="settings-actions">
          <select className="settings-period" aria-label={t.readCleanup} value={settings?.readCleanDays ?? 90} disabled>
            {[30, 90, 180].map(days => <option value={days} key={days}>{t.days(days)}</option>)}
          </select>
          <input className="settings-switch" type="checkbox" role="switch" aria-label={t.readCleanup} disabled />
        </div>
      </div>

      <div className="settings-row">
        <div className="settings-row-copy">
          <span>{t.backup}</span>
          <p>{t.backupDescription}</p>
        </div>
        <div className="settings-actions">
          <input ref={backupInputRef} className="settings-sr-only" type="file" accept=".json,application/json"
            aria-label={t.backup} onChange={event => void handleBackupImport(event)} />
          <button className="settings-button" type="button" disabled={backupBusy}
            onClick={() => backupInputRef.current?.click()}>{t.importJson}</button>
          <button className="settings-button" type="button" disabled={backupBusy}
            onClick={() => void handleBackupExport()}>{t.exportJson}</button>
        </div>
      </div>
      {backupFeedback && <p className={`settings-feedback ${backupFeedback.kind === 'error' ? 'settings-error' : 'settings-muted'}`}
        role={backupFeedback.kind === 'error' ? 'alert' : 'status'}>{backupFeedback.text}</p>}

      <div className="settings-row">
        <div className="settings-row-copy">
          <span>{t.clearAll}</span>
          <p>{t.clearAllDescription}</p>
        </div>
        <div className="settings-actions">
          <button className="settings-button settings-danger" type="button" disabled>{t.clearAll}</button>
        </div>
      </div>

      <div className="settings-row">
        <div className="settings-row-copy">
          <span>{t.reset}</span>
          <p>{t.resetDescription}</p>
        </div>
        <div className="settings-actions">
          <button className="settings-button settings-danger" type="button" disabled>{t.reset}</button>
        </div>
      </div>
    </div>

    {modalOpen && <div className="settings-modal-backdrop" role="presentation"
      onClick={event => { if (event.target === event.currentTarget) closeModal(); }}>
      <div className="settings-modal" role="dialog" aria-modal="true" aria-labelledby="sync-methods-modal-title">
        <div className="settings-section-heading">
          <h3 id="sync-methods-modal-title">{t.syncMethodsTitle}</h3>
          <button className="settings-button" type="button" onClick={closeModal}>{t.close}</button>
        </div>

        <div className="settings-segments" role="tablist" aria-label={t.syncMethodsTitle}>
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
  </section>;
}
