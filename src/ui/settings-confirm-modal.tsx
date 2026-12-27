import { useEffect, useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type RefObject } from 'react';
import { useBackdropClose, useEscapeToClose, useOutsidePointerDismiss, useReturnFocus } from './library-hooks';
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

export interface SettingsDropdownOption<Value extends string> {
  value: Value;
  label: string;
  group?: string;
}

export function SettingsDropdown<Value extends string>({
  id,
  testId,
  label,
  value,
  options,
  disabled,
  fullWidth = false,
  compact = false,
  solid = false,
  optionDataAttr = 'data-option-value',
  onChange,
}: {
  id?: string;
  testId?: string;
  label: string;
  value: Value;
  options: readonly SettingsDropdownOption<Value>[];
  disabled?: boolean;
  fullWidth?: boolean;
  compact?: boolean;
  solid?: boolean;
  optionDataAttr?: string;
  onChange?: (value: Value) => void;
}) {
  const [open, setOpen] = useState(false);
  const [placement, setPlacement] = useState<'bottom' | 'top'>('bottom');
  const selectedIndex = Math.max(0, options.findIndex(option => option.value === value));
  const [focusedIndex, setFocusedIndex] = useState(selectedIndex);
  const listboxId = useId();
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const optionRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const pendingFocusRef = useRef<number | null>(null);
  const pendingScrollIndexRef = useRef<number | null>(null);
  const isOpen = open && !disabled && options.length > 0;

  optionRefs.current.length = options.length;

  useEffect(() => {
    if (open && (disabled || options.length === 0)) setOpen(false);
  }, [open, disabled, options.length]);

  function closeMenu(returnFocus = false) {
    setOpen(false);
    if (returnFocus) triggerRef.current?.focus({ preventScroll: true });
  }

  useOutsidePointerDismiss(isOpen, [containerRef], () => closeMenu(false), { capture: true });

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation?.();
      closeMenu(true);
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const target = pendingFocusRef.current;
    pendingFocusRef.current = null;
    const scrollTarget = pendingScrollIndexRef.current;
    pendingScrollIndexRef.current = null;
    if (target !== null) {
      const node = optionRefs.current[target];
      node?.focus({ preventScroll: true });
      node?.scrollIntoView?.({ block: 'nearest' });
    } else if (scrollTarget !== null) {
      optionRefs.current[scrollTarget]?.scrollIntoView?.({ block: 'nearest' });
    }
  }, [isOpen]);

  function resolvePlacement(): 'bottom' | 'top' {
    const rect = triggerRef.current?.getBoundingClientRect?.();
    const viewportHeight = typeof window !== 'undefined' ? window.innerHeight : 0;
    if (!rect || rect.height <= 0 || viewportHeight <= 0) return 'bottom';
    const spaceBelow = viewportHeight - rect.bottom;
    const spaceAbove = rect.top;
    return spaceBelow < 280 && spaceAbove > spaceBelow ? 'top' : 'bottom';
  }

  function openMenu(index = selectedIndex, focusOption = false) {
    if (disabled || options.length === 0) return;
    setPlacement(resolvePlacement());
    setFocusedIndex(index);
    pendingFocusRef.current = focusOption ? index : null;
    pendingScrollIndexRef.current = focusOption ? index : selectedIndex;
    setOpen(true);
  }

  function selectOption(optionValue: Value) {
    if (disabled) return;
    onChange?.(optionValue);
    closeMenu(true);
  }

  function focusOptionAt(index: number, wrap = true) {
    if (options.length === 0) return;
    const next = wrap
      ? (index + options.length) % options.length
      : Math.max(0, Math.min(options.length - 1, index));
    setFocusedIndex(next);
    const node = optionRefs.current[next];
    node?.focus({ preventScroll: true });
    node?.scrollIntoView?.({ block: 'nearest' });
  }

  function handleTriggerKeyDown(event: ReactKeyboardEvent<HTMLButtonElement>) {
    if (disabled || options.length === 0) return;
    if (event.key === 'Escape' && isOpen) {
      event.preventDefault();
      event.stopPropagation();
      closeMenu(true);
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (!isOpen) openMenu(selectedIndex, true);
      else focusOptionAt(focusedIndex + 1);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (!isOpen) openMenu(selectedIndex, true);
      else focusOptionAt(focusedIndex - 1);
    } else if (event.key === 'Home') {
      event.preventDefault();
      if (!isOpen) openMenu(0, true);
      else focusOptionAt(0);
    } else if (event.key === 'End') {
      event.preventDefault();
      if (!isOpen) openMenu(options.length - 1, true);
      else focusOptionAt(options.length - 1);
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      if (isOpen) closeMenu(true);
      else openMenu(selectedIndex, true);
    }
  }

  function handleListboxKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (disabled || options.length === 0) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeMenu(true);
    } else if (event.key === 'Tab') {
      closeMenu(false);
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      focusOptionAt(focusedIndex + 1);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      focusOptionAt(focusedIndex - 1);
    } else if (event.key === 'PageDown') {
      event.preventDefault();
      focusOptionAt(focusedIndex + 8, false);
    } else if (event.key === 'PageUp') {
      event.preventDefault();
      focusOptionAt(focusedIndex - 8, false);
    } else if (event.key === 'Home') {
      event.preventDefault();
      focusOptionAt(0);
    } else if (event.key === 'End') {
      event.preventDefault();
      focusOptionAt(options.length - 1);
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      const target = options[focusedIndex];
      if (target) selectOption(target.value);
    }
  }

  const selectedLabel = options.find(option => option.value === value)?.label ?? value;

  return (
    <div
      ref={containerRef}
      className="settings-select"
      data-testid={testId}
      data-full-width={fullWidth || undefined}
      data-compact={compact || undefined}
      data-solid={solid || undefined}
    >
      <button
        id={id}
        ref={triggerRef}
        type="button"
        className="settings-select-trigger"
        aria-haspopup="listbox"
        aria-expanded={isOpen}
        aria-controls={isOpen ? listboxId : undefined}
        aria-label={label}
        disabled={disabled}
        onClick={() => { if (isOpen) closeMenu(false); else openMenu(selectedIndex, false); }}
        onKeyDown={handleTriggerKeyDown}
      >
        <span className="settings-select-label">{selectedLabel}</span>
        <PopupIcon name="expand_more" className="settings-select-chevron" />
      </button>
      {isOpen && (
        <div
          id={listboxId}
          className={solid ? 'settings-select-menu' : 'settings-select-menu liquid-glass-panel'}
          data-placement={placement}
          role="listbox"
          aria-label={label}
          onKeyDown={handleListboxKeyDown}
        >
          {options.map((option, index) => {
            const selected = option.value === value;
            const prevGroup = index > 0 ? options[index - 1]?.group : undefined;
            const showGroup = Boolean(option.group && option.group !== prevGroup);
            return (
              <div key={option.value} className="settings-select-item">
                {showGroup && (
                  <div className="settings-select-group-label" role="presentation">
                    {option.group}
                  </div>
                )}
                <button
                  ref={node => { optionRefs.current[index] = node; }}
                  type="button"
                  className="settings-select-option"
                  role="option"
                  aria-selected={selected}
                  {...{ [optionDataAttr]: option.value }}
                  tabIndex={focusedIndex === index ? 0 : -1}
                  onFocus={() => setFocusedIndex(index)}
                  onClick={() => selectOption(option.value)}
                >
                  <span className="settings-select-option-label">{option.label}</span>
                  {selected && <PopupIcon name="check" />}
                </button>
              </div>
            );
          })}
        </div>
      )}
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
  open, title, titleId, titleBadge, titleBadgeActive, descriptionId, testId, closeLabel, busy = false,
  escapeDisabled = false, insetHeader = false, wide = false, returnFocusRef, onClose, children, footer,
}: {
  open: boolean; title: string; titleId: string; titleBadge?: string; titleBadgeActive?: boolean; descriptionId?: string; testId?: string;
  closeLabel: string; busy?: boolean; escapeDisabled?: boolean; insetHeader?: boolean; wide?: boolean;
  returnFocusRef?: RefObject<HTMLElement | null>; onClose: () => void; children: ReactNode; footer?: ReactNode;
}) {
  useEscapeToClose(open, onClose, busy || escapeDisabled);
  useReturnFocus(open, returnFocusRef);
  const backdropClose = useBackdropClose(onClose, busy);
  if (!open) return null;
  return (
    <div className="settings-modal-backdrop" role="presentation" {...backdropClose}>
      <div className={wide ? 'settings-modal settings-modal-wide liquid-glass-card' : 'settings-modal liquid-glass-card'} role="dialog"
        aria-modal="true" aria-labelledby={titleId} aria-describedby={descriptionId} data-testid={testId}>
        <div className={insetHeader ? 'settings-inset-header' : 'settings-section-heading'}>
          {titleBadge ? <div className="settings-inline"><h3 id={titleId}>{title}</h3><span className="settings-status" data-active={titleBadgeActive || undefined}>{titleBadge}</span></div> : <h3 id={titleId}>{title}</h3>}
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

const ConfirmActions = ({ confirmLabel, cancelLabel, busy, danger, confirmDisabled = false, onConfirm, onCancel }: Pick<SettingsConfirmModalProps,
  'confirmLabel' | 'cancelLabel' | 'busy' | 'danger' | 'onConfirm' | 'onCancel'> & { confirmDisabled?: boolean }) => <>
  <button className="settings-button" type="button" disabled={busy} onClick={() => { if (!busy) onCancel(); }}>{cancelLabel}</button>
  <button className={`settings-button ${danger ? 'settings-danger' : 'settings-primary'}`} type="button" data-testid="sync-choice-confirm-btn" disabled={busy || confirmDisabled} onClick={() => { if (!busy && !confirmDisabled) onConfirm(); }}>{confirmLabel}</button>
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
export interface SyncChoiceBackupStep {
  completed: boolean;
  actionLabel: string;
  retryLabel?: string;
  completedHint?: string;
  onBackup: () => void;
}
export interface SyncChoiceModalProps<T extends string> {
  open: boolean; testId: string; titleId: string; radioName: string; title: string; titleBadge?: string;
  description: string; options: readonly SyncChoiceOption<T>[]; selected: T; notice?: SyncChoiceNotice;
  backupStep?: SyncChoiceBackupStep; error?: string;
  confirmLabel: string; cancelLabel: string; closeLabel: string; busy?: boolean;
  returnFocusRef?: RefObject<HTMLElement | null>; onSelect: (value: T) => void; onConfirm: () => void; onCancel: () => void;
}

export function SyncChoiceModal<T extends string>({
  open, testId, titleId, radioName, title, titleBadge, description, options, selected, notice, backupStep, error,
  confirmLabel, cancelLabel, closeLabel, busy = false, returnFocusRef, onSelect, onConfirm, onCancel,
}: SyncChoiceModalProps<T>) {
  const confirmDisabled = Boolean(backupStep && !backupStep.completed);
  return (
    <SettingsModalShell open={open} title={title} titleId={titleId} titleBadge={titleBadge} testId={testId}
      closeLabel={closeLabel} insetHeader busy={busy} returnFocusRef={returnFocusRef} onClose={onCancel}
      footer={backupStep ? (
        <>
          <button className="settings-button" type="button" disabled={busy} onClick={() => { if (!busy) onCancel(); }}>{cancelLabel}</button>
          <button
            className={`settings-button ${backupStep.completed ? '' : 'settings-primary'}`.trim()}
            type="button"
            data-testid="sync-choice-backup-btn"
            disabled={busy}
            onClick={() => { if (!busy) backupStep.onBackup(); }}
          >
            {backupStep.completed ? (backupStep.retryLabel ?? backupStep.actionLabel) : backupStep.actionLabel}
          </button>
          <button
            className={`settings-button ${backupStep.completed ? 'settings-primary' : ''}`.trim()}
            type="button"
            data-testid="sync-choice-confirm-btn"
            disabled={busy || confirmDisabled}
            onClick={() => { if (!busy && !confirmDisabled) onConfirm(); }}
          >
            {confirmLabel}
          </button>
        </>
      ) : (
        <ConfirmActions {...{ confirmLabel, cancelLabel, busy, onConfirm, onCancel }} />
      )}>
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
      {backupStep?.completed && backupStep.completedHint && (
        <div className="settings-inset settings-sync-step-done" role="status" data-testid="sync-choice-backup-done">
          <p className="settings-muted">{backupStep.completedHint}</p>
        </div>
      )}
      {error && (
        <p className="settings-error" role="alert" data-testid="sync-choice-error">{error}</p>
      )}
    </SettingsModalShell>
  );
}
