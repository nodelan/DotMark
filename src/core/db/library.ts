import { isDiagnosticCode, type DiagnosticDetail, type DiagnosticEvent } from '../diagnostics';
import { canonicalKey } from '../lateron/url';
import { db } from './database';
import type { Item, Language, Note, Project, ReadState, Settings, Sort } from './types';

export type PageCaptureMetadata = Pick<Item, 'url' | 'title' | 'summary' | 'siteName' | 'coverUrl' | 'faviconUrl'>;
export type SavedPageEdits = Partial<Pick<Item, 'title' | 'summary' | 'coverUrl' | 'projectId'>>;
export type ManualNoteEdits = Pick<Note, 'handwrittenMd' | 'displayMode'>;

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

export function savePage(metadata: PageCaptureMetadata, projectId?: string | null): Promise<Item> {
  return db.transaction('rw', db.items, db.projects, async () => putPage(metadata, projectId));
}

export function enrichSavedPage(itemId: string, metadata: PageCaptureMetadata, previousTitle?: string) {
  return db.transaction('rw', db.items, async () => {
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
}

export function savePageWithNote(metadata: PageCaptureMetadata, changes: ManualNoteEdits, projectId?: string | null) {
  return db.transaction('rw', db.items, db.projects, db.notes, async () => {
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
}

export async function getItemNote(itemId: string) {
  const note = await db.notes.where('itemId').equals(itemId).first();
  return note?.deletedAt === null ? note : undefined;
}

export function saveItemNote(itemId: string, changes: ManualNoteEdits) {
  return db.transaction('rw', db.items, db.notes, async () => {
    const item = await db.items.get(itemId);
    if (!item || item.deletedAt !== null) throw new Error('NO_WEB_PAGE');
    const existing = await db.notes.where('itemId').equals(itemId).first();
    const at = Date.now();
    const note: Note = {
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
    await db.notes.put(note);
    return note;
  }).catch((error: unknown) => {
    void logDiagnostic('save-note', error instanceof Error && error.message === 'NO_WEB_PAGE' ? 'NO_WEB_PAGE' : 'CAPTURE_FAILED');
    throw error;
  });
}

export function setSavedPageReadState(itemId: string, readState: ReadState) {
  return db.transaction('rw', db.items, async () => {
    const item = await db.items.get(itemId);
    if (!item || item.deletedAt !== null) throw new Error('NO_WEB_PAGE');
    const at = Date.now();
    await db.items.update(itemId, {
      readState,
      readAt: readState === 'read' ? at : null,
      updatedAt: at,
    });
  });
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
        key: row.id, changes: row.id === itemId ? { sortOrder, updatedAt: at } : { sortOrder },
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
        changes: movingSet.has(row.id) ? { sortOrder, updatedAt: at } : { sortOrder },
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

export function createProject(name: string, description = '') {
  return db.transaction('rw', db.projects, async () => {
    const normalized = projectName(name);
    const existing = await findProjectByName(normalized);
    if (existing) return existing;
    const at = Date.now();
    const project: Project = {
      id: uuidV7(at), name: normalized, description: description.trim().slice(0, 280), icon: 'folder', pinned: false,
      sortOrder: at, coverItemIds: [], archivedAt: null, visibility: 'private',
      createdAt: at, updatedAt: at, deletedAt: null,
    };
    await db.projects.add(project);
    return project;
  });
}

export function renameProject(id: string, name: string) {
  return db.transaction('rw', db.projects, async () => {
    const normalized = projectName(name);
    const project = await db.projects.get(id);
    if (!project || !activeProject(project)) throw new Error('NO_PROJECT');
    if (project.name === normalized) return;
    if (await findProjectByName(normalized, id)) throw new Error('PROJECT_NAME_TAKEN');
    await db.projects.update(id, { name: normalized, updatedAt: Date.now() });
  });
}

export function trashProject(id: string) {
  return db.transaction('rw', db.projects, db.items, async () => {
    const project = await db.projects.get(id);
    if (!project || !activeProject(project)) return;
    const at = Date.now();
    // Archived and trashed pages need a valid destination when restored too.
    await db.items.where('projectId').equals(id).modify({ projectId: null, updatedAt: at });
    await db.projects.update(id, { deletedAt: at, updatedAt: at });
  });
}

export function moveSavedPages(itemIds: string[], projectId: string | null) {
  return db.transaction('rw', db.items, db.projects, async () => {
    const ids = [...new Set(itemIds)];
    if (!ids.length) return;
    const at = Date.now();
    if (projectId !== null) await touchProject(projectId, at);
    const items = await db.items.where('id').anyOf(ids).toArray();
    if (items.length !== ids.length || items.some(item => item.deletedAt !== null)) throw new Error('NO_WEB_PAGE');
    await db.items.bulkUpdate(items.flatMap(item => item.projectId === projectId ? [] : [{
      key: item.id,
      changes: { projectId, updatedAt: at },
    }]));
  });
}

export function archiveSavedPages(itemIds: string[], archived = true) {
  return db.transaction('rw', db.items, async () => {
    const ids = [...new Set(itemIds)];
    if (!ids.length) return;
    const items = await db.items.where('id').anyOf(ids).toArray();
    if (items.length !== ids.length || items.some(item => item.deletedAt !== null)) throw new Error('NO_WEB_PAGE');
    const at = Date.now();
    await db.items.bulkUpdate(items.map(item => ({
      key: item.id,
      changes: { archivedAt: archived ? at : null, updatedAt: at },
    })));
  });
}

export function updateSavedPage(itemId: string, edits: SavedPageEdits) {
  return db.transaction('rw', db.items, db.projects, async () => {
    const item = await db.items.get(itemId);
    if (!item || item.deletedAt !== null) throw new Error('NO_WEB_PAGE');
    const at = Date.now();
    const changes: Partial<Item> = {};

    if (edits.title !== undefined) {
      const title = edits.title.trim().slice(0, 500);
      if (!title) throw new Error('INVALID_TITLE');
      if (title !== item.title) Object.assign(changes, { title, titleEdited: true });
    }
    if (edits.summary !== undefined) {
      const summary = edits.summary.trim().slice(0, 1000);
      if (summary !== item.summary) Object.assign(changes, { summary, summaryEdited: true });
    }
    if (edits.coverUrl !== undefined) {
      const input = edits.coverUrl.trim();
      const coverUrl = webUrl(input)?.href ?? '';
      if (input && !coverUrl) throw new Error('INVALID_COVER');
      if (coverUrl !== item.coverUrl) Object.assign(changes, { coverUrl, coverEdited: true });
    }
    if (edits.projectId !== undefined && edits.projectId !== item.projectId) {
      if (edits.projectId !== null) await touchProject(edits.projectId, at);
      changes.projectId = edits.projectId;
    }

    if (!Object.keys(changes).length) return item;
    changes.updatedAt = at;
    await db.items.update(item.id, changes);
    return { ...item, ...changes };
  });
}

export function trashSavedPage(itemId: string) {
  return db.transaction('rw', db.items, async () => {
    const item = await db.items.get(itemId);
    if (!item || item.deletedAt !== null) return false;
    const at = Date.now();
    return Boolean(await db.items.update(itemId, { deletedAt: at, updatedAt: at }));
  });
}

export function restoreSavedPage(itemId: string) {
  return db.transaction('rw', db.items, async () => {
    const item = await db.items.get(itemId);
    if (!item || item.deletedAt === null) return false;
    return Boolean(await db.items.update(itemId, { deletedAt: null, updatedAt: Date.now() }));
  });
}

export function permanentlyDeleteSavedPage(itemId: string) {
  return db.transaction('rw', db.items, db.notes, async () => {
    const item = await db.items.get(itemId);
    if (!item || item.deletedAt === null) throw new Error('NOT_IN_TRASH');
    await db.notes.where('itemId').equals(itemId).delete();
    await db.items.delete(itemId);
  });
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
    if (item.scrollY !== scrollY) await db.items.update(id, { scrollY, updatedAt: Date.now() });
    return true;
  });
}

export async function markReading(itemId: string): Promise<boolean> {
  return db.transaction('rw', db.items, async () => {
    const item = await db.items.get(itemId);
    if (!item || item.deletedAt !== null || item.readState !== 'unread') return false;
    await db.items.update(itemId, { readState: 'reading', updatedAt: Date.now() });
    return true;
  });
}

export async function getSettings(): Promise<Settings> {
  return await db.settings.get('preferences') ?? {
    id: 'preferences',
    language: globalThis.navigator?.language.startsWith('zh') ? 'zh-CN' : 'en',
    theme: 'system',
    defaultSort: 'custom',
    askFolderOnSingle: false,
    askFolderOnBatch: true,
    autoMarkReading: true,
    archiveCleanDays: 30,
    readCleanupMode: 'manual',
    readCleanDays: 90,
    aiFeatures: { autoClassify: 'manual', summary: false, noteGen: false, organizeBookmarks: false, organizeBoard: false },
  };
}

export function changeSettings(changes: Partial<Pick<Settings, 'language' | 'theme' | 'defaultSort'>>) {
  return db.transaction('rw', db.settings, async () => {
    const current = await getSettings();
    await db.settings.put({ ...current, ...changes });
  });
}

export const diagnosticLimit = 100;

export async function logDiagnostic<Event extends DiagnosticEvent>(event: Event, detail: DiagnosticDetail<Event>) {
  if (!isDiagnosticCode(event, detail)) return;
  await db.transaction('rw', db.diagnostics, async () => {
    await db.diagnostics.add({ at: Date.now(), event, detail });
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

export async function listDiagnostics() {
  const entries = await db.diagnostics.orderBy('id').reverse().limit(diagnosticLimit).toArray();
  return entries.filter(({ at, event, detail }) => Number.isFinite(new Date(at).getTime()) && isDiagnosticCode(event, detail))
    .map(({ at, event, detail }) => ({ at, event, detail }));
}

export function logRuntimeErrors(context: 'background' | 'board' | 'side-panel' | 'settings') {
  for (const type of ['error', 'unhandledrejection']) {
    globalThis.addEventListener?.(type, () => { void logDiagnostic(context, 'runtime-error'); });
  }
}
