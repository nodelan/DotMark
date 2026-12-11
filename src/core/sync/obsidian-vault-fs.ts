import { webUrl } from '../db/library';
import type { ReadState } from '../db/types';
import { canonicalKey } from '../lateron/url';
import {
  formatHlc, hashNoteContent, mergeBoardSnapshots, PURGE_TOMBSTONE_TTL_MS, stripLocalOnlyItemFields,
} from './board-merge';
import {
  ARCHIVE_FOLDER_NAME, extractDotMarkId, extractManagedSections, hasUserContentOutsideManagedBlock,
  OBSIDIAN_INDEX_FILE, parseMarkdownFrontmatter, safeVaultSegment, UNSORTED_FOLDER_NAME,
  type ManagedSections, type PlannedObsidianFolder,
} from './obsidian-markdown';
import { asBoolean, asNumber, asRecord, asString, createUuid, sleep } from './shared';
import type {
  BoardSyncSnapshot, ObsidianNoteEdit, ObsidianSyncStateFile, PurgeTombstone, SyncedItem, SyncedNote, SyncedProject,
} from './types';

export const OBSIDIAN_STATE_FILE = '.dotmark-sync-state.json';
export const OBSIDIAN_LOCK_FILE = '.dotmark-sync.lock';
export const OBSIDIAN_LOCK_PREFIX = '.dotmark-lock-';

export interface VaultFileWriter {
  write(data: string): Promise<void>;
  close(): Promise<void>;
}

export interface VaultFileHandle {
  kind: 'file';
  name: string;
  getFile(): Promise<{ text(): Promise<string>; lastModified?: number }>;
  createWritable(): Promise<VaultFileWriter>;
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

export interface VaultScanResult {
  topLevelFolders: string[];
  files: ScannedVaultFile[];
  byId: Map<string, ScannedVaultFile[]>;
  byCanonicalKey: Map<string, ScannedVaultFile[]>;
}

export interface LoadedVaultState {
  vaultSyncId: string;
  hasStateFile: boolean;
  isLegacyVault: boolean;
  stateUpdatedAt: number;
  stateUpdatedBy: string;
  snapshot: BoardSyncSnapshot;
  conflictFileNames: string[];
  scan: VaultScanResult;
}

export interface VaultLockOptions {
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

export async function scanObsidianSubdir(
  dir: VaultDirectoryHandle,
  prefix = '',
  depth = 0,
): Promise<VaultScanResult> {
  const topLevelFolders: string[] = [];
  const files: ScannedVaultFile[] = [];
  const byId = new Map<string, ScannedVaultFile[]>();
  const byCanonicalKey = new Map<string, ScannedVaultFile[]>();

  if (depth > 3) return { topLevelFolders, files, byId, byCanonicalKey };

  const special = new Set([UNSORTED_FOLDER_NAME.toLocaleLowerCase(), ARCHIVE_FOLDER_NAME.toLocaleLowerCase()]);

  for await (const [name, entry] of dir.entries()) {
    if (name.startsWith('.')) continue;
    if (entry.kind === 'directory') {
      if (depth === 0 && !special.has(name.toLocaleLowerCase())) {
        topLevelFolders.push(name);
      }
      const nested = await scanObsidianSubdir(entry, prefix ? `${prefix}/${name}` : name, depth + 1);
      files.push(...nested.files);
      for (const [id, list] of nested.byId) {
        byId.set(id, [...(byId.get(id) ?? []), ...list]);
      }
      for (const [key, list] of nested.byCanonicalKey) {
        byCanonicalKey.set(key, [...(byCanonicalKey.get(key) ?? []), ...list]);
      }
      continue;
    }
    if (!name.endsWith('.md')) continue;
    if (depth === 0 && name === OBSIDIAN_INDEX_FILE) continue;
    try {
      const fileObj = await entry.getFile();
      const content = await fileObj.text();
      const frontmatter = parseMarkdownFrontmatter(content);
      if (frontmatter.dotmark_index === 'true') continue;
      const dotmarkId = frontmatter.dotmark_id?.trim() || undefined;
      const fmUrl = frontmatter.url ? webUrl(frontmatter.url)?.href : undefined;
      const key = frontmatter.canonical_key?.trim() || (fmUrl ? canonicalKey(fmUrl) : undefined) || undefined;
      const managed = extractManagedSections(content);
      if (!dotmarkId && !(fmUrl && managed.hasManagedBlock)) continue;
      const relPath = prefix ? `${prefix}/${name}` : name;
      const folderSegment = prefix.split('/')[0] ?? '';
      const scanned: ScannedVaultFile = {
        relPath,
        folderSegment,
        fileName: name,
        parentDir: dir,
        content,
        lastModified: asNumber(fileObj.lastModified),
        dotmarkId,
        canonicalKey: key,
        boardId: frontmatter.board_id?.trim() || undefined,
        frontmatter,
        managed,
      };
      files.push(scanned);
      if (dotmarkId) {
        byId.set(dotmarkId, [...(byId.get(dotmarkId) ?? []), scanned]);
      }
      if (key) {
        byCanonicalKey.set(key, [...(byCanonicalKey.get(key) ?? []), scanned]);
      }
    } catch {
      // Skip unreadable markdown files.
    }
  }
  return { topLevelFolders, files, byId, byCanonicalKey };
}

export async function readTextIfExists(dir: VaultDirectoryHandle, fileName: string): Promise<string | undefined> {
  try {
    const file = await dir.getFileHandle(fileName);
    return await (await file.getFile()).text();
  } catch {
    return undefined;
  }
}

export async function writeTextFile(dir: VaultDirectoryHandle, fileName: string, content: string): Promise<void> {
  const file = await dir.getFileHandle(fileName, { create: true });
  const writer = await file.createWritable();
  try {
    await writer.write(content);
  } finally {
    await writer.close();
  }
}

export function isSyncStateConflictFileName(name: string): boolean {
  return name !== OBSIDIAN_STATE_FILE
    && name.startsWith('.dotmark-sync-state')
    && name.endsWith('.json');
}

function sanitizeFieldClock(raw: unknown): Record<string, string> | undefined {
  const obj = asRecord(raw);
  if (!obj) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj)) {
    const trimmed = asString(v)?.trim();
    if (trimmed) out[k] = trimmed;
  }
  return Object.keys(out).length ? out : undefined;
}

export function parseObsidianSyncStateFile(raw: string): ObsidianSyncStateFile | undefined {
  try {
    const root = asRecord(JSON.parse(raw));
    const vaultSyncId = asString(root?.vaultSyncId)?.trim();
    if (!root || root.schemaVersion !== 1 || !vaultSyncId) {
      return undefined;
    }
    const projects: SyncedProject[] = [];
    if (Array.isArray(root.projects)) {
      for (const entry of root.projects) {
        const row = asRecord(entry);
        const id = asString(row?.id);
        const name = asString(row?.name);
        if (!row || id === undefined || name === undefined) continue;
        const createdAt = asNumber(row.createdAt) ?? 0;
        const updatedAt = asNumber(row.updatedAt) ?? createdAt;
        const fieldClock = sanitizeFieldClock(row.fieldClock);
        projects.push({
          id,
          name,
          description: asString(row.description) ?? '',
          icon: asString(row.icon) || 'folder',
          pinned: asBoolean(row.pinned) ?? false,
          sortOrder: asNumber(row.sortOrder) ?? createdAt,
          coverItemIds: Array.isArray(row.coverItemIds) ? row.coverItemIds.filter((v): v is string => typeof v === 'string') : [],
          archivedAt: asNumber(row.archivedAt) ?? null,
          deletedAt: asNumber(row.deletedAt) ?? null,
          visibility: row.visibility === 'public' ? 'public' : 'private',
          createdAt,
          updatedAt,
          ...(fieldClock ? { fieldClock } : {}),
        });
      }
    }

    const items: SyncedItem[] = [];
    if (Array.isArray(root.items)) {
      for (const entry of root.items) {
        const row = asRecord(entry);
        const id = asString(row?.id);
        const rawUrl = asString(row?.url);
        if (!row || id === undefined || rawUrl === undefined) continue;
        const valid = webUrl(rawUrl);
        const key = asString(row.canonicalKey)?.trim() || (valid ? canonicalKey(valid.href) : '');
        if (!valid || !key) continue;
        const savedAt = asNumber(row.savedAt) ?? 0;
        const createdAt = asNumber(row.createdAt) ?? savedAt;
        const updatedAt = asNumber(row.updatedAt) ?? createdAt;
        const readState: ReadState = row.readState === 'reading' || row.readState === 'read' ? row.readState : 'unread';
        const fieldClock = sanitizeFieldClock(row.fieldClock);
        const coverEdited = asBoolean(row.coverEdited) ?? false;
        const inDashboard = asBoolean(row.inDashboard);
        items.push({
          id,
          entryType: 'webpage',
          url: valid.href,
          canonicalKey: key,
          title: asString(row.title) ?? valid.href,
          summary: asString(row.summary) ?? '',
          siteName: asString(row.siteName) ?? valid.hostname,
          coverUrl: webUrl(asString(row.coverUrl))?.href ?? '',
          faviconUrl: webUrl(asString(row.faviconUrl))?.href ?? '',
          titleEdited: asBoolean(row.titleEdited) ?? false,
          summaryEdited: asBoolean(row.summaryEdited) ?? false,
          ...(coverEdited ? { coverEdited: true } : {}),
          projectId: asString(row.projectId) ?? null,
          ...(inDashboard !== undefined ? { inDashboard } : {}),
          readState,
          readAt: readState === 'read' ? (asNumber(row.readAt) ?? null) : null,
          sortOrder: asNumber(row.sortOrder) ?? savedAt,
          savedAt,
          createdAt,
          updatedAt,
          archivedAt: asNumber(row.archivedAt) ?? null,
          deletedAt: asNumber(row.deletedAt) ?? null,
          aiSuggestion: null,
          ...(fieldClock ? { fieldClock } : {}),
        });
      }
    }

    const notes: SyncedNote[] = [];
    if (Array.isArray(root.notes)) {
      for (const entry of root.notes) {
        const row = asRecord(entry);
        const id = asString(row?.id);
        const itemId = asString(row?.itemId);
        if (!row || id === undefined || itemId === undefined) continue;
        const createdAt = asNumber(row.createdAt) ?? 0;
        const updatedAt = asNumber(row.updatedAt) ?? createdAt;
        const fieldClock = sanitizeFieldClock(row.fieldClock);
        const lastExportedNoteHash = asString(row.lastExportedNoteHash);
        notes.push({
          id,
          itemId,
          sourceUrl: asString(row.sourceUrl) ?? '',
          handwrittenMd: asString(row.handwrittenMd) ?? '',
          aiSummaryMd: asString(row.aiSummaryMd) ?? '',
          displayMode: row.displayMode === 'rich' ? 'rich' : 'text',
          anchors: Array.isArray(row.anchors) ? row.anchors : [],
          baseVersion: asString(row.baseVersion) ?? null,
          conflictCopyMd: asString(row.conflictCopyMd) ?? null,
          createdAt,
          updatedAt,
          deletedAt: asNumber(row.deletedAt) ?? null,
          ...(fieldClock ? { fieldClock } : {}),
          ...(lastExportedNoteHash !== undefined ? { lastExportedNoteHash } : {}),
        });
      }
    }

    const purges: PurgeTombstone[] = [];
    if (Array.isArray(root.purges)) {
      for (const entry of root.purges) {
        const row = asRecord(entry);
        const id = asString(row?.id);
        const purgedAt = asNumber(row?.purgedAt);
        if (!row || (row.entity !== 'projects' && row.entity !== 'items' && row.entity !== 'notes')
          || id === undefined || purgedAt === undefined) {
          continue;
        }
        const purgeCanonicalKey = asString(row.canonicalKey);
        purges.push({
          entity: row.entity,
          id,
          ...(purgeCanonicalKey ? { canonicalKey: purgeCanonicalKey } : {}),
          purgedAt,
          purgedBy: asString(row.purgedBy) || 'remote',
        });
      }
    }

    return {
      schemaVersion: 1,
      vaultSyncId,
      updatedAt: asNumber(root.updatedAt) ?? 0,
      updatedBy: asString(root.updatedBy) ?? '',
      tombstoneWatermark: asNumber(root.tombstoneWatermark) ?? 0,
      projects,
      items,
      notes,
      purges,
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
  const cutoff = updatedAt - PURGE_TOMBSTONE_TTL_MS;
  const notesWithHash: SyncedNote[] = snapshot.notes.map(note => ({
    ...note,
    lastExportedNoteHash: hashNoteContent(note.deletedAt === null ? note.handwrittenMd : ''),
  }));
  return {
    schemaVersion: 1,
    vaultSyncId,
    updatedAt,
    updatedBy: deviceId,
    tombstoneWatermark: cutoff,
    projects: snapshot.projects,
    items: snapshot.items.map(stripLocalOnlyItemFields),
    notes: notesWithHash,
    purges: snapshot.purges,
  };
}

function parseDateTimestamp(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const trimmed = raw.trim();
  if (/^\d{10,16}$/.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isFinite(num) && num > 0) return num;
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

// Lossless bootstrap upgrade for legacy 0.1.33 Vaults that have folders & .md files but no .dotmark-sync-state.json.
export function bootstrapLegacyVaultSnapshot(scan: VaultScanResult, now: number): {
  snapshot: BoardSyncSnapshot;
  hasData: boolean;
} {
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
      ? preferredId
      : `legacy-board-${safeVaultSegment(normalized, 'board').toLocaleLowerCase().replace(/\s+/g, '-')}`;
    const project: SyncedProject = {
      id,
      name: normalized,
      description: '',
      icon: 'folder',
      pinned: false,
      sortOrder: now + projectsById.size,
      coverItemIds: [],
      archivedAt: null,
      deletedAt: null,
      visibility: 'private',
      createdAt: now,
      updatedAt: now,
      fieldClock: {
        name: baseClock,
        description: baseClock,
        icon: baseClock,
        pinned: baseClock,
        sortOrder: baseClock,
        archivedAt: baseClock,
        deletedAt: baseClock,
        visibility: baseClock,
      },
    };
    projectsById.set(project.id, project);
    projectsByLowerName.set(lower, project);
    return project;
  }

  // First inspect files inside each folder to see if any carries an explicit board_id.
  const folderBoardId = new Map<string, string>();
  for (const file of scan.files) {
    if (file.folderSegment
      && file.folderSegment.toLocaleLowerCase() !== UNSORTED_FOLDER_NAME.toLocaleLowerCase()
      && file.folderSegment.toLocaleLowerCase() !== ARCHIVE_FOLDER_NAME.toLocaleLowerCase()
      && file.boardId) {
      folderBoardId.set(file.folderSegment.toLocaleLowerCase(), file.boardId);
    }
  }

  // Create a board project for EVERY non-special folder (including empty boards!).
  for (const folderName of scan.topLevelFolders) {
    ensureProject(folderName, folderBoardId.get(folderName.toLocaleLowerCase()));
  }

  const items: SyncedItem[] = [];
  const notes: SyncedNote[] = [];

  for (const file of scan.files) {
    const fm = file.frontmatter;
    const urlObj = webUrl(fm.url);
    const key = file.canonicalKey || (urlObj ? canonicalKey(urlObj.href) : '');
    if (!urlObj || !key) continue;

    const folderLower = file.folderSegment.toLocaleLowerCase();
    const isArchived = folderLower === ARCHIVE_FOLDER_NAME.toLocaleLowerCase() || fm.archived === 'true';
    const isUnsorted = folderLower === UNSORTED_FOLDER_NAME.toLocaleLowerCase();

    let projectId: string | null = null;
    if (isArchived) {
      if (file.managed.originalBoardName) {
        projectId = ensureProject(file.managed.originalBoardName, file.boardId).id;
      } else if (file.boardId && projectsById.has(file.boardId)) {
        projectId = file.boardId;
      }
    } else if (!isUnsorted && file.folderSegment) {
      projectId = ensureProject(file.folderSegment, file.boardId).id;
    }

    const savedAt = parseDateTimestamp(fm.saved_at, file.lastModified ?? now);
    const updatedAt = parseDateTimestamp(fm.updated_at, Math.max(savedAt, file.lastModified ?? savedAt));
    const archivedAt = isArchived ? parseDateTimestamp(fm.archived_at, updatedAt) : null;
    const itemId = file.dotmarkId || `legacy-item-${hashNoteContent(key).slice(0, 12)}`;
    const readState: ReadState = fm.read_state === 'reading' || fm.read_state === 'read' ? fm.read_state : 'unread';
    const itemClock = formatHlc(updatedAt, 0, 'legacy-vault');

    const item: SyncedItem = {
      id: itemId,
      entryType: 'webpage',
      url: urlObj.href,
      canonicalKey: key,
      title: fm.title || file.fileName.replace(/\.md$/i, '') || urlObj.href,
      summary: fm.summary || '',
      siteName: fm.site_name || urlObj.hostname,
      coverUrl: '',
      faviconUrl: '',
      titleEdited: false,
      summaryEdited: false,
      projectId,
      ...(fm.in_dashboard === 'true' ? { inDashboard: true } : {}),
      readState,
      readAt: readState === 'read' ? updatedAt : null,
      sortOrder: savedAt,
      savedAt,
      createdAt: savedAt,
      updatedAt,
      archivedAt,
      deletedAt: null,
      aiSuggestion: null,
      fieldClock: {
        url: itemClock,
        title: itemClock,
        summary: itemClock,
        siteName: itemClock,
        projectId: itemClock,
        ...(fm.in_dashboard === 'true' ? { inDashboard: itemClock } : {}),
        readState: itemClock,
        readAt: itemClock,
        sortOrder: itemClock,
        archivedAt: itemClock,
        deletedAt: itemClock,
        entryType: itemClock,
      },
    };
    items.push(item);

    if (file.managed.noteMd.trim() || file.managed.aiSummaryMd.trim()) {
      notes.push({
        id: `legacy-note-${itemId}`,
        itemId,
        sourceUrl: item.url,
        handwrittenMd: file.managed.noteMd,
        aiSummaryMd: file.managed.aiSummaryMd,
        displayMode: 'text',
        anchors: [],
        baseVersion: null,
        conflictCopyMd: null,
        createdAt: savedAt,
        updatedAt,
        deletedAt: null,
        fieldClock: {
          handwrittenMd: itemClock,
          aiSummaryMd: itemClock,
          displayMode: itemClock,
          deletedAt: itemClock,
        },
        lastExportedNoteHash: hashNoteContent(file.managed.noteMd),
      });
    }
  }

  const projects = [...projectsById.values()];
  return {
    snapshot: { projects, items, notes, purges: [] },
    hasData: projects.length > 0 || items.length > 0 || notes.length > 0,
  };
}

export async function readVaultSyncState(rootDir: VaultDirectoryHandle, now: number): Promise<LoadedVaultState> {
  const scan = await scanObsidianSubdir(rootDir);
  const stateFiles: Array<{ name: string; state: ObsidianSyncStateFile; isConflict: boolean }> = [];
  const conflictFileNames: string[] = [];

  for await (const [name, entry] of rootDir.entries()) {
    if (entry.kind !== 'file') continue;
    if (name !== OBSIDIAN_STATE_FILE && !isSyncStateConflictFileName(name)) continue;
    try {
      const raw = await (await entry.getFile()).text();
      const parsed = parseObsidianSyncStateFile(raw);
      if (!parsed) continue;
      const isConflict = name !== OBSIDIAN_STATE_FILE;
      stateFiles.push({ name, state: parsed, isConflict });
      if (isConflict) conflictFileNames.push(name);
    } catch {
      // Skip unreadable state file.
    }
  }

  if (stateFiles.length > 0) {
    // Deterministic fold: main state file first, then conflict copies sorted by name.
    stateFiles.sort((a, b) => Number(a.isConflict) - Number(b.isConflict) || a.name.localeCompare(b.name));
    const main = stateFiles[0]!.state;
    let mergedSnapshot: BoardSyncSnapshot = {
      projects: main.projects,
      items: main.items,
      notes: main.notes,
      purges: main.purges,
    };
    let maxUpdatedAt = main.updatedAt;
    let latestUpdatedBy = main.updatedBy;

    for (let i = 1; i < stateFiles.length; i++) {
      const conflict = stateFiles[i]!.state;
      const result = mergeBoardSnapshots(mergedSnapshot, {
        projects: conflict.projects,
        items: conflict.items,
        notes: conflict.notes,
        purges: conflict.purges,
      }, { now });
      mergedSnapshot = result.snapshot;
      if (conflict.updatedAt > maxUpdatedAt) {
        maxUpdatedAt = conflict.updatedAt;
        latestUpdatedBy = conflict.updatedBy;
      }
    }

    return {
      vaultSyncId: main.vaultSyncId,
      hasStateFile: true,
      isLegacyVault: false,
      stateUpdatedAt: maxUpdatedAt,
      stateUpdatedBy: latestUpdatedBy,
      snapshot: mergedSnapshot,
      conflictFileNames,
      scan,
    };
  }

  // No .dotmark-sync-state.json exists: bootstrap losslessly from legacy 0.1.33 Vault folders & markdown files.
  const bootstrapped = bootstrapLegacyVaultSnapshot(scan, now);
  return {
    vaultSyncId: createUuid(),
    hasStateFile: false,
    isLegacyVault: bootstrapped.hasData,
    stateUpdatedAt: 0,
    stateUpdatedBy: '',
    snapshot: bootstrapped.snapshot,
    conflictFileNames: [],
    scan,
  };
}

export function detectObsidianNoteEdits(loaded: LoadedVaultState, now: number): ObsidianNoteEdit[] {
  if (!loaded.hasStateFile) return [];
  const edits: ObsidianNoteEdit[] = [];
  const itemById = new Map(loaded.snapshot.items.map(item => [item.id, item]));
  const itemByKey = new Map(loaded.snapshot.items.map(item => [item.canonicalKey, item]));
  const noteByItemId = new Map(loaded.snapshot.notes.map(note => [note.itemId, note]));
  const seenItemIds = new Set<string>();

  for (const file of loaded.scan.files) {
    if (!file.managed.hasManagedBlock) continue;
    const item = (file.dotmarkId ? itemById.get(file.dotmarkId) : undefined)
      ?? (file.canonicalKey ? itemByKey.get(file.canonicalKey) : undefined);
    if (!item || item.deletedAt !== null || seenItemIds.has(item.id)) continue;

    const vaultNote = noteByItemId.get(item.id);
    const baseHash = vaultNote?.lastExportedNoteHash ?? hashNoteContent(vaultNote?.deletedAt === null ? vaultNote.handwrittenMd : '');
    const fileHash = hashNoteContent(file.managed.noteMd);

    if (fileHash !== baseHash) {
      seenItemIds.add(item.id);
      edits.push({
        itemId: item.id,
        canonicalKey: item.canonicalKey,
        handwrittenMd: file.managed.noteMd,
        editedAt: file.lastModified ?? now,
        baseHash,
      });
    }
  }
  return edits;
}

function lockFileNameFor(clientId: string): string {
  const safeId = clientId.replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 48) || 'client';
  return `${OBSIDIAN_LOCK_PREFIX}${safeId}`;
}

async function parseLockFile(dir: VaultDirectoryHandle, fileName: string): Promise<VaultLockPayload | undefined> {
  const raw = await readTextIfExists(dir, fileName);
  if (!raw) return undefined;
  try {
    const parsed = asRecord(JSON.parse(raw));
    const clientId = asString(parsed?.clientId);
    const expiresAt = asNumber(parsed?.expiresAt);
    if (clientId === undefined || expiresAt === undefined) return undefined;
    return {
      clientId,
      acquiredAt: asNumber(parsed?.acquiredAt) ?? 0,
      expiresAt,
    };
  } catch {
    return undefined;
  }
}

async function listActiveVaultLocks(
  rootDir: VaultDirectoryHandle,
  now: number,
): Promise<Array<{ fileName: string; payload: VaultLockPayload }>> {
  const active: Array<{ fileName: string; payload: VaultLockPayload }> = [];
  for await (const [name, entry] of rootDir.entries()) {
    if (entry.kind !== 'file') continue;
    if (name !== OBSIDIAN_LOCK_FILE && !name.startsWith(OBSIDIAN_LOCK_PREFIX)) continue;
    const payload = await parseLockFile(rootDir, name);
    if (!payload) continue;
    if (payload.expiresAt <= now) {
      try {
        await rootDir.removeEntry(name);
      } catch {
        // Already cleaned up by another client.
      }
      continue;
    }
    active.push({ fileName: name, payload });
  }
  return active;
}

function compareLocks(first: VaultLockPayload, second: VaultLockPayload): number {
  return first.acquiredAt - second.acquiredAt || first.clientId.localeCompare(second.clientId);
}

// Layer 2: Cooperative per-client claim-and-settle Vault lock (.dotmark-lock-<clientId>).
export async function acquireVaultLock(
  rootDir: VaultDirectoryHandle,
  clientId: string,
  options: VaultLockOptions,
): Promise<boolean> {
  const deadline = Date.now() + options.maxLockWaitMs;
  const ownLockFile = lockFileNameFor(clientId);

  while (true) {
    const now = Date.now();
    const existingLocks = await listActiveVaultLocks(rootDir, now);
    const otherActive = existingLocks.some(lock => lock.payload.clientId !== clientId);

    if (!otherActive) {
      const payload: VaultLockPayload = {
        clientId,
        acquiredAt: now,
        expiresAt: now + options.lockTtlMs,
      };
      try {
        await writeTextFile(rootDir, ownLockFile, JSON.stringify(payload));
        await sleep(options.lockSettleMs);
        const contenders = await listActiveVaultLocks(rootDir, Date.now());
        const sorted = [...contenders].sort((a, b) => compareLocks(a.payload, b.payload));
        if (sorted[0]?.payload.clientId === clientId) {
          return true;
        }
        try {
          await rootDir.removeEntry(ownLockFile);
        } catch {
          // Ignore cleanup errors.
        }
      } catch {
        // Transient FS contention; back off and retry.
      }
    }

    if (Date.now() >= deadline) return false;
    const jitter = Math.floor(Math.random() * Math.max(10, options.lockRetryMs));
    await sleep(Math.min(options.lockRetryMs + jitter, Math.max(10, deadline - Date.now())));
  }
}

export async function renewVaultLock(
  rootDir: VaultDirectoryHandle,
  clientId: string,
  acquiredAt: number,
  lockTtlMs: number,
): Promise<void> {
  const payload: VaultLockPayload = {
    clientId,
    acquiredAt,
    expiresAt: Date.now() + lockTtlMs,
  };
  try {
    await writeTextFile(rootDir, lockFileNameFor(clientId), JSON.stringify(payload));
  } catch {
    // Best-effort heartbeat renewal.
  }
}

export async function releaseVaultLock(rootDir: VaultDirectoryHandle, clientId: string): Promise<void> {
  try {
    await rootDir.removeEntry(lockFileNameFor(clientId));
  } catch {
    // Lock file already removed or inaccessible.
  }
}

function isIgnorableSystemFile(name: string): boolean {
  return name === '.DS_Store' || name === 'Thumbs.db' || name === 'desktop.ini';
}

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
  const entries: Array<[string, VaultFileHandle | VaultDirectoryHandle]> = [];
  for await (const entry of dir.entries()) entries.push(entry);

  for (const [name, entry] of entries) {
    if (entry.kind === 'directory') {
      const childEmpty = await pruneDeletedBoardDir(entry, depth + 1);
      if (childEmpty) {
        try {
          await dir.removeEntry(name, { recursive: true });
        } catch {
          hasExternalFiles = true;
        }
      } else {
        hasExternalFiles = true;
      }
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
  const plannedSet = new Set(plannedFolders.map(folder => folder.folderSegment.toLocaleLowerCase()));
  const specialFolders = new Set([
    UNSORTED_FOLDER_NAME.toLocaleLowerCase(),
    ARCHIVE_FOLDER_NAME.toLocaleLowerCase(),
  ]);
  const explicitlyRemovableBoardNames = new Set<string>();
  for (const prev of previousFolders) {
    const key = prev.toLocaleLowerCase();
    if (!specialFolders.has(key)) explicitlyRemovableBoardNames.add(key);
  }
  for (const project of deletedOrReplacedProjects) {
    const base = safeVaultSegment(project.name, 'Board');
    explicitlyRemovableBoardNames.add(base.toLocaleLowerCase());
    explicitlyRemovableBoardNames.add(`${base}-${project.id.slice(-6)}`.toLocaleLowerCase());
  }

  const rootEntries: Array<[string, VaultFileHandle | VaultDirectoryHandle]> = [];
  for await (const entry of rootDir.entries()) rootEntries.push(entry);

  for (const [name, entry] of rootEntries) {
    if (entry.kind !== 'directory' || name.startsWith('.')) continue;
    const key = name.toLocaleLowerCase();
    if (plannedSet.has(key)) continue;

    if (specialFolders.has(key)) {
      if (await isDirectoryEffectivelyEmpty(entry)) {
        try {
          await rootDir.removeEntry(name, { recursive: true });
        } catch {
          // Ignore removal failure.
        }
      }
      continue;
    }

    if (explicitlyRemovableBoardNames.has(key)) {
      const canRemoveDir = await pruneDeletedBoardDir(entry);
      if (canRemoveDir) {
        try {
          await rootDir.removeEntry(name, { recursive: true });
        } catch {
          // Ignore removal failure.
        }
      }
    }
  }
}
