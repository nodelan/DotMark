import {
  getDeviceId, getLocalHandle, readJsonLocalHandle, setLocalHandle, webUrl, writeJsonLocalHandle,
} from '../db/library';
import { canonicalKey } from '../lateron/url';
import { buildBookmarkHtml, hasNodesInBookmarkTree, parseBookmarkHtmlTree } from './bookmark-html';
import {
  DEVICE_ID_HANDLE_ID, compareCodeUnits, createUuid, finiteTime, nullableFiniteTime,
} from './shared';
import type {
  BookmarkRootKey, BookmarkSnapshotNode, BookmarkStoreMergeResult, BookmarkTreeSnapshot,
  LocalBookmarkBackupInfo, LocalBookmarkEntry, LocalBookmarkImportInput, LocalBookmarkMergeResult,
  LocalBookmarkReplaceResult, LocalBookmarksStore,
} from './types';

export { DEVICE_ID_HANDLE_ID };

export const LOCAL_BOOKMARKS_STORE_ID = 'local-bookmarks-store';
export const LOCAL_BOOKMARKS_BACKUP_HTML_ID = 'local-bookmarks-backup-html';
export const BOOKMARK_TOMBSTONE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export async function getBookmarkSyncDeviceId(): Promise<string> {
  return getDeviceId();
}

export function normalizeRootFolder(value: unknown): BookmarkRootKey | undefined {
  if (value === 'bookmarks-bar' || value === 'other' || value === 'mobile') return value;
  return undefined;
}

export function normalizeFolderPath(folderPath: unknown): string[] {
  if (!Array.isArray(folderPath)) return [];
  const result: string[] = [];
  for (const segment of folderPath) {
    if (typeof segment !== 'string') continue;
    const cleaned = segment.trim().slice(0, 60);
    if (cleaned) result.push(cleaned);
    if (result.length >= 10) break;
  }
  return result;
}

export function pathKey(folderPath: string[]): string {
  return folderPath.map(segment => segment.toLocaleLowerCase()).join('\0');
}

export function fullFolderKey(rootFolder: BookmarkRootKey, folderPath: string[]): string {
  return `${rootFolder}\0${pathKey(folderPath)}`;
}

export function locationKey(canonical: string, rootFolder: BookmarkRootKey | undefined, folderPath: string[]): string {
  return `${canonical}\0${rootFolder ?? ''}\0${pathKey(folderPath)}`;
}

export function syncHash(title: string, url: string, rootFolder: BookmarkRootKey, folderPath: string[]): string {
  return JSON.stringify([title, url, rootFolder, folderPath.map(segment => segment.toLocaleLowerCase())]);
}

export function entryEffectiveTimestamp(entry: Pick<LocalBookmarkEntry, 'updatedAt' | 'deletedAt'>): number {
  return Math.max(entry.updatedAt, entry.deletedAt ?? 0);
}

// Deterministic LWW comparison for multi-device convergence:
// 1) Higher effective timestamp wins;
// 2) On exact millisecond tie, higher syncVersion wins;
// 3) On exact tie, tombstone (deletedAt !== null) or code-unit higher (updatedBy, id) breaks tie consistently across all locales and devices.
export function compareEntryRecency(a: LocalBookmarkEntry, b: LocalBookmarkEntry): number {
  const timeDiff = entryEffectiveTimestamp(a) - entryEffectiveTimestamp(b);
  if (timeDiff !== 0) return timeDiff;
  const versionDiff = (a.syncVersion ?? 0) - (b.syncVersion ?? 0);
  if (versionDiff !== 0) return versionDiff;
  const deleteDiff = Number(a.deletedAt !== null) - Number(b.deletedAt !== null);
  if (deleteDiff !== 0) return deleteDiff;
  const deviceDiff = compareCodeUnits(a.updatedBy ?? '', b.updatedBy ?? '');
  if (deviceDiff !== 0) return deviceDiff;
  return compareCodeUnits(a.id, b.id);
}

export function sanitizeLocalEntry(raw: unknown, fallbackUpdatedAt?: number): LocalBookmarkEntry | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const valid = typeof record.url === 'string' ? webUrl(record.url) : undefined;
  const key = valid ? canonicalKey(valid.href) : '';
  if (!valid || !key) return undefined;
  const id = typeof record.id === 'string' && record.id.trim() ? record.id.trim() : createUuid();
  const title = typeof record.title === 'string' && record.title.trim()
    ? record.title.trim().slice(0, 500)
    : valid.href;
  const rootFolder = normalizeRootFolder(record.rootFolder);
  const chromeBookmarkId = typeof record.chromeBookmarkId === 'string' && record.chromeBookmarkId.trim()
    ? record.chromeBookmarkId.trim()
    : undefined;
  const addedAt = finiteTime(record.addedAt, fallbackUpdatedAt ?? Date.now());
  const deletedAt = nullableFiniteTime(record.deletedAt);
  const updatedAt = Math.max(
    finiteTime(record.updatedAt, fallbackUpdatedAt ?? addedAt),
    deletedAt ?? 0,
  );
  const updatedBy = typeof record.updatedBy === 'string' && record.updatedBy.trim()
    ? record.updatedBy.trim().slice(0, 80)
    : undefined;
  const syncVersion = typeof record.syncVersion === 'number' && Number.isInteger(record.syncVersion) && record.syncVersion >= 0
    ? record.syncVersion
    : undefined;
  const lastSyncedVersion = typeof record.lastSyncedVersion === 'number'
    && Number.isInteger(record.lastSyncedVersion) && record.lastSyncedVersion >= 0
    ? record.lastSyncedVersion
    : undefined;

  return {
    id,
    title,
    url: valid.href,
    canonicalKey: key,
    ...(rootFolder ? { rootFolder } : {}),
    folderPath: normalizeFolderPath(record.folderPath),
    addedAt,
    updatedAt,
    deletedAt,
    ...(updatedBy ? { updatedBy } : {}),
    ...(syncVersion !== undefined ? { syncVersion } : {}),
    ...(lastSyncedVersion !== undefined ? { lastSyncedVersion } : {}),
    ...(chromeBookmarkId ? { chromeBookmarkId } : {}),
  };
}

function sanitizeSnapshotNodes(raw: unknown, depth = 0): BookmarkSnapshotNode[] {
  if (!Array.isArray(raw) || depth > 12) return [];
  const result: BookmarkSnapshotNode[] = [];
  for (const item of raw) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    if (record.kind === 'folder') {
      const title = typeof record.title === 'string' ? record.title.trim().slice(0, 60) : '';
      const children = sanitizeSnapshotNodes(record.children, depth + 1);
      if (!title) {
        result.push(...children);
        continue;
      }
      const addedAt = typeof record.addedAt === 'number' && Number.isFinite(record.addedAt) && record.addedAt > 0
        ? record.addedAt : undefined;
      result.push({
        kind: 'folder',
        title,
        ...(addedAt ? { addedAt } : {}),
        children,
      });
      continue;
    }
    if (record.kind === 'bookmark') {
      const valid = typeof record.url === 'string' ? webUrl(record.url) : undefined;
      if (!valid || !canonicalKey(valid.href)) continue;
      const title = typeof record.title === 'string' && record.title.trim()
        ? record.title.trim().slice(0, 500)
        : valid.href;
      const addedAt = typeof record.addedAt === 'number' && Number.isFinite(record.addedAt) && record.addedAt > 0
        ? record.addedAt : undefined;
      result.push({
        kind: 'bookmark',
        title,
        url: valid.href,
        ...(addedAt ? { addedAt } : {}),
      });
    }
  }
  return result;
}

export function sanitizeBookmarkTreeSnapshot(raw: unknown): BookmarkTreeSnapshot | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const rootsRaw = (raw as { roots?: unknown }).roots;
  if (typeof rootsRaw !== 'object' || rootsRaw === null || Array.isArray(rootsRaw)) return undefined;
  const source = rootsRaw as Record<string, unknown>;
  const roots: Partial<Record<BookmarkRootKey, BookmarkSnapshotNode[]>> = {};
  for (const key of ['bookmarks-bar', 'other', 'mobile'] as const) {
    const sanitized = sanitizeSnapshotNodes(source[key], 0);
    if (sanitized.length > 0) roots[key] = sanitized;
  }
  return hasNodesInBookmarkTree({ roots }) ? { roots } : undefined;
}

export async function getLocalBookmarksStore(): Promise<LocalBookmarksStore> {
  const [parsed, backupHtml] = await Promise.all([
    readJsonLocalHandle<Partial<LocalBookmarksStore>>(LOCAL_BOOKMARKS_STORE_ID),
    getLocalHandle<string>(LOCAL_BOOKMARKS_BACKUP_HTML_ID),
  ]);
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const storeUpdatedAt = typeof parsed.updatedAt === 'number' && Number.isFinite(parsed.updatedAt) ? parsed.updatedAt : 0;
    const bookmarks = Array.isArray(parsed.bookmarks)
      ? parsed.bookmarks
        .map(entry => sanitizeLocalEntry(entry, storeUpdatedAt || undefined))
        .filter((entry): entry is LocalBookmarkEntry => Boolean(entry))
      : [];
    const structure = sanitizeBookmarkTreeSnapshot(parsed.structure);
    return {
      updatedAt: storeUpdatedAt,
      ...(typeof parsed.deviceId === 'string' && parsed.deviceId.trim() ? { deviceId: parsed.deviceId.trim() } : {}),
      bookmarks,
      ...(structure ? { structure } : {}),
      ...(backupHtml ? { backupHtml } : {}),
    };
  }
  if (backupHtml) {
    try {
      const recovered = parseBookmarkHtmlTree(backupHtml);
      const bookmarks = recovered.entries
        .map(item => sanitizeLocalEntry(item))
        .filter((entry): entry is LocalBookmarkEntry => Boolean(entry));
      const structure = sanitizeBookmarkTreeSnapshot(recovered.tree);
      return { updatedAt: 0, bookmarks, ...(structure ? { structure } : {}), backupHtml };
    } catch {
      return { updatedAt: 0, bookmarks: [] };
    }
  }
  return { updatedAt: 0, bookmarks: [] };
}

export async function saveLocalBookmarksStore(
  store: LocalBookmarksStore,
  options: { now?: number; pruneTombstones?: boolean } = {},
): Promise<LocalBookmarksStore> {
  const now = options.now ?? Date.now();
  const deviceId = store.deviceId ?? await getBookmarkSyncDeviceId();
  const updatedAt = finiteTime(store.updatedAt, now);
  const tombstoneCutoff = now - BOOKMARK_TOMBSTONE_TTL_MS;
  const bookmarks = store.bookmarks
    .map(entry => sanitizeLocalEntry(entry, updatedAt))
    .filter((entry): entry is LocalBookmarkEntry => Boolean(entry))
    .filter(entry => !options.pruneTombstones || entry.deletedAt === null || entry.deletedAt >= tombstoneCutoff);
  const activeBookmarks = bookmarks.filter(entry => entry.deletedAt === null);
  const structure = sanitizeBookmarkTreeSnapshot(store.structure);
  const backupHtml = buildBookmarkHtml(activeBookmarks, structure);
  await Promise.all([
    writeJsonLocalHandle(LOCAL_BOOKMARKS_STORE_ID, {
      updatedAt,
      deviceId,
      bookmarks,
      ...(structure ? { structure } : {}),
    }),
    setLocalHandle(LOCAL_BOOKMARKS_BACKUP_HTML_ID, backupHtml),
  ]);
  return { updatedAt, deviceId, bookmarks, ...(structure ? { structure } : {}), backupHtml };
}

export async function getLocalBookmarksBackupHtml(): Promise<string | undefined> {
  const existing = await getLocalHandle<string>(LOCAL_BOOKMARKS_BACKUP_HTML_ID);
  if (existing) return existing;
  const store = await getLocalBookmarksStore();
  const active = store.bookmarks.filter(entry => entry.deletedAt === null);
  if (active.length === 0 && !hasNodesInBookmarkTree(store.structure)) return undefined;
  return buildBookmarkHtml(active, store.structure);
}

export async function getLocalBookmarksBackupInfo(): Promise<LocalBookmarkBackupInfo> {
  const store = await getLocalBookmarksStore();
  const activeCount = store.bookmarks.filter(entry => entry.deletedAt === null).length;
  return {
    count: activeCount,
    updatedAt: store.updatedAt,
    hasBackupFile: Boolean(store.backupHtml || activeCount > 0),
  };
}

export async function updateLocalBookmarkEntry(
  localId: string,
  changes: Partial<Pick<LocalBookmarkEntry, 'title' | 'url' | 'rootFolder' | 'folderPath'>>,
  now = Date.now(),
): Promise<LocalBookmarkEntry | undefined> {
  const [store, deviceId] = await Promise.all([getLocalBookmarksStore(), getBookmarkSyncDeviceId()]);
  const index = store.bookmarks.findIndex(entry => entry.id === localId);
  if (index < 0) return undefined;
  const existing = store.bookmarks[index]!;
  const nextUrl = changes.url !== undefined ? webUrl(changes.url) : webUrl(existing.url);
  const nextKey = nextUrl ? canonicalKey(nextUrl.href) : '';
  if (!nextUrl || !nextKey) return undefined;
  const nextUpdatedAt = Math.max(now, existing.updatedAt + 1);
  const updated: LocalBookmarkEntry = {
    ...existing,
    url: nextUrl.href,
    canonicalKey: nextKey,
    title: changes.title !== undefined ? (changes.title.trim().slice(0, 500) || nextUrl.href) : existing.title,
    rootFolder: changes.rootFolder !== undefined ? normalizeRootFolder(changes.rootFolder) : existing.rootFolder,
    folderPath: changes.folderPath !== undefined ? normalizeFolderPath(changes.folderPath) : existing.folderPath,
    updatedAt: nextUpdatedAt,
    deletedAt: null,
    updatedBy: deviceId,
    syncVersion: (existing.syncVersion ?? 0) + 1,
  };
  const nextBookmarks = [...store.bookmarks];
  nextBookmarks[index] = updated;
  // Drop cached tree snapshot when flat entry metadata changes so backupHtml stays strictly in sync.
  await saveLocalBookmarksStore({ updatedAt: nextUpdatedAt, deviceId, bookmarks: nextBookmarks }, { now: nextUpdatedAt });
  return updated;
}

export async function removeFromLocalBookmarksStore(
  localId: string,
  now = Date.now(),
): Promise<LocalBookmarkEntry | undefined> {
  const [store, deviceId] = await Promise.all([getLocalBookmarksStore(), getBookmarkSyncDeviceId()]);
  const index = store.bookmarks.findIndex(entry => entry.id === localId);
  if (index < 0) return undefined;
  const existing = store.bookmarks[index]!;
  if (existing.deletedAt !== null) return existing;
  const deletedAt = Math.max(now, existing.updatedAt + 1);
  const tombstoned: LocalBookmarkEntry = {
    ...existing,
    updatedAt: deletedAt,
    deletedAt,
    updatedBy: deviceId,
    syncVersion: (existing.syncVersion ?? 0) + 1,
  };
  const nextBookmarks = [...store.bookmarks];
  nextBookmarks[index] = tombstoned;
  await saveLocalBookmarksStore({ updatedAt: deletedAt, deviceId, bookmarks: nextBookmarks }, { now: deletedAt });
  return tombstoned;
}

export async function mergeIntoLocalBookmarksStore(
  incoming: LocalBookmarkImportInput[],
  now = Date.now(),
): Promise<LocalBookmarkMergeResult> {
  const [store, deviceId] = await Promise.all([getLocalBookmarksStore(), getBookmarkSyncDeviceId()]);
  const bookmarks = [...store.bookmarks];
  const indexByLocation = new Map<string, number>();
  const indicesByKey = new Map<string, number[]>();

  bookmarks.forEach((entry, index) => {
    const loc = locationKey(entry.canonicalKey, entry.rootFolder, entry.folderPath);
    if (!indexByLocation.has(loc)) indexByLocation.set(loc, index);
    const list = indicesByKey.get(entry.canonicalKey) ?? [];
    list.push(index);
    indicesByKey.set(entry.canonicalKey, list);
  });

  let added = 0;
  let updated = 0;
  let skipped = 0;

  for (const item of incoming) {
    const valid = webUrl(item.url);
    const key = valid ? canonicalKey(valid.href) : '';
    if (!valid || !key) {
      skipped++;
      continue;
    }
    const title = (item.title ?? '').trim().slice(0, 500) || valid.href;
    const rootFolder = normalizeRootFolder(item.rootFolder);
    const folderPath = normalizeFolderPath(item.folderPath);
    const addedAt = finiteTime(item.addedAt, now);
    const incomingUpdatedAt = finiteTime(item.updatedAt, now);
    const chromeBookmarkId = item.chromeBookmarkId?.trim() || undefined;
    const loc = locationKey(key, rootFolder, folderPath);

    let existingIndex = indexByLocation.get(loc);
    if (existingIndex === undefined) {
      const sameKeyIndices = indicesByKey.get(key) ?? [];
      existingIndex = sameKeyIndices.find(idx => {
        const candidate = bookmarks[idx]!;
        const samePath = pathKey(candidate.folderPath) === pathKey(folderPath);
        const compatibleRoot = !candidate.rootFolder || !rootFolder || candidate.rootFolder === rootFolder;
        return (samePath && compatibleRoot) || (candidate.folderPath.length === 0 && sameKeyIndices.length === 1);
      });
    }

    if (existingIndex !== undefined) {
      const existing = bookmarks[existingIndex]!;
      let changed = false;
      const next: LocalBookmarkEntry = { ...existing };

      if (existing.deletedAt !== null) {
        // Explicit HTML backup restore / re-import revives a tombstoned bookmark with a newer timestamp.
        next.deletedAt = null;
        next.title = title;
        next.rootFolder = rootFolder ?? existing.rootFolder;
        next.folderPath = folderPath.length ? folderPath : existing.folderPath;
        next.updatedAt = Math.max(now, existing.deletedAt + 1);
        next.updatedBy = item.updatedBy ?? deviceId;
        next.syncVersion = (existing.syncVersion ?? 0) + 1;
        bookmarks[existingIndex] = next;
        indexByLocation.set(locationKey(next.canonicalKey, next.rootFolder, next.folderPath), existingIndex);
        added++;
        continue;
      }

      if ((!existing.title || existing.title === existing.url) && title !== valid.href && title !== existing.title) {
        next.title = title;
        changed = true;
      }
      if (!existing.rootFolder && rootFolder) {
        next.rootFolder = rootFolder;
        changed = true;
      }
      if (existing.folderPath.length === 0 && folderPath.length > 0) {
        next.folderPath = folderPath;
        changed = true;
      }
      if (addedAt + 1000 < existing.addedAt) {
        next.addedAt = addedAt;
        changed = true;
      }
      if (!existing.chromeBookmarkId && chromeBookmarkId) {
        next.chromeBookmarkId = chromeBookmarkId;
        changed = true;
      }

      if (!changed) {
        skipped++;
        continue;
      }
      next.updatedAt = Math.max(incomingUpdatedAt, existing.updatedAt + 1);
      next.updatedBy = item.updatedBy ?? deviceId;
      next.syncVersion = (existing.syncVersion ?? 0) + 1;
      bookmarks[existingIndex] = next;
      indexByLocation.set(locationKey(next.canonicalKey, next.rootFolder, next.folderPath), existingIndex);
      updated++;
      continue;
    }

    const created: LocalBookmarkEntry = {
      id: item.id?.trim() || createUuid(),
      title,
      url: valid.href,
      canonicalKey: key,
      ...(rootFolder ? { rootFolder } : {}),
      folderPath,
      addedAt,
      updatedAt: incomingUpdatedAt,
      deletedAt: null,
      updatedBy: item.updatedBy ?? deviceId,
      syncVersion: item.syncVersion ?? 1,
      ...(chromeBookmarkId ? { chromeBookmarkId } : {}),
    };
    const nextIndex = bookmarks.length;
    bookmarks.push(created);
    indexByLocation.set(loc, nextIndex);
    const list = indicesByKey.get(key) ?? [];
    list.push(nextIndex);
    indicesByKey.set(key, list);
    added++;
  }

  if (added > 0 || updated > 0) {
    await saveLocalBookmarksStore({ updatedAt: now, deviceId, bookmarks }, { now });
  }

  const activeTotal = bookmarks.filter(entry => entry.deletedAt === null).length;
  return { added, updated, skipped, total: activeTotal };
}

export async function replaceLocalBookmarksStore(
  incoming: LocalBookmarkImportInput[],
  now = Date.now(),
  options: { structure?: BookmarkTreeSnapshot } = {},
): Promise<LocalBookmarkReplaceResult> {
  const [store, deviceId] = await Promise.all([getLocalBookmarksStore(), getBookmarkSyncDeviceId()]);
  const at = Math.max(now, store.updatedAt + 1);
  const existingByLocation = new Map<string, number>();

  store.bookmarks.forEach((entry, index) => {
    const loc = locationKey(entry.canonicalKey, entry.rootFolder, entry.folderPath);
    if (!existingByLocation.has(loc)) existingByLocation.set(loc, index);
  });

  const matchedExisting = new Set<number>();
  const seenIncomingLocations = new Set<string>();
  const activeRestored: LocalBookmarkEntry[] = [];
  let restored = 0;
  let skipped = 0;

  for (const item of incoming) {
    const valid = webUrl(item.url);
    const key = valid ? canonicalKey(valid.href) : '';
    if (!valid || !key) {
      skipped++;
      continue;
    }
    const title = (item.title ?? '').trim().slice(0, 500) || valid.href;
    const rootFolder = normalizeRootFolder(item.rootFolder);
    const folderPath = normalizeFolderPath(item.folderPath);
    const addedAt = finiteTime(item.addedAt, at);
    const loc = locationKey(key, rootFolder, folderPath);

    if (seenIncomingLocations.has(loc)) {
      skipped++;
      continue;
    }
    seenIncomingLocations.add(loc);

    const existingIndex = existingByLocation.get(loc);
    if (existingIndex !== undefined && !matchedExisting.has(existingIndex)) {
      matchedExisting.add(existingIndex);
      const existing = store.bookmarks[existingIndex]!;
      activeRestored.push({
        ...existing,
        title,
        url: valid.href,
        canonicalKey: key,
        ...(rootFolder ? { rootFolder } : {}),
        folderPath,
        addedAt,
        updatedAt: at,
        deletedAt: null,
        updatedBy: item.updatedBy ?? deviceId,
        syncVersion: (existing.syncVersion ?? 0) + 1,
      });
      restored++;
      continue;
    }

    activeRestored.push({
      id: createUuid(),
      title,
      url: valid.href,
      canonicalKey: key,
      ...(rootFolder ? { rootFolder } : {}),
      folderPath,
      addedAt,
      updatedAt: at,
      deletedAt: null,
      updatedBy: item.updatedBy ?? deviceId,
      syncVersion: 1,
      ...(item.chromeBookmarkId?.trim() ? { chromeBookmarkId: item.chromeBookmarkId.trim() } : {}),
    });
    restored++;
  }

  let removed = 0;
  const tombstones: LocalBookmarkEntry[] = [];
  store.bookmarks.forEach((existing, index) => {
    if (matchedExisting.has(index)) return;
    if (existing.deletedAt === null) {
      removed++;
      tombstones.push({
        ...existing,
        updatedAt: at,
        deletedAt: at,
        updatedBy: deviceId,
        syncVersion: (existing.syncVersion ?? 0) + 1,
      });
      return;
    }
    tombstones.push(existing);
  });

  const saved = await saveLocalBookmarksStore(
    {
      updatedAt: at,
      deviceId,
      bookmarks: [...activeRestored, ...tombstones],
      ...(options.structure ? { structure: options.structure } : {}),
    },
    { now: at, pruneTombstones: true },
  );
  const total = saved.bookmarks.filter(entry => entry.deletedAt === null).length;
  return {
    restored,
    removed,
    skipped,
    total,
    browserSynced: false,
    browserRemoved: 0,
    browserCreated: 0,
  };
}

// Pure deterministic LWW + Tombstone merge for multi-device / cloud bookmark synchronization.
// Safe under concurrent edits/deletions from multiple browsers syncing with a shared cloud store:
// strictly commutative, associative, and idempotent (including cross-device same-location additions with different IDs).
export function mergeBookmarkStores(
  localStore: LocalBookmarksStore,
  remoteStore: LocalBookmarksStore,
  options: { now?: number; tombstoneTtlMs?: number; pruneTombstones?: boolean } = {},
): BookmarkStoreMergeResult {
  const now = options.now ?? Date.now();
  const ttl = options.tombstoneTtlMs ?? BOOKMARK_TOMBSTONE_TTL_MS;
  const shouldPrune = options.pruneTombstones ?? true;
  const tombstoneCutoff = now - ttl;

  // Phase 1: Deduplicate within each store by ID and merge same-ID entries first so moved bookmarks
  // never leave stale locationKey bindings behind.
  const localById = new Map<string, LocalBookmarkEntry>();
  for (const raw of localStore.bookmarks) {
    const entry = sanitizeLocalEntry(raw, localStore.updatedAt || now);
    if (!entry) continue;
    const prev = localById.get(entry.id);
    if (!prev || compareEntryRecency(entry, prev) > 0) {
      localById.set(entry.id, prev ? { ...entry, addedAt: Math.min(prev.addedAt, entry.addedAt) } : entry);
    } else {
      localById.set(entry.id, { ...prev, addedAt: Math.min(prev.addedAt, entry.addedAt) });
    }
  }

  const remoteById = new Map<string, LocalBookmarkEntry>();
  for (const raw of remoteStore.bookmarks) {
    const entry = sanitizeLocalEntry(raw, remoteStore.updatedAt || now);
    if (!entry) continue;
    // Never import another device's browser-local chromeBookmarkId or local push watermark.
    const sanitizedRemote: LocalBookmarkEntry = { ...entry };
    delete sanitizedRemote.chromeBookmarkId;
    delete sanitizedRemote.lastSyncedVersion;
    const prev = remoteById.get(sanitizedRemote.id);
    if (!prev || compareEntryRecency(sanitizedRemote, prev) > 0) {
      remoteById.set(
        sanitizedRemote.id,
        prev ? { ...sanitizedRemote, addedAt: Math.min(prev.addedAt, sanitizedRemote.addedAt) } : sanitizedRemote,
      );
    } else {
      remoteById.set(sanitizedRemote.id, { ...prev, addedAt: Math.min(prev.addedAt, sanitizedRemote.addedAt) });
    }
  }

  type TaggedEntry = { entry: LocalBookmarkEntry; fromLocal: boolean; localChromeId?: string };

  const byId = new Map<string, TaggedEntry>();
  let appliedFromRemote = 0;
  let keptLocal = 0;
  let conflictsResolvedByTime = 0;

  for (const local of localById.values()) {
    byId.set(local.id, { entry: local, fromLocal: true, localChromeId: local.chromeBookmarkId });
  }

  for (const remote of remoteById.values()) {
    const existing = byId.get(remote.id);
    if (!existing) {
      byId.set(remote.id, { entry: remote, fromLocal: false });
      continue;
    }
    const cmp = compareEntryRecency(remote, existing.entry);
    const minAddedAt = Math.min(existing.entry.addedAt, remote.addedAt);
    if (cmp > 0) {
      if (existing.entry.updatedAt !== remote.updatedAt || existing.entry.deletedAt !== remote.deletedAt) {
        conflictsResolvedByTime++;
      }
      const winner: LocalBookmarkEntry = {
        ...remote,
        ...(existing.localChromeId ? { chromeBookmarkId: existing.localChromeId } : {}),
        addedAt: minAddedAt,
      };
      byId.set(remote.id, { entry: winner, fromLocal: false, localChromeId: existing.localChromeId });
      appliedFromRemote++;
    } else {
      if (cmp < 0 && (existing.entry.updatedAt !== remote.updatedAt || existing.entry.deletedAt !== remote.deletedAt)) {
        conflictsResolvedByTime++;
      }
      const kept: LocalBookmarkEntry = { ...existing.entry, addedAt: minAddedAt };
      byId.set(remote.id, { entry: kept, fromLocal: true, localChromeId: existing.localChromeId });
      keptLocal++;
    }
  }

  // Phase 2: Coalesce entries with different IDs that occupy the exact same locationKey.
  // Because compareEntryRecency is a strict total order, keeping winner.id + min(addedAt) is
  // strictly commutative and associative regardless of local/remote argument order.
  const byLocation = new Map<string, TaggedEntry>();
  for (const tagged of byId.values()) {
    const loc = locationKey(tagged.entry.canonicalKey, tagged.entry.rootFolder, tagged.entry.folderPath);
    const existing = byLocation.get(loc);
    if (!existing) {
      byLocation.set(loc, tagged);
      continue;
    }

    const cmp = compareEntryRecency(tagged.entry, existing.entry);
    const minAddedAt = Math.min(existing.entry.addedAt, tagged.entry.addedAt);
    const localChromeId = existing.localChromeId ?? tagged.localChromeId;
    const isCrossStorePair = existing.fromLocal !== tagged.fromLocal;
    const timestampsDiffer = existing.entry.updatedAt !== tagged.entry.updatedAt
      || existing.entry.deletedAt !== tagged.entry.deletedAt;

    if (cmp > 0) {
      const winner: LocalBookmarkEntry = {
        ...tagged.entry,
        ...(localChromeId ? { chromeBookmarkId: localChromeId } : {}),
        addedAt: minAddedAt,
      };
      byLocation.set(loc, { entry: winner, fromLocal: tagged.fromLocal, localChromeId });
      if (isCrossStorePair) {
        if (timestampsDiffer) conflictsResolvedByTime++;
        if (tagged.fromLocal) keptLocal++;
        else appliedFromRemote++;
      }
    } else {
      const kept: LocalBookmarkEntry = {
        ...existing.entry,
        ...(localChromeId ? { chromeBookmarkId: localChromeId } : {}),
        addedAt: minAddedAt,
      };
      byLocation.set(loc, { entry: kept, fromLocal: existing.fromLocal, localChromeId });
      if (isCrossStorePair) {
        if (cmp < 0 && timestampsDiffer) conflictsResolvedByTime++;
        if (existing.fromLocal) keptLocal++;
        else appliedFromRemote++;
      }
    }
  }

  // Count pure remote additions that did not match any local entry by ID or locationKey.
  for (const tagged of byLocation.values()) {
    if (!tagged.fromLocal && !tagged.localChromeId && !localById.has(tagged.entry.id)) {
      const matchedInPhase2 = [...localById.values()].some(
        local => locationKey(local.canonicalKey, local.rootFolder, local.folderPath)
          === locationKey(tagged.entry.canonicalKey, tagged.entry.rootFolder, tagged.entry.folderPath),
      );
      if (!matchedInPhase2) appliedFromRemote++;
    }
  }

  let tombstonesPruned = 0;
  const bookmarks: LocalBookmarkEntry[] = [];
  for (const { entry } of byLocation.values()) {
    if (shouldPrune && entry.deletedAt !== null && entry.deletedAt < tombstoneCutoff) {
      tombstonesPruned++;
      continue;
    }
    bookmarks.push(entry);
  }

  return {
    store: {
      updatedAt: Math.max(localStore.updatedAt, remoteStore.updatedAt, now),
      deviceId: localStore.deviceId,
      bookmarks,
    },
    appliedFromRemote,
    keptLocal,
    conflictsResolvedByTime,
    tombstonesPruned,
  };
}
