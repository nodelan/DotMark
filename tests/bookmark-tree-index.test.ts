import { describe, expect, it } from 'vitest';
import {
  buildBookmarkTreeIndex,
  getBookmarkTreeIndex,
  type BookmarkTreeNode,
} from '../src/core/bookmark-tree-index';
import { canonicalKey } from '../src/core/lateron/url';

function folder(
  id: string,
  title: string,
  children: BookmarkTreeNode[] = [],
  extra: Partial<BookmarkTreeNode> = {},
): BookmarkTreeNode {
  return { id, title, children, syncing: false, ...extra };
}

function link(
  id: string,
  url: string,
  title = id,
  extra: Partial<BookmarkTreeNode> = {},
): BookmarkTreeNode {
  return { id, title, url, syncing: false, ...extra };
}

describe('bookmark tree index', () => {
  it('indexes nodes, parents, folder paths, editable folders, bookmark bar, and multi-folder URL paths in a single pass', () => {
    const sharedUrl = 'https://example.com/article';
    const sharedKey = canonicalKey(sharedUrl)!;
    const directUrl = 'https://direct.example/page';
    const directKey = canonicalKey(directUrl)!;

    const bar = folder('1', 'Bookmarks Bar', [
      link('direct-link', directUrl),
      folder('ai', 'AI Tools', [
        link('dup-1', 'https://www.example.com/article?utm_source=feed'),
        link('dup-2', 'https://example.com/article#heading'),
      ]),
      folder('reading', 'Reading', [
        folder('deep', 'Deep Dive', [
          link('deep-copy', 'https://example.com/article?ref=share'),
        ]),
      ]),
      folder('managed', 'Managed', [
        folder('managed-child', 'Managed Child', [
          link('managed-copy', 'https://example.com/article'),
        ]),
      ], { unmodifiable: 'managed' }),
    ]);
    const other = folder('2', 'Other Bookmarks', [
      folder('archive', 'Archive', [
        link('archive-copy', 'https://example.com/article'),
      ]),
    ]);
    const roots: BookmarkTreeNode[] = [folder('0', '', [bar, other])];

    const index = buildBookmarkTreeIndex(roots);

    expect(index.byId.get('1')).toBe(bar);
    expect(index.byId.get('deep-copy')?.id).toBe('deep-copy');
    expect(index.byId.get('missing')).toBeUndefined();

    expect(index.parentById.get('0')).toBeUndefined();
    expect(index.parentById.get('1')).toBe('0');
    expect(index.parentById.get('ai')).toBe('1');
    expect(index.parentById.get('deep-copy')).toBe('deep');
    expect(index.parentById.get('managed-child')).toBe('managed');

    // Preserves ALL distinct folder paths for the same canonical URL in traversal order without duplicating same-folder copies.
    expect(index.pathsByKey.get(sharedKey)).toEqual([
      'Bookmarks Bar / AI Tools',
      'Bookmarks Bar / Reading / Deep Dive',
      'Bookmarks Bar / Managed / Managed Child',
      'Other Bookmarks / Archive',
    ]);
    expect(index.pathsByKey.get(directKey)).toEqual(['Bookmarks Bar']);

    // First pre-order node is retained for O(1) findCurrentBookmark.
    expect(index.firstNodeByKey.get(sharedKey)?.id).toBe('dup-1');
    expect(index.firstNodeByKey.get(directKey)?.id).toBe('direct-link');

    // Named folder paths omit unnamed virtual root and bookmarks.
    expect(index.folderPathById.get('0')).toBeUndefined();
    expect(index.folderPathById.get('1')).toBe('Bookmarks Bar');
    expect(index.folderPathById.get('deep')).toBe('Bookmarks Bar / Reading / Deep Dive');
    expect(index.folderPathById.get('managed-child')).toBe('Bookmarks Bar / Managed / Managed Child');
    expect(index.folderPathById.get('direct-link')).toBeUndefined();

    // Writable folders exclude managed subtrees and fall back to id for untitled nodes.
    expect(index.editableFolders).toEqual([
      { id: '0', label: '0' },
      { id: '1', label: '0 / Bookmarks Bar' },
      { id: 'ai', label: '0 / Bookmarks Bar / AI Tools' },
      { id: 'reading', label: '0 / Bookmarks Bar / Reading' },
      { id: 'deep', label: '0 / Bookmarks Bar / Reading / Deep Dive' },
      { id: '2', label: '0 / Other Bookmarks' },
      { id: 'archive', label: '0 / Other Bookmarks / Archive' },
    ]);

    expect(index.bookmarkBar).toBe(bar);
  });

  it('prefers explicit folderType bookmarks-bar over node id 1', () => {
    const other = folder('1', 'Other');
    const bar = folder('42', 'Bar', [], { folderType: 'bookmarks-bar' });
    const index = buildBookmarkTreeIndex([other, bar]);

    expect(index.bookmarkBar).toBe(bar);
  });

  it('ignores non-web URLs and untitled-only bookmark paths', () => {
    const roots: BookmarkTreeNode[] = [
      folder('0', '   ', [
        link('chrome-url', 'chrome://settings'),
        link('unnamed-parent-link', 'https://orphan.example/'),
      ]),
    ];

    const index = buildBookmarkTreeIndex(roots);
    const orphanKey = canonicalKey('https://orphan.example/')!;

    expect(index.firstNodeByKey.get(orphanKey)?.id).toBe('unnamed-parent-link');
    expect(index.pathsByKey.get(orphanKey)).toBeUndefined();
    expect(index.byId.get('chrome-url')?.id).toBe('chrome-url');
    expect(index.firstNodeByKey.size).toBe(1);
  });

  it('caches BookmarkTreeIndex by roots array reference via WeakMap', () => {
    const rootsA: BookmarkTreeNode[] = [folder('1', 'Bar', [link('a', 'https://a.example/')])];
    const rootsB: BookmarkTreeNode[] = [...rootsA];

    const first = getBookmarkTreeIndex(rootsA);
    const second = getBookmarkTreeIndex(rootsA);
    const third = getBookmarkTreeIndex(rootsB);

    expect(second).toBe(first);
    expect(third).not.toBe(first);
    expect(third.byId.get('a')).toBe(first.byId.get('a'));
  });
});
