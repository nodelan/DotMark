import { useEffect, useRef, useState } from 'react';
import { db } from '../core/db/database';
import { diagnosticRetentionDays, listDiagnostics, logDiagnostic, pruneExpiredDiagnostics } from '../core/db/library';
import type { Language } from '../core/db/types';
import {
  applyReadyStoreUpdate, checkStoreUpdate, resolveDistributionChannel, resolveDistributionChannelSync,
  type StoreTarget, type StoreUpdateCheckResult,
} from '../core/update';
import { settingsMessages } from './board-messages';
import { useLiveSubscription, useMountedRef } from './library-hooks';
import { PopupIcon } from './popup-parts';
import { SettingsRow } from './settings-confirm-modal';
import { downloadTextFile } from './settings-transfer-helpers';

type UpdateResult =
  | StoreUpdateCheckResult
  | { status: 'checking' | 'reloading' };

export function SettingsDiagnostics({ locale }: { locale: Language }) {
  const t = settingsMessages[locale];
  const { version } = chrome.runtime.getManifest();
  const sectionRef = useRef<HTMLElement>(null);
  const mountedRef = useMountedRef();
  const checkSeqRef = useRef(0);
  const [pages, setPages] = useState<number | null>();
  const [channel, setChannel] = useState<StoreTarget>(() => resolveDistributionChannelSync());
  const [update, setUpdate] = useState<UpdateResult>();
  const [exporting, setExporting] = useState(false);
  const [exportFailed, setExportFailed] = useState(false);

  useLiveSubscription(
    () => db.items.filter(item => item.entryType === 'webpage' && item.deletedAt === null).count(),
    [],
    { onNext: setPages, onError: () => { setPages(null); void logDiagnostic('settings', 'count-failed'); } },
  );

  useEffect(() => {
    let alive = true;
    void resolveDistributionChannel().then(next => { if (alive) setChannel(next); }, () => {});
    return () => { alive = false; };
  }, []);

  useEffect(() => {
    if (window.location.hash === '#updates') sectionRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
  }, []);

  async function checkUpdate() {
    const seq = ++checkSeqRef.current;
    setUpdate({ status: 'checking' });
    try {
      const result = await checkStoreUpdate({ store: channel });
      if (!mountedRef.current || seq !== checkSeqRef.current) return;
      setUpdate(result);
      const detail = result.status === 'store_update_available' ? 'store-available'
        : result.status === 'store_current' ? 'store-current'
          : result.status === 'store_ahead' ? 'store-ahead'
            : result.status === 'store_unavailable' ? 'store-unavailable'
              : result.status === 'store_throttled' ? 'store-throttled' : 'failed';
      void logDiagnostic('update', detail);
    } catch {
      if (mountedRef.current && seq === checkSeqRef.current) {
        setUpdate({ status: 'failed', store: channel, storeUrl: '' });
      }
      void logDiagnostic('update', 'failed');
    }
  }

  async function applyUpdate() {
    if (update?.status !== 'store_update_available' || !update.readyToReload) return;
    setUpdate({ status: 'reloading' });
    try {
      await applyReadyStoreUpdate();
    } catch {
      if (mountedRef.current) setUpdate({ status: 'failed', store: update.store, storeUrl: update.storeUrl });
      void logDiagnostic('update', 'failed');
    }
  }

  async function exportLog() {
    setExporting(true);
    setExportFailed(false);
    try {
      const exportedAt = new Date().toISOString();
      await pruneExpiredDiagnostics();
      const entries = await listDiagnostics();
      if (!mountedRef.current) return;
      const data = { version, exportedAt, entries: entries.map(({ at, event, detail }) => ({ at: new Date(at).toISOString(), event, detail })) };
      downloadTextFile(JSON.stringify(data, null, 2), 'application/json', `dotmark-diagnostics-${exportedAt.replaceAll(':', '-')}.json`);
    } catch { if (mountedRef.current) setExportFailed(true); }
    finally { if (mountedRef.current) setExporting(false); }
  }

  const storeName = (store: StoreTarget) => (
    store === 'edge' ? t.updateStoreEdge : store === 'chrome' ? t.updateStoreChrome : t.updateStoreGitHub
  );
  const isCommunityDownloadReady = update?.status === 'store_update_available' && update.store === 'github';
  const updateMessage = !update ? '' : {
    checking: t.checkingUpdate,
    reloading: t.reloadingUpdate,
    failed: t.updateFailed,
    store_update_available: update.status === 'store_update_available'
      ? (update.readyToReload
        ? t.updateStoreReady(storeName(update.store), update.latestVersion)
        : t.updateStoreOutdated(storeName(update.store), update.currentVersion, update.latestVersion))
      : '',
    store_current: update.status === 'store_current'
      ? t.updateStoreCurrent(storeName(update.store), update.currentVersion)
      : '',
    store_ahead: update.status === 'store_ahead'
      ? t.updateStoreAhead(storeName(update.store), update.currentVersion, update.latestVersion)
      : '',
    store_unavailable: update.status === 'store_unavailable'
      ? t.updateStoreUnavailable(storeName(update.store), update.currentVersion)
      : '',
    store_throttled: update.status === 'store_throttled'
      ? t.updateStoreThrottled(storeName(update.store))
      : '',
  }[update.status];
  const isUpdateError = update?.status === 'failed' || update?.status === 'store_throttled';
  const busy = update?.status === 'checking' || update?.status === 'reloading';

  return (
    <section ref={sectionRef} id="updates" className="settings-card settings-diagnostics liquid-glass-card" aria-labelledby="settings-diagnostics">
      <div className="settings-section-heading">
        <h2 id="settings-diagnostics" className="settings-diagnostics-title"><PopupIcon name="help" />{t.diagnostics}</h2>
      </div>
      <dl className="settings-rows">
        <div className="settings-row">
          <dt>{t.savedPages}</dt>
          <dd>{pages === null ? t.diagnosticsFailed : pages?.toLocaleString(locale) ?? t.loading}</dd>
        </div>
        <div className="settings-row settings-version-row" data-testid="version-row">
          <dt className="settings-version-term">
            <span className="settings-version-heading">
              <span>{t.version}</span>
              <span className="settings-version-number" data-testid="version-number">{version}</span>
            </span>
            <span className="settings-version-channel settings-muted" data-testid="version-channel-label">
              {t.versionChannelLabel[channel]}
            </span>
            <p role="status" className={`settings-version-status ${isUpdateError ? 'settings-error' : 'settings-muted'}`}>{updateMessage}</p>
          </dt>
          <dd className="settings-version-cell">
            <div className="settings-actions">
              {isCommunityDownloadReady ? (
                <a className="settings-button settings-primary" data-testid="store-update-link"
                  href={update.storeUrl} target="_blank" rel="noreferrer">{t.updateDownload}<span aria-hidden="true">↗</span></a>
              ) : (
                <>
                  <button type="button" className="settings-button" disabled={busy} onClick={() => void checkUpdate()}>{t.checkUpdate}</button>
                  {update?.status === 'store_update_available' && update.readyToReload && (
                    <button type="button" className="settings-button settings-primary" disabled={busy}
                      data-testid="store-reload-update-button" onClick={() => void applyUpdate()}>{t.updateReloadNow}</button>
                  )}
                  {update?.status === 'store_update_available' && !update.readyToReload && (
                    <a className="settings-button settings-primary" data-testid="store-update-link"
                      href={update.storeUrl} target="_blank" rel="noreferrer">{t.updateOpenStore(storeName(update.store))}<span aria-hidden="true">↗</span></a>
                  )}
                </>
              )}
            </div>
          </dd>
        </div>
      </dl>
      <div className="settings-rows settings-diagnostics-actions">
        <SettingsRow testId="diagnostic-log-row" label={t.diagnosticLog} description={t.diagnosticLogDescription(diagnosticRetentionDays)}
          feedback={exportFailed ? { kind: 'error', text: t.exportLogFailed } : undefined}>
          <button type="button" className="settings-button" disabled={exporting} onClick={() => void exportLog()}>{t.exportLog}</button>
        </SettingsRow>
      </div>
    </section>
  );
}
