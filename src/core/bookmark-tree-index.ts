import { canonicalKey } from './lateron/url';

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
}

const indexCache = new WeakMap<readonly BookmarkTreeNode[], BookmarkTreeIndex>();

export function buildBookmarkTreeIndex(roots: readonly BookmarkTreeNode[]): BookmarkTreeIndex {
  const byId = new Map<string, BookmarkTreeNode>();
  const parentById = new Map<string, string | undefined>();
  const pathSetsByKey = new Map<string, Set<string>>();
  const folderPathById = new Map<string, string>();
  const editableFolders: BookmarkFolderOption[] = [];
  const firstNodeByKey = new Map<string, BookmarkTreeNode>();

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
        const key = canonicalKey(node.url);
        if (key) {
          if (!firstNodeByKey.has(key)) firstNodeByKey.set(key, node);
          if (namedPath) {
            let paths = pathSetsByKey.get(key);
            if (!paths) {
              paths = new Set<string>();
              pathSetsByKey.set(key, paths);
            }
            paths.add(namedPath);
          }
        }
        continue;
      }

      const trimmedTitle = node.title.trim();
      const nextNamedPath = trimmedTitle
        ? (namedPath ? `${namedPath} / ${trimmedTitle}` : trimmedTitle)
        : namedPath;
      const editableSegment = trimmedTitle || node.id;
      const nextEditablePath = editablePath
        ? `${editablePath} / ${editableSegment}`
        : editableSegment;
      const childWritable = writable && !node.unmodifiable;

      if (nextNamedPath && !folderPathById.has(node.id)) {
        folderPathById.set(node.id, nextNamedPath);
      }
      if (childWritable) {
        editableFolders.push({ id: node.id, label: nextEditablePath });
      }
      if (node.children?.length) {
        walk(node.children, node.id, nextNamedPath, nextEditablePath, childWritable);
      }
    }
  }

  walk(roots, undefined, '', '', true);

  const pathsByKey = new Map<string, string[]>();
  for (const [key, set] of pathSetsByKey) {
    pathsByKey.set(key, [...set]);
  }

  const bookmarkBar = roots.find(root => root.folderType === 'bookmarks-bar') ?? byId.get('1');

  return {
    byId,
    parentById,
    pathsByKey,
    folderPathById,
    editableFolders,
    bookmarkBar,
    firstNodeByKey,
  };
}

export function getBookmarkTreeIndex(roots: readonly BookmarkTreeNode[]): BookmarkTreeIndex {
  const cached = indexCache.get(roots);
  if (cached) return cached;
  const built = buildBookmarkTreeIndex(roots);
  indexCache.set(roots, built);
  return built;
}
