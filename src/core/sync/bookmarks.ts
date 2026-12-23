import {
  deleteBookmarkMaps, getLocalHandle, listBookmarkMaps, logDiagnostic, putBookmarkMaps,
  readJsonLocalHandle, setLocalHandle, writeJsonLocalHandle,
} from '../db/library';
import type { BookmarkMap } from '../db/types';
import {
  BOOKMARK_SYNC_LOCK_NAME, clearBrowserBookmarkChangeLog, getBrowserBookmarkChangeLog,
  isBookmarkSyncLocked, pruneBrowserBookmarkChangeLog, setBookmarkSyncLocked, setEchoGuard,
} from './bookmark-changelog';
import {
  BOOKMARK_ROOT_KEYS, buildBookmarkHtml, buildBookmarkHtmlFromTree, buildBookmarkTreeFromEntries,
  hasNodesInBookmarkTree, normalizeBookmarkTitle, normalizeFolderSegment, positiveTime,
} from './bookmark-html';
import {
  countActiveBookmarks, fullFolderKey, getBookmarkSyncDeviceId, getLocalBookmarksStore, locationKey,
  projectBookmarkUrl, saveLocalBookmarksStore, syncHash,
} from './bookmark-store';
import { asRecord, createUuid, finiteTime, isBookmarksBarNode, pushGrouped, runWithConcurrency, withWebLock } from './shared';
import type {
  BookmarkDiffEntry, BookmarkInitialSyncBaseline, BookmarkRootKey, BookmarkRootOption,
  BookmarkSnapshotNode, BookmarkSyncPreview, BookmarkSyncSummary, BookmarkTreeSnapshot,
  BrowserBookmarkChangeEvent, InitialBookmarkSyncBackup, InitialBookmarkSyncContext,
  LocalBookmarkEntry, LocalBookmarksStore,
} from './types';

export * from './bookmark-changelog';
export * from './bookmark-store';

type TreeNode = chrome.bookmarks.BookmarkTreeNode;
type MapKey = [string, string];

export const BOOKMARK_PERMISSION: chrome.permissions.Permissions = { permissions: ['bookmarks'] };
const PRE_SYNC_SAFETY_BACKUP_ID = 'bookmark-pre-sync-safety-backup';
const PROFILE_KEY = 'browser-native';
const LAST_SYNC_HANDLE_ID = 'bookmark-sync-last-v2';

interface ChromeTargetEntry {
  node: TreeNode; title: string; url: string; key: string;
  rootFolder: BookmarkRootKey; rootTitle: string; folderPath: string[]; parentId: string;
}

interface BrowserTreeIndex {
  containers: TreeNode[]; rootsByKey: Map<BookmarkRootKey, TreeNode>; fallbackRootKey: BookmarkRootKey;
  rootTitles: string[]; targetPath: string; snapshot: BookmarkTreeSnapshot;
  byId: Map<string, ChromeTargetEntry>; byLocation: Map<string, ChromeTargetEntry[]>;
  byKey: Map<string, ChromeTargetEntry[]>; foldersByFullKey: Map<string, TreeNode>;
  resolveRoot: (requested?: BookmarkRootKey) => BookmarkRootKey;
  rootTitleFor: (rootKey: BookmarkRootKey) => string;
}

interface ComputedPlan {
  now: number; deviceId: string; preview: BookmarkSyncPreview; browserIndex: BrowserTreeIndex; localStore: LocalBookmarksStore;
  absorbStaleMapKeys: MapKey[]; deleteChromeMapKeys: MapKey[];
  absorbConsumedChangeIds: string[]; chromeWriteConsumedChangeIds: string[];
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

interface CommitSyncParams {
  at: number; deviceId: string; bookmarks: LocalBookmarkEntry[]; structure?: BookmarkTreeSnapshot;
  saveStore?: boolean; pruneTombstones: boolean; keysToDelete: MapKey[]; recordsToPut: BookmarkMap[];
  clearChangeLog?: boolean; pruneChangeIds?: Iterable<string>;
  echoGuard?: { events: Array<{ id: string; kind: BrowserBookmarkChangeEvent['kind'] }>; clearAll?: boolean };
  summary?: BookmarkSyncSummary;
}

const classifyBrowserRoot = (node: TreeNode): BookmarkRootKey =>
  isBookmarksBarNode(node) ? 'bookmarks-bar' : (node.folderType === 'mobile' || node.id === '3' ? 'mobile' : 'other');
const browserRootContainers = (tree: TreeNode[]): TreeNode[] =>
  tree.flatMap(root => root.children ?? []).filter(node => node.url === undefined && !node.unmodifiable);

export const extractBookmarkTreeFromChrome = (tree: TreeNode[]): BookmarkTreeSnapshot =>
  indexBrowserBookmarkTree(tree).snapshot;

const countBookmarksInTree = (tree: BookmarkTreeSnapshot): number => {
  const count = (nodes?: BookmarkSnapshotNode[]): number =>
    (nodes ?? []).reduce((sum, n) => sum + (n.kind === 'bookmark' ? 1 : count(n.children)), 0);
  return BOOKMARK_ROOT_KEYS.reduce((sum, key) => sum + count(tree.roots[key]), 0);
};

export const listBookmarkRootOptions = (tree: TreeNode[]): BookmarkRootOption[] =>
  browserRootContainers(tree).map(n => ({ id: n.id, title: n.title || n.id, folderType: n.folderType }));

const makeSyncSummary = (
  at: number, targetPath: string, counts: Partial<Omit<BookmarkSyncSummary, 'at' | 'targetPath'>>,
): BookmarkSyncSummary => ({
  at, targetPath, pulled: counts.pulled ?? 0, pushed: counts.pushed ?? 0, updated: counts.updated ?? 0,
  deletedLocal: counts.deletedLocal ?? 0, deletedChrome: counts.deletedChrome ?? 0,
  unchanged: counts.unchanged ?? 0, externalChanges: counts.externalChanges ?? 0, localTotal: counts.localTotal ?? 0,
});

export async function getLastBookmarkSync(): Promise<BookmarkSyncSummary | undefined> {
  const parsed = asRecord(await readJsonLocalHandle<unknown>(LAST_SYNC_HANDLE_ID)) as
    (Partial<BookmarkSyncSummary> & { added?: number }) | undefined;
  if (!parsed || typeof parsed.at !== 'number' || typeof parsed.targetPath !== 'string') return undefined;
  return makeSyncSummary(parsed.at, parsed.targetPath, { ...parsed, pushed: parsed.pushed ?? parsed.added ?? 0 });
}

function indexBrowserBookmarkTree(tree: TreeNode[]): BrowserTreeIndex {
  const rootsByKey = new Map<BookmarkRootKey, TreeNode>();
  const rootTitles: string[] = [];
  const snapshotRoots: Partial<Record<BookmarkRootKey, BookmarkSnapshotNode[]>> = {};
  const byId = new Map<string, ChromeTargetEntry>();
  const byLocation = new Map<string, ChromeTargetEntry[]>();
  const byKey = new Map<string, ChromeTargetEntry[]>();
  const foldersByFullKey = new Map<string, TreeNode>();
  const containers = browserRootContainers(tree);

  for (const container of containers) {
    const rootKey = classifyBrowserRoot(container);
    const rootTitle = container.title || rootKey;
    if (!rootsByKey.has(rootKey)) { rootsByKey.set(rootKey, container); rootTitles.push(rootTitle); }

    const walk = (folder: TreeNode, currentPath: string[]): BookmarkSnapshotNode[] => {
      const out: BookmarkSnapshotNode[] = [];
      for (const child of folder.children ?? []) {
        const addedAt = positiveTime(child.dateAdded);
        if (child.url !== undefined) {
          const bookmark = projectBookmarkUrl(child.url);
          if (!bookmark) continue;
          const title = normalizeBookmarkTitle(child.title, bookmark.url);
          const entry: ChromeTargetEntry = {
            node: child, title, url: bookmark.url, key: bookmark.key,
            rootFolder: rootKey, rootTitle, folderPath: currentPath, parentId: folder.id,
          };
          byId.set(child.id, entry);
          pushGrouped(byLocation, locationKey(bookmark.key, rootKey, currentPath), entry);
          pushGrouped(byKey, bookmark.key, entry);
          out.push({ kind: 'bookmark', title, url: bookmark.url, ...(addedAt ? { addedAt } : {}) });
          continue;
        }
        if (child.unmodifiable) continue;
        const segment = normalizeFolderSegment(child.title);
        if (!segment) { out.push(...walk(child, currentPath)); continue; }
        const nextPath = [...currentPath, segment];
        const folderKey = fullFolderKey(rootKey, nextPath);
        if (!foldersByFullKey.has(folderKey)) foldersByFullKey.set(folderKey, child);
        out.push({ kind: 'folder', title: segment, ...(addedAt ? { addedAt } : {}), children: walk(child, nextPath) });
      }
      return out;
    };
    const extracted = walk(container, []);
    if (extracted.length) snapshotRoots[rootKey] = [...(snapshotRoots[rootKey] ?? []), ...extracted];
  }

  const fallbackRootKey: BookmarkRootKey = rootsByKey.has('other')
    ? 'other' : rootsByKey.has('bookmarks-bar') ? 'bookmarks-bar' : [...rootsByKey.keys()][0] ?? 'other';
  return {
    containers, rootsByKey, fallbackRootKey, rootTitles, targetPath: rootTitles.join(' · '),
    snapshot: { roots: snapshotRoots }, byId, byLocation, byKey, foldersByFullKey,
    resolveRoot: requested => (requested && rootsByKey.has(requested) ? requested : fallbackRootKey),
    rootTitleFor: rootKey => rootsByKey.get(rootKey)?.title || rootKey,
  };
}

const chromeDiff = (
  kind: BookmarkDiffEntry['kind'], c: ChromeTargetEntry,
  extra: Partial<Pick<BookmarkDiffEntry, 'localId' | 'externalChange' | 'sourceTimestamp'>>,
): BookmarkDiffEntry => ({
  kind, chromeBookmarkId: c.node.id, title: c.title, url: c.url,
  rootFolder: c.rootFolder, rootTitle: c.rootTitle, folderPath: c.folderPath, ...extra,
});

const localDiff = (
  kind: BookmarkDiffEntry['kind'], local: LocalBookmarkEntry, rootFolder: BookmarkRootKey, rootTitle: string,
  extra: Partial<Pick<BookmarkDiffEntry, 'chromeBookmarkId' | 'externalChange' | 'sourceTimestamp'>>,
): BookmarkDiffEntry => ({
  kind, localId: local.id, title: local.title, url: local.url, rootFolder, rootTitle, folderPath: local.folderPath, ...extra,
});

// True timestamp-based bidirectional reconciliation between DotMark's built-in bookmark store
// (including tombstones from local or cloud multi-device sync) and native browser bookmarks.
// Never reads or writes Project Boards.
async function computeBookmarkSyncPlan(bookmarksApi: typeof chrome.bookmarks, options: { now?: number } = {}): Promise<ComputedPlan> {
  const now = options.now ?? Date.now();
  const [tree, localStore, existingMaps, changeLog, deviceId] = await Promise.all([
    bookmarksApi.getTree(), getLocalBookmarksStore(), listBookmarkMaps(PROFILE_KEY),
    getBrowserBookmarkChangeLog(), getBookmarkSyncDeviceId(),
  ]);
  const browserIndex = indexBrowserBookmarkTree(tree);
  if (browserIndex.rootsByKey.size === 0) throw new Error('NO_BOOKMARK_ROOT');

  const localById = new Map(localStore.bookmarks.map(e => [e.id, e]));
  const mapByLocalId = new Map<string, BookmarkMap>();
  const absorbStaleMapKeys: MapKey[] = [];
  const deleteChromeMapKeys: MapKey[] = [];
  for (const r of existingMaps) {
    if (!localById.has(r.itemId) || mapByLocalId.has(r.itemId)) absorbStaleMapKeys.push([r.profileKey, r.chromeBookmarkId]);
    else mapByLocalId.set(r.itemId, r);
  }

  const claimedChromeIds = new Set<string>();
  const absorbConsumedChangeIds: string[] = [];
  const chromeWriteConsumedChangeIds: string[] = [];
  const preview: BookmarkSyncPreview = {
    targetPath: browserIndex.targetPath, rootTitles: browserIndex.rootTitles,
    localCount: countActiveBookmarks(localStore.bookmarks), browserCount: browserIndex.byId.size,
    pullFromChrome: [], pushToChrome: [], updated: [], deleteFromLocal: [], deleteFromChrome: [],
    unchangedCount: 0, externalChanges: 0,
  };
  const actions: ComputedPlan['actions'] = {
    pulls: [], pushes: [], pushUpdates: [], pullUpdates: [], deleteLocals: [], deleteChromes: [], adopts: [],
  };

  const claim = (entry?: ChromeTargetEntry) => {
    if (!entry || claimedChromeIds.has(entry.node.id)) return undefined;
    claimedChromeIds.add(entry.node.id);
    return entry;
  };
  const claimById = (id?: string) => (id ? claim(browserIndex.byId.get(id)) : undefined);
  const claimFirst = (list?: ChromeTargetEntry[]) => claim(list?.find(e => !claimedChromeIds.has(e.node.id)));
  const claimFallback = (local: LocalBookmarkEntry, root: BookmarkRootKey, allowKeyOnly: boolean) =>
    claimById(local.chromeBookmarkId)
    ?? claimFirst(browserIndex.byLocation.get(locationKey(local.canonicalKey, root, local.folderPath)))
    ?? (allowKeyOnly && !local.rootFolder && !local.folderPath.length ? claimFirst(browserIndex.byKey.get(local.canonicalKey)) : undefined);

  const browserModAt = (entry: ChromeTargetEntry, mapping: BookmarkMap | undefined, changedSinceSync: boolean) => {
    const event = changeLog[entry.node.id];
    const dateAdded = finiteTime(entry.node.dateAdded, 0);
    if (event) return { at: Math.max(event.at, dateAdded), hasEvent: true };
    return { at: changedSinceSync && mapping ? Math.max(dateAdded, mapping.updatedAt + 1, now) : dateAdded, hasEvent: false };
  };
  const queuePush = (local: LocalBookmarkEntry, targetRoot: BookmarkRootKey, externalChange?: boolean) => {
    preview.pushToChrome.push(localDiff('push', local, targetRoot, browserIndex.rootTitleFor(targetRoot), {
      ...(externalChange ? { externalChange: true } : {}), sourceTimestamp: local.updatedAt,
    }));
    actions.pushes.push({ local, targetRoot });
  };

  // Process mapped active entries before unmapped active entries, and active entries before tombstones,
  // so unmapped or tombstoned entries never steal a mapped active entry's Chrome bookmark.
  const priority = (e: LocalBookmarkEntry) => (e.deletedAt === null ? 0 : 3) + (mapByLocalId.has(e.id) ? 0 : e.chromeBookmarkId ? 1 : 2);
  for (const local of [...localStore.bookmarks].sort((a, b) => priority(a) - priority(b))) {
    const targetRoot = browserIndex.resolveRoot(local.rootFolder);
    const localHash = syncHash(local.title, local.url, targetRoot, local.folderPath);
    const mapping = mapByLocalId.get(local.id);

    if (local.deletedAt !== null) {
      let live = claimById(mapping?.chromeBookmarkId);
      if (!live && mapping) absorbStaleMapKeys.push([mapping.profileKey, mapping.chromeBookmarkId]);
      live ??= claimFallback(local, targetRoot, false);
      if (!live) continue;
      const liveHash = syncHash(live.title, live.url, live.rootFolder, live.folderPath);
      const { at, hasEvent } = browserModAt(live, mapping, Boolean(mapping && liveHash !== mapping.lastSyncedHash));
      if (at > local.deletedAt) {
        if (hasEvent) absorbConsumedChangeIds.push(live.node.id);
        preview.externalChanges++;
        preview.pullFromChrome.push(chromeDiff('pull', live, { localId: local.id, externalChange: true, sourceTimestamp: at }));
        actions.pullUpdates.push({ local, chrome: live, timestamp: at });
      } else {
        if (hasEvent) chromeWriteConsumedChangeIds.push(live.node.id);
        if (mapping) deleteChromeMapKeys.push([mapping.profileKey, mapping.chromeBookmarkId]);
        preview.deleteFromChrome.push(chromeDiff('delete-chrome', live, { localId: local.id, sourceTimestamp: local.deletedAt }));
        actions.deleteChromes.push({ local, chrome: live });
      }
      continue;
    }

    let live: ChromeTargetEntry | undefined;
    let browserChanged = false;
    if (mapping) {
      live = claimById(mapping.chromeBookmarkId);
      if (live) {
        if (syncHash(live.title, live.url, live.rootFolder, live.folderPath) !== mapping.lastSyncedHash) {
          browserChanged = true;
          preview.externalChanges++;
        }
      } else {
        absorbStaleMapKeys.push([mapping.profileKey, mapping.chromeBookmarkId]);
        preview.externalChanges++;
        const removedEvent = changeLog[mapping.chromeBookmarkId];
        if (removedEvent) absorbConsumedChangeIds.push(mapping.chromeBookmarkId);
        const deletedAt = removedEvent?.kind === 'removed' ? removedEvent.at : Math.max(mapping.updatedAt + 1, now);
        if (localHash !== mapping.lastSyncedHash && local.updatedAt > deletedAt) {
          queuePush(local, targetRoot, true);
        } else {
          preview.deleteFromLocal.push(localDiff('delete-local', local, targetRoot, browserIndex.rootTitleFor(targetRoot), {
            chromeBookmarkId: mapping.chromeBookmarkId, externalChange: true, sourceTimestamp: deletedAt,
          }));
          actions.deleteLocals.push({ local, deletedAt });
        }
        continue;
      }
    }

    live ??= claimFallback(local, targetRoot, true);
    if (!live) { queuePush(local, targetRoot); continue; }

    const liveHash = syncHash(live.title, live.url, live.rootFolder, live.folderPath);
    const effRoot = local.rootFolder ? targetRoot : live.rootFolder;
    const effHash = syncHash(local.title, local.url, effRoot, local.folderPath);
    if (liveHash === effHash) {
      preview.unchangedCount++;
      if (changeLog[live.node.id]) absorbConsumedChangeIds.push(live.node.id);
      if (!mapping || mapping.chromeBookmarkId !== live.node.id || mapping.lastSyncedHash !== liveHash
        || local.chromeBookmarkId !== live.node.id || local.rootFolder !== live.rootFolder) {
        actions.adopts.push({ local, chrome: live });
      }
      continue;
    }

    const localChanged = Boolean(mapping && effHash !== mapping.lastSyncedHash);
    const { at: browserAt, hasEvent } = browserModAt(live, mapping, browserChanged);
    const preferBrowser = mapping && browserChanged !== localChanged ? browserChanged : browserAt > local.updatedAt;
    if (preferBrowser) {
      if (hasEvent) absorbConsumedChangeIds.push(live.node.id);
      preview.updated.push(chromeDiff('update', live, { localId: local.id, externalChange: true, sourceTimestamp: browserAt }));
      actions.pullUpdates.push({ local, chrome: live, timestamp: browserAt });
    } else {
      if (hasEvent) chromeWriteConsumedChangeIds.push(live.node.id);
      preview.updated.push(localDiff('update', local, effRoot, browserIndex.rootTitleFor(effRoot), {
        chromeBookmarkId: live.node.id, externalChange: browserChanged, sourceTimestamp: local.updatedAt,
      }));
      actions.pushUpdates.push({ local, chrome: live, targetRoot: effRoot });
    }
  }

  for (const chromeEntry of browserIndex.byId.values()) {
    if (claimedChromeIds.has(chromeEntry.node.id)) continue;
    const event = changeLog[chromeEntry.node.id];
    if (event) absorbConsumedChangeIds.push(chromeEntry.node.id);
    const ts = Math.max(finiteTime(chromeEntry.node.dateAdded, now), event?.at ?? 0);
    preview.pullFromChrome.push(chromeDiff('pull', chromeEntry, { sourceTimestamp: ts }));
    actions.pulls.push({ chrome: chromeEntry, timestamp: ts });
  }

  return {
    now, deviceId, preview, browserIndex, localStore,
    absorbStaleMapKeys, deleteChromeMapKeys, absorbConsumedChangeIds, chromeWriteConsumedChangeIds, actions,
  };
}

export async function previewBookmarkSync(
  bookmarksApi: typeof chrome.bookmarks = chrome.bookmarks, options: { now?: number } = {},
): Promise<BookmarkSyncPreview> {
  const plan = await computeBookmarkSyncPlan(bookmarksApi, options);
  await logDiagnostic('bookmark-sync', 'previewed');
  return plan.preview;
}

const BOOKMARK_IPC_CONCURRENCY = 16;

async function withCrossTabBookmarkSyncLock<T>(task: () => Promise<T>): Promise<T> {
  if (isBookmarkSyncLocked()) throw new Error('SYNC_IN_PROGRESS');
  return withWebLock(
    BOOKMARK_SYNC_LOCK_NAME,
    async () => {
      if (isBookmarkSyncLocked()) throw new Error('SYNC_IN_PROGRESS');
      setBookmarkSyncLocked(true);
      try { return await task(); } finally { setBookmarkSyncLocked(false); }
    },
    { ifAvailable: true, onBusy: () => { throw new Error('SYNC_IN_PROGRESS'); } },
  );
}

export const runWithBookmarkSyncLock = <T>(task: () => Promise<T>): Promise<T> => withCrossTabBookmarkSyncLock(task);

const withLockedSyncDiagnostic = <T>(task: () => Promise<T>): Promise<T> =>
  withCrossTabBookmarkSyncLock(async () => {
    try { return await task(); } catch (error) { await logDiagnostic('bookmark-sync', 'failed'); throw error; }
  });

function createFolderEnsurer(bookmarksApi: typeof chrome.bookmarks, browserIndex: BrowserTreeIndex, seed?: Map<string, TreeNode>) {
  const folderIdByFullKey = new Map<string, string>(Array.from(seed ?? [], ([k, node]) => [k, node.id]));
  const ensureFolderId = async (rootKey: BookmarkRootKey, folderPath: string[]): Promise<string> => {
    const rootNode = browserIndex.rootsByKey.get(rootKey) ?? browserIndex.rootsByKey.get(browserIndex.fallbackRootKey);
    if (!rootNode) throw new Error('NO_BOOKMARK_ROOT');
    let parentId = rootNode.id;
    const prefix: string[] = [];
    for (const segment of folderPath) {
      prefix.push(segment);
      const key = fullFolderKey(rootKey, prefix);
      parentId = folderIdByFullKey.get(key) ?? (await bookmarksApi.create({ parentId, title: segment })).id;
      folderIdByFullKey.set(key, parentId);
    }
    return parentId;
  };
  return { ensureFolderId, folderIdByFullKey };
}

const makeBookmarkMap = (
  local: Pick<LocalBookmarkEntry, 'id' | 'title' | 'url' | 'folderPath'>,
  root: BookmarkRootKey, chromeBookmarkId: string, targetFolderId: string, at: number,
): BookmarkMap => ({
  profileKey: PROFILE_KEY, itemId: local.id, chromeBookmarkId, targetFolderId,
  lastSyncedHash: syncHash(local.title, local.url, root, local.folderPath), updatedAt: at,
});

const makeLocalFromChrome = (c: ChromeTargetEntry, timestamp: number, deviceId: string): LocalBookmarkEntry => ({
  id: createUuid(), title: c.title, url: c.url, canonicalKey: c.key, rootFolder: c.rootFolder,
  folderPath: [...c.folderPath], addedAt: finiteTime(c.node.dateAdded, timestamp), updatedAt: timestamp,
  deletedAt: null, updatedBy: deviceId, syncVersion: 1, chromeBookmarkId: c.node.id,
});

function applyPullPlanActions(
  plan: ComputedPlan, nextBookmarks: LocalBookmarkEntry[], nextById: Map<string, LocalBookmarkEntry>, recordsToPut: BookmarkMap[],
): boolean {
  const at = plan.now;
  let changed = false;
  for (const { local, chrome } of plan.actions.adopts) {
    const target = nextById.get(local.id);
    if (target && (target.chromeBookmarkId !== chrome.node.id || target.rootFolder !== chrome.rootFolder)) {
      target.chromeBookmarkId = chrome.node.id;
      target.rootFolder = chrome.rootFolder;
      changed = true;
    }
    recordsToPut.push(makeBookmarkMap(local, chrome.rootFolder, chrome.node.id, chrome.parentId, at));
  }
  for (const { chrome, timestamp } of plan.actions.pulls) {
    const entry = makeLocalFromChrome(chrome, timestamp, plan.deviceId);
    nextBookmarks.push(entry);
    nextById.set(entry.id, entry);
    changed = true;
    recordsToPut.push(makeBookmarkMap(entry, chrome.rootFolder, chrome.node.id, chrome.parentId, at));
  }
  for (const { local, chrome, timestamp } of plan.actions.pullUpdates) {
    const target = nextById.get(local.id);
    if (target) {
      Object.assign(target, {
        title: chrome.title, url: chrome.url, canonicalKey: chrome.key, rootFolder: chrome.rootFolder,
        folderPath: [...chrome.folderPath], chromeBookmarkId: chrome.node.id, deletedAt: null,
        updatedAt: Math.max(timestamp, target.updatedAt), updatedBy: plan.deviceId, syncVersion: (target.syncVersion ?? 0) + 1,
      });
      changed = true;
    }
    recordsToPut.push(makeBookmarkMap(
      { id: local.id, title: chrome.title, url: chrome.url, folderPath: chrome.folderPath },
      chrome.rootFolder, chrome.node.id, chrome.parentId, at,
    ));
  }
  for (const { local, deletedAt } of plan.actions.deleteLocals) {
    const target = nextById.get(local.id);
    if (!target) continue;
    Object.assign(target, {
      deletedAt, updatedAt: Math.max(deletedAt, target.updatedAt),
      updatedBy: plan.deviceId, syncVersion: (target.syncVersion ?? 0) + 1,
    });
    delete target.chromeBookmarkId;
    changed = true;
  }
  return changed;
}

async function commitBookmarkSync(params: CommitSyncParams): Promise<LocalBookmarksStore | undefined> {
  const saved = params.saveStore !== false
    ? await saveLocalBookmarksStore(
      { updatedAt: params.at, deviceId: params.deviceId, bookmarks: params.bookmarks, ...(hasNodesInBookmarkTree(params.structure) ? { structure: params.structure } : {}) },
      { now: params.at, pruneTombstones: params.pruneTombstones, skipSanitize: true },
    )
    : undefined;
  if (params.keysToDelete.length) await deleteBookmarkMaps(params.keysToDelete);
  if (params.recordsToPut.length) await putBookmarkMaps(params.recordsToPut);
  if (params.clearChangeLog) await clearBrowserBookmarkChangeLog();
  else if (params.pruneChangeIds) await pruneBrowserBookmarkChangeLog(params.pruneChangeIds);
  if (params.echoGuard && (params.echoGuard.clearAll || params.echoGuard.events.length)) {
    await setEchoGuard(params.echoGuard.events, { clearAll: params.echoGuard.clearAll, now: Date.now() });
  }
  if (params.summary) {
    await writeJsonLocalHandle(LAST_SYNC_HANDLE_ID, params.summary);
    await logDiagnostic('bookmark-sync', 'synced');
  }
  return saved;
}

export const hasCompletedBookmarkSync = async (): Promise<boolean> => Boolean(await getLastBookmarkSync());

export async function inspectInitialBookmarkSync(bookmarksApi: typeof chrome.bookmarks = chrome.bookmarks): Promise<InitialBookmarkSyncContext> {
  const [tree, localStore] = await Promise.all([bookmarksApi.getTree(), getLocalBookmarksStore()]);
  const browserIndex = indexBrowserBookmarkTree(tree);
  return {
    browserCount: browserIndex.byId.size, localCount: countActiveBookmarks(localStore.bookmarks),
    rootTitles: browserIndex.rootTitles, targetPath: browserIndex.targetPath,
  };
}

export async function buildPreSyncBackupHtml(
  baseline: BookmarkInitialSyncBaseline, bookmarksApi: typeof chrome.bookmarks = chrome.bookmarks,
): Promise<InitialBookmarkSyncBackup> {
  const [tree, localStore] = await Promise.all([bookmarksApi.getTree(), getLocalBookmarksStore()]);
  const activeLocal = localStore.bookmarks.filter(e => e.deletedAt === null);
  const browserTree = extractBookmarkTreeFromChrome(tree);
  const browserCount = countBookmarksInTree(browserTree);
  const preferLocal = baseline === 'browser'
    ? (activeLocal.length > 0 || hasNodesInBookmarkTree(localStore.structure))
    : !(browserCount > 0 || hasNodesInBookmarkTree(browserTree));
  return preferLocal
    ? { html: buildBookmarkHtml(activeLocal, localStore.structure), count: activeLocal.length, source: 'dotmark' }
    : { html: buildBookmarkHtmlFromTree(browserTree), count: browserCount, source: 'browser' };
}

async function clearBrowserBookmarkNode(bookmarksApi: typeof chrome.bookmarks, node: TreeNode): Promise<void> {
  if (node.unmodifiable) return;
  if (node.url === undefined && typeof bookmarksApi.removeTree === 'function') {
    await bookmarksApi.removeTree(node.id).catch(() => {});
    return;
  }
  if (node.url === undefined) for (const child of [...(node.children ?? [])]) await clearBrowserBookmarkNode(bookmarksApi, child);
  await bookmarksApi.remove(node.id).catch(() => {});
}

export const savePreSyncSafetyBackup = async (html: string): Promise<void> => { await setLocalHandle(PRE_SYNC_SAFETY_BACKUP_ID, html); };
export const getPreSyncSafetyBackup = (): Promise<string | undefined> => getLocalHandle<string>(PRE_SYNC_SAFETY_BACKUP_ID);

export async function overwriteBrowserBookmarksFromStoreLocked(
  bookmarksApi: typeof chrome.bookmarks, at: number, options: { deletedLocal?: number; keepTombstones?: boolean } = {},
): Promise<{ summary: BookmarkSyncSummary; browserRemoved: number; browserCreated: number }> {
  const [tree, localStore, existingMaps, deviceId] = await Promise.all([
    bookmarksApi.getTree(), getLocalBookmarksStore(), listBookmarkMaps(PROFILE_KEY), getBookmarkSyncDeviceId(),
  ]);
  const browserIndex = indexBrowserBookmarkTree(tree);
  if (browserIndex.rootsByKey.size === 0) throw new Error('NO_BOOKMARK_ROOT');

  const previousBrowserCount = browserIndex.byId.size;
  const activeLocal = localStore.bookmarks.filter(e => e.deletedAt === null).map(e => ({ ...e }));
  const preservedTombstones = options.keepTombstones ? localStore.bookmarks.filter(e => e.deletedAt !== null).map(e => ({ ...e })) : [];
  const topLevelNodes = browserIndex.containers.flatMap(root => [...(root.children ?? [])]);
  await runWithConcurrency(topLevelNodes, BOOKMARK_IPC_CONCURRENCY, child => clearBrowserBookmarkNode(bookmarksApi, child));

  const { ensureFolderId, folderIdByFullKey } = createFolderEnsurer(bookmarksApi, browserIndex);
  const recordsToPut: BookmarkMap[] = [];
  const createAndBind = async (entry: LocalBookmarkEntry, parentId: string, targetRoot: BookmarkRootKey) => {
    const created = await bookmarksApi.create({ parentId, title: entry.title, url: entry.url });
    Object.assign(entry, {
      chromeBookmarkId: created.id, rootFolder: targetRoot, deletedAt: null,
      updatedAt: Math.max(entry.updatedAt, at), updatedBy: deviceId, syncVersion: (entry.syncVersion ?? 0) + 1,
    });
    recordsToPut.push(makeBookmarkMap(entry, targetRoot, created.id, parentId, at));
  };

  const sourceTree = hasNodesInBookmarkTree(localStore.structure) ? localStore.structure : buildBookmarkTreeFromEntries(activeLocal);
  const entriesByExactLoc = new Map<string, LocalBookmarkEntry[]>();
  const entriesByRootlessLoc = new Map<string, LocalBookmarkEntry[]>();
  for (const entry of activeLocal) {
    pushGrouped(entriesByExactLoc, locationKey(entry.canonicalKey, browserIndex.resolveRoot(entry.rootFolder), entry.folderPath), entry);
    if (!entry.rootFolder) pushGrouped(entriesByRootlessLoc, locationKey(entry.canonicalKey, undefined, entry.folderPath), entry);
  }
  const usedEntryIds = new Set<string>();
  const takeUnclaimed = (queue?: LocalBookmarkEntry[]) => {
    while (queue?.length) {
      const c = queue.shift()!;
      if (!usedEntryIds.has(c.id)) { usedEntryIds.add(c.id); return c; }
    }
    return undefined;
  };

  const recreateNodes = async (
    nodes: BookmarkSnapshotNode[], parentId: string, targetRoot: BookmarkRootKey, folderPath: string[],
  ): Promise<BookmarkSnapshotNode[]> => {
    const rebuilt: BookmarkSnapshotNode[] = [];
    const subfolderTasks: Array<{
      holder: { kind: 'folder'; title: string; addedAt?: number; children: BookmarkSnapshotNode[] };
      sourceChildren: BookmarkSnapshotNode[];
      folderId: string;
      nextPath: string[];
    }> = [];
    // Create direct siblings sequentially to preserve exact folder/bookmark interleaving, then populate subtrees concurrently.
    for (const node of nodes) {
      if (node.kind === 'folder') {
        const createdFolder = await bookmarksApi.create({ parentId, title: node.title });
        const nextPath = [...folderPath, node.title];
        const key = fullFolderKey(targetRoot, nextPath);
        if (!folderIdByFullKey.has(key)) folderIdByFullKey.set(key, createdFolder.id);
        const holder = {
          kind: 'folder' as const, title: node.title, ...(node.addedAt ? { addedAt: node.addedAt } : {}), children: [] as BookmarkSnapshotNode[],
        };
        rebuilt.push(holder);
        if (node.children.length) {
          subfolderTasks.push({ holder, sourceChildren: node.children, folderId: createdFolder.id, nextPath });
        }
        continue;
      }
      const projected = projectBookmarkUrl(node.url);
      const entry = projected && (
        takeUnclaimed(entriesByExactLoc.get(locationKey(projected.key, targetRoot, folderPath)))
        ?? takeUnclaimed(entriesByRootlessLoc.get(locationKey(projected.key, undefined, folderPath)))
      );
      if (!entry) continue;
      await createAndBind(entry, parentId, targetRoot);
      rebuilt.push({ kind: 'bookmark', title: entry.title, url: entry.url, ...(entry.addedAt ? { addedAt: entry.addedAt } : {}) });
    }
    await runWithConcurrency(subfolderTasks, BOOKMARK_IPC_CONCURRENCY, async task => {
      task.holder.children = await recreateNodes(task.sourceChildren, task.folderId, targetRoot, task.nextPath);
    });
    return rebuilt;
  };

  const rebuiltRoots: Partial<Record<BookmarkRootKey, BookmarkSnapshotNode[]>> = {};
  for (const rootKey of BOOKMARK_ROOT_KEYS) {
    const nodes = sourceTree.roots[rootKey];
    if (!nodes?.length) continue;
    const targetRoot = browserIndex.resolveRoot(rootKey);
    const rootNode = browserIndex.rootsByKey.get(targetRoot);
    if (!rootNode) throw new Error('NO_BOOKMARK_ROOT');
    const rebuilt = await recreateNodes(nodes, rootNode.id, targetRoot, []);
    if (rebuilt.length) rebuiltRoots[targetRoot] = [...(rebuiltRoots[targetRoot] ?? []), ...rebuilt];
  }

  let hadFallback = false;
  for (const entry of activeLocal) {
    if (usedEntryIds.has(entry.id)) continue;
    hadFallback = true;
    const targetRoot = browserIndex.resolveRoot(entry.rootFolder);
    await createAndBind(entry, await ensureFolderId(targetRoot, entry.folderPath), targetRoot);
  }

  const structure = hadFallback ? extractBookmarkTreeFromChrome(await bookmarksApi.getTree()) : { roots: rebuiltRoots };
  const summary = makeSyncSummary(at, browserIndex.targetPath, {
    pushed: activeLocal.length, deletedLocal: options.deletedLocal ?? 0, deletedChrome: previousBrowserCount, localTotal: activeLocal.length,
  });
  await commitBookmarkSync({
    at, deviceId, bookmarks: [...activeLocal, ...preservedTombstones], structure, pruneTombstones: true,
    keysToDelete: existingMaps.map(r => [r.profileKey, r.chromeBookmarkId]), recordsToPut,
    clearChangeLog: true, echoGuard: { events: [], clearAll: true }, summary,
  });
  return { summary, browserRemoved: previousBrowserCount, browserCreated: activeLocal.length };
}

export const overwriteBrowserBookmarksFromLocalStore = (
  bookmarksApi: typeof chrome.bookmarks = chrome.bookmarks,
  options: { now?: number; deletedLocal?: number; keepTombstones?: boolean } = {},
) => withLockedSyncDiagnostic(() => overwriteBrowserBookmarksFromStoreLocked(bookmarksApi, options.now ?? Date.now(), {
  deletedLocal: options.deletedLocal, keepTombstones: options.keepTombstones ?? true,
}));

export const runInitialBookmarkSync = (
  baseline: BookmarkInitialSyncBaseline, bookmarksApi: typeof chrome.bookmarks = chrome.bookmarks, options: { now?: number } = {},
): Promise<BookmarkSyncSummary> => withLockedSyncDiagnostic(async () => {
  const at = options.now ?? Date.now();
  if (baseline === 'dotmark') {
    return (await overwriteBrowserBookmarksFromStoreLocked(bookmarksApi, at, { deletedLocal: 0, keepTombstones: false })).summary;
  }
  const [tree, localStore, existingMaps, deviceId] = await Promise.all([
    bookmarksApi.getTree(), getLocalBookmarksStore(), listBookmarkMaps(PROFILE_KEY), getBookmarkSyncDeviceId(),
  ]);
  const browserIndex = indexBrowserBookmarkTree(tree);
  const nextBookmarks: LocalBookmarkEntry[] = [];
  const recordsToPut: BookmarkMap[] = [];
  for (const chromeEntry of browserIndex.byId.values()) {
    const localEntry = makeLocalFromChrome(chromeEntry, at, deviceId);
    nextBookmarks.push(localEntry);
    recordsToPut.push(makeBookmarkMap(localEntry, chromeEntry.rootFolder, chromeEntry.node.id, chromeEntry.parentId, at));
  }
  const summary = makeSyncSummary(at, browserIndex.targetPath, {
    pulled: nextBookmarks.length, deletedLocal: countActiveBookmarks(localStore.bookmarks), localTotal: nextBookmarks.length,
  });
  await commitBookmarkSync({
    at, deviceId, bookmarks: nextBookmarks, structure: browserIndex.snapshot, pruneTombstones: true,
    keysToDelete: existingMaps.map(r => [r.profileKey, r.chromeBookmarkId]), recordsToPut, clearChangeLog: true, summary,
  });
  return summary;
});

function snapshotNodesEqual(a?: BookmarkSnapshotNode[], b?: BookmarkSnapshotNode[]): boolean {
  const lenA = a?.length ?? 0;
  const lenB = b?.length ?? 0;
  if (lenA !== lenB) return false;
  for (let i = 0; i < lenA; i++) {
    const na = a![i]!;
    const nb = b![i]!;
    if (na.kind !== nb.kind || na.title !== nb.title || na.addedAt !== nb.addedAt) return false;
    if (na.kind === 'bookmark') {
      if (nb.kind !== 'bookmark' || na.url !== nb.url) return false;
    } else if (nb.kind !== 'folder' || !snapshotNodesEqual(na.children, nb.children)) {
      return false;
    }
  }
  return true;
}

const structureDiffers = (latest: BookmarkTreeSnapshot, stored?: BookmarkTreeSnapshot): boolean =>
  BOOKMARK_ROOT_KEYS.some(key => !snapshotNodesEqual(latest.roots[key], stored?.roots[key]));

export const runBookmarkSync = (
  bookmarksApi: typeof chrome.bookmarks = chrome.bookmarks, options: { now?: number } = {},
): Promise<BookmarkSyncSummary> => withLockedSyncDiagnostic(async () => {
  const plan = await computeBookmarkSyncPlan(bookmarksApi, options);
  const { ensureFolderId } = createFolderEnsurer(bookmarksApi, plan.browserIndex, plan.browserIndex.foldersByFullKey);
  const recordsToPut: BookmarkMap[] = [];
  const touchedChangeIds = new Set<string>([...plan.absorbConsumedChangeIds, ...plan.chromeWriteConsumedChangeIds]);
  const expectedEchoEvents: Array<{ id: string; kind: BrowserBookmarkChangeEvent['kind'] }> = [];
  const at = plan.now;
  const nextBookmarks = plan.localStore.bookmarks.map(e => ({ ...e }));
  const nextById = new Map(nextBookmarks.map(e => [e.id, e]));
  const pullChanged = applyPullPlanActions(plan, nextBookmarks, nextById, recordsToPut);
  let storeChanged = pullChanged;

  const bindTarget = (localId: string, chromeId: string, root: BookmarkRootKey, revive = false) => {
    const target = nextById.get(localId);
    if (target && (revive || target.chromeBookmarkId !== chromeId || target.rootFolder !== root)) {
      target.chromeBookmarkId = chromeId;
      target.rootFolder = root;
      if (revive) target.deletedAt = null;
      storeChanged = true;
    }
  };

  // Pre-create all needed target folders sequentially to avoid duplicate folder creation, then fan out IPC calls.
  const pushesByFolder = new Map<string, Array<{ local: LocalBookmarkEntry; targetRoot: BookmarkRootKey; targetFolderId: string }>>();
  for (const { local, targetRoot } of plan.actions.pushes) {
    const targetFolderId = await ensureFolderId(targetRoot, local.folderPath);
    pushGrouped(pushesByFolder, targetFolderId, { local, targetRoot, targetFolderId });
  }
  const pushUpdateTasks: Array<{ local: LocalBookmarkEntry; chrome: ChromeTargetEntry; targetRoot: BookmarkRootKey; targetFolderId: string }> = [];
  for (const { local, chrome, targetRoot } of plan.actions.pushUpdates) {
    const targetFolderId = await ensureFolderId(targetRoot, local.folderPath);
    pushUpdateTasks.push({ local, chrome, targetRoot, targetFolderId });
  }

  await runWithConcurrency([...pushesByFolder.values()], BOOKMARK_IPC_CONCURRENCY, async folderPushes => {
    // Keep sequential order within each folder while pushing distinct folders in parallel.
    for (const { local, targetRoot, targetFolderId } of folderPushes) {
      const created = await bookmarksApi.create({ parentId: targetFolderId, title: local.title, url: local.url });
      touchedChangeIds.add(created.id);
      expectedEchoEvents.push({ id: created.id, kind: 'created' });
      bindTarget(local.id, created.id, targetRoot, true);
      recordsToPut.push(makeBookmarkMap(local, targetRoot, created.id, targetFolderId, at));
    }
  });
  await runWithConcurrency(pushUpdateTasks, BOOKMARK_IPC_CONCURRENCY, async ({ local, chrome, targetRoot, targetFolderId }) => {
    if (chrome.node.title !== local.title || chrome.url !== local.url) {
      await bookmarksApi.update(chrome.node.id, { title: local.title, url: local.url });
      expectedEchoEvents.push({ id: chrome.node.id, kind: 'changed' });
    }
    if (chrome.parentId !== targetFolderId) {
      await bookmarksApi.move(chrome.node.id, { parentId: targetFolderId });
      expectedEchoEvents.push({ id: chrome.node.id, kind: 'moved' });
    }
    touchedChangeIds.add(chrome.node.id);
    bindTarget(local.id, chrome.node.id, targetRoot);
    recordsToPut.push(makeBookmarkMap(local, targetRoot, chrome.node.id, targetFolderId, at));
  });
  await runWithConcurrency(plan.actions.deleteChromes, BOOKMARK_IPC_CONCURRENCY, async ({ local, chrome }) => {
    touchedChangeIds.add(chrome.node.id);
    expectedEchoEvents.push({ id: chrome.node.id, kind: 'removed' });
    await bookmarksApi.remove(chrome.node.id).catch(() => {});
    const target = nextById.get(local.id);
    if (target?.chromeBookmarkId) { delete target.chromeBookmarkId; storeChanged = true; }
  });

  const browserMutated = Boolean(plan.actions.pushes.length || plan.actions.pushUpdates.length || plan.actions.deleteChromes.length);
  const latestStructure = browserMutated ? extractBookmarkTreeFromChrome(await bookmarksApi.getTree()) : plan.browserIndex.snapshot;
  const summary = makeSyncSummary(at, plan.preview.targetPath, {
    pulled: plan.preview.pullFromChrome.length, pushed: plan.preview.pushToChrome.length,
    updated: plan.preview.updated.length, deletedLocal: plan.preview.deleteFromLocal.length,
    deletedChrome: plan.preview.deleteFromChrome.length, unchanged: plan.preview.unchangedCount,
    externalChanges: plan.preview.externalChanges, localTotal: countActiveBookmarks(nextBookmarks),
  });
  await commitBookmarkSync({
    at, deviceId: plan.deviceId, bookmarks: nextBookmarks, structure: latestStructure,
    saveStore: storeChanged || structureDiffers(latestStructure, plan.localStore.structure), pruneTombstones: true,
    keysToDelete: [...plan.absorbStaleMapKeys, ...plan.deleteChromeMapKeys], recordsToPut,
    pruneChangeIds: touchedChangeIds, echoGuard: { events: expectedEchoEvents }, summary,
  });
  return summary;
});

// Phase 2 Step 1 primitive: absorbs browser-side bookmark additions, edits, moves, and deletions into
// LocalBookmarksStore WITHOUT mutating chrome.bookmarks and WITHOUT pruning tombstones prematurely.
export function absorbBrowserBookmarkChanges(
  bookmarksApi: typeof chrome.bookmarks = chrome.bookmarks, options: { now?: number } = {},
): Promise<{ store: LocalBookmarksStore; pulled: number; updated: number; deletedLocal: number }> {
  return withCrossTabBookmarkSyncLock(async () => {
    const plan = await computeBookmarkSyncPlan(bookmarksApi, options);
    const nextBookmarks = plan.localStore.bookmarks.map(e => ({ ...e }));
    const recordsToPut: BookmarkMap[] = [];
    const storeChanged = applyPullPlanActions(plan, nextBookmarks, new Map(nextBookmarks.map(e => [e.id, e])), recordsToPut);
    const latestStructure = plan.browserIndex.snapshot;
    const saved = await commitBookmarkSync({
      at: plan.now, deviceId: plan.deviceId, bookmarks: nextBookmarks, structure: latestStructure,
      saveStore: storeChanged || structureDiffers(latestStructure, plan.localStore.structure), pruneTombstones: false,
      keysToDelete: plan.absorbStaleMapKeys, recordsToPut, pruneChangeIds: plan.absorbConsumedChangeIds,
    });
    return {
      store: saved ?? plan.localStore, pulled: plan.preview.pullFromChrome.length,
      updated: plan.preview.updated.length - plan.actions.pushUpdates.length, deletedLocal: plan.preview.deleteFromLocal.length,
    };
  });
}
