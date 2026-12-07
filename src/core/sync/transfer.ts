import {
  exportLibraryData, importLibraryData, logDiagnostic, webUrl,
  type ExportedLibraryData, type ExportedPreferences, type ImportItemInput, type ImportNoteInput,
  type ImportProjectInput, type LibraryImportInput, type LibraryImportResult,
} from '../db/library';
import type { NoteAnchor } from '../db/types';
import {
  BOOKMARK_PERMISSION, extractChromeBookmarksFromTree, getLocalBookmarksStore, mergeIntoLocalBookmarksStore,
} from './bookmarks';
import type {
  DotMarkJsonSnapshot, LocalBookmarkEntry, LocalBookmarkImportInput, LocalBookmarkMergeResult,
} from './types';

export const DOTMARK_JSON_FORMAT = 'dotmark-export';
export const DOTMARK_JSON_VERSION = 2;

export function buildDotMarkJson(data: ExportedLibraryData, exportedAt = new Date().toISOString()): DotMarkJsonSnapshot {
  return {
    format: DOTMARK_JSON_FORMAT,
    version: DOTMARK_JSON_VERSION,
    exportedAt,
    projects: data.projects,
    items: data.items,
    notes: data.notes,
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

function parseAnchors(value: unknown): NoteAnchor[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const anchors: NoteAnchor[] = [];
  for (const entry of value) {
    const row = asRecord(entry);
    const blockId = asString(row?.blockId);
    const point = asString(row?.point);
    const exactQuote = asString(row?.exactQuote);
    const textFragmentUrl = asString(row?.textFragmentUrl);
    if (!row || !blockId || !point || !exactQuote || !textFragmentUrl) continue;
    anchors.push({
      blockId,
      point,
      exactQuote,
      textFragmentUrl,
      ...(asString(row.heading) !== undefined ? { heading: asString(row.heading) } : {}),
      ...(asString(row.headingId) !== undefined ? { headingId: asString(row.headingId) } : {}),
      ...(asString(row.prefix) !== undefined ? { prefix: asString(row.prefix) } : {}),
      ...(asString(row.suffix) !== undefined ? { suffix: asString(row.suffix) } : {}),
      ...(asString(row.imageUrl) !== undefined ? { imageUrl: asString(row.imageUrl) } : {}),
    });
  }
  return anchors;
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
  if (root.version !== 1 && root.version !== DOTMARK_JSON_VERSION) throw new Error('UNSUPPORTED_VERSION');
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

  const notes: ImportNoteInput[] = [];
  if (Array.isArray(root.notes)) {
    for (const entry of root.notes) {
      const row = asRecord(entry);
      if (!row) continue;
      const itemId = asString(row.itemId);
      const sourceUrl = asString(row.sourceUrl);
      if (!itemId && !sourceUrl) continue;
      notes.push({
        id: asString(row.id),
        itemId,
        sourceUrl,
        handwrittenMd: asString(row.handwrittenMd),
        aiSummaryMd: asString(row.aiSummaryMd),
        displayMode: row.displayMode === 'rich' ? 'rich' : 'text',
        anchors: parseAnchors(row.anchors),
        createdAt: asNumber(row.createdAt),
        updatedAt: asNumber(row.updatedAt),
      });
    }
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

  return { projects, items, notes, ...(settings ? { settings } : {}) };
}

export async function exportDotMarkJson(
  options: { includePreferences?: boolean; includeNotes?: boolean } = {},
): Promise<DotMarkJsonSnapshot> {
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

interface HtmlFolderNode {
  name: string;
  folders: Map<string, HtmlFolderNode>;
  bookmarks: LocalBookmarkEntry[];
}

export function buildBookmarkHtml(bookmarks: LocalBookmarkEntry[]): string {
  const root: HtmlFolderNode = { name: '', folders: new Map(), bookmarks: [] };

  for (const entry of bookmarks) {
    let cursor = root;
    for (const segment of entry.folderPath) {
      const cleaned = segment.trim();
      if (!cleaned) continue;
      const key = cleaned.toLocaleLowerCase();
      let child = cursor.folders.get(key);
      if (!child) {
        child = { name: cleaned, folders: new Map(), bookmarks: [] };
        cursor.folders.set(key, child);
      }
      cursor = child;
    }
    cursor.bookmarks.push(entry);
  }

  const lines: string[] = [
    '<!DOCTYPE NETSCAPE-Bookmark-file-1>',
    '<!-- This is an automatically generated file. -->',
    '<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">',
    '<TITLE>DotMark Bookmarks</TITLE>',
    '<H1>DotMark Bookmarks</H1>',
    '<DL><p>',
  ];

  function emitFolder(node: HtmlFolderNode, depth: number) {
    const indent = '    '.repeat(depth);
    for (const folder of node.folders.values()) {
      const addedSec = Math.floor(
        (folder.bookmarks[0]?.addedAt ?? Date.now()) / 1000,
      );
      lines.push(`${indent}<DT><H3 ADD_DATE="${addedSec}" LAST_MODIFIED="${addedSec}">${escapeHtml(folder.name)}</H3>`);
      lines.push(`${indent}<DL><p>`);
      emitFolder(folder, depth + 1);
      lines.push(`${indent}</DL><p>`);
    }
    for (const bookmark of node.bookmarks) {
      const addedSec = Math.floor(bookmark.addedAt / 1000);
      lines.push(`${indent}<DT><A HREF="${escapeHtml(bookmark.url)}" ADD_DATE="${addedSec}">${escapeHtml(bookmark.title)}</A>`);
    }
  }

  emitFolder(root, 1);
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

export function parseBookmarkHtml(html: string): LocalBookmarkImportInput[] {
  if (!/<a\b|<h3\b|<dl\b/i.test(html)) throw new Error('INVALID_HTML');

  const entries: LocalBookmarkImportInput[] = [];
  // Stack of folder labels per open <DL>. Null means top-level / wrapper folder.
  const folderStack: Array<string | null> = [];
  let pendingFolder: string | null = null;

  const tokenRegex = /<(\/)?(dl|h3|a)\b([^>]*)>([\s\S]*?)(?=<\/?(?:dl|h3|a|dt|p|dd)\b|$)/gi;
  let match: RegExpExecArray | null;

  function currentFolderPath(): string[] {
    return folderStack.filter((segment): segment is string => Boolean(segment));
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
      const addedAt = Number.isFinite(addDateSec) && addDateSec > 0
        ? (addDateSec > 1e12 ? addDateSec : addDateSec * 1000)
        : undefined;
      entries.push({ url: valid.href, title, folderPath: currentFolderPath(), addedAt });
    }
  }

  return entries;
}

async function readFallbackChromeBookmarks(bookmarksApi?: typeof chrome.bookmarks): Promise<LocalBookmarkEntry[]> {
  let api = bookmarksApi;
  if (!api) {
    const hasPerm = await globalThis.chrome?.permissions?.contains?.(BOOKMARK_PERMISSION).catch(() => false);
    if (!hasPerm || !globalThis.chrome?.bookmarks?.getTree) return [];
    api = globalThis.chrome.bookmarks;
  }
  const tree = await api.getTree();
  return extractChromeBookmarksFromTree(tree);
}

export async function exportBookmarkHtml(bookmarksApi?: typeof chrome.bookmarks): Promise<string> {
  try {
    const store = await getLocalBookmarksStore();
    const entries = store.bookmarks.length > 0
      ? store.bookmarks
      : await readFallbackChromeBookmarks(bookmarksApi);
    const html = buildBookmarkHtml(entries);
    await logDiagnostic('transfer', 'html-exported');
    return html;
  } catch (error) {
    await logDiagnostic('transfer', 'failed');
    throw error;
  }
}

export async function importBookmarkHtml(html: string): Promise<LocalBookmarkMergeResult> {
  try {
    const parsed = parseBookmarkHtml(html);
    const result = await mergeIntoLocalBookmarksStore(parsed);
    await logDiagnostic('transfer', 'html-imported');
    return result;
  } catch (error) {
    await logDiagnostic('transfer', 'failed');
    throw error;
  }
}
