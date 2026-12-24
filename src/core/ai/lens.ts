import { deleteLocalHandle, readJsonLocalHandle, writeJsonLocalHandle } from '../db/clock';
import { isSupportedLanguage, type Language } from '../db/types';
import { asRecord, compareCodeUnits, webUrl } from '../sync/shared';
import { buildLanguageRule, LANGUAGE_EXAMPLE_NAMES, languageLabel, parseJsonArrayOfObjects, parseJsonPayload } from './prompts';
import { createAiProvider, isAiConfigReady, normalizeAiConfig } from './provider';
import {
  AI_BATCH_TIMEOUT_MS,
  AiError,
  type AiBoardLensGroupInput,
  type AiBoardLensItemInput,
  type AiBoardLensItemNote,
  type AiBoardLensPlan,
  type AiBoardLensProjectInput,
  type AiBoardLensVirtualFolder,
  type AiBoardLensVirtualGroup,
  type AiChatMessage,
  type AiConfig,
  type AiProjectGroupMove,
  type AiProjectGroupPlan,
} from './types';

export const AI_BOARD_LENS_CACHE_HANDLE_ID = 'ai-board-lens-cache';
export const AI_PRIVATE_PROJECTS_HANDLE_ID = 'ai-private-projects';
export const MAX_BOARD_LENS_ITEMS = 120;
export const LENS_BATCH_SIZE = 20;
export const LENS_CHUNK_CONCURRENCY = 3;

const MAX_CACHED_SCOPES = 16;
const MAX_FOLDER_NAME_CHARS = 24;
const MAX_GROUP_NAME_CHARS = 18;
const MAX_REASON_CHARS = 160;
const MAX_SUMMARY_CHARS = 220;
const MAX_SINGLETON_VIRTUAL_FOLDERS = 5;
const MIN_VIRTUAL_GROUP_ITEMS = 2;
const MAX_VIRTUAL_GROUPS_PER_PROJECT = 4;

const PLACEHOLDER_FOLDER_NAMES = new Set([
  'null',
  'none',
  'nil',
  'n/a',
  'na',
  'undefined',
  'new',
]);

const BOARD_LENS_FALLBACK: Record<Language, { name: string; reason: string }> = {
  'zh-CN': { name: '其他项目', reason: '其余暂未归入具体项目的页面' },
  en: { name: 'Other Projects', reason: 'Remaining pages grouped into a general project folder' },
  ja: { name: 'その他のプロジェクト', reason: '特定のプロジェクトに属さないページ' },
  es: { name: 'Otros proyectos', reason: 'Páginas restantes agrupadas en una carpeta general' },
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

export function computeBoardLensStructureFingerprint(
  projects: ReadonlyArray<Pick<AiBoardLensProjectInput, 'id' | 'name' | 'groups'>>,
  language: Language,
): string {
  const sortedProjects = [...projects].sort((a, b) => compareCodeUnits(a.id, b.id));
  const serialized = [
    `lang:${language}`,
    'projects:',
    ...sortedProjects.map(project => {
      const groups = [...(project.groups ?? [])]
        .sort((a, b) => compareCodeUnits(a.id, b.id))
        .map(group => `${group.id}:${group.name.trim()}`)
        .join(',');
      return groups ? `${project.id}|${project.name.trim()}|[${groups}]` : `${project.id}|${project.name.trim()}`;
    }),
  ].join('\n');
  return fnv1aDualHex(serialized);
}

export function computeBoardLensFingerprint(
  items: ReadonlyArray<Pick<AiBoardLensItemInput, 'id' | 'title' | 'updatedAt'> & { projectId?: string | null }>,
  projects: ReadonlyArray<Pick<AiBoardLensProjectInput, 'id' | 'name' | 'groups'>>,
  language: Language,
): string {
  const sortedItems = [...items].sort((a, b) => compareCodeUnits(a.id, b.id));
  const sortedProjects = [...projects].sort((a, b) => compareCodeUnits(a.id, b.id));
  const serialized = [
    `lang:${language}`,
    'projects:',
    ...sortedProjects.map(project => {
      const groups = [...(project.groups ?? [])]
        .sort((a, b) => compareCodeUnits(a.id, b.id))
        .map(group => `${group.id}:${group.name.trim()}`)
        .join(',');
      return groups ? `${project.id}|${project.name.trim()}|[${groups}]` : `${project.id}|${project.name.trim()}`;
    }),
    'items:',
    ...sortedItems.map(item => (item.projectId ? `${item.id}|${item.title.trim()}|${item.projectId}` : `${item.id}|${item.title.trim()}`)),
  ].join('\n');
  return fnv1aDualHex(serialized);
}

function compactLensUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  const parsed = webUrl(trimmed);
  if (!parsed) return trimmed.slice(0, 120);
  const path = parsed.pathname === '/' ? '' : parsed.pathname;
  return `${parsed.hostname.replace(/^www\./, '')}${path}`.slice(0, 120);
}

export function buildBoardLensMessages(
  items: AiBoardLensItemInput[],
  projects: AiBoardLensProjectInput[],
  language: Language,
  options?: { reusableFolders?: readonly string[]; reusableGroupsByProject?: ReadonlyMap<string, readonly string[]> },
): {
  messages: AiChatMessage[];
  itemAliasMap: Map<string, string>;
  projectAliasMap: Map<string, AiBoardLensProjectInput>;
  groupAliasMap: Map<string, { id: string; projectId: string; name: string }>;
} {
  const itemAliasMap = new Map<string, string>();
  const projectAliasMap = new Map<string, AiBoardLensProjectInput>();
  const projectIdToAlias = new Map<string, string>();
  const groupAliasMap = new Map<string, { id: string; projectId: string; name: string }>();
  let nextGroupIdx = 1;
  const reusableFolders = (options?.reusableFolders ?? [])
    .map(name => cleanText(name, MAX_FOLDER_NAME_CHARS))
    .filter(Boolean);

  const example = LANGUAGE_EXAMPLE_NAMES[language] ?? LANGUAGE_EXAMPLE_NAMES.en;
  const payload = {
    outputLanguage: languageLabel(language),
    projects: projects.map((project, index) => {
      const alias = `P${index + 1}`;
      projectAliasMap.set(alias, project);
      projectIdToAlias.set(project.id, alias);
      const groups = (project.groups ?? [])
        .filter(group => Boolean(group.id && group.name.trim()))
        .map(group => {
          const groupAlias = `G${nextGroupIdx++}`;
          groupAliasMap.set(groupAlias, { id: group.id, projectId: project.id, name: group.name.trim() });
          return { id: groupAlias, name: cleanText(group.name, 40) };
        });
      const reusableGroups = (options?.reusableGroupsByProject?.get(project.id) ?? [])
        .map(name => cleanText(name, MAX_GROUP_NAME_CHARS))
        .filter(Boolean);
      return {
        id: alias,
        name: cleanText(project.name, 60),
        ...(project.description ? { description: cleanText(project.description, 100) } : {}),
        ...(groups.length > 0 ? { groups } : {}),
        ...(reusableGroups.length > 0 ? { reusableGroups } : {}),
      };
    }),
    ...(reusableFolders.length > 0 ? { reusableFolders } : {}),
    items: items.slice(0, MAX_BOARD_LENS_ITEMS).map((item, index) => {
      const alias = `I${index + 1}`;
      itemAliasMap.set(alias, item.id);
      const summary = cleanText(item.summary, 120);
      const currentProject = item.projectId ? projectIdToAlias.get(item.projectId) : undefined;
      return {
        id: alias,
        title: cleanText(item.title, 120),
        url: compactLensUrl(item.url),
        ...(summary ? { summary } : {}),
        ...(currentProject ? { currentProject } : {}),
      };
    }),
  };

  const messages: AiChatMessage[] = [
    {
      role: 'system',
      content: [
        buildLanguageRule(language, 'every newFolderName and newGroupName'),
        `You organize DotMark cards by project and sub-group in ${languageLabel(language)}.`,
        'Locked project items: if an item has "currentProject": "P#", it ALREADY belongs to that project — keep "projectId": "P#" and NEVER move it to another project or "newFolderName". Only classify it into a sub-group of "P#" if appropriate.',
        `Unsorted items (no "currentProject"): Priority 1 — Existing projects first: if an item fits any existing project ("P1".."Pm"), set "projectId": "P#" and omit "newFolderName". Priority 2 — Anti-fragmentation new folders: ONLY when an unsorted item cannot fit any existing project, omit "projectId"/"groupId"/"newGroupName" and set a broad, reusable "newFolderName" (<= 24 chars) strictly in ${languageLabel(language)}. Prefer names from "reusableFolders"; merge loosely related unmatched items into 1-3 broad folders.`,
        `Sub-groups inside existing projects: (1) Existing sub-groups first — if that project defines "groups" ("G1".."Gk") AND the item clearly fits one, set "groupId": "G#". (2) Strict virtual sub-groups — ONLY when at least 2 ungrouped items in the SAME project share a clear, cohesive, distinct sub-topic that does NOT fit any existing group, set "newGroupName" (<= 18 chars, strictly in ${languageLabel(language)}, prefer "reusableGroups", max 3-4 broad groups per project). NEVER create single-item or vague sub-groups; if an item does not clearly belong to a real or strong multi-item sub-group, omit both "groupId" and "newGroupName" so it stays ungrouped.`,
        '100% coverage: classify EVERY provided item ("I1".."In"). Never invent item IDs.',
        `Return ONLY a single compact valid JSON object with NO markdown fences, NO commentary, and NO reason/null fields: {"assignments":[{"itemId":"I1","projectId":"P1","groupId":"G1"},{"itemId":"I2","projectId":"P1","newGroupName":"${example.subtopic}"},{"itemId":"I3","newFolderName":"${example.folder}"}]}.`,
      ].join(' '),
    },
    {
      role: 'user',
      content: JSON.stringify(payload),
    },
  ];

  return { messages, itemAliasMap, projectAliasMap, groupAliasMap };
}

interface NormalizedRawAssignment {
  rawItemId: unknown;
  rawProjectId: unknown;
  rawGroupId: unknown;
  rawGroupName: unknown;
  rawNewGroupName: unknown;
  rawFolderName: unknown;
  reason: string;
  summary: string;
}

function extractMapAssignments(recordMap: Record<string, unknown>): NormalizedRawAssignment[] | null {
  const out: NormalizedRawAssignment[] = [];
  for (const [key, value] of Object.entries(recordMap)) {
    if (typeof value === 'string') {
      out.push({
        rawItemId: key,
        rawProjectId: value,
        rawGroupId: undefined,
        rawGroupName: undefined,
        rawNewGroupName: undefined,
        rawFolderName: value,
        reason: '',
        summary: '',
      });
      continue;
    }
    const record = asRecord(value);
    if (!record) continue;
    out.push({
      rawItemId: record.itemId ?? key,
      rawProjectId: record.projectId ?? record.toProjectId,
      rawGroupId: record.groupId ?? record.toGroupId,
      rawGroupName: record.groupName ?? record.toGroupName,
      rawNewGroupName: record.newGroupName,
      rawFolderName: record.newFolderName ?? record.folderName ?? record.toProjectName,
      reason: cleanText(record.reason, MAX_REASON_CHARS),
      summary: cleanText(record.summary, MAX_SUMMARY_CHARS),
    });
  }
  return out.length > 0 ? out : null;
}

function extractRawAssignments(parsed: Record<string, unknown>): NormalizedRawAssignment[] | null {
  if (Array.isArray(parsed.assignments)) {
    const out: NormalizedRawAssignment[] = [];
    for (const entry of parsed.assignments) {
      const record = asRecord(entry);
      if (!record) continue;
      out.push({
        rawItemId: record.itemId,
        rawProjectId: record.projectId ?? record.toProjectId,
        rawGroupId: record.groupId ?? record.toGroupId,
        rawGroupName: record.groupName ?? record.toGroupName,
        rawNewGroupName: record.newGroupName,
        rawFolderName: record.newFolderName ?? record.folderName ?? record.toProjectName,
        reason: cleanText(record.reason, MAX_REASON_CHARS),
        summary: cleanText(record.summary, MAX_SUMMARY_CHARS),
      });
    }
    return out;
  }

  const assignmentsMap = asRecord(parsed.assignments);
  if (assignmentsMap) {
    const mapped = extractMapAssignments(assignmentsMap);
    if (mapped) return mapped;
  }

  if (Array.isArray(parsed.moves)) {
    const out: NormalizedRawAssignment[] = [];
    for (const entry of parsed.moves) {
      const record = asRecord(entry);
      if (!record) continue;
      out.push({
        rawItemId: record.itemId,
        rawProjectId: record.toProjectId ?? record.projectId,
        rawGroupId: record.toGroupId ?? record.groupId,
        rawGroupName: record.toGroupName ?? record.groupName,
        rawNewGroupName: record.newGroupName,
        rawFolderName: record.toProjectName ?? record.newFolderName ?? record.folderName,
        reason: cleanText(record.reason, MAX_REASON_CHARS),
        summary: cleanText(record.summary, MAX_SUMMARY_CHARS),
      });
    }
    return out;
  }

  if (Array.isArray(parsed.groups)) {
    const out: NormalizedRawAssignment[] = [];
    for (const entry of parsed.groups) {
      const record = asRecord(entry);
      if (!record || !Array.isArray(record.itemIds)) continue;
      const groupName = record.name ?? record.title;
      const groupReason = cleanText(record.reason, MAX_REASON_CHARS);
      for (const rawItemId of record.itemIds) {
        out.push({
          rawItemId,
          rawProjectId: record.projectId,
          rawGroupId: record.groupId,
          rawGroupName: record.groupName,
          rawNewGroupName: record.newGroupName,
          rawFolderName: groupName,
          reason: groupReason,
          summary: '',
        });
      }
    }
    return out;
  }

  const aliasKeys = Object.keys(parsed).filter(key => /^\[?I\d+\]?$/i.test(key.trim()));
  if (aliasKeys.length > 0) {
    const subset: Record<string, unknown> = {};
    for (const key of aliasKeys) subset[key] = parsed[key];
    const mapped = extractMapAssignments(subset);
    if (mapped) return mapped;
  }

  return null;
}

function parseLensResponse(raw: string): { parsed: Record<string, unknown>; rawAssignments: NormalizedRawAssignment[] } {
  let primaryError: unknown;
  try {
    const parsed = parseJsonPayload<Record<string, unknown>>(raw);
    const rawAssignments = extractRawAssignments(parsed);
    if (rawAssignments) return { parsed, rawAssignments };
  } catch (error) {
    primaryError = error;
  }

  // Fallback for models returning a top-level JSON array or NDJSON of assignment objects.
  const arrayEntries = parseJsonArrayOfObjects(raw);
  if (arrayEntries) {
    const wrapped: Record<string, unknown> = { assignments: arrayEntries };
    const rawAssignments = extractRawAssignments(wrapped);
    if (rawAssignments && rawAssignments.some(entry => entry.rawItemId !== undefined)) {
      return { parsed: wrapped, rawAssignments };
    }
  }

  if (primaryError instanceof AiError) throw primaryError;
  throw new AiError('AI_INVALID_RESPONSE', 'Board lens response is missing assignments array');
}

function parseFolderReasons(rawFolderReasons: unknown): Map<string, string> {
  const reasons = new Map<string, string>();
  if (Array.isArray(rawFolderReasons)) {
    for (const entry of rawFolderReasons) {
      const record = asRecord(entry);
      const name = cleanText(record?.name, MAX_FOLDER_NAME_CHARS);
      const reason = cleanText(record?.reason, MAX_REASON_CHARS);
      if (name && reason) {
        const key = name.toLowerCase();
        if (!reasons.has(key)) reasons.set(key, reason);
      }
    }
    return reasons;
  }

  const recordMap = asRecord(rawFolderReasons);
  if (recordMap) {
    for (const [rawName, rawReason] of Object.entries(recordMap)) {
      const name = cleanText(rawName, MAX_FOLDER_NAME_CHARS);
      const reason = cleanText(rawReason, MAX_REASON_CHARS);
      if (name && reason) {
        const key = name.toLowerCase();
        if (!reasons.has(key)) reasons.set(key, reason);
      }
    }
  }

  return reasons;
}

function parseItemNotes(
  rawNotes: unknown,
  resolveItemId: (raw: unknown) => string | null,
): Record<string, AiBoardLensItemNote> {
  const notes: Record<string, AiBoardLensItemNote> = {};

  if (Array.isArray(rawNotes)) {
    for (const entry of rawNotes) {
      const record = asRecord(entry);
      const itemId = resolveItemId(record?.itemId);
      if (!itemId) continue;
      const summary = cleanText(record?.summary, MAX_SUMMARY_CHARS);
      const reason = cleanText(record?.reason, MAX_REASON_CHARS);
      if (!summary && !reason) continue;
      notes[itemId] = {
        ...(summary ? { summary } : {}),
        ...(reason ? { reason } : {}),
      };
    }
    return notes;
  }

  const recordMap = asRecord(rawNotes);
  if (recordMap) {
    for (const [rawId, entry] of Object.entries(recordMap)) {
      const itemId = resolveItemId(rawId);
      if (!itemId) continue;
      const record = asRecord(entry);
      const summary = cleanText(record?.summary, MAX_SUMMARY_CHARS);
      const reason = cleanText(record?.reason, MAX_REASON_CHARS);
      if (!summary && !reason) continue;
      notes[itemId] = {
        ...(summary ? { summary } : {}),
        ...(reason ? { reason } : {}),
      };
    }
  }

  return notes;
}

interface FolderBucket {
  name: string;
  reason: string;
  itemIds: string[];
}

/** Runs the first chunk sequentially to seed reusable folder names (unless seedFirst=false), then fans out remaining chunks with bounded concurrency and aborts siblings on failure. */
export async function runSeededChunkPool<T>(
  chunks: readonly T[],
  worker: (chunk: T, signal: AbortSignal) => Promise<void>,
  concurrency = LENS_CHUNK_CONCURRENCY,
  options?: { seedFirst?: boolean; signal?: AbortSignal },
): Promise<void> {
  if (chunks.length === 0) return;
  const controller = new AbortController();
  const externalSignal = options?.signal;
  if (externalSignal?.aborted) {
    throw new AiError('AI_TIMEOUT', 'AI request aborted');
  }
  const onExternalAbort = () => controller.abort();
  externalSignal?.addEventListener('abort', onExternalAbort, { once: true });

  let failed = false;
  const runOne = async (chunk: T) => {
    if (failed || controller.signal.aborted) {
      throw new AiError('AI_TIMEOUT', 'AI request aborted');
    }
    try {
      await worker(chunk, controller.signal);
    } catch (err) {
      failed = true;
      controller.abort();
      throw err;
    }
  };

  try {
    const seedFirst = options?.seedFirst !== false;
    let nextIdx = 0;
    if (seedFirst) {
      await runOne(chunks[0]!);
      if (chunks.length === 1) return;
      nextIdx = 1;
    }
    const remaining = chunks.length - nextIdx;
    const slots = Math.min(Math.max(1, concurrency), remaining);
    await Promise.all(Array.from({ length: slots }, async () => {
      while (!failed && !controller.signal.aborted && nextIdx < chunks.length) {
        const idx = nextIdx++;
        await runOne(chunks[idx]!);
      }
    }));
  } finally {
    externalSignal?.removeEventListener('abort', onExternalAbort);
  }
}

function consolidateSingletonFolderBuckets(buckets: FolderBucket[], language: Language): FolderBucket[] {
  const singletonIndices = buckets
    .map((bucket, index) => (bucket.itemIds.length === 1 ? index : -1))
    .filter(index => index >= 0);

  if (singletonIndices.length <= MAX_SINGLETON_VIRTUAL_FOLDERS) {
    return buckets;
  }

  const fallback = BOARD_LENS_FALLBACK[language] ?? BOARD_LENS_FALLBACK.en;
  const keepSingletons = MAX_SINGLETON_VIRTUAL_FOLDERS - 1;
  const mergeIndexSet = new Set(singletonIndices.slice(keepSingletons));
  const mergedItemIds: string[] = [];
  const remaining: FolderBucket[] = [];

  for (let i = 0; i < buckets.length; i++) {
    const bucket = buckets[i]!;
    if (mergeIndexSet.has(i)) {
      mergedItemIds.push(...bucket.itemIds);
    } else {
      remaining.push(bucket);
    }
  }

  const fallbackKey = fallback.name.toLowerCase();
  const existingFallback = remaining.find(bucket => bucket.name.toLowerCase() === fallbackKey);
  if (existingFallback) {
    existingFallback.itemIds.push(...mergedItemIds);
  } else {
    remaining.push({
      name: fallback.name,
      reason: fallback.reason,
      itemIds: mergedItemIds,
    });
  }

  return remaining;
}

interface VirtualGroupBucket {
  projectId: string;
  name: string;
  itemIds: string[];
}

function finalizeVirtualGroups(
  buckets: Iterable<VirtualGroupBucket>,
  options?: { allowSingletons?: boolean },
): AiBoardLensVirtualGroup[] {
  const minSize = options?.allowSingletons ? 1 : MIN_VIRTUAL_GROUP_ITEMS;
  const byProject = new Map<string, VirtualGroupBucket[]>();
  for (const bucket of buckets) {
    const uniqueIds = [...new Set(bucket.itemIds)];
    if (uniqueIds.length < minSize) continue;
    const list = byProject.get(bucket.projectId) ?? [];
    list.push({ ...bucket, itemIds: uniqueIds });
    byProject.set(bucket.projectId, list);
  }
  const out: AiBoardLensVirtualGroup[] = [];
  let seq = 1;
  for (const [, list] of byProject) {
    list.sort((a, b) => b.itemIds.length - a.itemIds.length);
    for (const bucket of list.slice(0, MAX_VIRTUAL_GROUPS_PER_PROJECT)) {
      out.push({
        id: `ai-group-${seq++}`,
        projectId: bucket.projectId,
        name: bucket.name,
        itemIds: bucket.itemIds,
      });
    }
  }
  return out;
}

export async function generateBoardLens(
  config: AiConfig,
  input: {
    scopeKey: string;
    items: AiBoardLensItemInput[];
    projects: AiBoardLensProjectInput[];
    language: Language;
    reusableFolders?: readonly string[];
    reusableGroupsByProject?: ReadonlyMap<string, readonly string[]>;
    allowSingletonVirtualGroups?: boolean;
    signal?: AbortSignal;
  },
): Promise<AiBoardLensPlan> {
  if (!isAiConfigReady(config)) {
    throw new AiError('AI_NOT_CONFIGURED', 'AI provider is not configured');
  }
  const normalized = normalizeAiConfig(config);

  const fingerprint = computeBoardLensFingerprint(input.items, input.projects, input.language);
  const structureFingerprint = computeBoardLensStructureFingerprint(input.projects, input.language);
  if (input.items.length === 0) {
    return {
      scopeKey: input.scopeKey,
      fingerprint,
      structureFingerprint,
      language: input.language,
      generatedAt: Date.now(),
      existingAssignments: {},
      existingGroupAssignments: {},
      projectGroupAssignments: {},
      virtualGroups: [],
      evaluatedItemIds: [],
      virtualFolders: [],
      itemNotes: {},
    };
  }

  const provider = createAiProvider(normalized);
  const targetItems = input.items.slice(0, MAX_BOARD_LENS_ITEMS);
  const itemById = new Map(targetItems.map(item => [item.id, item]));
  const validItemIds = new Set(targetItems.map(item => item.id));
  const projectById = new Map(input.projects.map(project => [project.id, project]));
  const projectByNameLower = new Map(
    input.projects.map(project => [project.name.trim().toLowerCase(), project]),
  );
  const groupMapsByProject = new Map<
    string,
    { byId: Map<string, AiBoardLensGroupInput>; byNameLower: Map<string, AiBoardLensGroupInput> }
  >();
  for (const project of input.projects) {
    if (!project.groups?.length) continue;
    groupMapsByProject.set(project.id, {
      byId: new Map(project.groups.map(g => [g.id, g])),
      byNameLower: new Map(project.groups.map(g => [g.name.trim().toLowerCase(), g])),
    });
  }

  const assignedIds = new Set<string>();
  const existingAssignments: Record<string, string> = {};
  const existingGroupAssignments: Record<string, string> = {};
  const projectGroupAssignments: Record<string, string> = {};
  const itemNotes: Record<string, AiBoardLensItemNote> = {};
  const folderBuckets = new Map<string, FolderBucket>();
  const virtualGroupBuckets = new Map<string, VirtualGroupBucket>();

  const runChunk = async (chunkItems: AiBoardLensItemInput[], depth = 0, signal?: AbortSignal): Promise<void> => {
    if (signal?.aborted) {
      throw new AiError('AI_TIMEOUT', 'AI request aborted');
    }
    const reusableFolders = Array.from(new Set([
      ...(input.reusableFolders ?? []),
      ...[...folderBuckets.values()].map(bucket => bucket.name),
    ]));
    const reusableGroupsByProject = new Map<string, string[]>();
    if (input.reusableGroupsByProject) {
      for (const [pid, names] of input.reusableGroupsByProject) {
        reusableGroupsByProject.set(pid, [...names]);
      }
    }
    for (const bucket of virtualGroupBuckets.values()) {
      const list = reusableGroupsByProject.get(bucket.projectId) ?? [];
      if (!list.includes(bucket.name)) list.push(bucket.name);
      reusableGroupsByProject.set(bucket.projectId, list);
    }

    const { messages, itemAliasMap, projectAliasMap, groupAliasMap } = buildBoardLensMessages(
      chunkItems,
      input.projects,
      input.language,
      {
        ...(reusableFolders.length > 0 ? { reusableFolders } : {}),
        ...(reusableGroupsByProject.size > 0 ? { reusableGroupsByProject } : {}),
      },
    );

    const requestLens = async (extraUserPrompt?: string, temperature = 0.2) => {
      const raw = await provider.complete({
        messages: extraUserPrompt
          ? [...messages, { role: 'user', content: extraUserPrompt }]
          : messages,
        jsonMode: true,
        maxTokens: 4_096,
        temperature,
        timeoutMs: AI_BATCH_TIMEOUT_MS,
        signal,
      });
      return parseLensResponse(raw);
    };

    let parsed: Record<string, unknown>;
    let rawAssignments: NormalizedRawAssignment[];
    try {
      ({ parsed, rawAssignments } = await requestLens());
    } catch (error) {
      if (signal?.aborted || !(error instanceof AiError) || error.code !== 'AI_INVALID_RESPONSE') throw error;
      try {
        ({ parsed, rawAssignments } = await requestLens(
          `Output ONLY a single minimal valid JSON object: {"assignments":[{"itemId":"I1","projectId":"P1"}]}. Write any newFolderName/newGroupName strictly in ${languageLabel(input.language)}. No markdown, no comments, no extra text.`,
          0,
        ));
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

    const resolveItemId = (value: unknown): string | null => {
      const token = normalizeToken(value);
      if (!token) return null;
      const resolved = itemAliasMap.get(token) ?? itemAliasMap.get(token.toUpperCase()) ?? token;
      return validItemIds.has(resolved) ? resolved : null;
    };

    const resolveProject = (rawProjectId: unknown, rawFolderName: unknown): AiBoardLensProjectInput | undefined => {
      const token = normalizeToken(rawProjectId);
      if (token) {
        const fromAlias = projectAliasMap.get(token) ?? projectAliasMap.get(token.toUpperCase());
        if (fromAlias) return fromAlias;
        const fromId = projectById.get(token);
        if (fromId) return fromId;
        const fromName = projectByNameLower.get(token.toLowerCase());
        if (fromName) return fromName;
      }
      const folderName = cleanText(rawFolderName, 60);
      if (folderName) {
        const fromFolderName = projectByNameLower.get(folderName.toLowerCase());
        if (fromFolderName) return fromFolderName;
      }
      return undefined;
    };

    const resolveGroupForProject = (
      project: AiBoardLensProjectInput,
      rawGroupId: unknown,
      rawGroupName: unknown,
    ): string | undefined => {
      const groupMaps = groupMapsByProject.get(project.id);
      if (!groupMaps) return undefined;
      const { byId, byNameLower } = groupMaps;

      const token = normalizeToken(rawGroupId);
      if (token && !PLACEHOLDER_FOLDER_NAMES.has(token.toLowerCase())) {
        const fromAlias = groupAliasMap.get(token) ?? groupAliasMap.get(token.toUpperCase());
        if (fromAlias && fromAlias.projectId === project.id && byId.has(fromAlias.id)) return fromAlias.id;
        if (byId.has(token)) return token;
        const fromTokenName = byNameLower.get(token.toLowerCase());
        if (fromTokenName) return fromTokenName.id;
      }

      const name = cleanText(rawGroupName, 60);
      if (name && !PLACEHOLDER_FOLDER_NAMES.has(name.toLowerCase())) {
        const fromName = byNameLower.get(name.toLowerCase());
        if (fromName) return fromName.id;
      }
      return undefined;
    };

    const folderReasons = parseFolderReasons(parsed.folderReasons);
    const chunkNotes = parseItemNotes(parsed.itemNotes, resolveItemId);
    for (const [id, note] of Object.entries(chunkNotes)) {
      itemNotes[id] = note;
    }

    for (const entry of rawAssignments) {
      const itemId = resolveItemId(entry.rawItemId);
      if (!itemId || assignedIds.has(itemId)) continue;
      const sourceItem = itemById.get(itemId);

      if (entry.summary || entry.reason) {
        const prev = itemNotes[itemId];
        const summary = prev?.summary || entry.summary;
        const reason = prev?.reason || entry.reason;
        if (summary || reason) {
          itemNotes[itemId] = {
            ...(summary ? { summary } : {}),
            ...(reason ? { reason } : {}),
          };
        }
      }

      const recordVirtualGroup = (project: AiBoardLensProjectInput) => {
        const proposedName = cleanText(entry.rawNewGroupName, MAX_GROUP_NAME_CHARS);
        if (!proposedName || PLACEHOLDER_FOLDER_NAMES.has(proposedName.toLowerCase())) return;
        const matchedByName = resolveGroupForProject(project, undefined, proposedName);
        if (matchedByName) {
          if (sourceItem?.projectId) projectGroupAssignments[itemId] = matchedByName;
          else existingGroupAssignments[itemId] = matchedByName;
          return;
        }
        const vgKey = `${project.id}|${proposedName.toLowerCase()}`;
        let vgBucket = virtualGroupBuckets.get(vgKey);
        if (!vgBucket) {
          vgBucket = { projectId: project.id, name: proposedName, itemIds: [] };
          virtualGroupBuckets.set(vgKey, vgBucket);
        }
        vgBucket.itemIds.push(itemId);
      };

      // Locked project item: stays inside its existing project; only classify into an existing or strict virtual sub-group.
      if (sourceItem?.projectId) {
        const lockedProject = projectById.get(sourceItem.projectId);
        assignedIds.add(itemId);
        if (!lockedProject) continue;
        const matchedGroupId = resolveGroupForProject(lockedProject, entry.rawGroupId, entry.rawGroupName);
        if (matchedGroupId) {
          projectGroupAssignments[itemId] = matchedGroupId;
        } else {
          recordVirtualGroup(lockedProject);
        }
        continue;
      }

      const matchedProject = resolveProject(entry.rawProjectId, entry.rawFolderName);
      if (matchedProject) {
        assignedIds.add(itemId);
        existingAssignments[itemId] = matchedProject.id;
        const matchedGroupId = resolveGroupForProject(matchedProject, entry.rawGroupId, entry.rawGroupName);
        if (matchedGroupId) {
          existingGroupAssignments[itemId] = matchedGroupId;
        } else {
          recordVirtualGroup(matchedProject);
        }
        continue;
      }

      const folderName = cleanText(entry.rawFolderName, MAX_FOLDER_NAME_CHARS);
      if (!folderName || PLACEHOLDER_FOLDER_NAMES.has(folderName.toLowerCase())) continue;

      const key = folderName.toLowerCase();
      let bucket = folderBuckets.get(key);
      if (!bucket) {
        bucket = {
          name: folderName,
          reason: folderReasons.get(key) || entry.reason,
          itemIds: [],
        };
        folderBuckets.set(key, bucket);
      } else if (!bucket.reason && entry.reason) {
        bucket.reason = entry.reason;
      }
      bucket.itemIds.push(itemId);
      assignedIds.add(itemId);
    }
  };

  const chunks: AiBoardLensItemInput[][] = [];
  for (let offset = 0; offset < targetItems.length; offset += LENS_BATCH_SIZE) {
    chunks.push(targetItems.slice(offset, offset + LENS_BATCH_SIZE));
  }
  await runSeededChunkPool(chunks, (chunk, signal) => runChunk(chunk, 0, signal), LENS_CHUNK_CONCURRENCY, {
    signal: input.signal,
  });

  const fallback = BOARD_LENS_FALLBACK[input.language] ?? BOARD_LENS_FALLBACK.en;
  const fallbackName = fallback.name;
  const fallbackReason = fallback.reason;

  const buckets = consolidateSingletonFolderBuckets([...folderBuckets.values()], input.language);

  const unassignedIds = targetItems
    .filter(item => item.projectId === null && !assignedIds.has(item.id))
    .map(item => item.id);

  if (unassignedIds.length > 0) {
    if (buckets.length > 0) {
      let largest = buckets[0]!;
      for (const bucket of buckets) {
        if (bucket.itemIds.length > largest.itemIds.length) {
          largest = bucket;
        }
      }
      largest.itemIds.push(...unassignedIds);
    } else {
      buckets.push({
        name: fallbackName,
        reason: fallbackReason,
        itemIds: unassignedIds,
      });
    }
  }

  const virtualFolders: AiBoardLensVirtualFolder[] = buckets.map((bucket, index) => ({
    id: `ai-folder-${index + 1}`,
    name: bucket.name,
    reason: bucket.reason,
    itemIds: bucket.itemIds,
  }));

  const virtualGroups = finalizeVirtualGroups(virtualGroupBuckets.values(), {
    allowSingletons: input.allowSingletonVirtualGroups,
  });

  return {
    scopeKey: input.scopeKey,
    fingerprint,
    structureFingerprint,
    language: input.language,
    generatedAt: Date.now(),
    existingAssignments,
    existingGroupAssignments,
    projectGroupAssignments,
    virtualGroups,
    evaluatedItemIds: targetItems.map(item => item.id),
    virtualFolders,
    itemNotes,
  };
}

export async function generateBoardLensIncremental(
  config: AiConfig,
  input: {
    scopeKey: string;
    items: AiBoardLensItemInput[];
    projects: AiBoardLensProjectInput[];
    language: Language;
  },
  cached: AiBoardLensPlan | null,
): Promise<{ plan: AiBoardLensPlan; fromCache: boolean }> {
  const fingerprint = computeBoardLensFingerprint(input.items, input.projects, input.language);
  const structureFingerprint = computeBoardLensStructureFingerprint(input.projects, input.language);

  if (input.items.length === 0) {
    return {
      plan: {
        scopeKey: input.scopeKey,
        fingerprint,
        structureFingerprint,
        language: input.language,
        generatedAt: Date.now(),
        existingAssignments: {},
        existingGroupAssignments: {},
        virtualFolders: [],
        itemNotes: {},
      },
      fromCache: false,
    };
  }

  if (cached && cached.fingerprint === fingerprint) {
    return { plan: cached, fromCache: true };
  }

  if (cached && cached.language === input.language) {
    const currentItemById = new Map(input.items.map(item => [item.id, item]));
    const currentItemIds = new Set(input.items.map(item => item.id));
    const projectById = new Map(input.projects.map(project => [project.id, project]));
    const groupSetByProject = new Map(
      input.projects.map(project => [project.id, new Set((project.groups ?? []).map(g => g.id))]),
    );

    const existingAssignments: Record<string, string> = {};
    const existingGroupAssignments: Record<string, string> = {};
    const projectGroupAssignments: Record<string, string> = {};
    const itemNotes: Record<string, AiBoardLensItemNote> = {};
    const classifiedIds = new Set<string>();
    const invalidatedIds = new Set<string>();

    for (const [itemId, projectId] of Object.entries(cached.existingAssignments)) {
      const liveItem = currentItemById.get(itemId);
      if (liveItem && liveItem.projectId === null && projectById.has(projectId)) {
        existingAssignments[itemId] = projectId;
        classifiedIds.add(itemId);
        const groupId = cached.existingGroupAssignments?.[itemId];
        if (groupId && groupSetByProject.get(projectId)?.has(groupId)) {
          existingGroupAssignments[itemId] = groupId;
        }
      } else if (liveItem) {
        invalidatedIds.add(itemId);
      }
    }

    for (const [itemId, groupId] of Object.entries(cached.projectGroupAssignments ?? {})) {
      const liveItem = currentItemById.get(itemId);
      if (liveItem?.projectId && groupSetByProject.get(liveItem.projectId)?.has(groupId)) {
        projectGroupAssignments[itemId] = groupId;
        classifiedIds.add(itemId);
      } else if (liveItem) {
        invalidatedIds.add(itemId);
      }
    }

    const bucketMap = new Map<string, FolderBucket>();
    for (const folder of cached.virtualFolders) {
      const kept = folder.itemIds.filter(id => {
        const liveItem = currentItemById.get(id);
        return Boolean(liveItem && liveItem.projectId === null && !classifiedIds.has(id));
      });
      if (!kept.length) continue;
      for (const id of kept) classifiedIds.add(id);
      const key = folder.name.trim().toLowerCase();
      const existing = bucketMap.get(key);
      if (existing) existing.itemIds.push(...kept);
      else bucketMap.set(key, { name: folder.name, reason: folder.reason, itemIds: [...kept] });
    }

    const vgBucketMap = new Map<string, VirtualGroupBucket>();
    for (const vg of cached.virtualGroups ?? []) {
      if (!projectById.has(vg.projectId)) {
        for (const id of vg.itemIds) invalidatedIds.add(id);
        continue;
      }
      const kept = vg.itemIds.filter(id => {
        const liveItem = currentItemById.get(id);
        if (!liveItem) return false;
        const targetProjectId = liveItem.projectId ?? existingAssignments[id];
        return targetProjectId === vg.projectId
          && !(id in existingGroupAssignments)
          && !(id in projectGroupAssignments);
      });
      if (!kept.length) continue;
      for (const id of kept) classifiedIds.add(id);
      const key = `${vg.projectId}|${vg.name.trim().toLowerCase()}`;
      const existing = vgBucketMap.get(key);
      if (existing) existing.itemIds.push(...kept);
      else vgBucketMap.set(key, { projectId: vg.projectId, name: vg.name, itemIds: [...kept] });
    }

    // Preserve existing-project items that AI previously evaluated and intentionally left ungrouped,
    // so they are never repeatedly re-sent to the LLM on unrelated additions.
    for (const id of cached.evaluatedItemIds ?? []) {
      if (classifiedIds.has(id) || invalidatedIds.has(id)) continue;
      const liveItem = currentItemById.get(id);
      if (liveItem && liveItem.projectId !== null && projectById.has(liveItem.projectId)) {
        classifiedIds.add(id);
      }
    }

    for (const [itemId, note] of Object.entries(cached.itemNotes)) {
      if (currentItemIds.has(itemId)) itemNotes[itemId] = note;
    }

    const deltaItems = input.items.filter(item => !classifiedIds.has(item.id));
    if (deltaItems.length === 0) {
      return {
        plan: {
          scopeKey: input.scopeKey,
          fingerprint,
          structureFingerprint,
          language: input.language,
          generatedAt: Date.now(),
          existingAssignments,
          existingGroupAssignments,
          projectGroupAssignments,
          virtualGroups: finalizeVirtualGroups(vgBucketMap.values()),
          evaluatedItemIds: [...classifiedIds],
          virtualFolders: [...bucketMap.values()].map((bucket, index) => ({
            id: `ai-folder-${index + 1}`,
            name: bucket.name,
            reason: bucket.reason,
            itemIds: bucket.itemIds,
          })),
          itemNotes,
        },
        fromCache: true,
      };
    }

    const reusableGroupsByProject = new Map<string, string[]>();
    for (const vg of vgBucketMap.values()) {
      const list = reusableGroupsByProject.get(vg.projectId) ?? [];
      if (!list.includes(vg.name)) list.push(vg.name);
      reusableGroupsByProject.set(vg.projectId, list);
    }

    const delta = await generateBoardLens(config, {
      scopeKey: input.scopeKey,
      items: deltaItems,
      projects: input.projects,
      language: input.language,
      reusableFolders: [...bucketMap.values()].map(bucket => bucket.name),
      ...(reusableGroupsByProject.size > 0 ? { reusableGroupsByProject } : {}),
      allowSingletonVirtualGroups: true,
    });

    for (const [itemId, projectId] of Object.entries(delta.existingAssignments)) {
      existingAssignments[itemId] = projectId;
      const groupId = delta.existingGroupAssignments?.[itemId];
      if (groupId) existingGroupAssignments[itemId] = groupId;
    }
    for (const [itemId, groupId] of Object.entries(delta.projectGroupAssignments ?? {})) {
      projectGroupAssignments[itemId] = groupId;
    }
    for (const vg of delta.virtualGroups ?? []) {
      const key = `${vg.projectId}|${vg.name.trim().toLowerCase()}`;
      const existing = vgBucketMap.get(key);
      if (existing) existing.itemIds.push(...vg.itemIds);
      else vgBucketMap.set(key, { projectId: vg.projectId, name: vg.name, itemIds: [...vg.itemIds] });
    }
    for (const folder of delta.virtualFolders) {
      const key = folder.name.trim().toLowerCase();
      const existing = bucketMap.get(key);
      if (existing) {
        existing.itemIds.push(...folder.itemIds);
        if (!existing.reason && folder.reason) existing.reason = folder.reason;
      } else {
        bucketMap.set(key, { name: folder.name, reason: folder.reason, itemIds: [...folder.itemIds] });
      }
    }
    for (const [itemId, note] of Object.entries(delta.itemNotes)) {
      itemNotes[itemId] = note;
    }
    for (const id of delta.evaluatedItemIds ?? deltaItems.map(item => item.id)) {
      classifiedIds.add(id);
    }

    const consolidatedBuckets = consolidateSingletonFolderBuckets([...bucketMap.values()], input.language);

    return {
      plan: {
        scopeKey: input.scopeKey,
        fingerprint,
        structureFingerprint,
        language: input.language,
        generatedAt: Date.now(),
        existingAssignments,
        existingGroupAssignments,
        projectGroupAssignments,
        virtualGroups: finalizeVirtualGroups(vgBucketMap.values()),
        evaluatedItemIds: [...classifiedIds],
        virtualFolders: consolidatedBuckets.map((bucket, index) => ({
          id: `ai-folder-${index + 1}`,
          name: bucket.name,
          reason: bucket.reason,
          itemIds: bucket.itemIds,
        })),
        itemNotes,
      },
      fromCache: false,
    };
  }

  const plan = await generateBoardLens(config, input);
  return { plan, fromCache: false };
}

function decodeBoardLensPlan(raw: unknown): AiBoardLensPlan | null {
  const row = asRecord(raw);
  if (!row) return null;
  const scopeKey = typeof row.scopeKey === 'string' ? row.scopeKey : '';
  const fingerprint = typeof row.fingerprint === 'string' ? row.fingerprint : '';
  const structureFingerprint = typeof row.structureFingerprint === 'string' ? row.structureFingerprint : undefined;
  const generatedAt = typeof row.generatedAt === 'number' && Number.isFinite(row.generatedAt) && row.generatedAt > 0
    ? row.generatedAt
    : null;
  const rawExisting = asRecord(row.existingAssignments);
  if (!scopeKey || !fingerprint || generatedAt === null || !rawExisting || !Array.isArray(row.virtualFolders)) {
    return null;
  }

  const existingAssignments: Record<string, string> = {};
  for (const [itemId, projectId] of Object.entries(rawExisting)) {
    if (typeof projectId !== 'string' || !itemId || !projectId) return null;
    existingAssignments[itemId] = projectId;
  }

  const existingGroupAssignments: Record<string, string> = {};
  const rawExistingGroups = asRecord(row.existingGroupAssignments);
  if (rawExistingGroups) {
    for (const [itemId, groupId] of Object.entries(rawExistingGroups)) {
      if (typeof groupId === 'string' && itemId && groupId && itemId in existingAssignments) {
        existingGroupAssignments[itemId] = groupId;
      }
    }
  }

  const virtualFolders: AiBoardLensVirtualFolder[] = [];
  for (const entry of row.virtualFolders) {
    const rec = asRecord(entry);
    if (!rec || typeof rec.id !== 'string' || typeof rec.name !== 'string' || !Array.isArray(rec.itemIds)) {
      return null;
    }
    const itemIds = rec.itemIds.filter((id): id is string => typeof id === 'string' && id.length > 0);
    virtualFolders.push({
      id: rec.id,
      name: rec.name,
      reason: typeof rec.reason === 'string' ? rec.reason : '',
      itemIds,
    });
  }

  const itemNotes: Record<string, AiBoardLensItemNote> = {};
  const notesRecord = asRecord(row.itemNotes);
  if (notesRecord) {
    for (const [itemId, entry] of Object.entries(notesRecord)) {
      const rec = asRecord(entry);
      if (!rec) continue;
      const summary = typeof rec.summary === 'string' ? rec.summary : undefined;
      const reason = typeof rec.reason === 'string' ? rec.reason : undefined;
      if (summary || reason) {
        itemNotes[itemId] = {
          ...(summary ? { summary } : {}),
          ...(reason ? { reason } : {}),
        };
      }
    }
  }

  const projectGroupAssignments: Record<string, string> = {};
  const rawProjectGroups = asRecord(row.projectGroupAssignments);
  if (rawProjectGroups) {
    for (const [itemId, groupId] of Object.entries(rawProjectGroups)) {
      if (typeof groupId === 'string' && itemId && groupId) {
        projectGroupAssignments[itemId] = groupId;
      }
    }
  }

  const virtualGroups: AiBoardLensVirtualGroup[] = [];
  if (Array.isArray(row.virtualGroups)) {
    for (const entry of row.virtualGroups) {
      const rec = asRecord(entry);
      if (!rec || typeof rec.id !== 'string' || typeof rec.projectId !== 'string' || typeof rec.name !== 'string' || !Array.isArray(rec.itemIds)) {
        continue;
      }
      const itemIds = rec.itemIds.filter((id): id is string => typeof id === 'string' && id.length > 0);
      if (itemIds.length >= MIN_VIRTUAL_GROUP_ITEMS) {
        virtualGroups.push({ id: rec.id, projectId: rec.projectId, name: rec.name, itemIds });
      }
    }
  }

  const language: Language | undefined = isSupportedLanguage(row.language) ? row.language : undefined;
  const evaluatedItemIds = Array.isArray(row.evaluatedItemIds)
    ? row.evaluatedItemIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
    : undefined;

  return {
    scopeKey,
    fingerprint,
    ...(structureFingerprint ? { structureFingerprint } : {}),
    ...(language ? { language } : {}),
    generatedAt,
    existingAssignments,
    ...(rawExistingGroups ? { existingGroupAssignments } : {}),
    ...(rawProjectGroups ? { projectGroupAssignments } : {}),
    ...(Array.isArray(row.virtualGroups) ? { virtualGroups } : {}),
    ...(evaluatedItemIds ? { evaluatedItemIds } : {}),
    virtualFolders,
    itemNotes,
  };
}

/**
 * Classic Mode per-folder AI Grouping: classifies ONLY ungrouped items inside one
 * specific project into that project's ALREADY-CREATED sub-groups. Items that do not
 * clearly fit any existing sub-group are left ungrouped (never invents new groups).
 */
export async function planProjectGroupAssignments(
  config: AiConfig,
  input: {
    projectId: string;
    projectName: string;
    items: Array<{ id: string; title: string; url: string; summary: string }>;
    groups: AiBoardLensGroupInput[];
    language: Language;
  },
): Promise<AiProjectGroupPlan> {
  if (!isAiConfigReady(config)) {
    throw new AiError('AI_NOT_CONFIGURED', 'AI provider is not configured');
  }
  const validGroups = input.groups.filter(g => Boolean(g.id && g.name.trim()));
  if (input.items.length === 0 || validGroups.length === 0) {
    return { projectId: input.projectId, projectName: input.projectName, moves: [] };
  }

  const normalized = normalizeAiConfig(config);
  const provider = createAiProvider(normalized);
  const itemById = new Map(input.items.map(item => [item.id, item]));
  const groupById = new Map(validGroups.map(g => [g.id, g]));
  const groupByLower = new Map(validGroups.map(g => [g.name.trim().toLowerCase(), g]));
  const assigned = new Set<string>();
  const moves: AiProjectGroupMove[] = [];

  const runChunk = async (
    chunk: Array<{ id: string; title: string; url: string; summary: string }>,
    depth = 0,
    signal?: AbortSignal,
  ): Promise<void> => {
    if (signal?.aborted) {
      throw new AiError('AI_TIMEOUT', 'AI request aborted');
    }
    const itemAliasMap = new Map<string, string>();
    const groupAliasMap = new Map<string, AiBoardLensGroupInput>();

    const payload = {
      project: cleanText(input.projectName, 60),
      existingGroups: validGroups.map((group, idx) => {
        const alias = `G${idx + 1}`;
        groupAliasMap.set(alias, group);
        return { id: alias, name: cleanText(group.name, 40) };
      }),
      items: chunk.map((item, idx) => {
        const alias = `I${idx + 1}`;
        itemAliasMap.set(alias, item.id);
        const summary = cleanText(item.summary, 120);
        return {
          id: alias,
          title: cleanText(item.title, 120),
          url: compactLensUrl(item.url),
          ...(summary ? { summary } : {}),
        };
      }),
    };

    const messages: AiChatMessage[] = [
      {
        role: 'system',
        content: [
          buildLanguageRule(input.language, 'any output text'),
          `You assign ungrouped cards inside the project "${cleanText(input.projectName, 40)}" into its ALREADY-EXISTING sub-groups in ${languageLabel(input.language)}.`,
          'Only assign an item to a group ("G1".."Gk") when it genuinely fits that group. If an item does NOT fit any existing group, OMIT it (or set "groupId": null) so it remains ungrouped.',
          'NEVER invent new group names. NEVER force unrelated items into a group.',
          'Return ONLY a single compact valid JSON object with NO markdown fences and NO extra text: {"assignments":[{"itemId":"I1","groupId":"G1"}]}.',
        ].join(' '),
      },
      { role: 'user', content: JSON.stringify({ outputLanguage: languageLabel(input.language), ...payload }) },
    ];

    const requestChunk = async (extraPrompt?: string, temperature = 0.15) => {
      const raw = await provider.complete({
        messages: extraPrompt ? [...messages, { role: 'user', content: extraPrompt }] : messages,
        jsonMode: true,
        maxTokens: 2_048,
        temperature,
        timeoutMs: AI_BATCH_TIMEOUT_MS,
        signal,
      });
      return parseLensResponse(raw).rawAssignments;
    };

    let rawAssignments: NormalizedRawAssignment[];
    try {
      rawAssignments = await requestChunk();
    } catch (error) {
      if (signal?.aborted || !(error instanceof AiError) || error.code !== 'AI_INVALID_RESPONSE') throw error;
      try {
        rawAssignments = await requestChunk(
          'Output ONLY a single minimal valid JSON object: {"assignments":[{"itemId":"I1","groupId":"G1"}]}. No markdown or commentary.',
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
      const item = itemById.get(itemId);
      if (!item || assigned.has(itemId)) continue;

      const token = normalizeToken(entry.rawGroupId);
      const nameClean = cleanText(entry.rawGroupName, 60);
      const matched = (token && !PLACEHOLDER_FOLDER_NAMES.has(token.toLowerCase()) && (
        groupAliasMap.get(token)
        ?? groupAliasMap.get(token.toUpperCase())
        ?? groupById.get(token)
        ?? groupByLower.get(token.toLowerCase())
      )) || (nameClean && !PLACEHOLDER_FOLDER_NAMES.has(nameClean.toLowerCase())
        ? groupByLower.get(nameClean.toLowerCase())
        : undefined);

      if (!matched) continue;
      assigned.add(itemId);
      moves.push({
        itemId: item.id,
        title: item.title,
        url: item.url,
        toGroupId: matched.id,
        toGroupName: matched.name,
        reason: entry.reason,
      });
    }
  };

  const target = input.items.slice(0, MAX_BOARD_LENS_ITEMS);
  const chunks: Array<Array<{ id: string; title: string; url: string; summary: string }>> = [];
  for (let offset = 0; offset < target.length; offset += LENS_BATCH_SIZE) {
    chunks.push(target.slice(offset, offset + LENS_BATCH_SIZE));
  }
  await runSeededChunkPool(chunks, (chunk, signal) => runChunk(chunk, 0, signal), LENS_CHUNK_CONCURRENCY, {
    seedFirst: false,
  });

  return {
    projectId: input.projectId,
    projectName: input.projectName,
    moves,
  };
}

async function readLensCacheMap(): Promise<Record<string, AiBoardLensPlan>> {
  const raw = await readJsonLocalHandle<unknown>(AI_BOARD_LENS_CACHE_HANDLE_ID);
  const record = asRecord(raw);
  if (!record) return {};
  const map: Record<string, AiBoardLensPlan> = {};
  for (const [key, value] of Object.entries(record)) {
    const plan = decodeBoardLensPlan(value);
    if (plan && plan.scopeKey === key) {
      map[key] = plan;
    }
  }
  return map;
}

export async function getCachedBoardLens(scopeKey: string, fingerprint: string): Promise<AiBoardLensPlan | null> {
  if (!scopeKey || !fingerprint) return null;
  const map = await readLensCacheMap();
  const cached = map[scopeKey];
  if (!cached || cached.fingerprint !== fingerprint) return null;
  return cached;
}

export async function getLatestCachedBoardLens(scopeKey: string): Promise<AiBoardLensPlan | null> {
  if (!scopeKey) return null;
  const map = await readLensCacheMap();
  return map[scopeKey] ?? null;
}

export async function saveCachedBoardLens(plan: AiBoardLensPlan): Promise<void> {
  if (!plan.scopeKey || !plan.fingerprint) return;
  const map = await readLensCacheMap();
  map[plan.scopeKey] = plan;
  const boundedEntries = Object.entries(map)
    .sort(([, a], [, b]) => b.generatedAt - a.generatedAt)
    .slice(0, MAX_CACHED_SCOPES);
  await writeJsonLocalHandle(AI_BOARD_LENS_CACHE_HANDLE_ID, Object.fromEntries(boundedEntries));
}

export async function clearCachedBoardLens(scopeKey?: string): Promise<void> {
  if (!scopeKey) {
    await deleteLocalHandle(AI_BOARD_LENS_CACHE_HANDLE_ID);
    return;
  }
  const map = await readLensCacheMap();
  if (!(scopeKey in map)) return;
  delete map[scopeKey];
  if (Object.keys(map).length === 0) {
    await deleteLocalHandle(AI_BOARD_LENS_CACHE_HANDLE_ID);
  } else {
    await writeJsonLocalHandle(AI_BOARD_LENS_CACHE_HANDLE_ID, map);
  }
}

export async function getPrivateProjectIds(): Promise<string[]> {
  const raw = await readJsonLocalHandle<unknown>(AI_PRIVATE_PROJECTS_HANDLE_ID);
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.filter((id): id is string => typeof id === 'string' && id.trim().length > 0))];
}

export async function setPrivateProject(projectId: string, isPrivate: boolean): Promise<string[]> {
  const trimmed = projectId.trim();
  const current = await getPrivateProjectIds();
  if (!trimmed) return current;
  const set = new Set(current);
  if (isPrivate) set.add(trimmed);
  else set.delete(trimmed);
  const next = [...set];
  if (next.length === 0) await deleteLocalHandle(AI_PRIVATE_PROJECTS_HANDLE_ID);
  else await writeJsonLocalHandle(AI_PRIVATE_PROJECTS_HANDLE_ID, next);
  return next;
}
