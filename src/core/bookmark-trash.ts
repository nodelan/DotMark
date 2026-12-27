import { getPrivateBookmarkFolderIds, isBookmarkFolderPrivate, setPrivateBookmarkFolder } from './ai/privacy-folders';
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
  isPrivate?: boolean;
}

export interface BookmarkTrashInput {
  id: string; parentId: string; parentTitle?: string; index?: number; title: string; url: string; dateAdded?: number;
  isPrivate?: boolean;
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
    return parseBookmarkTrash(raw, now, retentionDays);
  });
}

export async function pruneTrashedBookmarks(retentionDays = 30, now = Date.now()): Promise<number> {
  const storage = localStorageArea();
  if (!storage) return 0;
  return withTrashLock(async () => {
    const { raw, ok } = await readRawTrash(storage);
    if (!ok || !Array.isArray(raw)) return 0;
    const parsed = parseBookmarkTrash(raw, now, retentionDays);
    const removed = raw.length - parsed.length;
    if (removed > 0) await writeTrash(storage, parsed);
    return removed;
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

async function recordTrashedBookmarksWithEvicted(
  inputs: BookmarkTrashInput[],
  now = Date.now(),
): Promise<{ created: TrashedBookmark[]; evicted: TrashedBookmark[] }> {
  const created = inputs.flatMap(input => {
    const parsed = webUrl(input.url);
    return parsed ? [{
      id: `bm-${now}-${input.id}-${createUuid().slice(0, 8)}`, originalId: input.id,
      parentId: input.parentId || '1', parentTitle: (input.parentTitle ?? '').trim(),
      index: Math.max(0, Math.floor(input.index ?? 0)), title: input.title.trim() || parsed.href,
      url: parsed.href, domain: parsed.hostname.replace(/^www\./, ''), dateAdded: input.dateAdded, deletedAt: now,
      ...(input.isPrivate ? { isPrivate: true } : {}),
    }] : [];
  });
  const storage = localStorageArea();
  if (!created.length || !storage) return { created, evicted: [] };
  const createdIds = new Set(created.map(entry => entry.id));
  let evicted: TrashedBookmark[] = [];
  await withTrashLock(async () => {
    const { raw, ok } = await readRawTrash(storage);
    // Preserve entries across user-configured retention windows (up to 90d); pruneTrashedBookmarks handles age pruning.
    if (!ok) return;
    const combined = [...created, ...normalizeValidTrash(raw)].sort((a, b) => b.deletedAt - a.deletedAt);
    const next = combined.slice(0, maxTrashedBookmarks);
    evicted = combined.slice(maxTrashedBookmarks).filter(entry => !createdIds.has(entry.id));
    await writeTrash(storage, next);
  });
  return { created, evicted };
}

export async function recordTrashedBookmarks(inputs: BookmarkTrashInput[], now = Date.now()): Promise<TrashedBookmark[]> {
  return (await recordTrashedBookmarksWithEvicted(inputs, now)).created;
}

async function rollbackRecordedTrash(ids: string[], evicted: TrashedBookmark[]): Promise<void> {
  const storage = localStorageArea();
  if ((!ids.length && !evicted.length) || !storage) return;
  const selected = new Set(ids);
  await withTrashLock(async () => {
    const { raw, ok } = await readRawTrash(storage);
    if (!ok || !Array.isArray(raw)) return;
    const kept = normalizeValidTrash(raw).filter(entry => !selected.has(entry.id));
    const keptIds = new Set(kept.map(entry => entry.id));
    for (const entry of evicted) {
      if (!selected.has(entry.id) && !keptIds.has(entry.id)) {
        kept.push(entry);
        keptIds.add(entry.id);
      }
    }
    const next = kept.sort((a, b) => b.deletedAt - a.deletedAt).slice(0, maxTrashedBookmarks);
    await writeTrash(storage, next);
  });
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

async function resolveFallbackBarId(fallbackBarId?: string): Promise<string> {
  if (fallbackBarId && fallbackBarId !== '0') return fallbackBarId;
  const roots = (await chrome.bookmarks.getTree().catch(() => [])).flatMap(root => root.children ?? []);
  return (findBookmarksBarNode(roots) ?? roots.find(root => root.url === undefined && !root.unmodifiable))?.id ?? '1';
}

async function resolveExistingFolderId(
  preferredParentId: string,
  existingFolderCache?: Map<string, string | null>,
): Promise<string | undefined> {
  if (!preferredParentId || preferredParentId === '0') return undefined;
  if (existingFolderCache?.has(preferredParentId)) {
    return existingFolderCache.get(preferredParentId) ?? undefined;
  }
  const [folder] = await chrome.bookmarks.get(preferredParentId).catch(() => []);
  if (folder && folder.id !== '0' && folder.url === undefined && !folder.unmodifiable) {
    existingFolderCache?.set(preferredParentId, folder.id);
    return folder.id;
  }
  existingFolderCache?.set(preferredParentId, null);
  return undefined;
}

async function resolveRestoreParentId(
  entry: Pick<TrashedBookmark, 'parentId' | 'parentTitle' | 'isPrivate'>,
  getFallbackBar: () => Promise<string>,
  existingFolderCache: Map<string, string | null>,
  privateRecoveryCache: Map<string, string>,
): Promise<string> {
  const existing = await resolveExistingFolderId(entry.parentId, existingFolderCache);
  if (existing) return existing;

  const fallback = await getFallbackBar();
  if (!entry.isPrivate) return fallback;

  // Never drop a private trashed bookmark onto the public Bookmarks Bar when its original folder was deleted:
  // recreate a dedicated recovery folder and register it as private BEFORE creating bookmarks inside it.
  const recoveryKey = entry.parentId || entry.parentTitle.trim() || '__private_restored__';
  const cachedRecoveryId = privateRecoveryCache.get(recoveryKey);
  if (cachedRecoveryId) return cachedRecoveryId;

  const folderTitle = entry.parentTitle.trim() || 'Private (Restored)';
  const createdFolder = await chrome.bookmarks.create({ parentId: fallback, title: folderTitle });
  try {
    await setPrivateBookmarkFolder(createdFolder.id, true);
  } catch (error) {
    await (typeof chrome.bookmarks.removeTree === 'function'
      ? chrome.bookmarks.removeTree(createdFolder.id)
      : chrome.bookmarks.remove(createdFolder.id)).catch(() => {});
    throw error;
  }
  privateRecoveryCache.set(recoveryKey, createdFolder.id);
  return createdFolder.id;
}

export async function restoreTrashedBookmarks(ids: string[], fallbackBarId?: string): Promise<chrome.bookmarks.BookmarkTreeNode[]> {
  const uniqueIds = [...new Set(ids)];
  if (!uniqueIds.length) return [];
  const storage = localStorageArea();
  if (!storage) throw new Error('BOOKMARK_NOT_IN_TRASH');
  return withTrashLock(async () => {
    const existing = normalizeValidTrash((await readRawTrash(storage)).raw);
    const byId = new Map(existing.map(item => [item.id, item]));
    const targets = uniqueIds.flatMap(id => {
      const entry = byId.get(id);
      return entry ? [entry] : [];
    });
    if (!targets.length) throw new Error('BOOKMARK_NOT_IN_TRASH');

    let fallbackPromise: Promise<string> | undefined;
    const getFallbackBar = () => (fallbackPromise ??= resolveFallbackBarId(fallbackBarId));
    const existingFolderCache = new Map<string, string | null>();
    const privateRecoveryCache = new Map<string, string>();
    const childCountCache = new Map<string, number | undefined>();
    const createdNodes: chrome.bookmarks.BookmarkTreeNode[] = [];
    const restoredIds = new Set<string>();

    try {
      for (const entry of targets) {
        const parentId = await resolveRestoreParentId(entry, getFallbackBar, existingFolderCache, privateRecoveryCache);
        const base = { parentId, title: entry.title, url: entry.url };
        let created: chrome.bookmarks.BookmarkTreeNode;
        if (parentId === entry.parentId) {
          let childCount: number | undefined;
          if (childCountCache.has(parentId)) {
            childCount = childCountCache.get(parentId);
          } else {
            const children = await chrome.bookmarks.getChildren(parentId).catch(() => undefined);
            childCount = children?.length;
            childCountCache.set(parentId, childCount);
          }
          const index = childCount !== undefined ? Math.min(entry.index, childCount) : undefined;
          created = await chrome.bookmarks.create(index === undefined ? base : { ...base, index })
            .catch(() => chrome.bookmarks.create(base));
          if (childCount !== undefined) childCountCache.set(parentId, childCount + 1);
        } else {
          created = await chrome.bookmarks.create(base);
        }
        createdNodes.push(created);
        restoredIds.add(entry.id);
      }
    } finally {
      if (restoredIds.size > 0) {
        await writeTrash(storage, existing.filter(item => !restoredIds.has(item.id)));
      }
    }
    return createdNodes;
  });
}

export async function restoreTrashedBookmark(id: string, fallbackBarId?: string): Promise<chrome.bookmarks.BookmarkTreeNode> {
  const [created] = await restoreTrashedBookmarks([id], fallbackBarId);
  if (!created) throw new Error('BOOKMARK_NOT_IN_TRASH');
  return created;
}

async function recordAndRemove(inputs: BookmarkTrashInput[], now: number, removeOp: () => Promise<void>): Promise<TrashedBookmark[]> {
  const { created: recorded, evicted } = inputs.length
    ? await recordTrashedBookmarksWithEvicted(inputs, now)
    : { created: [], evicted: [] };
  try {
    await removeOp();
    return recorded;
  } catch (error) {
    if (recorded.length || evicted.length) {
      await rollbackRecordedTrash(recorded.map(item => item.id), evicted).catch(() => {});
    }
    throw error;
  }
}

async function resolvePrivateBookmarkFolderSet(): Promise<ReadonlySet<string>> {
  // Fail closed on IndexedDB errors (never silently treat private folders as public).
  const ids = await getPrivateBookmarkFolderIds();
  return new Set(ids);
}

const MAX_ANCESTOR_HOPS = 64;

async function isChromeFolderPrivate(folderId: string, privateFolderIds: ReadonlySet<string>): Promise<boolean> {
  if (!folderId || privateFolderIds.size === 0) return false;
  if (privateFolderIds.has(folderId)) return true;
  const bookmarksApi = typeof chrome !== 'undefined' ? chrome.bookmarks : undefined;
  if (!bookmarksApi) return true; // Fail closed when private folders exist but bookmarks API is unavailable.

  // Prefer O(depth) upward ancestor walk via chrome.bookmarks.get() instead of serializing the full tree.
  if (typeof bookmarksApi.get === 'function') {
    const visited = new Set<string>();
    let cursor: string | undefined = folderId;
    let hops = 0;
    try {
      while (cursor && cursor !== '0' && !visited.has(cursor) && hops < MAX_ANCESTOR_HOPS) {
        visited.add(cursor);
        hops += 1;
        if (privateFolderIds.has(cursor)) return true;
        const nodes: chrome.bookmarks.BookmarkTreeNode[] = await bookmarksApi.get(cursor);
        const node = nodes[0];
        if (!node) break;
        cursor = node.parentId;
      }
      return false;
    } catch {
      // Fall back to getTree() if get() is a minimal stub or fails on a missing node.
    }
  }

  if (typeof bookmarksApi.getTree === 'function') {
    try {
      const tree = await bookmarksApi.getTree();
      const roots = tree.flatMap(root => root.children ?? []);
      return isBookmarkFolderPrivate(roots, folderId, privateFolderIds);
    } catch {
      return true; // Fail closed when hierarchy cannot be verified while private folders exist.
    }
  }
  return true;
}

export const trashBrowserBookmark = async (bookmark: BookmarkTrashInput, now = Date.now()): Promise<TrashedBookmark | undefined> => {
  let enriched = bookmark;
  if (!bookmark.isPrivate) {
    const privateIds = await resolvePrivateBookmarkFolderSet();
    if (await isChromeFolderPrivate(bookmark.parentId, privateIds)) {
      enriched = { ...bookmark, isPrivate: true };
    }
  }
  return (await recordAndRemove([enriched], now, () => chrome.bookmarks.remove(bookmark.id)))[0];
};

export async function trashBrowserBookmarkFolder(folderId: string, now = Date.now()): Promise<TrashedBookmark[]> {
  const [subtree] = await chrome.bookmarks.getSubTree(folderId);
  if (!subtree || subtree.url !== undefined || !subtree.parentId || subtree.parentId === '0' || subtree.folderType || subtree.unmodifiable) {
    throw new Error('BOOKMARK_FOLDER_UNAVAILABLE');
  }
  const privateIds = await resolvePrivateBookmarkFolderSet();
  const rootPrivate = await isChromeFolderPrivate(folderId, privateIds);
  const rawEntries = collectBookmarkTreeEntries(subtree, subtree.title);
  const entries = rootPrivate
    ? rawEntries.map(entry => ({ ...entry, isPrivate: true }))
    : rawEntries.map(entry => (
      privateIds.size > 0 && isBookmarkFolderPrivate([subtree], entry.parentId, privateIds)
        ? { ...entry, isPrivate: true }
        : entry
    ));
  return recordAndRemove(entries, now, () => chrome.bookmarks.removeTree(folderId));
}
