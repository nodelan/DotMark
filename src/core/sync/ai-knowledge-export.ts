import { AI_PRIVATE_BOOKMARK_FOLDERS_HANDLE_ID, AI_PRIVATE_PROJECTS_HANDLE_ID } from '../db/handle-ids';
import { db } from '../db/database';
import { compareBoardGroupOrder } from '../db/groups';
import { logDiagnostic, projectExportedLibraryData, sortSavedPages, webUrl } from '../db/library';
import { compareProjectOrder } from '../db/projects';
import type { NoteAnchor, ReadState } from '../db/types';
import { canonicalKey } from '../lateron/url';
import { normalizeBookmarkTitle, normalizeFolderSegment, positiveTime } from './bookmark-html';
import { getLocalBookmarksStore, projectBookmarkUrl } from './bookmark-store';
import { BOOKMARK_PERMISSION } from './bookmarks';
import { isBookmarksBarNode, sanitizeNoteAnchors } from './shared';
import type { BookmarkRootKey, LocalBookmarkEntry } from './types';

export const AI_KNOWLEDGE_FORMAT = 'dotmark-ai-knowledge' as const;
export const AI_KNOWLEDGE_SCHEMA_VERSION = 1 as const;

export interface AiKnowledgeProject {
  id: string;
  name: string;
  description: string;
  icon: string;
  pinned: boolean;
  sortOrder: number;
  archivedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface AiKnowledgeGroup {
  id: string;
  projectId: string;
  name: string;
  sortOrder: number;
  collapsed: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface AiKnowledgeItem {
  id: string;
  url: string;
  canonicalKey: string;
  title: string;
  summary: string;
  siteName: string;
  coverUrl: string;
  faviconUrl: string;
  projectId: string | null;
  groupId: string | null;
  inDashboard: boolean;
  readState: ReadState;
  readAt: number | null;
  sortOrder: number;
  savedAt: number;
  archivedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface AiKnowledgeNote {
  id: string;
  itemId: string;
  sourceUrl: string;
  handwrittenMd: string;
  aiSummaryMd: string;
  displayMode: 'text' | 'rich';
  anchors: NoteAnchor[];
  createdAt: number;
  updatedAt: number;
}

export interface AiKnowledgeBookmark {
  id: string;
  title: string;
  url: string;
  canonicalKey: string;
  rootFolder?: BookmarkRootKey;
  folderPath: string[];
  addedAt: number;
  updatedAt: number;
}

export interface AiKnowledgeStats {
  projectCount: number;
  groupCount: number;
  itemCount: number;
  noteCount: number;
  highlightCount: number;
  bookmarkCount: number;
}

export interface AiKnowledgeSnapshot {
  format: typeof AI_KNOWLEDGE_FORMAT;
  schemaVersion: typeof AI_KNOWLEDGE_SCHEMA_VERSION;
  exportedAt: string;
  privacyFiltered: true;
  excludedPrivateBoardsCount: number;
  excludedPrivateBookmarkFoldersCount: number;
  bookmarksOmittedForPrivacy?: boolean;
  stats: AiKnowledgeStats;
  projects: AiKnowledgeProject[];
  groups: AiKnowledgeGroup[];
  items: AiKnowledgeItem[];
  notes: AiKnowledgeNote[];
  bookmarks: AiKnowledgeBookmark[];
}

export interface ExportAiKnowledgeOptions {
  bookmarksApi?: typeof chrome.bookmarks;
  now?: number;
  includeBookmarks?: boolean;
}

export interface AiKnowledgePrivacySummary {
  excludedPrivateBoardsCount: number;
  excludedPrivateBookmarkFoldersCount: number;
}

interface ResolvedBookmarkTree {
  treeResolved: boolean;
  matchedPrivateFolderIds: Set<string>;
  livePublicBookmarks: AiKnowledgeBookmark[];
}

function classifyChromeRoot(node: chrome.bookmarks.BookmarkTreeNode): BookmarkRootKey {
  if (isBookmarksBarNode(node)) return 'bookmarks-bar';
  if (node.folderType === 'mobile' || node.id === '3') return 'mobile';
  return 'other';
}

function fnv1aHex(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= (code ^ (i & 0xff)) & 0xffff;
    h2 = Math.imul(h2, 0x01000193);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

async function resolveAuthorizedBookmarksApi(
  overrideApi?: typeof chrome.bookmarks,
): Promise<typeof chrome.bookmarks | undefined> {
  if (overrideApi) return overrideApi;
  const api = globalThis.chrome?.bookmarks;
  if (!api || typeof api.getTree !== 'function') return undefined;
  const permissions = globalThis.chrome?.permissions;
  if (typeof permissions?.contains === 'function') {
    const granted = await permissions.contains(BOOKMARK_PERMISSION).catch(() => false);
    if (!granted) return undefined;
  }
  return api;
}

/**
 * Resolves live non-private bookmarks strictly from `chrome.bookmarks.getTree()`.
 * Intentionally never falls back to `getSubTree()` alone, because partial subtree reads
 * cannot verify folder paths or guarantee exclusion of unmapped local bookmark entries.
 */
async function resolveLivePublicBookmarks(
  privateFolderIds: ReadonlySet<string>,
  bookmarksApi: typeof chrome.bookmarks | undefined,
  now: number,
): Promise<ResolvedBookmarkTree> {
  const matchedPrivateFolderIds = new Set<string>();
  const livePublicBookmarks: AiKnowledgeBookmark[] = [];

  if (!bookmarksApi || typeof bookmarksApi.getTree !== 'function') {
    return {
      treeResolved: false,
      matchedPrivateFolderIds,
      livePublicBookmarks,
    };
  }

  try {
    const tree = await bookmarksApi.getTree();
    const containers = tree.flatMap(root => root.children ?? []).filter(node => node.url === undefined);
    const seenLiveKeys = new Set<string>();

    for (const container of containers) {
      const rootFolder = classifyChromeRoot(container);
      const containerIsPrivate = privateFolderIds.has(container.id);
      if (containerIsPrivate) {
        matchedPrivateFolderIds.add(container.id);
      }

      const walk = (
        nodes: readonly chrome.bookmarks.BookmarkTreeNode[],
        folderPath: string[],
        insidePrivate: boolean,
      ) => {
        for (const node of nodes) {
          if (node.url !== undefined) {
            if (insidePrivate) continue;
            const projected = projectBookmarkUrl(node.url);
            if (!projected) continue;
            const dedupeKey = `${projected.key}\0${rootFolder}\0${folderPath.map(s => s.toLocaleLowerCase()).join('\0')}`;
            if (seenLiveKeys.has(dedupeKey)) continue;
            seenLiveKeys.add(dedupeKey);
            const addedAt = positiveTime(node.dateAdded) ?? now;
            livePublicBookmarks.push({
              // Deterministic opaque ID derived from canonical URL & public path (never leaks chromeBookmarkId).
              id: `bm-${fnv1aHex(dedupeKey)}`,
              title: normalizeBookmarkTitle(node.title, projected.url),
              url: projected.url,
              canonicalKey: projected.key,
              rootFolder,
              folderPath: [...folderPath],
              addedAt,
              updatedAt: addedAt,
            });
            continue;
          }

          const seg = normalizeFolderSegment(node.title);
          const nextPath = seg ? [...folderPath, seg] : folderPath;
          const nodeIsPrivate = privateFolderIds.has(node.id);
          if (nodeIsPrivate) matchedPrivateFolderIds.add(node.id);
          const nextInsidePrivate = insidePrivate || nodeIsPrivate;

          if (node.children?.length) {
            walk(node.children, nextPath, nextInsidePrivate);
          }
        }
      };

      walk(container.children ?? [], [], containerIsPrivate);
    }

    return {
      treeResolved: true,
      matchedPrivateFolderIds,
      livePublicBookmarks,
    };
  } catch {
    return {
      treeResolved: false,
      matchedPrivateFolderIds: new Set<string>(),
      livePublicBookmarks: [],
    };
  }
}

function projectPublicBookmark(entry: LocalBookmarkEntry): AiKnowledgeBookmark | undefined {
  if (entry.deletedAt !== null) return undefined;
  const parsedUrl = webUrl(entry.url);
  if (!parsedUrl) return undefined;
  const key = entry.canonicalKey?.trim() || canonicalKey(parsedUrl.href);
  if (!key) return undefined;
  return {
    id: entry.id,
    title: normalizeBookmarkTitle(entry.title, parsedUrl.href),
    url: parsedUrl.href,
    canonicalKey: key,
    ...(entry.rootFolder ? { rootFolder: entry.rootFolder } : {}),
    folderPath: entry.folderPath.map(seg => seg.trim()).filter(Boolean),
    addedAt: entry.addedAt,
    updatedAt: entry.updatedAt,
  };
}

function parseStrictPrivateIdList(
  handleId: string,
  row: { id: string; value: unknown } | undefined,
): string[] {
  if (!row || row.value === undefined || row.value === null || row.value === '') {
    return [];
  }
  if (typeof row.value !== 'string') {
    throw new Error(`PRIVACY_HANDLE_CORRUPTED: ${handleId} must be a JSON string`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.value);
  } catch {
    throw new Error(`PRIVACY_HANDLE_CORRUPTED: Failed to parse ${handleId}`);
  }
  if (!Array.isArray(parsed)) {
    throw new Error(`PRIVACY_HANDLE_CORRUPTED: ${handleId} must be a JSON array`);
  }
  const out = new Set<string>();
  for (const entry of parsed) {
    if (typeof entry !== 'string') {
      throw new Error(`PRIVACY_HANDLE_CORRUPTED: ${handleId} contains non-string entry`);
    }
    const trimmed = entry.trim();
    if (trimmed) out.add(trimmed);
  }
  return [...out];
}

function countMatchedPrivateBookmarkFolders(
  tree: readonly chrome.bookmarks.BookmarkTreeNode[],
  privateFolderIds: ReadonlySet<string>,
): number {
  const matched = new Set<string>();
  const walkFolders = (nodes: readonly chrome.bookmarks.BookmarkTreeNode[]) => {
    for (const node of nodes) {
      if (node.url !== undefined) continue;
      if (privateFolderIds.has(node.id)) matched.add(node.id);
      if (node.children?.length) walkFolders(node.children);
    }
  };
  const containers = tree.flatMap(root => root.children ?? []).filter(node => node.url === undefined);
  walkFolders(containers);
  return matched.size;
}

export async function getAiKnowledgePrivacySummary(
  bookmarksApiOverride?: typeof chrome.bookmarks,
): Promise<AiKnowledgePrivacySummary> {
  const [projects, privateProjectsRow, privateFoldersRow] = await db.transaction(
    'r',
    [db.projects, db.localHandles],
    () => Promise.all([
      db.projects.filter(p => p.deletedAt === null).toArray(),
      db.localHandles.get(AI_PRIVATE_PROJECTS_HANDLE_ID),
      db.localHandles.get(AI_PRIVATE_BOOKMARK_FOLDERS_HANDLE_ID),
    ]),
  );
  const privateProjectSet = new Set(parseStrictPrivateIdList(AI_PRIVATE_PROJECTS_HANDLE_ID, privateProjectsRow));
  const excludedPrivateBoardsCount = projects.reduce(
    (count, project) => count + Number(privateProjectSet.has(project.id)),
    0,
  );

  const privateFolderSet = new Set(parseStrictPrivateIdList(AI_PRIVATE_BOOKMARK_FOLDERS_HANDLE_ID, privateFoldersRow));
  let excludedPrivateBookmarkFoldersCount = privateFolderSet.size;
  if (privateFolderSet.size > 0) {
    const api = await resolveAuthorizedBookmarksApi(bookmarksApiOverride);
    if (api) {
      try {
        const tree = await api.getTree();
        excludedPrivateBookmarkFoldersCount = countMatchedPrivateBookmarkFolders(tree, privateFolderSet);
      } catch {
        // Preserve configured private folder count on getTree() failure.
      }
    }
  }

  return {
    excludedPrivateBoardsCount,
    excludedPrivateBookmarkFoldersCount,
  };
}

/**
 * Layer 1 Privacy Wall — Exports a clean, deterministic AI Knowledge Pack JSON snapshot.
 *
 * Strictly fails closed:
 * - Reads library tables and Privacy Mode handle records in a single atomic IndexedDB read transaction,
 *   and aborts if any privacy handle read fails or contains corrupted/non-array JSON (never fails open),
 * - Strips ALL Privacy Mode projects (plus their board groups, active/archived items, notes, and highlights),
 * - When `chrome.bookmarks.getTree()` succeeds, uses live non-private browser bookmarks exclusively so
 *   renamed or deleted private folders can never leak via stale `localBookmarksStore` entries,
 * - When `privateBookmarkFolderIds` is non-empty and `getTree()` is unavailable or fails, omits all bookmarks (fail-closed),
 * - Strips ALL soft-deleted (`deletedAt != null`) entities and ALL local-only sensitive fields
 *   (`scrollY`, `localSecrets`, `localHandles`, `chromeBookmarkId`, `diagnostics`, `aiSuggestion`, `fieldClock`).
 */
export async function exportAiKnowledgeSnapshot(
  options: ExportAiKnowledgeOptions = {},
): Promise<AiKnowledgeSnapshot> {
  const now = options.now ?? Date.now();
  const includeBookmarks = options.includeBookmarks ?? true;

  // Fail-closed & atomic: read library tables and raw privacy handles in one IndexedDB read transaction.
  const [rawProjects, rawBoardGroups, rawItems, rawNotes, privateProjectsRow, privateFoldersRow] = await db.transaction(
    'r',
    [db.projects, db.boardGroups, db.items, db.notes, db.localHandles],
    () => Promise.all([
      db.projects.filter(p => p.deletedAt === null).toArray(),
      db.boardGroups.filter(g => g.deletedAt === null).toArray(),
      db.items.filter(i => i.entryType === 'webpage' && i.deletedAt === null).toArray(),
      db.notes.filter(n => n.deletedAt === null).toArray(),
      db.localHandles.get(AI_PRIVATE_PROJECTS_HANDLE_ID),
      db.localHandles.get(AI_PRIVATE_BOOKMARK_FOLDERS_HANDLE_ID),
    ]),
  );

  const privateProjectIds = parseStrictPrivateIdList(AI_PRIVATE_PROJECTS_HANDLE_ID, privateProjectsRow);
  const privateBookmarkFolderIds = parseStrictPrivateIdList(AI_PRIVATE_BOOKMARK_FOLDERS_HANDLE_ID, privateFoldersRow);
  const library = projectExportedLibraryData(
    [...rawProjects].sort(compareProjectOrder),
    sortSavedPages(rawItems, 'custom'),
    [...rawNotes].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id)),
    undefined,
    [...rawBoardGroups].sort(compareBoardGroupOrder),
  );

  // 1. Strictly filter Board domain (projects -> groups -> items -> notes & highlights).
  const privateProjectSet = new Set(privateProjectIds);
  const publicProjects: AiKnowledgeProject[] = [];
  let excludedPrivateBoardsCount = 0;

  for (const project of library.projects) {
    if (privateProjectSet.has(project.id)) {
      excludedPrivateBoardsCount++;
      continue;
    }
    publicProjects.push({
      id: project.id,
      name: project.name,
      description: project.description,
      icon: project.icon,
      pinned: project.pinned,
      sortOrder: project.sortOrder,
      archivedAt: project.archivedAt,
      createdAt: project.createdAt,
      updatedAt: project.updatedAt,
    });
  }

  const publicProjectIds = new Set(publicProjects.map(p => p.id));

  const publicGroups: AiKnowledgeGroup[] = (library.boardGroups ?? [])
    .filter(group => !privateProjectSet.has(group.projectId) && publicProjectIds.has(group.projectId))
    .map(group => ({
      id: group.id,
      projectId: group.projectId,
      name: group.name,
      sortOrder: group.sortOrder,
      collapsed: group.collapsed,
      createdAt: group.createdAt,
      updatedAt: group.updatedAt,
    }));

  const publicGroupIds = new Set(publicGroups.map(g => g.id));

  const publicItems: AiKnowledgeItem[] = [];
  for (const item of library.items) {
    if (item.projectId !== null && privateProjectSet.has(item.projectId)) {
      continue;
    }
    const safeUrl = webUrl(item.url)?.href;
    if (!safeUrl) continue;
    const projectId = item.projectId !== null && publicProjectIds.has(item.projectId) ? item.projectId : null;
    const groupId = projectId !== null && item.groupId && publicGroupIds.has(item.groupId) ? item.groupId : null;
    publicItems.push({
      id: item.id,
      url: safeUrl,
      canonicalKey: item.canonicalKey,
      title: item.title,
      summary: item.summary,
      siteName: item.siteName,
      coverUrl: webUrl(item.coverUrl)?.href ?? '',
      faviconUrl: webUrl(item.faviconUrl)?.href ?? '',
      projectId,
      groupId,
      inDashboard: Boolean(item.inDashboard),
      readState: item.readState,
      readAt: item.readAt,
      sortOrder: item.sortOrder,
      savedAt: item.savedAt,
      archivedAt: item.archivedAt,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
    });
  }

  const publicItemIds = new Set(publicItems.map(i => i.id));

  const publicNotes: AiKnowledgeNote[] = [];
  let highlightCount = 0;
  for (const note of library.notes) {
    if (!publicItemIds.has(note.itemId)) continue;
    const anchors = sanitizeNoteAnchors(note.anchors);
    if (!note.handwrittenMd.trim() && !note.aiSummaryMd.trim() && anchors.length === 0) continue;
    highlightCount += anchors.length;
    publicNotes.push({
      id: note.id,
      itemId: note.itemId,
      sourceUrl: webUrl(note.sourceUrl)?.href ?? '',
      handwrittenMd: note.handwrittenMd,
      aiSummaryMd: note.aiSummaryMd,
      displayMode: note.displayMode === 'rich' ? 'rich' : 'text',
      anchors,
      createdAt: note.createdAt,
      updatedAt: note.updatedAt,
    });
  }

  // 2. Strictly filter Bookmarks domain with live tree preference & fail-closed enforcement.
  const privateFolderSet = new Set(privateBookmarkFolderIds);
  let publicBookmarks: AiKnowledgeBookmark[] = [];
  let excludedPrivateBookmarkFoldersCount = 0;
  let bookmarksOmittedForPrivacy = false;

  if (includeBookmarks) {
    const bookmarksApi = await resolveAuthorizedBookmarksApi(options.bookmarksApi);
    const resolved = await resolveLivePublicBookmarks(privateFolderSet, bookmarksApi, now);

    if (resolved.treeResolved) {
      excludedPrivateBookmarkFoldersCount = resolved.matchedPrivateFolderIds.size;
      if (resolved.livePublicBookmarks.length > 0 || privateFolderSet.size > 0) {
        // Always prefer live ID-verified browser tree whenever available (and exclusively whenever any private folder exists)
        // so renamed or deleted private folders can never leak via stale localBookmarksStore folder paths.
        publicBookmarks = resolved.livePublicBookmarks;
      } else {
        // Zero private folders exist and browser tree has no bookmarks; safe to export local bookmark store entries.
        const localBookmarksStore = await getLocalBookmarksStore();
        for (const entry of localBookmarksStore.bookmarks) {
          const projected = projectPublicBookmark(entry);
          if (projected) publicBookmarks.push(projected);
        }
      }
    } else if (privateFolderSet.size > 0) {
      // Fail-closed: never export unverified bookmarks when private bookmark folders cannot be resolved via getTree().
      publicBookmarks = [];
      excludedPrivateBookmarkFoldersCount = privateFolderSet.size;
      bookmarksOmittedForPrivacy = true;
    } else {
      const localBookmarksStore = await getLocalBookmarksStore();
      for (const entry of localBookmarksStore.bookmarks) {
        const projected = projectPublicBookmark(entry);
        if (projected) publicBookmarks.push(projected);
      }
    }
  }

  await logDiagnostic('transfer', 'json-exported').catch(() => {});

  return {
    format: AI_KNOWLEDGE_FORMAT,
    schemaVersion: AI_KNOWLEDGE_SCHEMA_VERSION,
    exportedAt: new Date(now).toISOString(),
    privacyFiltered: true,
    excludedPrivateBoardsCount,
    excludedPrivateBookmarkFoldersCount,
    ...(bookmarksOmittedForPrivacy ? { bookmarksOmittedForPrivacy: true } : {}),
    stats: {
      projectCount: publicProjects.length,
      groupCount: publicGroups.length,
      itemCount: publicItems.length,
      noteCount: publicNotes.length,
      highlightCount,
      bookmarkCount: publicBookmarks.length,
    },
    projects: publicProjects,
    groups: publicGroups,
    items: publicItems,
    notes: publicNotes,
    bookmarks: publicBookmarks,
  };
}
