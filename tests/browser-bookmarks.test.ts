import { describe, expect, it } from 'vitest';
import {
  bookmarkDestination, bookmarkFolderOptions, boardBookmarkFolders, findCurrentBookmark, folderContainsCurrent, visibleFolders,
} from '../src/ui/browser-bookmarks';
import { canonicalKey } from '../src/core/lateron/url';

type Node = chrome.bookmarks.BookmarkTreeNode;

function link(id: string, index: number, url: string): Node {
  return { id, parentId: 'folder', index, title: id, url, syncing: false };
}

function folder(id: string, children: Node[]): Node {
  return { id, title: id, children, syncing: false };
}

describe('browser bookmark tree', () => {
  const roots = [folder('bar', [
    folder('research', [folder('nested', [link('current', 0, 'https://www.example.com/article#section')])]),
    folder('other', [link('other', 0, 'https://other.example/')]),
  ])];

  it('finds the current bookmark through nested folders and canonical URL variants', () => {
    const [bar] = visibleFolders(roots, [], 'custom', 'en');
    const currentKey = canonicalKey('https://example.com/article');
    expect(folderContainsCurrent(bar!, currentKey)).toBe(true);
    const other = bar!.children.find(child => !('url' in child) && child.id === 'other');
    expect(other && !('url' in other) && folderContainsCurrent(other, currentKey)).toBe(false);
  });

  it('does not expand branches for an unrelated or unavailable current page', () => {
    const [bar] = visibleFolders(roots, [], 'custom', 'en');
    expect(folderContainsCurrent(bar!, canonicalKey('https://unrelated.example/'))).toBe(false);
    expect(folderContainsCurrent(bar!, null)).toBe(false);
  });

  it('locates the native bookmark id for adding and removing the current page', () => {
    expect(findCurrentBookmark(roots, canonicalKey('https://example.com/article'))?.id).toBe('current');
    expect(findCurrentBookmark(roots, canonicalKey('https://unrelated.example/'))).toBeUndefined();
    expect(findCurrentBookmark(roots, undefined)).toBeUndefined();
  });

  it('only offers direct children of the bookmarks bar for the add-bookmark dialog', () => {
    const bar = folder('1', [
      folder('research', [folder('nested', [])]),
      folder('tools', []),
    ]);
    const other = folder('2', [folder('other-child', [])]);
    expect(bookmarkFolderOptions([{ id: '0', title: '', children: [bar, other], syncing: false }])).toEqual([
      { id: 'research', label: 'research' },
      { id: 'tools', label: 'tools' },
    ]);
  });

  it('lists bookmark-bar folders with recursive counts for the full-screen sidebar', () => {
    const bar = folder('1', [
      folder('research', [link('first', 0, 'https://first.example/'), folder('nested', [link('second', 0, 'https://second.example/')])]),
      folder('tools', []),
    ]);
    const other = folder('2', [folder('other-child', [link('third', 0, 'https://third.example/')])]);
    expect(boardBookmarkFolders([{ id: '0', title: '', children: [bar, other], syncing: false }])).toEqual([
      { id: 'research', label: 'research', count: 2 },
      { id: 'tools', label: 'tools', count: 0 },
    ]);
  });

  it('uses the native bookmark bar type and only counts web links shown in the board', () => {
    const bar: Node = {
      ...folder('42', [
        folder('research', [link('website', 0, 'https://example.com/'), link('settings', 1, 'chrome://settings/')]),
      ]),
      folderType: 'bookmarks-bar',
    };
    const other = folder('1', [folder('unrelated', [])]);

    expect(boardBookmarkFolders([other, bar])).toEqual([{ id: 'research', label: 'research', count: 1 }]);
  });

  it('calculates final native indexes when reordering within one folder', () => {
    const [bar] = visibleFolders([folder('bar', [
      link('first', 0, 'https://first.example/'),
      link('second', 1, 'https://second.example/'),
      link('third', 2, 'https://third.example/'),
    ])], [], 'custom', 'en');
    const [first, , third] = bar!.children;
    expect(first && 'url' in first && third && 'url' in third && bookmarkDestination(first, third, true))
      .toEqual({ parentId: 'bar', index: 3 });
    expect(first && 'url' in first && third && 'url' in third && bookmarkDestination(first, third, false))
      .toEqual({ parentId: 'bar', index: 2 });
    expect(first && 'url' in first && third && 'url' in third && bookmarkDestination(third, first, true))
      .toEqual({ parentId: 'bar', index: 1 });
  });

  it('uses the target native index when moving into another folder', () => {
    const [bar] = visibleFolders([folder('bar', [
      link('source', 0, 'https://source.example/'),
      folder('destination', [link('target', 1, 'https://target.example/')]),
    ])], [], 'custom', 'en');
    const source = bar!.children[0];
    const destination = bar!.children[1];
    const target = destination && !('url' in destination) ? destination.children[0] : undefined;
    expect(source && 'url' in source && target && 'url' in target && bookmarkDestination(source, target, true))
      .toEqual({ parentId: 'destination', index: 2 });
  });
});
