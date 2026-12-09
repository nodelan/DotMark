import { useEffect, useState } from 'react';
import {
  changeSettings, cleanupReadPages, cleanupTrashedPages, getReadCleanupStats, getSettings, getTrashCleanupStats,
  logDiagnostic, readCleanupAlarm, readCleanupDayOptions, readCleanupIntervalMinutes, runAutoReadCleanup,
  runAutoTrashCleanup, trashCleanupAlarm, trashCleanupDayOptions, trashCleanupIntervalMinutes,
} from '../core/db/library';
import type { Language, Settings } from '../core/db/types';
import { settingsMessages } from './board-messages';
import { SettingsConfirmModal } from './settings-confirm-modal';
import type { SettingsFeedback } from './settings-transfer-helpers';

type PendingCleanupAction =
  | { kind: 'cleanup-trash'; total: number }
  | { kind: 'cleanup-read'; days: number; matched: number; total: number; clearAll: boolean };

export interface SettingsBoardCleanupProps {
  locale: Language;
  settings?: Settings;
  disabled?: boolean;
  onBusyChange?: (busy: boolean) => void;
}

export function SettingsBoardCleanup({
  locale,
  settings,
  disabled = false,
  onBusyChange,
}: SettingsBoardCleanupProps) {
  const t = settingsMessages[locale];
  const [cleanupBusy, setCleanupBusy] = useState(false);
  const [trashRetentionFeedback, setTrashRetentionFeedback] = useState<SettingsFeedback>();
  const [trashCleanupFeedback, setTrashCleanupFeedback] = useState<SettingsFeedback>();
  const [readCleanupFeedback, setReadCleanupFeedback] = useState<SettingsFeedback>();
  const [pendingAction, setPendingAction] = useState<PendingCleanupAction>();

  const actionBusy = cleanupBusy || disabled;
  const trashCleanDays = settings?.trashCleanDays ?? 30;
  const readCleanDays = settings?.readCleanDays ?? 90;
  const readCleanupMode = settings?.readCleanupMode ?? 'manual';

  useEffect(() => {
    onBusyChange?.(cleanupBusy);
  }, [cleanupBusy, onBusyChange]);

  useEffect(() => () => {
    onBusyChange?.(false);
  }, [onBusyChange]);

  async function syncReadCleanupAlarm(enabled: boolean) {
    try {
      if (enabled) {
        await chrome.alarms?.create?.(readCleanupAlarm, { periodInMinutes: readCleanupIntervalMinutes });
      } else {
        await chrome.alarms?.clear?.(readCleanupAlarm);
      }
    } catch {
      // Alarms API may be unavailable in non-extension test environments.
    }
  }

  async function ensureTrashCleanupAlarm() {
    try {
      await chrome.alarms?.create?.(trashCleanupAlarm, { periodInMinutes: trashCleanupIntervalMinutes });
    } catch {
      // Alarms API may be unavailable in non-extension test environments.
    }
  }

  async function handleTrashDaysChange(rawValue: string) {
    const days = Number(rawValue);
    if (!trashCleanupDayOptions.includes(days as Settings['trashCleanDays'])) return;
    setCleanupBusy(true);
    setTrashRetentionFeedback(undefined);
    try {
      const typedDays = days as Settings['trashCleanDays'];
      await changeSettings({ trashCleanDays: typedDays });
      await ensureTrashCleanupAlarm();
      const cleaned = await runAutoTrashCleanup();
      setTrashRetentionFeedback({ kind: 'ok', text: t.trashAutoDeleteSaved(typedDays, cleaned) });
    } catch {
      setTrashRetentionFeedback({ kind: 'error', text: t.saveFailed });
      void logDiagnostic('settings', 'save-failed');
    } finally {
      setCleanupBusy(false);
    }
  }

  async function handleRequestTrashCleanup() {
    setCleanupBusy(true);
    setTrashCleanupFeedback(undefined);
    try {
      const stats = await getTrashCleanupStats(0);
      if (stats.total === 0) {
        setTrashCleanupFeedback({ kind: 'ok', text: t.trashCleanupEmpty });
        return;
      }
      setPendingAction({
        kind: 'cleanup-trash',
        total: stats.total,
      });
    } catch {
      setTrashCleanupFeedback({ kind: 'error', text: t.cleanupFailed });
      void logDiagnostic('cleanup', 'failed');
    } finally {
      setCleanupBusy(false);
    }
  }

  async function handleReadDaysChange(rawValue: string) {
    const days = Number(rawValue);
    if (!readCleanupDayOptions.includes(days as Settings['readCleanDays'])) return;
    setCleanupBusy(true);
    setReadCleanupFeedback(undefined);
    try {
      await changeSettings({ readCleanDays: days as Settings['readCleanDays'] });
      if ((await getSettings()).readCleanupMode === 'auto') {
        const cleaned = await runAutoReadCleanup();
        if (cleaned > 0) {
          setReadCleanupFeedback({ kind: 'ok', text: t.readCleanupDone(cleaned) });
        }
      }
    } catch {
      setReadCleanupFeedback({ kind: 'error', text: t.saveFailed });
      void logDiagnostic('settings', 'save-failed');
    } finally {
      setCleanupBusy(false);
    }
  }

  async function handleReadModeToggle(enabled: boolean) {
    setCleanupBusy(true);
    setReadCleanupFeedback(undefined);
    try {
      await changeSettings({ readCleanupMode: enabled ? 'auto' : 'manual' });
      await syncReadCleanupAlarm(enabled);
      if (enabled) {
        const days = (await getSettings()).readCleanDays;
        const cleaned = await runAutoReadCleanup();
        setReadCleanupFeedback({ kind: 'ok', text: t.readCleanupAutoEnabled(days, cleaned) });
      } else {
        setReadCleanupFeedback({ kind: 'ok', text: t.readCleanupAutoDisabled });
      }
    } catch {
      setReadCleanupFeedback({ kind: 'error', text: t.saveFailed });
      void logDiagnostic('settings', 'save-failed');
    } finally {
      setCleanupBusy(false);
    }
  }

  async function handleRequestReadCleanup() {
    setCleanupBusy(true);
    setReadCleanupFeedback(undefined);
    try {
      const days = (await getSettings()).readCleanDays;
      const stats = await getReadCleanupStats(days);
      if (stats.total === 0) {
        setReadCleanupFeedback({ kind: 'ok', text: t.readCleanupEmpty });
        return;
      }
      setPendingAction({
        kind: 'cleanup-read',
        days,
        matched: stats.matched,
        total: stats.total,
        clearAll: stats.matched === 0,
      });
    } catch {
      setReadCleanupFeedback({ kind: 'error', text: t.cleanupFailed });
      void logDiagnostic('cleanup', 'failed');
    } finally {
      setCleanupBusy(false);
    }
  }

  async function handleConfirmCleanup() {
    const action = pendingAction;
    if (!action) return;

    if (action.kind === 'cleanup-trash') {
      setCleanupBusy(true);
      setTrashCleanupFeedback(undefined);
      try {
        const count = await cleanupTrashedPages(0);
        if (count > 0) await logDiagnostic('cleanup', 'trash-cleaned');
        setTrashCleanupFeedback({
          kind: 'ok',
          text: count > 0 ? t.trashCleanupDone(count) : t.trashCleanupEmpty,
        });
      } catch {
        setTrashCleanupFeedback({ kind: 'error', text: t.cleanupFailed });
        void logDiagnostic('cleanup', 'failed');
      } finally {
        setCleanupBusy(false);
        setPendingAction(undefined);
      }
      return;
    }

    setCleanupBusy(true);
    setReadCleanupFeedback(undefined);
    try {
      const count = await cleanupReadPages(action.clearAll ? 0 : action.days);
      if (count > 0) await logDiagnostic('cleanup', 'read-cleaned');
      setReadCleanupFeedback({
        kind: 'ok',
        text: count > 0 ? t.readCleanupDone(count) : t.readCleanupEmpty,
      });
    } catch {
      setReadCleanupFeedback({ kind: 'error', text: t.cleanupFailed });
      void logDiagnostic('cleanup', 'failed');
    } finally {
      setCleanupBusy(false);
      setPendingAction(undefined);
    }
  }

  const confirmModalCopy = pendingAction ? (() => {
    if (pendingAction.kind === 'cleanup-trash') {
      return {
        title: t.confirmEmptyTrashTitle,
        description: t.confirmEmptyTrashDescription,
        details: [t.confirmEmptyTrashDetail(pendingAction.total), t.confirmCleanupTrashIrreversibleHint],
        confirmLabel: actionBusy ? t.transferWorking : t.confirmCleanupTrashAllAction,
      };
    }

    const kept = pendingAction.total - pendingAction.matched;
    const details = pendingAction.clearAll
      ? [t.confirmCleanupReadAllDetail(pendingAction.total), t.confirmCleanupRecoveryHint]
      : [
          t.confirmCleanupReadMatchedDetail(pendingAction.matched, pendingAction.days),
          ...(kept > 0 ? [t.confirmCleanupReadKeptDetail(kept, pendingAction.days)] : []),
          t.confirmCleanupRecoveryHint,
        ];
    return {
      title: pendingAction.clearAll ? t.confirmCleanupReadAllTitle : t.confirmCleanupReadTitle,
      description: pendingAction.clearAll
        ? t.confirmCleanupReadAllDescription(pendingAction.days, pendingAction.total)
        : t.confirmCleanupReadDescription(pendingAction.days),
      details,
      confirmLabel: actionBusy
        ? t.transferWorking
        : pendingAction.clearAll ? t.confirmCleanupAllAction : t.confirmCleanupAction,
    };
  })() : undefined;

  return <>
    <div className="settings-rows settings-cleanup-rows">
      <div className="settings-row" data-testid="trash-retention-row">
        <div className="settings-row-copy">
          <span>{t.trashAutoDelete}</span>
          <p>{t.trashAutoDeleteDescription(trashCleanDays)}</p>
          {trashRetentionFeedback && (
            <p className={trashRetentionFeedback.kind === 'error' ? 'settings-error' : 'settings-muted'}
              role={trashRetentionFeedback.kind === 'error' ? 'alert' : 'status'}>{trashRetentionFeedback.text}</p>
          )}
        </div>
        <div className="settings-actions">
          <select
            className="settings-period"
            aria-label={t.trashAutoDelete}
            value={trashCleanDays}
            disabled={!settings || actionBusy}
            onChange={event => void handleTrashDaysChange(event.target.value)}
          >
            {trashCleanupDayOptions.map(days => <option value={days} key={days}>{t.days(days)}</option>)}
          </select>
        </div>
      </div>

      <div className="settings-row" data-testid="trash-cleanup-row">
        <div className="settings-row-copy">
          <span>{t.trashClearNowTitle}</span>
          <p>{t.trashClearNowDescription}</p>
          {trashCleanupFeedback && (
            <p className={trashCleanupFeedback.kind === 'error' ? 'settings-error' : 'settings-muted'}
              role={trashCleanupFeedback.kind === 'error' ? 'alert' : 'status'}>{trashCleanupFeedback.text}</p>
          )}
        </div>
        <div className="settings-actions">
          <button
            className="settings-button"
            type="button"
            disabled={!settings || actionBusy}
            onClick={() => void handleRequestTrashCleanup()}
          >
            {t.clearNow}
          </button>
        </div>
      </div>

      <div className="settings-row" data-testid="read-cleanup-row">
        <div className="settings-row-copy">
          <span>{t.readCleanup}</span>
          <p>{readCleanupMode === 'auto' ? t.readCleanupAutoDescription(readCleanDays) : t.readCleanupDescription}</p>
          {readCleanupFeedback && (
            <p className={readCleanupFeedback.kind === 'error' ? 'settings-error' : 'settings-muted'}
              role={readCleanupFeedback.kind === 'error' ? 'alert' : 'status'}>{readCleanupFeedback.text}</p>
          )}
        </div>
        <div className="settings-actions">
          <select
            className="settings-period"
            aria-label={t.readCleanup}
            value={readCleanDays}
            disabled={!settings || actionBusy}
            onChange={event => void handleReadDaysChange(event.target.value)}
          >
            {readCleanupDayOptions.map(days => <option value={days} key={days}>{t.days(days)}</option>)}
          </select>
          <button
            className="settings-button"
            type="button"
            disabled={!settings || actionBusy}
            onClick={() => void handleRequestReadCleanup()}
          >
            {t.clearNow}
          </button>
          <input
            className="settings-switch"
            type="checkbox"
            role="switch"
            aria-label={t.readCleanupAutoToggle}
            checked={readCleanupMode === 'auto'}
            disabled={!settings || actionBusy}
            onChange={event => void handleReadModeToggle(event.target.checked)}
          />
        </div>
      </div>
    </div>

    <SettingsConfirmModal
      open={Boolean(confirmModalCopy)}
      title={confirmModalCopy?.title ?? ''}
      description={confirmModalCopy?.description ?? ''}
      details={confirmModalCopy?.details}
      confirmLabel={confirmModalCopy?.confirmLabel ?? ''}
      cancelLabel={t.cancel}
      closeLabel={t.close}
      busy={actionBusy}
      onConfirm={() => void handleConfirmCleanup()}
      onCancel={() => {
        if (!actionBusy) setPendingAction(undefined);
      }}
    />
  </>;
}
