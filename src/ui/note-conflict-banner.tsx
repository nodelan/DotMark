import { useCallback, useEffect, useRef, useState } from 'react';
import type { Note } from '../core/db/types';
import { useMountedRef } from './library-hooks';
import type { PopupMessages } from './messages';
import './note-conflict-banner.css';

export type NoteSaveStatus = 'idle' | 'saving' | 'saved' | 'error';
export const NOTE_AUTO_SAVE_DELAY_MS = 400;
const MAX_NOTE_UNDO_STACK = 50;
const NOTE_UNDO_COALESCE_MS = 650;

export function useNoteUndoHistory(resetKey?: string) {
  const stackRef = useRef<string[]>([]);
  const lastPushAtRef = useRef(0);
  const [canUndo, setCanUndo] = useState(false);

  const reset = useCallback(() => {
    stackRef.current = [];
    lastPushAtRef.current = 0;
    setCanUndo(false);
  }, []);

  useEffect(() => {
    if (resetKey !== undefined) reset();
  }, [reset, resetKey]);

  const record = useCallback((previousValue: string, nextValue: string, options?: { force?: boolean; now?: number }) => {
    if (previousValue === nextValue) return;
    const now = options?.now ?? Date.now();
    const stack = stackRef.current;
    const isSmallIncrementalEdit = !options?.force
      && stack.length > 0
      && now - lastPushAtRef.current < NOTE_UNDO_COALESCE_MS
      && Math.abs(nextValue.length - previousValue.length) <= 2;
    if (!isSmallIncrementalEdit) {
      stack.push(previousValue);
      if (stack.length > MAX_NOTE_UNDO_STACK) stack.splice(0, stack.length - MAX_NOTE_UNDO_STACK);
    }
    lastPushAtRef.current = now;
    setCanUndo(stack.length > 0);
  }, []);

  const pop = useCallback((): string | undefined => {
    const stack = stackRef.current;
    if (stack.length === 0) return undefined;
    const previous = stack.pop();
    lastPushAtRef.current = 0;
    setCanUndo(stack.length > 0);
    return previous;
  }, []);

  return { canUndo, record, pop, reset };
}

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
  const [resolvingConflict, setResolvingConflict] = useState(false);

  const mountedRef = useMountedRef();
  const dirtyRef = useRef(false);
  const resolvingRef = useRef(false);
  const inFlightRef = useRef<Promise<boolean> | null>(null);
  const autoSaveTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const valueRef = useRef(value);
  const displayModeRef = useRef<Note['displayMode']>(displayMode);
  const onSaveRef = useRef(onSave);
  const onResolveRef = useRef(onResolveConflict);
  valueRef.current = value;
  displayModeRef.current = displayMode;
  onSaveRef.current = onSave;
  onResolveRef.current = onResolveConflict;

  const cancelAutoSave = useCallback(() => {
    if (autoSaveTimerRef.current !== undefined) {
      globalThis.clearTimeout(autoSaveTimerRef.current);
      autoSaveTimerRef.current = undefined;
    }
  }, []);

  useEffect(() => {
    if (dirtyRef.current) return;
    setValue(serverText);
    valueRef.current = serverText;
    setDisplayMode(serverMode);
    displayModeRef.current = serverMode;
  }, [serverText, serverMode]);

  const persist = useCallback(async (showFeedback: boolean): Promise<boolean> => {
    cancelAutoSave();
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
          if (mountedRef.current) setStatus('error');
          return false;
        }
      }
    })();
    inFlightRef.current = run;
    try { return await run; }
    finally { if (inFlightRef.current === run) inFlightRef.current = null; }
  }, [cancelAutoSave, mountedRef]);

  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === 'hidden' && dirtyRef.current && !inFlightRef.current) void persist(false);
    };
    if (autoSaveOnHideAndUnmount) document.addEventListener('visibilitychange', onVisibility);
    return () => {
      cancelAutoSave();
      if (autoSaveOnHideAndUnmount) document.removeEventListener('visibilitychange', onVisibility);
      if (dirtyRef.current && !inFlightRef.current) void Promise.resolve(onSaveRef.current(valueRef.current, displayModeRef.current)).catch(() => {});
    };
  }, [autoSaveOnHideAndUnmount, cancelAutoSave, persist]);

  const resolveConflict = useCallback(async (append: boolean) => {
    if (!onResolveRef.current || resolvingRef.current) return;
    resolvingRef.current = true;
    cancelAutoSave();
    if (mountedRef.current) {
      setResolvingConflict(true);
      setStatus('saving');
    }
    try {
      if (inFlightRef.current) await inFlightRef.current;
      if (!mountedRef.current) return;
      const draftAtStart = valueRef.current;
      const modeAtStart = displayModeRef.current;
      const wasDirty = dirtyRef.current;
      const merged = append && conflictCopy ? mergeConflictNoteDraft(draftAtStart, conflictCopy) : undefined;
      const payloadMd = merged !== undefined ? merged : (wasDirty ? draftAtStart : undefined);
      const run = (async () => {
        try {
          await onResolveRef.current!(payloadMd, modeAtStart);
          const expectedValue = payloadMd ?? draftAtStart;
          if (merged !== undefined && valueRef.current === draftAtStart) {
            valueRef.current = merged;
            if (mountedRef.current) setValue(merged);
          }
          if (valueRef.current === expectedValue && displayModeRef.current === modeAtStart) {
            dirtyRef.current = false;
            if (mountedRef.current) setStatus('saved');
          } else {
            dirtyRef.current = true;
            if (mountedRef.current) setStatus('idle');
          }
          return true;
        } catch {
          if (mountedRef.current) setStatus('error');
          return false;
        }
      })();
      inFlightRef.current = run;
      try { await run; }
      finally { if (inFlightRef.current === run) inFlightRef.current = null; }
    } finally {
      resolvingRef.current = false;
      if (mountedRef.current) setResolvingConflict(false);
    }
  }, [cancelAutoSave, conflictCopy, mountedRef]);

  const changeDraft = (next: string) => {
    const isDirty = next !== serverText || displayModeRef.current !== serverMode;
    dirtyRef.current = isDirty;
    valueRef.current = next;
    setValue(next);
    cancelAutoSave();
    if (!isDirty) {
      if (status !== 'saving') setStatus(note ? 'saved' : 'idle');
      return;
    }
    if (status !== 'saving') setStatus('idle');
    autoSaveTimerRef.current = globalThis.setTimeout(() => {
      autoSaveTimerRef.current = undefined;
      void persist(true);
    }, NOTE_AUTO_SAVE_DELAY_MS);
  };
  const changeDisplayMode = (next: Note['displayMode']) => {
    dirtyRef.current = valueRef.current !== serverText || next !== serverMode;
    displayModeRef.current = next;
    setDisplayMode(next);
  };
  const syncFromServer = useCallback((nextValue: string) => {
    cancelAutoSave();
    dirtyRef.current = false;
    valueRef.current = nextValue;
    setValue(nextValue);
    setStatus('saved');
  }, [cancelAutoSave]);

  return {
    serverText, value, valueRef, displayMode, reading, setReading, status, conflictCopy, resolvingConflict,
    mountedRef, dirtyRef, inFlightRef, cancelAutoSave, persist, resolveConflict, changeDraft, changeDisplayMode, syncFromServer,
  };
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
