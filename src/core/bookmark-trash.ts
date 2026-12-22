import { webUrl } from './db/library';
import { asNumber, asRecord, createCrossTabMutex, createUuid, DAY_MS, findBookmarksBarNode } from './sync/shared';

const maxTrashedBookmarks = 500;
export const bookmarkTrashStorageKey = 'dotmark.bookmark-trash';
export const bookmarkTrashRetentionMs = 30 * DAY_MS;
const withTrashLock = createCrossTabMutex(bookmarkTrashStorageKey);
const localStorageArea = () => (typeof chrome !== 'undefined' ? chrome.storage?.local : undefined);

export interface TrashedBookmark {
  id: string; originalId: string; parentId: string; parentTitle: string;
  index: number; title: string; url: string; domain: string; dateAdded?: number; deletedAt: number;
}

export interface BookmarkTrashInput {
  id: string; parentId: string; parentTitle?: string; index?: number; title: string; url: string; dateAdded?: number;
}

const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

function isTrashedBookmark(value: unknown): value is TrashedBookmark {
  const c = asRecord(value);
  const index = asNumber(c?.index);
  return Boolean(c && isNonEmptyString(c.id) && isNonEmptyString(c.originalId) && isNonEmptyString(c.parentId)
    && typeof c.parentTitle === 'string' && index !== undefined && index >= 0
    && typeof c.title === 'string' && typeof c.url === 'string' && webUrl(c.url)
    && typeof c.domain === 'string' && (c.dateAdded === undefined || asNumber(c.dateAdded) !== undefined)
    && asNumber(c.deletedAt) !== undefined);
}

const normalizeValidTrash = (value: unknown): TrashedBookmark[] =>
  Array.isArray(value) ? value.filter(isTrashedBookmark).sort((a, b) => b.deletedAt - a.deletedAt).slice(0, maxTrashedBookmarks) : [];

export const parseBookmarkTrash = (value: unknown, now = Date.now(), retentionDays = 30): TrashedBookmark[] =>
  normalizeValidTrash(value).filter(item => item.deletedAt >= now - Math.max(1, retentionDays) * DAY_MS);

async function readRawTrash(storage: chrome.storage.StorageArea): Promise<{ raw: unknown; ok: boolean }> {
  const result = await storage.get(bookmarkTrashStorageKey).catch(() => undefined);
  return result ? { raw: result[bookmarkTrashStorageKey], ok: true } : { raw: undefined, ok: false };
}

const writeTrash = (storage: chrome.storage.StorageArea, entries: TrashedBookmark[]): Promise<void> =>
  storage.set({ [bookmarkTrashStorageKey]: entries }).catch(() => {});

export async function listTrashedBookmarks(now = Date.now(), retentionDays = 30): Promise<TrashedBookmark[]> {
  const storage = localStorageArea();
  if (!storage) return [];
  return withTrashLock(async () => {
    const { raw } = await readRawTrash(storage);
    const parsed = parseBookmarkTrash(raw, now, retentionDays);
    if (Array.isArray(raw) && parsed.length !== raw.length) await writeTrash(storage, parsed);
    return parsed;
  });
}

export function collectBookmarkTreeEntries(node: chrome.bookmarks.BookmarkTreeNode, fallbackParentTitle = ''): BookmarkTrashInput[] {
  const entries: BookmarkTrashInput[] = [];
  const walk = (current: chrome.bookmarks.BookmarkTreeNode, parentId: string, parentTitle: string) => {
    if (current.url !== undefined) {
      const parsed = webUrl(current.url);
      if (parsed) {
        entries.push({
          id: current.id, parentId: current.parentId ?? parentId, parentTitle,
          index: current.index ?? 0, title: current.title || parsed.href, url: parsed.href, dateAdded: current.dateAdded,
        });
      }
      return;
    }
    const nextTitle = current.title || parentTitle;
    for (const child of current.children ?? []) walk(child, current.id, nextTitle);
  };
  walk(node, node.parentId ?? '1', fallbackParentTitle);
  return entries;
}

export async function recordTrashedBookmarks(inputs: BookmarkTrashInput[], now = Date.now()): Promise<TrashedBookmark[]> {
  const created = inputs.flatMap(input => {
    const parsed = webUrl(input.url);
    return parsed ? [{
      id: `bm-${now}-${input.id}-${createUuid().slice(0, 8)}`, originalId: input.id,
      parentId: input.parentId || '1', parentTitle: (input.parentTitle ?? '').trim(),
      index: Math.max(0, Math.floor(input.index ?? 0)), title: input.title.trim() || parsed.href,
      url: parsed.href, domain: parsed.hostname.replace(/^www\./, ''), dateAdded: input.dateAdded, deletedAt: now,
    }] : [];
  });
  const storage = localStorageArea();
  if (!created.length || !storage) return created;
  await withTrashLock(async () => {
    const { raw, ok } = await readRawTrash(storage);
    // Preserve entries across user-configured retention windows (up to 90d); listTrashedBookmarks handles age pruning.
    if (ok) await writeTrash(storage, [...created, ...normalizeValidTrash(raw)].slice(0, maxTrashedBookmarks));
  });
  return created;
}

export const removeTrashedBookmark = (id: string): Promise<void> => removeTrashedBookmarks([id]);

export async function removeTrashedBookmarks(ids: string[]): Promise<void> {
  const storage = localStorageArea();
  if (!ids.length || !storage) return;
  const selected = new Set(ids);
  await withTrashLock(async () => {
    const { raw } = await readRawTrash(storage);
    if (!Array.isArray(raw)) return;
    const next = normalizeValidTrash(raw).filter(entry => !selected.has(entry.id));
    if (next.length !== raw.length) await writeTrash(storage, next);
  });
}

export async function clearTrashedBookmarks(): Promise<void> {
  const storage = localStorageArea();
  if (storage) await withTrashLock(() => writeTrash(storage, []));
}

async function resolveRestoreParentId(preferredParentId: string, fallbackBarId?: string): Promise<string> {
  if (preferredParentId && preferredParentId !== '0') {
    const [folder] = await chrome.bookmarks.get(preferredParentId).catch(() => []);
    if (folder && folder.id !== '0' && folder.url === undefined && !folder.unmodifiable) return folder.id;
  }
  if (fallbackBarId && fallbackBarId !== '0') return fallbackBarId;
  const roots = (await chrome.bookmarks.getTree().catch(() => [])).flatMap(root => root.children ?? []);
  return (findBookmarksBarNode(roots) ?? roots.find(root => root.url === undefined && !root.unmodifiable))?.id ?? '1';
}

export async function restoreTrashedBookmark(id: string, fallbackBarId?: string): Promise<chrome.bookmarks.BookmarkTreeNode> {
  const storage = localStorageArea();
  if (!storage) throw new Error('BOOKMARK_NOT_IN_TRASH');
  return withTrashLock(async () => {
    const existing = normalizeValidTrash((await readRawTrash(storage)).raw);
    const entry = existing.find(item => item.id === id);
    if (!entry) throw new Error('BOOKMARK_NOT_IN_TRASH');
    const parentId = await resolveRestoreParentId(entry.parentId, fallbackBarId);
    const base = { parentId, title: entry.title, url: entry.url };
    let created: chrome.bookmarks.BookmarkTreeNode;
    if (parentId === entry.parentId) {
      const children = await chrome.bookmarks.getChildren(parentId).catch(() => undefined);
      const index = children ? Math.min(entry.index, children.length) : undefined;
      created = await chrome.bookmarks.create(index === undefined ? base : { ...base, index })
        .catch(() => chrome.bookmarks.create(base));
    } else {
      created = await chrome.bookmarks.create(base);
    }
    await writeTrash(storage, existing.filter(item => item.id !== id));
    return created;
  });
}

async function recordAndRemove(inputs: BookmarkTrashInput[], now: number, removeOp: () => Promise<void>): Promise<TrashedBookmark[]> {
  const recorded = inputs.length ? await recordTrashedBookmarks(inputs, now) : [];
  try {
    await removeOp();
    return recorded;
  } catch (error) {
    if (recorded.length) await removeTrashedBookmarks(recorded.map(item => item.id)).catch(() => {});
    throw error;
  }
}

export const trashBrowserBookmark = async (bookmark: BookmarkTrashInput, now = Date.now()): Promise<TrashedBookmark | undefined> =>
  (await recordAndRemove([bookmark], now, () => chrome.bookmarks.remove(bookmark.id)))[0];

export async function trashBrowserBookmarkFolder(folderId: string, now = Date.now()): Promise<TrashedBookmark[]> {
  const [subtree] = await chrome.bookmarks.getSubTree(folderId);
  if (!subtree || subtree.url !== undefined || !subtree.parentId || subtree.parentId === '0' || subtree.folderType || subtree.unmodifiable) {
    throw new Error('BOOKMARK_FOLDER_UNAVAILABLE');
  }
  return recordAndRemove(collectBookmarkTreeEntries(subtree, subtree.title), now, () => chrome.bookmarks.removeTree(folderId));
}
