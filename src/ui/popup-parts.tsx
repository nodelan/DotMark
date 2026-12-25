import { memo, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { webUrl } from '../core/db/library';
import type { Item, Language } from '../core/db/types';
import { formatSavedDate } from '../core/formatters';
import { youtubeThumbnailUrls } from '../core/lateron/url';
import type { PopupMessages } from './messages';

export const isMacPlatform = () => /Mac/i.test(navigator.platform);

export function isSaveShortcut(event: {
  defaultPrevented: boolean; key: string; metaKey: boolean; ctrlKey: boolean;
  altKey: boolean; shiftKey: boolean; isComposing?: boolean; nativeEvent?: { isComposing?: boolean };
}): boolean {
  return !event.defaultPrevented && event.key === 'Enter' && (event.metaKey || event.ctrlKey)
    && !event.altKey && !event.shiftKey && !(event.isComposing ?? event.nativeEvent?.isComposing);
}

function formatSourceLabel(hostname: string) {
  const clean = hostname.replace(/^www\./, '');
  if (!clean || clean === 'localhost' || /^[\d.]+$/.test(clean) || clean.startsWith('[')) return clean;
  const parts = clean.split('.');
  return parts.length === 2 ? parts[0] ?? clean : clean;
}

function sourceIcon(url: string, parsed = webUrl(url)) {
  const host = (parsed?.hostname ?? '').replace(/^www\./, '');
  if (host === 'github.com' || host === 'gitlab.com') return 'terminal';
  if (host === 'huggingface.co') return 'view_in_ar';
  if (host === 'anthropic.com' || host === 'claude.com') return 'smart_toy';
  return 'article';
}

export function InlineSvg({ className, fill = 'none', strokeWidth = 1.8, children }: {
  className: string; fill?: 'none' | 'currentColor'; strokeWidth?: number; children: ReactNode;
}) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill={fill} aria-hidden="true"
      {...(fill === 'none' ? { stroke: 'currentColor', strokeWidth, strokeLinecap: 'round', strokeLinejoin: 'round' } : {})}>
      {children}
    </svg>
  );
}

export const PopupIcon = ({ name, className }: { name: string; className?: string }) => (
  <span className={`material-symbols-outlined${className ? ` ${className}` : ''}`} aria-hidden="true">{name}</span>
);

export const DashboardIcon = () => (
  <InlineSvg className="dashboard-icon">
    <rect x="3" y="3" width="7" height="7" rx="1.7" /><rect x="14" y="3" width="7" height="7" rx="1.7" />
    <rect x="3" y="14" width="7" height="7" rx="1.7" /><rect x="14" y="14" width="7" height="7" rx="1.7" />
  </InlineSvg>
);

export const DashboardRemoveIcon = () => (
  <InlineSvg className="board-inline-svg dashboard-remove-icon">
    <rect x="3" y="3" width="7" height="7" rx="1.7" /><line x1="14" y1="6.5" x2="21" y2="6.5" />
    <rect x="3" y="14" width="7" height="7" rx="1.7" /><rect x="14" y="14" width="7" height="7" rx="1.7" />
  </InlineSvg>
);

export const AddToBoardIcon = () => (
  <InlineSvg className="board-inline-svg add-to-board-icon">
    <rect x="3" y="3" width="7" height="14" rx="1.6" /><rect x="14" y="3" width="7" height="8" rx="1.6" />
    <line x1="17.5" y1="14.5" x2="17.5" y2="21" /><line x1="14.25" y1="17.75" x2="20.75" y2="17.75" />
  </InlineSvg>
);

export const LockIcon = ({ className = 'board-private-lock-icon' }: { className?: string }) => (
  <InlineSvg className={className} strokeWidth={1.9}>
    <rect x="5" y="11" width="14" height="10" rx="2.2" />
    <path d="M8 11V7.5a4 4 0 0 1 8 0V11" />
  </InlineSvg>
);

export const ShieldIcon = ({ className = 'settings-hint-icon' }: { className?: string }) => (
  <InlineSvg className={className} strokeWidth={1.85}>
    <path d="M12 3.2 5 6.2v5.4c0 4.5 3 8.5 7 9.4 4-.9 7-4.9 7-9.4V6.2l-7-3Z" />
  </InlineSvg>
);

export const CreateFolderIcon = ({ className = 'board-inline-svg' }: { className?: string }) => (
  <InlineSvg className={className} strokeWidth={1.8}>
    <path d="M3 6.5A1.5 1.5 0 0 1 4.5 5H9l2 2h8.5A1.5 1.5 0 0 1 21 8.5v9A1.5 1.5 0 0 1 19.5 19h-15A1.5 1.5 0 0 1 3 17.5v-11Z" />
    <line x1="12" y1="10.5" x2="12" y2="15.5" />
    <line x1="9.5" y1="13" x2="14.5" y2="13" />
  </InlineSvg>
);

export const MoveToFolderIcon = ({ className = 'ai-tree-move-icon' }: { className?: string } = {}) => (
  <InlineSvg className={className} strokeWidth={1.85}>
    <path d="M3 6.5A1.5 1.5 0 0 1 4.5 5H9l2 2h8.5A1.5 1.5 0 0 1 21 8.5v9A1.5 1.5 0 0 1 19.5 19h-15A1.5 1.5 0 0 1 3 17.5v-11Z" />
    <line x1="9" y1="13" x2="15" y2="13" />
    <polyline points="12.5 10.5 15 13 12.5 15.5" />
  </InlineSvg>
);

export const ArchiveIcon = () => (
  <InlineSvg className="board-inline-svg" strokeWidth={1.9}>
    <rect x="3" y="4" width="18" height="4" rx="1" />
    <path d="M5 8v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8" /><line x1="10" y1="12" x2="14" y2="12" />
  </InlineSvg>
);

export const SettingsIcon = () => (
  <InlineSvg className="board-settings-icon" fill="currentColor">
    <path d="M19.43 12.98c.04-.32.07-.65.07-.98s-.03-.66-.07-.98l2.11-1.65c.19-.15.24-.42.12-.64l-2-3.46c-.12-.22-.37-.31-.6-.26l-2.49 1c-.52-.4-1.08-.73-1.69-.98L14.5 2.42C14.47 2.18 14.25 2 14 2h-4c-.25 0-.46.18-.5.42L9.12 5.07c-.61.25-1.17.59-1.69.98l-2.49-1c-.23-.05-.48.04-.6.26l-2 3.46c-.12.22-.07.49.12.64l2.11 1.65c-.04.32-.07.65-.07.98s.03.66.07.98l-2.11 1.65c-.19.15-.24.42-.12.64l2 3.46c.12.22.37.31.6.26l2.49-1c.52.4 1.08.73 1.69.98l.38 2.65c.04.24.25.42.5.42h4c.25 0 .46-.18.5-.42l.38-2.65c.61-.25 1.17-.59 1.69-.98l2.49 1c.23.05.48-.04.6-.26l2-3.46c.12-.22.07-.49-.12-.64l-2.11-1.65ZM12 15.5A3.5 3.5 0 1 1 12 8a3.5 3.5 0 0 1 0 7.5Z" />
  </InlineSvg>
);

export const SidePanelIcon = () => (
  <InlineSvg className="board-sidepanel-icon">
    <rect x="3" y="4" width="18" height="16" rx="3" />
    <line x1="15" y1="4" x2="15" y2="20" /><polyline points="10 9 13 12 10 15" />
  </InlineSvg>
);

export const FullscreenIcon = ({ className = 'popup-fullscreen-icon' }: { className?: string } = {}) => (
  <InlineSvg className={className} strokeWidth={1.85}>
    <path d="M4.5 9V6.5a2 2 0 0 1 2-2H9" />
    <path d="M15 4.5h2.5a2 2 0 0 1 2 2V9" />
    <path d="M19.5 15v2.5a2 2 0 0 1-2 2H15" />
    <path d="M9 19.5H6.5a2 2 0 0 1-2-2V15" />
  </InlineSvg>
);

export const AiFolderIcon = ({ className = 'board-ai-folder-icon' }: { className?: string } = {}) => (
  <InlineSvg className={className} strokeWidth={1.65}>
    <path
      d="M3 6.5A1.5 1.5 0 0 1 4.5 5H9l2 2h8.5A1.5 1.5 0 0 1 21 8.5v9A1.5 1.5 0 0 1 19.5 19h-15A1.5 1.5 0 0 1 3 17.5v-11Z"
      fill="none"
    />
    <path
      d="M8 15.6L10.1 10.4L12.2 15.6M8.7 14h2.8"
      fill="none"
      strokeWidth={1.45}
    />
    <path
      d="M15.1 10.4v5.2M14 10.4h2.2M14 15.6h2.2"
      fill="none"
      strokeWidth={1.45}
    />
  </InlineSvg>
);

export const sourceLabel = (url: string) => formatSourceLabel(webUrl(url)?.hostname ?? '');
const iconUrl = (url?: string) => webUrl(url)?.href ?? (url?.startsWith('chrome-extension://') ? url : undefined);
const uniqueUrls = (values: (string | undefined)[]) => [...new Set(values)].filter((value): value is string => Boolean(value));

export function extensionFaviconUrl(url: string, size: number, parsed = webUrl(url)): string | undefined {
  if (!parsed || typeof chrome === 'undefined' || typeof chrome.runtime?.getURL !== 'function') return undefined;
  try {
    const icon = new URL('/_favicon/', chrome.runtime.getURL(''));
    icon.searchParams.set('pageUrl', url);
    icon.searchParams.set('size', String(size));
    return icon.href;
  } catch { return undefined; }
}

function useFallbackSource(candidates: readonly string[]) {
  const key = candidates.join('\0');
  const [state, setState] = useState<{ key: string; index: number }>({ key, index: 0 });
  const index = state.key === key ? state.index : 0;
  const advance = () => setState(cur => ((cur.key === key ? cur.index : 0) === index ? { key, index: index + 1 } : cur));
  return { source: candidates[index], advance, key };
}

export function SourceMark({ url, faviconUrl }: { url: string; faviconUrl?: string }) {
  const parsed = webUrl(url);
  const { source, advance } = useFallbackSource(uniqueUrls([iconUrl(faviconUrl), extensionFaviconUrl(url, 32, parsed)]));
  return source
    ? <img className="source-favicon" src={source} alt="" draggable={false} referrerPolicy="no-referrer" onError={advance} />
    : <PopupIcon name={sourceIcon(url, parsed)} />;
}

function CoverLogo({ url, faviconUrl, lazy }: { url: string; faviconUrl?: string; lazy: boolean }) {
  const page = webUrl(url);
  const { source, advance } = useFallbackSource(uniqueUrls([
    iconUrl(faviconUrl), extensionFaviconUrl(url, 64, page), page && new URL('/favicon.ico', page).href,
  ]));
  if (!source) return <PopupIcon name={sourceIcon(url, page)} />;
  return (
    <span className="popup-cover-logo">
      <img src={source} alt="" draggable={false} referrerPolicy="no-referrer" loading={lazy ? 'lazy' : 'eager'} onError={advance} />
    </span>
  );
}

export function Cover({ url, coverUrl, coverEdited, faviconUrl, variant }: {
  url: string; coverUrl?: string; coverEdited?: boolean; faviconUrl?: string; variant: 'quick' | 'card';
}) {
  const stock = new Set(coverEdited ? [] : youtubeThumbnailUrls(url));
  const { source, advance, key } = useFallbackSource([...new Set([coverUrl ?? '', ...stock])].filter(value => webUrl(value)));
  const [loaded, setLoaded] = useState<{ key: string; src: string }>();
  const ready = Boolean(source && loaded?.key === key && loaded.src === source);
  return (
    <span className={`popup-cover popup-cover-${variant}`} aria-hidden="true">
      {!ready && <CoverLogo url={url} faviconUrl={faviconUrl} lazy={variant === 'card'} />}
      {source && (
        <img
          className="popup-cover-image" data-loaded={ready} src={source} alt="" draggable={false}
          referrerPolicy="no-referrer" loading={variant === 'card' ? 'lazy' : 'eager'}
          fetchPriority={variant === 'quick' ? 'high' : undefined} onError={advance}
          onLoad={event => {
            if (stock.has(source) && event.currentTarget.naturalWidth === 120) advance();
            else setLoaded({ key, src: source });
          }}
        />
      )}
    </span>
  );
}

export const savedDate = (locale: Language, value: number) => formatSavedDate(locale, value);

export interface PopupPinCardProps {
  item: Item; locale: Language; messages: PopupMessages; hasNote: boolean; notePreview?: string; current?: boolean;
  onOpen: (item: Item) => void; onOpenNote?: (item: Item) => void; onEdit: (item: Item) => void; onDelete: (item: Item) => void;
  reorder?: { before?: () => void; after?: () => void; busy: boolean };
  draggable?: boolean; order?: number; dragPlaceholder?: boolean;
  onDragPointerDown?: (event: ReactPointerEvent<HTMLElement>, item: Item) => void;
}

export const PopupPinCard = memo(function PopupPinCard({
  item, locale, messages, hasNote, notePreview, current, onOpen, onOpenNote, onEdit, onDelete, reorder,
  draggable, order, dragPlaceholder, onDragPointerDown,
}: PopupPinCardProps) {
  const date = useMemo(() => savedDate(locale, item.savedAt), [locale, item.savedAt]);
  const { hostname, label } = useMemo(() => {
    const host = webUrl(item.url)?.hostname;
    return { hostname: host, label: host ? formatSourceLabel(host) : '' };
  }, [item.url]);
  const openButtonRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!current) return;
    const frame = requestAnimationFrame(() => openButtonRef.current?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' }));
    return () => cancelAnimationFrame(frame);
  }, [current]);

  const showCurrentNoteStrip = Boolean(current && notePreview && onOpenNote);
  const card = (
    <article
      className="pin-card liquid-glass-card" data-current={current || undefined}
      data-card-id={showCurrentNoteStrip ? undefined : item.id} data-drag-placeholder={dragPlaceholder || undefined}
      style={!showCurrentNoteStrip && order !== undefined ? { order } : undefined} data-draggable={draggable || undefined}
      onPointerDown={draggable && onDragPointerDown ? event => onDragPointerDown(event, item) : undefined}
    >
      <button ref={openButtonRef} type="button" className="pin-open" aria-label={item.title}
        aria-current={current ? 'page' : undefined} onClick={() => onOpen(item)} />
      <Cover url={item.url} coverUrl={item.coverUrl} coverEdited={item.coverEdited} faviconUrl={item.faviconUrl} variant="card" />
      {hasNote && onOpenNote && (
        <button type="button" className="pin-note-button" data-testid={current ? 'current-pin-note-button' : 'pin-note-button'}
          aria-label={current ? messages.openCurrentNote : `${messages.note}: ${item.title}`} title={messages.note}
          onClick={event => { event.stopPropagation(); onOpenNote(item); }}>
          <PopupIcon name="description" />
        </button>
      )}
      {reorder && (
        <div className="pin-reorder">
          {([['before', 'arrow_upward', messages.moveUp], ['after', 'arrow_downward', messages.moveDown]] as const).map(([dir, icon, tip]) => (
            <button key={dir} type="button" className="pin-action" data-move={dir} disabled={reorder.busy || !reorder[dir]}
              title={tip} aria-label={`${tip}: ${item.title}`} onClick={reorder[dir]}><PopupIcon name={icon} /></button>
          ))}
        </div>
      )}
      <div className="pin-content">
        <h3 className="pin-title">{item.title}</h3>
        {item.summary && <p className="pin-summary">{item.summary}</p>}
        <div className="pin-meta">
          <span className="pin-source" title={hostname}>
            <span className="pin-source-icon"><SourceMark url={item.url} faviconUrl={item.faviconUrl} /></span>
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
    <div className="pin-card-group" data-card-id={item.id} style={order === undefined ? undefined : { order }}>
      {card}
      <button type="button" className="pin-note-card liquid-glass-card" data-testid="current-pin-note-card"
        aria-label={messages.openCurrentNote} title={notePreview} onClick={() => onOpenNote!(item)}>
        <PopupIcon name="description" />
        <span className="pin-note-preview">{notePreview}</span>
        <span className="pin-note-chip">{messages.noteChip}</span>
      </button>
    </div>
  );
});
