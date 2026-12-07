import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import { logDiagnostic } from '../core/db/library';
import type { Language } from '../core/db/types';
import {
  BOOKMARK_PERMISSION, DEFAULT_MANAGED_FOLDER_NAME, defaultBookmarkRoot, getBookmarkSyncConfig,
  getLastBookmarkSync, listBookmarkRootOptions, previewBookmarkSync, runBookmarkSync, saveBookmarkSyncConfig,
} from '../core/sync/bookmarks';
import {
  exportBookmarkHtml, exportDotMarkJson, importBookmarkHtml, importDotMarkJson,
} from '../core/sync/transfer';
import type {
  BookmarkRootOption, BookmarkSyncConfig, BookmarkSyncPreview, BookmarkSyncSummary,
} from '../core/sync/types';
import { settingsMessages } from './board-messages';
import { PopupIcon } from './popup-parts';

export function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  try {
    link.click();
  } finally {
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

export function dateStamp() {
  return new Date().toISOString().slice(0, 10);
}

type Feedback = { kind: 'ok' | 'error'; text: string };

export function SettingsCollection({ locale }: { locale: Language }) {
  const t = settingsMessages[locale];
  const [permitted, setPermitted] = useState<boolean | null>(null);
  const [config, setConfig] = useState<BookmarkSyncConfig>({ folderName: DEFAULT_MANAGED_FOLDER_NAME });
  const [roots, setRoots] = useState<BookmarkRootOption[]>([]);
  const [lastSync, setLastSync] = useState<BookmarkSyncSummary>();
  const [preview, setPreview] = useState<BookmarkSyncPreview>();
  const [bookmarkBusy, setBookmarkBusy] = useState(false);
  const [bookmarkFeedback, setBookmarkFeedback] = useState<Feedback>();

  const [folderModalOpen, setFolderModalOpen] = useState(false);
  const [draftParentId, setDraftParentId] = useState('');
  const [draftFolderName, setDraftFolderName] = useState(DEFAULT_MANAGED_FOLDER_NAME);
  const folderTriggerRef = useRef<HTMLButtonElement>(null);

  const [transferBusy, setTransferBusy] = useState(false);
  const [transferFeedback, setTransferFeedback] = useState<Feedback>();
  const jsonInputRef = useRef<HTMLInputElement>(null);
  const htmlInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let alive = true;
    async function hydrate() {
      const [storedConfig, storedLast] = await Promise.all([getBookmarkSyncConfig(), getLastBookmarkSync()]);
      if (!alive) return;
      setConfig(storedConfig);
      setLastSync(storedLast);
      try {
        const hasPerm = await chrome.permissions?.contains?.(BOOKMARK_PERMISSION) ?? false;
        if (!alive) return;
        setPermitted(hasPerm);
        if (hasPerm && chrome.bookmarks?.getTree) {
          const options = listBookmarkRootOptions(await chrome.bookmarks.getTree());
          if (alive) setRoots(options);
        }
      } catch {
        if (alive) setPermitted(false);
      }
    }
    void hydrate();
    return () => { alive = false; };
  }, []);

  useEffect(() => {
    if (!folderModalOpen) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.preventDefault();
        setFolderModalOpen(false);
        folderTriggerRef.current?.focus();
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [folderModalOpen]);

  async function ensureBookmarkPermission(): Promise<boolean> {
    if (permitted) return true;
    try {
      const granted = await chrome.permissions.request(BOOKMARK_PERMISSION);
      setPermitted(granted);
      if (!granted) {
        setBookmarkFeedback({ kind: 'error', text: t.bookmarkPermissionDenied });
        void logDiagnostic('bookmark-sync', 'permission-denied');
        return false;
      }
      if (chrome.bookmarks?.getTree) {
        setRoots(listBookmarkRootOptions(await chrome.bookmarks.getTree()));
      }
      return true;
    } catch {
      setBookmarkFeedback({ kind: 'error', text: t.bookmarkPermissionDenied });
      void logDiagnostic('bookmark-sync', 'permission-denied');
      return false;
    }
  }

  async function openFolderModal() {
    setBookmarkFeedback(undefined);
    if (!await ensureBookmarkPermission()) return;
    let options = roots;
    if (!options.length && chrome.bookmarks?.getTree) {
      options = listBookmarkRootOptions(await chrome.bookmarks.getTree());
      setRoots(options);
    }
    const currentParent = (config.parentId && options.find(opt => opt.id === config.parentId)?.id)
      ?? defaultBookmarkRoot(options)?.id ?? '';
    setDraftParentId(currentParent);
    setDraftFolderName(config.folderName);
    setFolderModalOpen(true);
  }

  async function saveTargetFolder() {
    const saved = await saveBookmarkSyncConfig({ parentId: draftParentId || undefined, folderName: draftFolderName });
    setConfig(saved);
    setPreview(undefined);
    setFolderModalOpen(false);
    folderTriggerRef.current?.focus();
  }

  async function handlePreview() {
    setBookmarkBusy(true);
    setBookmarkFeedback(undefined);
    try {
      if (!await ensureBookmarkPermission()) return;
      const next = await previewBookmarkSync(chrome.bookmarks, config);
      setPreview(next);
    } catch {
      setBookmarkFeedback({ kind: 'error', text: t.bookmarkSyncFailed });
    } finally {
      setBookmarkBusy(false);
    }
  }

  async function handleSyncNow() {
    setBookmarkBusy(true);
    setBookmarkFeedback(undefined);
    try {
      if (!await ensureBookmarkPermission()) return;
      const summary = await runBookmarkSync(chrome.bookmarks, config);
      setLastSync(summary);
      setPreview(undefined);
      setBookmarkFeedback({
        kind: 'ok',
        text: t.bookmarkSyncDone(summary.pulled, summary.pushed, summary.updated),
      });
    } catch {
      setBookmarkFeedback({ kind: 'error', text: t.bookmarkSyncFailed });
    } finally {
      setBookmarkBusy(false);
    }
  }

  async function handleExportBoards() {
    setTransferBusy(true);
    setTransferFeedback(undefined);
    try {
      const snapshot = await exportDotMarkJson();
      const blob = new Blob([JSON.stringify(snapshot, null, 2)], { type: 'application/json' });
      downloadBlob(blob, `dotmark-boards-${dateStamp()}.dotmark.json`);
      setTransferFeedback({
        kind: 'ok',
        text: t.jsonExported(snapshot.items.length, snapshot.projects.length, snapshot.notes.length),
      });
    } catch {
      setTransferFeedback({ kind: 'error', text: t.transferFailed });
    } finally {
      setTransferBusy(false);
    }
  }

  async function handleExportBookmarksHtml() {
    setTransferBusy(true);
    setTransferFeedback(undefined);
    try {
      const html = await exportBookmarkHtml();
      const count = (html.match(/<DT><A\s/g) ?? []).length;
      const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
      downloadBlob(blob, `dotmark-bookmarks-${dateStamp()}.html`);
      setTransferFeedback({ kind: 'ok', text: t.htmlExported(count) });
    } catch {
      setTransferFeedback({ kind: 'error', text: t.transferFailed });
    } finally {
      setTransferBusy(false);
    }
  }

  async function handleFileImport(kind: 'boards' | 'bookmarks', event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    setTransferBusy(true);
    setTransferFeedback(undefined);
    try {
      const text = await file.text();
      if (kind === 'bookmarks') {
        const result = await importBookmarkHtml(text);
        setTransferFeedback({
          kind: 'ok',
          text: t.htmlImportSummary(result.added, result.updated, result.skipped),
        });
      } else {
        const result = await importDotMarkJson(text);
        const base = t.importSummary(
          result.itemsAdded,
          result.itemsUpdated,
          result.itemsSkipped,
          result.projectsAdded,
          result.notesAdded,
          result.notesUpdated,
        );
        setTransferFeedback({
          kind: 'ok',
          text: result.preferencesApplied ? `${base}${t.importPreferencesApplied}` : base,
        });
      }
    } catch (error) {
      const code = error instanceof Error ? error.message : '';
      const message = code === 'UNSUPPORTED_VERSION' ? t.transferUnsupportedVersion
        : code === 'INVALID_JSON' || code === 'INVALID_FORMAT' ? t.transferInvalidJson
        : code === 'INVALID_HTML' ? t.transferInvalidHtml
        : t.transferFailed;
      setTransferFeedback({ kind: 'error', text: message });
    } finally {
      setTransferBusy(false);
    }
  }

  const resolvedParentTitle = (config.parentId && roots.find(opt => opt.id === config.parentId)?.title)
    ?? defaultBookmarkRoot(roots)?.title;
  const targetDisplay = config.folderName
    ? (resolvedParentTitle ? `${resolvedParentTitle} / ${config.folderName}` : config.folderName)
    : (resolvedParentTitle ?? t.bookmarkRootFolder);
  const statusBadge = permitted === false ? t.bookmarkPermissionNeeded
    : lastSync ? t.bookmarkSynced : t.bookmarkReady;
  const diffEntries = preview ? [...preview.pullFromChrome, ...preview.pushToChrome, ...preview.updated] : [];

  return <section className="settings-card liquid-glass-card" aria-labelledby="settings-collection">
    <div className="settings-section-heading">
      <div className="settings-row-copy"><h2 id="settings-collection">{t.collection}</h2><p>{t.collectionDescription}</p></div>
    </div>

    <div className="settings-inset" data-testid="bookmark-sync-card">
      <div className="settings-inset-header">
        <h3><PopupIcon name="bookmark" />{t.bookmarkSync}</h3>
        <span className="settings-status">{statusBadge}</span>
      </div>
      <div className="settings-row">
        <div className="settings-row-copy">
          <span>{t.bookmarkSyncDescription}</span>
          <p>{t.bookmarkTargetFolder}: {targetDisplay}</p>
        </div>
        <div className="settings-actions">
          <button ref={folderTriggerRef} className="settings-button" type="button" disabled={bookmarkBusy}
            onClick={() => void openFolderModal()}>{t.chooseTargetFolder}</button>
          <button className="settings-button" type="button" disabled={bookmarkBusy}
            onClick={() => void handlePreview()}>{t.previewChanges}</button>
          <button className="settings-button settings-primary" type="button" disabled={bookmarkBusy}
            onClick={() => void handleSyncNow()}>{bookmarkBusy ? t.bookmarkSyncing : t.syncNow}</button>
        </div>
      </div>

      {lastSync && <p className="settings-meta-line">
        {t.bookmarkLastSynced(new Date(lastSync.at).toLocaleString(locale), lastSync.targetPath)}
      </p>}

      {preview && <div className="settings-diff-panel" role="region" aria-label={t.previewChanges}>
        <div className="settings-inset-header">
          <span className="settings-muted">
            {t.bookmarkPreviewSummary(
              preview.pullFromChrome.length,
              preview.pushToChrome.length,
              preview.updated.length,
              preview.unchangedCount,
            )}
          </span>
          <button className="settings-icon-button" type="button" aria-label={t.close} title={t.close}
            onClick={() => setPreview(undefined)}>
            <PopupIcon name="close" />
          </button>
        </div>
        {preview.willCreateRoot && <p className="settings-muted">{t.bookmarkWillCreateRoot(preview.targetPath)}</p>}
        {preview.externalChanges > 0 && <p className="settings-muted">{t.bookmarkExternalChanges(preview.externalChanges)}</p>}
        {diffEntries.length === 0 ? <p className="settings-muted">{t.bookmarkNoChanges}</p> : (
          <ul className="settings-diff-list">
            {diffEntries.map((entry, index) => <li key={`${entry.kind}:${entry.localId ?? entry.chromeBookmarkId ?? index}`}>
              <span className="settings-diff-tag">
                {entry.kind === 'pull' ? t.bookmarkDiffPull
                  : entry.kind === 'push' ? t.bookmarkDiffPush
                  : t.bookmarkDiffUpdate}
              </span>
              <span className="settings-diff-title" title={entry.url}>{entry.title}</span>
              <span className="settings-diff-folder">
                {entry.folderPath.length > 0 ? entry.folderPath.join(' / ') : t.bookmarkRootFolder}
              </span>
            </li>)}
          </ul>
        )}
      </div>}

      {bookmarkFeedback && <p className={`settings-feedback ${bookmarkFeedback.kind === 'error' ? 'settings-error' : 'settings-muted'}`}
        role={bookmarkFeedback.kind === 'error' ? 'alert' : 'status'}>{bookmarkFeedback.text}</p>}
    </div>

    <div className="settings-inset" data-testid="transfer-card">
      <h3><PopupIcon name="swap_vert" />{t.importExport}</h3>
      <input ref={htmlInputRef} className="settings-sr-only" type="file" accept=".html,.htm,text/html"
        aria-label={t.importBookmarksAria} onChange={event => void handleFileImport('bookmarks', event)} />
      <input ref={jsonInputRef} className="settings-sr-only" type="file" accept=".json,.dotmark.json,application/json"
        aria-label={t.importBoardsAria} onChange={event => void handleFileImport('boards', event)} />
      <div className="settings-transfer-grid">
        <div className="settings-inset settings-transfer" data-testid="transfer-bookmarks">
          <div className="settings-row-copy">
            <h4>{t.browserBookmarksTransfer}</h4>
            <p>{t.browserBookmarksTransferDescription}</p>
          </div>
          <div className="settings-actions">
            <button className="settings-button" type="button" disabled={transferBusy}
              onClick={() => htmlInputRef.current?.click()}>{t.importAction}</button>
            <button className="settings-button" type="button" disabled={transferBusy}
              onClick={() => void handleExportBookmarksHtml()}>{t.exportAction}</button>
          </div>
        </div>
        <div className="settings-inset settings-transfer" data-testid="transfer-boards">
          <div className="settings-row-copy">
            <h4>{t.projectBoardsTransfer}</h4>
            <p>{t.projectBoardsTransferDescription}</p>
          </div>
          <div className="settings-actions">
            <button className="settings-button" type="button" disabled={transferBusy}
              onClick={() => jsonInputRef.current?.click()}>{t.importAction}</button>
            <button className="settings-button" type="button" disabled={transferBusy}
              onClick={() => void handleExportBoards()}>{t.exportAction}</button>
          </div>
        </div>
      </div>
      {transferFeedback && <p className={`settings-feedback ${transferFeedback.kind === 'error' ? 'settings-error' : 'settings-muted'}`}
        role={transferFeedback.kind === 'error' ? 'alert' : 'status'}>{transferFeedback.text}</p>}
    </div>

    <div className="settings-inset">
      <div className="settings-inset-header">
        <h3><PopupIcon name="folder" />{t.cloudSync}</h3>
        <span className="settings-status">{t.comingLater}</span>
      </div>
      <div className="settings-row">
        <div className="settings-row-copy"><span>{t.cloudSyncDescription}</span></div>
        <div className="settings-actions">
          <input className="settings-switch" type="checkbox" role="switch" aria-label={t.cloudSync} disabled />
          <button className="settings-button" type="button" disabled>{t.syncNow}</button>
        </div>
      </div>
    </div>

    <p className="settings-hint"><PopupIcon name="help" />{t.browserSyncHint}</p>

    {folderModalOpen && <div className="settings-modal-backdrop" role="presentation"
      onClick={event => { if (event.target === event.currentTarget) { setFolderModalOpen(false); folderTriggerRef.current?.focus(); } }}>
      <div className="settings-modal" role="dialog" aria-modal="true" aria-labelledby="bookmark-folder-modal-title">
        <div className="settings-section-heading">
          <h3 id="bookmark-folder-modal-title">{t.targetFolderTitle}</h3>
          <button className="settings-icon-button" type="button" aria-label={t.close} title={t.close}
            onClick={() => { setFolderModalOpen(false); folderTriggerRef.current?.focus(); }}>
            <PopupIcon name="close" />
          </button>
        </div>
        <div className="settings-field">
          <label htmlFor="bookmark-parent-select">{t.targetParent}</label>
          <select id="bookmark-parent-select" className="settings-select" value={draftParentId}
            onChange={event => setDraftParentId(event.target.value)}>
            {roots.map(root => <option key={root.id} value={root.id}>{root.title}</option>)}
          </select>
        </div>
        <div className="settings-field">
          <label htmlFor="bookmark-folder-name">{t.targetFolderName}</label>
          <input id="bookmark-folder-name" className="settings-input" type="text" maxLength={60}
            placeholder={t.targetFolderNamePlaceholder}
            value={draftFolderName} onChange={event => setDraftFolderName(event.target.value)} />
        </div>
        <div className="settings-modal-footer">
          <button className="settings-button" type="button"
            onClick={() => { setFolderModalOpen(false); folderTriggerRef.current?.focus(); }}>{t.cancel}</button>
          <button className="settings-button settings-primary" type="button"
            onClick={() => void saveTargetFolder()}>{t.saveTargetFolder}</button>
        </div>
      </div>
    </div>}
  </section>;
}
