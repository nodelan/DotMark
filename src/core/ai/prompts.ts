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

const languageLabel = (language: Language): string =>
  language === 'zh-CN' ? 'Simplified Chinese (简体中文)' : 'English';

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

function extractTopLevelJsonObjects(raw: string): string[] {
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

export function parseJsonPayload<T>(raw: string): T {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new AiError('AI_INVALID_RESPONSE', 'Empty AI response');
  }

  const candidates: string[] = [];
  const unfenced = trimmed
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  if (unfenced) candidates.push(unfenced);

  const fencedMatch = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (fencedMatch?.[1]?.trim()) {
    candidates.push(fencedMatch[1].trim());
  }

  candidates.push(...extractTopLevelJsonObjects(unfenced));
  candidates.push(...extractTopLevelJsonObjects(trimmed));

  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    try {
      const parsed = JSON.parse(candidate) as unknown;
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as T;
      }
    } catch {
      // Try next extraction strategy.
    }
  }

  throw new AiError('AI_INVALID_RESPONSE', 'Malformed JSON payload from AI provider');
}

export function buildSummaryMessages(input: AiSummaryInput): AiChatMessage[] {
  const excerpt = input.blocks?.length
    ? formatBlocksForPrompt(input.blocks, MAX_SUMMARY_BLOCKS, MAX_SUMMARY_EXCERPT_CHARS)
    : '';
  const payload = {
    title: cleanText(input.title, 240),
    url: input.url.trim(),
    ...(input.summary ? { existingSummary: cleanText(input.summary, 400) } : {}),
    ...(excerpt ? { excerpt } : {}),
  };

  return [
    {
      role: 'system',
      content: [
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
    projects: compactProjects,
    items: compactItems,
  };

  return [
    {
      role: 'system',
      content: [
        `You organize DotMark board cards into project folders and write concise reasons in ${languageLabel(language)}.`,
        'Return ONLY a valid JSON object matching: {"moves": [{"itemId": string, "toProjectId": string | null, "toProjectName": string, "reason": string}]}.',
        'Use the exact short IDs provided in the input (items[].id like "I1" and projects[].id like "P1"). Never invent itemId values.',
        'Classify EVERY unsorted item (where projectId is null) into a suitable project instead of returning an empty moves array; for already-assigned items, only include them if they clearly belong in a different project.',
        'Strongly prefer matching an existing project from projects[] ("P1".."Pm") whenever an item fits.',
        'When unsorted items do not fit any existing project, set toProjectId to null and provide a concise, broad toProjectName (<= 28 chars). Merge loosely related unmatched items into a small number of broad, cohesive new project folders rather than creating fragmented 1-2 item folders unless items are truly unrelated.',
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
        `You organize browser bookmarks into clean folders and write concise reasons in ${languageLabel(language)}.`,
        'Return ONLY a valid JSON object matching: {"moves": [{"bookmarkId": string, "toFolderId": string | null, "toFolderName": string, "reason": string}]}.',
        'Only include bookmarks that should move to a different folder. Prefer existing folders[].id; only set toFolderId to null with a clear toFolderName when a new folder is warranted. Never invent bookmarkId values.',
      ].join(' '),
    },
    {
      role: 'user',
      content: JSON.stringify(payload),
    },
  ];
}
