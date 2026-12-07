import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import { logDiagnostic } from '../core/db/library';
import type { Language } from '../core/db/types';
import {
  BOOKMARK_PERMISSION, getLastBookmarkSync, getLocalBookmarksBackupInfo, listBookmarkRootOptions,
  previewBookmarkSync, runBookmarkSync,
} from '../core/sync/bookmarks';
import { exportBookmarkHtml, importBookmarkHtml } from '../core/sync/transfer';
import type {
  BookmarkRootOption, BookmarkSyncPreview, BookmarkSyncSummary, LocalBookmarkBackupInfo,
} from '../core/sync/types';
import { settingsMessages } from './board-messages';
import { PopupIcon } from './popup-parts';
import { SettingsConfirmModal } from './settings-confirm-modal';
import {
  dateStamp, downloadBlob, previewBookmarkHtmlFile, type BookmarkHtmlPreview,
} from './settings-transfer-helpers';

type Feedback = { kind: 'ok' | 'error'; text: string };

type PendingFavoritesAction =
  | { kind: 'export'; filename: string }
  | { kind: 'backup'; filename: string }
  | { kind: 'import'; filename: string; text: string; preview: BookmarkHtmlPreview }
  | { kind: 'restore'; filename: string; text: string; preview: BookmarkHtmlPreview };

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
  const [backupBusy, setBackupBusy] = useState(false);
  const [backupFeedback, setBackupFeedback] = useState<Feedback>();
  const [pendingAction, setPendingAction] = useState<PendingFavoritesAction>();
  const transferHtmlInputRef = useRef<HTMLInputElement>(null);
  const backupHtmlInputRef = useRef<HTMLInputElement>(null);

  const actionBusy = transferBusy || backupBusy;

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

  function openExportConfirm(kind: 'export' | 'backup') {
    if (kind === 'export') {
      setTransferFeedback(undefined);
      setPendingAction({ kind: 'export', filename: `dotmark-bookmarks-${dateStamp()}.html` });
    } else {
      setBackupFeedback(undefined);
      setPendingAction({ kind: 'backup', filename: `dotmark-bookmarks-backup-${dateStamp()}.html` });
    }
  }

  async function handleHtmlFileSelected(kind: 'import' | 'restore', event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    const setFeedback = kind === 'import' ? setTransferFeedback : setBackupFeedback;
    setFeedback(undefined);
    try {
      const text = await file.text();
      const parsed = previewBookmarkHtmlFile(text);
      setPendingAction({ kind, filename: file.name, text, preview: parsed });
    } catch (error) {
      const code = error instanceof Error ? error.message : '';
      const message = code === 'INVALID_HTML' ? t.transferInvalidHtml : t.transferFailed;
      setFeedback({ kind: 'error', text: message });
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
        const html = await exportBookmarkHtml();
        const count = (html.match(/<DT><A\s/g) ?? []).length;
        const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
        downloadBlob(blob, action.filename);
        setFeedback({
          kind: 'ok',
          text: action.kind === 'export' ? t.htmlExported(count) : t.favoritesBackupExported(count),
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
      const result = await importBookmarkHtml(action.text);
      await refreshBackupInfo();
      setPreview(undefined);
      setFeedback({
        kind: 'ok',
        text: action.kind === 'import'
          ? t.htmlImportSummary(result.added, result.updated, result.skipped)
          : t.htmlRestoreSummary(result.added, result.updated, result.skipped),
      });
    } catch (error) {
      const code = error instanceof Error ? error.message : '';
      const message = code === 'INVALID_HTML' ? t.transferInvalidHtml : t.transferFailed;
      setFeedback({ kind: 'error', text: message });
    } finally {
      setBusy(false);
      setPendingAction(undefined);
    }
  }

  const confirmModalCopy = pendingAction ? (() => {
    switch (pendingAction.kind) {
      case 'export':
        return {
          title: t.confirmExportFavoritesTitle,
          description: t.confirmExportFavoritesDescription,
          details: [t.confirmTargetFile(pendingAction.filename), t.confirmBrowserDownloadHint],
          confirmLabel: actionBusy ? t.transferWorking : t.confirmExportAction,
        };
      case 'backup':
        return {
          title: t.confirmBackupFavoritesTitle,
          description: t.confirmBackupFavoritesDescription,
          details: [t.confirmTargetFile(pendingAction.filename), t.confirmBrowserDownloadHint],
          confirmLabel: actionBusy ? t.transferWorking : t.confirmBackupAction,
        };
      case 'import':
        return {
          title: t.confirmImportFavoritesTitle,
          description: t.confirmImportFavoritesDescription,
          details: [
            t.confirmSourceFile(pendingAction.filename),
            t.confirmBookmarksSummary(pendingAction.preview.bookmarkCount, pendingAction.preview.folderCount),
          ],
          confirmLabel: actionBusy ? t.transferWorking : t.confirmImportAction,
        };
      case 'restore':
        return {
          title: t.confirmRestoreFavoritesTitle,
          description: t.confirmRestoreFavoritesDescription,
          details: [
            t.confirmSourceFile(pendingAction.filename),
            t.confirmBookmarksSummary(pendingAction.preview.bookmarkCount, pendingAction.preview.folderCount),
          ],
          confirmLabel: actionBusy ? t.transferWorking : t.confirmRestoreAction,
        };
    }
  })() : undefined;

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

    <div className="settings-inset" data-testid="transfer-bookmarks">
      <div className="settings-inset-header">
        <h3><PopupIcon name="swap_vert" />{t.favoritesTransferTitle}</h3>
      </div>
      <input ref={transferHtmlInputRef} className="settings-sr-only" type="file" accept=".html,.htm,text/html"
        aria-label={t.importFavoritesAria} onChange={event => void handleHtmlFileSelected('import', event)} />
      <div className="settings-row">
        <div className="settings-row-copy">
          <p>{t.favoritesTransferDescription}</p>
        </div>
        <div className="settings-actions">
          <button className="settings-button" type="button" disabled={actionBusy}
            onClick={() => transferHtmlInputRef.current?.click()}>{t.importAction}</button>
          <button className="settings-button" type="button" disabled={actionBusy}
            onClick={() => openExportConfirm('export')}>{t.exportAction}</button>
        </div>
      </div>
      {transferFeedback && <p className={`settings-feedback ${transferFeedback.kind === 'error' ? 'settings-error' : 'settings-muted'}`}
        role={transferFeedback.kind === 'error' ? 'alert' : 'status'}>{transferFeedback.text}</p>}
    </div>

    <div className="settings-inset" data-testid="backup-bookmarks">
      <div className="settings-inset-header">
        <h3><PopupIcon name="bookmark" />{t.favoritesBackupTitle}</h3>
      </div>
      <input ref={backupHtmlInputRef} className="settings-sr-only" type="file" accept=".html,.htm,text/html"
        aria-label={t.restoreFavoritesBackupAria} onChange={event => void handleHtmlFileSelected('restore', event)} />
      <div className="settings-row">
        <div className="settings-row-copy">
          <p>{t.favoritesBackupDescription}</p>
        </div>
        <div className="settings-actions">
          <button className="settings-button" type="button" disabled={actionBusy}
            onClick={() => backupHtmlInputRef.current?.click()}>{t.restoreBackup}</button>
          <button className="settings-button" type="button" disabled={actionBusy}
            onClick={() => openExportConfirm('backup')}>{t.exportBackup}</button>
        </div>
      </div>
      {backupFeedback && <p className={`settings-feedback ${backupFeedback.kind === 'error' ? 'settings-error' : 'settings-muted'}`}
        role={backupFeedback.kind === 'error' ? 'alert' : 'status'}>{backupFeedback.text}</p>}
    </div>

    <p className="settings-hint"><PopupIcon name="help" />{t.browserSyncHint}</p>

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
