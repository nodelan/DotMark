import { useState } from 'react';
import type { NoteAnchor } from '../core/db/types';
import { useMountedRef } from './library-hooks';
import type { PopupMessages } from './messages';
import { InlineSvg, PopupIcon } from './popup-parts';
import './note-anchors.css';

export const QuoteArrowIcon = () => (
  <InlineSvg className="note-quote-icon" strokeWidth={2.1}>
    <path d="M7 7l10 10" /><path d="M17 9v8H9" />
  </InlineSvg>
);

export interface NoteAnchorLabels { title: string; jump: string; remove: string; }
export type NoteAnchorFeedbackMessages = Pick<
  PopupMessages,
  'anchorQuoted' | 'anchorCaptureFailed' | 'anchorJumpDegraded' | 'anchorJumpFailed' | 'noteSaveFailed'
>;

export function useNoteAnchorActions({
  messages: t, canCapture = true, onCaptureAnchor, onJumpAnchor, onRemoveAnchor, onFallbackJump,
}: {
  messages: Partial<Pick<NoteAnchorFeedbackMessages, 'anchorQuoted' | 'anchorCaptureFailed'>>
    & Pick<NoteAnchorFeedbackMessages, 'anchorJumpDegraded' | 'anchorJumpFailed' | 'noteSaveFailed'>;
  canCapture?: boolean; onCaptureAnchor?: () => Promise<unknown>;
  onJumpAnchor?: (anchor: NoteAnchor) => Promise<{ degraded?: boolean } | void>;
  onRemoveAnchor?: (blockId: string) => Promise<unknown>; onFallbackJump?: (anchor: NoteAnchor) => void;
}) {
  const [quoting, setQuoting] = useState(false);
  const [anchorNotice, setAnchorNotice] = useState<{ text: string; error?: boolean }>();
  const mountedRef = useMountedRef();

  async function capture() {
    if (!onCaptureAnchor || !canCapture || quoting) return;
    setQuoting(true);
    setAnchorNotice(undefined);
    try {
      await onCaptureAnchor();
      if (mountedRef.current && t.anchorQuoted) setAnchorNotice({ text: t.anchorQuoted });
    } catch {
      if (mountedRef.current && t.anchorCaptureFailed) setAnchorNotice({ text: t.anchorCaptureFailed, error: true });
    } finally { if (mountedRef.current) setQuoting(false); }
  }

  async function remove(blockId: string) {
    if (!onRemoveAnchor) return;
    setAnchorNotice(undefined);
    try { await onRemoveAnchor(blockId); }
    catch { if (mountedRef.current) setAnchorNotice({ text: t.noteSaveFailed, error: true }); }
  }

  async function jump(anchor: NoteAnchor) {
    if (!onJumpAnchor) { onFallbackJump?.(anchor); return; }
    setAnchorNotice(undefined);
    try {
      const outcome = await onJumpAnchor(anchor);
      if (mountedRef.current && outcome?.degraded) setAnchorNotice({ text: t.anchorJumpDegraded });
    } catch { if (mountedRef.current) setAnchorNotice({ text: t.anchorJumpFailed, error: true }); }
  }

  return { quoting, anchorNotice, capture, jump, remove };
}

export function NoteAnchorList({
  anchors, labels, rich = false, busy = false, onJump, onRemove,
}: {
  anchors: readonly NoteAnchor[]; labels: NoteAnchorLabels; rich?: boolean; busy?: boolean;
  onJump: (anchor: NoteAnchor) => void; onRemove?: (blockId: string) => void;
}) {
  if (anchors.length === 0) return null;
  return (
    <section className="note-anchors" data-testid="note-anchors-list" aria-label={labels.title}>
      <div className="note-anchors-header">
        <span className="note-anchors-title"><PopupIcon name="bookmark" /><span>{labels.title}</span></span>
        <span>{anchors.length}</span>
      </div>
      <ul className="note-anchors-list">
        {anchors.map((anchor, index) => {
          const text = anchor.point || anchor.exactQuote || anchor.heading || `${index + 1}`;
          return (
            <li key={anchor.blockId || index} className="note-anchor-row" data-anchor-id={anchor.blockId}>
              <button type="button" className="note-anchor-jump" disabled={busy}
                aria-label={`${labels.jump}: ${text}`} title={anchor.exactQuote || text} onClick={() => onJump(anchor)}>
                {rich && anchor.imageUrl && <img className="note-anchor-thumb" src={anchor.imageUrl} alt="" referrerPolicy="no-referrer" loading="lazy" />}
                <span className="note-anchor-copy">
                  {anchor.heading && <span className="note-anchor-heading">{anchor.heading}</span>}
                  <span className="note-anchor-quote">{text}</span>
                </span>
                <span className="note-anchor-arrow" aria-hidden="true">↗</span>
              </button>
              {onRemove && (
                <button type="button" className="note-anchor-remove" disabled={busy} aria-label={labels.remove} title={labels.remove}
                  onClick={event => { event.stopPropagation(); onRemove(anchor.blockId); }}><PopupIcon name="close" /></button>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export function NoteAnchorSection({
  anchors, messages: t, rich = false, captureDisabled = false, onCaptureAnchor, onJumpAnchor, onRemoveAnchor,
}: {
  anchors: readonly NoteAnchor[];
  messages: Pick<
    PopupMessages,
    'quoteSelection' | 'quotingSelection' | 'noteAnchorsTitle' | 'jumpToAnchor' | 'removeAnchor'
    | 'anchorQuoted' | 'anchorCaptureFailed' | 'anchorJumpDegraded' | 'anchorJumpFailed' | 'noteSaveFailed'
  >;
  rich?: boolean; captureDisabled?: boolean; onCaptureAnchor?: () => Promise<unknown>;
  onJumpAnchor?: (anchor: NoteAnchor) => Promise<{ degraded?: boolean } | void>;
  onRemoveAnchor?: (blockId: string) => Promise<unknown>;
}) {
  const { quoting, anchorNotice, capture, jump, remove } = useNoteAnchorActions({
    messages: t, canCapture: !captureDisabled, onCaptureAnchor, onJumpAnchor, onRemoveAnchor,
  });
  return <>
    {onCaptureAnchor && (
      <div className="note-quote-bar">
        <button type="button" className="note-quote-button" data-testid="quote-anchor-btn"
          disabled={captureDisabled || quoting} onClick={() => void capture()}>
          <QuoteArrowIcon /><span>{quoting ? t.quotingSelection : t.quoteSelection}</span>
        </button>
      </div>
    )}
    {anchorNotice && (
      <p className="note-anchor-notice" role={anchorNotice.error ? 'alert' : 'status'} data-error={anchorNotice.error || undefined}>
        {anchorNotice.text}
      </p>
    )}
    {onJumpAnchor && (
      <NoteAnchorList anchors={anchors} labels={{ title: t.noteAnchorsTitle, jump: t.jumpToAnchor, remove: t.removeAnchor }}
        rich={rich} busy={quoting} onJump={anchor => void jump(anchor)} onRemove={onRemoveAnchor ? blockId => void remove(blockId) : undefined} />
    )}
  </>;
}
