import type { Language, NoteAnchor } from '../db/types';
import { compileBlockAnchor } from '../lateron/anchors';
import { asRecord, webUrl } from '../sync/shared';
import { createAnthropicProvider } from './anthropic';
import { createGeminiProvider } from './gemini';
import { createOpenAiProvider } from './openai';
import {
  buildClassifyMessages,
  buildNoteGenMessages,
  buildOrganizeBoardMessages,
  buildOrganizeBookmarksMessages,
  buildSummaryMessages,
  parseJsonPayload,
} from './prompts';
import {
  AI_BATCH_TIMEOUT_MS,
  AiError,
  isLocalhostUrl,
  normalizeBaseUrl,
  redactAiSecret,
  type AiClassifyInput,
  type AiClassifyResult,
  type AiConfig,
  type AiErrorCode,
  type AiNoteGenInput,
  type AiNoteGenResult,
  type AiOrganizeBoardInput,
  type AiOrganizeBoardMove,
  type AiOrganizeBoardPlan,
  type AiOrganizeBookmarkMove,
  type AiOrganizeBookmarkPlan,
  type AiOrganizeBookmarkPlanInput,
  type AiProvider,
  type AiProviderKind,
  type AiSummaryInput,
  type AiSummaryResult,
} from './types';

export { isLocalhostUrl };

export const DEFAULT_AI_PRESETS: Record<AiProviderKind, { baseUrl: string; model: string }> = {
  openai: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
  anthropic: { baseUrl: 'https://api.anthropic.com/v1', model: 'claude-3-5-haiku-latest' },
  gemini: { baseUrl: 'https://generativelanguage.googleapis.com/v1beta', model: 'gemini-2.5-flash' },
};

const VALID_PROVIDERS = new Set<AiProviderKind>(['openai', 'anthropic', 'gemini']);
const PLACEHOLDER_PROJECT_NAMES = new Set(['null', 'none', 'nil', 'n/a', 'na', 'undefined', 'new']);
const MAX_SUMMARY_CHARS = 220;
const MAX_PROJECT_NAME_CHARS = 28;
const MAX_FOLDER_NAME_CHARS = 60;

function isValidProviderKind(value: unknown): value is AiProviderKind {
  return typeof value === 'string' && VALID_PROVIDERS.has(value as AiProviderKind);
}

export function normalizeAiConfig(config: Partial<AiConfig> | undefined): AiConfig {
  const provider: AiProviderKind = isValidProviderKind(config?.provider) ? config.provider : 'openai';
  const preset = DEFAULT_AI_PRESETS[provider];
  const apiKey = (config?.apiKey ?? '').trim();
  const baseUrl = normalizeBaseUrl(config?.baseUrl?.trim() || preset.baseUrl);
  const model = (config?.model ?? '').trim() || preset.model;
  return { provider, apiKey, baseUrl, model };
}

export function isAiConfigReady(config: Partial<AiConfig> | undefined): boolean {
  if (!config || !isValidProviderKind(config.provider)) return false;
  const normalized = normalizeAiConfig(config);
  if (!webUrl(normalized.baseUrl) || !normalized.model) return false;
  if (normalized.apiKey.length > 0) return true;
  return normalized.provider === 'openai' && isLocalhostUrl(normalized.baseUrl);
}

export function aiOriginPattern(config: Pick<AiConfig, 'provider' | 'baseUrl'>): string | undefined {
  if (!isValidProviderKind(config.provider)) return undefined;
  const fallback = DEFAULT_AI_PRESETS[config.provider].baseUrl;
  const url = webUrl(config.baseUrl.trim() || fallback);
  return url ? `${url.protocol}//${url.hostname}/*` : undefined;
}

export async function hasAiHostPermission(config: Pick<AiConfig, 'provider' | 'baseUrl'>): Promise<boolean> {
  const pattern = aiOriginPattern(config);
  if (!pattern) return false;
  const contains = globalThis.chrome?.permissions?.contains;
  if (typeof contains !== 'function') return false;
  try {
    return Boolean(await contains({ origins: [pattern] }));
  } catch {
    return false;
  }
}

export async function requestAiHostPermission(config: Pick<AiConfig, 'provider' | 'baseUrl'>): Promise<boolean> {
  const pattern = aiOriginPattern(config);
  if (!pattern) return false;
  const request = globalThis.chrome?.permissions?.request;
  if (typeof request !== 'function') return false;
  try {
    return Boolean(await request({ origins: [pattern] }));
  } catch {
    return false;
  }
}

export function createAiProvider(config: AiConfig): AiProvider {
  const normalized = normalizeAiConfig(config);
  switch (normalized.provider) {
    case 'anthropic':
      return createAnthropicProvider(normalized);
    case 'gemini':
      return createGeminiProvider(normalized);
    case 'openai':
    default:
      return createOpenAiProvider(normalized);
  }
}

function requireReadyProvider(config: AiConfig): { normalized: AiConfig; provider: AiProvider } {
  if (!isAiConfigReady(config)) {
    throw new AiError('AI_NOT_CONFIGURED', 'AI provider is not configured');
  }
  const normalized = normalizeAiConfig(config);
  return { normalized, provider: createAiProvider(normalized) };
}

export async function testAiConnection(
  config: AiConfig,
): Promise<{ ok: boolean; errorCode?: AiErrorCode; detail?: string }> {
  if (!isAiConfigReady(config)) {
    return { ok: false, errorCode: 'AI_NOT_CONFIGURED', detail: 'AI provider is not configured' };
  }
  const normalized = normalizeAiConfig(config);
  try {
    const provider = createAiProvider(normalized);
    await provider.complete({
      messages: [{ role: 'user', content: 'Reply with OK.' }],
      maxTokens: 16,
      temperature: 0,
      timeoutMs: 15_000,
    });
    return { ok: true, detail: normalized.model || normalized.provider };
  } catch (err) {
    if (err instanceof AiError) {
      return { ok: false, errorCode: err.code, detail: redactAiSecret(err.message, normalized.apiKey) };
    }
    return {
      ok: false,
      errorCode: 'AI_NETWORK_ERROR',
      detail: redactAiSecret(err instanceof Error ? err.message : String(err), normalized.apiKey),
    };
  }
}

function clampSentence(raw: string, maxChars: number): string {
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  const points = Array.from(cleaned);
  return points.length <= maxChars ? cleaned : `${points.slice(0, maxChars - 1).join('').trim()}…`;
}

export async function generatePageSummary(config: AiConfig, input: AiSummaryInput): Promise<AiSummaryResult> {
  const { provider } = requireReadyProvider(config);
  const raw = await provider.complete({
    messages: buildSummaryMessages(input),
    jsonMode: true,
    maxTokens: 320,
    temperature: 0.2,
  });
  const parsed = parseJsonPayload<Record<string, unknown>>(raw);
  const summary = typeof parsed.summary === 'string' ? clampSentence(parsed.summary, MAX_SUMMARY_CHARS) : '';
  if (!summary) {
    throw new AiError('AI_INVALID_RESPONSE', 'AI summary response is missing summary text');
  }
  return { summary };
}

export async function classifyPageToProject(config: AiConfig, input: AiClassifyInput): Promise<AiClassifyResult> {
  const { provider } = requireReadyProvider(config);
  if (input.projects.length === 0) {
    return { projectId: null };
  }

  const raw = await provider.complete({
    messages: buildClassifyMessages(input),
    jsonMode: true,
    maxTokens: 256,
    temperature: 0.1,
  });
  const parsed = parseJsonPayload<Record<string, unknown>>(raw);
  const reason = typeof parsed.reason === 'string' ? parsed.reason.replace(/\s+/g, ' ').trim().slice(0, 180) : undefined;
  const projectById = new Map(input.projects.map(project => [project.id, project]));
  const rawId = typeof parsed.projectId === 'string' ? parsed.projectId.trim() : '';
  const matched = rawId ? projectById.get(rawId) : undefined;

  if (!matched) {
    return { projectId: null, ...(reason ? { reason } : {}) };
  }
  return {
    projectId: matched.id,
    projectName: matched.name,
    ...(reason ? { reason } : {}),
  };
}

function normalizeBlockId(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.trim().replace(/^\[(.+)\]$/, '$1').trim();
}

function cleanInlineText(value: unknown): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

function stripInlineMarkdown(value: string): string {
  return value
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*\s][^*]*)\*/g, '$1')
    .trim();
}

const NOTE_HEADINGS: Record<Language, { overview: string; points: string; takeawayPrefix: string }> = {
  'zh-CN': { overview: '## 核心摘要', points: '## 核心要点', takeawayPrefix: '> **核心结论**：' },
  en: { overview: '## Overview', points: '## Key Takeaways', takeawayPrefix: '> **Takeaway**: ' },
  ja: { overview: '## 概要', points: '## 要点', takeawayPrefix: '> **まとめ**：' },
  es: { overview: '## Resumen', points: '## Puntos clave', takeawayPrefix: '> **Conclusión**: ' },
};

function formatNotePoint(
  record: Record<string, unknown> | undefined,
  language: AiNoteGenInput['language'],
): { bullet: string; anchorText: string; blockId: string } | null {
  if (!record) return null;
  const label = cleanInlineText(record.label).replace(/^\*\*(.+)\*\*$/, '$1').trim();
  const detail = cleanInlineText(record.detail);
  const point = cleanInlineText(record.point);
  const blockId = normalizeBlockId(record.blockId);

  if (label && detail) {
    const sep = language === 'zh-CN' || language === 'ja' ? '：' : ': ';
    return {
      bullet: `- **${label}**${sep}${detail}`,
      anchorText: `${stripInlineMarkdown(label)}${sep}${stripInlineMarkdown(detail)}`,
      blockId,
    };
  }
  const fallback = point || detail || label;
  if (!fallback) return null;
  return {
    bullet: `- ${fallback}`,
    anchorText: stripInlineMarkdown(fallback),
    blockId,
  };
}

export async function generateAnchoredNote(config: AiConfig, input: AiNoteGenInput): Promise<AiNoteGenResult> {
  const { provider } = requireReadyProvider(config);
  if (input.blocks.length === 0) {
    return { aiSummaryMd: '', anchors: [], verifiedCount: 0, droppedCount: 0 };
  }

  const blockMap = new Map(input.blocks.map(block => [block.blockId, block]));
  const raw = await provider.complete({
    messages: buildNoteGenMessages(input),
    jsonMode: true,
    maxTokens: 2_400,
    temperature: 0.2,
  });
  const parsed = parseJsonPayload<Record<string, unknown>>(raw);
  const overview = cleanInlineText(parsed.overview);
  const takeaway = cleanInlineText(parsed.takeaway);
  const rawSections = Array.isArray(parsed.sections) ? parsed.sections : [];
  const rawPoints = Array.isArray(parsed.points) ? parsed.points : [];

  const anchors: NoteAnchor[] = [];
  const seenAnchorBlockIds = new Set<string>();
  let verifiedCount = 0;
  let droppedCount = 0;

  const collectPoint = (entry: unknown): string | null => {
    const formatted = formatNotePoint(asRecord(entry), input.language);
    if (!formatted) return null;
    const block = formatted.blockId ? blockMap.get(formatted.blockId) : undefined;
    if (block) {
      if (!seenAnchorBlockIds.has(block.blockId)) {
        seenAnchorBlockIds.add(block.blockId);
        anchors.push(compileBlockAnchor(input.pageUrl, block, formatted.anchorText));
        verifiedCount += 1;
      }
    } else {
      droppedCount += 1;
    }
    return formatted.bullet;
  };

  const sectionBlocks: string[] = [];
  for (const sectionEntry of rawSections) {
    const sec = asRecord(sectionEntry);
    const heading = cleanInlineText(sec?.heading).replace(/^#{1,6}\s+/, '').trim();
    const secPoints = Array.isArray(sec?.points) ? sec.points : [];
    const bullets = secPoints.map(collectPoint).filter((b): b is string => Boolean(b));
    if (bullets.length === 0) continue;
    sectionBlocks.push(heading ? `### ${heading}\n${bullets.join('\n')}` : bullets.join('\n'));
  }

  const flatBullets = sectionBlocks.length === 0
    ? rawPoints.map(collectPoint).filter((b): b is string => Boolean(b))
    : [];

  if (!overview && sectionBlocks.length === 0 && flatBullets.length === 0 && !takeaway) {
    throw new AiError('AI_INVALID_RESPONSE', 'AI note response contained neither overview nor points');
  }

  const headings = NOTE_HEADINGS[input.language] ?? NOTE_HEADINGS.en;

  const markdownSections: string[] = [];
  if (overview) markdownSections.push(`${headings.overview}\n\n${overview}`);
  if (sectionBlocks.length > 0) {
    markdownSections.push(`${headings.points}\n\n${sectionBlocks.join('\n\n')}`);
  } else if (flatBullets.length > 0) {
    markdownSections.push(`${headings.points}\n\n${flatBullets.join('\n')}`);
  }
  if (takeaway) markdownSections.push(`${headings.takeawayPrefix}${takeaway}`);

  return {
    aiSummaryMd: markdownSections.join('\n\n'),
    anchors,
    verifiedCount,
    droppedCount,
  };
}

export async function planBoardOrganization(
  config: AiConfig,
  input: AiOrganizeBoardInput,
): Promise<AiOrganizeBoardPlan> {
  const { provider } = requireReadyProvider(config);
  if (input.items.length === 0) {
    return { moves: [], newProjects: [] };
  }

  const itemAliasToId = new Map<string, string>();
  const projectAliasToId = new Map<string, string>();
  const raw = await provider.complete({
    messages: buildOrganizeBoardMessages(input.items, input.projects, input.language, {
      itemAliasToId,
      projectAliasToId,
    }),
    jsonMode: true,
    maxTokens: 4_096,
    temperature: 0.2,
    timeoutMs: AI_BATCH_TIMEOUT_MS,
  });
  const parsed = parseJsonPayload<Record<string, unknown>>(raw);
  if (!Array.isArray(parsed.moves)) {
    throw new AiError('AI_INVALID_RESPONSE', 'Board organization response is missing moves array');
  }

  const itemById = new Map(input.items.map(item => [item.id, item]));
  const projectById = new Map(input.projects.map(project => [project.id, project]));
  const projectByNameLower = new Map(
    input.projects.map(project => [project.name.trim().toLowerCase(), project]),
  );

  const seenItemIds = new Set<string>();
  const newProjectsByLower = new Map<string, string>();
  const moves: AiOrganizeBoardMove[] = [];

  for (const entry of parsed.moves) {
    const record = asRecord(entry);
    const rawItemToken = normalizeBlockId(record?.itemId);
    if (!rawItemToken) continue;
    const resolvedItemId = itemAliasToId.get(rawItemToken)
      ?? itemAliasToId.get(rawItemToken.toUpperCase())
      ?? rawItemToken;
    const item = itemById.get(resolvedItemId);
    if (!item || seenItemIds.has(item.id)) continue;

    const rawToProjectToken = normalizeBlockId(record?.toProjectId);
    const resolvedToProjectId = rawToProjectToken
      ? (projectAliasToId.get(rawToProjectToken)
        ?? projectAliasToId.get(rawToProjectToken.toUpperCase())
        ?? rawToProjectToken)
      : '';
    const rawToProjectName = typeof record?.toProjectName === 'string'
      ? record.toProjectName.replace(/\s+/g, ' ').trim()
      : '';
    const reason = typeof record?.reason === 'string'
      ? record.reason.replace(/\s+/g, ' ').trim().slice(0, 180)
      : '';

    const matched = (resolvedToProjectId ? projectById.get(resolvedToProjectId) : undefined)
      ?? (rawToProjectName ? projectByNameLower.get(rawToProjectName.toLowerCase()) : undefined);

    if (matched) {
      if (matched.id === item.projectId) continue;
      seenItemIds.add(item.id);
      moves.push({
        itemId: item.id,
        title: item.title,
        url: item.url,
        fromProjectId: item.projectId,
        toProjectId: matched.id,
        toProjectName: matched.name,
        reason,
      });
      continue;
    }

    const newName = rawToProjectName.slice(0, MAX_PROJECT_NAME_CHARS).trim();
    if (!newName || PLACEHOLDER_PROJECT_NAMES.has(newName.toLowerCase())) continue;
    const key = newName.toLowerCase();
    const canonicalNewName = newProjectsByLower.get(key) ?? newName;
    if (!newProjectsByLower.has(key)) newProjectsByLower.set(key, canonicalNewName);

    seenItemIds.add(item.id);
    moves.push({
      itemId: item.id,
      title: item.title,
      url: item.url,
      fromProjectId: item.projectId,
      toProjectId: null,
      toProjectName: canonicalNewName,
      reason,
      createProject: true,
    });
  }

  return { moves, newProjects: [...newProjectsByLower.values()] };
}

export async function planBookmarkOrganization(
  config: AiConfig,
  input: AiOrganizeBookmarkPlanInput,
): Promise<AiOrganizeBookmarkPlan> {
  const { provider } = requireReadyProvider(config);
  if (input.bookmarks.length === 0) {
    return { moves: [], newFolders: [] };
  }

  const raw = await provider.complete({
    messages: buildOrganizeBookmarksMessages(input.bookmarks, input.folders, input.language),
    jsonMode: true,
    maxTokens: 4_096,
    temperature: 0.2,
    timeoutMs: AI_BATCH_TIMEOUT_MS,
  });
  const parsed = parseJsonPayload<Record<string, unknown>>(raw);
  if (!Array.isArray(parsed.moves)) {
    throw new AiError('AI_INVALID_RESPONSE', 'Bookmark organization response is missing moves array');
  }

  const bookmarkById = new Map(input.bookmarks.map(bookmark => [bookmark.id, bookmark]));
  const folderById = new Map(input.folders.map(folder => [folder.id, folder]));
  const folderByNameLower = new Map<string, (typeof input.folders)[number]>();
  for (const folder of input.folders) {
    const titleKey = folder.title.trim().toLowerCase();
    if (titleKey && !folderByNameLower.has(titleKey)) folderByNameLower.set(titleKey, folder);
    const pathKey = folder.path.trim().toLowerCase();
    if (pathKey && !folderByNameLower.has(pathKey)) folderByNameLower.set(pathKey, folder);
  }

  const seenBookmarkIds = new Set<string>();
  const newFoldersByLower = new Map<string, string>();
  const moves: AiOrganizeBookmarkMove[] = [];

  for (const entry of parsed.moves) {
    const record = asRecord(entry);
    const bookmarkId = typeof record?.bookmarkId === 'string' ? record.bookmarkId.trim() : '';
    if (!bookmarkId || seenBookmarkIds.has(bookmarkId)) continue;
    const bookmark = bookmarkById.get(bookmarkId);
    if (!bookmark) continue;

    const rawToFolderId = typeof record?.toFolderId === 'string' ? record.toFolderId.trim() : '';
    const rawToFolderName = typeof record?.toFolderName === 'string'
      ? record.toFolderName.replace(/\s+/g, ' ').trim()
      : '';
    const reason = typeof record?.reason === 'string'
      ? record.reason.replace(/\s+/g, ' ').trim().slice(0, 180)
      : '';

    const matched = (rawToFolderId ? folderById.get(rawToFolderId) : undefined)
      ?? (rawToFolderName ? folderByNameLower.get(rawToFolderName.toLowerCase()) : undefined);

    if (matched) {
      if (matched.id === bookmark.parentId) continue;
      seenBookmarkIds.add(bookmarkId);
      moves.push({
        bookmarkId: bookmark.id,
        title: bookmark.title,
        url: bookmark.url,
        fromParentId: bookmark.parentId,
        fromFolderPath: bookmark.folderPath,
        toFolderName: matched.title,
        toFolderId: matched.id,
        reason,
      });
      continue;
    }

    if (rawToFolderId || !rawToFolderName) continue;
    const newName = rawToFolderName.slice(0, MAX_FOLDER_NAME_CHARS).trim();
    if (!newName) continue;
    if (newName.toLowerCase() === bookmark.folderPath.trim().toLowerCase()) continue;

    const key = newName.toLowerCase();
    const canonicalNewName = newFoldersByLower.get(key) ?? newName;
    if (!newFoldersByLower.has(key)) newFoldersByLower.set(key, canonicalNewName);

    seenBookmarkIds.add(bookmarkId);
    moves.push({
      bookmarkId: bookmark.id,
      title: bookmark.title,
      url: bookmark.url,
      fromParentId: bookmark.parentId,
      fromFolderPath: bookmark.folderPath,
      toFolderName: canonicalNewName,
      reason,
      createFolder: true,
    });
  }

  return { moves, newFolders: [...newFoldersByLower.values()] };
}
