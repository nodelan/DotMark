import type { PopupMessages } from './messages';
import './note-conflict-banner.css';

export function mergeConflictNoteDraft(current: string, conflictCopy: string): string {
  return current.trim() ? `${current.trimEnd()}\n\n---\n\n${conflictCopy}` : conflictCopy;
}

interface NoteConflictBannerProps {
  conflictCopy: string;
  messages: Pick<PopupMessages, 'noteConflictTitle' | 'noteConflictDescription' | 'noteConflictAppend' | 'noteConflictDismiss'>;
  compact?: boolean;
  busy: boolean;
  onResolve?: (append: boolean) => Promise<void>;
}

export function NoteConflictBanner({
  conflictCopy, messages: t, compact = false, busy, onResolve,
}: NoteConflictBannerProps) {
  if (!conflictCopy) return null;

  return (
    <div className={`note-conflict${compact ? ' is-compact' : ''}`}
      role="region" aria-label={t.noteConflictTitle} data-testid="note-conflict-banner">
      <div className="note-conflict-head">
        <strong>{t.noteConflictTitle}</strong>
        {onResolve && <div className="note-conflict-actions">
          <button type="button" className="note-conflict-button" disabled={busy}
            onClick={() => void onResolve(true)}>{t.noteConflictAppend}</button>
          <button type="button" className="note-conflict-button" disabled={busy}
            onClick={() => void onResolve(false)}>{t.noteConflictDismiss}</button>
        </div>}
      </div>
      <p className="note-conflict-desc">{t.noteConflictDescription}</p>
      <pre className="note-conflict-body">{conflictCopy}</pre>
    </div>
  );
}
