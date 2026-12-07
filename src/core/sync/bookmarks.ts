import {
  deleteBookmarkMaps, deleteLocalHandle, getLocalHandle, listBookmarkMaps, logDiagnostic,
  putBookmarkMaps, setLocalHandle, webUrl,
} from '../db/library';
import type { BookmarkMap } from '../db/types';
import { canonicalKey } from '../lateron/url';
import type {
  BookmarkDiffEntry, BookmarkRootOption, BookmarkSyncConfig, BookmarkSyncPreview, BookmarkSyncSummary,
  LocalBookmarkEntry, LocalBookmarkImportInput, LocalBookmarkMergeResult, LocalBookmarksStore,
} from './types';

type TreeNode = chrome.bookmarks.BookmarkTreeNode;

export const BOOKMARK_PERMISSION: chrome.permissions.Permissions = { permissions: ['bookmarks'] };
export const DEFAULT_MANAGED_FOLDER_NAME = 'DotMark';
export const LOCAL_BOOKMARKS_STORE_ID = 'local-bookmarks-store';

const PROFILE_KEY = 'browser-default';
const CONFIG_HANDLE_ID = 'bookmark-sync-config';
const ROOT_ID_HANDLE_ID = 'bookmark-sync-root-id';
const LAST_SYNC_HANDLE_ID = 'bookmark-sync-last';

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

function normalizeFolderName(value: string | undefined, allowEmpty = false): string {
  if (value === undefined) return DEFAULT_MANAGED_FOLDER_NAME;
  const cleaned = value.trim().slice(0, 60);
  if (!cleaned) return allowEmpty ? '' : DEFAULT_MANAGED_FOLDER_NAME;
  return cleaned;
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

function syncHash(title: string, url: string, folderPath: string[]): string {
  return JSON.stringify([title, url, folderPath]);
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
  const chromeBookmarkId = typeof record.chromeBookmarkId === 'string' && record.chromeBookmarkId.trim()
    ? record.chromeBookmarkId.trim()
    : undefined;
  return {
    id,
    title,
    url: valid.href,
    canonicalKey: key,
    folderPath: normalizeFolderPath(record.folderPath),
    addedAt: finiteTime(record.addedAt, Date.now()),
    ...(chromeBookmarkId ? { chromeBookmarkId } : {}),
  };
}

export async function getLocalBookmarksStore(): Promise<LocalBookmarksStore> {
  const raw = await getLocalHandle<string>(LOCAL_BOOKMARKS_STORE_ID);
  if (!raw) return { updatedAt: 0, bookmarks: [] };
  try {
    const parsed = JSON.parse(raw) as Partial<LocalBookmarksStore>;
    const bookmarks = Array.isArray(parsed.bookmarks)
      ? parsed.bookmarks.map(sanitizeLocalEntry).filter((entry): entry is LocalBookmarkEntry => Boolean(entry))
      : [];
    return {
      updatedAt: typeof parsed.updatedAt === 'number' && Number.isFinite(parsed.updatedAt) ? parsed.updatedAt : 0,
      bookmarks,
    };
  } catch {
    return { updatedAt: 0, bookmarks: [] };
  }
}

export async function saveLocalBookmarksStore(store: LocalBookmarksStore): Promise<LocalBookmarksStore> {
  const normalized: LocalBookmarksStore = {
    updatedAt: finiteTime(store.updatedAt, Date.now()),
    bookmarks: store.bookmarks
      .map(sanitizeLocalEntry)
      .filter((entry): entry is LocalBookmarkEntry => Boolean(entry)),
  };
  await setLocalHandle(LOCAL_BOOKMARKS_STORE_ID, JSON.stringify(normalized));
  return normalized;
}

export async function mergeIntoLocalBookmarksStore(
  incoming: LocalBookmarkImportInput[],
): Promise<LocalBookmarkMergeResult> {
  const store = await getLocalBookmarksStore();
  const bookmarks = [...store.bookmarks];
  const indexByKey = new Map<string, number>();
  bookmarks.forEach((entry, index) => {
    if (!indexByKey.has(entry.canonicalKey)) indexByKey.set(entry.canonicalKey, index);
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
    const folderPath = normalizeFolderPath(item.folderPath);
    const addedAt = finiteTime(item.addedAt, at);
    const chromeBookmarkId = item.chromeBookmarkId?.trim() || undefined;
    const existingIndex = indexByKey.get(key);

    if (existingIndex !== undefined) {
      const existing = bookmarks[existingIndex]!;
      let changed = false;
      const next: LocalBookmarkEntry = { ...existing };

      if ((!existing.title || existing.title === existing.url) && title !== valid.href && title !== existing.title) {
        next.title = title;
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
      updated++;
      continue;
    }

    const created: LocalBookmarkEntry = {
      id: generateLocalBookmarkId(),
      title,
      url: valid.href,
      canonicalKey: key,
      folderPath,
      addedAt,
      ...(chromeBookmarkId ? { chromeBookmarkId } : {}),
    };
    indexByKey.set(key, bookmarks.length);
    bookmarks.push(created);
    added++;
  }

  if (added > 0 || updated > 0) {
    await saveLocalBookmarksStore({ updatedAt: at, bookmarks });
  }

  return { added, updated, skipped, total: bookmarks.length };
}

export function extractChromeBookmarksFromTree(tree: TreeNode[]): LocalBookmarkEntry[] {
  const entries: LocalBookmarkEntry[] = [];
  const seenKeys = new Set<string>();
  const at = Date.now();

  function walk(node: TreeNode, folderPath: string[]) {
    if (node.url !== undefined) {
      const valid = webUrl(node.url);
      const key = valid ? canonicalKey(valid.href) : '';
      if (!valid || !key || seenKeys.has(key)) return;
      seenKeys.add(key);
      entries.push({
        id: `chrome:${node.id}`,
        title: (node.title ?? '').trim().slice(0, 500) || valid.href,
        url: valid.href,
        canonicalKey: key,
        folderPath,
        addedAt: finiteTime(node.dateAdded, at),
        chromeBookmarkId: node.id,
      });
      return;
    }

    for (const child of node.children ?? []) {
      if (child.url !== undefined) {
        walk(child, folderPath);
      } else {
        const segment = (child.title ?? '').trim().slice(0, 60);
        walk(child, segment ? [...folderPath, segment] : folderPath);
      }
    }
  }

  // Skip the synthetic root ('0') and browser container roots (Bookmarks Bar, Other Bookmarks, etc.).
  for (const root of tree) {
    for (const container of root.children ?? []) {
      walk(container, []);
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

export function defaultBookmarkRoot(options: BookmarkRootOption[]): BookmarkRootOption | undefined {
  return options.find(option => option.folderType === 'other')
    ?? options.find(option => option.id === '2')
    ?? options.at(-1)
    ?? options[0];
}

export async function getBookmarkSyncConfig(): Promise<BookmarkSyncConfig> {
  const raw = await getLocalHandle<string>(CONFIG_HANDLE_ID);
  if (!raw) return { folderName: DEFAULT_MANAGED_FOLDER_NAME };
  try {
    const parsed = JSON.parse(raw) as Partial<BookmarkSyncConfig>;
    return {
      parentId: typeof parsed.parentId === 'string' && parsed.parentId ? parsed.parentId : undefined,
      folderName: typeof parsed.folderName === 'string'
        ? normalizeFolderName(parsed.folderName, true)
        : DEFAULT_MANAGED_FOLDER_NAME,
    };
  } catch {
    return { folderName: DEFAULT_MANAGED_FOLDER_NAME };
  }
}

export async function saveBookmarkSyncConfig(config: BookmarkSyncConfig): Promise<BookmarkSyncConfig> {
  const current = await getBookmarkSyncConfig();
  const next: BookmarkSyncConfig = {
    parentId: config.parentId || undefined,
    folderName: normalizeFolderName(config.folderName, true),
  };
  await setLocalHandle(CONFIG_HANDLE_ID, JSON.stringify(next));
  if (current.parentId !== next.parentId || current.folderName !== next.folderName) {
    await deleteLocalHandle(ROOT_ID_HANDLE_ID);
    const existingMaps = await listBookmarkMaps(PROFILE_KEY);
    if (existingMaps.length) {
      await deleteBookmarkMaps(existingMaps.map(record => [record.profileKey, record.chromeBookmarkId]));
    }
  }
  return next;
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
    };
  } catch {
    return undefined;
  }
}

interface ChromeTargetEntry {
  node: TreeNode;
  url: string;
  key: string;
  folderPath: string[];
  parentId: string;
}

interface ManagedTreeIndex {
  byId: Map<string, ChromeTargetEntry>;
  byKey: Map<string, ChromeTargetEntry[]>;
  foldersByPathKey: Map<string, TreeNode>;
}

function findNodeById(nodes: TreeNode[], id: string): TreeNode | undefined {
  for (const node of nodes) {
    if (node.id === id) return node;
    const nested = findNodeById(node.children ?? [], id);
    if (nested) return nested;
  }
  return undefined;
}

function indexManagedSubtree(root: TreeNode | undefined): ManagedTreeIndex {
  const byId = new Map<string, ChromeTargetEntry>();
  const byKey = new Map<string, ChromeTargetEntry[]>();
  const foldersByPathKey = new Map<string, TreeNode>();
  if (!root) return { byId, byKey, foldersByPathKey };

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
          folderPath: currentPath,
          parentId: folder.id,
        };
        byId.set(child.id, entry);
        const list = byKey.get(key) ?? [];
        list.push(entry);
        byKey.set(key, list);
        continue;
      }

      if (!child.unmodifiable) {
        const segment = child.title.trim().slice(0, 60);
        if (!segment) continue;
        const nextPath = [...currentPath, segment];
        const key = pathKey(nextPath);
        if (!foldersByPathKey.has(key)) foldersByPathKey.set(key, child);
        walk(child, nextPath);
      }
    }
  }

  walk(root, []);
  return { byId, byKey, foldersByPathKey };
}

interface ComputedPlan {
  preview: BookmarkSyncPreview;
  targetParent: TreeNode;
  managedRoot?: TreeNode;
  managedIndex: ManagedTreeIndex;
  localStore: LocalBookmarksStore;
  staleMapKeys: Array<[string, string]>;
  actions: {
    pulls: ChromeTargetEntry[];
    pushes: LocalBookmarkEntry[];
    pushUpdates: Array<{ local: LocalBookmarkEntry; chrome: ChromeTargetEntry }>;
    pullUpdates: Array<{ local: LocalBookmarkEntry; chrome: ChromeTargetEntry }>;
    adopts: Array<{ local: LocalBookmarkEntry; chrome: ChromeTargetEntry }>;
  };
}

async function computeBookmarkSyncPlan(
  bookmarksApi: typeof chrome.bookmarks,
  overrideConfig?: BookmarkSyncConfig,
): Promise<ComputedPlan> {
  const [tree, storedConfig, storedRootId, localStore, existingMaps] = await Promise.all([
    bookmarksApi.getTree(),
    overrideConfig
      ? Promise.resolve({
        parentId: overrideConfig.parentId || undefined,
        folderName: normalizeFolderName(overrideConfig.folderName, true),
      })
      : getBookmarkSyncConfig(),
    getLocalHandle<string>(ROOT_ID_HANDLE_ID),
    getLocalBookmarksStore(),
    listBookmarkMaps(PROFILE_KEY),
  ]);

  const rootOptions = listBookmarkRootOptions(tree);
  const chosenOption = (storedConfig.parentId && rootOptions.find(opt => opt.id === storedConfig.parentId))
    ?? defaultBookmarkRoot(rootOptions);
  if (!chosenOption) throw new Error('NO_BOOKMARK_ROOT');
  const targetParent = findNodeById(tree, chosenOption.id);
  if (!targetParent) throw new Error('NO_BOOKMARK_ROOT');

  const folderName = normalizeFolderName(storedConfig.folderName, true);
  const directRootMode = folderName === '';
  const targetPath = directRootMode ? chosenOption.title : `${chosenOption.title} / ${folderName}`;

  let managedRoot: TreeNode | undefined;
  if (directRootMode) {
    managedRoot = targetParent;
  } else {
    const directChildFolders = (targetParent.children ?? []).filter(child => child.url === undefined && !child.unmodifiable);
    managedRoot = (storedRootId ? directChildFolders.find(child => child.id === storedRootId) : undefined)
      ?? directChildFolders.find(child => child.title.trim().toLocaleLowerCase() === folderName.toLocaleLowerCase());
  }

  const managedIndex = indexManagedSubtree(managedRoot);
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
  const pushes: LocalBookmarkEntry[] = [];
  const pushUpdates: Array<{ local: LocalBookmarkEntry; chrome: ChromeTargetEntry }> = [];
  const pullUpdates: Array<{ local: LocalBookmarkEntry; chrome: ChromeTargetEntry }> = [];
  const adopts: Array<{ local: LocalBookmarkEntry; chrome: ChromeTargetEntry }> = [];
  let unchangedCount = 0;
  let externalChanges = 0;

  function findUnclaimedByKey(key: string): ChromeTargetEntry | undefined {
    const candidates = managedIndex.byKey.get(key) ?? [];
    return candidates.find(entry => !claimedChromeIds.has(entry.node.id));
  }

  for (const local of localStore.bookmarks) {
    const localHash = syncHash(local.title, local.url, local.folderPath);
    const mapping = mapByLocalId.get(local.id);
    let liveEntry: ChromeTargetEntry | undefined;
    let externalChange = false;

    if (mapping) {
      const mapped = managedIndex.byId.get(mapping.chromeBookmarkId);
      if (mapped && !claimedChromeIds.has(mapped.node.id)) {
        liveEntry = mapped;
        claimedChromeIds.add(mapped.node.id);
        const liveHash = syncHash(mapped.node.title || mapped.url, mapped.url, mapped.folderPath);
        if (liveHash !== mapping.lastSyncedHash) {
          externalChange = true;
          externalChanges++;
        }
      } else {
        // Externally removed from Chrome: unlink mapping only, never delete DotMark's local bookmark.
        staleMapKeys.push([mapping.profileKey, mapping.chromeBookmarkId]);
        externalChange = true;
        externalChanges++;
      }
    }

    if (!liveEntry && local.chromeBookmarkId) {
      const byChromeId = managedIndex.byId.get(local.chromeBookmarkId);
      if (byChromeId && !claimedChromeIds.has(byChromeId.node.id)) {
        liveEntry = byChromeId;
        claimedChromeIds.add(byChromeId.node.id);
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
        folderPath: local.folderPath,
        externalChange,
      });
      pushes.push(local);
      continue;
    }

    const liveTitle = liveEntry.node.title || liveEntry.url;
    const liveHash = syncHash(liveTitle, liveEntry.url, liveEntry.folderPath);
    if (liveHash === localHash) {
      unchangedCount++;
      if (!mapping || mapping.chromeBookmarkId !== liveEntry.node.id || mapping.lastSyncedHash !== localHash
        || local.chromeBookmarkId !== liveEntry.node.id) {
        adopts.push({ local, chrome: liveEntry });
      }
      continue;
    }

    // Both exist and differ: if Chrome changed externally while local stayed at lastSyncedHash,
    // pull Chrome's edit into local store; otherwise push local changes to Chrome.
    if (mapping && externalChange && localHash === mapping.lastSyncedHash) {
      updated.push({
        kind: 'update',
        localId: local.id,
        chromeBookmarkId: liveEntry.node.id,
        title: liveTitle,
        url: liveEntry.url,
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
        folderPath: local.folderPath,
        externalChange,
      });
      pushUpdates.push({ local, chrome: liveEntry });
    }
  }

  for (const chromeEntry of managedIndex.byId.values()) {
    if (claimedChromeIds.has(chromeEntry.node.id)) continue;
    pullFromChrome.push({
      kind: 'pull',
      chromeBookmarkId: chromeEntry.node.id,
      title: chromeEntry.node.title || chromeEntry.url,
      url: chromeEntry.url,
      folderPath: chromeEntry.folderPath,
    });
    pulls.push(chromeEntry);
  }

  return {
    preview: {
      targetParentId: chosenOption.id,
      targetParentTitle: chosenOption.title,
      folderName,
      targetPath,
      willCreateRoot: !directRootMode && !managedRoot,
      pullFromChrome,
      pushToChrome,
      updated,
      unchangedCount,
      externalChanges,
    },
    targetParent,
    managedRoot,
    managedIndex,
    localStore,
    staleMapKeys,
    actions: { pulls, pushes, pushUpdates, pullUpdates, adopts },
  };
}

export async function previewBookmarkSync(
  bookmarksApi: typeof chrome.bookmarks = chrome.bookmarks,
  overrideConfig?: BookmarkSyncConfig,
): Promise<BookmarkSyncPreview> {
  const plan = await computeBookmarkSyncPlan(bookmarksApi, overrideConfig);
  await logDiagnostic('bookmark-sync', 'previewed');
  return plan.preview;
}

export async function runBookmarkSync(
  bookmarksApi: typeof chrome.bookmarks = chrome.bookmarks,
  overrideConfig?: BookmarkSyncConfig,
): Promise<BookmarkSyncSummary> {
  if (syncLocked) throw new Error('SYNC_IN_PROGRESS');
  syncLocked = true;
  try {
    const plan = await computeBookmarkSyncPlan(bookmarksApi, overrideConfig);
    const managedRootId = plan.managedRoot?.id ?? (await bookmarksApi.create({
      parentId: plan.targetParent.id,
      title: plan.preview.folderName,
    })).id;
    await setLocalHandle(ROOT_ID_HANDLE_ID, managedRootId);

    const folderIdByPath = new Map<string, string>();
    for (const [key, node] of plan.managedIndex.foldersByPathKey.entries()) {
      folderIdByPath.set(key, node.id);
    }

    async function ensureFolderId(folderPath: string[]): Promise<string> {
      let currentParentId = managedRootId;
      const prefix: string[] = [];
      for (const segment of folderPath) {
        prefix.push(segment);
        const key = pathKey(prefix);
        const existingId = folderIdByPath.get(key);
        if (existingId) {
          currentParentId = existingId;
          continue;
        }
        const created = await bookmarksApi.create({ parentId: currentParentId, title: segment });
        folderIdByPath.set(key, created.id);
        currentParentId = created.id;
      }
      return currentParentId;
    }

    const keysToDelete: Array<[string, string]> = [...plan.staleMapKeys];
    const recordsToPut: BookmarkMap[] = [];
    const at = Date.now();
    const nextBookmarks = plan.localStore.bookmarks.map(entry => ({ ...entry }));
    const nextById = new Map(nextBookmarks.map(entry => [entry.id, entry]));
    let storeChanged = false;

    for (const adopted of plan.actions.adopts) {
      const target = nextById.get(adopted.local.id);
      if (target && target.chromeBookmarkId !== adopted.chrome.node.id) {
        target.chromeBookmarkId = adopted.chrome.node.id;
        storeChanged = true;
      }
      recordsToPut.push({
        profileKey: PROFILE_KEY,
        itemId: adopted.local.id,
        chromeBookmarkId: adopted.chrome.node.id,
        targetFolderId: adopted.chrome.parentId,
        lastSyncedHash: syncHash(adopted.local.title, adopted.local.url, adopted.local.folderPath),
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
        lastSyncedHash: syncHash(localEntry.title, localEntry.url, localEntry.folderPath),
        updatedAt: at,
      });
    }

    for (const localEntry of plan.actions.pushes) {
      const targetFolderId = await ensureFolderId(localEntry.folderPath);
      const created = await bookmarksApi.create({
        parentId: targetFolderId,
        title: localEntry.title,
        url: localEntry.url,
      });
      const target = nextById.get(localEntry.id);
      if (target) {
        target.chromeBookmarkId = created.id;
        storeChanged = true;
      }
      recordsToPut.push({
        profileKey: PROFILE_KEY,
        itemId: localEntry.id,
        chromeBookmarkId: created.id,
        targetFolderId,
        lastSyncedHash: syncHash(localEntry.title, localEntry.url, localEntry.folderPath),
        updatedAt: at,
      });
    }

    for (const upd of plan.actions.pushUpdates) {
      const targetFolderId = await ensureFolderId(upd.local.folderPath);
      if (upd.chrome.node.title !== upd.local.title || upd.chrome.url !== upd.local.url) {
        await bookmarksApi.update(upd.chrome.node.id, { title: upd.local.title, url: upd.local.url });
      }
      if (upd.chrome.parentId !== targetFolderId) {
        await bookmarksApi.move(upd.chrome.node.id, { parentId: targetFolderId });
      }
      const target = nextById.get(upd.local.id);
      if (target && target.chromeBookmarkId !== upd.chrome.node.id) {
        target.chromeBookmarkId = upd.chrome.node.id;
        storeChanged = true;
      }
      recordsToPut.push({
        profileKey: PROFILE_KEY,
        itemId: upd.local.id,
        chromeBookmarkId: upd.chrome.node.id,
        targetFolderId,
        lastSyncedHash: syncHash(upd.local.title, upd.local.url, upd.local.folderPath),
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
        target.folderPath = [...upd.chrome.folderPath];
        target.chromeBookmarkId = upd.chrome.node.id;
        storeChanged = true;
      }
      recordsToPut.push({
        profileKey: PROFILE_KEY,
        itemId: upd.local.id,
        chromeBookmarkId: upd.chrome.node.id,
        targetFolderId: upd.chrome.parentId,
        lastSyncedHash: syncHash(title, upd.chrome.url, upd.chrome.folderPath),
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
