import type { BoardSyncSnapshot, LocalBookmarksStore } from './types';

export type RemoteProviderKind = 'webdav' | 'git';
export type GitProviderKind = 'github' | 'gitea' | 'gitlab';
export type RemoteInitialSyncMode = 'merge' | 'remote' | 'local';

export const REMOTE_BOARD_STATE_FILENAME = 'dotmark-board-state.json';
export const REMOTE_BOOKMARKS_STATE_FILENAME = 'dotmark-bookmarks-state.json';

export interface RemoteRevision {
  rev: string | null;
  content: string | null;
  exists?: boolean;
}

export type RemoteWriteResult =
  | { ok: true; newRev: string }
  | { ok: false; conflict: true }
  | { ok: false; conflict?: false; error: string; status?: number };

export interface RemoteTestResult {
  ok: boolean;
  error?: string;
  detail?: string;
  status?: number;
}

export interface RemoteBlobStore {
  readonly kind: RemoteProviderKind;
  testConnection(): Promise<RemoteTestResult>;
  peekRevision(filename: string): Promise<string | null>;
  read(filename: string): Promise<RemoteRevision>;
  write(
    filename: string,
    content: string,
    expectedRev: string | null,
    options?: { expectedExists?: boolean },
  ): Promise<RemoteWriteResult>;
}

export interface RemoteSyncScope {
  syncBoard: boolean;
  syncBookmarks: boolean;
  excludePrivateFolders: boolean;
  e2eeEnabled: boolean;
  autoSync: boolean;
}

export interface RemoteProviderMeta {
  enabled: boolean;
  connected: boolean;
  syncRootId?: string;
  lastSyncedAt?: number;
  lastBoardRev?: string | null;
  lastBookmarksRev?: string | null;
  lastError?: string;
  scope: RemoteSyncScope;
}

export interface RemoteSyncConfigState {
  activeProvider: RemoteProviderKind | null;
  webdav: RemoteProviderMeta & {
    endpoint: string;
    username: string;
    remoteDir: string;
    hasPassword: boolean;
    hasE2eePassphrase: boolean;
  };
  git: RemoteProviderMeta & {
    provider: GitProviderKind;
    apiBaseUrl: string;
    owner: string;
    repo: string;
    branch: string;
    pathPrefix: string;
    hasToken: boolean;
    hasE2eePassphrase: boolean;
  };
}

export interface RemoteBoardStateFile extends BoardSyncSnapshot {
  schemaVersion: 1;
  syncRootId: string;
  updatedAt: number;
  updatedBy: string;
  tombstoneWatermark: number;
}

export interface RemoteBookmarksStateFile {
  schemaVersion: 1;
  syncRootId: string;
  updatedAt: number;
  updatedBy: string;
  tombstoneWatermark: number;
  store: LocalBookmarksStore;
}

export interface RemoteEncryptedEnvelope {
  format: 'dotmark-e2ee';
  version: 1;
  alg: 'AES-256-GCM';
  kdf: 'PBKDF2-SHA256';
  iterations: number;
  salt: string;
  iv: string;
  ct: string;
}

export interface RemoteInitialSyncContext {
  provider: RemoteProviderKind;
  remoteLabel: string;
  needsChoice: boolean;
  remoteEncrypted: boolean;
  localBoardCounts: { projects: number; items: number; notes: number };
  remoteBoardCounts: { projects: number; items: number; notes: number };
  localBookmarkCount: number;
  remoteBookmarkCount: number;
}

export interface RemoteSyncResult {
  status: 'synced' | 'unchanged' | 'busy' | 'not-configured' | 'error';
  provider: RemoteProviderKind;
  boardPulled?: number;
  boardPushed?: boolean;
  boardNoteConflicts?: number;
  bookmarksPulled?: number;
  bookmarksPushed?: boolean;
  error?: string;
  detail?: string;
  syncedAt?: number;
}

export interface WebDavConfigInput {
  endpoint: string;
  username: string;
  password?: string; // omitted/empty keeps existing saved secret if present
  remoteDir: string;
  e2eePassphrase?: string;
  clearE2eePassphrase?: boolean;
  scope: RemoteSyncScope;
}

export interface GitConfigInput {
  provider: GitProviderKind;
  apiBaseUrl: string;
  owner: string;
  repo: string;
  branch: string;
  pathPrefix: string;
  token?: string; // omitted/empty keeps existing saved secret if present
  e2eePassphrase?: string;
  clearE2eePassphrase?: boolean;
  scope: RemoteSyncScope;
}
