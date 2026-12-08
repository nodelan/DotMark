import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import type { Note } from '../core/db/types';
import type { PopupMessages } from './messages';
import { MarkdownPreview } from './popup-panels';
import { PopupIcon } from './popup-parts';
import './pure-note-panel.css';

interface PureNotePanelProps {
  note?: Note;
  messages: PopupMessages;
  onBack: () => void;
  onSave: (handwrittenMd: string, displayMode: Note['displayMode']) => Promise<unknown>;
  onResolveConflict?: (handwrittenMd?: string, displayMode?: Note['displayMode']) => Promise<unknown>;
}

function BackIcon() {
  return (
    <svg className="pure-note-back-icon" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M20 11H7.83l5.59-5.59L12 4l-8 8 8 8 1.41-1.41L7.83 13H20v-2Z" />
    </svg>
  );
}

export function PureNotePanel({ note, messages: t, onBack, onSave, onResolveConflict }: PureNotePanelProps) {
  const [value, setValue] = useState(note?.handwrittenMd ?? '');
  const [reading, setReading] = useState(false);
  const [status, setStatus] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const [returning, setReturning] = useState(false);
  const dirtyRef = useRef(false);
  const savingRef = useRef(false);
  const valueRef = useRef(value);
  const displayModeRef = useRef<Note['displayMode']>(note?.displayMode ?? 'text');
  const onSaveRef = useRef(onSave);
  const mac = /Mac/i.test(navigator.platform);
  const serverText = note?.handwrittenMd ?? '';
  const displayMode = note?.displayMode ?? 'text';

  useEffect(() => {
    valueRef.current = value;
  }, [value]);

  useEffect(() => {
    displayModeRef.current = displayMode;
  }, [displayMode]);

  useEffect(() => {
    onSaveRef.current = onSave;
  }, [onSave]);

  useEffect(() => {
    if (!dirtyRef.current) {
      setValue(serverText);
      valueRef.current = serverText;
    }
  }, [serverText]);

  const persist = useCallback(async (showFeedback: boolean) => {
    if (savingRef.current) return true;
    const content = valueRef.current;
    const mode = displayModeRef.current;
    savingRef.current = true;
    if (showFeedback) setStatus('saving');
    try {
      await onSaveRef.current(content, mode);
      if (valueRef.current === content) dirtyRef.current = false;
      if (showFeedback) setStatus('saved');
      return true;
    } catch {
      if (showFeedback) setStatus('error');
      return false;
    } finally {
      savingRef.current = false;
    }
  }, []);

  useEffect(() => {
    function handleVisibility() {
      if (document.visibilityState === 'hidden' && dirtyRef.current && !savingRef.current) {
        void persist(false);
      }
    }
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibility);
      if (dirtyRef.current && !savingRef.current) {
        void onSaveRef.current(valueRef.current, displayModeRef.current).catch(() => {});
      }
    };
  }, [persist]);

  async function handleBack() {
    if (returning) return;
    setReturning(true);
    try {
      if (dirtyRef.current) {
        const saved = await persist(true);
        if (!saved) return;
      }
      onBack();
    } finally {
      setReturning(false);
    }
  }

  const toggleLabel = reading ? t.editNote : t.previewNote;
  const conflictCopy = note?.conflictCopyMd?.trim() ? note.conflictCopyMd : '';

  async function resolveConflict(append: boolean) {
    if (!onResolveConflict || savingRef.current) return;
    savingRef.current = true;
    setStatus('saving');
    try {
      if (append && conflictCopy) {
        const merged = valueRef.current.trim()
          ? `${valueRef.current.trimEnd()}\n\n---\n\n${conflictCopy}`
          : conflictCopy;
        valueRef.current = merged;
        dirtyRef.current = false;
        setValue(merged);
        await onResolveConflict(merged, displayModeRef.current);
      } else {
        await onResolveConflict(undefined, displayModeRef.current);
      }
      setStatus('saved');
    } catch {
      setStatus('error');
    } finally {
      savingRef.current = false;
    }
  }
  const unchanged = value === serverText;
  const isSaved = status !== 'saving' && status !== 'error' && unchanged && (status === 'saved' || Boolean(note));
  const cannotSave = status === 'saving' || returning || isSaved;
  const saveLabel = status === 'saving' ? t.noteSaving : isSaved ? t.noteSaved : t.saveNote;

  function handleShortcut(event: KeyboardEvent<HTMLElement>) {
    if (event.defaultPrevented || event.key !== 'Enter' || !(event.metaKey || event.ctrlKey)
      || event.altKey || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    if (!event.repeat && !cannotSave) void persist(true);
  }

  return (
    <div className="pure-note-shell">
      <section className="pure-note-panel liquid-glass-panel" aria-label={t.pureNoteSection} onKeyDown={handleShortcut}>
        <header className="pure-note-header">
          <button
            type="button"
            className="pure-note-back"
            aria-label={t.backToBoardLabel}
            title={t.backToBoardLabel}
            disabled={returning || status === 'saving'}
            onClick={() => void handleBack()}
          >
            <BackIcon />
            <span>{t.backToBoard}</span>
          </button>
          <button
            type="button"
            className="popup-panel-icon popup-note-toggle"
            aria-pressed={reading}
            aria-label={toggleLabel}
            title={toggleLabel}
            onClick={() => setReading(current => !current)}
          >
            <PopupIcon name={reading ? 'edit' : 'menu_book'} />
          </button>
        </header>

        {conflictCopy && (
          <div className="pure-note-conflict" role="region" aria-label={t.noteConflictTitle} data-testid="note-conflict-banner">
            <div className="pure-note-conflict-head">
              <strong>{t.noteConflictTitle}</strong>
              {onResolveConflict && (
                <div className="pure-note-conflict-actions">
                  <button type="button" className="pure-note-conflict-button" disabled={status === 'saving'}
                    onClick={() => void resolveConflict(true)}>{t.noteConflictAppend}</button>
                  <button type="button" className="pure-note-conflict-button" disabled={status === 'saving'}
                    onClick={() => void resolveConflict(false)}>{t.noteConflictDismiss}</button>
                </div>
              )}
            </div>
            <p className="pure-note-conflict-desc">{t.noteConflictDescription}</p>
            <pre className="pure-note-conflict-body">{conflictCopy}</pre>
          </div>
        )}

        <div className="pure-note-surface liquid-glass-card">
          {reading
            ? <MarkdownPreview value={value} label={t.previewNote} />
            : (
              <textarea
                className="pure-note-input"
                aria-label={t.pureNoteSection}
                placeholder={t.notePlaceholder}
                value={value}
                onChange={event => {
                  const next = event.currentTarget.value;
                  dirtyRef.current = next !== serverText;
                  valueRef.current = next;
                  if (status !== 'saving') setStatus('idle');
                  setValue(next);
                }}
              />
            )}
        </div>

        <footer className="pure-note-footer">
          <span className="pure-note-status" role="status" data-error={status === 'error' || undefined}>
            {status === 'error' ? t.noteSaveFailed : ''}
          </span>
          <button
            type="button"
            className="popup-panel-button popup-panel-primary pure-note-save"
            data-saved={isSaved || undefined}
            disabled={cannotSave}
            aria-keyshortcuts={mac ? 'Meta+Enter' : 'Control+Enter'}
            onClick={() => void persist(true)}
          >
            {saveLabel}
            {!isSaved && <kbd aria-hidden="true">{mac ? '⌘↵' : 'Ctrl+↵'}</kbd>}
          </button>
        </footer>
      </section>
    </div>
  );
}
