import {
  deleteBookmarkMaps, deleteLocalHandle, getLocalHandle, listActiveLibrarySnapshot, listBookmarkMaps,
  logDiagnostic, putBookmarkMaps, setLocalHandle, webUrl,
} from '../db/library';
import type { BookmarkMap, Item, Project } from '../db/types';
import { canonicalKey } from '../lateron/url';
import type {
  BookmarkDiffEntry, BookmarkRootOption, BookmarkSyncConfig, BookmarkSyncPreview, BookmarkSyncSummary,
} from './types';

type TreeNode = chrome.bookmarks.BookmarkTreeNode;

export const BOOKMARK_PERMISSION: chrome.permissions.Permissions = { permissions: ['bookmarks'] };
export const DEFAULT_MANAGED_FOLDER_NAME = 'DotMark';

const PROFILE_KEY = 'browser-default';
const CONFIG_HANDLE_ID = 'bookmark-sync-config';
const ROOT_ID_HANDLE_ID = 'bookmark-sync-root-id';
const LAST_SYNC_HANDLE_ID = 'bookmark-sync-last';

let syncLocked = false;

export function isBookmarkSyncLocked(): boolean {
  return syncLocked;
}

function normalizeFolderName(value: string | undefined): string {
  const cleaned = (value ?? '').trim().slice(0, 60);
  return cleaned || DEFAULT_MANAGED_FOLDER_NAME;
}

function syncHash(title: string, url: string, folderName: string | null): string {
  return JSON.stringify([title, url, folderName ?? '']);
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
      folderName: normalizeFolderName(parsed.folderName),
    };
  } catch {
    return { folderName: DEFAULT_MANAGED_FOLDER_NAME };
  }
}

export async function saveBookmarkSyncConfig(config: BookmarkSyncConfig): Promise<BookmarkSyncConfig> {
  const current = await getBookmarkSyncConfig();
  const next: BookmarkSyncConfig = {
    parentId: config.parentId || undefined,
    folderName: normalizeFolderName(config.folderName),
  };
  await setLocalHandle(CONFIG_HANDLE_ID, JSON.stringify(next));
  if (current.parentId !== next.parentId || current.folderName !== next.folderName) {
    await deleteLocalHandle(ROOT_ID_HANDLE_ID);
  }
  return next;
}

export async function getLastBookmarkSync(): Promise<BookmarkSyncSummary | undefined> {
  const raw = await getLocalHandle<string>(LAST_SYNC_HANDLE_ID);
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<BookmarkSyncSummary>;
    if (typeof parsed.at !== 'number' || typeof parsed.targetPath !== 'string') return undefined;
    return {
      at: parsed.at,
      targetPath: parsed.targetPath,
      added: parsed.added ?? 0,
      updated: parsed.updated ?? 0,
      removed: parsed.removed ?? 0,
      unchanged: parsed.unchanged ?? 0,
      externalChanges: parsed.externalChanges ?? 0,
    };
  } catch {
    return undefined;
  }
}

interface ManagedBookmarkEntry {
  node: TreeNode;
  url: string;
  key: string;
  folderName: string | null;
  parentId: string;
}

interface ManagedTreeIndex {
  byId: Map<string, ManagedBookmarkEntry>;
  byKey: Map<string, ManagedBookmarkEntry[]>;
  subfoldersByLowerName: Map<string, TreeNode>;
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
  const byId = new Map<string, ManagedBookmarkEntry>();
  const byKey = new Map<string, ManagedBookmarkEntry[]>();
  const subfoldersByLowerName = new Map<string, TreeNode>();
  if (!root) return { byId, byKey, subfoldersByLowerName };

  function recordLink(node: TreeNode, folderName: string | null, parentId: string) {
    if (!node.url) return;
    const valid = webUrl(node.url);
    const key = valid ? canonicalKey(valid.href) : '';
    if (!valid || !key) return;
    const entry: ManagedBookmarkEntry = { node, url: valid.href, key, folderName, parentId };
    byId.set(node.id, entry);
    const list = byKey.get(key) ?? [];
    list.push(entry);
    byKey.set(key, list);
  }

  for (const child of root.children ?? []) {
    if (child.url !== undefined) {
      recordLink(child, null, root.id);
      continue;
    }
    if (!child.unmodifiable) {
      const lower = child.title.trim().toLocaleLowerCase();
      if (lower && !subfoldersByLowerName.has(lower)) subfoldersByLowerName.set(lower, child);
      for (const grandChild of child.children ?? []) {
        if (grandChild.url !== undefined) recordLink(grandChild, child.title.trim(), child.id);
      }
    }
  }

  return { byId, byKey, subfoldersByLowerName };
}

interface ComputedPlan {
  preview: BookmarkSyncPreview;
  targetParent: TreeNode;
  managedRoot?: TreeNode;
  managedIndex: ManagedTreeIndex;
  projectById: Map<string, Project>;
  itemById: Map<string, Item>;
  existingMaps: BookmarkMap[];
  staleMapKeys: Array<[string, string]>;
  actions: {
    adds: Array<{ item: Item; folderName: string | null }>;
    updates: Array<{ item: Item; entry: ManagedBookmarkEntry; folderName: string | null }>;
    adopts: Array<{ item: Item; entry: ManagedBookmarkEntry; folderName: string | null }>;
    removes: Array<{ bookmarkId: string; mapKey: [string, string] }>;
  };
}

async function computeBookmarkSyncPlan(
  bookmarksApi: typeof chrome.bookmarks,
  overrideConfig?: BookmarkSyncConfig,
): Promise<ComputedPlan> {
  const [tree, storedConfig, storedRootId, snapshot, existingMaps] = await Promise.all([
    bookmarksApi.getTree(),
    overrideConfig ? Promise.resolve(overrideConfig) : getBookmarkSyncConfig(),
    getLocalHandle<string>(ROOT_ID_HANDLE_ID),
    listActiveLibrarySnapshot(),
    listBookmarkMaps(PROFILE_KEY),
  ]);

  const rootOptions = listBookmarkRootOptions(tree);
  const chosenOption = (storedConfig.parentId && rootOptions.find(opt => opt.id === storedConfig.parentId))
    ?? defaultBookmarkRoot(rootOptions);
  if (!chosenOption) throw new Error('NO_BOOKMARK_ROOT');
  const targetParent = findNodeById(tree, chosenOption.id);
  if (!targetParent) throw new Error('NO_BOOKMARK_ROOT');

  const folderName = normalizeFolderName(storedConfig.folderName);
  const targetPath = `${chosenOption.title} / ${folderName}`;

  const directChildFolders = (targetParent.children ?? []).filter(child => child.url === undefined && !child.unmodifiable);
  const managedRoot = (storedRootId ? directChildFolders.find(child => child.id === storedRootId) : undefined)
    ?? directChildFolders.find(child => child.title.trim().toLocaleLowerCase() === folderName.toLocaleLowerCase());

  const managedIndex = indexManagedSubtree(managedRoot);
  const projectById = new Map(snapshot.projects.map(project => [project.id, project]));
  const itemById = new Map(snapshot.items.map(item => [item.id, item]));
  const mapByItemId = new Map<string, BookmarkMap>();
  const staleMapKeys: Array<[string, string]> = [];

  for (const record of existingMaps) {
    if (!mapByItemId.has(record.itemId)) {
      mapByItemId.set(record.itemId, record);
    } else {
      staleMapKeys.push([record.profileKey, record.chromeBookmarkId]);
    }
  }

  const claimedBookmarkIds = new Set<string>();
  const added: BookmarkDiffEntry[] = [];
  const updated: BookmarkDiffEntry[] = [];
  const removed: BookmarkDiffEntry[] = [];
  const adds: ComputedPlan['actions']['adds'] = [];
  const updates: ComputedPlan['actions']['updates'] = [];
  const adopts: ComputedPlan['actions']['adopts'] = [];
  const removes: ComputedPlan['actions']['removes'] = [];
  let unchangedCount = 0;
  let externalChanges = 0;

  function findUnclaimedByKey(key: string): ManagedBookmarkEntry | undefined {
    const candidates = managedIndex.byKey.get(key) ?? [];
    return candidates.find(entry => !claimedBookmarkIds.has(entry.node.id));
  }

  for (const item of snapshot.items) {
    const folder = item.projectId ? (projectById.get(item.projectId)?.name ?? null) : null;
    const expectedHash = syncHash(item.title, item.url, folder);
    const mapping = mapByItemId.get(item.id);
    let liveEntry: ManagedBookmarkEntry | undefined;
    let externalChange = false;

    if (mapping) {
      const mapped = managedIndex.byId.get(mapping.chromeBookmarkId);
      if (mapped && !claimedBookmarkIds.has(mapped.node.id)) {
        liveEntry = mapped;
        claimedBookmarkIds.add(mapped.node.id);
        const liveHash = syncHash(mapped.node.title, mapped.url, mapped.folderName);
        if (liveHash !== mapping.lastSyncedHash) {
          externalChange = true;
          externalChanges++;
        }
      } else {
        // Externally deleted from Chrome: only unlink bookmarkMap, never delete DotMark item or note.
        staleMapKeys.push([mapping.profileKey, mapping.chromeBookmarkId]);
        externalChange = true;
        externalChanges++;
      }
    }

    if (!liveEntry) {
      const adopted = findUnclaimedByKey(item.canonicalKey);
      if (adopted) {
        liveEntry = adopted;
        claimedBookmarkIds.add(adopted.node.id);
      }
    }

    if (!liveEntry) {
      added.push({ kind: 'add', itemId: item.id, title: item.title, url: item.url, folderName: folder, externalChange });
      adds.push({ item, folderName: folder });
      continue;
    }

    const liveHash = syncHash(liveEntry.node.title, liveEntry.url, liveEntry.folderName);
    if (liveHash === expectedHash) {
      unchangedCount++;
      if (!mapping || mapping.chromeBookmarkId !== liveEntry.node.id || mapping.lastSyncedHash !== expectedHash) {
        adopts.push({ item, entry: liveEntry, folderName: folder });
      }
      continue;
    }

    updated.push({
      kind: 'update',
      itemId: item.id,
      chromeBookmarkId: liveEntry.node.id,
      title: item.title,
      url: item.url,
      folderName: folder,
      externalChange,
    });
    updates.push({ item, entry: liveEntry, folderName: folder });
  }

  for (const record of existingMaps) {
    if (itemById.has(record.itemId)) continue;
    const live = managedIndex.byId.get(record.chromeBookmarkId);
    const mapKey: [string, string] = [record.profileKey, record.chromeBookmarkId];
    if (live && !claimedBookmarkIds.has(live.node.id)) {
      removed.push({
        kind: 'remove',
        chromeBookmarkId: live.node.id,
        title: live.node.title || live.url,
        url: live.url,
        folderName: live.folderName,
      });
      removes.push({ bookmarkId: live.node.id, mapKey });
    } else {
      staleMapKeys.push(mapKey);
    }
  }

  return {
    preview: {
      targetParentId: chosenOption.id,
      targetParentTitle: chosenOption.title,
      folderName,
      targetPath,
      willCreateRoot: !managedRoot,
      added,
      updated,
      removed,
      unchangedCount,
      externalChanges,
    },
    targetParent,
    managedRoot,
    managedIndex,
    projectById,
    itemById,
    existingMaps,
    staleMapKeys,
    actions: { adds, updates, adopts, removes },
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

    const folderIdByLower = new Map<string, string>();
    for (const [lower, node] of plan.managedIndex.subfoldersByLowerName.entries()) {
      folderIdByLower.set(lower, node.id);
    }

    async function ensureFolderId(folderName: string | null): Promise<string> {
      if (!folderName) return managedRootId;
      const lower = folderName.toLocaleLowerCase();
      const existing = folderIdByLower.get(lower);
      if (existing) return existing;
      const created = await bookmarksApi.create({ parentId: managedRootId, title: folderName });
      folderIdByLower.set(lower, created.id);
      return created.id;
    }

    const keysToDelete: Array<[string, string]> = [...plan.staleMapKeys];
    const recordsToPut: BookmarkMap[] = [];
    const at = Date.now();

    for (const removal of plan.actions.removes) {
      try {
        await bookmarksApi.remove(removal.bookmarkId);
      } catch {
        // Bookmark was already deleted externally.
      }
      keysToDelete.push(removal.mapKey);
    }

    for (const adopted of plan.actions.adopts) {
      recordsToPut.push({
        profileKey: PROFILE_KEY,
        itemId: adopted.item.id,
        chromeBookmarkId: adopted.entry.node.id,
        targetFolderId: adopted.entry.parentId,
        lastSyncedHash: syncHash(adopted.item.title, adopted.item.url, adopted.folderName),
        updatedAt: at,
      });
    }

    for (const add of plan.actions.adds) {
      const targetFolderId = await ensureFolderId(add.folderName);
      const created = await bookmarksApi.create({
        parentId: targetFolderId,
        title: add.item.title,
        url: add.item.url,
      });
      recordsToPut.push({
        profileKey: PROFILE_KEY,
        itemId: add.item.id,
        chromeBookmarkId: created.id,
        targetFolderId,
        lastSyncedHash: syncHash(add.item.title, add.item.url, add.folderName),
        updatedAt: at,
      });
    }

    for (const upd of plan.actions.updates) {
      const targetFolderId = await ensureFolderId(upd.folderName);
      if (upd.entry.node.title !== upd.item.title || upd.entry.url !== upd.item.url) {
        await bookmarksApi.update(upd.entry.node.id, { title: upd.item.title, url: upd.item.url });
      }
      if (upd.entry.parentId !== targetFolderId) {
        await bookmarksApi.move(upd.entry.node.id, { parentId: targetFolderId });
      }
      recordsToPut.push({
        profileKey: PROFILE_KEY,
        itemId: upd.item.id,
        chromeBookmarkId: upd.entry.node.id,
        targetFolderId,
        lastSyncedHash: syncHash(upd.item.title, upd.item.url, upd.folderName),
        updatedAt: at,
      });
    }

    // Prune empty managed subfolders that no longer hold any bookmarks.
    try {
      const [refreshedRoot] = await bookmarksApi.getSubTree(managedRootId);
      for (const child of refreshedRoot?.children ?? []) {
        if (child.url === undefined && !child.unmodifiable && (child.children?.length ?? 0) === 0) {
          await bookmarksApi.remove(child.id);
        }
      }
    } catch {
      // Non-fatal cleanup.
    }

    if (keysToDelete.length) await deleteBookmarkMaps(keysToDelete);
    if (recordsToPut.length) await putBookmarkMaps(recordsToPut);

    const summary: BookmarkSyncSummary = {
      at,
      targetPath: plan.preview.targetPath,
      added: plan.actions.adds.length,
      updated: plan.actions.updates.length,
      removed: plan.actions.removes.length,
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
