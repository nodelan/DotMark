import { canonicalKey } from '../lateron/url';
import { clearReadingPositions, remapReadingPositions } from '../reading-positions';
import {
  appendConflictCopy, maxSnapshotTimestamp, observeRemoteHlc, stampFieldClock, stripLocalOnlyItemFields,
} from '../sync/board-merge';
import { asNumber, finiteTime, sanitizeNoteAnchors } from '../sync/shared';
import type {
  BoardSyncSnapshot, MutationOrigin, PurgeTombstone, SyncedBoardGroup, SyncedItem, SyncedNote, SyncedProject,
} from '../sync/types';
import {
  advanceBoardHlcFloorInTx, allocateBoardClockInTx, BOARD_PURGED_TOMBSTONES_HANDLE_ID,
  emitLibraryMutated, isCloudOutboxEnabled, listPurgeTombstones, normalizePurgeTombstones,
  readJsonLocalHandle, readPrivateProjectIdSetInTx, uuidV7, webUrl, writeJsonLocalHandle,
} from './clock';
import { db } from './database';
import { ALL_BOARD_GROUP_CLOCK_FIELDS, compareBoardGroupOrder, truncateGroupName } from './groups';
import { AI_BOARD_LENS_CACHE_HANDLE_ID } from './handle-ids';
import {
  ALL_ITEM_CLOCK_FIELDS, captureFields, DEFAULT_ITEM_CLOCK_FIELDS, missingCaptureFields, sortSavedPages,
} from './items';
import { ALL_NOTE_CLOCK_FIELDS, mergeNoteAnchors } from './notes';
import { ALL_PROJECT_CLOCK_FIELDS, compareProjectOrder, truncateProjectName } from './projects';
import { getSettings } from './settings-cleanup';
import {
  SUPPORTED_LANGUAGES,
  type BoardGroup, type Item, type Language, type Note, type NoteAnchor, type OutboxRecord, type Project, type ReadState, type Settings, type Sort, type Theme,
} from './types';

export type ExportedProject = Omit<Project, 'coverItemIds' | 'visibility' | 'deletedAt' | 'fieldClock'>;
export type ExportedBoardGroup = Omit<BoardGroup, 'deletedAt' | 'fieldClock'>;
export type ExportedItem = Omit<Item, 'entryType' | 'scrollY' | 'deletedAt' | 'aiSuggestion' | 'fieldClock'> & { entryType: 'webpage' };
export type ExportedNote = Omit<Note, 'baseVersion' | 'conflictCopyMd' | 'deletedAt' | 'fieldClock'>;
export type ExportedPreferences = Pick<Settings, 'language' | 'theme' | 'defaultSort'>;
export interface ExportedLibraryData {
  projects: ExportedProject[]; boardGroups?: ExportedBoardGroup[]; items: ExportedItem[]; notes: ExportedNote[]; settings?: ExportedPreferences;
}
export type ImportNoteInput = Partial<ExportedNote>;
export type ImportProjectInput = Partial<ExportedProject> & { name: string };
export type ImportBoardGroupInput = Partial<ExportedBoardGroup> & { projectId: string; name: string };
export type ImportItemInput = Partial<Omit<ExportedItem, 'entryType' | 'canonicalKey'>> & { url: string };
export interface LibraryImportInput {
  projects: ImportProjectInput[]; boardGroups?: ImportBoardGroupInput[]; items: ImportItemInput[]; notes?: ImportNoteInput[]; settings?: Partial<ExportedPreferences>;
}
export interface LibraryImportResult {
  projectsAdded: number; projectsMatched: number; groupsAdded?: number; groupsMatched?: number;
  itemsAdded: number; itemsUpdated: number; itemsSkipped: number;
  notesAdded: number; notesUpdated: number; notesSkipped: number; preferencesApplied: boolean;
}
export interface LibraryReplaceResult {
  projectsRestored: number; groupsRestored?: number; itemsRestored: number; itemsSkipped: number;
  notesRestored: number; notesSkipped: number;
  clearedProjects: number; clearedGroups?: number; clearedItems: number; clearedNotes: number; preferencesApplied: boolean;
}
export interface RemoteBoardMergeApplyResult {
  changed: boolean; projectsWritten: number; projectsDeleted: number;
  itemsWritten: number; itemsDeleted: number; notesWritten: number; notesDeleted: number;
}

type Tick = { timestamp: number; clock: string };
const validReadState = (v: unknown): ReadState => (v === 'reading' || v === 'read' ? v : 'unread');
const validDisplayMode = (v: unknown): 'text' | 'rich' => (v === 'rich' ? 'rich' : 'text');
const isOneOf = <T extends string>(v: unknown, list: readonly T[]): v is T =>
  typeof v === 'string' && (list as readonly string[]).includes(v);

export async function listActiveLibrarySnapshot(): Promise<{
  projects: Project[]; deletedProjects: Project[]; items: Item[]; notes: Note[];
}> {
  const [allProjects, items, notes] = await db.transaction('r', [db.projects, db.items, db.notes], () => Promise.all([
    db.projects.toArray(),
    // Include active and archived webpages for Obsidian sync; exclude recently deleted items.
    db.items.filter(item => item.entryType === 'webpage' && item.deletedAt === null).toArray(),
    db.notes.filter(note => note.deletedAt === null).toArray(),
  ]));
  const projects: Project[] = [];
  const deletedProjects: Project[] = [];
  for (const project of allProjects) {
    if (project.deletedAt === null && project.archivedAt === null) projects.push(project);
    else deletedProjects.push(project);
  }
  projects.sort(compareProjectOrder);
  const includedItemIds = new Set(items.map(i => i.id));
  return {
    projects,
    deletedProjects,
    items: sortSavedPages(items, 'custom'),
    notes: notes.filter(n => includedItemIds.has(n.itemId)),
  };
}

export function projectExportedLibraryData(
  projects: readonly SyncedProject[], items: readonly (Item | SyncedItem)[], notes: readonly (Note | SyncedNote)[], settings?: Settings,
  boardGroups: readonly SyncedBoardGroup[] = [],
): ExportedLibraryData {
  const exportedProjects = projects.filter(p => p.deletedAt === null);
  const exportedProjectIds = new Set(exportedProjects.map(p => p.id));
  const exportedGroups = boardGroups.filter(g => g.deletedAt === null && exportedProjectIds.has(g.projectId));
  const exportedGroupIds = new Set(exportedGroups.map(g => g.id));
  const activeItems = items.filter(i => i.entryType === 'webpage' && i.deletedAt === null);
  const exportedItemIds = new Set(activeItems.map(i => i.id));
  return {
    projects: exportedProjects.map(({
      id, name, description, icon, pinned, sortOrder, archivedAt, createdAt, updatedAt,
    }) => ({ id, name, description, icon, pinned, sortOrder, archivedAt, createdAt, updatedAt })),
    boardGroups: exportedGroups.map(({
      id, projectId, name, sortOrder, collapsed, createdAt, updatedAt,
    }) => ({ id, projectId, name, sortOrder, collapsed, createdAt, updatedAt })),
    items: activeItems.map(({
      id, url, canonicalKey: key, title, summary, siteName, coverUrl, faviconUrl, titleEdited, summaryEdited,
      coverEdited, projectId, groupId, inDashboard, readState, readAt, sortOrder, savedAt, archivedAt, createdAt, updatedAt,
    }) => ({
      id, entryType: 'webpage', url, canonicalKey: key, title, summary, siteName,
      coverUrl: webUrl(coverUrl)?.href ?? '', faviconUrl: webUrl(faviconUrl)?.href ?? '',
      titleEdited, summaryEdited, ...(coverEdited ? { coverEdited: true } : {}),
      projectId, ...(groupId && exportedGroupIds.has(groupId) ? { groupId } : {}),
      ...(inDashboard !== undefined ? { inDashboard } : {}),
      readState, readAt, sortOrder, savedAt, archivedAt, createdAt, updatedAt,
    })),
    notes: notes.filter(n => n.deletedAt === null && exportedItemIds.has(n.itemId)).map(({
      id, itemId, sourceUrl, handwrittenMd, aiSummaryMd, displayMode, anchors, createdAt, updatedAt,
    }) => ({
      id, itemId, sourceUrl, handwrittenMd, aiSummaryMd,
      displayMode: validDisplayMode(displayMode), anchors: sanitizeNoteAnchors(anchors), createdAt, updatedAt,
    })),
    ...(settings ? { settings: { language: settings.language, theme: settings.theme, defaultSort: settings.defaultSort } } : {}),
  };
}

// Reading position (scrollY), local secrets, local handles, bookmark maps and diagnostics stay strictly on this device.
export async function exportLibraryData(options: { includePreferences?: boolean; includeNotes?: boolean } = {}): Promise<ExportedLibraryData> {
  const [projects, boardGroups, items, notes, settings] = await db.transaction(
    'r',
    [db.projects, db.boardGroups, db.items, db.notes, db.settings],
    () => Promise.all([
      db.projects.filter(p => p.deletedAt === null).toArray(),
      db.boardGroups.filter(g => g.deletedAt === null).toArray(),
      db.items.filter(i => i.entryType === 'webpage' && i.deletedAt === null).toArray(),
      (options.includeNotes ?? true) ? db.notes.filter(n => n.deletedAt === null).toArray() : Promise.resolve([]),
      options.includePreferences ? getSettings() : Promise.resolve(undefined),
    ]),
  );
  return projectExportedLibraryData(
    [...projects].sort(compareProjectOrder),
    sortSavedPages(items, 'custom'),
    [...notes].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id)),
    settings,
    [...boardGroups].sort(compareBoardGroupOrder),
  );
}

function buildImportedProject(
  incoming: ImportProjectInput, name: string, index: number, usedIds: { has(id: string): boolean }, tick: Tick,
): Project {
  const at = tick.timestamp;
  const createdAt = finiteTime(incoming.createdAt, at);
  return {
    id: incoming.id && !usedIds.has(incoming.id) ? incoming.id : uuidV7(at), name,
    description: (incoming.description ?? '').trim().slice(0, 280),
    icon: (incoming.icon ?? 'folder').trim().slice(0, 40) || 'folder',
    pinned: Boolean(incoming.pinned), sortOrder: asNumber(incoming.sortOrder) ?? at + index,
    coverItemIds: [], archivedAt: asNumber(incoming.archivedAt) ?? null, visibility: 'private',
    createdAt, updatedAt: Math.max(at, finiteTime(incoming.updatedAt, createdAt)), deletedAt: null,
    fieldClock: stampFieldClock(undefined, ALL_PROJECT_CLOCK_FIELDS, tick.clock),
  };
}

function buildImportedBoardGroup(
  incoming: ImportBoardGroupInput, projectId: string, name: string, index: number, usedIds: { has(id: string): boolean }, tick: Tick,
): BoardGroup {
  const at = tick.timestamp;
  const createdAt = finiteTime(incoming.createdAt, at);
  return {
    id: incoming.id && !usedIds.has(incoming.id) ? incoming.id : uuidV7(at),
    projectId, name, sortOrder: asNumber(incoming.sortOrder) ?? at + index, collapsed: Boolean(incoming.collapsed),
    createdAt, updatedAt: Math.max(at, finiteTime(incoming.updatedAt, createdAt)), deletedAt: null,
    fieldClock: stampFieldClock(undefined, ALL_BOARD_GROUP_CLOCK_FIELDS, tick.clock),
  };
}

function parseImportItem(
  incoming: ImportItemInput, projectIdMap: Map<string, string>, groupIdMap: Map<string, string>, groupsById: Map<string, BoardGroup>,
) {
  const url = webUrl(incoming.url);
  const key = url && canonicalKey(url.href);
  if (!url || !key) return undefined;
  const mappedProjectId = incoming.projectId ? projectIdMap.get(incoming.projectId) ?? null : null;
  const candidateGroupId = incoming.groupId ? groupIdMap.get(incoming.groupId) : undefined;
  const candidateGroup = candidateGroupId ? groupsById.get(candidateGroupId) : undefined;
  const mappedGroupId = mappedProjectId && candidateGroup && candidateGroup.deletedAt === null && candidateGroup.projectId === mappedProjectId
    ? candidateGroup.id : (incoming.groupId === null ? null : undefined);
  return {
    url, key,
    next: captureFields({
      url: url.href, title: incoming.title ?? '', summary: incoming.summary ?? '',
      siteName: incoming.siteName ?? '', coverUrl: incoming.coverUrl ?? '', faviconUrl: incoming.faviconUrl ?? '',
    }),
    mappedProjectId,
    mappedGroupId,
  };
}

function buildImportedItem(
  incoming: ImportItemInput, parsed: NonNullable<ReturnType<typeof parseImportItem>>,
  index: number, usedIds: { has(id: string): boolean }, tick: Tick,
): Item {
  const at = tick.timestamp;
  const savedAt = finiteTime(incoming.savedAt, at);
  const createdAt = finiteTime(incoming.createdAt, savedAt);
  const readState = validReadState(incoming.readState);
  const clockFields: string[] = [...DEFAULT_ITEM_CLOCK_FIELDS];
  if (typeof incoming.inDashboard === 'boolean') clockFields.push('inDashboard');
  if (parsed.mappedGroupId !== undefined) clockFields.push('groupId');
  return {
    ...parsed.next,
    title: parsed.next.title || parsed.url.href, siteName: parsed.next.siteName || parsed.url.hostname,
    id: incoming.id && !usedIds.has(incoming.id) ? incoming.id : uuidV7(at),
    url: parsed.url.href, canonicalKey: parsed.key, entryType: 'webpage',
    titleEdited: Boolean(incoming.titleEdited), summaryEdited: Boolean(incoming.summaryEdited),
    ...(incoming.coverEdited ? { coverEdited: true } : {}), projectId: parsed.mappedProjectId,
    ...(parsed.mappedGroupId !== undefined ? { groupId: parsed.mappedGroupId } : {}),
    ...(typeof incoming.inDashboard === 'boolean' ? { inDashboard: incoming.inDashboard } : {}),
    readState, readAt: readState === 'read' ? finiteTime(incoming.readAt, savedAt) : null,
    scrollY: 0, sortOrder: asNumber(incoming.sortOrder) ?? at - index, savedAt, createdAt,
    updatedAt: Math.max(at, finiteTime(incoming.updatedAt, createdAt)), archivedAt: asNumber(incoming.archivedAt) ?? null,
    deletedAt: null, aiSuggestion: null,
    fieldClock: stampFieldClock(undefined, clockFields.length === ALL_ITEM_CLOCK_FIELDS.length ? ALL_ITEM_CLOCK_FIELDS : clockFields, tick.clock),
  };
}

function resolveImportedNoteTarget(
  incoming: ImportNoteInput, itemIdMap: Map<string, string>, itemsById: Map<string, Item>, itemsByKey: Map<string, Item>,
): Item | undefined {
  const mappedId = incoming.itemId ? (itemIdMap.get(incoming.itemId) ?? incoming.itemId) : undefined;
  if (mappedId && itemsById.has(mappedId)) return itemsById.get(mappedId);
  const sourceUrl = webUrl(incoming.sourceUrl);
  const key = sourceUrl ? canonicalKey(sourceUrl.href) : '';
  return key ? itemsByKey.get(key) : undefined;
}

function normalizeIncomingNote(incoming: ImportNoteInput) {
  const handwrittenMd = typeof incoming.handwrittenMd === 'string' ? incoming.handwrittenMd : '';
  const aiSummaryMd = typeof incoming.aiSummaryMd === 'string' ? incoming.aiSummaryMd : '';
  const anchors = sanitizeNoteAnchors(incoming.anchors);
  return {
    handwrittenMd, aiSummaryMd, anchors, displayMode: validDisplayMode(incoming.displayMode),
    hasContent: Boolean(handwrittenMd.trim() || aiSummaryMd.trim() || anchors.length > 0),
  };
}

function mergeImportedExistingNote(
  existing: Note, incoming: ImportNoteInput, norm: ReturnType<typeof normalizeIncomingNote>, targetItem: Item, tick: Tick,
): Note | undefined {
  const incomingUpdatedAt = finiteTime(incoming.updatedAt, 0);
  const active = existing.deletedAt === null ? existing : undefined;
  const existingBody = active?.handwrittenMd ?? '';
  let nextHandwritten = existingBody;
  let nextConflictCopy: string | null = active?.conflictCopyMd ?? null;
  let incomingWon = false;

  if (!existingBody.trim() && norm.handwrittenMd.trim()) {
    nextHandwritten = norm.handwrittenMd;
    incomingWon = true;
  } else if (existingBody.trim() && norm.handwrittenMd.trim() && norm.handwrittenMd !== existingBody) {
    // Non-destructive note merge: keep newer version as primary and preserve the other in conflictCopyMd.
    if (incomingUpdatedAt >= existing.updatedAt) {
      nextHandwritten = norm.handwrittenMd;
      nextConflictCopy = appendConflictCopy(nextConflictCopy, existingBody);
      incomingWon = true;
    } else {
      nextConflictCopy = appendConflictCopy(nextConflictCopy, norm.handwrittenMd);
    }
  }

  const existingAi = active?.aiSummaryMd ?? '';
  const nextAiSummary = !existingAi.trim() ? norm.aiSummaryMd
    : (norm.aiSummaryMd.trim() && incomingUpdatedAt >= existing.updatedAt ? norm.aiSummaryMd : existingAi);
  const nextAnchors = mergeNoteAnchors(active?.anchors ?? [], norm.anchors);
  const nextDisplayMode = incomingWon || (!existingBody.trim() && Boolean(norm.aiSummaryMd.trim()))
    ? norm.displayMode : (active?.displayMode ?? 'text');

  if (existing.deletedAt === null && nextHandwritten === existing.handwrittenMd
    && nextConflictCopy === (existing.conflictCopyMd ?? null) && nextAiSummary === existing.aiSummaryMd
    && nextDisplayMode === existing.displayMode && JSON.stringify(nextAnchors) === JSON.stringify(existing.anchors)) {
    return undefined;
  }
  return {
    ...existing, sourceUrl: targetItem.url, handwrittenMd: nextHandwritten, conflictCopyMd: nextConflictCopy,
    aiSummaryMd: nextAiSummary, displayMode: nextDisplayMode, anchors: nextAnchors,
    updatedAt: Math.max(tick.timestamp, existing.updatedAt, incomingUpdatedAt), deletedAt: null,
    fieldClock: stampFieldClock(existing.fieldClock, [...ALL_NOTE_CLOCK_FIELDS, 'conflictCopyMd'], tick.clock),
  };
}

async function applyImportedPreferences(settings: Partial<ExportedPreferences> | undefined, tick: Tick): Promise<boolean> {
  if (!settings) return false;
  const patch: Partial<ExportedPreferences> = {};
  if (isOneOf<Language>(settings.language, SUPPORTED_LANGUAGES)) patch.language = settings.language;
  if (isOneOf<Theme>(settings.theme, ['light', 'dark', 'system'])) patch.theme = settings.theme;
  if (isOneOf<Sort>(settings.defaultSort, ['custom', 'time', 'name', 'domain'])) patch.defaultSort = settings.defaultSort;
  const fields = Object.keys(patch);
  if (!fields.length) return false;
  const current = await getSettings();
  await db.settings.put({
    ...current,
    ...patch,
    ...(patch.language !== undefined ? { languageSource: 'manual' as const } : {}),
    updatedAt: tick.timestamp,
    fieldClock: stampFieldClock(current.fieldClock, fields, tick.clock),
  });
  return true;
}

async function ingestLibraryInTx(
  input: LibraryImportInput, seed: { projects: Project[]; boardGroups: BoardGroup[]; items: Item[]; notes: Note[] }, mode: 'merge' | 'replace', tick: Tick,
) {
  const projectsById = new Map(seed.projects.map(p => [p.id, p]));
  const activeByName = new Map(seed.projects.filter(p => p.deletedAt === null).map(p => [p.name.toLocaleLowerCase(), p]));
  const projectIdMap = new Map<string, string>();
  const projectsToAdd: Project[] = [];
  let projectsAdded = 0;
  let projectsMatched = 0;

  for (const [index, incoming] of input.projects.entries()) {
    const normalized = truncateProjectName(incoming.name);
    if (!normalized) continue;
    const normalizedKey = normalized.toLocaleLowerCase();
    if (mode === 'merge') {
      const byId = incoming.id ? projectsById.get(incoming.id) : undefined;
      const existing = (byId?.deletedAt === null ? byId : undefined) ?? activeByName.get(normalizedKey);
      if (existing) { if (incoming.id) projectIdMap.set(incoming.id, existing.id); projectsMatched++; continue; }
    } else if (activeByName.has(normalizedKey)) {
      if (incoming.id) projectIdMap.set(incoming.id, activeByName.get(normalizedKey)!.id);
      projectsMatched++;
      continue;
    }
    const project = buildImportedProject(incoming, normalized, index, projectsById, tick);
    projectsToAdd.push(project);
    projectsById.set(project.id, project);
    activeByName.set(normalizedKey, project);
    if (incoming.id) projectIdMap.set(incoming.id, project.id);
    projectsAdded++;
  }
  if (projectsToAdd.length) await db.projects.bulkAdd(projectsToAdd);

  const groupsById = new Map(seed.boardGroups.map(g => [g.id, g]));
  const activeGroupByKey = new Map(seed.boardGroups.filter(g => g.deletedAt === null).map(g => [`${g.projectId}\0${g.name.toLocaleLowerCase()}`, g]));
  const groupIdMap = new Map<string, string>();
  const groupsToAdd: BoardGroup[] = [];
  let groupsAdded = 0;
  let groupsMatched = 0;

  for (const [index, incoming] of (input.boardGroups ?? []).entries()) {
    const mappedProjectId = projectIdMap.get(incoming.projectId);
    const targetProject = mappedProjectId ? projectsById.get(mappedProjectId) : undefined;
    const normalized = truncateGroupName(incoming.name);
    if (!mappedProjectId || !targetProject || targetProject.deletedAt !== null || !normalized) continue;
    const groupKey = `${mappedProjectId}\0${normalized.toLocaleLowerCase()}`;
    if (mode === 'merge') {
      const byId = incoming.id ? groupsById.get(incoming.id) : undefined;
      const existing = (byId?.deletedAt === null && byId.projectId === mappedProjectId ? byId : undefined)
        ?? activeGroupByKey.get(groupKey);
      if (existing) { if (incoming.id) groupIdMap.set(incoming.id, existing.id); groupsMatched++; continue; }
    } else if (activeGroupByKey.has(groupKey)) {
      if (incoming.id) groupIdMap.set(incoming.id, activeGroupByKey.get(groupKey)!.id);
      groupsMatched++;
      continue;
    }
    const group = buildImportedBoardGroup(incoming, mappedProjectId, normalized, index, groupsById, tick);
    groupsToAdd.push(group);
    groupsById.set(group.id, group);
    activeGroupByKey.set(groupKey, group);
    if (incoming.id) groupIdMap.set(incoming.id, group.id);
    groupsAdded++;
  }
  if (groupsToAdd.length) await db.boardGroups.bulkAdd(groupsToAdd);

  const itemsByKey = new Map(seed.items.map(i => [i.canonicalKey, i]));
  const itemsById = new Map(seed.items.map(i => [i.id, i]));
  const itemIdMap = new Map<string, string>();
  const itemsToAddById = new Map<string, Item>();
  const itemsToUpdateById = new Map<string, Partial<Item>>();
  let itemsAdded = 0;
  let itemsUpdated = 0;
  let itemsSkipped = 0;

  for (const [index, incoming] of input.items.entries()) {
    const parsed = parseImportItem(incoming, projectIdMap, groupIdMap, groupsById);
    if (!parsed) { itemsSkipped++; continue; }
    const existing = itemsByKey.get(parsed.key);
    if (existing) {
      if (mode === 'replace') { itemsSkipped++; continue; }
      if (incoming.id) itemIdMap.set(incoming.id, existing.id);
      const changes: Partial<Item> = missingCaptureFields(existing, parsed.next);
      const changedFields = Object.keys(changes);
      const earliestSavedAt = Math.min(existing.savedAt, finiteTime(incoming.savedAt, existing.savedAt));
      if (earliestSavedAt + 1000 < existing.savedAt) { changes.savedAt = earliestSavedAt; changedFields.push('savedAt'); }
      if (existing.projectId === null && parsed.mappedProjectId !== null) {
        changes.projectId = parsed.mappedProjectId;
        changedFields.push('projectId');
        if (parsed.mappedGroupId) { changes.groupId = parsed.mappedGroupId; changedFields.push('groupId'); }
      } else if (existing.groupId == null && parsed.mappedGroupId && existing.projectId === parsed.mappedProjectId) {
        changes.groupId = parsed.mappedGroupId;
        changedFields.push('groupId');
      }
      if (typeof incoming.inDashboard === 'boolean' && incoming.inDashboard !== existing.inDashboard) { changes.inDashboard = incoming.inDashboard; changedFields.push('inDashboard'); }
      if (existing.deletedAt !== null) { changes.deletedAt = null; changes.archivedAt = asNumber(incoming.archivedAt) ?? null; changedFields.push('deletedAt', 'archivedAt'); }
      if (!changedFields.length) { itemsSkipped++; continue; }
      changes.updatedAt = tick.timestamp;
      changes.fieldClock = stampFieldClock(existing.fieldClock, changedFields, tick.clock);
      const updated = { ...existing, ...changes };
      if (itemsToAddById.has(existing.id)) {
        itemsToAddById.set(existing.id, updated);
      } else {
        const prevPatch = itemsToUpdateById.get(existing.id);
        itemsToUpdateById.set(existing.id, prevPatch ? { ...prevPatch, ...changes } : changes);
      }
      itemsByKey.set(parsed.key, updated);
      itemsById.set(updated.id, updated);
      itemsUpdated++;
      continue;
    }
    const item = buildImportedItem(incoming, parsed, index, itemsById, tick);
    itemsToAddById.set(item.id, item);
    itemsByKey.set(parsed.key, item);
    itemsById.set(item.id, item);
    if (incoming.id) itemIdMap.set(incoming.id, item.id);
    itemsAdded++;
  }
  if (itemsToAddById.size) await db.items.bulkAdd([...itemsToAddById.values()]);
  if (itemsToUpdateById.size) {
    await db.items.bulkUpdate(Array.from(itemsToUpdateById, ([key, changes]) => ({ key, changes })));
  }

  const notesByItemId = new Map(seed.notes.map(n => [n.itemId, n]));
  const noteIds = new Set(seed.notes.map(n => n.id));
  const notesToPutById = new Map<string, Note>();
  let notesAdded = 0;
  let notesUpdated = 0;
  let notesSkipped = 0;

  for (const incoming of input.notes ?? []) {
    const targetItem = resolveImportedNoteTarget(incoming, itemIdMap, itemsById, itemsByKey);
    if (!targetItem || (mode === 'merge' && targetItem.deletedAt !== null)) { notesSkipped++; continue; }
    const norm = normalizeIncomingNote(incoming);
    const existing = notesByItemId.get(targetItem.id);
    if (existing) {
      if (mode === 'replace') { notesSkipped++; continue; }
      const updatedNote = mergeImportedExistingNote(existing, incoming, norm, targetItem, tick);
      if (!updatedNote) { notesSkipped++; continue; }
      notesToPutById.set(updatedNote.id, updatedNote);
      notesByItemId.set(targetItem.id, updatedNote);
      notesUpdated++;
      continue;
    }
    if (!norm.hasContent) { notesSkipped++; continue; }
    const createdAt = finiteTime(incoming.createdAt, tick.timestamp);
    const note: Note = {
      id: incoming.id && !noteIds.has(incoming.id) ? incoming.id : uuidV7(tick.timestamp),
      itemId: targetItem.id, sourceUrl: targetItem.url,
      handwrittenMd: norm.handwrittenMd, aiSummaryMd: norm.aiSummaryMd, displayMode: norm.displayMode, anchors: norm.anchors,
      createdAt, updatedAt: Math.max(tick.timestamp, finiteTime(incoming.updatedAt, createdAt)), deletedAt: null,
      fieldClock: stampFieldClock(undefined, ALL_NOTE_CLOCK_FIELDS, tick.clock),
    };
    notesToPutById.set(note.id, note);
    notesByItemId.set(targetItem.id, note);
    noteIds.add(note.id);
    notesAdded++;
  }
  if (notesToPutById.size) await db.notes.bulkPut([...notesToPutById.values()]);

  return {
    counts: {
      projectsAdded, projectsMatched, groupsAdded, groupsMatched, itemsAdded, itemsUpdated, itemsSkipped,
      notesAdded, notesUpdated, notesSkipped, preferencesApplied: await applyImportedPreferences(input.settings, tick),
    },
    projectIds: new Set(projectsById.keys()), groupIds: new Set(groupsById.keys()), itemsById, itemsByKey, noteIds,
  };
}

export async function importLibraryData(input: LibraryImportInput): Promise<LibraryImportResult> {
  const { counts } = await db.transaction('rw', [db.projects, db.boardGroups, db.items, db.notes, db.settings, db.localHandles], async () => {
    const tick = await allocateBoardClockInTx();
    const [projects, boardGroups, items, notes] = await Promise.all([
      db.projects.toArray(), db.boardGroups.toArray(), db.items.toArray(), db.notes.toArray(),
    ]);
    return ingestLibraryInTx(input, { projects, boardGroups, items, notes }, 'merge', tick);
  });
  if (counts.projectsAdded || counts.groupsAdded || counts.itemsAdded || counts.itemsUpdated || counts.notesAdded || counts.notesUpdated) {
    emitLibraryMutated('local');
  }
  return counts;
}

async function reconcileReplaceTombstonesInTx(
  existing: { projects: Project[]; boardGroups: BoardGroup[]; items: Item[]; notes: Note[] },
  restored: { projectIds: Set<string>; groupIds: Set<string>; itemsById: Map<string, Item>; itemsByKey: Map<string, Item>; noteIds: Set<string> },
  at: number, deviceId: string,
) {
  const [rawPrev, privateProjectIds] = await Promise.all([
    readJsonLocalHandle<unknown>(BOARD_PURGED_TOMBSTONES_HANDLE_ID),
    readPrivateProjectIdSetInTx(),
  ]);
  const prev = normalizePurgeTombstones(rawPrev, at);
  const next = new Map<string, PurgeTombstone>();
  for (const e of prev) {
    if (e.entity === 'projects' && restored.projectIds.has(e.id)) continue;
    if (e.entity === 'boardGroups' && restored.groupIds.has(e.id)) continue;
    if (e.entity === 'items' && (restored.itemsById.has(e.id) || (e.canonicalKey && restored.itemsByKey.has(e.canonicalKey)))) continue;
    if (e.entity === 'notes' && restored.noteIds.has(e.id)) continue;
    next.set(`${e.entity}:${e.id}`, e);
  }
  const privateItemIds = new Set(
    existing.items
      .filter(i => i.projectId !== null && privateProjectIds.has(i.projectId))
      .map(i => i.id),
  );
  let added = false;
  const purge = (entity: PurgeTombstone['entity'], id: string, key?: string, isPrivate = false) => {
    added = true;
    const prevEntry = next.get(`${entity}:${id}`);
    const markPrivate = isPrivate || prevEntry?.isPrivate === true;
    next.set(`${entity}:${id}`, {
      entity,
      id,
      ...(key ? { canonicalKey: key } : {}),
      purgedAt: at,
      purgedBy: deviceId,
      ...(markPrivate ? { isPrivate: true } : {}),
    });
  };
  for (const p of existing.projects) if (!restored.projectIds.has(p.id)) purge('projects', p.id, undefined, privateProjectIds.has(p.id));
  for (const g of existing.boardGroups) if (!restored.groupIds.has(g.id)) purge('boardGroups', g.id, undefined, privateProjectIds.has(g.projectId));
  for (const i of existing.items) if (!restored.itemsById.has(i.id) && !restored.itemsByKey.has(i.canonicalKey)) purge('items', i.id, i.canonicalKey, privateItemIds.has(i.id));
  for (const n of existing.notes) if (!restored.noteIds.has(n.id)) purge('notes', n.id, undefined, privateItemIds.has(n.itemId));
  if (next.size > 0 || prev.length > 0) await writeJsonLocalHandle(BOARD_PURGED_TOMBSTONES_HANDLE_ID, [...next.values()]);
  if (added) await advanceBoardHlcFloorInTx(at + 1);
}

export async function replaceLibraryData(input: LibraryImportInput): Promise<LibraryReplaceResult> {
  const result = await db.transaction('rw', [db.projects, db.boardGroups, db.items, db.notes, db.settings, db.localHandles], async () => {
    const tick = await allocateBoardClockInTx();
    const [existingProjects, existingGroups, existingItems, existingNotes] = await Promise.all([
      db.projects.toArray(), db.boardGroups.toArray(), db.items.toArray(), db.notes.toArray(),
    ]);
    await Promise.all([
      db.projects.clear(), db.boardGroups.clear(), db.items.clear(), db.notes.clear(),
      db.localHandles.delete(AI_BOARD_LENS_CACHE_HANDLE_ID),
    ]);
    const ingested = await ingestLibraryInTx(input, { projects: [], boardGroups: [], items: [], notes: [] }, 'replace', tick);
    await reconcileReplaceTombstonesInTx(
      { projects: existingProjects, boardGroups: existingGroups, items: existingItems, notes: existingNotes }, ingested, tick.timestamp, tick.deviceId,
    );
    return {
      projectsRestored: ingested.counts.projectsAdded, groupsRestored: ingested.counts.groupsAdded,
      itemsRestored: ingested.counts.itemsAdded, itemsSkipped: ingested.counts.itemsSkipped,
      notesRestored: ingested.counts.notesAdded, notesSkipped: ingested.counts.notesSkipped,
      clearedProjects: existingProjects.filter(p => p.deletedAt === null).length,
      clearedGroups: existingGroups.filter(g => g.deletedAt === null).length,
      clearedItems: existingItems.filter(i => i.entryType === 'webpage' && i.deletedAt === null).length,
      clearedNotes: existingNotes.filter(n => n.deletedAt === null).length,
      preferencesApplied: ingested.counts.preferencesApplied,
    };
  });
  await clearReadingPositions();
  emitLibraryMutated('local');
  return result;
}

export async function getBoardSyncSnapshot(now = Date.now()): Promise<BoardSyncSnapshot> {
  const [projects, boardGroups, items, notes, purges] = await db.transaction(
    'r',
    [db.projects, db.boardGroups, db.items, db.notes, db.localHandles],
    () => Promise.all([
      db.projects.toArray(), db.boardGroups.toArray(), db.items.filter(i => i.entryType === 'webpage').toArray(),
      db.notes.toArray(), listPurgeTombstones(now),
    ]),
  );
  return { projects, boardGroups, items: items.map(stripLocalOnlyItemFields), notes, purges };
}

const toStoredItem = (synced: SyncedItem | Item, scrollY: number): Item => ({
  ...stripLocalOnlyItemFields(synced),
  coverUrl: webUrl(synced.coverUrl)?.href ?? '', faviconUrl: webUrl(synced.faviconUrl)?.href ?? '', scrollY,
});

function toStoredNote(synced: SyncedNote | Note): Note {
  const copy = { ...synced } as Partial<SyncedNote>;
  delete copy.lastExportedNoteHash;
  return { ...(copy as Note), anchors: sanitizeNoteAnchors(copy.anchors), baseVersion: copy.baseVersion ?? null, conflictCopyMd: copy.conflictCopyMd ?? null };
}

function sameFieldClock(a: Record<string, string> | undefined, b: Record<string, string> | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  let aCount = 0;
  for (const key in a) {
    if (!Object.hasOwn(a, key) || a[key] === undefined) continue;
    aCount++;
    if (a[key] !== b[key]) return false;
  }
  let bCount = 0;
  for (const key in b) {
    if (Object.hasOwn(b, key) && b[key] !== undefined) bCount++;
  }
  return aCount === bCount;
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function sameAiSuggestion(a: Item['aiSuggestion'], b: Item['aiSuggestion']): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.projectId === b.projectId && a.summary === b.summary;
}

function sameNoteAnchor(a: NoteAnchor, b: NoteAnchor): boolean {
  return a.blockId === b.blockId && a.point === b.point && a.exactQuote === b.exactQuote
    && a.textFragmentUrl === b.textFragmentUrl && a.heading === b.heading && a.headingId === b.headingId
    && a.prefix === b.prefix && a.suffix === b.suffix && a.imageUrl === b.imageUrl;
}

function sameNoteAnchors(a: readonly NoteAnchor[], b: readonly NoteAnchor[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (!sameNoteAnchor(a[i]!, b[i]!)) return false;
  return true;
}

function sameProject(a: SyncedProject, b: SyncedProject): boolean {
  return a.id === b.id && a.name === b.name && a.description === b.description && a.icon === b.icon
    && a.pinned === b.pinned && a.sortOrder === b.sortOrder && a.archivedAt === b.archivedAt
    && a.visibility === b.visibility && a.createdAt === b.createdAt && a.updatedAt === b.updatedAt
    && a.deletedAt === b.deletedAt && sameStringArray(a.coverItemIds, b.coverItemIds)
    && sameFieldClock(a.fieldClock, b.fieldClock);
}

function sameGroup(a: SyncedBoardGroup, b: SyncedBoardGroup): boolean {
  return a.id === b.id && a.projectId === b.projectId && a.name === b.name
    && a.sortOrder === b.sortOrder && a.collapsed === b.collapsed
    && a.createdAt === b.createdAt && a.updatedAt === b.updatedAt && a.deletedAt === b.deletedAt
    && sameFieldClock(a.fieldClock, b.fieldClock);
}

function sameItem(a: Item, b: Item): boolean {
  return a.id === b.id && a.entryType === b.entryType && a.url === b.url && a.canonicalKey === b.canonicalKey
    && a.title === b.title && a.summary === b.summary && a.siteName === b.siteName
    && a.coverUrl === b.coverUrl && a.faviconUrl === b.faviconUrl
    && a.titleEdited === b.titleEdited && a.summaryEdited === b.summaryEdited
    && Boolean(a.coverEdited) === Boolean(b.coverEdited)
    && a.projectId === b.projectId && (a.groupId ?? null) === (b.groupId ?? null)
    && (a.inDashboard === undefined ? null : a.inDashboard) === (b.inDashboard === undefined ? null : b.inDashboard)
    && a.readState === b.readState && a.readAt === b.readAt && a.sortOrder === b.sortOrder
    && a.savedAt === b.savedAt && a.createdAt === b.createdAt && a.updatedAt === b.updatedAt
    && a.archivedAt === b.archivedAt && a.deletedAt === b.deletedAt
    && sameAiSuggestion(a.aiSuggestion, b.aiSuggestion)
    && sameFieldClock(a.fieldClock, b.fieldClock);
}

function sameNote(a: Note, b: Note): boolean {
  return a.id === b.id && a.itemId === b.itemId && a.sourceUrl === b.sourceUrl
    && a.handwrittenMd === b.handwrittenMd && a.aiSummaryMd === b.aiSummaryMd
    && a.displayMode === b.displayMode && (a.baseVersion ?? null) === (b.baseVersion ?? null)
    && (a.conflictCopyMd ?? null) === (b.conflictCopyMd ?? null)
    && a.createdAt === b.createdAt && a.updatedAt === b.updatedAt && a.deletedAt === b.deletedAt
    && sameNoteAnchors(a.anchors, b.anchors) && sameFieldClock(a.fieldClock, b.fieldClock);
}

// Single authoritative writer for remote board convergence (Obsidian Vault / future Cloud / Git / WebDAV).
// Strictly preserves local-only scrollY, avoids unique-index collisions on canonicalKey/itemId,
// tags mutation origin to prevent sync loops, and reserves Phase 2 outbox boundaries.
export async function applyRemoteBoardMerge(
  merged: BoardSyncSnapshot, options: { origin: Exclude<MutationOrigin, 'local'>; now?: number },
): Promise<RemoteBoardMergeApplyResult> {
  const now = options.now ?? Date.now();
  const result = await db.transaction('rw', [db.projects, db.boardGroups, db.items, db.notes, db.localHandles, db.outbox], async () => {
    const [existingProjects, existingGroups, existingItems, existingNotes, existingPurgesRow] = await Promise.all([
      db.projects.toArray(), db.boardGroups.toArray(), db.items.filter(i => i.entryType === 'webpage').toArray(),
      db.notes.toArray(), db.localHandles.get(BOARD_PURGED_TOMBSTONES_HANDLE_ID),
    ]);

    const existingProjectsById = new Map(existingProjects.map(p => [p.id, p]));
    const existingGroupsById = new Map(existingGroups.map(g => [g.id, g]));
    const existingItemsById = new Map(existingItems.map(i => [i.id, i]));
    const existingScrollByKey = new Map(existingItems.map(i => [i.canonicalKey, i.scrollY]));
    const existingNotesById = new Map(existingNotes.map(n => [n.id, n]));

    const incomingGroups = merged.boardGroups ?? [];
    const targetProjectIds = new Set(merged.projects.map(p => p.id));
    const targetGroupIds = new Set(incomingGroups.map(g => g.id));
    const targetItemIds = new Set(merged.items.map(i => i.id));
    const targetNoteIds = new Set(merged.notes.map(n => n.id));
    const projectsToDelete = existingProjects.filter(p => !targetProjectIds.has(p.id)).map(p => p.id);
    const groupsToDelete = existingGroups.filter(g => !targetGroupIds.has(g.id)).map(g => g.id);

    const notesToDeleteSet = new Set(existingNotes.filter(n => !targetNoteIds.has(n.id)).map(n => n.id));
    const incomingNoteByItemId = new Map(merged.notes.map(n => [n.itemId, n.id]));
    for (const n of existingNotes) {
      const incomingId = incomingNoteByItemId.get(n.itemId);
      if (incomingId && incomingId !== n.id) notesToDeleteSet.add(n.id);
    }

    const itemsToDeleteSet = new Set(existingItems.filter(i => !targetItemIds.has(i.id)).map(i => i.id));
    const incomingItemByKey = new Map(merged.items.map(i => [i.canonicalKey, i.id]));
    const remappedReadingPositions: Array<{ oldId: string; newId: string; legacyScrollY: number }> = [];
    for (const i of existingItems) {
      const incomingId = incomingItemByKey.get(i.canonicalKey);
      if (incomingId && incomingId !== i.id) {
        itemsToDeleteSet.add(i.id);
        remappedReadingPositions.push({ oldId: i.id, newId: incomingId, legacyScrollY: i.scrollY });
      }
    }

    const finalNoteDeletes = [...notesToDeleteSet];
    const finalItemDeletes = [...itemsToDeleteSet];
    const projectsToPut = merged.projects.filter(p => {
      const prev = existingProjectsById.get(p.id);
      return !prev || !sameProject(prev, p);
    });
    const groupsToPut = incomingGroups.filter(g => {
      const prev = existingGroupsById.get(g.id);
      return !prev || !sameGroup(prev, g);
    });
    const itemsToPut = merged.items.flatMap(synced => {
      const prev = existingItemsById.get(synced.id);
      const nextItem = toStoredItem(synced, prev?.scrollY ?? existingScrollByKey.get(synced.canonicalKey) ?? 0);
      return !prev || !sameItem(prev, nextItem) ? [nextItem] : [];
    });
    const notesToPut = merged.notes.flatMap(synced => {
      const prev = existingNotesById.get(synced.id);
      const cleanNote = toStoredNote(synced);
      return !prev || !sameNote(prev, cleanNote) ? [cleanNote] : [];
    });

    // Delete colliding/purged rows BEFORE bulkPut so unique indexes (&canonicalKey, &itemId) never conflict.
    if (finalNoteDeletes.length) await db.notes.bulkDelete(finalNoteDeletes);
    if (finalItemDeletes.length) await db.items.bulkDelete(finalItemDeletes);
    if (groupsToDelete.length) await db.boardGroups.bulkDelete(groupsToDelete);
    if (projectsToDelete.length) await db.projects.bulkDelete(projectsToDelete);
    if (projectsToPut.length) await db.projects.bulkPut(projectsToPut);
    if (groupsToPut.length) await db.boardGroups.bulkPut(groupsToPut);
    if (itemsToPut.length) await db.items.bulkPut(itemsToPut);
    if (notesToPut.length) await db.notes.bulkPut(notesToPut);

    const nextPurgesJson = JSON.stringify(merged.purges ?? []);
    if (existingPurgesRow?.value !== nextPurgesJson) {
      await db.localHandles.put({ id: BOARD_PURGED_TOMBSTONES_HANDLE_ID, value: nextPurgesJson });
    }
    const maxRemoteMs = maxSnapshotTimestamp(merged);
    if (maxRemoteMs > 0) await advanceBoardHlcFloorInTx(observeRemoteHlc(maxRemoteMs));

    // Phase 2 Cloud Outbox boundary: only remote-obsidian writes to outbox when cloud sync is enabled,
    // preserving dependency order: projects -> boardGroups -> items -> notes (remote-cloud never echoes back).
    if (isCloudOutboxEnabled() && options.origin === 'remote-obsidian') {
      const upsert = (entity: 'projects' | 'boardGroups' | 'items' | 'notes', entityId: string, changedAt: number, changes: unknown, fieldClocks?: Record<string, string>, baseVersion?: string | null): OutboxRecord =>
        ({ id: uuidV7(now), entity, entityId, opType: 'upsert', changedAt, changes: changes as Record<string, unknown>, fieldClocks, ...(baseVersion !== undefined ? { baseVersion } : {}) });
      const del = (entity: 'projects' | 'boardGroups' | 'items' | 'notes', entityId: string): OutboxRecord =>
        ({ id: uuidV7(now), entity, entityId, opType: 'hard_delete', changedAt: now, changes: {} });
      const outboxOps: OutboxRecord[] = [
        ...projectsToPut.map(p => upsert('projects', p.id, p.updatedAt, p, p.fieldClock)),
        ...groupsToPut.map(g => upsert('boardGroups', g.id, g.updatedAt, g, g.fieldClock)),
        ...itemsToPut.map(i => upsert('items', i.id, i.updatedAt, stripLocalOnlyItemFields(i), i.fieldClock)),
        ...notesToPut.map(n => upsert('notes', n.id, n.updatedAt, n, n.fieldClock, n.baseVersion ?? null)),
        ...projectsToDelete.map(id => del('projects', id)),
        ...groupsToDelete.map(id => del('boardGroups', id)),
        ...finalItemDeletes.map(id => del('items', id)),
        ...finalNoteDeletes.map(id => del('notes', id)),
      ];
      if (outboxOps.length) await db.outbox.bulkPut(outboxOps);
    }

    const changed = Boolean(projectsToPut.length || projectsToDelete.length
      || groupsToPut.length || groupsToDelete.length
      || itemsToPut.length || finalItemDeletes.length || notesToPut.length || finalNoteDeletes.length);
    return {
      result: {
        changed, projectsWritten: projectsToPut.length, projectsDeleted: projectsToDelete.length,
        itemsWritten: itemsToPut.length, itemsDeleted: finalItemDeletes.length,
        notesWritten: notesToPut.length, notesDeleted: finalNoteDeletes.length,
      },
      deletedItemIds: finalItemDeletes, remappedReadingPositions,
    };
  });

  if (result.remappedReadingPositions.length || result.deletedItemIds.length) {
    await remapReadingPositions(result.remappedReadingPositions, result.deletedItemIds);
  }
  if (result.result.changed) emitLibraryMutated(options.origin);
  return result.result;
}
