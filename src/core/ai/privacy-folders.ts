import { deleteLocalHandle, readJsonLocalHandle, writeJsonLocalHandle } from '../db/clock';
import {
  AI_PRIVATE_BOOKMARK_FOLDERS_HANDLE_ID,
  AI_PRIVATE_PROJECTS_HANDLE_ID,
} from '../db/handle-ids';
import { bumpLocalBoardEpoch, bumpLocalBookmarksEpoch } from '../sync/remote-auto-sync-client';

export { AI_PRIVATE_BOOKMARK_FOLDERS_HANDLE_ID, AI_PRIVATE_PROJECTS_HANDLE_ID };

export async function getPrivateProjectIds(): Promise<string[]> {
  const raw = await readJsonLocalHandle<unknown>(AI_PRIVATE_PROJECTS_HANDLE_ID);
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.filter((id): id is string => typeof id === 'string' && id.trim().length > 0))];
}

export async function setPrivateProject(projectId: string, isPrivate: boolean): Promise<string[]> {
  const trimmed = projectId.trim();
  const current = await getPrivateProjectIds();
  if (!trimmed) return current;
  const set = new Set(current);
  const changed = isPrivate ? !set.has(trimmed) : set.has(trimmed);
  if (isPrivate) set.add(trimmed);
  else set.delete(trimmed);
  const next = [...set];
  if (next.length === 0) await deleteLocalHandle(AI_PRIVATE_PROJECTS_HANDLE_ID);
  else await writeJsonLocalHandle(AI_PRIVATE_PROJECTS_HANDLE_ID, next);
  if (changed) await bumpLocalBoardEpoch().catch(() => {});
  return next;
}

export async function getPrivateBookmarkFolderIds(): Promise<string[]> {
  const raw = await readJsonLocalHandle<unknown>(AI_PRIVATE_BOOKMARK_FOLDERS_HANDLE_ID);
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.filter((id): id is string => typeof id === 'string' && id.trim().length > 0))];
}

export async function setPrivateBookmarkFolder(folderId: string, isPrivate: boolean): Promise<string[]> {
  const trimmed = folderId.trim();
  const current = await getPrivateBookmarkFolderIds();
  if (!trimmed) return current;
  const set = new Set(current);
  const changed = isPrivate ? !set.has(trimmed) : set.has(trimmed);
  if (isPrivate) set.add(trimmed);
  else set.delete(trimmed);
  const next = [...set];
  if (next.length === 0) await deleteLocalHandle(AI_PRIVATE_BOOKMARK_FOLDERS_HANDLE_ID);
  else await writeJsonLocalHandle(AI_PRIVATE_BOOKMARK_FOLDERS_HANDLE_ID, next);
  if (changed) await bumpLocalBookmarksEpoch().catch(() => {});
  return next;
}

/**
 * Returns true if `folderId` itself or any ancestor folder in `roots` is marked private.
 */
export function isBookmarkFolderPrivate(
  roots: readonly chrome.bookmarks.BookmarkTreeNode[] | undefined,
  folderId: string | undefined,
  privateFolderIds: ReadonlySet<string> | undefined,
): boolean {
  if (!folderId || !privateFolderIds?.size) return false;
  if (privateFolderIds.has(folderId)) return true;
  if (!roots?.length) return false;
  const walk = (nodes: readonly chrome.bookmarks.BookmarkTreeNode[], ancestorPrivate: boolean): boolean => {
    for (const node of nodes) {
      if (node.url !== undefined) continue;
      const isPrivate = ancestorPrivate || privateFolderIds.has(node.id);
      if (node.id === folderId) return isPrivate;
      if (node.children?.length && walk(node.children, isPrivate)) return true;
    }
    return false;
  };
  return walk(roots, false);
}

/**
 * Returns true if any strict descendant folder under `folderId` in `roots` is marked private.
 */
export function hasPrivateBookmarkDescendant(
  roots: readonly chrome.bookmarks.BookmarkTreeNode[] | undefined,
  folderId: string | undefined,
  privateFolderIds: ReadonlySet<string> | undefined,
): boolean {
  if (!folderId || !privateFolderIds?.size || !roots?.length) return false;
  const findFolder = (
    nodes: readonly chrome.bookmarks.BookmarkTreeNode[],
  ): chrome.bookmarks.BookmarkTreeNode | undefined => {
    for (const node of nodes) {
      if (node.url !== undefined) continue;
      if (node.id === folderId) return node;
      if (node.children?.length) {
        const match = findFolder(node.children);
        if (match) return match;
      }
    }
    return undefined;
  };
  const target = findFolder(roots);
  if (!target?.children?.length) return false;
  const containsPrivate = (nodes: readonly chrome.bookmarks.BookmarkTreeNode[]): boolean => {
    for (const node of nodes) {
      if (node.url !== undefined) continue;
      if (privateFolderIds.has(node.id)) return true;
      if (node.children?.length && containsPrivate(node.children)) return true;
    }
    return false;
  };
  return containsPrivate(target.children);
}
