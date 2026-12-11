import { isDiagnosticCode, type DiagnosticDetail, type DiagnosticEvent } from '../diagnostics';
import { getCollator } from '../formatters';
import { canonicalKey } from '../lateron/url';
import {
  clearReadingPositions, deleteReadingPositions, getReadingPosition, setReadingPosition,
} from '../reading-positions';
import {
  appendConflictCopy, maxClockTimestamp, nextHlcTick, observeRemoteHlc, PURGE_TOMBSTONE_TTL_MS,
  stampFieldClock, stripLocalOnlyItemFields,
} from '../sync/board-merge';
import { asRecord, createUuid, decodeNoteAnchor, DEVICE_ID_HANDLE_ID, finiteTime } from '../sync/shared';
import type {
  BoardSyncSnapshot, MutationOrigin, PurgeTombstone, SyncedItem, SyncedNote, SyncedProject,
} from '../sync/types';
import { db } from './database';
import type {
  BookmarkMap, Item, Language, Note, NoteAnchor, OutboxRecord, Project, ReadState, Settings, Sort, Theme,
} from './types';

export type PageCaptureMetadata = Pick<Item, 'url' | 'title' | 'summary' | 'siteName' | 'coverUrl' | 'faviconUrl'>;
export type SavedPageEdits = Partial<Pick<Item, 'title' | 'summary' | 'coverUrl' | 'projectId'>>;
export type ManualNoteEdits = Pick<Note, 'handwrittenMd' | 'displayMode'>;
export type { MutationOrigin };

export { DEVICE_ID_HANDLE_ID };
export const BOARD_DEVICE_ID_HANDLE_ID = DEVICE_ID_HANDLE_ID;
export const BOARD_HLC_FLOOR_HANDLE_ID = 'board-hlc-floor';
export const BOARD_PURGED_TOMBSTONES_HANDLE_ID = 'board-purged-tombstones';

type LibraryMutationListener = (origin: MutationOrigin) => void;
const libraryMutationListeners = new Set<LibraryMutationListener>();
let cloudOutboxEnabled = false;

export function setCloudOutboxEnabled(enabled: boolean): void {
  cloudOutboxEnabled = enabled;
}

export function onLibraryMutated(listener: LibraryMutationListener): () => void {
  libraryMutationListeners.add(listener);
  return () => { libraryMutationListeners.delete(listener); };
}

function emitLibraryMutated(origin: MutationOrigin = 'local') {
  for (const listener of libraryMutationListeners) {
    try {
      listener(origin);
    } catch {
      // Mutation listeners must never disrupt primary IndexedDB writes.
    }
  }
}

export async function getDeviceId(): Promise<string> {
  const existing = await getLocalHandle<string>(DEVICE_ID_HANDLE_ID);
  if (typeof existing === 'string' && existing.trim()) return existing.trim();
  const created = `dev-${createUuid()}`;
  await setLocalHandle(DEVICE_ID_HANDLE_ID, created);
  return created;
}

export const getBoardDeviceId = getDeviceId;

export async function getBoardHlcFloor(): Promise<number> {
  const raw = await getLocalHandle<string>(BOARD_HLC_FLOOR_HANDLE_ID);
  if (!raw) return 0;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

async function allocateBoardClock(wallMs = Date.now()): Promise<{ timestamp: number; clock: string; deviceId: string }> {
  const [deviceId, floor] = await Promise.all([getBoardDeviceId(), getBoardHlcFloor()]);
  const { timestamp, clock } = nextHlcTick(deviceId, wallMs, floor);
  return { timestamp, clock, deviceId };
}

function normalizePurgeTombstones(parsed: unknown, now = Date.now()): PurgeTombstone[] {
  if (!Array.isArray(parsed)) return [];
  const cutoff = now - PURGE_TOMBSTONE_TTL_MS;
  const valid: PurgeTombstone[] = [];
  for (const row of parsed) {
    const entry = asRecord(row);
    if (!entry) continue;
    if ((entry.entity === 'projects' || entry.entity === 'items' || entry.entity === 'notes')
      && typeof entry.id === 'string' && entry.id.trim()
      && typeof entry.purgedAt === 'number' && Number.isFinite(entry.purgedAt) && entry.purgedAt >= cutoff) {
      valid.push({
        entity: entry.entity,
        id: entry.id,
        ...(typeof entry.canonicalKey === 'string' && entry.canonicalKey ? { canonicalKey: entry.canonicalKey } : {}),
        purgedAt: entry.purgedAt,
        purgedBy: typeof entry.purgedBy === 'string' && entry.purgedBy ? entry.purgedBy : 'local',
      });
    }
  }
  return valid;
}

export async function listPurgeTombstones(now = Date.now()): Promise<PurgeTombstone[]> {
  const parsed = await readJsonLocalHandle<unknown>(BOARD_PURGED_TOMBSTONES_HANDLE_ID);
  return normalizePurgeTombstones(parsed, now);
}

async function appendPurgeTombstonesInTx(entries: PurgeTombstone[], now = Date.now()): Promise<void> {
  if (!entries.length) return;
  const parsed = await readJsonLocalHandle<unknown>(BOARD_PURGED_TOMBSTONES_HANDLE_ID);
  const existing = normalizePurgeTombstones(parsed, now);
  const byKey = new Map(existing.map(entry => [`${entry.entity}:${entry.id}`, entry]));
  for (const entry of entries) {
    const key = `${entry.entity}:${entry.id}`;
    const prev = byKey.get(key);
    if (!prev || entry.purgedAt >= prev.purgedAt) {
      byKey.set(key, entry);
    }
  }
  await writeJsonLocalHandle(BOARD_PURGED_TOMBSTONES_HANDLE_ID, [...byKey.values()]);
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

const ALL_PROJECT_CLOCK_FIELDS = [
  'name', 'description', 'icon', 'pinned', 'sortOrder', 'coverItemIds', 'archivedAt', 'deletedAt', 'visibility',
] as const;

const DEFAULT_ITEM_CLOCK_FIELDS = [
  'url', 'title', 'summary', 'siteName', 'coverUrl', 'faviconUrl', 'projectId',
  'readState', 'readAt', 'sortOrder', 'archivedAt', 'deletedAt', 'entryType',
] as const;
const ALL_ITEM_CLOCK_FIELDS = [...DEFAULT_ITEM_CLOCK_FIELDS, 'inDashboard'] as const;

const ALL_NOTE_CLOCK_FIELDS = [
  'handwrittenMd', 'aiSummaryMd', 'displayMode', 'deletedAt',
] as const;

async function putPage(
  metadata: PageCaptureMetadata,
  projectId: string | null | undefined,
  tick: { timestamp: number; clock: string },
): Promise<Item> {
  const url = webUrl(metadata.url);
  const key = url && canonicalKey(url.href);
  if (!url || !key) throw new Error('NO_WEB_PAGE');

  const next = captureFields(metadata);
  const at = tick.timestamp;
  if (projectId != null) await touchProject(projectId, at);
  const existing = await db.items.where('canonicalKey').equals(key).first();
  if (existing) {
    const changes = missingCaptureFields(existing, next);
    const changedFields = Object.keys(changes);
    if (projectId !== undefined && existing.projectId !== projectId) {
      changes.projectId = projectId;
      changedFields.push('projectId');
    }
    if (existing.deletedAt !== null || existing.archivedAt !== null) {
      changes.deletedAt = null;
      changes.archivedAt = null;
      changedFields.push('deletedAt', 'archivedAt');
    }
    if (changedFields.length === 0) return existing;
    changes.updatedAt = at;
    changes.fieldClock = stampFieldClock(existing.fieldClock, changedFields, tick.clock);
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
    fieldClock: stampFieldClock(undefined, DEFAULT_ITEM_CLOCK_FIELDS, tick.clock),
  };
  await db.items.add(item);
  return item;
}

export async function savePage(metadata: PageCaptureMetadata, projectId?: string | null): Promise<Item> {
  const tick = await allocateBoardClock();
  const item = await db.transaction('rw', db.items, db.projects, async () => putPage(metadata, projectId, tick));
  emitLibraryMutated('local');
  return item;
}

export async function enrichSavedPage(itemId: string, metadata: PageCaptureMetadata, previousTitle?: string) {
  const tick = await allocateBoardClock();
  const changed = await db.transaction('rw', db.items, async () => {
    const item = await db.items.get(itemId);
    if (!item || item.deletedAt !== null || item.archivedAt !== null
      || item.canonicalKey !== canonicalKey(metadata.url)) return false;

    const next = captureFields(metadata);
    const changes = missingCaptureFields(item, next);
    if (!item.titleEdited && item.title === previousTitle && next.title && next.title !== item.title) {
      changes.title = next.title;
    }
    const changedFields = Object.keys(changes);
    if (!changedFields.length) return false;
    return Boolean(await db.items.update(itemId, {
      ...changes,
      updatedAt: tick.timestamp,
      fieldClock: stampFieldClock(item.fieldClock, changedFields, tick.clock),
    }));
  });
  if (changed) emitLibraryMutated('local');
  return changed;
}

export async function refreshSavedPageMetadata(itemId: string, metadata: PageCaptureMetadata): Promise<boolean> {
  const tick = await allocateBoardClock();
  const changed = await db.transaction('rw', db.items, async () => {
    const item = await db.items.get(itemId);
    if (!item || item.deletedAt !== null || item.archivedAt !== null
      || item.canonicalKey !== canonicalKey(metadata.url)) return false;

    const next = captureFields(metadata);
    const changes: Partial<Item> = {};
    if (!item.titleEdited && next.title && next.title !== item.url && next.title !== item.title) {
      changes.title = next.title;
    }
    if (!item.summaryEdited && next.summary && next.summary !== item.summary) changes.summary = next.summary;
    if (!item.coverEdited && next.coverUrl && next.coverUrl !== item.coverUrl) changes.coverUrl = next.coverUrl;

    const origin = webUrl(metadata.url);
    const hostname = origin?.hostname.replace(/^www\./, '');
    const isHostname = next.siteName.toLowerCase().replace(/^www\./, '') === hostname;
    if (next.siteName && next.siteName !== item.siteName && (!item.siteName || !isHostname)) {
      changes.siteName = next.siteName;
    }
    const rootIcon = origin && new URL('/favicon.ico', origin).href;
    if (next.faviconUrl && next.faviconUrl !== rootIcon && next.faviconUrl !== item.faviconUrl) {
      changes.faviconUrl = next.faviconUrl;
    }

    const changedFields = Object.keys(changes);
    if (!changedFields.length) return false;
    return Boolean(await db.items.update(itemId, {
      ...changes,
      updatedAt: tick.timestamp,
      fieldClock: stampFieldClock(item.fieldClock, changedFields, tick.clock),
    }));
  });
  if (changed) emitLibraryMutated('local');
  return changed;
}

async function upsertItemNoteInTx(item: Item, changes: ManualNoteEdits, tick: { timestamp: number; clock: string }): Promise<Note> {
  const existing = await db.notes.where('itemId').equals(item.id).first();
  const at = tick.timestamp;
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
    fieldClock: stampFieldClock(
      existing?.fieldClock,
      existing ? ['handwrittenMd', 'displayMode', 'deletedAt'] : ALL_NOTE_CLOCK_FIELDS,
      tick.clock,
    ),
  };
  await db.notes.put(note);
  return note;
}

export async function savePageWithNote(metadata: PageCaptureMetadata, changes: ManualNoteEdits, projectId?: string | null) {
  const itemTick = await allocateBoardClock();
  const noteTick = await allocateBoardClock(itemTick.timestamp);
  const result = await db.transaction('rw', db.items, db.projects, db.notes, async () => {
    const item = await putPage(metadata, projectId, itemTick);
    const note = await upsertItemNoteInTx(item, changes, noteTick);
    return { item, note };
  });
  emitLibraryMutated('local');
  return result;
}

export async function getItemNote(itemId: string) {
  const note = await db.notes.where('itemId').equals(itemId).first();
  return note?.deletedAt === null ? note : undefined;
}

export async function saveItemNote(itemId: string, changes: ManualNoteEdits) {
  try {
    const tick = await allocateBoardClock();
    const note = await db.transaction('rw', db.items, db.notes, async () => {
      const item = await db.items.get(itemId);
      if (!item || item.deletedAt !== null) throw new Error('NO_WEB_PAGE');
      return upsertItemNoteInTx(item, changes, tick);
    });
    emitLibraryMutated('local');
    return note;
  } catch (error: unknown) {
    void logDiagnostic('save-note', error instanceof Error && error.message === 'NO_WEB_PAGE' ? 'NO_WEB_PAGE' : 'CAPTURE_FAILED');
    throw error;
  }
}

export async function resolveItemNoteConflict(
  itemId: string,
  options: { handwrittenMd?: string; displayMode?: Note['displayMode'] } = {},
) {
  const tick = await allocateBoardClock();
  const note = await db.transaction('rw', db.items, db.notes, async () => {
    const item = await db.items.get(itemId);
    if (!item || item.deletedAt !== null) throw new Error('NO_WEB_PAGE');
    const existing = await db.notes.where('itemId').equals(itemId).first();
    if (!existing) return undefined;
    const changedFields: string[] = ['conflictCopyMd', 'deletedAt'];
    if (options.handwrittenMd !== undefined) changedFields.push('handwrittenMd');
    if (options.displayMode !== undefined) changedFields.push('displayMode');
    const nextNote: Note = {
      ...existing,
      ...(options.handwrittenMd !== undefined ? { handwrittenMd: options.handwrittenMd } : {}),
      ...(options.displayMode !== undefined ? { displayMode: options.displayMode } : {}),
      conflictCopyMd: null,
      updatedAt: tick.timestamp,
      deletedAt: null,
      fieldClock: stampFieldClock(existing.fieldClock, changedFields, tick.clock),
    };
    await db.notes.put(nextNote);
    return nextNote;
  });
  if (note) emitLibraryMutated('local');
  return note;
}

export async function setSavedPageReadState(itemId: string, readState: ReadState) {
  const tick = await allocateBoardClock();
  await db.transaction('rw', db.items, async () => {
    const item = await db.items.get(itemId);
    if (!item || item.deletedAt !== null) throw new Error('NO_WEB_PAGE');
    const at = tick.timestamp;
    await db.items.update(itemId, {
      readState,
      readAt: readState === 'read' ? at : null,
      updatedAt: at,
      fieldClock: stampFieldClock(item.fieldClock, ['readState', 'readAt'], tick.clock),
    });
  });
  emitLibraryMutated('local');
}

function activeProject(project: Project) {
  return project.deletedAt === null && project.archivedAt === null;
}

export function sortSavedPages(items: Item[], sort: Sort, locale?: Language) {
  const collator = sort === 'domain' || sort === 'name' ? getCollator(locale) : undefined;
  const domains = new Map(sort === 'domain'
    ? items.map(item => [item.id, webUrl(item.url)?.hostname.replace(/^www\./, '') ?? ''])
    : []);
  return [...items].sort((first, second) => {
    const order = sort === 'custom' ? second.sortOrder - first.sortOrder
      : sort === 'name' ? collator?.compare(first.title, second.title) ?? 0
      : sort === 'domain' ? collator?.compare(domains.get(first.id) ?? '', domains.get(second.id) ?? '') ?? 0
      : 0;
    return order || second.savedAt - first.savedAt || second.id.localeCompare(first.id);
  });
}

async function reindexSortOrderInTx(
  ordered: Item[],
  tick: { timestamp: number; clock: string },
  forceDirtyIds?: ReadonlySet<string>,
): Promise<boolean> {
  const at = tick.timestamp;
  const changes = ordered.flatMap((row, index) => {
    const sortOrder = at - index - 1;
    if (row.sortOrder === sortOrder && !forceDirtyIds?.has(row.id)) return [];
    return [{
      key: row.id,
      changes: {
        sortOrder,
        updatedAt: at,
        fieldClock: stampFieldClock(row.fieldClock, ['sortOrder'], tick.clock),
      },
    }];
  });
  if (!changes.length) return false;
  await db.items.bulkUpdate(changes);
  return true;
}

export async function moveSavedPage(itemId: string, targetId: string, direction: 'before' | 'after') {
  const tick = await allocateBoardClock();
  const changed = await db.transaction('rw', db.items, async () => {
    const items = sortSavedPages(await db.items
      .filter(item => item.deletedAt === null && item.archivedAt === null).toArray(), 'custom');
    const source = items.findIndex(item => item.id === itemId);
    if (source < 0 || itemId === targetId) return false;
    const [item] = items.splice(source, 1);
    const target = items.findIndex(row => row.id === targetId);
    if (target < 0) return false;
    const destination = target + (direction === 'after' ? 1 : 0);
    if (destination === source) return false;

    const at = tick.timestamp;
    const higher = items[destination - 1]?.sortOrder;
    const lower = items[destination]?.sortOrder;
    const rank = higher === undefined ? Math.max(at - 0.5, (lower ?? 0) + 0.5)
      : lower === undefined ? higher - 1 : lower + (higher - lower) / 2;
    if ((higher === undefined || rank < higher) && (lower === undefined || rank > lower)) {
      await db.items.update(itemId, {
        sortOrder: rank,
        updatedAt: at,
        fieldClock: stampFieldClock(item!.fieldClock, ['sortOrder'], tick.clock),
      });
      return true;
    }

    // Legacy captures can share a rank, and repeated moves can exhaust the gap.
    items.splice(destination, 0, item!);
    return reindexSortOrderInTx(items, tick);
  });
  if (changed) emitLibraryMutated('local');
}

function isStrictlyDescendingRanks(
  ranks: readonly number[],
  higher: number | undefined,
  lower: number | undefined,
): boolean {
  if (!ranks.length) return false;
  for (let index = 0; index < ranks.length; index++) {
    const rank = ranks[index]!;
    if (!Number.isFinite(rank)) return false;
    if (index === 0 && higher !== undefined && !(rank < higher)) return false;
    if (index > 0 && !(rank < ranks[index - 1]!)) return false;
    if (index === ranks.length - 1 && lower !== undefined && !(rank > lower)) return false;
  }
  return true;
}

function allocateIntervalRanks(
  count: number,
  higher: number | undefined,
  lower: number | undefined,
  at: number,
): number[] | undefined {
  if (count <= 0) return [];
  const ranks: number[] = [];

  if (higher !== undefined && lower !== undefined) {
    if (higher <= lower) return undefined;
    const span = higher - lower;
    for (let index = 0; index < count; index++) {
      const step = count - index;
      ranks.push(lower + (span * step) / (count + 1));
    }
  } else if (higher === undefined) {
    const baseLower = lower ?? 0;
    const useClockCeiling = lower !== undefined && at > baseLower;
    if (useClockCeiling) {
      const span = at - baseLower;
      for (let index = 0; index < count; index++) {
        const step = count - index;
        ranks.push(baseLower + (span * step) / (count + 1));
      }
    }
    if (!useClockCeiling || !isStrictlyDescendingRanks(ranks, undefined, lower)) {
      ranks.length = 0;
      for (let index = 0; index < count; index++) {
        ranks.push(baseLower + (count - index));
      }
    }
  } else {
    for (let index = 0; index < count; index++) {
      ranks.push(higher - (index + 1));
    }
  }

  return isStrictlyDescendingRanks(ranks, higher, lower) ? ranks : undefined;
}

export async function moveSavedPagesOrder(itemIds: string[], targetId: string, direction: 'before' | 'after') {
  const unique = [...new Set(itemIds)];
  if (unique.length <= 1) {
    return unique[0] ? moveSavedPage(unique[0], targetId, direction) : undefined;
  }
  const movingSet = new Set(unique);
  if (movingSet.has(targetId)) return undefined;
  const tick = await allocateBoardClock();
  const changed = await db.transaction('rw', db.items, async () => {
    const items = sortSavedPages(await db.items
      .filter(item => item.deletedAt === null && item.archivedAt === null).toArray(), 'custom');
    const moving = items.filter(item => movingSet.has(item.id));
    if (!moving.length) return false;
    const remaining = items.filter(item => !movingSet.has(item.id));
    const target = remaining.findIndex(item => item.id === targetId);
    if (target < 0) return false;
    const destination = target + (direction === 'after' ? 1 : 0);

    const nextOrdered = [
      ...remaining.slice(0, destination),
      ...moving,
      ...remaining.slice(destination),
    ];
    if (nextOrdered.length === items.length && nextOrdered.every((row, index) => row.id === items[index]?.id)) {
      return false;
    }

    const at = tick.timestamp;
    const higher = remaining[destination - 1]?.sortOrder;
    const lower = remaining[destination]?.sortOrder;
    const ranks = allocateIntervalRanks(moving.length, higher, lower, at);
    if (ranks) {
      await db.items.bulkUpdate(moving.map((row, index) => ({
        key: row.id,
        changes: {
          sortOrder: ranks[index]!,
          updatedAt: at,
          fieldClock: stampFieldClock(row.fieldClock, ['sortOrder'], tick.clock),
        },
      })));
      return true;
    }

    // Legacy captures can share a rank, and repeated moves can exhaust the gap.
    return reindexSortOrderInTx(nextOrdered, tick, movingSet);
  });
  if (changed) emitLibraryMutated('local');
}

export async function listProjects() {
  const projects = await db.projects.filter(activeProject).toArray();
  return projects.sort(compareProjectOrder);
}

function compareProjectOrder(first: Project, second: Project) {
  return first.sortOrder - second.sortOrder || Number(second.pinned) - Number(first.pinned)
    || first.name.localeCompare(second.name) || first.id.localeCompare(second.id);
}

export async function moveProjectOrder(projectId: string, targetId: string, direction: 'before' | 'after') {
  if (projectId === targetId) return;
  const tick = await allocateBoardClock();
  const changed = await db.transaction('rw', db.projects, async () => {
    const projects = await listProjects();
    const source = projects.findIndex(project => project.id === projectId);
    if (source < 0) return false;
    const [project] = projects.splice(source, 1);
    const target = projects.findIndex(row => row.id === targetId);
    if (target < 0) return false;
    const destination = target + Number(direction === 'after');
    if (destination === source) return false;

    const lower = projects[destination - 1]?.sortOrder;
    const higher = projects[destination]?.sortOrder;
    const rank = lower === undefined ? (higher ?? tick.timestamp) - 1
      : higher === undefined ? lower + 1 : lower / 2 + higher / 2;
    const update = (row: Project, sortOrder: number) => ({
      key: row.id,
      changes: {
        sortOrder,
        updatedAt: tick.timestamp,
        fieldClock: stampFieldClock(row.fieldClock, ['sortOrder'], tick.clock),
      },
    });
    if (Number.isFinite(rank) && (lower === undefined || rank > lower) && (higher === undefined || rank < higher)) {
      await db.projects.bulkUpdate([update(project!, rank)]);
    } else {
      // Imported ranks can tie or leave no representable value between two projects.
      projects.splice(destination, 0, project!);
      await db.projects.bulkUpdate(projects.map((row, index) => update(row, tick.timestamp - projects.length + index)));
    }
    return true;
  });
  if (changed) emitLibraryMutated('local');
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
  const tick = await allocateBoardClock();
  const { project, created } = await db.transaction('rw', db.projects, async () => {
    const normalized = projectName(name);
    const existing = await findProjectByName(normalized);
    if (existing) return { project: existing, created: false };
    const at = tick.timestamp;
    const createdProject: Project = {
      id: uuidV7(at), name: normalized, description: description.trim().slice(0, 280), icon: 'folder', pinned: false,
      sortOrder: at, coverItemIds: [], archivedAt: null, visibility: 'private',
      createdAt: at, updatedAt: at, deletedAt: null,
      fieldClock: stampFieldClock(undefined, ALL_PROJECT_CLOCK_FIELDS, tick.clock),
    };
    await db.projects.add(createdProject);
    return { project: createdProject, created: true };
  });
  if (created) emitLibraryMutated('local');
  return project;
}

export async function renameProject(id: string, name: string) {
  const tick = await allocateBoardClock();
  const changed = await db.transaction('rw', db.projects, async () => {
    const normalized = projectName(name);
    const project = await db.projects.get(id);
    if (!project || !activeProject(project)) throw new Error('NO_PROJECT');
    if (project.name === normalized) return false;
    if (await findProjectByName(normalized, id)) throw new Error('PROJECT_NAME_TAKEN');
    await db.projects.update(id, {
      name: normalized,
      updatedAt: tick.timestamp,
      fieldClock: stampFieldClock(project.fieldClock, ['name'], tick.clock),
    });
    return true;
  });
  if (changed) emitLibraryMutated('local');
}

export async function trashProject(id: string) {
  const tick = await allocateBoardClock();
  const removed = await db.transaction('rw', db.projects, db.items, async () => {
    const project = await db.projects.get(id);
    if (!project || !activeProject(project)) return false;
    const at = tick.timestamp;
    // Archived and trashed pages need a valid destination when restored too.
    const affectedItems = await db.items.where('projectId').equals(id).toArray();
    if (affectedItems.length) {
      await db.items.bulkUpdate(affectedItems.map(item => ({
        key: item.id,
        changes: {
          projectId: null,
          updatedAt: at,
          fieldClock: stampFieldClock(item.fieldClock, ['projectId'], tick.clock),
        },
      })));
    }
    await db.projects.update(id, {
      deletedAt: at,
      updatedAt: at,
      fieldClock: stampFieldClock(project.fieldClock, ['deletedAt'], tick.clock),
    });
    return true;
  });
  if (removed) emitLibraryMutated('local');
}

export async function moveSavedPages(itemIds: string[], projectId: string | null) {
  const tick = await allocateBoardClock();
  const changed = await db.transaction('rw', db.items, db.projects, async () => {
    const ids = [...new Set(itemIds)];
    if (!ids.length) return false;
    const at = tick.timestamp;
    if (projectId !== null) await touchProject(projectId, at);
    const items = await db.items.where('id').anyOf(ids).toArray();
    if (items.length !== ids.length || items.some(item => item.deletedAt !== null)) throw new Error('NO_WEB_PAGE');
    const updates = items.flatMap(item => item.projectId === projectId ? [] : [{
      key: item.id,
      changes: {
        projectId,
        updatedAt: at,
        fieldClock: stampFieldClock(item.fieldClock, ['projectId'], tick.clock),
      },
    }]);
    if (!updates.length) return false;
    await db.items.bulkUpdate(updates);
    return true;
  });
  if (changed) emitLibraryMutated('local');
}

export async function setSavedPagesDashboard(itemIds: string[], inDashboard: boolean) {
  const ids = [...new Set(itemIds)];
  if (!ids.length) return;
  const tick = await allocateBoardClock();
  const changed = await db.transaction('rw', db.items, async () => {
    const items = await db.items.where('id').anyOf(ids).toArray();
    if (items.length !== ids.length || items.some(item => item.deletedAt !== null || item.archivedAt !== null)) {
      throw new Error('NO_WEB_PAGE');
    }
    const updates = items.flatMap(item => Boolean(item.inDashboard) === inDashboard ? [] : [{
      key: item.id,
      changes: {
        inDashboard,
        updatedAt: tick.timestamp,
        fieldClock: stampFieldClock(item.fieldClock, ['inDashboard'], tick.clock),
      },
    }]);
    if (!updates.length) return false;
    await db.items.bulkUpdate(updates);
    return true;
  });
  if (changed) emitLibraryMutated('local');
}

export async function archiveSavedPages(itemIds: string[], archived = true) {
  const tick = await allocateBoardClock();
  const changed = await db.transaction('rw', db.items, async () => {
    const ids = [...new Set(itemIds)];
    if (!ids.length) return false;
    const items = await db.items.where('id').anyOf(ids).toArray();
    if (items.length !== ids.length || items.some(item => item.deletedAt !== null)) throw new Error('NO_WEB_PAGE');
    const at = tick.timestamp;
    await db.items.bulkUpdate(items.map(item => ({
      key: item.id,
      changes: {
        archivedAt: archived ? at : null,
        updatedAt: at,
        fieldClock: stampFieldClock(item.fieldClock, ['archivedAt'], tick.clock),
      },
    })));
    return true;
  });
  if (changed) emitLibraryMutated('local');
}

export async function updateSavedPage(itemId: string, edits: SavedPageEdits) {
  const tick = await allocateBoardClock();
  const { item, changed } = await db.transaction('rw', db.items, db.projects, async () => {
    const current = await db.items.get(itemId);
    if (!current || current.deletedAt !== null) throw new Error('NO_WEB_PAGE');
    const at = tick.timestamp;
    const changes: Partial<Item> = {};
    const changedFields: string[] = [];

    if (edits.title !== undefined) {
      const title = edits.title.trim().slice(0, 500);
      if (!title) throw new Error('INVALID_TITLE');
      if (title !== current.title) {
        Object.assign(changes, { title, titleEdited: true });
        changedFields.push('title');
      }
    }
    if (edits.summary !== undefined) {
      const summary = edits.summary.trim().slice(0, 1000);
      if (summary !== current.summary) {
        Object.assign(changes, { summary, summaryEdited: true });
        changedFields.push('summary');
      }
    }
    if (edits.coverUrl !== undefined) {
      const input = edits.coverUrl.trim();
      const coverUrl = webUrl(input)?.href ?? '';
      if (input && !coverUrl) throw new Error('INVALID_COVER');
      if (coverUrl !== current.coverUrl) {
        Object.assign(changes, { coverUrl, coverEdited: true });
        changedFields.push('coverUrl');
      }
    }
    if (edits.projectId !== undefined && edits.projectId !== current.projectId) {
      if (edits.projectId !== null) await touchProject(edits.projectId, at);
      changes.projectId = edits.projectId;
      changedFields.push('projectId');
    }

    if (!changedFields.length) return { item: current, changed: false };
    changes.updatedAt = at;
    changes.fieldClock = stampFieldClock(current.fieldClock, changedFields, tick.clock);
    await db.items.update(current.id, changes);
    return { item: { ...current, ...changes }, changed: true };
  });
  if (changed) emitLibraryMutated('local');
  return item;
}

export async function trashSavedPage(itemId: string) {
  const tick = await allocateBoardClock();
  const removed = await db.transaction('rw', db.items, async () => {
    const item = await db.items.get(itemId);
    if (!item || item.deletedAt !== null) return false;
    const at = tick.timestamp;
    return Boolean(await db.items.update(itemId, {
      deletedAt: at,
      updatedAt: at,
      fieldClock: stampFieldClock(item.fieldClock, ['deletedAt'], tick.clock),
    }));
  });
  if (removed) emitLibraryMutated('local');
  return removed;
}

export async function restoreSavedPage(itemId: string) {
  const tick = await allocateBoardClock();
  const restored = await db.transaction('rw', db.items, async () => {
    const item = await db.items.get(itemId);
    if (!item || item.deletedAt === null) return false;
    return Boolean(await db.items.update(itemId, {
      deletedAt: null,
      updatedAt: tick.timestamp,
      fieldClock: stampFieldClock(item.fieldClock, ['deletedAt'], tick.clock),
    }));
  });
  if (restored) emitLibraryMutated('local');
  return restored;
}

export async function restoreTrashedPageToInbox(itemId: string) {
  const tick = await allocateBoardClock();
  const restored = await db.transaction('rw', db.items, async () => {
    const item = await db.items.get(itemId);
    if (!item || item.deletedAt === null) return false;
    const changedFields = ['deletedAt'];
    const changes: Partial<Item> = { deletedAt: null };
    if (item.archivedAt !== null) {
      changes.archivedAt = null;
      changedFields.push('archivedAt');
    }
    if (item.projectId !== null) {
      changes.projectId = null;
      changedFields.push('projectId');
    }
    return Boolean(await db.items.update(itemId, {
      ...changes,
      updatedAt: tick.timestamp,
      fieldClock: stampFieldClock(item.fieldClock, changedFields, tick.clock),
    }));
  });
  if (restored) emitLibraryMutated('local');
  return restored;
}

async function purgeTrashedItemsInTx(targets: Item[], purgedAt: number, purgedBy: string): Promise<void> {
  if (!targets.length) return;
  const ids = targets.map(item => item.id);
  const notes = await db.notes.where('itemId').anyOf(ids).toArray();
  const tombstones: PurgeTombstone[] = [
    ...targets.map(item => ({
      entity: 'items' as const,
      id: item.id,
      canonicalKey: item.canonicalKey,
      purgedAt,
      purgedBy,
    })),
    ...notes.map(note => ({
      entity: 'notes' as const,
      id: note.id,
      purgedAt,
      purgedBy,
    })),
  ];
  await db.notes.where('itemId').anyOf(ids).delete();
  await db.items.bulkDelete(ids);
  await appendPurgeTombstonesInTx(tombstones, purgedAt);
}

export async function permanentlyDeleteSavedPage(itemId: string) {
  await permanentlyDeleteSavedPages([itemId]);
}

export async function permanentlyDeleteSavedPages(itemIds: string[]): Promise<number> {
  const ids = [...new Set(itemIds)];
  if (!ids.length) return 0;

  const tick = await allocateBoardClock();
  await db.transaction('rw', db.items, db.notes, db.localHandles, async () => {
    const targets: Item[] = [];
    for (const item of await db.items.bulkGet(ids)) {
      if (!item || item.deletedAt === null) throw new Error('NOT_IN_TRASH');
      targets.push(item);
    }
    await purgeTrashedItemsInTx(targets, tick.timestamp, tick.deviceId);
  });
  await deleteReadingPositions(ids);
  emitLibraryMutated('local');
  return ids.length;
}

export function findSavedPage(url: string) {
  const key = canonicalKey(url);
  return key ? db.items.where('canonicalKey').equals(key).first() : Promise.resolve(undefined);
}

export async function fillMissingCover(pageUrl: string, candidate: string) {
  const key = canonicalKey(pageUrl);
  const coverUrl = webUrl(candidate)?.href;
  if (!key || !coverUrl) return;
  const tick = await allocateBoardClock();

  await db.transaction('rw', db.items, async () => {
    const item = await db.items.where('canonicalKey').equals(key).first();
    if (item?.deletedAt === null && item.archivedAt === null && !item.coverUrl && !item.coverEdited) {
      await db.items.update(item.id, {
        coverUrl,
        updatedAt: tick.timestamp,
        fieldClock: stampFieldClock(item.fieldClock, ['coverUrl'], tick.clock),
      });
    }
  });
}

export function recentPages(limit = 50) {
  return db.items.orderBy('savedAt').reverse()
    .filter(item => item.deletedAt === null && item.archivedAt === null).limit(limit).toArray();
}

export async function getSavedPage(id: string) {
  const item = await db.items.get(id);
  if (!item) return undefined;
  const scrollY = await getReadingPosition(item);
  return scrollY === item.scrollY ? item : { ...item, scrollY };
}

export async function trackScroll(id: string, url: string, scrollY: number): Promise<boolean> {
  if (!Number.isFinite(scrollY) || scrollY < 0) return false;
  const item = await db.items.get(id);
  if (!item || item.deletedAt !== null || canonicalKey(url) !== item.canonicalKey) return false;
  // scrollY is strictly local-only and stored outside db.items so scrolling never re-triggers liveQuery(db.items).
  await setReadingPosition(id, scrollY);
  return true;
}

export async function markReading(itemId: string): Promise<boolean> {
  const tick = await allocateBoardClock();
  const changed = await db.transaction('rw', db.items, async () => {
    const item = await db.items.get(itemId);
    if (!item || item.deletedAt !== null || item.readState !== 'unread') return false;
    await db.items.update(itemId, {
      readState: 'reading',
      updatedAt: tick.timestamp,
      fieldClock: stampFieldClock(item.fieldClock, ['readState'], tick.clock),
    });
    return true;
  });
  if (changed) emitLibraryMutated('local');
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
  const tick = await allocateBoardClock(now);
  const deletedIds = await db.transaction('rw', db.items, db.notes, db.localHandles, async () => {
    const cutoff = now - days * cleanupDayMs;
    const targets = await db.items
      .filter(item => item.deletedAt !== null
        && (days <= 0 || item.deletedAt <= cutoff))
      .toArray();
    const purgedAt = Math.max(now, tick.timestamp);
    await purgeTrashedItemsInTx(targets, purgedAt, tick.deviceId);
    return targets.map(item => item.id);
  });
  if (deletedIds.length > 0) {
    await deleteReadingPositions(deletedIds);
    emitLibraryMutated('local');
  }
  return deletedIds.length;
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
  const tick = await allocateBoardClock(now);
  const count = await db.transaction('rw', db.items, async () => {
    const cutoff = now - days * cleanupDayMs;
    const targets = await db.items
      .filter(item => item.deletedAt === null
        && item.archivedAt === null
        && item.readState === 'read'
        && (days <= 0 || (item.readAt !== null && item.readAt > 0 && item.readAt <= cutoff)))
      .toArray();
    if (!targets.length) return 0;
    const at = Math.max(now, tick.timestamp);
    await db.items.bulkUpdate(targets.map(item => ({
      key: item.id,
      changes: {
        deletedAt: at,
        updatedAt: at,
        fieldClock: stampFieldClock(item.fieldClock, ['deletedAt'], tick.clock),
      },
    })));
    return targets.length;
  });
  if (count > 0) emitLibraryMutated('local');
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

export async function readJsonLocalHandle<T>(id: string): Promise<T | undefined> {
  const raw = await getLocalHandle<string>(id);
  if (typeof raw !== 'string' || !raw) return undefined;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
}

export async function writeJsonLocalHandle(id: string, value: unknown): Promise<void> {
  await setLocalHandle(id, JSON.stringify(value));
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
  inDashboard?: boolean;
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
  inDashboard?: boolean;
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

export interface LibraryReplaceResult {
  projectsRestored: number;
  itemsRestored: number;
  itemsSkipped: number;
  notesRestored: number;
  notesSkipped: number;
  clearedProjects: number;
  clearedItems: number;
  clearedNotes: number;
  preferencesApplied: boolean;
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

function finiteOrder(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function sanitizeNoteAnchors(value: unknown): NoteAnchor[] {
  if (!Array.isArray(value)) return [];
  const anchors: NoteAnchor[] = [];
  for (const entry of value) {
    const anchor = decodeNoteAnchor(entry);
    if (!anchor) continue;
    const { imageUrl, ...fields } = anchor;
    const normalizedImageUrl = webUrl(imageUrl)?.href;
    anchors.push(normalizedImageUrl ? { ...fields, imageUrl: normalizedImageUrl } : fields);
  }
  return anchors;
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

  const sortedProjects = [...projects].sort(compareProjectOrder);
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
      ...(item.inDashboard !== undefined ? { inDashboard: item.inDashboard } : {}),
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
  const tick = await allocateBoardClock();
  const result = await db.transaction('rw', db.projects, db.items, db.notes, db.settings, async () => {
    const at = tick.timestamp;
    const existingProjects = await db.projects.toArray();
    const projectsById = new Map(existingProjects.map(project => [project.id, project]));
    const activeByName = new Map(
      existingProjects.filter(project => project.deletedAt === null)
        .map(project => [project.name.toLocaleLowerCase(), project]),
    );
    const projectIdMap = new Map<string, string>();
    let projectsAdded = 0;
    let projectsMatched = 0;

    for (const [projectIndex, incoming] of input.projects.entries()) {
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
        sortOrder: finiteOrder(incoming.sortOrder, at + projectIndex),
        coverItemIds: [],
        archivedAt: incoming.archivedAt != null && Number.isFinite(incoming.archivedAt) ? incoming.archivedAt : null,
        visibility: 'private',
        createdAt,
        updatedAt: Math.max(at, finiteTime(incoming.updatedAt, createdAt)),
        deletedAt: null,
        fieldClock: stampFieldClock(undefined, ALL_PROJECT_CLOCK_FIELDS, tick.clock),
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

    for (const [itemIndex, incoming] of input.items.entries()) {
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
        const changedFields = Object.keys(changes);
        const earliestSavedAt = Math.min(existing.savedAt, finiteTime(incoming.savedAt, existing.savedAt));
        if (earliestSavedAt + 1000 < existing.savedAt) {
          changes.savedAt = earliestSavedAt;
          changedFields.push('savedAt');
        }
        if (existing.projectId === null && mappedProjectId !== null) {
          changes.projectId = mappedProjectId;
          changedFields.push('projectId');
        }
        if (typeof incoming.inDashboard === 'boolean' && incoming.inDashboard !== existing.inDashboard) {
          changes.inDashboard = incoming.inDashboard;
          changedFields.push('inDashboard');
        }
        if (existing.deletedAt !== null) {
          changes.deletedAt = null;
          changes.archivedAt = incomingArchivedAt;
          changedFields.push('deletedAt', 'archivedAt');
        }
        if (changedFields.length === 0) {
          itemsSkipped++;
          continue;
        }
        changes.updatedAt = at;
        changes.fieldClock = stampFieldClock(existing.fieldClock, changedFields, tick.clock);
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
        ...(typeof incoming.inDashboard === 'boolean' ? { inDashboard: incoming.inDashboard } : {}),
        readState,
        readAt: readState === 'read' ? finiteTime(incoming.readAt, savedAt) : null,
        scrollY: 0,
        sortOrder: finiteOrder(incoming.sortOrder, at - itemIndex),
        savedAt,
        createdAt,
        updatedAt: Math.max(at, finiteTime(incoming.updatedAt, createdAt)),
        archivedAt: incomingArchivedAt,
        deletedAt: null,
        aiSuggestion: null,
        fieldClock: stampFieldClock(undefined, typeof incoming.inDashboard === 'boolean'
          ? ALL_ITEM_CLOCK_FIELDS : DEFAULT_ITEM_CLOCK_FIELDS, tick.clock),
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
          fieldClock: stampFieldClock(existing.fieldClock, [...ALL_NOTE_CLOCK_FIELDS, 'conflictCopyMd'], tick.clock),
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
        updatedAt: Math.max(at, finiteTime(incoming.updatedAt, createdAt)),
        deletedAt: null,
        fieldClock: stampFieldClock(undefined, ALL_NOTE_CLOCK_FIELDS, tick.clock),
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
    emitLibraryMutated('local');
  }
  return result;
}

export async function replaceLibraryData(input: LibraryImportInput): Promise<LibraryReplaceResult> {
  const tick = await allocateBoardClock();
  const result = await db.transaction('rw', db.projects, db.items, db.notes, db.settings, db.localHandles, async () => {
    const at = tick.timestamp;
    const [existingProjects, existingItems, existingNotes] = await Promise.all([
      db.projects.toArray(),
      db.items.toArray(),
      db.notes.toArray(),
    ]);

    const clearedProjects = existingProjects.filter(project => project.deletedAt === null).length;
    const clearedItems = existingItems.filter(item => item.entryType === 'webpage' && item.deletedAt === null).length;
    const clearedNotes = existingNotes.filter(note => note.deletedAt === null).length;

    await Promise.all([db.projects.clear(), db.items.clear(), db.notes.clear()]);

    const projectIds = new Set<string>();
    const projectIdMap = new Map<string, string>();
    let projectsRestored = 0;

    for (const [projectIndex, incoming] of input.projects.entries()) {
      const normalized = truncateProjectName(incoming.name);
      if (!normalized) continue;
      const id = incoming.id && !projectIds.has(incoming.id) ? incoming.id : uuidV7(at);
      const createdAt = finiteTime(incoming.createdAt, at);
      const project: Project = {
        id,
        name: normalized,
        description: (incoming.description ?? '').trim().slice(0, 280),
        icon: (incoming.icon ?? 'folder').trim().slice(0, 40) || 'folder',
        pinned: Boolean(incoming.pinned),
        sortOrder: finiteOrder(incoming.sortOrder, at + projectIndex),
        coverItemIds: [],
        archivedAt: incoming.archivedAt != null && Number.isFinite(incoming.archivedAt) ? incoming.archivedAt : null,
        visibility: 'private',
        createdAt,
        updatedAt: Math.max(at, finiteTime(incoming.updatedAt, createdAt)),
        deletedAt: null,
        fieldClock: stampFieldClock(undefined, ALL_PROJECT_CLOCK_FIELDS, tick.clock),
      };
      await db.projects.add(project);
      projectIds.add(project.id);
      if (incoming.id) projectIdMap.set(incoming.id, project.id);
      projectsRestored++;
    }

    const itemsByKey = new Map<string, Item>();
    const itemsById = new Map<string, Item>();
    const itemIdMap = new Map<string, string>();
    let itemsRestored = 0;
    let itemsSkipped = 0;

    for (const [itemIndex, incoming] of input.items.entries()) {
      const url = webUrl(incoming.url);
      const key = url && canonicalKey(url.href);
      if (!url || !key || itemsByKey.has(key)) {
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
        ...(typeof incoming.inDashboard === 'boolean' ? { inDashboard: incoming.inDashboard } : {}),
        readState,
        readAt: readState === 'read' ? finiteTime(incoming.readAt, savedAt) : null,
        scrollY: 0,
        sortOrder: finiteOrder(incoming.sortOrder, at - itemIndex),
        savedAt,
        createdAt,
        updatedAt: Math.max(at, finiteTime(incoming.updatedAt, createdAt)),
        archivedAt: incomingArchivedAt,
        deletedAt: null,
        aiSuggestion: null,
        fieldClock: stampFieldClock(undefined, typeof incoming.inDashboard === 'boolean'
          ? ALL_ITEM_CLOCK_FIELDS : DEFAULT_ITEM_CLOCK_FIELDS, tick.clock),
      };
      await db.items.add(item);
      itemsByKey.set(key, item);
      itemsById.set(item.id, item);
      if (incoming.id) itemIdMap.set(incoming.id, item.id);
      itemsRestored++;
    }

    const notesByItemId = new Set<string>();
    const noteIds = new Set<string>();
    let notesRestored = 0;
    let notesSkipped = 0;

    for (const incoming of input.notes ?? []) {
      const mappedItemId = incoming.itemId ? (itemIdMap.get(incoming.itemId) ?? incoming.itemId) : undefined;
      let targetItem = mappedItemId ? itemsById.get(mappedItemId) : undefined;
      if (!targetItem && incoming.sourceUrl) {
        const sourceUrl = webUrl(incoming.sourceUrl);
        const key = sourceUrl ? canonicalKey(sourceUrl.href) : '';
        if (key) targetItem = itemsByKey.get(key);
      }
      if (!targetItem || notesByItemId.has(targetItem.id)) {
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
        updatedAt: Math.max(at, finiteTime(incoming.updatedAt, createdAt)),
        deletedAt: null,
        fieldClock: stampFieldClock(undefined, ALL_NOTE_CLOCK_FIELDS, tick.clock),
      };
      await db.notes.add(note);
      notesByItemId.add(targetItem.id);
      noteIds.add(note.id);
      notesRestored++;
    }

    // Reconcile PurgeTombstones: clear tombstones for restored entities and record tombstones for removed ones
    // so connected Obsidian / cloud sync reflects the replacement without resurrecting cleared items.
    const parsedTombstones = await readJsonLocalHandle<unknown>(BOARD_PURGED_TOMBSTONES_HANDLE_ID);
    const existingTombstones = normalizePurgeTombstones(parsedTombstones, at);
    const nextTombstones = new Map<string, PurgeTombstone>();
    for (const entry of existingTombstones) {
      if (entry.entity === 'projects' && projectIds.has(entry.id)) continue;
      if (entry.entity === 'items' && (itemsById.has(entry.id) || (entry.canonicalKey && itemsByKey.has(entry.canonicalKey)))) continue;
      if (entry.entity === 'notes' && noteIds.has(entry.id)) continue;
      nextTombstones.set(`${entry.entity}:${entry.id}`, entry);
    }
    for (const oldProject of existingProjects) {
      if (!projectIds.has(oldProject.id)) {
        nextTombstones.set(`projects:${oldProject.id}`, {
          entity: 'projects',
          id: oldProject.id,
          purgedAt: at,
          purgedBy: tick.deviceId,
        });
      }
    }
    for (const oldItem of existingItems) {
      if (!itemsById.has(oldItem.id) && !itemsByKey.has(oldItem.canonicalKey)) {
        nextTombstones.set(`items:${oldItem.id}`, {
          entity: 'items',
          id: oldItem.id,
          canonicalKey: oldItem.canonicalKey,
          purgedAt: at,
          purgedBy: tick.deviceId,
        });
      }
    }
    for (const oldNote of existingNotes) {
      if (!noteIds.has(oldNote.id)) {
        nextTombstones.set(`notes:${oldNote.id}`, {
          entity: 'notes',
          id: oldNote.id,
          purgedAt: at,
          purgedBy: tick.deviceId,
        });
      }
    }
    if (nextTombstones.size > 0 || existingTombstones.length > 0) {
      await writeJsonLocalHandle(BOARD_PURGED_TOMBSTONES_HANDLE_ID, [...nextTombstones.values()]);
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
      projectsRestored,
      itemsRestored,
      itemsSkipped,
      notesRestored,
      notesSkipped,
      clearedProjects,
      clearedItems,
      clearedNotes,
      preferencesApplied,
    };
  });
  await clearReadingPositions();
  emitLibraryMutated('local');
  return result;
}

export async function getBoardSyncSnapshot(now = Date.now()): Promise<BoardSyncSnapshot> {
  const [projects, items, notes, purges] = await Promise.all([
    db.projects.toArray(),
    db.items.filter(item => item.entryType === 'webpage').toArray(),
    db.notes.toArray(),
    listPurgeTombstones(now),
  ]);
  return {
    projects,
    items: items.map(stripLocalOnlyItemFields),
    notes,
    purges,
  };
}

export interface RemoteBoardMergeApplyResult {
  changed: boolean;
  projectsWritten: number;
  projectsDeleted: number;
  itemsWritten: number;
  itemsDeleted: number;
  notesWritten: number;
  notesDeleted: number;
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map(key => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(',')}}`;
}

function projectSignature(project: SyncedProject): string {
  return stableJson({
    id: project.id,
    name: project.name,
    description: project.description,
    icon: project.icon,
    pinned: project.pinned,
    sortOrder: project.sortOrder,
    coverItemIds: project.coverItemIds,
    archivedAt: project.archivedAt,
    deletedAt: project.deletedAt,
    visibility: project.visibility,
    createdAt: project.createdAt,
    updatedAt: project.updatedAt,
    fieldClock: project.fieldClock ?? null,
  });
}

function itemSignature(item: SyncedItem | Item): string {
  return stableJson({
    id: item.id,
    entryType: item.entryType,
    url: item.url,
    canonicalKey: item.canonicalKey,
    title: item.title,
    summary: item.summary,
    siteName: item.siteName,
    coverUrl: item.coverUrl,
    faviconUrl: item.faviconUrl,
    titleEdited: item.titleEdited,
    summaryEdited: item.summaryEdited,
    coverEdited: Boolean(item.coverEdited),
    projectId: item.projectId,
    readState: item.readState,
    readAt: item.readAt,
    sortOrder: item.sortOrder,
    savedAt: item.savedAt,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    archivedAt: item.archivedAt,
    deletedAt: item.deletedAt,
    aiSuggestion: item.aiSuggestion,
    fieldClock: item.fieldClock ?? null,
  });
}

function noteSignature(note: SyncedNote | Note): string {
  return stableJson({
    id: note.id,
    itemId: note.itemId,
    sourceUrl: note.sourceUrl,
    handwrittenMd: note.handwrittenMd,
    aiSummaryMd: note.aiSummaryMd,
    displayMode: note.displayMode,
    anchors: note.anchors,
    baseVersion: note.baseVersion ?? null,
    conflictCopyMd: note.conflictCopyMd ?? null,
    createdAt: note.createdAt,
    updatedAt: note.updatedAt,
    deletedAt: note.deletedAt,
    fieldClock: note.fieldClock ?? null,
  });
}

// Single authoritative writer for remote board convergence (Obsidian Vault / future Cloud / Git / WebDAV).
// Strictly preserves local-only scrollY, avoids unique-index collisions on canonicalKey/itemId,
// tags mutation origin to prevent sync loops, and reserves Phase 2 outbox boundaries.
export async function applyRemoteBoardMerge(
  merged: BoardSyncSnapshot,
  options: { origin: Exclude<MutationOrigin, 'local'>; now?: number },
): Promise<RemoteBoardMergeApplyResult> {
  const now = options.now ?? Date.now();
  const result = await db.transaction('rw', db.projects, db.items, db.notes, db.localHandles, db.outbox, async () => {
    const [existingProjects, existingItems, existingNotes, existingPurgesRow, existingFloorRow] = await Promise.all([
      db.projects.toArray(),
      db.items.filter(item => item.entryType === 'webpage').toArray(),
      db.notes.toArray(),
      db.localHandles.get(BOARD_PURGED_TOMBSTONES_HANDLE_ID),
      db.localHandles.get(BOARD_HLC_FLOOR_HANDLE_ID),
    ]);

    const existingProjectsById = new Map(existingProjects.map(p => [p.id, p]));
    const existingItemsById = new Map(existingItems.map(i => [i.id, i]));
    const existingScrollByKey = new Map(existingItems.map(i => [i.canonicalKey, i.scrollY]));
    const existingScrollById = new Map(existingItems.map(i => [i.id, i.scrollY]));
    const existingNotesById = new Map(existingNotes.map(n => [n.id, n]));

    const targetProjectIds = new Set(merged.projects.map(p => p.id));
    const targetItemIds = new Set(merged.items.map(i => i.id));
    const targetNoteIds = new Set(merged.notes.map(n => n.id));

    const projectsToDelete = existingProjects.filter(p => !targetProjectIds.has(p.id)).map(p => p.id);
    const itemsToDelete = existingItems.filter(i => !targetItemIds.has(i.id)).map(i => i.id);
    const notesToDelete = existingNotes.filter(n => !targetNoteIds.has(n.id)).map(n => n.id);

    // Also delete notes whose itemId would collide with an incoming note carrying a different primary note ID.
    const incomingNoteByItemId = new Map(merged.notes.map(n => [n.itemId, n.id]));
    const notesToDeleteSet = new Set(notesToDelete);
    for (const existingNote of existingNotes) {
      const incomingId = incomingNoteByItemId.get(existingNote.itemId);
      if (incomingId && incomingId !== existingNote.id) {
        notesToDeleteSet.add(existingNote.id);
      }
    }

    // Also delete items whose canonicalKey would collide with an incoming item carrying a different primary item ID.
    const incomingItemByKey = new Map(merged.items.map(i => [i.canonicalKey, i.id]));
    const itemsToDeleteSet = new Set(itemsToDelete);
    const remappedReadingPositions: Array<{ oldId: string; newId: string; legacyScrollY: number }> = [];
    for (const existingItem of existingItems) {
      const incomingId = incomingItemByKey.get(existingItem.canonicalKey);
      if (incomingId && incomingId !== existingItem.id) {
        itemsToDeleteSet.add(existingItem.id);
        remappedReadingPositions.push({
          oldId: existingItem.id,
          newId: incomingId,
          legacyScrollY: existingItem.scrollY,
        });
      }
    }

    const finalNoteDeletes = [...notesToDeleteSet];
    const finalItemDeletes = [...itemsToDeleteSet];

    const projectsToPut: Project[] = [];
    for (const project of merged.projects) {
      const prev = existingProjectsById.get(project.id);
      if (!prev || projectSignature(prev) !== projectSignature(project)) {
        projectsToPut.push(project);
      }
    }

    const itemsToPut: Item[] = [];
    for (const synced of merged.items) {
      const prev = existingItemsById.get(synced.id);
      const preservedScrollY = existingScrollById.get(synced.id) ?? existingScrollByKey.get(synced.canonicalKey) ?? 0;
      const nextItem: Item = { ...stripLocalOnlyItemFields(synced), scrollY: preservedScrollY };
      if (!prev || itemSignature(prev) !== itemSignature(nextItem)) {
        itemsToPut.push(nextItem);
      }
    }

    const notesToPut: Note[] = [];
    for (const synced of merged.notes) {
      const prev = existingNotesById.get(synced.id);
      const cleanNote: Note = {
        id: synced.id,
        itemId: synced.itemId,
        sourceUrl: synced.sourceUrl,
        handwrittenMd: synced.handwrittenMd,
        aiSummaryMd: synced.aiSummaryMd,
        displayMode: synced.displayMode,
        anchors: synced.anchors,
        baseVersion: synced.baseVersion ?? null,
        conflictCopyMd: synced.conflictCopyMd ?? null,
        createdAt: synced.createdAt,
        updatedAt: synced.updatedAt,
        deletedAt: synced.deletedAt,
        ...(synced.fieldClock ? { fieldClock: synced.fieldClock } : {}),
      };
      if (!prev || noteSignature(prev) !== noteSignature(cleanNote)) {
        notesToPut.push(cleanNote);
      }
    }

    // Delete colliding/purged rows BEFORE bulkPut so unique indexes (&canonicalKey, &itemId) never conflict.
    if (finalNoteDeletes.length) await db.notes.bulkDelete(finalNoteDeletes);
    if (finalItemDeletes.length) await db.items.bulkDelete(finalItemDeletes);
    if (projectsToDelete.length) await db.projects.bulkDelete(projectsToDelete);

    if (projectsToPut.length) await db.projects.bulkPut(projectsToPut);
    if (itemsToPut.length) await db.items.bulkPut(itemsToPut);
    if (notesToPut.length) await db.notes.bulkPut(notesToPut);

    // Persist merged PurgeTombstones (pruned to 90-day TTL)
    const nextPurgesJson = JSON.stringify(merged.purges ?? []);
    if (existingPurgesRow?.value !== nextPurgesJson) {
      await db.localHandles.put({ id: BOARD_PURGED_TOMBSTONES_HANDLE_ID, value: nextPurgesJson });
    }

    // Advance HLC floor to protect against clock skew on future local edits
    let maxRemoteMs = 0;
    for (const p of merged.projects) maxRemoteMs = Math.max(maxRemoteMs, p.updatedAt, maxClockTimestamp(p.fieldClock));
    for (const i of merged.items) maxRemoteMs = Math.max(maxRemoteMs, i.updatedAt, maxClockTimestamp(i.fieldClock));
    for (const n of merged.notes) maxRemoteMs = Math.max(maxRemoteMs, n.updatedAt, maxClockTimestamp(n.fieldClock));
    for (const t of merged.purges ?? []) maxRemoteMs = Math.max(maxRemoteMs, t.purgedAt);
    if (maxRemoteMs > 0) {
      const currentFloor = typeof existingFloorRow?.value === 'string' ? Number(existingFloorRow.value) || 0 : 0;
      const observed = observeRemoteHlc(maxRemoteMs);
      const nextFloor = Math.max(currentFloor, observed);
      if (nextFloor > currentFloor) {
        await db.localHandles.put({ id: BOARD_HLC_FLOOR_HANDLE_ID, value: String(nextFloor) });
      }
    }

    // Phase 2 Cloud Outbox boundary:
    // - origin === 'remote-cloud' NEVER writes back to outbox (prevents cloud echo loop).
    // - origin === 'remote-obsidian' enqueues real changes into outbox ONLY when cloud sync is enabled,
    //   preserving dependency order: projects -> items -> notes.
    if (cloudOutboxEnabled && options.origin === 'remote-obsidian') {
      const outboxOps: OutboxRecord[] = [];
      for (const project of projectsToPut) {
        outboxOps.push({
          id: uuidV7(now),
          entity: 'projects',
          entityId: project.id,
          opType: 'upsert',
          changedAt: project.updatedAt,
          changes: project as unknown as Record<string, unknown>,
          fieldClocks: project.fieldClock,
        });
      }
      for (const item of itemsToPut) {
        outboxOps.push({
          id: uuidV7(now),
          entity: 'items',
          entityId: item.id,
          opType: 'upsert',
          changedAt: item.updatedAt,
          changes: stripLocalOnlyItemFields(item) as unknown as Record<string, unknown>,
          fieldClocks: item.fieldClock,
        });
      }
      for (const note of notesToPut) {
        outboxOps.push({
          id: uuidV7(now),
          entity: 'notes',
          entityId: note.id,
          opType: 'upsert',
          changedAt: note.updatedAt,
          changes: note as unknown as Record<string, unknown>,
          fieldClocks: note.fieldClock,
          baseVersion: note.baseVersion ?? null,
        });
      }
      for (const deletedId of projectsToDelete) {
        outboxOps.push({ id: uuidV7(now), entity: 'projects', entityId: deletedId, opType: 'hard_delete', changedAt: now, changes: {} });
      }
      for (const deletedId of finalItemDeletes) {
        outboxOps.push({ id: uuidV7(now), entity: 'items', entityId: deletedId, opType: 'hard_delete', changedAt: now, changes: {} });
      }
      for (const deletedId of finalNoteDeletes) {
        outboxOps.push({ id: uuidV7(now), entity: 'notes', entityId: deletedId, opType: 'hard_delete', changedAt: now, changes: {} });
      }
      if (outboxOps.length) await db.outbox.bulkPut(outboxOps);
    }

    const changed = projectsToPut.length > 0 || projectsToDelete.length > 0
      || itemsToPut.length > 0 || finalItemDeletes.length > 0
      || notesToPut.length > 0 || finalNoteDeletes.length > 0;

    return {
      result: {
        changed,
        projectsWritten: projectsToPut.length,
        projectsDeleted: projectsToDelete.length,
        itemsWritten: itemsToPut.length,
        itemsDeleted: finalItemDeletes.length,
        notesWritten: notesToPut.length,
        notesDeleted: finalNoteDeletes.length,
      },
      deletedItemIds: finalItemDeletes,
      remappedReadingPositions,
    };
  });

  if (result.remappedReadingPositions.length > 0) {
    for (const entry of result.remappedReadingPositions) {
      const savedY = await getReadingPosition({ id: entry.oldId, scrollY: entry.legacyScrollY });
      if (savedY > 0) {
        await setReadingPosition(entry.newId, savedY);
      }
    }
  }
  if (result.deletedItemIds.length > 0) {
    await deleteReadingPositions(result.deletedItemIds);
  }

  if (result.result.changed) {
    emitLibraryMutated(options.origin);
  }
  return result.result;
}
