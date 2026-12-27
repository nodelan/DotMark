import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import type { Language } from '../core/db/types';
import {
  changePrivacyPassword,
  disablePrivacyLock,
  enablePrivacyLock,
  lockPrivacyMode,
  PRIVACY_AUTO_LOCK_OPTIONS,
  PRIVACY_LOCK_MIN_PASSWORD_LENGTH,
  setPrivacyAutoLockMinutes,
  unlockPrivacyMode,
  type PrivacyAutoLockMinutes,
} from '../core/privacy-lock';
import { useMountedRef } from './library-hooks';
import { LockIcon, ShieldIcon } from './popup-parts';
import { privacyLockMessages } from './privacy-lock-messages';
import { usePrivacyLockStatus } from './privacy-lock-modal';
import {
  SettingsDropdown,
  SettingsFeedbackLine,
  SettingsModalShell,
  SettingsRow,
} from './settings-confirm-modal';
import type { SettingsFeedback } from './settings-transfer-helpers';

type PrivacyModalKind = 'setup' | 'change' | 'disable' | 'unlock-timeout';

export function SettingsPrivacyLockCard({ locale }: { locale: Language }) {
  const t = privacyLockMessages[locale];
  const { status } = usePrivacyLockStatus();
  const mountedRef = useMountedRef();
  const [modal, setModal] = useState<PrivacyModalKind>();
  const [pendingAutoLock, setPendingAutoLock] = useState<PrivacyAutoLockMinutes>();
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<SettingsFeedback>();
  const [modalError, setModalError] = useState('');
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const firstInputRef = useRef<HTMLInputElement>(null);
  const modalTitleId = useId();
  const modalDescId = useId();

  useEffect(() => {
    if (!modal) return;
    setCurrentPassword('');
    setNewPassword('');
    setConfirmPassword('');
    setModalError('');
    const id = globalThis.setTimeout(() => {
      firstInputRef.current?.focus?.();
    }, 0);
    return () => globalThis.clearTimeout(id);
  }, [modal]);

  useEffect(() => {
    if (modal === 'setup' && status.enabled) {
      setModal(undefined);
      setModalError('');
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
    }
  }, [modal, status.enabled]);

  function closeModal() {
    if (busy) return;
    setModal(undefined);
    setPendingAutoLock(undefined);
    setModalError('');
    setCurrentPassword('');
    setNewPassword('');
    setConfirmPassword('');
  }

  function mapErrorMessage(error: unknown): string {
    const code = error instanceof Error ? error.message : '';
    if (code === 'PRIVACY_LOCK_WRONG_PASSWORD') return t.errorWrongPassword;
    if (code === 'PRIVACY_LOCK_PASSWORD_TOO_SHORT') return t.errorPasswordTooShort;
    return t.errorOperationFailed;
  }

  async function handleSetupSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    if (!newPassword.trim() || Array.from(newPassword).length < PRIVACY_LOCK_MIN_PASSWORD_LENGTH) {
      setModalError(t.errorPasswordTooShort);
      return;
    }
    if (newPassword !== confirmPassword) {
      setModalError(t.errorPasswordMismatch);
      return;
    }
    setBusy(true);
    setModalError('');
    try {
      await enablePrivacyLock(newPassword, status.autoLockMinutes);
      if (!mountedRef.current) return;
      setModal(undefined);
      setFeedback({ kind: 'ok', text: t.feedbackEnabled });
    } catch (error) {
      if (!mountedRef.current) return;
      if (error instanceof Error && error.message === 'PRIVACY_LOCK_ALREADY_ENABLED') {
        setModal(undefined);
        setFeedback({ kind: 'error', text: t.errorOperationFailed });
        return;
      }
      setModalError(mapErrorMessage(error));
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }

  async function handleChangeSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    if (!currentPassword) {
      setModalError(t.errorWrongPassword);
      return;
    }
    if (!newPassword.trim() || Array.from(newPassword).length < PRIVACY_LOCK_MIN_PASSWORD_LENGTH) {
      setModalError(t.errorPasswordTooShort);
      return;
    }
    if (newPassword !== confirmPassword) {
      setModalError(t.errorPasswordMismatch);
      return;
    }
    setBusy(true);
    setModalError('');
    try {
      await changePrivacyPassword(currentPassword, newPassword);
      if (!mountedRef.current) return;
      setModal(undefined);
      setFeedback({ kind: 'ok', text: t.feedbackPasswordChanged });
    } catch (error) {
      if (mountedRef.current) setModalError(mapErrorMessage(error));
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }

  async function handleDisableSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    if (!currentPassword) {
      setModalError(t.errorWrongPassword);
      return;
    }
    setBusy(true);
    setModalError('');
    try {
      await disablePrivacyLock(currentPassword);
      if (!mountedRef.current) return;
      setModal(undefined);
      setFeedback({ kind: 'ok', text: t.feedbackDisabled });
    } catch (error) {
      if (mountedRef.current) setModalError(mapErrorMessage(error));
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }

  async function handleUnlockTimeoutSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || pendingAutoLock === undefined) return;
    if (!currentPassword) {
      setModalError(t.errorWrongPassword);
      return;
    }
    setBusy(true);
    setModalError('');
    try {
      const ok = await unlockPrivacyMode(currentPassword);
      if (!mountedRef.current) return;
      if (!ok) {
        setModalError(t.errorWrongPassword);
        return;
      }
      await setPrivacyAutoLockMinutes(pendingAutoLock);
      if (!mountedRef.current) return;
      setPendingAutoLock(undefined);
      setModal(undefined);
      setFeedback({ kind: 'ok', text: t.feedbackAutoLockUpdated });
    } catch (error) {
      if (mountedRef.current) setModalError(mapErrorMessage(error));
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }

  async function handleAutoLockChange(raw: string) {
    const minutes = Number(raw) as PrivacyAutoLockMinutes;
    if (minutes === status.autoLockMinutes) return;
    if (status.enabled && !status.unlocked) {
      setFeedback(undefined);
      setPendingAutoLock(minutes);
      setModal('unlock-timeout');
      return;
    }
    setBusy(true);
    setFeedback(undefined);
    try {
      await setPrivacyAutoLockMinutes(minutes);
      if (mountedRef.current) setFeedback({ kind: 'ok', text: t.feedbackAutoLockUpdated });
    } catch {
      if (mountedRef.current) setFeedback({ kind: 'error', text: t.errorOperationFailed });
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }

  async function handleLockNow() {
    if (busy) return;
    setBusy(true);
    setFeedback(undefined);
    try {
      await lockPrivacyMode();
      if (mountedRef.current) setFeedback({ kind: 'ok', text: t.feedbackLocked });
    } catch {
      if (mountedRef.current) setFeedback({ kind: 'error', text: t.errorOperationFailed });
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }

  const autoLockOptions = PRIVACY_AUTO_LOCK_OPTIONS.map(minutes => ({
    value: String(minutes),
    label: t.autoLockOptions[minutes],
  }));

  const badgeText = !status.enabled
    ? t.statusDisabled
    : status.unlocked
      ? t.statusUnlocked
      : t.statusLocked;

  const modalMeta = modal === 'setup'
    ? {
      title: t.setupModalTitle,
      description: t.setupModalDescription,
      testId: 'privacy-lock-setup-modal',
      submitLabel: t.enableConfirmAction,
      danger: false,
      onSubmit: handleSetupSubmit,
    }
    : modal === 'change'
      ? {
        title: t.changeModalTitle,
        description: t.changeModalDescription,
        testId: 'privacy-lock-change-modal',
        submitLabel: t.changeConfirmAction,
        danger: false,
        onSubmit: handleChangeSubmit,
      }
      : modal === 'disable'
        ? {
          title: t.disableModalTitle,
          description: t.disableModalDescription,
          testId: 'privacy-lock-disable-modal',
          submitLabel: t.disableConfirmAction,
          danger: true,
          onSubmit: handleDisableSubmit,
        }
        : modal === 'unlock-timeout'
          ? {
            title: t.unlockTimeoutModalTitle,
            description: t.unlockTimeoutModalDescription,
            testId: 'privacy-lock-timeout-unlock-modal',
            submitLabel: t.unlockTimeoutConfirmAction,
            danger: false,
            onSubmit: handleUnlockTimeoutSubmit,
          }
          : undefined;

  return (
    <section
      id="privacy-lock"
      className="settings-card liquid-glass-card"
      data-testid="settings-privacy-lock-card"
      aria-labelledby="settings-privacy-lock"
    >
      <div className="settings-section-heading">
        <h2 id="settings-privacy-lock">{t.sectionTitle}</h2>
        <span
          className="settings-status"
          data-testid="privacy-lock-status-badge"
          data-active={status.enabled || undefined}
        >
          {badgeText}
        </span>
      </div>

      <div className="settings-rows">
        <SettingsRow
          testId="privacy-lock-toggle-row"
          label={t.toggleLabel}
          description={t.toggleDescription}
        >
          <input
            type="checkbox"
            className="settings-switch"
            role="switch"
            data-testid="privacy-lock-toggle"
            aria-label={t.toggleLabel}
            checked={status.enabled}
            disabled={busy}
            onChange={() => {
              setFeedback(undefined);
              setModal(status.enabled ? 'disable' : 'setup');
            }}
          />
        </SettingsRow>

        {status.enabled && (
          <>
            <SettingsRow
              testId="privacy-lock-change-row"
              label={t.changePasswordLabel}
              description={t.changePasswordDescription}
            >
              <button
                type="button"
                className="settings-button"
                data-testid="privacy-lock-change-btn"
                disabled={busy}
                onClick={() => {
                  setFeedback(undefined);
                  setModal('change');
                }}
              >
                {t.changePasswordAction}
              </button>
            </SettingsRow>

            <SettingsRow
              testId="privacy-lock-timeout-row"
              label={t.autoLockLabel}
              description={t.autoLockDescription}
            >
              <SettingsDropdown
                testId="privacy-lock-timeout-select"
                label={t.autoLockLabel}
                value={String(status.autoLockMinutes)}
                options={autoLockOptions}
                optionDataAttr="data-autolock-minutes"
                disabled={busy}
                onChange={value => void handleAutoLockChange(value)}
              />
            </SettingsRow>

            {status.unlocked && (
              <SettingsRow
                testId="privacy-lock-session-row"
                label={t.sessionLabel}
                description={t.sessionUnlockedDescription}
              >
                <button
                  type="button"
                  className="settings-button settings-primary"
                  data-testid="privacy-lock-now-btn"
                  disabled={busy}
                  onClick={() => void handleLockNow()}
                >
                  <LockIcon className="settings-privacy-lock-btn-icon" />
                  <span>{t.lockNow}</span>
                </button>
              </SettingsRow>
            )}
          </>
        )}
      </div>

      <SettingsFeedbackLine feedback={feedback} />

      <div className="settings-hint" role="note">
        <ShieldIcon className="settings-hint-icon" />
        <span>{t.localOnlyHint}</span>
      </div>

      {modal && modalMeta && (
        <SettingsModalShell
          open
          title={modalMeta.title}
          titleId={modalTitleId}
          descriptionId={modalDescId}
          testId={modalMeta.testId}
          closeLabel={t.close}
          busy={busy}
          onClose={closeModal}
        >
          <p id={modalDescId} className="settings-muted">{modalMeta.description}</p>
          <form className="settings-ai-form" onSubmit={event => void modalMeta.onSubmit(event)}>
            {(modal === 'change' || modal === 'disable' || modal === 'unlock-timeout') && (
              <div className="settings-field">
                <label htmlFor="privacy-lock-current-input">{t.currentPasswordLabel}</label>
                <input
                  id="privacy-lock-current-input"
                  ref={firstInputRef}
                  data-testid={
                    modal === 'disable'
                      ? 'privacy-disable-password'
                      : modal === 'unlock-timeout'
                        ? 'privacy-timeout-unlock-password'
                        : 'privacy-change-current'
                  }
                  type="password"
                  autoComplete="current-password"
                  className="settings-input"
                  placeholder={t.currentPasswordPlaceholder}
                  value={currentPassword}
                  disabled={busy}
                  onChange={event => {
                    setCurrentPassword(event.currentTarget.value);
                    if (modalError) setModalError('');
                  }}
                />
              </div>
            )}

            {(modal === 'setup' || modal === 'change') && (
              <>
                <div className="settings-field">
                  <label htmlFor="privacy-lock-new-input">
                    {modal === 'setup' ? t.newPasswordLabel : t.nextPasswordLabel}
                  </label>
                  <input
                    id="privacy-lock-new-input"
                    ref={modal === 'setup' ? firstInputRef : undefined}
                    data-testid={modal === 'setup' ? 'privacy-setup-password' : 'privacy-change-next'}
                    type="password"
                    autoComplete="new-password"
                    className="settings-input"
                    placeholder={modal === 'setup' ? t.newPasswordPlaceholder : t.nextPasswordPlaceholder}
                    value={newPassword}
                    disabled={busy}
                    onChange={event => {
                      setNewPassword(event.currentTarget.value);
                      if (modalError) setModalError('');
                    }}
                  />
                </div>
                <div className="settings-field">
                  <label htmlFor="privacy-lock-confirm-input">{t.confirmPasswordLabel}</label>
                  <input
                    id="privacy-lock-confirm-input"
                    data-testid={modal === 'setup' ? 'privacy-setup-confirm' : 'privacy-change-confirm'}
                    type="password"
                    autoComplete="new-password"
                    className="settings-input"
                    placeholder={t.confirmPasswordPlaceholder}
                    value={confirmPassword}
                    disabled={busy}
                    onChange={event => {
                      setConfirmPassword(event.currentTarget.value);
                      if (modalError) setModalError('');
                    }}
                  />
                </div>
              </>
            )}

            {modalError && (
              <p className="settings-error" data-testid="privacy-modal-error" role="alert">
                {modalError}
              </p>
            )}

            <div className="settings-modal-footer">
              <button
                type="button"
                className="settings-button"
                data-testid="privacy-modal-cancel"
                disabled={busy}
                onClick={closeModal}
              >
                {t.cancel}
              </button>
              <button
                type="submit"
                className={`settings-button ${modalMeta.danger ? 'settings-danger' : 'settings-primary'}`}
                data-testid="privacy-modal-submit"
                disabled={busy}
              >
                {busy ? t.saving : modalMeta.submitLabel}
              </button>
            </div>
          </form>
        </SettingsModalShell>
      )}
    </section>
  );
}
