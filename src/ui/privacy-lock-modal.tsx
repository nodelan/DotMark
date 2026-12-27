import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import type { Language } from '../core/db/types';
import {
  clearSessionUnlockUntil,
  isPrivateContentLocked,
  onPrivacyLockChanged,
  parseSessionUnlockStorageValue,
  PRIVACY_LOCK_CHANGED_MESSAGE,
  PRIVACY_UNLOCK_UNTIL_STORAGE_KEY,
  readPrivacyLockCoreState,
  readPrivacyLockSessionUnlockUntil,
  resolvePrivacyLockStatus,
  SESSION_UNLOCK_NO_EXPIRY,
  unlockPrivacyMode,
  type PrivacyLockCoreState,
  type PrivacyLockStatus,
} from '../core/privacy-lock';
import { listenEvents, useLiveSubscription, useMountedRef } from './library-hooks';
import { PopupDialog } from './popup-panels';
import { LockIcon } from './popup-parts';
import { privacyLockMessages } from './privacy-lock-messages';

const DEFAULT_CORE_STATE: PrivacyLockCoreState = {
  enabled: false,
  hasPassword: false,
  autoLockMinutes: 15,
};

const DEFAULT_PRIVACY_LOCK_STATUS: PrivacyLockStatus = {
  enabled: false,
  hasPassword: false,
  unlocked: false,
  unlockExpiresAt: null,
  autoLockMinutes: 15,
};

function sameCoreState(a: PrivacyLockCoreState, b: PrivacyLockCoreState): boolean {
  return a.enabled === b.enabled
    && a.hasPassword === b.hasPassword
    && a.autoLockMinutes === b.autoLockMinutes;
}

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
  loaded: boolean;
  refresh: () => void;
} {
  const [coreState, setCoreState] = useState<{ loaded: boolean; value: PrivacyLockCoreState }>({
    loaded: false,
    value: DEFAULT_CORE_STATE,
  });
  const [sessionState, setSessionState] = useState<{ loaded: boolean; unlockUntil: number | undefined }>({
    loaded: false,
    unlockUntil: undefined,
  });
  const [expiryTick, setExpiryTick] = useState(0);
  const mountedRef = useMountedRef();
  const sessionSeqRef = useRef(0);
  const statusRef = useRef<PrivacyLockStatus>(DEFAULT_PRIVACY_LOCK_STATUS);

  const syncSessionUnlock = useCallback(() => {
    const seq = ++sessionSeqRef.current;
    void readPrivacyLockSessionUnlockUntil().then(unlockUntil => {
      if (!mountedRef.current || seq !== sessionSeqRef.current) return;
      setSessionState(prev => (
        prev.loaded && prev.unlockUntil === unlockUntil ? prev : { loaded: true, unlockUntil }
      ));
    }).catch(() => {
      if (!mountedRef.current || seq !== sessionSeqRef.current) return;
      setSessionState(prev => (prev.loaded && prev.unlockUntil === undefined ? prev : { loaded: true, unlockUntil: undefined }));
    });
  }, [mountedRef]);

  const refresh = useCallback(() => {
    syncSessionUnlock();
    void readPrivacyLockCoreState().then(nextCore => {
      if (!mountedRef.current) return;
      setCoreState(prev => (prev.loaded && sameCoreState(prev.value, nextCore) ? prev : { loaded: true, value: nextCore }));
    }).catch(() => {});
  }, [mountedRef, syncSessionUnlock]);

  // Persistent Dexie liveQuery on config + credential only — never torn down by session lock/unlock events.
  useLiveSubscription(() => readPrivacyLockCoreState(), [], {
    onNext: nextCore => {
      setCoreState(prev => (prev.loaded && sameCoreState(prev.value, nextCore) ? prev : { loaded: true, value: nextCore }));
    },
  });

  useEffect(() => {
    syncSessionUnlock();

    const stopLocal = onPrivacyLockChanged(nextStatus => {
      if (nextStatus) {
        sessionSeqRef.current += 1;
        const nextCore: PrivacyLockCoreState = {
          enabled: nextStatus.enabled,
          hasPassword: nextStatus.hasPassword,
          autoLockMinutes: nextStatus.autoLockMinutes,
        };
        const nextUnlockUntil = nextStatus.unlocked
          ? (nextStatus.unlockExpiresAt ?? SESSION_UNLOCK_NO_EXPIRY)
          : undefined;
        setCoreState(prev => (prev.loaded && sameCoreState(prev.value, nextCore) ? prev : { loaded: true, value: nextCore }));
        setSessionState(prev => (
          prev.loaded && prev.unlockUntil === nextUnlockUntil ? prev : { loaded: true, unlockUntil: nextUnlockUntil }
        ));
        return;
      }
      refresh();
    });

    const stopStorage = listenEvents([globalThis.chrome?.storage?.onChanged], (changes, area) => {
      if (area !== 'session' || !(PRIVACY_UNLOCK_UNTIL_STORAGE_KEY in changes)) return;
      sessionSeqRef.current += 1;
      const nextUnlockUntil = parseSessionUnlockStorageValue(changes[PRIVACY_UNLOCK_UNTIL_STORAGE_KEY]?.newValue);
      setSessionState(prev => (
        prev.loaded && prev.unlockUntil === nextUnlockUntil ? prev : { loaded: true, unlockUntil: nextUnlockUntil }
      ));
    });

    const stopMessage = listenEvents([globalThis.chrome?.runtime?.onMessage], (message, sender) => {
      if (sender?.id === globalThis.chrome?.runtime?.id && message?.type === PRIVACY_LOCK_CHANGED_MESSAGE) {
        syncSessionUnlock();
      }
    });

    const checkLocalExpiry = () => {
      const current = statusRef.current;
      if (current.enabled && current.unlocked && current.unlockExpiresAt !== null && Date.now() >= current.unlockExpiresAt) {
        setExpiryTick(v => v + 1);
        syncSessionUnlock();
      }
    };
    const onFocus = () => checkLocalExpiry();
    const onVisibility = () => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'hidden') checkLocalExpiry();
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
  }, [refresh, syncSessionUnlock]);

  const loaded = coreState.loaded && sessionState.loaded;
  const resolved = useMemo(() => {
    void expiryTick;
    return resolvePrivacyLockStatus(coreState.value, sessionState.unlockUntil);
  }, [coreState.value, sessionState.unlockUntil, expiryTick]);

  const status = useMemo(() => {
    if (samePrivacyLockStatus(statusRef.current, resolved.status)) {
      return statusRef.current;
    }
    statusRef.current = resolved.status;
    return resolved.status;
  }, [resolved.status]);

  useEffect(() => {
    if (!resolved.expired) return;
    setSessionState(prev => (prev.loaded && prev.unlockUntil === undefined ? prev : { loaded: true, unlockUntil: undefined }));
    void clearSessionUnlockUntil();
  }, [resolved.expired]);

  useEffect(() => {
    if (!status.enabled || !status.unlocked || status.unlockExpiresAt === null) return;
    const remainingMs = Math.max(0, status.unlockExpiresAt - Date.now()) + 25;
    const timer = globalThis.setTimeout(() => {
      setExpiryTick(v => v + 1);
      syncSessionUnlock();
    }, Math.min(remainingMs, 2_147_000_000));
    return () => globalThis.clearTimeout(timer);
  }, [status.enabled, status.unlocked, status.unlockExpiresAt, syncSessionUnlock]);

  // Fail closed during initial hydration so locked private items/notes never flash before state loads.
  const locked = !loaded || isPrivateContentLocked(status);
  return { status, locked, loaded, refresh };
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
