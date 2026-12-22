import { useState, type KeyboardEvent } from 'react';
import type { Note, NoteAnchor } from '../core/db/types';
import type { PopupMessages } from './messages';
import { NoteAnchorList, QuoteArrowIcon, useNoteAnchorActions } from './note-anchors';
import { NoteConflictBanner, NoteSaveButton, useNoteDraftState } from './note-conflict-banner';
import { NoteAiSummaryCard, NoteDisplayModeToggle, NoteEditorBody, NoteModeSwitch } from './popup-panels';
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
  onGenerateAiNote?: () => Promise<{ verifiedCount: number; droppedCount: number } | undefined | void>;
  onChangeDisplayMode?: (mode: Note['displayMode']) => Promise<unknown>;
}

export function PureNotePanel({
  note, messages: t, onBack, onSave, onResolveConflict, onCaptureAnchor, onJumpAnchor, onRemoveAnchor,
  aiNoteEnabled = false, onGenerateAiNote, onChangeDisplayMode,
}: PureNotePanelProps) {
  const [returning, setReturning] = useState(false);
  const [generatingAi, setGeneratingAi] = useState(false);
  const [aiNotice, setAiNotice] = useState<{ text: string; error?: boolean }>();
  const [aiSummaryCollapsed, setAiSummaryCollapsed] = useState(false);
  const {
    serverText, value, displayMode, reading, setReading, status, conflictCopy,
    mountedRef, dirtyRef, inFlightRef, persist, resolveConflict, changeDraft, changeDisplayMode,
  } = useNoteDraftState({ note, onSave, onResolveConflict, autoSaveOnHideAndUnmount: true });
  const { quoting, anchorNotice, capture, jump, remove } = useNoteAnchorActions({
    messages: t, canCapture: !returning, onCaptureAnchor, onJumpAnchor, onRemoveAnchor,
  });

  async function handleBack() {
    if (returning) return;
    setReturning(true);
    try {
      if ((dirtyRef.current || inFlightRef.current) && !await persist(true)) return;
      onBack();
    } finally { if (mountedRef.current) setReturning(false); }
  }

  async function handleGenerateAiNote() {
    if (!onGenerateAiNote || !aiNoteEnabled || generatingAi || returning) return;
    setGeneratingAi(true);
    setAiNotice(undefined);
    try {
      const result = await onGenerateAiNote();
      if (!mountedRef.current) return;
      setAiSummaryCollapsed(false);
      if (result && typeof result.verifiedCount === 'number') {
        setAiNotice({ text: t.aiGeneratedSummary(result.verifiedCount, result.droppedCount ?? 0) });
      }
    } catch {
      if (mountedRef.current) setAiNotice({ text: t.aiGenerateFailed, error: true });
    } finally {
      if (mountedRef.current) setGeneratingAi(false);
    }
  }

  function handleDisplayModeChange(next: Note['displayMode']) {
    if (next === displayMode) return;
    changeDisplayMode(next);
    if (onChangeDisplayMode) {
      dirtyRef.current = value !== serverText;
      void onChangeDisplayMode(next).catch(() => {
        if (mountedRef.current) setAiNotice({ text: t.noteSaveFailed, error: true });
      });
    }
  }

  const anchors = note?.anchors ?? [];
  const aiSummaryMd = note?.aiSummaryMd ?? '';
  const hasAiSummary = Boolean(aiSummaryMd.trim());
  const showModeToggle = Boolean(hasAiSummary || (anchors.length > 0 && onChangeDisplayMode));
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
        {(onCaptureAnchor || onGenerateAiNote || (!hasAiSummary && showModeToggle)) && (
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
                onClick={() => void handleGenerateAiNote()}>
                <PopupIcon name="auto_awesome" />
                <span>{generatingAi ? t.aiGeneratingNote : t.aiGenerateNote}</span>
              </button>
            )}
            {!hasAiSummary && showModeToggle && (
              <div className="pure-note-mode-toggle">
                <NoteDisplayModeToggle displayMode={displayMode} label={t.aiSummaryHeading}
                  textLabel={t.textMode} richLabel={t.richMode} disabled={returning} onChange={handleDisplayModeChange} />
              </div>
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
        <NoteAiSummaryCard summaryMd={aiSummaryMd} heading={t.aiSummaryHeading} displayMode={displayMode}
          textLabel={t.textMode} richLabel={t.richMode} collapsed={aiSummaryCollapsed} disabled={returning}
          showModeToggle={showModeToggle} onToggleCollapsed={() => setAiSummaryCollapsed(current => !current)}
          onChangeDisplayMode={handleDisplayModeChange} />
        {anchors.length > 0 && (
          <NoteAnchorList anchors={anchors} labels={{ title: t.noteAnchorsTitle, jump: t.jumpToAnchor, remove: t.removeAnchor }}
            rich={displayMode === 'rich'} busy={quoting} onJump={anchor => void jump(anchor)}
            onRemove={onRemoveAnchor ? blockId => void remove(blockId) : undefined} />
        )}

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
