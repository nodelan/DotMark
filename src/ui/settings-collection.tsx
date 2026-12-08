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

type PendingBookmarkBackupAction =
  | { kind: 'backup'; filename: string }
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

  const [backupBusy, setBackupBusy] = useState(false);
  const [backupFeedback, setBackupFeedback] = useState<Feedback>();
  const [pendingAction, setPendingAction] = useState<PendingBookmarkBackupAction>();
  const backupHtmlInputRef = useRef<HTMLInputElement>(null);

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
        text: t.bookmarkSyncDone(
          summary.pulled,
          summary.pushed,
          summary.updated,
          summary.deletedLocal,
          summary.deletedChrome,
          summary.localTotal,
        ),
      });
    } catch {
      setBookmarkFeedback({ kind: 'error', text: t.bookmarkSyncFailed });
    } finally {
      setBookmarkBusy(false);
    }
  }

  function openBackupConfirm() {
    setBackupFeedback(undefined);
    setPendingAction({ kind: 'backup', filename: `dotmark-bookmarks-backup-${dateStamp()}.html` });
  }

  async function handleHtmlFileSelected(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    setBackupFeedback(undefined);
    try {
      const text = await file.text();
      const parsed = previewBookmarkHtmlFile(text);
      setPendingAction({ kind: 'restore', filename: file.name, text, preview: parsed });
    } catch (error) {
      const code = error instanceof Error ? error.message : '';
      const message = code === 'INVALID_HTML' ? t.transferInvalidHtml : t.transferFailed;
      setBackupFeedback({ kind: 'error', text: message });
    }
  }

  async function handleConfirmAction() {
    const action = pendingAction;
    if (!action) return;

    if (action.kind === 'backup') {
      setBackupBusy(true);
      setBackupFeedback(undefined);
      try {
        const html = await exportBookmarkHtml();
        const count = (html.match(/<DT><A\s/g) ?? []).length;
        const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
        downloadBlob(blob, action.filename);
        setBackupFeedback({
          kind: 'ok',
          text: t.bookmarkBackupExported(count),
        });
      } catch {
        setBackupFeedback({ kind: 'error', text: t.transferFailed });
      } finally {
        setBackupBusy(false);
        setPendingAction(undefined);
      }
      return;
    }

    setBackupBusy(true);
    setBackupFeedback(undefined);
    try {
      const result = await importBookmarkHtml(action.text);
      await refreshBackupInfo();
      setPreview(undefined);
      setBackupFeedback({
        kind: 'ok',
        text: t.htmlRestoreSummary(result.added, result.updated, result.skipped),
      });
    } catch (error) {
      const code = error instanceof Error ? error.message : '';
      const message = code === 'INVALID_HTML' ? t.transferInvalidHtml : t.transferFailed;
      setBackupFeedback({ kind: 'error', text: message });
    } finally {
      setBackupBusy(false);
      setPendingAction(undefined);
    }
  }

  const confirmModalCopy = pendingAction ? (() => {
    switch (pendingAction.kind) {
      case 'backup':
        return {
          title: t.confirmBackupBookmarksTitle,
          description: t.confirmBackupBookmarksDescription,
          details: [t.confirmTargetFile(pendingAction.filename), t.confirmBrowserDownloadHint],
          confirmLabel: backupBusy ? t.transferWorking : t.confirmBackupAction,
        };
      case 'restore':
        return {
          title: t.confirmRestoreBookmarksTitle,
          description: t.confirmRestoreBookmarksDescription,
          details: [
            t.confirmSourceFile(pendingAction.filename),
            t.confirmBookmarksSummary(pendingAction.preview.bookmarkCount, pendingAction.preview.folderCount),
          ],
          confirmLabel: backupBusy ? t.transferWorking : t.confirmRestoreAction,
        };
    }
  })() : undefined;

  const statusBadge = permitted === false ? t.bookmarkPermissionNeeded
    : lastSync ? t.bookmarkSynced : t.bookmarkReady;
  const backupUpdatedLabel = backupInfo.updatedAt > 0
    ? new Date(backupInfo.updatedAt).toLocaleString(locale)
    : undefined;
  const diffEntries = preview
    ? [
      ...preview.pullFromChrome,
      ...preview.pushToChrome,
      ...preview.updated,
      ...preview.deleteFromLocal,
      ...preview.deleteFromChrome,
    ]
    : [];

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
              preview.deleteFromLocal.length + preview.deleteFromChrome.length,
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
                  : entry.kind === 'delete-local' ? t.bookmarkDiffDeleteLocal
                  : entry.kind === 'delete-chrome' ? t.bookmarkDiffDeleteChrome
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

    <div className="settings-inset" data-testid="backup-bookmarks">
      <div className="settings-inset-header">
        <h3><PopupIcon name="bookmark" />{t.bookmarkBackupTitle}</h3>
      </div>
      <input ref={backupHtmlInputRef} className="settings-sr-only" type="file" accept=".html,.htm,text/html"
        aria-label={t.restoreBookmarkBackupAria} onChange={event => void handleHtmlFileSelected(event)} />
      <div className="settings-row">
        <div className="settings-row-copy">
          <p>{t.bookmarkBackupDescription}</p>
        </div>
        <div className="settings-actions">
          <button className="settings-button" type="button" disabled={backupBusy}
            onClick={() => backupHtmlInputRef.current?.click()}>{t.restoreBackup}</button>
          <button className="settings-button" type="button" disabled={backupBusy}
            onClick={openBackupConfirm}>{t.exportBackup}</button>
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
      busy={backupBusy}
      onConfirm={() => void handleConfirmAction()}
      onCancel={() => {
        if (!backupBusy) setPendingAction(undefined);
      }}
    />
  </section>;
}
