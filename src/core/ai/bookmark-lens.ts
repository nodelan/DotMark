import { deleteLocalHandle, readJsonLocalHandle, writeJsonLocalHandle } from '../db/clock';
import { isSupportedLanguage, type Language } from '../db/types';
import { asRecord, compareCodeUnits, webUrl } from '../sync/shared';
import { LENS_BATCH_SIZE, LENS_CHUNK_CONCURRENCY, runSeededChunkPool } from './lens';
import { buildLanguageRule, LANGUAGE_EXAMPLE_NAMES, languageLabel, parseJsonArrayOfObjects, parseJsonPayload } from './prompts';
import { createAiProvider, isAiConfigReady, normalizeAiConfig } from './provider';
import {
  AI_BATCH_TIMEOUT_MS,
  AiError,
  type AiBookmarkLensFolderInput,
  type AiBookmarkLensItemInput,
  type AiBookmarkLensPlan,
  type AiBookmarkLensVirtualFolder,
  type AiChatMessage,
  type AiConfig,
  type AiFolderBookmarkInput,
  type AiFolderOrganizeGroup,
  type AiFolderOrganizePlan,
  type AiFolderSubfolderInput,
} from './types';

export const AI_BOOKMARK_LENS_CACHE_HANDLE_ID = 'ai-bookmark-lens-cache';
export const AI_BOOKMARK_CONSENT_HANDLE_ID = 'ai-bookmark-lens-consent';
export const AI_PRIVATE_BOOKMARK_FOLDERS_HANDLE_ID = 'ai-private-bookmark-folders';
export const MAX_BOOKMARK_LENS_ITEMS = 80;
export const MAX_SINGLE_FOLDER_AI_ITEMS = 240;

const MAX_CACHED_SCOPES = 16;
const MAX_FOLDER_NAME_CHARS = 28;
const MAX_SINGLETON_VIRTUAL_FOLDERS = 5;
const PLACEHOLDER_NAMES = new Set(['null', 'none', 'nil', 'n/a', 'na', 'undefined', 'new']);

const BOOKMARK_LENS_FALLBACK_NAME: Record<Language, string> = {
  'zh-CN': '其他书签分类',
  en: 'Other Bookmarks',
  ja: 'その他のブックマーク',
  es: 'Otros marcadores',
};

const FOLDER_ORGANIZE_FALLBACK_NAME: Record<Language, string> = {
  'zh-CN': '其他书签',
  en: 'Other Bookmarks',
  ja: 'その他のブックマーク',
  es: 'Otros marcadores',
};

function cleanText(value: unknown, maxChars: number): string {
  if (typeof value !== 'string') return '';
  const collapsed = value.replace(/\s+/g, ' ').trim();
  if (!collapsed) return '';
  const points = Array.from(collapsed);
  return points.length <= maxChars ? collapsed : points.slice(0, maxChars).join('').trim();
}

function normalizeToken(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.trim().replace(/^\[(.+)\]$/, '$1').trim();
}

function compactUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  const parsed = webUrl(trimmed);
  if (!parsed) return trimmed.slice(0, 120);
  const path = parsed.pathname === '/' ? '' : parsed.pathname;
  return `${parsed.hostname.replace(/^www\./, '')}${path}`.slice(0, 120);
}

function fnv1aDualHex(input: string): string {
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

export function isBookmarkBarRoot(node: chrome.bookmarks.BookmarkTreeNode): boolean {
  return node.folderType === 'bookmarks-bar' || node.id === '1';
}

export function isOtherBookmarksRoot(node: chrome.bookmarks.BookmarkTreeNode): boolean {
  return node.folderType === 'other' || node.id === '2';
}

/**
 * Returns true if `folderId` itself or any ancestor folder in `roots` is marked private.
 */
export function isBookmarkFolderPrivate(
  roots: readonly chrome.bookmarks.BookmarkTreeNode[] | undefined,
  folderId: string | undefined,
  privateFolderIds: ReadonlySet<string> | undefined,
): boolean {
  if (!folderId || !privateFolderIds?.size) return false;
  if (privateFolderIds.has(folderId)) return true;
  if (!roots?.length) return false;
  const walk = (nodes: readonly chrome.bookmarks.BookmarkTreeNode[], ancestorPrivate: boolean): boolean => {
    for (const node of nodes) {
      if (node.url !== undefined) continue;
      const isPrivate = ancestorPrivate || privateFolderIds.has(node.id);
      if (node.id === folderId) return isPrivate;
      if (node.children?.length && walk(node.children, isPrivate)) return true;
    }
    return false;
  };
  return walk(roots, false);
}

/**
 * Collects loose (root-level & mixed-folder) bookmarks from both
 * "Bookmarks bar" and "Other bookmarks", along with all non-private existing subfolders.
 * Any folder marked private (and its entire subtree) is strictly excluded from AI input.
 */
export function collectLooseRootBookmarksAndFolders(
  roots: readonly chrome.bookmarks.BookmarkTreeNode[],
  privateFolderIds?: ReadonlySet<string>,
): {
  looseBookmarks: AiBookmarkLensItemInput[];
  existingFolders: AiBookmarkLensFolderInput[];
} {
  const looseBookmarks: AiBookmarkLensItemInput[] = [];
  const existingFolders: AiBookmarkLensFolderInput[] = [];

  const targetRoots = roots.filter(node => node.url === undefined && (isBookmarkBarRoot(node) || isOtherBookmarksRoot(node)));
  const effectiveRoots = targetRoots.length > 0 ? targetRoots : roots.filter(node => node.url === undefined);

  const walkSubfolders = (folder: chrome.bookmarks.BookmarkTreeNode, parentPath: string) => {
    if (privateFolderIds?.has(folder.id)) return;
    const title = folder.title.trim();
    const path = parentPath ? `${parentPath}/${title}` : title;
    if (title) {
      existingFolders.push({ id: folder.id, title, path });
    }
    const children = folder.children ?? [];
    const hasSubfolders = children.some(child => child.url === undefined);
    for (const child of children) {
      if (child.url === undefined) {
        walkSubfolders(child, path);
      } else if (hasSubfolders) {
        // Mixed folder: contains both subfolders and direct loose bookmarks -> collect loose bookmarks too.
        const parsed = webUrl(child.url);
        if (!parsed) continue;
        looseBookmarks.push({
          id: child.id,
          title: (child.title || parsed.href).trim(),
          url: parsed.href,
          parentId: folder.id,
          ...(typeof child.dateAdded === 'number' ? { added: child.dateAdded } : {}),
        });
      }
    }
  };

  for (const root of effectiveRoots) {
    if (privateFolderIds?.has(root.id)) continue;
    for (const child of root.children ?? []) {
      if (child.url !== undefined) {
        const parsed = webUrl(child.url);
        if (!parsed) continue;
        looseBookmarks.push({
          id: child.id,
          title: (child.title || parsed.href).trim(),
          url: parsed.href,
          parentId: root.id,
          ...(typeof child.dateAdded === 'number' ? { added: child.dateAdded } : {}),
        });
      } else {
        walkSubfolders(child, '');
      }
    }
  }

  return { looseBookmarks, existingFolders };
}

/**
 * Collects ONLY direct bookmarks and non-private direct child subfolders inside the user's
 * currently selected folder for Classic Mode single-folder AI organization.
 * Existing child subfolders and private folders are strictly excluded from AI reads/targets.
 */
export function collectFolderScopeForAi(
  folderNode: chrome.bookmarks.BookmarkTreeNode,
  privateFolderIds?: ReadonlySet<string>,
): {
  bookmarks: AiFolderBookmarkInput[];
  existingSubfolders: AiFolderSubfolderInput[];
} {
  if (privateFolderIds?.has(folderNode.id)) {
    return { bookmarks: [], existingSubfolders: [] };
  }
  const bookmarks: AiFolderBookmarkInput[] = [];
  const existingSubfolders: AiFolderSubfolderInput[] = [];

  for (const child of folderNode.children ?? []) {
    if (child.url !== undefined) {
      const parsed = webUrl(child.url);
      if (!parsed) continue;
      bookmarks.push({
        id: child.id,
        title: (child.title || parsed.href).trim(),
        url: parsed.href,
        parentId: folderNode.id,
        subfolderPath: '',
      });
    } else if (!privateFolderIds?.has(child.id)) {
      const title = child.title.trim();
      if (title) {
        existingSubfolders.push({ id: child.id, title, path: title });
      }
    }
  }

  return { bookmarks, existingSubfolders };
}

export function computeBookmarkLensStructureFingerprint(
  folders: ReadonlyArray<Pick<AiBookmarkLensFolderInput, 'id' | 'path'>>,
  language: Language,
): string {
  const sortedFolders = [...folders].sort((a, b) => compareCodeUnits(a.id, b.id));
  const serialized = [
    `lang:${language}`,
    'folders:',
    ...sortedFolders.map(folder => `${folder.id}|${folder.path.trim()}`),
  ].join('\n');
  return fnv1aDualHex(serialized);
}

export function computeBookmarkLensFingerprint(
  items: ReadonlyArray<Pick<AiBookmarkLensItemInput, 'id' | 'title' | 'url'>>,
  folders: ReadonlyArray<Pick<AiBookmarkLensFolderInput, 'id' | 'path'>>,
  language: Language,
): string {
  const sortedItems = [...items].sort((a, b) => compareCodeUnits(a.id, b.id));
  const sortedFolders = [...folders].sort((a, b) => compareCodeUnits(a.id, b.id));
  const serialized = [
    `lang:${language}`,
    'folders:',
    ...sortedFolders.map(folder => `${folder.id}|${folder.path.trim()}`),
    'items:',
    ...sortedItems.map(item => `${item.id}|${item.title.trim()}|${item.url.trim()}`),
  ].join('\n');
  return fnv1aDualHex(serialized);
}

interface RawBookmarkAssignment {
  rawItemId: unknown;
  rawFolderId: unknown;
  rawFolderName: unknown;
}

function extractRawBookmarkAssignments(parsed: Record<string, unknown>): RawBookmarkAssignment[] | null {
  const extractEntry = (record: Record<string, unknown>, fallbackItemId?: unknown): RawBookmarkAssignment => ({
    rawItemId: record.itemId ?? record.bookmarkId ?? fallbackItemId,
    rawFolderId: record.folderId ?? record.toFolderId,
    rawFolderName: record.newFolderName ?? record.folderName ?? record.toFolderName ?? record.category,
  });

  if (Array.isArray(parsed.assignments)) {
    const out: RawBookmarkAssignment[] = [];
    for (const entry of parsed.assignments) {
      const rec = asRecord(entry);
      if (rec) out.push(extractEntry(rec));
    }
    return out;
  }

  const assignmentsMap = asRecord(parsed.assignments);
  if (assignmentsMap) {
    const out: RawBookmarkAssignment[] = [];
    for (const [key, value] of Object.entries(assignmentsMap)) {
      if (typeof value === 'string') {
        out.push({ rawItemId: key, rawFolderId: value, rawFolderName: value });
      } else {
        const rec = asRecord(value);
        if (rec) out.push(extractEntry(rec, key));
      }
    }
    if (out.length > 0) return out;
  }

  if (Array.isArray(parsed.moves)) {
    const out: RawBookmarkAssignment[] = [];
    for (const entry of parsed.moves) {
      const rec = asRecord(entry);
      if (rec) out.push(extractEntry(rec));
    }
    return out;
  }

  if (Array.isArray(parsed.folders) || Array.isArray(parsed.groups)) {
    const list = (Array.isArray(parsed.folders) ? parsed.folders : parsed.groups) as unknown[];
    const out: RawBookmarkAssignment[] = [];
    for (const entry of list) {
      const rec = asRecord(entry);
      const ids = Array.isArray(rec?.itemIds) ? rec.itemIds : Array.isArray(rec?.bookmarkIds) ? rec.bookmarkIds : null;
      if (!rec || !ids) continue;
      for (const rawId of ids) {
        out.push({
          rawItemId: rawId,
          rawFolderId: rec.folderId ?? rec.id,
          rawFolderName: rec.name ?? rec.title,
        });
      }
    }
    return out;
  }

  const aliasKeys = Object.keys(parsed).filter(key => /^\[?I\d+\]?$/i.test(key.trim()));
  if (aliasKeys.length > 0) {
    const out: RawBookmarkAssignment[] = [];
    for (const key of aliasKeys) {
      const value = parsed[key];
      if (typeof value === 'string') {
        out.push({ rawItemId: key, rawFolderId: value, rawFolderName: value });
      } else {
        const rec = asRecord(value);
        if (rec) out.push(extractEntry(rec, key));
      }
    }
    if (out.length > 0) return out;
  }

  return null;
}

function parseBookmarkAssignmentsResponse(raw: string): RawBookmarkAssignment[] {
  let primaryError: unknown;
  try {
    const parsed = parseJsonPayload<Record<string, unknown>>(raw);
    const extracted = extractRawBookmarkAssignments(parsed);
    if (extracted) return extracted;
  } catch (error) {
    primaryError = error;
  }

  const arrayEntries = parseJsonArrayOfObjects(raw);
  if (arrayEntries) {
    const extracted = extractRawBookmarkAssignments({ assignments: arrayEntries });
    if (extracted && extracted.some(entry => entry.rawItemId !== undefined)) {
      return extracted;
    }
  }

  if (primaryError instanceof AiError) throw primaryError;
  throw new AiError('AI_INVALID_RESPONSE', 'Bookmark AI response is missing assignments');
}

function buildBookmarkLensMessages(
  items: readonly AiBookmarkLensItemInput[],
  folders: readonly AiBookmarkLensFolderInput[],
  language: Language,
  reusableFolders: readonly string[],
): {
  messages: AiChatMessage[];
  itemAliasMap: Map<string, string>;
  folderAliasMap: Map<string, AiBookmarkLensFolderInput>;
} {
  const itemAliasMap = new Map<string, string>();
  const folderAliasMap = new Map<string, AiBookmarkLensFolderInput>();
  const folderPathById = new Map(folders.map(f => [f.id, f.path || f.title]));

  const example = LANGUAGE_EXAMPLE_NAMES[language] ?? LANGUAGE_EXAMPLE_NAMES.en;
  const payload = {
    outputLanguage: languageLabel(language),
    existingFolders: folders.slice(0, 80).map((folder, index) => {
      const alias = `F${index + 1}`;
      folderAliasMap.set(alias, folder);
      return { id: alias, path: cleanText(folder.path || folder.title, 80) };
    }),
    ...(reusableFolders.length > 0 ? { reusableFolders: reusableFolders.map(name => cleanText(name, MAX_FOLDER_NAME_CHARS)).filter(Boolean) } : {}),
    items: items.map((item, index) => {
      const alias = `I${index + 1}`;
      itemAliasMap.set(alias, item.id);
      const currentFolder = folderPathById.get(item.parentId);
      return {
        id: alias,
        title: cleanText(item.title, 120),
        url: compactUrl(item.url),
        ...(currentFolder ? { currentFolder: cleanText(currentFolder, 60) } : {}),
      };
    }),
  };

  const messages: AiChatMessage[] = [
    {
      role: 'system',
      content: [
        buildLanguageRule(language, 'every newFolderName'),
        `You organize unfiled browser bookmarks in ${languageLabel(language)}.`,
        'Priority 1 — Existing folders first: if a bookmark fits any existing folder ("F1".."Fm"), set "folderId": "F#" and omit "newFolderName". If an item has "currentFolder", prefer a fitting existing subfolder under that folder (never assign it back to its exact currentFolder).',
        `Priority 2 — Anti-fragmentation AI folders: ONLY when a bookmark cannot fit any existing folder, omit "folderId" and set a broad reusable "newFolderName" (<= 24 chars) strictly in ${languageLabel(language)}. Prefer names in "reusableFolders" when provided; aim for 1-3 broad AI folders per parent scope.`,
        '100% coverage: classify EVERY provided item ("I1".."In"). Never invent item IDs.',
        `Return ONLY a single compact valid JSON object with NO markdown fences, NO commentary, and NO null/reason fields: {"assignments":[{"itemId":"I1","folderId":"F1"},{"itemId":"I2","newFolderName":"${example.folder}"}]}.`,
      ].join(' '),
    },
    { role: 'user', content: JSON.stringify(payload) },
  ];

  return { messages, itemAliasMap, folderAliasMap };
}

interface BookmarkFolderBucket {
  name: string;
  parentFolderId?: string;
  itemIds: string[];
}

function consolidateSingletonBookmarkBuckets(
  buckets: BookmarkFolderBucket[],
  language: Language,
): BookmarkFolderBucket[] {
  const singletonIndices = buckets
    .map((b, i) => (b.itemIds.length === 1 && !b.parentFolderId ? i : -1))
    .filter(i => i >= 0);
  if (singletonIndices.length <= MAX_SINGLETON_VIRTUAL_FOLDERS) {
    return buckets;
  }
  const fallbackName = BOOKMARK_LENS_FALLBACK_NAME[language] ?? BOOKMARK_LENS_FALLBACK_NAME.en;
  const mergeSet = new Set(singletonIndices.slice(MAX_SINGLETON_VIRTUAL_FOLDERS - 1));
  const mergedIds: string[] = [];
  const remaining: BookmarkFolderBucket[] = [];
  for (let i = 0; i < buckets.length; i++) {
    if (mergeSet.has(i)) mergedIds.push(...buckets[i]!.itemIds);
    else remaining.push(buckets[i]!);
  }
  const existingFallback = remaining.find(
    b => !b.parentFolderId && b.name.toLowerCase() === fallbackName.toLowerCase(),
  );
  if (existingFallback) existingFallback.itemIds.push(...mergedIds);
  else remaining.push({ name: fallbackName, itemIds: mergedIds });
  return remaining;
}

export async function generateBookmarkLens(
  config: AiConfig,
  input: {
    scopeKey: string;
    items: AiBookmarkLensItemInput[];
    folders: AiBookmarkLensFolderInput[];
    language: Language;
    reusableFolders?: readonly string[];
    signal?: AbortSignal;
  },
): Promise<AiBookmarkLensPlan> {
  if (!isAiConfigReady(config)) {
    throw new AiError('AI_NOT_CONFIGURED', 'AI provider is not configured');
  }
  const normalized = normalizeAiConfig(config);
  const fingerprint = computeBookmarkLensFingerprint(input.items, input.folders, input.language);
  const structureFingerprint = computeBookmarkLensStructureFingerprint(input.folders, input.language);

  if (input.items.length === 0) {
    return {
      scopeKey: input.scopeKey,
      fingerprint,
      structureFingerprint,
      language: input.language,
      generatedAt: Date.now(),
      existingAssignments: {},
      virtualFolders: [],
    };
  }

  const provider = createAiProvider(normalized);
  const targetItems = input.items.slice(0, MAX_BOOKMARK_LENS_ITEMS);
  const itemById = new Map(targetItems.map(item => [item.id, item]));
  const validItemIds = new Set(targetItems.map(item => item.id));
  const folderById = new Map(input.folders.map(folder => [folder.id, folder]));
  const folderByLower = new Map<string, AiBookmarkLensFolderInput>();
  for (const folder of input.folders) {
    const titleKey = folder.title.trim().toLowerCase();
    const pathKey = folder.path.trim().toLowerCase();
    if (pathKey && !folderByLower.has(pathKey)) folderByLower.set(pathKey, folder);
    if (titleKey && !folderByLower.has(titleKey)) folderByLower.set(titleKey, folder);
  }

  const assignedIds = new Set<string>();
  const existingAssignments: Record<string, string> = {};
  const folderBuckets = new Map<string, BookmarkFolderBucket>();

  const runChunk = async (chunkItems: AiBookmarkLensItemInput[], depth = 0, signal?: AbortSignal): Promise<void> => {
    if (signal?.aborted) {
      throw new AiError('AI_TIMEOUT', 'AI request aborted');
    }
    const reusable = Array.from(new Set([
      ...(input.reusableFolders ?? []),
      ...[...folderBuckets.values()].map(b => b.name),
    ]));
    const { messages, itemAliasMap, folderAliasMap } = buildBookmarkLensMessages(
      chunkItems, input.folders, input.language, reusable,
    );

    const requestChunk = async (extraPrompt?: string, temperature = 0.2) => {
      const raw = await provider.complete({
        messages: extraPrompt ? [...messages, { role: 'user', content: extraPrompt }] : messages,
        jsonMode: true,
        maxTokens: 4_096,
        temperature,
        timeoutMs: AI_BATCH_TIMEOUT_MS,
        signal,
      });
      return parseBookmarkAssignmentsResponse(raw);
    };

    let rawAssignments: RawBookmarkAssignment[];
    try {
      rawAssignments = await requestChunk();
    } catch (error) {
      if (signal?.aborted || !(error instanceof AiError) || error.code !== 'AI_INVALID_RESPONSE') throw error;
      try {
        rawAssignments = await requestChunk(
          `Output ONLY a single minimal valid JSON object: {"assignments":[{"itemId":"I1","folderId":"F1"}]}. Write any newFolderName strictly in ${languageLabel(input.language)}. No markdown, no comments, no extra text.`,
          0,
        );
      } catch (retryError) {
        if (
          !signal?.aborted
          && retryError instanceof AiError
          && retryError.code === 'AI_INVALID_RESPONSE'
          && chunkItems.length >= 6
          && depth < 2
        ) {
          const mid = Math.ceil(chunkItems.length / 2);
          await runChunk(chunkItems.slice(0, mid), depth + 1, signal);
          await runChunk(chunkItems.slice(mid), depth + 1, signal);
          return;
        }
        throw retryError;
      }
    }

    for (const entry of rawAssignments) {
      const itemToken = normalizeToken(entry.rawItemId);
      const itemId = itemToken
        ? (itemAliasMap.get(itemToken) ?? itemAliasMap.get(itemToken.toUpperCase()) ?? itemToken)
        : '';
      if (!itemId || !validItemIds.has(itemId) || assignedIds.has(itemId)) continue;

      const folderToken = normalizeToken(entry.rawFolderId);
      const folderNameClean = cleanText(entry.rawFolderName, 60);
      const matchedFolder = (folderToken && (
        folderAliasMap.get(folderToken)
        ?? folderAliasMap.get(folderToken.toUpperCase())
        ?? folderById.get(folderToken)
        ?? folderByLower.get(folderToken.toLowerCase())
      )) || (folderNameClean ? folderByLower.get(folderNameClean.toLowerCase()) : undefined);

      const sourceItem = itemById.get(itemId);
      const sourceParentFolderId = sourceItem && folderById.has(sourceItem.parentId) ? sourceItem.parentId : undefined;

      if (matchedFolder && matchedFolder.id !== sourceParentFolderId) {
        assignedIds.add(itemId);
        existingAssignments[itemId] = matchedFolder.id;
        continue;
      }

      const newName = cleanText(entry.rawFolderName, MAX_FOLDER_NAME_CHARS);
      if (!newName || PLACEHOLDER_NAMES.has(newName.toLowerCase())) continue;
      const key = `${sourceParentFolderId ?? ''}|${newName.toLowerCase()}`;
      let bucket = folderBuckets.get(key);
      if (!bucket) {
        bucket = {
          name: newName,
          ...(sourceParentFolderId ? { parentFolderId: sourceParentFolderId } : {}),
          itemIds: [],
        };
        folderBuckets.set(key, bucket);
      }
      bucket.itemIds.push(itemId);
      assignedIds.add(itemId);
    }
  };

  const chunks: AiBookmarkLensItemInput[][] = [];
  for (let offset = 0; offset < targetItems.length; offset += LENS_BATCH_SIZE) {
    chunks.push(targetItems.slice(offset, offset + LENS_BATCH_SIZE));
  }
  await runSeededChunkPool(chunks, (chunk, signal) => runChunk(chunk, 0, signal), LENS_CHUNK_CONCURRENCY, {
    signal: input.signal,
  });

  const fallbackName = BOOKMARK_LENS_FALLBACK_NAME[input.language] ?? BOOKMARK_LENS_FALLBACK_NAME.en;
  const buckets = consolidateSingletonBookmarkBuckets([...folderBuckets.values()], input.language);

  const unassignedIds = targetItems.map(item => item.id).filter(id => !assignedIds.has(id));
  if (unassignedIds.length > 0) {
    const largestByParent = new Map<string | undefined, BookmarkFolderBucket>();
    for (const bucket of buckets) {
      const current = largestByParent.get(bucket.parentFolderId);
      if (!current || bucket.itemIds.length > current.itemIds.length) {
        largestByParent.set(bucket.parentFolderId, bucket);
      }
    }
    for (const id of unassignedIds) {
      const sourceItem = itemById.get(id);
      const sourceParentFolderId = sourceItem && folderById.has(sourceItem.parentId) ? sourceItem.parentId : undefined;
      const largest = largestByParent.get(sourceParentFolderId);
      if (largest) {
        largest.itemIds.push(id);
      } else {
        const created: BookmarkFolderBucket = {
          name: fallbackName,
          ...(sourceParentFolderId ? { parentFolderId: sourceParentFolderId } : {}),
          itemIds: [id],
        };
        buckets.push(created);
        largestByParent.set(sourceParentFolderId, created);
      }
    }
  }

  const virtualFolders: AiBookmarkLensVirtualFolder[] = buckets.map((bucket, index) => ({
    id: `ai-bm-folder-${index + 1}`,
    name: bucket.name,
    ...(bucket.parentFolderId ? { parentFolderId: bucket.parentFolderId } : {}),
    itemIds: bucket.itemIds,
  }));

  return {
    scopeKey: input.scopeKey,
    fingerprint,
    structureFingerprint,
    language: input.language,
    generatedAt: Date.now(),
    existingAssignments,
    virtualFolders,
  };
}

export async function generateBookmarkLensIncremental(
  config: AiConfig,
  input: {
    scopeKey: string;
    items: AiBookmarkLensItemInput[];
    folders: AiBookmarkLensFolderInput[];
    language: Language;
  },
  cached: AiBookmarkLensPlan | null,
): Promise<{ plan: AiBookmarkLensPlan; fromCache: boolean }> {
  const fingerprint = computeBookmarkLensFingerprint(input.items, input.folders, input.language);
  const structureFingerprint = computeBookmarkLensStructureFingerprint(input.folders, input.language);

  if (input.items.length === 0) {
    return {
      plan: {
        scopeKey: input.scopeKey,
        fingerprint,
        structureFingerprint,
        language: input.language,
        generatedAt: Date.now(),
        existingAssignments: {},
        virtualFolders: [],
      },
      fromCache: false,
    };
  }

  if (cached && cached.fingerprint === fingerprint) {
    return { plan: cached, fromCache: true };
  }

  if (cached && cached.language === input.language) {
    const currentItemById = new Map(input.items.map(item => [item.id, item]));
    const validFolderIds = new Set(input.folders.map(folder => folder.id));

    const existingAssignments: Record<string, string> = {};
    const classifiedIds = new Set<string>();
    for (const [itemId, folderId] of Object.entries(cached.existingAssignments)) {
      const liveItem = currentItemById.get(itemId);
      if (liveItem && validFolderIds.has(folderId) && folderId !== liveItem.parentId) {
        existingAssignments[itemId] = folderId;
        classifiedIds.add(itemId);
      }
    }

    const bucketMap = new Map<string, BookmarkFolderBucket>();
    for (const folder of cached.virtualFolders) {
      if (folder.parentFolderId && !validFolderIds.has(folder.parentFolderId)) continue;
      const kept = folder.itemIds.filter(id => {
        if (classifiedIds.has(id)) return false;
        const liveItem = currentItemById.get(id);
        if (!liveItem) return false;
        const sourceParentFolderId = validFolderIds.has(liveItem.parentId) ? liveItem.parentId : undefined;
        return sourceParentFolderId === folder.parentFolderId;
      });
      if (!kept.length) continue;
      for (const id of kept) classifiedIds.add(id);
      const key = `${folder.parentFolderId ?? ''}|${folder.name.trim().toLowerCase()}`;
      const existing = bucketMap.get(key);
      if (existing) existing.itemIds.push(...kept);
      else bucketMap.set(key, {
        name: folder.name,
        ...(folder.parentFolderId ? { parentFolderId: folder.parentFolderId } : {}),
        itemIds: [...kept],
      });
    }

    const deltaItems = input.items.filter(item => !classifiedIds.has(item.id));
    if (deltaItems.length === 0) {
      const pruned: AiBookmarkLensPlan = {
        scopeKey: input.scopeKey,
        fingerprint,
        structureFingerprint,
        language: input.language,
        generatedAt: Date.now(),
        existingAssignments,
        virtualFolders: [...bucketMap.values()].map((b, i) => ({
          id: `ai-bm-folder-${i + 1}`,
          name: b.name,
          ...(b.parentFolderId ? { parentFolderId: b.parentFolderId } : {}),
          itemIds: b.itemIds,
        })),
      };
      return { plan: pruned, fromCache: true };
    }

    const delta = await generateBookmarkLens(config, {
      scopeKey: input.scopeKey,
      items: deltaItems,
      folders: input.folders,
      language: input.language,
      reusableFolders: [...bucketMap.values()].map(b => b.name),
    });

    for (const [itemId, folderId] of Object.entries(delta.existingAssignments)) {
      existingAssignments[itemId] = folderId;
    }
    for (const folder of delta.virtualFolders) {
      const key = `${folder.parentFolderId ?? ''}|${folder.name.trim().toLowerCase()}`;
      const existing = bucketMap.get(key);
      if (existing) existing.itemIds.push(...folder.itemIds);
      else bucketMap.set(key, {
        name: folder.name,
        ...(folder.parentFolderId ? { parentFolderId: folder.parentFolderId } : {}),
        itemIds: [...folder.itemIds],
      });
    }

    const consolidatedBuckets = consolidateSingletonBookmarkBuckets([...bucketMap.values()], input.language);

    return {
      plan: {
        scopeKey: input.scopeKey,
        fingerprint,
        structureFingerprint,
        language: input.language,
        generatedAt: Date.now(),
        existingAssignments,
        virtualFolders: consolidatedBuckets.map((b, i) => ({
          id: `ai-bm-folder-${i + 1}`,
          name: b.name,
          ...(b.parentFolderId ? { parentFolderId: b.parentFolderId } : {}),
          itemIds: b.itemIds,
        })),
      },
      fromCache: false,
    };
  }

  const plan = await generateBookmarkLens(config, input);
  return { plan, fromCache: false };
}

function decodeBookmarkLensPlan(raw: unknown): AiBookmarkLensPlan | null {
  const row = asRecord(raw);
  if (!row) return null;
  const scopeKey = typeof row.scopeKey === 'string' ? row.scopeKey : '';
  const fingerprint = typeof row.fingerprint === 'string' ? row.fingerprint : '';
  const structureFingerprint = typeof row.structureFingerprint === 'string' ? row.structureFingerprint : undefined;
  const generatedAt = typeof row.generatedAt === 'number' && Number.isFinite(row.generatedAt) && row.generatedAt > 0
    ? row.generatedAt : null;
  const rawExisting = asRecord(row.existingAssignments);
  if (!scopeKey || !fingerprint || generatedAt === null || !rawExisting || !Array.isArray(row.virtualFolders)) {
    return null;
  }

  const existingAssignments: Record<string, string> = {};
  for (const [itemId, folderId] of Object.entries(rawExisting)) {
    if (typeof folderId !== 'string' || !itemId || !folderId) return null;
    existingAssignments[itemId] = folderId;
  }

  const virtualFolders: AiBookmarkLensVirtualFolder[] = [];
  for (const entry of row.virtualFolders) {
    const rec = asRecord(entry);
    if (!rec || typeof rec.id !== 'string' || typeof rec.name !== 'string' || !Array.isArray(rec.itemIds)) {
      return null;
    }
    const parentFolderId = typeof rec.parentFolderId === 'string' && rec.parentFolderId ? rec.parentFolderId : undefined;
    virtualFolders.push({
      id: rec.id,
      name: rec.name,
      ...(parentFolderId ? { parentFolderId } : {}),
      itemIds: rec.itemIds.filter((id): id is string => typeof id === 'string' && id.length > 0),
    });
  }

  const language: Language | undefined = isSupportedLanguage(row.language) ? row.language : undefined;

  return {
    scopeKey,
    fingerprint,
    ...(structureFingerprint ? { structureFingerprint } : {}),
    ...(language ? { language } : {}),
    generatedAt,
    existingAssignments,
    virtualFolders,
  };
}

async function readBookmarkLensCacheMap(): Promise<Record<string, AiBookmarkLensPlan>> {
  const raw = await readJsonLocalHandle<unknown>(AI_BOOKMARK_LENS_CACHE_HANDLE_ID);
  const record = asRecord(raw);
  if (!record) return {};
  const map: Record<string, AiBookmarkLensPlan> = {};
  for (const [key, value] of Object.entries(record)) {
    const plan = decodeBookmarkLensPlan(value);
    if (plan && plan.scopeKey === key) map[key] = plan;
  }
  return map;
}

export async function getCachedBookmarkLens(scopeKey: string, fingerprint: string): Promise<AiBookmarkLensPlan | null> {
  if (!scopeKey || !fingerprint) return null;
  const map = await readBookmarkLensCacheMap();
  const cached = map[scopeKey];
  return cached && cached.fingerprint === fingerprint ? cached : null;
}

export async function getLatestCachedBookmarkLens(scopeKey: string): Promise<AiBookmarkLensPlan | null> {
  if (!scopeKey) return null;
  const map = await readBookmarkLensCacheMap();
  return map[scopeKey] ?? null;
}

export async function saveCachedBookmarkLens(plan: AiBookmarkLensPlan): Promise<void> {
  if (!plan.scopeKey || !plan.fingerprint) return;
  const map = await readBookmarkLensCacheMap();
  map[plan.scopeKey] = plan;
  const bounded = Object.entries(map)
    .sort(([, a], [, b]) => b.generatedAt - a.generatedAt)
    .slice(0, MAX_CACHED_SCOPES);
  await writeJsonLocalHandle(AI_BOOKMARK_LENS_CACHE_HANDLE_ID, Object.fromEntries(bounded));
}

export async function clearCachedBookmarkLens(scopeKey?: string): Promise<void> {
  if (!scopeKey) {
    await deleteLocalHandle(AI_BOOKMARK_LENS_CACHE_HANDLE_ID);
    return;
  }
  const map = await readBookmarkLensCacheMap();
  if (scopeKey in map) {
    delete map[scopeKey];
    await writeJsonLocalHandle(AI_BOOKMARK_LENS_CACHE_HANDLE_ID, map);
  }
}

export async function getAiBookmarkLensConsent(): Promise<boolean> {
  const raw = await readJsonLocalHandle<unknown>(AI_BOOKMARK_CONSENT_HANDLE_ID);
  const rec = asRecord(raw);
  return rec?.granted === true;
}

export async function setAiBookmarkLensConsent(granted: boolean): Promise<void> {
  if (!granted) {
    await deleteLocalHandle(AI_BOOKMARK_CONSENT_HANDLE_ID);
    return;
  }
  await writeJsonLocalHandle(AI_BOOKMARK_CONSENT_HANDLE_ID, { granted: true, grantedAt: Date.now() });
}

export async function clearAiBookmarkLensConsent(): Promise<void> {
  await deleteLocalHandle(AI_BOOKMARK_CONSENT_HANDLE_ID);
}

export async function getPrivateBookmarkFolderIds(): Promise<string[]> {
  const raw = await readJsonLocalHandle<unknown>(AI_PRIVATE_BOOKMARK_FOLDERS_HANDLE_ID);
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.filter((id): id is string => typeof id === 'string' && id.trim().length > 0))];
}

export async function setPrivateBookmarkFolder(folderId: string, isPrivate: boolean): Promise<string[]> {
  const trimmed = folderId.trim();
  const current = await getPrivateBookmarkFolderIds();
  if (!trimmed) return current;
  const set = new Set(current);
  if (isPrivate) set.add(trimmed);
  else set.delete(trimmed);
  const next = [...set];
  if (next.length === 0) await deleteLocalHandle(AI_PRIVATE_BOOKMARK_FOLDERS_HANDLE_ID);
  else await writeJsonLocalHandle(AI_PRIVATE_BOOKMARK_FOLDERS_HANDLE_ID, next);
  return next;
}

/**
 * Organizes all bookmarks inside a single user-selected folder (Classic Mode)
 * into existing direct subfolders or clean newly proposed subfolders.
 */
export async function planSingleFolderBookmarkOrganization(
  config: AiConfig,
  input: {
    folderId: string;
    folderTitle: string;
    bookmarks: AiFolderBookmarkInput[];
    existingSubfolders: AiFolderSubfolderInput[];
    language: Language;
  },
): Promise<AiFolderOrganizePlan> {
  if (!isAiConfigReady(config)) {
    throw new AiError('AI_NOT_CONFIGURED', 'AI provider is not configured');
  }
  if (input.bookmarks.length === 0) {
    return { folderId: input.folderId, folderTitle: input.folderTitle, groups: [] };
  }

  const normalized = normalizeAiConfig(config);
  const provider = createAiProvider(normalized);
  const targetBookmarks = input.bookmarks.slice(0, MAX_SINGLE_FOLDER_AI_ITEMS);
  const validIds = new Set(targetBookmarks.map(b => b.id));
  const subById = new Map(input.existingSubfolders.map(f => [f.id, f]));
  const subByLower = new Map(input.existingSubfolders.map(f => [f.title.trim().toLowerCase(), f]));

  const assigned = new Set<string>();
  const groupBuckets = new Map<string, { name: string; existingFolderId?: string; bookmarkIds: string[] }>();

  const runChunk = async (chunk: AiFolderBookmarkInput[], depth = 0, signal?: AbortSignal): Promise<void> => {
    if (signal?.aborted) {
      throw new AiError('AI_TIMEOUT', 'AI request aborted');
    }
    const itemAliasMap = new Map<string, string>();
    const folderAliasMap = new Map<string, AiFolderSubfolderInput>();
    const reusableFolders = [...groupBuckets.values()].filter(g => !g.existingFolderId).map(g => g.name);

    const payload = {
      parentFolder: cleanText(input.folderTitle, 60),
      existingSubfolders: input.existingSubfolders.slice(0, 40).map((sub, i) => {
        const alias = `F${i + 1}`;
        folderAliasMap.set(alias, sub);
        return { id: alias, name: cleanText(sub.title, 40) };
      }),
      ...(reusableFolders.length > 0 ? { reusableFolders } : {}),
      items: chunk.map((bm, i) => {
        const alias = `I${i + 1}`;
        itemAliasMap.set(alias, bm.id);
        return {
          id: alias,
          title: cleanText(bm.title, 120),
          url: compactUrl(bm.url),
          ...(bm.subfolderPath ? { currentSubfolder: cleanText(bm.subfolderPath, 40) } : {}),
        };
      }),
    };

    const example = LANGUAGE_EXAMPLE_NAMES[input.language] ?? LANGUAGE_EXAMPLE_NAMES.en;
    const messages: AiChatMessage[] = [
      {
        role: 'system',
        content: [
          buildLanguageRule(input.language, 'every newFolderName'),
          `You reorganize bookmarks inside the browser folder "${cleanText(input.folderTitle, 40)}" into clear subfolders in ${languageLabel(input.language)}.`,
          `Prefer existing subfolders ("F1".."Fm") via "folderId": "F#" when they fit cleanly. Otherwise propose cohesive new subfolder names via "newFolderName" (<= 24 chars, strictly in ${languageLabel(input.language)}, prefer names in "reusableFolders", aim for 2-5 broad subfolders total, avoid fragmenting into single-item folders).`,
          'Classify EVERY provided item ("I1".."In").',
          `Return ONLY a single compact valid JSON object with NO markdown fences, NO commentary, and NO null/reason fields: {"assignments":[{"itemId":"I1","folderId":"F1"},{"itemId":"I2","newFolderName":"${example.subfolder}"}]}.`,
        ].join(' '),
      },
      { role: 'user', content: JSON.stringify({ outputLanguage: languageLabel(input.language), ...payload }) },
    ];

    const requestChunk = async (extraPrompt?: string, temperature = 0.2) => {
      const raw = await provider.complete({
        messages: extraPrompt ? [...messages, { role: 'user', content: extraPrompt }] : messages,
        jsonMode: true,
        maxTokens: 4_096,
        temperature,
        timeoutMs: AI_BATCH_TIMEOUT_MS,
        signal,
      });
      return parseBookmarkAssignmentsResponse(raw);
    };

    let rawAssignments: RawBookmarkAssignment[];
    try {
      rawAssignments = await requestChunk();
    } catch (error) {
      if (signal?.aborted || !(error instanceof AiError) || error.code !== 'AI_INVALID_RESPONSE') throw error;
      try {
        rawAssignments = await requestChunk(
          `Output ONLY a single minimal valid JSON object: {"assignments":[{"itemId":"I1","newFolderName":"${example.subfolder}"}]}. Write every newFolderName strictly in ${languageLabel(input.language)}. No markdown or extra text.`,
          0,
        );
      } catch (retryError) {
        if (
          !signal?.aborted
          && retryError instanceof AiError
          && retryError.code === 'AI_INVALID_RESPONSE'
          && chunk.length >= 6
          && depth < 2
        ) {
          const mid = Math.ceil(chunk.length / 2);
          await runChunk(chunk.slice(0, mid), depth + 1, signal);
          await runChunk(chunk.slice(mid), depth + 1, signal);
          return;
        }
        throw retryError;
      }
    }

    for (const entry of rawAssignments) {
      const itemToken = normalizeToken(entry.rawItemId);
      const itemId = itemToken
        ? (itemAliasMap.get(itemToken) ?? itemAliasMap.get(itemToken.toUpperCase()) ?? itemToken)
        : '';
      if (!itemId || !validIds.has(itemId) || assigned.has(itemId)) continue;

      const folderToken = normalizeToken(entry.rawFolderId);
      const folderNameClean = cleanText(entry.rawFolderName, MAX_FOLDER_NAME_CHARS);
      const matchedSub = (folderToken && (
        folderAliasMap.get(folderToken)
        ?? folderAliasMap.get(folderToken.toUpperCase())
        ?? subById.get(folderToken)
        ?? subByLower.get(folderToken.toLowerCase())
      )) || (folderNameClean ? subByLower.get(folderNameClean.toLowerCase()) : undefined);

      if (matchedSub) {
        const key = `existing:${matchedSub.id}`;
        let bucket = groupBuckets.get(key);
        if (!bucket) {
          bucket = { name: matchedSub.title, existingFolderId: matchedSub.id, bookmarkIds: [] };
          groupBuckets.set(key, bucket);
        }
        bucket.bookmarkIds.push(itemId);
        assigned.add(itemId);
        continue;
      }

      if (!folderNameClean || PLACEHOLDER_NAMES.has(folderNameClean.toLowerCase())) continue;
      const key = `new:${folderNameClean.toLowerCase()}`;
      let bucket = groupBuckets.get(key);
      if (!bucket) {
        bucket = { name: folderNameClean, bookmarkIds: [] };
        groupBuckets.set(key, bucket);
      }
      bucket.bookmarkIds.push(itemId);
      assigned.add(itemId);
    }
  };

  const chunks: AiFolderBookmarkInput[][] = [];
  for (let offset = 0; offset < targetBookmarks.length; offset += LENS_BATCH_SIZE) {
    chunks.push(targetBookmarks.slice(offset, offset + LENS_BATCH_SIZE));
  }
  await runSeededChunkPool(chunks, (chunk, signal) => runChunk(chunk, 0, signal), LENS_CHUNK_CONCURRENCY);

  const unassignedIds = targetBookmarks.map(b => b.id).filter(id => !assigned.has(id));
  if (unassignedIds.length > 0) {
    const fallbackName = FOLDER_ORGANIZE_FALLBACK_NAME[input.language] ?? FOLDER_ORGANIZE_FALLBACK_NAME.en;
    const fallbackKey = `new:${fallbackName.toLowerCase()}`;
    const existingFallback = groupBuckets.get(fallbackKey);
    if (existingFallback) existingFallback.bookmarkIds.push(...unassignedIds);
    else groupBuckets.set(fallbackKey, { name: fallbackName, bookmarkIds: unassignedIds });
  }

  const groups: AiFolderOrganizeGroup[] = [...groupBuckets.entries()].map(([key, bucket]) => ({
    key,
    name: bucket.name,
    ...(bucket.existingFolderId ? { existingFolderId: bucket.existingFolderId } : {}),
    bookmarkIds: bucket.bookmarkIds,
  }));

  return { folderId: input.folderId, folderTitle: input.folderTitle, groups };
}
