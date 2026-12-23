import {
  exportLibraryData, logDiagnostic, replaceLibraryData,
  type ExportedLibraryData, type ExportedPreferences, type ImportBoardGroupInput, type ImportItemInput,
  type ImportNoteInput, type ImportProjectInput, type LibraryImportInput, type LibraryReplaceResult,
} from '../db/library';
import { SUPPORTED_LANGUAGES } from '../db/types';
import {
  buildBookmarkHtml, buildBookmarkHtmlFromTree, hasNodesInBookmarkTree, parseBookmarkHtml, parseBookmarkHtmlTree,
} from './bookmark-html';
import {
  BOOKMARK_PERMISSION, extractBookmarkTreeFromChrome, getLocalBookmarksBackupHtml,
  getLocalBookmarksStore, hasCompletedBookmarkSync, overwriteBrowserBookmarksFromStoreLocked,
  replaceLocalBookmarksStoreUnlocked, runWithBookmarkSyncLock,
} from './bookmarks';
import { asBoolean, asNumber, asRecord, asString, sanitizeNoteAnchors } from './shared';
import type { DotMarkJsonSnapshot, LocalBookmarkReplaceResult } from './types';

export { buildBookmarkHtml, buildBookmarkHtmlFromTree, parseBookmarkHtml, parseBookmarkHtmlTree };

const DOTMARK_JSON_FORMAT = 'dotmark-export';
const DOTMARK_JSON_VERSION = 3;

export const buildDotMarkJson = (data: ExportedLibraryData, exportedAt = new Date().toISOString()): DotMarkJsonSnapshot => ({
  format: DOTMARK_JSON_FORMAT, version: DOTMARK_JSON_VERSION, exportedAt,
  projects: data.projects, boardGroups: data.boardGroups ?? [], items: data.items, notes: data.notes, ...(data.settings ? { settings: data.settings } : {}),
});

const nullableNumber = (value: unknown): number | null | undefined => (value === null ? null : asNumber(value));
const oneOf = <T extends string>(value: unknown, allowed: readonly T[]): T | undefined =>
  typeof value === 'string' && (allowed as readonly string[]).includes(value) ? value as T : undefined;

export function parseDotMarkJson(raw: string): LibraryImportInput {
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new Error('INVALID_JSON'); }
  const root = asRecord(parsed);
  if (!root || root.format !== DOTMARK_JSON_FORMAT) throw new Error('INVALID_FORMAT');
  if (root.version !== 1 && root.version !== 2 && root.version !== DOTMARK_JSON_VERSION) throw new Error('UNSUPPORTED_VERSION');
  if (!Array.isArray(root.projects) || !Array.isArray(root.items)) throw new Error('INVALID_FORMAT');

  const projects: ImportProjectInput[] = root.projects.flatMap(entry => {
    const row = asRecord(entry);
    const name = asString(row?.name);
    return row && name?.trim() ? [{
      id: asString(row.id), name, description: asString(row.description), icon: asString(row.icon),
      pinned: asBoolean(row.pinned), sortOrder: asNumber(row.sortOrder), archivedAt: nullableNumber(row.archivedAt),
      createdAt: asNumber(row.createdAt), updatedAt: asNumber(row.updatedAt),
    }] : [];
  });

  const boardGroups: ImportBoardGroupInput[] = Array.isArray(root.boardGroups) ? root.boardGroups.flatMap(entry => {
    const row = asRecord(entry);
    const projectId = asString(row?.projectId);
    const name = asString(row?.name);
    return row && projectId && name?.trim() ? [{
      id: asString(row.id), projectId, name,
      sortOrder: asNumber(row.sortOrder), collapsed: asBoolean(row.collapsed),
      createdAt: asNumber(row.createdAt), updatedAt: asNumber(row.updatedAt),
    }] : [];
  }) : [];

  const items: ImportItemInput[] = root.items.flatMap(entry => {
    const row = asRecord(entry);
    const url = asString(row?.url);
    return row && url ? [{
      id: asString(row.id), url, title: asString(row.title), summary: asString(row.summary), siteName: asString(row.siteName),
      coverUrl: asString(row.coverUrl), faviconUrl: asString(row.faviconUrl),
      titleEdited: asBoolean(row.titleEdited), summaryEdited: asBoolean(row.summaryEdited), coverEdited: asBoolean(row.coverEdited),
      projectId: row.projectId === null ? null : asString(row.projectId),
      ...(row.groupId === null ? { groupId: null } : asString(row.groupId) ? { groupId: asString(row.groupId) } : {}),
      inDashboard: asBoolean(row.inDashboard),
      readState: oneOf(row.readState, ['reading', 'read'] as const) ?? 'unread', readAt: nullableNumber(row.readAt),
      sortOrder: asNumber(row.sortOrder), savedAt: asNumber(row.savedAt), archivedAt: nullableNumber(row.archivedAt),
      createdAt: asNumber(row.createdAt), updatedAt: asNumber(row.updatedAt),
    }] : [];
  });

  const notes: ImportNoteInput[] = Array.isArray(root.notes) ? root.notes.flatMap(entry => {
    const row = asRecord(entry);
    const itemId = asString(row?.itemId);
    const sourceUrl = asString(row?.sourceUrl);
    return row && (itemId || sourceUrl) ? [{
      id: asString(row.id), itemId, sourceUrl, handwrittenMd: asString(row.handwrittenMd), aiSummaryMd: asString(row.aiSummaryMd),
      displayMode: row.displayMode === 'rich' ? 'rich' : 'text',
      anchors: Array.isArray(row.anchors) ? sanitizeNoteAnchors(row.anchors) : undefined,
      createdAt: asNumber(row.createdAt), updatedAt: asNumber(row.updatedAt),
    }] : [];
  }) : [];

  const settingsRow = asRecord(root.settings);
  const settings: Partial<ExportedPreferences> | undefined = settingsRow ? {
    language: oneOf(settingsRow.language, SUPPORTED_LANGUAGES),
    theme: oneOf(settingsRow.theme, ['light', 'dark', 'system'] as const),
    defaultSort: oneOf(settingsRow.defaultSort, ['custom', 'time', 'name', 'domain'] as const),
  } : undefined;

  return { projects, ...(boardGroups.length ? { boardGroups } : {}), items, notes, ...(settings ? { settings } : {}) };
}

async function withTransferDiagnostic<T>(
  detail: 'json-exported' | 'json-imported' | 'html-exported' | 'html-imported', task: () => Promise<T>,
): Promise<T> {
  try {
    const result = await task();
    await logDiagnostic('transfer', detail);
    return result;
  } catch (error) {
    await logDiagnostic('transfer', 'failed');
    throw error;
  }
}

async function resolveAuthorizedBookmarksApi(bookmarksApi?: typeof chrome.bookmarks, requireCreate = false) {
  if (bookmarksApi) return bookmarksApi;
  const hasPerm = await globalThis.chrome?.permissions?.contains?.(BOOKMARK_PERMISSION).catch(() => false);
  const api = globalThis.chrome?.bookmarks;
  if (!hasPerm || typeof api?.getTree !== 'function' || (requireCreate && typeof api.create !== 'function')) return undefined;
  return api;
}

export const exportDotMarkJson = (options: { includePreferences?: boolean; includeNotes?: boolean } = {}): Promise<DotMarkJsonSnapshot> =>
  withTransferDiagnostic('json-exported', async () => buildDotMarkJson(await exportLibraryData(options)));

export const importDotMarkJson = (raw: string): Promise<LibraryReplaceResult> =>
  withTransferDiagnostic('json-imported', () => replaceLibraryData(parseDotMarkJson(raw)));

export const exportBookmarkHtml = (bookmarksApi?: typeof chrome.bookmarks): Promise<string> =>
  withTransferDiagnostic('html-exported', async () => {
    const [store, syncedWithBrowser] = await Promise.all([getLocalBookmarksStore(), hasCompletedBookmarkSync()]);
    const active = store.bookmarks.filter(entry => entry.deletedAt === null);
    const hasStructure = hasNodesInBookmarkTree(store.structure);
    const localEmpty = active.length === 0 && !hasStructure;
    // Prefer the live browser tree when synced (or local store is empty) to capture reordering & empty folders.
    if (bookmarksApi || syncedWithBrowser || localEmpty) {
      const api = await resolveAuthorizedBookmarksApi(bookmarksApi);
      const liveTree = api ? extractBookmarkTreeFromChrome(await api.getTree()) : undefined;
      if (liveTree && (hasNodesInBookmarkTree(liveTree) || localEmpty)) return buildBookmarkHtmlFromTree(liveTree);
    }
    if (hasStructure) return buildBookmarkHtmlFromTree(store.structure!);
    return active.length > 0 ? ((await getLocalBookmarksBackupHtml()) ?? buildBookmarkHtml(active)) : buildBookmarkHtml([]);
  });

export const importBookmarkHtml = (
  html: string, options: { bookmarksApi?: typeof chrome.bookmarks; syncBrowser?: boolean } = {},
): Promise<LocalBookmarkReplaceResult> =>
  withTransferDiagnostic('html-imported', async () => {
    const parsed = parseBookmarkHtmlTree(html);
    const api = options.syncBrowser === false ? undefined : await resolveAuthorizedBookmarksApi(options.bookmarksApi, true);
    // Hold the cross-tab bookmark sync lock across both local replacement and browser overwrite.
    return runWithBookmarkSyncLock(async () => {
      const now = Date.now();
      const localResult = await replaceLocalBookmarksStoreUnlocked(parsed.entries, now, { structure: parsed.tree });
      if (!api) return localResult;
      const { summary, browserRemoved, browserCreated } = await overwriteBrowserBookmarksFromStoreLocked(api, now, {
        deletedLocal: localResult.removed, keepTombstones: true,
      });
      return { ...localResult, browserSynced: true, browserRemoved, browserCreated, summary };
    });
  });
