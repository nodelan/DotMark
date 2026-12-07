import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import type { Language, Settings } from '../core/db/types';
import {
  buildObsidianOpenUri, chooseObsidianVault, disconnectObsidianVault, exportObsidianZip, exportToObsidianDirectory,
  getObsidianVaultState, OBSIDIAN_INDEX_FILE, reauthorizeObsidianVault, saveObsidianSubdir, scheduleObsidianAutoSync,
  type ObsidianVaultState,
} from '../core/sync/obsidian';
import { exportDotMarkJson, importDotMarkJson } from '../core/sync/transfer';
import { settingsMessages } from './board-messages';
import { PopupIcon } from './popup-parts';
import { SettingsConfirmModal } from './settings-confirm-modal';
import {
  dateStamp, downloadBlob, previewDotMarkJsonFile, type DotMarkJsonPreview,
} from './settings-transfer-helpers';

type SyncTab = 'obsidian' | 'git' | 'webdav';
type Feedback = { kind: 'ok' | 'error'; text: string };

type PendingBoardsAction =
  | { kind: 'export'; filename: string }
  | { kind: 'backup'; filename: string }
  | { kind: 'import'; filename: string; text: string; preview: DotMarkJsonPreview }
  | { kind: 'restore'; filename: string; text: string; preview: DotMarkJsonPreview };

export function SettingsProjectBoards({ locale, settings }: { locale: Language; settings?: Settings }) {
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

  const [transferBusy, setTransferBusy] = useState(false);
  const [transferFeedback, setTransferFeedback] = useState<Feedback>();
  const [backupBusy, setBackupBusy] = useState(false);
  const [backupFeedback, setBackupFeedback] = useState<Feedback>();
  const [pendingAction, setPendingAction] = useState<PendingBoardsAction>();
  const boardTransferInputRef = useRef<HTMLInputElement>(null);
  const boardBackupInputRef = useRef<HTMLInputElement>(null);

  const actionBusy = transferBusy || backupBusy;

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
      if (next.connected && next.permission === 'granted') {
        const result = await exportToObsidianDirectory(undefined, next.subdir, { source: 'manual' });
        const refreshed = await getObsidianVaultState();
        setVaultState(refreshed);
        if (result.status === 'exported') {
          setObsidianFeedback({
            kind: 'ok',
            text: t.obsidianExportSummary(result.created, result.updated, result.moved, result.unchanged),
          });
        } else if (result.status === 'busy') {
          setObsidianFeedback({ kind: 'ok', text: t.obsidianSyncBusy });
          scheduleObsidianAutoSync({ delayMs: 500 });
        }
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
        const result = await exportToObsidianDirectory(undefined, next.subdir, { source: 'manual' });
        const refreshed = await getObsidianVaultState();
        setVaultState(refreshed);
        if (result.status === 'exported') {
          setObsidianFeedback({
            kind: 'ok',
            text: t.obsidianExportSummary(result.created, result.updated, result.moved, result.unchanged),
          });
        } else if (result.status === 'busy') {
          setObsidianFeedback({ kind: 'ok', text: t.obsidianSyncBusy });
          scheduleObsidianAutoSync({ delayMs: 500 });
        }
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
      const result = await exportToObsidianDirectory(undefined, subdir);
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

  function openExportConfirm(kind: 'export' | 'backup') {
    if (kind === 'export') {
      setTransferFeedback(undefined);
      setPendingAction({ kind: 'export', filename: `dotmark-boards-${dateStamp()}.dotmark.json` });
    } else {
      setBackupFeedback(undefined);
      setPendingAction({ kind: 'backup', filename: `dotmark-boards-backup-${dateStamp()}.dotmark.json` });
    }
  }

  async function handleBoardsFileSelected(kind: 'import' | 'restore', event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    const setFeedback = kind === 'import' ? setTransferFeedback : setBackupFeedback;
    setFeedback(undefined);
    try {
      const text = await file.text();
      const parsed = previewDotMarkJsonFile(text);
      setPendingAction({ kind, filename: file.name, text, preview: parsed });
    } catch (error) {
      const code = error instanceof Error ? error.message : '';
      const text = code === 'UNSUPPORTED_VERSION' ? t.transferUnsupportedVersion
        : code === 'INVALID_JSON' || code === 'INVALID_FORMAT' ? t.transferInvalidJson
        : t.transferFailed;
      setFeedback({ kind: 'error', text });
    }
  }

  async function handleConfirmAction() {
    const action = pendingAction;
    if (!action) return;

    if (action.kind === 'export' || action.kind === 'backup') {
      const setBusy = action.kind === 'export' ? setTransferBusy : setBackupBusy;
      const setFeedback = action.kind === 'export' ? setTransferFeedback : setBackupFeedback;
      setBusy(true);
      setFeedback(undefined);
      try {
        const snapshot = action.kind === 'backup'
          ? await exportDotMarkJson({ includePreferences: true, includeNotes: true })
          : await exportDotMarkJson();
        const blob = new Blob([JSON.stringify(snapshot, null, 2)], { type: 'application/json' });
        downloadBlob(blob, action.filename);
        setFeedback({
          kind: 'ok',
          text: action.kind === 'backup'
            ? t.backupExported(snapshot.items.length, snapshot.projects.length, snapshot.notes.length)
            : t.jsonExported(snapshot.items.length, snapshot.projects.length, snapshot.notes.length),
        });
      } catch {
        setFeedback({ kind: 'error', text: t.transferFailed });
      } finally {
        setBusy(false);
        setPendingAction(undefined);
      }
      return;
    }

    const setBusy = action.kind === 'import' ? setTransferBusy : setBackupBusy;
    const setFeedback = action.kind === 'import' ? setTransferFeedback : setBackupFeedback;
    setBusy(true);
    setFeedback(undefined);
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
      setFeedback({
        kind: 'ok',
        text: result.preferencesApplied ? `${base}${t.importPreferencesApplied}` : base,
      });
    } catch (error) {
      const code = error instanceof Error ? error.message : '';
      const text = code === 'UNSUPPORTED_VERSION' ? t.transferUnsupportedVersion
        : code === 'INVALID_JSON' || code === 'INVALID_FORMAT' ? t.transferInvalidJson
        : t.transferFailed;
      setFeedback({ kind: 'error', text });
    } finally {
      setBusy(false);
      setPendingAction(undefined);
    }
  }

  const confirmModalCopy = pendingAction ? (() => {
    switch (pendingAction.kind) {
      case 'export':
        return {
          title: t.confirmExportBoardsTitle,
          description: t.confirmExportBoardsDescription,
          details: [t.confirmTargetFile(pendingAction.filename), t.confirmBrowserDownloadHint],
          confirmLabel: actionBusy ? t.transferWorking : t.confirmExportAction,
        };
      case 'backup':
        return {
          title: t.confirmBackupBoardsTitle,
          description: t.confirmBackupBoardsDescription,
          details: [t.confirmTargetFile(pendingAction.filename), t.confirmBrowserDownloadHint],
          confirmLabel: actionBusy ? t.transferWorking : t.confirmBackupAction,
        };
      case 'import':
        return {
          title: t.confirmImportBoardsTitle,
          description: t.confirmImportBoardsDescription,
          details: [
            t.confirmSourceFile(pendingAction.filename),
            t.confirmBoardsSummary(
              pendingAction.preview.projectCount,
              pendingAction.preview.itemCount,
              pendingAction.preview.noteCount,
            ),
            pendingAction.preview.hasPreferences ? t.confirmIncludesPreferences : t.confirmNoPreferences,
          ],
          confirmLabel: actionBusy ? t.transferWorking : t.confirmImportAction,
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

    <div className="settings-inset" data-testid="transfer-boards">
      <div className="settings-inset-header">
        <h3><PopupIcon name="swap_vert" />{t.projectBoardsTransferTitle}</h3>
      </div>
      <input ref={boardTransferInputRef} className="settings-sr-only" type="file" accept=".json,.dotmark.json,application/json"
        aria-label={t.importBoardsAria} onChange={event => void handleBoardsFileSelected('import', event)} />
      <div className="settings-row">
        <div className="settings-row-copy">
          <p>{t.projectBoardsTransferDescription}</p>
        </div>
        <div className="settings-actions">
          <button className="settings-button" type="button" disabled={actionBusy}
            onClick={() => boardTransferInputRef.current?.click()}>{t.importAction}</button>
          <button className="settings-button" type="button" disabled={actionBusy}
            onClick={() => openExportConfirm('export')}>{t.exportAction}</button>
        </div>
      </div>
      {transferFeedback && <p className={`settings-feedback ${transferFeedback.kind === 'error' ? 'settings-error' : 'settings-muted'}`}
        role={transferFeedback.kind === 'error' ? 'alert' : 'status'}>{transferFeedback.text}</p>}
    </div>

    <div className="settings-inset" data-testid="backup-boards">
      <div className="settings-inset-header">
        <h3><PopupIcon name="description" />{t.projectBoardsBackupTitle}</h3>
      </div>
      <input ref={boardBackupInputRef} className="settings-sr-only" type="file" accept=".json,.dotmark.json,application/json"
        aria-label={t.restoreBoardsBackupAria} onChange={event => void handleBoardsFileSelected('restore', event)} />
      <div className="settings-row">
        <div className="settings-row-copy">
          <p>{t.projectBoardsBackupDescription}</p>
        </div>
        <div className="settings-actions">
          <button className="settings-button" type="button" disabled={actionBusy}
            onClick={() => boardBackupInputRef.current?.click()}>{t.restoreBackup}</button>
          <button className="settings-button" type="button" disabled={actionBusy}
            onClick={() => openExportConfirm('backup')}>{t.exportBackup}</button>
        </div>
      </div>
      {backupFeedback && <p className={`settings-feedback ${backupFeedback.kind === 'error' ? 'settings-error' : 'settings-muted'}`}
        role={backupFeedback.kind === 'error' ? 'alert' : 'status'}>{backupFeedback.text}</p>}
    </div>

    <div className="settings-rows settings-cleanup-rows">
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
