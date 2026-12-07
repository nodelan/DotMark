import {
  exportLibraryData, importLibraryData, logDiagnostic, webUrl,
  type ExportedLibraryData, type ExportedPreferences, type ImportItemInput, type ImportProjectInput,
  type LibraryImportInput, type LibraryImportResult,
} from '../db/library';
import type { DotMarkJsonSnapshot } from './types';

export const DOTMARK_JSON_FORMAT = 'dotmark-export';
export const DOTMARK_JSON_VERSION = 1;

export function buildDotMarkJson(data: ExportedLibraryData, exportedAt = new Date().toISOString()): DotMarkJsonSnapshot {
  return {
    format: DOTMARK_JSON_FORMAT,
    version: DOTMARK_JSON_VERSION,
    exportedAt,
    projects: data.projects,
    items: data.items,
    ...(data.settings ? { settings: data.settings } : {}),
  };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

export function parseDotMarkJson(raw: string): LibraryImportInput {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('INVALID_JSON');
  }
  const root = asRecord(parsed);
  if (!root || root.format !== DOTMARK_JSON_FORMAT) throw new Error('INVALID_FORMAT');
  if (root.version !== DOTMARK_JSON_VERSION) throw new Error('UNSUPPORTED_VERSION');
  if (!Array.isArray(root.projects) || !Array.isArray(root.items)) throw new Error('INVALID_FORMAT');

  const projects: ImportProjectInput[] = [];
  for (const entry of root.projects) {
    const row = asRecord(entry);
    const name = asString(row?.name);
    if (!row || !name?.trim()) continue;
    projects.push({
      id: asString(row.id),
      name,
      description: asString(row.description),
      icon: asString(row.icon),
      pinned: asBoolean(row.pinned),
      sortOrder: asNumber(row.sortOrder),
      archivedAt: row.archivedAt === null ? null : asNumber(row.archivedAt),
      createdAt: asNumber(row.createdAt),
      updatedAt: asNumber(row.updatedAt),
    });
  }

  const items: ImportItemInput[] = [];
  for (const entry of root.items) {
    const row = asRecord(entry);
    const url = asString(row?.url);
    if (!row || !url) continue;
    items.push({
      id: asString(row.id),
      url,
      title: asString(row.title),
      summary: asString(row.summary),
      siteName: asString(row.siteName),
      coverUrl: asString(row.coverUrl),
      faviconUrl: asString(row.faviconUrl),
      titleEdited: asBoolean(row.titleEdited),
      summaryEdited: asBoolean(row.summaryEdited),
      coverEdited: asBoolean(row.coverEdited),
      projectId: row.projectId === null ? null : asString(row.projectId),
      readState: row.readState === 'reading' || row.readState === 'read' ? row.readState : 'unread',
      readAt: row.readAt === null ? null : asNumber(row.readAt),
      sortOrder: asNumber(row.sortOrder),
      savedAt: asNumber(row.savedAt),
      archivedAt: row.archivedAt === null ? null : asNumber(row.archivedAt),
      createdAt: asNumber(row.createdAt),
      updatedAt: asNumber(row.updatedAt),
    });
  }

  const settingsRow = asRecord(root.settings);
  const settings: Partial<ExportedPreferences> | undefined = settingsRow ? {
    language: settingsRow.language === 'zh-CN' || settingsRow.language === 'en' ? settingsRow.language : undefined,
    theme: settingsRow.theme === 'light' || settingsRow.theme === 'dark' || settingsRow.theme === 'system'
      ? settingsRow.theme : undefined,
    defaultSort: settingsRow.defaultSort === 'custom' || settingsRow.defaultSort === 'time'
      || settingsRow.defaultSort === 'name' || settingsRow.defaultSort === 'domain'
      ? settingsRow.defaultSort : undefined,
  } : undefined;

  return { projects, items, ...(settings ? { settings } : {}) };
}

export async function exportDotMarkJson(options: { includePreferences?: boolean } = {}): Promise<DotMarkJsonSnapshot> {
  try {
    const data = await exportLibraryData(options);
    const snapshot = buildDotMarkJson(data);
    await logDiagnostic('transfer', 'json-exported');
    return snapshot;
  } catch (error) {
    await logDiagnostic('transfer', 'failed');
    throw error;
  }
}

export async function importDotMarkJson(raw: string): Promise<LibraryImportResult> {
  try {
    const parsed = parseDotMarkJson(raw);
    const result = await importLibraryData(parsed);
    await logDiagnostic('transfer', 'json-imported');
    return result;
  } catch (error) {
    await logDiagnostic('transfer', 'failed');
    throw error;
  }
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function decodeHtml(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|#39);/gi, (match, entity: string) => {
    const lower = entity.toLowerCase();
    if (lower === 'amp') return '&';
    if (lower === 'lt') return '<';
    if (lower === 'gt') return '>';
    if (lower === 'quot') return '"';
    if (lower === 'apos' || lower === '#39') return "'";
    if (lower.startsWith('#x')) {
      const code = Number.parseInt(lower.slice(2), 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    if (lower.startsWith('#')) {
      const code = Number.parseInt(lower.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    return match;
  });
}

export function buildBookmarkHtml(data: ExportedLibraryData): string {
  const activeProjects = data.projects.filter(project => project.archivedAt === null);
  const activeItems = data.items.filter(item => item.archivedAt === null);
  const itemsByProject = new Map<string | null, typeof activeItems>();

  for (const item of activeItems) {
    const bucket = itemsByProject.get(item.projectId) ?? [];
    bucket.push(item);
    itemsByProject.set(item.projectId, bucket);
  }

  const lines: string[] = [
    '<!DOCTYPE NETSCAPE-Bookmark-file-1>',
    '<!-- This is an automatically generated file. -->',
    '<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">',
    '<TITLE>DotMark Bookmarks</TITLE>',
    '<H1>DotMark Bookmarks</H1>',
    '<DL><p>',
  ];

  function pushLink(item: (typeof activeItems)[number], indent: string) {
    const addedSec = Math.floor(item.savedAt / 1000);
    lines.push(`${indent}<DT><A HREF="${escapeHtml(item.url)}" ADD_DATE="${addedSec}">${escapeHtml(item.title)}</A>`);
  }

  for (const project of activeProjects) {
    const projectItems = itemsByProject.get(project.id) ?? [];
    if (!projectItems.length) continue;
    const addedSec = Math.floor(project.createdAt / 1000);
    const modifiedSec = Math.floor(project.updatedAt / 1000);
    lines.push(`    <DT><H3 ADD_DATE="${addedSec}" LAST_MODIFIED="${modifiedSec}">${escapeHtml(project.name)}</H3>`);
    lines.push('    <DL><p>');
    for (const item of projectItems) pushLink(item, '        ');
    lines.push('    </DL><p>');
  }

  for (const item of itemsByProject.get(null) ?? []) {
    pushLink(item, '    ');
  }

  lines.push('</DL><p>');
  return `${lines.join('\n')}\n`;
}

const WRAPPER_FOLDERS = new Set([
  'bookmarks',
  'bookmarks bar',
  'bookmarks toolbar',
  'bookmarks menu',
  'other bookmarks',
  'mobile bookmarks',
  'favorites',
  'favorites bar',
  'dotmark',
  'dotmark bookmarks',
  '书签',
  '书签栏',
  '其他书签',
  '移动设备书签',
  '收藏夹',
  '收藏夹栏',
  '書籤',
  '書籤列',
  '其他書籤',
]);

function readAttribute(attrs: string, name: string): string | undefined {
  const pattern = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i');
  const match = pattern.exec(attrs);
  const raw = match?.[1] ?? match?.[2] ?? match?.[3];
  return raw !== undefined ? decodeHtml(raw) : undefined;
}

export function parseBookmarkHtml(html: string): LibraryImportInput {
  if (!/<a\b|<h3\b|<dl\b/i.test(html)) throw new Error('INVALID_HTML');

  const projects: ImportProjectInput[] = [];
  const projectKeyToId = new Map<string, string>();
  const items: ImportItemInput[] = [];

  // Stack of folder labels per open <DL>. Null means top-level / wrapper folder.
  const folderStack: Array<string | null> = [];
  let pendingFolder: string | null = null;

  const tokenRegex = /<(\/)?(dl|h3|a)\b([^>]*)>([\s\S]*?)(?=<\/?(?:dl|h3|a|dt|p|dd)\b|$)/gi;
  let match: RegExpExecArray | null;

  function ensureProjectId(folderName: string | null): string | null {
    if (!folderName) return null;
    const normalized = Array.from(folderName.trim()).slice(0, 28).join('').trim();
    if (!normalized) return null;
    const lower = normalized.toLocaleLowerCase();
    const existing = projectKeyToId.get(lower);
    if (existing) return existing;
    const syntheticId = `html-folder:${projects.length + 1}`;
    projectKeyToId.set(lower, syntheticId);
    projects.push({ id: syntheticId, name: normalized });
    return syntheticId;
  }

  function currentFolder(): string | null {
    for (let index = folderStack.length - 1; index >= 0; index--) {
      if (folderStack[index]) return folderStack[index]!;
    }
    return null;
  }

  while ((match = tokenRegex.exec(html)) !== null) {
    const closing = Boolean(match[1]);
    const tag = match[2]!.toLowerCase();
    const attrs = match[3] ?? '';
    const trailing = match[4] ?? '';

    if (tag === 'dl') {
      if (closing) {
        if (folderStack.length > 0) folderStack.pop();
        pendingFolder = null;
      } else {
        folderStack.push(pendingFolder);
        pendingFolder = null;
      }
      continue;
    }

    if (closing) continue;

    if (tag === 'h3') {
      const label = decodeHtml(trailing.replace(/<[^>]*>/g, '')).trim();
      pendingFolder = label && !WRAPPER_FOLDERS.has(label.toLocaleLowerCase()) ? label : null;
      continue;
    }

    if (tag === 'a') {
      const href = readAttribute(attrs, 'href');
      const valid = webUrl(href);
      if (!valid) continue;
      const title = decodeHtml(trailing.replace(/<[^>]*>/g, '')).trim() || valid.href;
      const addDateRaw = readAttribute(attrs, 'add_date');
      const addDateSec = addDateRaw ? Number.parseInt(addDateRaw, 10) : Number.NaN;
      const savedAt = Number.isFinite(addDateSec) && addDateSec > 0
        ? (addDateSec > 1e12 ? addDateSec : addDateSec * 1000)
        : undefined;
      const projectId = ensureProjectId(currentFolder());
      items.push({ url: valid.href, title, projectId, savedAt });
    }
  }

  return { projects, items };
}

export async function exportBookmarkHtml(): Promise<string> {
  try {
    const data = await exportLibraryData();
    const html = buildBookmarkHtml(data);
    await logDiagnostic('transfer', 'html-exported');
    return html;
  } catch (error) {
    await logDiagnostic('transfer', 'failed');
    throw error;
  }
}

export async function importBookmarkHtml(html: string): Promise<LibraryImportResult> {
  try {
    const parsed = parseBookmarkHtml(html);
    const result = await importLibraryData(parsed);
    await logDiagnostic('transfer', 'html-imported');
    return result;
  } catch (error) {
    await logDiagnostic('transfer', 'failed');
    throw error;
  }
}
