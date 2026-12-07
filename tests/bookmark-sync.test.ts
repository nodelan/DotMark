import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { db } from '../src/core/db/database';
import {
  createProject, getItemNote, listBookmarkMaps, savePage, savePageWithNote, trashSavedPage, updateSavedPage,
} from '../src/core/db/library';
import {
  getLastBookmarkSync, previewBookmarkSync, runBookmarkSync, saveBookmarkSyncConfig,
} from '../src/core/sync/bookmarks';

type Node = chrome.bookmarks.BookmarkTreeNode;

function createMockBookmarks() {
  let nextId = 100;
  const bar: Node = { id: '1', parentId: '0', title: 'Bookmarks Bar', folderType: 'bookmarks-bar', syncing: false, children: [] };
  const other: Node = { id: '2', parentId: '0', title: 'Other Bookmarks', folderType: 'other', syncing: false, children: [] };
  const root: Node = { id: '0', title: '', syncing: false, children: [bar, other] };
  const byId = new Map<string, Node>([['0', root], ['1', bar], ['2', other]]);

  function clone(node: Node): Node {
    return { ...node, ...(node.children ? { children: node.children.map(clone) } : {}) };
  }

  function detach(id: string) {
    const node = byId.get(id);
    if (!node?.parentId) return;
    const parent = byId.get(node.parentId);
    if (parent?.children) parent.children = parent.children.filter(child => child.id !== id);
  }

  function removeRecursive(id: string) {
    const node = byId.get(id);
    if (!node) return;
    for (const child of [...(node.children ?? [])]) removeRecursive(child.id);
    detach(id);
    byId.delete(id);
  }

  const api = {
    getTree: vi.fn(async () => [clone(root)]),
    getSubTree: vi.fn(async (id: string) => {
      const node = byId.get(id);
      if (!node) throw new Error('NOT_FOUND');
      return [clone(node)];
    }),
    create: vi.fn(async (details: chrome.bookmarks.CreateDetails) => {
      const parent = byId.get(details.parentId ?? '2');
      if (!parent) throw new Error('NO_PARENT');
      const id = String(++nextId);
      const created: Node = {
        id,
        parentId: parent.id,
        title: details.title ?? '',
        syncing: false,
        ...(details.url !== undefined ? { url: details.url } : { children: [] }),
      };
      parent.children ??= [];
      parent.children.push(created);
      byId.set(id, created);
      return clone(created);
    }),
    update: vi.fn(async (id: string, changes: chrome.bookmarks.UpdateChanges) => {
      const node = byId.get(id);
      if (!node) throw new Error('NOT_FOUND');
      if (changes.title !== undefined) node.title = changes.title;
      if (changes.url !== undefined) node.url = changes.url;
      return clone(node);
    }),
    move: vi.fn(async (id: string, destination: chrome.bookmarks.MoveDestination) => {
      const node = byId.get(id);
      const target = destination.parentId ? byId.get(destination.parentId) : undefined;
      if (!node || !target) throw new Error('NOT_FOUND');
      detach(id);
      node.parentId = target.id;
      target.children ??= [];
      target.children.push(node);
      return clone(node);
    }),
    remove: vi.fn(async (id: string) => {
      if (!byId.has(id)) throw new Error('NOT_FOUND');
      removeRecursive(id);
    }),
  } as unknown as typeof chrome.bookmarks;

  return { api, root, bar, other, byId, removeExternal: removeRecursive };
}

afterEach(async () => {
  await Promise.all([
    db.projects.clear(), db.items.clear(), db.notes.clear(),
    db.bookmarkMap.clear(), db.localHandles.clear(), db.diagnostics.clear(),
  ]);
  vi.restoreAllMocks();
});

const baseMeta = { summary: '', siteName: 'example.org', coverUrl: '', faviconUrl: '' };

describe('browser bookmark managed sync', () => {
  it('previews diff without mutating Chrome bookmarks and stays idempotent across repeated syncs', async () => {
    const mock = createMockBookmarks();
    const project = await createProject('Research');
    await savePage({ ...baseMeta, url: 'https://example.org/a', title: 'Paper A' }, project.id);
    await savePage({ ...baseMeta, url: 'https://example.org/b', title: 'Inbox B' });

    const preview = await previewBookmarkSync(mock.api);
    expect(preview.targetPath).toBe('Other Bookmarks / DotMark');
    expect(preview.willCreateRoot).toBe(true);
    expect(preview.added).toHaveLength(2);
    expect(mock.api.create).not.toHaveBeenCalled();

    const first = await runBookmarkSync(mock.api);
    expect(first).toMatchObject({ added: 2, updated: 0, removed: 0, unchanged: 0, targetPath: 'Other Bookmarks / DotMark' });
    expect(mock.other.children?.map(node => node.title)).toEqual(['DotMark']);
    const managed = mock.other.children![0]!;
    expect(managed.children?.map(node => node.title).sort()).toEqual(['Inbox B', 'Research']);

    const secondPreview = await previewBookmarkSync(mock.api);
    expect(secondPreview).toMatchObject({ willCreateRoot: false, added: [], updated: [], removed: [], unchangedCount: 2 });

    const second = await runBookmarkSync(mock.api);
    expect(second).toMatchObject({ added: 0, updated: 0, removed: 0, unchanged: 2 });
    expect(await getLastBookmarkSync()).toMatchObject({ unchanged: 2 });
  });

  it('keeps DotMark items and notes intact when a managed Chrome bookmark is deleted externally', async () => {
    const mock = createMockBookmarks();
    const { item } = await savePageWithNote(
      { ...baseMeta, url: 'https://example.org/keep', title: 'Valuable Article' },
      { handwrittenMd: 'My private note', displayMode: 'text' },
    );
    await runBookmarkSync(mock.api);

    const maps = await listBookmarkMaps('browser-default');
    expect(maps).toHaveLength(1);
    mock.removeExternal(maps[0]!.chromeBookmarkId);

    const preview = await previewBookmarkSync(mock.api);
    expect(preview.externalChanges).toBe(1);
    expect(preview.added).toHaveLength(1);

    await runBookmarkSync(mock.api);
    expect(await db.items.get(item.id)).toBeDefined();
    expect((await getItemNote(item.id))?.handwrittenMd).toBe('My private note');
    const refreshedMaps = await listBookmarkMaps('browser-default');
    expect(refreshedMaps).toHaveLength(1);
    expect(refreshedMaps[0]!.chromeBookmarkId).not.toBe(maps[0]!.chromeBookmarkId);
  });

  it('updates titles, moves folders, removes trashed bookmarks and prunes empty subfolders', async () => {
    const mock = createMockBookmarks();
    const alpha = await createProject('Alpha');
    const beta = await createProject('Beta');
    const page1 = await savePage({ ...baseMeta, url: 'https://example.org/1', title: 'Old Title' }, alpha.id);
    const page2 = await savePage({ ...baseMeta, url: 'https://example.org/2', title: 'To Trash' }, alpha.id);
    await runBookmarkSync(mock.api);

    await updateSavedPage(page1.id, { title: 'New Title', projectId: beta.id });
    await trashSavedPage(page2.id);

    const preview = await previewBookmarkSync(mock.api);
    expect(preview.updated).toHaveLength(1);
    expect(preview.removed).toHaveLength(1);

    const summary = await runBookmarkSync(mock.api);
    expect(summary).toMatchObject({ added: 0, updated: 1, removed: 1, unchanged: 0 });
    const managed = mock.other.children![0]!;
    expect(managed.children?.map(node => node.title)).toEqual(['Beta']);
    expect(managed.children?.[0]?.children?.map(node => node.title)).toEqual(['New Title']);
  });

  it('adopts existing matching URLs without duplication and respects custom target folders', async () => {
    const mock = createMockBookmarks();
    await saveBookmarkSyncConfig({ parentId: '1', folderName: 'Synced' });
    const folder = await mock.api.create({ parentId: '1', title: 'Synced' });
    await mock.api.create({ parentId: folder.id, title: 'Existing Link', url: 'https://example.org/same?utm_source=x' });
    await savePage({ ...baseMeta, url: 'https://example.org/same', title: 'Existing Link' });

    const summary = await runBookmarkSync(mock.api);
    expect(summary).toMatchObject({ added: 0, updated: 1, removed: 0, targetPath: 'Bookmarks Bar / Synced' });
    const syncedFolder = mock.bar.children?.find(node => node.title === 'Synced');
    expect(syncedFolder?.children).toHaveLength(1);
  });

  it('blocks concurrent re-entrant bookmark sync runs', async () => {
    const mock = createMockBookmarks();
    await savePage({ ...baseMeta, url: 'https://example.org/lock', title: 'Locked' });

    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const originalCreate = mock.api.create;
    mock.api.create = vi.fn(async (details: chrome.bookmarks.CreateDetails) => {
      await gate;
      return originalCreate(details);
    }) as unknown as typeof chrome.bookmarks.create;

    const first = runBookmarkSync(mock.api);
    await vi.waitFor(() => expect(mock.api.create).toHaveBeenCalledTimes(1));
    await expect(runBookmarkSync(mock.api)).rejects.toThrow('SYNC_IN_PROGRESS');
    release();
    await expect(first).resolves.toMatchObject({ added: 1 });
  });
});
