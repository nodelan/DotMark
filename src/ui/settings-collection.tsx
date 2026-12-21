import { useEffect, useRef, useState } from 'react';
import { logDiagnostic } from '../core/db/library';
import type { Language } from '../core/db/types';
import {
  BOOKMARK_PERMISSION, buildPreSyncBackupHtml, getLastBookmarkSync, getLocalBookmarksBackupInfo,
  hasCompletedBookmarkSync, inspectInitialBookmarkSync, listBookmarkRootOptions, previewBookmarkSync,
  runBookmarkSync, runInitialBookmarkSync, savePreSyncSafetyBackup,
} from '../core/sync/bookmarks';
import { exportBookmarkHtml, importBookmarkHtml } from '../core/sync/transfer';
import type {
  BookmarkInitialSyncBaseline, BookmarkRootOption, BookmarkSyncPreview, BookmarkSyncSummary,
  InitialBookmarkSyncContext, LocalBookmarkBackupInfo,
} from '../core/sync/types';
import { settingsMessages } from './board-messages';
import { PopupIcon } from './popup-parts';
import { SettingsBackupCard } from './settings-backup-card';
import {
  SyncChoiceModal, type SyncChoiceNotice, type SyncChoiceOption,
} from './settings-confirm-modal';
import {
  dateStamp, dateTimeStamp, downloadTextFile, previewBookmarkHtmlFile,
  type SettingsFeedback,
} from './settings-transfer-helpers';
import { hasAllSitePermissions, removeAllSitePermissions, requestAllSitePermissions } from './site-permissions';

type PendingInitialSync = {
  context: InitialBookmarkSyncContext;
  baseline: BookmarkInitialSyncBaseline;
  backupFilename: string;
};

export function SettingsCollection({ locale }: { locale: Language }) {
  const t = settingsMessages[locale];
  const [permitted, setPermitted] = useState<boolean | null>(null);
  const [roots, setRoots] = useState<BookmarkRootOption[]>([]);
  const [backupInfo, setBackupInfo] = useState<LocalBookmarkBackupInfo>({ count: 0, updatedAt: 0, hasBackupFile: false });
  const [lastSync, setLastSync] = useState<BookmarkSyncSummary>();
  const [preview, setPreview] = useState<BookmarkSyncPreview>();
  const [bookmarkBusy, setBookmarkBusy] = useState(false);
  const [bookmarkFeedback, setBookmarkFeedback] = useState<SettingsFeedback>();

  const [backupBusy, setBackupBusy] = useState(false);
  const [autoFetchGranted, setAutoFetchGranted] = useState(false);
  const [autoFetchBusy, setAutoFetchBusy] = useState(false);
  const [autoFetchFeedback, setAutoFetchFeedback] = useState<boolean>();
  const [pendingInitialSync, setPendingInitialSync] = useState<PendingInitialSync>();
  const syncTriggerRef = useRef<HTMLButtonElement>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  function htmlTransferError(error: unknown): string {
    const code = error instanceof Error ? error.message : '';
    if (code === 'BOOKMARK_PERMISSION_DENIED') return t.bookmarkPermissionDenied;
    return code === 'INVALID_HTML' ? t.transferInvalidHtml : t.transferFailed;
  }

  async function refreshBackupInfo() {
    const info = await getLocalBookmarksBackupInfo();
    if (!mountedRef.current) return;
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

  useEffect(() => {
    const permissions = chrome.permissions;
    let latestCheck: Promise<boolean> | undefined;
    function syncPermissions() {
      const check = hasAllSitePermissions();
      latestCheck = check;
      void check.then(granted => {
        if (latestCheck !== check) return;
        setAutoFetchGranted(granted);
        setAutoFetchFeedback(current => current === granted ? current : undefined);
      });
    }
    permissions?.onAdded?.addListener(syncPermissions);
    permissions?.onRemoved?.addListener(syncPermissions);
    syncPermissions();
    return () => {
      latestCheck = undefined;
      permissions?.onAdded?.removeListener(syncPermissions);
      permissions?.onRemoved?.removeListener(syncPermissions);
    };
  }, []);

  async function toggleAutoFetch(enabled: boolean) {
    if (autoFetchBusy) return;
    const change = enabled ? requestAllSitePermissions() : removeAllSitePermissions();
    setAutoFetchBusy(true);
    setAutoFetchFeedback(undefined);
    try {
      if (await change && mountedRef.current) {
        setAutoFetchGranted(enabled);
        setAutoFetchFeedback(enabled);
      }
    } finally {
      if (mountedRef.current) setAutoFetchBusy(false);
    }
  }

  async function ensureBookmarkPermission(): Promise<boolean> {
    if (permitted) return true;
    try {
      const granted = await chrome.permissions.request(BOOKMARK_PERMISSION);
      if (!mountedRef.current) return false;
      setPermitted(granted);
      if (!granted) {
        setBookmarkFeedback({ kind: 'error', text: t.bookmarkPermissionDenied });
        void logDiagnostic('bookmark-sync', 'permission-denied');
        return false;
      }
      if (chrome.bookmarks?.getTree) {
        const tree = await chrome.bookmarks.getTree();
        if (!mountedRef.current) return false;
        setRoots(listBookmarkRootOptions(tree));
      }
      return true;
    } catch {
      if (mountedRef.current) {
        setBookmarkFeedback({ kind: 'error', text: t.bookmarkPermissionDenied });
      }
      void logDiagnostic('bookmark-sync', 'permission-denied');
      return false;
    }
  }

  async function handlePreview() {
    setBookmarkBusy(true);
    setBookmarkFeedback(undefined);
    try {
      if (!await ensureBookmarkPermission() || !mountedRef.current) return;
      const next = await previewBookmarkSync(chrome.bookmarks);
      if (!mountedRef.current) return;
      setPreview(next);
    } catch {
      if (mountedRef.current) setBookmarkFeedback({ kind: 'error', text: t.bookmarkSyncFailed });
    } finally {
      if (mountedRef.current) setBookmarkBusy(false);
    }
  }

  async function handleSyncNow() {
    setBookmarkBusy(true);
    setBookmarkFeedback(undefined);
    try {
      if (!await ensureBookmarkPermission() || !mountedRef.current) return;
      const hasSyncedBefore = Boolean(lastSync || await hasCompletedBookmarkSync());
      if (!mountedRef.current) return;
      if (!hasSyncedBefore) {
        const context = await inspectInitialBookmarkSync(chrome.bookmarks);
        if (!mountedRef.current) return;
        if (context.browserCount === 0 && context.localCount === 0) {
          const summary = await runInitialBookmarkSync('browser', chrome.bookmarks);
          if (!mountedRef.current) return;
          setLastSync(summary);
          setPreview(undefined);
          await refreshBackupInfo();
          if (!mountedRef.current) return;
          setBookmarkFeedback({ kind: 'ok', text: t.initialSyncEmptyDone });
          return;
        }
        const defaultBaseline: BookmarkInitialSyncBaseline = context.browserCount === 0 && context.localCount > 0
          ? 'dotmark'
          : 'browser';
        setPendingInitialSync({
          context,
          baseline: defaultBaseline,
          backupFilename: `dotmark-pre-sync-backup-${dateTimeStamp()}.html`,
        });
        return;
      }
      const summary = await runBookmarkSync(chrome.bookmarks);
      if (!mountedRef.current) return;
      setLastSync(summary);
      setPreview(undefined);
      await refreshBackupInfo();
      if (!mountedRef.current) return;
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
      if (mountedRef.current) setBookmarkFeedback({ kind: 'error', text: t.bookmarkSyncFailed });
    } finally {
      if (mountedRef.current) setBookmarkBusy(false);
    }
  }

  async function handleConfirmInitialSync() {
    if (!pendingInitialSync) return;
    const { baseline, backupFilename } = pendingInitialSync;
    setBookmarkBusy(true);
    setBookmarkFeedback(undefined);
    try {
      const backup = await buildPreSyncBackupHtml(baseline, chrome.bookmarks);
      if (!mountedRef.current) return;
      // Persist a local recovery snapshot before destructive overwrite in case browser download is canceled or blocked.
      await savePreSyncSafetyBackup(backup.html);
      if (!mountedRef.current) return;
      downloadTextFile(backup.html, 'text/html;charset=utf-8', backupFilename);
      const summary = await runInitialBookmarkSync(baseline, chrome.bookmarks);
      if (!mountedRef.current) return;
      setLastSync(summary);
      setPreview(undefined);
      setPendingInitialSync(undefined);
      await refreshBackupInfo();
      if (!mountedRef.current) return;
      setBookmarkFeedback({
        kind: 'ok',
        text: t.initialSyncDone(baseline, summary.localTotal, backupFilename),
      });
    } catch {
      if (mountedRef.current) setBookmarkFeedback({ kind: 'error', text: t.bookmarkSyncFailed });
    } finally {
      if (mountedRef.current) setBookmarkBusy(false);
    }
  }

  const initialSyncOptions: readonly SyncChoiceOption<BookmarkInitialSyncBaseline>[] = pendingInitialSync ? [
    {
      value: 'browser',
      title: t.initialSyncBrowserTitle,
      badge: t.initialSyncCount(pendingInitialSync.context.browserCount),
      description: t.initialSyncBrowserOptionDesc(pendingInitialSync.context.localCount),
    },
    {
      value: 'dotmark',
      title: t.initialSyncDotmarkTitle,
      badge: t.initialSyncCount(pendingInitialSync.context.localCount),
      description: t.initialSyncDotmarkOptionDesc(pendingInitialSync.context.browserCount),
    },
  ] : [];

  const initialSyncNotice: SyncChoiceNotice | undefined = pendingInitialSync ? {
    kind: 'warning',
    lead: t.initialSyncWarning(pendingInitialSync.baseline),
    body: t.initialSyncBackupNotice(
      pendingInitialSync.backupFilename,
      pendingInitialSync.baseline,
      pendingInitialSync.baseline === 'browser'
        ? pendingInitialSync.context.localCount
        : pendingInitialSync.context.browserCount,
    ),
    hint: t.confirmBrowserDownloadHint,
  } : undefined;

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
          <button className="settings-button" type="button" disabled={bookmarkBusy || backupBusy}
            onClick={() => void handlePreview()}>{t.previewChanges}</button>
          <button ref={syncTriggerRef} className="settings-button settings-primary" type="button" disabled={bookmarkBusy || backupBusy}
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
        {!lastSync && <p className="settings-muted" data-testid="initial-sync-preview-hint">{t.initialSyncPreviewHint}</p>}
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

    <SettingsBackupCard
      locale={locale}
      testId="backup-bookmarks"
      icon="bookmark"
      title={t.bookmarkBackupTitle}
      description={t.bookmarkBackupDescription}
      accept=".html,.htm,text/html"
      inputLabel={t.restoreBookmarkBackupAria}
      disabled={bookmarkBusy || Boolean(pendingInitialSync)}
      onBusyChange={busy => { if (mountedRef.current) setBackupBusy(busy); }}
      backup={{
        filename: () => `dotmark-bookmarks-backup-${dateStamp()}.html`,
        title: t.confirmBackupBookmarksTitle,
        description: t.confirmBackupBookmarksDescription,
        run: async filename => {
          const html = await exportBookmarkHtml();
          const count = (html.match(/<DT><A\s/g) ?? []).length;
          if (mountedRef.current) {
            downloadTextFile(html, 'text/html;charset=utf-8', filename);
          }
          return t.bookmarkBackupExported(count);
        },
      }}
      restore={{
        parse: previewBookmarkHtmlFile,
        title: t.confirmRestoreBookmarksTitle,
        description: t.confirmRestoreBookmarksDescription,
        warning: () => ({
          lead: t.confirmRestoreBookmarksWarningLead,
          body: t.confirmRestoreBookmarksWarningBody(backupInfo.count),
        }),
        danger: true,
        details: preview => [t.confirmBookmarksSummary(preview.bookmarkCount, preview.folderCount)],
        run: async text => {
          if (!await ensureBookmarkPermission()) {
            throw new Error('BOOKMARK_PERMISSION_DENIED');
          }
          const result = await importBookmarkHtml(text, { bookmarksApi: chrome.bookmarks });
          if (mountedRef.current && result.summary) setLastSync(result.summary);
          await refreshBackupInfo();
          if (mountedRef.current) setPreview(undefined);
          return t.htmlRestoreSummary(result.restored, result.removed, result.browserRemoved, result.skipped);
        },
        error: htmlTransferError,
      }}
    />

    <div className="settings-inset" data-testid="bookmark-auto-fetch-card">
      <div className="settings-inset-header">
        <h3><PopupIcon name="auto_awesome" />{t.autoFetchBookmarkMeta}</h3>
        <span className="settings-status">{autoFetchGranted ? t.autoFetchStatusOn : t.autoFetchStatusOff}</span>
      </div>
      <div className="settings-row">
        <div className="settings-row-copy"><span>{t.autoFetchBookmarkMetaHint}</span></div>
        <div className="settings-actions">
          <input className="settings-switch" type="checkbox" role="switch" aria-label={t.autoFetchBookmarkMeta}
            checked={autoFetchGranted} disabled={autoFetchBusy}
            onChange={event => void toggleAutoFetch(event.currentTarget.checked)} />
        </div>
      </div>
      {autoFetchFeedback !== undefined && <p className="settings-feedback settings-muted" role="status">
        {autoFetchFeedback ? t.autoFetchEnabled : t.autoFetchDisabled}
      </p>}
    </div>

    <p className="settings-hint"><PopupIcon name="help" />{t.browserSyncHint}</p>

    <SyncChoiceModal
      open={Boolean(pendingInitialSync)}
      testId="initial-bookmark-sync-modal"
      titleId="initial-bookmark-sync-title"
      radioName="initial-bookmark-baseline"
      title={t.initialSyncTitle}
      description={t.initialSyncDescription}
      options={initialSyncOptions}
      selected={pendingInitialSync?.baseline ?? 'browser'}
      notice={initialSyncNotice}
      confirmLabel={bookmarkBusy ? t.bookmarkSyncing : t.initialSyncConfirmAction}
      cancelLabel={t.cancel}
      closeLabel={t.close}
      busy={bookmarkBusy}
      returnFocusRef={syncTriggerRef}
      onSelect={baseline => setPendingInitialSync(current => current ? { ...current, baseline } : current)}
      onConfirm={() => void handleConfirmInitialSync()}
      onCancel={() => {
        if (!bookmarkBusy) setPendingInitialSync(undefined);
      }}
    />
  </section>;
}
