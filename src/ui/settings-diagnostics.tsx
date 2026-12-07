import { liveQuery } from 'dexie';
import { useEffect, useState } from 'react';
import { db } from '../core/db/database';
import { diagnosticLimit, listDiagnostics, logDiagnostic } from '../core/db/library';
import type { Language } from '../core/db/types';
import { settingsMessages } from './board-messages';
import { PopupIcon } from './popup-parts';

const tagsUrl = 'https://github.com/nodelan/DotMark/tags';
type UpdateResult = chrome.runtime.RequestUpdateCheckResult | { status: 'checking' | 'manual' | 'failed' };

export function SettingsDiagnostics({ locale }: { locale: Language }) {
  const t = settingsMessages[locale];
  const { version } = chrome.runtime.getManifest();
  const [pages, setPages] = useState<number | null>();
  const [entries, setEntries] = useState<Awaited<ReturnType<typeof listDiagnostics>> | null>();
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
    const log = liveQuery(listDiagnostics).subscribe({ next: setEntries, error: () => setEntries(null) });
    return () => { count.unsubscribe(); log.unsubscribe(); };
  }, []);

  async function checkUpdate() {
    setUpdate({ status: 'checking' });
    try {
      const self = await chrome.management.getSelf();
      if (self.installType === 'development') {
        await chrome.tabs.create({ url: tagsUrl });
        setUpdate({ status: 'manual' });
        void logDiagnostic('update', 'manual');
        return;
      }
      const result = await chrome.runtime.requestUpdateCheck();
      setUpdate(result);
      void logDiagnostic('update', result.status);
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
      const entries = await listDiagnostics();
      const data = {
        version,
        exportedAt,
        entries: entries.map(({ at, event, detail }) => ({ at: new Date(at).toISOString(), event, detail })),
      };
      const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = `dotmark-diagnostics-${exportedAt.replaceAll(':', '-')}.json`;
      try {
        link.click();
      } finally {
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
    } catch {
      setExportFailed(true);
    } finally {
      setExporting(false);
    }
  }

  const updateMessage = {
    checking: t.checkingUpdate,
    manual: t.updateManual,
    no_update: t.updateCurrent,
    update_available: update?.status === 'update_available' && update.version
      ? t.updateAvailableVersion(update.version) : t.updateAvailable,
    throttled: t.updateThrottled,
    failed: t.updateFailed,
  };

  return <details className="settings-card settings-diagnostics liquid-glass-card">
    <summary><PopupIcon name="help" />{t.diagnostics}<PopupIcon name="expand_more" className="settings-chevron" /></summary>
    <dl className="settings-rows">
      <div className="settings-row"><dt>{t.savedPages}</dt>
        <dd>{pages === null ? t.diagnosticsFailed : pages?.toLocaleString(locale) ?? t.loading}</dd></div>
      <div className="settings-row"><dt>{t.version}</dt><dd className="settings-actions">
        <span>{version}</span>
        <button type="button" className="settings-button" disabled={update?.status === 'checking'} onClick={() => void checkUpdate()}>
          {t.checkUpdate}
        </button>
      </dd></div>
    </dl>
    <p role="status" className={update?.status === 'failed' ? 'settings-error' : 'settings-muted'}>
      {update && updateMessage[update.status]}
    </p>
    <section className="settings-log" aria-labelledby="settings-log-heading">
      <div className="settings-section-heading">
        <div className="settings-row-copy">
          <h3 id="settings-log-heading">{t.diagnosticLog}</h3>
          <p>{t.diagnosticLogDescription(diagnosticLimit)}</p>
        </div>
        <button type="button" className="settings-button" disabled={!entries || exporting} onClick={() => void exportLog()}>
          {t.exportLog}
        </button>
      </div>
      {entries?.length ? <ol className="settings-inset settings-log-entries" tabIndex={0} aria-labelledby="settings-log-heading">
        {entries.map(({ at, event, detail }, index) => <li key={`${at}:${event}:${index}`}>
          <time dateTime={new Date(at).toISOString()}>{new Date(at).toLocaleString(locale)}</time>
          <code>{event} · {detail}</code>
        </li>)}
      </ol> : <p className={entries === null ? 'settings-error' : 'settings-muted'}>
        {entries === null ? t.diagnosticLogFailed : entries ? t.diagnosticLogEmpty : t.loading}
      </p>}
      {exportFailed && <p className="settings-error" role="alert">{t.exportLogFailed}</p>}
    </section>
  </details>;
}
