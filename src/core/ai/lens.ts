import { deleteLocalHandle, readJsonLocalHandle, writeJsonLocalHandle } from '../db/clock';
import type { Language } from '../db/types';
import { asRecord, compareCodeUnits } from '../sync/shared';
import { parseJsonPayload } from './prompts';
import { createAiProvider, isAiConfigReady, normalizeAiConfig } from './provider';
import {
  AiError,
  type AiBoardLensGroup,
  type AiBoardLensItemInput,
  type AiBoardLensItemNote,
  type AiBoardLensPlan,
  type AiChatMessage,
  type AiConfig,
} from './types';

export const AI_BOARD_LENS_CACHE_HANDLE_ID = 'ai-board-lens-cache';
export const MAX_BOARD_LENS_ITEMS = 60;

const MAX_CACHED_SCOPES = 16;
const MAX_GROUP_TITLE_CHARS = 24;
const MAX_REASON_CHARS = 160;
const MAX_SUMMARY_CHARS = 220;

const languageLabel = (language: Language): string =>
  language === 'zh-CN' ? 'Simplified Chinese (简体中文)' : 'English';

function cleanText(value: unknown, maxChars: number): string {
  if (typeof value !== 'string') return '';
  const collapsed = value.replace(/\s+/g, ' ').trim();
  if (!collapsed) return '';
  const points = Array.from(collapsed);
  return points.length <= maxChars ? collapsed : points.slice(0, maxChars).join('').trim();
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

export function computeBoardLensFingerprint(
  items: ReadonlyArray<Pick<AiBoardLensItemInput, 'id' | 'title' | 'updatedAt'>>,
  language: Language,
): string {
  const sorted = [...items].sort((a, b) => compareCodeUnits(a.id, b.id));
  const serialized = [
    `lang:${language}`,
    ...sorted.map(item => `${item.id}|${item.updatedAt}|${item.title.trim()}`),
  ].join('\n');
  return fnv1aDualHex(serialized);
}

export function buildBoardLensMessages(items: AiBoardLensItemInput[], language: Language): AiChatMessage[] {
  const payload = {
    items: items.slice(0, MAX_BOARD_LENS_ITEMS).map(item => ({
      id: item.id,
      title: cleanText(item.title, 180),
      url: item.url.trim(),
      summary: cleanText(item.summary, 200),
      projectId: item.projectId,
      readState: item.readState,
    })),
  };

  return [
    {
      role: 'system',
      content: [
        `You project a read-only thematic AI Lens over saved DotMark board cards in ${languageLabel(language)}.`,
        'Return ONLY a valid JSON object matching: {"groups": [{"title": string, "reason": string, "itemIds": string[]}], "itemNotes": [{"itemId": string, "summary": string, "reason": string}]}.',
        'Cluster the items into 2-6 cohesive thematic groups with concise titles (<= 24 characters) and short reasons.',
        'Include each item in at most one group, provide concise 1-2 sentence summaries in itemNotes, and ONLY use itemIds that appear verbatim in the provided items[].id. Never invent item IDs.',
      ].join(' '),
    },
    {
      role: 'user',
      content: JSON.stringify(payload),
    },
  ];
}

function parseItemNotes(
  rawNotes: unknown,
  validItemIds: ReadonlySet<string>,
): Record<string, AiBoardLensItemNote> {
  const notes: Record<string, AiBoardLensItemNote> = {};

  if (Array.isArray(rawNotes)) {
    for (const entry of rawNotes) {
      const record = asRecord(entry);
      const itemId = typeof record?.itemId === 'string' ? record.itemId.trim() : '';
      if (!itemId || !validItemIds.has(itemId)) continue;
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
      const itemId = rawId.trim();
      if (!itemId || !validItemIds.has(itemId)) continue;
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

export async function generateBoardLens(
  config: AiConfig,
  input: { scopeKey: string; items: AiBoardLensItemInput[]; language: Language },
): Promise<AiBoardLensPlan> {
  const normalized = normalizeAiConfig(config);
  if (!isAiConfigReady(normalized)) {
    throw new AiError('AI_NOT_CONFIGURED', 'AI provider is not configured');
  }

  const fingerprint = computeBoardLensFingerprint(input.items, input.language);
  if (input.items.length === 0) {
    return {
      scopeKey: input.scopeKey,
      fingerprint,
      generatedAt: Date.now(),
      groups: [],
      itemNotes: {},
    };
  }

  const provider = createAiProvider(normalized);
  const raw = await provider.complete({
    messages: buildBoardLensMessages(input.items, input.language),
    jsonMode: true,
    maxTokens: 2_000,
    temperature: 0.2,
  });
  const parsed = parseJsonPayload<Record<string, unknown>>(raw);
  if (!Array.isArray(parsed.groups)) {
    throw new AiError('AI_INVALID_RESPONSE', 'Board lens response is missing groups array');
  }

  const validItemIds = new Set(input.items.map(item => item.id));
  const assignedIds = new Set<string>();
  const groups: AiBoardLensGroup[] = [];

  for (const entry of parsed.groups) {
    const record = asRecord(entry);
    const rawIds = Array.isArray(record?.itemIds) ? record.itemIds : [];
    const itemIds: string[] = [];
    for (const candidate of rawIds) {
      if (typeof candidate !== 'string') continue;
      const itemId = candidate.trim();
      if (!itemId || !validItemIds.has(itemId) || assignedIds.has(itemId)) continue;
      assignedIds.add(itemId);
      itemIds.push(itemId);
    }
    if (itemIds.length === 0) continue;

    const index = groups.length + 1;
    const defaultTitle = input.language === 'zh-CN' ? `主题分组 ${index}` : `Theme ${index}`;
    const title = cleanText(record?.title, MAX_GROUP_TITLE_CHARS) || defaultTitle;
    const reason = cleanText(record?.reason, MAX_REASON_CHARS);
    groups.push({
      id: `lens-group-${index}`,
      title,
      reason,
      itemIds,
    });
  }

  const ungroupedIds = input.items
    .map(item => item.id)
    .filter(id => !assignedIds.has(id));
  if (ungroupedIds.length > 0) {
    groups.push({
      id: 'lens-group-other',
      title: input.language === 'zh-CN' ? '其他相关' : 'Other pages',
      reason: input.language === 'zh-CN'
        ? '其余未归入主题分组的页面'
        : 'Remaining pages not placed into a specific thematic group',
      itemIds: ungroupedIds,
    });
  }

  const itemNotes = parseItemNotes(parsed.itemNotes, validItemIds);

  return {
    scopeKey: input.scopeKey,
    fingerprint,
    generatedAt: Date.now(),
    groups,
    itemNotes,
  };
}

function decodeBoardLensPlan(raw: unknown): AiBoardLensPlan | null {
  const row = asRecord(raw);
  if (!row) return null;
  const scopeKey = typeof row.scopeKey === 'string' ? row.scopeKey : '';
  const fingerprint = typeof row.fingerprint === 'string' ? row.fingerprint : '';
  const generatedAt = typeof row.generatedAt === 'number' && Number.isFinite(row.generatedAt) && row.generatedAt > 0
    ? row.generatedAt
    : null;
  if (!scopeKey || !fingerprint || generatedAt === null || !Array.isArray(row.groups)) {
    return null;
  }

  const groups: AiBoardLensGroup[] = [];
  for (const entry of row.groups) {
    const rec = asRecord(entry);
    if (!rec || typeof rec.id !== 'string' || typeof rec.title !== 'string' || !Array.isArray(rec.itemIds)) {
      return null;
    }
    const itemIds = rec.itemIds.filter((id): id is string => typeof id === 'string' && id.length > 0);
    groups.push({
      id: rec.id,
      title: rec.title,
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

  return { scopeKey, fingerprint, generatedAt, groups, itemNotes };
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
