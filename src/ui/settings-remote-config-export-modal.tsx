import { useEffect, useId, useRef, useState, type FormEvent, type RefObject } from 'react';
import type { Language } from '../core/db/types';
import {
  PRIVACY_LOCK_MIN_PASSWORD_LENGTH,
} from '../core/privacy-lock';
import {
  exportPortableRemoteSyncConfig,
  type RemoteSyncConfigExportDraft,
} from '../core/sync/remote-sync';
import type { RemoteProviderKind } from '../core/sync/remote-types';
import { useMountedRef } from './library-hooks';
import { privacyLockMessages } from './privacy-lock-messages';
import { usePrivacyLockStatus } from './privacy-lock-modal';
import { SettingsModalShell } from './settings-confirm-modal';
import { settingsSyncPromptMessages } from './settings-sync-prompt-messages';

export interface PendingRemoteConfigExport {
  provider: RemoteProviderKind;
  targetLabel: string;
  draft: RemoteSyncConfigExportDraft;
}

export interface SettingsRemoteConfigExportModalProps {
  pending?: PendingRemoteConfigExport;
  locale: Language;
  returnFocusRef?: RefObject<HTMLElement | null>;
  onCopied: (provider: RemoteProviderKind, targetLabel: string) => void;
  onClose: () => void;
}

export function SettingsRemoteConfigExportModal({
  pending,
  locale,
  returnFocusRef,
  onCopied,
  onClose,
}: SettingsRemoteConfigExportModalProps) {
  const m = settingsSyncPromptMessages[locale];
  const pt = privacyLockMessages[locale];
  const { status, loaded, refresh } = usePrivacyLockStatus();
  const mountedRef = useMountedRef();

  const titleId = useId();
  const descId = useId();
  const passwordId = useId();
  const confirmId = useId();
  const fallbackId = useId();
  const firstInputRef = useRef<HTMLInputElement>(null);

  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [manualCopyBlock, setManualCopyBlock] = useState<string>();

  const open = Boolean(pending);
  const isVerifyMode = status.enabled;

  useEffect(() => {
    setPassword('');
    setConfirmPassword('');
    setError('');
    setManualCopyBlock(undefined);
    setBusy(false);
    if (!open) return;
    refresh();
  }, [open, pending?.provider, pending?.targetLabel, refresh]);

  useEffect(() => {
    if (!open || !loaded || manualCopyBlock) return;
    const id = globalThis.setTimeout(() => {
      firstInputRef.current?.focus?.();
    }, 0);
    return () => globalThis.clearTimeout(id);
  }, [open, loaded, isVerifyMode, manualCopyBlock]);

  useEffect(() => () => {
    setPassword('');
    setConfirmPassword('');
    setManualCopyBlock(undefined);
  }, []);

  function handleClose() {
    if (busy) return;
    setPassword('');
    setConfirmPassword('');
    setError('');
    setManualCopyBlock(undefined);
    onClose();
  }

  function mapErrorMessage(err: unknown): string {
    const code = err instanceof Error ? err.message : '';
    if (code === 'PRIVACY_LOCK_WRONG_PASSWORD') return pt.errorWrongPassword;
    if (code === 'PRIVACY_LOCK_PASSWORD_TOO_SHORT') return pt.errorPasswordTooShort;
    if (code === 'REMOTE_SYNC_NOT_CONFIGURED' || code === 'INVALID_ENDPOINT') {
      return m.copyConfigErrorNotConfigured;
    }
    if (code === 'PRIVACY_LOCK_ALREADY_ENABLED' || code === 'PRIVACY_LOCK_NOT_ENABLED') {
      refresh();
      return pt.errorOperationFailed;
    }
    return pt.errorOperationFailed;
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !pending || !loaded) return;

    if (isVerifyMode) {
      if (!password) {
        setError(pt.errorWrongPassword);
        return;
      }
    } else {
      if (!password.trim() || Array.from(password).length < PRIVACY_LOCK_MIN_PASSWORD_LENGTH) {
        setError(pt.errorPasswordTooShort);
        return;
      }
      if (password !== confirmPassword) {
        setError(pt.errorPasswordMismatch);
        return;
      }
    }

    setBusy(true);
    setError('');
    try {
      const configBlock = await exportPortableRemoteSyncConfig(
        pending.provider,
        isVerifyMode ? { mode: 'verify', password } : { mode: 'setup', password },
        pending.draft,
      );
      if (!mountedRef.current) return;

      setPassword('');
      setConfirmPassword('');

      try {
        const clipboard = globalThis.navigator?.clipboard;
        if (!clipboard || typeof clipboard.writeText !== 'function') {
          throw new Error('CLIPBOARD_UNAVAILABLE');
        }
        await clipboard.writeText(configBlock);
        if (!mountedRef.current) return;
        onCopied(pending.provider, pending.targetLabel);
        onClose();
      } catch {
        if (!mountedRef.current) return;
        setManualCopyBlock(configBlock);
      }
    } catch (err) {
      if (!mountedRef.current) return;
      setError(mapErrorMessage(err));
      if (isVerifyMode) {
        setPassword('');
        firstInputRef.current?.focus?.();
      }
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }

  const title = !loaded
    ? m.copyConfigButton
    : (isVerifyMode ? m.copyConfigModalVerifyTitle : m.copyConfigModalSetupTitle);
  const description = pending && loaded
    ? (isVerifyMode
      ? m.copyConfigModalVerifyDesc(pending.targetLabel)
      : m.copyConfigModalSetupDesc(pending.targetLabel))
    : '';

  return (
    <SettingsModalShell
      open={open}
      title={title}
      titleId={titleId}
      descriptionId={descId}
      testId="remote-sync-export-modal"
      closeLabel={pt.close}
      busy={busy}
      returnFocusRef={returnFocusRef}
      onClose={handleClose}
    >
      {manualCopyBlock ? (
        <div className="settings-rows" data-testid="remote-export-fallback-panel">
          <p id={descId} className="settings-muted" role="status">{m.copyConfigFallbackFeedback}</p>
          <p className="settings-hint settings-meta-line" role="note">{m.copyConfigSecurityWarning}</p>
          <div className="settings-field">
            <label htmlFor={fallbackId}>{m.copyConfigFallbackLabel}</label>
            <textarea
              id={fallbackId}
              data-testid="remote-export-fallback-textarea"
              className="settings-input settings-ai-helper-textarea"
              rows={8}
              readOnly
              spellCheck={false}
              value={manualCopyBlock}
              onFocus={event => event.currentTarget.select()}
            />
          </div>
          <div className="settings-modal-footer">
            <button
              className="settings-button settings-primary"
              type="button"
              data-testid="remote-export-fallback-close-btn"
              onClick={handleClose}
            >
              {pt.close}
            </button>
          </div>
        </div>
      ) : !loaded ? (
        <div className="settings-rows" data-testid="remote-export-loading" aria-busy="true">
          <p id={descId} className="settings-muted" role="status">{pt.verifying}</p>
          <div className="settings-modal-footer">
            <button
              className="settings-button"
              type="button"
              data-testid="remote-export-cancel-btn"
              onClick={handleClose}
            >
              {pt.cancel}
            </button>
          </div>
        </div>
      ) : (
        <form
          className="settings-rows"
          data-testid="remote-export-password-form"
          onSubmit={event => void handleSubmit(event)}
        >
          <p id={descId} className="settings-muted">{description}</p>
          <p className="settings-hint settings-meta-line" role="note">{m.copyConfigSecurityWarning}</p>

          {isVerifyMode ? (
            <div className="settings-field">
              <label htmlFor={passwordId}>{pt.unlockPasswordLabel}</label>
              <input
                id={passwordId}
                ref={firstInputRef}
                data-testid="remote-export-password-input"
                className="settings-input"
                type="password"
                autoComplete="current-password"
                placeholder={pt.unlockPasswordPlaceholder}
                value={password}
                disabled={busy}
                aria-invalid={Boolean(error) || undefined}
                onChange={event => {
                  setPassword(event.currentTarget.value);
                  if (error) setError('');
                }}
              />
            </div>
          ) : (
            <>
              <div className="settings-field">
                <label htmlFor={passwordId}>{pt.newPasswordLabel}</label>
                <input
                  id={passwordId}
                  ref={firstInputRef}
                  data-testid="remote-export-new-password-input"
                  className="settings-input"
                  type="password"
                  autoComplete="new-password"
                  placeholder={pt.newPasswordPlaceholder}
                  value={password}
                  disabled={busy}
                  aria-invalid={Boolean(error) || undefined}
                  onChange={event => {
                    setPassword(event.currentTarget.value);
                    if (error) setError('');
                  }}
                />
              </div>
              <div className="settings-field">
                <label htmlFor={confirmId}>{pt.confirmPasswordLabel}</label>
                <input
                  id={confirmId}
                  data-testid="remote-export-confirm-password-input"
                  className="settings-input"
                  type="password"
                  autoComplete="new-password"
                  placeholder={pt.confirmPasswordPlaceholder}
                  value={confirmPassword}
                  disabled={busy}
                  aria-invalid={Boolean(error) || undefined}
                  onChange={event => {
                    setConfirmPassword(event.currentTarget.value);
                    if (error) setError('');
                  }}
                />
              </div>
            </>
          )}

          {error && (
            <p className="settings-error" data-testid="remote-export-error" role="alert">
              {error}
            </p>
          )}

          <div className="settings-modal-footer">
            <button
              className="settings-button"
              type="button"
              data-testid="remote-export-cancel-btn"
              disabled={busy}
              onClick={handleClose}
            >
              {pt.cancel}
            </button>
            <button
              className="settings-button settings-primary"
              type="submit"
              data-testid="remote-export-submit-btn"
              disabled={busy || !password || (!isVerifyMode && !confirmPassword)}
            >
              {busy
                ? m.copyConfigCopying
                : (isVerifyMode ? m.copyConfigSubmitVerify : m.copyConfigSubmitSetup)}
            </button>
          </div>
        </form>
      )}
    </SettingsModalShell>
  );
}
