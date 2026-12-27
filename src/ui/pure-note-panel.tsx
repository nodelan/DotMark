import { useRef, useState, type KeyboardEvent } from 'react';
import type { Note, NoteAnchor } from '../core/db/types';
import type { PopupMessages } from './messages';
import { NoteAnchorList, NoteAnchorResizer, NoteUndoButton, QuoteArrowIcon, useNoteAnchorActions, useNoteAnchorSplit } from './note-anchors';
import { NoteConflictBanner, useNoteDraftState, useNoteUndoHistory } from './note-conflict-banner';
import { AiNoteOverwriteDialog, NoteEditorBody, NoteModeSwitch } from './popup-panels';
import { InlineSvg, isSaveShortcut, PopupIcon } from './popup-parts';
import './pure-note-panel.css';

interface PureNotePanelProps {
  note?: Note; messages: PopupMessages; onBack: () => void;
  onSave: (handwrittenMd: string, displayMode: Note['displayMode']) => Promise<unknown>;
  onResolveConflict?: (handwrittenMd?: string, displayMode?: Note['displayMode']) => Promise<unknown>;
  onCaptureAnchor?: () => Promise<unknown>;
  onJumpAnchor?: (anchor: NoteAnchor) => Promise<{ degraded?: boolean } | void>;
  onRemoveAnchor?: (blockId: string) => Promise<unknown>;
  aiNoteEnabled?: boolean;
  onGenerateAiNote?: () => Promise<{ verifiedCount: number; droppedCount: number; generatedMd?: string; note?: Note } | undefined | void>;
}

export function PureNotePanel({
  note, messages: t, onBack, onSave, onResolveConflict, onCaptureAnchor, onJumpAnchor, onRemoveAnchor,
  aiNoteEnabled = false, onGenerateAiNote,
}: PureNotePanelProps) {
  const [returning, setReturning] = useState(false);
  const [generatingAi, setGeneratingAi] = useState(false);
  const [confirmOverwrite, setConfirmOverwrite] = useState(false);
  const [aiNotice, setAiNotice] = useState<{ text: string; error?: boolean }>();
  const panelRef = useRef<HTMLElement>(null);
  // PureNotePanel remounts per item via key={splitNoteItemId}, so omitting note?.id prevents
  // 400ms autosave or AI note generation on a newly created note from wiping Undo history.
  const undoHistory = useNoteUndoHistory();
  const anchorSplit = useNoteAnchorSplit(panelRef);
  const {
    serverText, value, valueRef, reading, setReading, status, conflictCopy, resolvingConflict,
    mountedRef, dirtyRef, inFlightRef, cancelAutoSave, persist, resolveConflict, changeDraft, syncFromServer,
  } = useNoteDraftState({ note, onSave, onResolveConflict, autoSaveOnHideAndUnmount: true });
  const { quoting, anchorNotice, capture, jump, remove } = useNoteAnchorActions({
    messages: t, canCapture: !returning, onCaptureAnchor, onJumpAnchor, onRemoveAnchor,
  });

  function handleDraftChange(next: string) {
    undoHistory.record(valueRef.current, next);
    changeDraft(next);
  }

  function handleUndo() {
    if (resolvingConflict || generatingAi) return;
    const previous = undoHistory.pop();
    if (previous === undefined) return;
    changeDraft(previous);
  }

  async function handleBack() {
    if (returning) return;
    setReturning(true);
    try {
      if ((dirtyRef.current || inFlightRef.current) && !await persist(true)) return;
      onBack();
    } finally { if (mountedRef.current) setReturning(false); }
  }

  async function runGenerateAiNote() {
    if (!onGenerateAiNote || !aiNoteEnabled || generatingAi || returning || resolvingConflict) return;
    cancelAutoSave();
    setConfirmOverwrite(false);
    setGeneratingAi(true);
    setAiNotice(undefined);
    const beforeAiValue = valueRef.current;
    try {
      if (inFlightRef.current) await inFlightRef.current;
      if (!mountedRef.current) return;
      const result = await onGenerateAiNote();
      if (!mountedRef.current) return;
      const nextMd = result?.note?.handwrittenMd ?? result?.generatedMd;
      if (nextMd !== undefined) {
        if (nextMd !== beforeAiValue) undoHistory.record(beforeAiValue, nextMd, { force: true });
        syncFromServer(nextMd);
      }
      if (result && typeof result.verifiedCount === 'number') {
        setAiNotice({ text: t.aiGeneratedSummary(result.verifiedCount, result.droppedCount ?? 0) });
      }
    } catch {
      if (mountedRef.current) setAiNotice({ text: t.aiGenerateFailed, error: true });
    } finally {
      if (mountedRef.current) setGeneratingAi(false);
    }
  }

  function handleClickGenerateAi() {
    if (!onGenerateAiNote || !aiNoteEnabled || generatingAi || returning) return;
    if (valueRef.current.trim().length > 0) {
      setConfirmOverwrite(true);
      return;
    }
    void runGenerateAiNote();
  }

  const anchors = note?.anchors ?? [];
  const isSaved = status === 'saved' || (status !== 'saving' && status !== 'error' && value === serverText && Boolean(note));
  const statusText = status === 'saving' ? t.noteSaving : status === 'error' ? t.noteSaveFailed : isSaved ? t.noteSaved : '';

  function handleShortcut(event: KeyboardEvent<HTMLElement>) {
    if (!isSaveShortcut(event)) return;
    event.preventDefault();
    if (!event.repeat && (dirtyRef.current || !isSaved)) void persist(true);
  }

  return (
    <div className="pure-note-shell">
      <section ref={panelRef} className="pure-note-panel liquid-glass-panel" aria-label={t.pureNoteSection} onKeyDown={handleShortcut}>
        <header className="pure-note-header">
          <button type="button" className="pure-note-back" aria-label={t.backToBoardLabel} title={t.backToBoardLabel}
            disabled={returning} onClick={() => void handleBack()}>
            <InlineSvg className="pure-note-back-icon" fill="currentColor">
              <path d="M20 11H7.83l5.59-5.59L12 4l-8 8 8 8 1.41-1.41L7.83 13H20v-2Z" />
            </InlineSvg>
            <span>{t.backToBoard}</span>
          </button>
          <div className="note-header-tools">
            <NoteUndoButton
              label={t.noteUndo}
              canUndo={undoHistory.canUndo}
              disabled={resolvingConflict || generatingAi}
              onUndo={handleUndo}
            />
            <NoteModeSwitch reading={reading} onChange={setReading} label={t.noteModeSwitch} readLabel={t.noteModeRead} editLabel={t.noteModeEdit} />
          </div>
        </header>

        <NoteConflictBanner conflictCopy={conflictCopy} messages={t} compact busy={status === 'saving' || resolvingConflict || generatingAi}
          onResolve={onResolveConflict ? resolveConflict : undefined} />
        {(onCaptureAnchor || onGenerateAiNote) && (
          <div className="note-quote-bar">
            {onCaptureAnchor && (
              <button type="button" className="note-quote-button" data-testid="quote-anchor-btn"
                disabled={returning || quoting} onClick={() => void capture()}>
                <QuoteArrowIcon /><span>{quoting ? t.quotingSelection : t.quoteSelection}</span>
              </button>
            )}
            {onGenerateAiNote && (
              <button type="button" className="note-quote-button pure-note-ai-button" data-testid="pure-note-ai-gen-btn"
                disabled={!aiNoteEnabled || generatingAi || returning}
                title={aiNoteEnabled ? undefined : t.aiGenerateUnavailable}
                onClick={handleClickGenerateAi}>
                <PopupIcon name="auto_awesome" />
                <span>{generatingAi ? t.aiGeneratingNote : t.aiGenerateNote}</span>
              </button>
            )}
          </div>
        )}
        {anchorNotice && (
          <p className="note-anchor-notice" role={anchorNotice.error ? 'alert' : 'status'} data-error={anchorNotice.error || undefined}>
            {anchorNotice.text}
          </p>
        )}
        {aiNotice && (
          <p className="note-anchor-notice note-ai-notice" data-testid="note-ai-notice"
            role={aiNotice.error ? 'alert' : 'status'} data-error={aiNotice.error || undefined}>
            {aiNotice.text}
          </p>
        )}
        {anchors.length > 0 && (
          <>
            <NoteAnchorList anchors={anchors} labels={{ title: t.noteAnchorsTitle, jump: t.jumpToAnchor, remove: t.removeAnchor }}
              busy={quoting} listHeight={anchorSplit.height} onJump={anchor => void jump(anchor)}
              onRemove={onRemoveAnchor ? blockId => void remove(blockId) : undefined} />
            <NoteAnchorResizer
              label={t.noteAnchorResize}
              height={anchorSplit.height}
              minHeight={anchorSplit.minHeight}
              maxHeight={anchorSplit.maxHeight}
              dragging={anchorSplit.dragging}
              onPointerDown={anchorSplit.startResize}
              onKeyDown={anchorSplit.handleKeyDown}
              onDoubleClick={anchorSplit.reset}
            />
          </>
        )}

        <div className="pure-note-surface liquid-glass-card">
          <NoteEditorBody reading={reading} value={value} previewLabel={t.previewNote} className="pure-note-input"
            ariaLabel={t.pureNoteSection} placeholder={t.notePlaceholder} disabled={resolvingConflict || generatingAi}
            onChange={handleDraftChange} onEnterEdit={() => setReading(false)} />
        </div>

        <footer className="pure-note-footer">
          <span className="pure-note-status" data-testid="note-save-status" role="status" data-error={status === 'error' || undefined}>
            {statusText}
          </span>
        </footer>
        {confirmOverwrite && (
          <AiNoteOverwriteDialog
            title={t.aiOverwriteTitle}
            description={t.aiOverwriteDescription}
            confirmLabel={t.aiOverwriteConfirm}
            cancelLabel={t.cancel}
            closeLabel={t.close}
            busy={generatingAi}
            onCancel={() => setConfirmOverwrite(false)}
            onConfirm={() => void runGenerateAiNote()}
          />
        )}
      </section>
    </div>
  );
}
