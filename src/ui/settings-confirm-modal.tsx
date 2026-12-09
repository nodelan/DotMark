import { useEffect, useId, useRef, type ReactNode, type RefObject } from 'react';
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

function useReturnFocus(open: boolean, returnFocusRef?: RefObject<HTMLElement | null>) {
  const previousFocusRef = useRef<FocusableTarget | null>(null);
  const wasOpenRef = useRef(false);

  useEffect(() => {
    if (open && !wasOpenRef.current) {
      const active = typeof document !== 'undefined'
        ? (document.activeElement as FocusableTarget | null)
        : null;
      previousFocusRef.current = returnFocusRef?.current
        ?? (active && typeof active.focus === 'function' ? active : null);
    } else if (!open && wasOpenRef.current) {
      const target = previousFocusRef.current;
      previousFocusRef.current = null;
      if (target && target.isConnected !== false && typeof target.focus === 'function') {
        target.focus();
      }
    }
    wasOpenRef.current = open;
  }, [open, returnFocusRef]);
}

interface SettingsModalShellProps {
  open: boolean;
  title: string;
  titleId: string;
  titleBadge?: string;
  descriptionId?: string;
  testId?: string;
  closeLabel: string;
  busy?: boolean;
  escapeDisabled?: boolean;
  insetHeader?: boolean;
  returnFocusRef?: RefObject<HTMLElement | null>;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
}

export function SettingsModalShell({
  open, title, titleId, titleBadge, descriptionId, testId, closeLabel, busy = false,
  escapeDisabled = false, insetHeader = false, returnFocusRef, onClose, children, footer,
}: SettingsModalShellProps) {
  useEscapeToClose(open, busy || escapeDisabled, onClose);
  useReturnFocus(open, returnFocusRef);

  if (!open) return null;

  return (
    <div
      className="settings-modal-backdrop"
      role="presentation"
      onClick={event => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
    >
      <div
        className={insetHeader ? 'settings-modal liquid-glass-card' : 'settings-modal'}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        data-testid={testId}
      >
        <div className={insetHeader ? 'settings-inset-header' : 'settings-section-heading'}>
          {titleBadge ? (
            <div className="settings-inline">
              <h3 id={titleId}>{title}</h3>
              <span className="settings-status">{titleBadge}</span>
            </div>
          ) : <h3 id={titleId}>{title}</h3>}
          <button
            className="settings-icon-button"
            type="button"
            aria-label={closeLabel}
            title={closeLabel}
            disabled={busy}
            onClick={() => {
              if (!busy) onClose();
            }}
          >
            <PopupIcon name="close" />
          </button>
        </div>

        {children}
        {footer && <div className="settings-modal-footer">{footer}</div>}
      </div>
    </div>
  );
}

export interface SettingsConfirmModalProps {
  open: boolean;
  title: string;
  description: string;
  details?: string[];
  warning?: { lead: string; body?: string };
  danger?: boolean;
  confirmLabel: string;
  cancelLabel: string;
  closeLabel: string;
  busy?: boolean;
  returnFocusRef?: RefObject<HTMLElement | null>;
  onConfirm: () => void;
  onCancel: () => void;
}

type ConfirmActionsProps = Pick<SettingsConfirmModalProps,
  'confirmLabel' | 'cancelLabel' | 'busy' | 'danger' | 'onConfirm' | 'onCancel'>;

function ConfirmActions({ confirmLabel, cancelLabel, busy, danger, onConfirm, onCancel }: ConfirmActionsProps) {
  return <>
    <button className="settings-button" type="button" disabled={busy}
      onClick={() => { if (!busy) onCancel(); }}>{cancelLabel}</button>
    <button className={`settings-button ${danger ? 'settings-danger' : 'settings-primary'}`} type="button" disabled={busy}
      onClick={() => { if (!busy) onConfirm(); }}>{confirmLabel}</button>
  </>;
}

export function SettingsConfirmModal({
  open, title, description, details, warning, danger, confirmLabel, cancelLabel, closeLabel, busy, returnFocusRef, onConfirm, onCancel,
}: SettingsConfirmModalProps) {
  const titleId = useId();
  const descId = useId();

  return <SettingsModalShell
    open={open} title={title} titleId={titleId} descriptionId={descId} closeLabel={closeLabel}
    busy={busy} returnFocusRef={returnFocusRef} onClose={onCancel}
    footer={<ConfirmActions {...{ confirmLabel, cancelLabel, busy, danger, onConfirm, onCancel }} />}
  >
    <p id={descId} className="settings-muted">{description}</p>

    {warning && (
      <div className="settings-warning-box" role="note">
        <p className="settings-warning-lead">{warning.lead}</p>
        {warning.body && <p className="settings-muted">{warning.body}</p>}
      </div>
    )}

    {details && details.length > 0 && (
      <div className="settings-inset">
        <ul className="settings-confirm-details">
          {details.map((detail, index) => (
            <li key={`${index}:${detail}`}>{detail}</li>
          ))}
        </ul>
      </div>
    )}
  </SettingsModalShell>;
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
  returnFocusRef?: RefObject<HTMLElement | null>;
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
  returnFocusRef,
  onSelect,
  onConfirm,
  onCancel,
}: SyncChoiceModalProps<T>) {
  return <SettingsModalShell
    open={open} title={title} titleId={titleId} titleBadge={titleBadge} testId={testId} closeLabel={closeLabel}
    insetHeader busy={busy} returnFocusRef={returnFocusRef} onClose={onCancel}
    footer={<ConfirmActions {...{ confirmLabel, cancelLabel, busy, onConfirm, onCancel }} />}
  >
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
  </SettingsModalShell>;
}
