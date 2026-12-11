import { webUrl } from './db/library';
import { createAsyncMutex, createUuid, withWebLock } from './sync/shared';

export const bookmarkTrashStorageKey = 'dotmark.bookmark-trash';
export const bookmarkTrashRetentionMs = 30 * 24 * 60 * 60 * 1000;
const maxTrashedBookmarks = 500;
const withInProcessTrashLock = createAsyncMutex();

function withTrashLock<T>(task: () => Promise<T>): Promise<T> {
  return withInProcessTrashLock(() => withWebLock(bookmarkTrashStorageKey, task));
}

export interface TrashedBookmark {
  id: string;
  originalId: string;
  parentId: string;
  parentTitle: string;
  index: number;
  title: string;
  url: string;
  domain: string;
  dateAdded?: number;
  deletedAt: number;
}

export interface BookmarkTrashInput {
  id: string;
  parentId: string;
  parentTitle?: string;
  index?: number;
  title: string;
  url: string;
  dateAdded?: number;
}

function localStorageArea() {
  return typeof chrome !== 'undefined' ? chrome.storage?.local : undefined;
}

function makeTrashId(now: number, originalId: string) {
  return `bm-${now}-${originalId}-${createUuid().slice(0, 8)}`;
}

export function isTrashedBookmark(value: unknown): value is TrashedBookmark {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<TrashedBookmark>;
  return typeof candidate.id === 'string' && candidate.id.length > 0
    && typeof candidate.originalId === 'string' && candidate.originalId.length > 0
    && typeof candidate.parentId === 'string' && candidate.parentId.length > 0
    && typeof candidate.parentTitle === 'string'
    && typeof candidate.index === 'number' && Number.isFinite(candidate.index) && candidate.index >= 0
    && typeof candidate.title === 'string'
    && typeof candidate.url === 'string' && Boolean(webUrl(candidate.url))
    && typeof candidate.domain === 'string'
    && (candidate.dateAdded === undefined || (typeof candidate.dateAdded === 'number' && Number.isFinite(candidate.dateAdded)))
    && typeof candidate.deletedAt === 'number' && Number.isFinite(candidate.deletedAt);
}

const DAY_MS = 24 * 60 * 60 * 1000;

export function parseBookmarkTrash(
  value: unknown,
  now = Date.now(),
  retentionDays = 30,
): TrashedBookmark[] {
  if (!Array.isArray(value)) return [];
  const cutoff = now - Math.max(1, retentionDays) * DAY_MS;
  return value
    .filter(isTrashedBookmark)
    .filter(item => item.deletedAt >= cutoff)
    .sort((first, second) => second.deletedAt - first.deletedAt)
    .slice(0, maxTrashedBookmarks);
}

export async function listTrashedBookmarks(
  now = Date.now(),
  retentionDays = 30,
): Promise<TrashedBookmark[]> {
  const storage = localStorageArea();
  if (!storage) return [];
  return withTrashLock(async () => {
    const result = await storage.get(bookmarkTrashStorageKey).catch(() => undefined);
    const raw = result?.[bookmarkTrashStorageKey];
    const parsed = parseBookmarkTrash(raw, now, retentionDays);
    if (Array.isArray(raw) && parsed.length !== raw.length) {
      await storage.set({ [bookmarkTrashStorageKey]: parsed }).catch(() => {});
    }
    return parsed;
  });
}

export function collectBookmarkTreeEntries(
  node: chrome.bookmarks.BookmarkTreeNode,
  fallbackParentTitle = '',
): BookmarkTrashInput[] {
  const entries: BookmarkTrashInput[] = [];
  function walk(current: chrome.bookmarks.BookmarkTreeNode, parentId: string, parentTitle: string) {
    if (current.url !== undefined) {
      const parsed = webUrl(current.url);
      if (!parsed) return;
      entries.push({
        id: current.id,
        parentId: current.parentId ?? parentId,
        parentTitle,
        index: current.index ?? 0,
        title: current.title || parsed.href,
        url: parsed.href,
        dateAdded: current.dateAdded,
      });
      return;
    }
    const nextTitle = current.title || parentTitle;
    for (const child of current.children ?? []) {
      walk(child, current.id, nextTitle);
    }
  }
  walk(node, node.parentId ?? '1', fallbackParentTitle);
  return entries;
}

export async function recordTrashedBookmarks(
  inputs: BookmarkTrashInput[],
  now = Date.now(),
): Promise<TrashedBookmark[]> {
  const storage = localStorageArea();
  const created: TrashedBookmark[] = [];
  for (const input of inputs) {
    const parsed = webUrl(input.url);
    if (!parsed) continue;
    created.push({
      id: makeTrashId(now, input.id),
      originalId: input.id,
      parentId: input.parentId || '1',
      parentTitle: (input.parentTitle ?? '').trim(),
      index: Math.max(0, Math.floor(input.index ?? 0)),
      title: input.title.trim() || parsed.href,
      url: parsed.href,
      domain: parsed.hostname.replace(/^www\./, ''),
      dateAdded: input.dateAdded,
      deletedAt: now,
    });
  }
  if (!created.length || !storage) return created;
  await withTrashLock(async () => {
    const result = await storage.get(bookmarkTrashStorageKey).catch(() => undefined);
    if (!result) return;
    const existing = parseBookmarkTrash(result[bookmarkTrashStorageKey], now);
    const next = [...created, ...existing].slice(0, maxTrashedBookmarks);
    await storage.set({ [bookmarkTrashStorageKey]: next }).catch(() => {});
  });
  return created;
}

export async function removeTrashedBookmark(id: string): Promise<void> {
  await removeTrashedBookmarks([id]);
}

export async function removeTrashedBookmarks(ids: string[]): Promise<void> {
  if (!ids.length) return;
  const storage = localStorageArea();
  if (!storage) return;
  const selected = new Set(ids);
  await withTrashLock(async () => {
    const result = await storage.get(bookmarkTrashStorageKey).catch(() => undefined);
    const raw = result?.[bookmarkTrashStorageKey];
    if (!Array.isArray(raw)) return;
    const next = parseBookmarkTrash(raw).filter(entry => !selected.has(entry.id));
    if (next.length === raw.length) return;
    await storage.set({ [bookmarkTrashStorageKey]: next }).catch(() => {});
  });
}

export async function clearTrashedBookmarks(): Promise<void> {
  const storage = localStorageArea();
  if (!storage) return;
  await withTrashLock(() => storage.set({ [bookmarkTrashStorageKey]: [] }).catch(() => {}));
}

async function resolveRestoreParentId(preferredParentId: string, fallbackBarId?: string): Promise<string> {
  if (preferredParentId) {
    const [folder] = await chrome.bookmarks.get(preferredParentId).catch(() => []);
    if (folder && folder.url === undefined && !folder.unmodifiable) return folder.id;
  }
  if (fallbackBarId) return fallbackBarId;
  const tree = await chrome.bookmarks.getTree().catch(() => []);
  const roots = tree.flatMap(root => root.children ?? []);
  const bar = roots.find(root => root.folderType === 'bookmarks-bar')
    ?? roots.find(root => root.id === '1')
    ?? roots.find(root => root.url === undefined && !root.unmodifiable);
  return bar?.id ?? '1';
}

export async function restoreTrashedBookmark(
  id: string,
  fallbackBarId?: string,
): Promise<chrome.bookmarks.BookmarkTreeNode> {
  const existing = await listTrashedBookmarks();
  const entry = existing.find(item => item.id === id);
  if (!entry) throw new Error('BOOKMARK_NOT_IN_TRASH');
  const parentId = await resolveRestoreParentId(entry.parentId, fallbackBarId);
  let created: chrome.bookmarks.BookmarkTreeNode;
  if (parentId === entry.parentId) {
    try {
      const children = await chrome.bookmarks.getChildren(parentId).catch(() => undefined);
      const boundedIndex = children ? Math.min(entry.index, children.length) : undefined;
      created = await chrome.bookmarks.create({
        parentId,
        title: entry.title,
        url: entry.url,
        ...(boundedIndex === undefined ? {} : { index: boundedIndex }),
      });
    } catch {
      created = await chrome.bookmarks.create({ parentId, title: entry.title, url: entry.url });
    }
  } else {
    created = await chrome.bookmarks.create({ parentId, title: entry.title, url: entry.url });
  }
  await removeTrashedBookmark(id);
  return created;
}

export async function trashBrowserBookmark(
  bookmark: BookmarkTrashInput,
  now = Date.now(),
): Promise<TrashedBookmark | undefined> {
  const [recorded] = await recordTrashedBookmarks([bookmark], now);
  try {
    await chrome.bookmarks.remove(bookmark.id);
    return recorded;
  } catch (error) {
    if (recorded) await removeTrashedBookmark(recorded.id).catch(() => {});
    throw error;
  }
}

export async function trashBrowserBookmarkFolder(
  folderId: string,
  now = Date.now(),
): Promise<TrashedBookmark[]> {
  const [subtree] = await chrome.bookmarks.getSubTree(folderId);
  if (!subtree || subtree.url !== undefined || !subtree.parentId || subtree.parentId === '0'
    || subtree.folderType || subtree.unmodifiable) {
    throw new Error('BOOKMARK_FOLDER_UNAVAILABLE');
  }
  const entries = collectBookmarkTreeEntries(subtree, subtree.title);
  const recorded = entries.length ? await recordTrashedBookmarks(entries, now) : [];
  try {
    await chrome.bookmarks.removeTree(folderId);
    return recorded;
  } catch (error) {
    await removeTrashedBookmarks(recorded.map(item => item.id)).catch(() => {});
    throw error;
  }
}
