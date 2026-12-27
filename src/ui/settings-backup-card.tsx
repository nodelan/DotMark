import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import type { Language } from '../core/db/types';
import { settingsMessages } from './board-messages';
import { useMountedRef } from './library-hooks';
import { SettingsConfirmModal, SettingsFeedbackLine, SettingsInsetCard, SettingsRow } from './settings-confirm-modal';
import type { SettingsFeedback } from './settings-transfer-helpers';

type BackupAction<TPreview> = { kind: 'backup'; filename: string } | { kind: 'restore'; filename: string; text: string; preview: TPreview };

export function SettingsBackupCard<TPreview>({
  locale, testId, icon, title, description, accept, inputLabel, disabled = false, embedded = false, onBusyChange, backup, restore,
}: {
  locale: Language; testId: string; icon?: string; title: string; description: string;
  accept: string; inputLabel: string; disabled?: boolean; embedded?: boolean; onBusyChange: (busy: boolean) => void;
  backup: { filename: () => string; title: string; description: string; run: (filename: string) => Promise<string> };
  restore: {
    parse: (text: string) => TPreview; title: string; description: string;
    warning?: (preview: TPreview) => { lead: string; body?: string }; danger?: boolean;
    details: (preview: TPreview) => string[]; run: (text: string) => Promise<string>; error: (error: unknown) => string;
  };
}) {
  const t = settingsMessages[locale];
  const inputRef = useRef<HTMLInputElement>(null);
  const backupTriggerRef = useRef<HTMLButtonElement>(null);
  const restoreTriggerRef = useRef<HTMLButtonElement>(null);
  const busyRef = useRef(false);
  const mountedRef = useMountedRef();
  const onBusyChangeRef = useRef(onBusyChange);
  onBusyChangeRef.current = onBusyChange;
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<SettingsFeedback>();
  const [pending, setPending] = useState<BackupAction<TPreview>>();
  const blocked = disabled || busy;
  const setWorking = (value: boolean) => { busyRef.current = value; if (mountedRef.current) setBusy(value); };

  useEffect(() => () => { onBusyChangeRef.current(false); }, []);

  async function selectFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = '';
    if (!file || disabled || busyRef.current || pending) return;
    setWorking(true);
    onBusyChangeRef.current(true);
    setFeedback(undefined);
    try {
      const text = await file.text();
      if (!mountedRef.current) { onBusyChangeRef.current(false); return; }
      setPending({ kind: 'restore', filename: file.name, text, preview: restore.parse(text) });
    } catch (error) {
      if (mountedRef.current) setFeedback({ kind: 'error', text: restore.error(error) });
      onBusyChangeRef.current(false);
    } finally { setWorking(false); }
  }

  async function confirm() {
    if (!pending || disabled || busyRef.current) return;
    setWorking(true);
    setFeedback(undefined);
    try {
      const text = pending.kind === 'backup' ? await backup.run(pending.filename) : await restore.run(pending.text);
      if (mountedRef.current) setFeedback({ kind: 'ok', text });
    } catch (error) {
      if (error instanceof Error && error.message === 'PRIVACY_LOCK_REQUIRED') {
        // User cancelled the privacy unlock prompt; exit cleanly without showing an error alert.
      } else if (mountedRef.current) {
        setFeedback({ kind: 'error', text: pending.kind === 'backup' ? t.transferFailed : restore.error(error) });
      }
    } finally {
      if (mountedRef.current) setPending(undefined);
      setWorking(false);
      onBusyChangeRef.current(false);
    }
  }

  const isRestore = pending?.kind === 'restore';
  const copy = isRestore ? restore : backup;
  const details = isRestore ? [t.confirmSourceFile(pending.filename), ...restore.details(pending.preview)]
    : pending && [t.confirmTargetFile(pending.filename), t.confirmBrowserDownloadHint];

  const fileInput = (
    <input ref={inputRef} className="settings-sr-only" type="file" accept={accept} aria-label={inputLabel}
      disabled={blocked} onChange={event => void selectFile(event)} />
  );
  const actionButtons = (
    <>
      <button ref={restoreTriggerRef} className="settings-button" type="button" disabled={blocked}
        onClick={() => { if (!busyRef.current && !pending) inputRef.current?.click(); }}>{t.restoreBackup}</button>
      <button ref={backupTriggerRef} className="settings-button" type="button" disabled={blocked}
        onClick={() => {
          if (busyRef.current || pending) return;
          onBusyChange(true);
          setFeedback(undefined);
          setPending({ kind: 'backup', filename: backup.filename() });
        }}>{t.exportBackup}</button>
    </>
  );

  return <>
    {embedded ? (
      <div className="settings-row" data-testid={testId}>
        {fileInput}
        <div className="settings-row-copy">
          <span>{title}</span>
          <p>{description}</p>
          <SettingsFeedbackLine feedback={feedback} />
        </div>
        <div className="settings-actions">{actionButtons}</div>
      </div>
    ) : (
      <SettingsInsetCard testId={testId} icon={icon} title={title}>
        {fileInput}
        <SettingsRow description={description}>{actionButtons}</SettingsRow>
        <SettingsFeedbackLine feedback={feedback} spaced />
      </SettingsInsetCard>
    )}
    <SettingsConfirmModal
      open={Boolean(pending)} title={copy.title} description={copy.description}
      warning={isRestore ? restore.warning?.(pending.preview) : undefined} danger={isRestore && Boolean(restore.danger)}
      details={details} confirmLabel={blocked ? t.transferWorking : isRestore ? t.confirmRestoreAction : t.confirmBackupAction}
      cancelLabel={t.cancel} closeLabel={t.close} busy={blocked} returnFocusRef={isRestore ? restoreTriggerRef : backupTriggerRef}
      onConfirm={() => void confirm()} onCancel={() => { if (!busyRef.current) { setPending(undefined); onBusyChange(false); } }}
    />
  </>;
}
