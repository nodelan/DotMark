import { useState, type KeyboardEvent } from 'react';
import type { Note, NoteAnchor } from '../core/db/types';
import type { PopupMessages } from './messages';
import { NoteAnchorSection } from './note-anchors';
import { NoteConflictBanner, NoteSaveButton, useNoteDraftState } from './note-conflict-banner';
import { NoteEditorBody, NoteModeSwitch } from './popup-panels';
import { InlineSvg, isSaveShortcut } from './popup-parts';
import './pure-note-panel.css';

interface PureNotePanelProps {
  note?: Note; messages: PopupMessages; onBack: () => void;
  onSave: (handwrittenMd: string, displayMode: Note['displayMode']) => Promise<unknown>;
  onResolveConflict?: (handwrittenMd?: string, displayMode?: Note['displayMode']) => Promise<unknown>;
  onCaptureAnchor?: () => Promise<unknown>;
  onJumpAnchor?: (anchor: NoteAnchor) => Promise<{ degraded?: boolean } | void>;
  onRemoveAnchor?: (blockId: string) => Promise<unknown>;
}

export function PureNotePanel({
  note, messages: t, onBack, onSave, onResolveConflict, onCaptureAnchor, onJumpAnchor, onRemoveAnchor,
}: PureNotePanelProps) {
  const [returning, setReturning] = useState(false);
  const {
    serverText, value, displayMode, reading, setReading, status, conflictCopy,
    mountedRef, dirtyRef, inFlightRef, persist, resolveConflict, changeDraft,
  } = useNoteDraftState({ note, onSave, onResolveConflict, autoSaveOnHideAndUnmount: true });

  async function handleBack() {
    if (returning) return;
    setReturning(true);
    try {
      if ((dirtyRef.current || inFlightRef.current) && !await persist(true)) return;
      onBack();
    } finally { if (mountedRef.current) setReturning(false); }
  }

  const isSaved = status !== 'saving' && status !== 'error' && value === serverText && (status === 'saved' || Boolean(note));
  const cannotSave = status === 'saving' || returning || isSaved;
  const saveLabel = status === 'saving' ? t.noteSaving : isSaved ? t.noteSaved : t.saveNote;

  function handleShortcut(event: KeyboardEvent<HTMLElement>) {
    if (!isSaveShortcut(event)) return;
    event.preventDefault();
    if (!event.repeat && !cannotSave) void persist(true);
  }

  return (
    <div className="pure-note-shell">
      <section className="pure-note-panel liquid-glass-panel" aria-label={t.pureNoteSection} onKeyDown={handleShortcut}>
        <header className="pure-note-header">
          <button type="button" className="pure-note-back" aria-label={t.backToBoardLabel} title={t.backToBoardLabel}
            disabled={returning || status === 'saving'} onClick={() => void handleBack()}>
            <InlineSvg className="pure-note-back-icon" fill="currentColor">
              <path d="M20 11H7.83l5.59-5.59L12 4l-8 8 8 8 1.41-1.41L7.83 13H20v-2Z" />
            </InlineSvg>
            <span>{t.backToBoard}</span>
          </button>
          <NoteModeSwitch reading={reading} onChange={setReading} label={t.noteModeSwitch} readLabel={t.noteModeRead} editLabel={t.noteModeEdit} />
        </header>

        <NoteConflictBanner conflictCopy={conflictCopy} messages={t} compact busy={status === 'saving'}
          onResolve={onResolveConflict ? resolveConflict : undefined} />
        <NoteAnchorSection anchors={note?.anchors ?? []} messages={t} rich={displayMode === 'rich'} captureDisabled={returning}
          onCaptureAnchor={onCaptureAnchor} onJumpAnchor={onJumpAnchor} onRemoveAnchor={onRemoveAnchor} />

        <div className="pure-note-surface liquid-glass-card">
          <NoteEditorBody reading={reading} value={value} previewLabel={t.previewNote} className="pure-note-input"
            ariaLabel={t.pureNoteSection} placeholder={t.notePlaceholder} onChange={changeDraft} />
        </div>

        <footer className="pure-note-footer">
          <span className="pure-note-status" role="status" data-error={status === 'error' || undefined}>
            {status === 'error' ? t.noteSaveFailed : ''}
          </span>
          <NoteSaveButton className="popup-panel-button popup-panel-primary pure-note-save" label={saveLabel}
            saved={isSaved} disabled={cannotSave} hideShortcut={isSaved} onClick={() => void persist(true)} />
        </footer>
      </section>
    </div>
  );
}
