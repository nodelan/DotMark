import { canonicalKey } from './lateron/url';
import { findBookmarksBarNode } from './sync/shared';

export type BookmarkTreeNode = chrome.bookmarks.BookmarkTreeNode;
export type BookmarkFolderOption = { id: string; label: string };

export interface BookmarkTreeIndex {
  readonly byId: Map<string, BookmarkTreeNode>;
  readonly parentById: Map<string, string | undefined>;
  readonly pathsByKey: Map<string, string[]>;
  readonly folderPathById: Map<string, string>;
  readonly editableFolders: BookmarkFolderOption[];
  readonly bookmarkBar: BookmarkTreeNode | undefined;
  readonly firstNodeByKey: Map<string, BookmarkTreeNode>;
  readonly nodeIdsByKey: Map<string, string[]>;
}

const indexCache = new WeakMap<readonly BookmarkTreeNode[], BookmarkTreeIndex>();

export function buildBookmarkTreeIndex(roots: readonly BookmarkTreeNode[]): BookmarkTreeIndex {
  const byId = new Map<string, BookmarkTreeNode>();
  const parentById = new Map<string, string | undefined>();
  const folderPathById = new Map<string, string>();
  const editableFolders: BookmarkFolderOption[] = [];
  const folders: BookmarkTreeNode[] = [];
  const linkEntries: Array<{ node: BookmarkTreeNode; namedPath: string }> = [];

  function walk(
    nodes: readonly BookmarkTreeNode[],
    parentId: string | undefined,
    namedPath: string,
    editablePath: string,
    writable: boolean,
  ) {
    for (const node of nodes) {
      if (!byId.has(node.id)) {
        byId.set(node.id, node);
        parentById.set(node.id, parentId ?? node.parentId);
      }

      if (node.url !== undefined) {
        linkEntries.push({ node, namedPath });
        continue;
      }

      folders.push(node);
      const trimmedTitle = (node.title ?? '').trim();
      const nextNamedPath = trimmedTitle ? (namedPath ? `${namedPath} / ${trimmedTitle}` : trimmedTitle) : namedPath;
      const editableSegment = trimmedTitle || node.id;
      const nextEditablePath = editablePath ? `${editablePath} / ${editableSegment}` : editableSegment;
      const childWritable = writable && !node.unmodifiable;

      if (nextNamedPath && !folderPathById.has(node.id)) folderPathById.set(node.id, nextNamedPath);
      if (childWritable) editableFolders.push({ id: node.id, label: nextEditablePath });
      if (node.children?.length) walk(node.children, node.id, nextNamedPath, nextEditablePath, childWritable);
    }
  }

  walk(roots, undefined, '', '', true);

  let urlIndex: {
    pathsByKey: Map<string, string[]>;
    firstNodeByKey: Map<string, BookmarkTreeNode>;
    nodeIdsByKey: Map<string, string[]>;
  } | undefined;
  const ensureUrlIndex = () => {
    if (urlIndex) return urlIndex;
    const pathSetsByKey = new Map<string, Set<string>>();
    const firstNodeByKey = new Map<string, BookmarkTreeNode>();
    const nodeIdsByKey = new Map<string, string[]>();
    for (const { node, namedPath } of linkEntries) {
      const key = canonicalKey(node.url!);
      if (!key) continue;
      if (!firstNodeByKey.has(key)) firstNodeByKey.set(key, node);
      let ids = nodeIdsByKey.get(key);
      if (!ids) {
        ids = [];
        nodeIdsByKey.set(key, ids);
      }
      ids.push(node.id);
      if (namedPath) {
        let paths = pathSetsByKey.get(key);
        if (!paths) {
          paths = new Set<string>();
          pathSetsByKey.set(key, paths);
        }
        paths.add(namedPath);
      }
    }
    urlIndex = {
      pathsByKey: new Map(Array.from(pathSetsByKey, ([key, set]) => [key, [...set]])),
      firstNodeByKey,
      nodeIdsByKey,
    };
    return urlIndex;
  };

  const bookmarkBar = findBookmarksBarNode(roots) ?? findBookmarksBarNode(folders);

  return {
    byId,
    parentById,
    get pathsByKey() { return ensureUrlIndex().pathsByKey; },
    folderPathById,
    editableFolders,
    bookmarkBar,
    get firstNodeByKey() { return ensureUrlIndex().firstNodeByKey; },
    get nodeIdsByKey() { return ensureUrlIndex().nodeIdsByKey; },
  };
}

export function getBookmarkTreeIndex(roots: readonly BookmarkTreeNode[]): BookmarkTreeIndex {
  let cached = indexCache.get(roots);
  if (!cached) {
    cached = buildBookmarkTreeIndex(roots);
    indexCache.set(roots, cached);
  }
  return cached;
}
