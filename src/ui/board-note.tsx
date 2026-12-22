import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from 'react';
import { mergeGeneratedNoteMarkdown } from '../core/db/library';
import type { Item, Note, NoteAnchor } from '../core/db/types';
import type { BoardMessages } from './board-messages';
import { useNoteAnchorActions } from './note-anchors';
import { NoteConflictBanner, NoteSaveButton, useNoteDraftState } from './note-conflict-banner';
import { NoteEditorBody } from './popup-panels';
import { Cover, isSaveShortcut, PopupIcon } from './popup-parts';

interface BoardNoteDrawerProps {
  item: Item; note?: Note; messages: BoardMessages; onClose: () => void; onOpen: (url: string) => void;
  onSave: (handwrittenMd: string, displayMode: Note['displayMode']) => Promise<unknown>;
  onResolveConflict?: (handwrittenMd?: string, displayMode?: Note['displayMode']) => Promise<unknown>;
  onJumpAnchor?: (anchor: NoteAnchor) => Promise<{ degraded?: boolean } | void>;
  onRemoveAnchor?: (blockId: string) => Promise<unknown>;
  aiNoteEnabled?: boolean;
  onGenerateAiNote?: (baseHandwrittenMd?: string) => Promise<{ verifiedCount: number; droppedCount: number; generatedMd?: string; note?: Note } | undefined | void>;
  onChangeDisplayMode?: (mode: Note['displayMode']) => Promise<unknown>;
}

export function BoardNoteDrawer({
  item, note, messages: t, onClose, onOpen, onSave, onResolveConflict, onJumpAnchor, onRemoveAnchor,
  aiNoteEnabled = false, onGenerateAiNote, onChangeDisplayMode,
}: BoardNoteDrawerProps) {
  const {
    serverText, value, valueRef, displayMode, reading, setReading, status, conflictCopy,
    mountedRef, dirtyRef, persist, resolveConflict, changeDraft, changeDisplayMode, syncFromServer,
  } = useNoteDraftState({ note, onSave, onResolveConflict });
  const [split, setSplit] = useState(56);
  const [generatingAi, setGeneratingAi] = useState(false);
  const [aiNotice, setAiNotice] = useState<{ text: string; error?: boolean }>();
  const closeButton = useRef<HTMLButtonElement>(null);
  const splitBody = useRef<HTMLDivElement>(null);
  const hasSourceNotes = Boolean(note?.anchors.length);
  const { anchorNotice, jump, remove } = useNoteAnchorActions({
    messages: t, onJumpAnchor, onRemoveAnchor, onFallbackJump: anchor => onOpen(anchor.textFragmentUrl || item.url),
  });

  useEffect(() => { closeButton.current?.focus(); }, []);

  async function handleGenerateAiNote() {
    if (!onGenerateAiNote || !aiNoteEnabled || generatingAi) return;
    const draftBefore = valueRef.current;
    setGeneratingAi(true);
    setAiNotice(undefined);
    try {
      const result = await onGenerateAiNote(draftBefore);
      if (!mountedRef.current) return;
      if (result?.note?.handwrittenMd !== undefined) {
        if (valueRef.current === draftBefore) syncFromServer(result.note.handwrittenMd);
        else if (result.generatedMd) changeDraft(mergeGeneratedNoteMarkdown(valueRef.current, result.generatedMd));
      } else if (result?.generatedMd) {
        changeDraft(mergeGeneratedNoteMarkdown(valueRef.current, result.generatedMd));
      }
      if (result && typeof result.verifiedCount === 'number') {
        setAiNotice({ text: t.aiGeneratedNote(result.verifiedCount) });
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

  function keys(event: KeyboardEvent<HTMLElement>) {
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onClose(); }
    else if (isSaveShortcut(event)) { event.preventDefault(); if (!event.repeat) void persist(true); }
  }

  function resize(event: PointerEvent<HTMLDivElement>) {
    if (!splitBody.current || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
    const bounds = splitBody.current.getBoundingClientRect();
    if (bounds.width <= 0) return;
    setSplit(Math.min(75, Math.max(30, (event.clientX - bounds.left) / bounds.width * 100)));
  }

  function resizeKeys(event: KeyboardEvent<HTMLDivElement>) {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    setSplit(current => event.key === 'Home' ? 30 : event.key === 'End' ? 75
      : Math.min(75, Math.max(30, current + (event.key === 'ArrowRight' ? 2 : -2))));
  }

  return (
    <div className="board-note-layer">
      <section className="board-note-dialog" role="dialog" aria-modal="true" aria-labelledby="board-note-title" onKeyDown={keys}>
        <div ref={splitBody} className="board-note-split">
          <div className="board-note-page" style={{ '--board-note-split': `${split}%` } as CSSProperties}>
            <div className="board-note-page-scroll">
              <div className="board-note-cover">
                <Cover url={item.url} coverUrl={item.coverUrl} coverEdited={item.coverEdited} faviconUrl={item.faviconUrl} variant="card" />
              </div>
              <div className="board-note-page-heading">
                <span>{item.siteName || item.url}</span>
                <h2 id="board-note-title">{item.title}</h2>
                <p>{item.summary}</p>
              </div>
              {hasSourceNotes && (
                <section className="board-source-notes" aria-label={t.sourceHighlights}>
                  <h3><PopupIcon name="auto_awesome" />{t.sourceHighlights}</h3>
                  {anchorNotice && (
                    <p className="note-anchor-notice" role={anchorNotice.error ? 'alert' : 'status'} data-error={anchorNotice.error || undefined}>
                      {anchorNotice.text}
                    </p>
                  )}
                  {note?.anchors.map((anchor, index) => (
                    <div className="note-anchor-row" key={anchor.blockId || index}>
                      <button type="button" className="board-anchor" aria-label={`${t.jumpToAnchor}: ${anchor.point || anchor.exactQuote}`}
                        onClick={() => void jump(anchor)}>
                        {displayMode === 'rich' && anchor.imageUrl && <img src={anchor.imageUrl} alt="" referrerPolicy="no-referrer" loading="lazy" />}
                        <span className="board-anchor-copy">
                          <strong>{anchor.heading || anchor.point || `${index + 1}`}</strong>
                          <span className="board-anchor-quote">{anchor.exactQuote || anchor.point}</span>
                        </span>
                        <span className="note-anchor-arrow" aria-hidden="true">↗</span>
                      </button>
                      {onRemoveAnchor && (
                        <button type="button" className="note-anchor-remove" aria-label={t.removeAnchor} title={t.removeAnchor}
                          onClick={event => { event.stopPropagation(); void remove(anchor.blockId); }}>
                          <PopupIcon name="close" />
                        </button>
                      )}
                    </div>
                  ))}
                </section>
              )}
            </div>
          </div>

          <div
            className="board-note-resizer" role="separator" aria-orientation="vertical" aria-label={t.resizeNoteSplit}
            aria-valuemin={30} aria-valuemax={75} aria-valuenow={Math.round(split)} tabIndex={0} onKeyDown={resizeKeys}
            onPointerDown={event => { event.preventDefault(); event.currentTarget.focus(); event.currentTarget.setPointerCapture(event.pointerId); }}
            onPointerMove={resize}
            onPointerUp={event => { if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId); }}
          >
            <span />
          </div>

          <div className="board-note-editor">
            <header className="board-note-toolbar">
              <div className="board-note-toolbar-start">
                <button type="button" className="board-icon-button" aria-label={t.openOriginal} title={t.openOriginal} onClick={() => onOpen(item.url)}>
                  <PopupIcon name="open_in_full" />
                </button>
                <div className="board-segmented" role="group" aria-label={t.note}>
                  <button type="button" aria-pressed={!reading} onClick={() => setReading(false)}>{t.edit}</button>
                  <button type="button" aria-pressed={reading} onClick={() => setReading(true)}>{t.preview}</button>
                </div>
                {onGenerateAiNote && (
                  <button type="button" className="board-secondary-button" data-testid="board-note-ai-gen-btn"
                    disabled={!aiNoteEnabled || generatingAi} title={aiNoteEnabled ? undefined : t.aiUnavailable}
                    onClick={() => void handleGenerateAiNote()}>
                    <PopupIcon name="auto_awesome" />
                    <span>{generatingAi ? t.aiGeneratingNote : t.aiGenerateNote}</span>
                  </button>
                )}
              </div>
              <button ref={closeButton} type="button" className="board-icon-button" aria-label={t.close} title={t.close} onClick={onClose}>
                <PopupIcon name="close" />
              </button>
            </header>
            {aiNotice && (
              <p className="note-anchor-notice" data-testid="board-note-ai-notice"
                role={aiNotice.error ? 'alert' : 'status'} data-error={aiNotice.error || undefined}>
                {aiNotice.text}
              </p>
            )}
            {hasSourceNotes && (
              <div className="board-note-format">
                <div className="board-segmented" role="group" aria-label={t.sourceHighlights} data-testid="note-display-mode-toggle">
                  {([['text', 'description', t.textMode], ['rich', 'view_in_ar', t.richMode]] as const).map(([mode, icon, label]) => (
                    <button key={mode} type="button" data-display-mode={mode} aria-pressed={displayMode === mode}
                      onClick={() => handleDisplayModeChange(mode)}>
                      <PopupIcon name={icon} />{label}
                    </button>
                  ))}
                </div>
              </div>
            )}
            <NoteConflictBanner conflictCopy={conflictCopy} messages={t} busy={status === 'saving'}
              onResolve={onResolveConflict ? resolveConflict : undefined} />
            <div className="board-note-input-wrap liquid-glass-card">
              <NoteEditorBody reading={reading} value={value} previewLabel={t.preview} className="board-note-input"
                ariaLabel={t.note} placeholder={t.notePlaceholder} onChange={changeDraft} />
            </div>
            <footer className="board-note-footer">
              <span role="status" data-error={status === 'error' || undefined}>
                {status === 'saved' ? t.saved : status === 'error' ? t.noteSaveFailed : ''}
              </span>
              <NoteSaveButton className="board-primary-button" label={status === 'saving' ? t.saving : t.saveNote}
                disabled={status === 'saving'} onClick={() => void persist(true)} />
            </footer>
          </div>
        </div>
      </section>
    </div>
  );
}
