import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  bookmarkTrashRetentionMs, bookmarkTrashStorageKey, collectBookmarkTreeEntries, listTrashedBookmarks,
  parseBookmarkTrash, recordTrashedBookmarks, removeTrashedBookmark, restoreTrashedBookmark,
  trashBrowserBookmark, trashBrowserBookmarkFolder,
} from '../src/core/bookmark-trash';
import { db } from '../src/core/db/database';

type Node = chrome.bookmarks.BookmarkTreeNode;

function stubBookmarkApis(initialNodes: Node[] = [], initialTrash: unknown = undefined) {
  const localStore: Record<string, unknown> = {};
  if (initialTrash !== undefined) localStore[bookmarkTrashStorageKey] = initialTrash;
  const nodes = new Map<string, Node>();
  function index(node: Node) {
    nodes.set(node.id, node);
    for (const child of node.children ?? []) index(child);
  }
  for (const node of initialNodes) index(node);

  const remove = vi.fn(async (id: string) => { nodes.delete(id); });
  const removeTree = vi.fn(async (id: string) => { nodes.delete(id); });
  const create = vi.fn(async (details: chrome.bookmarks.CreateDetails): Promise<Node> => {
    const created: Node = {
      id: `created-${nodes.size + 1}`,
      parentId: details.parentId,
      index: details.index ?? 0,
      title: details.title ?? '',
      url: details.url,
      syncing: false,
    };
    nodes.set(created.id, created);
    return created;
  });
  const get = vi.fn(async (id: string) => {
    const found = nodes.get(id);
    if (!found) throw new Error('Not found');
    return [found];
  });
  const getSubTree = vi.fn(async (id: string) => {
    const found = nodes.get(id);
    if (!found) throw new Error('Not found');
    return [found];
  });
  const getChildren = vi.fn(async (id: string) => nodes.get(id)?.children ?? []);
  const getTree = vi.fn(async () => [{ id: '0', title: '', children: initialNodes, syncing: false }]);

  vi.stubGlobal('chrome', {
    storage: {
      local: {
        get: vi.fn(async (key: string) => ({ [key]: localStore[key] })),
        set: vi.fn(async (items: Record<string, unknown>) => { Object.assign(localStore, items); }),
      },
    },
    bookmarks: { get, getSubTree, getChildren, getTree, create, remove, removeTree },
  });

  return { localStore, remove, removeTree, create, get, getSubTree, getChildren, getTree };
}

afterEach(async () => {
  vi.unstubAllGlobals();
  await db.localHandles.clear();
});

describe('browser bookmark trash', () => {
  it('records trashed bookmarks and rolls back storage if chrome.bookmarks.remove fails', async () => {
    const now = Date.now();
    const { localStore, remove } = stubBookmarkApis();
    const trashed = await trashBrowserBookmark({
      id: 'bm-1',
      parentId: '10',
      parentTitle: 'Tools',
      index: 2,
      title: 'Example',
      url: 'https://example.com/tool',
      dateAdded: now - 1_000,
    }, now);

    expect(remove).toHaveBeenCalledWith('bm-1');
    expect(trashed).toMatchObject({
      originalId: 'bm-1',
      parentId: '10',
      parentTitle: 'Tools',
      index: 2,
      domain: 'example.com',
      deletedAt: now,
    });
    expect(await listTrashedBookmarks(now)).toHaveLength(1);

    remove.mockRejectedValueOnce(new Error('denied'));
    await expect(trashBrowserBookmark({
      id: 'bm-2',
      parentId: '10',
      title: 'Failing',
      url: 'https://example.com/fail',
    }, now + 1_000)).rejects.toThrow('denied');

    const stored = parseBookmarkTrash(localStore[bookmarkTrashStorageKey], now + 1_000);
    expect(stored.map(entry => entry.originalId)).toEqual(['bm-1']);
  });

  it('prunes entries older than 30 days and supports permanent deletion', async () => {
    const now = Date.parse('2026-12-06T12:00:00Z');
    stubBookmarkApis();
    await recordTrashedBookmarks([
      { id: 'old', parentId: '1', title: 'Old', url: 'https://old.example/' },
    ], now - bookmarkTrashRetentionMs - 1);
    const [fresh] = await recordTrashedBookmarks([
      { id: 'fresh', parentId: '1', title: 'Fresh', url: 'https://fresh.example/' },
    ], now);

    const listed = await listTrashedBookmarks(now);
    expect(listed.map(entry => entry.originalId)).toEqual(['fresh']);

    await removeTrashedBookmark(fresh!.id);
    expect(await listTrashedBookmarks(now)).toEqual([]);
  });

  it('restores a bookmark to its original folder or falls back to the bookmarks bar', async () => {
    const now = Date.now();
    const bar: Node = { id: '1', title: 'Bookmarks bar', folderType: 'bookmarks-bar', children: [], syncing: false };
    const folder: Node = {
      id: 'folder-a',
      parentId: '1',
      title: 'Research',
      children: [{ id: 'existing', parentId: 'folder-a', index: 0, title: 'Existing', url: 'https://a.example/', syncing: false }],
      syncing: false,
    };
    const { create } = stubBookmarkApis([bar, folder]);
    const [inExistingFolder, inMissingFolder] = await recordTrashedBookmarks([
      { id: 'b1', parentId: 'folder-a', parentTitle: 'Research', index: 5, title: 'Paper', url: 'https://paper.example/' },
      { id: 'b2', parentId: 'deleted-folder', parentTitle: 'Gone', index: 0, title: 'Guide', url: 'https://guide.example/' },
    ], now);

    await restoreTrashedBookmark(inExistingFolder!.id);
    expect(create).toHaveBeenCalledWith({
      parentId: 'folder-a',
      title: 'Paper',
      url: 'https://paper.example/',
      index: 1,
    });

    await restoreTrashedBookmark(inMissingFolder!.id);
    expect(create).toHaveBeenLastCalledWith({
      parentId: '1',
      title: 'Guide',
      url: 'https://guide.example/',
    });
    expect(await listTrashedBookmarks(now)).toEqual([]);
  });

  it('collects web bookmarks from a deleted folder subtree and skips non-web URLs', async () => {
    const folder: Node = {
      id: 'folder-1',
      parentId: '1',
      title: 'Reading',
      syncing: false,
      children: [
        { id: 'b1', parentId: 'folder-1', index: 0, title: 'Web', url: 'https://web.example/', syncing: false },
        { id: 'b2', parentId: 'folder-1', index: 1, title: 'Settings', url: 'chrome://settings/', syncing: false },
        {
          id: 'nested',
          parentId: 'folder-1',
          title: 'Deep',
          syncing: false,
          children: [{ id: 'b3', parentId: 'nested', index: 0, title: 'Nested', url: 'https://nested.example/', syncing: false }],
        },
      ],
    };
    const { removeTree } = stubBookmarkApis([folder]);
    expect(collectBookmarkTreeEntries(folder)).toHaveLength(2);

    const trashed = await trashBrowserBookmarkFolder('folder-1', 20_000);
    expect(removeTree).toHaveBeenCalledWith('folder-1');
    expect(trashed.map(entry => ({ originalId: entry.originalId, parentTitle: entry.parentTitle }))).toEqual([
      { originalId: 'b1', parentTitle: 'Reading' },
      { originalId: 'b3', parentTitle: 'Deep' },
    ]);
  });
});
