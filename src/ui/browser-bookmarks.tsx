import { useEffect, useMemo, useRef, useState, type DragEvent as ReactDragEvent } from 'react';
import { webUrl } from '../core/db/library';
import type { Item, Language, Sort } from '../core/db/types';
import { canonicalKey } from '../core/lateron/url';
import type { PopupMessages } from './messages';
import { Cover, PopupIcon, savedDate, sourceLabel } from './popup-parts';

type Node = chrome.bookmarks.BookmarkTreeNode;
export type BookmarkFolderOption = { id: string; label: string };
type Bookmark = {
  id: string;
  parentId: string;
  index: number;
  title: string;
  url: string;
  domain: string;
  added?: number;
};
type Folder = { id: string; title: string; children: Entry[]; count: number };
type Entry = Folder | Bookmark;
type BookmarkState =
  | { kind: 'loading' | 'permission' | 'error' }
  | { kind: 'ready'; roots: Node[] };

const bookmarkPermission: chrome.permissions.Permissions = { permissions: ['bookmarks'] };

function useBrowserBookmarks() {
  const [state, setState] = useState<BookmarkState>({ kind: 'loading' });
  const [retry, setRetry] = useState(0);
  const [requesting, setRequesting] = useState(false);

  useEffect(() => {
    let live = true;
    let revision = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopWatching: (() => void) | undefined;

    function watch(api: typeof chrome.bookmarks) {
      const events = [
        api.onCreated, api.onRemoved, api.onChanged, api.onMoved, api.onChildrenReordered, api.onImportEnded,
      ];
      for (const event of events) event.addListener(scheduleRefresh);
      return () => { for (const event of events) event.removeListener(scheduleRefresh); };
    }

    async function refresh() {
      const request = ++revision;
      try {
        const allowed = await chrome.permissions.contains(bookmarkPermission);
        if (!live || request !== revision) return;
        if (!allowed) {
          stopWatching?.();
          stopWatching = undefined;
          setState({ kind: 'permission' });
          return;
        }
        const api = chrome.bookmarks;
        stopWatching ??= watch(api);
        const roots = (await api.getTree()).flatMap(root => root.children ?? []);
        if (live && request === revision) setState({ kind: 'ready', roots });
      } catch {
        if (live && request === revision) setState({ kind: 'error' });
      }
    }

    function scheduleRefresh() {
      clearTimeout(timer);
      timer = setTimeout(() => void refresh(), 40);
    }

    function permissionChanged(permission: chrome.permissions.Permissions) {
      if (permission.permissions?.includes('bookmarks')) void refresh();
    }

    chrome.permissions.onAdded.addListener(permissionChanged);
    chrome.permissions.onRemoved.addListener(permissionChanged);
    void refresh();
    return () => {
      live = false;
      clearTimeout(timer);
      stopWatching?.();
      chrome.permissions.onAdded.removeListener(permissionChanged);
      chrome.permissions.onRemoved.removeListener(permissionChanged);
    };
  }, [retry]);

  async function request() {
    setRequesting(true);
    try {
      if (await chrome.permissions.request(bookmarkPermission)) setRetry(value => value + 1);
    } catch {
      setState({ kind: 'error' });
    } finally {
      setRequesting(false);
    }
  }

  return { state, requesting, request, retry: () => setRetry(value => value + 1) };
}

export function visibleFolders(roots: Node[], words: string[], sort: Sort, locale: Language) {
  const collator = new Intl.Collator(locale, { numeric: true, sensitivity: 'base' });
  const matches = (text: string) => words.every(word => text.toLocaleLowerCase(locale).includes(word));

  function folder(node: Node, parent = ''): Folder {
    const path = `${parent} ${node.title}`;
    const children = (node.children ?? []).flatMap((child): Entry[] => {
      if (child.url === undefined) {
        const branch = folder(child, path);
        return !words.length || branch.children.length || matches(`${path} ${child.title}`) ? [branch] : [];
      }
      const url = webUrl(child.url);
      if (!url || !matches(`${path} ${child.title} ${url.href}`)) return [];
      return [{
        id: child.id, parentId: node.id, index: child.index ?? 0,
        title: child.title || url.href, url: url.href,
        domain: url.hostname.replace(/^www\./, ''), added: child.dateAdded,
      }];
    });

    if (sort !== 'custom') {
      const links = children.filter((child): child is Bookmark => 'url' in child);
      links.sort((first, second) => {
        const dateOrder = (second.added ?? 0) - (first.added ?? 0);
        return (sort === 'domain' ? collator.compare(first.domain, second.domain) : 0) || dateOrder;
      });
      const sorted = links.values();
      for (const [index, child] of children.entries()) {
        if ('url' in child) children[index] = sorted.next().value!;
      }
    }
    return {
      id: node.id, title: node.title, children,
      count: children.reduce((sum, child) => sum + ('url' in child ? 1 : child.count), 0),
    };
  }

  return roots.map(root => folder(root)).filter(root => root.children.length);
}

export function folderContainsCurrent(folder: Folder, currentKey: string | null | undefined): boolean {
  return Boolean(currentKey && folder.children.some(child => 'url' in child
    ? canonicalKey(child.url) === currentKey
    : folderContainsCurrent(child, currentKey)));
}

export function findCurrentBookmark(roots: Node[], currentKey: string | null | undefined): Node | undefined {
  if (!currentKey) return undefined;
  for (const root of roots) {
    if (root.url && canonicalKey(root.url) === currentKey) return root;
    const match = findCurrentBookmark(root.children ?? [], currentKey);
    if (match) return match;
  }
  return undefined;
}

export function bookmarkFolderOptions(roots: Node[]): BookmarkFolderOption[] {
  const bar = findBookmarkNode(roots, '1');
  return (bar?.children ?? []).filter(node => !node.url).map(node => ({ id: node.id, label: node.title }));
}

function countBookmarks(node: Node): number {
  return node.url === undefined
    ? (node.children ?? []).reduce((sum, child) => sum + countBookmarks(child), 0)
    : Number(Boolean(webUrl(node.url)));
}

export function bookmarkBarNode(roots: Node[]): Node | undefined {
  return roots.find(root => root.folderType === 'bookmarks-bar') ?? findBookmarkNode(roots, '1');
}

export function boardBookmarkFolders(roots: Node[]): (BookmarkFolderOption & { count: number })[] {
  const bar = bookmarkBarNode(roots);
  return (bar?.children ?? []).filter(node => !node.url)
    .map(node => ({ id: node.id, label: node.title, count: countBookmarks(node) }));
}

function findBookmarkNode(roots: Node[], id: string): Node | undefined {
  for (const root of roots) {
    if (root.id === id) return root;
    const match = findBookmarkNode(root.children ?? [], id);
    if (match) return match;
  }
  return undefined;
}

export function bookmarkDestination(_source: Bookmark, target: Bookmark, after: boolean) {
  return { parentId: target.parentId, index: target.index + Number(after) };
}

type DropTarget = { id: string; after: boolean };
type BookmarkDrag = {
  source?: Bookmark;
  target?: DropTarget;
  moving: boolean;
  start: (event: ReactDragEvent<HTMLLIElement>, bookmark: Bookmark) => void;
  over: (event: ReactDragEvent<HTMLLIElement>, bookmark: Bookmark) => void;
  drop: (event: ReactDragEvent<HTMLLIElement>, bookmark: Bookmark) => void;
  end: () => void;
};

type TreeProps = {
  locale: Language;
  messages: PopupMessages;
  saved: Map<string, Item>;
  currentKey: string | null | undefined;
  onOpen: (url: string) => void;
  onError: () => void;
  searching: boolean;
  drag?: BookmarkDrag;
};

function BookmarkBranch({ folder, depth, ...props }: TreeProps & { folder: Folder; depth: number }) {
  const [expanded, setExpanded] = useState<boolean>();
  const containsCurrent = folderContainsCurrent(folder, props.currentKey);
  const open = expanded ?? (props.searching || containsCurrent);
  const children = <ul className="bookmark-tree-children">
    {folder.children.map(child => 'url' in child
      ? <BookmarkEntry key={child.id} bookmark={child} {...props} />
      : <BookmarkBranch key={child.id} folder={child} depth={depth + 1} {...props} />)}
    {!folder.children.length && <li className="bookmark-empty-folder">{props.messages.emptyFolder}</li>}
  </ul>;

  return <li className="bookmark-tree-folder">
    {depth === 0
      ? <div className="bookmark-tree-root" data-active={containsCurrent || undefined}><PopupIcon name="folder_open" />{folder.title}</div>
      : <button className="bookmark-tree-toggle" type="button" aria-expanded={open} data-active={containsCurrent || undefined}
        onClick={() => setExpanded(!open)}>
          <PopupIcon name="expand_more" className="bookmark-folder-chevron" />
          <PopupIcon name="folder" />
          <span className="bookmark-folder-name">{folder.title}</span>
          <span className="bookmark-folder-count">{folder.count}</span>
        </button>}
    {(depth === 0 || open) && children}
  </li>;
}

function BookmarkEntry({ bookmark, ...props }: TreeProps & { bookmark: Bookmark }) {
  const drag = props.drag;
  const target = drag?.target?.id === bookmark.id ? drag.target : undefined;
  const current = canonicalKey(bookmark.url) === props.currentKey;
  return <li className="bookmark-tree-item" data-drop={target?.after === undefined ? undefined : target.after ? 'after' : 'before'}
    draggable={Boolean(drag) && !drag?.moving}
    onDragStart={event => drag?.start(event, bookmark)} onDragOver={event => drag?.over(event, bookmark)}
    onDrop={event => drag?.drop(event, bookmark)} onDragEnd={drag?.end}>
    <BookmarkCard bookmark={bookmark} item={props.saved.get(canonicalKey(bookmark.url) ?? '')}
      locale={props.locale} current={current} onOpen={props.onOpen} />
  </li>;
}

function browserFavicon(url: string) {
  const icon = new URL('/_favicon/', chrome.runtime.getURL(''));
  icon.searchParams.set('pageUrl', url);
  icon.searchParams.set('size', '64');
  return icon.href;
}

function BookmarkCard({ bookmark, item, locale, current, onOpen }: {
  bookmark: Bookmark;
  item?: Item;
  locale: Language;
  current: boolean;
  onOpen: TreeProps['onOpen'];
}) {
  const ref = useRef<HTMLButtonElement>(null);
  const date = bookmark.added ? savedDate(locale, bookmark.added) : undefined;
  useEffect(() => {
    if (current) ref.current?.scrollIntoView({ block: 'nearest' });
  }, [current]);
  return <button ref={ref} className="bookmark-tree-card liquid-glass-card" type="button" aria-label={bookmark.title}
    aria-current={current ? 'page' : undefined} data-current={current || undefined}
    title={bookmark.title} onClick={() => onOpen(bookmark.url)}>
    <Cover key={`${item?.faviconUrl}|${bookmark.url}`} url={bookmark.url} coverEdited
      faviconUrl={item?.faviconUrl || browserFavicon(bookmark.url)} variant="card" />
    <span className="bookmark-card-content">
      <strong>{bookmark.title}</strong>
      <span className="bookmark-card-meta">
        <span title={bookmark.domain}>{sourceLabel(bookmark.url)}</span>
        {date && <time dateTime={date.iso} title={date.full}>{date.short}</time>}
      </span>
    </span>
  </button>;
}

export function BrowserBookmarks({
  words, sort, onClear, onCurrentBookmarkChange, folderId, onRootsChange, onVisibleCountChange, ...props
}: Omit<TreeProps, 'searching'> & {
  words: string[];
  sort: Sort;
  onClear: () => void;
  onCurrentBookmarkChange: (bookmark: { key: string; id: string } | undefined) => void;
  folderId?: string;
  onRootsChange?: (roots: Node[] | undefined) => void;
  onVisibleCountChange?: (count: number | undefined) => void;
}) {
  const { state, requesting, request, retry } = useBrowserBookmarks();
  const { messages: t, locale } = props;
  const roots = state.kind === 'ready' ? state.roots : undefined;
  const selectedRoots = useMemo(() => {
    if (!roots || !folderId) return roots;
    const selected = findBookmarkNode(roots, folderId);
    return selected ? [selected] : [];
  }, [roots, folderId]);
  const folders = useMemo(() => selectedRoots && visibleFolders(selectedRoots, words, sort, locale), [selectedRoots, words, sort, locale]);
  const currentBookmark = roots && findCurrentBookmark(roots, props.currentKey);
  useEffect(() => onRootsChange?.(roots), [roots, onRootsChange]);
  useEffect(() => onVisibleCountChange?.(folders?.reduce((sum, folder) => sum + folder.count, 0)), [folders, onVisibleCountChange]);
  useEffect(() => {
    onCurrentBookmarkChange(currentBookmark && props.currentKey
      ? { key: props.currentKey, id: currentBookmark.id }
      : undefined);
  }, [currentBookmark?.id, props.currentKey, onCurrentBookmarkChange]);
  const [source, setSource] = useState<Bookmark>();
  const [target, setTarget] = useState<DropTarget>();
  const [moving, setMoving] = useState(false);

  function dropPosition(event: ReactDragEvent<HTMLLIElement>, bookmark: Bookmark): DropTarget {
    const bounds = event.currentTarget.getBoundingClientRect();
    return { id: bookmark.id, after: event.clientY >= bounds.top + bounds.height / 2 };
  }

  const drag: BookmarkDrag | undefined = sort === 'custom' && !words.length && state.kind === 'ready' ? {
    source, target, moving,
    start(event, bookmark) {
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('text/plain', bookmark.url);
      setSource(bookmark);
      setTarget(undefined);
    },
    over(event, bookmark) {
      if (!source || source.id === bookmark.id || moving) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
      const next = dropPosition(event, bookmark);
      setTarget(previous => previous?.id === next.id && previous.after === next.after ? previous : next);
    },
    async drop(event, bookmark) {
      if (!source || source.id === bookmark.id || moving) return;
      event.preventDefault();
      const position = dropPosition(event, bookmark);
      const destination = bookmarkDestination(source, bookmark, position.after);
      setMoving(true);
      setSource(undefined);
      setTarget(undefined);
      try {
        await chrome.bookmarks.move(source.id, destination);
      } catch {
        props.onError();
      } finally {
        setMoving(false);
      }
    },
    end() {
      if (!moving) {
        setSource(undefined);
        setTarget(undefined);
      }
    },
  } : undefined;

  return <div className="pin-list" aria-label={t.bookmarks}>
    {state.kind === 'loading' && <p className="popup-empty liquid-glass-card" role="status">{t.bookmarksLoading}</p>}
    {state.kind === 'permission' && <div className="popup-empty liquid-glass-card">
      <PopupIcon name="folder_open" />
      <strong>{t.bookmarksPermission}</strong>
      <button type="button" className="popup-classify" disabled={requesting} onClick={() => void request()}>{t.allowBookmarks}</button>
    </div>}
    {state.kind === 'error' && <div className="popup-empty liquid-glass-card">
      <p role="status">{t.bookmarksFailed}</p>
      <button type="button" className="popup-classify" onClick={retry}>{t.retry}</button>
    </div>}
    {folders?.length === 0 && <div className="popup-empty liquid-glass-card">
      <PopupIcon name="inbox" />
      <strong>{words.length ? t.noResults : t.noBookmarks}</strong>
      {words.length > 0 && <button type="button" className="popup-classify" onClick={onClear}>{t.clearSearch}</button>}
    </div>}
    {Boolean(folders?.length) && <ul className="bookmark-tree">
      {folders?.map(folder => <BookmarkBranch key={`${folder.id}:${Boolean(words.length)}:${props.currentKey ?? ''}`}
        folder={folder} depth={0} searching={Boolean(words.length)} drag={drag} {...props} />)}
    </ul>}
  </div>;
}
