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
import { boardMessages } from './board-messages';
import {
  browserFavicon, type BookmarkSort, type BrowserBookmarkItem,
} from './browser-bookmarks';
import { useProgressiveCount } from './library-hooks';
import type { PopupMessages } from './messages';
import { AddToBoardIcon, AiFolderIcon, Cover, LockIcon, PopupIcon, savedDate, ShieldIcon, sourceLabel } from './popup-parts';

type Node = chrome.bookmarks.BookmarkTreeNode;

const AI_BOOKMARK_INITIAL_BATCH = 60;
const AI_BOOKMARK_BATCH_STEP = 60;

interface AiBookmarkEntry {
  id: string;
  title: string;
  url: string;
  canonicalKey: string;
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
  aiChildren: AiBookmarkLensVirtualFolder[];
  realCount: number;
  projectedDirectCount: number;
  projectedSubtreeCount: number;
  isPrivate: boolean;
}

interface ParsedRootsCache {
  targetRoots: Node[];
  directBookmarksByFolder: Map<string, AiBookmarkEntry[]>;
  nodeById: Map<string, Node>;
  allRealBookmarks: AiBookmarkEntry[];
  totalRealCount: number;
  resolvedCache: Array<{
    plan: AiBookmarkLensPlan | null;
    consentGranted: boolean;
    privateFolderIds: ReadonlySet<string> | undefined;
    value: ResolvedAiBookmarkTree;
  }>;
}

interface ResolvedAiBookmarkTree {
  topFolders: AiFolderTreeNode[];
  totalRealCount: number;
  byId: Map<string, AiFolderTreeNode>;
  nodeById: Map<string, Node>;
  directBookmarksByFolder: Map<string, AiBookmarkEntry[]>;
  allRealBookmarks: AiBookmarkEntry[];
  projectedByFolder: Map<string, AiBookmarkEntry[]>;
  rootVirtualFolders: AiBookmarkLensVirtualFolder[];
  aiChildrenByParent: Map<string, AiBookmarkLensVirtualFolder[]>;
  reassignedItemIds: Set<string>;
  liveLooseById: Map<string, AiBookmarkEntry>;
}

const parsedRootsWeakCache = new WeakMap<readonly Node[], ParsedRootsCache>();

function getEffectiveTargetRoots(roots: readonly Node[] | undefined): Node[] {
  if (!roots?.length) return [];
  const primary = roots.filter(node => node.url === undefined && (isBookmarkBarRoot(node) || isOtherBookmarksRoot(node)));
  return primary.length > 0 ? primary : roots.filter(node => node.url === undefined);
}

function getParsedRoots(roots: readonly Node[]): ParsedRootsCache {
  const existing = parsedRootsWeakCache.get(roots);
  if (existing) return existing;

  const targetRoots = getEffectiveTargetRoots(roots);
  const directBookmarksByFolder = new Map<string, AiBookmarkEntry[]>();
  const nodeById = new Map<string, Node>();
  const allRealBookmarks: AiBookmarkEntry[] = [];

  const indexNode = (node: Node) => {
    nodeById.set(node.id, node);
    const direct: AiBookmarkEntry[] = [];
    for (const child of node.children ?? []) {
      if (child.url !== undefined) {
        const parsed = webUrl(child.url);
        if (!parsed) continue;
        const entry: AiBookmarkEntry = {
          id: child.id,
          title: (child.title || parsed.href).trim(),
          url: parsed.href,
          canonicalKey: canonicalKey(parsed.href) ?? '',
          domain: parsed.hostname.replace(/^www\./, ''),
          added: child.dateAdded,
          parentId: node.id,
          parentTitle: node.title,
        };
        direct.push(entry);
        allRealBookmarks.push(entry);
      } else {
        indexNode(child);
      }
    }
    directBookmarksByFolder.set(node.id, direct);
  };

  for (const root of targetRoots) {
    indexNode(root);
  }

  const parsed: ParsedRootsCache = {
    targetRoots,
    directBookmarksByFolder,
    nodeById,
    allRealBookmarks,
    totalRealCount: allRealBookmarks.length,
    resolvedCache: [],
  };
  parsedRootsWeakCache.set(roots, parsed);
  return parsed;
}

const EMPTY_RESOLVED_TREE: ResolvedAiBookmarkTree = {
  topFolders: [],
  totalRealCount: 0,
  byId: new Map(),
  nodeById: new Map(),
  directBookmarksByFolder: new Map(),
  allRealBookmarks: [],
  projectedByFolder: new Map(),
  rootVirtualFolders: [],
  aiChildrenByParent: new Map(),
  reassignedItemIds: new Set(),
  liveLooseById: new Map(),
};

function getResolvedAiBookmarkTree(
  roots: readonly Node[] | undefined,
  plan: AiBookmarkLensPlan | null,
  consentGranted: boolean,
  privateFolderIds: ReadonlySet<string> | undefined,
): ResolvedAiBookmarkTree {
  if (!roots?.length) return EMPTY_RESOLVED_TREE;
  const parsed = getParsedRoots(roots);
  const hit = parsed.resolvedCache.find(
    entry => entry.plan === plan
      && entry.consentGranted === consentGranted
      && entry.privateFolderIds === privateFolderIds,
  );
  if (hit) return hit.value;

  // Step 1: single pass over non-private folders/roots to discover live loose bookmarks & privacy map.
  const liveLooseById = new Map<string, AiBookmarkEntry>();
  const liveLooseParentFolderById = new Map<string, string | undefined>();
  const folderPrivateById = new Map<string, boolean>();
  const validNonPrivateFolderIds = new Set<string>();

  const collectFolderMeta = (node: Node, parentPrivate: boolean) => {
    const isPrivate = parentPrivate || Boolean(privateFolderIds?.has(node.id));
    folderPrivateById.set(node.id, isPrivate);
    if (!isPrivate) validNonPrivateFolderIds.add(node.id);
    const children = node.children ?? [];
    const hasSubfolders = children.some(child => child.url === undefined);
    if (!isPrivate && hasSubfolders) {
      for (const entry of parsed.directBookmarksByFolder.get(node.id) ?? []) {
        liveLooseById.set(entry.id, entry);
        liveLooseParentFolderById.set(entry.id, node.id);
      }
    }
    for (const child of children) {
      if (child.url === undefined) collectFolderMeta(child, isPrivate);
    }
  };

  for (const root of parsed.targetRoots) {
    const rootPrivate = Boolean(privateFolderIds?.has(root.id));
    if (!rootPrivate) {
      for (const entry of parsed.directBookmarksByFolder.get(root.id) ?? []) {
        liveLooseById.set(entry.id, entry);
        liveLooseParentFolderById.set(entry.id, undefined);
      }
    }
    for (const child of root.children ?? []) {
      if (child.url === undefined) collectFolderMeta(child, rootPrivate);
    }
  }

  // Step 2: validate plan projections strictly against live non-private loose bookmarks & non-private folders.
  const projectedByFolder = new Map<string, AiBookmarkEntry[]>();
  const rootVirtualFolders: AiBookmarkLensVirtualFolder[] = [];
  const aiChildrenByParent = new Map<string, AiBookmarkLensVirtualFolder[]>();
  const reassignedItemIds = new Set<string>();

  if (consentGranted && plan) {
    for (const [bookmarkId, folderId] of Object.entries(plan.existingAssignments)) {
      const bm = liveLooseById.get(bookmarkId);
      if (!bm || !validNonPrivateFolderIds.has(folderId) || folderId === bm.parentId) continue;
      reassignedItemIds.add(bookmarkId);
      const list = projectedByFolder.get(folderId) ?? [];
      list.push({ ...bm, parentTitle: '', projectedByAi: true });
      projectedByFolder.set(folderId, list);
    }
    for (const vf of plan.virtualFolders) {
      if (vf.parentFolderId && !validNonPrivateFolderIds.has(vf.parentFolderId)) continue;
      const validIds: string[] = [];
      const seen = new Set<string>();
      for (const itemId of vf.itemIds) {
        if (seen.has(itemId) || reassignedItemIds.has(itemId)) continue;
        if (!liveLooseById.has(itemId)) continue;
        if (liveLooseParentFolderById.get(itemId) !== vf.parentFolderId) continue;
        seen.add(itemId);
        reassignedItemIds.add(itemId);
        validIds.push(itemId);
      }
      if (!validIds.length) continue;
      const filteredVf: AiBookmarkLensVirtualFolder = validIds.length === vf.itemIds.length
        ? vf
        : { ...vf, itemIds: validIds };
      if (filteredVf.parentFolderId) {
        const list = aiChildrenByParent.get(filteredVf.parentFolderId) ?? [];
        list.push(filteredVf);
        aiChildrenByParent.set(filteredVf.parentFolderId, list);
      } else {
        rootVirtualFolders.push(filteredVf);
      }
    }
  }

  // Step 3: single bottom-up pass building AiFolderTreeNode with cached direct counts (0 extra URL parses).
  const byId = new Map<string, AiFolderTreeNode>();
  const buildFolder = (node: Node): AiFolderTreeNode => {
    const isPrivate = Boolean(folderPrivateById.get(node.id));
    const subFolders: AiFolderTreeNode[] = [];
    for (const child of node.children ?? []) {
      if (child.url === undefined) subFolders.push(buildFolder(child));
    }
    const directEntries = parsed.directBookmarksByFolder.get(node.id) ?? [];
    let directReal = 0;
    if (isPrivate || reassignedItemIds.size === 0) {
      directReal = directEntries.length;
    } else {
      for (const entry of directEntries) {
        if (!reassignedItemIds.has(entry.id)) directReal += 1;
      }
    }
    const aiChildren = isPrivate ? [] : (aiChildrenByParent.get(node.id) ?? []);
    const aiChildrenItemCount = aiChildren.reduce((sum, vf) => sum + vf.itemIds.length, 0);
    const realCount = directReal + subFolders.reduce((sum, child) => sum + child.realCount, 0);
    const projectedDirectCount = isPrivate ? 0 : (projectedByFolder.get(node.id)?.length ?? 0);
    const projectedSubtreeCount = isPrivate
      ? 0
      : projectedDirectCount
        + aiChildrenItemCount
        + subFolders.reduce((sum, child) => sum + child.projectedSubtreeCount, 0);
    const built: AiFolderTreeNode = {
      id: node.id,
      title: node.title.trim() || node.id,
      children: subFolders,
      aiChildren,
      realCount,
      projectedDirectCount,
      projectedSubtreeCount,
      isPrivate,
    };
    byId.set(built.id, built);
    return built;
  };

  const topFolders: AiFolderTreeNode[] = [];
  for (const root of parsed.targetRoots) {
    for (const child of root.children ?? []) {
      if (child.url === undefined) topFolders.push(buildFolder(child));
    }
  }

  const value: ResolvedAiBookmarkTree = {
    topFolders,
    totalRealCount: parsed.totalRealCount,
    byId,
    nodeById: parsed.nodeById,
    directBookmarksByFolder: parsed.directBookmarksByFolder,
    allRealBookmarks: parsed.allRealBookmarks,
    projectedByFolder,
    rootVirtualFolders,
    aiChildrenByParent,
    reassignedItemIds,
    liveLooseById,
  };
  parsed.resolvedCache.unshift({ plan, consentGranted, privateFolderIds, value });
  if (parsed.resolvedCache.length > 4) parsed.resolvedCache.length = 4;
  return value;
}

function findTrailInTree(nodes: readonly AiFolderTreeNode[], targetId: string | undefined): string[] {
  if (!targetId) return [];
  const walk = (list: readonly AiFolderTreeNode[], trail: string[]): string[] | undefined => {
    for (const node of list) {
      const next = [...trail, node.id];
      if (node.id === targetId || node.aiChildren.some(ai => ai.id === targetId)) return next;
      const found = walk(node.children, next);
      if (found) return found;
    }
    return undefined;
  };
  return walk(nodes, []) ?? [];
}

export function BoardAiBookmarkSidebar({
  roots,
  plan,
  consentGranted = true,
  selectedFolderId,
  selectedAiFolderId,
  privateFolderIds,
  privateTooltip,
  privacyLocked = false,
  onLockedFolderExpand,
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
  privateFolderIds?: ReadonlySet<string>;
  privateTooltip?: string;
  privacyLocked?: boolean;
  onLockedFolderExpand?: (folderId: string, folderTitle: string, afterUnlock: () => void) => void;
  active: boolean;
  locale: Language;
  expandLabel?: (name: string) => string;
  collapseLabel?: (name: string) => string;
  onSelectOverview: () => void;
  onSelectFolder: (folderId: string) => void;
  onSelectAiFolder: (folderId: string) => void;
}) {
  const t = boardAiLensMessages[locale];
  const boardT = boardMessages[locale];

  const { topFolders, totalRealCount, rootVirtualFolders } = useMemo(
    () => getResolvedAiBookmarkTree(roots, plan, consentGranted, privateFolderIds),
    [roots, plan, consentGranted, privateFolderIds],
  );

  const selectedKey = selectedAiFolderId ?? selectedFolderId ?? '';
  const selectedTrail = useMemo(
    () => findTrailInTree(topFolders, selectedKey || undefined),
    [topFolders, selectedKey],
  );
  const [expandedIds, setExpandedIds] = useState<string[]>(() => selectedTrail);
  const [trackedKey, setTrackedKey] = useState<string>(selectedKey);
  if (trackedKey !== selectedKey) {
    setTrackedKey(selectedKey);
    setExpandedIds(selectedTrail);
  }
  const expandedSet = useMemo(() => new Set(expandedIds), [expandedIds]);
  const isExpanded = (folderId: string) => expandedSet.has(folderId);
  const toggleFolder = (folderId: string) => {
    const trail = findTrailInTree(topFolders, folderId);
    setExpandedIds(isExpanded(folderId) ? trail.slice(0, -1) : trail);
  };

  const renderBranch = (nodes: readonly AiFolderTreeNode[], aiNodes: readonly AiBookmarkLensVirtualFolder[] = []) => (
    <ul className="board-bookmark-sidebar-tree">
      {nodes.map(folder => {
        const hasChildren = folder.children.length > 0 || folder.aiChildren.length > 0;
        const folderLocked = Boolean(privacyLocked && folder.isPrivate);
        const expanded = !folderLocked && hasChildren && isExpanded(folder.id);
        const toggleText = expanded
          ? collapseLabel?.(folder.title) ?? boardT.collapseFolder(folder.title)
          : expandLabel?.(folder.title) ?? boardT.expandFolder(folder.title);
        const hasAiAdded = folder.projectedDirectCount > 0;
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
                    if (folderLocked && onLockedFolderExpand) {
                      onLockedFolderExpand(folder.id, folder.title, () => toggleFolder(folder.id));
                      return;
                    }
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
                data-ai-added={hasAiAdded || undefined}
                data-private-folder={folder.isPrivate || undefined}
                aria-current={active && !selectedAiFolderId && selectedFolderId === folder.id ? 'page' : undefined}
                title={folder.isPrivate && privateTooltip ? `${folder.title} · ${privateTooltip}` : folder.title}
                onClick={() => {
                  if (!folderLocked) {
                    if (hasChildren) {
                      toggleFolder(folder.id);
                    } else {
                      setExpandedIds(findTrailInTree(topFolders, folder.id).slice(0, -1));
                    }
                  }
                  onSelectFolder(folder.id);
                }}
              >
                <PopupIcon name="folder" />
                <span>{folder.title}</span>
                <span className="board-nav-trailing">
                  {folder.isPrivate && <LockIcon className="board-private-lock-icon" />}
                  {hasAiAdded && <span className="ai-bookmark-added-badge">+{folder.projectedDirectCount}</span>}
                  <span className="board-nav-count">{folder.realCount + folder.projectedSubtreeCount}</span>
                </span>
              </button>
            </div>
            {expanded && renderBranch(folder.children, folder.aiChildren)}
          </li>
        );
      })}
      {aiNodes.map(folder => (
        <li key={folder.id} data-ai-bookmark-folder-row={folder.id}>
          <div className="board-bookmark-tree-row">
            <span className="board-bookmark-tree-spacer" aria-hidden="true" />
            <button
              type="button"
              className="board-nav-item"
              data-ai-folder="true"
              data-ai-bookmark-folder-id={folder.id}
              aria-current={active && selectedAiFolderId === folder.id ? 'page' : undefined}
              title={folder.name}
              onClick={() => {
                setExpandedIds(findTrailInTree(topFolders, folder.id));
                onSelectAiFolder(folder.id);
              }}
            >
              <AiFolderIcon />
              <span>{folder.name}</span>
              <span className="board-nav-count">{folder.itemIds.length}</span>
            </button>
          </div>
        </li>
      ))}
    </ul>
  );

  return (
    <div className="board-ai-bookmark-sidebar" data-testid="board-ai-bookmark-sidebar">
      <button
        type="button"
        className="board-nav-item"
        aria-current={active && !selectedFolderId && !selectedAiFolderId ? 'page' : undefined}
        onClick={() => {
          setExpandedIds([]);
          onSelectOverview();
        }}
      >
        <PopupIcon name="folder_open" />
        <span>{t.bookmarkAiAllFolders}</span>
        <span className="board-nav-count">{totalRealCount}</span>
      </button>

      {consentGranted && (topFolders.length > 0 || rootVirtualFolders.length > 0) && (
        renderBranch(topFolders, rootVirtualFolders)
      )}
    </div>
  );
}

export function BoardAiBookmarkView({
  roots,
  looseBookmarks,
  plan,
  consentGranted = true,
  hideReclassifyAction = false,
  loading,
  fromCache,
  error,
  selectedFolderId,
  selectedAiFolderId,
  privateFolderIds,
  privateTooltip,
  privacyLocked = false,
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
  hideReclassifyAction?: boolean;
  loading: boolean;
  fromCache: boolean;
  error?: BoardAiLensError;
  selectedFolderId?: string;
  selectedAiFolderId?: string;
  privateFolderIds?: ReadonlySet<string>;
  privateTooltip?: string;
  privacyLocked?: boolean;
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
  const resolved = useMemo(
    () => getResolvedAiBookmarkTree(roots, plan, consentGranted, privateFolderIds),
    [roots, plan, consentGranted, privateFolderIds],
  );
  const {
    topFolders,
    byId: treeById,
    directBookmarksByFolder,
    allRealBookmarks,
    projectedByFolder,
    rootVirtualFolders,
    aiChildrenByParent,
    reassignedItemIds,
    liveLooseById,
  } = resolved;

  const validatedVirtualFolders = useMemo<AiBookmarkLensVirtualFolder[]>(() => {
    const out: AiBookmarkLensVirtualFolder[] = [...rootVirtualFolders];
    for (const list of aiChildrenByParent.values()) out.push(...list);
    return out;
  }, [aiChildrenByParent, rootVirtualFolders]);
  const selectedAiFolder = selectedAiFolderId ? validatedVirtualFolders.find(f => f.id === selectedAiFolderId) : undefined;

  const selectedTreeNode = selectedFolderId ? treeById.get(selectedFolderId) : undefined;
  const selectedFolderLocked = Boolean(privacyLocked && selectedTreeNode?.isPrivate);
  const childSubfolders = selectedFolderLocked ? [] : (selectedTreeNode?.children ?? []);
  const childAiSubfolders = selectedFolderLocked ? [] : (selectedTreeNode?.aiChildren ?? []);

  const visibleEntries = useMemo<AiBookmarkEntry[]>(() => {
    if (!consentGranted || selectedFolderLocked) return [];
    let raw: AiBookmarkEntry[] = [];
    if (selectedAiFolder) {
      raw = selectedAiFolder.itemIds.flatMap(id => {
        const bm = liveLooseById.get(id);
        if (!bm) return [];
        return [{
          ...bm,
          parentTitle: selectedAiFolder.name,
          projectedByAi: true,
        }];
      });
    } else if (selectedFolderId && roots?.length) {
      const isPrivateFolder = Boolean(selectedTreeNode?.isPrivate);
      const direct = directBookmarksByFolder.get(selectedFolderId) ?? [];
      const existing = isPrivateFolder || reassignedItemIds.size === 0
        ? direct
        : direct.filter(entry => !reassignedItemIds.has(entry.id));
      const projected = isPrivateFolder ? [] : (projectedByFolder.get(selectedFolderId) ?? []);
      const seen = new Set(existing.map(item => item.id));
      raw = [...projected.filter(item => !seen.has(item.id)), ...existing];
    } else if (words.length > 0 && roots?.length) {
      raw = privacyLocked
        ? allRealBookmarks.filter(entry => !treeById.get(entry.parentId)?.isPrivate && !privateFolderIds?.has(entry.parentId))
        : allRealBookmarks;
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
  }, [allRealBookmarks, bookmarkSort, consentGranted, directBookmarksByFolder, liveLooseById, locale, privacyLocked, privateFolderIds, projectedByFolder, reassignedItemIds, roots, selectedAiFolder, selectedFolderId, selectedFolderLocked, selectedTreeNode?.isPrivate, treeById, words]);

  const paginationResetKey = `${selectedAiFolderId ?? ''}|${selectedFolderId ?? ''}|${words.join(' ')}|${bookmarkSort}`;
  const visibleCount = useProgressiveCount(
    visibleEntries.length,
    AI_BOOKMARK_INITIAL_BATCH,
    paginationResetKey,
    { enabled: consentGranted && visibleEntries.length > AI_BOOKMARK_INITIAL_BATCH, step: AI_BOOKMARK_BATCH_STEP },
  );
  const renderedEntries = visibleCount >= visibleEntries.length
    ? visibleEntries
    : visibleEntries.slice(0, visibleCount);

  const showOverview = !selectedAiFolder && !selectedFolderId && words.length === 0;
  const hasChildFolderCards = words.length === 0 && (childSubfolders.length > 0 || childAiSubfolders.length > 0);
  const unmovedRootEntries = useMemo<AiBookmarkEntry[]>(() => {
    if (!showOverview || !consentGranted || !roots?.length) return [];
    const list: AiBookmarkEntry[] = [];
    for (const bm of liveLooseById.values()) {
      if (treeById.has(bm.parentId) || reassignedItemIds.has(bm.id)) continue;
      list.push(bm);
    }
    return bookmarkSort === 'date'
      ? [...list].sort((a, b) => (b.added ?? 0) - (a.added ?? 0))
      : list;
  }, [bookmarkSort, consentGranted, liveLooseById, reassignedItemIds, roots, showOverview, treeById]);

  const unmovedResetKey = `unmoved|${showOverview}|${bookmarkSort}|${unmovedRootEntries.length}`;
  const unmovedVisibleCount = useProgressiveCount(
    unmovedRootEntries.length,
    AI_BOOKMARK_INITIAL_BATCH,
    unmovedResetKey,
    { enabled: consentGranted && showOverview && unmovedRootEntries.length > AI_BOOKMARK_INITIAL_BATCH, step: AI_BOOKMARK_BATCH_STEP },
  );
  const renderedUnmovedRootEntries = unmovedVisibleCount >= unmovedRootEntries.length
    ? unmovedRootEntries
    : unmovedRootEntries.slice(0, unmovedVisibleCount);

  if (!consentGranted) {
    return (
      <div className="bookmark-view-shell" data-testid="board-ai-bookmark-view">
        <div className="ai-bookmark-declined-card liquid-glass-card" data-testid="ai-bookmark-consent-declined">
          <span className="ai-bookmark-declined-icon" aria-hidden="true">
            <ShieldIcon />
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

  const renderBookmarkEntryCard = (entry: AiBookmarkEntry) => {
    const boardItem = entry.canonicalKey ? saved.get(entry.canonicalKey) : undefined;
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
            <span className="ai-bookmark-card-head">
              <strong>{entry.title}</strong>
              {entry.projectedByAi && (
                <span className="ai-bookmark-added-badge ai-bookmark-card-badge">{t.bookmarkAiBadge}</span>
              )}
            </span>
            <span className="bookmark-card-meta">
              <span title={entry.domain}>{sourceLabel(entry.url)}</span>
              <span className="pin-date-actions bookmark-date-actions">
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
  };

  return (
    <div className="bookmark-view-shell" data-testid="board-ai-bookmark-view">
      <BoardAiPerspectiveBar
        locale={locale}
        unsortedCount={looseBookmarks.length}
        assignedCount={reassignedItemIds.size}
        virtualFolderCount={validatedVirtualFolders.length}
        loading={loading}
        fromCache={fromCache}
        error={error}
        hideAdoptActions
        hideReclassifyAction={hideReclassifyAction}
        allowEmptyReclassify
        noticeOverride={t.bookmarkAiNotice(reassignedItemIds.size)}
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
          {topFolders.length === 0 && rootVirtualFolders.length === 0 && unmovedRootEntries.length === 0 ? (
            <div className="popup-empty liquid-glass-card">
              <PopupIcon name="inbox" />
              <strong>{t.bookmarkAiEmpty}</strong>
            </div>
          ) : (
            <>
              {(topFolders.length > 0 || rootVirtualFolders.length > 0) && (
                <ul className="board-bookmark-overview">
                  {topFolders.map(folder => {
                    const hasAiAdded = folder.projectedSubtreeCount > 0;
                    return (
                      <li key={folder.id}>
                        <button
                          type="button"
                          className="board-bookmark-folder liquid-glass-card"
                          data-bookmark-folder-id={folder.id}
                          data-ai-added={hasAiAdded || undefined}
                          data-private-folder={folder.isPrivate || undefined}
                          title={folder.isPrivate && privateTooltip ? `${folder.title} · ${privateTooltip}` : folder.title}
                          onClick={() => onSelectFolder(folder.id)}
                        >
                          <PopupIcon name="folder" />
                          <span className="bookmark-folder-name">{folder.title}</span>
                          <span className="board-nav-trailing">
                            {folder.isPrivate && <LockIcon className="board-private-lock-icon" />}
                            {hasAiAdded && <span className="ai-bookmark-added-badge">+{folder.projectedSubtreeCount}</span>}
                            <span className="bookmark-folder-count">{folder.realCount + folder.projectedSubtreeCount}</span>
                          </span>
                        </button>
                      </li>
                    );
                  })}
                  {rootVirtualFolders.map(folder => (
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
                        <span className="bookmark-folder-count">{folder.itemIds.length}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              {unmovedRootEntries.length > 0 && (
                <ul className="bookmark-tree" data-board-bookmark-tree="true">
                  <li className="bookmark-tree-folder">
                    <ul className="bookmark-tree-children">
                      {renderedUnmovedRootEntries.map(renderBookmarkEntryCard)}
                    </ul>
                  </li>
                </ul>
              )}
            </>
          )}
        </div>
      ) : (
        <div className="pin-list" aria-label={shared.bookmarks}>
          {hasChildFolderCards && (
            <div className="ai-bookmark-subfolders-wrap">
              <ul className="board-bookmark-overview">
                {childSubfolders.map(sub => {
                  const hasAiAdded = sub.projectedSubtreeCount > 0;
                  return (
                    <li key={sub.id}>
                      <button
                        type="button"
                        className="board-bookmark-folder liquid-glass-card"
                        data-bookmark-folder-id={sub.id}
                        data-ai-added={hasAiAdded || undefined}
                        data-private-folder={sub.isPrivate || undefined}
                        title={sub.isPrivate && privateTooltip ? `${sub.title} · ${privateTooltip}` : sub.title}
                        onClick={() => onSelectFolder(sub.id)}
                      >
                        <PopupIcon name="folder" />
                        <span className="bookmark-folder-name">{sub.title}</span>
                        <span className="board-nav-trailing">
                          {sub.isPrivate && <LockIcon className="board-private-lock-icon" />}
                          {hasAiAdded && <span className="ai-bookmark-added-badge">+{sub.projectedSubtreeCount}</span>}
                          <span className="bookmark-folder-count">{sub.realCount + sub.projectedSubtreeCount}</span>
                        </span>
                      </button>
                    </li>
                  );
                })}
                {childAiSubfolders.map(aiSub => (
                  <li key={aiSub.id}>
                    <button
                      type="button"
                      className="board-bookmark-folder liquid-glass-card"
                      data-ai-folder="true"
                      data-ai-bookmark-folder-id={aiSub.id}
                      onClick={() => onSelectAiFolder(aiSub.id)}
                    >
                      <AiFolderIcon />
                      <span className="bookmark-folder-name">{aiSub.name}</span>
                      <span className="bookmark-folder-count">{aiSub.itemIds.length}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {visibleEntries.length === 0 && !hasChildFolderCards ? (
            <div className="popup-empty liquid-glass-card">
              <PopupIcon name="inbox" />
              <strong>{t.bookmarkAiEmpty}</strong>
            </div>
          ) : visibleEntries.length > 0 && (
            <ul className="bookmark-tree" data-board-bookmark-tree="true">
              <li className="bookmark-tree-folder">
                <ul className="bookmark-tree-children">
                  {renderedEntries.map(renderBookmarkEntryCard)}
                </ul>
              </li>
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
