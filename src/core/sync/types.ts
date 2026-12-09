import type { ExportedItem, ExportedNote, ExportedPreferences, ExportedProject } from '../db/library';
import type { Item, Note, OutboxRecord, Project } from '../db/types';

export type MutationOrigin = 'local' | 'remote-obsidian' | 'remote-cloud';

export interface PurgeTombstone {
  entity: 'projects' | 'items' | 'notes';
  id: string;
  canonicalKey?: string;
  purgedAt: number;
  purgedBy: string;
}

export type SyncedProject = Project;
export type SyncedItem = Omit<Item, 'scrollY'>;

export interface SyncedNote extends Note {
  lastExportedNoteHash?: string;
}

export interface BoardSyncSnapshot {
  projects: SyncedProject[];
  items: SyncedItem[];
  notes: SyncedNote[];
  purges: PurgeTombstone[];
}

export interface ObsidianNoteEdit {
  itemId?: string;
  canonicalKey?: string;
  handwrittenMd: string;
  editedAt: number;
  baseHash?: string;
}

export interface BoardMergeOptions {
  preferredItemIds?: ReadonlySet<string>;
  obsidianNoteEdits?: ObsidianNoteEdit[];
  deviceId?: string;
  now?: number;
  baselineNoteHashes?: ReadonlyMap<string, string>;
}

export interface BoardMergeResult {
  snapshot: BoardSyncSnapshot;
  stats: {
    projectsMerged: number;
    itemsMergedByUrl: number;
    notesConflicted: number;
    obsidianNoteEditsApplied: number;
    purgedCount: number;
    tombstonesPruned: number;
  };
  maxTimestamp: number;
  projectIdRemap: Map<string, string>;
  itemIdRemap: Map<string, string>;
}

export interface ObsidianSyncStateFile {
  schemaVersion: 1;
  vaultSyncId: string;
  updatedAt: number;
  updatedBy: string;
  tombstoneWatermark: number;
  projects: SyncedProject[];
  items: SyncedItem[];
  notes: SyncedNote[];
  purges: PurgeTombstone[];
}

export type ObsidianInitialSyncMode = 'merge' | 'vault' | 'local';

export interface ObsidianInitialSyncContext {
  vaultName: string;
  subdir: string;
  vaultSyncId: string;
  isLegacyVault: boolean;
  needsChoice: boolean;
  localCounts: { projects: number; items: number; notes: number };
  vaultCounts: { projects: number; items: number; notes: number };
  vaultSnapshot: BoardSyncSnapshot;
  conflictFilesFound: number;
}

export interface SyncStatus {
  state: 'idle' | 'syncing' | 'error';
  lastSyncedAt: number | null;
  detail?: string;
}

export interface SyncPushResult {
  acceptedIds: string[];
  rejectedIds?: Array<{ id: string; reason: 'CONFLICT' | 'FULL_RESYNC_REQUIRED' | 'INVALID' }>;
  serverTime?: number;
}

export interface SyncPullResult {
  ops: OutboxRecord[];
  cursor: string;
  fullResyncRequired?: boolean;
}

// Phase 2 contract: cloud adapters (e.g. SupabaseSyncAdapter) implement this interface.
// Important: pullSince(cursor) is the sole source of pull cursor advancement; pushChanges must never advance it.
export interface SyncAdapter {
  pushChanges(ops: OutboxRecord[]): Promise<SyncPushResult>;
  pullSince(cursor: string | null): Promise<SyncPullResult>;
  subscribe(onRemoteChange: () => void): () => void;
  getStatus(): SyncStatus;
}

export type BookmarkRootKey = 'bookmarks-bar' | 'other' | 'mobile';
export type BookmarkInitialSyncBaseline = 'browser' | 'dotmark';

export interface BookmarkSnapshotFolderNode {
  kind: 'folder';
  title: string;
  addedAt?: number;
  children: BookmarkSnapshotNode[];
}

export interface BookmarkSnapshotLinkNode {
  kind: 'bookmark';
  title: string;
  url: string;
  addedAt?: number;
}

export type BookmarkSnapshotNode = BookmarkSnapshotFolderNode | BookmarkSnapshotLinkNode;

export interface BookmarkTreeSnapshot {
  roots: Partial<Record<BookmarkRootKey, BookmarkSnapshotNode[]>>;
}

export interface InitialBookmarkSyncContext {
  browserCount: number;
  localCount: number;
  rootTitles: string[];
  targetPath: string;
}

export interface InitialBookmarkSyncBackup {
  html: string;
  count: number;
  source: BookmarkInitialSyncBaseline;
}

export interface LocalBookmarkEntry {
  id: string;
  title: string;
  url: string;
  canonicalKey: string;
  rootFolder?: BookmarkRootKey;
  folderPath: string[];
  addedAt: number;
  updatedAt: number;
  deletedAt: number | null;
  updatedBy?: string;
  syncVersion?: number;
  /** Local-only watermark of the last syncVersion acknowledged by cloud sync (never uploaded). */
  lastSyncedVersion?: number;
  chromeBookmarkId?: string;
}

export interface LocalBookmarksStore {
  updatedAt: number;
  deviceId?: string;
  bookmarks: LocalBookmarkEntry[];
  structure?: BookmarkTreeSnapshot;
  backupHtml?: string;
}

export interface LocalBookmarkBackupInfo {
  count: number;
  updatedAt: number;
  hasBackupFile: boolean;
}

export interface LocalBookmarkImportInput {
  id?: string;
  title?: string;
  url: string;
  rootFolder?: BookmarkRootKey;
  folderPath?: string[];
  addedAt?: number;
  updatedAt?: number;
  deletedAt?: number | null;
  updatedBy?: string;
  syncVersion?: number;
  /** Local-only watermark of the last syncVersion acknowledged by cloud sync (never uploaded). */
  lastSyncedVersion?: number;
  chromeBookmarkId?: string;
}

export interface LocalBookmarkMergeResult {
  added: number;
  updated: number;
  skipped: number;
  total: number;
}

export interface LocalBookmarkReplaceResult {
  restored: number;
  removed: number;
  skipped: number;
  total: number;
  browserSynced: boolean;
  browserRemoved: number;
  browserCreated: number;
  summary?: BookmarkSyncSummary;
}

export interface BrowserBookmarkChangeEvent {
  kind: 'created' | 'changed' | 'moved' | 'removed';
  at: number;
}

export interface BookmarkStoreMergeResult {
  store: LocalBookmarksStore;
  appliedFromRemote: number;
  keptLocal: number;
  conflictsResolvedByTime: number;
  tombstonesPruned: number;
}

export interface BookmarkRootOption {
  id: string;
  title: string;
  folderType?: string;
}

export interface BookmarkDiffEntry {
  kind: 'pull' | 'push' | 'update' | 'delete-local' | 'delete-chrome';
  localId?: string;
  chromeBookmarkId?: string;
  title: string;
  url: string;
  rootFolder: BookmarkRootKey;
  rootTitle: string;
  folderPath: string[];
  externalChange?: boolean;
  sourceTimestamp?: number;
}

export interface BookmarkSyncPreview {
  targetPath: string;
  rootTitles: string[];
  localCount: number;
  browserCount: number;
  pullFromChrome: BookmarkDiffEntry[];
  pushToChrome: BookmarkDiffEntry[];
  updated: BookmarkDiffEntry[];
  deleteFromLocal: BookmarkDiffEntry[];
  deleteFromChrome: BookmarkDiffEntry[];
  unchangedCount: number;
  externalChanges: number;
}

export interface BookmarkSyncSummary {
  at: number;
  targetPath: string;
  pulled: number;
  pushed: number;
  updated: number;
  deletedLocal: number;
  deletedChrome: number;
  unchanged: number;
  externalChanges: number;
  localTotal: number;
}

export interface DotMarkJsonSnapshot {
  format: 'dotmark-export';
  version: 2;
  exportedAt: string;
  projects: ExportedProject[];
  items: ExportedItem[];
  notes: ExportedNote[];
  settings?: ExportedPreferences;
}

export interface ObsidianExportResult {
  status: 'exported' | 'permission-needed' | 'busy' | 'needs-initial-choice';
  vaultName?: string;
  subdir: string;
  created: number;
  updated: number;
  moved: number;
  unchanged: number;
  foldersCreated: number;
  indexesWritten: number;
  indexesUnchanged: number;
  pulledProjects?: number;
  pulledItems?: number;
  pulledNotes?: number;
  purgedLocal?: number;
  noteConflicts?: number;
  conflictFilesAbsorbed?: number;
  obsidianEditsImported?: number;
}

export interface ObsidianLastSync {
  at: number;
  vaultName: string;
  subdir: string;
  created: number;
  updated: number;
  moved: number;
  unchanged: number;
  foldersCreated: number;
  vaultSyncId?: string;
  stateUpdatedAt?: number;
}
