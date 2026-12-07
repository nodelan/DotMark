import type { ExportedItem, ExportedNote, ExportedPreferences, ExportedProject } from '../db/library';
import type { OutboxRecord } from '../db/types';

export interface SyncStatus {
  state: 'idle' | 'syncing' | 'error';
  lastSyncedAt: number | null;
  detail?: string;
}

// Phase 2 contract: cloud adapters (e.g. SupabaseSyncAdapter) implement this interface.
export interface SyncAdapter {
  pushChanges(ops: OutboxRecord[]): Promise<{ acceptedIds: string[]; cursor: string }>;
  pullSince(cursor: string | null): Promise<{ ops: OutboxRecord[]; cursor: string }>;
  subscribe(onRemoteChange: () => void): () => void;
  getStatus(): SyncStatus;
}

export type BookmarkRootKey = 'bookmarks-bar' | 'other' | 'mobile';

export interface LocalBookmarkEntry {
  id: string;
  title: string;
  url: string;
  canonicalKey: string;
  rootFolder?: BookmarkRootKey;
  folderPath: string[];
  addedAt: number;
  chromeBookmarkId?: string;
}

export interface LocalBookmarksStore {
  updatedAt: number;
  bookmarks: LocalBookmarkEntry[];
  backupHtml?: string;
}

export interface LocalBookmarkBackupInfo {
  count: number;
  updatedAt: number;
  hasBackupFile: boolean;
}

export interface LocalBookmarkImportInput {
  title?: string;
  url: string;
  rootFolder?: BookmarkRootKey;
  folderPath?: string[];
  addedAt?: number;
  chromeBookmarkId?: string;
}

export interface LocalBookmarkMergeResult {
  added: number;
  updated: number;
  skipped: number;
  total: number;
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
  kind: 'pull' | 'push' | 'update';
  localId?: string;
  chromeBookmarkId?: string;
  title: string;
  url: string;
  rootFolder: BookmarkRootKey;
  rootTitle: string;
  folderPath: string[];
  externalChange?: boolean;
}

export interface BookmarkSyncPreview {
  targetPath: string;
  rootTitles: string[];
  localCount: number;
  browserCount: number;
  pullFromChrome: BookmarkDiffEntry[];
  pushToChrome: BookmarkDiffEntry[];
  updated: BookmarkDiffEntry[];
  unchangedCount: number;
  externalChanges: number;
}

export interface BookmarkSyncSummary {
  at: number;
  targetPath: string;
  pulled: number;
  pushed: number;
  updated: number;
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
