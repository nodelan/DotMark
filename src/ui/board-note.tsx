import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from 'react';
import type { Item, Note, NoteAnchor } from '../core/db/types';
import type { BoardMessages } from './board-messages';
import { mergeConflictNoteDraft, NoteConflictBanner } from './note-conflict-banner';
import { MarkdownPreview } from './popup-panels';
import { Cover, PopupIcon } from './popup-parts';

interface BoardNoteDrawerProps {
  item: Item;
  note?: Note;
  messages: BoardMessages;
  onClose: () => void;
  onOpen: (url: string) => void;
  onSave: (handwrittenMd: string, displayMode: Note['displayMode']) => Promise<unknown>;
  onResolveConflict?: (handwrittenMd?: string, displayMode?: Note['displayMode']) => Promise<unknown>;
  onJumpAnchor?: (anchor: NoteAnchor) => Promise<{ degraded?: boolean } | void>;
  onRemoveAnchor?: (blockId: string) => Promise<unknown>;
}

export function BoardNoteDrawer({
  item, note, messages: t, onClose, onOpen, onSave, onResolveConflict, onJumpAnchor, onRemoveAnchor,
}: BoardNoteDrawerProps) {
  const [value, setValue] = useState(note?.handwrittenMd ?? '');
  const [displayMode, setDisplayMode] = useState<Note['displayMode']>(note?.displayMode ?? 'text');
  const [reading, setReading] = useState(true);
  const [status, setStatus] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const [anchorNotice, setAnchorNotice] = useState<{ text: string; error?: boolean }>();
  const [split, setSplit] = useState(56);
  const closeButton = useRef<HTMLButtonElement>(null);
  const splitBody = useRef<HTMLDivElement>(null);
  const saving = useRef(false);
  const mountedRef = useRef(true);
  const mac = /Mac/i.test(navigator.platform);
  const hasSourceNotes = Boolean(note?.aiSummaryMd || note?.anchors.length);
  const conflictCopy = note?.conflictCopyMd?.trim() ? note.conflictCopyMd : '';

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  async function removeAnchor(blockId: string) {
    if (!onRemoveAnchor) return;
    setAnchorNotice(undefined);
    try {
      await onRemoveAnchor(blockId);
    } catch {
      if (mountedRef.current) setAnchorNotice({ text: t.noteSaveFailed, error: true });
    }
  }

  async function jumpAnchor(anchor: NoteAnchor) {
    if (!onJumpAnchor) {
      onOpen(anchor.textFragmentUrl || item.url);
      return;
    }
    setAnchorNotice(undefined);
    try {
      const outcome = await onJumpAnchor(anchor);
      if (mountedRef.current && outcome?.degraded) {
        setAnchorNotice({ text: t.anchorJumpDegraded });
      }
    } catch {
      if (mountedRef.current) setAnchorNotice({ text: t.anchorJumpFailed, error: true });
    }
  }

  async function resolveConflict(append: boolean) {
    if (!onResolveConflict || saving.current) return;
    saving.current = true;
    setStatus('saving');
    try {
      if (append && conflictCopy) {
        const merged = mergeConflictNoteDraft(value, conflictCopy);
        setValue(merged);
        await onResolveConflict(merged, displayMode);
      } else {
        await onResolveConflict(undefined, displayMode);
      }
      setStatus('saved');
    } catch {
      setStatus('error');
    } finally {
      saving.current = false;
    }
  }

  useEffect(() => {
    closeButton.current?.focus();
  }, []);

  async function save() {
    if (saving.current) return;
    saving.current = true;
    setStatus('saving');
    try {
      await onSave(value, displayMode);
      setStatus('saved');
    } catch {
      setStatus('error');
    } finally {
      saving.current = false;
    }
  }

  function keys(event: KeyboardEvent<HTMLElement>) {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onClose();
    }
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      if (!event.repeat) void save();
    }
  }

  function resize(event: PointerEvent<HTMLDivElement>) {
    if (!splitBody.current || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
    const bounds = splitBody.current.getBoundingClientRect();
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
                <Cover key={`${item.coverUrl}|${item.coverEdited}`} url={item.url} coverUrl={item.coverUrl}
                  coverEdited={item.coverEdited} faviconUrl={item.faviconUrl} variant="card" />
              </div>
              <div className="board-note-page-heading">
                <span>{item.siteName || item.url}</span>
                <h2 id="board-note-title">{item.title}</h2>
                <p>{item.summary}</p>
              </div>
              {hasSourceNotes && <section className="board-source-notes" aria-label={t.sourceHighlights}>
                <h3><PopupIcon name="auto_awesome" />{t.sourceHighlights}</h3>
                {anchorNotice && <p className="note-anchor-notice" role={anchorNotice.error ? 'alert' : 'status'}
                  data-error={anchorNotice.error || undefined}>{anchorNotice.text}</p>}
                {note?.aiSummaryMd && <p className="board-ai-summary">{note.aiSummaryMd}</p>}
                {note?.anchors.map((anchor, index) => <div className="note-anchor-row" key={anchor.blockId || index}>
                  <button type="button" className="board-anchor" aria-label={`${t.jumpToAnchor}: ${anchor.point || anchor.exactQuote}`}
                    onClick={() => void jumpAnchor(anchor)}>
                    {displayMode === 'rich' && anchor.imageUrl && <img src={anchor.imageUrl} alt="" referrerPolicy="no-referrer" loading="lazy" />}
                    <span className="board-anchor-copy">
                      <strong>{anchor.heading || anchor.point || `${index + 1}`}</strong>
                      <span className="board-anchor-quote">{anchor.exactQuote || anchor.point}</span>
                    </span>
                    <span className="note-anchor-arrow" aria-hidden="true">↗</span>
                  </button>
                  {onRemoveAnchor && <button type="button" className="note-anchor-remove" aria-label={t.removeAnchor} title={t.removeAnchor}
                    onClick={event => { event.stopPropagation(); void removeAnchor(anchor.blockId); }}>
                    <PopupIcon name="close" />
                  </button>}
                </div>)}
              </section>}
            </div>
          </div>

          <div className="board-note-resizer" role="separator" aria-orientation="vertical" aria-label={t.resizeNoteSplit}
            aria-valuemin={30} aria-valuemax={75} aria-valuenow={Math.round(split)} tabIndex={0}
            onKeyDown={resizeKeys} onPointerDown={event => {
              event.preventDefault();
              event.currentTarget.focus();
              event.currentTarget.setPointerCapture(event.pointerId);
            }} onPointerMove={resize} onPointerUp={event => event.currentTarget.releasePointerCapture(event.pointerId)}>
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
              </div>
              <button ref={closeButton} type="button" className="board-icon-button" aria-label={t.close} title={t.close} onClick={onClose}>
                <PopupIcon name="close" />
              </button>
            </header>
            {hasSourceNotes && <div className="board-note-format">
              <div className="board-segmented" role="group" aria-label={t.aiSummary}>
                <button type="button" aria-pressed={displayMode === 'text'} onClick={() => setDisplayMode('text')}><PopupIcon name="description" />{t.textMode}</button>
                <button type="button" aria-pressed={displayMode === 'rich'} onClick={() => setDisplayMode('rich')}><PopupIcon name="view_in_ar" />{t.richMode}</button>
              </div>
            </div>}
            <NoteConflictBanner conflictCopy={conflictCopy} messages={t} busy={status === 'saving'}
              onResolve={onResolveConflict ? resolveConflict : undefined} />
            <div className="board-note-input-wrap liquid-glass-card">
              {reading
                ? <MarkdownPreview value={value} label={t.preview} />
                : <textarea className="board-note-input" value={value} placeholder={t.notePlaceholder} aria-label={t.note}
                    onChange={event => { setValue(event.currentTarget.value); if (status !== 'saving') setStatus('idle'); }} />}
            </div>
            <footer className="board-note-footer">
              <span role="status" data-error={status === 'error' || undefined}>
                {status === 'saved' ? t.saved : status === 'error' ? t.noteSaveFailed : ''}
              </span>
              <button type="button" className="board-primary-button" disabled={status === 'saving'} onClick={() => void save()}
                aria-keyshortcuts={mac ? 'Meta+Enter' : 'Control+Enter'}>
                {status === 'saving' ? t.saving : t.saveNote}<kbd>{mac ? '⌘↵' : 'Ctrl+↵'}</kbd>
              </button>
            </footer>
          </div>
        </div>
      </section>
    </div>
  );
}
