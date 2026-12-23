import { useId, type ReactNode, type RefObject } from 'react';
import { useBackdropClose, useEscapeToClose, useReturnFocus } from './library-hooks';
import { PopupIcon } from './popup-parts';
import type { SettingsFeedback } from './settings-transfer-helpers';

export function SettingsFeedbackLine({ feedback, spaced = false }: { feedback?: SettingsFeedback; spaced?: boolean }) {
  if (!feedback) return null;
  const tone = feedback.kind === 'error' ? 'settings-error' : 'settings-muted';
  return <p className={spaced ? `settings-feedback ${tone}` : tone} role={feedback.kind === 'error' ? 'alert' : 'status'}>{feedback.text}</p>;
}

export const SettingsRow = ({ label, description, feedback, testId, children }: {
  label?: string; description?: string; feedback?: SettingsFeedback; testId?: string; children: ReactNode;
}) => (
  <div className="settings-row" data-testid={testId}>
    <div className="settings-row-copy">{label && <span>{label}</span>}{description && <p>{description}</p>}<SettingsFeedbackLine feedback={feedback} /></div>
    <div className="settings-actions">{children}</div>
  </div>
);

export const SettingsInsetCard = ({ testId, icon, title, badge, badgeActive, children }: {
  testId?: string; icon?: string; title: string; badge?: string; badgeActive?: boolean; children: ReactNode;
}) => (
  <div className="settings-inset" data-testid={testId}>
    <div className="settings-inset-header">
      <h3>{icon && <PopupIcon name={icon} />}{title}</h3>
      {badge && <span className="settings-status" data-active={badgeActive || undefined}>{badge}</span>}
    </div>
    {children}
  </div>
);

export function SegmentedChoice<Value extends string>({ label, value, values, labelFor, disabled, onChange }: {
  label: string; value?: Value; values: readonly Value[]; labelFor: (value: Value) => string; disabled?: boolean; onChange?: (value: Value) => void;
}) {
  return (
    <div className="settings-segments" role="group" aria-label={label}>
      {values.map(option => (
        <button key={option} type="button" value={option} aria-pressed={value === option} disabled={disabled || !onChange} onClick={() => onChange?.(option)}>
          {labelFor(option)}
        </button>
      ))}
    </div>
  );
}

const SettingsWarningBox = ({ lead, body, hint }: { lead: string; body?: string; hint?: string }) => (
  <div className="settings-warning-box" role="note">
    <p className="settings-warning-lead">{lead}</p>
    {body && <p className="settings-muted">{body}</p>}
    {hint && <p className="settings-meta-line">{hint}</p>}
  </div>
);

export function SettingsModalShell({
  open, title, titleId, titleBadge, descriptionId, testId, closeLabel, busy = false,
  escapeDisabled = false, insetHeader = false, returnFocusRef, onClose, children, footer,
}: {
  open: boolean; title: string; titleId: string; titleBadge?: string; descriptionId?: string; testId?: string;
  closeLabel: string; busy?: boolean; escapeDisabled?: boolean; insetHeader?: boolean;
  returnFocusRef?: RefObject<HTMLElement | null>; onClose: () => void; children: ReactNode; footer?: ReactNode;
}) {
  useEscapeToClose(open, onClose, busy || escapeDisabled);
  useReturnFocus(open, returnFocusRef);
  const backdropClose = useBackdropClose(onClose, busy);
  if (!open) return null;
  return (
    <div className="settings-modal-backdrop" role="presentation" {...backdropClose}>
      <div className={insetHeader ? 'settings-modal liquid-glass-card' : 'settings-modal'} role="dialog"
        aria-modal="true" aria-labelledby={titleId} aria-describedby={descriptionId} data-testid={testId}>
        <div className={insetHeader ? 'settings-inset-header' : 'settings-section-heading'}>
          {titleBadge ? <div className="settings-inline"><h3 id={titleId}>{title}</h3><span className="settings-status">{titleBadge}</span></div> : <h3 id={titleId}>{title}</h3>}
          <button className="settings-icon-button" type="button" aria-label={closeLabel} title={closeLabel} disabled={busy} onClick={() => { if (!busy) onClose(); }}>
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
  open: boolean; title: string; description: string; details?: string[]; warning?: { lead: string; body?: string };
  danger?: boolean; confirmLabel: string; cancelLabel: string; closeLabel: string; busy?: boolean;
  returnFocusRef?: RefObject<HTMLElement | null>; onConfirm: () => void; onCancel: () => void;
}

const ConfirmActions = ({ confirmLabel, cancelLabel, busy, danger, onConfirm, onCancel }: Pick<SettingsConfirmModalProps,
  'confirmLabel' | 'cancelLabel' | 'busy' | 'danger' | 'onConfirm' | 'onCancel'>) => <>
  <button className="settings-button" type="button" disabled={busy} onClick={() => { if (!busy) onCancel(); }}>{cancelLabel}</button>
  <button className={`settings-button ${danger ? 'settings-danger' : 'settings-primary'}`} type="button" disabled={busy} onClick={() => { if (!busy) onConfirm(); }}>{confirmLabel}</button>
</>;

export function SettingsConfirmModal({
  open, title, description, details, warning, danger, confirmLabel, cancelLabel, closeLabel, busy, returnFocusRef, onConfirm, onCancel,
}: SettingsConfirmModalProps) {
  const titleId = useId();
  const descId = useId();
  return (
    <SettingsModalShell open={open} title={title} titleId={titleId} descriptionId={descId} closeLabel={closeLabel}
      busy={busy} returnFocusRef={returnFocusRef} onClose={onCancel}
      footer={<ConfirmActions {...{ confirmLabel, cancelLabel, busy, danger, onConfirm, onCancel }} />}>
      <p id={descId} className="settings-muted">{description}</p>
      {warning && <SettingsWarningBox lead={warning.lead} body={warning.body} />}
      {details && details.length > 0 && (
        <div className="settings-inset">
          <ul className="settings-confirm-details">{details.map((detail, index) => <li key={`${index}:${detail}`}>{detail}</li>)}</ul>
        </div>
      )}
    </SettingsModalShell>
  );
}

export interface SyncChoiceOption<T extends string> { value: T; title: string; description: string; badge?: string; }
export type SyncChoiceNotice = { kind: 'info'; text: string } | { kind: 'warning'; lead: string; body: string; hint?: string };
export interface SyncChoiceModalProps<T extends string> {
  open: boolean; testId: string; titleId: string; radioName: string; title: string; titleBadge?: string;
  description: string; options: readonly SyncChoiceOption<T>[]; selected: T; notice?: SyncChoiceNotice;
  confirmLabel: string; cancelLabel: string; closeLabel: string; busy?: boolean;
  returnFocusRef?: RefObject<HTMLElement | null>; onSelect: (value: T) => void; onConfirm: () => void; onCancel: () => void;
}

export function SyncChoiceModal<T extends string>({
  open, testId, titleId, radioName, title, titleBadge, description, options, selected, notice,
  confirmLabel, cancelLabel, closeLabel, busy = false, returnFocusRef, onSelect, onConfirm, onCancel,
}: SyncChoiceModalProps<T>) {
  return (
    <SettingsModalShell open={open} title={title} titleId={titleId} titleBadge={titleBadge} testId={testId}
      closeLabel={closeLabel} insetHeader busy={busy} returnFocusRef={returnFocusRef} onClose={onCancel}
      footer={<ConfirmActions {...{ confirmLabel, cancelLabel, busy, onConfirm, onCancel }} />}>
      <p className="settings-muted">{description}</p>
      <div className="settings-choice-list" role="radiogroup" aria-label={title}>
        {options.map(option => (
          <label key={option.value} className={`settings-choice-card ${selected === option.value ? 'is-selected' : ''}`}>
            <input type="radio" name={radioName} value={option.value} checked={selected === option.value} disabled={busy}
              onChange={() => { if (!busy) onSelect(option.value); }} />
            <div className="settings-choice-body">
              <div className="settings-choice-head"><strong>{option.title}</strong>{option.badge && <span className="settings-status">{option.badge}</span>}</div>
              <p>{option.description}</p>
            </div>
          </label>
        ))}
      </div>
      {notice && (notice.kind === 'info'
        ? <div className="settings-inset" role="note"><p className="settings-muted">{notice.text}</p></div>
        : <SettingsWarningBox lead={notice.lead} body={notice.body} hint={notice.hint} />)}
    </SettingsModalShell>
  );
}
