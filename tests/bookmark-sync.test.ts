import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { db } from '../src/core/db/database';
import { createProject, listBookmarkMaps, savePage } from '../src/core/db/library';
import {
  getLastBookmarkSync, getLocalBookmarksStore, isBookmarkSyncLocked, mergeIntoLocalBookmarksStore,
  previewBookmarkSync, runBookmarkSync, saveBookmarkSyncConfig, saveLocalBookmarksStore,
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

describe('independent local bookmark store sync', () => {
  it('compares local bookmark store against Chrome target directory, ignoring Project Boards', async () => {
    const mock = createMockBookmarks();
    // Seed Project Boards data that MUST NOT participate in browser bookmark sync.
    const project = await createProject('Board Only Project');
    await savePage({ ...baseMeta, url: 'https://board.example.org/item', title: 'Board Card' }, project.id);

    // Seed DotMark's independent local bookmark store.
    await mergeIntoLocalBookmarksStore([
      { title: 'Local Paper', url: 'https://example.org/local', folderPath: ['Research', 'Papers'] },
      { title: 'Local Root', url: 'https://example.org/root', folderPath: [] },
    ]);

    // Seed a Chrome-only bookmark inside Other Bookmarks / DotMark.
    const dotmarkFolder = await mock.api.create({ parentId: '2', title: 'DotMark' });
    await mock.api.create({ parentId: dotmarkFolder.id, title: 'Chrome Only', url: 'https://example.org/chrome' });

    const preview = await previewBookmarkSync(mock.api);
    expect(preview.targetPath).toBe('Other Bookmarks / DotMark');
    expect(preview.willCreateRoot).toBe(false);
    expect(preview.pullFromChrome.map(entry => entry.title)).toEqual(['Chrome Only']);
    expect(preview.pushToChrome.map(entry => entry.title)).toEqual(['Local Paper', 'Local Root']);
    expect(preview.pushToChrome.some(entry => entry.url.includes('board.example.org'))).toBe(false);
    expect(preview.updated).toHaveLength(0);

    const first = await runBookmarkSync(mock.api);
    expect(first).toMatchObject({
      pulled: 1, pushed: 2, updated: 0, unchanged: 0, targetPath: 'Other Bookmarks / DotMark',
    });

    // Local store now contains all 3 bookmarks; Project Boards remain untouched (still 1 item).
    const store = await getLocalBookmarksStore();
    expect(store.bookmarks.map(b => b.title).sort()).toEqual(['Chrome Only', 'Local Paper', 'Local Root']);
    expect(await db.items.count()).toBe(1);

    // Second sync is 100% idempotent.
    const secondPreview = await previewBookmarkSync(mock.api);
    expect(secondPreview).toMatchObject({
      pullFromChrome: [], pushToChrome: [], updated: [], unchangedCount: 3, externalChanges: 0,
    });
    const second = await runBookmarkSync(mock.api);
    expect(second).toMatchObject({ pulled: 0, pushed: 0, updated: 0, unchanged: 3 });
    expect(await getLastBookmarkSync()).toMatchObject({ pulled: 0, pushed: 0, updated: 0, unchanged: 3 });
  });

  it('keeps local bookmarks intact and unlinks mapping when a Chrome bookmark is removed externally', async () => {
    const mock = createMockBookmarks();
    await mergeIntoLocalBookmarksStore([
      { title: 'Valuable Bookmark', url: 'https://example.org/keep', folderPath: ['Saved'] },
    ]);
    await runBookmarkSync(mock.api);

    const maps = await listBookmarkMaps('browser-default');
    expect(maps).toHaveLength(1);
    mock.removeExternal(maps[0]!.chromeBookmarkId);

    const preview = await previewBookmarkSync(mock.api);
    expect(preview.externalChanges).toBe(1);
    expect(preview.pushToChrome).toHaveLength(1);
    expect(preview.pullFromChrome).toHaveLength(0);

    const synced = await runBookmarkSync(mock.api);
    expect(synced).toMatchObject({ pulled: 0, pushed: 1, updated: 0, externalChanges: 1 });
    const store = await getLocalBookmarksStore();
    expect(store.bookmarks).toHaveLength(1);
    expect(store.bookmarks[0]!.title).toBe('Valuable Bookmark');
    const refreshedMaps = await listBookmarkMaps('browser-default');
    expect(refreshedMaps).toHaveLength(1);
    expect(refreshedMaps[0]!.chromeBookmarkId).not.toBe(maps[0]!.chromeBookmarkId);
  });

  it('reconciles both local updates and external Chrome edits cleanly and stays idempotent', async () => {
    const mock = createMockBookmarks();
    await mergeIntoLocalBookmarksStore([
      { title: 'Entry One', url: 'https://example.org/1', folderPath: ['Alpha'] },
      { title: 'Entry Two', url: 'https://example.org/2', folderPath: ['Alpha'] },
    ]);
    await runBookmarkSync(mock.api);

    // Edit Entry One in DotMark local store (title + folderPath).
    const store = await getLocalBookmarksStore();
    const firstEntry = store.bookmarks.find(b => b.url === 'https://example.org/1')!;
    const secondEntry = store.bookmarks.find(b => b.url === 'https://example.org/2')!;
    firstEntry.title = 'Entry One Local Rename';
    firstEntry.folderPath = ['Beta'];
    await saveLocalBookmarksStore(store);

    // Edit Entry Two externally in Chrome.
    await mock.api.update(secondEntry.chromeBookmarkId!, { title: 'Entry Two Chrome Rename' });

    const preview = await previewBookmarkSync(mock.api);
    expect(preview.updated).toHaveLength(2);
    expect(preview.externalChanges).toBe(1);

    const summary = await runBookmarkSync(mock.api);
    expect(summary).toMatchObject({ pulled: 0, pushed: 0, updated: 2, unchanged: 0, externalChanges: 1 });

    // Local store got Chrome's edit on Entry Two; Chrome got Local's edit on Entry One.
    const refreshedStore = await getLocalBookmarksStore();
    expect(refreshedStore.bookmarks.find(b => b.url === 'https://example.org/2')?.title).toBe('Entry Two Chrome Rename');
    const chromeOne = mock.byId.get(firstEntry.chromeBookmarkId!);
    expect(chromeOne?.title).toBe('Entry One Local Rename');
    expect(mock.byId.get(chromeOne!.parentId!)?.title).toBe('Beta');

    // Follow-up sync is completely idempotent.
    expect(await runBookmarkSync(mock.api)).toMatchObject({ pulled: 0, pushed: 0, updated: 0, unchanged: 2 });
  });

  it('supports syncing directly with a root directory like Bookmarks Bar or a custom subfolder', async () => {
    const mock = createMockBookmarks();
    await mock.api.create({ parentId: '1', title: 'Pinned Bar Link', url: 'https://example.org/bar' });
    await saveBookmarkSyncConfig({ parentId: '1', folderName: '' });

    const preview = await previewBookmarkSync(mock.api);
    expect(preview.targetPath).toBe('Bookmarks Bar');
    expect(preview.willCreateRoot).toBe(false);
    expect(preview.pullFromChrome.map(entry => entry.title)).toEqual(['Pinned Bar Link']);

    const summary = await runBookmarkSync(mock.api);
    expect(summary).toMatchObject({ pulled: 1, pushed: 0, updated: 0, targetPath: 'Bookmarks Bar' });
    expect((await getLocalBookmarksStore()).bookmarks).toHaveLength(1);
    expect(await runBookmarkSync(mock.api)).toMatchObject({ pulled: 0, pushed: 0, updated: 0, unchanged: 1 });
  });

  it('blocks concurrent re-entrant bookmark sync runs with sync lock', async () => {
    const mock = createMockBookmarks();
    await mergeIntoLocalBookmarksStore([{ title: 'Locked', url: 'https://example.org/lock', folderPath: [] }]);

    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const originalCreate = mock.api.create;
    mock.api.create = vi.fn(async (details: chrome.bookmarks.CreateDetails) => {
      await gate;
      return originalCreate(details);
    }) as unknown as typeof chrome.bookmarks.create;

    expect(isBookmarkSyncLocked()).toBe(false);
    const first = runBookmarkSync(mock.api);
    await vi.waitFor(() => expect(mock.api.create).toHaveBeenCalledTimes(1));
    expect(isBookmarkSyncLocked()).toBe(true);
    await expect(runBookmarkSync(mock.api)).rejects.toThrow('SYNC_IN_PROGRESS');
    release();
    await expect(first).resolves.toMatchObject({ pushed: 1 });
    expect(isBookmarkSyncLocked()).toBe(false);
  });
});
