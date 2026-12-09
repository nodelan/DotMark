import { useEffect, useId, useRef } from 'react';
import { PopupIcon } from './popup-parts';

type FocusableTarget = {
  focus?: () => void;
  isConnected?: boolean;
};

function useEscapeToClose(open: boolean, disabled: boolean, onClose: () => void) {
  useEffect(() => {
    if (!open || disabled) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, disabled, onClose]);
}

function useReturnFocus(open: boolean) {
  const previousFocusRef = useRef<FocusableTarget | null>(null);
  const wasOpenRef = useRef(false);

  useEffect(() => {
    if (open && !wasOpenRef.current) {
      const active = typeof document !== 'undefined'
        ? (document.activeElement as FocusableTarget | null)
        : null;
      previousFocusRef.current = active && typeof active.focus === 'function' ? active : null;
    } else if (!open && wasOpenRef.current) {
      const target = previousFocusRef.current;
      previousFocusRef.current = null;
      if (target && target.isConnected !== false && typeof target.focus === 'function') {
        target.focus();
      }
    }
    wasOpenRef.current = open;
  }, [open]);
}

export interface SettingsConfirmModalProps {
  open: boolean;
  title: string;
  description: string;
  details?: string[];
  confirmLabel: string;
  cancelLabel: string;
  closeLabel: string;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

export function SettingsConfirmModal({
  open,
  title,
  description,
  details,
  confirmLabel,
  cancelLabel,
  closeLabel,
  busy = false,
  onConfirm,
  onCancel,
}: SettingsConfirmModalProps) {
  const titleId = useId();
  const descId = useId();

  useEscapeToClose(open, busy, onCancel);
  useReturnFocus(open);

  if (!open) return null;

  return (
    <div
      className="settings-modal-backdrop"
      role="presentation"
      onClick={event => {
        if (event.target === event.currentTarget && !busy) onCancel();
      }}
    >
      <div
        className="settings-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descId}
      >
        <div className="settings-section-heading">
          <h3 id={titleId}>{title}</h3>
          <button
            className="settings-icon-button"
            type="button"
            aria-label={closeLabel}
            title={closeLabel}
            disabled={busy}
            onClick={() => {
              if (!busy) onCancel();
            }}
          >
            <PopupIcon name="close" />
          </button>
        </div>

        <p id={descId} className="settings-muted">{description}</p>

        {details && details.length > 0 && (
          <div className="settings-inset">
            <ul className="settings-confirm-details">
              {details.map((detail, index) => (
                <li key={`${index}:${detail}`}>{detail}</li>
              ))}
            </ul>
          </div>
        )}

        <div className="settings-modal-footer">
          <button
            className="settings-button"
            type="button"
            disabled={busy}
            onClick={() => {
              if (!busy) onCancel();
            }}
          >
            {cancelLabel}
          </button>
          <button
            className="settings-button settings-primary"
            type="button"
            disabled={busy}
            onClick={() => {
              if (!busy) onConfirm();
            }}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

export interface SyncChoiceOption<T extends string> {
  value: T;
  title: string;
  description: string;
  badge?: string;
}

export type SyncChoiceNotice =
  | { kind: 'info'; text: string }
  | { kind: 'warning'; lead: string; body: string; hint?: string };

export interface SyncChoiceModalProps<T extends string> {
  open: boolean;
  testId: string;
  titleId: string;
  radioName: string;
  title: string;
  titleBadge?: string;
  description: string;
  options: readonly SyncChoiceOption<T>[];
  selected: T;
  notice?: SyncChoiceNotice;
  confirmLabel: string;
  cancelLabel: string;
  closeLabel: string;
  busy?: boolean;
  onSelect: (value: T) => void;
  onConfirm: () => void;
  onCancel: () => void;
}

export function SyncChoiceModal<T extends string>({
  open,
  testId,
  titleId,
  radioName,
  title,
  titleBadge,
  description,
  options,
  selected,
  notice,
  confirmLabel,
  cancelLabel,
  closeLabel,
  busy = false,
  onSelect,
  onConfirm,
  onCancel,
}: SyncChoiceModalProps<T>) {
  useEscapeToClose(open, busy, onCancel);
  useReturnFocus(open);

  if (!open) return null;

  return (
    <div
      className="settings-modal-backdrop"
      role="presentation"
      onClick={event => {
        if (event.target === event.currentTarget && !busy) onCancel();
      }}
    >
      <div
        className="settings-modal liquid-glass-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-testid={testId}
      >
        <div className="settings-inset-header">
          {titleBadge ? (
            <div className="settings-inline">
              <h3 id={titleId}>{title}</h3>
              <span className="settings-status">{titleBadge}</span>
            </div>
          ) : (
            <h3 id={titleId}>{title}</h3>
          )}
          <button
            className="settings-icon-button"
            type="button"
            aria-label={closeLabel}
            title={closeLabel}
            disabled={busy}
            onClick={() => {
              if (!busy) onCancel();
            }}
          >
            <PopupIcon name="close" />
          </button>
        </div>

        <p className="settings-muted">{description}</p>

        <div className="settings-choice-list" role="radiogroup" aria-label={title}>
          {options.map(option => (
            <label
              key={option.value}
              className={`settings-choice-card ${selected === option.value ? 'is-selected' : ''}`}
            >
              <input
                type="radio"
                name={radioName}
                value={option.value}
                checked={selected === option.value}
                disabled={busy}
                onChange={() => {
                  if (!busy) onSelect(option.value);
                }}
              />
              <div className="settings-choice-body">
                <div className="settings-choice-head">
                  <strong>{option.title}</strong>
                  {option.badge && <span className="settings-status">{option.badge}</span>}
                </div>
                <p>{option.description}</p>
              </div>
            </label>
          ))}
        </div>

        {notice && (notice.kind === 'info' ? (
          <div className="settings-inset" role="note">
            <p className="settings-muted">{notice.text}</p>
          </div>
        ) : (
          <div className="settings-warning-box" role="note">
            <p className="settings-warning-lead">{notice.lead}</p>
            <p className="settings-muted">{notice.body}</p>
            {notice.hint && <p className="settings-meta-line">{notice.hint}</p>}
          </div>
        ))}

        <div className="settings-modal-footer">
          <button
            className="settings-button"
            type="button"
            disabled={busy}
            onClick={() => {
              if (!busy) onCancel();
            }}
          >
            {cancelLabel}
          </button>
          <button
            className="settings-button settings-primary"
            type="button"
            disabled={busy}
            onClick={() => {
              if (!busy) onConfirm();
            }}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
