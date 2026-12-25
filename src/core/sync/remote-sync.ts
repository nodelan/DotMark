import { getPrivateBookmarkFolderIds, getPrivateProjectIds } from '../ai';
import {
  applyRemoteBoardMerge, clearRemoteSyncSecret, deleteLocalHandle, exportLibraryData, getBoardSyncSnapshot,
  getDeviceId, getLocalHandle, getRemoteSyncSecret, logDiagnostic, onLibraryMutated, projectExportedLibraryData,
  readJsonLocalHandle, saveRemoteSyncSecret, setLocalHandle, writeJsonLocalHandle,
} from '../db/library';
import {
  enablePrivacyLock,
  getPrivacyLockStatus,
  verifyCurrentPrivacyPassword,
} from '../privacy-lock';
import { buildPortableRemoteSyncConfigBlock } from './ai-setup-prompt';
import {
  hashNoteContent, maxSnapshotTimestamp, mergeBoardSnapshots, observeRemoteHlc, PURGE_TOMBSTONE_TTL_MS,
  stripLocalOnlyItemFields,
} from './board-merge';
import { getBrowserBookmarkChangeLog } from './bookmark-changelog';
import { BOOKMARK_ROOT_KEYS, buildBookmarkHtml, hasNodesInBookmarkTree, normalizeFolderSegment } from './bookmark-html';
import {
  countActiveBookmarks, getLocalBookmarksBackupHtml, getLocalBookmarksStore, mergeBookmarkStores,
  saveLocalBookmarksStore,
} from './bookmark-store';
import { BOOKMARK_PERMISSION, hasCompletedBookmarkSync, runBookmarkSync } from './bookmarks';
import { decryptRemotePayload, encryptRemotePayload, isEncryptedRemotePayload } from './e2ee';
import {
  createGitBlobStore, DEFAULT_GIT_API_BASE, getGitRateLimitUntil, normalizeGitApiBaseUrl, normalizeGitOriginPattern,
} from './git-store';
import {
  REMOTE_BOARD_STATE_FILENAME, REMOTE_BOOKMARKS_STATE_FILENAME,
  type GitConfigInput, type GitProviderKind, type RemoteBlobStore, type RemoteBoardStateFile,
  type RemoteBookmarksStateFile, type RemoteInitialSyncContext, type RemoteInitialSyncMode,
  type RemoteProviderKind, type RemoteProviderMeta, type RemoteSyncConfigState, type RemoteSyncResult,
  type RemoteSyncScope, type RemoteTestResult, type WebDavConfigInput,
} from './remote-types';
import {
  asBoolean, asNumber, asRecord, asString, createCrossTabMutex, createPendingSyncToken, createUuid,
  isBookmarksBarNode, isPendingSyncToken, isWebLockHeld, notifyLibraryChanged, sanitizeNoteAnchors,
  stableJson, withWebLock,
} from './shared';
import { buildDotMarkJson } from './transfer';
import type {
  BoardSyncSnapshot, BookmarkRootKey, BookmarkSnapshotNode, BookmarkTreeSnapshot, LocalBookmarkEntry,
  LocalBookmarksStore, PurgeTombstone, SyncedBoardGroup, SyncedItem, SyncedNote, SyncedProject,
} from './types';
import {
  createWebDavBlobStore, normalizeRemotePathSegment, normalizeWebDavEndpoint, normalizeWebDavOriginPattern,
} from './webdav-store';

export const REMOTE_SYNC_CONFIG_HANDLE_ID = 'remote-sync-config';
export const REMOTE_SYNC_LOCK_NAME = 'dotmark:remote-sync';
export const REMOTE_SYNC_ALARM_NAME = 'dotmark:remote-sync-poll';
export const REMOTE_SYNC_POLL_MINUTES = 2;

export const REMOTE_SYNC_MSG_TEST = 'DOTMARK_REMOTE_SYNC_TEST';
export const REMOTE_SYNC_MSG_INSPECT = 'DOTMARK_REMOTE_SYNC_INSPECT';
export const REMOTE_SYNC_MSG_RUN = 'DOTMARK_REMOTE_SYNC_RUN';
export const REMOTE_SYNC_MSG_BACKUP = 'DOTMARK_REMOTE_SYNC_BACKUP';
export const REMOTE_SYNC_MSG_TRIGGER_AUTO = 'DOTMARK_REMOTE_SYNC_TRIGGER_AUTO';

export type RemoteAutoSyncReason = 'mutation' | 'mount' | 'focus' | 'visible' | 'poll';

const DEFAULT_REMOTE_PULL_COOLDOWN_MS = 2_000;
const DEFAULT_REMOTE_POLL_INTERVAL_MS = 5_000;
const GZIP_ENVELOPE_FORMAT = 'dotmark-gzip';
const GZIP_ENVELOPE_VERSION = 1;
const GZIP_PLAIN_MIN_BYTES = 16_384;
const GZIP_E2EE_MIN_BYTES = 512;
let lastRemoteAutoPullCheckAt = 0;

export const DEFAULT_REMOTE_SYNC_SCOPE: RemoteSyncScope = {
  syncBoard: true,
  syncBookmarks: false,
  excludePrivateFolders: false,
  e2eeEnabled: false,
  autoSync: true,
};

const REMOTE_SYNC_PENDING_HANDLE_ID = 'remote-sync-pending';
const MAX_CAS_RETRIES = 3;
const remoteNoteBaselinesHandleId = (provider: RemoteProviderKind) => `remote-sync-note-baselines-${provider}`;

async function readRemoteNoteBaselines(provider: RemoteProviderKind): Promise<Map<string, string>> {
  const raw = await readJsonLocalHandle<Record<string, unknown>>(remoteNoteBaselinesHandleId(provider));
  const map = new Map<string, string>();
  if (!raw || typeof raw !== 'object') return map;
  for (const [noteId, hash] of Object.entries(raw)) {
    if (typeof hash === 'string' && hash.length > 0) map.set(noteId, hash);
  }
  return map;
}

async function writeRemoteNoteBaselines(
  provider: RemoteProviderKind,
  notes: readonly SyncedNote[],
  items: readonly SyncedItem[],
): Promise<void> {
  const canonicalByItemId = new Map(items.map(item => [item.id, item.canonicalKey]));
  const record: Record<string, string> = {};
  for (const note of notes) {
    if (note.deletedAt === null) {
      const hash = hashNoteContent(note.handwrittenMd);
      record[note.itemId] = hash;
      const key = canonicalByItemId.get(note.itemId);
      if (key) record[key] = hash;
    }
  }
  await writeJsonLocalHandle(remoteNoteBaselinesHandleId(provider), record);
}
const BOOKMARK_TOMBSTONE_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

interface StoredProviderMeta extends RemoteProviderMeta {
  lastLocalBoardDigest?: string;
  lastLocalBookmarksDigest?: string;
}

interface StoredRemoteSyncConfig {
  activeProvider: RemoteProviderKind | null;
  webdav: StoredProviderMeta & {
    endpoint: string;
    username: string;
    remoteDir: string;
  };
  git: StoredProviderMeta & {
    provider: GitProviderKind;
    apiBaseUrl: string;
    owner: string;
    repo: string;
    branch: string;
    pathPrefix: string;
  };
}

interface PrivateBoardPartition {
  publicSnapshot: BoardSyncSnapshot;
  privateProjects: SyncedProject[];
  privateGroups: SyncedBoardGroup[];
  privateItems: SyncedItem[];
  privateNotes: SyncedNote[];
  privatePurges: PurgeTombstone[];
  privateProjectIds: Set<string>;
  privateGroupIds: Set<string>;
  privateItemIds: Set<string>;
  privateItemKeys: Set<string>;
  privateNoteIds: Set<string>;
}

interface PrivateBookmarkFilter {
  privateChromeBookmarkIds: Set<string>;
  privateFolderPrefixes: Array<{ rootFolder: BookmarkRootKey; pathLower: string[] }>;
}

const withRemoteSyncMutex = createCrossTabMutex(REMOTE_SYNC_LOCK_NAME);
let remoteSyncRunning = false;

function normalizeScope(raw: Partial<RemoteSyncScope> | undefined): RemoteSyncScope {
  return {
    syncBoard: asBoolean(raw?.syncBoard) ?? DEFAULT_REMOTE_SYNC_SCOPE.syncBoard,
    syncBookmarks: asBoolean(raw?.syncBookmarks) ?? DEFAULT_REMOTE_SYNC_SCOPE.syncBookmarks,
    excludePrivateFolders: asBoolean(raw?.excludePrivateFolders) ?? DEFAULT_REMOTE_SYNC_SCOPE.excludePrivateFolders,
    e2eeEnabled: asBoolean(raw?.e2eeEnabled) ?? DEFAULT_REMOTE_SYNC_SCOPE.e2eeEnabled,
    autoSync: asBoolean(raw?.autoSync) ?? DEFAULT_REMOTE_SYNC_SCOPE.autoSync,
  };
}

function normalizeGitProvider(value: unknown): GitProviderKind {
  return value === 'gitea' || value === 'gitlab' ? value : 'github';
}

function normalizeStoredProviderMeta(raw: Record<string, unknown> | undefined): StoredProviderMeta {
  const scope = normalizeScope(asRecord(raw?.scope) as Partial<RemoteSyncScope> | undefined);
  const syncRootId = asString(raw?.syncRootId);
  const lastSyncedAt = asNumber(raw?.lastSyncedAt);
  const lastBoardRev = raw?.lastBoardRev === null ? null : asString(raw?.lastBoardRev);
  const lastBookmarksRev = raw?.lastBookmarksRev === null ? null : asString(raw?.lastBookmarksRev);
  const lastError = asString(raw?.lastError);
  const lastLocalBoardDigest = asString(raw?.lastLocalBoardDigest);
  const lastLocalBookmarksDigest = asString(raw?.lastLocalBookmarksDigest);
  return {
    enabled: Boolean(raw?.enabled),
    connected: Boolean(raw?.connected),
    ...(syncRootId ? { syncRootId } : {}),
    ...(lastSyncedAt !== undefined ? { lastSyncedAt } : {}),
    ...(lastBoardRev !== undefined ? { lastBoardRev } : {}),
    ...(lastBookmarksRev !== undefined ? { lastBookmarksRev } : {}),
    ...(lastError ? { lastError } : {}),
    ...(lastLocalBoardDigest ? { lastLocalBoardDigest } : {}),
    ...(lastLocalBookmarksDigest ? { lastLocalBookmarksDigest } : {}),
    scope,
  };
}

function defaultStoredConfig(): StoredRemoteSyncConfig {
  return {
    activeProvider: null,
    webdav: {
      enabled: false,
      connected: false,
      endpoint: '',
      username: '',
      remoteDir: 'DotMark',
      scope: { ...DEFAULT_REMOTE_SYNC_SCOPE },
    },
    git: {
      enabled: false,
      connected: false,
      provider: 'github',
      apiBaseUrl: DEFAULT_GIT_API_BASE.github,
      owner: '',
      repo: '',
      branch: 'main',
      pathPrefix: 'dotmark',
      scope: { ...DEFAULT_REMOTE_SYNC_SCOPE },
    },
  };
}

async function readStoredRemoteSyncConfig(): Promise<StoredRemoteSyncConfig> {
  const raw = asRecord(await readJsonLocalHandle<unknown>(REMOTE_SYNC_CONFIG_HANDLE_ID));
  if (!raw) return defaultStoredConfig();
  const webdavRec = asRecord(raw.webdav);
  const gitRec = asRecord(raw.git);
  const activeRaw = raw.activeProvider;
  const activeProvider: RemoteProviderKind | null =
    activeRaw === 'webdav' || activeRaw === 'git' ? activeRaw : null;
  const gitProvider = normalizeGitProvider(gitRec?.provider);
  return {
    activeProvider,
    webdav: {
      ...normalizeStoredProviderMeta(webdavRec),
      endpoint: asString(webdavRec?.endpoint) ?? '',
      username: asString(webdavRec?.username) ?? '',
      remoteDir: asString(webdavRec?.remoteDir) ?? 'DotMark',
    },
    git: {
      ...normalizeStoredProviderMeta(gitRec),
      provider: gitProvider,
      apiBaseUrl: asString(gitRec?.apiBaseUrl) ?? DEFAULT_GIT_API_BASE[gitProvider],
      owner: asString(gitRec?.owner) ?? '',
      repo: asString(gitRec?.repo) ?? '',
      branch: asString(gitRec?.branch) ?? 'main',
      pathPrefix: asString(gitRec?.pathPrefix) ?? 'dotmark',
    },
  };
}

function stripInternalMeta(meta: StoredProviderMeta): RemoteProviderMeta {
  const copy = { ...meta };
  delete copy.lastLocalBoardDigest;
  delete copy.lastLocalBookmarksDigest;
  return copy;
}

function projectPublicConfig(
  stored: StoredRemoteSyncConfig,
  hasWebDavPassword: boolean,
  hasWebDavPassphrase: boolean,
  hasGitToken: boolean,
  hasGitPassphrase: boolean,
): RemoteSyncConfigState {
  const { endpoint, username, remoteDir, ...webdavMeta } = stored.webdav;
  const { provider, apiBaseUrl, owner, repo, branch, pathPrefix, ...gitMeta } = stored.git;
  return {
    activeProvider: stored.activeProvider,
    webdav: {
      ...stripInternalMeta(webdavMeta),
      endpoint,
      username,
      remoteDir,
      hasPassword: hasWebDavPassword,
      hasE2eePassphrase: hasWebDavPassphrase,
    },
    git: {
      ...stripInternalMeta(gitMeta),
      provider,
      apiBaseUrl,
      owner,
      repo,
      branch,
      pathPrefix,
      hasToken: hasGitToken,
      hasE2eePassphrase: hasGitPassphrase,
    },
  };
}

export async function syncRemoteSyncAlarm(config?: RemoteSyncConfigState): Promise<void> {
  const alarms = globalThis.chrome?.alarms;
  if (!alarms) return;
  const resolved = config ?? await getRemoteSyncConfig();
  const active = resolved.activeProvider;
  const meta = active ? resolved[active] : undefined;
  if (active && meta?.enabled && meta.scope.autoSync) {
    await alarms.create?.(REMOTE_SYNC_ALARM_NAME, { periodInMinutes: REMOTE_SYNC_POLL_MINUTES });
  } else {
    await alarms.clear?.(REMOTE_SYNC_ALARM_NAME);
  }
}

export async function markRemoteSyncPending(): Promise<void> {
  await setLocalHandle(REMOTE_SYNC_PENDING_HANDLE_ID, createPendingSyncToken());
}

export async function hasRemoteSyncPending(): Promise<boolean> {
  return isPendingSyncToken(await getLocalHandle<string>(REMOTE_SYNC_PENDING_HANDLE_ID));
}

export async function getRemoteSyncConfig(): Promise<RemoteSyncConfigState> {
  const [stored, webdavSecret, gitSecret] = await Promise.all([
    readStoredRemoteSyncConfig(),
    getRemoteSyncSecret('sync-webdav'),
    getRemoteSyncSecret('sync-git'),
  ]);
  return projectPublicConfig(
    stored,
    Boolean(webdavSecret?.password),
    Boolean(webdavSecret?.e2eePassphrase),
    Boolean(gitSecret?.token),
    Boolean(gitSecret?.e2eePassphrase),
  );
}

export async function saveWebDavConfig(input: WebDavConfigInput): Promise<RemoteSyncConfigState> {
  const endpoint = normalizeWebDavEndpoint(input.endpoint);
  const remoteDir = normalizeRemotePathSegment(input.remoteDir ?? '');
  const username = (input.username ?? '').trim();
  const scope = normalizeScope(input.scope);

  const [stored, existingSecret] = await Promise.all([
    readStoredRemoteSyncConfig(),
    getRemoteSyncSecret('sync-webdav'),
  ]);

  const password = input.password && input.password.length > 0
    ? input.password
    : (existingSecret?.password ?? '');
  const e2eePassphrase = input.clearE2eePassphrase
    ? undefined
    : (input.e2eePassphrase && input.e2eePassphrase.length > 0
      ? input.e2eePassphrase
      : existingSecret?.e2eePassphrase);

  const targetChanged = stored.webdav.endpoint !== endpoint || stored.webdav.remoteDir !== remoteDir;
  const scopeChanged = stableJson(stored.webdav.scope) !== stableJson(scope);

  await saveRemoteSyncSecret({
    id: 'sync-webdav',
    endpoint,
    username,
    password,
    remoteDir,
    ...(e2eePassphrase ? { e2eePassphrase } : {}),
  });

  const nextStored: StoredRemoteSyncConfig = {
    ...stored,
    activeProvider: 'webdav',
    webdav: {
      ...stored.webdav,
      enabled: true,
      connected: targetChanged ? false : stored.webdav.connected,
      endpoint,
      username,
      remoteDir,
      scope,
      lastError: undefined,
      ...(targetChanged ? {
        syncRootId: undefined,
        lastBoardRev: undefined,
        lastBookmarksRev: undefined,
        lastLocalBoardDigest: undefined,
        lastLocalBookmarksDigest: undefined,
      } : scopeChanged ? {
        lastLocalBoardDigest: undefined,
        lastLocalBookmarksDigest: undefined,
      } : {}),
    },
  };
  await writeJsonLocalHandle(REMOTE_SYNC_CONFIG_HANDLE_ID, nextStored);
  if (targetChanged) await deleteLocalHandle(remoteNoteBaselinesHandleId('webdav'));
  const config = await getRemoteSyncConfig();
  void syncRemoteSyncAlarm(config).catch(() => {});
  return config;
}

export async function saveGitConfig(input: GitConfigInput): Promise<RemoteSyncConfigState> {
  const provider = normalizeGitProvider(input.provider);
  const apiBaseUrl = normalizeGitApiBaseUrl(provider, input.apiBaseUrl);
  const owner = (input.owner ?? '').trim();
  const repo = (input.repo ?? '').trim();
  const branch = (input.branch ?? '').trim() || 'main';
  const pathPrefix = normalizeRemotePathSegment(input.pathPrefix ?? '');
  const scope = normalizeScope(input.scope);

  const [stored, existingSecret] = await Promise.all([
    readStoredRemoteSyncConfig(),
    getRemoteSyncSecret('sync-git'),
  ]);

  const token = input.token && input.token.trim().length > 0
    ? input.token.trim()
    : (existingSecret?.token ?? '');
  const e2eePassphrase = input.clearE2eePassphrase
    ? undefined
    : (input.e2eePassphrase && input.e2eePassphrase.length > 0
      ? input.e2eePassphrase
      : existingSecret?.e2eePassphrase);

  const targetChanged = stored.git.provider !== provider
    || stored.git.apiBaseUrl !== apiBaseUrl
    || stored.git.owner !== owner
    || stored.git.repo !== repo
    || stored.git.branch !== branch
    || stored.git.pathPrefix !== pathPrefix;
  const scopeChanged = stableJson(stored.git.scope) !== stableJson(scope);

  await saveRemoteSyncSecret({
    id: 'sync-git',
    provider,
    apiBaseUrl,
    owner,
    repo,
    branch,
    pathPrefix,
    token,
    ...(e2eePassphrase ? { e2eePassphrase } : {}),
  });

  const nextStored: StoredRemoteSyncConfig = {
    ...stored,
    activeProvider: 'git',
    git: {
      ...stored.git,
      enabled: true,
      connected: targetChanged ? false : stored.git.connected,
      provider,
      apiBaseUrl,
      owner,
      repo,
      branch,
      pathPrefix,
      scope,
      lastError: undefined,
      ...(targetChanged ? {
        syncRootId: undefined,
        lastBoardRev: undefined,
        lastBookmarksRev: undefined,
        lastLocalBoardDigest: undefined,
        lastLocalBookmarksDigest: undefined,
      } : scopeChanged ? {
        lastLocalBoardDigest: undefined,
        lastLocalBookmarksDigest: undefined,
      } : {}),
    },
  };
  await writeJsonLocalHandle(REMOTE_SYNC_CONFIG_HANDLE_ID, nextStored);
  if (targetChanged) await deleteLocalHandle(remoteNoteBaselinesHandleId('git'));
  const config = await getRemoteSyncConfig();
  void syncRemoteSyncAlarm(config).catch(() => {});
  return config;
}

export async function disconnectRemoteProvider(provider: RemoteProviderKind): Promise<RemoteSyncConfigState> {
  await clearRemoteSyncSecret(provider === 'webdav' ? 'sync-webdav' : 'sync-git');
  await deleteLocalHandle(remoteNoteBaselinesHandleId(provider));
  const stored = await readStoredRemoteSyncConfig();
  const other: RemoteProviderKind = provider === 'webdav' ? 'git' : 'webdav';
  const nextActive: RemoteProviderKind | null = stored.activeProvider === provider
    ? (stored[other].enabled && stored[other].connected ? other : null)
    : stored.activeProvider;

  const resetMeta = {
    enabled: false,
    connected: false,
    syncRootId: undefined,
    lastBoardRev: undefined,
    lastBookmarksRev: undefined,
    lastError: undefined,
    lastLocalBoardDigest: undefined,
    lastLocalBookmarksDigest: undefined,
  };
  const nextStored: StoredRemoteSyncConfig = {
    ...stored,
    activeProvider: nextActive,
    ...(provider === 'webdav'
      ? { webdav: { ...stored.webdav, ...resetMeta } }
      : { git: { ...stored.git, ...resetMeta } }),
  };
  await writeJsonLocalHandle(REMOTE_SYNC_CONFIG_HANDLE_ID, nextStored);
  const config = await getRemoteSyncConfig();
  void syncRemoteSyncAlarm(config).catch(() => {});
  return config;
}

export function getRequiredOriginPattern(
  provider: RemoteProviderKind,
  input?: { endpoint?: string; gitProvider?: GitProviderKind; apiBaseUrl?: string },
): string | undefined {
  try {
    if (provider === 'webdav') {
      if (!input?.endpoint?.trim()) return undefined;
      return normalizeWebDavOriginPattern(input.endpoint);
    }
    return normalizeGitOriginPattern(input?.gitProvider ?? 'github', input?.apiBaseUrl);
  } catch {
    return undefined;
  }
}

export async function buildRemoteStoreForProvider(
  provider: RemoteProviderKind,
): Promise<{ store: RemoteBlobStore; passphrase?: string; config: RemoteSyncConfigState } | undefined> {
  const [config, secret] = await Promise.all([
    getRemoteSyncConfig(),
    getRemoteSyncSecret(provider === 'webdav' ? 'sync-webdav' : 'sync-git'),
  ]);
  if (provider === 'webdav') {
    if (!secret || secret.id !== 'sync-webdav' || !secret.endpoint) return undefined;
    const store = createWebDavBlobStore({
      endpoint: secret.endpoint,
      username: secret.username,
      password: secret.password,
      remoteDir: secret.remoteDir,
    });
    return { store, passphrase: secret.e2eePassphrase, config };
  }
  if (!secret || secret.id !== 'sync-git' || !secret.owner || !secret.repo || !secret.token) return undefined;
  const store = createGitBlobStore({
    provider: secret.provider,
    apiBaseUrl: secret.apiBaseUrl,
    owner: secret.owner,
    repo: secret.repo,
    branch: secret.branch,
    pathPrefix: secret.pathPrefix,
    token: secret.token,
  });
  return { store, passphrase: secret.e2eePassphrase, config };
}

async function resolveProviderContext(
  provider: RemoteProviderKind,
  storeOverride?: RemoteBlobStore,
): Promise<{ store: RemoteBlobStore; passphrase?: string; config: RemoteSyncConfigState; stored: StoredRemoteSyncConfig } | undefined> {
  const [stored, config, secret] = await Promise.all([
    readStoredRemoteSyncConfig(),
    getRemoteSyncConfig(),
    getRemoteSyncSecret(provider === 'webdav' ? 'sync-webdav' : 'sync-git'),
  ]);
  if (storeOverride) {
    return { store: storeOverride, passphrase: secret?.e2eePassphrase, config, stored };
  }
  const built = await buildRemoteStoreForProvider(provider);
  if (!built) return undefined;
  return { ...built, stored };
}

function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

function base64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
  const cleaned = base64.replace(/\s+/g, '');
  const binary = atob(cleaned);
  const buffer = new ArrayBuffer(binary.length);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function readStreamToBytes(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      total += value.byteLength;
    }
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function gzipCompressUtf8(text: string): Promise<string | undefined> {
  if (typeof CompressionStream === 'undefined') return undefined;
  try {
    const raw = new TextEncoder().encode(text);
    const cs = new CompressionStream('gzip');
    const writer = cs.writable.getWriter();
    const writing = writer.write(raw).then(() => writer.close());
    const reading = readStreamToBytes(cs.readable);
    const [, compressed] = await Promise.all([writing, reading]);
    return bytesToBase64(compressed);
  } catch {
    return undefined;
  }
}

async function gzipDecompressUtf8(base64Data: string): Promise<string> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('REMOTE_INVALID_JSON');
  }
  const compressed = base64ToBytes(base64Data);
  const ds = new DecompressionStream('gzip');
  const writer = ds.writable.getWriter();
  const writing = writer.write(compressed).then(() => writer.close());
  const reading = readStreamToBytes(ds.readable);
  const [, decompressed] = await Promise.all([writing, reading]);
  return new TextDecoder('utf-8', { fatal: true }).decode(decompressed);
}

function isGzipEnvelope(value: unknown): value is { format: 'dotmark-gzip'; version: 1; alg: 'gzip'; data: string } {
  const rec = asRecord(value);
  return Boolean(
    rec
    && rec.format === GZIP_ENVELOPE_FORMAT
    && rec.version === GZIP_ENVELOPE_VERSION
    && rec.alg === 'gzip'
    && typeof rec.data === 'string'
    && rec.data.length > 0,
  );
}

async function unwrapPossiblyCompressedJson<T>(rawJson: string): Promise<T> {
  const parsed: unknown = JSON.parse(rawJson);
  if (isGzipEnvelope(parsed)) {
    const decompressed = await gzipDecompressUtf8(parsed.data);
    return JSON.parse(decompressed) as T;
  }
  return parsed as T;
}

async function compressJsonIfSmaller(rawJson: string, minBytes: number): Promise<string> {
  if (rawJson.length < minBytes) return rawJson;
  const b64 = await gzipCompressUtf8(rawJson);
  if (!b64) return rawJson;
  const wrapped = JSON.stringify({
    format: GZIP_ENVELOPE_FORMAT,
    version: GZIP_ENVELOPE_VERSION,
    alg: 'gzip',
    data: b64,
  });
  return wrapped.length < rawJson.length * 0.88 ? wrapped : rawJson;
}

async function decodeRemoteJson<T>(
  raw: string,
  passphrase: string | undefined,
): Promise<{ data: T; wasEncrypted: boolean }> {
  if (isEncryptedRemotePayload(raw)) {
    if (!passphrase || !passphrase.trim()) {
      throw new Error('E2EE_PASSPHRASE_REQUIRED');
    }
    let plaintext: string;
    try {
      plaintext = await decryptRemotePayload(raw, passphrase);
    } catch (error) {
      const code = error instanceof Error ? error.message : 'E2EE_DECRYPT_FAILED';
      throw new Error(code === 'E2EE_PASSPHRASE_REQUIRED' ? 'E2EE_PASSPHRASE_REQUIRED' : 'E2EE_DECRYPT_FAILED');
    }
    try {
      return { data: await unwrapPossiblyCompressedJson<T>(plaintext), wasEncrypted: true };
    } catch {
      throw new Error('E2EE_DECRYPT_FAILED');
    }
  }
  try {
    return { data: await unwrapPossiblyCompressedJson<T>(raw), wasEncrypted: false };
  } catch {
    throw new Error('REMOTE_INVALID_JSON');
  }
}

async function encodeRemoteJson(
  payload: unknown,
  e2eeEnabled: boolean,
  passphrase: string | undefined,
): Promise<string> {
  const rawJson = JSON.stringify(payload);
  if (!e2eeEnabled) {
    return compressJsonIfSmaller(rawJson, GZIP_PLAIN_MIN_BYTES);
  }
  if (!passphrase || !passphrase.trim()) {
    throw new Error('E2EE_PASSPHRASE_REQUIRED');
  }
  const compact = await compressJsonIfSmaller(rawJson, GZIP_E2EE_MIN_BYTES);
  return encryptRemotePayload(compact, passphrase);
}

function normalizeRemoteBoardSnapshot(raw: unknown): {
  snapshot: BoardSyncSnapshot;
  syncRootId?: string;
  tombstoneWatermark: number;
} {
  const rec = asRecord(raw);
  if (!rec) throw new Error('REMOTE_INVALID_JSON');
  const projects = Array.isArray(rec.projects) ? (rec.projects as SyncedProject[]) : [];
  const boardGroups = Array.isArray(rec.boardGroups) ? (rec.boardGroups as SyncedBoardGroup[]) : [];
  const items = Array.isArray(rec.items)
    ? (rec.items as SyncedItem[]).map(item => stripLocalOnlyItemFields(item))
    : [];
  const notes = Array.isArray(rec.notes)
    ? (rec.notes as SyncedNote[]).map(note => ({ ...note, anchors: sanitizeNoteAnchors(note.anchors) }))
    : [];
  const purges = Array.isArray(rec.purges) ? (rec.purges as PurgeTombstone[]) : [];
  return {
    snapshot: { projects, boardGroups, items, notes, purges },
    syncRootId: asString(rec.syncRootId),
    tombstoneWatermark: asNumber(rec.tombstoneWatermark) ?? 0,
  };
}

function stripLocalBookmarkFields(entry: LocalBookmarkEntry): LocalBookmarkEntry {
  const copy: LocalBookmarkEntry = { ...entry };
  delete copy.chromeBookmarkId;
  delete copy.lastSyncedVersion;
  return copy;
}

function normalizeRemoteBookmarksFile(raw: unknown): {
  store: LocalBookmarksStore;
  syncRootId?: string;
  tombstoneWatermark: number;
} {
  const rec = asRecord(raw);
  const storeRec = asRecord(rec?.store);
  if (!rec || !storeRec) throw new Error('REMOTE_INVALID_JSON');
  const bookmarks = Array.isArray(storeRec.bookmarks)
    ? (storeRec.bookmarks as LocalBookmarkEntry[]).map(stripLocalBookmarkFields)
    : [];
  const structure = hasNodesInBookmarkTree(storeRec.structure as BookmarkTreeSnapshot | undefined)
    ? (storeRec.structure as BookmarkTreeSnapshot)
    : undefined;
  return {
    store: {
      updatedAt: asNumber(storeRec.updatedAt) ?? 0,
      ...(asString(storeRec.deviceId) ? { deviceId: asString(storeRec.deviceId) } : {}),
      bookmarks,
      ...(structure ? { structure } : {}),
    },
    syncRootId: asString(rec.syncRootId),
    tombstoneWatermark: asNumber(rec.tombstoneWatermark) ?? 0,
  };
}

function partitionPrivateBoard(
  local: BoardSyncSnapshot,
  privateProjectIds: ReadonlySet<string>,
): PrivateBoardPartition {
  if (!privateProjectIds.size) {
    return {
      publicSnapshot: local,
      privateProjects: [],
      privateGroups: [],
      privateItems: [],
      privateNotes: [],
      privatePurges: [],
      privateProjectIds: new Set(),
      privateGroupIds: new Set(),
      privateItemIds: new Set(),
      privateItemKeys: new Set(),
      privateNoteIds: new Set(),
    };
  }
  const privProjectSet = new Set(privateProjectIds);
  const privateProjects: SyncedProject[] = [];
  const publicProjects: SyncedProject[] = [];
  for (const project of local.projects) {
    if (privProjectSet.has(project.id)) privateProjects.push(project);
    else publicProjects.push(project);
  }

  const privateGroups: SyncedBoardGroup[] = [];
  const publicGroups: SyncedBoardGroup[] = [];
  const privateGroupIds = new Set<string>();
  for (const group of local.boardGroups ?? []) {
    if (privProjectSet.has(group.projectId)) {
      privateGroups.push(group);
      privateGroupIds.add(group.id);
    } else {
      publicGroups.push(group);
    }
  }

  const privateItems: SyncedItem[] = [];
  const publicItems: SyncedItem[] = [];
  const privateItemIds = new Set<string>();
  const privateItemKeys = new Set<string>();
  for (const item of local.items) {
    if (item.projectId !== null && privProjectSet.has(item.projectId)) {
      privateItems.push(item);
      privateItemIds.add(item.id);
      if (item.canonicalKey) privateItemKeys.add(item.canonicalKey);
    } else {
      publicItems.push(item);
    }
  }

  const privateNotes: SyncedNote[] = [];
  const publicNotes: SyncedNote[] = [];
  const privateNoteIds = new Set<string>();
  for (const note of local.notes) {
    if (privateItemIds.has(note.itemId)) {
      privateNotes.push(note);
      privateNoteIds.add(note.id);
    } else {
      publicNotes.push(note);
    }
  }

  const privatePurges: PurgeTombstone[] = [];
  const publicPurges: PurgeTombstone[] = [];
  for (const purge of local.purges ?? []) {
    const isPrivatePurge = (purge.entity === 'projects' && privProjectSet.has(purge.id))
      || (purge.entity === 'boardGroups' && privateGroupIds.has(purge.id))
      || (purge.entity === 'items' && (privateItemIds.has(purge.id) || Boolean(purge.canonicalKey && privateItemKeys.has(purge.canonicalKey))))
      || (purge.entity === 'notes' && privateNoteIds.has(purge.id));
    if (isPrivatePurge) privatePurges.push(purge);
    else publicPurges.push(purge);
  }

  return {
    publicSnapshot: {
      projects: publicProjects,
      boardGroups: publicGroups,
      items: publicItems,
      notes: publicNotes,
      purges: publicPurges,
    },
    privateProjects,
    privateGroups,
    privateItems,
    privateNotes,
    privatePurges,
    privateProjectIds: privProjectSet,
    privateGroupIds,
    privateItemIds,
    privateItemKeys,
    privateNoteIds,
  };
}

function reattachPrivateBoard(
  publicSnapshot: BoardSyncSnapshot,
  partition: PrivateBoardPartition,
): BoardSyncSnapshot {
  if (!partition.privateProjectIds.size) return publicSnapshot;
  const projects = [
    ...publicSnapshot.projects.filter(p => !partition.privateProjectIds.has(p.id)),
    ...partition.privateProjects,
  ];
  const boardGroups = [
    ...(publicSnapshot.boardGroups ?? []).filter(
      g => !partition.privateProjectIds.has(g.projectId) && !partition.privateGroupIds.has(g.id),
    ),
    ...partition.privateGroups,
  ];
  const droppedPublicItemIds = new Set<string>();
  const items = [
    ...publicSnapshot.items.filter(i => {
      if (partition.privateItemIds.has(i.id) || partition.privateItemKeys.has(i.canonicalKey)) {
        droppedPublicItemIds.add(i.id);
        return false;
      }
      return true;
    }),
    ...partition.privateItems,
  ];
  const notes = [
    ...publicSnapshot.notes.filter(
      n => !partition.privateItemIds.has(n.itemId) && !droppedPublicItemIds.has(n.itemId) && !partition.privateNoteIds.has(n.id),
    ),
    ...partition.privateNotes,
  ];
  const purgeByKey = new Map<string, PurgeTombstone>();
  for (const purge of publicSnapshot.purges ?? []) {
    const targetsPrivate = (purge.entity === 'projects' && partition.privateProjectIds.has(purge.id))
      || (purge.entity === 'boardGroups' && partition.privateGroupIds.has(purge.id))
      || (purge.entity === 'items' && (partition.privateItemIds.has(purge.id) || Boolean(purge.canonicalKey && partition.privateItemKeys.has(purge.canonicalKey))))
      || (purge.entity === 'notes' && partition.privateNoteIds.has(purge.id));
    if (!targetsPrivate) purgeByKey.set(`${purge.entity}:${purge.id}`, purge);
  }
  for (const purge of partition.privatePurges) {
    purgeByKey.set(`${purge.entity}:${purge.id}`, purge);
  }
  return { projects, boardGroups, items, notes, purges: [...purgeByKey.values()] };
}

function classifyChromeRoot(node: chrome.bookmarks.BookmarkTreeNode): BookmarkRootKey {
  if (isBookmarksBarNode(node)) return 'bookmarks-bar';
  if (node.folderType === 'mobile' || node.id === '3') return 'mobile';
  return 'other';
}

async function resolvePrivateBookmarkFilter(enabled: boolean): Promise<PrivateBookmarkFilter> {
  const empty: PrivateBookmarkFilter = { privateChromeBookmarkIds: new Set(), privateFolderPrefixes: [] };
  if (!enabled) return empty;
  const privateIds = new Set(await getPrivateBookmarkFolderIds().catch((): string[] => []));
  if (!privateIds.size) return empty;

  const bookmarksApi = globalThis.chrome?.bookmarks;
  if (!bookmarksApi) return empty;

  const privateChromeBookmarkIds = new Set<string>();
  const privateFolderPrefixes: Array<{ rootFolder: BookmarkRootKey; pathLower: string[] }> = [];

  if (typeof bookmarksApi.getTree === 'function') {
    try {
      const tree = await bookmarksApi.getTree();
      const containers = tree.flatMap(root => root.children ?? []).filter(node => node.url === undefined);
      for (const container of containers) {
        const rootFolder = classifyChromeRoot(container);
        const walk = (nodes: readonly chrome.bookmarks.BookmarkTreeNode[], path: string[], insidePrivate: boolean) => {
          for (const node of nodes) {
            if (node.url !== undefined) {
              if (insidePrivate) privateChromeBookmarkIds.add(node.id);
              continue;
            }
            const seg = normalizeFolderSegment(node.title);
            const nextPath = seg ? [...path, seg] : path;
            const isPriv = insidePrivate || privateIds.has(node.id);
            if (!insidePrivate && privateIds.has(node.id) && nextPath.length > 0) {
              privateFolderPrefixes.push({
                rootFolder,
                pathLower: nextPath.map(s => s.toLocaleLowerCase()),
              });
            }
            if (node.children?.length) walk(node.children, nextPath, isPriv);
          }
        };
        walk(container.children ?? [], [], false);
      }
      return { privateChromeBookmarkIds, privateFolderPrefixes };
    } catch {
      // Fall through to getSubTree fallback if getTree fails.
    }
  }

  if (typeof bookmarksApi.getSubTree === 'function') {
    for (const folderId of privateIds) {
      try {
        const subTree = await bookmarksApi.getSubTree(folderId);
        const walkSub = (nodes: readonly chrome.bookmarks.BookmarkTreeNode[]) => {
          for (const node of nodes) {
            if (node.url !== undefined) privateChromeBookmarkIds.add(node.id);
            else if (node.children?.length) walkSub(node.children);
          }
        };
        walkSub(subTree);
      } catch {
        // Ignore missing/deleted bookmark folder IDs.
      }
    }
  }
  return { privateChromeBookmarkIds, privateFolderPrefixes };
}

function isEntryInPrivateBookmarkFolder(entry: LocalBookmarkEntry, filter: PrivateBookmarkFilter): boolean {
  if (entry.chromeBookmarkId && filter.privateChromeBookmarkIds.has(entry.chromeBookmarkId)) return true;
  if (!filter.privateFolderPrefixes.length || !entry.folderPath.length) return false;
  const entryPathLower = entry.folderPath.map(s => s.toLocaleLowerCase());
  return filter.privateFolderPrefixes.some(prefix =>
    (!entry.rootFolder || entry.rootFolder === prefix.rootFolder)
    && entryPathLower.length >= prefix.pathLower.length
    && prefix.pathLower.every((seg, i) => entryPathLower[i] === seg),
  );
}

function prunePrivateTreeSnapshot(
  structure: BookmarkTreeSnapshot | undefined,
  filter: PrivateBookmarkFilter,
): BookmarkTreeSnapshot | undefined {
  if (!hasNodesInBookmarkTree(structure)) return undefined;
  if (!filter.privateFolderPrefixes.length) return structure;
  const pruneNodes = (
    rootFolder: BookmarkRootKey,
    nodes: readonly BookmarkSnapshotNode[],
    pathLower: string[],
  ): BookmarkSnapshotNode[] => {
    const out: BookmarkSnapshotNode[] = [];
    for (const node of nodes) {
      if (node.kind === 'bookmark') {
        out.push(node);
        continue;
      }
      const nextPath = [...pathLower, node.title.toLocaleLowerCase()];
      const matchesPrivate = filter.privateFolderPrefixes.some(prefix =>
        prefix.rootFolder === rootFolder
        && nextPath.length >= prefix.pathLower.length
        && prefix.pathLower.every((seg, i) => nextPath[i] === seg),
      );
      if (matchesPrivate) continue;
      out.push({ ...node, children: pruneNodes(rootFolder, node.children, nextPath) });
    }
    return out;
  };
  const roots: Partial<Record<BookmarkRootKey, BookmarkSnapshotNode[]>> = {};
  for (const key of BOOKMARK_ROOT_KEYS) {
    const pruned = pruneNodes(key, structure.roots[key] ?? [], []);
    if (pruned.length) roots[key] = pruned;
  }
  return hasNodesInBookmarkTree({ roots }) ? { roots } : undefined;
}

function partitionPrivateBookmarks(
  store: LocalBookmarksStore,
  filter: PrivateBookmarkFilter,
): { publicStore: LocalBookmarksStore; privateEntries: LocalBookmarkEntry[] } {
  if (!filter.privateChromeBookmarkIds.size && !filter.privateFolderPrefixes.length) {
    return { publicStore: store, privateEntries: [] };
  }
  const publicEntries: LocalBookmarkEntry[] = [];
  const privateEntries: LocalBookmarkEntry[] = [];
  for (const entry of store.bookmarks) {
    if (isEntryInPrivateBookmarkFolder(entry, filter)) privateEntries.push(entry);
    else publicEntries.push(entry);
  }
  const structure = prunePrivateTreeSnapshot(store.structure, filter);
  return {
    publicStore: {
      updatedAt: store.updatedAt,
      ...(store.deviceId ? { deviceId: store.deviceId } : {}),
      bookmarks: publicEntries,
      ...(structure ? { structure } : {}),
    },
    privateEntries,
  };
}

function reattachPrivateBookmarks(
  publicStore: LocalBookmarksStore,
  privateEntries: readonly LocalBookmarkEntry[],
  originalStructure?: BookmarkTreeSnapshot,
): LocalBookmarksStore {
  if (!privateEntries.length) return publicStore;
  const privateIds = new Set(privateEntries.map(e => e.id));
  return {
    ...publicStore,
    bookmarks: [
      ...publicStore.bookmarks.filter(e => !privateIds.has(e.id)),
      ...privateEntries,
    ],
    ...(originalStructure ? { structure: originalStructure } : {}),
  };
}

function sanitizeBookmarksStoreForUpload(store: LocalBookmarksStore): LocalBookmarksStore {
  return {
    updatedAt: store.updatedAt,
    ...(store.deviceId ? { deviceId: store.deviceId } : {}),
    bookmarks: store.bookmarks.map(stripLocalBookmarkFields),
    ...(hasNodesInBookmarkTree(store.structure) ? { structure: store.structure } : {}),
  };
}

function countActiveBoardSnapshot(snapshot: BoardSyncSnapshot): { projects: number; items: number; notes: number } {
  const projects = snapshot.projects.filter(p => p.deletedAt === null && p.archivedAt === null).length;
  const activeItems = snapshot.items.filter(i => i.deletedAt === null);
  const itemIds = new Set(activeItems.map(i => i.id));
  const notes = snapshot.notes.filter(
    n => n.deletedAt === null && itemIds.has(n.itemId) && Boolean(n.handwrittenMd.trim() || n.aiSummaryMd.trim()),
  ).length;
  return { projects, items: activeItems.length, notes };
}

const hasBoardData = (counts: { projects: number; items: number; notes: number }): boolean =>
  counts.projects > 0 || counts.items > 0 || counts.notes > 0;

function boardBodySignature(snapshot: BoardSyncSnapshot | undefined): string {
  if (!snapshot) return '';
  return stableJson({
    projects: snapshot.projects,
    boardGroups: snapshot.boardGroups ?? [],
    items: snapshot.items.map(stripLocalOnlyItemFields),
    notes: snapshot.notes,
    purges: snapshot.purges ?? [],
  });
}

function bookmarksBodySignature(store: LocalBookmarksStore | undefined): string {
  if (!store) return '';
  return stableJson({
    bookmarks: store.bookmarks.map(stripLocalBookmarkFields),
    structure: hasNodesInBookmarkTree(store.structure) ? store.structure : null,
  });
}

function computeLocalBoardDigest(snapshot: BoardSyncSnapshot, privateProjectIds: readonly string[]): string {
  const maxTs = maxSnapshotTimestamp(snapshot);
  const privKey = [...privateProjectIds].sort().join(',');
  return `${maxTs}:${snapshot.projects.length}:${(snapshot.boardGroups ?? []).length}:${snapshot.items.length}:${snapshot.notes.length}:${(snapshot.purges ?? []).length}:${privKey}`;
}

function computeLocalBookmarksDigest(store: LocalBookmarksStore, privateFolderIds: readonly string[]): string {
  const privKey = [...privateFolderIds].sort().join(',');
  return `${store.updatedAt}:${store.bookmarks.length}:${countActiveBookmarks(store.bookmarks)}:${privKey}`;
}

function formatRemoteLabel(provider: RemoteProviderKind, config: RemoteSyncConfigState): string {
  if (provider === 'webdav') {
    const dir = config.webdav.remoteDir ? `/${config.webdav.remoteDir}` : '';
    return `${config.webdav.endpoint}${dir}` || 'WebDAV';
  }
  const branch = config.git.branch || 'main';
  return config.git.owner && config.git.repo
    ? `${config.git.owner}/${config.git.repo} (${branch})`
    : config.git.provider;
}

async function resolveAuthorizedBookmarksApi(): Promise<typeof chrome.bookmarks | undefined> {
  const api = globalThis.chrome?.bookmarks;
  if (!api || typeof api.getTree !== 'function') return undefined;
  const permissions = globalThis.chrome?.permissions;
  if (typeof permissions?.contains === 'function') {
    const granted = await permissions.contains(BOOKMARK_PERMISSION).catch(() => false);
    if (!granted) return undefined;
  }
  return api;
}

async function updateProviderMeta(
  provider: RemoteProviderKind,
  patch: Partial<StoredProviderMeta>,
): Promise<void> {
  const stored = await readStoredRemoteSyncConfig();
  const nextStored: StoredRemoteSyncConfig = {
    ...stored,
    ...(provider === 'webdav'
      ? { webdav: { ...stored.webdav, ...patch } }
      : { git: { ...stored.git, ...patch } }),
  };
  await writeJsonLocalHandle(REMOTE_SYNC_CONFIG_HANDLE_ID, nextStored);
}

export async function testRemoteConnection(
  provider: RemoteProviderKind,
  storeOverride?: RemoteBlobStore,
): Promise<RemoteTestResult> {
  const ctx = await resolveProviderContext(provider, storeOverride);
  if (!ctx) return { ok: false, error: 'NOT_CONFIGURED' };
  const result = await ctx.store.testConnection();
  await updateProviderMeta(provider, { lastError: result.ok ? undefined : result.error }).catch(() => {});
  return result;
}

export async function inspectRemoteInitialSync(
  provider: RemoteProviderKind,
  storeOverride?: RemoteBlobStore,
): Promise<RemoteInitialSyncContext> {
  const ctx = await resolveProviderContext(provider, storeOverride);
  if (!ctx) throw new Error('NOT_CONFIGURED');
  const { store, passphrase, config, stored } = ctx;
  const meta = stored[provider];
  const { scope } = meta;
  const now = Date.now();

  const [localBoardRaw, privateProjectIds, localBookmarksRaw, privateBookmarkFilter] = await Promise.all([
    scope.syncBoard ? getBoardSyncSnapshot(now) : Promise.resolve<BoardSyncSnapshot>({ projects: [], boardGroups: [], items: [], notes: [], purges: [] }),
    scope.syncBoard && scope.excludePrivateFolders ? getPrivateProjectIds().catch((): string[] => []) : Promise.resolve<string[]>([]),
    scope.syncBookmarks ? getLocalBookmarksStore() : Promise.resolve<LocalBookmarksStore>({ updatedAt: 0, bookmarks: [] }),
    scope.syncBookmarks ? resolvePrivateBookmarkFilter(scope.excludePrivateFolders) : Promise.resolve<PrivateBookmarkFilter>({ privateChromeBookmarkIds: new Set(), privateFolderPrefixes: [] }),
  ]);

  const boardPartition = partitionPrivateBoard(localBoardRaw, new Set(privateProjectIds));
  const localBoardCounts = countActiveBoardSnapshot(boardPartition.publicSnapshot);
  const { publicStore: localPublicBookmarks } = partitionPrivateBookmarks(localBookmarksRaw, privateBookmarkFilter);
  const localBookmarkCount = countActiveBookmarks(localPublicBookmarks.bookmarks);

  let remoteEncrypted = false;
  let remoteBoardCounts = { projects: 0, items: 0, notes: 0 };
  let remoteBookmarkCount = 0;

  if (scope.syncBoard) {
    const boardRev = await store.read(REMOTE_BOARD_STATE_FILENAME);
    if (boardRev.content !== null) {
      if (isEncryptedRemotePayload(boardRev.content)) remoteEncrypted = true;
      const { data } = await decodeRemoteJson<RemoteBoardStateFile>(boardRev.content, passphrase);
      const parsed = normalizeRemoteBoardSnapshot(data);
      remoteBoardCounts = countActiveBoardSnapshot(parsed.snapshot);
    }
  }

  if (scope.syncBookmarks) {
    const bmRev = await store.read(REMOTE_BOOKMARKS_STATE_FILENAME);
    if (bmRev.content !== null) {
      if (isEncryptedRemotePayload(bmRev.content)) remoteEncrypted = true;
      const { data } = await decodeRemoteJson<RemoteBookmarksStateFile>(bmRev.content, passphrase);
      const parsed = normalizeRemoteBookmarksFile(data);
      remoteBookmarkCount = countActiveBookmarks(parsed.store.bookmarks);
    }
  }

  const initialUnpaired = !meta.connected || !meta.syncRootId;
  const boardConflict = scope.syncBoard && hasBoardData(localBoardCounts) && hasBoardData(remoteBoardCounts);
  const bookmarksConflict = scope.syncBookmarks && localBookmarkCount > 0 && remoteBookmarkCount > 0;

  return {
    provider,
    remoteLabel: formatRemoteLabel(provider, config),
    needsChoice: initialUnpaired && (boardConflict || bookmarksConflict),
    remoteEncrypted,
    localBoardCounts,
    remoteBoardCounts,
    localBookmarkCount,
    remoteBookmarkCount,
  };
}

export async function buildPreRemoteSyncBackup(
  provider: RemoteProviderKind,
  mode: 'remote' | 'local',
  storeOverride?: RemoteBlobStore,
): Promise<{ boardJson?: string; bookmarksHtml?: string }> {
  const ctx = await resolveProviderContext(provider, storeOverride);
  if (!ctx) throw new Error('NOT_CONFIGURED');
  const { store, passphrase, stored } = ctx;
  const { scope } = stored[provider];
  const result: { boardJson?: string; bookmarksHtml?: string } = {};

  if (mode === 'remote') {
    if (scope.syncBoard) {
      const exported = buildDotMarkJson(await exportLibraryData({ includePreferences: true, includeNotes: true }));
      result.boardJson = JSON.stringify(exported, null, 2);
    }
    if (scope.syncBookmarks) {
      result.bookmarksHtml = (await getLocalBookmarksBackupHtml()) ?? buildBookmarkHtml([]);
    }
    return result;
  }

  // mode === 'local': back up remote state before overwriting remote with local.
  if (scope.syncBoard) {
    const boardRev = await store.read(REMOTE_BOARD_STATE_FILENAME);
    if (boardRev.content !== null) {
      const { data } = await decodeRemoteJson<RemoteBoardStateFile>(boardRev.content, passphrase);
      const parsed = normalizeRemoteBoardSnapshot(data);
      const exported = buildDotMarkJson(projectExportedLibraryData(
        parsed.snapshot.projects,
        parsed.snapshot.items,
        parsed.snapshot.notes,
        undefined,
        parsed.snapshot.boardGroups ?? [],
      ));
      result.boardJson = JSON.stringify(exported, null, 2);
    }
  }
  if (scope.syncBookmarks) {
    const bmRev = await store.read(REMOTE_BOOKMARKS_STATE_FILENAME);
    if (bmRev.content !== null) {
      const { data } = await decodeRemoteJson<RemoteBookmarksStateFile>(bmRev.content, passphrase);
      const parsed = normalizeRemoteBookmarksFile(data);
      const active = parsed.store.bookmarks.filter(e => e.deletedAt === null);
      if (active.length > 0 || hasNodesInBookmarkTree(parsed.store.structure)) {
        result.bookmarksHtml = buildBookmarkHtml(active, parsed.store.structure);
      }
    }
  }
  return result;
}

async function syncBoardDomain(params: {
  provider: RemoteProviderKind;
  store: RemoteBlobStore;
  passphrase: string | undefined;
  scope: RemoteSyncScope;
  mode: RemoteInitialSyncMode;
  deviceId: string;
  initialSyncRootId: string | undefined;
  now: number;
}): Promise<{
  boardPulled: number;
  boardPushed: boolean;
  boardNoteConflicts: number;
  localChanged: boolean;
  finalRev: string | null;
  syncRootId: string;
  localDigest: string;
}> {
  const { provider, store, passphrase, scope, mode, deviceId, now } = params;
  const privateProjectIdsList = scope.excludePrivateFolders
    ? await getPrivateProjectIds().catch((): string[] => [])
    : [];
  const privateProjectSet = new Set(privateProjectIdsList);
  const localNoteBaselines = await readRemoteNoteBaselines(provider);

  let boardPulled = 0;
  let boardPushed = false;
  let boardNoteConflicts = 0;
  let localChanged = false;
  let syncRootId = params.initialSyncRootId ?? createUuid();

  for (let attempt = 0; attempt <= MAX_CAS_RETRIES; attempt++) {
    const remoteRev = await store.read(REMOTE_BOARD_STATE_FILENAME);
    let remoteSnapshot: BoardSyncSnapshot | undefined;
    let remoteWatermark = 0;
    let remoteSyncRootId: string | undefined;
    let wasEncrypted = false;

    if (remoteRev.content !== null) {
      if (mode === 'local') {
        if (isEncryptedRemotePayload(remoteRev.content)) {
          const decoded = await decodeRemoteJson<RemoteBoardStateFile>(remoteRev.content, passphrase);
          try {
            const parsed = normalizeRemoteBoardSnapshot(decoded.data);
            remoteSyncRootId = parsed.syncRootId;
            if (parsed.syncRootId && !params.initialSyncRootId) syncRootId = parsed.syncRootId;
            remoteWatermark = parsed.tombstoneWatermark;
          } catch {
            // Overwriting remote authoritatively in 'local' mode after verifying passphrase.
          }
        } else {
          try {
            const parsed = normalizeRemoteBoardSnapshot(JSON.parse(remoteRev.content));
            remoteSyncRootId = parsed.syncRootId;
            if (parsed.syncRootId && !params.initialSyncRootId) syncRootId = parsed.syncRootId;
            remoteWatermark = parsed.tombstoneWatermark;
          } catch {
            // Overwriting remote authoritatively in 'local' mode.
          }
        }
      } else {
        const decoded = await decodeRemoteJson<RemoteBoardStateFile>(remoteRev.content, passphrase);
        wasEncrypted = decoded.wasEncrypted;
        const parsed = normalizeRemoteBoardSnapshot(decoded.data);
        remoteSnapshot = parsed.snapshot;
        remoteWatermark = parsed.tombstoneWatermark;
        remoteSyncRootId = parsed.syncRootId;
        if (parsed.syncRootId) syncRootId = parsed.syncRootId;
        const maxRemoteTs = maxSnapshotTimestamp(remoteSnapshot);
        if (maxRemoteTs > 0) observeRemoteHlc(maxRemoteTs);
      }
    }

    const localSnapshot = await getBoardSyncSnapshot(now);
    const partition = partitionPrivateBoard(localSnapshot, privateProjectSet);
    const localPublic = partition.publicSnapshot;

    let targetPublic: BoardSyncSnapshot;
    let shouldWriteRemote = false;

    if (mode === 'merge') {
      if (remoteSnapshot) {
        const alreadyPaired = Boolean(params.initialSyncRootId && remoteSyncRootId && params.initialSyncRootId === remoteSyncRootId);
        const merged = mergeBoardSnapshots(localPublic, remoteSnapshot, {
          preferredItemIds: new Set(remoteSnapshot.items.map(i => i.id)),
          deviceId,
          now,
          baselineNoteHashes: alreadyPaired ? localNoteBaselines : new Map<string, string>(),
        });
        targetPublic = merged.snapshot;
        boardNoteConflicts = merged.stats.notesConflicted;
      } else {
        targetPublic = localPublic;
        boardNoteConflicts = 0;
      }

      const targetLocal = reattachPrivateBoard(targetPublic, partition);
      const applied = await applyRemoteBoardMerge(targetLocal, { origin: 'remote-cloud', now });
      if (applied.changed) {
        localChanged = true;
        boardPulled += applied.projectsWritten + applied.itemsWritten + applied.notesWritten;
      }

      const contentChanged = remoteRev.content === null
        || boardBodySignature(targetPublic) !== boardBodySignature(remoteSnapshot)
        || wasEncrypted !== scope.e2eeEnabled;
      shouldWriteRemote = contentChanged;
    } else if (mode === 'remote') {
      targetPublic = remoteSnapshot ?? { projects: [], boardGroups: [], items: [], notes: [], purges: [] };
      const targetLocal = reattachPrivateBoard(targetPublic, partition);
      const applied = await applyRemoteBoardMerge(targetLocal, { origin: 'remote-cloud', now });
      if (applied.changed) {
        localChanged = true;
        boardPulled += applied.projectsWritten + applied.itemsWritten + applied.notesWritten;
      }
      shouldWriteRemote = remoteRev.content !== null && wasEncrypted !== scope.e2eeEnabled;
    } else {
      targetPublic = localPublic;
      shouldWriteRemote = true;
    }

    if (!shouldWriteRemote) {
      await writeRemoteNoteBaselines(provider, targetPublic.notes, targetPublic.items);
      const latestLocal = await getBoardSyncSnapshot(now);
      return {
        boardPulled,
        boardPushed: false,
        boardNoteConflicts,
        localChanged,
        finalRev: remoteRev.rev,
        syncRootId,
        localDigest: computeLocalBoardDigest(latestLocal, privateProjectIdsList),
      };
    }

    const stateFile: RemoteBoardStateFile = {
      schemaVersion: 1,
      syncRootId,
      updatedAt: Math.max(now, maxSnapshotTimestamp(targetPublic)),
      updatedBy: deviceId,
      tombstoneWatermark: Math.max(remoteWatermark, now - PURGE_TOMBSTONE_TTL_MS),
      projects: targetPublic.projects,
      boardGroups: targetPublic.boardGroups ?? [],
      items: targetPublic.items.map(stripLocalOnlyItemFields),
      notes: targetPublic.notes,
      purges: targetPublic.purges ?? [],
    };
    const payload = await encodeRemoteJson(stateFile, scope.e2eeEnabled, passphrase);
    const writeResult = await store.write(REMOTE_BOARD_STATE_FILENAME, payload, remoteRev.rev);

    if (writeResult.ok) {
      boardPushed = true;
      await writeRemoteNoteBaselines(provider, targetPublic.notes, targetPublic.items);
      const latestLocal = await getBoardSyncSnapshot(now);
      return {
        boardPulled,
        boardPushed,
        boardNoteConflicts,
        localChanged,
        finalRev: writeResult.newRev,
        syncRootId,
        localDigest: computeLocalBoardDigest(latestLocal, privateProjectIdsList),
      };
    }
    if (writeResult.conflict) {
      if (attempt < MAX_CAS_RETRIES) continue;
      throw new Error('REMOTE_CONFLICT');
    }
    throw new Error(writeResult.error || 'REMOTE_WRITE_FAILED');
  }

  throw new Error('REMOTE_CONFLICT');
}

async function syncBookmarksDomain(params: {
  store: RemoteBlobStore;
  passphrase: string | undefined;
  scope: RemoteSyncScope;
  mode: RemoteInitialSyncMode;
  deviceId: string;
  initialSyncRootId: string | undefined;
  now: number;
}): Promise<{
  bookmarksPulled: number;
  bookmarksPushed: boolean;
  finalRev: string | null;
  syncRootId: string;
  localDigest: string;
}> {
  const { store, passphrase, scope, mode, deviceId, now } = params;
  const bookmarksApi = await resolveAuthorizedBookmarksApi();

  // Step 1: Absorb local browser bookmark changes into LocalBookmarksStore first.
  if (bookmarksApi && await hasCompletedBookmarkSync()) {
    await runBookmarkSync(bookmarksApi, { now });
  }

  const privateFolderIdsList = scope.excludePrivateFolders
    ? await getPrivateBookmarkFolderIds().catch((): string[] => [])
    : [];
  const privateFilter = await resolvePrivateBookmarkFilter(scope.excludePrivateFolders);

  let bookmarksPulled = 0;
  let bookmarksPushed = false;
  let syncRootId = params.initialSyncRootId ?? createUuid();

  for (let attempt = 0; attempt <= MAX_CAS_RETRIES; attempt++) {
    const remoteRev = await store.read(REMOTE_BOOKMARKS_STATE_FILENAME);
    let remoteStore: LocalBookmarksStore | undefined;
    let remoteWatermark = 0;
    let wasEncrypted = false;

    if (remoteRev.content !== null) {
      if (mode === 'local') {
        if (isEncryptedRemotePayload(remoteRev.content)) {
          const decoded = await decodeRemoteJson<RemoteBookmarksStateFile>(remoteRev.content, passphrase);
          try {
            const parsed = normalizeRemoteBookmarksFile(decoded.data);
            if (parsed.syncRootId && !params.initialSyncRootId) syncRootId = parsed.syncRootId;
            remoteWatermark = parsed.tombstoneWatermark;
          } catch {
            // Overwriting remote authoritatively in 'local' mode after verifying passphrase.
          }
        } else {
          try {
            const parsed = normalizeRemoteBookmarksFile(JSON.parse(remoteRev.content));
            if (parsed.syncRootId && !params.initialSyncRootId) syncRootId = parsed.syncRootId;
            remoteWatermark = parsed.tombstoneWatermark;
          } catch {
            // Overwriting remote authoritatively in 'local' mode.
          }
        }
      } else {
        const decoded = await decodeRemoteJson<RemoteBookmarksStateFile>(remoteRev.content, passphrase);
        wasEncrypted = decoded.wasEncrypted;
        const parsed = normalizeRemoteBookmarksFile(decoded.data);
        remoteStore = parsed.store;
        remoteWatermark = parsed.tombstoneWatermark;
        if (parsed.syncRootId) syncRootId = parsed.syncRootId;
      }
    }

    const localStore = await getLocalBookmarksStore();
    const { publicStore: localPublicStore, privateEntries } = partitionPrivateBookmarks(localStore, privateFilter);

    let targetPublicStore: LocalBookmarksStore;
    let shouldWriteRemote = false;

    if (mode === 'merge') {
      if (remoteStore) {
        const merged = mergeBookmarkStores(localPublicStore, remoteStore, { now, pruneTombstones: true });
        targetPublicStore = merged.store;
        if (merged.appliedFromRemote > 0) bookmarksPulled += merged.appliedFromRemote;
      } else {
        targetPublicStore = localPublicStore;
      }

      const targetLocalStore = reattachPrivateBookmarks(targetPublicStore, privateEntries, localStore.structure);
      if (bookmarksBodySignature(targetLocalStore) !== bookmarksBodySignature(localStore)) {
        await saveLocalBookmarksStore(targetLocalStore, { now, pruneTombstones: true });
      }

      shouldWriteRemote = remoteRev.content === null
        || bookmarksBodySignature(targetPublicStore) !== bookmarksBodySignature(remoteStore)
        || wasEncrypted !== scope.e2eeEnabled;
    } else if (mode === 'remote') {
      targetPublicStore = remoteStore ?? { updatedAt: now, deviceId, bookmarks: [] };
      const targetLocalStore = reattachPrivateBookmarks(targetPublicStore, privateEntries, localStore.structure);
      await saveLocalBookmarksStore(targetLocalStore, { now, pruneTombstones: true });
      bookmarksPulled = countActiveBookmarks(targetPublicStore.bookmarks);
      shouldWriteRemote = remoteRev.content !== null && wasEncrypted !== scope.e2eeEnabled;
    } else {
      targetPublicStore = localPublicStore;
      shouldWriteRemote = true;
    }

    let finalRev: string | null = remoteRev.rev;
    if (shouldWriteRemote) {
      const cleanStore = sanitizeBookmarksStoreForUpload(targetPublicStore);
      const stateFile: RemoteBookmarksStateFile = {
        schemaVersion: 1,
        syncRootId,
        updatedAt: Math.max(now, cleanStore.updatedAt),
        updatedBy: deviceId,
        tombstoneWatermark: Math.max(remoteWatermark, now - BOOKMARK_TOMBSTONE_WINDOW_MS),
        store: cleanStore,
      };
      const payload = await encodeRemoteJson(stateFile, scope.e2eeEnabled, passphrase);
      const writeResult = await store.write(REMOTE_BOOKMARKS_STATE_FILENAME, payload, remoteRev.rev);
      if (!writeResult.ok) {
        if (writeResult.conflict) {
          if (attempt < MAX_CAS_RETRIES) continue;
          throw new Error('REMOTE_CONFLICT');
        }
        throw new Error(writeResult.error || 'REMOTE_WRITE_FAILED');
      }
      bookmarksPushed = true;
      finalRev = writeResult.newRev;
    }

    // Step 3: Project merged bookmarks back to browser if authorized.
    if (bookmarksApi && (bookmarksPulled > 0 || mode === 'remote')) {
      await runBookmarkSync(bookmarksApi, { now });
    }

    const latestLocalStore = await getLocalBookmarksStore();
    return {
      bookmarksPulled,
      bookmarksPushed,
      finalRev,
      syncRootId,
      localDigest: computeLocalBookmarksDigest(latestLocalStore, privateFolderIdsList),
    };
  }

  throw new Error('REMOTE_CONFLICT');
}

async function runRemoteSyncCore(
  provider: RemoteProviderKind,
  options: {
    mode?: RemoteInitialSyncMode;
    source?: 'manual' | 'auto' | 'alarm';
    storeOverride?: RemoteBlobStore;
  },
): Promise<RemoteSyncResult> {
  const mode: RemoteInitialSyncMode = options.mode ?? 'merge';
  const source = options.source ?? 'manual';

  const ctx = await resolveProviderContext(provider, options.storeOverride);
  if (!ctx) return { status: 'not-configured', provider };
  const { store, passphrase, stored } = ctx;
  const meta = stored[provider];

  if (!options.storeOverride && source !== 'manual' && !meta.enabled) {
    return { status: 'not-configured', provider };
  }
  const { scope } = meta;
  if (!scope.syncBoard && !scope.syncBookmarks) {
    return { status: 'unchanged', provider, syncedAt: meta.lastSyncedAt };
  }

  const now = Date.now();
  const pendingTokenBefore = await getLocalHandle<string>(REMOTE_SYNC_PENDING_HANDLE_ID);

  // Quick-skip on alarm/auto when local state has no pending changes and remote revisions match.
  if (mode === 'merge' && (source === 'alarm' || source === 'auto') && !isPendingSyncToken(pendingTokenBefore)) {
    let localUnchanged = true;

    if (scope.syncBoard) {
      const [localBoard, privProjects] = await Promise.all([
        getBoardSyncSnapshot(now),
        scope.excludePrivateFolders ? getPrivateProjectIds().catch((): string[] => []) : Promise.resolve<string[]>([]),
      ]);
      const digest = computeLocalBoardDigest(localBoard, privProjects);
      if (!meta.lastLocalBoardDigest || meta.lastLocalBoardDigest !== digest) localUnchanged = false;
    }

    if (localUnchanged && scope.syncBookmarks) {
      const [localBm, privFolders, changeLog] = await Promise.all([
        getLocalBookmarksStore(),
        scope.excludePrivateFolders ? getPrivateBookmarkFolderIds().catch((): string[] => []) : Promise.resolve<string[]>([]),
        getBrowserBookmarkChangeLog().catch(() => ({})),
      ]);
      const digest = computeLocalBookmarksDigest(localBm, privFolders);
      const hasBrowserDelta = Object.keys(changeLog).length > 0;
      if (!meta.lastLocalBookmarksDigest || meta.lastLocalBookmarksDigest !== digest || hasBrowserDelta) {
        localUnchanged = false;
      }
    }

    if (localUnchanged) {
      let remoteUnchanged = true;
      let sharedGitHubHeadRev: string | null | undefined;
      const isSharedBranchRev = store.kind === 'git' && stored.git.provider === 'github';
      if (scope.syncBoard) {
        const rev = await store.peekRevision(REMOTE_BOARD_STATE_FILENAME);
        if (isSharedBranchRev) sharedGitHubHeadRev = rev;
        if (!rev || meta.lastBoardRev == null || rev !== meta.lastBoardRev) remoteUnchanged = false;
      }
      if (remoteUnchanged && scope.syncBookmarks) {
        const bmRev = sharedGitHubHeadRev !== undefined
          ? sharedGitHubHeadRev
          : await store.peekRevision(REMOTE_BOOKMARKS_STATE_FILENAME);
        if (!bmRev || meta.lastBookmarksRev == null || bmRev !== meta.lastBookmarksRev) remoteUnchanged = false;
      }
      if (remoteUnchanged) {
        return { status: 'unchanged', provider, syncedAt: meta.lastSyncedAt };
      }
    }
  }

  const deviceId = await getDeviceId();
  let syncRootId = meta.syncRootId;
  let boardPulled = 0;
  let boardPushed = false;
  let boardNoteConflicts = 0;
  let localBoardChanged = false;
  let nextBoardRev = meta.lastBoardRev;
  let nextBoardDigest = meta.lastLocalBoardDigest;

  let bookmarksPulled = 0;
  let bookmarksPushed = false;
  let nextBookmarksRev = meta.lastBookmarksRev;
  let nextBookmarksDigest = meta.lastLocalBookmarksDigest;

  try {
    if (scope.syncBoard) {
      const boardRes = await syncBoardDomain({
        provider, store, passphrase, scope, mode, deviceId, initialSyncRootId: syncRootId, now,
      });
      boardPulled = boardRes.boardPulled;
      boardPushed = boardRes.boardPushed;
      boardNoteConflicts = boardRes.boardNoteConflicts;
      localBoardChanged = boardRes.localChanged;
      nextBoardRev = boardRes.finalRev;
      nextBoardDigest = boardRes.localDigest;
      syncRootId = boardRes.syncRootId;
    }

    if (scope.syncBookmarks) {
      const bmRes = await syncBookmarksDomain({
        store, passphrase, scope, mode, deviceId, initialSyncRootId: syncRootId, now,
      });
      bookmarksPulled = bmRes.bookmarksPulled;
      bookmarksPushed = bmRes.bookmarksPushed;
      nextBookmarksRev = bmRes.finalRev;
      nextBookmarksDigest = bmRes.localDigest;
      syncRootId = bmRes.syncRootId;

      // On Git stores where branch HEAD revision advances after writing bookmarks, refresh lastBoardRev.
      if (bookmarksPushed && store.kind === 'git' && scope.syncBoard) {
        const refreshedBoardRev = await store.peekRevision(REMOTE_BOARD_STATE_FILENAME).catch(() => null);
        if (refreshedBoardRev) nextBoardRev = refreshedBoardRev;
      }
    }

    const syncedAt = Date.now();
    await updateProviderMeta(provider, {
      connected: true,
      syncRootId: syncRootId ?? createUuid(),
      lastSyncedAt: syncedAt,
      lastBoardRev: nextBoardRev,
      lastBookmarksRev: nextBookmarksRev,
      lastLocalBoardDigest: nextBoardDigest,
      lastLocalBookmarksDigest: nextBookmarksDigest,
      lastError: undefined,
    });

    const pendingTokenAfter = await getLocalHandle<string>(REMOTE_SYNC_PENDING_HANDLE_ID);
    if (pendingTokenAfter === pendingTokenBefore) {
      await deleteLocalHandle(REMOTE_SYNC_PENDING_HANDLE_ID);
    }

    if (localBoardChanged) notifyLibraryChanged();

    const anyActivity = boardPushed || boardPulled > 0 || bookmarksPushed || bookmarksPulled > 0;
    if (scope.syncBoard) {
      await logDiagnostic('obsidian-export', source === 'manual' ? 'exported' : 'auto-synced');
    }
    if (scope.syncBookmarks && (bookmarksPushed || bookmarksPulled > 0)) {
      await logDiagnostic('bookmark-sync', 'synced');
    }

    return {
      status: anyActivity ? 'synced' : 'unchanged',
      provider,
      ...(scope.syncBoard ? { boardPulled, boardPushed, boardNoteConflicts } : {}),
      ...(scope.syncBookmarks ? { bookmarksPulled, bookmarksPushed } : {}),
      syncedAt,
    };
  } catch (error) {
    const code = error instanceof Error && error.message ? error.message : 'REMOTE_SYNC_FAILED';
    await updateProviderMeta(provider, { lastError: code }).catch(() => {});
    await logDiagnostic('obsidian-export', 'failed');
    return {
      status: 'error',
      provider,
      error: code,
    };
  }
}

export async function runRemoteSync(
  provider: RemoteProviderKind,
  options: {
    mode?: RemoteInitialSyncMode;
    source?: 'manual' | 'auto' | 'alarm';
    storeOverride?: RemoteBlobStore;
  } = {},
): Promise<RemoteSyncResult> {
  const source = options.source ?? 'manual';

  if (source === 'auto' || source === 'alarm') {
    if (remoteSyncRunning || await isWebLockHeld(REMOTE_SYNC_LOCK_NAME)) {
      return { status: 'busy', provider };
    }
    return withWebLock(
      REMOTE_SYNC_LOCK_NAME,
      async () => {
        if (remoteSyncRunning) return { status: 'busy', provider };
        remoteSyncRunning = true;
        try {
          return await runRemoteSyncCore(provider, options);
        } finally {
          remoteSyncRunning = false;
        }
      },
      { ifAvailable: true, onBusy: () => ({ status: 'busy', provider }) },
    );
  }

  return withRemoteSyncMutex(async () => {
    remoteSyncRunning = true;
    try {
      return await runRemoteSyncCore(provider, options);
    } finally {
      remoteSyncRunning = false;
    }
  });
}

// Runtime message helpers so extension UI delegates network calls to the background Service Worker.

async function sendRuntimeRemoteMessage<T>(payload: Record<string, unknown>): Promise<
  | { handled: true; ok: true; data: T }
  | { handled: true; ok: false; error: string; detail?: string }
  | { handled: false }
> {
  const sendMessage = globalThis.chrome?.runtime?.sendMessage;
  if (typeof sendMessage !== 'function') return { handled: false };
  try {
    const response = await sendMessage(payload) as
      | { ok: true; data: T }
      | { ok: false; error?: string; detail?: string }
      | undefined;
    if (!response || typeof response !== 'object') return { handled: false };
    if (response.ok === true) return { handled: true, ok: true, data: response.data };
    return {
      handled: true,
      ok: false,
      error: typeof response.error === 'string' && response.error ? response.error : 'REMOTE_SYNC_FAILED',
      ...(typeof response.detail === 'string' ? { detail: response.detail } : {}),
    };
  } catch {
    return { handled: false };
  }
}

export async function requestRemoteConnectionTest(provider: RemoteProviderKind): Promise<RemoteTestResult> {
  const res = await sendRuntimeRemoteMessage<RemoteTestResult>({ type: REMOTE_SYNC_MSG_TEST, provider });
  if (res.handled) {
    return res.ok ? res.data : { ok: false, error: res.error, ...(res.detail ? { detail: res.detail } : {}) };
  }
  return testRemoteConnection(provider);
}

export async function requestRemoteInitialInspect(provider: RemoteProviderKind): Promise<RemoteInitialSyncContext> {
  const res = await sendRuntimeRemoteMessage<RemoteInitialSyncContext>({ type: REMOTE_SYNC_MSG_INSPECT, provider });
  if (res.handled) {
    if (res.ok) return res.data;
    throw new Error(res.error);
  }
  return inspectRemoteInitialSync(provider);
}

export async function requestRemoteSyncRun(
  provider: RemoteProviderKind,
  options?: { mode?: RemoteInitialSyncMode; source?: 'manual' | 'auto' | 'alarm' },
): Promise<RemoteSyncResult> {
  const res = await sendRuntimeRemoteMessage<RemoteSyncResult>({
    type: REMOTE_SYNC_MSG_RUN,
    provider,
    ...(options?.mode ? { mode: options.mode } : {}),
    ...(options?.source ? { source: options.source } : {}),
  });
  if (res.handled) {
    return res.ok
      ? res.data
      : { status: 'error', provider, error: res.error, ...(res.detail ? { detail: res.detail } : {}) };
  }
  return runRemoteSync(provider, options);
}

export async function runRemoteAutoSyncIfReady(
  source: 'auto' | 'alarm',
  storeOverride?: RemoteBlobStore,
): Promise<RemoteSyncResult | undefined> {
  const cfg = await getRemoteSyncConfig();
  const active = cfg.activeProvider;
  if (!active) return undefined;
  const meta = cfg[active];
  if (!meta.enabled || !meta.scope.autoSync) return undefined;

  if (!storeOverride && active === 'git') {
    const limitedUntil = getGitRateLimitUntil(cfg.git.provider, cfg.git.apiBaseUrl, cfg.git.owner, cfg.git.repo);
    if (limitedUntil > Date.now()) {
      return { status: 'unchanged', provider: active, syncedAt: meta.lastSyncedAt };
    }
  }

  if (meta.connected) {
    return runRemoteSync(active, { source, storeOverride });
  }

  // First-time unpaired auto-sync: safely auto-pair only when no two-sided conflict requires user choice.
  if (remoteSyncRunning || await isWebLockHeld(REMOTE_SYNC_LOCK_NAME)) {
    return { status: 'busy', provider: active };
  }
  try {
    const inspect = await inspectRemoteInitialSync(active, storeOverride);
    if (inspect.needsChoice) {
      return { status: 'unchanged', provider: active, syncedAt: meta.lastSyncedAt };
    }
    return await runRemoteSync(active, { mode: 'merge', source, storeOverride });
  } catch (error) {
    const code = error instanceof Error && error.message ? error.message : 'REMOTE_SYNC_FAILED';
    await updateProviderMeta(active, { lastError: code }).catch(() => {});
    return { status: 'error', provider: active, error: code };
  }
}

export async function requestRemoteAutoSync(reason: RemoteAutoSyncReason): Promise<void> {
  const sendMessage = globalThis.chrome?.runtime?.sendMessage;
  if (typeof sendMessage !== 'function') return;
  try {
    await sendMessage({ type: REMOTE_SYNC_MSG_TRIGGER_AUTO, reason });
  } catch {
    // Ignore when background Service Worker is unavailable (e.g. unit tests or reload transition).
  }
}

export interface InitRemoteAutoSyncOptions {
  pullCooldownMs?: number;
  pollIntervalMs?: number;
  enableAutoPull?: boolean;
  trigger?: (reason: RemoteAutoSyncReason) => void | Promise<void>;
}

export function resetRemoteAutoSyncState(): void {
  lastRemoteAutoPullCheckAt = 0;
}

/**
 * Window-side auto-sync coordinator for Git / WebDAV remote sync:
 * 1) Forwards UI-context IndexedDB mutations (board edits, drags, notes, deletes) to the background SW.
 * 2) Triggers lightweight pull/flush checks on mount, window focus, tab visibility, and active foreground poll.
 */
export function initRemoteAutoSync(
  context: 'window',
  options: InitRemoteAutoSyncOptions = {},
): () => void {
  const pullCooldownMs = options.pullCooldownMs ?? DEFAULT_REMOTE_PULL_COOLDOWN_MS;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_REMOTE_POLL_INTERVAL_MS;
  const enableAutoPull = options.enableAutoPull ?? true;
  const dispatchTrigger = options.trigger ?? ((reason: RemoteAutoSyncReason) => requestRemoteAutoSync(reason));
  let disposed = false;

  const isAutoSyncConfigured = async (): Promise<{ enabled: boolean; autoSync: boolean }> => {
    const cfg = await getRemoteSyncConfig();
    const active = cfg.activeProvider;
    if (!active) return { enabled: false, autoSync: false };
    const meta = cfg[active];
    return { enabled: meta.enabled, autoSync: meta.enabled && meta.scope.autoSync };
  };

  const unsubscribeMutation = onLibraryMutated(origin => {
    // Strict anti-loop guard: changes pulled from remote cloud never re-trigger a remote push.
    if (origin === 'remote-cloud' || disposed) return;
    void isAutoSyncConfigured().then(async state => {
      if (disposed || !state.enabled) return;
      await markRemoteSyncPending();
      if (!disposed && state.autoSync) {
        await dispatchTrigger('mutation');
      }
    }).catch(() => {});
  });

  const triggerPullCheck = (reason: Exclude<RemoteAutoSyncReason, 'mutation'>, respectCooldown: boolean) => {
    if (disposed || context !== 'window' || !enableAutoPull) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    const now = Date.now();
    if (respectCooldown && now - lastRemoteAutoPullCheckAt < pullCooldownMs) return;
    lastRemoteAutoPullCheckAt = now;
    void isAutoSyncConfigured().then(async state => {
      if (!disposed && state.autoSync) {
        await dispatchTrigger(reason);
      }
    }).catch(() => {});
  };

  const onFocus = () => { triggerPullCheck('focus', true); };
  const onVisibilityChange = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
      triggerPullCheck('visible', true);
    }
  };

  const cleanups: Array<() => void> = [unsubscribeMutation];
  if (context === 'window') {
    void hasRemoteSyncPending().then(async pending => {
      if (disposed) return;
      if (pending) {
        const state = await isAutoSyncConfigured();
        if (!disposed && state.autoSync) {
          await dispatchTrigger('mutation');
        }
        return;
      }
      triggerPullCheck('mount', true);
    }).catch(() => {});

    if (enableAutoPull) {
      const targetWindow = typeof window !== 'undefined' ? window : globalThis;
      targetWindow.addEventListener?.('focus', onFocus);
      cleanups.push(() => targetWindow.removeEventListener?.('focus', onFocus));
      if (typeof document !== 'undefined') {
        document.addEventListener?.('visibilitychange', onVisibilityChange);
        cleanups.push(() => document.removeEventListener?.('visibilitychange', onVisibilityChange));
      }
      if (pollIntervalMs > 0) {
        const pollTimer = setInterval(() => { triggerPullCheck('poll', false); }, pollIntervalMs);
        cleanups.push(() => clearInterval(pollTimer));
      }
    }
  }

  return () => {
    disposed = true;
    for (const fn of cleanups) fn();
  };
}

export async function requestRemotePreSyncBackup(
  provider: RemoteProviderKind,
  mode: 'remote' | 'local',
): Promise<{ boardJson?: string; bookmarksHtml?: string }> {
  const res = await sendRuntimeRemoteMessage<{ boardJson?: string; bookmarksHtml?: string }>({
    type: REMOTE_SYNC_MSG_BACKUP,
    provider,
    mode,
  });
  if (res.handled) {
    if (res.ok) return res.data;
    throw new Error(res.error);
  }
  return buildPreRemoteSyncBackup(provider, mode);
}

export type RemoteSyncConfigExportAuth =
  | { mode: 'verify'; password: string }
  | { mode: 'setup'; password: string };

export interface RemoteSyncConfigExportDraft {
  endpoint?: string;
  username?: string;
  remoteDir?: string;
  password?: string;
  gitProvider?: GitProviderKind;
  apiBaseUrl?: string;
  owner?: string;
  repo?: string;
  branch?: string;
  pathPrefix?: string;
  token?: string;
  e2eeEnabled?: boolean;
  e2eePassphrase?: string;
}

/**
 * Exports a portable `dotmark-sync-config` JSON block (including saved or draft credentials)
 * strictly after verifying the privacy lock password—or enabling privacy lock first if not
 * yet configured. Intended solely for explicit user-initiated clipboard copy to another browser.
 */
export async function exportPortableRemoteSyncConfig(
  provider: RemoteProviderKind,
  auth: RemoteSyncConfigExportAuth,
  draft?: RemoteSyncConfigExportDraft,
): Promise<string> {
  const lockStatus = await getPrivacyLockStatus();
  if (auth.mode === 'verify') {
    if (!lockStatus.enabled) {
      throw new Error('PRIVACY_LOCK_NOT_ENABLED');
    }
    const verified = await verifyCurrentPrivacyPassword(auth.password);
    if (!verified) {
      throw new Error('PRIVACY_LOCK_WRONG_PASSWORD');
    }
  } else {
    if (lockStatus.enabled) {
      throw new Error('PRIVACY_LOCK_ALREADY_ENABLED');
    }
    await enablePrivacyLock(auth.password, lockStatus.autoLockMinutes);
  }

  const stored = await readStoredRemoteSyncConfig();

  if (provider === 'webdav') {
    const secret = await getRemoteSyncSecret('sync-webdav');
    const rawEndpoint = (draft?.endpoint ?? stored.webdav.endpoint).trim();
    if (!rawEndpoint) {
      throw new Error('REMOTE_SYNC_NOT_CONFIGURED');
    }
    const endpoint = normalizeWebDavEndpoint(rawEndpoint);
    const username = (draft?.username ?? stored.webdav.username).trim();
    const remotePath = normalizeRemotePathSegment(draft?.remoteDir ?? stored.webdav.remoteDir) || 'DotMark';
    const password = (draft?.password && draft.password.length > 0 ? draft.password : secret?.password) || undefined;
    const e2eeEnabled = draft?.e2eeEnabled ?? stored.webdav.scope.e2eeEnabled;
    const e2eePassphrase = e2eeEnabled
      ? ((draft?.e2eePassphrase && draft.e2eePassphrase.length > 0
        ? draft.e2eePassphrase
        : secret?.e2eePassphrase) || undefined)
      : undefined;

    return buildPortableRemoteSyncConfigBlock({
      provider: 'webdav',
      endpoint,
      username,
      remotePath,
      password,
      e2eeEnabled,
      e2eePassphrase,
    });
  }

  const secret = await getRemoteSyncSecret('sync-git');
  const platform = draft?.gitProvider ?? stored.git.provider;
  const rawBaseUrl = (draft?.apiBaseUrl ?? stored.git.apiBaseUrl).trim() || DEFAULT_GIT_API_BASE[platform];
  const owner = (draft?.owner ?? stored.git.owner).trim();
  const repo = (draft?.repo ?? stored.git.repo).trim();
  const token = (draft?.token?.trim() || secret?.token || '').trim();
  if (!rawBaseUrl || !owner || !repo || !token) {
    throw new Error('REMOTE_SYNC_NOT_CONFIGURED');
  }
  const apiBaseUrl = normalizeGitApiBaseUrl(platform, rawBaseUrl);
  const branch = (draft?.branch ?? stored.git.branch).trim() || 'main';
  const remotePath = normalizeRemotePathSegment(draft?.pathPrefix ?? stored.git.pathPrefix) || 'dotmark';
  const e2eeEnabled = draft?.e2eeEnabled ?? stored.git.scope.e2eeEnabled;
  const e2eePassphrase = e2eeEnabled
    ? ((draft?.e2eePassphrase && draft.e2eePassphrase.length > 0
      ? draft.e2eePassphrase
      : secret?.e2eePassphrase) || undefined)
    : undefined;

  return buildPortableRemoteSyncConfigBlock({
    provider: 'git',
    platform,
    apiBaseUrl,
    owner,
    repo,
    branch,
    remotePath,
    token,
    e2eeEnabled,
    e2eePassphrase,
  });
}
