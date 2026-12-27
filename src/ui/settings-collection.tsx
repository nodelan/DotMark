import { useCallback, useEffect, useRef, useState } from 'react';
import { logDiagnostic } from '../core/db/library';
import type { Language } from '../core/db/types';
import { getPrivacyLockStatus, isPrivateContentLocked } from '../core/privacy-lock';
import {
  BOOKMARK_PERMISSION, buildPreSyncBackupHtml, getLastBookmarkSync, getLocalBookmarksBackupInfo,
  hasCompletedBookmarkSync, inspectInitialBookmarkSync, listBookmarkRootOptions, previewBookmarkSync,
  runBookmarkSync, runInitialBookmarkSync, savePreSyncSafetyBackup,
} from '../core/sync/bookmarks';
import { exportBookmarkHtml, importBookmarkHtml } from '../core/sync/transfer';
import type {
  BookmarkDiffEntry, BookmarkInitialSyncBaseline, BookmarkRootOption, BookmarkSyncPreview, BookmarkSyncSummary,
  InitialBookmarkSyncContext, LocalBookmarkBackupInfo,
} from '../core/sync/types';
import { settingsMessages } from './board-messages';
import { listenEvents, useBusyFeedbackTask } from './library-hooks';
import { PopupIcon } from './popup-parts';
import { PrivacyUnlockModal, usePrivacyLockStatus } from './privacy-lock-modal';
import { SettingsBackupCard } from './settings-backup-card';
import {
  SettingsFeedbackLine, SettingsInsetCard, SettingsRow, SyncChoiceModal,
  type SyncChoiceBackupStep, type SyncChoiceNotice, type SyncChoiceOption,
} from './settings-confirm-modal';
import { dateStamp, dateTimeStamp, downloadTextFile, previewBookmarkHtmlFile } from './settings-transfer-helpers';
import { hasAllSitePermissions, removeAllSitePermissions, requestAllSitePermissions } from './site-permissions';

type PendingInitialSync = {
  context: InitialBookmarkSyncContext;
  baseline: BookmarkInitialSyncBaseline;
  backupFilename: string;
  backupDownloadedForBaseline?: BookmarkInitialSyncBaseline;
};

export function SettingsCollection({ locale }: { locale: Language }) {
  const t = settingsMessages[locale];
  const syncTriggerRef = useRef<HTMLButtonElement>(null);
  const { busy: bookmarkBusy, mountedRef, feedback: bookmarkFeedback, setFeedback: setBookmarkFeedback, run: runTask } = useBusyFeedbackTask();
  const { status: privacyStatus, locked: privacyLocked, loaded: privacyLoaded } = usePrivacyLockStatus();
  const privacyStatusRef = useRef(privacyStatus);
  privacyStatusRef.current = privacyStatus;
  const privacyLockedRef = useRef(privacyLocked);
  privacyLockedRef.current = privacyLocked;
  const privacyLoadedRef = useRef(privacyLoaded);
  privacyLoadedRef.current = privacyLoaded;
  const [privacyUnlockOpen, setPrivacyUnlockOpen] = useState(false);
  const privacyUnlockResolversRef = useRef<Array<(unlocked: boolean) => void>>([]);
  const [permitted, setPermitted] = useState<boolean | null>(null);
  const [roots, setRoots] = useState<BookmarkRootOption[]>([]);
  const [backupInfo, setBackupInfo] = useState<LocalBookmarkBackupInfo>({ count: 0, updatedAt: 0, hasBackupFile: false });
  const [lastSync, setLastSync] = useState<BookmarkSyncSummary>();
  const [preview, setPreview] = useState<BookmarkSyncPreview>();
  const [backupBusy, setBackupBusy] = useState(false);
  const [autoFetchGranted, setAutoFetchGranted] = useState(false);
  const [autoFetchBusy, setAutoFetchBusy] = useState(false);
  const [autoFetchFeedback, setAutoFetchFeedback] = useState<boolean>();
  const [pendingInitialSync, setPendingInitialSync] = useState<PendingInitialSync>();
  const [initialSyncError, setInitialSyncError] = useState<string>();

  useEffect(() => () => {
    for (const resolve of privacyUnlockResolversRef.current.splice(0)) resolve(false);
  }, []);

  const isPrivacyLockedNow = useCallback(() => {
    const status = privacyStatusRef.current;
    return privacyLockedRef.current
      || isPrivateContentLocked(status)
      || (status.enabled && status.unlockExpiresAt !== null && Date.now() >= status.unlockExpiresAt);
  }, []);

  const ensurePrivacyUnlocked = useCallback(async (strict = false): Promise<boolean> => {
    if (privacyLoadedRef.current && !strict && !isPrivacyLockedNow() && !privacyStatusRef.current.enabled) {
      return true;
    }
    const liveStatus = await getPrivacyLockStatus().catch(() => null);
    if (liveStatus) {
      privacyStatusRef.current = liveStatus;
      privacyLockedRef.current = isPrivateContentLocked(liveStatus);
      privacyLoadedRef.current = true;
      if (!isPrivateContentLocked(liveStatus)) return true;
    }
    if (!mountedRef.current) return false;
    return new Promise<boolean>(resolve => {
      privacyUnlockResolversRef.current.push(resolve);
      setPrivacyUnlockOpen(true);
    });
  }, [isPrivacyLockedNow, mountedRef]);

  const finishPrivacyUnlock = (unlocked: boolean) => {
    if (unlocked) {
      privacyLockedRef.current = false;
      privacyStatusRef.current = { ...privacyStatusRef.current, unlocked: true, unlockExpiresAt: null };
    }
    setPrivacyUnlockOpen(false);
    for (const resolve of privacyUnlockResolversRef.current.splice(0)) resolve(unlocked);
  };

  const htmlTransferError = (error: unknown) => {
    const code = error instanceof Error ? error.message : '';
    return code === 'BOOKMARK_PERMISSION_DENIED' ? t.bookmarkPermissionDenied : code === 'INVALID_HTML' ? t.transferInvalidHtml : t.transferFailed;
  };
  const refreshBackupInfo = async () => { const info = await getLocalBookmarksBackupInfo(); if (mountedRef.current) setBackupInfo(info); };

  useEffect(() => {
    let alive = true;
    let seq = 0;
    async function syncPermissions() {
      const current = ++seq;
      const sitePromise = hasAllSitePermissions();
      const bookmarkPromise = (async () => {
        try {
          const hasPerm = await chrome.permissions?.contains?.(BOOKMARK_PERMISSION) ?? false;
          if (!alive || current !== seq) return;
          setPermitted(hasPerm);
          if (!hasPerm) { setRoots([]); return; }
          if (chrome.bookmarks?.getTree) {
            const options = listBookmarkRootOptions(await chrome.bookmarks.getTree());
            if (alive && current === seq) setRoots(options);
          }
        } catch { if (alive && current === seq) { setPermitted(false); setRoots([]); } }
      })();
      const granted = await sitePromise;
      if (alive && current === seq) { setAutoFetchGranted(granted); setAutoFetchFeedback(prev => prev === granted ? prev : undefined); }
      await bookmarkPromise;
    }

    const stop = listenEvents([chrome.permissions?.onAdded, chrome.permissions?.onRemoved], () => { void syncPermissions(); });
    void syncPermissions();
    void Promise.allSettled([getLocalBookmarksBackupInfo(), getLastBookmarkSync()]).then(([infoRes, syncRes]) => {
      if (!alive) return;
      if (infoRes.status === 'fulfilled') setBackupInfo(infoRes.value);
      if (syncRes.status === 'fulfilled') setLastSync(syncRes.value);
    });
    return () => { alive = false; seq++; stop(); };
  }, []);

  async function toggleAutoFetch(enabled: boolean) {
    if (autoFetchBusy) return;
    const change = enabled ? requestAllSitePermissions() : removeAllSitePermissions();
    setAutoFetchBusy(true);
    setAutoFetchFeedback(undefined);
    try { if (await change && mountedRef.current) { setAutoFetchGranted(enabled); setAutoFetchFeedback(enabled); } }
    finally { if (mountedRef.current) setAutoFetchBusy(false); }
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
      if (mountedRef.current) setBookmarkFeedback({ kind: 'error', text: t.bookmarkPermissionDenied });
      void logDiagnostic('bookmark-sync', 'permission-denied');
      return false;
    }
  }

  const runBookmarkTask = (work: () => Promise<void>) => runTask(work, t.bookmarkSyncFailed);
  async function applySyncCompletion(summary: BookmarkSyncSummary, text: string) {
    setLastSync(summary);
    setPreview(undefined);
    await refreshBackupInfo();
    if (mountedRef.current) setBookmarkFeedback({ kind: 'ok', text });
  }

  const handlePreview = () => void runBookmarkTask(async () => {
    // Request browser permission before awaiting IndexedDB/modals so Chrome preserves the user gesture.
    if (!await ensureBookmarkPermission() || !mountedRef.current) return;
    if ((isPrivacyLockedNow() || privacyStatusRef.current.enabled) && (!await ensurePrivacyUnlocked() || !mountedRef.current)) return;
    const next = await previewBookmarkSync(chrome.bookmarks);
    if (mountedRef.current) setPreview(next);
  });

  const handleSyncNow = () => void runBookmarkTask(async () => {
    if (!await ensureBookmarkPermission() || !mountedRef.current) return;
    if ((isPrivacyLockedNow() || privacyStatusRef.current.enabled) && (!await ensurePrivacyUnlocked() || !mountedRef.current)) return;
    const hasSyncedBefore = Boolean(lastSync || await hasCompletedBookmarkSync());
    if (!mountedRef.current) return;
    if (!hasSyncedBefore) {
      const context = await inspectInitialBookmarkSync(chrome.bookmarks);
      if (!mountedRef.current) return;
      if (context.browserCount === 0 && context.localCount === 0) {
        const summary = await runInitialBookmarkSync('browser', chrome.bookmarks);
        if (mountedRef.current) await applySyncCompletion(summary, t.initialSyncEmptyDone);
        return;
      }
      setInitialSyncError(undefined);
      setPendingInitialSync({
        context, baseline: context.browserCount === 0 && context.localCount > 0 ? 'dotmark' : 'browser',
        backupFilename: `dotmark-pre-sync-backup-${dateTimeStamp()}.html`,
      });
      return;
    }
    const summary = await runBookmarkSync(chrome.bookmarks);
    if (mountedRef.current) {
      await applySyncCompletion(summary, t.bookmarkSyncDone(
        summary.pulled, summary.pushed, summary.updated, summary.deletedLocal, summary.deletedChrome, summary.localTotal,
      ));
    }
  });

  const handleBackupInitialSync = () => {
    if (!pendingInitialSync) return;
    const { baseline, backupFilename } = pendingInitialSync;
    setInitialSyncError(undefined);
    void runBookmarkTask(async () => {
      if (!await ensurePrivacyUnlocked() || !mountedRef.current) return;
      try {
        const backup = await buildPreSyncBackupHtml(baseline, chrome.bookmarks);
        if (!mountedRef.current) return;
        await savePreSyncSafetyBackup(backup.html);
        if (!mountedRef.current) return;
        downloadTextFile(backup.html, 'text/html;charset=utf-8', backupFilename);
        setPendingInitialSync(current => (current && current.baseline === baseline
          ? { ...current, backupDownloadedForBaseline: baseline }
          : current));
      } catch (error) {
        if (mountedRef.current) setInitialSyncError(t.bookmarkSyncFailed);
        throw error;
      }
    });
  };

  const handleConfirmInitialSync = () => {
    if (!pendingInitialSync || pendingInitialSync.backupDownloadedForBaseline !== pendingInitialSync.baseline) return;
    const { baseline, backupFilename } = pendingInitialSync;
    setInitialSyncError(undefined);
    void runBookmarkTask(async () => {
      if (!await ensurePrivacyUnlocked() || !mountedRef.current) return;
      try {
        const summary = await runInitialBookmarkSync(baseline, chrome.bookmarks);
        if (!mountedRef.current) return;
        setPendingInitialSync(undefined);
        await applySyncCompletion(summary, t.initialSyncDone(baseline, summary.localTotal, backupFilename));
      } catch (error) {
        if (mountedRef.current) setInitialSyncError(t.bookmarkSyncFailed);
        throw error;
      }
    });
  };

  const initialSyncBackupStep: SyncChoiceBackupStep | undefined = pendingInitialSync && {
    completed: pendingInitialSync.backupDownloadedForBaseline === pendingInitialSync.baseline,
    actionLabel: t.syncStepBackupAction,
    retryLabel: t.syncStepBackupRetry,
    completedHint: t.syncStepBackupDone(pendingInitialSync.backupFilename),
    onBackup: handleBackupInitialSync,
  };

  const initialSyncOptions: readonly SyncChoiceOption<BookmarkInitialSyncBaseline>[] = pendingInitialSync ? [
    { value: 'browser', title: t.initialSyncBrowserTitle, badge: t.initialSyncCount(pendingInitialSync.context.browserCount), description: t.initialSyncBrowserOptionDesc(pendingInitialSync.context.localCount) },
    { value: 'dotmark', title: t.initialSyncDotmarkTitle, badge: t.initialSyncCount(pendingInitialSync.context.localCount), description: t.initialSyncDotmarkOptionDesc(pendingInitialSync.context.browserCount) },
  ] : [];
  const initialSyncNotice: SyncChoiceNotice | undefined = pendingInitialSync && {
    kind: 'warning', lead: t.initialSyncWarning(pendingInitialSync.baseline), hint: t.confirmBrowserDownloadHint,
    body: t.initialSyncBackupNotice(
      pendingInitialSync.backupFilename, pendingInitialSync.baseline,
      pendingInitialSync.baseline === 'browser' ? pendingInitialSync.context.localCount : pendingInitialSync.context.browserCount,
    ),
  };

  const statusBadge = permitted === false ? t.bookmarkPermissionNeeded : lastSync ? t.bookmarkSynced : t.bookmarkReady;
  const backupUpdatedLabel = backupInfo.updatedAt > 0 ? new Date(backupInfo.updatedAt).toLocaleString(locale) : undefined;
  const diffEntries = preview ? [...preview.pullFromChrome, ...preview.pushToChrome, ...preview.updated, ...preview.deleteFromLocal, ...preview.deleteFromChrome] : [];
  const diffTags: Record<BookmarkDiffEntry['kind'], string> = {
    pull: t.bookmarkDiffPull, push: t.bookmarkDiffPush,
    'delete-local': t.bookmarkDiffDeleteLocal, 'delete-chrome': t.bookmarkDiffDeleteChrome, update: t.bookmarkDiffUpdate,
  };

  return (
    <section className="settings-card liquid-glass-card" aria-labelledby="settings-collection">
      <div className="settings-section-heading">
        <div className="settings-row-copy"><h2 id="settings-collection">{t.collection}</h2><p>{t.collectionDescription}</p></div>
      </div>

      <SettingsInsetCard
        testId="bookmark-sync-card" icon="bookmark" title={t.bookmarkSync}
        badge={statusBadge} badgeActive={permitted !== false && Boolean(lastSync)}
      >
        <SettingsRow label={t.bookmarkSyncDescription} description={t.bookmarkBackupStatus(backupInfo.count, backupUpdatedLabel)}>
          <button className="settings-button" type="button" disabled={bookmarkBusy || backupBusy} onClick={handlePreview}>{t.previewChanges}</button>
          <button ref={syncTriggerRef} className="settings-button settings-primary" type="button" disabled={bookmarkBusy || backupBusy} onClick={handleSyncNow}>
            {bookmarkBusy ? t.bookmarkSyncing : t.syncNow}
          </button>
        </SettingsRow>
        <p className="settings-meta-line">{t.bookmarkBrowserScope(roots.map(root => root.title))}</p>
        {lastSync && <p className="settings-meta-line">{t.bookmarkLastSynced(new Date(lastSync.at).toLocaleString(locale), lastSync.targetPath)}</p>}
        {preview && (
          <div className="settings-diff-panel" role="region" aria-label={t.previewChanges}>
            <div className="settings-inset-header">
              <span className="settings-muted">
                {t.bookmarkPreviewSummary(
                  preview.pullFromChrome.length, preview.pushToChrome.length, preview.updated.length,
                  preview.deleteFromLocal.length + preview.deleteFromChrome.length, preview.unchangedCount,
                )}
              </span>
              <button className="settings-icon-button" type="button" aria-label={t.close} title={t.close} onClick={() => setPreview(undefined)}>
                <PopupIcon name="close" />
              </button>
            </div>
            {!lastSync && <p className="settings-muted" data-testid="initial-sync-preview-hint">{t.initialSyncPreviewHint}</p>}
            {preview.externalChanges > 0 && <p className="settings-muted">{t.bookmarkExternalChanges(preview.externalChanges)}</p>}
            {diffEntries.length === 0 ? <p className="settings-muted">{t.bookmarkNoChanges}</p> : (
              <ul className="settings-diff-list">
                {diffEntries.map((entry, index) => (
                  <li key={`${entry.kind}:${entry.localId ?? entry.chromeBookmarkId ?? index}`}>
                    <span className="settings-diff-tag">{diffTags[entry.kind]}</span>
                    <span className="settings-diff-title" title={entry.url}>{entry.title}</span>
                    <span className="settings-diff-folder">{[entry.rootTitle, ...entry.folderPath].join(' / ')}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
        <SettingsFeedbackLine feedback={bookmarkFeedback} spaced />
      </SettingsInsetCard>

      <SettingsBackupCard
        locale={locale} testId="backup-bookmarks" icon="bookmark" title={t.bookmarkBackupTitle}
        description={t.bookmarkBackupDescription} accept=".html,.htm,text/html" inputLabel={t.restoreBookmarkBackupAria}
        disabled={bookmarkBusy || Boolean(pendingInitialSync)} onBusyChange={busy => { if (mountedRef.current) setBackupBusy(busy); }}
        backup={{
          filename: () => `dotmark-bookmarks-backup-${dateStamp()}.html`,
          title: t.confirmBackupBookmarksTitle, description: t.confirmBackupBookmarksDescription,
          run: async filename => {
            if (!await ensurePrivacyUnlocked(true)) throw new Error('PRIVACY_LOCK_REQUIRED');
            const html = await exportBookmarkHtml();
            if (mountedRef.current) downloadTextFile(html, 'text/html;charset=utf-8', filename);
            return t.bookmarkBackupExported((html.match(/<DT><A\s/g) ?? []).length);
          },
        }}
        restore={{
          parse: previewBookmarkHtmlFile, title: t.confirmRestoreBookmarksTitle, description: t.confirmRestoreBookmarksDescription,
          warning: () => ({ lead: t.confirmRestoreBookmarksWarningLead, body: t.confirmRestoreBookmarksWarningBody(backupInfo.count) }),
          danger: true, details: parsed => [t.confirmBookmarksSummary(parsed.bookmarkCount, parsed.folderCount)],
          run: async text => {
            // Request bookmarks permission synchronously before awaiting privacy unlock so Chrome keeps the user gesture.
            if (!await ensureBookmarkPermission()) throw new Error('BOOKMARK_PERMISSION_DENIED');
            if (!await ensurePrivacyUnlocked(true)) throw new Error('PRIVACY_LOCK_REQUIRED');
            const result = await importBookmarkHtml(text, { bookmarksApi: chrome.bookmarks });
            if (mountedRef.current && result.summary) setLastSync(result.summary);
            await refreshBackupInfo();
            if (mountedRef.current) setPreview(undefined);
            return t.htmlRestoreSummary(result.restored, result.removed, result.browserRemoved, result.skipped);
          },
          error: htmlTransferError,
        }}
      />

      <SettingsInsetCard testId="bookmark-auto-fetch-card" icon="auto_awesome" title={t.autoFetchBookmarkMeta}
        badge={autoFetchGranted ? t.autoFetchStatusOn : t.autoFetchStatusOff} badgeActive={autoFetchGranted}>
        <SettingsRow label={t.autoFetchBookmarkMetaHint}>
          <input className="settings-switch" type="checkbox" role="switch" aria-label={t.autoFetchBookmarkMeta}
            checked={autoFetchGranted} disabled={autoFetchBusy} onChange={event => void toggleAutoFetch(event.currentTarget.checked)} />
        </SettingsRow>
        <SettingsFeedbackLine feedback={autoFetchFeedback === undefined ? undefined : { kind: 'ok', text: autoFetchFeedback ? t.autoFetchEnabled : t.autoFetchDisabled }} spaced />
      </SettingsInsetCard>

      <p className="settings-hint"><PopupIcon name="help" />{t.browserSyncHint}</p>

      <SyncChoiceModal
        open={Boolean(pendingInitialSync)} testId="initial-bookmark-sync-modal" titleId="initial-bookmark-sync-title"
        radioName="initial-bookmark-baseline" title={t.initialSyncTitle} description={t.initialSyncDescription}
        options={initialSyncOptions} selected={pendingInitialSync?.baseline ?? 'browser'} notice={initialSyncNotice}
        backupStep={initialSyncBackupStep} error={initialSyncError}
        confirmLabel={bookmarkBusy ? t.bookmarkSyncing : t.syncStepStartSync}
        cancelLabel={t.cancel} closeLabel={t.close} busy={bookmarkBusy} returnFocusRef={syncTriggerRef}
        onSelect={baseline => {
          setInitialSyncError(undefined);
          setPendingInitialSync(current => current ? {
            ...current,
            baseline,
            backupDownloadedForBaseline: current.backupDownloadedForBaseline === baseline ? current.backupDownloadedForBaseline : undefined,
          } : current);
        }}
        onConfirm={handleConfirmInitialSync} onCancel={() => { if (!bookmarkBusy) { setInitialSyncError(undefined); setPendingInitialSync(undefined); } }}
      />

      <PrivacyUnlockModal
        open={privacyUnlockOpen}
        locale={locale}
        reason="modify"
        onUnlocked={() => finishPrivacyUnlock(true)}
        onCancel={() => finishPrivacyUnlock(false)}
      />
    </section>
  );
}
