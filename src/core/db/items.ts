import { getCollator } from '../formatters';
import { canonicalKey } from '../lateron/url';
import { deleteReadingPositions, getReadingPosition, setReadingPosition } from '../reading-positions';
import { stampFieldClock } from '../sync/board-merge';
import { compareCodeUnits } from '../sync/shared';
import type { PurgeTombstone } from '../sync/types';
import {
  allocateBoardClockInTx, appendPurgeTombstonesInTx, emitLibraryMutated, readPrivateProjectIdSetInTx, uuidV7, webUrl,
} from './clock';
import { db } from './database';
import { touchProject } from './projects';
import type { Item, Language, ReadState, Sort } from './types';

export type PageCaptureMetadata = Pick<Item, 'url' | 'title' | 'summary' | 'siteName' | 'coverUrl' | 'faviconUrl'>;
export type SavedPageEdits = Partial<Pick<Item, 'title' | 'summary' | 'coverUrl' | 'projectId' | 'groupId'>>;
export type SavePageOptions = { refreshExisting?: boolean };

export const DEFAULT_ITEM_CLOCK_FIELDS = [
  'url', 'title', 'summary', 'siteName', 'coverUrl', 'faviconUrl', 'projectId',
  'readState', 'readAt', 'sortOrder', 'archivedAt', 'deletedAt', 'entryType',
] as const;
export const ALL_ITEM_CLOCK_FIELDS = [...DEFAULT_ITEM_CLOCK_FIELDS, 'inDashboard', 'groupId'] as const;

type BoardTick = { timestamp: number; clock: string };

const stampedChanges = (item: Item, changes: Partial<Item>, fields: readonly string[], tick: BoardTick): Partial<Item> => ({
  ...changes, updatedAt: tick.timestamp, fieldClock: stampFieldClock(item.fieldClock, fields, tick.clock),
});

export const captureFields = (metadata: PageCaptureMetadata) => ({
  title: metadata.title.trim().slice(0, 500),
  summary: metadata.summary.trim().slice(0, 1000),
  siteName: metadata.siteName.trim().slice(0, 250),
  coverUrl: webUrl(metadata.coverUrl)?.href ?? '',
  faviconUrl: webUrl(metadata.faviconUrl)?.href ?? '',
});

export function missingCaptureFields(existing: Item, next: ReturnType<typeof captureFields>) {
  const changes: Partial<Item> = {};
  if ((!existing.title || existing.title === existing.url) && !existing.titleEdited && next.title && next.title !== existing.title) changes.title = next.title;
  if (!existing.summary && !existing.summaryEdited && next.summary) changes.summary = next.summary;
  const origin = webUrl(existing.url);
  if ((!existing.siteName || existing.siteName === origin?.hostname) && next.siteName && next.siteName !== existing.siteName) changes.siteName = next.siteName;
  if (!existing.coverUrl && !existing.coverEdited && next.coverUrl) changes.coverUrl = next.coverUrl;
  const rootIcon = origin && new URL('/favicon.ico', origin).href;
  if ((!existing.faviconUrl || existing.faviconUrl === rootIcon) && next.faviconUrl && next.faviconUrl !== existing.faviconUrl) changes.faviconUrl = next.faviconUrl;
  return changes;
}

export async function putPage(
  metadata: PageCaptureMetadata,
  projectId: string | null | undefined,
  tick: BoardTick,
  options?: SavePageOptions,
): Promise<Item> {
  const url = webUrl(metadata.url);
  const key = url && canonicalKey(url.href);
  if (!url || !key) throw new Error('NO_WEB_PAGE');

  const next = captureFields(metadata);
  const at = tick.timestamp;
  if (projectId != null) await touchProject(projectId, at);
  const existing = await db.items.where('canonicalKey').equals(key).first();
  if (existing) {
    if (existing.deletedAt !== null || options?.refreshExisting === true) {
      const fresh: Partial<Item> = {
        url: url.href,
        title: next.title || url.href,
        summary: next.summary,
        siteName: next.siteName || url.hostname,
        coverUrl: next.coverUrl,
        faviconUrl: next.faviconUrl,
        titleEdited: false,
        summaryEdited: false,
        coverEdited: false,
        projectId: projectId ?? null,
        groupId: null,
        readState: 'unread',
        readAt: null,
        sortOrder: at,
        savedAt: at,
        archivedAt: null,
        deletedAt: null,
        aiSuggestion: null,
      };
      const freshFields: string[] = [...DEFAULT_ITEM_CLOCK_FIELDS, 'groupId', 'aiSuggestion'];
      if (existing.inDashboard) {
        fresh.inDashboard = false;
        freshFields.push('inDashboard');
      }
      const patch = stampedChanges(existing, fresh, freshFields, tick);
      await db.items.update(existing.id, patch);
      return { ...existing, ...patch };
    }

    const changes = missingCaptureFields(existing, next);
    const changedFields = Object.keys(changes);
    if (projectId !== undefined && existing.projectId !== projectId) {
      changes.projectId = projectId;
      changedFields.push('projectId');
      if (existing.groupId != null) { changes.groupId = null; changedFields.push('groupId'); }
    }
    if (existing.archivedAt !== null) {
      changes.archivedAt = null;
      changedFields.push('archivedAt');
    }
    if (!changedFields.length) return existing;
    const patch = stampedChanges(existing, changes, changedFields, tick);
    await db.items.update(existing.id, patch);
    return { ...existing, ...patch };
  }

  const item: Item = {
    ...next,
    title: next.title || url.href, siteName: next.siteName || url.hostname,
    id: uuidV7(at), url: url.href, canonicalKey: key, entryType: 'webpage',
    titleEdited: false, summaryEdited: false, projectId: projectId ?? null,
    readState: 'unread', readAt: null, scrollY: 0, sortOrder: at, savedAt: at,
    createdAt: at, updatedAt: at, archivedAt: null, deletedAt: null, aiSuggestion: null,
    fieldClock: stampFieldClock(undefined, DEFAULT_ITEM_CLOCK_FIELDS, tick.clock),
  };
  await db.items.add(item);
  return item;
}

export async function savePage(metadata: PageCaptureMetadata, projectId?: string | null, options?: SavePageOptions): Promise<Item> {
  const item = await db.transaction('rw', [db.items, db.projects, db.localHandles], async () => {
    const tick = await allocateBoardClockInTx();
    return putPage(metadata, projectId, tick, options);
  });
  emitLibraryMutated('local');
  return item;
}

async function updateItemInTx(
  itemId: string, compute: (item: Item, tick: BoardTick) => { changes: Partial<Item>; fields: readonly string[] } | undefined,
): Promise<boolean> {
  const changed = await db.transaction('rw', [db.items, db.localHandles], async () => {
    const item = await db.items.get(itemId);
    if (!item) return false;
    const tick = await allocateBoardClockInTx();
    const update = compute(item, tick);
    return update?.fields.length ? Boolean(await db.items.update(itemId, stampedChanges(item, update.changes, update.fields, tick))) : false;
  });
  if (changed) emitLibraryMutated('local');
  return changed;
}

const activeMetadataItem = (item: Item, url: string) =>
  item.deletedAt === null && item.archivedAt === null && item.canonicalKey === canonicalKey(url);

export const enrichSavedPage = (itemId: string, metadata: PageCaptureMetadata, previousTitle?: string) =>
  updateItemInTx(itemId, item => {
    if (!activeMetadataItem(item, metadata.url)) return undefined;
    const next = captureFields(metadata);
    const changes = missingCaptureFields(item, next);
    if (!item.titleEdited && item.title === previousTitle && next.title && next.title !== item.title) changes.title = next.title;
    return { changes, fields: Object.keys(changes) };
  });

export const refreshSavedPageMetadata = (itemId: string, metadata: PageCaptureMetadata): Promise<boolean> =>
  updateItemInTx(itemId, item => {
    if (!activeMetadataItem(item, metadata.url)) return undefined;
    const next = captureFields(metadata);
    const changes: Partial<Item> = {};
    if (!item.titleEdited && next.title && next.title !== item.url && next.title !== item.title) changes.title = next.title;
    if (!item.summary && !item.summaryEdited && next.summary) changes.summary = next.summary;
    if (!item.coverUrl && !item.coverEdited && next.coverUrl) changes.coverUrl = next.coverUrl;
    const origin = webUrl(metadata.url);
    const hostname = origin?.hostname.replace(/^www\./, '');
    if (next.siteName && next.siteName !== item.siteName && (!item.siteName || next.siteName.toLowerCase().replace(/^www\./, '') !== hostname)) {
      changes.siteName = next.siteName;
    }
    const rootIcon = origin && new URL('/favicon.ico', origin).href;
    if (next.faviconUrl && next.faviconUrl !== rootIcon && next.faviconUrl !== item.faviconUrl) changes.faviconUrl = next.faviconUrl;
    return { changes, fields: Object.keys(changes) };
  });

export const setSavedPageReadState = (itemId: string, readState: ReadState) =>
  updateItemInTx(itemId, (item, tick) => {
    if (item.deletedAt !== null) throw new Error('NO_WEB_PAGE');
    return { changes: { readState, readAt: readState === 'read' ? tick.timestamp : null }, fields: ['readState', 'readAt'] };
  }).then(found => { if (!found) throw new Error('NO_WEB_PAGE'); });

const compareCustomOrder = (a: Item, b: Item): number =>
  b.sortOrder - a.sortOrder || b.savedAt - a.savedAt || compareCodeUnits(b.id, a.id);

export function sortSavedPages(items: Item[], sort: Sort, locale?: Language) {
  if (sort === 'custom') return [...items].sort(compareCustomOrder);
  const collator = sort === 'domain' || sort === 'name' ? getCollator(locale) : undefined;
  const domains = new Map(sort === 'domain' ? items.map(i => [i.id, webUrl(i.url)?.hostname.replace(/^www\./, '') ?? '']) : []);
  return [...items].sort((a, b) => {
    const order = sort === 'name' ? collator?.compare(a.title, b.title) ?? 0
      : sort === 'domain' ? collator?.compare(domains.get(a.id) ?? '', domains.get(b.id) ?? '') ?? 0 : 0;
    return order || b.savedAt - a.savedAt || compareCodeUnits(b.id, a.id);
  });
}

async function reindexSortOrderInTx(ordered: Item[], tick: BoardTick, forceDirtyIds?: ReadonlySet<string>): Promise<boolean> {
  const changes = ordered.flatMap((row, index) => {
    const sortOrder = tick.timestamp - index - 1;
    return row.sortOrder === sortOrder && !forceDirtyIds?.has(row.id)
      ? [] : [{ key: row.id, changes: stampedChanges(row, { sortOrder }, ['sortOrder'], tick) }];
  });
  if (!changes.length) return false;
  await db.items.bulkUpdate(changes);
  return true;
}

const isStrictlyDescendingRanks = (ranks: readonly number[], higher?: number, lower?: number): boolean =>
  ranks.length > 0 && ranks.every((rank, i) =>
    Number.isFinite(rank)
    && (i > 0 ? rank < ranks[i - 1]! : higher === undefined || rank < higher)
    && (i < ranks.length - 1 || lower === undefined || rank > lower));

function allocateIntervalRanks(count: number, higher: number | undefined, lower: number | undefined, at: number): number[] | undefined {
  if (count <= 0) return [];
  const stepDown = (base: number, span: number) => Array.from({ length: count }, (_, i) => base + (span * (count - i)) / (count + 1));
  let ranks: number[];
  if (higher !== undefined && lower !== undefined) {
    if (higher <= lower) return undefined;
    ranks = count === 1 ? [lower / 2 + higher / 2] : stepDown(lower, higher - lower);
  } else if (higher === undefined) {
    const baseLower = lower ?? 0;
    ranks = lower !== undefined && at > baseLower ? stepDown(baseLower, at - baseLower) : [];
    if (!isStrictlyDescendingRanks(ranks, undefined, lower)) ranks = Array.from({ length: count }, (_, i) => baseLower + (count - i));
  } else {
    ranks = Array.from({ length: count }, (_, i) => higher - (i + 1));
  }
  return isStrictlyDescendingRanks(ranks, higher, lower) ? ranks : undefined;
}

async function findCustomPlacementNeighborsInTx(
  movingSet: ReadonlySet<string>,
  target: Item,
  direction: 'before' | 'after',
): Promise<{ beforeNeighbor: Item | undefined; afterNeighbor: Item | undefined }> {
  let prevRemaining: Item | undefined;
  let nextRemaining: Item | undefined;
  await db.items.each(row => {
    if (row.deletedAt !== null || row.archivedAt !== null || row.id === target.id || movingSet.has(row.id)) return;
    const cmp = compareCustomOrder(row, target);
    if (cmp < 0) {
      if (!prevRemaining || compareCustomOrder(row, prevRemaining) > 0) prevRemaining = row;
    } else if (cmp > 0) {
      if (!nextRemaining || compareCustomOrder(row, nextRemaining) < 0) nextRemaining = row;
    }
  });
  return direction === 'before'
    ? { beforeNeighbor: prevRemaining, afterNeighbor: target }
    : { beforeNeighbor: target, afterNeighbor: nextRemaining };
}

async function buildNextOrderedForReindexInTx(
  movingSet: ReadonlySet<string>,
  targetId: string,
  direction: 'before' | 'after',
): Promise<Item[] | undefined> {
  const items = (await db.items.filter(i => i.deletedAt === null && i.archivedAt === null).toArray()).sort(compareCustomOrder);
  const moving = items.filter(i => movingSet.has(i.id));
  if (!moving.length) return undefined;
  const remaining = items.filter(i => !movingSet.has(i.id));
  const target = remaining.findIndex(i => i.id === targetId);
  if (target < 0) return undefined;
  const destination = target + Number(direction === 'after');
  return [...remaining.slice(0, destination), ...moving, ...remaining.slice(destination)];
}

export async function moveSavedPagesOrder(itemIds: string[], targetId: string, direction: 'before' | 'after') {
  const unique = [...new Set(itemIds)];
  const movingSet = new Set(unique);
  if (!unique.length || movingSet.has(targetId)) return;
  const changed = await db.transaction('rw', [db.items, db.localHandles], async () => {
    const [target, rawMoving] = await Promise.all([db.items.get(targetId), db.items.bulkGet(unique)]);
    if (!target || target.deletedAt !== null || target.archivedAt !== null) return false;
    const moving = rawMoving
      .filter((row): row is Item => Boolean(row && row.deletedAt === null && row.archivedAt === null))
      .sort(compareCustomOrder);
    if (!moving.length) return false;

    const { beforeNeighbor, afterNeighbor } = await findCustomPlacementNeighborsInTx(movingSet, target, direction);
    const alreadyInPlace = (beforeNeighbor === undefined || compareCustomOrder(beforeNeighbor, moving[0]!) < 0)
      && (afterNeighbor === undefined || compareCustomOrder(moving[moving.length - 1]!, afterNeighbor) < 0);
    if (alreadyInPlace) return false;

    const tick = await allocateBoardClockInTx();
    const ranks = allocateIntervalRanks(moving.length, beforeNeighbor?.sortOrder, afterNeighbor?.sortOrder, tick.timestamp);
    if (ranks) {
      await db.items.bulkUpdate(moving.map((row, i) => ({ key: row.id, changes: stampedChanges(row, { sortOrder: ranks[i]! }, ['sortOrder'], tick) })));
      return true;
    }
    // Legacy captures can share a rank, and repeated moves can exhaust the gap.
    const nextOrdered = await buildNextOrderedForReindexInTx(movingSet, targetId, direction);
    return nextOrdered ? reindexSortOrderInTx(nextOrdered, tick, movingSet) : false;
  });
  if (changed) emitLibraryMutated('local');
}

export const moveSavedPage = (itemId: string, targetId: string, direction: 'before' | 'after') =>
  moveSavedPagesOrder([itemId], targetId, direction);

async function batchUpdateItems(
  itemIds: string[],
  options: {
    requireActive?: boolean; before?: (tick: BoardTick) => Promise<void>; extraTables?: [typeof db.projects];
    compute: (item: Item, tick: BoardTick) => { changes: Partial<Item>; fields: readonly string[] } | undefined;
  },
) {
  const ids = [...new Set(itemIds)];
  if (!ids.length) return;
  const tables = options.extraTables ? [db.items, db.localHandles, ...options.extraTables] : [db.items, db.localHandles];
  const changed = await db.transaction('rw', tables, async () => {
    const tick = await allocateBoardClockInTx();
    await options.before?.(tick);
    const items = await db.items.where('id').anyOf(ids).toArray();
    if (items.length !== ids.length || items.some(i => i.deletedAt !== null || (options.requireActive && i.archivedAt !== null))) {
      throw new Error('NO_WEB_PAGE');
    }
    const updates = items.flatMap(item => {
      const update = options.compute(item, tick);
      return update ? [{ key: item.id, changes: stampedChanges(item, update.changes, update.fields, tick) }] : [];
    });
    if (!updates.length) return false;
    await db.items.bulkUpdate(updates);
    return true;
  });
  if (changed) emitLibraryMutated('local');
}

export const moveSavedPages = (itemIds: string[], projectId: string | null) =>
  batchUpdateItems(itemIds, {
    extraTables: [db.projects],
    before: projectId !== null ? tick => touchProject(projectId, tick.timestamp) : undefined,
    compute: item => {
      if (item.projectId === projectId) return undefined;
      const clearGroup = item.groupId != null;
      return {
        changes: { projectId, ...(clearGroup ? { groupId: null } : {}) },
        fields: clearGroup ? ['projectId', 'groupId'] : ['projectId'],
      };
    },
  });

export async function moveSavedPagesToGroup(
  itemIds: string[],
  groupId: string | null,
  placement?: { targetId: string; direction: 'before' | 'after' },
): Promise<void> {
  const unique = [...new Set(itemIds)];
  const movingSet = new Set(unique);
  if (!unique.length) return;
  const changed = await db.transaction('rw', [db.items, db.boardGroups, db.localHandles], async () => {
    let targetProjectId: string | undefined;
    if (groupId !== null) {
      const group = await db.boardGroups.get(groupId);
      if (!group || group.deletedAt !== null) throw new Error('NO_GROUP');
      targetProjectId = group.projectId;
    }

    const items = await db.items.where('id').anyOf(unique).toArray();
    if (items.length !== unique.length || items.some(i => i.deletedAt !== null || i.archivedAt !== null)) {
      throw new Error('NO_WEB_PAGE');
    }

    const updates = new Map<string, { item: Item; changes: Partial<Item>; fields: string[] }>();
    for (const item of items) {
      const changes: Partial<Item> = {};
      const fields: string[] = [];
      if (targetProjectId !== undefined && item.projectId !== targetProjectId) {
        changes.projectId = targetProjectId;
        fields.push('projectId');
      }
      const currentGroup = item.groupId ?? null;
      if (currentGroup !== groupId) {
        changes.groupId = groupId;
        fields.push('groupId');
      }
      if (fields.length) updates.set(item.id, { item, changes, fields });
    }

    let reordered = false;
    let tick: BoardTick | undefined;
    const ensureTick = async () => (tick ??= await allocateBoardClockInTx());

    if (placement && !movingSet.has(placement.targetId)) {
      const target = await db.items.get(placement.targetId);
      if (target && target.deletedAt === null && target.archivedAt === null) {
        const moving = [...items].sort(compareCustomOrder);
        const { beforeNeighbor, afterNeighbor } = await findCustomPlacementNeighborsInTx(movingSet, target, placement.direction);
        const alreadyInPlace = (beforeNeighbor === undefined || compareCustomOrder(beforeNeighbor, moving[0]!) < 0)
          && (afterNeighbor === undefined || compareCustomOrder(moving[moving.length - 1]!, afterNeighbor) < 0);
        if (!alreadyInPlace) {
          const currentTick = await ensureTick();
          const ranks = allocateIntervalRanks(moving.length, beforeNeighbor?.sortOrder, afterNeighbor?.sortOrder, currentTick.timestamp);
          if (ranks) {
            moving.forEach((row, i) => {
              const entry = updates.get(row.id) ?? { item: row, changes: {}, fields: [] };
              entry.changes.sortOrder = ranks[i]!;
              if (!entry.fields.includes('sortOrder')) entry.fields.push('sortOrder');
              updates.set(row.id, entry);
            });
            reordered = true;
          } else {
            const nextOrdered = await buildNextOrderedForReindexInTx(movingSet, placement.targetId, placement.direction);
            if (nextOrdered) {
              // Persist membership edits first so reindex keeps updated projectId/groupId intact.
              if (updates.size) {
                await db.items.bulkUpdate([...updates.values()].map(entry => ({
                  key: entry.item.id,
                  changes: stampedChanges(entry.item, entry.changes, entry.fields, currentTick),
                })));
                const patchedNext = nextOrdered.map(row => {
                  const entry = updates.get(row.id);
                  return entry ? { ...row, ...stampedChanges(row, entry.changes, entry.fields, currentTick) } : row;
                });
                updates.clear();
                return (await reindexSortOrderInTx(patchedNext, currentTick, movingSet)) || true;
              }
              return reindexSortOrderInTx(nextOrdered, currentTick, movingSet);
            }
          }
        }
      }
    }

    if (!updates.size) return reordered;
    const currentTick = await ensureTick();
    await db.items.bulkUpdate([...updates.values()].map(entry => ({
      key: entry.item.id,
      changes: stampedChanges(entry.item, entry.changes, entry.fields, currentTick),
    })));
    return true;
  });
  if (changed) emitLibraryMutated('local');
}

export const setSavedPagesDashboard = (itemIds: string[], inDashboard: boolean) =>
  batchUpdateItems(itemIds, {
    requireActive: true,
    compute: item => Boolean(item.inDashboard) === inDashboard ? undefined : { changes: { inDashboard }, fields: ['inDashboard'] },
  });

export const archiveSavedPages = (itemIds: string[], archived = true) =>
  batchUpdateItems(itemIds, {
    compute: (item, tick) => (item.archivedAt !== null) === archived
      ? undefined : { changes: { archivedAt: archived ? tick.timestamp : null }, fields: ['archivedAt'] },
  });

export async function updateSavedPage(itemId: string, edits: SavedPageEdits) {
  const { item, changed } = await db.transaction('rw', [db.items, db.projects, db.boardGroups, db.localHandles], async () => {
    const current = await db.items.get(itemId);
    if (!current || current.deletedAt !== null) throw new Error('NO_WEB_PAGE');
    const tick = await allocateBoardClockInTx();
    const changes: Partial<Item> = {};
    const changedFields: string[] = [];

    if (edits.title !== undefined) {
      const title = edits.title.trim().slice(0, 500);
      if (!title) throw new Error('INVALID_TITLE');
      if (title !== current.title) { Object.assign(changes, { title, titleEdited: true }); changedFields.push('title'); }
    }
    if (edits.summary !== undefined) {
      const summary = edits.summary.trim().slice(0, 1000);
      if (summary !== current.summary) { Object.assign(changes, { summary, summaryEdited: true }); changedFields.push('summary'); }
    }
    if (edits.coverUrl !== undefined) {
      const input = edits.coverUrl.trim();
      const coverUrl = webUrl(input)?.href ?? '';
      if (input && !coverUrl) throw new Error('INVALID_COVER');
      if (coverUrl !== current.coverUrl) { Object.assign(changes, { coverUrl, coverEdited: true }); changedFields.push('coverUrl'); }
    }
    const effectiveProjectId = edits.projectId !== undefined ? edits.projectId : current.projectId;
    if (edits.projectId !== undefined && edits.projectId !== current.projectId) {
      if (edits.projectId !== null) await touchProject(edits.projectId, tick.timestamp);
      changes.projectId = edits.projectId;
      changedFields.push('projectId');
    }
    if (edits.groupId !== undefined) {
      if (edits.groupId === null) {
        if ((current.groupId ?? null) !== null) {
          changes.groupId = null;
          changedFields.push('groupId');
        }
      } else {
        const group = await db.boardGroups.get(edits.groupId);
        if (!group || group.deletedAt !== null || group.projectId !== effectiveProjectId) {
          throw new Error('INVALID_GROUP');
        }
        if ((current.groupId ?? null) !== edits.groupId) {
          changes.groupId = edits.groupId;
          changedFields.push('groupId');
        }
      }
    } else if (edits.projectId !== undefined && edits.projectId !== current.projectId && current.groupId != null) {
      changes.groupId = null;
      changedFields.push('groupId');
    }

    if (!changedFields.length) return { item: current, changed: false };
    const patch = stampedChanges(current, changes, changedFields, tick);
    await db.items.update(current.id, patch);
    return { item: { ...current, ...patch }, changed: true };
  });
  if (changed) emitLibraryMutated('local');
  return item;
}

export async function trashSavedPages(itemIds: string[]): Promise<number> {
  const ids = [...new Set(itemIds)];
  if (!ids.length) return 0;
  const count = await db.transaction('rw', [db.items, db.localHandles], async () => {
    const rows = (await db.items.bulkGet(ids)).filter((item): item is Item => Boolean(item && item.deletedAt === null));
    if (!rows.length) return 0;
    const tick = await allocateBoardClockInTx();
    await db.items.bulkUpdate(rows.map(item => ({
      key: item.id,
      changes: stampedChanges(item, { deletedAt: tick.timestamp }, ['deletedAt'], tick),
    })));
    return rows.length;
  });
  if (count > 0) emitLibraryMutated('local');
  return count;
}

export const trashSavedPage = async (itemId: string): Promise<boolean> => (await trashSavedPages([itemId])) > 0;

export async function restoreSavedPages(itemIds: string[]): Promise<number> {
  const ids = [...new Set(itemIds)];
  if (!ids.length) return 0;
  const count = await db.transaction('rw', [db.items, db.projects, db.boardGroups, db.localHandles], async () => {
    const rows = (await db.items.bulkGet(ids)).filter((item): item is Item => Boolean(item && item.deletedAt !== null));
    if (!rows.length) return 0;
    const projectIds = [...new Set(rows.flatMap(item => (item.projectId ? [item.projectId] : [])))];
    const groupIds = [...new Set(rows.flatMap(item => (item.groupId ? [item.groupId] : [])))];
    const [projects, groups] = await Promise.all([
      projectIds.length ? db.projects.bulkGet(projectIds) : Promise.resolve([]),
      groupIds.length ? db.boardGroups.bulkGet(groupIds) : Promise.resolve([]),
    ]);
    const activeProjectIds = new Set(
      projects.flatMap(p => (p && p.deletedAt === null && p.archivedAt === null ? [p.id] : [])),
    );
    const activeGroupById = new Map(
      groups.flatMap(g => (g && g.deletedAt === null ? [[g.id, g] as const] : [])),
    );
    const tick = await allocateBoardClockInTx();
    await db.items.bulkUpdate(rows.map(item => {
      const changes: Partial<Item> = { deletedAt: null };
      const fields: string[] = ['deletedAt'];
      let effectiveProjectId = item.projectId;
      if (effectiveProjectId !== null && !activeProjectIds.has(effectiveProjectId)) {
        effectiveProjectId = null;
        changes.projectId = null;
        fields.push('projectId');
      }
      if (item.groupId != null) {
        const group = activeGroupById.get(item.groupId);
        if (!group || effectiveProjectId === null || group.projectId !== effectiveProjectId) {
          changes.groupId = null;
          fields.push('groupId');
        }
      }
      return { key: item.id, changes: stampedChanges(item, changes, fields, tick) };
    }));
    return rows.length;
  });
  if (count > 0) emitLibraryMutated('local');
  return count;
}

export const restoreSavedPage = async (itemId: string): Promise<boolean> => (await restoreSavedPages([itemId])) > 0;

export const restoreTrashedPageToInbox = (itemId: string) =>
  updateItemInTx(itemId, (item, tick) => {
    if (item.deletedAt === null) return undefined;
    const clearGroup = item.groupId != null;
    const clearDashboard = Boolean(item.inDashboard);
    const changes: Partial<Item> = {
      deletedAt: null,
      archivedAt: null,
      projectId: null,
      ...(clearGroup ? { groupId: null } : {}),
      ...(clearDashboard ? { inDashboard: false } : {}),
      titleEdited: false,
      summaryEdited: false,
      coverEdited: false,
      aiSuggestion: null,
      readState: 'unread',
      readAt: null,
      savedAt: tick.timestamp,
      sortOrder: tick.timestamp,
    };
    const fields = [
      'deletedAt',
      ...(item.archivedAt !== null ? ['archivedAt'] : []),
      ...(item.projectId !== null ? ['projectId'] : []),
      ...(clearGroup ? ['groupId'] : []),
      ...(clearDashboard ? ['inDashboard'] : []),
      'aiSuggestion', 'readState', 'readAt', 'sortOrder',
    ];
    return { changes, fields };
  });

export async function purgeTrashedItemsInTx(targets: Item[], purgedAt: number, purgedBy: string): Promise<void> {
  if (!targets.length) return;
  const ids = targets.map(i => i.id);
  const [notes, privateProjectIds] = await Promise.all([
    db.notes.where('itemId').anyOf(ids).toArray(),
    readPrivateProjectIdSetInTx(),
  ]);
  const privateItemIds = new Set(
    targets
      .filter(i => i.projectId !== null && privateProjectIds.has(i.projectId))
      .map(i => i.id),
  );
  const tombstones: PurgeTombstone[] = [
    ...targets.map(i => ({
      entity: 'items' as const,
      id: i.id,
      canonicalKey: i.canonicalKey,
      purgedAt,
      purgedBy,
      ...(privateItemIds.has(i.id) ? { isPrivate: true } : {}),
    })),
    ...notes.map(n => ({
      entity: 'notes' as const,
      id: n.id,
      purgedAt,
      purgedBy,
      ...(privateItemIds.has(n.itemId) ? { isPrivate: true } : {}),
    })),
  ];
  if (notes.length) await db.notes.bulkDelete(notes.map(n => n.id));
  await db.items.bulkDelete(ids);
  await appendPurgeTombstonesInTx(tombstones, purgedAt);
}

export const permanentlyDeleteSavedPage = async (itemId: string) => { await permanentlyDeleteSavedPages([itemId]); };

export async function permanentlyDeleteSavedPages(itemIds: string[]): Promise<number> {
  const ids = [...new Set(itemIds)];
  if (!ids.length) return 0;
  await db.transaction('rw', [db.items, db.notes, db.localHandles], async () => {
    const targets: Item[] = [];
    for (const item of await db.items.bulkGet(ids)) {
      if (!item || item.deletedAt === null) throw new Error('NOT_IN_TRASH');
      targets.push(item);
    }
    const tick = await allocateBoardClockInTx();
    await purgeTrashedItemsInTx(targets, tick.timestamp, tick.deviceId);
  });
  await deleteReadingPositions(ids);
  emitLibraryMutated('local');
  return ids.length;
}

export const findSavedPage = (url: string) => {
  const key = canonicalKey(url);
  return key ? db.items.where('canonicalKey').equals(key).first() : Promise.resolve(undefined);
};

export async function fillMissingCover(pageUrl: string, candidate: string) {
  const key = canonicalKey(pageUrl);
  const coverUrl = webUrl(candidate)?.href;
  if (!key || !coverUrl) return;
  const changed = await db.transaction('rw', [db.items, db.localHandles], async () => {
    const item = await db.items.where('canonicalKey').equals(key).first();
    if (item?.deletedAt !== null || item.archivedAt !== null || item.coverUrl || item.coverEdited) return false;
    const tick = await allocateBoardClockInTx();
    await db.items.update(item.id, stampedChanges(item, { coverUrl }, ['coverUrl'], tick));
    return true;
  });
  if (changed) emitLibraryMutated('local');
}

export const recentPages = (limit = 50) =>
  db.items.orderBy('savedAt').reverse().filter(i => i.deletedAt === null && i.archivedAt === null).limit(limit).toArray();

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

export const markReading = (itemId: string): Promise<boolean> =>
  updateItemInTx(itemId, item =>
    item.deletedAt !== null || item.readState !== 'unread' ? undefined : { changes: { readState: 'reading' }, fields: ['readState'] });

function normalizeAiSuggestion(suggestion: Item['aiSuggestion']): Item['aiSuggestion'] {
  if (!suggestion) return null;
  const next: NonNullable<Item['aiSuggestion']> = {};
  if (typeof suggestion.projectId === 'string' && suggestion.projectId.trim()) next.projectId = suggestion.projectId.trim();
  if (typeof suggestion.summary === 'string' && suggestion.summary.trim()) next.summary = suggestion.summary.trim().slice(0, 1000);
  return Object.keys(next).length ? next : null;
}

export async function setSavedPageAiSuggestion(itemId: string, suggestion: Item['aiSuggestion']): Promise<Item | undefined> {
  const normalized = normalizeAiSuggestion(suggestion);
  const updated = await db.transaction('rw', [db.items, db.localHandles], async () => {
    const item = await db.items.get(itemId);
    if (!item || item.deletedAt !== null) return undefined;
    const tick = await allocateBoardClockInTx();
    const patch = stampedChanges(item, { aiSuggestion: normalized }, ['aiSuggestion'], tick);
    await db.items.update(item.id, patch);
    return { ...item, ...patch };
  });
  if (updated) emitLibraryMutated('local');
  return updated;
}

export async function applyAiSummary(itemId: string, rawSummary: string): Promise<Item | undefined> {
  const summary = rawSummary.trim().slice(0, 1000);
  if (!summary) return undefined;
  const updated = await db.transaction('rw', [db.items, db.localHandles], async () => {
    const item = await db.items.get(itemId);
    if (!item || item.deletedAt !== null) return undefined;
    const tick = await allocateBoardClockInTx();
    const aiSuggestion: NonNullable<Item['aiSuggestion']> = { ...(item.aiSuggestion ?? {}), summary };
    const changes: Partial<Item> = { aiSuggestion };
    const fields = ['aiSuggestion'];
    if (!item.summaryEdited) {
      changes.summary = summary;
      fields.push('summary');
    }
    const patch = stampedChanges(item, changes, fields, tick);
    await db.items.update(item.id, patch);
    return { ...item, ...patch };
  });
  if (updated) emitLibraryMutated('local');
  return updated;
}
