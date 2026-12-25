import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import type { Language } from '../core/db/types';
import {
  getPrivacyLockStatus,
  isPrivateContentLocked,
  onPrivacyLockChanged,
  PRIVACY_LOCK_CHANGED_MESSAGE,
  PRIVACY_UNLOCK_UNTIL_STORAGE_KEY,
  unlockPrivacyMode,
  type PrivacyLockStatus,
} from '../core/privacy-lock';
import { listenEvents, useLiveSubscription, useMountedRef } from './library-hooks';
import { PopupDialog } from './popup-panels';
import { LockIcon } from './popup-parts';
import { privacyLockMessages } from './privacy-lock-messages';

const DEFAULT_PRIVACY_LOCK_STATUS: PrivacyLockStatus = {
  enabled: false,
  hasPassword: false,
  unlocked: false,
  unlockExpiresAt: null,
  autoLockMinutes: 15,
};

function samePrivacyLockStatus(a: PrivacyLockStatus, b: PrivacyLockStatus): boolean {
  return a.enabled === b.enabled
    && a.hasPassword === b.hasPassword
    && a.unlocked === b.unlocked
    && a.unlockExpiresAt === b.unlockExpiresAt
    && a.autoLockMinutes === b.autoLockMinutes;
}

export function usePrivacyLockStatus(): {
  status: PrivacyLockStatus;
  locked: boolean;
  refresh: () => void;
} {
  const [status, setStatus] = useState<PrivacyLockStatus>(DEFAULT_PRIVACY_LOCK_STATUS);
  const [tick, setTick] = useState(0);
  const refresh = useCallback(() => setTick(v => v + 1), []);

  useLiveSubscription(() => getPrivacyLockStatus(), [tick], {
    onNext: next => setStatus(prev => (samePrivacyLockStatus(prev, next) ? prev : next)),
  });

  useEffect(() => {
    const stopLocal = onPrivacyLockChanged(nextStatus => {
      if (nextStatus) {
        setStatus(prev => (samePrivacyLockStatus(prev, nextStatus) ? prev : nextStatus));
      }
      refresh();
    });
    const stopStorage = listenEvents([globalThis.chrome?.storage?.onChanged], (changes, area) => {
      if (area === 'session' && PRIVACY_UNLOCK_UNTIL_STORAGE_KEY in changes) refresh();
    });
    const stopMessage = listenEvents([globalThis.chrome?.runtime?.onMessage], (message, sender) => {
      if (sender?.id === globalThis.chrome?.runtime?.id && message?.type === PRIVACY_LOCK_CHANGED_MESSAGE) {
        refresh();
      }
    });
    const onFocus = () => refresh();
    const onVisibility = () => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'hidden') refresh();
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      stopLocal();
      stopStorage();
      stopMessage();
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [refresh]);

  useEffect(() => {
    if (!status.enabled || !status.unlocked || status.unlockExpiresAt === null) return;
    const remainingMs = Math.max(0, status.unlockExpiresAt - Date.now()) + 25;
    const timer = globalThis.setTimeout(refresh, Math.min(remainingMs, 2_147_000_000));
    return () => globalThis.clearTimeout(timer);
  }, [refresh, status.enabled, status.unlocked, status.unlockExpiresAt]);

  return { status, locked: isPrivateContentLocked(status), refresh };
}

export interface PrivacyUnlockModalProps {
  open: boolean;
  locale: Language;
  targetName?: string;
  reason?: 'enter' | 'modify';
  onUnlocked: () => void;
  onCancel: () => void;
}

export function PrivacyUnlockModal({
  open,
  locale,
  targetName,
  reason = 'enter',
  onUnlocked,
  onCancel,
}: PrivacyUnlockModalProps) {
  const t = privacyLockMessages[locale];
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const mountedRef = useMountedRef();

  useEffect(() => {
    if (!open) return;
    setPassword('');
    setError('');
    setBusy(false);
    const id = globalThis.setTimeout(() => {
      inputRef.current?.focus?.();
    }, 0);
    return () => globalThis.clearTimeout(id);
  }, [open, targetName, reason]);

  if (!open) return null;

  const description = targetName
    ? (reason === 'modify' ? t.unlockActionDescription(targetName) : t.unlockTargetDescription(targetName))
    : t.unlockModalDescription;

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !password) return;
    setBusy(true);
    setError('');
    try {
      const ok = await unlockPrivacyMode(password);
      if (!mountedRef.current) return;
      if (!ok) {
        setError(t.errorWrongPassword);
        setPassword('');
        inputRef.current?.focus?.();
        return;
      }
      setPassword('');
      onUnlocked();
    } catch {
      if (mountedRef.current) setError(t.errorOperationFailed);
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }

  return (
    <PopupDialog
      id="privacy-unlock-modal"
      title={t.unlockModalTitle}
      closeLabel={t.close}
      busy={busy}
      onClose={onCancel}
    >
      <form
        className="popup-dialog-stack"
        data-testid="privacy-unlock-form"
        onSubmit={event => void handleSubmit(event)}
      >
        <p className="privacy-unlock-desc">
          <LockIcon className="privacy-unlock-desc-icon" />
          <span>{description}</span>
        </p>
        <div className="popup-dialog-field">
          <label htmlFor="privacy-unlock-password">{t.unlockPasswordLabel}</label>
          <input
            id="privacy-unlock-password"
            ref={inputRef}
            data-testid="privacy-unlock-input"
            type="password"
            autoComplete="current-password"
            autoFocus
            className="popup-edit-input"
            placeholder={t.unlockPasswordPlaceholder}
            value={password}
            disabled={busy}
            aria-invalid={Boolean(error) || undefined}
            onChange={event => {
              setPassword(event.currentTarget.value);
              if (error) setError('');
            }}
          />
        </div>
        {error && (
          <p className="popup-panel-error" data-testid="privacy-unlock-error" role="alert">
            {error}
          </p>
        )}
        <div className="popup-panel-actions">
          <button
            type="button"
            className="popup-panel-button popup-panel-secondary"
            data-testid="privacy-unlock-cancel"
            disabled={busy}
            onClick={onCancel}
          >
            {t.cancel}
          </button>
          <button
            type="submit"
            className="popup-panel-button popup-panel-primary"
            data-testid="privacy-unlock-submit"
            disabled={busy || !password}
          >
            {busy ? t.verifying : t.unlockAction}
          </button>
        </div>
      </form>
    </PopupDialog>
  );
}
