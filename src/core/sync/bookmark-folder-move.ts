type BookmarkNode = chrome.bookmarks.BookmarkTreeNode;
export type BookmarkFolderMovePosition = 'into' | 'before' | 'after';
export type BookmarkFolderMove = {
  sourceId: string;
  targetId: string;
  position: BookmarkFolderMovePosition;
};

type IndexedFolder = { node: BookmarkNode; parent?: IndexedFolder; index: number; writable: boolean };

export function createBookmarkFolderMovePlanner(roots: BookmarkNode[], sourceId: string) {
  const folders = new Map<string, IndexedFolder>();
  const visit = (nodes: BookmarkNode[], parent?: IndexedFolder) => {
    nodes.forEach((node, index) => {
      if (node.url !== undefined) return;
      const folder: IndexedFolder = { node, parent, index, writable: (parent?.writable ?? true) && !node.unmodifiable };
      folders.set(node.id, folder);
      visit(node.children ?? [], folder);
    });
  };
  visit(roots);

  const source = folders.get(sourceId);
  const editable = (folder?: IndexedFolder) => Boolean(folder?.parent && folder.writable && !folder.node.folderType);
  const sibling = (targetId: string) => {
    const target = folders.get(targetId);
    return Boolean(target && editable(target) && source?.parent === target.parent);
  };

  function plan(targetId: string, position: BookmarkFolderMovePosition) {
    const target = folders.get(targetId);
    if (!source || !editable(source) || !target?.writable || source === target) return;
    const parent = position === 'into' ? target : target.parent;
    if (!parent || (position !== 'into' && !sibling(targetId))) return;
    for (let cur: IndexedFolder | undefined = parent; cur; cur = cur.parent) {
      if (cur === source) return;
    }

    // Chrome takes the insertion index before removing the source from its old position.
    const index = position === 'into' ? (parent.node.children?.length ?? 0) : target.index + Number(position === 'after');
    if (source.parent === parent && (source.index === index || source.index + 1 === index)) return;
    const path: string[] = [];
    for (let cur: IndexedFolder | undefined = target; cur; cur = cur.parent) {
      path.unshift(cur.node.title || cur.node.id);
    }
    return {
      sourceTitle: source.node.title || sourceId,
      targetTitle: path.join(' / '),
      destination: position === 'into' ? { parentId: parent.node.id } : { parentId: parent.node.id, index },
    };
  }

  return { canMove: editable(source), sibling, plan };
}

export async function moveBrowserBookmarkFolder(
  api: Pick<typeof chrome.bookmarks, 'getTree' | 'move'>,
  { sourceId, targetId, position }: BookmarkFolderMove,
) {
  const roots = (await api.getTree()).flatMap(root => root.children ?? []);
  const move = createBookmarkFolderMovePlanner(roots, sourceId).plan(targetId, position);
  if (!move) throw new Error('INVALID_BOOKMARK_FOLDER_MOVE');
  await api.move(sourceId, move.destination);
}
