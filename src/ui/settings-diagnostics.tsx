import { useEffect, useRef, useState } from 'react';
import { db } from '../core/db/database';
import { diagnosticRetentionDays, listDiagnostics, logDiagnostic, pruneExpiredDiagnostics } from '../core/db/library';
import type { Language } from '../core/db/types';
import {
  checkLocalDiskUpdate, checkOnlineGitHubUpdate, clearAvailableUpdate, consumeLocalHotUpgradeResult,
  loadUpdateChannel, recordCloudUpdateAvailable, setAvailableUpdate, setUpdateChannel, triggerLocalHotUpgrade,
  type LocalUpdateCheckResult, type OnlineUpdateCheckResult, type UpdateChannel,
} from '../core/update';
import { settingsMessages } from './board-messages';
import { useLiveSubscription, useMountedRef } from './library-hooks';
import { PopupIcon } from './popup-parts';
import { SegmentedChoice, SettingsRow } from './settings-confirm-modal';
import { downloadTextFile } from './settings-transfer-helpers';

const updateChannels: readonly UpdateChannel[] = ['local', 'cloud'];

type UpdateResult =
  | LocalUpdateCheckResult
  | OnlineUpdateCheckResult
  | { status: 'checking' | 'reloading' }
  | { status: 'local_reloaded'; fromVersion: string; toVersion: string; versionChanged: boolean };

export function SettingsDiagnostics({ locale }: { locale: Language }) {
  const t = settingsMessages[locale];
  const { version } = chrome.runtime.getManifest();
  const sectionRef = useRef<HTMLElement>(null);
  const mountedRef = useMountedRef();
  const checkSeqRef = useRef(0);
  const [pages, setPages] = useState<number | null>();
  const [channel, setChannel] = useState<UpdateChannel>();
  const [update, setUpdate] = useState<UpdateResult>();
  const [exporting, setExporting] = useState(false);
  const [exportFailed, setExportFailed] = useState(false);

  useLiveSubscription(
    () => db.items.filter(item => item.entryType === 'webpage' && item.deletedAt === null).count(),
    [],
    { onNext: setPages, onError: () => { setPages(null); void logDiagnostic('settings', 'count-failed'); } },
  );

  useEffect(() => {
    let cancelled = false;
    void loadUpdateChannel().then(resolved => { if (!cancelled) setChannel(current => current ?? resolved); }, () => {});
    void consumeLocalHotUpgradeResult().then(result => { if (!cancelled && result) setUpdate({ status: 'local_reloaded', ...result }); }, () => {});
    if (window.location.hash === '#updates') sectionRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
    return () => { cancelled = true; };
  }, []);

  async function switchChannel(next: UpdateChannel) {
    const seq = ++checkSeqRef.current;
    setChannel(next);
    setUpdate({ status: 'checking' });
    await Promise.all([setUpdateChannel(next), clearAvailableUpdate()]).catch(() => {
      void logDiagnostic('settings', 'save-failed');
    });
    if (!mountedRef.current || seq !== checkSeqRef.current) return;
    await checkUpdate(next, seq);
  }

  async function checkUpdate(overrideChannel?: UpdateChannel, existingSeq?: number) {
    const seq = existingSeq ?? ++checkSeqRef.current;
    setUpdate({ status: 'checking' });
    try {
      const activeChannel = overrideChannel ?? channel ?? await loadUpdateChannel();
      if (!mountedRef.current || seq !== checkSeqRef.current) return;
      if (!channel) setChannel(activeChannel);

      if (activeChannel === 'local') {
        const result = await checkLocalDiskUpdate();
        if (!mountedRef.current || seq !== checkSeqRef.current) return;
        setUpdate(result);
        if (result.status === 'local_available') {
          void setAvailableUpdate({
            channel: 'local', kind: result.kind, currentVersion: result.currentVersion, nextVersion: result.nextVersion,
            ...(result.nextBuildId ? { nextBuildId: result.nextBuildId } : {}), readyToReload: true, detectedAt: Date.now(),
          });
          void logDiagnostic('update', result.kind === 'rebuild' ? 'local-rebuild' : 'local-available');
        } else {
          if (result.status === 'local_current' || result.status === 'local_unsupported') void clearAvailableUpdate();
          void logDiagnostic('update', result.status === 'local_current' ? 'local-current'
            : result.status === 'local_unsupported' ? 'local-unsupported' : 'failed');
        }
        return;
      }

      const result = await checkOnlineGitHubUpdate();
      if (!mountedRef.current || seq !== checkSeqRef.current) return;
      setUpdate(result);
      if (result.status === 'online_update_available') {
        void recordCloudUpdateAvailable(result.latestVersion, { runningVersion: result.currentVersion, readyToReload: false });
        void logDiagnostic('update', 'online-available');
      } else if (result.status === 'online_current') {
        void clearAvailableUpdate();
        void logDiagnostic('update', 'online-current');
      } else if (result.status === 'online_ahead') {
        void clearAvailableUpdate();
        void logDiagnostic('update', 'online-ahead');
      } else if (result.status === 'online_no_release') {
        void clearAvailableUpdate();
        void logDiagnostic('update', 'online-no-release');
      } else if (result.status === 'online_repo_private') {
        void clearAvailableUpdate();
        void logDiagnostic('update', 'online-repo-private');
      } else if (result.status === 'online_rate_limited') {
        void clearAvailableUpdate();
        void logDiagnostic('update', 'online-rate-limited');
      } else {
        void logDiagnostic('update', 'failed');
      }
    } catch {
      if (mountedRef.current && seq === checkSeqRef.current) setUpdate({ status: 'failed' });
      void logDiagnostic('update', 'failed');
    }
  }

  async function applyLocalUpgrade() {
    if (update?.status !== 'local_available') return;
    setUpdate({ status: 'reloading' });
    try {
      const currentWindow = await chrome.windows?.getCurrent?.().catch(() => undefined);
      await triggerLocalHotUpgrade({
        targetVersion: update.nextVersion, targetBuildId: update.nextBuildId,
        reopenSettings: true, reopenWindowId: currentWindow?.id,
      });
    } catch {
      if (mountedRef.current) setUpdate({ status: 'failed' });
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

  const updateMessage = !update ? '' : {
    checking: t.checkingUpdate, reloading: t.reloadingUpdate,
    local_unsupported: t.updateLocalUnsupported, failed: t.updateFailed,
    online_update_available: update.status === 'online_update_available' ? t.updateOnlineOutdated(update.currentVersion, update.latestVersion) : '',
    online_current: update.status === 'online_current' ? t.updateOnlineCurrent(update.currentVersion) : '',
    online_ahead: update.status === 'online_ahead' ? t.updateOnlineAhead(update.currentVersion, update.latestVersion) : '',
    online_no_release: update.status === 'online_no_release' ? t.updateOnlineNoRelease(update.currentVersion) : '',
    online_repo_private: t.updateOnlineRepoPrivate,
    online_rate_limited: t.updateOnlineRateLimited,
    local_current: update.status === 'local_current' ? t.updateLocalCurrent(update.currentVersion) : '',
    local_available: update.status === 'local_available'
      ? (update.kind === 'rebuild' ? t.updateLocalRebuild(update.nextVersion) : t.updateLocalAvailable(update.nextVersion)) : '',
    local_reloaded: update.status === 'local_reloaded' ? t.updateLocalReloaded(update.fromVersion, update.toVersion) : '',
  }[update.status];
  const isUpdateError = update?.status === 'failed' || update?.status === 'online_rate_limited';

  const busy = update?.status === 'checking' || update?.status === 'reloading';
  const channelLabels: Record<UpdateChannel, string> = { local: t.updateChannelLocal, cloud: t.updateChannelCloud };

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
          <dt>{t.version}</dt>
          <dd className="settings-version-cell">
            <div className="settings-actions">
              <span>{version}</span>
              <button type="button" className="settings-button" disabled={busy} onClick={() => void checkUpdate()}>{t.checkUpdate}</button>
              {channel === 'local' && update?.status === 'local_available' && (
                <button type="button" className="settings-button settings-primary" disabled={busy}
                  data-testid="local-hot-upgrade-button" onClick={() => void applyLocalUpgrade()}>{t.hotUpgradeNow}</button>
              )}
              {channel === 'cloud' && update?.status === 'online_update_available' && (
                <a className="settings-button settings-primary" data-testid="online-release-link"
                  href={update.releaseUrl} target="_blank" rel="noreferrer">{t.updateOpenGitHub}<span aria-hidden="true">↗</span></a>
              )}
            </div>
            <p role="status" className={`settings-version-status ${isUpdateError ? 'settings-error' : 'settings-muted'}`}>{updateMessage}</p>
          </dd>
        </div>
        <div className="settings-row" data-testid="update-channel-row">
          <div className="settings-row-copy"><dt>{t.updateChannel}</dt><p>{t.updateChannelDescription}</p></div>
          <dd className="settings-actions">
            <SegmentedChoice label={t.updateChannel} value={channel} values={updateChannels}
              labelFor={option => channelLabels[option]} disabled={busy} onChange={switchChannel} />
          </dd>
        </div>
      </dl>
      <div className="settings-rows settings-diagnostics-actions">
        <SettingsRow testId="diagnostic-log-row" label={t.diagnosticLog} description={t.diagnosticLogDescription(diagnosticRetentionDays)}
          feedback={exportFailed ? { kind: 'error', text: t.exportLogFailed } : undefined}>
          <button type="button" className="settings-button" disabled={exporting} onClick={() => void exportLog()}>{t.exportLog}</button>
        </SettingsRow>
        {([[t.clearAll, t.clearAllDescription], [t.reset, t.resetDescription]] as const).map(([label, description]) => (
          <SettingsRow key={label} label={label} description={description}>
            <button className="settings-button settings-danger" type="button" disabled>{label}</button>
          </SettingsRow>
        ))}
      </div>
    </section>
  );
}
