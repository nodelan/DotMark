import {
  deleteLocalHandle, getDeviceId, getLocalHandle, readJsonLocalHandle, setLocalHandle, webUrl, writeJsonLocalHandle,
} from '../db/library';
import { canonicalKey } from '../lateron/url';
import { BOOKMARK_SYNC_LOCK_NAME } from './bookmark-changelog';
import {
  BOOKMARK_ROOT_KEYS, buildBookmarkHtml, hasNodesInBookmarkTree, normalizeBookmarkTitle,
  normalizeFolderSegment, parseBookmarkHtmlTree, positiveTime,
} from './bookmark-html';
import { bumpLocalBookmarksEpoch } from './remote-auto-sync-client';
import {
  asNumber, asRecord, asString, compareCodeUnits, createCrossTabMutex, createUuid, DAY_MS, DEVICE_ID_HANDLE_ID,
  finiteTime, nullableFiniteTime, parseNonNegativeId, pushGrouped,
} from './shared';
import type {
  BookmarkRootKey, BookmarkSnapshotNode, BookmarkStoreMergeResult, BookmarkTreeSnapshot,
  LocalBookmarkBackupInfo, LocalBookmarkEntry, LocalBookmarkImportInput, LocalBookmarkMergeResult,
  LocalBookmarkReplaceResult, LocalBookmarksStore,
} from './types';

export { DEVICE_ID_HANDLE_ID };

const LOCAL_BOOKMARKS_STORE_ID = 'local-bookmarks-store';
const LOCAL_BOOKMARKS_BACKUP_HTML_ID = 'local-bookmarks-backup-html';
const BOOKMARK_TOMBSTONE_TTL_MS = 30 * DAY_MS;
const BOOKMARK_STORE_SCHEMA_VERSION = 2;

const withBookmarkStoreLock = createCrossTabMutex(BOOKMARK_SYNC_LOCK_NAME);

export const getBookmarkSyncDeviceId = (): Promise<string> => getDeviceId();

export function projectBookmarkUrl(rawUrl: unknown): { url: string; key: string } | undefined {
  const valid = typeof rawUrl === 'string' ? webUrl(rawUrl) : undefined;
  const key = valid ? canonicalKey(valid.href) : '';
  return valid && key ? { url: valid.href, key } : undefined;
}

export const countActiveBookmarks = (bookmarks: readonly LocalBookmarkEntry[]): number =>
  bookmarks.reduce((count, entry) => count + Number(entry.deletedAt === null), 0);

export const normalizeRootFolder = (value: unknown): BookmarkRootKey | undefined =>
  value === 'bookmarks-bar' || value === 'other' || value === 'mobile' ? value : undefined;

export function normalizeFolderPath(folderPath: unknown): string[] {
  if (!Array.isArray(folderPath)) return [];
  const result: string[] = [];
  for (const segment of folderPath) {
    const cleaned = normalizeFolderSegment(segment);
    if (cleaned) result.push(cleaned);
    if (result.length >= 10) break;
  }
  return result;
}

const pathKey = (folderPath: string[]): string => folderPath.map(s => s.toLocaleLowerCase()).join('\0');
export const fullFolderKey = (rootFolder: BookmarkRootKey, folderPath: string[]): string =>
  `${rootFolder}\0${pathKey(folderPath)}`;
export const locationKey = (canonical: string, rootFolder: BookmarkRootKey | undefined, folderPath: string[]): string =>
  `${canonical}\0${rootFolder ?? ''}\0${pathKey(folderPath)}`;
export const syncHash = (title: string, url: string, rootFolder: BookmarkRootKey, folderPath: string[]): string =>
  JSON.stringify([title, url, rootFolder, folderPath.map(s => s.toLocaleLowerCase())]);

const entryEffectiveTimestamp = (entry: Pick<LocalBookmarkEntry, 'updatedAt' | 'deletedAt'>): number =>
  Math.max(entry.updatedAt, entry.deletedAt ?? 0);

// Deterministic LWW comparison for multi-device convergence:
// effectiveTime -> syncVersion -> tombstone wins tie -> updatedBy -> id.
export const compareEntryRecency = (a: LocalBookmarkEntry, b: LocalBookmarkEntry): number =>
  (entryEffectiveTimestamp(a) - entryEffectiveTimestamp(b))
  || ((a.syncVersion ?? 0) - (b.syncVersion ?? 0))
  || (Number(a.deletedAt !== null) - Number(b.deletedAt !== null))
  || compareCodeUnits(a.updatedBy ?? '', b.updatedBy ?? '')
  || compareCodeUnits(a.id, b.id);

const trimmedString = (value: unknown, maxLen?: number): string | undefined => {
  const trimmed = asString(value)?.trim();
  return trimmed ? (maxLen ? trimmed.slice(0, maxLen) : trimmed) : undefined;
};

export function sanitizeLocalEntry(raw: unknown, fallbackUpdatedAt?: number): LocalBookmarkEntry | undefined {
  const record = asRecord(raw);
  const projected = projectBookmarkUrl(record?.url);
  if (!record || !projected) return undefined;
  const addedAt = finiteTime(record.addedAt, fallbackUpdatedAt ?? Date.now());
  const deletedAt = nullableFiniteTime(record.deletedAt);
  const rootFolder = normalizeRootFolder(record.rootFolder);
  const updatedBy = trimmedString(record.updatedBy, 80);
  const syncVersion = parseNonNegativeId(record.syncVersion);
  const lastSyncedVersion = parseNonNegativeId(record.lastSyncedVersion);
  const chromeBookmarkId = trimmedString(record.chromeBookmarkId);
  return {
    id: trimmedString(record.id) ?? createUuid(),
    title: normalizeBookmarkTitle(record.title, projected.url),
    url: projected.url,
    canonicalKey: projected.key,
    ...(rootFolder ? { rootFolder } : {}),
    folderPath: normalizeFolderPath(record.folderPath),
    addedAt,
    updatedAt: Math.max(finiteTime(record.updatedAt, fallbackUpdatedAt ?? addedAt), deletedAt ?? 0),
    deletedAt,
    ...(updatedBy ? { updatedBy } : {}),
    ...(syncVersion !== undefined ? { syncVersion } : {}),
    ...(lastSyncedVersion !== undefined ? { lastSyncedVersion } : {}),
    ...(record.isPrivate === true ? { isPrivate: true } : {}),
    ...(chromeBookmarkId ? { chromeBookmarkId } : {}),
  };
}

function sanitizeSnapshotNodes(raw: unknown, depth = 0): BookmarkSnapshotNode[] {
  if (!Array.isArray(raw) || depth > 12) return [];
  const result: BookmarkSnapshotNode[] = [];
  for (const item of raw) {
    const record = asRecord(item);
    if (!record) continue;
    const addedAt = positiveTime(record.addedAt);
    if (record.kind === 'folder') {
      const title = normalizeFolderSegment(record.title);
      const children = sanitizeSnapshotNodes(record.children, depth + 1);
      if (!title) result.push(...children);
      else result.push({ kind: 'folder', title, ...(addedAt ? { addedAt } : {}), children });
    } else if (record.kind === 'bookmark') {
      const projected = projectBookmarkUrl(record.url);
      if (projected) {
        result.push({
          kind: 'bookmark', title: normalizeBookmarkTitle(record.title, projected.url),
          url: projected.url, ...(addedAt ? { addedAt } : {}),
        });
      }
    }
  }
  return result;
}

function sanitizeBookmarkTreeSnapshot(raw: unknown): BookmarkTreeSnapshot | undefined {
  const source = asRecord(asRecord(raw)?.roots);
  if (!source) return undefined;
  const roots: Partial<Record<BookmarkRootKey, BookmarkSnapshotNode[]>> = {};
  for (const key of BOOKMARK_ROOT_KEYS) {
    const sanitized = sanitizeSnapshotNodes(source[key], 0);
    if (sanitized.length) roots[key] = sanitized;
  }
  return hasNodesInBookmarkTree({ roots }) ? { roots } : undefined;
}

const sanitizeEntries = (raw: unknown, fallbackTime?: number): LocalBookmarkEntry[] =>
  Array.isArray(raw)
    ? raw.map(item => sanitizeLocalEntry(item, fallbackTime)).filter((e): e is LocalBookmarkEntry => Boolean(e))
    : [];

function isTrustedLocalEntry(raw: unknown): raw is LocalBookmarkEntry {
  if (!raw || typeof raw !== 'object') return false;
  const e = raw as Record<string, unknown>;
  return typeof e.id === 'string' && e.id.length > 0
    && typeof e.title === 'string'
    && typeof e.url === 'string' && e.url.length > 0
    && typeof e.canonicalKey === 'string' && e.canonicalKey.length > 0
    && Array.isArray(e.folderPath)
    && typeof e.addedAt === 'number' && Number.isFinite(e.addedAt)
    && typeof e.updatedAt === 'number' && Number.isFinite(e.updatedAt)
    && (e.deletedAt === null || (typeof e.deletedAt === 'number' && Number.isFinite(e.deletedAt)));
}

function loadTrustedEntries(raw: unknown, fallbackTime?: number): LocalBookmarkEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: LocalBookmarkEntry[] = [];
  for (const item of raw) {
    if (isTrustedLocalEntry(item)) out.push(item);
    else {
      const sanitized = sanitizeLocalEntry(item, fallbackTime);
      if (sanitized) out.push(sanitized);
    }
  }
  return out;
}

export async function getLocalBookmarksStore(): Promise<LocalBookmarksStore> {
  const parsed = await readJsonLocalHandle<unknown>(LOCAL_BOOKMARKS_STORE_ID);
  const record = asRecord(parsed);
  if (record) {
    const updatedAt = asNumber(record.updatedAt) ?? 0;
    const deviceId = trimmedString(record.deviceId);
    const trusted = record.schemaVersion === BOOKMARK_STORE_SCHEMA_VERSION;
    const structure = trusted
      ? (hasNodesInBookmarkTree(record.structure as BookmarkTreeSnapshot | undefined) ? record.structure as BookmarkTreeSnapshot : undefined)
      : sanitizeBookmarkTreeSnapshot(record.structure);
    return {
      updatedAt,
      ...(deviceId ? { deviceId } : {}),
      bookmarks: trusted ? loadTrustedEntries(record.bookmarks, updatedAt || undefined) : sanitizeEntries(record.bookmarks, updatedAt || undefined),
      ...(structure ? { structure } : {}),
    };
  }
  const backupHtml = await getLocalHandle<string>(LOCAL_BOOKMARKS_BACKUP_HTML_ID);
  if (backupHtml) {
    try {
      const recovered = parseBookmarkHtmlTree(backupHtml);
      const structure = sanitizeBookmarkTreeSnapshot(recovered.tree);
      return { updatedAt: 0, bookmarks: sanitizeEntries(recovered.entries), ...(structure ? { structure } : {}), backupHtml };
    } catch {
      return { updatedAt: 0, bookmarks: [] };
    }
  }
  return { updatedAt: 0, bookmarks: [] };
}

export async function saveLocalBookmarksStore(
  store: LocalBookmarksStore,
  options: { now?: number; pruneTombstones?: boolean; skipSanitize?: boolean } = {},
): Promise<LocalBookmarksStore> {
  const now = options.now ?? Date.now();
  const deviceId = store.deviceId ?? await getBookmarkSyncDeviceId();
  const updatedAt = finiteTime(store.updatedAt, now);
  const cutoff = now - BOOKMARK_TOMBSTONE_TTL_MS;
  const rawEntries = options.skipSanitize ? loadTrustedEntries(store.bookmarks, updatedAt) : sanitizeEntries(store.bookmarks, updatedAt);
  const bookmarks = options.pruneTombstones
    ? rawEntries.filter(entry => entry.deletedAt === null || entry.deletedAt >= cutoff)
    : rawEntries;
  const structure = options.skipSanitize
    ? (hasNodesInBookmarkTree(store.structure) ? store.structure : undefined)
    : sanitizeBookmarkTreeSnapshot(store.structure);
  // Build backupHtml lazily on demand (getLocalBookmarksBackupHtml) rather than regenerating multi-MB HTML on every write.
  await Promise.all([
    writeJsonLocalHandle(LOCAL_BOOKMARKS_STORE_ID, {
      schemaVersion: BOOKMARK_STORE_SCHEMA_VERSION,
      updatedAt, deviceId, bookmarks, ...(structure ? { structure } : {}),
    }),
    deleteLocalHandle(LOCAL_BOOKMARKS_BACKUP_HTML_ID),
    bumpLocalBookmarksEpoch(),
  ]);
  return { updatedAt, deviceId, bookmarks, ...(structure ? { structure } : {}) };
}

export async function getLocalBookmarksBackupHtml(): Promise<string | undefined> {
  const existing = await getLocalHandle<string>(LOCAL_BOOKMARKS_BACKUP_HTML_ID);
  if (existing) return existing;
  const store = await getLocalBookmarksStore();
  const active = store.bookmarks.filter(entry => entry.deletedAt === null);
  if (!active.length && !hasNodesInBookmarkTree(store.structure)) return undefined;
  const html = buildBookmarkHtml(active, store.structure);
  await setLocalHandle(LOCAL_BOOKMARKS_BACKUP_HTML_ID, html).catch(() => {});
  return html;
}

export async function getLocalBookmarksBackupInfo(): Promise<LocalBookmarkBackupInfo> {
  const store = await getLocalBookmarksStore();
  const count = countActiveBookmarks(store.bookmarks);
  return { count, updatedAt: store.updatedAt, hasBackupFile: Boolean(store.backupHtml || count > 0 || hasNodesInBookmarkTree(store.structure)) };
}

async function mutateLocalBookmark(
  localId: string,
  now: number,
  buildNext: (existing: LocalBookmarkEntry, deviceId: string, nextAt: number) => LocalBookmarkEntry | undefined,
): Promise<LocalBookmarkEntry | undefined> {
  return withBookmarkStoreLock(async () => {
    const [store, deviceId] = await Promise.all([getLocalBookmarksStore(), getBookmarkSyncDeviceId()]);
    const index = store.bookmarks.findIndex(entry => entry.id === localId);
    if (index < 0) return undefined;
    const existing = store.bookmarks[index]!;
    const nextAt = Math.max(now, existing.updatedAt + 1);
    const next = buildNext(existing, deviceId, nextAt);
    if (!next || next === existing) return next;
    const bookmarks = [...store.bookmarks];
    bookmarks[index] = next;
    const storeUpdatedAt = Math.max(nextAt, store.updatedAt);
    // Drop cached tree snapshot when flat entry metadata changes so backupHtml stays strictly in sync.
    await saveLocalBookmarksStore({ updatedAt: storeUpdatedAt, deviceId, bookmarks }, { now: storeUpdatedAt, skipSanitize: true });
    return next;
  });
}

export const updateLocalBookmarkEntry = (
  localId: string,
  changes: Partial<Pick<LocalBookmarkEntry, 'title' | 'url' | 'rootFolder' | 'folderPath'>>,
  now = Date.now(),
): Promise<LocalBookmarkEntry | undefined> =>
  mutateLocalBookmark(localId, now, (existing, deviceId, nextAt) => {
    const projected = projectBookmarkUrl(changes.url ?? existing.url);
    if (!projected) return undefined;
    return {
      ...existing,
      url: projected.url,
      canonicalKey: projected.key,
      title: changes.title !== undefined ? normalizeBookmarkTitle(changes.title, projected.url) : existing.title,
      rootFolder: changes.rootFolder !== undefined ? normalizeRootFolder(changes.rootFolder) : existing.rootFolder,
      folderPath: changes.folderPath !== undefined ? normalizeFolderPath(changes.folderPath) : existing.folderPath,
      updatedAt: nextAt,
      deletedAt: null,
      updatedBy: deviceId,
      syncVersion: (existing.syncVersion ?? 0) + 1,
    };
  });

export const removeFromLocalBookmarksStore = (
  localId: string,
  now = Date.now(),
): Promise<LocalBookmarkEntry | undefined> =>
  mutateLocalBookmark(localId, now, (existing, deviceId, deletedAt) => (
    existing.deletedAt !== null ? existing : {
      ...existing, updatedAt: deletedAt, deletedAt, updatedBy: deviceId, syncVersion: (existing.syncVersion ?? 0) + 1,
    }
  ));

function normalizeImportItem(item: LocalBookmarkImportInput, fallbackTime: number) {
  const projected = projectBookmarkUrl(item.url);
  if (!projected) return undefined;
  const rootFolder = normalizeRootFolder(item.rootFolder);
  const folderPath = normalizeFolderPath(item.folderPath);
  return {
    url: projected.url,
    key: projected.key,
    title: normalizeBookmarkTitle(item.title, projected.url),
    rootFolder,
    folderPath,
    addedAt: finiteTime(item.addedAt, fallbackTime),
    updatedAt: finiteTime(item.updatedAt, fallbackTime),
    chromeBookmarkId: item.chromeBookmarkId?.trim() || undefined,
    loc: locationKey(projected.key, rootFolder, folderPath),
  };
}

export async function mergeIntoLocalBookmarksStore(
  incoming: LocalBookmarkImportInput[],
  now = Date.now(),
): Promise<LocalBookmarkMergeResult> {
  return withBookmarkStoreLock(async () => {
    const [store, deviceId] = await Promise.all([getLocalBookmarksStore(), getBookmarkSyncDeviceId()]);
    const bookmarks = [...store.bookmarks];
    const indexByLocation = new Map<string, number>();
    const indicesByKey = new Map<string, number[]>();

    bookmarks.forEach((entry, index) => {
      const loc = locationKey(entry.canonicalKey, entry.rootFolder, entry.folderPath);
      if (!indexByLocation.has(loc)) indexByLocation.set(loc, index);
      pushGrouped(indicesByKey, entry.canonicalKey, index);
    });

    let added = 0;
    let updated = 0;
    let skipped = 0;

    for (const item of incoming) {
      const norm = normalizeImportItem(item, now);
      if (!norm) { skipped++; continue; }

      let existingIndex = indexByLocation.get(norm.loc);
      if (existingIndex === undefined) {
        const sameKeyIndices = indicesByKey.get(norm.key) ?? [];
        existingIndex = sameKeyIndices.find(idx => {
          const candidate = bookmarks[idx]!;
          const compatibleRoot = !candidate.rootFolder || !norm.rootFolder || candidate.rootFolder === norm.rootFolder;
          return compatibleRoot && (
            pathKey(candidate.folderPath) === pathKey(norm.folderPath)
            || (!candidate.folderPath.length && sameKeyIndices.length === 1)
          );
        });
      }

      if (existingIndex !== undefined) {
        const existing = bookmarks[existingIndex]!;
        const next: LocalBookmarkEntry = { ...existing };
        let revived = false;
        let changed = false;

        if (existing.deletedAt !== null) {
          Object.assign(next, {
            deletedAt: null, title: norm.title,
            rootFolder: norm.rootFolder ?? existing.rootFolder,
            folderPath: norm.folderPath.length ? norm.folderPath : existing.folderPath,
            updatedAt: Math.max(now, existing.updatedAt + 1, existing.deletedAt + 1),
          });
          revived = true;
        } else {
          if ((!existing.title || existing.title === existing.url) && norm.title !== norm.url && norm.title !== existing.title) {
            next.title = norm.title; changed = true;
          }
          if (!existing.rootFolder && norm.rootFolder) { next.rootFolder = norm.rootFolder; changed = true; }
          if (!existing.folderPath.length && norm.folderPath.length) { next.folderPath = norm.folderPath; changed = true; }
          if (norm.addedAt + 1000 < existing.addedAt) { next.addedAt = norm.addedAt; changed = true; }
          if (!existing.chromeBookmarkId && norm.chromeBookmarkId) { next.chromeBookmarkId = norm.chromeBookmarkId; changed = true; }
          if (!changed) { skipped++; continue; }
          next.updatedAt = Math.max(norm.updatedAt, existing.updatedAt + 1);
        }

        next.updatedBy = item.updatedBy ?? deviceId;
        next.syncVersion = (existing.syncVersion ?? 0) + 1;
        bookmarks[existingIndex] = next;
        const oldLoc = locationKey(existing.canonicalKey, existing.rootFolder, existing.folderPath);
        const newLoc = locationKey(next.canonicalKey, next.rootFolder, next.folderPath);
        if (oldLoc !== newLoc && indexByLocation.get(oldLoc) === existingIndex) indexByLocation.delete(oldLoc);
        indexByLocation.set(newLoc, existingIndex);
        if (revived) added++; else updated++;
        continue;
      }

      const nextIndex = bookmarks.length;
      bookmarks.push({
        id: item.id?.trim() || createUuid(), title: norm.title, url: norm.url, canonicalKey: norm.key,
        ...(norm.rootFolder ? { rootFolder: norm.rootFolder } : {}), folderPath: norm.folderPath,
        addedAt: norm.addedAt, updatedAt: norm.updatedAt, deletedAt: null,
        updatedBy: item.updatedBy ?? deviceId, syncVersion: item.syncVersion ?? 1,
        ...(norm.chromeBookmarkId ? { chromeBookmarkId: norm.chromeBookmarkId } : {}),
      });
      indexByLocation.set(norm.loc, nextIndex);
      pushGrouped(indicesByKey, norm.key, nextIndex);
      added++;
    }

    if (added > 0 || updated > 0) {
      const storeUpdatedAt = Math.max(now, store.updatedAt);
      await saveLocalBookmarksStore({ updatedAt: storeUpdatedAt, deviceId, bookmarks }, { now: storeUpdatedAt, skipSanitize: true });
    }
    return { added, updated, skipped, total: countActiveBookmarks(bookmarks) };
  });
}

export async function replaceLocalBookmarksStoreUnlocked(
  incoming: LocalBookmarkImportInput[],
  now = Date.now(),
  options: { structure?: BookmarkTreeSnapshot } = {},
): Promise<LocalBookmarkReplaceResult> {
  const [store, deviceId] = await Promise.all([getLocalBookmarksStore(), getBookmarkSyncDeviceId()]);
  const at = Math.max(now, store.updatedAt + 1);
  const existingByLocation = new Map<string, number>();

  // Prefer matching an active entry over an earlier tombstone at the same location.
  store.bookmarks.forEach((entry, index) => {
    const loc = locationKey(entry.canonicalKey, entry.rootFolder, entry.folderPath);
    const prev = existingByLocation.get(loc);
    if (prev === undefined || (store.bookmarks[prev]!.deletedAt !== null && entry.deletedAt === null)) {
      existingByLocation.set(loc, index);
    }
  });

  const matchedExisting = new Set<number>();
  const seenIncomingLocations = new Set<string>();
  const activeRestored: LocalBookmarkEntry[] = [];
  let restored = 0;
  let skipped = 0;

  for (const item of incoming) {
    const norm = normalizeImportItem(item, at);
    if (!norm || seenIncomingLocations.has(norm.loc)) { skipped++; continue; }
    seenIncomingLocations.add(norm.loc);

    const existingIndex = existingByLocation.get(norm.loc);
    const existing = existingIndex !== undefined && !matchedExisting.has(existingIndex)
      ? store.bookmarks[existingIndex]! : undefined;
    if (existing) matchedExisting.add(existingIndex!);

    activeRestored.push({
      ...(existing ?? {}),
      id: existing ? existing.id : createUuid(),
      title: norm.title, url: norm.url, canonicalKey: norm.key,
      ...(norm.rootFolder ? { rootFolder: norm.rootFolder } : {}), folderPath: norm.folderPath,
      addedAt: norm.addedAt, updatedAt: at, deletedAt: null,
      updatedBy: item.updatedBy ?? deviceId, syncVersion: (existing?.syncVersion ?? 0) + 1,
      ...(!existing && norm.chromeBookmarkId ? { chromeBookmarkId: norm.chromeBookmarkId } : {}),
    });
    restored++;
  }

  let removed = 0;
  const tombstones: LocalBookmarkEntry[] = [];
  store.bookmarks.forEach((existing, index) => {
    if (matchedExisting.has(index)) return;
    if (existing.deletedAt === null) {
      removed++;
      tombstones.push({ ...existing, updatedAt: at, deletedAt: at, updatedBy: deviceId, syncVersion: (existing.syncVersion ?? 0) + 1 });
    } else {
      tombstones.push(existing);
    }
  });

  const saved = await saveLocalBookmarksStore(
    { updatedAt: at, deviceId, bookmarks: [...activeRestored, ...tombstones], ...(options.structure ? { structure: options.structure } : {}) },
    { now: at, pruneTombstones: true },
  );
  return {
    restored, removed, skipped, total: countActiveBookmarks(saved.bookmarks),
    browserSynced: false, browserRemoved: 0, browserCreated: 0,
  };
}

export const replaceLocalBookmarksStore = (
  incoming: LocalBookmarkImportInput[],
  now = Date.now(),
  options: { structure?: BookmarkTreeSnapshot } = {},
): Promise<LocalBookmarkReplaceResult> =>
  withBookmarkStoreLock(() => replaceLocalBookmarksStoreUnlocked(incoming, now, options));

function indexStoreById(store: LocalBookmarksStore, fallbackTime: number, stripLocalOnly: boolean): Map<string, LocalBookmarkEntry> {
  const byId = new Map<string, LocalBookmarkEntry>();
  for (const raw of store.bookmarks) {
    const entry = sanitizeLocalEntry(raw, store.updatedAt || fallbackTime);
    if (!entry) continue;
    if (stripLocalOnly) {
      // Never import another device's browser-local chromeBookmarkId, local push watermark, or local privacy flag.
      delete entry.chromeBookmarkId;
      delete entry.lastSyncedVersion;
      delete entry.isPrivate;
    }
    const prev = byId.get(entry.id);
    const winner = !prev || compareEntryRecency(entry, prev) > 0 ? entry : prev;
    byId.set(entry.id, prev ? { ...winner, addedAt: Math.min(prev.addedAt, entry.addedAt) } : winner);
  }
  return byId;
}

function mergeBookmarkTreeSnapshots(
  localStore: LocalBookmarksStore,
  remoteStore: LocalBookmarksStore,
  mergedBookmarks: readonly LocalBookmarkEntry[],
): BookmarkTreeSnapshot | undefined {
  const localStructure = sanitizeBookmarkTreeSnapshot(localStore.structure);
  const remoteStructure = sanitizeBookmarkTreeSnapshot(remoteStore.structure);
  if (!localStructure && !remoteStructure) return undefined;

  // Choose primary vs secondary structure deterministically so merge(A, B) === merge(B, A).
  let primary: BookmarkTreeSnapshot;
  let secondary: BookmarkTreeSnapshot | undefined;
  if (localStructure && remoteStructure) {
    const localFirst = (localStore.updatedAt - remoteStore.updatedAt)
      || compareCodeUnits(localStore.deviceId ?? '', remoteStore.deviceId ?? '');
    if (localFirst >= 0) {
      primary = localStructure;
      secondary = remoteStructure;
    } else {
      primary = remoteStructure;
      secondary = localStructure;
    }
  } else {
    primary = (localStructure ?? remoteStructure)!;
  }

  const activeBookmarks = mergedBookmarks.filter(entry => entry.deletedAt === null);
  const activeByExactLoc = new Map<string, LocalBookmarkEntry[]>();
  const activeByRootlessLoc = new Map<string, LocalBookmarkEntry[]>();
  for (const entry of [...activeBookmarks].sort((a, b) => (a.addedAt - b.addedAt) || compareCodeUnits(a.id, b.id))) {
    const root: BookmarkRootKey = entry.rootFolder ?? 'other';
    pushGrouped(activeByExactLoc, locationKey(entry.canonicalKey, root, entry.folderPath), entry);
    if (!entry.rootFolder) {
      pushGrouped(activeByRootlessLoc, locationKey(entry.canonicalKey, undefined, entry.folderPath), entry);
    }
  }

  const placedIds = new Set<string>();
  const claimActive = (rootKey: BookmarkRootKey, folderPath: string[], url: string): LocalBookmarkEntry | undefined => {
    const projected = projectBookmarkUrl(url);
    if (!projected) return undefined;
    const take = (queue?: LocalBookmarkEntry[]) => {
      if (!queue) return undefined;
      for (const candidate of queue) {
        if (!placedIds.has(candidate.id)) {
          placedIds.add(candidate.id);
          return candidate;
        }
      }
      return undefined;
    };
    return take(activeByExactLoc.get(locationKey(projected.key, rootKey, folderPath)))
      ?? take(activeByRootlessLoc.get(locationKey(projected.key, undefined, folderPath)));
  };

  const toLinkNode = (entry: LocalBookmarkEntry): BookmarkSnapshotNode => ({
    kind: 'bookmark',
    title: entry.title,
    url: entry.url,
    ...(entry.addedAt ? { addedAt: entry.addedAt } : {}),
  });

  const filterTree = (
    rootKey: BookmarkRootKey,
    nodes: readonly BookmarkSnapshotNode[],
    folderPath: string[],
  ): BookmarkSnapshotNode[] => {
    const out: BookmarkSnapshotNode[] = [];
    for (const node of nodes) {
      if (node.kind === 'folder') {
        const nextPath = [...folderPath, node.title];
        out.push({
          kind: 'folder',
          title: node.title,
          ...(node.addedAt ? { addedAt: node.addedAt } : {}),
          children: filterTree(rootKey, node.children, nextPath),
        });
        continue;
      }
      const matched = claimActive(rootKey, folderPath, node.url);
      if (matched) out.push(toLinkNode(matched));
    }
    return out;
  };

  const mergeSecondaryInto = (
    rootKey: BookmarkRootKey,
    targetNodes: BookmarkSnapshotNode[],
    sourceNodes: readonly BookmarkSnapshotNode[],
    folderPath: string[],
  ): void => {
    const folderByLower = new Map<string, Extract<BookmarkSnapshotNode, { kind: 'folder' }>>();
    for (const node of targetNodes) {
      if (node.kind === 'folder') {
        const key = node.title.toLocaleLowerCase();
        if (!folderByLower.has(key)) folderByLower.set(key, node);
      }
    }
    for (const node of sourceNodes) {
      if (node.kind === 'folder') {
        const nextPath = [...folderPath, node.title];
        const lower = node.title.toLocaleLowerCase();
        let existingFolder = folderByLower.get(lower);
        if (!existingFolder) {
          existingFolder = {
            kind: 'folder',
            title: node.title,
            ...(node.addedAt ? { addedAt: node.addedAt } : {}),
            children: [],
          };
          targetNodes.push(existingFolder);
          folderByLower.set(lower, existingFolder);
        }
        mergeSecondaryInto(rootKey, existingFolder.children, node.children, nextPath);
        continue;
      }
      const matched = claimActive(rootKey, folderPath, node.url);
      if (matched) targetNodes.push(toLinkNode(matched));
    }
  };

  const roots: Partial<Record<BookmarkRootKey, BookmarkSnapshotNode[]>> = {};
  for (const rootKey of BOOKMARK_ROOT_KEYS) {
    const base = filterTree(rootKey, primary.roots[rootKey] ?? [], []);
    if (secondary?.roots[rootKey]?.length) {
      mergeSecondaryInto(rootKey, base, secondary.roots[rootKey]!, []);
    }
    if (base.length) roots[rootKey] = base;
  }

  // Append any active bookmarks not yet represented in either structure.
  for (const entry of [...activeBookmarks].sort((a, b) => (a.addedAt - b.addedAt) || compareCodeUnits(a.id, b.id))) {
    if (placedIds.has(entry.id)) continue;
    placedIds.add(entry.id);
    const rootKey: BookmarkRootKey = entry.rootFolder ?? 'other';
    if (!roots[rootKey]) roots[rootKey] = [];
    let cursor = roots[rootKey]!;
    for (const seg of entry.folderPath) {
      const lower = seg.toLocaleLowerCase();
      let folder = cursor.find(
        (n): n is Extract<BookmarkSnapshotNode, { kind: 'folder' }> => n.kind === 'folder' && n.title.toLocaleLowerCase() === lower,
      );
      if (!folder) {
        folder = { kind: 'folder', title: seg, children: [] };
        cursor.push(folder);
      }
      cursor = folder.children;
    }
    cursor.push(toLinkNode(entry));
  }

  return hasNodesInBookmarkTree({ roots }) ? { roots } : undefined;
}

// Pure deterministic LWW + Tombstone merge for multi-device / cloud bookmark synchronization.
// Strictly commutative, associative, and idempotent (including cross-device same-location additions).
export function mergeBookmarkStores(
  localStore: LocalBookmarksStore,
  remoteStore: LocalBookmarksStore,
  options: { now?: number; tombstoneTtlMs?: number; pruneTombstones?: boolean } = {},
): BookmarkStoreMergeResult {
  const now = options.now ?? Date.now();
  const tombstoneCutoff = now - (options.tombstoneTtlMs ?? BOOKMARK_TOMBSTONE_TTL_MS);
  const shouldPrune = options.pruneTombstones ?? true;

  type TaggedEntry = { entry: LocalBookmarkEntry; fromLocal: boolean; localChromeId?: string; matchedLocal: boolean };
  let appliedFromRemote = 0;
  let keptLocal = 0;
  let conflictsResolvedByTime = 0;

  const mergeTagged = (existing: TaggedEntry, incoming: TaggedEntry): TaggedEntry => {
    const cmp = compareEntryRecency(incoming.entry, existing.entry);
    const localChromeId = existing.localChromeId ?? incoming.localChromeId;
    const winner = cmp > 0 ? incoming : existing;
    if (existing.fromLocal !== incoming.fromLocal) {
      if (cmp !== 0 && (existing.entry.updatedAt !== incoming.entry.updatedAt
        || existing.entry.deletedAt !== incoming.entry.deletedAt)) {
        conflictsResolvedByTime++;
      }
      if (winner.fromLocal) keptLocal++; else appliedFromRemote++;
    }
    return {
      entry: {
        ...winner.entry,
        ...(localChromeId ? { chromeBookmarkId: localChromeId } : {}),
        addedAt: Math.min(existing.entry.addedAt, incoming.entry.addedAt),
      },
      fromLocal: winner.fromLocal,
      localChromeId,
      matchedLocal: existing.matchedLocal || incoming.matchedLocal,
    };
  };

  // Phase 1: Merge same-ID entries first so moved bookmarks do not leave stale location bindings.
  const byId = new Map<string, TaggedEntry>();
  for (const local of indexStoreById(localStore, now, false).values()) {
    byId.set(local.id, { entry: local, fromLocal: true, localChromeId: local.chromeBookmarkId, matchedLocal: true });
  }
  for (const remote of indexStoreById(remoteStore, now, true).values()) {
    const incoming: TaggedEntry = { entry: remote, fromLocal: false, matchedLocal: false };
    const existing = byId.get(remote.id);
    byId.set(remote.id, existing ? mergeTagged(existing, incoming) : incoming);
  }

  // Phase 2: Coalesce entries with different IDs occupying the exact same locationKey.
  const byLocation = new Map<string, TaggedEntry>();
  for (const tagged of byId.values()) {
    const loc = locationKey(tagged.entry.canonicalKey, tagged.entry.rootFolder, tagged.entry.folderPath);
    const existing = byLocation.get(loc);
    byLocation.set(loc, existing ? mergeTagged(existing, tagged) : tagged);
  }

  let tombstonesPruned = 0;
  const bookmarks: LocalBookmarkEntry[] = [];
  for (const tagged of byLocation.values()) {
    if (!tagged.fromLocal && !tagged.matchedLocal) appliedFromRemote++;
    if (shouldPrune && tagged.entry.deletedAt !== null && tagged.entry.deletedAt < tombstoneCutoff) {
      tombstonesPruned++;
      continue;
    }
    bookmarks.push(tagged.entry);
  }

  const structure = mergeBookmarkTreeSnapshots(localStore, remoteStore, bookmarks);
  return {
    store: {
      updatedAt: Math.max(localStore.updatedAt, remoteStore.updatedAt, now),
      deviceId: localStore.deviceId,
      bookmarks,
      ...(structure ? { structure } : {}),
    },
    appliedFromRemote, keptLocal, conflictsResolvedByTime, tombstonesPruned,
  };
}
