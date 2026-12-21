import { getCollator } from '../formatters';
import { canonicalKey } from '../lateron/url';
import { deleteReadingPositions, getReadingPosition, setReadingPosition } from '../reading-positions';
import { stampFieldClock } from '../sync/board-merge';
import type { PurgeTombstone } from '../sync/types';
import {
  allocateBoardClock, appendPurgeTombstonesInTx, emitLibraryMutated, uuidV7, webUrl,
} from './clock';
import { db } from './database';
import { touchProject } from './projects';
import type { Item, Language, ReadState, Sort } from './types';

export type PageCaptureMetadata = Pick<Item, 'url' | 'title' | 'summary' | 'siteName' | 'coverUrl' | 'faviconUrl'>;
export type SavedPageEdits = Partial<Pick<Item, 'title' | 'summary' | 'coverUrl' | 'projectId'>>;

export const DEFAULT_ITEM_CLOCK_FIELDS = [
  'url', 'title', 'summary', 'siteName', 'coverUrl', 'faviconUrl', 'projectId',
  'readState', 'readAt', 'sortOrder', 'archivedAt', 'deletedAt', 'entryType',
] as const;
export const ALL_ITEM_CLOCK_FIELDS = [...DEFAULT_ITEM_CLOCK_FIELDS, 'inDashboard'] as const;

export function captureFields(metadata: PageCaptureMetadata) {
  return {
    title: metadata.title.trim().slice(0, 500),
    summary: metadata.summary.trim().slice(0, 1000),
    siteName: metadata.siteName.trim().slice(0, 250),
    coverUrl: webUrl(metadata.coverUrl)?.href ?? '',
    faviconUrl: webUrl(metadata.faviconUrl)?.href ?? '',
  };
}

export function missingCaptureFields(existing: Item, next: ReturnType<typeof captureFields>) {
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

export async function putPage(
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

export async function purgeTrashedItemsInTx(targets: Item[], purgedAt: number, purgedBy: string): Promise<void> {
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
