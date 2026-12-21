import { canonicalKey } from '../lateron/url';
import {
  clearReadingPositions, deleteReadingPositions, getReadingPosition, setReadingPosition,
} from '../reading-positions';
import {
  appendConflictCopy, maxClockTimestamp, observeRemoteHlc, stampFieldClock, stripLocalOnlyItemFields,
} from '../sync/board-merge';
import { finiteTime } from '../sync/shared';
import type {
  BoardSyncSnapshot, MutationOrigin, PurgeTombstone, SyncedItem, SyncedNote, SyncedProject,
} from '../sync/types';
import {
  allocateBoardClock, BOARD_HLC_FLOOR_HANDLE_ID, BOARD_PURGED_TOMBSTONES_HANDLE_ID,
  emitLibraryMutated, isCloudOutboxEnabled, listPurgeTombstones, normalizePurgeTombstones,
  readJsonLocalHandle, uuidV7, webUrl, writeJsonLocalHandle,
} from './clock';
import { db } from './database';
import {
  ALL_ITEM_CLOCK_FIELDS, captureFields, DEFAULT_ITEM_CLOCK_FIELDS, missingCaptureFields, sortSavedPages,
} from './items';
import { ALL_NOTE_CLOCK_FIELDS, mergeNoteAnchors, sanitizeNoteAnchors } from './notes';
import { ALL_PROJECT_CLOCK_FIELDS, compareProjectOrder, listProjects, truncateProjectName } from './projects';
import { getSettings } from './settings-cleanup';
import type {
  Item, Language, Note, NoteAnchor, OutboxRecord, Project, ReadState, Settings, Sort, Theme,
} from './types';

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
    if (isCloudOutboxEnabled() && options.origin === 'remote-obsidian') {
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
