import { stampFieldClock } from '../sync/board-merge';
import { allocateBoardClockInTx, emitLibraryMutated, uuidV7 } from './clock';
import { db } from './database';
import { touchProject } from './projects';
import type { BoardGroup } from './types';

export const ALL_BOARD_GROUP_CLOCK_FIELDS = ['projectId', 'name', 'sortOrder', 'collapsed', 'deletedAt'] as const;

export const activeBoardGroup = (group: BoardGroup) => group.deletedAt === null;

export const compareBoardGroupOrder = (first: BoardGroup, second: BoardGroup) =>
  first.sortOrder - second.sortOrder || first.name.localeCompare(second.name) || first.id.localeCompare(second.id);

export const truncateGroupName = (name: string): string => Array.from(name.trim()).slice(0, 28).join('').trim();

function validateGroupName(name: string): string {
  const normalized = name.trim();
  if (!normalized || Array.from(normalized).length > 28) throw new Error('INVALID_GROUP_NAME');
  return normalized;
}

const findGroupByName = (projectId: string, name: string, except?: string) => {
  const key = name.toLocaleLowerCase();
  return db.boardGroups
    .where('projectId').equals(projectId)
    .filter(g => g.id !== except && activeBoardGroup(g) && g.name.toLocaleLowerCase() === key)
    .first();
};

export async function listBoardGroups(projectId?: string): Promise<BoardGroup[]> {
  const rows = projectId === undefined
    ? await db.boardGroups.filter(activeBoardGroup).toArray()
    : await db.boardGroups.where('projectId').equals(projectId).filter(activeBoardGroup).toArray();
  return rows.sort(compareBoardGroupOrder);
}

export async function createBoardGroup(projectId: string, name: string): Promise<BoardGroup> {
  const group = await db.transaction('rw', [db.projects, db.boardGroups, db.localHandles], async () => {
    const normalized = validateGroupName(name);
    const tick = await allocateBoardClockInTx();
    await touchProject(projectId, tick.timestamp);
    if (await findGroupByName(projectId, normalized)) throw new Error('GROUP_NAME_TAKEN');
    const existing = await listBoardGroups(projectId);
    const maxOrder = existing.reduce((max, row) => (Number.isFinite(row.sortOrder) && row.sortOrder > max ? row.sortOrder : max), -Infinity);
    const at = tick.timestamp;
    const created: BoardGroup = {
      id: uuidV7(at),
      projectId,
      name: normalized,
      sortOrder: Number.isFinite(maxOrder) ? maxOrder + 1 : at,
      collapsed: false,
      createdAt: at,
      updatedAt: at,
      deletedAt: null,
      fieldClock: stampFieldClock(undefined, ALL_BOARD_GROUP_CLOCK_FIELDS, tick.clock),
    };
    await db.boardGroups.add(created);
    return created;
  });
  emitLibraryMutated('local');
  return group;
}

export async function renameBoardGroup(id: string, name: string): Promise<void> {
  const changed = await db.transaction('rw', [db.boardGroups, db.localHandles], async () => {
    const normalized = validateGroupName(name);
    const group = await db.boardGroups.get(id);
    if (!group || !activeBoardGroup(group)) throw new Error('NO_GROUP');
    if (group.name === normalized) return false;
    if (await findGroupByName(group.projectId, normalized, id)) throw new Error('GROUP_NAME_TAKEN');
    const tick = await allocateBoardClockInTx();
    await db.boardGroups.update(id, {
      name: normalized,
      updatedAt: tick.timestamp,
      fieldClock: stampFieldClock(group.fieldClock, ['name'], tick.clock),
    });
    return true;
  });
  if (changed) emitLibraryMutated('local');
}

export async function setBoardGroupCollapsed(id: string, collapsed: boolean): Promise<void> {
  const changed = await db.transaction('rw', [db.boardGroups, db.localHandles], async () => {
    const group = await db.boardGroups.get(id);
    if (!group || !activeBoardGroup(group) || group.collapsed === collapsed) return false;
    const tick = await allocateBoardClockInTx();
    await db.boardGroups.update(id, {
      collapsed,
      updatedAt: tick.timestamp,
      fieldClock: stampFieldClock(group.fieldClock, ['collapsed'], tick.clock),
    });
    return true;
  });
  if (changed) emitLibraryMutated('local');
}

async function reorderGroupInTx(
  groups: BoardGroup[], groupId: string, targetId: string, direction: 'before' | 'after',
  tick: { timestamp: number; clock: string },
): Promise<boolean> {
  const source = groups.findIndex(g => g.id === groupId);
  if (source < 0) return false;
  const [group] = groups.splice(source, 1);
  const target = groups.findIndex(row => row.id === targetId);
  if (target < 0) return false;
  const destination = target + Number(direction === 'after');
  if (destination === source) return false;

  const lower = groups[destination - 1]?.sortOrder;
  const higher = groups[destination]?.sortOrder;
  const rank = lower === undefined ? (higher ?? tick.timestamp) - 1
    : higher === undefined ? lower + 1 : lower / 2 + higher / 2;
  const update = (row: BoardGroup, sortOrder: number) => ({
    key: row.id,
    changes: { sortOrder, updatedAt: tick.timestamp, fieldClock: stampFieldClock(row.fieldClock, ['sortOrder'], tick.clock) },
  });
  if (Number.isFinite(rank) && (lower === undefined || rank > lower) && (higher === undefined || rank < higher)) {
    await db.boardGroups.bulkUpdate([update(group!, rank)]);
  } else {
    groups.splice(destination, 0, group!);
    await db.boardGroups.bulkUpdate(groups.map((row, index) => update(row, tick.timestamp - groups.length + index)));
  }
  return true;
}

export async function moveBoardGroupOrder(groupId: string, targetId: string, direction: 'before' | 'after'): Promise<void> {
  if (groupId === targetId) return;
  const changed = await db.transaction('rw', [db.boardGroups, db.localHandles], async () => {
    const group = await db.boardGroups.get(groupId);
    if (!group || !activeBoardGroup(group)) return false;
    const groups = await listBoardGroups(group.projectId);
    const tick = await allocateBoardClockInTx();
    return reorderGroupInTx(groups, groupId, targetId, direction, tick);
  });
  if (changed) emitLibraryMutated('local');
}

export async function shiftBoardGroupOrder(groupId: string, direction: 'up' | 'down'): Promise<void> {
  const changed = await db.transaction('rw', [db.boardGroups, db.localHandles], async () => {
    const group = await db.boardGroups.get(groupId);
    if (!group || !activeBoardGroup(group)) return false;
    const groups = await listBoardGroups(group.projectId);
    const index = groups.findIndex(g => g.id === groupId);
    const neighbor = direction === 'up' ? groups[index - 1] : groups[index + 1];
    if (!neighbor) return false;
    const tick = await allocateBoardClockInTx();
    return reorderGroupInTx(groups, groupId, neighbor.id, direction === 'up' ? 'before' : 'after', tick);
  });
  if (changed) emitLibraryMutated('local');
}

export async function trashBoardGroup(id: string): Promise<void> {
  const removed = await db.transaction('rw', [db.boardGroups, db.items, db.localHandles], async () => {
    const group = await db.boardGroups.get(id);
    if (!group || !activeBoardGroup(group)) return false;
    const tick = await allocateBoardClockInTx();
    const at = tick.timestamp;
    // Never delete items when removing a group; release all cards back to the project's ungrouped area.
    const affectedItems = await db.items.where('groupId').equals(id).toArray();
    if (affectedItems.length) {
      await db.items.bulkUpdate(affectedItems.map(item => ({
        key: item.id,
        changes: { groupId: null, updatedAt: at, fieldClock: stampFieldClock(item.fieldClock, ['groupId'], tick.clock) },
      })));
    }
    await db.boardGroups.update(id, {
      deletedAt: at,
      updatedAt: at,
      fieldClock: stampFieldClock(group.fieldClock, ['deletedAt'], tick.clock),
    });
    return true;
  });
  if (removed) emitLibraryMutated('local');
}
