import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import { logDiagnostic } from '../core/db/library';
import type { Language } from '../core/db/types';
import {
  BOOKMARK_PERMISSION, getLastBookmarkSync, getLocalBookmarksBackupInfo, listBookmarkRootOptions,
  previewBookmarkSync, runBookmarkSync,
} from '../core/sync/bookmarks';
import {
  exportBookmarkHtml, exportDotMarkJson, importBookmarkHtml, importDotMarkJson,
} from '../core/sync/transfer';
import type {
  BookmarkRootOption, BookmarkSyncPreview, BookmarkSyncSummary, LocalBookmarkBackupInfo,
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
  const [roots, setRoots] = useState<BookmarkRootOption[]>([]);
  const [backupInfo, setBackupInfo] = useState<LocalBookmarkBackupInfo>({ count: 0, updatedAt: 0, hasBackupFile: false });
  const [lastSync, setLastSync] = useState<BookmarkSyncSummary>();
  const [preview, setPreview] = useState<BookmarkSyncPreview>();
  const [bookmarkBusy, setBookmarkBusy] = useState(false);
  const [bookmarkFeedback, setBookmarkFeedback] = useState<Feedback>();

  const [transferBusy, setTransferBusy] = useState(false);
  const [transferFeedback, setTransferFeedback] = useState<Feedback>();
  const jsonInputRef = useRef<HTMLInputElement>(null);
  const htmlInputRef = useRef<HTMLInputElement>(null);

  async function refreshBackupInfo() {
    const info = await getLocalBookmarksBackupInfo();
    setBackupInfo(info);
  }

  useEffect(() => {
    let alive = true;
    async function hydrate() {
      const [info, storedLast] = await Promise.all([getLocalBookmarksBackupInfo(), getLastBookmarkSync()]);
      if (!alive) return;
      setBackupInfo(info);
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

  async function handlePreview() {
    setBookmarkBusy(true);
    setBookmarkFeedback(undefined);
    try {
      if (!await ensureBookmarkPermission()) return;
      const next = await previewBookmarkSync(chrome.bookmarks);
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
      const summary = await runBookmarkSync(chrome.bookmarks);
      setLastSync(summary);
      setPreview(undefined);
      await refreshBackupInfo();
      setBookmarkFeedback({
        kind: 'ok',
        text: t.bookmarkSyncDone(summary.pulled, summary.pushed, summary.updated, summary.localTotal),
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
        await refreshBackupInfo();
        setPreview(undefined);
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

  const statusBadge = permitted === false ? t.bookmarkPermissionNeeded
    : lastSync ? t.bookmarkSynced : t.bookmarkReady;
  const backupUpdatedLabel = backupInfo.updatedAt > 0
    ? new Date(backupInfo.updatedAt).toLocaleString(locale)
    : undefined;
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
          <p>{t.bookmarkBackupStatus(backupInfo.count, backupUpdatedLabel)}</p>
        </div>
        <div className="settings-actions">
          <button className="settings-button" type="button" disabled={bookmarkBusy}
            onClick={() => void handlePreview()}>{t.previewChanges}</button>
          <button className="settings-button settings-primary" type="button" disabled={bookmarkBusy}
            onClick={() => void handleSyncNow()}>{bookmarkBusy ? t.bookmarkSyncing : t.syncNow}</button>
        </div>
      </div>

      <p className="settings-meta-line">{t.bookmarkBrowserScope(roots.map(root => root.title))}</p>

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
                {[entry.rootTitle, ...entry.folderPath].join(' / ')}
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

    <p className="settings-hint"><PopupIcon name="help" />{t.browserSyncHint}</p>
  </section>;
}
