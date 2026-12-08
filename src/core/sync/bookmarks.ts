import {
  deleteBookmarkMaps, getLocalHandle, listBookmarkMaps, logDiagnostic,
  putBookmarkMaps, setLocalHandle, webUrl,
} from '../db/library';
import type { BookmarkMap } from '../db/types';
import { canonicalKey } from '../lateron/url';
import { buildBookmarkHtml, parseBookmarkHtml } from './bookmark-html';
import type {
  BookmarkDiffEntry, BookmarkInitialSyncBaseline, BookmarkRootKey, BookmarkRootOption, BookmarkStoreMergeResult,
  BookmarkSyncPreview, BookmarkSyncSummary, BrowserBookmarkChangeEvent, InitialBookmarkSyncBackup,
  InitialBookmarkSyncContext, LocalBookmarkBackupInfo, LocalBookmarkEntry, LocalBookmarkImportInput,
  LocalBookmarkMergeResult, LocalBookmarksStore,
} from './types';

type TreeNode = chrome.bookmarks.BookmarkTreeNode;
type WebLocksNavigator = Navigator & {
  locks?: {
    request<T>(name: string, options: { ifAvailable?: boolean }, callback: (lock: unknown) => Promise<T>): Promise<T>;
    query?(): Promise<{ held?: Array<{ name?: string }> }>;
  };
};

const BOOKMARK_SYNC_LOCK_NAME = 'dotmark:bookmark-sync';
const BOOKMARK_CHANGELOG_LOCK_NAME = 'dotmark:bookmark-changelog';

export const BOOKMARK_PERMISSION: chrome.permissions.Permissions = { permissions: ['bookmarks'] };
export const LOCAL_BOOKMARKS_STORE_ID = 'local-bookmarks-store';
export const LOCAL_BOOKMARKS_BACKUP_HTML_ID = 'local-bookmarks-backup-html';
export const PRE_SYNC_SAFETY_BACKUP_ID = 'bookmark-pre-sync-safety-backup';
export const DEVICE_ID_HANDLE_ID = 'device-id';
export const BROWSER_BOOKMARK_CHANGELOG_ID = 'bookmark-browser-changelog';
export const BOOKMARK_TOMBSTONE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const PROFILE_KEY = 'browser-native';
const LAST_SYNC_HANDLE_ID = 'bookmark-sync-last-v2';
const ECHO_GUARD_HANDLE_ID = 'bookmark-sync-echo-guard';
const ECHO_GUARD_TTL_MS = 1_500;
const MAX_CHANGELOG_ENTRIES = 2000;

let syncLocked = false;
let changeLogWriteTail: Promise<void> = Promise.resolve();

export function isBookmarkSyncLocked(): boolean {
  return syncLocked;
}

function generateLocalBookmarkId(): string {
  if (typeof crypto?.randomUUID === 'function') return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function getBookmarkSyncDeviceId(): Promise<string> {
  const existing = await getLocalHandle<string>(DEVICE_ID_HANDLE_ID);
  if (existing && existing.trim()) return existing.trim();
  const created = `dev-${generateLocalBookmarkId()}`;
  await setLocalHandle(DEVICE_ID_HANDLE_ID, created);
  return created;
}

function finiteTime(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

function nullableFiniteTime(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

function normalizeRootFolder(value: unknown): BookmarkRootKey | undefined {
  if (value === 'bookmarks-bar' || value === 'other' || value === 'mobile') return value;
  return undefined;
}

function normalizeFolderPath(folderPath: unknown): string[] {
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

function pathKey(folderPath: string[]): string {
  return folderPath.map(segment => segment.toLocaleLowerCase()).join('\0');
}

function fullFolderKey(rootFolder: BookmarkRootKey, folderPath: string[]): string {
  return `${rootFolder}\0${pathKey(folderPath)}`;
}

function locationKey(canonical: string, rootFolder: BookmarkRootKey | undefined, folderPath: string[]): string {
  return `${canonical}\0${rootFolder ?? ''}\0${pathKey(folderPath)}`;
}

function syncHash(title: string, url: string, rootFolder: BookmarkRootKey, folderPath: string[]): string {
  return JSON.stringify([title, url, rootFolder, folderPath.map(segment => segment.toLocaleLowerCase())]);
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function entryEffectiveTimestamp(entry: Pick<LocalBookmarkEntry, 'updatedAt' | 'deletedAt'>): number {
  return Math.max(entry.updatedAt, entry.deletedAt ?? 0);
}

// Deterministic LWW comparison for multi-device convergence:
// 1) Higher effective timestamp wins;
// 2) On exact millisecond tie, higher syncVersion wins;
// 3) On exact tie, tombstone (deletedAt !== null) or code-unit higher (updatedBy, id) breaks tie consistently across all locales and devices.
function compareEntryRecency(a: LocalBookmarkEntry, b: LocalBookmarkEntry): number {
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

function classifyBrowserRoot(node: TreeNode): BookmarkRootKey {
  if (node.folderType === 'bookmarks-bar' || node.id === '1') return 'bookmarks-bar';
  if (node.folderType === 'mobile' || node.id === '3') return 'mobile';
  return 'other';
}

function sanitizeLocalEntry(raw: unknown, fallbackUpdatedAt?: number): LocalBookmarkEntry | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const valid = typeof record.url === 'string' ? webUrl(record.url) : undefined;
  const key = valid ? canonicalKey(valid.href) : '';
  if (!valid || !key) return undefined;
  const id = typeof record.id === 'string' && record.id.trim() ? record.id.trim() : generateLocalBookmarkId();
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

export async function getLocalBookmarksStore(): Promise<LocalBookmarksStore> {
  const [raw, backupHtml] = await Promise.all([
    getLocalHandle<string>(LOCAL_BOOKMARKS_STORE_ID),
    getLocalHandle<string>(LOCAL_BOOKMARKS_BACKUP_HTML_ID),
  ]);
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as Partial<LocalBookmarksStore>;
      const storeUpdatedAt = typeof parsed.updatedAt === 'number' && Number.isFinite(parsed.updatedAt) ? parsed.updatedAt : 0;
      const bookmarks = Array.isArray(parsed.bookmarks)
        ? parsed.bookmarks
          .map(entry => sanitizeLocalEntry(entry, storeUpdatedAt || undefined))
          .filter((entry): entry is LocalBookmarkEntry => Boolean(entry))
        : [];
      return {
        updatedAt: storeUpdatedAt,
        ...(typeof parsed.deviceId === 'string' && parsed.deviceId.trim() ? { deviceId: parsed.deviceId.trim() } : {}),
        bookmarks,
        ...(backupHtml ? { backupHtml } : {}),
      };
    } catch {
      // Fall through to backup HTML recovery if JSON store is malformed.
    }
  }
  if (backupHtml) {
    try {
      const parsed = parseBookmarkHtml(backupHtml);
      const bookmarks = parsed
        .map(item => sanitizeLocalEntry(item))
        .filter((entry): entry is LocalBookmarkEntry => Boolean(entry));
      return { updatedAt: 0, bookmarks, backupHtml };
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
  const backupHtml = buildBookmarkHtml(activeBookmarks);
  const serializedStore = JSON.stringify({ updatedAt, deviceId, bookmarks });
  await Promise.all([
    setLocalHandle(LOCAL_BOOKMARKS_STORE_ID, serializedStore),
    setLocalHandle(LOCAL_BOOKMARKS_BACKUP_HTML_ID, backupHtml),
  ]);
  return { updatedAt, deviceId, bookmarks, backupHtml };
}

export async function getLocalBookmarksBackupHtml(): Promise<string | undefined> {
  const existing = await getLocalHandle<string>(LOCAL_BOOKMARKS_BACKUP_HTML_ID);
  if (existing) return existing;
  const store = await getLocalBookmarksStore();
  const active = store.bookmarks.filter(entry => entry.deletedAt === null);
  if (active.length === 0) return undefined;
  return buildBookmarkHtml(active);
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
  await saveLocalBookmarksStore({ ...store, updatedAt: nextUpdatedAt, deviceId, bookmarks: nextBookmarks }, { now: nextUpdatedAt });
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
  await saveLocalBookmarksStore({ ...store, updatedAt: deletedAt, deviceId, bookmarks: nextBookmarks }, { now: deletedAt });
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
      id: item.id?.trim() || generateLocalBookmarkId(),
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

export async function getBrowserBookmarkChangeLog(): Promise<Record<string, BrowserBookmarkChangeEvent>> {
  const raw = await getLocalHandle<string>(BROWSER_BOOKMARK_CHANGELOG_ID);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const clean: Record<string, BrowserBookmarkChangeEvent> = {};
    for (const [id, value] of Object.entries(parsed)) {
      if (!value || typeof value !== 'object') continue;
      const row = value as Partial<BrowserBookmarkChangeEvent>;
      if ((row.kind === 'created' || row.kind === 'changed' || row.kind === 'moved' || row.kind === 'removed')
        && typeof row.at === 'number' && Number.isFinite(row.at) && row.at > 0) {
        clean[id] = { kind: row.kind, at: row.at };
      }
    }
    return clean;
  } catch {
    return {};
  }
}

async function isCrossTabBookmarkSyncActive(): Promise<boolean> {
  if (syncLocked) return true;
  const locks = (globalThis.navigator as WebLocksNavigator | undefined)?.locks;
  if (!locks || typeof locks.query !== 'function') return false;
  try {
    const snapshot = await locks.query();
    return Boolean(snapshot.held?.some(lock => lock.name === BOOKMARK_SYNC_LOCK_NAME));
  } catch {
    return false;
  }
}

async function withChangeLogLock<T>(task: () => Promise<T>): Promise<T> {
  const locks = (globalThis.navigator as WebLocksNavigator | undefined)?.locks;
  if (locks && typeof locks.request === 'function') {
    return locks.request(BOOKMARK_CHANGELOG_LOCK_NAME, {}, async () => task());
  }
  return task();
}

type EchoGuardPayload = {
  until?: number;
  clearAll?: boolean;
  /** Expected self-echo events keyed by `${kind}:${chromeBookmarkId}` -> remaining count. */
  expected?: Record<string, number>;
};

async function consumeGuardedEchoEvent(
  chromeBookmarkId: string,
  kind: BrowserBookmarkChangeEvent['kind'],
  now: number,
): Promise<boolean> {
  const raw = await getLocalHandle<string>(ECHO_GUARD_HANDLE_ID);
  if (!raw) return false;
  try {
    const parsed = JSON.parse(raw) as EchoGuardPayload;
    if (typeof parsed.until !== 'number' || now > parsed.until) return false;
    if (parsed.clearAll) return true;
    const key = `${kind}:${chromeBookmarkId}`;
    const remaining = parsed.expected?.[key] ?? 0;
    if (remaining <= 0) return false;
    const nextExpected = { ...parsed.expected };
    if (remaining <= 1) delete nextExpected[key];
    else nextExpected[key] = remaining - 1;
    await setLocalHandle(ECHO_GUARD_HANDLE_ID, JSON.stringify({ until: parsed.until, expected: nextExpected }));
    return true;
  } catch {
    return false;
  }
}

async function setEchoGuard(
  events: Array<{ id: string; kind: BrowserBookmarkChangeEvent['kind'] }>,
  options: { clearAll?: boolean; now?: number } = {},
): Promise<void> {
  const until = (options.now ?? Date.now()) + ECHO_GUARD_TTL_MS;
  if (options.clearAll) {
    await setLocalHandle(ECHO_GUARD_HANDLE_ID, JSON.stringify({ until, clearAll: true } satisfies EchoGuardPayload));
    return;
  }
  if (!events.length) return;
  const expected: Record<string, number> = {};
  for (const event of events) {
    const key = `${event.kind}:${event.id}`;
    expected[key] = (expected[key] ?? 0) + 1;
  }
  await setLocalHandle(ECHO_GUARD_HANDLE_ID, JSON.stringify({ until, expected } satisfies EchoGuardPayload));
}

export function recordBrowserBookmarkEvent(
  chromeBookmarkId: string,
  kind: BrowserBookmarkChangeEvent['kind'],
  at = Date.now(),
): Promise<void> {
  if (!chromeBookmarkId || syncLocked) return Promise.resolve();
  const next = changeLogWriteTail.then(() => withChangeLogLock(async () => {
    if (await isCrossTabBookmarkSyncActive()) return;
    if (await consumeGuardedEchoEvent(chromeBookmarkId, kind, Date.now())) return;
    const current = await getBrowserBookmarkChangeLog();
    current[chromeBookmarkId] = { kind, at };
    const entries = Object.entries(current);
    if (entries.length > MAX_CHANGELOG_ENTRIES) {
      entries.sort((first, second) => second[1].at - first[1].at);
      await setLocalHandle(BROWSER_BOOKMARK_CHANGELOG_ID, JSON.stringify(Object.fromEntries(entries.slice(0, MAX_CHANGELOG_ENTRIES))));
      return;
    }
    await setLocalHandle(BROWSER_BOOKMARK_CHANGELOG_ID, JSON.stringify(current));
  })).catch(() => {});
  changeLogWriteTail = next;
  return next;
}

async function pruneBrowserBookmarkChangeLog(consumedIds: Iterable<string>): Promise<void> {
  const toRemove = new Set(consumedIds);
  if (!toRemove.size) return;
  const next = changeLogWriteTail.then(() => withChangeLogLock(async () => {
    const current = await getBrowserBookmarkChangeLog();
    let changed = false;
    for (const id of toRemove) {
      if (id in current) {
        delete current[id];
        changed = true;
      }
    }
    if (changed) {
      await setLocalHandle(BROWSER_BOOKMARK_CHANGELOG_ID, JSON.stringify(current));
    }
  })).catch(() => {});
  changeLogWriteTail = next;
  await next;
}

function collectBookmarkIdsInSubtree(node: TreeNode, out: string[]) {
  if (node.url !== undefined) {
    out.push(node.id);
    return;
  }
  for (const child of node.children ?? []) {
    collectBookmarkIdsInSubtree(child, out);
  }
}

// Tracks real-time browser bookmark edits, moves, and deletions (while ignoring DotMark's own sync writes)
// so bidirectional timestamp reconciliation knows exact modification/deletion times.
export function initBrowserBookmarkChangeTracking(bookmarksApi = globalThis.chrome?.bookmarks): () => void {
  if (!bookmarksApi) return () => {};

  const recordSubtreeOrNode = (id: string, kind: 'changed' | 'moved', at: number) => {
    if (typeof bookmarksApi.getSubTree === 'function') {
      void bookmarksApi.getSubTree(id).then(nodes => {
        const node = nodes?.[0];
        if (!node) {
          void recordBrowserBookmarkEvent(id, kind, at);
          return;
        }
        const ids: string[] = [];
        collectBookmarkIdsInSubtree(node, ids);
        if (ids.length > 0) {
          for (const childId of ids) void recordBrowserBookmarkEvent(childId, kind, at);
          return;
        }
        void recordBrowserBookmarkEvent(id, kind, at);
      }).catch(() => {
        void recordBrowserBookmarkEvent(id, kind, at);
      });
      return;
    }
    void recordBrowserBookmarkEvent(id, kind, at);
  };

  const onCreated = (id: string, node: TreeNode) => {
    if (node.url !== undefined) void recordBrowserBookmarkEvent(id, 'created', finiteTime(node.dateAdded, Date.now()));
  };
  const onChanged = (id: string) => {
    recordSubtreeOrNode(id, 'changed', Date.now());
  };
  const onMoved = (id: string) => {
    recordSubtreeOrNode(id, 'moved', Date.now());
  };
  const onRemoved = (id: string, removeInfo: { node?: TreeNode }) => {
    const now = Date.now();
    if (removeInfo?.node) {
      const ids: string[] = [];
      collectBookmarkIdsInSubtree(removeInfo.node, ids);
      if (ids.length > 0) {
        for (const removedId of ids) void recordBrowserBookmarkEvent(removedId, 'removed', now);
        return;
      }
    }
    void recordBrowserBookmarkEvent(id, 'removed', now);
  };

  bookmarksApi.onCreated?.addListener(onCreated);
  bookmarksApi.onChanged?.addListener(onChanged);
  bookmarksApi.onMoved?.addListener(onMoved);
  bookmarksApi.onRemoved?.addListener(onRemoved);

  return () => {
    bookmarksApi.onCreated?.removeListener(onCreated);
    bookmarksApi.onChanged?.removeListener(onChanged);
    bookmarksApi.onMoved?.removeListener(onMoved);
    bookmarksApi.onRemoved?.removeListener(onRemoved);
  };
}

export function extractChromeBookmarksFromTree(tree: TreeNode[]): LocalBookmarkEntry[] {
  const entries: LocalBookmarkEntry[] = [];
  const seenLocations = new Set<string>();
  const at = Date.now();

  function walk(node: TreeNode, rootFolder: BookmarkRootKey, folderPath: string[]) {
    if (node.url !== undefined) {
      const valid = webUrl(node.url);
      const key = valid ? canonicalKey(valid.href) : '';
      if (!valid || !key) return;
      const loc = locationKey(key, rootFolder, folderPath);
      if (seenLocations.has(loc)) return;
      seenLocations.add(loc);
      const addedAt = finiteTime(node.dateAdded, at);
      entries.push({
        id: `chrome:${node.id}`,
        title: (node.title ?? '').trim().slice(0, 500) || valid.href,
        url: valid.href,
        canonicalKey: key,
        rootFolder,
        folderPath,
        addedAt,
        updatedAt: addedAt,
        deletedAt: null,
        chromeBookmarkId: node.id,
      });
      return;
    }

    for (const child of node.children ?? []) {
      if (child.url !== undefined) {
        walk(child, rootFolder, folderPath);
      } else {
        const segment = (child.title ?? '').trim().slice(0, 60);
        walk(child, rootFolder, segment ? [...folderPath, segment] : folderPath);
      }
    }
  }

  for (const root of tree) {
    for (const container of root.children ?? []) {
      if (container.url !== undefined || container.unmodifiable) continue;
      walk(container, classifyBrowserRoot(container), []);
    }
  }

  return entries;
}

export function listBookmarkRootOptions(tree: TreeNode[]): BookmarkRootOption[] {
  const roots = tree.flatMap(root => root.children ?? []);
  return roots
    .filter(node => node.url === undefined && !node.unmodifiable)
    .map(node => ({ id: node.id, title: node.title || node.id, folderType: node.folderType }));
}

export async function getLastBookmarkSync(): Promise<BookmarkSyncSummary | undefined> {
  const raw = await getLocalHandle<string>(LAST_SYNC_HANDLE_ID);
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<BookmarkSyncSummary> & { added?: number };
    if (typeof parsed.at !== 'number' || typeof parsed.targetPath !== 'string') return undefined;
    return {
      at: parsed.at,
      targetPath: parsed.targetPath,
      pulled: parsed.pulled ?? 0,
      pushed: parsed.pushed ?? parsed.added ?? 0,
      updated: parsed.updated ?? 0,
      deletedLocal: parsed.deletedLocal ?? 0,
      deletedChrome: parsed.deletedChrome ?? 0,
      unchanged: parsed.unchanged ?? 0,
      externalChanges: parsed.externalChanges ?? 0,
      localTotal: parsed.localTotal ?? 0,
    };
  } catch {
    return undefined;
  }
}

interface ChromeTargetEntry {
  node: TreeNode;
  url: string;
  key: string;
  rootFolder: BookmarkRootKey;
  rootTitle: string;
  folderPath: string[];
  parentId: string;
}

interface BrowserTreeIndex {
  containers: TreeNode[];
  rootsByKey: Map<BookmarkRootKey, TreeNode>;
  fallbackRootKey: BookmarkRootKey;
  rootTitles: string[];
  byId: Map<string, ChromeTargetEntry>;
  byLocation: Map<string, ChromeTargetEntry[]>;
  byKey: Map<string, ChromeTargetEntry[]>;
  foldersByFullKey: Map<string, TreeNode>;
}

function indexBrowserBookmarkTree(tree: TreeNode[]): BrowserTreeIndex {
  const rootsByKey = new Map<BookmarkRootKey, TreeNode>();
  const rootTitles: string[] = [];
  const byId = new Map<string, ChromeTargetEntry>();
  const byLocation = new Map<string, ChromeTargetEntry[]>();
  const byKey = new Map<string, ChromeTargetEntry[]>();
  const foldersByFullKey = new Map<string, TreeNode>();

  const containers = tree
    .flatMap(root => root.children ?? [])
    .filter(node => node.url === undefined && !node.unmodifiable);

  for (const container of containers) {
    const rootKey = classifyBrowserRoot(container);
    if (!rootsByKey.has(rootKey)) {
      rootsByKey.set(rootKey, container);
      rootTitles.push(container.title || rootKey);
    }
    const rootTitle = container.title || rootKey;

    function walk(folder: TreeNode, currentPath: string[]) {
      for (const child of folder.children ?? []) {
        if (child.url !== undefined) {
          const valid = webUrl(child.url);
          const key = valid ? canonicalKey(valid.href) : '';
          if (!valid || !key) continue;
          const entry: ChromeTargetEntry = {
            node: child,
            url: valid.href,
            key,
            rootFolder: rootKey,
            rootTitle,
            folderPath: currentPath,
            parentId: folder.id,
          };
          byId.set(child.id, entry);
          const loc = locationKey(key, rootKey, currentPath);
          const locList = byLocation.get(loc) ?? [];
          locList.push(entry);
          byLocation.set(loc, locList);
          const keyList = byKey.get(key) ?? [];
          keyList.push(entry);
          byKey.set(key, keyList);
          continue;
        }

        if (!child.unmodifiable) {
          const segment = (child.title ?? '').trim().slice(0, 60);
          if (!segment) {
            // Walk into unnamed Chrome folders (consistent with extractChromeBookmarksFromTree) so bookmarks inside are preserved.
            walk(child, currentPath);
            continue;
          }
          const nextPath = [...currentPath, segment];
          const folderKey = fullFolderKey(rootKey, nextPath);
          if (!foldersByFullKey.has(folderKey)) foldersByFullKey.set(folderKey, child);
          walk(child, nextPath);
        }
      }
    }

    walk(container, []);
  }

  const fallbackRootKey: BookmarkRootKey = rootsByKey.has('other')
    ? 'other'
    : rootsByKey.has('bookmarks-bar')
      ? 'bookmarks-bar'
      : [...rootsByKey.keys()][0] ?? 'other';

  return { containers, rootsByKey, fallbackRootKey, rootTitles, byId, byLocation, byKey, foldersByFullKey };
}

interface ComputedPlan {
  now: number;
  deviceId: string;
  preview: BookmarkSyncPreview;
  browserIndex: BrowserTreeIndex;
  localStore: LocalBookmarksStore;
  staleMapKeys: Array<[string, string]>;
  consumedChangeIds: string[];
  actions: {
    pulls: Array<{ chrome: ChromeTargetEntry; timestamp: number }>;
    pushes: Array<{ local: LocalBookmarkEntry; targetRoot: BookmarkRootKey }>;
    pushUpdates: Array<{ local: LocalBookmarkEntry; chrome: ChromeTargetEntry; targetRoot: BookmarkRootKey }>;
    pullUpdates: Array<{ local: LocalBookmarkEntry; chrome: ChromeTargetEntry; timestamp: number; revive?: boolean }>;
    deleteLocals: Array<{ local: LocalBookmarkEntry; deletedAt: number }>;
    deleteChromes: Array<{ local: LocalBookmarkEntry; chrome: ChromeTargetEntry }>;
    adopts: Array<{ local: LocalBookmarkEntry; chrome: ChromeTargetEntry }>;
  };
}

// True timestamp-based bidirectional reconciliation between DotMark's built-in bookmark store
// (including tombstones from local or cloud multi-device sync) and native browser bookmarks.
// Never reads or writes Project Boards.
async function computeBookmarkSyncPlan(
  bookmarksApi: typeof chrome.bookmarks,
  options: { now?: number } = {},
): Promise<ComputedPlan> {
  const now = options.now ?? Date.now();
  const [tree, localStore, existingMaps, changeLog, deviceId] = await Promise.all([
    bookmarksApi.getTree(),
    getLocalBookmarksStore(),
    listBookmarkMaps(PROFILE_KEY),
    getBrowserBookmarkChangeLog(),
    getBookmarkSyncDeviceId(),
  ]);

  const browserIndex = indexBrowserBookmarkTree(tree);
  if (browserIndex.rootsByKey.size === 0) throw new Error('NO_BOOKMARK_ROOT');

  const resolveRoot = (requested?: BookmarkRootKey): BookmarkRootKey => {
    if (requested && browserIndex.rootsByKey.has(requested)) return requested;
    return browserIndex.fallbackRootKey;
  };

  const rootTitleFor = (rootKey: BookmarkRootKey): string =>
    browserIndex.rootsByKey.get(rootKey)?.title || rootKey;

  const localById = new Map(localStore.bookmarks.map(entry => [entry.id, entry]));
  const mapByLocalId = new Map<string, BookmarkMap>();
  const staleMapKeys: Array<[string, string]> = [];

  for (const record of existingMaps) {
    if (!localById.has(record.itemId)) {
      staleMapKeys.push([record.profileKey, record.chromeBookmarkId]);
      continue;
    }
    if (!mapByLocalId.has(record.itemId)) {
      mapByLocalId.set(record.itemId, record);
    } else {
      staleMapKeys.push([record.profileKey, record.chromeBookmarkId]);
    }
  }

  const claimedChromeIds = new Set<string>();
  const consumedChangeIds: string[] = [];
  const pullFromChrome: BookmarkDiffEntry[] = [];
  const pushToChrome: BookmarkDiffEntry[] = [];
  const updated: BookmarkDiffEntry[] = [];
  const deleteFromLocal: BookmarkDiffEntry[] = [];
  const deleteFromChrome: BookmarkDiffEntry[] = [];

  const pulls: Array<{ chrome: ChromeTargetEntry; timestamp: number }> = [];
  const pushes: Array<{ local: LocalBookmarkEntry; targetRoot: BookmarkRootKey }> = [];
  const pushUpdates: Array<{ local: LocalBookmarkEntry; chrome: ChromeTargetEntry; targetRoot: BookmarkRootKey }> = [];
  const pullUpdates: Array<{ local: LocalBookmarkEntry; chrome: ChromeTargetEntry; timestamp: number; revive?: boolean }> = [];
  const deleteLocals: Array<{ local: LocalBookmarkEntry; deletedAt: number }> = [];
  const deleteChromes: Array<{ local: LocalBookmarkEntry; chrome: ChromeTargetEntry }> = [];
  const adopts: Array<{ local: LocalBookmarkEntry; chrome: ChromeTargetEntry }> = [];
  let unchangedCount = 0;
  let externalChanges = 0;

  function findUnclaimedByLocation(
    key: string,
    rootFolder: BookmarkRootKey,
    folderPath: string[],
  ): ChromeTargetEntry | undefined {
    const candidates = browserIndex.byLocation.get(locationKey(key, rootFolder, folderPath)) ?? [];
    return candidates.find(entry => !claimedChromeIds.has(entry.node.id));
  }

  function findUnclaimedByKey(key: string): ChromeTargetEntry | undefined {
    const candidates = browserIndex.byKey.get(key) ?? [];
    return candidates.find(entry => !claimedChromeIds.has(entry.node.id));
  }

  function resolveBrowserModifiedAt(
    chromeEntry: ChromeTargetEntry,
    mapping: BookmarkMap | undefined,
    browserChangedSinceSync: boolean,
  ): number {
    const event = changeLog[chromeEntry.node.id];
    if (event) {
      consumedChangeIds.push(chromeEntry.node.id);
      return Math.max(event.at, finiteTime(chromeEntry.node.dateAdded, 0));
    }
    const dateAdded = finiteTime(chromeEntry.node.dateAdded, 0);
    if (browserChangedSinceSync && mapping) {
      return Math.max(dateAdded, mapping.updatedAt + 1, now);
    }
    return dateAdded;
  }

  // Process active entries first so tombstones don't accidentally steal an active entry's Chrome bookmark on duplicate URLs.
  const orderedLocal = [
    ...localStore.bookmarks.filter(entry => entry.deletedAt === null),
    ...localStore.bookmarks.filter(entry => entry.deletedAt !== null),
  ];

  for (const local of orderedLocal) {
    const targetRoot = resolveRoot(local.rootFolder);
    const localHash = syncHash(local.title, local.url, targetRoot, local.folderPath);
    const mapping = mapByLocalId.get(local.id);

    // --- TOMBSTONED LOCAL / CLOUD ENTRY ---
    if (local.deletedAt !== null) {
      let liveEntry: ChromeTargetEntry | undefined;
      if (mapping) {
        const mapped = browserIndex.byId.get(mapping.chromeBookmarkId);
        if (mapped && !claimedChromeIds.has(mapped.node.id)) {
          liveEntry = mapped;
          claimedChromeIds.add(mapped.node.id);
        } else {
          staleMapKeys.push([mapping.profileKey, mapping.chromeBookmarkId]);
        }
      }
      if (!liveEntry && local.chromeBookmarkId) {
        const byChromeId = browserIndex.byId.get(local.chromeBookmarkId);
        if (byChromeId && !claimedChromeIds.has(byChromeId.node.id)) {
          liveEntry = byChromeId;
          claimedChromeIds.add(byChromeId.node.id);
        }
      }
      if (!liveEntry) {
        const exact = findUnclaimedByLocation(local.canonicalKey, targetRoot, local.folderPath);
        if (exact) {
          liveEntry = exact;
          claimedChromeIds.add(exact.node.id);
        }
      }
      if (!liveEntry) continue;

      const liveTitle = liveEntry.node.title || liveEntry.url;
      const liveHash = syncHash(liveTitle, liveEntry.url, liveEntry.rootFolder, liveEntry.folderPath);
      const browserChanged = mapping ? liveHash !== mapping.lastSyncedHash : false;
      const browserEffectiveAt = resolveBrowserModifiedAt(liveEntry, mapping, browserChanged);

      if (browserEffectiveAt > local.deletedAt) {
        // Browser re-added or edited this bookmark more recently than our deletion -> revive in local store!
        externalChanges++;
        pullFromChrome.push({
          kind: 'pull',
          localId: local.id,
          chromeBookmarkId: liveEntry.node.id,
          title: liveTitle,
          url: liveEntry.url,
          rootFolder: liveEntry.rootFolder,
          rootTitle: liveEntry.rootTitle,
          folderPath: liveEntry.folderPath,
          externalChange: true,
          sourceTimestamp: browserEffectiveAt,
        });
        pullUpdates.push({ local, chrome: liveEntry, timestamp: browserEffectiveAt, revive: true });
      } else {
        // Local/cloud deletion is newer -> propagate deletion to browser!
        if (mapping) staleMapKeys.push([mapping.profileKey, mapping.chromeBookmarkId]);
        deleteFromChrome.push({
          kind: 'delete-chrome',
          localId: local.id,
          chromeBookmarkId: liveEntry.node.id,
          title: liveTitle,
          url: liveEntry.url,
          rootFolder: liveEntry.rootFolder,
          rootTitle: liveEntry.rootTitle,
          folderPath: liveEntry.folderPath,
          sourceTimestamp: local.deletedAt,
        });
        deleteChromes.push({ local, chrome: liveEntry });
      }
      continue;
    }

    // --- ACTIVE LOCAL ENTRY ---
    let liveEntry: ChromeTargetEntry | undefined;
    let browserChangedSinceSync = false;

    if (mapping) {
      const mapped = browserIndex.byId.get(mapping.chromeBookmarkId);
      if (mapped && !claimedChromeIds.has(mapped.node.id)) {
        liveEntry = mapped;
        claimedChromeIds.add(mapped.node.id);
        const liveHash = syncHash(mapped.node.title || mapped.url, mapped.url, mapped.rootFolder, mapped.folderPath);
        if (liveHash !== mapping.lastSyncedHash) {
          browserChangedSinceSync = true;
          externalChanges++;
        }
      } else {
        // Previously synced bookmark was deleted in the browser!
        staleMapKeys.push([mapping.profileKey, mapping.chromeBookmarkId]);
        externalChanges++;
        const removedEvent = changeLog[mapping.chromeBookmarkId];
        if (removedEvent) consumedChangeIds.push(mapping.chromeBookmarkId);
        const browserDeletedAt = removedEvent?.kind === 'removed'
          ? removedEvent.at
          : Math.max(mapping.updatedAt + 1, now);
        const localChangedSinceSync = localHash !== mapping.lastSyncedHash;

        if (localChangedSinceSync && local.updatedAt > browserDeletedAt) {
          // Local/cloud edit happened AFTER the browser deletion -> newer local edit wins and recreates in Chrome!
          pushToChrome.push({
            kind: 'push',
            localId: local.id,
            title: local.title,
            url: local.url,
            rootFolder: targetRoot,
            rootTitle: rootTitleFor(targetRoot),
            folderPath: local.folderPath,
            externalChange: true,
            sourceTimestamp: local.updatedAt,
          });
          pushes.push({ local, targetRoot });
        } else {
          // Browser deletion is newer -> propagate deletion to local store (tombstone so other devices delete too!).
          deleteFromLocal.push({
            kind: 'delete-local',
            localId: local.id,
            chromeBookmarkId: mapping.chromeBookmarkId,
            title: local.title,
            url: local.url,
            rootFolder: targetRoot,
            rootTitle: rootTitleFor(targetRoot),
            folderPath: local.folderPath,
            externalChange: true,
            sourceTimestamp: browserDeletedAt,
          });
          deleteLocals.push({ local, deletedAt: browserDeletedAt });
        }
        continue;
      }
    }

    if (!liveEntry && local.chromeBookmarkId) {
      const byChromeId = browserIndex.byId.get(local.chromeBookmarkId);
      if (byChromeId && !claimedChromeIds.has(byChromeId.node.id)) {
        liveEntry = byChromeId;
        claimedChromeIds.add(byChromeId.node.id);
      }
    }

    if (!liveEntry) {
      const exact = findUnclaimedByLocation(local.canonicalKey, targetRoot, local.folderPath);
      if (exact) {
        liveEntry = exact;
        claimedChromeIds.add(exact.node.id);
      }
    }

    if (!liveEntry && !local.rootFolder && local.folderPath.length === 0) {
      // Only fall back to key-only adoption for legacy rootless/pathless entries so duplicate URLs in distinct folders are never hijacked.
      const adopted = findUnclaimedByKey(local.canonicalKey);
      if (adopted) {
        liveEntry = adopted;
        claimedChromeIds.add(adopted.node.id);
      }
    }

    if (!liveEntry) {
      pushToChrome.push({
        kind: 'push',
        localId: local.id,
        title: local.title,
        url: local.url,
        rootFolder: targetRoot,
        rootTitle: rootTitleFor(targetRoot),
        folderPath: local.folderPath,
        sourceTimestamp: local.updatedAt,
      });
      pushes.push({ local, targetRoot });
      continue;
    }

    const liveTitle = liveEntry.node.title || liveEntry.url;
    const liveHash = syncHash(liveTitle, liveEntry.url, liveEntry.rootFolder, liveEntry.folderPath);
    const effectiveTargetRoot = local.rootFolder ? targetRoot : liveEntry.rootFolder;
    const effectiveLocalHash = syncHash(local.title, local.url, effectiveTargetRoot, local.folderPath);

    if (liveHash === effectiveLocalHash) {
      unchangedCount++;
      if (changeLog[liveEntry.node.id]) consumedChangeIds.push(liveEntry.node.id);
      if (!mapping || mapping.chromeBookmarkId !== liveEntry.node.id || mapping.lastSyncedHash !== liveHash
        || local.chromeBookmarkId !== liveEntry.node.id || local.rootFolder !== liveEntry.rootFolder) {
        adopts.push({ local, chrome: liveEntry });
      }
      continue;
    }

    const localChangedSinceSync = mapping ? effectiveLocalHash !== mapping.lastSyncedHash : false;
    const browserModifiedAt = resolveBrowserModifiedAt(liveEntry, mapping, browserChangedSinceSync);

    let preferBrowser: boolean;
    if (mapping && browserChangedSinceSync && !localChangedSinceSync) {
      preferBrowser = true;
    } else if (mapping && localChangedSinceSync && !browserChangedSinceSync) {
      preferBrowser = false;
    } else {
      // Concurrent edits on both sides (or first-time merge): latest timestamp wins!
      preferBrowser = browserModifiedAt > local.updatedAt;
    }

    if (preferBrowser) {
      updated.push({
        kind: 'update',
        localId: local.id,
        chromeBookmarkId: liveEntry.node.id,
        title: liveTitle,
        url: liveEntry.url,
        rootFolder: liveEntry.rootFolder,
        rootTitle: liveEntry.rootTitle,
        folderPath: liveEntry.folderPath,
        externalChange: true,
        sourceTimestamp: browserModifiedAt,
      });
      pullUpdates.push({ local, chrome: liveEntry, timestamp: browserModifiedAt });
    } else {
      updated.push({
        kind: 'update',
        localId: local.id,
        chromeBookmarkId: liveEntry.node.id,
        title: local.title,
        url: local.url,
        rootFolder: effectiveTargetRoot,
        rootTitle: rootTitleFor(effectiveTargetRoot),
        folderPath: local.folderPath,
        externalChange: browserChangedSinceSync,
        sourceTimestamp: local.updatedAt,
      });
      pushUpdates.push({ local, chrome: liveEntry, targetRoot: effectiveTargetRoot });
    }
  }

  for (const chromeEntry of browserIndex.byId.values()) {
    if (claimedChromeIds.has(chromeEntry.node.id)) continue;
    const event = changeLog[chromeEntry.node.id];
    if (event) consumedChangeIds.push(chromeEntry.node.id);
    const ts = Math.max(finiteTime(chromeEntry.node.dateAdded, now), event?.at ?? 0);
    pullFromChrome.push({
      kind: 'pull',
      chromeBookmarkId: chromeEntry.node.id,
      title: chromeEntry.node.title || chromeEntry.url,
      url: chromeEntry.url,
      rootFolder: chromeEntry.rootFolder,
      rootTitle: chromeEntry.rootTitle,
      folderPath: chromeEntry.folderPath,
      sourceTimestamp: ts,
    });
    pulls.push({ chrome: chromeEntry, timestamp: ts });
  }

  const targetPath = browserIndex.rootTitles.join(' · ');
  const activeLocalCount = localStore.bookmarks.filter(entry => entry.deletedAt === null).length;

  return {
    now,
    deviceId,
    preview: {
      targetPath,
      rootTitles: browserIndex.rootTitles,
      localCount: activeLocalCount,
      browserCount: browserIndex.byId.size,
      pullFromChrome,
      pushToChrome,
      updated,
      deleteFromLocal,
      deleteFromChrome,
      unchangedCount,
      externalChanges,
    },
    browserIndex,
    localStore,
    staleMapKeys,
    consumedChangeIds,
    actions: { pulls, pushes, pushUpdates, pullUpdates, deleteLocals, deleteChromes, adopts },
  };
}

export async function previewBookmarkSync(
  bookmarksApi: typeof chrome.bookmarks = chrome.bookmarks,
  options: { now?: number } = {},
): Promise<BookmarkSyncPreview> {
  const plan = await computeBookmarkSyncPlan(bookmarksApi, options);
  await logDiagnostic('bookmark-sync', 'previewed');
  return plan.preview;
}

async function withCrossTabBookmarkSyncLock<T>(task: () => Promise<T>): Promise<T> {
  if (syncLocked) throw new Error('SYNC_IN_PROGRESS');
  const locks = (globalThis.navigator as WebLocksNavigator | undefined)?.locks;
  if (locks && typeof locks.request === 'function') {
    return locks.request(BOOKMARK_SYNC_LOCK_NAME, { ifAvailable: true }, async lock => {
      if (!lock) throw new Error('SYNC_IN_PROGRESS');
      syncLocked = true;
      try {
        return await task();
      } finally {
        syncLocked = false;
      }
    });
  }
  syncLocked = true;
  try {
    return await task();
  } finally {
    syncLocked = false;
  }
}

export async function hasCompletedBookmarkSync(): Promise<boolean> {
  return Boolean(await getLastBookmarkSync());
}

export async function inspectInitialBookmarkSync(
  bookmarksApi: typeof chrome.bookmarks = chrome.bookmarks,
): Promise<InitialBookmarkSyncContext> {
  const [tree, localStore] = await Promise.all([
    bookmarksApi.getTree(),
    getLocalBookmarksStore(),
  ]);
  const browserIndex = indexBrowserBookmarkTree(tree);
  const localCount = localStore.bookmarks.filter(entry => entry.deletedAt === null).length;
  return {
    browserCount: browserIndex.byId.size,
    localCount,
    rootTitles: browserIndex.rootTitles,
    targetPath: browserIndex.rootTitles.join(' · '),
  };
}

export async function buildPreSyncBackupHtml(
  baseline: BookmarkInitialSyncBaseline,
  bookmarksApi: typeof chrome.bookmarks = chrome.bookmarks,
): Promise<InitialBookmarkSyncBackup> {
  const [tree, localStore] = await Promise.all([
    bookmarksApi.getTree(),
    getLocalBookmarksStore(),
  ]);
  const activeLocal = localStore.bookmarks.filter(entry => entry.deletedAt === null);
  const browserEntries = extractChromeBookmarksFromTree(tree);

  if (baseline === 'browser') {
    if (activeLocal.length > 0) {
      return { html: buildBookmarkHtml(activeLocal), count: activeLocal.length, source: 'dotmark' };
    }
    return { html: buildBookmarkHtml(browserEntries), count: browserEntries.length, source: 'browser' };
  }
  if (browserEntries.length > 0) {
    return { html: buildBookmarkHtml(browserEntries), count: browserEntries.length, source: 'browser' };
  }
  return { html: buildBookmarkHtml(activeLocal), count: activeLocal.length, source: 'dotmark' };
}

async function clearBrowserBookmarkNode(bookmarksApi: typeof chrome.bookmarks, node: TreeNode): Promise<void> {
  if (node.unmodifiable) return;
  if (node.url !== undefined) {
    await bookmarksApi.remove(node.id).catch(() => {});
    return;
  }
  if (typeof bookmarksApi.removeTree === 'function') {
    await bookmarksApi.removeTree(node.id).catch(() => {});
    return;
  }
  for (const child of [...(node.children ?? [])]) {
    await clearBrowserBookmarkNode(bookmarksApi, child);
  }
  await bookmarksApi.remove(node.id).catch(() => {});
}

export async function savePreSyncSafetyBackup(html: string): Promise<void> {
  await setLocalHandle(PRE_SYNC_SAFETY_BACKUP_ID, html);
}

export async function getPreSyncSafetyBackup(): Promise<string | undefined> {
  return getLocalHandle<string>(PRE_SYNC_SAFETY_BACKUP_ID);
}

async function clearBrowserBookmarkChangeLog(): Promise<void> {
  const next = changeLogWriteTail.then(() => withChangeLogLock(async () => {
    await setLocalHandle(BROWSER_BOOKMARK_CHANGELOG_ID, '{}');
  })).catch(() => {});
  changeLogWriteTail = next;
  await next;
}

export async function runInitialBookmarkSync(
  baseline: BookmarkInitialSyncBaseline,
  bookmarksApi: typeof chrome.bookmarks = chrome.bookmarks,
  options: { now?: number } = {},
): Promise<BookmarkSyncSummary> {
  return withCrossTabBookmarkSyncLock(async () => {
    try {
      const at = options.now ?? Date.now();
      const [tree, localStore, existingMaps, deviceId] = await Promise.all([
        bookmarksApi.getTree(),
        getLocalBookmarksStore(),
        listBookmarkMaps(PROFILE_KEY),
        getBookmarkSyncDeviceId(),
      ]);
      const browserIndex = indexBrowserBookmarkTree(tree);
      const targetPath = browserIndex.rootTitles.join(' · ');
      const previousMaps: Array<[string, string]> = existingMaps.map(record => [record.profileKey, record.chromeBookmarkId]);

      if (baseline === 'browser') {
        const previousLocalCount = localStore.bookmarks.filter(entry => entry.deletedAt === null).length;
        const nextBookmarks: LocalBookmarkEntry[] = [];
        const recordsToPut: BookmarkMap[] = [];

        for (const chromeEntry of browserIndex.byId.values()) {
          const title = (chromeEntry.node.title || '').trim().slice(0, 500) || chromeEntry.url;
          const localEntry: LocalBookmarkEntry = {
            id: generateLocalBookmarkId(),
            title,
            url: chromeEntry.url,
            canonicalKey: chromeEntry.key,
            rootFolder: chromeEntry.rootFolder,
            folderPath: [...chromeEntry.folderPath],
            addedAt: finiteTime(chromeEntry.node.dateAdded, at),
            updatedAt: at,
            deletedAt: null,
            updatedBy: deviceId,
            syncVersion: 1,
            chromeBookmarkId: chromeEntry.node.id,
          };
          nextBookmarks.push(localEntry);
          recordsToPut.push({
            profileKey: PROFILE_KEY,
            itemId: localEntry.id,
            chromeBookmarkId: chromeEntry.node.id,
            targetFolderId: chromeEntry.parentId,
            lastSyncedHash: syncHash(localEntry.title, localEntry.url, chromeEntry.rootFolder, localEntry.folderPath),
            updatedAt: at,
          });
        }

        await saveLocalBookmarksStore({ updatedAt: at, deviceId, bookmarks: nextBookmarks }, { now: at, pruneTombstones: true });
        if (previousMaps.length) await deleteBookmarkMaps(previousMaps);
        if (recordsToPut.length) await putBookmarkMaps(recordsToPut);
        await clearBrowserBookmarkChangeLog();

        const summary: BookmarkSyncSummary = {
          at,
          targetPath,
          pulled: nextBookmarks.length,
          pushed: 0,
          updated: 0,
          deletedLocal: previousLocalCount,
          deletedChrome: 0,
          unchanged: 0,
          externalChanges: 0,
          localTotal: nextBookmarks.length,
        };
        await setLocalHandle(LAST_SYNC_HANDLE_ID, JSON.stringify(summary));
        await logDiagnostic('bookmark-sync', 'synced');
        return summary;
      }

      // baseline === 'dotmark': replace browser native bookmarks with DotMark local bookmarks.
      const previousBrowserCount = browserIndex.byId.size;
      const activeLocal = localStore.bookmarks
        .filter(entry => entry.deletedAt === null)
        .map(entry => ({ ...entry }));

      for (const rootContainer of browserIndex.containers) {
        for (const child of [...(rootContainer.children ?? [])]) {
          await clearBrowserBookmarkNode(bookmarksApi, child);
        }
      }

      const folderIdByFullKey = new Map<string, string>();
      async function ensureFolderId(rootKey: BookmarkRootKey, folderPath: string[]): Promise<string> {
        const rootNode = browserIndex.rootsByKey.get(rootKey)
          ?? browserIndex.rootsByKey.get(browserIndex.fallbackRootKey);
        if (!rootNode) throw new Error('NO_BOOKMARK_ROOT');
        let currentParentId = rootNode.id;
        const prefix: string[] = [];
        for (const segment of folderPath) {
          prefix.push(segment);
          const key = fullFolderKey(rootKey, prefix);
          const existingId = folderIdByFullKey.get(key);
          if (existingId) {
            currentParentId = existingId;
            continue;
          }
          const created = await bookmarksApi.create({ parentId: currentParentId, title: segment });
          folderIdByFullKey.set(key, created.id);
          currentParentId = created.id;
        }
        return currentParentId;
      }

      const resolveRoot = (root?: BookmarkRootKey): BookmarkRootKey => (
        root && browserIndex.rootsByKey.has(root) ? root : browserIndex.fallbackRootKey
      );

      const recordsToPut: BookmarkMap[] = [];
      for (const entry of activeLocal) {
        const targetRoot = resolveRoot(entry.rootFolder);
        const targetFolderId = await ensureFolderId(targetRoot, entry.folderPath);
        const created = await bookmarksApi.create({
          parentId: targetFolderId,
          title: entry.title,
          url: entry.url,
        });
        entry.chromeBookmarkId = created.id;
        entry.rootFolder = targetRoot;
        entry.deletedAt = null;
        entry.updatedAt = Math.max(entry.updatedAt, at);
        entry.updatedBy = deviceId;
        entry.syncVersion = (entry.syncVersion ?? 0) + 1;
        recordsToPut.push({
          profileKey: PROFILE_KEY,
          itemId: entry.id,
          chromeBookmarkId: created.id,
          targetFolderId,
          lastSyncedHash: syncHash(entry.title, entry.url, targetRoot, entry.folderPath),
          updatedAt: at,
        });
      }

      await saveLocalBookmarksStore({ updatedAt: at, deviceId, bookmarks: activeLocal }, { now: at, pruneTombstones: true });
      if (previousMaps.length) await deleteBookmarkMaps(previousMaps);
      if (recordsToPut.length) await putBookmarkMaps(recordsToPut);
      await clearBrowserBookmarkChangeLog();
      await setEchoGuard([], { clearAll: true, now: Date.now() });

      const summary: BookmarkSyncSummary = {
        at,
        targetPath,
        pulled: 0,
        pushed: activeLocal.length,
        updated: 0,
        deletedLocal: 0,
        deletedChrome: previousBrowserCount,
        unchanged: 0,
        externalChanges: 0,
        localTotal: activeLocal.length,
      };
      await setLocalHandle(LAST_SYNC_HANDLE_ID, JSON.stringify(summary));
      await logDiagnostic('bookmark-sync', 'synced');
      return summary;
    } catch (error) {
      await logDiagnostic('bookmark-sync', 'failed');
      throw error;
    }
  });
}

export async function runBookmarkSync(
  bookmarksApi: typeof chrome.bookmarks = chrome.bookmarks,
  options: { now?: number } = {},
): Promise<BookmarkSyncSummary> {
  return withCrossTabBookmarkSyncLock(async () => {
    try {
      const plan = await computeBookmarkSyncPlan(bookmarksApi, options);
      const folderIdByFullKey = new Map<string, string>();
      for (const [key, node] of plan.browserIndex.foldersByFullKey.entries()) {
        folderIdByFullKey.set(key, node.id);
      }

      async function ensureFolderId(rootKey: BookmarkRootKey, folderPath: string[]): Promise<string> {
        const rootNode = plan.browserIndex.rootsByKey.get(rootKey)
          ?? plan.browserIndex.rootsByKey.get(plan.browserIndex.fallbackRootKey);
        if (!rootNode) throw new Error('NO_BOOKMARK_ROOT');
        let currentParentId = rootNode.id;
        const prefix: string[] = [];
        for (const segment of folderPath) {
          prefix.push(segment);
          const key = fullFolderKey(rootKey, prefix);
          const existingId = folderIdByFullKey.get(key);
          if (existingId) {
            currentParentId = existingId;
            continue;
          }
          const created = await bookmarksApi.create({ parentId: currentParentId, title: segment });
          folderIdByFullKey.set(key, created.id);
          currentParentId = created.id;
        }
        return currentParentId;
      }

      const keysToDelete: Array<[string, string]> = [...plan.staleMapKeys];
      const recordsToPut: BookmarkMap[] = [];
      const touchedChangeIds = new Set<string>(plan.consumedChangeIds);
      const expectedEchoEvents: Array<{ id: string; kind: BrowserBookmarkChangeEvent['kind'] }> = [];
      const at = plan.now;
      const nextBookmarks = plan.localStore.bookmarks.map(entry => ({ ...entry }));
      const nextById = new Map(nextBookmarks.map(entry => [entry.id, entry]));
      let storeChanged = !plan.localStore.backupHtml;

      for (const adopted of plan.actions.adopts) {
        const target = nextById.get(adopted.local.id);
        if (target) {
          if (target.chromeBookmarkId !== adopted.chrome.node.id) {
            target.chromeBookmarkId = adopted.chrome.node.id;
            storeChanged = true;
          }
          if (target.rootFolder !== adopted.chrome.rootFolder) {
            target.rootFolder = adopted.chrome.rootFolder;
            storeChanged = true;
          }
        }
        recordsToPut.push({
          profileKey: PROFILE_KEY,
          itemId: adopted.local.id,
          chromeBookmarkId: adopted.chrome.node.id,
          targetFolderId: adopted.chrome.parentId,
          lastSyncedHash: syncHash(adopted.local.title, adopted.local.url, adopted.chrome.rootFolder, adopted.local.folderPath),
          updatedAt: at,
        });
      }

      for (const { chrome: chromeEntry, timestamp } of plan.actions.pulls) {
        const title = (chromeEntry.node.title || '').trim().slice(0, 500) || chromeEntry.url;
        const localEntry: LocalBookmarkEntry = {
          id: generateLocalBookmarkId(),
          title,
          url: chromeEntry.url,
          canonicalKey: chromeEntry.key,
          rootFolder: chromeEntry.rootFolder,
          folderPath: [...chromeEntry.folderPath],
          addedAt: finiteTime(chromeEntry.node.dateAdded, timestamp),
          updatedAt: timestamp,
          deletedAt: null,
          updatedBy: plan.deviceId,
          syncVersion: 1,
          chromeBookmarkId: chromeEntry.node.id,
        };
        nextBookmarks.push(localEntry);
        nextById.set(localEntry.id, localEntry);
        storeChanged = true;
        recordsToPut.push({
          profileKey: PROFILE_KEY,
          itemId: localEntry.id,
          chromeBookmarkId: chromeEntry.node.id,
          targetFolderId: chromeEntry.parentId,
          lastSyncedHash: syncHash(localEntry.title, localEntry.url, chromeEntry.rootFolder, localEntry.folderPath),
          updatedAt: at,
        });
      }

      for (const push of plan.actions.pushes) {
        const targetFolderId = await ensureFolderId(push.targetRoot, push.local.folderPath);
        const created = await bookmarksApi.create({
          parentId: targetFolderId,
          title: push.local.title,
          url: push.local.url,
        });
        touchedChangeIds.add(created.id);
        expectedEchoEvents.push({ id: created.id, kind: 'created' });
        const target = nextById.get(push.local.id);
        if (target) {
          target.chromeBookmarkId = created.id;
          target.rootFolder = push.targetRoot;
          target.deletedAt = null;
          storeChanged = true;
        }
        recordsToPut.push({
          profileKey: PROFILE_KEY,
          itemId: push.local.id,
          chromeBookmarkId: created.id,
          targetFolderId,
          lastSyncedHash: syncHash(push.local.title, push.local.url, push.targetRoot, push.local.folderPath),
          updatedAt: at,
        });
      }

      for (const upd of plan.actions.pushUpdates) {
        const targetFolderId = await ensureFolderId(upd.targetRoot, upd.local.folderPath);
        if (upd.chrome.node.title !== upd.local.title || upd.chrome.url !== upd.local.url) {
          await bookmarksApi.update(upd.chrome.node.id, { title: upd.local.title, url: upd.local.url });
          expectedEchoEvents.push({ id: upd.chrome.node.id, kind: 'changed' });
        }
        if (upd.chrome.parentId !== targetFolderId) {
          await bookmarksApi.move(upd.chrome.node.id, { parentId: targetFolderId });
          expectedEchoEvents.push({ id: upd.chrome.node.id, kind: 'moved' });
        }
        touchedChangeIds.add(upd.chrome.node.id);
        const target = nextById.get(upd.local.id);
        if (target) {
          if (target.chromeBookmarkId !== upd.chrome.node.id || target.rootFolder !== upd.targetRoot) {
            target.chromeBookmarkId = upd.chrome.node.id;
            target.rootFolder = upd.targetRoot;
            storeChanged = true;
          }
        }
        recordsToPut.push({
          profileKey: PROFILE_KEY,
          itemId: upd.local.id,
          chromeBookmarkId: upd.chrome.node.id,
          targetFolderId,
          lastSyncedHash: syncHash(upd.local.title, upd.local.url, upd.targetRoot, upd.local.folderPath),
          updatedAt: at,
        });
      }

      for (const upd of plan.actions.pullUpdates) {
        const title = (upd.chrome.node.title || '').trim().slice(0, 500) || upd.chrome.url;
        const target = nextById.get(upd.local.id);
        if (target) {
          target.title = title;
          target.url = upd.chrome.url;
          target.canonicalKey = upd.chrome.key;
          target.rootFolder = upd.chrome.rootFolder;
          target.folderPath = [...upd.chrome.folderPath];
          target.chromeBookmarkId = upd.chrome.node.id;
          target.deletedAt = null;
          target.updatedAt = Math.max(upd.timestamp, target.updatedAt);
          target.updatedBy = plan.deviceId;
          target.syncVersion = (target.syncVersion ?? 0) + 1;
          storeChanged = true;
        }
        recordsToPut.push({
          profileKey: PROFILE_KEY,
          itemId: upd.local.id,
          chromeBookmarkId: upd.chrome.node.id,
          targetFolderId: upd.chrome.parentId,
          lastSyncedHash: syncHash(title, upd.chrome.url, upd.chrome.rootFolder, upd.chrome.folderPath),
          updatedAt: at,
        });
      }

      for (const del of plan.actions.deleteLocals) {
        const target = nextById.get(del.local.id);
        if (target) {
          target.deletedAt = del.deletedAt;
          target.updatedAt = Math.max(del.deletedAt, target.updatedAt);
          target.updatedBy = plan.deviceId;
          target.syncVersion = (target.syncVersion ?? 0) + 1;
          delete target.chromeBookmarkId;
          storeChanged = true;
        }
      }

      for (const del of plan.actions.deleteChromes) {
        touchedChangeIds.add(del.chrome.node.id);
        expectedEchoEvents.push({ id: del.chrome.node.id, kind: 'removed' });
        try {
          await bookmarksApi.remove(del.chrome.node.id);
        } catch {
          // Bookmark already removed externally.
        }
        const target = nextById.get(del.local.id);
        if (target && target.chromeBookmarkId) {
          delete target.chromeBookmarkId;
          storeChanged = true;
        }
      }

      if (storeChanged) {
        await saveLocalBookmarksStore(
          { updatedAt: at, deviceId: plan.deviceId, bookmarks: nextBookmarks },
          { now: at, pruneTombstones: true },
        );
      }
      if (keysToDelete.length) await deleteBookmarkMaps(keysToDelete);
      if (recordsToPut.length) await putBookmarkMaps(recordsToPut);
      if (expectedEchoEvents.length) await setEchoGuard(expectedEchoEvents, { now: Date.now() });
      if (touchedChangeIds.size) await pruneBrowserBookmarkChangeLog(touchedChangeIds);

      const pulledCount = plan.actions.pulls.length + plan.actions.pullUpdates.filter(item => item.revive).length;
      const updatedCount = plan.actions.pushUpdates.length + plan.actions.pullUpdates.filter(item => !item.revive).length;
      const activeTotal = nextBookmarks.filter(entry => entry.deletedAt === null).length;

      const summary: BookmarkSyncSummary = {
        at,
        targetPath: plan.preview.targetPath,
        pulled: pulledCount,
        pushed: plan.actions.pushes.length,
        updated: updatedCount,
        deletedLocal: plan.actions.deleteLocals.length,
        deletedChrome: plan.actions.deleteChromes.length,
        unchanged: plan.preview.unchangedCount,
        externalChanges: plan.preview.externalChanges,
        localTotal: activeTotal,
      };
      await setLocalHandle(LAST_SYNC_HANDLE_ID, JSON.stringify(summary));
      await logDiagnostic('bookmark-sync', 'synced');
      return summary;
    } catch (error) {
      await logDiagnostic('bookmark-sync', 'failed');
      throw error;
    }
  });
}

// Phase 2 Step 1 primitive: absorbs browser-side bookmark additions, edits, moves, and deletions into
// LocalBookmarksStore WITHOUT mutating chrome.bookmarks and WITHOUT pruning tombstones prematurely
// (so local deletions remain intact for cloud upload in Step 2).
export async function absorbBrowserBookmarkChanges(
  bookmarksApi: typeof chrome.bookmarks = chrome.bookmarks,
  options: { now?: number } = {},
): Promise<{ store: LocalBookmarksStore; pulled: number; updated: number; deletedLocal: number }> {
  return withCrossTabBookmarkSyncLock(async () => {
    const plan = await computeBookmarkSyncPlan(bookmarksApi, options);
    const at = plan.now;
    const nextBookmarks = plan.localStore.bookmarks.map(entry => ({ ...entry }));
    const nextById = new Map(nextBookmarks.map(entry => [entry.id, entry]));
    const keysToDelete: Array<[string, string]> = [...plan.staleMapKeys];
    const recordsToPut: BookmarkMap[] = [];
    let storeChanged = false;

    for (const adopted of plan.actions.adopts) {
      const target = nextById.get(adopted.local.id);
      if (target) {
        if (target.chromeBookmarkId !== adopted.chrome.node.id) {
          target.chromeBookmarkId = adopted.chrome.node.id;
          storeChanged = true;
        }
        if (target.rootFolder !== adopted.chrome.rootFolder) {
          target.rootFolder = adopted.chrome.rootFolder;
          storeChanged = true;
        }
      }
      recordsToPut.push({
        profileKey: PROFILE_KEY,
        itemId: adopted.local.id,
        chromeBookmarkId: adopted.chrome.node.id,
        targetFolderId: adopted.chrome.parentId,
        lastSyncedHash: syncHash(adopted.local.title, adopted.local.url, adopted.chrome.rootFolder, adopted.local.folderPath),
        updatedAt: at,
      });
    }

    for (const { chrome: chromeEntry, timestamp } of plan.actions.pulls) {
      const title = (chromeEntry.node.title || '').trim().slice(0, 500) || chromeEntry.url;
      const localEntry: LocalBookmarkEntry = {
        id: generateLocalBookmarkId(),
        title,
        url: chromeEntry.url,
        canonicalKey: chromeEntry.key,
        rootFolder: chromeEntry.rootFolder,
        folderPath: [...chromeEntry.folderPath],
        addedAt: finiteTime(chromeEntry.node.dateAdded, timestamp),
        updatedAt: timestamp,
        deletedAt: null,
        updatedBy: plan.deviceId,
        syncVersion: 1,
        chromeBookmarkId: chromeEntry.node.id,
      };
      nextBookmarks.push(localEntry);
      nextById.set(localEntry.id, localEntry);
      storeChanged = true;
      recordsToPut.push({
        profileKey: PROFILE_KEY,
        itemId: localEntry.id,
        chromeBookmarkId: chromeEntry.node.id,
        targetFolderId: chromeEntry.parentId,
        lastSyncedHash: syncHash(localEntry.title, localEntry.url, chromeEntry.rootFolder, localEntry.folderPath),
        updatedAt: at,
      });
    }

    for (const upd of plan.actions.pullUpdates) {
      const title = (upd.chrome.node.title || '').trim().slice(0, 500) || upd.chrome.url;
      const target = nextById.get(upd.local.id);
      if (target) {
        target.title = title;
        target.url = upd.chrome.url;
        target.canonicalKey = upd.chrome.key;
        target.rootFolder = upd.chrome.rootFolder;
        target.folderPath = [...upd.chrome.folderPath];
        target.chromeBookmarkId = upd.chrome.node.id;
        target.deletedAt = null;
        target.updatedAt = Math.max(upd.timestamp, target.updatedAt);
        target.updatedBy = plan.deviceId;
        target.syncVersion = (target.syncVersion ?? 0) + 1;
        storeChanged = true;
      }
      recordsToPut.push({
        profileKey: PROFILE_KEY,
        itemId: upd.local.id,
        chromeBookmarkId: upd.chrome.node.id,
        targetFolderId: upd.chrome.parentId,
        lastSyncedHash: syncHash(title, upd.chrome.url, upd.chrome.rootFolder, upd.chrome.folderPath),
        updatedAt: at,
      });
    }

    for (const del of plan.actions.deleteLocals) {
      const target = nextById.get(del.local.id);
      if (target) {
        target.deletedAt = del.deletedAt;
        target.updatedAt = Math.max(del.deletedAt, target.updatedAt);
        target.updatedBy = plan.deviceId;
        target.syncVersion = (target.syncVersion ?? 0) + 1;
        delete target.chromeBookmarkId;
        storeChanged = true;
      }
    }

    const saved = storeChanged
      ? await saveLocalBookmarksStore(
          { updatedAt: at, deviceId: plan.deviceId, bookmarks: nextBookmarks },
          { now: at, pruneTombstones: false },
        )
      : plan.localStore;
    if (keysToDelete.length) await deleteBookmarkMaps(keysToDelete);
    if (recordsToPut.length) await putBookmarkMaps(recordsToPut);
    if (plan.consumedChangeIds.length) await pruneBrowserBookmarkChangeLog(plan.consumedChangeIds);

    return {
      store: saved,
      pulled: plan.actions.pulls.length + plan.actions.pullUpdates.filter(item => item.revive).length,
      updated: plan.actions.pullUpdates.filter(item => !item.revive).length,
      deletedLocal: plan.actions.deleteLocals.length,
    };
  });
}
