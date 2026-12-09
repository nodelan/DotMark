import {
  applyRemoteBoardMerge, deleteLocalHandle, exportLibraryData, getBoardSyncSnapshot, getDeviceId, getLocalHandle,
  hasLocalHandle, listActiveLibrarySnapshot, logDiagnostic, onLibraryMutated, readJsonLocalHandle, setLocalHandle,
  webUrl, writeJsonLocalHandle,
} from '../db/library';
import { hashNoteContent, mergeBoardSnapshots, stripLocalOnlyItemFields } from './board-merge';
import {
  combineOutsideUserContent, composeManagedMarkdown, mergeManagedMarkdown, normalizeSubdir, planObsidianFiles,
} from './obsidian-markdown';
import {
  acquireVaultLock, cleanupStaleBoardFolders, detectObsidianNoteEdits, isSyncStateConflictFileName,
  OBSIDIAN_STATE_FILE, parseObsidianSyncStateFile, readTextIfExists, readVaultSyncState, releaseVaultLock,
  renewVaultLock, scanObsidianSubdir, serializeSyncStateFile, writeTextFile,
  type ScannedVaultFile, type VaultDirectoryHandle,
} from './obsidian-vault-fs';
import {
  asNumber, asRecord, asString, createAsyncMutex, createSyncScheduler, createUuid, withWebLock,
} from './shared';
import { buildDotMarkJson } from './transfer';
import type {
  BoardSyncSnapshot, DotMarkJsonSnapshot, ObsidianExportResult, ObsidianInitialSyncContext,
  ObsidianInitialSyncMode, ObsidianLastSync, SyncedProject,
} from './types';
import { createZip, type ZipEntry } from './zip';

export {
  ARCHIVE_FOLDER_NAME, combineOutsideUserContent, composeManagedMarkdown, DEFAULT_OBSIDIAN_SUBDIR, extractDotMarkId,
  extractManagedSections, hasUserContentOutsideManagedBlock, MANAGED_END, MANAGED_START, mergeManagedMarkdown,
  normalizeSubdir, OBSIDIAN_INDEX_FILE, parseMarkdownFrontmatter, planObsidianFiles, renderItemMarkdown,
  renderRootIndexMarkdown, safeVaultSegment, UNSORTED_FOLDER_NAME,
  type ManagedSections, type ObsidianFilePlan, type PlannedObsidianFolder, type PlannedObsidianFolderEntry,
  type PlannedObsidianItem, type PlannedObsidianRootIndex, type RenderedMarkdown,
} from './obsidian-markdown';

export {
  acquireVaultLock, bootstrapLegacyVaultSnapshot, cleanupStaleBoardFolders, detectObsidianNoteEdits,
  isSyncStateConflictFileName, OBSIDIAN_LOCK_FILE, OBSIDIAN_LOCK_PREFIX, OBSIDIAN_STATE_FILE,
  parseObsidianSyncStateFile, readTextIfExists, readVaultSyncState, releaseVaultLock, renewVaultLock,
  scanObsidianSubdir, serializeSyncStateFile, writeTextFile,
  type LoadedVaultState, type ScannedVaultFile, type VaultDirectoryHandle, type VaultFileHandle,
  type VaultFileWriter, type VaultLockOptions, type VaultScanResult,
} from './obsidian-vault-fs';

export const OBSIDIAN_HANDLE_ID = 'obsidian-vault';
export const OBSIDIAN_SUBDIR_ID = 'obsidian-subdir';
export const OBSIDIAN_LAST_SYNC_ID = 'obsidian-last-sync';
export const OBSIDIAN_PENDING_SYNC_ID = 'obsidian-sync-pending';
export const OBSIDIAN_SYNCED_FOLDERS_ID = 'obsidian-synced-folders';
export const OBSIDIAN_LAST_NOTE_HASHES_ID = 'obsidian-last-note-hashes';
export const OBSIDIAN_VAULT_SYNC_ID = 'obsidian-vault-sync-id';
export const OBSIDIAN_PRE_SYNC_SAFETY_BACKUP_ID = 'obsidian-pre-sync-safety-backup';
export const OBSIDIAN_SYNC_MESSAGE = 'DOTMARK_OBSIDIAN_SYNC_TRIGGER';

const OBSIDIAN_SYNC_WEB_LOCK = 'dotmark:obsidian-sync';
const DEFAULT_LOCK_TTL_MS = 30_000;
const DEFAULT_LOCK_WAIT_MS = 8_000;
const DEFAULT_LOCK_RETRY_MS = 120;
const DEFAULT_LOCK_SETTLE_MS = 35;
const DEFAULT_AUTO_SYNC_DELAY_MS = 350;
const DEFAULT_PULL_COOLDOWN_MS = 10_000;
const DEFAULT_POLL_INTERVAL_MS = 60_000;
const MAX_BUSY_RETRIES = 4;

export interface ObsidianVaultState {
  supported: boolean;
  connected: boolean;
  vaultName?: string;
  permission?: PermissionState;
  subdir: string;
  lastSync?: ObsidianLastSync;
  pendingSync?: boolean;
  vaultSyncId?: string;
}

export interface ObsidianExportOptions {
  clientId?: string;
  lockTtlMs?: number;
  maxLockWaitMs?: number;
  lockRetryMs?: number;
  lockSettleMs?: number;
  source?: 'manual' | 'auto';
  onlyIfPending?: boolean;
  initialSyncMode?: ObsidianInitialSyncMode;
  requireInitialChoice?: boolean;
}

const READWRITE = { mode: 'readwrite' } as const;

type DirectoryPickerWindow = typeof globalThis & {
  showDirectoryPicker?: (options: typeof READWRITE) => Promise<VaultDirectoryHandle>;
};

const DEFAULT_CLIENT_ID = createUuid();

// Layer 1: In-process async mutex chain + browser-wide Web Locks API serialization.
const withInProcessSyncLock = createAsyncMutex();

function withBrowserSyncLock<T>(task: () => Promise<T>): Promise<T> {
  return withInProcessSyncLock(() => withWebLock(OBSIDIAN_SYNC_WEB_LOCK, task));
}

export function supportsDirectoryPicker(): boolean {
  return typeof (globalThis as DirectoryPickerWindow).showDirectoryPicker === 'function';
}

export async function getObsidianSubdir(): Promise<string> {
  const stored = await getLocalHandle<string>(OBSIDIAN_SUBDIR_ID);
  return normalizeSubdir(stored);
}

export async function saveObsidianSubdir(subdir: string): Promise<string> {
  const normalized = normalizeSubdir(subdir);
  await setLocalHandle(OBSIDIAN_SUBDIR_ID, normalized);
  return normalized;
}

export async function getStoredVaultHandle(): Promise<VaultDirectoryHandle | undefined> {
  const value = await getLocalHandle<FileSystemDirectoryHandle | string>(OBSIDIAN_HANDLE_ID);
  if (!value || typeof value === 'string') return undefined;
  return value as unknown as VaultDirectoryHandle;
}

export async function getLastObsidianSync(): Promise<ObsidianLastSync | undefined> {
  const parsed = asRecord(await readJsonLocalHandle<unknown>(OBSIDIAN_LAST_SYNC_ID));
  if (!parsed) return undefined;
  const at = asNumber(parsed.at);
  const subdir = asString(parsed.subdir);
  if (at === undefined || subdir === undefined) return undefined;
  const vaultSyncId = asString(parsed.vaultSyncId);
  const stateUpdatedAt = asNumber(parsed.stateUpdatedAt);
  return {
    at,
    vaultName: asString(parsed.vaultName) ?? '',
    subdir,
    created: asNumber(parsed.created) ?? 0,
    updated: asNumber(parsed.updated) ?? 0,
    moved: asNumber(parsed.moved) ?? 0,
    unchanged: asNumber(parsed.unchanged) ?? 0,
    foldersCreated: asNumber(parsed.foldersCreated) ?? 0,
    ...(vaultSyncId !== undefined ? { vaultSyncId } : {}),
    ...(stateUpdatedAt !== undefined ? { stateUpdatedAt } : {}),
  };
}

export async function getObsidianVaultState(): Promise<ObsidianVaultState> {
  const [handle, subdir, lastSync, pendingFlag, vaultSyncId] = await Promise.all([
    getStoredVaultHandle(),
    getObsidianSubdir(),
    getLastObsidianSync(),
    getLocalHandle<string>(OBSIDIAN_PENDING_SYNC_ID),
    getLocalHandle<string>(OBSIDIAN_VAULT_SYNC_ID),
  ]);
  const supported = supportsDirectoryPicker();
  const pendingSync = pendingFlag === '1';
  if (!handle) return { supported, connected: false, subdir, lastSync, pendingSync: false };
  try {
    const permission = await handle.queryPermission(READWRITE);
    return {
      supported, connected: true, vaultName: handle.name, permission, subdir, lastSync, pendingSync,
      ...(vaultSyncId ? { vaultSyncId } : {}),
    };
  } catch {
    return {
      supported, connected: true, vaultName: handle.name, permission: 'prompt', subdir, lastSync, pendingSync,
      ...(vaultSyncId ? { vaultSyncId } : {}),
    };
  }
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
    handle.queryPermission(READWRITE),
    getObsidianSubdir(),
    getLastObsidianSync(),
  ]);
  return { supported: true, connected: true, vaultName: handle.name, permission, subdir, lastSync, pendingSync: false };
}

export async function reauthorizeObsidianVault(): Promise<ObsidianVaultState> {
  const [handle, subdir, lastSync, vaultSyncId] = await Promise.all([
    getStoredVaultHandle(),
    getObsidianSubdir(),
    getLastObsidianSync(),
    getLocalHandle<string>(OBSIDIAN_VAULT_SYNC_ID),
  ]);
  if (!handle) return { supported: supportsDirectoryPicker(), connected: false, subdir, lastSync };
  const permission = await handle.requestPermission(READWRITE);
  return {
    supported: supportsDirectoryPicker(),
    connected: true,
    vaultName: handle.name,
    permission,
    subdir,
    lastSync,
    pendingSync: permission !== 'granted',
    ...(vaultSyncId ? { vaultSyncId } : {}),
  };
}

export async function disconnectObsidianVault(): Promise<void> {
  await Promise.all([
    deleteLocalHandle(OBSIDIAN_HANDLE_ID),
    deleteLocalHandle(OBSIDIAN_PENDING_SYNC_ID),
    deleteLocalHandle(OBSIDIAN_SYNCED_FOLDERS_ID),
    deleteLocalHandle(OBSIDIAN_LAST_NOTE_HASHES_ID),
    deleteLocalHandle(OBSIDIAN_VAULT_SYNC_ID),
  ]);
}

function countActiveSnapshot(snapshot: BoardSyncSnapshot): { projects: number; items: number; notes: number } {
  const activeProjects = snapshot.projects.filter(p => p.deletedAt === null && p.archivedAt === null);
  const activeItems = snapshot.items.filter(i => i.deletedAt === null);
  const itemIds = new Set(activeItems.map(i => i.id));
  const activeNotes = snapshot.notes.filter(
    n => n.deletedAt === null && itemIds.has(n.itemId) && Boolean(n.handwrittenMd.trim() || n.aiSummaryMd.trim()),
  );
  return {
    projects: activeProjects.length,
    items: activeItems.length,
    notes: activeNotes.length,
  };
}

function hasSnapshotData(counts: { projects: number; items: number; notes: number }): boolean {
  return counts.projects > 0 || counts.items > 0 || counts.notes > 0;
}

async function getSyncedFolderSegments(): Promise<string[]> {
  const parsed = await readJsonLocalHandle<unknown>(OBSIDIAN_SYNCED_FOLDERS_ID);
  return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === 'string') : [];
}

async function getLastSyncedNoteHashes(): Promise<Map<string, string>> {
  const parsed = asRecord(await readJsonLocalHandle<unknown>(OBSIDIAN_LAST_NOTE_HASHES_ID));
  if (!parsed) return new Map();
  const map = new Map<string, string>();
  for (const [k, v] of Object.entries(parsed)) {
    if (typeof v === 'string' && v) map.set(k, v);
  }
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
    getBoardSyncSnapshot(now),
    getLocalHandle<string>(OBSIDIAN_VAULT_SYNC_ID),
  ]);
  const localCounts = countActiveSnapshot(localSnapshot);

  let rootDir: VaultDirectoryHandle | undefined;
  try {
    rootDir = await handle.getDirectoryHandle(subdir);
  } catch {
    rootDir = undefined;
  }

  if (!rootDir) {
    return {
      vaultName: handle.name,
      subdir,
      vaultSyncId: createUuid(),
      isLegacyVault: false,
      needsChoice: false,
      localCounts,
      vaultCounts: { projects: 0, items: 0, notes: 0 },
      vaultSnapshot: { projects: [], items: [], notes: [], purges: [] },
      conflictFilesFound: 0,
    };
  }

  const loaded = await readVaultSyncState(rootDir, now);
  const vaultCounts = countActiveSnapshot(loaded.snapshot);
  const alreadyPaired = Boolean(storedVaultSyncId && storedVaultSyncId === loaded.vaultSyncId);
  const needsChoice = !alreadyPaired && hasSnapshotData(localCounts) && hasSnapshotData(vaultCounts);

  return {
    vaultName: handle.name,
    subdir,
    vaultSyncId: loaded.vaultSyncId,
    isLegacyVault: loaded.isLegacyVault,
    needsChoice,
    localCounts,
    vaultCounts,
    vaultSnapshot: loaded.snapshot,
    conflictFilesFound: loaded.conflictFileNames.length,
  };
}

export async function buildPreObsidianSyncBackup(
  mode: 'vault' | 'local',
  context: ObsidianInitialSyncContext,
): Promise<{ snapshot: DotMarkJsonSnapshot; json: string; itemCount: number; projectCount: number; noteCount: number }> {
  let snapshot: DotMarkJsonSnapshot;
  if (mode === 'vault') {
    // Vault will overwrite local: back up local IndexedDB boards, pages, notes & preferences.
    const data = await exportLibraryData({ includePreferences: true, includeNotes: true });
    snapshot = buildDotMarkJson(data);
  } else {
    // Local will overwrite Vault: back up Vault's current boards, pages & notes (no local-only fields).
    const activeProjects = context.vaultSnapshot.projects.filter(p => p.deletedAt === null);
    const activeItems = context.vaultSnapshot.items.filter(i => i.deletedAt === null);
    const itemIds = new Set(activeItems.map(i => i.id));
    const activeNotes = context.vaultSnapshot.notes.filter(n => n.deletedAt === null && itemIds.has(n.itemId));
    snapshot = buildDotMarkJson({
      projects: activeProjects.map(p => ({
        id: p.id,
        name: p.name,
        description: p.description,
        icon: p.icon,
        pinned: p.pinned,
        sortOrder: p.sortOrder,
        archivedAt: p.archivedAt,
        createdAt: p.createdAt,
        updatedAt: p.updatedAt,
      })),
      items: activeItems.map(item => ({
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
        readState: item.readState,
        readAt: item.readAt,
        sortOrder: item.sortOrder,
        savedAt: item.savedAt,
        archivedAt: item.archivedAt,
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
      })),
      notes: activeNotes.map(note => ({
        id: note.id,
        itemId: note.itemId,
        sourceUrl: note.sourceUrl,
        handwrittenMd: note.handwrittenMd,
        aiSummaryMd: note.aiSummaryMd,
        displayMode: note.displayMode,
        anchors: note.anchors,
        createdAt: note.createdAt,
        updatedAt: note.updatedAt,
      })),
    });
  }
  const json = JSON.stringify(snapshot, null, 2);
  await setLocalHandle(OBSIDIAN_PRE_SYNC_SAFETY_BACKUP_ID, json);
  return {
    snapshot,
    json,
    itemCount: snapshot.items.length,
    projectCount: snapshot.projects.length,
    noteCount: snapshot.notes.length,
  };
}

export async function getPreObsidianSyncSafetyBackup(): Promise<string | undefined> {
  return getLocalHandle<string>(OBSIDIAN_PRE_SYNC_SAFETY_BACKUP_ID);
}

async function executeObsidianExport(
  overrideHandle?: VaultDirectoryHandle,
  overrideSubdir?: string,
  options: ObsidianExportOptions = {},
): Promise<ObsidianExportResult> {
  const handle = overrideHandle ?? await getStoredVaultHandle();
  const subdir = normalizeSubdir(overrideSubdir ?? await getObsidianSubdir());
  if (!handle) {
    await logDiagnostic('obsidian-export', 'permission-needed');
    return {
      status: 'permission-needed', subdir,
      created: 0, updated: 0, moved: 0, unchanged: 0, foldersCreated: 0, indexesWritten: 0, indexesUnchanged: 0,
    };
  }

  const clientId = options.clientId ?? DEFAULT_CLIENT_ID;
  const lockOptions = {
    lockTtlMs: options.lockTtlMs ?? DEFAULT_LOCK_TTL_MS,
    maxLockWaitMs: options.maxLockWaitMs ?? DEFAULT_LOCK_WAIT_MS,
    lockRetryMs: options.lockRetryMs ?? DEFAULT_LOCK_RETRY_MS,
    lockSettleMs: options.lockSettleMs ?? DEFAULT_LOCK_SETTLE_MS,
  };

  try {
    const permission = await handle.queryPermission(READWRITE);
    if (permission !== 'granted') {
      await setLocalHandle(OBSIDIAN_PENDING_SYNC_ID, '1');
      if (options.source !== 'auto') {
        await logDiagnostic('obsidian-export', 'permission-needed');
      }
      return {
        status: 'permission-needed', vaultName: handle.name, subdir,
        created: 0, updated: 0, moved: 0, unchanged: 0, foldersCreated: 0, indexesWritten: 0, indexesUnchanged: 0,
      };
    }

    if (options.onlyIfPending && await getLocalHandle<string>(OBSIDIAN_PENDING_SYNC_ID) !== '1') {
      return {
        status: 'exported', vaultName: handle.name, subdir,
        created: 0, updated: 0, moved: 0, unchanged: 0, foldersCreated: 0, indexesWritten: 0, indexesUnchanged: 0,
      };
    }

    const rootDir = await handle.getDirectoryHandle(subdir, { create: true });
    const acquiredAt = Date.now();
    const acquired = await acquireVaultLock(rootDir, clientId, lockOptions);
    if (!acquired) {
      await logDiagnostic('obsidian-export', 'lock-busy');
      return {
        status: 'busy', vaultName: handle.name, subdir,
        created: 0, updated: 0, moved: 0, unchanged: 0, foldersCreated: 0, indexesWritten: 0, indexesUnchanged: 0,
      };
    }

    const heartbeatMs = Math.max(1000, Math.floor(lockOptions.lockTtlMs / 3));
    const heartbeat = setInterval(() => {
      void renewVaultLock(rootDir, clientId, acquiredAt, lockOptions.lockTtlMs);
    }, heartbeatMs);

    try {
      const now = Date.now();
      const [loaded, localSnapshot, previousFolders, storedVaultSyncId, deviceId, localNoteBaselines] = await Promise.all([
        readVaultSyncState(rootDir, now),
        getBoardSyncSnapshot(now),
        getSyncedFolderSegments(),
        getLocalHandle<string>(OBSIDIAN_VAULT_SYNC_ID),
        getDeviceId(),
        getLastSyncedNoteHashes(),
      ]);

      const alreadyPaired = Boolean(storedVaultSyncId && storedVaultSyncId === loaded.vaultSyncId);
      const localCounts = countActiveSnapshot(localSnapshot);
      const vaultCounts = countActiveSnapshot(loaded.snapshot);
      const bothHaveData = hasSnapshotData(localCounts) && hasSnapshotData(vaultCounts);

      if (!alreadyPaired && bothHaveData && !options.initialSyncMode && (options.source === 'auto' || options.requireInitialChoice)) {
        return {
          status: 'needs-initial-choice',
          vaultName: handle.name,
          subdir,
          created: 0, updated: 0, moved: 0, unchanged: 0, foldersCreated: 0, indexesWritten: 0, indexesUnchanged: 0,
        };
      }

      // Step 1 & 2: Pull -> Merge -> Apply to local IndexedDB with origin='remote-obsidian'
      let mergedSnapshot: BoardSyncSnapshot;
      let noteConflicts = 0;
      let obsidianEditsImported = 0;
      let replacedVaultProjects: SyncedProject[] = [];

      if (options.initialSyncMode === 'vault') {
        const obsidianNoteEdits = detectObsidianNoteEdits(loaded, now);
        const vaultOnly = mergeBoardSnapshots(
          { projects: [], items: [], notes: [], purges: [] },
          loaded.snapshot,
          { obsidianNoteEdits, deviceId, now },
        );
        mergedSnapshot = vaultOnly.snapshot;
        noteConflicts = vaultOnly.stats.notesConflicted;
        obsidianEditsImported = vaultOnly.stats.obsidianNoteEditsApplied;
      } else if (options.initialSyncMode === 'local') {
        mergedSnapshot = {
          projects: localSnapshot.projects,
          items: localSnapshot.items.map(stripLocalOnlyItemFields),
          notes: localSnapshot.notes,
          purges: localSnapshot.purges,
        };
        replacedVaultProjects = loaded.snapshot.projects;
      } else {
        const obsidianNoteEdits = detectObsidianNoteEdits(loaded, now);
        const preferredItemIds = new Set(loaded.snapshot.items.map(item => item.id));
        const baselineNoteHashes = alreadyPaired ? localNoteBaselines : new Map<string, string>();
        const mergeResult = mergeBoardSnapshots(localSnapshot, loaded.snapshot, {
          preferredItemIds,
          obsidianNoteEdits,
          deviceId,
          now,
          baselineNoteHashes,
        });
        mergedSnapshot = mergeResult.snapshot;
        noteConflicts = mergeResult.stats.notesConflicted;
        obsidianEditsImported = mergeResult.stats.obsidianNoteEditsApplied;
      }

      const applied = await applyRemoteBoardMerge(mergedSnapshot, { origin: 'remote-obsidian', now });

      // Notify other extension pages (Board / Sidepanel / Settings) if remote pull modified IndexedDB.
      if (applied.changed) {
        try {
          void globalThis.chrome?.runtime?.sendMessage?.({ type: 'DOTMARK_LIBRARY_CHANGED' })?.catch?.(() => {});
        } catch {
          // Ignore when chrome.runtime is absent in tests.
        }
      }

      // Step 3: Push merged global state back to Vault (files, single root Index.md, safe folder cleanup, .dotmark-sync-state.json)
      const plan = planObsidianFiles(mergedSnapshot, subdir);
      const folderCache = new Map<string, VaultDirectoryHandle>();
      let foldersCreated = 0;

      async function getProjectDir(segment: string): Promise<VaultDirectoryHandle> {
        const cached = folderCache.get(segment);
        if (cached) return cached;
        try {
          const existing = await rootDir.getDirectoryHandle(segment);
          folderCache.set(segment, existing);
          return existing;
        } catch {
          const created = await rootDir.getDirectoryHandle(segment, { create: true });
          folderCache.set(segment, created);
          foldersCreated++;
          return created;
        }
      }

      for (const folder of plan.folders) {
        await getProjectDir(folder.folderSegment);
      }

      let created = 0;
      let updated = 0;
      let moved = 0;
      let unchanged = 0;

      for (const planned of plan.items) {
        const projectDir = await getProjectDir(planned.folderSegment);
        // Match existing markdown files by BOTH dotmark_id and canonical_key (handles cross-browser ID convergence!).
        const matchedCandidates: ScannedVaultFile[] = [];
        const seenRelPaths = new Set<string>();
        for (const candidate of [
          ...(loaded.scan.byId.get(planned.item.id) ?? []),
          ...(loaded.scan.byCanonicalKey.get(planned.item.canonicalKey) ?? []),
        ]) {
          if (!seenRelPaths.has(candidate.relPath)) {
            seenRelPaths.add(candidate.relPath);
            matchedCandidates.push(candidate);
          }
        }

        const exactMatch = matchedCandidates.find(c => c.relPath === planned.relPath);
        const primaryTracked = exactMatch ?? matchedCandidates[0];
        const redundantDuplicates = matchedCandidates.filter(c => c.relPath !== planned.relPath);

        let baseContent = primaryTracked
          ? (exactMatch ? (await readTextIfExists(projectDir, planned.fileName) ?? exactMatch.content) : primaryTracked.content)
          : await readTextIfExists(projectDir, planned.fileName);

        // Preserve any outside-managed-block user writing from duplicate files before removing them.
        for (const dup of redundantDuplicates) {
          if (dup !== primaryTracked && baseContent !== undefined) {
            baseContent = combineOutsideUserContent(baseContent, dup.content);
          }
        }

        if (primaryTracked && primaryTracked.relPath !== planned.relPath) {
          const mergedContent = mergeManagedMarkdown(baseContent, planned.rendered);
          await writeTextFile(projectDir, planned.fileName, mergedContent);
          for (const dup of redundantDuplicates) {
            try {
              await dup.parentDir.removeEntry(dup.fileName);
            } catch {
              // Old file already gone.
            }
          }
          moved++;
          continue;
        }

        const mergedContent = mergeManagedMarkdown(baseContent, planned.rendered);
        let removedDuplicate = false;
        for (const dup of redundantDuplicates) {
          try {
            await dup.parentDir.removeEntry(dup.fileName);
            removedDuplicate = true;
          } catch {
            // Duplicate already removed.
          }
        }

        if (!removedDuplicate && baseContent !== undefined && baseContent.replace(/\r\n/g, '\n') === mergedContent) {
          unchanged++;
          continue;
        }
        await writeTextFile(projectDir, planned.fileName, mergedContent);
        if (baseContent === undefined) created++;
        else updated++;
      }

      // Generate ONLY a single root Index.md strictly from the merged global state.
      let indexesWritten = 0;
      let indexesUnchanged = 0;
      const existingIndex = await readTextIfExists(rootDir, plan.rootIndex.fileName);
      const mergedIndex = mergeManagedMarkdown(existingIndex, plan.rootIndex.rendered);
      if (existingIndex !== undefined && existingIndex.replace(/\r\n/g, '\n') === mergedIndex) {
        indexesUnchanged = 1;
      } else {
        await writeTextFile(rootDir, plan.rootIndex.fileName, mergedIndex);
        indexesWritten = 1;
      }

      // Safe directory cleanup based on merged global state only (never deletes other devices' empty boards!).
      const deletedProjects = [
        ...mergedSnapshot.projects.filter(project => project.deletedAt !== null || project.archivedAt !== null),
        ...replacedVaultProjects,
      ];
      await cleanupStaleBoardFolders(rootDir, plan.folders, deletedProjects, previousFolders);

      // Write authoritative .dotmark-sync-state.json only when state changed, legacy upgrade, or conflict copies absorbed.
      const prevStateJson = await readTextIfExists(rootDir, OBSIDIAN_STATE_FILE);
      const prevParsed = prevStateJson ? parseObsidianSyncStateFile(prevStateJson) : undefined;
      const stateChanged = !prevParsed
        || loaded.conflictFileNames.length > 0
        || created > 0 || updated > 0 || moved > 0 || foldersCreated > 0 || indexesWritten > 0
        || applied.changed
        || JSON.stringify(prevParsed.projects) !== JSON.stringify(mergedSnapshot.projects)
        || JSON.stringify(prevParsed.items) !== JSON.stringify(mergedSnapshot.items.map(stripLocalOnlyItemFields))
        || JSON.stringify(prevParsed.purges) !== JSON.stringify(mergedSnapshot.purges)
        || prevParsed.notes.length !== mergedSnapshot.notes.length;

      const stateUpdatedAt = stateChanged ? Math.max(Date.now(), loaded.stateUpdatedAt + 1) : loaded.stateUpdatedAt;
      if (stateChanged) {
        const nextState = serializeSyncStateFile(loaded.vaultSyncId, mergedSnapshot, stateUpdatedAt, deviceId);
        await writeTextFile(rootDir, OBSIDIAN_STATE_FILE, JSON.stringify(nextState, null, 2));
      }

      // Clean up absorbed iCloud / Dropbox / OneDrive / Syncthing conflict copies after merged state is safely persisted.
      let conflictFilesAbsorbed = 0;
      for (const conflictName of loaded.conflictFileNames) {
        try {
          await rootDir.removeEntry(conflictName);
          conflictFilesAbsorbed++;
        } catch {
          // Ignore cleanup errors.
        }
      }

      const lastSync: ObsidianLastSync = {
        at: Date.now(),
        vaultName: handle.name,
        subdir,
        created,
        updated,
        moved,
        unchanged,
        foldersCreated,
        vaultSyncId: loaded.vaultSyncId,
        stateUpdatedAt,
      };
      const nextLocalNoteHashes: Record<string, string> = {};
      for (const note of mergedSnapshot.notes) {
        nextLocalNoteHashes[note.itemId] = hashNoteContent(note.deletedAt === null ? note.handwrittenMd : '');
      }
      await Promise.all([
        writeJsonLocalHandle(OBSIDIAN_LAST_SYNC_ID, lastSync),
        setLocalHandle(OBSIDIAN_VAULT_SYNC_ID, loaded.vaultSyncId),
        writeJsonLocalHandle(OBSIDIAN_SYNCED_FOLDERS_ID, plan.folders.map(folder => folder.folderSegment)),
        writeJsonLocalHandle(OBSIDIAN_LAST_NOTE_HASHES_ID, nextLocalNoteHashes),
        deleteLocalHandle(OBSIDIAN_PENDING_SYNC_ID),
        logDiagnostic('obsidian-export', options.source === 'auto' ? 'auto-synced' : 'exported'),
      ]);

      return {
        status: 'exported',
        vaultName: handle.name,
        subdir,
        created,
        updated,
        moved,
        unchanged,
        foldersCreated,
        indexesWritten,
        indexesUnchanged,
        pulledProjects: applied.projectsWritten,
        pulledItems: applied.itemsWritten,
        pulledNotes: applied.notesWritten,
        purgedLocal: applied.itemsDeleted + applied.projectsDeleted + applied.notesDeleted,
        noteConflicts,
        conflictFilesAbsorbed,
        obsidianEditsImported,
      };
    } finally {
      clearInterval(heartbeat);
      await releaseVaultLock(rootDir, clientId);
    }
  } catch (error) {
    await logDiagnostic('obsidian-export', 'failed');
    throw error;
  }
}

export async function exportToObsidianDirectory(
  overrideHandle?: VaultDirectoryHandle,
  overrideSubdir?: string,
  options: ObsidianExportOptions = {},
): Promise<ObsidianExportResult> {
  if (options.clientId) {
    return executeObsidianExport(overrideHandle, overrideSubdir, options);
  }
  return withBrowserSyncLock(() => executeObsidianExport(overrideHandle, overrideSubdir, options));
}

export async function runInitialObsidianSync(
  mode: ObsidianInitialSyncMode,
  overrideHandle?: VaultDirectoryHandle,
  overrideSubdir?: string,
  options: Omit<ObsidianExportOptions, 'initialSyncMode' | 'requireInitialChoice'> = {},
): Promise<ObsidianExportResult> {
  return exportToObsidianDirectory(overrideHandle, overrideSubdir, {
    ...options,
    source: 'manual',
    initialSyncMode: mode,
    requireInitialChoice: false,
  });
}

// Lightweight read-only change detector for active periodic polling & focus checks (zero writes if unchanged).
export async function hasObsidianVaultChanged(
  overrideHandle?: VaultDirectoryHandle,
  overrideSubdir?: string,
): Promise<boolean> {
  const handle = overrideHandle ?? await getStoredVaultHandle();
  if (!handle) return false;
  try {
    if (await handle.queryPermission(READWRITE) !== 'granted') return false;
    const [subdir, lastSync, storedVaultSyncId, pendingFlag] = await Promise.all([
      overrideSubdir ? Promise.resolve(normalizeSubdir(overrideSubdir)) : getObsidianSubdir(),
      getLastObsidianSync(),
      getLocalHandle<string>(OBSIDIAN_VAULT_SYNC_ID),
      getLocalHandle<string>(OBSIDIAN_PENDING_SYNC_ID),
    ]);
    if (pendingFlag === '1') return true;
    let rootDir: VaultDirectoryHandle;
    try {
      rootDir = await handle.getDirectoryHandle(subdir);
    } catch {
      return false;
    }

    let stateFileUpdatedAt = 0;
    let stateVaultSyncId = '';
    for await (const [name, entry] of rootDir.entries()) {
      if (entry.kind !== 'file') continue;
      if (isSyncStateConflictFileName(name)) return true;
      if (name === OBSIDIAN_STATE_FILE) {
        const fileObj = await entry.getFile();
        if (lastSync && typeof fileObj.lastModified === 'number' && fileObj.lastModified > lastSync.at) {
          return true;
        }
        const parsed = parseObsidianSyncStateFile(await fileObj.text());
        if (parsed) {
          stateFileUpdatedAt = parsed.updatedAt;
          stateVaultSyncId = parsed.vaultSyncId;
        }
      }
    }

    if (!stateVaultSyncId) return false;
    // Never auto-pull an unconfirmed new Vault that isn't paired yet (when local has data).
    if (storedVaultSyncId && storedVaultSyncId !== stateVaultSyncId) return false;
    if (!lastSync || lastSync.stateUpdatedAt === undefined) return true;
    if (stateFileUpdatedAt !== lastSync.stateUpdatedAt) return true;

    // Also detect direct Obsidian .md edits via file.lastModified.
    const scan = await scanObsidianSubdir(rootDir);
    for (const file of scan.files) {
      if (typeof file.lastModified === 'number' && file.lastModified > lastSync.at) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

// Asynchronous debounced coalescing scheduler for real-time Obsidian bidirectional sync.
interface AutoSyncOptions {
  delayMs?: number;
  handle?: VaultDirectoryHandle;
  subdir?: string;
  onlyIfPending?: boolean;
}

let autoSyncBusyRetries = 0;
let autoSyncGeneration = 0;
let busyRetryTimer: ReturnType<typeof setTimeout> | undefined;
let lastAutoPullCheckAt = 0;

const autoSyncScheduler = createSyncScheduler<ObsidianExportResult, AutoSyncOptions>({
  defaultDelayMs: DEFAULT_AUTO_SYNC_DELAY_MS,
  mergeOptions(pending, incoming) {
    const mergedOnlyIfPending = incoming.onlyIfPending === false || pending.onlyIfPending === false
      ? false
      : (incoming.onlyIfPending ?? pending.onlyIfPending);
    return {
      ...pending,
      ...incoming,
      handle: incoming.handle ?? pending.handle,
      subdir: incoming.subdir ?? pending.subdir,
      onlyIfPending: mergedOnlyIfPending,
    };
  },
  async run(currentOpts) {
    const runGeneration = autoSyncGeneration;
    const handle = currentOpts.handle ?? await getStoredVaultHandle();
    if (!handle || runGeneration !== autoSyncGeneration) return undefined;

    const result = await exportToObsidianDirectory(handle, currentOpts.subdir, {
      source: 'auto',
      onlyIfPending: currentOpts.onlyIfPending,
    });
    if (runGeneration !== autoSyncGeneration) return undefined;
    lastAutoPullCheckAt = Date.now();

    if (result.status === 'busy' && autoSyncBusyRetries < MAX_BUSY_RETRIES) {
      autoSyncBusyRetries++;
      const backoff = 500 * autoSyncBusyRetries;
      if (busyRetryTimer !== undefined) clearTimeout(busyRetryTimer);
      busyRetryTimer = setTimeout(() => {
        busyRetryTimer = undefined;
        if (runGeneration !== autoSyncGeneration) return;
        autoSyncScheduler.schedule({ ...currentOpts, delayMs: 0 });
      }, backoff);
    } else if (result.status === 'exported') {
      autoSyncBusyRetries = 0;
    }
    return result;
  },
});

export function scheduleObsidianAutoSync(options: AutoSyncOptions = {}): void {
  if (busyRetryTimer !== undefined) {
    clearTimeout(busyRetryTimer);
    busyRetryTimer = undefined;
  }
  autoSyncScheduler.schedule(options);
}

export async function flushObsidianAutoSync(): Promise<ObsidianExportResult | undefined> {
  return autoSyncScheduler.flush();
}

export function resetObsidianAutoSyncState(): void {
  autoSyncGeneration++;
  if (busyRetryTimer !== undefined) {
    clearTimeout(busyRetryTimer);
    busyRetryTimer = undefined;
  }
  autoSyncBusyRetries = 0;
  lastAutoPullCheckAt = 0;
  autoSyncScheduler.reset();
}

export interface InitObsidianAutoSyncOptions {
  delayMs?: number;
  handle?: VaultDirectoryHandle;
  subdir?: string;
  pullCooldownMs?: number;
  pollIntervalMs?: number;
  enableAutoPull?: boolean;
}

export function initObsidianAutoSync(
  context: 'background' | 'window',
  options: InitObsidianAutoSyncOptions = {},
): () => void {
  const pullCooldownMs = options.pullCooldownMs ?? DEFAULT_PULL_COOLDOWN_MS;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const enableAutoPull = options.enableAutoPull ?? true;

  const trigger = (origin: 'local' | 'remote-obsidian' | 'remote-cloud') => {
    // Strict anti-loop guard: changes pulled from Obsidian never re-trigger an Obsidian export.
    if (origin === 'remote-obsidian') return;
    if (context === 'window' && !options.handle) {
      void hasLocalHandle(OBSIDIAN_HANDLE_ID).then(connected => {
        if (connected) return setLocalHandle(OBSIDIAN_PENDING_SYNC_ID, '1');
      }).catch(() => {});
    }
    scheduleObsidianAutoSync({
      delayMs: options.delayMs ?? DEFAULT_AUTO_SYNC_DELAY_MS,
      handle: options.handle,
      subdir: options.subdir,
      onlyIfPending: false,
    });
  };

  const unsubscribeMutation = onLibraryMutated(trigger);

  const onMessage = (message: unknown, sender: chrome.runtime.MessageSender) => {
    if (context !== 'window') return;
    if (sender.id !== globalThis.chrome?.runtime?.id) return;
    if (asRecord(message)?.type === OBSIDIAN_SYNC_MESSAGE) {
      scheduleObsidianAutoSync({
        delayMs: options.delayMs ?? 120,
        handle: options.handle,
        subdir: options.subdir,
        onlyIfPending: true,
      });
    }
  };

  const triggerPullCheck = (respectCooldown: boolean) => {
    if (context !== 'window' || !enableAutoPull) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    const now = Date.now();
    if (respectCooldown && now - lastAutoPullCheckAt < pullCooldownMs) return;
    lastAutoPullCheckAt = now;
    void hasObsidianVaultChanged(options.handle, options.subdir).then(changed => {
      if (!changed) return;
      scheduleObsidianAutoSync({
        delayMs: options.delayMs ?? 120,
        handle: options.handle,
        subdir: options.subdir,
        onlyIfPending: false,
      });
    }).catch(() => {});
  };

  const onFocus = () => { triggerPullCheck(true); };
  const onVisibilityChange = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
      triggerPullCheck(true);
    }
  };

  let pollTimer: ReturnType<typeof setInterval> | undefined;

  if (context === 'window') {
    globalThis.chrome?.runtime?.onMessage?.addListener(onMessage);
    void getLocalHandle<string>(OBSIDIAN_PENDING_SYNC_ID).then(pending => {
      if (pending === '1') {
        scheduleObsidianAutoSync({
          delayMs: options.delayMs ?? 150,
          handle: options.handle,
          subdir: options.subdir,
          onlyIfPending: true,
        });
      }
    }).catch(() => {});

    if (enableAutoPull) {
      if (typeof globalThis.addEventListener === 'function') {
        globalThis.addEventListener('focus', onFocus);
      }
      if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        document.addEventListener('visibilitychange', onVisibilityChange);
      }
      if (pollIntervalMs > 0) {
        pollTimer = setInterval(() => {
          triggerPullCheck(false);
        }, pollIntervalMs);
      }
    }
  }

  return () => {
    unsubscribeMutation();
    if (context === 'window') {
      globalThis.chrome?.runtime?.onMessage?.removeListener(onMessage);
      if (enableAutoPull) {
        if (typeof globalThis.removeEventListener === 'function') {
          globalThis.removeEventListener('focus', onFocus);
        }
        if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
          document.removeEventListener('visibilitychange', onVisibilityChange);
        }
        if (pollTimer !== undefined) {
          clearInterval(pollTimer);
        }
      }
    }
  };
}

export async function buildObsidianZipEntries(overrideSubdir?: string): Promise<ZipEntry[]> {
  const [snapshot, subdir] = await Promise.all([
    listActiveLibrarySnapshot(),
    overrideSubdir ? Promise.resolve(normalizeSubdir(overrideSubdir)) : getObsidianSubdir(),
  ]);
  const plan = planObsidianFiles(snapshot, subdir);
  const entries: ZipEntry[] = [
    { path: `${subdir}/${plan.rootIndex.fileName}`, content: composeManagedMarkdown(plan.rootIndex.rendered) },
  ];
  for (const folder of plan.folders) {
    if (folder.entries.length === 0) {
      entries.push({ path: `${subdir}/${folder.folderSegment}/`, content: new Uint8Array(0) });
    }
  }
  for (const item of plan.items) {
    entries.push({ path: `${subdir}/${item.relPath}`, content: composeManagedMarkdown(item.rendered) });
  }
  return entries;
}

export async function exportObsidianZip(overrideSubdir?: string): Promise<{ blob: Blob; fileCount: number; subdir: string }> {
  try {
    const subdir = normalizeSubdir(overrideSubdir ?? await getObsidianSubdir());
    const entries = await buildObsidianZipEntries(subdir);
    const bytes = createZip(entries);
    const fileCount = entries.filter(entry => !entry.path.endsWith('/')).length;
    await logDiagnostic('obsidian-export', 'zip-exported');
    return { blob: new Blob([bytes], { type: 'application/zip' }), fileCount, subdir };
  } catch (error) {
    await logDiagnostic('obsidian-export', 'failed');
    throw error;
  }
}

export function buildObsidianOpenUri(options: { file: string; vault?: string }): string {
  const parts: string[] = [];
  const vault = options.vault?.trim();
  if (vault) parts.push(`vault=${encodeURIComponent(vault)}`);
  parts.push(`file=${encodeURIComponent(options.file)}`);
  return `obsidian://open?${parts.join('&')}`;
}

export function buildObsidianNewUri(options: { file: string; content: string; vault?: string }): string {
  const params = new URLSearchParams();
  if (options.vault) params.set('vault', options.vault);
  params.set('file', options.file);
  params.set('content', options.content);
  return `obsidian://new?${params.toString()}`;
}
