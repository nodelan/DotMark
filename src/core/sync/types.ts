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

export interface LocalBookmarkEntry {
  id: string;
  title: string;
  url: string;
  canonicalKey: string;
  folderPath: string[];
  addedAt: number;
  chromeBookmarkId?: string;
}

export interface LocalBookmarksStore {
  updatedAt: number;
  bookmarks: LocalBookmarkEntry[];
}

export interface LocalBookmarkImportInput {
  title?: string;
  url: string;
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
  folderPath: string[];
  externalChange?: boolean;
}

export interface BookmarkSyncPreview {
  targetParentId: string;
  targetParentTitle: string;
  folderName: string;
  targetPath: string;
  willCreateRoot: boolean;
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
  status: 'exported' | 'permission-needed';
  vaultName?: string;
  subdir: string;
  created: number;
  updated: number;
  moved: number;
  unchanged: number;
  indexesWritten: number;
  indexesUnchanged: number;
}
