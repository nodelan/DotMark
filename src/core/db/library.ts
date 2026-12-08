import { isDiagnosticCode, type DiagnosticDetail, type DiagnosticEvent } from '../diagnostics';
import { canonicalKey } from '../lateron/url';
import { db } from './database';
import type { BookmarkMap, Item, Language, Note, NoteAnchor, Project, ReadState, Settings, Sort, Theme } from './types';

export type PageCaptureMetadata = Pick<Item, 'url' | 'title' | 'summary' | 'siteName' | 'coverUrl' | 'faviconUrl'>;
export type SavedPageEdits = Partial<Pick<Item, 'title' | 'summary' | 'coverUrl' | 'projectId'>>;
export type ManualNoteEdits = Pick<Note, 'handwrittenMd' | 'displayMode'>;

type LibraryMutationListener = () => void;
const libraryMutationListeners = new Set<LibraryMutationListener>();

export function onLibraryMutated(listener: LibraryMutationListener): () => void {
  libraryMutationListeners.add(listener);
  return () => { libraryMutationListeners.delete(listener); };
}

function emitLibraryMutated() {
  for (const listener of libraryMutationListeners) {
    try {
      listener();
    } catch {
      // Mutation listeners must never disrupt primary IndexedDB writes.
    }
  }
}

export function webUrl(value: string | undefined): URL | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    if ((url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password) {
      return url;
    }
  } catch {
    // Browser's non-web URLs and incomplete values cannot be captured.
  }
}

export function pageOriginPattern(value: string | undefined) {
  const url = webUrl(value);
  return url ? `${url.protocol}//${url.hostname}/*` : undefined;
}

function uuidV7(at: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let timestamp = BigInt(at);
  for (let index = 5; index >= 0; index--) {
    bytes[index] = Number(timestamp & 255n);
    timestamp >>= 8n;
  }
  bytes[6] = (bytes[6]! & 15) | 112;
  bytes[8] = (bytes[8]! & 63) | 128;
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  return hex.replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-');
}

async function touchProject(projectId: string, at: number) {
  const project = await db.projects.get(projectId);
  if (!project || project.deletedAt !== null || project.archivedAt !== null) {
    throw new Error('NO_PROJECT');
  }
  if (project.updatedAt < at) await db.projects.update(projectId, { updatedAt: at });
}

function captureFields(metadata: PageCaptureMetadata) {
  return {
    title: metadata.title.trim().slice(0, 500),
    summary: metadata.summary.trim().slice(0, 1000),
    siteName: metadata.siteName.trim().slice(0, 250),
    coverUrl: webUrl(metadata.coverUrl)?.href ?? '',
    faviconUrl: webUrl(metadata.faviconUrl)?.href ?? '',
  };
}

function missingCaptureFields(existing: Item, next: ReturnType<typeof captureFields>) {
  const changes: Partial<Item> = {};
  if ((!existing.title || existing.title === existing.url) && !existing.titleEdited && next.title) {
    changes.title = next.title;
  }
  if (!existing.summary && !existing.summaryEdited && next.summary) changes.summary = next.summary;
  const origin = webUrl(existing.url);
  if ((!existing.siteName || existing.siteName === origin?.hostname) && next.siteName && next.siteName !== existing.siteName) {
    changes.siteName = next.siteName;
  }
  if (!existing.coverUrl && !existing.coverEdited && next.coverUrl) changes.coverUrl = next.coverUrl;
  const rootIcon = origin && new URL('/favicon.ico', origin).href;
  if ((!existing.faviconUrl || existing.faviconUrl === rootIcon) && next.faviconUrl && next.faviconUrl !== existing.faviconUrl) {
    changes.faviconUrl = next.faviconUrl;
  }
  return changes;
}

async function putPage(metadata: PageCaptureMetadata, projectId?: string | null): Promise<Item> {
  const url = webUrl(metadata.url);
  const key = url && canonicalKey(url.href);
  if (!url || !key) throw new Error('NO_WEB_PAGE');

  const next = captureFields(metadata);
  const at = Date.now();
  if (projectId != null) await touchProject(projectId, at);
  const existing = await db.items.where('canonicalKey').equals(key).first();
  if (existing) {
    const changes = missingCaptureFields(existing, next);
    if (projectId !== undefined && existing.projectId !== projectId) changes.projectId = projectId;
    if (existing.deletedAt !== null || existing.archivedAt !== null) {
      changes.deletedAt = null;
      changes.archivedAt = null;
    }
    if (Object.keys(changes).length === 0) return existing;
    changes.updatedAt = at;
    await db.items.update(existing.id, changes);
    return { ...existing, ...changes };
  }

  const item: Item = {
    ...next,
    title: next.title || url.href,
    siteName: next.siteName || url.hostname,
    id: uuidV7(at),
    url: url.href,
    canonicalKey: key,
    entryType: 'webpage',
    titleEdited: false,
    summaryEdited: false,
    projectId: projectId ?? null,
    readState: 'unread',
    readAt: null,
    scrollY: 0,
    sortOrder: at,
    savedAt: at,
    createdAt: at,
    updatedAt: at,
    archivedAt: null,
    deletedAt: null,
    aiSuggestion: null,
  };
  await db.items.add(item);
  return item;
}

export async function savePage(metadata: PageCaptureMetadata, projectId?: string | null): Promise<Item> {
  const item = await db.transaction('rw', db.items, db.projects, async () => putPage(metadata, projectId));
  emitLibraryMutated();
  return item;
}

export async function enrichSavedPage(itemId: string, metadata: PageCaptureMetadata, previousTitle?: string) {
  const changed = await db.transaction('rw', db.items, async () => {
    const item = await db.items.get(itemId);
    if (!item || item.deletedAt !== null || item.archivedAt !== null
      || item.canonicalKey !== canonicalKey(metadata.url)) return false;

    const next = captureFields(metadata);
    const changes = missingCaptureFields(item, next);
    if (!item.titleEdited && item.title === previousTitle && next.title && next.title !== item.title) {
      changes.title = next.title;
    }
    if (!Object.keys(changes).length) return false;
    return Boolean(await db.items.update(itemId, { ...changes, updatedAt: Date.now() }));
  });
  if (changed) emitLibraryMutated();
  return changed;
}

export async function savePageWithNote(metadata: PageCaptureMetadata, changes: ManualNoteEdits, projectId?: string | null) {
  const result = await db.transaction('rw', db.items, db.projects, db.notes, async () => {
    const item = await putPage(metadata, projectId);
    const existing = await db.notes.where('itemId').equals(item.id).first();
    const at = Date.now();
    const note: Note = {
      id: uuidV7(at),
      itemId: item.id,
      sourceUrl: item.url,
      aiSummaryMd: '',
      anchors: [],
      createdAt: at,
      ...existing,
      ...changes,
      updatedAt: at,
      deletedAt: null,
    };
    await db.notes.put(note);
    return { item, note };
  });
  emitLibraryMutated();
  return result;
}

export async function getItemNote(itemId: string) {
  const note = await db.notes.where('itemId').equals(itemId).first();
  return note?.deletedAt === null ? note : undefined;
}

export async function saveItemNote(itemId: string, changes: ManualNoteEdits) {
  try {
    const note = await db.transaction('rw', db.items, db.notes, async () => {
      const item = await db.items.get(itemId);
      if (!item || item.deletedAt !== null) throw new Error('NO_WEB_PAGE');
      const existing = await db.notes.where('itemId').equals(itemId).first();
      const at = Date.now();
      const nextNote: Note = {
        id: uuidV7(at),
        itemId,
        sourceUrl: item.url,
        aiSummaryMd: '',
        anchors: [],
        createdAt: at,
        ...existing,
        ...changes,
        updatedAt: at,
        deletedAt: null,
      };
      await db.notes.put(nextNote);
      return nextNote;
    });
    emitLibraryMutated();
    return note;
  } catch (error: unknown) {
    void logDiagnostic('save-note', error instanceof Error && error.message === 'NO_WEB_PAGE' ? 'NO_WEB_PAGE' : 'CAPTURE_FAILED');
    throw error;
  }
}

export async function setSavedPageReadState(itemId: string, readState: ReadState) {
  await db.transaction('rw', db.items, async () => {
    const item = await db.items.get(itemId);
    if (!item || item.deletedAt !== null) throw new Error('NO_WEB_PAGE');
    const at = Date.now();
    await db.items.update(itemId, {
      readState,
      readAt: readState === 'read' ? at : null,
      updatedAt: at,
    });
  });
  emitLibraryMutated();
}

function activeProject(project: Project) {
  return project.deletedAt === null && project.archivedAt === null;
}

export function sortSavedPages(items: Item[], sort: Sort, locale?: Language) {
  const collator = sort === 'domain' || sort === 'name'
    ? new Intl.Collator(locale, { sensitivity: 'base', numeric: true }) : undefined;
  const domains = new Map(sort === 'domain'
    ? items.map(item => [item.id, webUrl(item.url)?.hostname.replace(/^www\./, '') ?? ''])
    : []);
  return [...items].sort((first, second) => {
    const order = sort === 'custom' ? second.sortOrder - first.sortOrder
      : sort === 'name' ? collator?.compare(first.title, second.title) ?? 0
      : collator?.compare(domains.get(first.id) ?? '', domains.get(second.id) ?? '') ?? 0;
    return order || second.savedAt - first.savedAt || second.id.localeCompare(first.id);
  });
}

export function moveSavedPage(itemId: string, targetId: string, direction: 'before' | 'after') {
  return db.transaction('rw', db.items, async () => {
    const items = sortSavedPages(await db.items
      .filter(item => item.deletedAt === null && item.archivedAt === null).toArray(), 'custom');
    const source = items.findIndex(item => item.id === itemId);
    if (source < 0 || itemId === targetId) return;
    const [item] = items.splice(source, 1);
    const target = items.findIndex(row => row.id === targetId);
    if (target < 0) return;
    const destination = target + (direction === 'after' ? 1 : 0);
    if (destination === source) return;

    const at = Date.now();
    const higher = items[destination - 1]?.sortOrder;
    const lower = items[destination]?.sortOrder;
    const rank = higher === undefined ? Math.max(at - 0.5, (lower ?? 0) + 0.5)
      : lower === undefined ? higher - 1 : lower + (higher - lower) / 2;
    if ((higher === undefined || rank < higher) && (lower === undefined || rank > lower)) {
      await db.items.update(itemId, { sortOrder: rank, updatedAt: at });
      return;
    }

    // Legacy captures can share a rank, and repeated moves can exhaust the gap.
    items.splice(destination, 0, item!);
    const changes = items.flatMap((row, index) => {
      const sortOrder = at - index - 1;
      return row.sortOrder === sortOrder ? [] : [{
        key: row.id, changes: { sortOrder, updatedAt: at },
      }];
    });
    await db.items.bulkUpdate(changes);
  });
}

export function moveSavedPagesOrder(itemIds: string[], targetId: string, direction: 'before' | 'after') {
  const unique = [...new Set(itemIds)];
  if (unique.length <= 1) {
    return unique[0] ? moveSavedPage(unique[0], targetId, direction) : Promise.resolve();
  }
  const movingSet = new Set(unique);
  if (movingSet.has(targetId)) return Promise.resolve();
  return db.transaction('rw', db.items, async () => {
    const items = sortSavedPages(await db.items
      .filter(item => item.deletedAt === null && item.archivedAt === null).toArray(), 'custom');
    const moving = items.filter(item => movingSet.has(item.id));
    if (!moving.length) return;
    const remaining = items.filter(item => !movingSet.has(item.id));
    const target = remaining.findIndex(item => item.id === targetId);
    if (target < 0) return;
    const destination = target + (direction === 'after' ? 1 : 0);
    remaining.splice(destination, 0, ...moving);

    const at = Date.now();
    const changes = remaining.flatMap((row, index) => {
      const sortOrder = at - index - 1;
      const changed = movingSet.has(row.id) || row.sortOrder !== sortOrder;
      return changed ? [{
        key: row.id,
        changes: { sortOrder, updatedAt: at },
      }] : [];
    });
    if (changes.length) await db.items.bulkUpdate(changes);
  });
}

export async function listProjects() {
  const projects = await db.projects.filter(activeProject).toArray();
  return projects.sort((first, second) => Number(second.pinned) - Number(first.pinned)
    || first.sortOrder - second.sortOrder || first.name.localeCompare(second.name));
}

function projectName(name: string) {
  const normalized = name.trim();
  if (!normalized || Array.from(normalized).length > 28) throw new Error('INVALID_PROJECT_NAME');
  return normalized;
}

function findProjectByName(name: string, except?: string) {
  const key = name.toLocaleLowerCase();
  return db.projects.filter(project => project.id !== except && activeProject(project)
    && project.name.toLocaleLowerCase() === key).first();
}

export async function createProject(name: string, description = '') {
  const { project, created } = await db.transaction('rw', db.projects, async () => {
    const normalized = projectName(name);
    const existing = await findProjectByName(normalized);
    if (existing) return { project: existing, created: false };
    const at = Date.now();
    const createdProject: Project = {
      id: uuidV7(at), name: normalized, description: description.trim().slice(0, 280), icon: 'folder', pinned: false,
      sortOrder: at, coverItemIds: [], archivedAt: null, visibility: 'private',
      createdAt: at, updatedAt: at, deletedAt: null,
    };
    await db.projects.add(createdProject);
    return { project: createdProject, created: true };
  });
  if (created) emitLibraryMutated();
  return project;
}

export async function renameProject(id: string, name: string) {
  const changed = await db.transaction('rw', db.projects, async () => {
    const normalized = projectName(name);
    const project = await db.projects.get(id);
    if (!project || !activeProject(project)) throw new Error('NO_PROJECT');
    if (project.name === normalized) return false;
    if (await findProjectByName(normalized, id)) throw new Error('PROJECT_NAME_TAKEN');
    await db.projects.update(id, { name: normalized, updatedAt: Date.now() });
    return true;
  });
  if (changed) emitLibraryMutated();
}

export async function trashProject(id: string) {
  const removed = await db.transaction('rw', db.projects, db.items, async () => {
    const project = await db.projects.get(id);
    if (!project || !activeProject(project)) return false;
    const at = Date.now();
    // Archived and trashed pages need a valid destination when restored too.
    await db.items.where('projectId').equals(id).modify({ projectId: null, updatedAt: at });
    await db.projects.update(id, { deletedAt: at, updatedAt: at });
    return true;
  });
  if (removed) emitLibraryMutated();
}

export async function moveSavedPages(itemIds: string[], projectId: string | null) {
  const changed = await db.transaction('rw', db.items, db.projects, async () => {
    const ids = [...new Set(itemIds)];
    if (!ids.length) return false;
    const at = Date.now();
    if (projectId !== null) await touchProject(projectId, at);
    const items = await db.items.where('id').anyOf(ids).toArray();
    if (items.length !== ids.length || items.some(item => item.deletedAt !== null)) throw new Error('NO_WEB_PAGE');
    const updates = items.flatMap(item => item.projectId === projectId ? [] : [{
      key: item.id,
      changes: { projectId, updatedAt: at },
    }]);
    if (!updates.length) return false;
    await db.items.bulkUpdate(updates);
    return true;
  });
  if (changed) emitLibraryMutated();
}

export async function archiveSavedPages(itemIds: string[], archived = true) {
  const changed = await db.transaction('rw', db.items, async () => {
    const ids = [...new Set(itemIds)];
    if (!ids.length) return false;
    const items = await db.items.where('id').anyOf(ids).toArray();
    if (items.length !== ids.length || items.some(item => item.deletedAt !== null)) throw new Error('NO_WEB_PAGE');
    const at = Date.now();
    await db.items.bulkUpdate(items.map(item => ({
      key: item.id,
      changes: { archivedAt: archived ? at : null, updatedAt: at },
    })));
    return true;
  });
  if (changed) emitLibraryMutated();
}

export async function updateSavedPage(itemId: string, edits: SavedPageEdits) {
  const { item, changed } = await db.transaction('rw', db.items, db.projects, async () => {
    const current = await db.items.get(itemId);
    if (!current || current.deletedAt !== null) throw new Error('NO_WEB_PAGE');
    const at = Date.now();
    const changes: Partial<Item> = {};

    if (edits.title !== undefined) {
      const title = edits.title.trim().slice(0, 500);
      if (!title) throw new Error('INVALID_TITLE');
      if (title !== current.title) Object.assign(changes, { title, titleEdited: true });
    }
    if (edits.summary !== undefined) {
      const summary = edits.summary.trim().slice(0, 1000);
      if (summary !== current.summary) Object.assign(changes, { summary, summaryEdited: true });
    }
    if (edits.coverUrl !== undefined) {
      const input = edits.coverUrl.trim();
      const coverUrl = webUrl(input)?.href ?? '';
      if (input && !coverUrl) throw new Error('INVALID_COVER');
      if (coverUrl !== current.coverUrl) Object.assign(changes, { coverUrl, coverEdited: true });
    }
    if (edits.projectId !== undefined && edits.projectId !== current.projectId) {
      if (edits.projectId !== null) await touchProject(edits.projectId, at);
      changes.projectId = edits.projectId;
    }

    if (!Object.keys(changes).length) return { item: current, changed: false };
    changes.updatedAt = at;
    await db.items.update(current.id, changes);
    return { item: { ...current, ...changes }, changed: true };
  });
  if (changed) emitLibraryMutated();
  return item;
}

export async function trashSavedPage(itemId: string) {
  const removed = await db.transaction('rw', db.items, async () => {
    const item = await db.items.get(itemId);
    if (!item || item.deletedAt !== null) return false;
    const at = Date.now();
    return Boolean(await db.items.update(itemId, { deletedAt: at, updatedAt: at }));
  });
  if (removed) emitLibraryMutated();
  return removed;
}

export async function restoreSavedPage(itemId: string) {
  const restored = await db.transaction('rw', db.items, async () => {
    const item = await db.items.get(itemId);
    if (!item || item.deletedAt === null) return false;
    return Boolean(await db.items.update(itemId, { deletedAt: null, updatedAt: Date.now() }));
  });
  if (restored) emitLibraryMutated();
  return restored;
}

export async function permanentlyDeleteSavedPage(itemId: string) {
  await db.transaction('rw', db.items, db.notes, async () => {
    const item = await db.items.get(itemId);
    if (!item || item.deletedAt === null) throw new Error('NOT_IN_TRASH');
    await db.notes.where('itemId').equals(itemId).delete();
    await db.items.delete(itemId);
  });
  emitLibraryMutated();
}

export function findSavedPage(url: string) {
  const key = canonicalKey(url);
  return key ? db.items.where('canonicalKey').equals(key).first() : Promise.resolve(undefined);
}

export async function fillMissingCover(pageUrl: string, candidate: string) {
  const key = canonicalKey(pageUrl);
  const coverUrl = webUrl(candidate)?.href;
  if (!key || !coverUrl) return;

  await db.transaction('rw', db.items, async () => {
    const item = await db.items.where('canonicalKey').equals(key).first();
    if (item?.deletedAt === null && item.archivedAt === null && !item.coverUrl && !item.coverEdited) {
      await db.items.update(item.id, { coverUrl, updatedAt: Date.now() });
    }
  });
}

export function recentPages(limit = 50) {
  return db.items.orderBy('savedAt').reverse()
    .filter(item => item.deletedAt === null && item.archivedAt === null).limit(limit).toArray();
}

export function getSavedPage(id: string) {
  return db.items.get(id);
}

export function trackScroll(id: string, url: string, scrollY: number): Promise<boolean> {
  if (!Number.isFinite(scrollY) || scrollY < 0) return Promise.resolve(false);
  return db.transaction('rw', db.items, async () => {
    const item = await db.items.get(id);
    if (!item || item.deletedAt !== null || canonicalKey(url) !== item.canonicalKey) return false;
    // scrollY is strictly local-only and must never bump updatedAt.
    if (item.scrollY !== scrollY) await db.items.update(id, { scrollY });
    return true;
  });
}

export async function markReading(itemId: string): Promise<boolean> {
  const changed = await db.transaction('rw', db.items, async () => {
    const item = await db.items.get(itemId);
    if (!item || item.deletedAt !== null || item.readState !== 'unread') return false;
    await db.items.update(itemId, { readState: 'reading', updatedAt: Date.now() });
    return true;
  });
  if (changed) emitLibraryMutated();
  return changed;
}

export async function getSettings(): Promise<Settings> {
  const defaults: Settings = {
    id: 'preferences',
    language: globalThis.navigator?.language.startsWith('zh') ? 'zh-CN' : 'en',
    theme: 'system',
    defaultSort: 'custom',
    askFolderOnSingle: false,
    askFolderOnBatch: true,
    autoMarkReading: true,
    trashCleanDays: 30,
    readCleanupMode: 'manual',
    readCleanDays: 90,
    aiFeatures: { autoClassify: 'manual', summary: false, noteGen: false, organizeBookmarks: false, organizeBoard: false },
  };
  const stored = await db.settings.get('preferences');
  if (!stored) return defaults;
  return {
    ...defaults,
    ...stored,
    trashCleanDays: trashCleanupDayOptions.includes(stored.trashCleanDays) ? stored.trashCleanDays : defaults.trashCleanDays,
  };
}

export const trashCleanupDayOptions = [7, 30, 90] as const;
export const trashCleanupAlarm = 'auto-trash-cleanup';
export const trashCleanupIntervalMinutes = 12 * 60;
export const readCleanupDayOptions = [30, 90, 180] as const;
export const readCleanupAlarm = 'auto-read-cleanup';
export const readCleanupIntervalMinutes = 12 * 60;
const cleanupDayMs = 24 * 60 * 60 * 1000;

export interface CleanupStats {
  matched: number;
  total: number;
}

export async function getTrashCleanupStats(days: number, now = Date.now()): Promise<CleanupStats> {
  const trashed = await db.items
    .filter(item => item.deletedAt !== null)
    .toArray();
  const cutoff = now - days * cleanupDayMs;
  const matched = days <= 0
    ? trashed.length
    : trashed.filter(item => item.deletedAt !== null && item.deletedAt <= cutoff).length;
  return { matched, total: trashed.length };
}

export async function cleanupTrashedPages(days: number, now = Date.now()): Promise<number> {
  const count = await db.transaction('rw', db.items, db.notes, async () => {
    const cutoff = now - days * cleanupDayMs;
    const targets = await db.items
      .filter(item => item.deletedAt !== null
        && (days <= 0 || item.deletedAt <= cutoff))
      .toArray();
    if (!targets.length) return 0;
    const ids = targets.map(item => item.id);
    await db.notes.where('itemId').anyOf(ids).delete();
    await db.items.bulkDelete(ids);
    return ids.length;
  });
  if (count > 0) emitLibraryMutated();
  return count;
}

export async function getReadCleanupStats(days: number, now = Date.now()): Promise<CleanupStats> {
  const readItems = await db.items
    .filter(item => item.deletedAt === null && item.archivedAt === null && item.readState === 'read')
    .toArray();
  const cutoff = now - days * cleanupDayMs;
  const matched = days <= 0
    ? readItems.length
    : readItems.filter(item => item.readAt !== null && item.readAt > 0 && item.readAt <= cutoff).length;
  return { matched, total: readItems.length };
}

export async function cleanupReadPages(days: number, now = Date.now()): Promise<number> {
  const count = await db.transaction('rw', db.items, async () => {
    const cutoff = now - days * cleanupDayMs;
    const targets = await db.items
      .filter(item => item.deletedAt === null
        && item.archivedAt === null
        && item.readState === 'read'
        && (days <= 0 || (item.readAt !== null && item.readAt > 0 && item.readAt <= cutoff)))
      .toArray();
    if (!targets.length) return 0;
    await db.items.bulkUpdate(targets.map(item => ({
      key: item.id,
      changes: { deletedAt: now, updatedAt: now },
    })));
    return targets.length;
  });
  if (count > 0) emitLibraryMutated();
  return count;
}

export async function runAutoTrashCleanup(now = Date.now()): Promise<number> {
  const settings = await getSettings();
  const count = await cleanupTrashedPages(settings.trashCleanDays, now);
  if (count > 0) await logDiagnostic('cleanup', 'auto-trash-cleaned');
  return count;
}

export async function runAutoReadCleanup(now = Date.now()): Promise<number> {
  const settings = await getSettings();
  if (settings.readCleanupMode !== 'auto') return 0;
  const count = await cleanupReadPages(settings.readCleanDays, now);
  if (count > 0) await logDiagnostic('cleanup', 'auto-read-cleaned');
  return count;
}

export type EditableSettings = Pick<
  Settings,
  'language' | 'theme' | 'defaultSort' | 'trashCleanDays' | 'readCleanupMode' | 'readCleanDays'
>;

export function changeSettings(changes: Partial<EditableSettings>) {
  return db.transaction('rw', db.settings, async () => {
    const current = await getSettings();
    await db.settings.put({ ...current, ...changes });
  });
}

export const diagnosticLimit = 100;
export const diagnosticRetentionDays = 7;
export const diagnosticRetentionMs = diagnosticRetentionDays * 24 * 60 * 60 * 1000;

export function pruneExpiredDiagnostics(now = Date.now()): Promise<number> {
  const cutoff = now - diagnosticRetentionMs;
  return db.diagnostics.where('at').below(cutoff).delete();
}

export async function logDiagnostic<Event extends DiagnosticEvent>(event: Event, detail: DiagnosticDetail<Event>) {
  if (!isDiagnosticCode(event, detail)) return;
  await db.transaction('rw', db.diagnostics, async () => {
    const now = Date.now();
    await pruneExpiredDiagnostics(now);
    await db.diagnostics.add({ at: now, event, detail });
    const count = await db.diagnostics.count();
    if (count > diagnosticLimit) {
      const oldest = await db.diagnostics.orderBy('id').limit(count - diagnosticLimit).primaryKeys();
      await db.diagnostics.bulkDelete(oldest);
    }
  }).catch(() => {});
}

export function logCapture(coverSource: DiagnosticDetail<'capture'>) {
  return logDiagnostic('capture', coverSource);
}

export async function listDiagnostics(now = Date.now()) {
  const cutoff = now - diagnosticRetentionMs;
  const entries = await db.diagnostics
    .orderBy('id')
    .reverse()
    .filter(({ at, event, detail }) => typeof at === 'number'
      && Number.isFinite(at)
      && Number.isFinite(new Date(at).getTime())
      && at >= cutoff
      && isDiagnosticCode(event, detail))
    .limit(diagnosticLimit)
    .toArray();
  return entries.map(({ at, event, detail }) => ({ at, event, detail }));
}

export function logRuntimeErrors(context: 'background' | 'board' | 'side-panel' | 'settings') {
  for (const type of ['error', 'unhandledrejection']) {
    globalThis.addEventListener?.(type, () => { void logDiagnostic(context, 'runtime-error'); });
  }
}

export async function getLocalHandle<T extends string | FileSystemDirectoryHandle>(id: string): Promise<T | undefined> {
  const row = await db.localHandles.get(id);
  return row?.value as T | undefined;
}

export async function hasLocalHandle(id: string): Promise<boolean> {
  return (await db.localHandles.where('id').equals(id).count()) > 0;
}

export async function setLocalHandle(id: string, value: string | FileSystemDirectoryHandle): Promise<void> {
  await db.localHandles.put({ id, value });
}

export async function deleteLocalHandle(id: string): Promise<void> {
  await db.localHandles.delete(id);
}

export function listBookmarkMaps(profileKey: string): Promise<BookmarkMap[]> {
  return db.bookmarkMap.where('[profileKey+chromeBookmarkId]')
    .between([profileKey, ''], [profileKey, '\uffff'])
    .toArray();
}

export async function putBookmarkMaps(records: BookmarkMap[]): Promise<void> {
  if (!records.length) return;
  await db.bookmarkMap.bulkPut(records);
}

export async function deleteBookmarkMaps(keys: Array<[string, string]>): Promise<void> {
  if (!keys.length) return;
  await db.bookmarkMap.bulkDelete(keys);
}

export async function listActiveLibrarySnapshot(): Promise<{
  projects: Project[];
  deletedProjects: Project[];
  items: Item[];
  notes: Note[];
}> {
  const [projects, allProjects, items, notes] = await Promise.all([
    listProjects(),
    db.projects.toArray(),
    // Include active and archived webpages for Obsidian sync; exclude recently deleted items.
    db.items.filter(item => item.entryType === 'webpage' && item.deletedAt === null).toArray(),
    db.notes.filter(note => note.deletedAt === null).toArray(),
  ]);
  const includedItemIds = new Set(items.map(item => item.id));
  return {
    projects,
    deletedProjects: allProjects.filter(project => project.deletedAt !== null || project.archivedAt !== null),
    items: sortSavedPages(items, 'custom'),
    notes: notes.filter(note => includedItemIds.has(note.itemId)),
  };
}

export interface ExportedProject {
  id: string;
  name: string;
  description: string;
  icon: string;
  pinned: boolean;
  sortOrder: number;
  archivedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface ExportedItem {
  id: string;
  entryType: 'webpage';
  url: string;
  canonicalKey: string;
  title: string;
  summary: string;
  siteName: string;
  coverUrl: string;
  faviconUrl: string;
  titleEdited: boolean;
  summaryEdited: boolean;
  coverEdited?: boolean;
  projectId: string | null;
  readState: ReadState;
  readAt: number | null;
  sortOrder: number;
  savedAt: number;
  archivedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface ExportedNote {
  id: string;
  itemId: string;
  sourceUrl: string;
  handwrittenMd: string;
  aiSummaryMd: string;
  displayMode: 'text' | 'rich';
  anchors: NoteAnchor[];
  createdAt: number;
  updatedAt: number;
}

export type ExportedPreferences = Pick<Settings, 'language' | 'theme' | 'defaultSort'>;

export interface ExportedLibraryData {
  projects: ExportedProject[];
  items: ExportedItem[];
  notes: ExportedNote[];
  settings?: ExportedPreferences;
}

export interface ImportNoteInput {
  id?: string;
  itemId?: string;
  sourceUrl?: string;
  handwrittenMd?: string;
  aiSummaryMd?: string;
  displayMode?: 'text' | 'rich';
  anchors?: NoteAnchor[];
  createdAt?: number;
  updatedAt?: number;
}

export interface ImportProjectInput {
  id?: string;
  name: string;
  description?: string;
  icon?: string;
  pinned?: boolean;
  sortOrder?: number;
  archivedAt?: number | null;
  createdAt?: number;
  updatedAt?: number;
}

export interface ImportItemInput {
  id?: string;
  url: string;
  title?: string;
  summary?: string;
  siteName?: string;
  coverUrl?: string;
  faviconUrl?: string;
  titleEdited?: boolean;
  summaryEdited?: boolean;
  coverEdited?: boolean;
  projectId?: string | null;
  readState?: ReadState;
  readAt?: number | null;
  sortOrder?: number;
  savedAt?: number;
  archivedAt?: number | null;
  createdAt?: number;
  updatedAt?: number;
}

export interface LibraryImportInput {
  projects: ImportProjectInput[];
  items: ImportItemInput[];
  notes?: ImportNoteInput[];
  settings?: Partial<ExportedPreferences>;
}

export interface LibraryImportResult {
  projectsAdded: number;
  projectsMatched: number;
  itemsAdded: number;
  itemsUpdated: number;
  itemsSkipped: number;
  notesAdded: number;
  notesUpdated: number;
  notesSkipped: number;
  preferencesApplied: boolean;
}

function finiteTime(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

function truncateProjectName(name: string): string {
  return Array.from(name.trim()).slice(0, 28).join('').trim();
}

function validReadState(value: unknown): ReadState {
  return value === 'reading' || value === 'read' ? value : 'unread';
}

function validLanguage(value: unknown): value is Language {
  return value === 'zh-CN' || value === 'en';
}

function validTheme(value: unknown): value is Theme {
  return value === 'light' || value === 'dark' || value === 'system';
}

function validSort(value: unknown): value is Sort {
  return value === 'custom' || value === 'time' || value === 'name' || value === 'domain';
}

function validDisplayMode(value: unknown): 'text' | 'rich' {
  return value === 'rich' ? 'rich' : 'text';
}

function sanitizeNoteAnchors(value: unknown): NoteAnchor[] {
  if (!Array.isArray(value)) return [];
  const anchors: NoteAnchor[] = [];
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue;
    const raw = entry as Record<string, unknown>;
    if (typeof raw.blockId !== 'string' || typeof raw.point !== 'string'
      || typeof raw.exactQuote !== 'string' || typeof raw.textFragmentUrl !== 'string') {
      continue;
    }
    const anchor: NoteAnchor = {
      blockId: raw.blockId,
      point: raw.point,
      exactQuote: raw.exactQuote,
      textFragmentUrl: raw.textFragmentUrl,
      ...(typeof raw.heading === 'string' ? { heading: raw.heading } : {}),
      ...(typeof raw.headingId === 'string' ? { headingId: raw.headingId } : {}),
      ...(typeof raw.prefix === 'string' ? { prefix: raw.prefix } : {}),
      ...(typeof raw.suffix === 'string' ? { suffix: raw.suffix } : {}),
      ...(typeof raw.imageUrl === 'string' && webUrl(raw.imageUrl) ? { imageUrl: webUrl(raw.imageUrl)!.href } : {}),
    };
    anchors.push(anchor);
  }
  return anchors;
}

function appendConflictCopy(existingCopy: string | null | undefined, displaced: string): string | null {
  const trimmed = displaced.trim();
  if (!trimmed) return existingCopy ?? null;
  if (!existingCopy?.trim()) return displaced;
  if (existingCopy.includes(trimmed)) return existingCopy;
  return `${existingCopy.trimEnd()}\n\n---\n\n${displaced}`;
}

function mergeNoteAnchors(existing: NoteAnchor[], incoming: NoteAnchor[]): NoteAnchor[] {
  if (!incoming.length) return existing;
  if (!existing.length) return incoming;
  const byBlock = new Map<string, NoteAnchor>();
  for (const anchor of existing) byBlock.set(anchor.blockId, anchor);
  for (const anchor of incoming) byBlock.set(anchor.blockId, anchor);
  return [...byBlock.values()];
}

// Reading position (scrollY), local secrets, local handles, bookmark maps and diagnostics stay strictly on this device.
export async function exportLibraryData(
  options: { includePreferences?: boolean; includeNotes?: boolean } = {},
): Promise<ExportedLibraryData> {
  const includeNotes = options.includeNotes ?? true;
  const [projects, items, rawNotes, settings] = await Promise.all([
    db.projects.filter(project => project.deletedAt === null).toArray(),
    db.items.filter(item => item.entryType === 'webpage' && item.deletedAt === null).toArray(),
    includeNotes ? db.notes.filter(note => note.deletedAt === null).toArray() : Promise.resolve([]),
    options.includePreferences ? getSettings() : Promise.resolve(undefined),
  ]);

  const sortedProjects = [...projects].sort((first, second) => Number(second.pinned) - Number(first.pinned)
    || first.sortOrder - second.sortOrder || first.name.localeCompare(second.name));
  const sortedItems = sortSavedPages(items, 'custom');
  const exportedItemIds = new Set(sortedItems.map(item => item.id));
  const sortedNotes = rawNotes
    .filter(note => exportedItemIds.has(note.itemId))
    .sort((first, second) => first.createdAt - second.createdAt || first.id.localeCompare(second.id));

  return {
    projects: sortedProjects.map(project => ({
      id: project.id,
      name: project.name,
      description: project.description,
      icon: project.icon,
      pinned: project.pinned,
      sortOrder: project.sortOrder,
      archivedAt: project.archivedAt,
      createdAt: project.createdAt,
      updatedAt: project.updatedAt,
    })),
    items: sortedItems.map(item => ({
      id: item.id,
      entryType: 'webpage',
      url: item.url,
      canonicalKey: item.canonicalKey,
      title: item.title,
      summary: item.summary,
      siteName: item.siteName,
      coverUrl: webUrl(item.coverUrl)?.href ?? '',
      faviconUrl: webUrl(item.faviconUrl)?.href ?? '',
      titleEdited: item.titleEdited,
      summaryEdited: item.summaryEdited,
      ...(item.coverEdited ? { coverEdited: true } : {}),
      projectId: item.projectId,
      readState: item.readState,
      readAt: item.readAt,
      sortOrder: item.sortOrder,
      savedAt: item.savedAt,
      archivedAt: item.archivedAt,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
    })),
    notes: sortedNotes.map(note => ({
      id: note.id,
      itemId: note.itemId,
      sourceUrl: note.sourceUrl,
      handwrittenMd: note.handwrittenMd,
      aiSummaryMd: note.aiSummaryMd,
      displayMode: validDisplayMode(note.displayMode),
      anchors: sanitizeNoteAnchors(note.anchors),
      createdAt: note.createdAt,
      updatedAt: note.updatedAt,
    })),
    ...(settings ? {
      settings: {
        language: settings.language,
        theme: settings.theme,
        defaultSort: settings.defaultSort,
      },
    } : {}),
  };
}

export async function importLibraryData(input: LibraryImportInput): Promise<LibraryImportResult> {
  const result = await db.transaction('rw', db.projects, db.items, db.notes, db.settings, async () => {
    const at = Date.now();
    const existingProjects = await db.projects.toArray();
    const projectsById = new Map(existingProjects.map(project => [project.id, project]));
    const activeByName = new Map(
      existingProjects.filter(project => project.deletedAt === null)
        .map(project => [project.name.toLocaleLowerCase(), project]),
    );
    const projectIdMap = new Map<string, string>();
    let projectsAdded = 0;
    let projectsMatched = 0;

    for (const incoming of input.projects) {
      const normalized = truncateProjectName(incoming.name);
      if (!normalized) continue;
      const byId = incoming.id ? projectsById.get(incoming.id) : undefined;
      const existing = (byId && byId.deletedAt === null ? byId : undefined)
        ?? activeByName.get(normalized.toLocaleLowerCase());
      if (existing) {
        if (incoming.id) projectIdMap.set(incoming.id, existing.id);
        projectsMatched++;
        continue;
      }
      const id = incoming.id && !projectsById.has(incoming.id) ? incoming.id : uuidV7(at);
      const createdAt = finiteTime(incoming.createdAt, at);
      const project: Project = {
        id,
        name: normalized,
        description: (incoming.description ?? '').trim().slice(0, 280),
        icon: (incoming.icon ?? 'folder').trim().slice(0, 40) || 'folder',
        pinned: Boolean(incoming.pinned),
        sortOrder: finiteTime(incoming.sortOrder, at),
        coverItemIds: [],
        archivedAt: incoming.archivedAt != null && Number.isFinite(incoming.archivedAt) ? incoming.archivedAt : null,
        visibility: 'private',
        createdAt,
        updatedAt: finiteTime(incoming.updatedAt, createdAt),
        deletedAt: null,
      };
      await db.projects.add(project);
      projectsById.set(project.id, project);
      activeByName.set(project.name.toLocaleLowerCase(), project);
      if (incoming.id) projectIdMap.set(incoming.id, project.id);
      projectsAdded++;
    }

    const existingItems = await db.items.toArray();
    const itemsByKey = new Map(existingItems.map(item => [item.canonicalKey, item]));
    const itemsById = new Map(existingItems.map(item => [item.id, item]));
    const itemIdMap = new Map<string, string>();
    let itemsAdded = 0;
    let itemsUpdated = 0;
    let itemsSkipped = 0;

    for (const incoming of input.items) {
      const url = webUrl(incoming.url);
      const key = url && canonicalKey(url.href);
      if (!url || !key) {
        itemsSkipped++;
        continue;
      }
      const next = captureFields({
        url: url.href,
        title: incoming.title ?? '',
        summary: incoming.summary ?? '',
        siteName: incoming.siteName ?? '',
        coverUrl: incoming.coverUrl ?? '',
        faviconUrl: incoming.faviconUrl ?? '',
      });
      const mappedProjectId = incoming.projectId ? projectIdMap.get(incoming.projectId) ?? null : null;
      const incomingArchivedAt = incoming.archivedAt != null && Number.isFinite(incoming.archivedAt)
        ? incoming.archivedAt : null;
      const existing = itemsByKey.get(key);

      if (existing) {
        if (incoming.id) itemIdMap.set(incoming.id, existing.id);
        const changes: Partial<Item> = missingCaptureFields(existing, next);
        const earliestSavedAt = Math.min(existing.savedAt, finiteTime(incoming.savedAt, existing.savedAt));
        if (earliestSavedAt + 1000 < existing.savedAt) changes.savedAt = earliestSavedAt;
        if (existing.projectId === null && mappedProjectId !== null) changes.projectId = mappedProjectId;
        if (existing.deletedAt !== null) {
          changes.deletedAt = null;
          changes.archivedAt = incomingArchivedAt;
        }
        if (Object.keys(changes).length === 0) {
          itemsSkipped++;
          continue;
        }
        changes.updatedAt = at;
        await db.items.update(existing.id, changes);
        const updatedItem = { ...existing, ...changes };
        itemsByKey.set(key, updatedItem);
        itemsById.set(updatedItem.id, updatedItem);
        itemsUpdated++;
        continue;
      }

      const savedAt = finiteTime(incoming.savedAt, at);
      const createdAt = finiteTime(incoming.createdAt, savedAt);
      const readState = validReadState(incoming.readState);
      const id = incoming.id && !itemsById.has(incoming.id) ? incoming.id : uuidV7(at);
      const item: Item = {
        ...next,
        title: next.title || url.href,
        siteName: next.siteName || url.hostname,
        id,
        url: url.href,
        canonicalKey: key,
        entryType: 'webpage',
        titleEdited: Boolean(incoming.titleEdited),
        summaryEdited: Boolean(incoming.summaryEdited),
        ...(incoming.coverEdited ? { coverEdited: true } : {}),
        projectId: mappedProjectId,
        readState,
        readAt: readState === 'read' ? finiteTime(incoming.readAt, savedAt) : null,
        scrollY: 0,
        sortOrder: finiteTime(incoming.sortOrder, savedAt),
        savedAt,
        createdAt,
        updatedAt: finiteTime(incoming.updatedAt, createdAt),
        archivedAt: incomingArchivedAt,
        deletedAt: null,
        aiSuggestion: null,
      };
      await db.items.add(item);
      itemsByKey.set(key, item);
      itemsById.set(item.id, item);
      if (incoming.id) itemIdMap.set(incoming.id, item.id);
      itemsAdded++;
    }

    const existingNotes = await db.notes.toArray();
    const notesByItemId = new Map(existingNotes.map(note => [note.itemId, note]));
    const noteIds = new Set(existingNotes.map(note => note.id));
    let notesAdded = 0;
    let notesUpdated = 0;
    let notesSkipped = 0;

    for (const incoming of input.notes ?? []) {
      const mappedItemId = incoming.itemId ? (itemIdMap.get(incoming.itemId) ?? incoming.itemId) : undefined;
      let targetItem = mappedItemId ? itemsById.get(mappedItemId) : undefined;
      if (!targetItem && incoming.sourceUrl) {
        const sourceUrl = webUrl(incoming.sourceUrl);
        const key = sourceUrl ? canonicalKey(sourceUrl.href) : '';
        if (key) targetItem = itemsByKey.get(key);
      }
      if (!targetItem || targetItem.deletedAt !== null) {
        notesSkipped++;
        continue;
      }

      const incomingHandwritten = typeof incoming.handwrittenMd === 'string' ? incoming.handwrittenMd : '';
      const incomingAiSummary = typeof incoming.aiSummaryMd === 'string' ? incoming.aiSummaryMd : '';
      const incomingAnchors = sanitizeNoteAnchors(incoming.anchors);
      const incomingDisplayMode = validDisplayMode(incoming.displayMode);
      const hasIncomingContent = Boolean(
        incomingHandwritten.trim() || incomingAiSummary.trim() || incomingAnchors.length > 0,
      );

      const existing = notesByItemId.get(targetItem.id);
      if (existing) {
        const incomingUpdatedAt = finiteTime(incoming.updatedAt, 0);
        const existingBody = existing.deletedAt === null ? existing.handwrittenMd : '';
        const hasExistingBody = Boolean(existingBody.trim());
        const hasIncomingBody = Boolean(incomingHandwritten.trim());
        let nextHandwritten = existingBody;
        let nextConflictCopy: string | null = existing.conflictCopyMd ?? null;
        let incomingWon = false;

        if (!hasExistingBody && hasIncomingBody) {
          nextHandwritten = incomingHandwritten;
          incomingWon = true;
        } else if (hasExistingBody && hasIncomingBody && incomingHandwritten !== existingBody) {
          // Non-destructive note merge: keep newer version as primary and preserve the other in conflictCopyMd.
          if (incomingUpdatedAt >= existing.updatedAt) {
            nextHandwritten = incomingHandwritten;
            nextConflictCopy = appendConflictCopy(existing.conflictCopyMd, existingBody);
            incomingWon = true;
          } else {
            nextHandwritten = existingBody;
            nextConflictCopy = appendConflictCopy(existing.conflictCopyMd, incomingHandwritten);
          }
        }

        const nextAiSummary = !existing.aiSummaryMd.trim()
          ? incomingAiSummary
          : (incomingAiSummary.trim() && incomingUpdatedAt >= existing.updatedAt
            ? incomingAiSummary : existing.aiSummaryMd);
        const nextAnchors = mergeNoteAnchors(existing.anchors, incomingAnchors);
        const nextDisplayMode = incomingWon || (!hasExistingBody && Boolean(incomingAiSummary.trim()))
          ? incomingDisplayMode : existing.displayMode;
        const changed = existing.deletedAt !== null
          || nextHandwritten !== existing.handwrittenMd
          || nextConflictCopy !== (existing.conflictCopyMd ?? null)
          || nextAiSummary !== existing.aiSummaryMd
          || nextDisplayMode !== existing.displayMode
          || JSON.stringify(nextAnchors) !== JSON.stringify(existing.anchors);
        if (!changed) {
          notesSkipped++;
          continue;
        }
        const updatedNote: Note = {
          ...existing,
          sourceUrl: targetItem.url,
          handwrittenMd: nextHandwritten,
          conflictCopyMd: nextConflictCopy,
          aiSummaryMd: nextAiSummary,
          displayMode: nextDisplayMode,
          anchors: nextAnchors,
          updatedAt: Math.max(at, existing.updatedAt, incomingUpdatedAt),
          deletedAt: null,
        };
        await db.notes.put(updatedNote);
        notesByItemId.set(targetItem.id, updatedNote);
        notesUpdated++;
        continue;
      }

      if (!hasIncomingContent) {
        notesSkipped++;
        continue;
      }

      const createdAt = finiteTime(incoming.createdAt, at);
      const id = incoming.id && !noteIds.has(incoming.id) ? incoming.id : uuidV7(at);
      const note: Note = {
        id,
        itemId: targetItem.id,
        sourceUrl: targetItem.url,
        handwrittenMd: incomingHandwritten,
        aiSummaryMd: incomingAiSummary,
        displayMode: incomingDisplayMode,
        anchors: incomingAnchors,
        createdAt,
        updatedAt: finiteTime(incoming.updatedAt, createdAt),
        deletedAt: null,
      };
      await db.notes.add(note);
      notesByItemId.set(targetItem.id, note);
      noteIds.add(note.id);
      notesAdded++;
    }

    let preferencesApplied = false;
    if (input.settings) {
      const preferencePatch: Partial<ExportedPreferences> = {};
      if (validLanguage(input.settings.language)) preferencePatch.language = input.settings.language;
      if (validTheme(input.settings.theme)) preferencePatch.theme = input.settings.theme;
      if (validSort(input.settings.defaultSort)) preferencePatch.defaultSort = input.settings.defaultSort;
      if (Object.keys(preferencePatch).length > 0) {
        const current = await getSettings();
        await db.settings.put({ ...current, ...preferencePatch });
        preferencesApplied = true;
      }
    }

    return {
      projectsAdded,
      projectsMatched,
      itemsAdded,
      itemsUpdated,
      itemsSkipped,
      notesAdded,
      notesUpdated,
      notesSkipped,
      preferencesApplied,
    };
  });
  if (result.projectsAdded > 0 || result.itemsAdded > 0 || result.itemsUpdated > 0
    || result.notesAdded > 0 || result.notesUpdated > 0) {
    emitLibraryMutated();
  }
  return result;
}
