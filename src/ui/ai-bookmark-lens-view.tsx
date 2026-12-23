import { useMemo } from 'react';
import {
  isBookmarkBarRoot, isOtherBookmarksRoot,
  type AiBookmarkLensFolderInput, type AiBookmarkLensItemInput, type AiBookmarkLensPlan,
  type AiBookmarkLensVirtualFolder,
} from '../core/ai';
import { webUrl } from '../core/db/library';
import type { Item, Language } from '../core/db/types';
import { canonicalKey } from '../core/lateron/url';
import { BoardAiPerspectiveBar, type BoardAiLensError } from './board-ai-lens';
import { boardAiLensMessages } from './board-ai-lens-messages';
import {
  browserFavicon, type BookmarkSort, type BrowserBookmarkItem,
} from './browser-bookmarks';
import type { PopupMessages } from './messages';
import { AddToBoardIcon, AiFolderIcon, Cover, PopupIcon, savedDate, sourceLabel } from './popup-parts';

type Node = chrome.bookmarks.BookmarkTreeNode;

interface AiBookmarkEntry {
  id: string;
  title: string;
  url: string;
  domain: string;
  added?: number;
  parentId: string;
  parentTitle: string;
  projectedByAi?: boolean;
}

function collectExistingFolderEntries(
  roots: readonly Node[],
  folderId: string,
): { folderNode?: Node; items: AiBookmarkEntry[] } {
  const findNode = (nodes: readonly Node[]): Node | undefined => {
    for (const node of nodes) {
      if (node.id === folderId) return node;
      if (node.children?.length) {
        const match = findNode(node.children);
        if (match) return match;
      }
    }
    return undefined;
  };
  const folderNode = findNode(roots);
  if (!folderNode || folderNode.url !== undefined) return { items: [] };

  const items: AiBookmarkEntry[] = [];
  const walk = (node: Node) => {
    for (const child of node.children ?? []) {
      if (child.url !== undefined) {
        const parsed = webUrl(child.url);
        if (!parsed) continue;
        items.push({
          id: child.id,
          title: (child.title || parsed.href).trim(),
          url: parsed.href,
          domain: parsed.hostname.replace(/^www\./, ''),
          added: child.dateAdded,
          parentId: node.id,
          parentTitle: node.title,
        });
      } else {
        walk(child);
      }
    }
  };
  walk(folderNode);
  return { folderNode, items };
}

function countRealBookmarks(node: Node): number {
  let total = 0;
  for (const child of node.children ?? []) {
    if (child.url !== undefined) {
      if (webUrl(child.url)) total += 1;
    } else {
      total += countRealBookmarks(child);
    }
  }
  return total;
}

export function BoardAiBookmarkSidebar({
  roots,
  existingFolders,
  plan,
  selectedFolderId,
  selectedAiFolderId,
  active,
  locale,
  onSelectOverview,
  onSelectFolder,
  onSelectAiFolder,
}: {
  roots?: readonly Node[];
  existingFolders: readonly AiBookmarkLensFolderInput[];
  plan: AiBookmarkLensPlan | null;
  selectedFolderId?: string;
  selectedAiFolderId?: string;
  active: boolean;
  locale: Language;
  onSelectOverview: () => void;
  onSelectFolder: (folderId: string) => void;
  onSelectAiFolder: (folderId: string) => void;
}) {
  const t = boardAiLensMessages[locale];

  const projectedCounts = useMemo(() => {
    const counts = new Map<string, number>();
    if (!plan) return counts;
    for (const folderId of Object.values(plan.existingAssignments)) {
      counts.set(folderId, (counts.get(folderId) ?? 0) + 1);
    }
    return counts;
  }, [plan]);

  const realCountByFolderId = useMemo(() => {
    const counts = new Map<string, number>();
    const walk = (nodes: readonly Node[]) => {
      for (const node of nodes) {
        if (node.url === undefined) {
          counts.set(node.id, countRealBookmarks(node));
          if (node.children?.length) walk(node.children);
        }
      }
    };
    if (roots?.length) walk(roots);
    return counts;
  }, [roots]);

  const virtualFolders = plan?.virtualFolders ?? [];
  const totalCount = useMemo(() => {
    if (!roots?.length) return 0;
    const targetRoots = roots.filter(node => node.url === undefined && (isBookmarkBarRoot(node) || isOtherBookmarksRoot(node)));
    const list = targetRoots.length ? targetRoots : roots.filter(node => node.url === undefined);
    return list.reduce((sum, root) => sum + countRealBookmarks(root), 0);
  }, [roots]);

  return (
    <div className="board-ai-bookmark-sidebar" data-testid="board-ai-bookmark-sidebar">
      <button
        type="button"
        className="board-nav-item"
        aria-current={active && !selectedFolderId && !selectedAiFolderId ? 'page' : undefined}
        onClick={onSelectOverview}
      >
        <PopupIcon name="folder_open" />
        <span>{t.bookmarkAiAllFolders}</span>
        <span className="board-nav-count">{totalCount}</span>
      </button>

      <div className="board-project-tree">
        {existingFolders.map(folder => {
          const base = realCountByFolderId.get(folder.id) ?? 0;
          const added = projectedCounts.get(folder.id) ?? 0;
          return (
            <button
              key={folder.id}
              type="button"
              className="board-nav-item"
              data-bookmark-folder-id={folder.id}
              aria-current={active && !selectedAiFolderId && selectedFolderId === folder.id ? 'page' : undefined}
              title={folder.path}
              onClick={() => onSelectFolder(folder.id)}
            >
              <PopupIcon name="folder" />
              <span>{folder.path}</span>
              <span className="board-nav-count">
                {base + added}
              </span>
            </button>
          );
        })}

        {virtualFolders.map(folder => (
          <button
            key={folder.id}
            type="button"
            className="board-nav-item"
            data-ai-folder="true"
            data-ai-bookmark-folder-id={folder.id}
            aria-current={active && selectedAiFolderId === folder.id ? 'page' : undefined}
            title={folder.name}
            onClick={() => onSelectAiFolder(folder.id)}
          >
            <AiFolderIcon />
            <span>{folder.name}</span>
            <span className="board-nav-count">{folder.itemIds.length}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

export function BoardAiBookmarkView({
  roots,
  looseBookmarks,
  existingFolders,
  plan,
  loading,
  fromCache,
  error,
  selectedFolderId,
  selectedAiFolderId,
  words,
  bookmarkSort,
  saved,
  locale,
  shared,
  onSelectFolder,
  onSelectAiFolder,
  onReclassify,
  onOpenSettings,
  onOpenUrl,
  onAddBookmarkToBoard,
}: {
  roots?: readonly Node[];
  looseBookmarks: readonly AiBookmarkLensItemInput[];
  existingFolders: readonly AiBookmarkLensFolderInput[];
  plan: AiBookmarkLensPlan | null;
  loading: boolean;
  fromCache: boolean;
  error?: BoardAiLensError;
  selectedFolderId?: string;
  selectedAiFolderId?: string;
  words: string[];
  bookmarkSort: BookmarkSort;
  saved: Map<string, Item>;
  locale: Language;
  shared: PopupMessages;
  onSelectFolder: (folderId: string) => void;
  onSelectAiFolder: (folderId: string) => void;
  onReclassify: () => void;
  onOpenSettings: () => void;
  onOpenUrl: (url: string) => void;
  onAddBookmarkToBoard: (bookmark: BrowserBookmarkItem) => void;
}) {
  const t = boardAiLensMessages[locale];
  const looseById = useMemo(() => new Map(looseBookmarks.map(item => [item.id, item])), [looseBookmarks]);
  const virtualFolders: readonly AiBookmarkLensVirtualFolder[] = plan?.virtualFolders ?? [];
  const selectedAiFolder = selectedAiFolderId ? virtualFolders.find(f => f.id === selectedAiFolderId) : undefined;

  const projectedByFolder = useMemo(() => {
    const map = new Map<string, AiBookmarkEntry[]>();
    if (!plan) return map;
    for (const [bookmarkId, folderId] of Object.entries(plan.existingAssignments)) {
      const bm = looseById.get(bookmarkId);
      if (!bm) continue;
      const parsed = webUrl(bm.url);
      if (!parsed) continue;
      const list = map.get(folderId) ?? [];
      list.push({
        id: bm.id,
        title: bm.title,
        url: bm.url,
        domain: parsed.hostname.replace(/^www\./, ''),
        added: bm.added,
        parentId: bm.parentId,
        parentTitle: '',
        projectedByAi: true,
      });
      map.set(folderId, list);
    }
    return map;
  }, [looseById, plan]);

  const realCountByFolderId = useMemo(() => {
    const counts = new Map<string, number>();
    const walk = (nodes: readonly Node[]) => {
      for (const node of nodes) {
        if (node.url === undefined) {
          counts.set(node.id, countRealBookmarks(node));
          if (node.children?.length) walk(node.children);
        }
      }
    };
    if (roots?.length) walk(roots);
    return counts;
  }, [roots]);

  const visibleEntries = useMemo<AiBookmarkEntry[]>(() => {
    let raw: AiBookmarkEntry[] = [];
    if (selectedAiFolder) {
      raw = selectedAiFolder.itemIds.flatMap(id => {
        const bm = looseById.get(id);
        const parsed = bm ? webUrl(bm.url) : undefined;
        if (!bm || !parsed) return [];
        return [{
          id: bm.id,
          title: bm.title,
          url: bm.url,
          domain: parsed.hostname.replace(/^www\./, ''),
          added: bm.added,
          parentId: bm.parentId,
          parentTitle: selectedAiFolder.name,
          projectedByAi: true,
        }];
      });
    } else if (selectedFolderId && roots?.length) {
      const existing = collectExistingFolderEntries(roots, selectedFolderId).items;
      const projected = projectedByFolder.get(selectedFolderId) ?? [];
      const seen = new Set(existing.map(item => item.id));
      raw = [...existing, ...projected.filter(item => !seen.has(item.id))];
    } else if (words.length > 0 && roots?.length) {
      const seen = new Set<string>();
      for (const folder of existingFolders) {
        for (const item of collectExistingFolderEntries(roots, folder.id).items) {
          if (!seen.has(item.id)) { seen.add(item.id); raw.push(item); }
        }
      }
      for (const bm of looseBookmarks) {
        if (seen.has(bm.id)) continue;
        const parsed = webUrl(bm.url);
        if (!parsed) continue;
        seen.add(bm.id);
        raw.push({
          id: bm.id,
          title: bm.title,
          url: bm.url,
          domain: parsed.hostname.replace(/^www\./, ''),
          added: bm.added,
          parentId: bm.parentId,
          parentTitle: '',
          projectedByAi: true,
        });
      }
    }

    const filtered = words.length > 0
      ? raw.filter(item => {
        const hay = `${item.title} ${item.url} ${item.domain}`.toLocaleLowerCase(locale);
        return words.every(word => hay.includes(word));
      })
      : raw;

    if (bookmarkSort === 'date') {
      return [...filtered].sort((a, b) => (b.added ?? 0) - (a.added ?? 0));
    }
    return filtered;
  }, [bookmarkSort, existingFolders, locale, looseBookmarks, looseById, projectedByFolder, roots, selectedAiFolder, selectedFolderId, words]);

  const showOverview = !selectedAiFolder && !selectedFolderId && words.length === 0;

  return (
    <div className="bookmark-view-shell" data-testid="board-ai-bookmark-view">
      <BoardAiPerspectiveBar
        locale={locale}
        unsortedCount={looseBookmarks.length}
        assignedCount={looseBookmarks.length}
        virtualFolderCount={virtualFolders.length}
        loading={loading}
        fromCache={fromCache}
        error={error}
        hideAdoptActions
        noticeOverride={t.bookmarkAiNotice(looseBookmarks.length)}
        loadingOverride={t.bookmarkAiLoading}
        onReclassify={onReclassify}
        onOpenSettings={onOpenSettings}
      />

      {!roots ? (
        <div className="popup-empty liquid-glass-card">
          <PopupIcon name="folder_open" />
          <strong>{t.bookmarkAiPermission}</strong>
        </div>
      ) : showOverview ? (
        <div className="pin-list" aria-label={shared.bookmarks}>
          {existingFolders.length === 0 && virtualFolders.length === 0 ? (
            <div className="popup-empty liquid-glass-card">
              <PopupIcon name="inbox" />
              <strong>{t.bookmarkAiEmpty}</strong>
            </div>
          ) : (
            <ul className="board-bookmark-overview">
              {existingFolders.map(folder => {
                const base = realCountByFolderId.get(folder.id) ?? 0;
                const added = projectedByFolder.get(folder.id)?.length ?? 0;
                return (
                  <li key={folder.id}>
                    <button
                      type="button"
                      className="board-bookmark-folder liquid-glass-card"
                      data-bookmark-folder-id={folder.id}
                      onClick={() => onSelectFolder(folder.id)}
                    >
                      <PopupIcon name="folder" />
                      <span className="bookmark-folder-name">{folder.path}</span>
                      {added > 0 && <span className="ai-bookmark-added-badge">+{added} AI</span>}
                      <span className="bookmark-folder-count">{base + added}</span>
                    </button>
                  </li>
                );
              })}
              {virtualFolders.map(folder => (
                <li key={folder.id}>
                  <button
                    type="button"
                    className="board-bookmark-folder liquid-glass-card"
                    data-ai-folder="true"
                    data-ai-bookmark-folder-id={folder.id}
                    onClick={() => onSelectAiFolder(folder.id)}
                  >
                    <AiFolderIcon />
                    <span className="bookmark-folder-name">{folder.name}</span>
                    <span className="ai-bookmark-added-badge">{t.aiVirtualFolderBadge}</span>
                    <span className="bookmark-folder-count">{folder.itemIds.length}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : (
        <div className="pin-list" aria-label={shared.bookmarks}>
          {visibleEntries.length === 0 ? (
            <div className="popup-empty liquid-glass-card">
              <PopupIcon name="inbox" />
              <strong>{t.bookmarkAiEmpty}</strong>
            </div>
          ) : (
            <ul className="bookmark-tree" data-board-bookmark-tree="true">
              <li className="bookmark-tree-folder">
                <ul className="bookmark-tree-children">
                  {visibleEntries.map(entry => {
                    const key = canonicalKey(entry.url);
                    const boardItem = saved.get(key ?? '');
                    const savedToBoard = Boolean(boardItem);
                    const date = entry.added ? savedDate(locale, entry.added) : undefined;
                    const boardLabel = savedToBoard ? shared.bookmarkInBoard : shared.addBookmarkToBoard;
                    const bookmarkPayload: BrowserBookmarkItem = {
                      id: entry.id,
                      parentId: entry.parentId,
                      parentTitle: entry.parentTitle,
                      index: 0,
                      title: entry.title,
                      url: entry.url,
                      domain: entry.domain,
                      added: entry.added,
                      writable: false,
                    };
                    return (
                      <li key={entry.id} className="bookmark-tree-item" data-ai-projected={entry.projectedByAi || undefined}>
                        <article className="bookmark-tree-card liquid-glass-card" data-has-actions="true" data-has-board-action="true">
                          <button
                            className="bookmark-card-open"
                            type="button"
                            aria-label={entry.title}
                            title={entry.title}
                            onClick={() => onOpenUrl(entry.url)}
                          />
                          <Cover
                            key={`${boardItem?.faviconUrl}|${entry.url}`}
                            url={entry.url}
                            coverEdited
                            faviconUrl={boardItem?.faviconUrl || browserFavicon(entry.url)}
                            variant="card"
                          />
                          <span className="bookmark-card-content">
                            <strong>{entry.title}</strong>
                            <span className="bookmark-card-meta">
                              <span title={entry.domain}>{sourceLabel(entry.url)}</span>
                              <span className="pin-date-actions bookmark-date-actions">
                                {entry.projectedByAi && (
                                  <span className="ai-bookmark-added-badge">{t.bookmarkAiBadge}</span>
                                )}
                                {date && <time dateTime={date.iso} title={date.full}>{date.short}</time>}
                                <span className="pin-actions bookmark-actions">
                                  <button
                                    type="button"
                                    className="pin-action pin-action-board"
                                    data-saved={savedToBoard || undefined}
                                    disabled={savedToBoard}
                                    aria-label={boardLabel}
                                    title={boardLabel}
                                    onClick={() => onAddBookmarkToBoard(bookmarkPayload)}
                                  >
                                    {savedToBoard ? <PopupIcon name="check" /> : <AddToBoardIcon />}
                                  </button>
                                </span>
                              </span>
                            </span>
                          </span>
                        </article>
                      </li>
                    );
                  })}
                </ul>
              </li>
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
