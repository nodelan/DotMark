import {
  applyRemoteBoardMerge, deleteLocalHandle, exportLibraryData, getBoardSyncSnapshot, getDeviceId, getLocalHandle,
  hasLocalHandle, listActiveLibrarySnapshot, logDiagnostic, onLibraryMutated, projectExportedLibraryData,
  readJsonLocalHandle, setLocalHandle, writeJsonLocalHandle,
} from '../db/library';
import { hashNoteContent, maxSnapshotTimestamp, mergeBoardSnapshots, stripLocalOnlyItemFields } from './board-merge';
import {
  combineOutsideUserContent, composeManagedMarkdown, mergeManagedMarkdown, normalizeSubdir, planObsidianFiles,
} from './obsidian-markdown';
import {
  acquireVaultLock, cleanupStaleBoardFolders, detectObsidianNoteEdits, hasNewerMarkdownMtime,
  isSyncStateConflictFileName, OBSIDIAN_STATE_FILE, parseObsidianSyncStateFile, readTextIfExists,
  readVaultSyncState, releaseVaultLock, renewVaultLock, serializeSyncStateFile, tryRemoveEntry, writeTextFile,
  type ScannedVaultFile, type VaultDirectoryHandle,
} from './obsidian-vault-fs';
import {
  asNumber, asRecord, asString, createCrossTabMutex, createPendingSyncToken, createSyncScheduler, createUuid,
  isPendingSyncToken, normalizeEol, notifyLibraryChanged, OBSIDIAN_SYNC_MESSAGE, runWithConcurrency, stableJson,
} from './shared';
import { buildDotMarkJson } from './transfer';
import type {
  BoardSyncSnapshot, DotMarkJsonSnapshot, ObsidianExportResult, ObsidianInitialSyncContext,
  ObsidianInitialSyncMode, ObsidianLastSync, ObsidianSyncStateFile, PurgeTombstone, SyncedProject,
} from './types';
import { createZip, type ZipEntry } from './zip';

export * from './obsidian-markdown';
export * from './obsidian-vault-fs';
export { OBSIDIAN_SYNC_MESSAGE };

export const OBSIDIAN_HANDLE_ID = 'obsidian-vault';
export const OBSIDIAN_PENDING_SYNC_ID = 'obsidian-sync-pending';

const OBSIDIAN_SUBDIR_ID = 'obsidian-subdir';
const OBSIDIAN_LAST_SYNC_ID = 'obsidian-last-sync';
const OBSIDIAN_SYNCED_FOLDERS_ID = 'obsidian-synced-folders';
const OBSIDIAN_LAST_NOTE_HASHES_ID = 'obsidian-last-note-hashes';
const OBSIDIAN_VAULT_SYNC_ID = 'obsidian-vault-sync-id';
const OBSIDIAN_PRE_SYNC_SAFETY_BACKUP_ID = 'obsidian-pre-sync-safety-backup';
const OBSIDIAN_SYNC_WEB_LOCK = 'dotmark:obsidian-sync';
const DEFAULT_LOCK_TTL_MS = 30_000;
const DEFAULT_LOCK_WAIT_MS = 8_000;
const DEFAULT_LOCK_RETRY_MS = 120;
const DEFAULT_LOCK_SETTLE_MS = 35;
const DEFAULT_AUTO_SYNC_DELAY_MS = 350;
const DEFAULT_PULL_COOLDOWN_MS = 10_000;
const DEFAULT_POLL_INTERVAL_MS = 60_000;
const MAX_BUSY_RETRIES = 4;
const READWRITE = { mode: 'readwrite' } as const;

export interface ObsidianVaultState {
  supported: boolean; connected: boolean; vaultName?: string; permission?: PermissionState;
  subdir: string; lastSync?: ObsidianLastSync; pendingSync?: boolean; vaultSyncId?: string;
}

interface ObsidianExportOptions {
  clientId?: string; lockTtlMs?: number; maxLockWaitMs?: number; lockRetryMs?: number; lockSettleMs?: number;
  source?: 'manual' | 'auto'; onlyIfPending?: boolean; initialSyncMode?: ObsidianInitialSyncMode; requireInitialChoice?: boolean;
}

type DirectoryPickerWindow = typeof globalThis & {
  showDirectoryPicker?: (options: typeof READWRITE) => Promise<VaultDirectoryHandle>;
};

const DEFAULT_CLIENT_ID = createUuid();
const withBrowserSyncLock = createCrossTabMutex(OBSIDIAN_SYNC_WEB_LOCK);

const emptyExportResult = (
  status: ObsidianExportResult['status'],
  subdir: string,
  vaultName?: string,
): ObsidianExportResult => ({
  status, ...(vaultName !== undefined ? { vaultName } : {}), subdir,
  created: 0, updated: 0, moved: 0, unchanged: 0, foldersCreated: 0, indexesWritten: 0, indexesUnchanged: 0,
});

const stateBodySignature = (state: ObsidianSyncStateFile | undefined): string =>
  state ? stableJson({ projects: state.projects, boardGroups: state.boardGroups ?? [], items: state.items, notes: state.notes, purges: state.purges }) : '';

export const supportsDirectoryPicker = (): boolean =>
  typeof (globalThis as DirectoryPickerWindow).showDirectoryPicker === 'function';

const getObsidianSubdir = async (): Promise<string> => normalizeSubdir(await getLocalHandle<string>(OBSIDIAN_SUBDIR_ID));

export async function saveObsidianSubdir(subdir: string): Promise<string> {
  const normalized = normalizeSubdir(subdir);
  await setLocalHandle(OBSIDIAN_SUBDIR_ID, normalized);
  return normalized;
}

async function getStoredVaultHandle(): Promise<VaultDirectoryHandle | undefined> {
  const value = await getLocalHandle<FileSystemDirectoryHandle | string>(OBSIDIAN_HANDLE_ID);
  return value && typeof value !== 'string' ? value as unknown as VaultDirectoryHandle : undefined;
}

async function getLastObsidianSync(): Promise<ObsidianLastSync | undefined> {
  const parsed = asRecord(await readJsonLocalHandle<unknown>(OBSIDIAN_LAST_SYNC_ID));
  const at = asNumber(parsed?.at);
  const subdir = asString(parsed?.subdir);
  if (!parsed || at === undefined || subdir === undefined) return undefined;
  const vaultSyncId = asString(parsed.vaultSyncId);
  const stateUpdatedAt = asNumber(parsed.stateUpdatedAt);
  const stateFileMtime = asNumber(parsed.stateFileMtime);
  const stateFileSize = asNumber(parsed.stateFileSize);
  return {
    at, vaultName: asString(parsed.vaultName) ?? '', subdir,
    created: asNumber(parsed.created) ?? 0, updated: asNumber(parsed.updated) ?? 0,
    moved: asNumber(parsed.moved) ?? 0, unchanged: asNumber(parsed.unchanged) ?? 0,
    foldersCreated: asNumber(parsed.foldersCreated) ?? 0,
    ...(vaultSyncId !== undefined ? { vaultSyncId } : {}),
    ...(stateUpdatedAt !== undefined ? { stateUpdatedAt } : {}),
    ...(stateFileMtime !== undefined ? { stateFileMtime } : {}),
    ...(stateFileSize !== undefined ? { stateFileSize } : {}),
  };
}

async function loadVaultBase() {
  const [handle, subdir, lastSync, vaultSyncId] = await Promise.all([
    getStoredVaultHandle(), getObsidianSubdir(), getLastObsidianSync(), getLocalHandle<string>(OBSIDIAN_VAULT_SYNC_ID),
  ]);
  return { handle, subdir, lastSync, vaultSyncId, supported: supportsDirectoryPicker() };
}

export async function getObsidianVaultState(): Promise<ObsidianVaultState> {
  const [{ handle, subdir, lastSync, vaultSyncId, supported }, pendingFlag] = await Promise.all([
    loadVaultBase(), getLocalHandle<string>(OBSIDIAN_PENDING_SYNC_ID),
  ]);
  if (!handle) return { supported, connected: false, subdir, lastSync, pendingSync: false };
  let permission: PermissionState = 'prompt';
  try { permission = await handle.queryPermission(READWRITE); } catch { /* Requires reauthorization. */ }
  return {
    supported, connected: true, vaultName: handle.name, permission, subdir, lastSync,
    pendingSync: isPendingSyncToken(pendingFlag), ...(vaultSyncId ? { vaultSyncId } : {}),
  };
}

export async function chooseObsidianVault(): Promise<ObsidianVaultState> {
  const picker = (globalThis as DirectoryPickerWindow).showDirectoryPicker;
  if (!picker) throw new Error('FS_UNSUPPORTED');
  const handle = await picker(READWRITE);
  await Promise.all([
    setLocalHandle(OBSIDIAN_HANDLE_ID, handle as unknown as FileSystemDirectoryHandle),
    // Clear previous pairing ID so choosing a new Vault re-runs initial sync safety check.
    deleteLocalHandle(OBSIDIAN_VAULT_SYNC_ID),
  ]);
  const [permission, subdir, lastSync] = await Promise.all([
    handle.queryPermission(READWRITE), getObsidianSubdir(), getLastObsidianSync(),
  ]);
  return { supported: true, connected: true, vaultName: handle.name, permission, subdir, lastSync, pendingSync: false };
}

export async function reauthorizeObsidianVault(): Promise<ObsidianVaultState> {
  const { handle, subdir, lastSync, vaultSyncId, supported } = await loadVaultBase();
  if (!handle) return { supported, connected: false, subdir, lastSync };
  const permission = await handle.requestPermission(READWRITE);
  return {
    supported, connected: true, vaultName: handle.name, permission, subdir, lastSync,
    pendingSync: permission !== 'granted', ...(vaultSyncId ? { vaultSyncId } : {}),
  };
}

export async function disconnectObsidianVault(): Promise<void> {
  await Promise.all([
    OBSIDIAN_HANDLE_ID, OBSIDIAN_PENDING_SYNC_ID, OBSIDIAN_SYNCED_FOLDERS_ID,
    OBSIDIAN_LAST_NOTE_HASHES_ID, OBSIDIAN_VAULT_SYNC_ID,
  ].map(deleteLocalHandle));
}

function countActiveSnapshot(snapshot: BoardSyncSnapshot): { projects: number; items: number; notes: number } {
  const projects = snapshot.projects.filter(p => p.deletedAt === null && p.archivedAt === null).length;
  const activeItems = snapshot.items.filter(i => i.deletedAt === null);
  const itemIds = new Set(activeItems.map(i => i.id));
  const notes = snapshot.notes.filter(
    n => n.deletedAt === null && itemIds.has(n.itemId) && Boolean(n.handwrittenMd.trim() || n.aiSummaryMd.trim()),
  ).length;
  return { projects, items: activeItems.length, notes };
}

const hasSnapshotData = (c: { projects: number; items: number; notes: number }) => c.projects > 0 || c.items > 0 || c.notes > 0;

async function getSyncedFolderSegments(): Promise<string[]> {
  const parsed = await readJsonLocalHandle<unknown>(OBSIDIAN_SYNCED_FOLDERS_ID);
  return Array.isArray(parsed) ? parsed.filter((e): e is string => typeof e === 'string') : [];
}

async function getLastSyncedNoteHashes(): Promise<Map<string, string>> {
  const parsed = asRecord(await readJsonLocalHandle<unknown>(OBSIDIAN_LAST_NOTE_HASHES_ID));
  const map = new Map<string, string>();
  if (parsed) for (const [k, v] of Object.entries(parsed)) if (typeof v === 'string' && v) map.set(k, v);
  return map;
}

export async function inspectObsidianInitialSync(
  overrideHandle?: VaultDirectoryHandle,
  overrideSubdir?: string,
): Promise<ObsidianInitialSyncContext> {
  const handle = overrideHandle ?? await getStoredVaultHandle();
  if (!handle) throw new Error('NO_VAULT_HANDLE');
  const subdir = normalizeSubdir(overrideSubdir ?? await getObsidianSubdir());
  const now = Date.now();
  const [localSnapshot, storedVaultSyncId] = await Promise.all([
    getBoardSyncSnapshot(now), getLocalHandle<string>(OBSIDIAN_VAULT_SYNC_ID),
  ]);
  const localCounts = countActiveSnapshot(localSnapshot);
  const rootDir = await handle.getDirectoryHandle(subdir).catch(() => undefined);

  if (!rootDir) {
    return {
      vaultName: handle.name, subdir, vaultSyncId: createUuid(), isLegacyVault: false, needsChoice: false,
      localCounts, vaultCounts: { projects: 0, items: 0, notes: 0 },
      vaultSnapshot: { projects: [], items: [], notes: [], purges: [] }, conflictFilesFound: 0,
    };
  }
  const loaded = await readVaultSyncState(rootDir, now);
  const vaultCounts = countActiveSnapshot(loaded.snapshot);
  const alreadyPaired = Boolean(storedVaultSyncId && storedVaultSyncId === loaded.vaultSyncId);
  return {
    vaultName: handle.name, subdir, vaultSyncId: loaded.vaultSyncId, isLegacyVault: loaded.isLegacyVault,
    needsChoice: !alreadyPaired && hasSnapshotData(localCounts) && hasSnapshotData(vaultCounts),
    localCounts, vaultCounts, vaultSnapshot: loaded.snapshot, conflictFilesFound: loaded.conflictFileNames.length,
  };
}

export async function buildPreObsidianSyncBackup(
  mode: 'vault' | 'local',
  context: ObsidianInitialSyncContext,
): Promise<{ snapshot: DotMarkJsonSnapshot; json: string; itemCount: number; projectCount: number; noteCount: number }> {
  const snapshot = buildDotMarkJson(
    mode === 'vault'
      ? await exportLibraryData({ includePreferences: true, includeNotes: true })
      : projectExportedLibraryData(
        context.vaultSnapshot.projects,
        context.vaultSnapshot.items,
        context.vaultSnapshot.notes,
        undefined,
        context.vaultSnapshot.boardGroups ?? [],
      ),
  );
  const json = JSON.stringify(snapshot, null, 2);
  await setLocalHandle(OBSIDIAN_PRE_SYNC_SAFETY_BACKUP_ID, json);
  return { snapshot, json, itemCount: snapshot.items.length, projectCount: snapshot.projects.length, noteCount: snapshot.notes.length };
}

export const getPreObsidianSyncSafetyBackup = (): Promise<string | undefined> =>
  getLocalHandle<string>(OBSIDIAN_PRE_SYNC_SAFETY_BACKUP_ID);

async function removeDuplicateVaultFiles(duplicates: ScannedVaultFile[]): Promise<boolean> {
  let removed = false;
  for (const dup of duplicates) if (await tryRemoveEntry(dup.parentDir, dup.fileName)) removed = true;
  return removed;
}

async function hasOnlyMarkdownFiles(dir: VaultDirectoryHandle, depth = 0): Promise<boolean> {
  if (depth > 4) return false;
  for await (const [name, entry] of dir.entries()) {
    if (entry.kind === 'directory') {
      if (!(await hasOnlyMarkdownFiles(entry, depth + 1))) return false;
      continue;
    }
    if (name === '.DS_Store' || name === 'Thumbs.db' || name === 'desktop.ini') continue;
    if (!name.endsWith('.md')) return false;
  }
  return true;
}

async function copyVaultDirContents(src: VaultDirectoryHandle, dest: VaultDirectoryHandle, depth = 0): Promise<void> {
  if (depth > 4) return;
  for await (const [name, entry] of src.entries()) {
    if (entry.kind === 'directory') {
      const subDest = await dest.getDirectoryHandle(name, { create: true });
      await copyVaultDirContents(entry, subDest, depth + 1);
    } else if (name.endsWith('.md')) {
      const content = await (await entry.getFile()).text();
      await writeTextFile(dest, name, content);
    }
  }
}

async function renameCaseOnlyVaultFolder(
  rootDir: VaultDirectoryHandle,
  oldName: string,
  newName: string,
): Promise<VaultDirectoryHandle | undefined> {
  const tmpName = `.dotmark-rename-${createUuid().slice(0, 8)}`;
  try {
    const oldDir = await rootDir.getDirectoryHandle(oldName);
    if (!(await hasOnlyMarkdownFiles(oldDir))) return undefined;
    const tmpDir = await rootDir.getDirectoryHandle(tmpName, { create: true });
    await copyVaultDirContents(oldDir, tmpDir);
    if (!(await tryRemoveEntry(rootDir, oldName, true))) {
      await tryRemoveEntry(rootDir, tmpName, true);
      return undefined;
    }
    const newDir = await rootDir.getDirectoryHandle(newName, { create: true });
    await copyVaultDirContents(tmpDir, newDir);
    await tryRemoveEntry(rootDir, tmpName, true);
    return newDir;
  } catch {
    await tryRemoveEntry(rootDir, tmpName, true);
    return undefined;
  }
}

function buildLocalOverwritePurges(
  localSnapshot: BoardSyncSnapshot,
  vaultSnapshot: BoardSyncSnapshot,
  purgedAt: number,
  deviceId: string,
): PurgeTombstone[] {
  const byKey = new Map<string, PurgeTombstone>();
  for (const p of localSnapshot.purges ?? []) byKey.set(`${p.entity}:${p.id}`, p);

  const localProjectIds = new Set(localSnapshot.projects.map(p => p.id));
  const localGroupIds = new Set((localSnapshot.boardGroups ?? []).map(g => g.id));
  const localItemIds = new Set(localSnapshot.items.map(i => i.id));
  const localItemKeys = new Set(localSnapshot.items.map(i => i.canonicalKey));
  const localNoteIds = new Set(localSnapshot.notes.map(n => n.id));

  const add = (entity: PurgeTombstone['entity'], id: string, canonicalKey?: string) => {
    const key = `${entity}:${id}`;
    const prev = byKey.get(key);
    if (!prev || purgedAt >= prev.purgedAt) {
      byKey.set(key, { entity, id, ...(canonicalKey ? { canonicalKey } : {}), purgedAt, purgedBy: deviceId });
    }
  };
  for (const p of vaultSnapshot.projects) if (!localProjectIds.has(p.id)) add('projects', p.id);
  for (const g of vaultSnapshot.boardGroups ?? []) if (!localGroupIds.has(g.id)) add('boardGroups', g.id);
  for (const i of vaultSnapshot.items) {
    if (!localItemIds.has(i.id) && !localItemKeys.has(i.canonicalKey)) add('items', i.id, i.canonicalKey);
  }
  for (const n of vaultSnapshot.notes) if (!localNoteIds.has(n.id)) add('notes', n.id);
  return [...byKey.values()];
}

const OBSIDIAN_FILE_WRITE_CONCURRENCY = 16;

async function executeObsidianExport(
  overrideHandle?: VaultDirectoryHandle,
  overrideSubdir?: string,
  options: ObsidianExportOptions = {},
): Promise<ObsidianExportResult> {
  const handle = overrideHandle ?? await getStoredVaultHandle();
  const subdir = normalizeSubdir(overrideSubdir ?? await getObsidianSubdir());
  if (!handle) {
    await logDiagnostic('obsidian-export', 'permission-needed');
    return emptyExportResult('permission-needed', subdir);
  }

  const clientId = options.clientId ?? DEFAULT_CLIENT_ID;
  const lockOptions = {
    lockTtlMs: options.lockTtlMs ?? DEFAULT_LOCK_TTL_MS,
    maxLockWaitMs: options.maxLockWaitMs ?? DEFAULT_LOCK_WAIT_MS,
    lockRetryMs: options.lockRetryMs ?? DEFAULT_LOCK_RETRY_MS,
    lockSettleMs: options.lockSettleMs ?? DEFAULT_LOCK_SETTLE_MS,
  };

  try {
    if (await handle.queryPermission(READWRITE) !== 'granted') {
      await setLocalHandle(OBSIDIAN_PENDING_SYNC_ID, createPendingSyncToken());
      if (options.source !== 'auto') await logDiagnostic('obsidian-export', 'permission-needed');
      return emptyExportResult('permission-needed', subdir, handle.name);
    }
    if (options.onlyIfPending && !isPendingSyncToken(await getLocalHandle<string>(OBSIDIAN_PENDING_SYNC_ID))) {
      return emptyExportResult('exported', subdir, handle.name);
    }

    const rootDir = await handle.getDirectoryHandle(subdir, { create: true });
    if (!(await acquireVaultLock(rootDir, clientId, lockOptions))) {
      await logDiagnostic('obsidian-export', 'lock-busy');
      return emptyExportResult('busy', subdir, handle.name);
    }

    const acquiredAt = Date.now();
    let lockReleased = false;
    let pendingRenew: Promise<void> | undefined;
    const heartbeat = setInterval(() => {
      if (lockReleased || pendingRenew) return;
      pendingRenew = renewVaultLock(rootDir, clientId, acquiredAt, lockOptions.lockTtlMs).finally(() => { pendingRenew = undefined; });
    }, Math.max(1000, Math.floor(lockOptions.lockTtlMs / 3)));

    try {
      const now = Date.now();
      const [
        pendingTokenAtStart, loaded, localSnapshot, previousFolders, storedVaultSyncId, deviceId, localNoteBaselines,
      ] = await Promise.all([
        getLocalHandle<string>(OBSIDIAN_PENDING_SYNC_ID),
        readVaultSyncState(rootDir, now), getBoardSyncSnapshot(now), getSyncedFolderSegments(),
        getLocalHandle<string>(OBSIDIAN_VAULT_SYNC_ID), getDeviceId(), getLastSyncedNoteHashes(),
      ]);

      const alreadyPaired = Boolean(storedVaultSyncId && storedVaultSyncId === loaded.vaultSyncId);
      const bothHaveData = hasSnapshotData(countActiveSnapshot(localSnapshot)) && hasSnapshotData(countActiveSnapshot(loaded.snapshot));
      if (!alreadyPaired && bothHaveData && !options.initialSyncMode && (options.source === 'auto' || options.requireInitialChoice)) {
        return emptyExportResult('needs-initial-choice', subdir, handle.name);
      }

      // Step 1 & 2: Pull -> Merge -> Apply to local IndexedDB with origin='remote-obsidian'.
      let mergedSnapshot: BoardSyncSnapshot;
      let noteConflicts = 0;
      let obsidianEditsImported = 0;
      let replacedVaultProjects: SyncedProject[] = [];
      let effectiveVaultSyncId = loaded.vaultSyncId;

      if (options.initialSyncMode === 'local') {
        const purgeAt = Math.max(now, maxSnapshotTimestamp(loaded.snapshot) + 1);
        mergedSnapshot = {
          ...localSnapshot,
          items: localSnapshot.items.map(stripLocalOnlyItemFields),
          purges: buildLocalOverwritePurges(localSnapshot, loaded.snapshot, purgeAt, deviceId),
        };
        replacedVaultProjects = loaded.snapshot.projects;
        // Rotate vaultSyncId on destructive local-overwrites-vault so already-paired peers re-evaluate instead of resurrecting wiped data.
        if (loaded.hasStateFile) effectiveVaultSyncId = createUuid();
      } else {
        const obsidianNoteEdits = detectObsidianNoteEdits(loaded, now);
        const isVaultOnly = options.initialSyncMode === 'vault';
        const mergeResult = mergeBoardSnapshots(
          isVaultOnly ? { projects: [], boardGroups: [], items: [], notes: [], purges: [] } : localSnapshot,
          loaded.snapshot,
          isVaultOnly
            ? { obsidianNoteEdits, deviceId, now }
            : {
              preferredItemIds: new Set(loaded.snapshot.items.map(i => i.id)),
              obsidianNoteEdits, deviceId, now,
              baselineNoteHashes: alreadyPaired ? localNoteBaselines : new Map<string, string>(),
            },
        );
        mergedSnapshot = mergeResult.snapshot;
        noteConflicts = mergeResult.stats.notesConflicted;
        obsidianEditsImported = mergeResult.stats.obsidianNoteEditsApplied;
      }

      const applied = await applyRemoteBoardMerge(mergedSnapshot, { origin: 'remote-obsidian', now });
      if (applied.changed) notifyLibraryChanged();

      // Step 3: Push merged global state back to Vault (files, single root Index.md, safe folder cleanup, state file).
      const plan = planObsidianFiles(mergedSnapshot, subdir);
      const folderCache = new Map<string, VaultDirectoryHandle>();
      let foldersCreated = 0;
      let folderRenamedOnDisk = false;

      // Resolve case-only board renames on case-insensitive filesystems (APFS/NTFS) via two-step temp directory
      // rename so subsequent syncs converge to 0 moves instead of infinite delete/rewrite churn.
      const diskFolderByLower = new Map<string, string>();
      const exactDiskFolders = new Set<string>();
      for await (const [name, entry] of rootDir.entries()) {
        if (entry.kind === 'directory' && !name.startsWith('.')) {
          diskFolderByLower.set(name.toLocaleLowerCase(), name);
          exactDiskFolders.add(name);
        }
      }
      const remappedSegments = new Map<string, string>();
      for (const folder of plan.folders) {
        const onDisk = diskFolderByLower.get(folder.folderSegment.toLocaleLowerCase());
        if (!onDisk || onDisk === folder.folderSegment || exactDiskFolders.has(folder.folderSegment)) continue;
        // Probe if FS treats old & new casing as the same directory (case-insensitive FS).
        const probe = await rootDir.getDirectoryHandle(folder.folderSegment).catch(() => undefined);
        if (!probe) continue;
        const renamedDir = await renameCaseOnlyVaultFolder(rootDir, onDisk, folder.folderSegment);
        if (renamedDir) {
          folderCache.set(folder.folderSegment, renamedDir);
          folderRenamedOnDisk = true;
          for (const scanned of loaded.scan.files) {
            if (scanned.folderSegment === onDisk) {
              scanned.folderSegment = folder.folderSegment;
              scanned.relPath = `${folder.folderSegment}${scanned.relPath.slice(onDisk.length)}`;
              if (scanned.relPath === `${folder.folderSegment}/${scanned.fileName}`) scanned.parentDir = renamedDir;
            }
          }
        } else {
          // If OS lock prevents directory rename, adopt on-disk casing for this run to avoid infinite churn.
          remappedSegments.set(folder.folderSegment, onDisk);
        }
      }

      const getProjectDir = async (segment: string): Promise<VaultDirectoryHandle> => {
        const effective = remappedSegments.get(segment) ?? segment;
        const cached = folderCache.get(effective);
        if (cached) return cached;
        const dir = await rootDir.getDirectoryHandle(effective).catch(async () => {
          foldersCreated++;
          return rootDir.getDirectoryHandle(effective, { create: true });
        });
        folderCache.set(effective, dir);
        return dir;
      };
      for (const folder of plan.folders) await getProjectDir(folder.folderSegment);

      let created = 0;
      let updated = 0;
      let moved = 0;
      let unchanged = 0;

      interface PreparedPlannedItem {
        planned: (typeof plan.items)[number];
        effectiveFolder: string;
        effectiveRelPath: string;
        exactMatch?: ScannedVaultFile;
        primaryTracked?: ScannedVaultFile;
        redundant: ScannedVaultFile[];
        caseCollisions: ScannedVaultFile[];
        otherDuplicates: ScannedVaultFile[];
        isMove: boolean;
      }

      const migratingItems: PreparedPlannedItem[] = [];
      const simpleItems: PreparedPlannedItem[] = [];
      for (const planned of plan.items) {
        const effectiveFolder = remappedSegments.get(planned.folderSegment) ?? planned.folderSegment;
        const effectiveRelPath = `${effectiveFolder}/${planned.fileName}`;
        const matchedMap = new Map<string, ScannedVaultFile>();
        for (const c of [...(loaded.scan.byId.get(planned.item.id) ?? []), ...(loaded.scan.byCanonicalKey.get(planned.item.canonicalKey) ?? [])]) {
          if (!matchedMap.has(c.relPath)) matchedMap.set(c.relPath, c);
        }
        const matchedCandidates = [...matchedMap.values()];
        const exactMatch = matchedMap.get(effectiveRelPath);
        const primaryTracked = exactMatch ?? matchedCandidates[0];
        const redundant = matchedCandidates.filter(c => c.relPath !== effectiveRelPath);
        const plannedLower = effectiveRelPath.toLocaleLowerCase();
        const caseCollisions = redundant.filter(c => c.relPath.toLocaleLowerCase() === plannedLower);
        const otherDuplicates = redundant.filter(c => c.relPath.toLocaleLowerCase() !== plannedLower);
        const isMove = primaryTracked !== undefined && !exactMatch;
        const prepared: PreparedPlannedItem = {
          planned, effectiveFolder, effectiveRelPath, exactMatch, primaryTracked,
          redundant, caseCollisions, otherDuplicates, isMove,
        };
        if (isMove || redundant.length > 0) migratingItems.push(prepared);
        else simpleItems.push(prepared);
      }

      const processPlannedItem = async (entry: PreparedPlannedItem) => {
        const { planned, effectiveFolder, exactMatch, primaryTracked, redundant, caseCollisions, otherDuplicates, isMove } = entry;
        const projectDir = await getProjectDir(effectiveFolder);
        // Reuse exactMatch.content already scanned under the Vault lock to avoid doubling disk reads.
        const targetContent = exactMatch ? exactMatch.content : await readTextIfExists(projectDir, planned.fileName);
        let baseContent = isMove ? (primaryTracked?.content ?? targetContent) : (targetContent ?? primaryTracked?.content);
        if (isMove && targetContent !== undefined && baseContent !== undefined && targetContent !== baseContent) {
          baseContent = combineOutsideUserContent(baseContent, targetContent);
        }
        for (const dup of redundant) {
          if (dup !== primaryTracked && baseContent !== undefined) baseContent = combineOutsideUserContent(baseContent, dup.content);
        }

        const mergedContent = mergeManagedMarkdown(baseContent, planned.rendered);
        const hasCaseCollision = caseCollisions.length > 0;
        const needsWrite = hasCaseCollision || (targetContent === undefined ? true : normalizeEol(targetContent) !== mergedContent);
        // Remove case-only colliding names first so case-insensitive FS (APFS/NTFS) doesn't delete the new file.
        const removedCase = hasCaseCollision ? await removeDuplicateVaultFiles(caseCollisions) : false;
        if (needsWrite) await writeTextFile(projectDir, planned.fileName, mergedContent);
        const removedDuplicate = removedCase || await removeDuplicateVaultFiles(otherDuplicates);

        if (isMove) moved++;
        else if (baseContent === undefined) created++;
        else if (needsWrite || removedDuplicate) updated++;
        else unchanged++;
      };

      // Run moves/duplicate cleanups sequentially first to avoid rename-swap collisions, then parallelize disjoint writes.
      for (const entry of migratingItems) await processPlannedItem(entry);
      await runWithConcurrency(simpleItems, OBSIDIAN_FILE_WRITE_CONCURRENCY, processPlannedItem);

      // Generate ONLY a single root Index.md strictly from the merged global state.
      const existingIndex = await readTextIfExists(rootDir, plan.rootIndex.fileName);
      const mergedIndex = mergeManagedMarkdown(existingIndex, plan.rootIndex.rendered);
      const indexUnchanged = existingIndex !== undefined && normalizeEol(existingIndex) === mergedIndex;
      if (!indexUnchanged) await writeTextFile(rootDir, plan.rootIndex.fileName, mergedIndex);
      const indexesWritten = indexUnchanged ? 0 : 1;

      await cleanupStaleBoardFolders(
        rootDir, plan.folders,
        [...mergedSnapshot.projects.filter(p => p.deletedAt !== null || p.archivedAt !== null), ...replacedVaultProjects],
        previousFolders,
      );

      // Write authoritative .dotmark-sync-state.json only when state semantically changed or conflict copies absorbed.
      let stateChanged = !loaded.mainStateFile || effectiveVaultSyncId !== loaded.vaultSyncId
        || loaded.conflictFileNames.length > 0 || folderRenamedOnDisk
        || created > 0 || updated > 0 || moved > 0 || foldersCreated > 0 || indexesWritten > 0 || applied.changed;
      if (!stateChanged && loaded.mainStateFile) {
        const candidateForCompare = serializeSyncStateFile(
          effectiveVaultSyncId, mergedSnapshot, loaded.stateUpdatedAt, loaded.stateUpdatedBy || deviceId,
        );
        const candidateJson = JSON.stringify(candidateForCompare, null, 2);
        if (loaded.mainStateRaw !== candidateJson) {
          stateChanged = stateBodySignature(loaded.mainStateFile) !== stateBodySignature(parseObsidianSyncStateFile(candidateJson));
        }
      }

      const stateUpdatedAt = stateChanged ? Math.max(Date.now(), loaded.stateUpdatedAt + 1) : loaded.stateUpdatedAt;
      if (stateChanged) {
        await writeTextFile(rootDir, OBSIDIAN_STATE_FILE, JSON.stringify(
          serializeSyncStateFile(effectiveVaultSyncId, mergedSnapshot, stateUpdatedAt, deviceId), null, 2,
        ));
      }

      let conflictFilesAbsorbed = 0;
      for (const name of loaded.conflictFileNames) if (await tryRemoveEntry(rootDir, name)) conflictFilesAbsorbed++;

      const stateFileMeta = await rootDir.getFileHandle(OBSIDIAN_STATE_FILE).then(fh => fh.getFile()).catch(() => undefined);
      const lastSync: ObsidianLastSync = {
        at: Date.now(), vaultName: handle.name, subdir, created, updated, moved, unchanged, foldersCreated,
        vaultSyncId: effectiveVaultSyncId, stateUpdatedAt,
        ...(typeof stateFileMeta?.lastModified === 'number' ? { stateFileMtime: stateFileMeta.lastModified } : {}),
        ...(typeof stateFileMeta?.size === 'number' ? { stateFileSize: stateFileMeta.size } : {}),
      };
      const nextLocalNoteHashes = Object.fromEntries(
        mergedSnapshot.notes.map(n => [n.itemId, hashNoteContent(n.deletedAt === null ? n.handwrittenMd : '')]),
      );
      const clearPendingIfUnchanged = async () => {
        const currentPending = await getLocalHandle<string>(OBSIDIAN_PENDING_SYNC_ID);
        if (currentPending === pendingTokenAtStart) await deleteLocalHandle(OBSIDIAN_PENDING_SYNC_ID);
      };
      await Promise.all([
        writeJsonLocalHandle(OBSIDIAN_LAST_SYNC_ID, lastSync),
        setLocalHandle(OBSIDIAN_VAULT_SYNC_ID, effectiveVaultSyncId),
        writeJsonLocalHandle(OBSIDIAN_SYNCED_FOLDERS_ID, plan.folders.map(f => remappedSegments.get(f.folderSegment) ?? f.folderSegment)),
        writeJsonLocalHandle(OBSIDIAN_LAST_NOTE_HASHES_ID, nextLocalNoteHashes),
        clearPendingIfUnchanged(),
        logDiagnostic('obsidian-export', options.source === 'auto' ? 'auto-synced' : 'exported'),
      ]);

      return {
        status: 'exported', vaultName: handle.name, subdir, created, updated, moved, unchanged, foldersCreated,
        indexesWritten, indexesUnchanged: indexUnchanged ? 1 : 0,
        pulledProjects: applied.projectsWritten, pulledItems: applied.itemsWritten, pulledNotes: applied.notesWritten,
        purgedLocal: applied.itemsDeleted + applied.projectsDeleted + applied.notesDeleted,
        noteConflicts, conflictFilesAbsorbed, obsidianEditsImported,
      };
    } finally {
      lockReleased = true;
      clearInterval(heartbeat);
      await pendingRenew;
      await releaseVaultLock(rootDir, clientId);
    }
  } catch (error) {
    await logDiagnostic('obsidian-export', 'failed');
    throw error;
  }
}

export function exportToObsidianDirectory(
  overrideHandle?: VaultDirectoryHandle,
  overrideSubdir?: string,
  options: ObsidianExportOptions = {},
): Promise<ObsidianExportResult> {
  if (options.clientId) return executeObsidianExport(overrideHandle, overrideSubdir, options);
  return withBrowserSyncLock(() => executeObsidianExport(overrideHandle, overrideSubdir, options));
}

export const runInitialObsidianSync = (
  mode: ObsidianInitialSyncMode,
  overrideHandle?: VaultDirectoryHandle,
  overrideSubdir?: string,
  options: Omit<ObsidianExportOptions, 'initialSyncMode' | 'requireInitialChoice'> = {},
): Promise<ObsidianExportResult> =>
  exportToObsidianDirectory(overrideHandle, overrideSubdir, { ...options, source: 'manual', initialSyncMode: mode, requireInitialChoice: false });

// Lightweight read-only change detector for active periodic polling & focus checks (zero writes if unchanged).
export async function hasObsidianVaultChanged(overrideHandle?: VaultDirectoryHandle, overrideSubdir?: string): Promise<boolean> {
  const handle = overrideHandle ?? await getStoredVaultHandle();
  if (!handle) return false;
  try {
    if (await handle.queryPermission(READWRITE) !== 'granted') return false;
    const [subdir, lastSync, storedVaultSyncId, pendingFlag] = await Promise.all([
      overrideSubdir ? Promise.resolve(normalizeSubdir(overrideSubdir)) : getObsidianSubdir(),
      getLastObsidianSync(), getLocalHandle<string>(OBSIDIAN_VAULT_SYNC_ID), getLocalHandle<string>(OBSIDIAN_PENDING_SYNC_ID),
    ]);
    if (isPendingSyncToken(pendingFlag)) return true;
    const rootDir = await handle.getDirectoryHandle(subdir).catch(() => undefined);
    if (!rootDir) return false;

    let stateFileUpdatedAt = 0;
    let stateVaultSyncId = '';
    let stateMtimeNewer = false;
    let stateUnchangedByMtime = false;
    for await (const [name, entry] of rootDir.entries()) {
      if (entry.kind !== 'file') continue;
      if (isSyncStateConflictFileName(name)) return true;
      if (name === OBSIDIAN_STATE_FILE) {
        const fileObj = await entry.getFile();
        const hasMtime = typeof fileObj.lastModified === 'number';
        const hasSize = typeof fileObj.size === 'number';
        const mtimeUnchanged = Boolean(
          hasMtime && lastSync && (
            lastSync.stateFileMtime !== undefined
              ? fileObj.lastModified === lastSync.stateFileMtime
              : fileObj.lastModified! <= lastSync.at
          ),
        );
        const sizeUnchanged = hasSize
          ? (lastSync?.stateFileSize !== undefined && fileObj.size === lastSync.stateFileSize)
          : true;
        stateMtimeNewer = Boolean(lastSync && hasMtime && fileObj.lastModified! > lastSync.at);
        if (
          mtimeUnchanged && sizeUnchanged && lastSync && lastSync.stateUpdatedAt !== undefined
          && storedVaultSyncId && lastSync.vaultSyncId === storedVaultSyncId
        ) {
          // Fast path: state file mtime & size exactly match our last sync, skip multi-MB JSON read & parse.
          stateUnchangedByMtime = true;
          stateVaultSyncId = storedVaultSyncId;
          stateFileUpdatedAt = lastSync.stateUpdatedAt;
        } else {
          const parsed = parseObsidianSyncStateFile(await fileObj.text());
          if (parsed) { stateFileUpdatedAt = parsed.updatedAt; stateVaultSyncId = parsed.vaultSyncId; }
        }
      }
    }
    if (!stateVaultSyncId || (storedVaultSyncId && storedVaultSyncId !== stateVaultSyncId)) return false;
    if (!stateUnchangedByMtime && (stateMtimeNewer || !lastSync || lastSync.stateUpdatedAt === undefined || stateFileUpdatedAt !== lastSync.stateUpdatedAt)) {
      return true;
    }
    if (!lastSync) return true;
    return hasNewerMarkdownMtime(rootDir, lastSync.at);
  } catch {
    return false;
  }
}

interface AutoSyncOptions { delayMs?: number; handle?: VaultDirectoryHandle; subdir?: string; onlyIfPending?: boolean }
interface InitObsidianAutoSyncOptions {
  delayMs?: number; handle?: VaultDirectoryHandle; subdir?: string;
  pullCooldownMs?: number; pollIntervalMs?: number; enableAutoPull?: boolean;
}

let autoSyncBusyRetries = 0;
let autoSyncGeneration = 0;
let busyRetryTimer: ReturnType<typeof setTimeout> | undefined;
let lastAutoPullCheckAt = 0;

function clearBusyRetryTimer(): void {
  if (busyRetryTimer !== undefined) { clearTimeout(busyRetryTimer); busyRetryTimer = undefined; }
}

const autoSyncScheduler = createSyncScheduler<ObsidianExportResult, AutoSyncOptions>({
  defaultDelayMs: DEFAULT_AUTO_SYNC_DELAY_MS,
  mergeOptions: (pending, incoming) => ({
    ...pending, ...incoming,
    handle: incoming.handle ?? pending.handle,
    subdir: incoming.subdir ?? pending.subdir,
    onlyIfPending: incoming.onlyIfPending === false || pending.onlyIfPending === false
      ? false : (incoming.onlyIfPending ?? pending.onlyIfPending),
  }),
  async run(currentOpts) {
    const runGeneration = autoSyncGeneration;
    const handle = currentOpts.handle ?? await getStoredVaultHandle();
    if (!handle || runGeneration !== autoSyncGeneration) return undefined;
    const result = await exportToObsidianDirectory(handle, currentOpts.subdir, { source: 'auto', onlyIfPending: currentOpts.onlyIfPending });
    if (runGeneration !== autoSyncGeneration) return undefined;
    lastAutoPullCheckAt = Date.now();
    if (result.status === 'busy' && autoSyncBusyRetries < MAX_BUSY_RETRIES) {
      autoSyncBusyRetries++;
      clearBusyRetryTimer();
      busyRetryTimer = setTimeout(() => {
        busyRetryTimer = undefined;
        if (runGeneration === autoSyncGeneration) autoSyncScheduler.schedule({ ...currentOpts, delayMs: 0 });
      }, 500 * autoSyncBusyRetries);
    } else if (result.status === 'exported') {
      autoSyncBusyRetries = 0;
    }
    return result;
  },
});

export function scheduleObsidianAutoSync(options: AutoSyncOptions = {}): void {
  clearBusyRetryTimer();
  autoSyncScheduler.schedule(options);
}

export const flushObsidianAutoSync = (): Promise<ObsidianExportResult | undefined> => autoSyncScheduler.flush();

export function resetObsidianAutoSyncState(): void {
  autoSyncGeneration++;
  clearBusyRetryTimer();
  autoSyncBusyRetries = 0;
  lastAutoPullCheckAt = 0;
  autoSyncScheduler.reset();
}

export function initObsidianAutoSync(context: 'background' | 'window', options: InitObsidianAutoSyncOptions = {}): () => void {
  const pullCooldownMs = options.pullCooldownMs ?? DEFAULT_PULL_COOLDOWN_MS;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const enableAutoPull = options.enableAutoPull ?? true;
  let disposed = false;

  const schedule = (delayMs: number, onlyIfPending: boolean) => {
    if (!disposed) scheduleObsidianAutoSync({ delayMs, handle: options.handle, subdir: options.subdir, onlyIfPending });
  };

  const unsubscribeMutation = onLibraryMutated(origin => {
    // Strict anti-loop guard: changes pulled from Obsidian never re-trigger an Obsidian export.
    if (origin === 'remote-obsidian') return;
    if (context === 'window' && !options.handle) {
      void hasLocalHandle(OBSIDIAN_HANDLE_ID).then(connected => {
        if (!disposed && connected) return setLocalHandle(OBSIDIAN_PENDING_SYNC_ID, createPendingSyncToken());
      }).catch(() => {});
    }
    schedule(options.delayMs ?? DEFAULT_AUTO_SYNC_DELAY_MS, false);
  });

  const onMessage = (message: unknown, sender: chrome.runtime.MessageSender) => {
    if (context === 'window' && sender.id === globalThis.chrome?.runtime?.id && asRecord(message)?.type === OBSIDIAN_SYNC_MESSAGE) {
      schedule(options.delayMs ?? 120, true);
    }
  };

  const triggerPullCheck = (respectCooldown: boolean) => {
    if (disposed || context !== 'window' || !enableAutoPull) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    const now = Date.now();
    if (respectCooldown && now - lastAutoPullCheckAt < pullCooldownMs) return;
    lastAutoPullCheckAt = now;
    void hasObsidianVaultChanged(options.handle, options.subdir).then(changed => {
      if (changed) schedule(options.delayMs ?? 120, false);
    }).catch(() => {});
  };

  const onFocus = () => { triggerPullCheck(true); };
  const onVisibilityChange = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') triggerPullCheck(true);
  };

  const cleanups: Array<() => void> = [unsubscribeMutation];
  if (context === 'window') {
    globalThis.chrome?.runtime?.onMessage?.addListener(onMessage);
    cleanups.push(() => globalThis.chrome?.runtime?.onMessage?.removeListener(onMessage));
    void getLocalHandle<string>(OBSIDIAN_PENDING_SYNC_ID).then(pending => {
      if (isPendingSyncToken(pending)) schedule(options.delayMs ?? 150, true);
    }).catch(() => {});
    if (enableAutoPull) {
      globalThis.addEventListener?.('focus', onFocus);
      cleanups.push(() => globalThis.removeEventListener?.('focus', onFocus));
      if (typeof document !== 'undefined') {
        document.addEventListener?.('visibilitychange', onVisibilityChange);
        cleanups.push(() => document.removeEventListener?.('visibilitychange', onVisibilityChange));
      }
      if (pollIntervalMs > 0) {
        const pollTimer = setInterval(() => { triggerPullCheck(false); }, pollIntervalMs);
        cleanups.push(() => clearInterval(pollTimer));
      }
    }
  }
  return () => { disposed = true; for (const fn of cleanups) fn(); };
}

async function buildObsidianZipEntries(overrideSubdir?: string): Promise<ZipEntry[]> {
  const [snapshot, subdir] = await Promise.all([
    listActiveLibrarySnapshot(),
    overrideSubdir ? Promise.resolve(normalizeSubdir(overrideSubdir)) : getObsidianSubdir(),
  ]);
  const plan = planObsidianFiles(snapshot, subdir);
  return [
    { path: `${subdir}/${plan.rootIndex.fileName}`, content: composeManagedMarkdown(plan.rootIndex.rendered) },
    ...plan.folders.filter(f => f.entries.length === 0)
      .map(f => ({ path: `${subdir}/${f.folderSegment}/`, content: new Uint8Array(0) })),
    ...plan.items.map(item => ({ path: `${subdir}/${item.relPath}`, content: composeManagedMarkdown(item.rendered) })),
  ];
}

export async function exportObsidianZip(overrideSubdir?: string): Promise<{ blob: Blob; fileCount: number; subdir: string }> {
  try {
    const subdir = normalizeSubdir(overrideSubdir ?? await getObsidianSubdir());
    const entries = await buildObsidianZipEntries(subdir);
    await logDiagnostic('obsidian-export', 'zip-exported');
    return { blob: new Blob([createZip(entries)], { type: 'application/zip' }), fileCount: entries.filter(e => !e.path.endsWith('/')).length, subdir };
  } catch (error) {
    await logDiagnostic('obsidian-export', 'failed');
    throw error;
  }
}

export function buildObsidianOpenUri(options: { file: string; vault?: string }): string {
  const vault = options.vault?.trim();
  const query = vault ? `vault=${encodeURIComponent(vault)}&file=${encodeURIComponent(options.file)}`
    : `file=${encodeURIComponent(options.file)}`;
  return `obsidian://open?${query}`;
}

export function buildObsidianNewUri(options: { file: string; content: string; vault?: string }): string {
  const params = new URLSearchParams();
  if (options.vault) params.set('vault', options.vault);
  params.set('file', options.file);
  params.set('content', options.content);
  return `obsidian://new?${params.toString()}`;
}
