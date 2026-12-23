import { webUrl } from '../db/library';
import type { ReadState } from '../db/types';
import { canonicalKey } from '../lateron/url';
import {
  formatHlc, hashNoteContent, mergeBoardSnapshots, PURGE_TOMBSTONE_TTL_MS, stampFieldClock,
  stripLocalOnlyItemFields,
} from './board-merge';
import {
  ARCHIVE_FOLDER_NAME, extractDotMarkId, extractManagedSections, hasUserContentOutsideManagedBlock,
  OBSIDIAN_INDEX_FILE, parseMarkdownFrontmatter, safeVaultSegment, UNSORTED_FOLDER_NAME,
  type ManagedSections, type PlannedObsidianFolder,
} from './obsidian-markdown';
import {
  asBoolean, asNumber, asRecord, asString, createUuid, pushGrouped, runWithConcurrency, sanitizeNoteAnchors, sleep,
} from './shared';
import type {
  BoardSyncSnapshot, ObsidianNoteEdit, ObsidianSyncStateFile, PurgeTombstone, SyncedBoardGroup, SyncedItem, SyncedNote, SyncedProject,
} from './types';

export const OBSIDIAN_STATE_FILE = '.dotmark-sync-state.json';
export const OBSIDIAN_LOCK_FILE = '.dotmark-sync.lock';
const OBSIDIAN_LOCK_PREFIX = '.dotmark-lock-';

export interface VaultFileHandle {
  kind: 'file';
  name: string;
  getFile(): Promise<{ text(): Promise<string>; lastModified?: number; size?: number }>;
  createWritable(): Promise<{ write(data: string): Promise<void>; close(): Promise<void> }>;
}

export interface VaultDirectoryHandle {
  kind: 'directory';
  name: string;
  queryPermission(options: { mode: 'readwrite' }): Promise<PermissionState>;
  requestPermission(options: { mode: 'readwrite' }): Promise<PermissionState>;
  getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<VaultDirectoryHandle>;
  getFileHandle(name: string, options?: { create?: boolean }): Promise<VaultFileHandle>;
  removeEntry(name: string, options?: { recursive?: boolean }): Promise<void>;
  entries(): AsyncIterableIterator<[string, VaultFileHandle | VaultDirectoryHandle]>;
}

export interface ScannedVaultFile {
  relPath: string;
  folderSegment: string;
  fileName: string;
  parentDir: VaultDirectoryHandle;
  content: string;
  lastModified?: number;
  dotmarkId?: string;
  canonicalKey?: string;
  boardId?: string;
  frontmatter: Record<string, string>;
  managed: ManagedSections;
}

interface VaultScanResult {
  topLevelFolders: string[];
  files: ScannedVaultFile[];
  byId: Map<string, ScannedVaultFile[]>;
  byCanonicalKey: Map<string, ScannedVaultFile[]>;
}

interface LoadedVaultState {
  vaultSyncId: string;
  hasStateFile: boolean;
  isLegacyVault: boolean;
  stateUpdatedAt: number;
  stateUpdatedBy: string;
  mainStateFile?: ObsidianSyncStateFile;
  mainStateRaw?: string;
  snapshot: BoardSyncSnapshot;
  conflictFileNames: string[];
  scan: VaultScanResult;
}

interface VaultLockOptions {
  lockTtlMs: number;
  maxLockWaitMs: number;
  lockRetryMs: number;
  lockSettleMs: number;
}

interface VaultLockPayload {
  clientId: string;
  acquiredAt: number;
  expiresAt: number;
}

const UNSORTED_LOWER = UNSORTED_FOLDER_NAME.toLocaleLowerCase();
const ARCHIVE_LOWER = ARCHIVE_FOLDER_NAME.toLocaleLowerCase();
const isSpecialFolder = (name: string) => {
  const lower = name.toLocaleLowerCase();
  return lower === UNSORTED_LOWER || lower === ARCHIVE_LOWER;
};

export async function tryRemoveEntry(dir: VaultDirectoryHandle, name: string, recursive = false): Promise<boolean> {
  try {
    await dir.removeEntry(name, recursive ? { recursive: true } : undefined);
    return true;
  } catch {
    return false;
  }
}

async function readDirEntries(dir: VaultDirectoryHandle): Promise<Array<[string, VaultFileHandle | VaultDirectoryHandle]>> {
  const entries: Array<[string, VaultFileHandle | VaultDirectoryHandle]> = [];
  for await (const entry of dir.entries()) entries.push(entry);
  return entries;
}

const VAULT_SCAN_FILE_CONCURRENCY = 16;
const VAULT_SCAN_DIR_CONCURRENCY = 8;

async function scanObsidianSubdirInto(
  dir: VaultDirectoryHandle,
  prefix: string,
  depth: number,
  topLevelFolders: string[],
  files: ScannedVaultFile[],
): Promise<void> {
  if (depth > 3) return;
  const subdirs: Array<{ name: string; handle: VaultDirectoryHandle }> = [];
  const mdFiles: Array<{ name: string; handle: VaultFileHandle }> = [];

  for await (const [name, entry] of dir.entries()) {
    if (name.startsWith('.')) continue;
    if (entry.kind === 'directory') {
      if (depth === 0 && !isSpecialFolder(name)) topLevelFolders.push(name);
      subdirs.push({ name, handle: entry });
      continue;
    }
    if (!name.endsWith('.md') || (depth === 0 && name === OBSIDIAN_INDEX_FILE)) continue;
    mdFiles.push({ name, handle: entry });
  }

  await runWithConcurrency(mdFiles, VAULT_SCAN_FILE_CONCURRENCY, async ({ name, handle }) => {
    try {
      const fileObj = await handle.getFile();
      const content = await fileObj.text();
      const frontmatter = parseMarkdownFrontmatter(content);
      if (frontmatter.dotmark_index === 'true') return;
      const dotmarkId = frontmatter.dotmark_id?.trim() || undefined;
      const fmUrl = frontmatter.url ? webUrl(frontmatter.url)?.href : undefined;
      const key = frontmatter.canonical_key?.trim() || (fmUrl ? canonicalKey(fmUrl) : undefined) || undefined;
      const managed = extractManagedSections(content);
      if (!dotmarkId && !(fmUrl && managed.hasManagedBlock)) return;
      files.push({
        relPath: prefix ? `${prefix}/${name}` : name, folderSegment: prefix.split('/')[0] ?? '',
        fileName: name, parentDir: dir, content, lastModified: asNumber(fileObj.lastModified),
        dotmarkId, canonicalKey: key, boardId: frontmatter.board_id?.trim() || undefined, frontmatter, managed,
      });
    } catch {
      // Skip unreadable markdown files.
    }
  });

  await runWithConcurrency(subdirs, VAULT_SCAN_DIR_CONCURRENCY, async ({ name, handle }) => {
    await scanObsidianSubdirInto(handle, prefix ? `${prefix}/${name}` : name, depth + 1, topLevelFolders, files);
  });
}

export async function scanObsidianSubdir(dir: VaultDirectoryHandle, prefix = '', depth = 0): Promise<VaultScanResult> {
  const topLevelFolders: string[] = [];
  const files: ScannedVaultFile[] = [];
  await scanObsidianSubdirInto(dir, prefix, depth, topLevelFolders, files);
  files.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
  const byId = new Map<string, ScannedVaultFile[]>();
  const byCanonicalKey = new Map<string, ScannedVaultFile[]>();
  for (const scanned of files) {
    if (scanned.dotmarkId) pushGrouped(byId, scanned.dotmarkId, scanned);
    if (scanned.canonicalKey) pushGrouped(byCanonicalKey, scanned.canonicalKey, scanned);
  }
  return { topLevelFolders, files, byId, byCanonicalKey };
}

// Lightweight mtime-only probe for periodic/focus change checks (zero .text() reads, zero Markdown parsing).
export async function hasNewerMarkdownMtime(
  dir: VaultDirectoryHandle,
  sinceMs: number,
  depth = 0,
  signal: { found: boolean } = { found: false },
): Promise<boolean> {
  if (signal.found || depth > 3) return signal.found;
  const subdirs: VaultDirectoryHandle[] = [];
  const mdFiles: VaultFileHandle[] = [];

  for await (const [name, entry] of dir.entries()) {
    if (signal.found) return true;
    if (name.startsWith('.')) continue;
    if (entry.kind === 'directory') {
      if (depth < 3) subdirs.push(entry);
      continue;
    }
    if (!name.endsWith('.md') || (depth === 0 && name === OBSIDIAN_INDEX_FILE)) continue;
    mdFiles.push(entry);
  }

  await runWithConcurrency(mdFiles, VAULT_SCAN_FILE_CONCURRENCY, async handle => {
    if (signal.found) return;
    try {
      const fileObj = await handle.getFile();
      if (typeof fileObj.lastModified === 'number' && fileObj.lastModified > sinceMs) signal.found = true;
    } catch {
      // Ignore unreadable files during lightweight mtime probe.
    }
  });
  if (signal.found) return true;

  await runWithConcurrency(subdirs, VAULT_SCAN_DIR_CONCURRENCY, async sub => {
    if (signal.found) return;
    await hasNewerMarkdownMtime(sub, sinceMs, depth + 1, signal);
  });
  return signal.found;
}

export async function readTextIfExists(dir: VaultDirectoryHandle, fileName: string): Promise<string | undefined> {
  try {
    return await (await (await dir.getFileHandle(fileName)).getFile()).text();
  } catch {
    return undefined;
  }
}

export async function writeTextFile(dir: VaultDirectoryHandle, fileName: string, content: string): Promise<void> {
  const writer = await (await dir.getFileHandle(fileName, { create: true })).createWritable();
  try { await writer.write(content); } finally { await writer.close(); }
}

export const isSyncStateConflictFileName = (name: string): boolean =>
  name !== OBSIDIAN_STATE_FILE && name.startsWith('.dotmark-sync-state') && name.endsWith('.json');

function optFieldClock(raw: unknown): { fieldClock?: Record<string, string> } {
  const obj = asRecord(raw);
  if (!obj) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj)) {
    const trimmed = asString(v)?.trim();
    if (trimmed) out[k] = trimmed;
  }
  return Object.keys(out).length ? { fieldClock: out } : {};
}

function decodeArray<T>(raw: unknown, decode: (row: Record<string, unknown>) => T | undefined): T[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap(entry => {
    const row = asRecord(entry);
    const decoded = row ? decode(row) : undefined;
    return decoded ? [decoded] : [];
  });
}

const toBoardSnapshot = (s: ObsidianSyncStateFile): BoardSyncSnapshot =>
  ({ projects: s.projects, boardGroups: s.boardGroups ?? [], items: s.items, notes: s.notes, purges: s.purges });
const parseReadState = (raw: unknown): ReadState => (raw === 'reading' || raw === 'read' ? raw : 'unread');

export function parseObsidianSyncStateFile(raw: string): ObsidianSyncStateFile | undefined {
  try {
    const root = asRecord(JSON.parse(raw));
    const vaultSyncId = asString(root?.vaultSyncId)?.trim();
    if (!root || root.schemaVersion !== 1 || !vaultSyncId) return undefined;

    const projects = decodeArray<SyncedProject>(root.projects, row => {
      const id = asString(row.id);
      const name = asString(row.name);
      if (id === undefined || name === undefined) return undefined;
      const createdAt = asNumber(row.createdAt) ?? 0;
      return {
        id, name, description: asString(row.description) ?? '', icon: asString(row.icon) || 'folder',
        pinned: asBoolean(row.pinned) ?? false, sortOrder: asNumber(row.sortOrder) ?? createdAt,
        coverItemIds: Array.isArray(row.coverItemIds) ? row.coverItemIds.filter((v): v is string => typeof v === 'string') : [],
        archivedAt: asNumber(row.archivedAt) ?? null, deletedAt: asNumber(row.deletedAt) ?? null,
        visibility: row.visibility === 'public' ? 'public' : 'private',
        createdAt, updatedAt: asNumber(row.updatedAt) ?? createdAt, ...optFieldClock(row.fieldClock),
      };
    });

    const boardGroups = decodeArray<SyncedBoardGroup>(root.boardGroups, row => {
      const id = asString(row.id);
      const projectId = asString(row.projectId);
      const name = asString(row.name);
      if (id === undefined || projectId === undefined || name === undefined) return undefined;
      const createdAt = asNumber(row.createdAt) ?? 0;
      return {
        id, projectId, name, sortOrder: asNumber(row.sortOrder) ?? createdAt,
        collapsed: asBoolean(row.collapsed) ?? false,
        createdAt, updatedAt: asNumber(row.updatedAt) ?? createdAt, deletedAt: asNumber(row.deletedAt) ?? null,
        ...optFieldClock(row.fieldClock),
      };
    });

    const items = decodeArray<SyncedItem>(root.items, row => {
      const id = asString(row.id);
      const valid = webUrl(asString(row.url));
      const key = asString(row.canonicalKey)?.trim() || (valid ? canonicalKey(valid.href) : '');
      if (id === undefined || !valid || !key) return undefined;
      const savedAt = asNumber(row.savedAt) ?? 0;
      const createdAt = asNumber(row.createdAt) ?? savedAt;
      const readState = parseReadState(row.readState);
      const inDashboard = asBoolean(row.inDashboard);
      const hasGroupId = 'groupId' in row && (row.groupId === null || typeof row.groupId === 'string');
      const rawAi = asRecord(row.aiSuggestion);
      const aiProjectId = asString(rawAi?.projectId)?.trim();
      const aiSummary = asString(rawAi?.summary)?.trim();
      const aiSuggestion = aiProjectId || aiSummary
        ? { ...(aiProjectId ? { projectId: aiProjectId } : {}), ...(aiSummary ? { summary: aiSummary.slice(0, 1000) } : {}) }
        : null;
      return {
        id, entryType: 'webpage', url: valid.href, canonicalKey: key,
        title: asString(row.title) ?? valid.href, summary: asString(row.summary) ?? '',
        siteName: asString(row.siteName) ?? valid.hostname,
        coverUrl: webUrl(asString(row.coverUrl))?.href ?? '', faviconUrl: webUrl(asString(row.faviconUrl))?.href ?? '',
        titleEdited: asBoolean(row.titleEdited) ?? false, summaryEdited: asBoolean(row.summaryEdited) ?? false,
        ...(asBoolean(row.coverEdited) ? { coverEdited: true } : {}),
        projectId: asString(row.projectId) ?? null,
        ...(hasGroupId ? { groupId: row.groupId === null ? null : (asString(row.groupId) ?? null) } : {}),
        ...(inDashboard !== undefined ? { inDashboard } : {}),
        readState, readAt: readState === 'read' ? (asNumber(row.readAt) ?? null) : null,
        sortOrder: asNumber(row.sortOrder) ?? savedAt, savedAt, createdAt,
        updatedAt: asNumber(row.updatedAt) ?? createdAt,
        archivedAt: asNumber(row.archivedAt) ?? null, deletedAt: asNumber(row.deletedAt) ?? null,
        aiSuggestion, ...optFieldClock(row.fieldClock),
      };
    });

    const notes = decodeArray<SyncedNote>(root.notes, row => {
      const id = asString(row.id);
      const itemId = asString(row.itemId);
      if (id === undefined || itemId === undefined) return undefined;
      const createdAt = asNumber(row.createdAt) ?? 0;
      const lastExportedNoteHash = asString(row.lastExportedNoteHash);
      return {
        id, itemId, sourceUrl: asString(row.sourceUrl) ?? '',
        handwrittenMd: asString(row.handwrittenMd) ?? '', aiSummaryMd: asString(row.aiSummaryMd) ?? '',
        displayMode: row.displayMode === 'rich' ? 'rich' : 'text',
        anchors: sanitizeNoteAnchors(row.anchors),
        baseVersion: asString(row.baseVersion) ?? null, conflictCopyMd: asString(row.conflictCopyMd) ?? null,
        createdAt, updatedAt: asNumber(row.updatedAt) ?? createdAt, deletedAt: asNumber(row.deletedAt) ?? null,
        ...optFieldClock(row.fieldClock), ...(lastExportedNoteHash !== undefined ? { lastExportedNoteHash } : {}),
      };
    });

    const purges = decodeArray<PurgeTombstone>(root.purges, row => {
      const id = asString(row.id);
      const purgedAt = asNumber(row.purgedAt);
      if ((row.entity !== 'projects' && row.entity !== 'boardGroups' && row.entity !== 'items' && row.entity !== 'notes')
        || id === undefined || purgedAt === undefined) return undefined;
      const key = asString(row.canonicalKey);
      return {
        entity: row.entity, id, ...(key ? { canonicalKey: key } : {}),
        purgedAt, purgedBy: asString(row.purgedBy) || 'remote',
      };
    });

    return {
      schemaVersion: 1, vaultSyncId, updatedAt: asNumber(root.updatedAt) ?? 0,
      updatedBy: asString(root.updatedBy) ?? '', tombstoneWatermark: asNumber(root.tombstoneWatermark) ?? 0,
      projects, boardGroups, items, notes, purges,
    };
  } catch {
    return undefined;
  }
}

export function serializeSyncStateFile(
  vaultSyncId: string,
  snapshot: BoardSyncSnapshot,
  updatedAt: number,
  deviceId: string,
): ObsidianSyncStateFile {
  return {
    schemaVersion: 1, vaultSyncId, updatedAt, updatedBy: deviceId,
    tombstoneWatermark: updatedAt - PURGE_TOMBSTONE_TTL_MS,
    projects: snapshot.projects,
    boardGroups: snapshot.boardGroups ?? [],
    items: snapshot.items.map(stripLocalOnlyItemFields),
    notes: snapshot.notes.map(note => ({
      ...note, lastExportedNoteHash: hashNoteContent(note.deletedAt === null ? note.handwrittenMd : ''),
    })),
    purges: snapshot.purges,
  };
}

function parseDateTimestamp(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const trimmed = raw.trim();
  const parsed = /^\d{10,16}$/.test(trimmed) ? Number(trimmed) : Date.parse(trimmed);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

const LEGACY_PROJECT_CLOCK_FIELDS = ['name', 'description', 'icon', 'pinned', 'sortOrder', 'archivedAt', 'deletedAt', 'visibility'] as const;
const LEGACY_ITEM_CLOCK_FIELDS = [
  'url', 'title', 'summary', 'siteName', 'projectId', 'readState', 'readAt', 'sortOrder', 'archivedAt', 'deletedAt', 'entryType',
] as const;
const LEGACY_NOTE_CLOCK_FIELDS = ['handwrittenMd', 'aiSummaryMd', 'displayMode', 'deletedAt'] as const;

// Lossless bootstrap upgrade for legacy 0.1.33 Vaults that have folders & .md files but no .dotmark-sync-state.json.
function bootstrapLegacyVaultSnapshot(scan: VaultScanResult, now: number): { snapshot: BoardSyncSnapshot; hasData: boolean } {
  const projectsByLowerName = new Map<string, SyncedProject>();
  const projectsById = new Map<string, SyncedProject>();
  const baseClock = formatHlc(now, 0, 'legacy-vault');

  function ensureProject(name: string, preferredId?: string): SyncedProject {
    const normalized = name.trim().slice(0, 28) || 'Board';
    if (preferredId && projectsById.has(preferredId)) return projectsById.get(preferredId)!;
    const lower = normalized.toLocaleLowerCase();
    const existing = projectsByLowerName.get(lower);
    if (existing) return existing;
    const id = preferredId && !projectsById.has(preferredId)
      ? preferredId : `legacy-board-${safeVaultSegment(normalized, 'board').toLocaleLowerCase().replace(/\s+/g, '-')}`;
    const project: SyncedProject = {
      id, name: normalized, description: '', icon: 'folder', pinned: false, sortOrder: now + projectsById.size,
      coverItemIds: [], archivedAt: null, deletedAt: null, visibility: 'private', createdAt: now, updatedAt: now,
      fieldClock: stampFieldClock(undefined, LEGACY_PROJECT_CLOCK_FIELDS, baseClock),
    };
    projectsById.set(project.id, project);
    projectsByLowerName.set(lower, project);
    return project;
  }

  const folderBoardId = new Map<string, string>();
  for (const file of scan.files) {
    if (file.folderSegment && !isSpecialFolder(file.folderSegment) && file.boardId) {
      folderBoardId.set(file.folderSegment.toLocaleLowerCase(), file.boardId);
    }
  }
  for (const folderName of scan.topLevelFolders) ensureProject(folderName, folderBoardId.get(folderName.toLocaleLowerCase()));

  const items: SyncedItem[] = [];
  const notes: SyncedNote[] = [];

  for (const file of scan.files) {
    const fm = file.frontmatter;
    const urlObj = webUrl(fm.url);
    const key = file.canonicalKey || (urlObj ? canonicalKey(urlObj.href) : '');
    if (!urlObj || !key) continue;

    const folderLower = file.folderSegment.toLocaleLowerCase();
    const isArchived = folderLower === ARCHIVE_LOWER || fm.archived === 'true';
    let projectId: string | null = null;
    if (isArchived) {
      if (file.managed.originalBoardName) projectId = ensureProject(file.managed.originalBoardName, file.boardId).id;
      else if (file.boardId && projectsById.has(file.boardId)) projectId = file.boardId;
    } else if (folderLower !== UNSORTED_LOWER && file.folderSegment) {
      projectId = ensureProject(file.folderSegment, file.boardId).id;
    }

    const savedAt = parseDateTimestamp(fm.saved_at, file.lastModified ?? now);
    const updatedAt = parseDateTimestamp(fm.updated_at, Math.max(savedAt, file.lastModified ?? savedAt));
    const itemId = file.dotmarkId || `legacy-item-${hashNoteContent(key).slice(0, 12)}`;
    const readState = parseReadState(fm.read_state);
    const itemClock = formatHlc(updatedAt, 0, 'legacy-vault');
    const inDashboard = fm.in_dashboard === 'true';

    items.push({
      id: itemId, entryType: 'webpage', url: urlObj.href, canonicalKey: key,
      title: fm.title || file.fileName.replace(/\.md$/i, '') || urlObj.href,
      summary: fm.summary || '', siteName: fm.site_name || urlObj.hostname, coverUrl: '', faviconUrl: '',
      titleEdited: false, summaryEdited: false, projectId, ...(inDashboard ? { inDashboard: true } : {}),
      readState, readAt: readState === 'read' ? updatedAt : null, sortOrder: savedAt, savedAt, createdAt: savedAt,
      updatedAt, archivedAt: isArchived ? parseDateTimestamp(fm.archived_at, updatedAt) : null, deletedAt: null,
      aiSuggestion: null,
      fieldClock: stampFieldClock(undefined, inDashboard ? [...LEGACY_ITEM_CLOCK_FIELDS, 'inDashboard'] : LEGACY_ITEM_CLOCK_FIELDS, itemClock),
    });

    if (file.managed.noteMd.trim() || file.managed.aiSummaryMd.trim()) {
      notes.push({
        id: `legacy-note-${itemId}`, itemId, sourceUrl: urlObj.href,
        handwrittenMd: file.managed.noteMd, aiSummaryMd: file.managed.aiSummaryMd,
        displayMode: 'text', anchors: [], baseVersion: null, conflictCopyMd: null,
        createdAt: savedAt, updatedAt, deletedAt: null,
        fieldClock: stampFieldClock(undefined, LEGACY_NOTE_CLOCK_FIELDS, itemClock),
        lastExportedNoteHash: hashNoteContent(file.managed.noteMd),
      });
    }
  }

  const projects = [...projectsById.values()];
  return { snapshot: { projects, items, notes, purges: [] }, hasData: Boolean(projects.length || items.length || notes.length) };
}

export async function readVaultSyncState(rootDir: VaultDirectoryHandle, now: number): Promise<LoadedVaultState> {
  const scan = await scanObsidianSubdir(rootDir);
  const stateFiles: Array<{ name: string; raw: string; state: ObsidianSyncStateFile; isConflict: boolean }> = [];
  const conflictFileNames: string[] = [];

  for await (const [name, entry] of rootDir.entries()) {
    if (entry.kind !== 'file' || (name !== OBSIDIAN_STATE_FILE && !isSyncStateConflictFileName(name))) continue;
    try {
      const raw = await (await entry.getFile()).text();
      const parsed = parseObsidianSyncStateFile(raw);
      if (!parsed) continue;
      const isConflict = name !== OBSIDIAN_STATE_FILE;
      stateFiles.push({ name, raw, state: parsed, isConflict });
      if (isConflict) conflictFileNames.push(name);
    } catch {
      // Skip unreadable state file.
    }
  }

  if (stateFiles.length > 0) {
    // Deterministic fold: main state file first, then conflict copies sorted by name.
    stateFiles.sort((a, b) => Number(a.isConflict) - Number(b.isConflict) || a.name.localeCompare(b.name));
    const mainEntry = stateFiles[0]!;
    const main = mainEntry.state;
    let mergedSnapshot = toBoardSnapshot(main);
    let stateUpdatedAt = main.updatedAt;
    let stateUpdatedBy = main.updatedBy;
    for (const { state: conflict } of stateFiles.slice(1)) {
      mergedSnapshot = mergeBoardSnapshots(mergedSnapshot, toBoardSnapshot(conflict), { now }).snapshot;
      if (conflict.updatedAt > stateUpdatedAt) { stateUpdatedAt = conflict.updatedAt; stateUpdatedBy = conflict.updatedBy; }
    }
    return {
      vaultSyncId: main.vaultSyncId, hasStateFile: true, isLegacyVault: false,
      stateUpdatedAt, stateUpdatedBy,
      mainStateFile: mainEntry.isConflict ? undefined : main,
      mainStateRaw: mainEntry.isConflict ? undefined : mainEntry.raw,
      snapshot: mergedSnapshot, conflictFileNames, scan,
    };
  }

  // No .dotmark-sync-state.json exists: bootstrap losslessly from legacy 0.1.33 Vault folders & markdown files.
  const bootstrapped = bootstrapLegacyVaultSnapshot(scan, now);
  return {
    vaultSyncId: createUuid(), hasStateFile: false, isLegacyVault: bootstrapped.hasData,
    stateUpdatedAt: 0, stateUpdatedBy: '', snapshot: bootstrapped.snapshot, conflictFileNames: [], scan,
  };
}

export function detectObsidianNoteEdits(loaded: LoadedVaultState, now: number): ObsidianNoteEdit[] {
  if (!loaded.hasStateFile) return [];
  const edits: ObsidianNoteEdit[] = [];
  const itemById = new Map(loaded.snapshot.items.map(i => [i.id, i]));
  const itemByKey = new Map(loaded.snapshot.items.map(i => [i.canonicalKey, i]));
  const noteByItemId = new Map(loaded.snapshot.notes.map(n => [n.itemId, n]));
  const seenItemIds = new Set<string>();

  for (const file of loaded.scan.files) {
    if (!file.managed.hasManagedBlock) continue;
    const item = (file.dotmarkId ? itemById.get(file.dotmarkId) : undefined)
      ?? (file.canonicalKey ? itemByKey.get(file.canonicalKey) : undefined);
    if (!item || item.deletedAt !== null || seenItemIds.has(item.id)) continue;

    const vaultNote = noteByItemId.get(item.id);
    const baseHash = vaultNote?.lastExportedNoteHash ?? hashNoteContent(vaultNote?.deletedAt === null ? vaultNote.handwrittenMd : '');
    if (hashNoteContent(file.managed.noteMd) !== baseHash) {
      seenItemIds.add(item.id);
      edits.push({ itemId: item.id, canonicalKey: item.canonicalKey, handwrittenMd: file.managed.noteMd, editedAt: file.lastModified ?? now, baseHash });
    }
  }
  return edits;
}

const lockFileNameFor = (clientId: string): string =>
  `${OBSIDIAN_LOCK_PREFIX}${clientId.replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 48) || 'client'}`;

function parseLockPayload(raw: string): VaultLockPayload | undefined {
  try {
    const parsed = asRecord(JSON.parse(raw));
    const clientId = asString(parsed?.clientId);
    const expiresAt = asNumber(parsed?.expiresAt);
    return clientId !== undefined && expiresAt !== undefined
      ? { clientId, acquiredAt: asNumber(parsed?.acquiredAt) ?? 0, expiresAt } : undefined;
  } catch {
    return undefined;
  }
}

async function listActiveVaultLocks(rootDir: VaultDirectoryHandle, now: number) {
  const active: Array<{ fileName: string; payload: VaultLockPayload }> = [];
  for await (const [name, entry] of rootDir.entries()) {
    if (entry.kind !== 'file' || (name !== OBSIDIAN_LOCK_FILE && !name.startsWith(OBSIDIAN_LOCK_PREFIX))) continue;
    let payload: VaultLockPayload | undefined;
    try { payload = parseLockPayload(await (await entry.getFile()).text()); } catch { continue; }
    if (!payload) continue;
    if (payload.expiresAt <= now) { await tryRemoveEntry(rootDir, name); continue; }
    active.push({ fileName: name, payload });
  }
  return active;
}

// Layer 2: Cooperative per-client claim-and-settle Vault lock (.dotmark-lock-<clientId>).
export async function acquireVaultLock(rootDir: VaultDirectoryHandle, clientId: string, options: VaultLockOptions): Promise<boolean> {
  const deadline = Date.now() + options.maxLockWaitMs;
  const ownLockFile = lockFileNameFor(clientId);

  while (true) {
    let wroteOwnLock = false;
    try {
      const now = Date.now();
      if (!(await listActiveVaultLocks(rootDir, now)).some(lock => lock.payload.clientId !== clientId)) {
        await writeTextFile(rootDir, ownLockFile, JSON.stringify({ clientId, acquiredAt: now, expiresAt: now + options.lockTtlMs }));
        wroteOwnLock = true;
        await sleep(options.lockSettleMs);
        const contenders = (await listActiveVaultLocks(rootDir, Date.now()))
          .sort((a, b) => a.payload.acquiredAt - b.payload.acquiredAt || a.payload.clientId.localeCompare(b.payload.clientId));
        if (contenders[0]?.payload.clientId === clientId) return true;
        await tryRemoveEntry(rootDir, ownLockFile);
        wroteOwnLock = false;
      }
    } catch {
      if (wroteOwnLock) await tryRemoveEntry(rootDir, ownLockFile);
    }
    if (Date.now() >= deadline) return false;
    const jitter = Math.floor(Math.random() * Math.max(10, options.lockRetryMs));
    await sleep(Math.min(options.lockRetryMs + jitter, Math.max(10, deadline - Date.now())));
  }
}

export async function renewVaultLock(rootDir: VaultDirectoryHandle, clientId: string, acquiredAt: number, lockTtlMs: number): Promise<void> {
  try {
    await writeTextFile(rootDir, lockFileNameFor(clientId), JSON.stringify({ clientId, acquiredAt, expiresAt: Date.now() + lockTtlMs }));
  } catch {
    // Best-effort heartbeat renewal.
  }
}

export const releaseVaultLock = async (rootDir: VaultDirectoryHandle, clientId: string): Promise<void> => {
  await tryRemoveEntry(rootDir, lockFileNameFor(clientId));
};

const isIgnorableSystemFile = (name: string) => name === '.DS_Store' || name === 'Thumbs.db' || name === 'desktop.ini';

async function isDirectoryEffectivelyEmpty(dir: VaultDirectoryHandle): Promise<boolean> {
  for await (const [name, entry] of dir.entries()) {
    if (entry.kind === 'file' && isIgnorableSystemFile(name)) continue;
    return false;
  }
  return true;
}

// Removes DotMark-managed markdown files inside a deleted/renamed board folder while preserving any
// unrelated non-DotMark user files or files with user-written content outside the managed block.
async function pruneDeletedBoardDir(dir: VaultDirectoryHandle, depth = 0): Promise<boolean> {
  if (depth > 3) return false;
  let hasExternalFiles = false;
  for (const [name, entry] of await readDirEntries(dir)) {
    if (entry.kind === 'directory') {
      if (!(await pruneDeletedBoardDir(entry, depth + 1)) || !(await tryRemoveEntry(dir, name, true))) hasExternalFiles = true;
      continue;
    }
    if (isIgnorableSystemFile(name)) continue;
    if (name.endsWith('.md')) {
      try {
        const content = await (await entry.getFile()).text();
        if (extractDotMarkId(content) && !hasUserContentOutsideManagedBlock(content)) {
          await dir.removeEntry(name);
          continue;
        }
      } catch {
        // Keep unreadable files to be safe.
      }
    }
    hasExternalFiles = true;
  }
  return !hasExternalFiles;
}

// Safe directory cleanup based on the MERGED global state:
// NEVER deletes unknown or other devices' empty board folders. Only removes folders that correspond
// to boards explicitly deleted/archived/renamed in the merged global state or previously owned by this sync.
export async function cleanupStaleBoardFolders(
  rootDir: VaultDirectoryHandle,
  plannedFolders: PlannedObsidianFolder[],
  deletedOrReplacedProjects: SyncedProject[],
  previousFolders: string[],
): Promise<void> {
  const plannedSet = new Set(plannedFolders.map(f => f.folderSegment.toLocaleLowerCase()));
  const removable = new Set<string>();
  for (const prev of previousFolders) if (!isSpecialFolder(prev)) removable.add(prev.toLocaleLowerCase());
  for (const project of deletedOrReplacedProjects) {
    const base = safeVaultSegment(project.name, 'Board');
    removable.add(base.toLocaleLowerCase());
    removable.add(`${base}-${project.id.slice(-6)}`.toLocaleLowerCase());
  }
  for (const [name, entry] of await readDirEntries(rootDir)) {
    if (entry.kind !== 'directory' || name.startsWith('.') || plannedSet.has(name.toLocaleLowerCase())) continue;
    if (isSpecialFolder(name)) {
      if (await isDirectoryEffectivelyEmpty(entry)) await tryRemoveEntry(rootDir, name, true);
    } else if (removable.has(name.toLocaleLowerCase()) && await pruneDeletedBoardDir(entry)) {
      await tryRemoveEntry(rootDir, name, true);
    }
  }
}
