import {
  deleteBookmarkMaps, getLocalHandle, listBookmarkMaps, logDiagnostic, putBookmarkMaps,
  readJsonLocalHandle, setLocalHandle, webUrl, writeJsonLocalHandle,
} from '../db/library';
import type { BookmarkMap } from '../db/types';
import { canonicalKey } from '../lateron/url';
import {
  BOOKMARK_SYNC_LOCK_NAME, clearBrowserBookmarkChangeLog, getBrowserBookmarkChangeLog,
  isBookmarkSyncLocked, pruneBrowserBookmarkChangeLog, setBookmarkSyncLocked, setEchoGuard,
} from './bookmark-changelog';
import {
  buildBookmarkHtml, buildBookmarkHtmlFromTree, buildBookmarkTreeFromEntries, hasNodesInBookmarkTree,
} from './bookmark-html';
import {
  fullFolderKey, getBookmarkSyncDeviceId, getLocalBookmarksStore, locationKey,
  saveLocalBookmarksStore, syncHash,
} from './bookmark-store';
import { createUuid, finiteTime, withWebLock } from './shared';
import type {
  BookmarkDiffEntry, BookmarkInitialSyncBaseline, BookmarkRootKey, BookmarkRootOption,
  BookmarkSnapshotNode, BookmarkSyncPreview, BookmarkSyncSummary, BookmarkTreeSnapshot,
  BrowserBookmarkChangeEvent, InitialBookmarkSyncBackup, InitialBookmarkSyncContext,
  LocalBookmarkEntry, LocalBookmarksStore,
} from './types';

export * from './bookmark-changelog';
export * from './bookmark-store';

type TreeNode = chrome.bookmarks.BookmarkTreeNode;

export const BOOKMARK_PERMISSION: chrome.permissions.Permissions = { permissions: ['bookmarks'] };
export const PRE_SYNC_SAFETY_BACKUP_ID = 'bookmark-pre-sync-safety-backup';

const PROFILE_KEY = 'browser-native';
const LAST_SYNC_HANDLE_ID = 'bookmark-sync-last-v2';

function classifyBrowserRoot(node: TreeNode): BookmarkRootKey {
  if (node.folderType === 'bookmarks-bar' || node.id === '1') return 'bookmarks-bar';
  if (node.folderType === 'mobile' || node.id === '3') return 'mobile';
  return 'other';
}

function browserRootContainers(tree: TreeNode[]): TreeNode[] {
  return tree.flatMap(root => root.children ?? [])
    .filter(node => node.url === undefined && !node.unmodifiable);
}

function browserFolderSegment(node: TreeNode): string {
  return (node.title ?? '').trim().slice(0, 60);
}

function projectBrowserBookmark(rawUrl: string): { url: string; key: string } | undefined {
  const url = webUrl(rawUrl)?.href;
  if (!url) return undefined;
  const key = canonicalKey(url);
  return key ? { url, key } : undefined;
}

export function extractBookmarkTreeFromChrome(tree: TreeNode[]): BookmarkTreeSnapshot {
  const roots: Partial<Record<BookmarkRootKey, BookmarkSnapshotNode[]>> = {};

  function walkChildren(nodes: TreeNode[] | undefined): BookmarkSnapshotNode[] {
    const out: BookmarkSnapshotNode[] = [];
    for (const child of nodes ?? []) {
      if (child.url !== undefined) {
        const bookmark = projectBrowserBookmark(child.url);
        if (!bookmark) continue;
        const addedAt = typeof child.dateAdded === 'number' && Number.isFinite(child.dateAdded) && child.dateAdded > 0
          ? child.dateAdded : undefined;
        out.push({
          kind: 'bookmark',
          title: (child.title ?? '').trim().slice(0, 500) || bookmark.url,
          url: bookmark.url,
          ...(addedAt ? { addedAt } : {}),
        });
        continue;
      }
      if (child.unmodifiable) continue;
      const segment = browserFolderSegment(child);
      const nested = walkChildren(child.children);
      if (!segment) {
        out.push(...nested);
        continue;
      }
      const addedAt = typeof child.dateAdded === 'number' && Number.isFinite(child.dateAdded) && child.dateAdded > 0
        ? child.dateAdded : undefined;
      out.push({
        kind: 'folder',
        title: segment,
        ...(addedAt ? { addedAt } : {}),
        children: nested,
      });
    }
    return out;
  }

  for (const container of browserRootContainers(tree)) {
    const rootKey = classifyBrowserRoot(container);
    const extracted = walkChildren(container.children);
    if (extracted.length === 0) continue;
    roots[rootKey] = roots[rootKey] ? [...roots[rootKey]!, ...extracted] : extracted;
  }

  return { roots };
}

export function extractChromeBookmarksFromTree(tree: TreeNode[]): LocalBookmarkEntry[] {
  const entries: LocalBookmarkEntry[] = [];
  const seenLocations = new Set<string>();
  const at = Date.now();

  function walk(node: TreeNode, rootFolder: BookmarkRootKey, folderPath: string[]) {
    if (node.url !== undefined) {
      const bookmark = projectBrowserBookmark(node.url);
      if (!bookmark) return;
      const { url, key } = bookmark;
      const loc = locationKey(key, rootFolder, folderPath);
      if (seenLocations.has(loc)) return;
      seenLocations.add(loc);
      const addedAt = finiteTime(node.dateAdded, at);
      entries.push({
        id: `chrome:${node.id}`,
        title: (node.title ?? '').trim().slice(0, 500) || url,
        url,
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
      const segment = child.url === undefined ? browserFolderSegment(child) : '';
      walk(child, rootFolder, segment ? [...folderPath, segment] : folderPath);
    }
  }

  for (const container of browserRootContainers(tree)) {
    walk(container, classifyBrowserRoot(container), []);
  }

  return entries;
}

export function listBookmarkRootOptions(tree: TreeNode[]): BookmarkRootOption[] {
  return browserRootContainers(tree)
    .map(node => ({ id: node.id, title: node.title || node.id, folderType: node.folderType }));
}

export async function getLastBookmarkSync(): Promise<BookmarkSyncSummary | undefined> {
  const parsed = await readJsonLocalHandle<Partial<BookmarkSyncSummary> & { added?: number }>(LAST_SYNC_HANDLE_ID);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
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

  const containers = browserRootContainers(tree);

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
          const bookmark = projectBrowserBookmark(child.url);
          if (!bookmark) continue;
          const { url, key } = bookmark;
          const entry: ChromeTargetEntry = {
            node: child,
            url,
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
          const segment = browserFolderSegment(child);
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

function countActiveBookmarks(bookmarks: LocalBookmarkEntry[]): number {
  return bookmarks.filter(entry => entry.deletedAt === null).length;
}

function bookmarkSyncCounts(preview: BookmarkSyncPreview) {
  return {
    pulled: preview.pullFromChrome.length,
    pushed: preview.pushToChrome.length,
    updated: preview.updated.length,
    deletedLocal: preview.deleteFromLocal.length,
    deletedChrome: preview.deleteFromChrome.length,
    unchanged: preview.unchangedCount,
    externalChanges: preview.externalChanges,
  };
}

interface ComputedPlan {
  now: number;
  deviceId: string;
  tree: TreeNode[];
  preview: BookmarkSyncPreview;
  browserIndex: BrowserTreeIndex;
  localStore: LocalBookmarksStore;
  staleMapKeys: Array<[string, string]>;
  consumedChangeIds: string[];
  actions: {
    pulls: Array<{ chrome: ChromeTargetEntry; timestamp: number }>;
    pushes: Array<{ local: LocalBookmarkEntry; targetRoot: BookmarkRootKey }>;
    pushUpdates: Array<{ local: LocalBookmarkEntry; chrome: ChromeTargetEntry; targetRoot: BookmarkRootKey }>;
    pullUpdates: Array<{ local: LocalBookmarkEntry; chrome: ChromeTargetEntry; timestamp: number }>;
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
  const pullUpdates: Array<{ local: LocalBookmarkEntry; chrome: ChromeTargetEntry; timestamp: number }> = [];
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
        pullUpdates.push({ local, chrome: liveEntry, timestamp: browserEffectiveAt });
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
  const activeLocalCount = countActiveBookmarks(localStore.bookmarks);

  return {
    now,
    deviceId,
    tree,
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
  if (isBookmarkSyncLocked()) throw new Error('SYNC_IN_PROGRESS');
  return withWebLock(
    BOOKMARK_SYNC_LOCK_NAME,
    async () => {
      if (isBookmarkSyncLocked()) throw new Error('SYNC_IN_PROGRESS');
      setBookmarkSyncLocked(true);
      try {
        return await task();
      } finally {
        setBookmarkSyncLocked(false);
      }
    },
    {
      ifAvailable: true,
      onBusy: () => {
        throw new Error('SYNC_IN_PROGRESS');
      },
    },
  );
}

function createFolderEnsurer(
  bookmarksApi: typeof chrome.bookmarks,
  browserIndex: BrowserTreeIndex,
  seedFolders?: Map<string, TreeNode>,
): (rootKey: BookmarkRootKey, folderPath: string[]) => Promise<string> {
  const folderIdByFullKey = new Map<string, string>();
  if (seedFolders) {
    for (const [key, node] of seedFolders.entries()) {
      folderIdByFullKey.set(key, node.id);
    }
  }
  return async (rootKey: BookmarkRootKey, folderPath: string[]): Promise<string> => {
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
  };
}

function makeBookmarkMap(
  local: Pick<LocalBookmarkEntry, 'id' | 'title' | 'url' | 'folderPath'>,
  root: BookmarkRootKey,
  chromeBookmarkId: string,
  targetFolderId: string,
  at: number,
): BookmarkMap {
  return {
    profileKey: PROFILE_KEY,
    itemId: local.id,
    chromeBookmarkId,
    targetFolderId,
    lastSyncedHash: syncHash(local.title, local.url, root, local.folderPath),
    updatedAt: at,
  };
}

function applyPullPlanActions(
  plan: ComputedPlan,
  nextBookmarks: LocalBookmarkEntry[],
  nextById: Map<string, LocalBookmarkEntry>,
  recordsToPut: BookmarkMap[],
): boolean {
  const at = plan.now;
  let changed = false;

  for (const adopted of plan.actions.adopts) {
    const target = nextById.get(adopted.local.id);
    if (target) {
      if (target.chromeBookmarkId !== adopted.chrome.node.id) {
        target.chromeBookmarkId = adopted.chrome.node.id;
        changed = true;
      }
      if (target.rootFolder !== adopted.chrome.rootFolder) {
        target.rootFolder = adopted.chrome.rootFolder;
        changed = true;
      }
    }
    recordsToPut.push(makeBookmarkMap(
      adopted.local, adopted.chrome.rootFolder, adopted.chrome.node.id, adopted.chrome.parentId, at,
    ));
  }

  for (const { chrome: chromeEntry, timestamp } of plan.actions.pulls) {
    const title = (chromeEntry.node.title || '').trim().slice(0, 500) || chromeEntry.url;
    const localEntry: LocalBookmarkEntry = {
      id: createUuid(),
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
    changed = true;
    recordsToPut.push(makeBookmarkMap(
      localEntry, chromeEntry.rootFolder, chromeEntry.node.id, chromeEntry.parentId, at,
    ));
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
      changed = true;
    }
    recordsToPut.push(makeBookmarkMap(
      { id: upd.local.id, title, url: upd.chrome.url, folderPath: upd.chrome.folderPath },
      upd.chrome.rootFolder, upd.chrome.node.id, upd.chrome.parentId, at,
    ));
  }

  for (const del of plan.actions.deleteLocals) {
    const target = nextById.get(del.local.id);
    if (target) {
      target.deletedAt = del.deletedAt;
      target.updatedAt = Math.max(del.deletedAt, target.updatedAt);
      target.updatedBy = plan.deviceId;
      target.syncVersion = (target.syncVersion ?? 0) + 1;
      delete target.chromeBookmarkId;
      changed = true;
    }
  }

  return changed;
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
  const localCount = countActiveBookmarks(localStore.bookmarks);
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
  const browserTree = extractBookmarkTreeFromChrome(tree);

  if (baseline === 'browser') {
    if (activeLocal.length > 0 || hasNodesInBookmarkTree(localStore.structure)) {
      return { html: buildBookmarkHtml(activeLocal, localStore.structure), count: activeLocal.length, source: 'dotmark' };
    }
    return { html: buildBookmarkHtmlFromTree(browserTree), count: browserEntries.length, source: 'browser' };
  }
  if (browserEntries.length > 0 || hasNodesInBookmarkTree(browserTree)) {
    return { html: buildBookmarkHtmlFromTree(browserTree), count: browserEntries.length, source: 'browser' };
  }
  return { html: buildBookmarkHtml(activeLocal, localStore.structure), count: activeLocal.length, source: 'dotmark' };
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

async function overwriteBrowserBookmarksFromStoreLocked(
  bookmarksApi: typeof chrome.bookmarks,
  at: number,
  options: { deletedLocal?: number; keepTombstones?: boolean } = {},
): Promise<{ summary: BookmarkSyncSummary; browserRemoved: number; browserCreated: number }> {
  const [tree, localStore, existingMaps, deviceId] = await Promise.all([
    bookmarksApi.getTree(),
    getLocalBookmarksStore(),
    listBookmarkMaps(PROFILE_KEY),
    getBookmarkSyncDeviceId(),
  ]);
  const browserIndex = indexBrowserBookmarkTree(tree);
  const targetPath = browserIndex.rootTitles.join(' · ');
  const previousMaps: Array<[string, string]> = existingMaps.map(record => [record.profileKey, record.chromeBookmarkId]);
  const previousBrowserCount = browserIndex.byId.size;
  const activeLocal = localStore.bookmarks
    .filter(entry => entry.deletedAt === null)
    .map(entry => ({ ...entry }));
  const preservedTombstones = options.keepTombstones
    ? localStore.bookmarks.filter(entry => entry.deletedAt !== null).map(entry => ({ ...entry }))
    : [];

  for (const rootContainer of browserIndex.containers) {
    for (const child of [...(rootContainer.children ?? [])]) {
      await clearBrowserBookmarkNode(bookmarksApi, child);
    }
  }

  const ensureFolderId = createFolderEnsurer(bookmarksApi, browserIndex);
  const resolveRoot = (root?: BookmarkRootKey): BookmarkRootKey => (
    root && browserIndex.rootsByKey.has(root) ? root : browserIndex.fallbackRootKey
  );

  const recordsToPut: BookmarkMap[] = [];
  let rebuiltStructure: BookmarkTreeSnapshot | undefined;

  if (hasNodesInBookmarkTree(localStore.structure)) {
    const entriesByExactLoc = new Map<string, LocalBookmarkEntry[]>();
    const entriesByRootlessLoc = new Map<string, LocalBookmarkEntry[]>();
    for (const entry of activeLocal) {
      const targetRoot = resolveRoot(entry.rootFolder);
      const exactLoc = locationKey(entry.canonicalKey, targetRoot, entry.folderPath);
      const exactQueue = entriesByExactLoc.get(exactLoc) ?? [];
      exactQueue.push(entry);
      entriesByExactLoc.set(exactLoc, exactQueue);
      if (!entry.rootFolder) {
        const rootlessLoc = locationKey(entry.canonicalKey, undefined, entry.folderPath);
        const rootlessQueue = entriesByRootlessLoc.get(rootlessLoc) ?? [];
        rootlessQueue.push(entry);
        entriesByRootlessLoc.set(rootlessLoc, rootlessQueue);
      }
    }
    const usedEntryIds = new Set<string>();

    const claimMatchingEntry = (key: string, targetRoot: BookmarkRootKey, folderPath: string[]): LocalBookmarkEntry | undefined => {
      const exactQueue = entriesByExactLoc.get(locationKey(key, targetRoot, folderPath));
      if (exactQueue) {
        while (exactQueue.length > 0) {
          const candidate = exactQueue.shift()!;
          if (!usedEntryIds.has(candidate.id)) {
            usedEntryIds.add(candidate.id);
            return candidate;
          }
        }
      }
      const rootlessQueue = entriesByRootlessLoc.get(locationKey(key, undefined, folderPath));
      if (rootlessQueue) {
        while (rootlessQueue.length > 0) {
          const candidate = rootlessQueue.shift()!;
          if (!usedEntryIds.has(candidate.id)) {
            usedEntryIds.add(candidate.id);
            return candidate;
          }
        }
      }
      return undefined;
    };

    const recreateNodes = async (
      nodes: BookmarkSnapshotNode[],
      parentId: string,
      targetRoot: BookmarkRootKey,
      folderPath: string[],
    ): Promise<BookmarkSnapshotNode[]> => {
      const rebuilt: BookmarkSnapshotNode[] = [];
      for (const node of nodes) {
        if (node.kind === 'folder') {
          const createdFolder = await bookmarksApi.create({ parentId, title: node.title });
          const rebuiltChildren = await recreateNodes(
            node.children,
            createdFolder.id,
            targetRoot,
            [...folderPath, node.title],
          );
          rebuilt.push({
            kind: 'folder',
            title: node.title,
            ...(node.addedAt ? { addedAt: node.addedAt } : {}),
            children: rebuiltChildren,
          });
          continue;
        }
        const projected = projectBrowserBookmark(node.url);
        if (!projected) continue;
        const entry = claimMatchingEntry(projected.key, targetRoot, folderPath);
        if (!entry) continue;
        const created = await bookmarksApi.create({
          parentId,
          title: entry.title,
          url: entry.url,
        });
        entry.chromeBookmarkId = created.id;
        entry.rootFolder = targetRoot;
        entry.deletedAt = null;
        entry.updatedAt = Math.max(entry.updatedAt, at);
        entry.updatedBy = deviceId;
        entry.syncVersion = (entry.syncVersion ?? 0) + 1;
        recordsToPut.push(makeBookmarkMap(entry, targetRoot, created.id, parentId, at));
        rebuilt.push({
          kind: 'bookmark',
          title: entry.title,
          url: entry.url,
          ...(entry.addedAt ? { addedAt: entry.addedAt } : {}),
        });
      }
      return rebuilt;
    };

    const rebuiltRoots: Partial<Record<BookmarkRootKey, BookmarkSnapshotNode[]>> = {};
    for (const rootKey of ['bookmarks-bar', 'other', 'mobile'] as const) {
      const nodes = localStore.structure.roots[rootKey];
      if (!nodes || nodes.length === 0) continue;
      const targetRoot = resolveRoot(rootKey);
      const rootNode = browserIndex.rootsByKey.get(targetRoot);
      if (!rootNode) throw new Error('NO_BOOKMARK_ROOT');
      const rebuilt = await recreateNodes(nodes, rootNode.id, targetRoot, []);
      if (rebuilt.length > 0) {
        rebuiltRoots[targetRoot] = rebuiltRoots[targetRoot]
          ? [...rebuiltRoots[targetRoot]!, ...rebuilt]
          : rebuilt;
      }
    }

    // Defensive fallback: recreate any active entry not covered by the structure snapshot.
    for (const entry of activeLocal) {
      if (usedEntryIds.has(entry.id)) continue;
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
      recordsToPut.push(makeBookmarkMap(entry, targetRoot, created.id, targetFolderId, at));
    }

    rebuiltStructure = hasNodesInBookmarkTree({ roots: rebuiltRoots }) ? { roots: rebuiltRoots } : undefined;
  } else {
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
      recordsToPut.push(makeBookmarkMap(
        entry, targetRoot, created.id, targetFolderId, at,
      ));
    }
    const fallbackTree = buildBookmarkTreeFromEntries(activeLocal);
    rebuiltStructure = hasNodesInBookmarkTree(fallbackTree) ? fallbackTree : undefined;
  }

  await saveLocalBookmarksStore(
    {
      updatedAt: at,
      deviceId,
      bookmarks: [...activeLocal, ...preservedTombstones],
      ...(rebuiltStructure ? { structure: rebuiltStructure } : {}),
    },
    { now: at, pruneTombstones: true },
  );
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
    deletedLocal: options.deletedLocal ?? 0,
    deletedChrome: previousBrowserCount,
    unchanged: 0,
    externalChanges: 0,
    localTotal: activeLocal.length,
  };
  await writeJsonLocalHandle(LAST_SYNC_HANDLE_ID, summary);
  await logDiagnostic('bookmark-sync', 'synced');
  return {
    summary,
    browserRemoved: previousBrowserCount,
    browserCreated: activeLocal.length,
  };
}

export async function overwriteBrowserBookmarksFromLocalStore(
  bookmarksApi: typeof chrome.bookmarks = chrome.bookmarks,
  options: { now?: number; deletedLocal?: number; keepTombstones?: boolean } = {},
): Promise<{ summary: BookmarkSyncSummary; browserRemoved: number; browserCreated: number }> {
  return withCrossTabBookmarkSyncLock(async () => {
    try {
      const at = options.now ?? Date.now();
      return await overwriteBrowserBookmarksFromStoreLocked(bookmarksApi, at, {
        deletedLocal: options.deletedLocal,
        keepTombstones: options.keepTombstones ?? true,
      });
    } catch (error) {
      await logDiagnostic('bookmark-sync', 'failed');
      throw error;
    }
  });
}

export async function runInitialBookmarkSync(
  baseline: BookmarkInitialSyncBaseline,
  bookmarksApi: typeof chrome.bookmarks = chrome.bookmarks,
  options: { now?: number } = {},
): Promise<BookmarkSyncSummary> {
  return withCrossTabBookmarkSyncLock(async () => {
    try {
      const at = options.now ?? Date.now();
      if (baseline === 'dotmark') {
        const { summary } = await overwriteBrowserBookmarksFromStoreLocked(bookmarksApi, at, {
          deletedLocal: 0,
          keepTombstones: false,
        });
        return summary;
      }

      const [tree, localStore, existingMaps, deviceId] = await Promise.all([
        bookmarksApi.getTree(),
        getLocalBookmarksStore(),
        listBookmarkMaps(PROFILE_KEY),
        getBookmarkSyncDeviceId(),
      ]);
      const browserIndex = indexBrowserBookmarkTree(tree);
      const targetPath = browserIndex.rootTitles.join(' · ');
      const previousMaps: Array<[string, string]> = existingMaps.map(record => [record.profileKey, record.chromeBookmarkId]);

      const previousLocalCount = countActiveBookmarks(localStore.bookmarks);
      const nextBookmarks: LocalBookmarkEntry[] = [];
      const recordsToPut: BookmarkMap[] = [];

      for (const chromeEntry of browserIndex.byId.values()) {
        const title = (chromeEntry.node.title || '').trim().slice(0, 500) || chromeEntry.url;
        const localEntry: LocalBookmarkEntry = {
          id: createUuid(),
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
        recordsToPut.push(makeBookmarkMap(
          localEntry, chromeEntry.rootFolder, chromeEntry.node.id, chromeEntry.parentId, at,
        ));
      }

      const browserStructure = extractBookmarkTreeFromChrome(tree);
      await saveLocalBookmarksStore(
        {
          updatedAt: at,
          deviceId,
          bookmarks: nextBookmarks,
          ...(hasNodesInBookmarkTree(browserStructure) ? { structure: browserStructure } : {}),
        },
        { now: at, pruneTombstones: true },
      );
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
      await writeJsonLocalHandle(LAST_SYNC_HANDLE_ID, summary);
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
      const ensureFolderId = createFolderEnsurer(bookmarksApi, plan.browserIndex, plan.browserIndex.foldersByFullKey);

      const keysToDelete: Array<[string, string]> = [...plan.staleMapKeys];
      const recordsToPut: BookmarkMap[] = [];
      const touchedChangeIds = new Set<string>(plan.consumedChangeIds);
      const expectedEchoEvents: Array<{ id: string; kind: BrowserBookmarkChangeEvent['kind'] }> = [];
      const at = plan.now;
      const nextBookmarks = plan.localStore.bookmarks.map(entry => ({ ...entry }));
      const nextById = new Map(nextBookmarks.map(entry => [entry.id, entry]));
      let storeChanged = !plan.localStore.backupHtml;

      if (applyPullPlanActions(plan, nextBookmarks, nextById, recordsToPut)) {
        storeChanged = true;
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
        recordsToPut.push(makeBookmarkMap(
          push.local, push.targetRoot, created.id, targetFolderId, at,
        ));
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
        recordsToPut.push(makeBookmarkMap(
          upd.local, upd.targetRoot, upd.chrome.node.id, targetFolderId, at,
        ));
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

      const browserMutated = plan.actions.pushes.length > 0
        || plan.actions.pushUpdates.length > 0
        || plan.actions.deleteChromes.length > 0;
      const latestTree = browserMutated ? await bookmarksApi.getTree() : plan.tree;
      const latestStructure = extractBookmarkTreeFromChrome(latestTree);
      const structureChanged = JSON.stringify(latestStructure) !== JSON.stringify(plan.localStore.structure ?? { roots: {} });

      if (storeChanged || structureChanged) {
        await saveLocalBookmarksStore(
          {
            updatedAt: at,
            deviceId: plan.deviceId,
            bookmarks: nextBookmarks,
            ...(hasNodesInBookmarkTree(latestStructure) ? { structure: latestStructure } : {}),
          },
          { now: at, pruneTombstones: true },
        );
      }
      if (keysToDelete.length) await deleteBookmarkMaps(keysToDelete);
      if (recordsToPut.length) await putBookmarkMaps(recordsToPut);
      if (expectedEchoEvents.length) await setEchoGuard(expectedEchoEvents, { now: Date.now() });
      if (touchedChangeIds.size) await pruneBrowserBookmarkChangeLog(touchedChangeIds);

      const summary: BookmarkSyncSummary = {
        at,
        targetPath: plan.preview.targetPath,
        ...bookmarkSyncCounts(plan.preview),
        localTotal: countActiveBookmarks(nextBookmarks),
      };
      await writeJsonLocalHandle(LAST_SYNC_HANDLE_ID, summary);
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
    const storeChanged = applyPullPlanActions(plan, nextBookmarks, nextById, recordsToPut);

    const latestStructure = extractBookmarkTreeFromChrome(plan.tree);
    const structureChanged = JSON.stringify(latestStructure) !== JSON.stringify(plan.localStore.structure ?? { roots: {} });

    const saved = (storeChanged || structureChanged)
      ? await saveLocalBookmarksStore(
          {
            updatedAt: at,
            deviceId: plan.deviceId,
            bookmarks: nextBookmarks,
            ...(hasNodesInBookmarkTree(latestStructure) ? { structure: latestStructure } : {}),
          },
          { now: at, pruneTombstones: false },
        )
      : plan.localStore;
    if (keysToDelete.length) await deleteBookmarkMaps(keysToDelete);
    if (recordsToPut.length) await putBookmarkMaps(recordsToPut);
    if (plan.consumedChangeIds.length) await pruneBrowserBookmarkChangeLog(plan.consumedChangeIds);

    const { pulled, updated, deletedLocal } = bookmarkSyncCounts(plan.preview);
    return { store: saved, pulled, updated: updated - plan.actions.pushUpdates.length, deletedLocal };
  });
}
