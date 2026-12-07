import {
  deleteBookmarkMaps, getLocalHandle, listBookmarkMaps, logDiagnostic,
  putBookmarkMaps, setLocalHandle, webUrl,
} from '../db/library';
import type { BookmarkMap } from '../db/types';
import { canonicalKey } from '../lateron/url';
import { buildBookmarkHtml, parseBookmarkHtml } from './bookmark-html';
import type {
  BookmarkDiffEntry, BookmarkRootKey, BookmarkRootOption, BookmarkSyncPreview, BookmarkSyncSummary,
  LocalBookmarkBackupInfo, LocalBookmarkEntry, LocalBookmarkImportInput, LocalBookmarkMergeResult,
  LocalBookmarksStore,
} from './types';

type TreeNode = chrome.bookmarks.BookmarkTreeNode;

export const BOOKMARK_PERMISSION: chrome.permissions.Permissions = { permissions: ['bookmarks'] };
export const LOCAL_BOOKMARKS_STORE_ID = 'local-bookmarks-store';
export const LOCAL_BOOKMARKS_BACKUP_HTML_ID = 'local-bookmarks-backup-html';

const PROFILE_KEY = 'browser-native';
const LAST_SYNC_HANDLE_ID = 'bookmark-sync-last-v2';

let syncLocked = false;

export function isBookmarkSyncLocked(): boolean {
  return syncLocked;
}

function generateLocalBookmarkId(): string {
  if (typeof crypto?.randomUUID === 'function') return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

function finiteTime(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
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
  return JSON.stringify([title, url, rootFolder, folderPath]);
}

function classifyBrowserRoot(node: TreeNode): BookmarkRootKey {
  if (node.folderType === 'bookmarks-bar' || node.id === '1') return 'bookmarks-bar';
  if (node.folderType === 'mobile' || node.id === '3') return 'mobile';
  return 'other';
}

function sanitizeLocalEntry(raw: unknown): LocalBookmarkEntry | undefined {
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
  return {
    id,
    title,
    url: valid.href,
    canonicalKey: key,
    ...(rootFolder ? { rootFolder } : {}),
    folderPath: normalizeFolderPath(record.folderPath),
    addedAt: finiteTime(record.addedAt, Date.now()),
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
      const bookmarks = Array.isArray(parsed.bookmarks)
        ? parsed.bookmarks.map(sanitizeLocalEntry).filter((entry): entry is LocalBookmarkEntry => Boolean(entry))
        : [];
      return {
        updatedAt: typeof parsed.updatedAt === 'number' && Number.isFinite(parsed.updatedAt) ? parsed.updatedAt : 0,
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

export async function saveLocalBookmarksStore(store: LocalBookmarksStore): Promise<LocalBookmarksStore> {
  const bookmarks = store.bookmarks
    .map(sanitizeLocalEntry)
    .filter((entry): entry is LocalBookmarkEntry => Boolean(entry));
  const updatedAt = finiteTime(store.updatedAt, Date.now());
  const backupHtml = buildBookmarkHtml(bookmarks);
  const serializedStore = JSON.stringify({ updatedAt, bookmarks });
  await Promise.all([
    setLocalHandle(LOCAL_BOOKMARKS_STORE_ID, serializedStore),
    setLocalHandle(LOCAL_BOOKMARKS_BACKUP_HTML_ID, backupHtml),
  ]);
  return { updatedAt, bookmarks, backupHtml };
}

export async function getLocalBookmarksBackupHtml(): Promise<string | undefined> {
  const existing = await getLocalHandle<string>(LOCAL_BOOKMARKS_BACKUP_HTML_ID);
  if (existing) return existing;
  const store = await getLocalBookmarksStore();
  if (store.bookmarks.length === 0) return undefined;
  return buildBookmarkHtml(store.bookmarks);
}

export async function getLocalBookmarksBackupInfo(): Promise<LocalBookmarkBackupInfo> {
  const store = await getLocalBookmarksStore();
  return {
    count: store.bookmarks.length,
    updatedAt: store.updatedAt,
    hasBackupFile: Boolean(store.backupHtml || store.bookmarks.length > 0),
  };
}

export async function mergeIntoLocalBookmarksStore(
  incoming: LocalBookmarkImportInput[],
): Promise<LocalBookmarkMergeResult> {
  const store = await getLocalBookmarksStore();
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

  const at = Date.now();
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
    const addedAt = finiteTime(item.addedAt, at);
    const chromeBookmarkId = item.chromeBookmarkId?.trim() || undefined;
    const loc = locationKey(key, rootFolder, folderPath);

    let existingIndex = indexByLocation.get(loc);
    if (existingIndex === undefined) {
      const sameKeyIndices = indicesByKey.get(key) ?? [];
      // Match an existing entry with the same URL when only one copy exists or when it lacks folder metadata.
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
      bookmarks[existingIndex] = next;
      indexByLocation.set(locationKey(next.canonicalKey, next.rootFolder, next.folderPath), existingIndex);
      updated++;
      continue;
    }

    const created: LocalBookmarkEntry = {
      id: generateLocalBookmarkId(),
      title,
      url: valid.href,
      canonicalKey: key,
      ...(rootFolder ? { rootFolder } : {}),
      folderPath,
      addedAt,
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
    await saveLocalBookmarksStore({ updatedAt: at, bookmarks });
  }

  return { added, updated, skipped, total: bookmarks.length };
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
      entries.push({
        id: `chrome:${node.id}`,
        title: (node.title ?? '').trim().slice(0, 500) || valid.href,
        url: valid.href,
        canonicalKey: key,
        rootFolder,
        folderPath,
        addedAt: finiteTime(node.dateAdded, at),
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
          const segment = child.title.trim().slice(0, 60);
          if (!segment) continue;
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

  return { rootsByKey, fallbackRootKey, rootTitles, byId, byLocation, byKey, foldersByFullKey };
}

interface ComputedPlan {
  preview: BookmarkSyncPreview;
  browserIndex: BrowserTreeIndex;
  localStore: LocalBookmarksStore;
  staleMapKeys: Array<[string, string]>;
  actions: {
    pulls: ChromeTargetEntry[];
    pushes: Array<{ local: LocalBookmarkEntry; targetRoot: BookmarkRootKey }>;
    pushUpdates: Array<{ local: LocalBookmarkEntry; chrome: ChromeTargetEntry; targetRoot: BookmarkRootKey }>;
    pullUpdates: Array<{ local: LocalBookmarkEntry; chrome: ChromeTargetEntry }>;
    adopts: Array<{ local: LocalBookmarkEntry; chrome: ChromeTargetEntry }>;
  };
}

// Reconciles DotMark's built-in local bookmark backup file against the browser's own bookmarks
// (Bookmarks Bar, Other Bookmarks, Mobile Bookmarks). Never reads or writes Project Boards.
async function computeBookmarkSyncPlan(bookmarksApi: typeof chrome.bookmarks): Promise<ComputedPlan> {
  const [tree, localStore, existingMaps] = await Promise.all([
    bookmarksApi.getTree(),
    getLocalBookmarksStore(),
    listBookmarkMaps(PROFILE_KEY),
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
  const pullFromChrome: BookmarkDiffEntry[] = [];
  const pushToChrome: BookmarkDiffEntry[] = [];
  const updated: BookmarkDiffEntry[] = [];
  const pulls: ChromeTargetEntry[] = [];
  const pushes: Array<{ local: LocalBookmarkEntry; targetRoot: BookmarkRootKey }> = [];
  const pushUpdates: Array<{ local: LocalBookmarkEntry; chrome: ChromeTargetEntry; targetRoot: BookmarkRootKey }> = [];
  const pullUpdates: Array<{ local: LocalBookmarkEntry; chrome: ChromeTargetEntry }> = [];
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

  for (const local of localStore.bookmarks) {
    const targetRoot = resolveRoot(local.rootFolder);
    const localHash = syncHash(local.title, local.url, targetRoot, local.folderPath);
    const mapping = mapByLocalId.get(local.id);
    let liveEntry: ChromeTargetEntry | undefined;
    let externalChange = false;

    if (mapping) {
      const mapped = browserIndex.byId.get(mapping.chromeBookmarkId);
      if (mapped && !claimedChromeIds.has(mapped.node.id)) {
        liveEntry = mapped;
        claimedChromeIds.add(mapped.node.id);
        const liveHash = syncHash(mapped.node.title || mapped.url, mapped.url, mapped.rootFolder, mapped.folderPath);
        if (liveHash !== mapping.lastSyncedHash) {
          externalChange = true;
          externalChanges++;
        }
      } else {
        // Externally removed in browser: unlink mapping only; local backup stays intact.
        staleMapKeys.push([mapping.profileKey, mapping.chromeBookmarkId]);
        externalChange = true;
        externalChanges++;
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

    if (!liveEntry) {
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
        externalChange,
      });
      pushes.push({ local, targetRoot });
      continue;
    }

    const liveTitle = liveEntry.node.title || liveEntry.url;
    const liveHash = syncHash(liveTitle, liveEntry.url, liveEntry.rootFolder, liveEntry.folderPath);
    // If local entry did not specify an explicit rootFolder and matched a Chrome bookmark in the same folderPath,
    // adopt Chrome's rootFolder cleanly instead of moving it across roots unexpectedly.
    const effectiveTargetRoot = local.rootFolder ? targetRoot : liveEntry.rootFolder;
    const effectiveLocalHash = syncHash(local.title, local.url, effectiveTargetRoot, local.folderPath);

    if (liveHash === effectiveLocalHash) {
      unchangedCount++;
      if (!mapping || mapping.chromeBookmarkId !== liveEntry.node.id || mapping.lastSyncedHash !== liveHash
        || local.chromeBookmarkId !== liveEntry.node.id || local.rootFolder !== liveEntry.rootFolder) {
        adopts.push({ local, chrome: liveEntry });
      }
      continue;
    }

    if (mapping && externalChange && localHash === mapping.lastSyncedHash) {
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
      });
      pullUpdates.push({ local, chrome: liveEntry });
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
        externalChange,
      });
      pushUpdates.push({ local, chrome: liveEntry, targetRoot: effectiveTargetRoot });
    }
  }

  for (const chromeEntry of browserIndex.byId.values()) {
    if (claimedChromeIds.has(chromeEntry.node.id)) continue;
    pullFromChrome.push({
      kind: 'pull',
      chromeBookmarkId: chromeEntry.node.id,
      title: chromeEntry.node.title || chromeEntry.url,
      url: chromeEntry.url,
      rootFolder: chromeEntry.rootFolder,
      rootTitle: chromeEntry.rootTitle,
      folderPath: chromeEntry.folderPath,
    });
    pulls.push(chromeEntry);
  }

  const targetPath = browserIndex.rootTitles.join(' · ');
  return {
    preview: {
      targetPath,
      rootTitles: browserIndex.rootTitles,
      localCount: localStore.bookmarks.length,
      browserCount: browserIndex.byId.size,
      pullFromChrome,
      pushToChrome,
      updated,
      unchangedCount,
      externalChanges,
    },
    browserIndex,
    localStore,
    staleMapKeys,
    actions: { pulls, pushes, pushUpdates, pullUpdates, adopts },
  };
}

export async function previewBookmarkSync(
  bookmarksApi: typeof chrome.bookmarks = chrome.bookmarks,
): Promise<BookmarkSyncPreview> {
  const plan = await computeBookmarkSyncPlan(bookmarksApi);
  await logDiagnostic('bookmark-sync', 'previewed');
  return plan.preview;
}

export async function runBookmarkSync(
  bookmarksApi: typeof chrome.bookmarks = chrome.bookmarks,
): Promise<BookmarkSyncSummary> {
  if (syncLocked) throw new Error('SYNC_IN_PROGRESS');
  syncLocked = true;
  try {
    const plan = await computeBookmarkSyncPlan(bookmarksApi);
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
    const at = Date.now();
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

    for (const chromeEntry of plan.actions.pulls) {
      const title = (chromeEntry.node.title || '').trim().slice(0, 500) || chromeEntry.url;
      const localEntry: LocalBookmarkEntry = {
        id: generateLocalBookmarkId(),
        title,
        url: chromeEntry.url,
        canonicalKey: chromeEntry.key,
        rootFolder: chromeEntry.rootFolder,
        folderPath: [...chromeEntry.folderPath],
        addedAt: finiteTime(chromeEntry.node.dateAdded, at),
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
      const target = nextById.get(push.local.id);
      if (target) {
        target.chromeBookmarkId = created.id;
        target.rootFolder = push.targetRoot;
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
      }
      if (upd.chrome.parentId !== targetFolderId) {
        await bookmarksApi.move(upd.chrome.node.id, { parentId: targetFolderId });
      }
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

    if (storeChanged) {
      await saveLocalBookmarksStore({ updatedAt: at, bookmarks: nextBookmarks });
    }
    if (keysToDelete.length) await deleteBookmarkMaps(keysToDelete);
    if (recordsToPut.length) await putBookmarkMaps(recordsToPut);

    const summary: BookmarkSyncSummary = {
      at,
      targetPath: plan.preview.targetPath,
      pulled: plan.actions.pulls.length,
      pushed: plan.actions.pushes.length,
      updated: plan.actions.pushUpdates.length + plan.actions.pullUpdates.length,
      unchanged: plan.preview.unchangedCount,
      externalChanges: plan.preview.externalChanges,
      localTotal: nextBookmarks.length,
    };
    await setLocalHandle(LAST_SYNC_HANDLE_ID, JSON.stringify(summary));
    await logDiagnostic('bookmark-sync', 'synced');
    return summary;
  } catch (error) {
    await logDiagnostic('bookmark-sync', 'failed');
    throw error;
  } finally {
    syncLocked = false;
  }
}
