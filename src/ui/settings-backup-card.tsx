import { useRef, useState, type ChangeEvent } from 'react';
import type { Language } from '../core/db/types';
import { settingsMessages } from './board-messages';
import { PopupIcon } from './popup-parts';
import { SettingsConfirmModal } from './settings-confirm-modal';
import type { SettingsFeedback } from './settings-transfer-helpers';

type BackupAction<TPreview> =
  | { kind: 'backup'; filename: string }
  | { kind: 'restore'; filename: string; text: string; preview: TPreview };

interface SettingsBackupCardProps<TPreview> {
  locale: Language;
  testId: string;
  icon: string;
  title: string;
  description: string;
  accept: string;
  inputLabel: string;
  disabled?: boolean;
  onBusyChange: (busy: boolean) => void;
  backup: {
    filename: () => string;
    title: string;
    description: string;
    run: (filename: string) => Promise<string>;
  };
  restore: {
    parse: (text: string) => TPreview;
    title: string;
    description: string;
    warning?: (preview: TPreview) => { lead: string; body?: string };
    danger?: boolean;
    details: (preview: TPreview) => string[];
    run: (text: string) => Promise<string>;
    error: (error: unknown) => string;
  };
}

export function SettingsBackupCard<TPreview>({
  locale, testId, icon, title, description, accept, inputLabel, disabled = false, onBusyChange, backup, restore,
}: SettingsBackupCardProps<TPreview>) {
  const t = settingsMessages[locale];
  const inputRef = useRef<HTMLInputElement>(null);
  const backupTriggerRef = useRef<HTMLButtonElement>(null);
  const restoreTriggerRef = useRef<HTMLButtonElement>(null);
  const busyRef = useRef(false);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<SettingsFeedback>();
  const [pending, setPending] = useState<BackupAction<TPreview>>();
  const blocked = disabled || busy;

  function changeBusy(value: boolean) {
    busyRef.current = value;
    setBusy(value);
  }

  async function selectFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = '';
    if (!file || disabled || busyRef.current || pending) return;

    changeBusy(true);
    onBusyChange(true);
    setFeedback(undefined);
    try {
      const text = await file.text();
      setPending({ kind: 'restore', filename: file.name, text, preview: restore.parse(text) });
    } catch (error) {
      setFeedback({ kind: 'error', text: restore.error(error) });
      onBusyChange(false);
    } finally {
      changeBusy(false);
    }
  }

  async function confirm() {
    if (!pending || disabled || busyRef.current) return;

    changeBusy(true);
    setFeedback(undefined);
    try {
      const text = pending.kind === 'backup' ? await backup.run(pending.filename) : await restore.run(pending.text);
      setFeedback({ kind: 'ok', text });
    } catch (error) {
      setFeedback({ kind: 'error', text: pending.kind === 'backup' ? t.transferFailed : restore.error(error) });
    } finally {
      setPending(undefined);
      changeBusy(false);
      onBusyChange(false);
    }
  }

  const copy = pending?.kind === 'restore' ? restore : backup;
  const details = pending?.kind === 'restore'
    ? [t.confirmSourceFile(pending.filename), ...restore.details(pending.preview)]
    : pending && [t.confirmTargetFile(pending.filename), t.confirmBrowserDownloadHint];
  const warning = pending?.kind === 'restore' ? restore.warning?.(pending.preview) : undefined;
  const danger = pending?.kind === 'restore' && Boolean(restore.danger);

  return <>
    <div className="settings-inset" data-testid={testId}>
      <div className="settings-inset-header">
        <h3><PopupIcon name={icon} />{title}</h3>
      </div>
      <input ref={inputRef} className="settings-sr-only" type="file" accept={accept}
        aria-label={inputLabel} disabled={blocked} onChange={event => void selectFile(event)} />
      <div className="settings-row">
        <div className="settings-row-copy"><p>{description}</p></div>
        <div className="settings-actions">
          <button ref={restoreTriggerRef} className="settings-button" type="button" disabled={blocked}
            onClick={() => {
              if (busyRef.current || pending) return;
              inputRef.current?.click();
            }}>{t.restoreBackup}</button>
          <button ref={backupTriggerRef} className="settings-button" type="button" disabled={blocked}
            onClick={() => {
              if (busyRef.current || pending) return;
              onBusyChange(true);
              setFeedback(undefined);
              setPending({ kind: 'backup', filename: backup.filename() });
            }}>{t.exportBackup}</button>
        </div>
      </div>
      {feedback && <p className={`settings-feedback ${feedback.kind === 'error' ? 'settings-error' : 'settings-muted'}`}
        role={feedback.kind === 'error' ? 'alert' : 'status'}>{feedback.text}</p>}
    </div>

    <SettingsConfirmModal
      open={Boolean(pending)}
      title={copy.title}
      description={copy.description}
      warning={warning}
      danger={danger}
      details={details}
      confirmLabel={blocked ? t.transferWorking : pending?.kind === 'restore' ? t.confirmRestoreAction : t.confirmBackupAction}
      cancelLabel={t.cancel}
      closeLabel={t.close}
      busy={blocked}
      returnFocusRef={pending?.kind === 'restore' ? restoreTriggerRef : backupTriggerRef}
      onConfirm={() => void confirm()}
      onCancel={() => {
        if (busyRef.current) return;
        setPending(undefined);
        onBusyChange(false);
      }}
    />
  </>;
}
