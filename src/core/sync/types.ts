import type { ExportedItem, ExportedNote, ExportedPreferences, ExportedProject } from '../db/library';
import type { OutboxRecord } from '../db/types';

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

export interface BookmarkSyncConfig {
  parentId?: string;
  folderName: string;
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
  status: 'exported' | 'permission-needed' | 'busy';
  vaultName?: string;
  subdir: string;
  created: number;
  updated: number;
  moved: number;
  unchanged: number;
  foldersCreated: number;
  indexesWritten: number;
  indexesUnchanged: number;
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
}
