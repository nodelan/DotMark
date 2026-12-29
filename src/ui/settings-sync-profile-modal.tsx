import { useEffect, useId, useRef, useState, type FormEvent, type RefObject } from 'react';
import type { Language } from '../core/db/types';
import {
  exportRemoteSyncProfileFile,
  type RemoteSyncConfigExportDraft,
} from '../core/sync/remote-sync';
import type { RemoteProviderKind } from '../core/sync/remote-types';
import {
  decryptSyncProfileFile,
  type SyncProfilePayload,
} from '../core/sync/sync-profile-file';
import { settingsMessages } from './board-messages';
import { useMountedRef } from './library-hooks';
import { SettingsModalShell } from './settings-confirm-modal';
import { settingsSyncPromptMessages } from './settings-sync-prompt-messages';
import { downloadTextFile } from './settings-transfer-helpers';

const MIN_RECOVERY_PASSWORD_LENGTH = 4;

export interface PendingSyncProfileExport {
  provider: RemoteProviderKind;
  targetLabel: string;
  draft: RemoteSyncConfigExportDraft;
}

export interface SettingsSyncProfileExportModalProps {
  pending?: PendingSyncProfileExport;
  locale: Language;
  returnFocusRef?: RefObject<HTMLElement | null>;
  onExported: (provider: RemoteProviderKind, filename: string, encrypted: boolean) => void;
  onClose: () => void;
}

export function SettingsSyncProfileExportModal({
  pending,
  locale,
  returnFocusRef,
  onExported,
  onClose,
}: SettingsSyncProfileExportModalProps) {
  const t = settingsMessages[locale];
  const m = settingsSyncPromptMessages[locale];
  const mountedRef = useMountedRef();

  const titleId = useId();
  const descId = useId();
  const passwordId = useId();
  const confirmId = useId();
  const radioName = useId();
  const passwordInputRef = useRef<HTMLInputElement>(null);

  const [mode, setMode] = useState<'encrypted' | 'plain'>('encrypted');
  const [passphrase, setPassphrase] = useState('');
  const [confirmPassphrase, setConfirmPassphrase] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const open = Boolean(pending);

  useEffect(() => {
    setMode('encrypted');
    setPassphrase('');
    setConfirmPassphrase('');
    setError('');
    setBusy(false);
  }, [open, pending?.provider, pending?.targetLabel]);

  useEffect(() => {
    if (!open || mode !== 'encrypted') return;
    const id = globalThis.setTimeout(() => {
      passwordInputRef.current?.focus?.();
    }, 0);
    return () => globalThis.clearTimeout(id);
  }, [open, mode]);

  useEffect(() => () => {
    setPassphrase('');
    setConfirmPassphrase('');
  }, []);

  function handleClose() {
    if (busy) return;
    setPassphrase('');
    setConfirmPassphrase('');
    setError('');
    onClose();
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !pending) return;

    if (mode === 'encrypted') {
      if (!passphrase.trim() || Array.from(passphrase).length < MIN_RECOVERY_PASSWORD_LENGTH) {
        setError(m.profileExportErrorTooShort);
        return;
      }
      if (passphrase !== confirmPassphrase) {
        setError(m.profileExportErrorMismatch);
        return;
      }
    }

    setBusy(true);
    setError('');
    try {
      const exported = await exportRemoteSyncProfileFile(
        pending.provider,
        pending.draft,
        mode === 'encrypted' ? { passphrase } : undefined,
      );
      if (!mountedRef.current) return;

      downloadTextFile(exported.json, 'application/json', exported.filename);
      setPassphrase('');
      setConfirmPassphrase('');
      onExported(pending.provider, exported.filename, exported.encrypted);
      onClose();
    } catch (err) {
      if (!mountedRef.current) return;
      const code = err instanceof Error ? err.message : '';
      if (code === 'REMOTE_SYNC_NOT_CONFIGURED' || code === 'INCOMPLETE_CONFIG' || code === 'INVALID_ENDPOINT') {
        setError(m.copyConfigErrorNotConfigured);
      } else {
        setError(t.transferFailed);
      }
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }

  const submitDisabled = busy || (mode === 'encrypted' && (!passphrase || !confirmPassphrase));

  return (
    <SettingsModalShell
      open={open}
      title={m.profileExportModalTitle}
      titleId={titleId}
      descriptionId={descId}
      testId="sync-profile-export-modal"
      closeLabel={t.close}
      busy={busy}
      returnFocusRef={returnFocusRef}
      onClose={handleClose}
    >
      <form
        className="settings-rows"
        data-testid="sync-profile-export-form"
        onSubmit={event => void handleSubmit(event)}
      >
        <p id={descId} className="settings-muted">
          {pending ? m.profileExportModalDesc(pending.targetLabel) : ''}
        </p>

        <div className="settings-choice-list" role="radiogroup" aria-label={m.profileExportModalTitle}>
          <label className={`settings-choice-card ${mode === 'encrypted' ? 'is-selected' : ''}`.trim()}>
            <input
              type="radio"
              name={radioName}
              value="encrypted"
              data-testid="profile-export-mode-encrypted"
              checked={mode === 'encrypted'}
              disabled={busy}
              onChange={() => {
                setMode('encrypted');
                if (error) setError('');
              }}
            />
            <div className="settings-choice-body">
              <div className="settings-choice-head">
                <strong>{m.profileExportModeEncryptedTitle}</strong>
              </div>
              <p>{m.profileExportModeEncryptedDesc}</p>
            </div>
          </label>

          <label className={`settings-choice-card ${mode === 'plain' ? 'is-selected' : ''}`.trim()}>
            <input
              type="radio"
              name={radioName}
              value="plain"
              data-testid="profile-export-mode-plain"
              checked={mode === 'plain'}
              disabled={busy}
              onChange={() => {
                setMode('plain');
                setPassphrase('');
                setConfirmPassphrase('');
                if (error) setError('');
              }}
            />
            <div className="settings-choice-body">
              <div className="settings-choice-head">
                <strong>{m.profileExportModePlainTitle}</strong>
              </div>
              <p>{m.profileExportModePlainDesc}</p>
            </div>
          </label>
        </div>

        {mode === 'encrypted' ? (
          <div className="settings-profile-password-fields">
            <div className="settings-field">
              <label htmlFor={passwordId}>{m.profileExportPasswordLabel}</label>
              <input
                id={passwordId}
                ref={passwordInputRef}
                data-testid="profile-export-password-input"
                className="settings-input"
                type="password"
                autoComplete="new-password"
                placeholder={m.profileExportPasswordPlaceholder}
                value={passphrase}
                disabled={busy}
                aria-invalid={Boolean(error) || undefined}
                onChange={event => {
                  setPassphrase(event.currentTarget.value);
                  if (error) setError('');
                }}
              />
            </div>

            <div className="settings-field">
              <label htmlFor={confirmId}>{m.profileExportConfirmLabel}</label>
              <input
                id={confirmId}
                data-testid="profile-export-confirm-input"
                className="settings-input"
                type="password"
                autoComplete="new-password"
                placeholder={m.profileExportConfirmPlaceholder}
                value={confirmPassphrase}
                disabled={busy}
                aria-invalid={Boolean(error) || undefined}
                onChange={event => {
                  setConfirmPassphrase(event.currentTarget.value);
                  if (error) setError('');
                }}
              />
            </div>
          </div>
        ) : (
          <div className="settings-warning-box" role="note" data-testid="profile-export-plain-warning">
            <p className="settings-warning-lead">{m.profileExportPlainWarning}</p>
          </div>
        )}

        {error && (
          <p className="settings-error" data-testid="profile-export-error" role="alert">
            {error}
          </p>
        )}

        <div className="settings-modal-footer">
          <button
            className="settings-button"
            type="button"
            data-testid="profile-export-cancel-btn"
            disabled={busy}
            onClick={handleClose}
          >
            {t.cancel}
          </button>
          <button
            className="settings-button settings-primary"
            type="submit"
            data-testid="profile-export-submit-btn"
            disabled={submitDisabled}
          >
            {busy ? m.profileExporting : m.profileExportSubmit}
          </button>
        </div>
      </form>
    </SettingsModalShell>
  );
}

export interface PendingSyncProfileUnlock {
  rawText: string;
  provider: RemoteProviderKind;
  label: string;
}

export interface SettingsSyncProfileUnlockModalProps {
  pending?: PendingSyncProfileUnlock;
  locale: Language;
  returnFocusRef?: RefObject<HTMLElement | null>;
  onUnlocked: (payload: SyncProfilePayload, label: string) => void;
  onClose: () => void;
}

export function SettingsSyncProfileUnlockModal({
  pending,
  locale,
  returnFocusRef,
  onUnlocked,
  onClose,
}: SettingsSyncProfileUnlockModalProps) {
  const t = settingsMessages[locale];
  const m = settingsSyncPromptMessages[locale];
  const mountedRef = useMountedRef();

  const titleId = useId();
  const descId = useId();
  const passwordId = useId();
  const passwordInputRef = useRef<HTMLInputElement>(null);

  const [passphrase, setPassphrase] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const open = Boolean(pending);

  useEffect(() => {
    setPassphrase('');
    setError('');
    setBusy(false);
  }, [open, pending?.rawText]);

  useEffect(() => {
    if (!open) return;
    const id = globalThis.setTimeout(() => {
      passwordInputRef.current?.focus?.();
    }, 0);
    return () => globalThis.clearTimeout(id);
  }, [open]);

  useEffect(() => () => {
    setPassphrase('');
  }, []);

  function handleClose() {
    if (busy) return;
    setPassphrase('');
    setError('');
    onClose();
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !pending) return;

    if (!passphrase.trim()) {
      setError(m.profileUnlockErrorRequired);
      return;
    }

    setBusy(true);
    setError('');
    let shouldRefocus = false;
    try {
      const result = await decryptSyncProfileFile(pending.rawText, passphrase);
      if (!mountedRef.current) return;

      if (!result.ok) {
        if (result.error === 'PASSPHRASE_REQUIRED') {
          setError(m.profileUnlockErrorRequired);
        } else if (result.error === 'DECRYPT_FAILED') {
          setError(m.profileUnlockErrorWrongPassword);
          setPassphrase('');
          shouldRefocus = true;
        } else if (result.error === 'INCOMPLETE_CONFIG') {
          setError(m.profileImportErrorIncomplete);
        } else {
          setError(m.profileImportErrorInvalid);
        }
        return;
      }

      setPassphrase('');
      onUnlocked(result.payload, pending.label);
      onClose();
    } catch {
      if (mountedRef.current) setError(m.profileUnlockErrorWrongPassword);
    } finally {
      if (mountedRef.current) {
        setBusy(false);
        if (shouldRefocus) {
          globalThis.setTimeout(() => {
            if (mountedRef.current) passwordInputRef.current?.focus?.();
          }, 0);
        }
      }
    }
  }

  return (
    <SettingsModalShell
      open={open}
      title={m.profileUnlockModalTitle}
      titleId={titleId}
      titleBadge={pending ? m.tabLabels[pending.provider] : undefined}
      descriptionId={descId}
      testId="sync-profile-unlock-modal"
      closeLabel={t.close}
      insetHeader
      busy={busy}
      returnFocusRef={returnFocusRef}
      onClose={handleClose}
    >
      <form
        className="settings-rows"
        data-testid="sync-profile-unlock-form"
        onSubmit={event => void handleSubmit(event)}
      >
        <p id={descId} className="settings-muted">{m.profileUnlockModalDesc}</p>

        {pending && (
          <div className="settings-inset settings-profile-unlock-meta" data-testid="profile-unlock-label">
            <strong>{pending.label}</strong>
          </div>
        )}

        <div className="settings-field">
          <label htmlFor={passwordId}>{m.profileUnlockPasswordLabel}</label>
          <input
            id={passwordId}
            ref={passwordInputRef}
            data-testid="profile-unlock-password-input"
            className="settings-input"
            type="password"
            autoComplete="current-password"
            placeholder={m.profileUnlockPasswordPlaceholder}
            value={passphrase}
            disabled={busy}
            aria-invalid={Boolean(error) || undefined}
            onChange={event => {
              setPassphrase(event.currentTarget.value);
              if (error) setError('');
            }}
          />
        </div>

        {error && (
          <p className="settings-error" data-testid="profile-unlock-error" role="alert">
            {error}
          </p>
        )}

        <div className="settings-modal-footer">
          <button
            className="settings-button"
            type="button"
            data-testid="profile-unlock-cancel-btn"
            disabled={busy}
            onClick={handleClose}
          >
            {t.cancel}
          </button>
          <button
            className="settings-button settings-primary"
            type="submit"
            data-testid="profile-unlock-submit-btn"
            disabled={busy || !passphrase}
          >
            {busy ? m.profileUnlocking : m.profileUnlockSubmit}
          </button>
        </div>
      </form>
    </SettingsModalShell>
  );
}
