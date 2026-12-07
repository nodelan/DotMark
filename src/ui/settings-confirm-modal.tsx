import { useEffect, useId } from 'react';
import { PopupIcon } from './popup-parts';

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

  useEffect(() => {
    if (!open || busy) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.preventDefault();
        onCancel();
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, busy, onCancel]);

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
