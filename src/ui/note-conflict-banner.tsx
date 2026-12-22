import { useCallback, useEffect, useRef, useState } from 'react';
import type { Note } from '../core/db/types';
import { useMountedRef } from './library-hooks';
import type { PopupMessages } from './messages';
import { isMacPlatform } from './popup-parts';
import './note-conflict-banner.css';

export type NoteSaveStatus = 'idle' | 'saving' | 'saved' | 'error';

export const mergeConflictNoteDraft = (current: string, conflictCopy: string): string =>
  (current.trim() ? `${current.trimEnd()}\n\n---\n\n${conflictCopy}` : conflictCopy);

export function useNoteDraftState({
  note, onSave, onResolveConflict, autoSaveOnHideAndUnmount = false,
}: {
  note?: Note;
  onSave: (handwrittenMd: string, displayMode: Note['displayMode']) => Promise<unknown>;
  onResolveConflict?: (handwrittenMd?: string, displayMode?: Note['displayMode']) => Promise<unknown>;
  autoSaveOnHideAndUnmount?: boolean;
}) {
  const serverText = note?.handwrittenMd ?? '';
  const serverMode = note?.displayMode ?? 'text';
  const conflictCopy = note?.conflictCopyMd?.trim() ? note.conflictCopyMd : '';
  const [value, setValue] = useState(serverText);
  const [displayMode, setDisplayMode] = useState<Note['displayMode']>(serverMode);
  const [reading, setReading] = useState(true);
  const [status, setStatus] = useState<NoteSaveStatus>('idle');

  const mountedRef = useMountedRef();
  const dirtyRef = useRef(false);
  const inFlightRef = useRef<Promise<boolean> | null>(null);
  const valueRef = useRef(value);
  const displayModeRef = useRef<Note['displayMode']>(displayMode);
  const onSaveRef = useRef(onSave);
  const onResolveRef = useRef(onResolveConflict);
  valueRef.current = value;
  displayModeRef.current = displayMode;
  onSaveRef.current = onSave;
  onResolveRef.current = onResolveConflict;

  useEffect(() => {
    if (dirtyRef.current) return;
    setValue(serverText);
    valueRef.current = serverText;
    setDisplayMode(serverMode);
    displayModeRef.current = serverMode;
  }, [serverText, serverMode]);

  const persist = useCallback(async (showFeedback: boolean): Promise<boolean> => {
    if (inFlightRef.current) {
      const priorOk = await inFlightRef.current;
      if (!dirtyRef.current) return priorOk;
    }
    const run = (async () => {
      while (true) {
        const content = valueRef.current;
        const mode = displayModeRef.current;
        if (showFeedback && mountedRef.current) setStatus('saving');
        try {
          await onSaveRef.current(content, mode);
          if (valueRef.current === content && displayModeRef.current === mode) {
            dirtyRef.current = false;
            if (showFeedback && mountedRef.current) setStatus('saved');
            return true;
          }
        } catch {
          if (showFeedback && mountedRef.current) setStatus('error');
          return false;
        }
      }
    })();
    inFlightRef.current = run;
    try { return await run; }
    finally { if (inFlightRef.current === run) inFlightRef.current = null; }
  }, [mountedRef]);

  useEffect(() => {
    if (!autoSaveOnHideAndUnmount) return;
    const onVisibility = () => {
      if (document.visibilityState === 'hidden' && dirtyRef.current && !inFlightRef.current) void persist(false);
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      if (dirtyRef.current && !inFlightRef.current) void onSaveRef.current(valueRef.current, displayModeRef.current).catch(() => {});
    };
  }, [autoSaveOnHideAndUnmount, persist]);

  const resolveConflict = useCallback(async (append: boolean) => {
    if (!onResolveRef.current || inFlightRef.current) return;
    setStatus('saving');
    const merged = append && conflictCopy ? mergeConflictNoteDraft(valueRef.current, conflictCopy) : undefined;
    const run = (async () => {
      try {
        await onResolveRef.current!(merged, displayModeRef.current);
        if (merged !== undefined) {
          valueRef.current = merged;
          dirtyRef.current = false;
          if (mountedRef.current) setValue(merged);
        }
        if (mountedRef.current) setStatus('saved');
        return true;
      } catch {
        if (mountedRef.current) setStatus('error');
        return false;
      }
    })();
    inFlightRef.current = run;
    try { await run; }
    finally { if (inFlightRef.current === run) inFlightRef.current = null; }
  }, [conflictCopy, mountedRef]);

  const changeDraft = (next: string) => {
    dirtyRef.current = next !== serverText || displayModeRef.current !== serverMode;
    valueRef.current = next;
    if (status !== 'saving') setStatus('idle');
    setValue(next);
  };
  const changeDisplayMode = (next: Note['displayMode']) => {
    dirtyRef.current = valueRef.current !== serverText || next !== serverMode;
    displayModeRef.current = next;
    setDisplayMode(next);
  };
  const syncFromServer = useCallback((nextValue: string) => {
    dirtyRef.current = false;
    valueRef.current = nextValue;
    setValue(nextValue);
    setStatus('saved');
  }, []);

  return {
    serverText, value, valueRef, displayMode, reading, setReading, status, conflictCopy,
    mountedRef, dirtyRef, inFlightRef, persist, resolveConflict, changeDraft, changeDisplayMode, syncFromServer,
  };
}

export function NoteSaveButton({
  id, className, label, saved, disabled, hideShortcut = false, onClick,
}: {
  id?: string; className: string; label: string; saved?: boolean; disabled: boolean; hideShortcut?: boolean; onClick: () => void;
}) {
  const mac = isMacPlatform();
  return (
    <button id={id} type="button" className={className} data-saved={saved || undefined} disabled={disabled}
      aria-keyshortcuts={mac ? 'Meta+Enter' : 'Control+Enter'} onClick={onClick}>
      {label}{!hideShortcut && <kbd aria-hidden="true">{mac ? '⌘↵' : 'Ctrl+↵'}</kbd>}
    </button>
  );
}

export function NoteConflictBanner({
  conflictCopy, messages: t, compact = false, busy, onResolve,
}: {
  conflictCopy: string;
  messages: Pick<PopupMessages, 'noteConflictTitle' | 'noteConflictDescription' | 'noteConflictAppend' | 'noteConflictDismiss'>;
  compact?: boolean; busy: boolean; onResolve?: (append: boolean) => Promise<void>;
}) {
  if (!conflictCopy) return null;
  return (
    <div className={`note-conflict${compact ? ' is-compact' : ''}`}
      role="region" aria-label={t.noteConflictTitle} data-testid="note-conflict-banner">
      <div className="note-conflict-head">
        <strong>{t.noteConflictTitle}</strong>
        {onResolve && (
          <div className="note-conflict-actions">
            <button type="button" className="note-conflict-button" disabled={busy} onClick={() => void onResolve(true)}>{t.noteConflictAppend}</button>
            <button type="button" className="note-conflict-button" disabled={busy} onClick={() => void onResolve(false)}>{t.noteConflictDismiss}</button>
          </div>
        )}
      </div>
      <p className="note-conflict-desc">{t.noteConflictDescription}</p>
      <pre className="note-conflict-body">{conflictCopy}</pre>
    </div>
  );
}
