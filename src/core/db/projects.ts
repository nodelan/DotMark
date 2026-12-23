import { stampFieldClock } from '../sync/board-merge';
import { allocateBoardClockInTx, emitLibraryMutated, uuidV7 } from './clock';
import { db } from './database';
import type { Project } from './types';

export const ALL_PROJECT_CLOCK_FIELDS = [
  'name', 'description', 'icon', 'pinned', 'sortOrder', 'coverItemIds', 'archivedAt', 'deletedAt', 'visibility',
] as const;

const activeProject = (project: Project) => project.deletedAt === null && project.archivedAt === null;

export async function touchProject(projectId: string, at: number) {
  const project = await db.projects.get(projectId);
  if (!project || !activeProject(project)) throw new Error('NO_PROJECT');
  if (project.updatedAt < at) await db.projects.update(projectId, { updatedAt: at });
}

export const compareProjectOrder = (first: Project, second: Project) =>
  first.sortOrder - second.sortOrder || Number(second.pinned) - Number(first.pinned)
  || first.name.localeCompare(second.name) || first.id.localeCompare(second.id);

export const listProjects = async () => (await db.projects.filter(activeProject).toArray()).sort(compareProjectOrder);

export async function moveProjectOrder(projectId: string, targetId: string, direction: 'before' | 'after') {
  if (projectId === targetId) return;
  const changed = await db.transaction('rw', [db.projects, db.localHandles], async () => {
    const projects = await listProjects();
    const source = projects.findIndex(p => p.id === projectId);
    if (source < 0) return false;
    const [project] = projects.splice(source, 1);
    const target = projects.findIndex(row => row.id === targetId);
    if (target < 0) return false;
    const destination = target + Number(direction === 'after');
    if (destination === source) return false;

    const tick = await allocateBoardClockInTx();
    const lower = projects[destination - 1]?.sortOrder;
    const higher = projects[destination]?.sortOrder;
    const rank = lower === undefined ? (higher ?? tick.timestamp) - 1
      : higher === undefined ? lower + 1 : lower / 2 + higher / 2;
    const update = (row: Project, sortOrder: number) => ({
      key: row.id,
      changes: { sortOrder, updatedAt: tick.timestamp, fieldClock: stampFieldClock(row.fieldClock, ['sortOrder'], tick.clock) },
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

export const truncateProjectName = (name: string): string => Array.from(name.trim()).slice(0, 28).join('').trim();

const findProjectByName = (name: string, except?: string) => {
  const key = name.toLocaleLowerCase();
  return db.projects.filter(p => p.id !== except && activeProject(p) && p.name.toLocaleLowerCase() === key).first();
};

export async function createProject(name: string, description = '') {
  const { project, created } = await db.transaction('rw', [db.projects, db.localHandles], async () => {
    const normalized = projectName(name);
    const existing = await findProjectByName(normalized);
    if (existing) return { project: existing, created: false };
    const tick = await allocateBoardClockInTx();
    const at = tick.timestamp;
    const createdProject: Project = {
      id: uuidV7(at), name: normalized, description: description.trim().slice(0, 280), icon: 'folder', pinned: false,
      sortOrder: at, coverItemIds: [], archivedAt: null, visibility: 'private', createdAt: at, updatedAt: at, deletedAt: null,
      fieldClock: stampFieldClock(undefined, ALL_PROJECT_CLOCK_FIELDS, tick.clock),
    };
    await db.projects.add(createdProject);
    return { project: createdProject, created: true };
  });
  if (created) emitLibraryMutated('local');
  return project;
}

export async function renameProject(id: string, name: string) {
  const changed = await db.transaction('rw', [db.projects, db.localHandles], async () => {
    const normalized = projectName(name);
    const project = await db.projects.get(id);
    if (!project || !activeProject(project)) throw new Error('NO_PROJECT');
    if (project.name === normalized) return false;
    if (await findProjectByName(normalized, id)) throw new Error('PROJECT_NAME_TAKEN');
    const tick = await allocateBoardClockInTx();
    await db.projects.update(id, { name: normalized, updatedAt: tick.timestamp, fieldClock: stampFieldClock(project.fieldClock, ['name'], tick.clock) });
    return true;
  });
  if (changed) emitLibraryMutated('local');
}

export async function trashProject(id: string) {
  const removed = await db.transaction('rw', [db.projects, db.boardGroups, db.items, db.localHandles], async () => {
    const project = await db.projects.get(id);
    if (!project || !activeProject(project)) return false;
    const tick = await allocateBoardClockInTx();
    const at = tick.timestamp;
    // Archived and trashed pages need a valid destination when restored too.
    const affectedItems = await db.items.where('projectId').equals(id).toArray();
    if (affectedItems.length) {
      await db.items.bulkUpdate(affectedItems.map(item => {
        const hasGroup = item.groupId != null;
        return {
          key: item.id,
          changes: {
            projectId: null,
            ...(hasGroup ? { groupId: null } : {}),
            updatedAt: at,
            fieldClock: stampFieldClock(item.fieldClock, hasGroup ? ['projectId', 'groupId'] : ['projectId'], tick.clock),
          },
        };
      }));
    }
    const affectedGroups = await db.boardGroups.where('projectId').equals(id).filter(g => g.deletedAt === null).toArray();
    if (affectedGroups.length) {
      await db.boardGroups.bulkUpdate(affectedGroups.map(group => ({
        key: group.id,
        changes: { deletedAt: at, updatedAt: at, fieldClock: stampFieldClock(group.fieldClock, ['deletedAt'], tick.clock) },
      })));
    }
    await db.projects.update(id, { deletedAt: at, updatedAt: at, fieldClock: stampFieldClock(project.fieldClock, ['deletedAt'], tick.clock) });
    return true;
  });
  if (removed) emitLibraryMutated('local');
}
