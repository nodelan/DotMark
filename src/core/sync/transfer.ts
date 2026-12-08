import {
  exportLibraryData, importLibraryData, logDiagnostic,
  type ExportedLibraryData, type ExportedPreferences, type ImportItemInput, type ImportNoteInput,
  type ImportProjectInput, type LibraryImportInput, type LibraryImportResult,
} from '../db/library';
import type { NoteAnchor } from '../db/types';
import { buildBookmarkHtml, parseBookmarkHtml } from './bookmark-html';
import {
  BOOKMARK_PERMISSION, extractChromeBookmarksFromTree, getLocalBookmarksBackupHtml, getLocalBookmarksStore,
  mergeIntoLocalBookmarksStore,
} from './bookmarks';
import type {
  DotMarkJsonSnapshot, LocalBookmarkEntry, LocalBookmarkMergeResult,
} from './types';

export { buildBookmarkHtml, parseBookmarkHtml };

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
    const activeBookmarks = store.bookmarks.filter(entry => entry.deletedAt === null);
    let html: string;
    if (activeBookmarks.length > 0) {
      html = (await getLocalBookmarksBackupHtml()) ?? buildBookmarkHtml(activeBookmarks);
    } else {
      const entries = await readFallbackChromeBookmarks(bookmarksApi);
      html = buildBookmarkHtml(entries);
    }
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
