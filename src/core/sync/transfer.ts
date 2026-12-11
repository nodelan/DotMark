import {
  exportLibraryData, logDiagnostic, replaceLibraryData,
  type ExportedLibraryData, type ExportedPreferences, type ImportItemInput, type ImportNoteInput,
  type ImportProjectInput, type LibraryImportInput, type LibraryReplaceResult,
} from '../db/library';
import type { NoteAnchor } from '../db/types';
import {
  buildBookmarkHtml, buildBookmarkHtmlFromTree, hasNodesInBookmarkTree, parseBookmarkHtml, parseBookmarkHtmlTree,
} from './bookmark-html';
import {
  BOOKMARK_PERMISSION, extractBookmarkTreeFromChrome, getLocalBookmarksBackupHtml,
  getLocalBookmarksStore, hasCompletedBookmarkSync, overwriteBrowserBookmarksFromLocalStore,
  replaceLocalBookmarksStore,
} from './bookmarks';
import { asBoolean, asNumber, asRecord, asString, decodeNoteAnchor } from './shared';
import type {
  BookmarkTreeSnapshot, DotMarkJsonSnapshot, LocalBookmarkReplaceResult,
} from './types';

export { buildBookmarkHtml, buildBookmarkHtmlFromTree, parseBookmarkHtml, parseBookmarkHtmlTree };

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

function parseAnchors(value: unknown): NoteAnchor[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const anchors: NoteAnchor[] = [];
  for (const entry of value) {
    const anchor = decodeNoteAnchor(entry);
    if (anchor?.blockId && anchor.point && anchor.exactQuote && anchor.textFragmentUrl) {
      anchors.push(anchor);
    }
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
      inDashboard: asBoolean(row.inDashboard),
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

export async function importDotMarkJson(raw: string): Promise<LibraryReplaceResult> {
  try {
    const parsed = parseDotMarkJson(raw);
    const result = await replaceLibraryData(parsed);
    await logDiagnostic('transfer', 'json-imported');
    return result;
  } catch (error) {
    await logDiagnostic('transfer', 'failed');
    throw error;
  }
}

async function readAuthorizedChromeBookmarkTree(
  bookmarksApi?: typeof chrome.bookmarks,
): Promise<BookmarkTreeSnapshot | undefined> {
  let api = bookmarksApi;
  if (!api) {
    const hasPerm = await globalThis.chrome?.permissions?.contains?.(BOOKMARK_PERMISSION).catch(() => false);
    if (!hasPerm || typeof globalThis.chrome?.bookmarks?.getTree !== 'function') return undefined;
    api = globalThis.chrome.bookmarks;
  }
  const tree = await api.getTree();
  return extractBookmarkTreeFromChrome(tree);
}

export async function exportBookmarkHtml(bookmarksApi?: typeof chrome.bookmarks): Promise<string> {
  try {
    const [store, syncedWithBrowser] = await Promise.all([
      getLocalBookmarksStore(),
      hasCompletedBookmarkSync(),
    ]);
    const activeBookmarks = store.bookmarks.filter(entry => entry.deletedAt === null);
    let html: string;

    // Prefer the live browser tree when synced (or when local store is empty) so recent browser
    // reordering and empty folders are captured faithfully in Chrome-standard HTML.
    if (bookmarksApi || syncedWithBrowser || (activeBookmarks.length === 0 && !hasNodesInBookmarkTree(store.structure))) {
      const liveTree = await readAuthorizedChromeBookmarkTree(bookmarksApi);
      if (liveTree && (hasNodesInBookmarkTree(liveTree) || (activeBookmarks.length === 0 && !hasNodesInBookmarkTree(store.structure)))) {
        html = buildBookmarkHtmlFromTree(liveTree);
      } else if (hasNodesInBookmarkTree(store.structure)) {
        html = buildBookmarkHtmlFromTree(store.structure);
      } else if (activeBookmarks.length > 0) {
        html = (await getLocalBookmarksBackupHtml()) ?? buildBookmarkHtml(activeBookmarks);
      } else {
        html = buildBookmarkHtml([]);
      }
    } else if (hasNodesInBookmarkTree(store.structure)) {
      html = buildBookmarkHtmlFromTree(store.structure);
    } else {
      html = (await getLocalBookmarksBackupHtml()) ?? buildBookmarkHtml(activeBookmarks);
    }
    await logDiagnostic('transfer', 'html-exported');
    return html;
  } catch (error) {
    await logDiagnostic('transfer', 'failed');
    throw error;
  }
}

export async function importBookmarkHtml(
  html: string,
  options: { bookmarksApi?: typeof chrome.bookmarks; syncBrowser?: boolean } = {},
): Promise<LocalBookmarkReplaceResult> {
  try {
    const parsed = parseBookmarkHtmlTree(html);
    const localResult = await replaceLocalBookmarksStore(parsed.entries, Date.now(), {
      structure: parsed.tree,
    });

    let api = options.bookmarksApi;
    if (!api && options.syncBrowser !== false) {
      const hasPerm = await globalThis.chrome?.permissions?.contains?.(BOOKMARK_PERMISSION).catch(() => false);
      if (hasPerm && typeof globalThis.chrome?.bookmarks?.getTree === 'function'
        && typeof globalThis.chrome?.bookmarks?.create === 'function') {
        api = globalThis.chrome.bookmarks;
      }
    }

    if (api && options.syncBrowser !== false) {
      const { summary, browserRemoved, browserCreated } = await overwriteBrowserBookmarksFromLocalStore(api, {
        deletedLocal: localResult.removed,
        keepTombstones: true,
      });
      await logDiagnostic('transfer', 'html-imported');
      return {
        ...localResult,
        browserSynced: true,
        browserRemoved,
        browserCreated,
        summary,
      };
    }

    await logDiagnostic('transfer', 'html-imported');
    return localResult;
  } catch (error) {
    await logDiagnostic('transfer', 'failed');
    throw error;
  }
}
