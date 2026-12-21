import { memo, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { webUrl } from '../core/db/library';
import type { Item, Language } from '../core/db/types';
import { formatSavedDate } from '../core/formatters';
import { youtubeThumbnailUrls } from '../core/lateron/url';
import type { PopupMessages } from './messages';

function formatSourceLabel(hostname: string) {
  const clean = hostname.replace(/^www\./, '');
  if (!clean || clean === 'localhost' || /^[\d.]+$/.test(clean) || clean.startsWith('[')) return clean;
  const parts = clean.split('.');
  return parts.length === 2 ? parts[0] ?? clean : clean;
}

function sourceIconFromHost(hostname: string) {
  const host = hostname.replace(/^www\./, '');
  if (host === 'github.com' || host === 'gitlab.com') return 'terminal';
  if (host === 'huggingface.co') return 'view_in_ar';
  if (host === 'anthropic.com' || host === 'claude.com') return 'smart_toy';
  return 'article';
}

export function PopupIcon({ name, className }: { name: string; className?: string }) {
  return <span className={`material-symbols-outlined${className ? ` ${className}` : ''}`} aria-hidden="true">{name}</span>;
}

export function DashboardIcon() {
  return <svg className="dashboard-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect x="3" y="3" width="7" height="7" rx="1.7" />
    <rect x="14" y="3" width="7" height="7" rx="1.7" />
    <rect x="3" y="14" width="7" height="7" rx="1.7" />
    <rect x="14" y="14" width="7" height="7" rx="1.7" />
  </svg>;
}

export function DashboardRemoveIcon() {
  return <svg className="board-inline-svg dashboard-remove-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect x="3" y="3" width="7" height="7" rx="1.7" />
    <line x1="14" y1="6.5" x2="21" y2="6.5" />
    <rect x="3" y="14" width="7" height="7" rx="1.7" />
    <rect x="14" y="14" width="7" height="7" rx="1.7" />
  </svg>;
}

export function AddToBoardIcon() {
  return <svg className="board-inline-svg add-to-board-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect x="3" y="3" width="7" height="14" rx="1.6" />
    <rect x="14" y="3" width="7" height="8" rx="1.6" />
    <line x1="17.5" y1="14.5" x2="17.5" y2="21" />
    <line x1="14.25" y1="17.75" x2="20.75" y2="17.75" />
  </svg>;
}

export function sourceLabel(url: string) {
  return formatSourceLabel(webUrl(url)?.hostname ?? '');
}

function sourceIcon(url: string, parsed = webUrl(url)) {
  return sourceIconFromHost(parsed?.hostname ?? '');
}

function iconUrl(url?: string) {
  return webUrl(url)?.href ?? (url?.startsWith('chrome-extension://') ? url : undefined);
}

function extensionFaviconUrl(url: string, size: number, parsed = webUrl(url)): string | undefined {
  if (!parsed || typeof chrome === 'undefined' || typeof chrome.runtime?.getURL !== 'function') return undefined;
  try {
    const icon = new URL('/_favicon/', chrome.runtime.getURL(''));
    icon.searchParams.set('pageUrl', url);
    icon.searchParams.set('size', String(size));
    return icon.href;
  } catch {
    return undefined;
  }
}

export function SourceMark({ url, faviconUrl }: { url: string; faviconUrl?: string }) {
  const parsed = webUrl(url);
  const candidates = [...new Set([iconUrl(faviconUrl), extensionFaviconUrl(url, 32, parsed)])]
    .filter((candidate): candidate is string => Boolean(candidate));
  const [index, setIndex] = useState(0);
  const icon = candidates[index];
  return icon
    ? <img className="source-favicon" src={icon} alt="" draggable={false} referrerPolicy="no-referrer"
        onError={() => setIndex(current => current === index ? current + 1 : current)} />
    : <PopupIcon name={sourceIcon(url, parsed)} />;
}

function CoverLogo({ url, faviconUrl, lazy }: { url: string; faviconUrl?: string; lazy: boolean }) {
  const page = webUrl(url);
  const candidates = [...new Set([
    iconUrl(faviconUrl),
    extensionFaviconUrl(url, 64, page),
    page && new URL('/favicon.ico', page).href,
  ])].filter((candidate): candidate is string => Boolean(candidate));
  const [index, setIndex] = useState(0);
  const icon = candidates[index];
  if (!icon) return <PopupIcon name={sourceIcon(url, page)} />;

  return (
    <span className="popup-cover-logo">
      <img src={icon} alt="" draggable={false} referrerPolicy="no-referrer" loading={lazy ? 'lazy' : 'eager'}
        onError={() => setIndex(current => current === index ? current + 1 : current)} />
    </span>
  );
}

export function Cover({ url, coverUrl, coverEdited, faviconUrl, variant }: {
  url: string;
  coverUrl?: string;
  coverEdited?: boolean;
  faviconUrl?: string;
  variant: 'quick' | 'card';
}) {
  const stock = new Set(coverEdited ? [] : youtubeThumbnailUrls(url));
  const sources = [...new Set([coverUrl ?? '', ...stock])].filter(value => webUrl(value));
  const [index, setIndex] = useState(0);
  const [loaded, setLoaded] = useState<string>();
  const source = sources[index];
  const ready = Boolean(source && loaded === source);
  const nextSource = () => setIndex(current => current === index ? current + 1 : current);
  return (
    <span className={`popup-cover popup-cover-${variant}`} aria-hidden="true">
      {!ready && <CoverLogo key={`${url}|${faviconUrl}`} url={url} faviconUrl={faviconUrl} lazy={variant === 'card'} />}
      {source && <img className="popup-cover-image" data-loaded={ready} src={source} alt="" draggable={false}
        referrerPolicy="no-referrer" loading={variant === 'card' ? 'lazy' : 'eager'}
        fetchPriority={variant === 'quick' ? 'high' : undefined} onError={nextSource}
        onLoad={event => {
          if (stock.has(source) && event.currentTarget.naturalWidth === 120) nextSource();
          else setLoaded(source);
        }} />}
    </span>
  );
}

export function savedDate(locale: Language, value: number) {
  return formatSavedDate(locale, value);
}

export interface PopupPinCardProps {
  item: Item;
  locale: Language;
  messages: PopupMessages;
  hasNote: boolean;
  notePreview?: string;
  current?: boolean;
  onOpen: (item: Item) => void;
  onOpenNote?: (item: Item) => void;
  onEdit: (item: Item) => void;
  onDelete: (item: Item) => void;
  reorder?: { before?: () => void; after?: () => void; busy: boolean };
  draggable?: boolean;
  order?: number;
  dragPlaceholder?: boolean;
  onDragPointerDown?: (event: ReactPointerEvent<HTMLElement>, item: Item) => void;
}

export const PopupPinCard = memo(function PopupPinCard({
  item, locale, messages, hasNote, notePreview, current, onOpen, onOpenNote, onEdit, onDelete, reorder,
  draggable, order, dragPlaceholder, onDragPointerDown,
}: PopupPinCardProps) {
  const date = useMemo(() => savedDate(locale, item.savedAt), [locale, item.savedAt]);
  const { hostname, label } = useMemo(() => {
    const parsed = webUrl(item.url);
    const host = parsed?.hostname;
    return { hostname: host, label: host ? formatSourceLabel(host) : '' };
  }, [item.url]);
  const openButtonRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!current) return;
    const frame = requestAnimationFrame(() => {
      openButtonRef.current?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
    });
    return () => cancelAnimationFrame(frame);
  }, [current]);

  const showCurrentNoteStrip = Boolean(current && notePreview && onOpenNote);
  const card = (
    <article
      className="pin-card liquid-glass-card"
      data-current={current || undefined}
      data-card-id={showCurrentNoteStrip ? undefined : item.id}
      data-drag-placeholder={dragPlaceholder || undefined}
      style={!showCurrentNoteStrip && order !== undefined ? { order } : undefined}
      data-draggable={draggable || undefined}
      onPointerDown={draggable && onDragPointerDown ? event => onDragPointerDown(event, item) : undefined}
    >
      <button ref={openButtonRef} type="button" className="pin-open" aria-label={item.title}
        aria-current={current ? 'page' : undefined} onClick={() => onOpen(item)} />
      <Cover key={`${item.coverUrl}|${item.coverEdited}`} url={item.url} coverUrl={item.coverUrl}
        coverEdited={item.coverEdited} faviconUrl={item.faviconUrl} variant="card" />
      {hasNote && onOpenNote && (
        <button
          type="button"
          className="pin-note-button"
          data-testid={current ? 'current-pin-note-button' : 'pin-note-button'}
          aria-label={current ? messages.openCurrentNote : `${messages.note}: ${item.title}`}
          title={messages.note}
          onClick={event => {
            event.stopPropagation();
            onOpenNote(item);
          }}
        >
          <PopupIcon name="description" />
        </button>
      )}
      {reorder && <div className="pin-reorder">
        <button type="button" className="pin-action" data-move="before" disabled={reorder.busy || !reorder.before}
          title={messages.moveUp} aria-label={`${messages.moveUp}: ${item.title}`} onClick={reorder.before}>
          <PopupIcon name="arrow_upward" />
        </button>
        <button type="button" className="pin-action" data-move="after" disabled={reorder.busy || !reorder.after}
          title={messages.moveDown} aria-label={`${messages.moveDown}: ${item.title}`} onClick={reorder.after}>
          <PopupIcon name="arrow_downward" />
        </button>
      </div>}
      <div className="pin-content">
        <h3 className="pin-title">{item.title}</h3>
        {item.summary && <p className="pin-summary">{item.summary}</p>}
        <div className="pin-meta">
          <span className="pin-source" title={hostname}>
            <span className="pin-source-icon">
              <SourceMark key={item.faviconUrl} url={item.url} faviconUrl={item.faviconUrl} />
            </span>
            <span>{label}</span>
          </span>
          <div className="pin-date-actions">
            <time dateTime={date.iso} title={date.full} aria-label={date.full}>{date.short}</time>
            <div className="pin-actions">
              <button type="button" className="pin-action" aria-label={messages.edit} title={messages.edit} onClick={() => onEdit(item)}>
                <PopupIcon name="edit" />
              </button>
              <button type="button" className="pin-action pin-action-delete" aria-label={messages.remove} title={messages.remove} onClick={() => onDelete(item)}>
                <PopupIcon name="delete" />
              </button>
            </div>
          </div>
        </div>
      </div>
    </article>
  );

  if (!showCurrentNoteStrip) return card;

  return (
    <div
      className="pin-card-group"
      data-card-id={item.id}
      style={order === undefined ? undefined : { order }}
    >
      {card}
      <button
        type="button"
        className="pin-note-card liquid-glass-card"
        data-testid="current-pin-note-card"
        aria-label={messages.openCurrentNote}
        title={notePreview}
        onClick={() => onOpenNote!(item)}
      >
        <PopupIcon name="description" />
        <span className="pin-note-preview">{notePreview}</span>
        <span className="pin-note-chip">{messages.noteChip}</span>
      </button>
    </div>
  );
});
