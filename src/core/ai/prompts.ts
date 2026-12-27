import type { Language } from '../db/types';
import {
  AiError,
  type AiChatMessage,
  type AiClassifyInput,
  type AiNoteGenInput,
  type AiOrganizeBoardItemInput,
  type AiOrganizeBookmarkFolderInput,
  type AiOrganizeBookmarkInput,
  type AiSummaryInput,
  type PageBlock,
} from './types';

export const MAX_NOTE_GEN_BLOCKS = 80;
export const MAX_NOTE_GEN_CHARS = 12_000;
export const MAX_ORGANIZE_BOARD_ITEMS = 60;
export const MAX_ORGANIZE_BOOKMARKS = 80;

const MAX_SUMMARY_BLOCKS = 12;
const MAX_SUMMARY_EXCERPT_CHARS = 2_400;

const AI_LANGUAGE_LABELS: Record<Language, string> = {
  'zh-CN': 'Simplified Chinese (简体中文)',
  'zh-TW': 'Traditional Chinese (繁體中文)',
  en: 'English',
  ja: 'Japanese (日本語)',
  es: 'Spanish (Español)',
};

export const LANGUAGE_EXAMPLE_NAMES: Record<Language, { folder: string; subfolder: string; subtopic: string }> = {
  'zh-CN': { folder: '开发工具', subfolder: '实用工具', subtopic: '核心资料' },
  'zh-TW': { folder: '開發工具', subfolder: '實用工具', subtopic: '核心資料' },
  en: { folder: 'Dev Tools', subfolder: 'Utilities', subtopic: 'Core Docs' },
  ja: { folder: '開発ツール', subfolder: '実用ツール', subtopic: '主要資料' },
  es: { folder: 'Herramientas', subfolder: 'Utilidades', subtopic: 'Guías clave' },
};

export const languageLabel = (language: Language): string =>
  AI_LANGUAGE_LABELS[language] ?? AI_LANGUAGE_LABELS.en;

export const NO_TRIAGE_FOLDER_RULE = 'NEVER create generic catch-all, triage, inbox, unsorted, or miscellaneous folders or groups (such as "待整理", "待整理收藏", "未整理", "未分类", "其他", "其他项目", "其他书签", "杂项", "暂存", "Unsorted", "To Be Organized", "Inbox", "Other", "Misc", "未分類", "その他", "Sin organizar", "Otros"). If an item does not clearly fit an existing folder or a specific, meaningful topic folder, OMIT it so it stays untouched in its original location.';

const DISALLOWED_AI_FOLDER_EXACT = new Set([
  'null',
  'none',
  'nil',
  'n/a',
  'na',
  'undefined',
  'new',
  'unknown',
  'default',
  'temp',
  'tmp',
  'temporary',
  'inbox',
  'triage',
  'unsorted',
  'unorganized',
  'uncategorized',
  'unclassified',
  'unfiled',
  'unassigned',
  'pending',
  'general',
  'general bookmarks',
  'general links',
  'general items',
  'general sites',
  'general websites',
  'general resources',
  'reading inbox',
  'bookmark inbox',
  'misc',
  'misc stuff',
  'miscellaneous',
  'miscellaneous stuff',
  'other',
  'others',
  '收件箱',
  '暂存',
  '暫存',
  '暂存收藏',
  '暫存收藏',
  '暂存书签',
  '暫存書籤',
  '待定',
  '未分配',
  '无分类',
  '無分類',
  '通用收藏',
  '综合其他',
  '綜合其他',
  '受信トレイ',
  '一時保存',
  '一時フォルダ',
  'あとで読む',
  '後で読む',
  '保留',
  'bandeja de entrada',
  'pendientes',
  'varios',
  'miscelanea',
  'miscelánea',
]);

const DISALLOWED_AI_FOLDER_PATTERNS: readonly RegExp[] = [
  /^(?:待|未|暂|暫|要)(?:整理|分类|分類|归类|歸類|归档|歸檔|处理|處理|分配)/u,
  /^(?:其他|其它|杂项|雜項|零散|杂七杂八|雜七雜八)(?:的)?(?:收藏夹|收藏夾|收藏|书签|書籤|项目|項目|网页|網頁|链接|連結|分类|分類|内容|內容|资料|資料|网站|網站|资源|資源|文件夹|文件夾|目录|目錄|条目|條目|类|類){0,3}$/u,
  /^(?:to\s+(?:be\s+)?(?:organize[d]?|sort(?:ed)?|categorize[d]?|file[d]?|classify|classified)|pending\s+(?:organization|sorting|triage|bookmarks?|items?|links?|favorites?|favourites?|collection)|saved\s+for\s+later|(?:reading|bookmark|link|tab)\s+inbox)$/i,
  /^(?:un(?:sorted|organized|categorized|classified|filed|assigned)|misc(?:ellaneous)?|others?|general)(?:\s+(?:bookmarks?|items?|links?|favorites?|favourites?|pages?|projects?|collection|folders?|categor(?:y|ies)|websites?|sites?|resources?|stuff|content|tabs?)){0,2}$/i,
  /^(?:未整理|未分類|要整理|整理待ち|その他|雑多)(?:の|な)?(?:ブックマーク|プロジェクト|ページ|リンク|お気に入り|フォルダ|アイテム|サイト|資料|コンテンツ|分類){0,2}$/u,
  /^(?:(?:marcadores|p[aá]ginas|enlaces|elementos|proyectos|favoritos|carpetas)\s+)?(?:sin|por|para|pendientes?\s+de)\s+(?:organizar|clasificar|ordenar|categor[ií]a|revisar)$/i,
  /^(?:otr[oa]s?(?:\s+(?:marcadores|proyectos|enlaces|favoritos|p[aá]ginas|carpetas|elementos|sitios|recursos))?|(?:elementos|enlaces|marcadores|p[aá]ginas)\s+varios|varios|miscel[aá]nea)$/i,
];

const LEADING_FOLDER_DECORATORS_RE = /^[\p{Extended_Pictographic}\p{Symbol}\uFE0F\u200D•·\-–—_:*#|/\\]+/u;
const TRAILING_FOLDER_DECORATORS_RE = /[\p{Extended_Pictographic}\p{Symbol}\uFE0F\u200D•·\-–—_:*#|/\\]+$/u;
const TRAILING_PAREN_RE = /^(.+?)\s*[（(]([^()（）]*)[)）]$/u;
const COMPOUND_SEPARATOR_RE = /\s*[/·•&+、・|｜]\s*/u;

function stripFolderDecorators(raw: string): string {
  let normalized = raw.replace(/\s+/g, ' ').trim();
  const pairs: ReadonlyArray<[string, string]> = [
    ['【', '】'],
    ['[', ']'],
    ['「', '」'],
    ['『', '』'],
    ['《', '》'],
    ['(', ')'],
    ['（', '）'],
    ['"', '"'],
    ["'", "'"],
  ];
  let changed = true;
  while (changed && normalized.length > 0) {
    changed = false;
    const stripped = normalized
      .replace(LEADING_FOLDER_DECORATORS_RE, '')
      .replace(TRAILING_FOLDER_DECORATORS_RE, '')
      .trim();
    if (stripped !== normalized) {
      normalized = stripped;
      changed = true;
    }
    if (normalized.length < 2) break;
    for (const [open, close] of pairs) {
      if (normalized.startsWith(open) && normalized.endsWith(close)) {
        normalized = normalized.slice(open.length, normalized.length - close.length).trim();
        changed = true;
      }
    }
  }
  return normalized.toLowerCase();
}

function isDisallowedNormalizedFolderName(normalized: string, depth = 0): boolean {
  if (!normalized) return true;
  if (DISALLOWED_AI_FOLDER_EXACT.has(normalized)) return true;
  if (DISALLOWED_AI_FOLDER_PATTERNS.some(pattern => pattern.test(normalized))) return true;
  if (depth >= 2) return false;

  const parenMatch = TRAILING_PAREN_RE.exec(normalized);
  if (parenMatch) {
    const base = stripFolderDecorators(parenMatch[1] ?? '');
    const inner = stripFolderDecorators(parenMatch[2] ?? '');
    if (base && isDisallowedNormalizedFolderName(base, depth + 1)
      && (!inner || isDisallowedNormalizedFolderName(inner, depth + 1))) {
      return true;
    }
  }

  const parts = normalized.split(COMPOUND_SEPARATOR_RE).map(part => stripFolderDecorators(part)).filter(Boolean);
  if (parts.length >= 2 && parts.every(part => isDisallowedNormalizedFolderName(part, depth + 1))) {
    return true;
  }

  return false;
}

export function isDisallowedAiFolderName(name: string): boolean {
  return isDisallowedNormalizedFolderName(stripFolderDecorators(name));
}

export function buildLanguageRule(language: Language, targetFields = 'all generated text'): string {
  const label = languageLabel(language);
  return `LANGUAGE REQUIREMENT (HIGHEST PRIORITY): The user's active language is ${label}. Before generating anything, lock your output language to ${label}. You MUST write ${targetFields} strictly in ${label}, even when webpage titles, URLs, or existing folder names are in English or another language. Keep universally recognized brand/tech acronyms (e.g., AI, API, VPN, GitHub, SQL) natural within ${label}, and NEVER default new folder, project, or group names to English unless the user's language is English.`;
}

const cleanText = (text: string, maxChars: number): string =>
  text.replace(/\s+/g, ' ').trim().slice(0, maxChars);

function formatBlocksForPrompt(blocks: PageBlock[], maxBlocks: number, maxChars: number): string {
  const lines: string[] = [];
  let totalChars = 0;
  for (const block of blocks.slice(0, maxBlocks)) {
    const body = cleanText(block.text || block.exactQuote, 500);
    if (!body) continue;
    const headingPrefix = block.heading ? ` (${cleanText(block.heading, 80)})` : '';
    const line = `[${block.blockId}]${headingPrefix} ${body}`;
    if (totalChars > 0 && totalChars + line.length + 1 > maxChars) break;
    const clipped = totalChars === 0 && line.length > maxChars ? line.slice(0, maxChars) : line;
    lines.push(clipped);
    totalChars += clipped.length + 1;
  }
  return lines.join('\n');
}

export function extractTopLevelJsonObjects(raw: string): string[] {
  const results: string[] = [];
  let cursor = 0;

  while (cursor < raw.length) {
    const start = raw.indexOf('{', cursor);
    if (start < 0) break;
    let depth = 0;
    let inString = false;
    let escaped = false;
    let end = -1;

    for (let i = start; i < raw.length; i++) {
      const ch = raw[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === '{') {
        depth += 1;
      } else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }

    if (end >= start) {
      results.push(raw.slice(start, end + 1));
      cursor = end + 1;
    } else {
      break;
    }
  }
  return results;
}

const VALID_SIMPLE_JSON_ESCAPES = new Set(['"', '\\', '/', 'b', 'f', 'n', 'r', 't']);

function stripReasoningBlocks(raw: string): string {
  return raw
    .replace(/^\uFEFF/, '')
    .replace(/<(?:think|thinking)>[\s\S]*?<\/(?:think|thinking)>/gi, '')
    .trim();
}

function stripUnclosedReasoningPrefix(raw: string): string {
  const withoutBom = raw.replace(/^\uFEFF/, '').trim();
  if (!/^<(?:think|thinking)\b/i.test(withoutBom)) return '';
  const firstBrace = withoutBom.search(/[{[]/);
  return firstBrace > 0 ? withoutBom.slice(firstBrace).trim() : '';
}

function formatJsonErrorPreview(raw: string): string {
  const collapsed = raw.replace(/\s+/g, ' ').trim();
  if (!collapsed) return '""';
  const snippet = collapsed.length > 80 ? `${collapsed.slice(0, 77)}...` : collapsed;
  return JSON.stringify(snippet);
}

function normalizeSmartQuotes(raw: string): string {
  return raw.replace(/[\u201C\u201D]/g, '"');
}

function sanitizeLooseJson(raw: string): string {
  // Pass 1: repair invalid escapes & raw control chars inside strings; strip JS comments outside strings.
  let withoutComments = '';
  let inString = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (inString) {
      if (ch === '\\') {
        const next = raw[i + 1];
        if (next === undefined) {
          withoutComments += '\\\\';
        } else if (VALID_SIMPLE_JSON_ESCAPES.has(next)) {
          withoutComments += `\\${next}`;
          i += 1;
        } else if (next === 'u' && /^[0-9a-fA-F]{4}$/.test(raw.slice(i + 2, i + 6))) {
          withoutComments += raw.slice(i, i + 6);
          i += 5;
        } else if (next === "'") {
          withoutComments += "'";
          i += 1;
        } else {
          withoutComments += `\\\\${next}`;
          i += 1;
        }
      } else if (ch === '"') {
        withoutComments += ch;
        inString = false;
      } else if (ch === '\n') {
        withoutComments += '\\n';
      } else if (ch === '\r') {
        withoutComments += '\\r';
      } else if (ch === '\t') {
        withoutComments += '\\t';
      } else if (ch.charCodeAt(0) >= 0x20) {
        withoutComments += ch;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      withoutComments += ch;
    } else if (ch === '/' && raw[i + 1] === '/') {
      i += 2;
      while (i < raw.length && raw[i] !== '\n') i += 1;
      if (i < raw.length) withoutComments += '\n';
    } else if (ch === '/' && raw[i + 1] === '*') {
      i += 2;
      while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) i += 1;
      i += 1;
    } else {
      withoutComments += ch;
    }
  }

  // Pass 2: strip trailing commas before `}` or `]` outside strings.
  let cleaned = '';
  inString = false;
  let escaped = false;
  for (let i = 0; i < withoutComments.length; i++) {
    const ch = withoutComments[i]!;
    if (inString) {
      cleaned += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      cleaned += ch;
      continue;
    }
    if (ch === ',') {
      let next = i + 1;
      while (next < withoutComments.length && /\s/.test(withoutComments[next]!)) next += 1;
      if (withoutComments[next] === '}' || withoutComments[next] === ']') continue;
    }
    cleaned += ch;
  }
  return cleaned.trim();
}

function tryParseJsonObject<T>(candidate: string, depth = 0): T | null {
  try {
    const parsed = JSON.parse(candidate) as unknown;
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as T;
    }
    if (typeof parsed === 'string' && depth === 0 && parsed.includes('{')) {
      const unwrapped = parsed.trim();
      return tryParseJsonObject<T>(unwrapped, 1) ?? tryParseJsonObject<T>(sanitizeLooseJson(unwrapped), 1);
    }
  } catch {
    // Ignore and let caller try fallback strategies.
  }
  return null;
}

function repairTruncatedJsonObject<T>(raw: string): T | null {
  const start = raw.indexOf('{');
  if (start < 0) return null;
  const text = sanitizeLooseJson(raw.slice(start));
  if (!text.startsWith('{')) return null;

  const stack: Array<'{' | '['> = [];
  const cuts: Array<{ pos: number; stack: Array<'{' | '['> }> = [];
  let inString = false;
  let escaped = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{' || ch === '[') {
      stack.push(ch);
    } else if (ch === '}' || ch === ']') {
      const expected = ch === '}' ? '{' : '[';
      if (stack.at(-1) === expected) {
        stack.pop();
        if (stack.length >= 1) cuts.push({ pos: i + 1, stack: [...stack] });
      }
    } else if (ch === ',' && (stack.at(-1) === '[' || (stack.length === 1 && stack[0] === '{'))) {
      cuts.push({ pos: i, stack: [...stack] });
    }
  }

  for (let idx = cuts.length - 1, tries = 0; idx >= 0 && tries < 24; idx -= 1, tries += 1) {
    const cut = cuts[idx]!;
    const prefix = text.slice(0, cut.pos).trimEnd().replace(/,\s*$/, '');
    const suffix = [...cut.stack].reverse().map(open => (open === '{' ? '}' : ']')).join('');
    const parsed = tryParseJsonObject<Record<string, unknown>>(`${prefix}${suffix}`);
    if (parsed && Object.keys(parsed).length > 0) {
      return parsed as T;
    }
  }
  return null;
}

function tryParseJsonArrayOfObjects(candidate: string): Record<string, unknown>[] | null {
  try {
    const parsed = JSON.parse(candidate) as unknown;
    if (!Array.isArray(parsed) || parsed.length === 0) return null;
    const objects = parsed.filter((entry): entry is Record<string, unknown> =>
      entry !== null && typeof entry === 'object' && !Array.isArray(entry));
    return objects.length > 0 ? objects : null;
  } catch {
    return null;
  }
}

export function parseJsonArrayOfObjects(raw: string): Record<string, unknown>[] | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const cleaned = stripReasoningBlocks(trimmed);
  const sources = [cleaned, stripUnclosedReasoningPrefix(trimmed), trimmed].filter(Boolean);

  for (const source of sources) {
    const unfenced = source.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
    const arrayStart = unfenced.indexOf('[');
    if (arrayStart >= 0) {
      const slice = unfenced.slice(arrayStart);
      const direct = tryParseJsonArrayOfObjects(slice) ?? tryParseJsonArrayOfObjects(sanitizeLooseJson(slice));
      if (direct) return direct;
      // Truncated root array: wrap inside an object so repairTruncatedJsonObject salvages complete entries.
      const repaired = repairTruncatedJsonObject<{ items?: unknown[] }>(`{"items":${slice}`);
      if (Array.isArray(repaired?.items) && repaired.items.length > 0) {
        const objects = repaired.items.filter((entry): entry is Record<string, unknown> =>
          entry !== null && typeof entry === 'object' && !Array.isArray(entry));
        if (objects.length > 0) return objects;
      }
    }

    // NDJSON / consecutive top-level JSON objects (e.g. one assignment object per line).
    const extracted = extractTopLevelJsonObjects(unfenced);
    if (extracted.length > 1) {
      const objects: Record<string, unknown>[] = [];
      for (const chunk of extracted) {
        const obj = tryParseJsonObject<Record<string, unknown>>(chunk)
          ?? tryParseJsonObject<Record<string, unknown>>(sanitizeLooseJson(chunk));
        if (obj) objects.push(obj);
      }
      if (objects.length > 0) return objects;
    }
  }
  return null;
}

export function parseJsonPayload<T>(raw: string): T {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new AiError('AI_INVALID_RESPONSE', 'Empty AI response');
  }

  const cleaned = stripReasoningBlocks(trimmed);
  const unclosedPrefix = stripUnclosedReasoningPrefix(trimmed);
  const sources = [cleaned, unclosedPrefix, trimmed].filter(Boolean);
  const candidates: string[] = [];

  for (const source of sources) {
    const fencedBlocks: string[] = [];
    const fenceRe = /```(?:json)?\s*([\s\S]*?)```/gi;
    let match: RegExpExecArray | null;
    while ((match = fenceRe.exec(source)) !== null) {
      const inner = match[1]?.trim();
      if (inner) fencedBlocks.push(inner);
    }
    fencedBlocks.sort((a, b) => Number(b.startsWith('{')) - Number(a.startsWith('{')) || b.length - a.length);
    candidates.push(...fencedBlocks);

    const unfenced = source
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/i, '')
      .trim();
    if (unfenced) candidates.push(unfenced);

    const extracted = extractTopLevelJsonObjects(unfenced).sort((a, b) => b.length - a.length);
    candidates.push(...extracted);
  }

  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    const strict = tryParseJsonObject<T>(candidate);
    if (strict) return strict;
    const sanitized = sanitizeLooseJson(candidate);
    if (sanitized && sanitized !== candidate) {
      const loose = tryParseJsonObject<T>(sanitized);
      if (loose) return loose;
    }
    if (/[\u201C\u201D]/.test(candidate)) {
      const smartNormalized = sanitizeLooseJson(normalizeSmartQuotes(candidate));
      const smartParsed = tryParseJsonObject<T>(smartNormalized);
      if (smartParsed) return smartParsed;
    }
  }

  for (const source of sources) {
    const unfenced = source.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
    const repaired = repairTruncatedJsonObject<T>(unfenced);
    if (repaired) return repaired;
    if (/[\u201C\u201D]/.test(unfenced)) {
      const smartRepaired = repairTruncatedJsonObject<T>(normalizeSmartQuotes(unfenced));
      if (smartRepaired) return smartRepaired;
    }
  }

  throw new AiError(
    'AI_INVALID_RESPONSE',
    `Malformed JSON payload from AI provider (len=${trimmed.length}, preview=${formatJsonErrorPreview(trimmed)})`,
  );
}

export function buildSummaryMessages(input: AiSummaryInput): AiChatMessage[] {
  const excerpt = input.blocks?.length
    ? formatBlocksForPrompt(input.blocks, MAX_SUMMARY_BLOCKS, MAX_SUMMARY_EXCERPT_CHARS)
    : '';
  const payload = {
    outputLanguage: languageLabel(input.language),
    title: cleanText(input.title, 240),
    url: input.url.trim(),
    ...(input.summary ? { existingSummary: cleanText(input.summary, 400) } : {}),
    ...(excerpt ? { excerpt } : {}),
  };

  return [
    {
      role: 'system',
      content: [
        buildLanguageRule(input.language, 'the summary'),
        `You summarize saved webpages for DotMark in ${languageLabel(input.language)}.`,
        'Return ONLY a valid JSON object matching: {"summary": string}.',
        'Write 1-2 crisp, factual sentences under 220 characters with no markdown formatting or filler.',
      ].join(' '),
    },
    {
      role: 'user',
      content: JSON.stringify(payload),
    },
  ];
}

export function buildClassifyMessages(input: AiClassifyInput): AiChatMessage[] {
  const payload = {
    outputLanguage: languageLabel(input.language),
    title: cleanText(input.title, 240),
    url: input.url.trim(),
    summary: cleanText(input.summary ?? '', 400),
    existingProjects: input.projects.map(project => ({
      id: project.id,
      name: cleanText(project.name, 60),
      ...(project.description ? { description: cleanText(project.description, 140) } : {}),
    })),
  };

  return [
    {
      role: 'system',
      content: [
        buildLanguageRule(input.language, 'the reason'),
        `You classify a webpage into one of the user's existing DotMark projects and write reasons in ${languageLabel(input.language)}.`,
        'Return ONLY a valid JSON object matching: {"projectId": string | null, "reason": string}.',
        'You MUST choose projectId exclusively from existingProjects[].id, or return null if no existing project is a clear match. Never invent new IDs.',
      ].join(' '),
    },
    {
      role: 'user',
      content: JSON.stringify(payload),
    },
  ];
}

export function buildNoteGenMessages(input: AiNoteGenInput): AiChatMessage[] {
  const formattedBlocks = formatBlocksForPrompt(input.blocks, MAX_NOTE_GEN_BLOCKS, MAX_NOTE_GEN_CHARS);

  return [
    {
      role: 'system',
      content: [
        buildLanguageRule(input.language, 'the overview, section headings, point labels, details, and takeaway'),
        `You write well-structured Markdown reading notes for DotMark in ${languageLabel(input.language)}.`,
        'Return ONLY a valid JSON object matching: {"overview": string, "sections": [{"heading": string, "points": [{"label": string, "detail": string, "blockId": string}]}], "takeaway"?: string}.',
        'Write a crisp 1-2 sentence overview (use **bold** or `code` for key terms), organize 3-8 high-signal points into 1-3 logical sections with clear headings, and optionally add a 1-sentence takeaway.',
        'In each point, keep label concise (2-8 words) and detail clear and informative with inline Markdown (**bold**, `code`) where helpful.',
        'Every point.blockId MUST exactly match one of the provided [B...] block IDs from the user message. Never fabricate or alter block IDs.',
      ].join(' '),
    },
    {
      role: 'user',
      content: [
        `Output Language: ${languageLabel(input.language)}`,
        `Title: ${cleanText(input.title, 240)}`,
        `URL: ${input.pageUrl.trim()}`,
        'Blocks:',
        formattedBlocks,
      ].join('\n'),
    },
  ];
}

export interface OrganizeBoardPromptAliases {
  itemAliasToId?: Map<string, string>;
  projectAliasToId?: Map<string, string>;
}

export function buildOrganizeBoardMessages(
  items: AiOrganizeBoardItemInput[],
  projects: Array<{ id: string; name: string; description?: string }>,
  language: Language,
  aliases?: OrganizeBoardPromptAliases,
): AiChatMessage[] {
  const projectIdToAlias = new Map<string, string>();
  const compactProjects = projects.map((project, index) => {
    const alias = `P${index + 1}`;
    projectIdToAlias.set(project.id, alias);
    aliases?.projectAliasToId?.set(alias, project.id);
    return {
      id: alias,
      name: cleanText(project.name, 60),
      ...(project.description ? { description: cleanText(project.description, 120) } : {}),
    };
  });

  const compactItems = items.slice(0, MAX_ORGANIZE_BOARD_ITEMS).map((item, index) => {
    const alias = `I${index + 1}`;
    aliases?.itemAliasToId?.set(alias, item.id);
    return {
      id: alias,
      title: cleanText(item.title, 180),
      url: item.url.trim(),
      summary: cleanText(item.summary, 200),
      projectId: item.projectId ? (projectIdToAlias.get(item.projectId) ?? item.projectId) : null,
    };
  });

  const payload = {
    outputLanguage: languageLabel(language),
    projects: compactProjects,
    items: compactItems,
  };

  return [
    {
      role: 'system',
      content: [
        buildLanguageRule(language, 'every newly created project name (toProjectName) and reason'),
        `You organize DotMark board cards into project folders and write concise reasons in ${languageLabel(language)}.`,
        'Return ONLY a valid JSON object matching: {"moves": [{"itemId": string, "toProjectId": string | null, "toProjectName": string, "reason": string}]}.',
        'Use the exact short IDs provided in the input (items[].id like "I1" and projects[].id like "P1"). Never invent itemId values.',
        'Classify unsorted items (where projectId is null) ONLY when they clearly fit an existing project or a specific, meaningful topic project; for already-assigned items, only include them if they clearly belong in a different project. If an item does not clearly belong anywhere, OMIT it from moves so it stays untouched in its original location.',
        'Strongly prefer matching an existing project from projects[] ("P1".."Pm") whenever an item fits.',
        `When unsorted items share a clear specific topic that does not fit any existing project, set toProjectId to null and provide a concise, specific toProjectName (<= 28 chars) strictly written in ${languageLabel(language)}. Merge related unmatched items into broad, cohesive topic project folders rather than creating fragmented 1-2 item folders.`,
        NO_TRIAGE_FOLDER_RULE,
      ].join(' '),
    },
    {
      role: 'user',
      content: JSON.stringify(payload),
    },
  ];
}

export function buildOrganizeBookmarksMessages(
  bookmarks: AiOrganizeBookmarkInput[],
  folders: AiOrganizeBookmarkFolderInput[],
  language: Language,
): AiChatMessage[] {
  const payload = {
    outputLanguage: languageLabel(language),
    folders: folders.map(folder => ({
      id: folder.id,
      title: cleanText(folder.title, 60),
      path: cleanText(folder.path, 160),
    })),
    bookmarks: bookmarks.slice(0, MAX_ORGANIZE_BOOKMARKS).map(bookmark => ({
      id: bookmark.id,
      title: cleanText(bookmark.title, 180),
      url: bookmark.url.trim(),
      parentId: bookmark.parentId,
      folderPath: cleanText(bookmark.folderPath, 140),
    })),
  };

  return [
    {
      role: 'system',
      content: [
        buildLanguageRule(language, 'every newly created folder name (toFolderName) and reason'),
        `You organize browser bookmarks into clean folders and write concise reasons in ${languageLabel(language)}.`,
        'Return ONLY a valid JSON object matching: {"moves": [{"bookmarkId": string, "toFolderId": string | null, "toFolderName": string, "reason": string}]}.',
        `Only include bookmarks that should move to a different folder. Prefer existing folders[].id; only set toFolderId to null with a clear, specific topic toFolderName strictly in ${languageLabel(language)} when a new folder is warranted. If a bookmark has no clear destination, OMIT it so it stays in its original folder untouched. Never invent bookmarkId values.`,
        NO_TRIAGE_FOLDER_RULE,
      ].join(' '),
    },
    {
      role: 'user',
      content: JSON.stringify(payload),
    },
  ];
}
