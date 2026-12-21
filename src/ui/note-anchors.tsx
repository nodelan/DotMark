import type { NoteAnchor } from '../core/db/types';
import { PopupIcon } from './popup-parts';
import './note-anchors.css';

export function QuoteArrowIcon() {
  return (
    <svg
      className="note-quote-icon"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.1"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M7 7l10 10" />
      <path d="M17 9v8H9" />
    </svg>
  );
}

export interface NoteAnchorLabels {
  title: string;
  jump: string;
  remove: string;
}

interface NoteAnchorListProps {
  anchors: readonly NoteAnchor[];
  labels: NoteAnchorLabels;
  rich?: boolean;
  busy?: boolean;
  onJump: (anchor: NoteAnchor) => void;
  onRemove?: (blockId: string) => void;
}

export function NoteAnchorList({
  anchors,
  labels,
  rich = false,
  busy = false,
  onJump,
  onRemove,
}: NoteAnchorListProps) {
  if (anchors.length === 0) return null;

  return (
    <section className="note-anchors" data-testid="note-anchors-list" aria-label={labels.title}>
      <div className="note-anchors-header">
        <span className="note-anchors-title">
          <PopupIcon name="bookmark" />
          <span>{labels.title}</span>
        </span>
        <span>{anchors.length}</span>
      </div>
      <ul className="note-anchors-list">
        {anchors.map((anchor, index) => {
          const text = anchor.point || anchor.exactQuote || anchor.heading || `${index + 1}`;
          return (
            <li key={anchor.blockId || index} className="note-anchor-row" data-anchor-id={anchor.blockId}>
              <button
                type="button"
                className="note-anchor-jump"
                disabled={busy}
                aria-label={`${labels.jump}: ${text}`}
                title={anchor.exactQuote || text}
                onClick={() => onJump(anchor)}
              >
                {rich && anchor.imageUrl && (
                  <img
                    className="note-anchor-thumb"
                    src={anchor.imageUrl}
                    alt=""
                    referrerPolicy="no-referrer"
                    loading="lazy"
                  />
                )}
                <span className="note-anchor-copy">
                  {anchor.heading && <span className="note-anchor-heading">{anchor.heading}</span>}
                  <span className="note-anchor-quote">{text}</span>
                </span>
                <span className="note-anchor-arrow" aria-hidden="true">↗</span>
              </button>
              {onRemove && (
                <button
                  type="button"
                  className="note-anchor-remove"
                  disabled={busy}
                  aria-label={labels.remove}
                  title={labels.remove}
                  onClick={event => {
                  event.stopPropagation();
                  onRemove(anchor.blockId);
                }}
                >
                  <PopupIcon name="close" />
                </button>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
