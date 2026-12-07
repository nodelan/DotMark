import type { ExportedItem, ExportedPreferences, ExportedProject } from '../db/library';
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
  kind: 'add' | 'update' | 'remove';
  itemId?: string;
  chromeBookmarkId?: string;
  title: string;
  url: string;
  folderName: string | null;
  externalChange?: boolean;
}

export interface BookmarkSyncPreview {
  targetParentId: string;
  targetParentTitle: string;
  folderName: string;
  targetPath: string;
  willCreateRoot: boolean;
  added: BookmarkDiffEntry[];
  updated: BookmarkDiffEntry[];
  removed: BookmarkDiffEntry[];
  unchangedCount: number;
  externalChanges: number;
}

export interface BookmarkSyncSummary {
  at: number;
  targetPath: string;
  added: number;
  updated: number;
  removed: number;
  unchanged: number;
  externalChanges: number;
}

export interface DotMarkJsonSnapshot {
  format: 'dotmark-export';
  version: 1;
  exportedAt: string;
  projects: ExportedProject[];
  items: ExportedItem[];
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
