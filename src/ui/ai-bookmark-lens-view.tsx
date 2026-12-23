import { useMemo, useState } from 'react';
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

interface AiFolderTreeNode {
  id: string;
  title: string;
  children: AiFolderTreeNode[];
  realCount: number;
  projectedDirectCount: number;
  projectedSubtreeCount: number;
}

function getEffectiveTargetRoots(roots: readonly Node[] | undefined): Node[] {
  if (!roots?.length) return [];
  const primary = roots.filter(node => node.url === undefined && (isBookmarkBarRoot(node) || isOtherBookmarksRoot(node)));
  return primary.length > 0 ? primary : roots.filter(node => node.url === undefined);
}

function buildAiFolderTree(
  roots: readonly Node[] | undefined,
  projectedDirectCounts: ReadonlyMap<string, number>,
): { topFolders: AiFolderTreeNode[]; totalRealCount: number; byId: Map<string, AiFolderTreeNode> } {
  const byId = new Map<string, AiFolderTreeNode>();

  const countNodeReal = (node: Node): number => {
    let sum = 0;
    for (const child of node.children ?? []) {
      if (child.url !== undefined) {
        if (webUrl(child.url)) sum += 1;
      } else {
        sum += countNodeReal(child);
      }
    }
    return sum;
  };

  const buildFolder = (node: Node): AiFolderTreeNode => {
    const subFolders: AiFolderTreeNode[] = [];
    let directReal = 0;
    for (const child of node.children ?? []) {
      if (child.url === undefined) {
        subFolders.push(buildFolder(child));
      } else if (webUrl(child.url)) {
        directReal += 1;
      }
    }
    const realCount = directReal + subFolders.reduce((sum, child) => sum + child.realCount, 0);
    const projectedDirectCount = projectedDirectCounts.get(node.id) ?? 0;
    const projectedSubtreeCount = projectedDirectCount
      + subFolders.reduce((sum, child) => sum + child.projectedSubtreeCount, 0);
    const built: AiFolderTreeNode = {
      id: node.id,
      title: node.title.trim() || node.id,
      children: subFolders,
      realCount,
      projectedDirectCount,
      projectedSubtreeCount,
    };
    byId.set(built.id, built);
    return built;
  };

  const targetRoots = getEffectiveTargetRoots(roots);
  const topFolders: AiFolderTreeNode[] = [];
  let totalRealCount = 0;

  for (const root of targetRoots) {
    totalRealCount += countNodeReal(root);
    for (const child of root.children ?? []) {
      if (child.url === undefined) {
        topFolders.push(buildFolder(child));
      }
    }
  }

  return { topFolders, totalRealCount, byId };
}

function findTrailInTree(nodes: readonly AiFolderTreeNode[], targetId: string | undefined): string[] {
  if (!targetId) return [];
  const walk = (list: readonly AiFolderTreeNode[], trail: string[]): string[] | undefined => {
    for (const node of list) {
      const next = [...trail, node.id];
      if (node.id === targetId) return next;
      const found = walk(node.children, next);
      if (found) return found;
    }
    return undefined;
  };
  return walk(nodes, []) ?? [];
}

function findFolderNode(roots: readonly Node[] | undefined, folderId: string): Node | undefined {
  if (!roots?.length) return undefined;
  const walk = (nodes: readonly Node[]): Node | undefined => {
    for (const node of nodes) {
      if (node.id === folderId && node.url === undefined) return node;
      if (node.children?.length) {
        const match = walk(node.children);
        if (match) return match;
      }
    }
    return undefined;
  };
  return walk(roots);
}

function collectDirectBookmarks(folderNode: Node): AiBookmarkEntry[] {
  const out: AiBookmarkEntry[] = [];
  for (const child of folderNode.children ?? []) {
    if (child.url === undefined) continue;
    const parsed = webUrl(child.url);
    if (!parsed) continue;
    out.push({
      id: child.id,
      title: (child.title || parsed.href).trim(),
      url: parsed.href,
      domain: parsed.hostname.replace(/^www\./, ''),
      added: child.dateAdded,
      parentId: folderNode.id,
      parentTitle: folderNode.title,
    });
  }
  return out;
}

function collectAllRealBookmarks(roots: readonly Node[] | undefined): AiBookmarkEntry[] {
  const out: AiBookmarkEntry[] = [];
  const walk = (node: Node) => {
    for (const child of node.children ?? []) {
      if (child.url !== undefined) {
        const parsed = webUrl(child.url);
        if (!parsed) continue;
        out.push({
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
  for (const root of getEffectiveTargetRoots(roots)) walk(root);
  return out;
}

export function BoardAiBookmarkSidebar({
  roots,
  plan,
  consentGranted = true,
  selectedFolderId,
  selectedAiFolderId,
  active,
  locale,
  expandLabel,
  collapseLabel,
  onSelectOverview,
  onSelectFolder,
  onSelectAiFolder,
}: {
  roots?: readonly Node[];
  existingFolders?: readonly AiBookmarkLensFolderInput[];
  plan: AiBookmarkLensPlan | null;
  consentGranted?: boolean;
  selectedFolderId?: string;
  selectedAiFolderId?: string;
  active: boolean;
  locale: Language;
  expandLabel?: (name: string) => string;
  collapseLabel?: (name: string) => string;
  onSelectOverview: () => void;
  onSelectFolder: (folderId: string) => void;
  onSelectAiFolder: (folderId: string) => void;
}) {
  const t = boardAiLensMessages[locale];

  const projectedDirectCounts = useMemo(() => {
    const counts = new Map<string, number>();
    if (!consentGranted || !plan) return counts;
    for (const folderId of Object.values(plan.existingAssignments)) {
      counts.set(folderId, (counts.get(folderId) ?? 0) + 1);
    }
    return counts;
  }, [consentGranted, plan]);

  const { topFolders, totalRealCount } = useMemo(
    () => buildAiFolderTree(roots, projectedDirectCounts),
    [roots, projectedDirectCounts],
  );

  const selectedTrail = useMemo(
    () => findTrailInTree(topFolders, selectedFolderId),
    [topFolders, selectedFolderId],
  );
  const [expandedMap, setExpandedMap] = useState<Record<string, boolean>>({});
  const isExpanded = (folderId: string) => (
    folderId in expandedMap ? Boolean(expandedMap[folderId]) : selectedTrail.includes(folderId)
  );
  const toggleFolder = (folderId: string) => {
    setExpandedMap(prev => ({ ...prev, [folderId]: !isExpanded(folderId) }));
  };

  const virtualFolders = consentGranted ? (plan?.virtualFolders ?? []) : [];

  const renderBranch = (nodes: readonly AiFolderTreeNode[]) => (
    <ul className="board-bookmark-sidebar-tree">
      {nodes.map(folder => {
        const hasChildren = folder.children.length > 0;
        const expanded = hasChildren && isExpanded(folder.id);
        const toggleText = expanded
          ? collapseLabel?.(folder.title) ?? `Collapse ${folder.title}`
          : expandLabel?.(folder.title) ?? `Expand ${folder.title}`;
        return (
          <li key={folder.id} data-bookmark-folder-row={folder.id}>
            <div className="board-bookmark-tree-row">
              {hasChildren ? (
                <button
                  type="button"
                  className="board-bookmark-tree-toggle"
                  aria-expanded={expanded}
                  aria-label={toggleText}
                  title={toggleText}
                  data-bookmark-toggle-id={folder.id}
                  onClick={event => {
                    event.stopPropagation();
                    toggleFolder(folder.id);
                  }}
                >
                  <PopupIcon name="expand_more" />
                </button>
              ) : (
                <span className="board-bookmark-tree-spacer" aria-hidden="true" />
              )}
              <button
                type="button"
                className="board-nav-item"
                data-bookmark-folder-id={folder.id}
                aria-current={active && !selectedAiFolderId && selectedFolderId === folder.id ? 'page' : undefined}
                title={folder.title}
                onClick={() => onSelectFolder(folder.id)}
              >
                <PopupIcon name="folder" />
                <span>{folder.title}</span>
                <span className="board-nav-count">{folder.realCount + folder.projectedSubtreeCount}</span>
              </button>
            </div>
            {expanded && renderBranch(folder.children)}
          </li>
        );
      })}
    </ul>
  );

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
        <span className="board-nav-count">{totalRealCount}</span>
      </button>

      {consentGranted && topFolders.length > 0 && renderBranch(topFolders)}

      {virtualFolders.length > 0 && (
        <div className="board-project-tree">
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
      )}
    </div>
  );
}

export function BoardAiBookmarkView({
  roots,
  looseBookmarks,
  plan,
  consentGranted = true,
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
  onRequestOrganize,
  onOpenSettings,
  onOpenUrl,
  onAddBookmarkToBoard,
}: {
  roots?: readonly Node[];
  looseBookmarks: readonly AiBookmarkLensItemInput[];
  existingFolders?: readonly AiBookmarkLensFolderInput[];
  plan: AiBookmarkLensPlan | null;
  consentGranted?: boolean;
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
  onRequestOrganize?: () => void;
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
    if (!consentGranted || !plan) return map;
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
  }, [consentGranted, looseById, plan]);

  const projectedDirectCounts = useMemo(
    () => new Map([...projectedByFolder.entries()].map(([id, list]) => [id, list.length])),
    [projectedByFolder],
  );

  const { topFolders, byId: treeById } = useMemo(
    () => buildAiFolderTree(roots, projectedDirectCounts),
    [roots, projectedDirectCounts],
  );

  const selectedTreeNode = selectedFolderId ? treeById.get(selectedFolderId) : undefined;
  const childSubfolders = selectedTreeNode?.children ?? [];

  const visibleEntries = useMemo<AiBookmarkEntry[]>(() => {
    if (!consentGranted) return [];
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
      const folderNode = findFolderNode(roots, selectedFolderId);
      const existing = folderNode ? collectDirectBookmarks(folderNode) : [];
      const projected = projectedByFolder.get(selectedFolderId) ?? [];
      const seen = new Set(existing.map(item => item.id));
      raw = [...existing, ...projected.filter(item => !seen.has(item.id))];
    } else if (words.length > 0 && roots?.length) {
      raw = collectAllRealBookmarks(roots);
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
  }, [bookmarkSort, consentGranted, locale, looseById, projectedByFolder, roots, selectedAiFolder, selectedFolderId, words]);

  if (!consentGranted) {
    return (
      <div className="bookmark-view-shell" data-testid="board-ai-bookmark-view">
        <div className="ai-bookmark-declined-card liquid-glass-card" data-testid="ai-bookmark-consent-declined">
          <span className="ai-bookmark-declined-icon" aria-hidden="true">
            <PopupIcon name="shield" />
          </span>
          <strong>{t.bookmarkConsentDeclinedTitle}</strong>
          <p>{t.bookmarkConsentDeclinedBody}</p>
          {onRequestOrganize && (
            <button
              type="button"
              className="board-primary-button"
              data-testid="ai-bookmark-retry-organize-btn"
              onClick={onRequestOrganize}
            >
              <PopupIcon name="auto_awesome" />
              <span>{t.bookmarkConsentRetryAction}</span>
            </button>
          )}
        </div>
      </div>
    );
  }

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
          {topFolders.length === 0 && virtualFolders.length === 0 ? (
            <div className="popup-empty liquid-glass-card">
              <PopupIcon name="inbox" />
              <strong>{t.bookmarkAiEmpty}</strong>
            </div>
          ) : (
            <ul className="board-bookmark-overview">
              {topFolders.map(folder => (
                <li key={folder.id}>
                  <button
                    type="button"
                    className="board-bookmark-folder liquid-glass-card"
                    data-bookmark-folder-id={folder.id}
                    onClick={() => onSelectFolder(folder.id)}
                  >
                    <PopupIcon name="folder" />
                    <span className="bookmark-folder-name">{folder.title}</span>
                    {folder.projectedSubtreeCount > 0 && (
                      <span className="ai-bookmark-added-badge">+{folder.projectedSubtreeCount} AI</span>
                    )}
                    <span className="bookmark-folder-count">{folder.realCount + folder.projectedSubtreeCount}</span>
                  </button>
                </li>
              ))}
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
          {words.length === 0 && childSubfolders.length > 0 && (
            <div className="ai-bookmark-subfolders-wrap">
              <ul className="board-bookmark-overview">
                {childSubfolders.map(sub => (
                  <li key={sub.id}>
                    <button
                      type="button"
                      className="board-bookmark-folder liquid-glass-card"
                      data-bookmark-folder-id={sub.id}
                      onClick={() => onSelectFolder(sub.id)}
                    >
                      <PopupIcon name="folder" />
                      <span className="bookmark-folder-name">{sub.title}</span>
                      {sub.projectedSubtreeCount > 0 && (
                        <span className="ai-bookmark-added-badge">+{sub.projectedSubtreeCount} AI</span>
                      )}
                      <span className="bookmark-folder-count">{sub.realCount + sub.projectedSubtreeCount}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {visibleEntries.length === 0 && childSubfolders.length === 0 ? (
            <div className="popup-empty liquid-glass-card">
              <PopupIcon name="inbox" />
              <strong>{t.bookmarkAiEmpty}</strong>
            </div>
          ) : visibleEntries.length > 0 && (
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
