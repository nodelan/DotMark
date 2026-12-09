import { liveQuery } from 'dexie';
import { useEffect, useRef, useState } from 'react';
import { db } from '../core/db/database';
import {
  diagnosticRetentionDays, listDiagnostics, logDiagnostic, pruneExpiredDiagnostics,
} from '../core/db/library';
import type { Language } from '../core/db/types';
import {
  checkLocalDiskUpdate, clearAvailableUpdate, consumeLocalHotUpgradeResult, loadUpdateChannel,
  recordCloudUpdateAvailable, setAvailableUpdate, setUpdateChannel, triggerLocalHotUpgrade,
  type LocalUpdateCheckResult, type UpdateChannel,
} from '../core/update';
import { settingsMessages } from './board-messages';
import { PopupIcon } from './popup-parts';
import { downloadBlob } from './settings-transfer-helpers';

const tagsUrl = 'https://github.com/nodelan/DotMark/tags';
const updateChannels: readonly UpdateChannel[] = ['local', 'cloud'];

type UpdateResult =
  | chrome.runtime.RequestUpdateCheckResult
  | LocalUpdateCheckResult
  | { status: 'checking' | 'reloading' | 'manual' }
  | { status: 'local_reloaded'; fromVersion: string; toVersion: string; versionChanged: boolean };

export function SettingsDiagnostics({ locale }: { locale: Language }) {
  const t = settingsMessages[locale];
  const { version } = chrome.runtime.getManifest();
  const sectionRef = useRef<HTMLElement>(null);
  const [pages, setPages] = useState<number | null>();
  const [channel, setChannel] = useState<UpdateChannel>();
  const [update, setUpdate] = useState<UpdateResult>();
  const [exporting, setExporting] = useState(false);
  const [exportFailed, setExportFailed] = useState(false);

  useEffect(() => {
    const count = liveQuery(() => db.items
      .filter(item => item.entryType === 'webpage' && item.deletedAt === null).count()).subscribe({
      next: setPages,
      error: () => {
        setPages(null);
        void logDiagnostic('settings', 'count-failed');
      },
    });
    return () => { count.unsubscribe(); };
  }, []);

  useEffect(() => {
    let cancelled = false;
    void loadUpdateChannel().then(resolved => {
      if (!cancelled) setChannel(resolved);
    });
    void consumeLocalHotUpgradeResult().then(result => {
      if (cancelled || !result) return;
      setUpdate({
        status: 'local_reloaded',
        fromVersion: result.fromVersion,
        toVersion: result.toVersion,
        versionChanged: result.versionChanged,
      });
    });
    if (window.location.hash === '#updates') {
      sectionRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
    }
    return () => { cancelled = true; };
  }, []);

  function switchChannel(next: UpdateChannel) {
    setChannel(next);
    setUpdate(undefined);
    void Promise.all([setUpdateChannel(next), clearAvailableUpdate()]).catch(() => {
      void logDiagnostic('settings', 'save-failed');
    });
  }

  async function checkUpdate() {
    setUpdate({ status: 'checking' });
    try {
      const activeChannel = channel ?? await loadUpdateChannel();
      if (!channel) setChannel(activeChannel);

      if (activeChannel === 'local') {
        const result = await checkLocalDiskUpdate();
        setUpdate(result);
        if (result.status === 'local_current') {
          void clearAvailableUpdate();
          void logDiagnostic('update', 'local-current');
        } else if (result.status === 'local_available') {
          void setAvailableUpdate({
            channel: 'local',
            kind: result.kind,
            currentVersion: result.currentVersion,
            nextVersion: result.nextVersion,
            ...(result.nextBuildId ? { nextBuildId: result.nextBuildId } : {}),
            readyToReload: true,
            detectedAt: Date.now(),
          });
          void logDiagnostic('update', result.kind === 'rebuild' ? 'local-rebuild' : 'local-available');
        } else if (result.status === 'local_unsupported') {
          void clearAvailableUpdate();
          void logDiagnostic('update', 'local-unsupported');
        } else void logDiagnostic('update', 'failed');
        return;
      }

      const self = await chrome.management.getSelf();
      if (self.installType === 'development') {
        await chrome.tabs.create({ url: tagsUrl });
        setUpdate({ status: 'manual' });
        void logDiagnostic('update', 'manual');
        return;
      }
      const result = await chrome.runtime.requestUpdateCheck();
      setUpdate(result);
      if (result.status === 'update_available') {
        void recordCloudUpdateAvailable(result.version, { readyToReload: false });
      } else if (result.status === 'no_update') {
        void clearAvailableUpdate();
      }
      void logDiagnostic('update', result.status);
    } catch {
      setUpdate({ status: 'failed' });
      void logDiagnostic('update', 'failed');
    }
  }

  async function applyLocalUpgrade() {
    if (update?.status !== 'local_available') return;
    setUpdate({ status: 'reloading' });
    try {
      const currentWindow = await chrome.windows?.getCurrent?.().catch(() => undefined);
      await triggerLocalHotUpgrade({
        targetVersion: update.nextVersion,
        targetBuildId: update.nextBuildId,
        reopenSettings: true,
        reopenWindowId: currentWindow?.id,
      });
    } catch {
      setUpdate({ status: 'failed' });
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
      const data = {
        version,
        exportedAt,
        entries: entries.map(({ at, event, detail }) => ({ at: new Date(at).toISOString(), event, detail })),
      };
      downloadBlob(
        new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }),
        `dotmark-diagnostics-${exportedAt.replaceAll(':', '-')}.json`,
      );
    } catch {
      setExportFailed(true);
    } finally {
      setExporting(false);
    }
  }

  function renderUpdateMessage(state?: UpdateResult): string {
    if (!state) return '';
    switch (state.status) {
      case 'checking': return t.checkingUpdate;
      case 'reloading': return t.reloadingUpdate;
      case 'manual': return t.updateManual;
      case 'no_update': return t.updateCurrent;
      case 'update_available':
        return state.version ? t.updateAvailableVersion(state.version) : t.updateAvailable;
      case 'throttled': return t.updateThrottled;
      case 'local_current': return t.updateLocalCurrent(state.currentVersion);
      case 'local_available':
        return state.kind === 'rebuild'
          ? t.updateLocalRebuild(state.nextVersion)
          : t.updateLocalAvailable(state.nextVersion);
      case 'local_unsupported': return t.updateLocalUnsupported;
      case 'local_reloaded': return t.updateLocalReloaded(state.fromVersion, state.toVersion);
      case 'failed': return t.updateFailed;
    }
  }

  const busy = update?.status === 'checking' || update?.status === 'reloading';
  const showHotUpgrade = channel === 'local' && update?.status === 'local_available';
  const channelLabels: Record<UpdateChannel, string> = {
    local: t.updateChannelLocal,
    cloud: t.updateChannelCloud,
  };

  return <section
    ref={sectionRef}
    id="updates"
    className="settings-card settings-diagnostics liquid-glass-card"
    aria-labelledby="settings-diagnostics"
  >
    <div className="settings-section-heading">
      <h2 id="settings-diagnostics" className="settings-diagnostics-title">
        <PopupIcon name="help" />{t.diagnostics}
      </h2>
    </div>
    <dl className="settings-rows">
      <div className="settings-row"><dt>{t.savedPages}</dt>
        <dd>{pages === null ? t.diagnosticsFailed : pages?.toLocaleString(locale) ?? t.loading}</dd></div>
      <div className="settings-row"><dt>{t.version}</dt><dd className="settings-actions">
        <span>{version}</span>
        <button type="button" className="settings-button" disabled={busy} onClick={() => void checkUpdate()}>
          {t.checkUpdate}
        </button>
        {showHotUpgrade && <button
          type="button"
          className="settings-button settings-primary"
          disabled={busy}
          data-testid="local-hot-upgrade-button"
          onClick={() => void applyLocalUpgrade()}
        >
          {t.hotUpgradeNow}
        </button>}
      </dd></div>
      <div className="settings-row" data-testid="update-channel-row">
        <div className="settings-row-copy">
          <dt>{t.updateChannel}</dt>
          <p>{t.updateChannelDescription}</p>
        </div>
        <dd className="settings-actions">
          <div className="settings-segments" role="group" aria-label={t.updateChannel}>
            {updateChannels.map(option => <button
              key={option}
              type="button"
              value={option}
              aria-pressed={channel === option}
              disabled={busy}
              onClick={() => switchChannel(option)}
            >{channelLabels[option]}</button>)}
          </div>
        </dd>
      </div>
    </dl>
    <p role="status" className={update?.status === 'failed' ? 'settings-error' : 'settings-muted'}>
      {renderUpdateMessage(update)}
    </p>
    <div className="settings-rows settings-diagnostics-actions">
      <div className="settings-row" data-testid="diagnostic-log-row">
        <div className="settings-row-copy">
          <span>{t.diagnosticLog}</span>
          <p>{t.diagnosticLogDescription(diagnosticRetentionDays)}</p>
          {exportFailed && <p className="settings-error" role="alert">{t.exportLogFailed}</p>}
        </div>
        <div className="settings-actions">
          <button type="button" className="settings-button" disabled={exporting} onClick={() => void exportLog()}>
            {t.exportLog}
          </button>
        </div>
      </div>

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
  </section>;
}
