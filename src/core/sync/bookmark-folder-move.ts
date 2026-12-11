type BookmarkNode = chrome.bookmarks.BookmarkTreeNode;
export type BookmarkFolderMovePosition = 'into' | 'before' | 'after';
export type BookmarkFolderMove = {
  sourceId: string;
  targetId: string;
  position: BookmarkFolderMovePosition;
};

export function createBookmarkFolderMovePlanner(roots: BookmarkNode[], sourceId: string) {
  type Folder = {
    node: BookmarkNode;
    parent?: Folder;
    index: number;
    writable: boolean;
  };
  const folders = new Map<string, Folder>();
  function visit(nodes: BookmarkNode[], parent?: Folder) {
    nodes.forEach((node, index) => {
      if (node.url !== undefined) return;
      const folder = { node, parent, index, writable: (parent?.writable ?? true) && !node.unmodifiable };
      folders.set(node.id, folder);
      visit(node.children ?? [], folder);
    });
  }
  visit(roots);
  const source = folders.get(sourceId);
  const editable = (folder?: Folder) => Boolean(folder?.parent && folder.writable && !folder.node.folderType);

  function sibling(targetId: string) {
    const target = folders.get(targetId);
    return Boolean(target && editable(target) && source?.parent === target.parent);
  }

  function plan(targetId: string, position: BookmarkFolderMovePosition) {
    const target = folders.get(targetId);
    if (!source || !editable(source) || !target?.writable || source === target) return;
    const parent = position === 'into' ? target : target.parent;
    if (!parent || (position !== 'into' && !sibling(targetId))) return;
    for (let ancestor: Folder | undefined = parent; ancestor; ancestor = ancestor.parent) {
      if (ancestor === source) return;
    }

    // Chrome takes the insertion index before removing the source from its old position.
    const index = position === 'into' ? parent.node.children?.length ?? 0 : target.index + Number(position === 'after');
    if (source.parent === parent && (source.index === index || source.index + 1 === index)) return;
    const path: string[] = [];
    for (let folder: Folder | undefined = target; folder; folder = folder.parent) {
      path.unshift(folder.node.title || folder.node.id);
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
