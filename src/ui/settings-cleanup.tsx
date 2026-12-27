import { useCallback, useEffect, useRef, useState } from 'react';
import {
  changeSettings, cleanupReadPages, cleanupTrashedPages, getReadCleanupStats, getSettings, getTrashCleanupStats,
  logDiagnostic, readCleanupAlarm, readCleanupDayOptions, readCleanupIntervalMinutes, runAutoReadCleanup,
  runAutoTrashCleanup, trashCleanupAlarm, trashCleanupDayOptions, trashCleanupIntervalMinutes,
} from '../core/db/library';
import type { Language, Settings } from '../core/db/types';
import { getPrivacyLockStatus, isPrivateContentLocked } from '../core/privacy-lock';
import { settingsMessages } from './board-messages';
import { useBusyTask } from './library-hooks';
import { PrivacyUnlockModal, usePrivacyLockStatus } from './privacy-lock-modal';
import { SettingsConfirmModal, SettingsDropdown, SettingsRow } from './settings-confirm-modal';
import type { SettingsFeedback } from './settings-transfer-helpers';

type PendingCleanupAction =
  | { kind: 'cleanup-trash'; total: number }
  | { kind: 'cleanup-read'; days: number; matched: number; total: number; clearAll: boolean };

export interface SettingsBoardCleanupProps {
  locale: Language; settings?: Settings; disabled?: boolean; onBusyChange?: (busy: boolean) => void;
}

async function syncCleanupAlarm(name: string, periodInMinutes: number, enabled = true) {
  try {
    if (enabled) await chrome.alarms?.create?.(name, { periodInMinutes });
    else await chrome.alarms?.clear?.(name);
  } catch { /* Alarms API may be unavailable in non-extension test environments. */ }
}

export function SettingsBoardCleanup({ locale, settings, disabled = false, onBusyChange }: SettingsBoardCleanupProps) {
  const t = settingsMessages[locale];
  const { busy: cleanupBusy, mountedRef, run: runBusy } = useBusyTask();
  const { status: privacyStatus, locked: privacyLocked, loaded: privacyLoaded } = usePrivacyLockStatus();
  const privacyStatusRef = useRef(privacyStatus);
  privacyStatusRef.current = privacyStatus;
  const privacyLockedRef = useRef(privacyLocked);
  privacyLockedRef.current = privacyLocked;
  const privacyLoadedRef = useRef(privacyLoaded);
  privacyLoadedRef.current = privacyLoaded;
  const [privacyUnlockOpen, setPrivacyUnlockOpen] = useState(false);
  const privacyUnlockResolversRef = useRef<Array<(unlocked: boolean) => void>>([]);
  const onBusyChangeRef = useRef(onBusyChange);
  onBusyChangeRef.current = onBusyChange;
  const [trashFeedback, setTrashFeedback] = useState<SettingsFeedback>();
  const [readCleanupFeedback, setReadCleanupFeedback] = useState<SettingsFeedback>();
  const [pendingAction, setPendingAction] = useState<PendingCleanupAction>();

  const actionBusy = cleanupBusy || disabled;
  const controlsDisabled = !settings || actionBusy;
  const trashCleanDays = settings?.trashCleanDays ?? 30;
  const readCleanDays = settings?.readCleanDays ?? 90;
  const readCleanupMode = settings?.readCleanupMode ?? 'manual';

  useEffect(() => { onBusyChangeRef.current?.(cleanupBusy); }, [cleanupBusy]);
  useEffect(() => () => {
    onBusyChangeRef.current?.(false);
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

  const runTask = (
    setFeedback: (value?: SettingsFeedback) => void, errorText: string,
    diag: ['settings', 'save-failed'] | ['cleanup', 'failed'],
    work: () => Promise<string | undefined>, onFinally?: () => void,
  ) => void runBusy(work, {
    allowConcurrent: false, onStart: () => setFeedback(undefined),
    onSuccess: okText => { if (okText) setFeedback({ kind: 'ok', text: okText }); },
    onError: () => { setFeedback({ kind: 'error', text: errorText }); void logDiagnostic(diag[0], diag[1]); },
    onFinally,
  });

  function handleTrashDaysChange(rawValue: string) {
    const days = Number(rawValue) as Settings['trashCleanDays'];
    if (!trashCleanupDayOptions.includes(days)) return;
    runTask(setTrashFeedback, t.saveFailed, ['settings', 'save-failed'], async () => {
      if ((isPrivacyLockedNow() || privacyStatusRef.current.enabled) && (!await ensurePrivacyUnlocked() || !mountedRef.current)) return undefined;
      await changeSettings({ trashCleanDays: days });
      await syncCleanupAlarm(trashCleanupAlarm, trashCleanupIntervalMinutes);
      return t.trashAutoDeleteSaved(days, await runAutoTrashCleanup());
    });
  }

  const handleRequestTrashCleanup = () => runTask(setTrashFeedback, t.cleanupFailed, ['cleanup', 'failed'], async () => {
    if ((isPrivacyLockedNow() || privacyStatusRef.current.enabled) && (!await ensurePrivacyUnlocked() || !mountedRef.current)) return undefined;
    const stats = await getTrashCleanupStats(0);
    if (stats.total === 0) return t.trashCleanupEmpty;
    if (mountedRef.current) setPendingAction({ kind: 'cleanup-trash', total: stats.total });
    return undefined;
  });

  function handleReadDaysChange(rawValue: string) {
    const days = Number(rawValue) as Settings['readCleanDays'];
    if (!readCleanupDayOptions.includes(days)) return;
    runTask(setReadCleanupFeedback, t.saveFailed, ['settings', 'save-failed'], async () => {
      if ((isPrivacyLockedNow() || privacyStatusRef.current.enabled) && (!await ensurePrivacyUnlocked() || !mountedRef.current)) return undefined;
      await changeSettings({ readCleanDays: days });
      if ((await getSettings()).readCleanupMode !== 'auto') return undefined;
      const cleaned = await runAutoReadCleanup();
      return cleaned > 0 ? t.readCleanupDone(cleaned) : undefined;
    });
  }

  const handleReadModeToggle = (enabled: boolean) => runTask(setReadCleanupFeedback, t.saveFailed, ['settings', 'save-failed'], async () => {
    if ((isPrivacyLockedNow() || privacyStatusRef.current.enabled) && (!await ensurePrivacyUnlocked() || !mountedRef.current)) return undefined;
    await changeSettings({ readCleanupMode: enabled ? 'auto' : 'manual' });
    await syncCleanupAlarm(readCleanupAlarm, readCleanupIntervalMinutes, enabled);
    if (!enabled) return t.readCleanupAutoDisabled;
    const days = (await getSettings()).readCleanDays;
    return t.readCleanupAutoEnabled(days, await runAutoReadCleanup());
  });

  const handleRequestReadCleanup = () => runTask(setReadCleanupFeedback, t.cleanupFailed, ['cleanup', 'failed'], async () => {
    if ((isPrivacyLockedNow() || privacyStatusRef.current.enabled) && (!await ensurePrivacyUnlocked() || !mountedRef.current)) return undefined;
    const days = (await getSettings()).readCleanDays;
    const stats = await getReadCleanupStats(days);
    if (stats.total === 0) return t.readCleanupEmpty;
    if (mountedRef.current) setPendingAction({ kind: 'cleanup-read', days, matched: stats.matched, total: stats.total, clearAll: stats.matched === 0 });
    return undefined;
  });

  function handleConfirmCleanup() {
    if (!pendingAction) return;
    const action = pendingAction;
    const isTrash = action.kind === 'cleanup-trash';
    runTask(isTrash ? setTrashFeedback : setReadCleanupFeedback, t.cleanupFailed, ['cleanup', 'failed'], async () => {
      if (!await ensurePrivacyUnlocked(true) || !mountedRef.current) return undefined;
      const count = isTrash ? await cleanupTrashedPages(0) : await cleanupReadPages(action.clearAll ? 0 : action.days);
      if (count > 0) await logDiagnostic('cleanup', isTrash ? 'trash-cleaned' : 'read-cleaned');
      return isTrash ? (count > 0 ? t.trashCleanupDone(count) : t.trashCleanupEmpty) : (count > 0 ? t.readCleanupDone(count) : t.readCleanupEmpty);
    }, () => setPendingAction(undefined));
  }

  const confirmModalCopy = !pendingAction ? undefined : pendingAction.kind === 'cleanup-trash' ? {
    title: t.confirmEmptyTrashTitle, description: t.confirmEmptyTrashDescription,
    details: [t.confirmEmptyTrashDetail(pendingAction.total), t.confirmCleanupTrashIrreversibleHint],
    confirmLabel: actionBusy ? t.transferWorking : t.confirmCleanupTrashAllAction,
  } : (() => {
    const kept = pendingAction.total - pendingAction.matched;
    const recoveryHint = t.confirmCleanupRecoveryHintForDays(trashCleanDays);
    return {
      title: pendingAction.clearAll ? t.confirmCleanupReadAllTitle : t.confirmCleanupReadTitle,
      description: pendingAction.clearAll
        ? t.confirmCleanupReadAllDescription(pendingAction.days, pendingAction.total)
        : t.confirmCleanupReadDescription(pendingAction.days, trashCleanDays),
      details: pendingAction.clearAll
        ? [t.confirmCleanupReadAllDetail(pendingAction.total), recoveryHint]
        : [t.confirmCleanupReadMatchedDetail(pendingAction.matched, pendingAction.days),
          ...(kept > 0 ? [t.confirmCleanupReadKeptDetail(kept, pendingAction.days)] : []), recoveryHint],
      confirmLabel: actionBusy ? t.transferWorking : pendingAction.clearAll ? t.confirmCleanupAllAction : t.confirmCleanupAction,
    };
  })();

  return <>
    <div className="settings-rows settings-cleanup-rows">
      <SettingsRow testId="trash-cleanup-row" label={t.trashAutoDelete}
        description={t.trashAutoDeleteDescription(trashCleanDays)} feedback={trashFeedback}>
        <SettingsDropdown
          testId="trash-retention-select"
          label={t.trashAutoDelete}
          value={String(trashCleanDays)}
          options={trashCleanupDayOptions.map(days => ({ value: String(days), label: t.days(days) }))}
          compact
          disabled={controlsDisabled}
          onChange={handleTrashDaysChange}
        />
        <button className="settings-button" type="button" disabled={controlsDisabled} onClick={handleRequestTrashCleanup}>{t.clearNow}</button>
      </SettingsRow>
      <SettingsRow testId="read-cleanup-row" label={t.readCleanup}
        description={readCleanupMode === 'auto' ? t.readCleanupAutoDescription(readCleanDays) : t.readCleanupDescription}
        feedback={readCleanupFeedback}>
        <SettingsDropdown
          testId="read-cleanup-select"
          label={t.readCleanup}
          value={String(readCleanDays)}
          options={readCleanupDayOptions.map(days => ({ value: String(days), label: t.days(days) }))}
          compact
          disabled={controlsDisabled}
          onChange={handleReadDaysChange}
        />
        <button className="settings-button" type="button" disabled={controlsDisabled} onClick={handleRequestReadCleanup}>{t.clearNow}</button>
        <input className="settings-switch" type="checkbox" role="switch" aria-label={t.readCleanupAutoToggle}
          checked={readCleanupMode === 'auto'} disabled={controlsDisabled} onChange={event => handleReadModeToggle(event.target.checked)} />
      </SettingsRow>
    </div>
    <SettingsConfirmModal
      open={Boolean(confirmModalCopy)} title={confirmModalCopy?.title ?? ''} description={confirmModalCopy?.description ?? ''}
      details={confirmModalCopy?.details} confirmLabel={confirmModalCopy?.confirmLabel ?? ''}
      cancelLabel={t.cancel} closeLabel={t.close} busy={actionBusy}
      onConfirm={handleConfirmCleanup} onCancel={() => { if (!actionBusy) setPendingAction(undefined); }}
    />
    <PrivacyUnlockModal
      open={privacyUnlockOpen}
      locale={locale}
      reason="modify"
      onUnlocked={() => finishPrivacyUnlock(true)}
      onCancel={() => finishPrivacyUnlock(false)}
    />
  </>;
}
