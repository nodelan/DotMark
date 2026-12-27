import { useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type RefObject } from 'react';
import { deleteLocalHandle, getLocalHandle, setLocalHandle } from '../core/db/library';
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

export const NoteUndoIcon = () => (
  <InlineSvg className="note-undo-icon" strokeWidth={2}>
    <path d="M9 14L4 9l5-5" />
    <path d="M20 20v-7a4 4 0 0 0-4-4H4" />
  </InlineSvg>
);

export function NoteUndoButton({
  label,
  canUndo,
  disabled = false,
  onUndo,
}: {
  label: string;
  canUndo: boolean;
  disabled?: boolean;
  onUndo: () => void;
}) {
  return (
    <button
      type="button"
      className="note-undo-button"
      data-testid="note-undo-btn"
      aria-label={label}
      title={label}
      disabled={disabled || !canUndo}
      onClick={onUndo}
    >
      <NoteUndoIcon />
      <span>{label}</span>
    </button>
  );
}

const DEFAULT_ANCHOR_LIST_HEIGHT = 156;
const MIN_ANCHOR_LIST_HEIGHT = 64;
const MAX_ANCHOR_LIST_HEIGHT = 420;
const MIN_EDITOR_RESERVE_PX = 210;
export const NOTE_ANCHOR_SPLIT_HANDLE_ID = 'note-anchor-split-height';

let cachedAnchorSplitHeight: number | undefined;

function parseStoredSplitHeight(raw: unknown): number | undefined {
  const num = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : Number.NaN;
  if (!Number.isFinite(num)) return undefined;
  return Math.max(MIN_ANCHOR_LIST_HEIGHT, Math.min(MAX_ANCHOR_LIST_HEIGHT, Math.round(num)));
}

export function useNoteAnchorSplit(panelRef: RefObject<HTMLElement | null>) {
  const mountedRef = useMountedRef();
  const [height, setHeight] = useState<number | undefined>(() => cachedAnchorSplitHeight);
  const [maxHeight, setMaxHeight] = useState(MAX_ANCHOR_LIST_HEIGHT);
  const [dragging, setDragging] = useState(false);
  const cleanupRef = useRef<(() => void) | null>(null);
  const userTouchedRef = useRef(false);

  const persistHeight = useCallback((next: number | undefined) => {
    userTouchedRef.current = true;
    cachedAnchorSplitHeight = next;
    setHeight(next);
    if (next === undefined) {
      void deleteLocalHandle(NOTE_ANCHOR_SPLIT_HANDLE_ID).catch(() => {});
    } else {
      void setLocalHandle(NOTE_ANCHOR_SPLIT_HANDLE_ID, String(next)).catch(() => {});
    }
  }, []);

  useEffect(() => {
    let alive = true;
    void getLocalHandle<string>(NOTE_ANCHOR_SPLIT_HANDLE_ID).then(raw => {
      if (!alive || userTouchedRef.current) return;
      const parsed = parseStoredSplitHeight(raw);
      cachedAnchorSplitHeight = parsed;
      setHeight(parsed);
    }).catch(() => {});
    return () => { alive = false; };
  }, []);

  useEffect(() => () => {
    cleanupRef.current?.();
    cleanupRef.current = null;
  }, []);

  const resolveMaxHeight = useCallback(() => {
    const panelHeight = panelRef.current?.getBoundingClientRect?.().height ?? 0;
    if (panelHeight > 0) {
      return Math.max(MIN_ANCHOR_LIST_HEIGHT, Math.min(MAX_ANCHOR_LIST_HEIGHT, Math.round(panelHeight - MIN_EDITOR_RESERVE_PX)));
    }
    return MAX_ANCHOR_LIST_HEIGHT;
  }, [panelRef]);

  useEffect(() => {
    const syncMaxHeight = () => {
      const next = resolveMaxHeight();
      setMaxHeight(prev => (prev === next ? prev : next));
    };
    syncMaxHeight();
    window.addEventListener('resize', syncMaxHeight);
    let observer: ResizeObserver | undefined;
    const panel = panelRef.current;
    if (typeof ResizeObserver === 'function' && panel) {
      observer = new ResizeObserver(syncMaxHeight);
      observer.observe(panel);
    }
    return () => {
      window.removeEventListener('resize', syncMaxHeight);
      observer?.disconnect();
    };
  }, [panelRef, resolveMaxHeight]);

  const clampHeight = useCallback((next: number) => {
    const maxH = resolveMaxHeight();
    return Math.max(MIN_ANCHOR_LIST_HEIGHT, Math.min(maxH, Math.round(next)));
  }, [resolveMaxHeight]);

  const startResize = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    cleanupRef.current?.();
    const listEl = panelRef.current?.querySelector<HTMLElement>('.note-anchors-list');
    const measured = listEl?.getBoundingClientRect?.().height ?? 0;
    const clampedCurrent = height !== undefined ? clampHeight(height) : undefined;
    const startHeight = clampedCurrent ?? (measured > 0 ? measured : DEFAULT_ANCHOR_LIST_HEIGHT);
    const startY = event.clientY;
    let latestHeight = startHeight;
    let moved = false;
    userTouchedRef.current = true;
    setDragging(true);

    const onMove = (moveEvent: PointerEvent) => {
      latestHeight = clampHeight(startHeight + (moveEvent.clientY - startY));
      moved = true;
      cachedAnchorSplitHeight = latestHeight;
      setHeight(latestHeight);
    };
    const onStop = () => {
      if (mountedRef.current) setDragging(false);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onStop);
      window.removeEventListener('pointercancel', onStop);
      cleanupRef.current = null;
      if (moved) persistHeight(latestHeight);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onStop);
    window.addEventListener('pointercancel', onStop);
    cleanupRef.current = onStop;
  }, [clampHeight, height, mountedRef, panelRef, persistHeight]);

  const handleKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    const current = height !== undefined ? clampHeight(height) : DEFAULT_ANCHOR_LIST_HEIGHT;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      persistHeight(clampHeight(current + 24));
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      persistHeight(clampHeight(current - 24));
    } else if (event.key === 'Home') {
      event.preventDefault();
      persistHeight(MIN_ANCHOR_LIST_HEIGHT);
    } else if (event.key === 'End') {
      event.preventDefault();
      persistHeight(resolveMaxHeight());
    } else if (event.key === 'Enter') {
      event.preventDefault();
      persistHeight(undefined);
    }
  }, [clampHeight, height, persistHeight, resolveMaxHeight]);

  const reset = useCallback(() => persistHeight(undefined), [persistHeight]);
  const effectiveHeight = height !== undefined
    ? Math.max(MIN_ANCHOR_LIST_HEIGHT, Math.min(maxHeight, height))
    : undefined;

  return {
    height: effectiveHeight,
    dragging,
    minHeight: MIN_ANCHOR_LIST_HEIGHT,
    maxHeight,
    startResize,
    handleKeyDown,
    reset,
  };
}

export function NoteAnchorResizer({
  label,
  height,
  minHeight,
  maxHeight,
  dragging,
  onPointerDown,
  onKeyDown,
  onDoubleClick,
}: {
  label: string;
  height?: number;
  minHeight: number;
  maxHeight: number;
  dragging: boolean;
  onPointerDown: (event: ReactPointerEvent<HTMLDivElement>) => void;
  onKeyDown: (event: ReactKeyboardEvent<HTMLDivElement>) => void;
  onDoubleClick: () => void;
}) {
  return (
    <div
      className="note-anchor-resizer"
      role="separator"
      aria-orientation="horizontal"
      aria-label={label}
      aria-valuemin={minHeight}
      aria-valuemax={maxHeight}
      aria-valuenow={Math.round(height ?? DEFAULT_ANCHOR_LIST_HEIGHT)}
      tabIndex={0}
      data-testid="note-anchor-resizer"
      data-dragging={dragging || undefined}
      onPointerDown={onPointerDown}
      onKeyDown={onKeyDown}
      onDoubleClick={onDoubleClick}
    >
      <span className="note-anchor-resizer-pill" aria-hidden="true" />
    </div>
  );
}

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
  anchors, labels, rich = false, busy = false, listHeight, onJump, onRemove,
}: {
  anchors: readonly NoteAnchor[]; labels: NoteAnchorLabels; rich?: boolean; busy?: boolean; listHeight?: number;
  onJump: (anchor: NoteAnchor) => void; onRemove?: (blockId: string) => void;
}) {
  if (anchors.length === 0) return null;
  return (
    <section className="note-anchors" data-testid="note-anchors-list" aria-label={labels.title}>
      <div className="note-anchors-header">
        <span className="note-anchors-title"><PopupIcon name="bookmark" /><span>{labels.title}</span></span>
        <span>{anchors.length}</span>
      </div>
      <ul
        className="note-anchors-list"
        style={listHeight !== undefined ? { height: `${listHeight}px`, maxHeight: `${listHeight}px` } : undefined}
      >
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
