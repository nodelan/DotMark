import { getPrivateBookmarkFolderIds, getPrivateProjectIds } from '../ai/privacy-folders';
import { AI_PRIVATE_BOOKMARK_FOLDERS_HANDLE_ID } from '../db/handle-ids';
import {
  applyRemoteBoardMerge, clearRemoteSyncSecret, deleteLocalHandle, exportLibraryData, getBoardSyncSnapshot,
  getDeviceId, getLocalHandle, getRemoteSyncSecret, logDiagnostic, onLibraryMutated, projectExportedLibraryData,
  readJsonLocalHandle, saveRemoteSyncSecret, writeJsonLocalHandle,
} from '../db/library';
import {
  enablePrivacyLock,
  getPrivacyLockStatus,
  PRIVACY_LOCK_MIN_PASSWORD_LENGTH,
  verifyCurrentPrivacyPassword,
} from '../privacy-lock';
import { buildPortableRemoteSyncConfigBlock } from './ai-setup-prompt';
import {
  hashNoteContent, maxSnapshotTimestamp, mergeBoardSnapshots, observeRemoteHlc, PURGE_TOMBSTONE_TTL_MS,
  stripLocalOnlyItemFields,
} from './board-merge';
import { getBrowserBookmarkChangeLog } from './bookmark-changelog';
import {
  BOOKMARK_ROOT_KEYS, buildBookmarkHtml, buildBookmarkHtmlFromTree, hasNodesInBookmarkTree, normalizeFolderSegment,
} from './bookmark-html';
import {
  countActiveBookmarks, getLocalBookmarksBackupHtml, getLocalBookmarksStore, locationKey, mergeBookmarkStores,
  saveLocalBookmarksStore,
} from './bookmark-store';
import {
  absorbBrowserBookmarkChanges, BOOKMARK_PERMISSION, extractBookmarkTreeFromChrome, hasCompletedBookmarkSync,
  overwriteBrowserBookmarksFromLocalStore, runBookmarkSync,
} from './bookmarks';
import {
  decryptRemoteEnvelopeObject, encryptRemotePayload, isEncryptedEnvelopeObject, isEncryptedRemotePayload,
} from './e2ee';
import {
  bootstrapGitSyncRepo, DEFAULT_GITHUB_OAUTH_CLIENT_ID, DEFAULT_SYNC_PATH_PREFIX, DEFAULT_SYNC_REPO_NAME,
  getGitHubDeviceFlowOriginPatterns, getGitHubOAuthClientId, GITHUB_OAUTH_CLIENT_ID_HANDLE_ID,
  pollGitHubDeviceFlowOnce, saveGitHubOAuthClientId, startGitHubDeviceFlow,
  type GitBootstrapInput, type GitBootstrapResult, type GitHubDeviceFlowPollResult, type GitHubDeviceFlowStart,
} from './git-quick-connect';
import {
  createGitBlobStore, DEFAULT_GIT_API_BASE, getGitRateLimitUntil, normalizeGitApiBaseUrl, normalizeGitOriginPattern,
  resetGitStoreCaches,
} from './git-store';
import {
  bumpLocalBoardEpoch, bumpLocalBookmarksEpoch, DEFAULT_REMOTE_POLL_INTERVAL_MS, DEFAULT_REMOTE_PULL_COOLDOWN_MS,
  getLocalBoardEpoch, getLocalBookmarksEpoch, hasRemoteSyncPending, initRemoteAutoSync, markRemoteSyncPending,
  REMOTE_LOCAL_BOARD_EPOCH_HANDLE_ID, REMOTE_LOCAL_BOOKMARKS_EPOCH_HANDLE_ID, REMOTE_SYNC_ALARM_NAME,
  REMOTE_SYNC_CONFIG_HANDLE_ID, REMOTE_SYNC_MSG_BACKUP, REMOTE_SYNC_MSG_GIT_BOOTSTRAP,
  REMOTE_SYNC_MSG_GITHUB_DEVICE_POLL, REMOTE_SYNC_MSG_GITHUB_DEVICE_START, REMOTE_SYNC_MSG_INSPECT,
  REMOTE_SYNC_MSG_RUN, REMOTE_SYNC_MSG_TEST, REMOTE_SYNC_MSG_TRIGGER_AUTO, REMOTE_SYNC_PENDING_HANDLE_ID,
  REMOTE_SYNC_POLL_MINUTES, requestRemoteAutoSync, resetRemoteAutoSyncState as resetAutoSyncClientState,
  type InitRemoteAutoSyncOptions, type RemoteAutoSyncReason,
} from './remote-auto-sync-client';
import {
  REMOTE_BOARD_STATE_FILENAME, REMOTE_BOOKMARKS_STATE_FILENAME,
  type GitConfigInput, type GitProviderKind, type RemoteBlobStore, type RemoteBoardStateFile,
  type RemoteBookmarksStateFile, type RemoteInitialSyncContext, type RemoteInitialSyncMode,
  type RemoteProviderKind, type RemoteProviderMeta, type RemoteSyncConfigState, type RemoteSyncResult,
  type RemoteSyncScope, type RemoteTestResult, type WebDavConfigInput,
} from './remote-types';
import {
  asBoolean, asNumber, asRecord, asString, createCrossTabMutex, createUuid,
  isBookmarksBarNode, isPendingSyncToken, isWebLockHeld, notifyLibraryChanged, sanitizeNoteAnchors,
  withWebLock,
} from './shared';
import {
  buildSyncProfileFilename, buildSyncProfileLabel, serializeSyncProfileFile, type SyncProfilePayload,
} from './sync-profile-file';
import { buildDotMarkJson } from './transfer';
import type {
  BoardSyncSnapshot, BookmarkRootKey, BookmarkSnapshotNode, BookmarkTreeSnapshot, LocalBookmarkEntry,
  LocalBookmarksStore, PurgeTombstone, SyncedBoardGroup, SyncedItem, SyncedNote, SyncedProject,
} from './types';
import {
  createWebDavBlobStore, getWebDavRateLimitUntil, normalizeRemotePathSegment, normalizeWebDavEndpoint,
  normalizeWebDavOriginPattern, resetWebDavStoreCaches,
} from './webdav-store';

export {
  bumpLocalBoardEpoch, bumpLocalBookmarksEpoch, DEFAULT_GITHUB_OAUTH_CLIENT_ID, DEFAULT_REMOTE_POLL_INTERVAL_MS,
  DEFAULT_REMOTE_PULL_COOLDOWN_MS, DEFAULT_SYNC_PATH_PREFIX, DEFAULT_SYNC_REPO_NAME,
  getGitHubDeviceFlowOriginPatterns, getGitHubOAuthClientId, getLocalBoardEpoch, getLocalBookmarksEpoch,
  GITHUB_OAUTH_CLIENT_ID_HANDLE_ID, hasRemoteSyncPending, initRemoteAutoSync, markRemoteSyncPending,
  REMOTE_LOCAL_BOARD_EPOCH_HANDLE_ID, REMOTE_LOCAL_BOOKMARKS_EPOCH_HANDLE_ID, REMOTE_SYNC_ALARM_NAME,
  REMOTE_SYNC_CONFIG_HANDLE_ID, REMOTE_SYNC_MSG_BACKUP, REMOTE_SYNC_MSG_GIT_BOOTSTRAP,
  REMOTE_SYNC_MSG_GITHUB_DEVICE_POLL, REMOTE_SYNC_MSG_GITHUB_DEVICE_START, REMOTE_SYNC_MSG_INSPECT,
  REMOTE_SYNC_MSG_RUN, REMOTE_SYNC_MSG_TEST, REMOTE_SYNC_MSG_TRIGGER_AUTO, REMOTE_SYNC_POLL_MINUTES,
  requestRemoteAutoSync, saveGitHubOAuthClientId,
  type GitBootstrapInput, type GitBootstrapResult, type GitHubDeviceFlowPollResult, type GitHubDeviceFlowStart,
  type InitRemoteAutoSyncOptions, type RemoteAutoSyncReason,
};

export const REMOTE_SYNC_LOCK_NAME = 'dotmark:remote-sync';
export const REMOTE_SYNC_CONFIG_LOCK_NAME = 'dotmark:remote-sync-config';

const GZIP_ENVELOPE_FORMAT = 'dotmark-gzip';
const GZIP_ENVELOPE_VERSION = 1;
const GZIP_PLAIN_MIN_BYTES = 16_384;
const GZIP_E2EE_MIN_BYTES = 512;
const PRIVATE_BOOKMARK_PREFIXES_HANDLE_ID = 'remote-sync-private-bookmark-prefixes';
const PRIVATE_BOARD_ENTITY_REGISTRY_HANDLE_ID = 'remote-sync-private-board-entities';
const TRANSIENT_ERROR_BACKOFF_BASE_MS = 15_000;
const PERSISTENT_ERROR_BACKOFF_BASE_MS = 60_000;
const MAX_ERROR_BACKOFF_MS = 15 * 60_000;
const PERSISTENT_ERROR_CODES = new Set([
  'AUTH_FAILED',
  'E2EE_DECRYPT_FAILED',
  'E2EE_PASSPHRASE_REQUIRED',
  'REPO_NOT_FOUND',
  'NOT_FOUND',
  'INVALID_ENDPOINT',
  'PRIVATE_FILTER_UNAVAILABLE',
  'PRIVATE_BOOKMARK_FILTER_UNAVAILABLE',
]);

const remoteErrorBackoff = new Map<RemoteProviderKind, { failures: number; nextRetryAt: number; lastError: string }>();

export function resetRemoteAutoSyncState(): void {
  resetAutoSyncClientState();
  remoteErrorBackoff.clear();
}

export function getRemoteErrorBackoffUntil(provider: RemoteProviderKind): number {
  const entry = remoteErrorBackoff.get(provider);
  if (!entry) return 0;
  if (entry.nextRetryAt <= Date.now()) return 0;
  return entry.nextRetryAt;
}

function recordRemoteSyncErrorBackoff(provider: RemoteProviderKind, code: string): void {
  const prev = remoteErrorBackoff.get(provider);
  const failures = (prev?.failures ?? 0) + 1;
  const baseMs = PERSISTENT_ERROR_CODES.has(code) ? PERSISTENT_ERROR_BACKOFF_BASE_MS : TRANSIENT_ERROR_BACKOFF_BASE_MS;
  const delayMs = Math.min(MAX_ERROR_BACKOFF_MS, baseMs * (2 ** Math.min(failures - 1, 6)));
  remoteErrorBackoff.set(provider, { failures, nextRetryAt: Date.now() + delayMs, lastError: code });
}

// Track all board-domain IndexedDB mutations in every context (SW + foreground + tests)
// so idle quick-skip can verify local unchanged state in O(1) without scanning all 5 Dexie tables.
onLibraryMutated(origin => {
  if (origin !== 'remote-cloud') {
    void bumpLocalBoardEpoch().catch(() => {});
  }
});

export const DEFAULT_REMOTE_SYNC_SCOPE: RemoteSyncScope = {
  syncBoard: true,
  syncBookmarks: false,
  excludePrivateFolders: false,
  e2eeEnabled: false,
  autoSync: true,
};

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
  lastLocalBoardEpoch?: string;
  lastLocalBookmarksEpoch?: string;
  lastPrivateProjectsKey?: string;
  lastPrivateBookmarksKey?: string;
}

interface StoredRemoteSyncConfig {
  configGeneration: number;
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

interface PersistedPrivateBookmarkPrefix {
  folderId: string;
  rootFolder: BookmarkRootKey;
  pathLower: string[];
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
const withRemoteConfigMutex = createCrossTabMutex(REMOTE_SYNC_CONFIG_LOCK_NAME);
let remoteSyncRunning = false;

function extractOrigin(rawUrl: string | undefined): string | undefined {
  if (!rawUrl?.trim()) return undefined;
  try {
    return new URL(rawUrl.trim()).origin;
  } catch {
    return undefined;
  }
}

function sameSyncScope(a: RemoteSyncScope, b: RemoteSyncScope): boolean {
  return a.syncBoard === b.syncBoard
    && a.syncBookmarks === b.syncBookmarks
    && a.excludePrivateFolders === b.excludePrivateFolders
    && a.e2eeEnabled === b.e2eeEnabled
    && a.autoSync === b.autoSync;
}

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
  const lastLocalBoardEpoch = asString(raw?.lastLocalBoardEpoch);
  const lastLocalBookmarksEpoch = asString(raw?.lastLocalBookmarksEpoch);
  const lastPrivateProjectsKey = asString(raw?.lastPrivateProjectsKey);
  const lastPrivateBookmarksKey = asString(raw?.lastPrivateBookmarksKey);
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
    ...(lastLocalBoardEpoch !== undefined ? { lastLocalBoardEpoch } : {}),
    ...(lastLocalBookmarksEpoch !== undefined ? { lastLocalBookmarksEpoch } : {}),
    ...(lastPrivateProjectsKey !== undefined ? { lastPrivateProjectsKey } : {}),
    ...(lastPrivateBookmarksKey !== undefined ? { lastPrivateBookmarksKey } : {}),
    scope,
  };
}

function defaultStoredConfig(): StoredRemoteSyncConfig {
  return {
    configGeneration: 0,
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
  const rawGeneration = asNumber(raw.configGeneration);
  return {
    configGeneration: rawGeneration !== undefined && rawGeneration >= 0 ? Math.floor(rawGeneration) : 0,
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
  delete copy.lastLocalBoardEpoch;
  delete copy.lastLocalBookmarksEpoch;
  delete copy.lastPrivateProjectsKey;
  delete copy.lastPrivateBookmarksKey;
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
  // Arm periodic polling only after initial pairing succeeds (`connected === true`).
  if (active && meta?.enabled && meta.connected && meta.scope.autoSync) {
    await alarms.create?.(REMOTE_SYNC_ALARM_NAME, { periodInMinutes: REMOTE_SYNC_POLL_MINUTES });
  } else {
    await alarms.clear?.(REMOTE_SYNC_ALARM_NAME);
  }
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

  const config = await withRemoteConfigMutex(async () => {
    const [stored, existingSecret] = await Promise.all([
      readStoredRemoteSyncConfig(),
      getRemoteSyncSecret('sync-webdav'),
    ]);

    const sameOrigin = Boolean(
      existingSecret?.endpoint
      && extractOrigin(existingSecret.endpoint) === extractOrigin(endpoint),
    );
    let password: string;
    if (input.password && input.password.length > 0) {
      password = input.password;
    } else if (sameOrigin) {
      password = existingSecret?.password ?? '';
    } else if (existingSecret?.password && (input.password === undefined || username.length > 0)) {
      throw new Error('CREDENTIAL_REQUIRED_FOR_NEW_HOST');
    } else {
      password = '';
    }

    const targetChanged = stored.webdav.endpoint !== endpoint || stored.webdav.remoteDir !== remoteDir;
    const scopeChanged = !sameSyncScope(stored.webdav.scope, scope);

    const e2eePassphrase = input.clearE2eePassphrase
      ? undefined
      : (input.e2eePassphrase && input.e2eePassphrase.length > 0
        ? input.e2eePassphrase
        : (targetChanged && !scope.e2eeEnabled ? undefined : existingSecret?.e2eePassphrase));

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
      configGeneration: stored.configGeneration + 1,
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
          lastLocalBoardEpoch: undefined,
          lastLocalBookmarksEpoch: undefined,
          lastPrivateProjectsKey: undefined,
          lastPrivateBookmarksKey: undefined,
        } : scopeChanged ? {
          lastLocalBoardDigest: undefined,
          lastLocalBookmarksDigest: undefined,
          lastLocalBoardEpoch: undefined,
          lastLocalBookmarksEpoch: undefined,
          lastPrivateProjectsKey: undefined,
          lastPrivateBookmarksKey: undefined,
        } : {}),
      },
    };
    await writeJsonLocalHandle(REMOTE_SYNC_CONFIG_HANDLE_ID, nextStored);
    if (targetChanged) await deleteLocalHandle(remoteNoteBaselinesHandleId('webdav'));
    remoteErrorBackoff.delete('webdav');
    resetWebDavStoreCaches();
    return getRemoteSyncConfig();
  });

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

  const config = await withRemoteConfigMutex(async () => {
    const [stored, existingSecret] = await Promise.all([
      readStoredRemoteSyncConfig(),
      getRemoteSyncSecret('sync-git'),
    ]);

    const sameOriginAndProvider = Boolean(
      existingSecret
      && existingSecret.provider === provider
      && extractOrigin(existingSecret.apiBaseUrl) === extractOrigin(apiBaseUrl),
    );
    let token: string;
    if (input.token && input.token.trim().length > 0) {
      token = input.token.trim();
    } else if (sameOriginAndProvider && existingSecret?.token) {
      token = existingSecret.token;
    } else {
      throw new Error('CREDENTIAL_REQUIRED_FOR_NEW_HOST');
    }

    const targetChanged = stored.git.provider !== provider
      || stored.git.apiBaseUrl !== apiBaseUrl
      || stored.git.owner !== owner
      || stored.git.repo !== repo
      || stored.git.branch !== branch
      || stored.git.pathPrefix !== pathPrefix;
    const scopeChanged = !sameSyncScope(stored.git.scope, scope);

    const e2eePassphrase = input.clearE2eePassphrase
      ? undefined
      : (input.e2eePassphrase && input.e2eePassphrase.length > 0
        ? input.e2eePassphrase
        : (targetChanged && !scope.e2eeEnabled ? undefined : existingSecret?.e2eePassphrase));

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
      configGeneration: stored.configGeneration + 1,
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
          lastLocalBoardEpoch: undefined,
          lastLocalBookmarksEpoch: undefined,
          lastPrivateProjectsKey: undefined,
          lastPrivateBookmarksKey: undefined,
        } : scopeChanged ? {
          lastLocalBoardDigest: undefined,
          lastLocalBookmarksDigest: undefined,
          lastLocalBoardEpoch: undefined,
          lastLocalBookmarksEpoch: undefined,
          lastPrivateProjectsKey: undefined,
          lastPrivateBookmarksKey: undefined,
        } : {}),
      },
    };
    await writeJsonLocalHandle(REMOTE_SYNC_CONFIG_HANDLE_ID, nextStored);
    if (targetChanged) await deleteLocalHandle(remoteNoteBaselinesHandleId('git'));
    remoteErrorBackoff.delete('git');
    resetGitStoreCaches();
    return getRemoteSyncConfig();
  });

  void syncRemoteSyncAlarm(config).catch(() => {});
  return config;
}

export async function disconnectRemoteProvider(provider: RemoteProviderKind): Promise<RemoteSyncConfigState> {
  const config = await withRemoteConfigMutex(async () => {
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
      lastLocalBoardEpoch: undefined,
      lastLocalBookmarksEpoch: undefined,
      lastPrivateProjectsKey: undefined,
      lastPrivateBookmarksKey: undefined,
    };
    const nextStored: StoredRemoteSyncConfig = {
      ...stored,
      configGeneration: stored.configGeneration + 1,
      activeProvider: nextActive,
      ...(provider === 'webdav'
        ? { webdav: { ...stored.webdav, ...resetMeta } }
        : { git: { ...stored.git, ...resetMeta } }),
    };
    await writeJsonLocalHandle(REMOTE_SYNC_CONFIG_HANDLE_ID, nextStored);
    remoteErrorBackoff.delete(provider);
    if (provider === 'git') resetGitStoreCaches();
    else resetWebDavStoreCaches();
    return getRemoteSyncConfig();
  });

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

async function unwrapParsedPossiblyCompressed<T>(parsed: unknown): Promise<T> {
  if (isGzipEnvelope(parsed)) {
    const decompressed = await gzipDecompressUtf8(parsed.data);
    return JSON.parse(decompressed) as T;
  }
  return parsed as T;
}

async function unwrapPossiblyCompressedJson<T>(rawJson: string): Promise<T> {
  const parsed: unknown = JSON.parse(rawJson);
  return unwrapParsedPossiblyCompressed<T>(parsed);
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
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('REMOTE_INVALID_JSON');
  }
  if (isEncryptedEnvelopeObject(parsed)) {
    if (!passphrase || !passphrase.trim()) {
      throw new Error('E2EE_PASSPHRASE_REQUIRED');
    }
    let plaintext: string;
    try {
      plaintext = await decryptRemoteEnvelopeObject(parsed, passphrase);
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
    return { data: await unwrapParsedPossiblyCompressed<T>(parsed), wasEncrypted: false };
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
  delete copy.isPrivate;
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

interface PrivateBoardEntityRegistry {
  projectIds: string[];
  groupIds: string[];
  itemIds: string[];
  itemKeys: string[];
  noteIds: string[];
}

async function readRawPrivatePurgeMarkers(): Promise<{ entityKeys: Set<string>; itemCanonicalKeys: Set<string> }> {
  const raw = await readJsonLocalHandle<unknown>('board-purged-tombstones');
  const entityKeys = new Set<string>();
  const itemCanonicalKeys = new Set<string>();
  if (!Array.isArray(raw)) return { entityKeys, itemCanonicalKeys };
  for (const row of raw) {
    const rec = asRecord(row);
    if (!rec || rec.isPrivate !== true) continue;
    const entity = asString(rec.entity);
    const id = asString(rec.id);
    if (entity && id) entityKeys.add(`${entity}:${id}`);
    const key = asString(rec.canonicalKey);
    if (entity === 'items' && key) itemCanonicalKeys.add(key);
  }
  return { entityKeys, itemCanonicalKeys };
}

async function readPrivateBoardEntityRegistry(): Promise<PrivateBoardEntityRegistry> {
  const rec = asRecord(await readJsonLocalHandle<unknown>(PRIVATE_BOARD_ENTITY_REGISTRY_HANDLE_ID));
  const list = (v: unknown) => (Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string' && s.length > 0) : []);
  return {
    projectIds: list(rec?.projectIds),
    groupIds: list(rec?.groupIds),
    itemIds: list(rec?.itemIds),
    itemKeys: list(rec?.itemKeys),
    noteIds: list(rec?.noteIds),
  };
}

async function syncPrivateBoardEntityRegistry(
  partition: PrivateBoardPartition,
  activePublicIds: { projectIds: Set<string>; groupIds: Set<string>; itemIds: Set<string>; itemKeys: Set<string>; noteIds: Set<string> },
): Promise<PrivateBoardEntityRegistry> {
  const prev = await readPrivateBoardEntityRegistry();
  // Retain previously private IDs unless the entity is now actively public (user turned off Private Mode on its project).
  const mergeIds = (prevList: string[], currSet: ReadonlySet<string>, activePublicSet: ReadonlySet<string>) => {
    const out = new Set<string>();
    for (const id of prevList) if (!activePublicSet.has(id)) out.add(id);
    for (const id of currSet) out.add(id);
    return [...out].slice(-5000);
  };
  const next: PrivateBoardEntityRegistry = {
    projectIds: mergeIds(prev.projectIds, partition.privateProjectIds, activePublicIds.projectIds),
    groupIds: mergeIds(prev.groupIds, partition.privateGroupIds, activePublicIds.groupIds),
    itemIds: mergeIds(prev.itemIds, partition.privateItemIds, activePublicIds.itemIds),
    itemKeys: mergeIds(prev.itemKeys, partition.privateItemKeys, activePublicIds.itemKeys),
    noteIds: mergeIds(prev.noteIds, partition.privateNoteIds, activePublicIds.noteIds),
  };
  if (JSON.stringify(next) !== JSON.stringify(prev)) {
    await writeJsonLocalHandle(PRIVATE_BOARD_ENTITY_REGISTRY_HANDLE_ID, next);
  }
  return next;
}

function partitionPrivateBoard(
  local: BoardSyncSnapshot,
  privateProjectIds: ReadonlySet<string>,
  extraPrivate?: {
    rawPurgeEntityKeys?: ReadonlySet<string>;
    rawPurgeItemKeys?: ReadonlySet<string>;
    registry?: PrivateBoardEntityRegistry;
  },
): PrivateBoardPartition {
  const privProjectSet = new Set(privateProjectIds);
  const regProjectIds = new Set(extraPrivate?.registry?.projectIds ?? []);
  const regGroupIds = new Set(extraPrivate?.registry?.groupIds ?? []);
  const regItemIds = new Set(extraPrivate?.registry?.itemIds ?? []);
  const regItemKeys = new Set(extraPrivate?.registry?.itemKeys ?? []);
  const regNoteIds = new Set(extraPrivate?.registry?.noteIds ?? []);
  const rawPurgeEntityKeys = extraPrivate?.rawPurgeEntityKeys;
  const rawPurgeItemKeys = extraPrivate?.rawPurgeItemKeys;

  const hasExtraPrivateMarkers = Boolean(
    rawPurgeEntityKeys?.size || rawPurgeItemKeys?.size
    || regProjectIds.size || regGroupIds.size || regItemIds.size || regItemKeys.size || regNoteIds.size
    || (local.purges ?? []).some(purge => purge.isPrivate === true),
  );
  if (!privProjectSet.size && !hasExtraPrivateMarkers) {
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
    const entityKey = `${purge.entity}:${purge.id}`;
    const isPrivatePurge = purge.isPrivate === true
      || Boolean(rawPurgeEntityKeys?.has(entityKey))
      || Boolean(purge.entity === 'items' && purge.canonicalKey && rawPurgeItemKeys?.has(purge.canonicalKey))
      || (purge.entity === 'projects' && (privProjectSet.has(purge.id) || regProjectIds.has(purge.id)))
      || (purge.entity === 'boardGroups' && (privateGroupIds.has(purge.id) || regGroupIds.has(purge.id)))
      || (purge.entity === 'items' && (
        privateItemIds.has(purge.id)
        || regItemIds.has(purge.id)
        || Boolean(purge.canonicalKey && (privateItemKeys.has(purge.canonicalKey) || regItemKeys.has(purge.canonicalKey)))
      ))
      || (purge.entity === 'notes' && (privateNoteIds.has(purge.id) || regNoteIds.has(purge.id)));
    if (isPrivatePurge) privatePurges.push(purge.isPrivate ? purge : { ...purge, isPrivate: true });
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
  if (!partition.privateProjectIds.size && !partition.privatePurges.length) return publicSnapshot;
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
    const targetsPrivate = purge.isPrivate === true
      || (purge.entity === 'projects' && partition.privateProjectIds.has(purge.id))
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

async function readPersistedPrivateBookmarkPrefixes(): Promise<PersistedPrivateBookmarkPrefix[]> {
  const raw = await readJsonLocalHandle<unknown>(PRIVATE_BOOKMARK_PREFIXES_HANDLE_ID);
  if (!Array.isArray(raw)) return [];
  const out: PersistedPrivateBookmarkPrefix[] = [];
  for (const row of raw) {
    const rec = asRecord(row);
    const folderId = asString(rec?.folderId);
    const rootRaw = rec?.rootFolder;
    const rootFolder: BookmarkRootKey | undefined =
      rootRaw === 'bookmarks-bar' || rootRaw === 'other' || rootRaw === 'mobile' ? rootRaw : undefined;
    const pathLower = Array.isArray(rec?.pathLower)
      ? rec.pathLower.filter((s): s is string => typeof s === 'string' && s.length > 0)
      : [];
    if (folderId && rootFolder && pathLower.length > 0) {
      out.push({ folderId, rootFolder, pathLower });
    }
  }
  return out;
}

function dedupeBookmarkPrefixes(
  entries: readonly PersistedPrivateBookmarkPrefix[],
): PersistedPrivateBookmarkPrefix[] {
  const seen = new Set<string>();
  const out: PersistedPrivateBookmarkPrefix[] = [];
  for (const entry of entries) {
    const key = `${entry.folderId}\0${entry.rootFolder}\0${entry.pathLower.join('\0')}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(entry);
  }
  return out;
}

async function resolveFolderPrefixByAncestors(
  bookmarksApi: typeof chrome.bookmarks,
  folderNode: chrome.bookmarks.BookmarkTreeNode,
): Promise<{ rootFolder: BookmarkRootKey; pathLower: string[] } | undefined> {
  if (typeof bookmarksApi.get !== 'function') return undefined;
  const segments: string[] = [];
  let current: chrome.bookmarks.BookmarkTreeNode | undefined = folderNode;
  let guard = 0;
  while (current && guard++ < 16) {
    if (!current.parentId || current.parentId === '0') {
      const rootFolder = classifyChromeRoot(current);
      if (segments.length === 0) return undefined;
      return { rootFolder, pathLower: segments.reverse().map(s => s.toLocaleLowerCase()) };
    }
    const seg = normalizeFolderSegment(current.title);
    if (seg) segments.push(seg);
    const parents: chrome.bookmarks.BookmarkTreeNode[] = await bookmarksApi.get(current.parentId).catch(() => []);
    current = parents[0];
  }
  return undefined;
}

async function resolvePrivateBookmarkFilter(enabled: boolean): Promise<PrivateBookmarkFilter> {
  const empty: PrivateBookmarkFilter = { privateChromeBookmarkIds: new Set(), privateFolderPrefixes: [] };
  if (!enabled) return empty;
  // Fail closed: never swallow getPrivateBookmarkFolderIds() failures into an empty allow-all set.
  const privateIds = new Set(await getPrivateBookmarkFolderIds());
  const persisted = await readPersistedPrivateBookmarkPrefixes();
  const persistedForActive = persisted.filter(p => privateIds.has(p.folderId));
  if (!privateIds.size) {
    if (persisted.length > 0) {
      await writeJsonLocalHandle(PRIVATE_BOOKMARK_PREFIXES_HANDLE_ID, []);
    }
    return empty;
  }

  const bookmarksApi = globalThis.chrome?.bookmarks;
  if (!bookmarksApi || (typeof bookmarksApi.getTree !== 'function' && typeof bookmarksApi.getSubTree !== 'function')) {
    throw new Error('PRIVATE_BOOKMARK_FILTER_UNAVAILABLE');
  }

  const privateChromeBookmarkIds = new Set<string>();
  const livePersisted: PersistedPrivateBookmarkPrefix[] = [];
  let treeQueried = false;

  if (typeof bookmarksApi.getTree === 'function') {
    try {
      const tree = await bookmarksApi.getTree();
      treeQueried = true;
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
            if (privateIds.has(node.id) && nextPath.length > 0) {
              livePersisted.push({
                folderId: node.id,
                rootFolder,
                pathLower: nextPath.map(s => s.toLocaleLowerCase()),
              });
            }
            if (node.children?.length) walk(node.children, nextPath, isPriv);
          }
        };
        walk(container.children ?? [], [], false);
      }
    } catch {
      // Fall through to getSubTree fallback below; fail closed if both fail.
    }
  }

  if (!treeQueried && typeof bookmarksApi.getSubTree === 'function') {
    let anySubTreeSucceeded = false;
    for (const folderId of privateIds) {
      try {
        const subTree = await bookmarksApi.getSubTree(folderId);
        anySubTreeSucceeded = true;
        const rootFolderNode = subTree[0];
        if (rootFolderNode) {
          const resolvedPrefix = await resolveFolderPrefixByAncestors(bookmarksApi, rootFolderNode);
          if (resolvedPrefix) {
            livePersisted.push({ folderId, ...resolvedPrefix });
          }
        }
        const walkSub = (nodes: readonly chrome.bookmarks.BookmarkTreeNode[]) => {
          for (const node of nodes) {
            if (node.url !== undefined) privateChromeBookmarkIds.add(node.id);
            else if (node.children?.length) walkSub(node.children);
          }
        };
        walkSub(subTree);
      } catch {
        // Folder may have been deleted; persisted prefixes below still protect its tombstones.
      }
    }
    if (!anySubTreeSucceeded && persistedForActive.length === 0) {
      throw new Error('PRIVATE_BOOKMARK_FILTER_UNAVAILABLE');
    }
  } else if (!treeQueried) {
    throw new Error('PRIVATE_BOOKMARK_FILTER_UNAVAILABLE');
  }

  // Retain previous persisted paths for still-private folder IDs (covering renamed/deleted private folders).
  const mergedPersisted = dedupeBookmarkPrefixes([...livePersisted, ...persistedForActive]);
  if (JSON.stringify(mergedPersisted) !== JSON.stringify(persisted)) {
    await writeJsonLocalHandle(PRIVATE_BOOKMARK_PREFIXES_HANDLE_ID, mergedPersisted);
  }

  const privateFolderPrefixes = mergedPersisted.map(({ rootFolder, pathLower }) => ({ rootFolder, pathLower }));
  return { privateChromeBookmarkIds, privateFolderPrefixes };
}

async function rebindRecreatedPrivateBookmarkFolders(
  bookmarksApi: typeof chrome.bookmarks,
  privateFolderIds: readonly string[],
  privateFolderPrefixes: ReadonlyArray<{ rootFolder: BookmarkRootKey; pathLower: string[] }>,
): Promise<string[]> {
  if (!privateFolderPrefixes.length || typeof bookmarksApi.getTree !== 'function') {
    return [...privateFolderIds];
  }
  const tree = await bookmarksApi.getTree();
  const containers = tree.flatMap(root => root.children ?? []).filter(node => node.url === undefined);
  const targetPrefixKeys = new Set(
    privateFolderPrefixes.map(p => `${p.rootFolder}\0${p.pathLower.join('\0')}`),
  );
  const liveFolderIds = new Set<string>();
  const matchedPrefixes: PersistedPrivateBookmarkPrefix[] = [];
  const nextPrivateIdSet = new Set<string>();

  for (const container of containers) {
    liveFolderIds.add(container.id);
    const rootFolder = classifyChromeRoot(container);
    const walk = (nodes: readonly chrome.bookmarks.BookmarkTreeNode[], path: string[]) => {
      for (const node of nodes) {
        if (node.url !== undefined) continue;
        liveFolderIds.add(node.id);
        const seg = normalizeFolderSegment(node.title);
        const nextPath = seg ? [...path, seg] : path;
        const pathLower = nextPath.map(s => s.toLocaleLowerCase());
        const key = `${rootFolder}\0${pathLower.join('\0')}`;
        if (nextPath.length > 0 && targetPrefixKeys.has(key)) {
          nextPrivateIdSet.add(node.id);
          matchedPrefixes.push({ folderId: node.id, rootFolder, pathLower });
        }
        if (node.children?.length) walk(node.children, nextPath);
      }
    };
    walk(container.children ?? [], []);
  }

  for (const oldId of privateFolderIds) {
    if (liveFolderIds.has(oldId)) nextPrivateIdSet.add(oldId);
  }

  const nextIds = [...nextPrivateIdSet];
  if (nextIds.length === 0) await deleteLocalHandle(AI_PRIVATE_BOOKMARK_FOLDERS_HANDLE_ID);
  else await writeJsonLocalHandle(AI_PRIVATE_BOOKMARK_FOLDERS_HANDLE_ID, nextIds);

  const prevPersisted = await readPersistedPrivateBookmarkPrefixes();
  const survivingPersisted = prevPersisted.filter(entry => nextPrivateIdSet.has(entry.folderId));
  const nextPersisted = dedupeBookmarkPrefixes([...matchedPrefixes, ...survivingPersisted]);
  await writeJsonLocalHandle(PRIVATE_BOOKMARK_PREFIXES_HANDLE_ID, nextPersisted);

  return nextIds;
}

function isEntryInPrivateBookmarkFolder(entry: LocalBookmarkEntry, filter: PrivateBookmarkFilter): boolean {
  if (entry.isPrivate === true) return true;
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

function extractPrivateTreeSubtrees(
  structure: BookmarkTreeSnapshot | undefined,
  filter: PrivateBookmarkFilter,
): BookmarkTreeSnapshot | undefined {
  if (!hasNodesInBookmarkTree(structure) || !filter.privateFolderPrefixes.length) return undefined;
  const collectNodes = (
    rootFolder: BookmarkRootKey,
    nodes: readonly BookmarkSnapshotNode[],
    pathLower: string[],
  ): BookmarkSnapshotNode[] => {
    const out: BookmarkSnapshotNode[] = [];
    for (const node of nodes) {
      if (node.kind !== 'folder') continue;
      const nextPath = [...pathLower, node.title.toLocaleLowerCase()];
      const matchesPrivate = filter.privateFolderPrefixes.some(prefix =>
        prefix.rootFolder === rootFolder
        && nextPath.length >= prefix.pathLower.length
        && prefix.pathLower.every((seg, i) => nextPath[i] === seg),
      );
      if (matchesPrivate) {
        out.push(node);
        continue;
      }
      const nestedPrivate = collectNodes(rootFolder, node.children, nextPath);
      if (nestedPrivate.length > 0) {
        out.push({ ...node, children: nestedPrivate });
      }
    }
    return out;
  };
  const roots: Partial<Record<BookmarkRootKey, BookmarkSnapshotNode[]>> = {};
  for (const key of BOOKMARK_ROOT_KEYS) {
    const extracted = collectNodes(key, structure.roots[key] ?? [], []);
    if (extracted.length) roots[key] = extracted;
  }
  return hasNodesInBookmarkTree({ roots }) ? { roots } : undefined;
}

function mergePrivateSubtreesIntoStructure(
  publicStructure: BookmarkTreeSnapshot | undefined,
  privateSubtrees: BookmarkTreeSnapshot | undefined,
): BookmarkTreeSnapshot | undefined {
  if (!hasNodesInBookmarkTree(privateSubtrees)) return publicStructure;
  if (!hasNodesInBookmarkTree(publicStructure)) return privateSubtrees;

  const cloneNodes = (nodes: readonly BookmarkSnapshotNode[]): BookmarkSnapshotNode[] =>
    nodes.map(n => (n.kind === 'folder' ? { ...n, children: cloneNodes(n.children) } : { ...n }));

  const mergeFolderList = (target: BookmarkSnapshotNode[], incoming: readonly BookmarkSnapshotNode[]): void => {
    for (const node of incoming) {
      if (node.kind === 'folder') {
        const lower = node.title.toLocaleLowerCase();
        const existing = target.find(
          (t): t is Extract<BookmarkSnapshotNode, { kind: 'folder' }> =>
            t.kind === 'folder' && t.title.toLocaleLowerCase() === lower,
        );
        if (existing) {
          mergeFolderList(existing.children, node.children);
        } else {
          target.push({ ...node, children: cloneNodes(node.children) });
        }
      } else {
        target.push({ ...node });
      }
    }
  };

  const roots: Partial<Record<BookmarkRootKey, BookmarkSnapshotNode[]>> = {};
  for (const key of BOOKMARK_ROOT_KEYS) {
    const base = cloneNodes(publicStructure.roots[key] ?? []);
    const priv = privateSubtrees.roots[key];
    if (priv?.length) mergeFolderList(base, priv);
    if (base.length) roots[key] = base;
  }
  return hasNodesInBookmarkTree({ roots }) ? { roots } : undefined;
}

function partitionPrivateBookmarks(
  store: LocalBookmarksStore,
  filter: PrivateBookmarkFilter,
): { publicStore: LocalBookmarksStore; privateEntries: LocalBookmarkEntry[] } {
  const hasFlaggedEntries = store.bookmarks.some(entry => entry.isPrivate === true);
  if (!filter.privateChromeBookmarkIds.size && !filter.privateFolderPrefixes.length && !hasFlaggedEntries) {
    return { publicStore: store, privateEntries: [] };
  }
  const publicEntries: LocalBookmarkEntry[] = [];
  const privateEntries: LocalBookmarkEntry[] = [];
  for (const entry of store.bookmarks) {
    if (isEntryInPrivateBookmarkFolder(entry, filter)) {
      privateEntries.push(entry.deletedAt !== null && !entry.isPrivate ? { ...entry, isPrivate: true } : entry);
    } else {
      publicEntries.push(entry);
    }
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
  filter?: PrivateBookmarkFilter,
): LocalBookmarksStore {
  const privateSubtrees = filter ? extractPrivateTreeSubtrees(originalStructure, filter) : undefined;
  const mergedStructure = mergePrivateSubtreesIntoStructure(publicStore.structure, privateSubtrees);
  if (!privateEntries.length && !privateSubtrees) return publicStore;
  const privateIds = new Set(privateEntries.map(e => e.id));
  return {
    ...publicStore,
    bookmarks: [
      ...publicStore.bookmarks.filter(e => !privateIds.has(e.id)),
      ...privateEntries,
    ],
    ...(mergedStructure ? { structure: mergedStructure } : {}),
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

function sameFieldClock(a: Record<string, string> | undefined, b: Record<string, string> | undefined): boolean {
  if (a === b) return true;
  if (!a && !b) return true;
  if (!a || !b) {
    const nonEmpty = a ?? b!;
    for (const k in nonEmpty) if (Object.hasOwn(nonEmpty, k) && nonEmpty[k] !== undefined) return false;
    return true;
  }
  let aCount = 0;
  for (const key in a) {
    if (!Object.hasOwn(a, key) || a[key] === undefined) continue;
    aCount++;
    if (a[key] !== b[key]) return false;
  }
  let bCount = 0;
  for (const key in b) {
    if (Object.hasOwn(b, key) && b[key] !== undefined) bCount++;
  }
  return aCount === bCount;
}

function sameStringArray(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  if (a === b) return true;
  const lenA = a?.length ?? 0;
  const lenB = b?.length ?? 0;
  if (lenA !== lenB) return false;
  for (let i = 0; i < lenA; i++) if (a![i] !== b![i]) return false;
  return true;
}

function sameSyncedProject(a: SyncedProject, b: SyncedProject): boolean {
  return a.id === b.id && a.name === b.name && a.description === b.description && a.icon === b.icon
    && a.pinned === b.pinned && a.sortOrder === b.sortOrder && a.archivedAt === b.archivedAt
    && a.visibility === b.visibility && a.createdAt === b.createdAt && a.updatedAt === b.updatedAt
    && a.deletedAt === b.deletedAt && sameStringArray(a.coverItemIds, b.coverItemIds)
    && sameFieldClock(a.fieldClock, b.fieldClock);
}

function sameSyncedGroup(a: SyncedBoardGroup, b: SyncedBoardGroup): boolean {
  return a.id === b.id && a.projectId === b.projectId && a.name === b.name
    && a.sortOrder === b.sortOrder && a.collapsed === b.collapsed
    && a.createdAt === b.createdAt && a.updatedAt === b.updatedAt && a.deletedAt === b.deletedAt
    && sameFieldClock(a.fieldClock, b.fieldClock);
}

function sameSyncedItem(a: SyncedItem, b: SyncedItem): boolean {
  const aiA = a.aiSuggestion;
  const aiB = b.aiSuggestion;
  const sameAi = aiA === aiB || (Boolean(aiA && aiB) && aiA!.projectId === aiB!.projectId && aiA!.summary === aiB!.summary);
  return a.id === b.id && a.entryType === b.entryType && a.url === b.url && a.canonicalKey === b.canonicalKey
    && a.title === b.title && a.summary === b.summary && a.siteName === b.siteName
    && a.coverUrl === b.coverUrl && a.faviconUrl === b.faviconUrl
    && a.titleEdited === b.titleEdited && a.summaryEdited === b.summaryEdited
    && Boolean(a.coverEdited) === Boolean(b.coverEdited)
    && a.projectId === b.projectId && (a.groupId ?? null) === (b.groupId ?? null)
    && (a.inDashboard === undefined ? null : a.inDashboard) === (b.inDashboard === undefined ? null : b.inDashboard)
    && a.readState === b.readState && a.readAt === b.readAt && a.sortOrder === b.sortOrder
    && a.savedAt === b.savedAt && a.createdAt === b.createdAt && a.updatedAt === b.updatedAt
    && a.archivedAt === b.archivedAt && a.deletedAt === b.deletedAt
    && sameAi && sameFieldClock(a.fieldClock, b.fieldClock);
}

function sameSyncedNote(a: SyncedNote, b: SyncedNote): boolean {
  const anchorsA = a.anchors ?? [];
  const anchorsB = b.anchors ?? [];
  if (anchorsA.length !== anchorsB.length) return false;
  for (let i = 0; i < anchorsA.length; i++) {
    const x = anchorsA[i]!;
    const y = anchorsB[i]!;
    if (x.blockId !== y.blockId || x.point !== y.point || x.exactQuote !== y.exactQuote
      || x.textFragmentUrl !== y.textFragmentUrl || x.heading !== y.heading || x.headingId !== y.headingId
      || x.prefix !== y.prefix || x.suffix !== y.suffix || x.imageUrl !== y.imageUrl) {
      return false;
    }
  }
  return a.id === b.id && a.itemId === b.itemId && a.sourceUrl === b.sourceUrl
    && a.handwrittenMd === b.handwrittenMd && a.aiSummaryMd === b.aiSummaryMd
    && a.displayMode === b.displayMode && (a.baseVersion ?? null) === (b.baseVersion ?? null)
    && (a.conflictCopyMd ?? null) === (b.conflictCopyMd ?? null)
    && a.lastExportedNoteHash === b.lastExportedNoteHash
    && a.createdAt === b.createdAt && a.updatedAt === b.updatedAt && a.deletedAt === b.deletedAt
    && sameFieldClock(a.fieldClock, b.fieldClock);
}

function samePurge(a: PurgeTombstone, b: PurgeTombstone): boolean {
  return a.entity === b.entity && a.id === b.id && a.canonicalKey === b.canonicalKey
    && a.purgedAt === b.purgedAt && a.purgedBy === b.purgedBy && Boolean(a.isPrivate) === Boolean(b.isPrivate);
}

function sameEntityList<T>(a: readonly T[], b: readonly T[], eq: (x: T, y: T) => boolean): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (!eq(a[i]!, b[i]!)) return false;
  }
  return true;
}

function boardSnapshotsStructurallyEqual(
  a: BoardSyncSnapshot | undefined,
  b: BoardSyncSnapshot | undefined,
): boolean {
  if (!a || !b) return a === b;
  return sameEntityList(a.projects, b.projects, sameSyncedProject)
    && sameEntityList(a.boardGroups ?? [], b.boardGroups ?? [], sameSyncedGroup)
    && sameEntityList(a.items, b.items, sameSyncedItem)
    && sameEntityList(a.notes, b.notes, sameSyncedNote)
    && sameEntityList(a.purges ?? [], b.purges ?? [], samePurge);
}

function sameBookmarkSnapshotNodes(
  a: readonly BookmarkSnapshotNode[] | undefined,
  b: readonly BookmarkSnapshotNode[] | undefined,
): boolean {
  const lenA = a?.length ?? 0;
  const lenB = b?.length ?? 0;
  if (lenA !== lenB) return false;
  for (let i = 0; i < lenA; i++) {
    const na = a![i]!;
    const nb = b![i]!;
    if (na.kind !== nb.kind || na.title !== nb.title) return false;
    if (na.kind === 'bookmark') {
      if (nb.kind !== 'bookmark' || na.url !== nb.url) return false;
    } else if (nb.kind !== 'folder' || !sameBookmarkSnapshotNodes(na.children, nb.children)) {
      return false;
    }
  }
  return true;
}

function sameBookmarkTreeSnapshots(
  a: BookmarkTreeSnapshot | undefined,
  b: BookmarkTreeSnapshot | undefined,
): boolean {
  const hasA = hasNodesInBookmarkTree(a);
  const hasB = hasNodesInBookmarkTree(b);
  if (!hasA && !hasB) return true;
  if (hasA !== hasB) return false;
  return BOOKMARK_ROOT_KEYS.every(key => sameBookmarkSnapshotNodes(a?.roots[key], b?.roots[key]));
}

function sameRemoteBookmarkEntry(a: LocalBookmarkEntry, b: LocalBookmarkEntry): boolean {
  return a.id === b.id && a.title === b.title && a.url === b.url && a.canonicalKey === b.canonicalKey
    && a.rootFolder === b.rootFolder && sameStringArray(a.folderPath, b.folderPath)
    && a.addedAt === b.addedAt && a.updatedAt === b.updatedAt && a.deletedAt === b.deletedAt
    && a.updatedBy === b.updatedBy && a.syncVersion === b.syncVersion;
}

function bookmarkStoresStructurallyEqual(
  a: LocalBookmarksStore | undefined,
  b: LocalBookmarksStore | undefined,
): boolean {
  if (!a || !b) return a === b;
  if (a.bookmarks.length !== b.bookmarks.length) return false;
  if (!sameBookmarkTreeSnapshots(a.structure, b.structure)) return false;
  const bById = new Map(b.bookmarks.map(entry => [entry.id, entry]));
  for (const entry of a.bookmarks) {
    const other = bById.get(entry.id);
    if (!other || !sameRemoteBookmarkEntry(entry, other)) return false;
  }
  return true;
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

async function isConfigGenerationCurrent(expectedGeneration: number): Promise<boolean> {
  const stored = await readStoredRemoteSyncConfig();
  return stored.configGeneration === expectedGeneration;
}

async function updateProviderMeta(
  provider: RemoteProviderKind,
  patch: Partial<StoredProviderMeta>,
  expectedGeneration?: number,
): Promise<boolean> {
  return withRemoteConfigMutex(async () => {
    const stored = await readStoredRemoteSyncConfig();
    if (expectedGeneration !== undefined && stored.configGeneration !== expectedGeneration) {
      return false;
    }
    const nextStored: StoredRemoteSyncConfig = {
      ...stored,
      ...(provider === 'webdav'
        ? { webdav: { ...stored.webdav, ...patch } }
        : { git: { ...stored.git, ...patch } }),
    };
    await writeJsonLocalHandle(REMOTE_SYNC_CONFIG_HANDLE_ID, nextStored);
    return true;
  });
}

function countBookmarkNodesInTree(tree: BookmarkTreeSnapshot | undefined): number {
  if (!tree) return 0;
  const count = (nodes?: readonly BookmarkSnapshotNode[]): number =>
    (nodes ?? []).reduce((sum, n) => sum + (n.kind === 'bookmark' ? 1 : count(n.children)), 0);
  return BOOKMARK_ROOT_KEYS.reduce((sum, key) => sum + count(tree.roots[key]), 0);
}

function buildLocalBoardOverwritePurges(
  localPublic: BoardSyncSnapshot,
  remoteSnapshot: BoardSyncSnapshot,
  purgedAt: number,
  deviceId: string,
): PurgeTombstone[] {
  const byKey = new Map<string, PurgeTombstone>();
  for (const p of localPublic.purges ?? []) byKey.set(`${p.entity}:${p.id}`, p);

  const localProjectIds = new Set(localPublic.projects.map(p => p.id));
  const localGroupIds = new Set((localPublic.boardGroups ?? []).map(g => g.id));
  const localItemIds = new Set(localPublic.items.map(i => i.id));
  const localItemKeys = new Set(localPublic.items.map(i => i.canonicalKey));
  const localNoteIds = new Set(localPublic.notes.map(n => n.id));

  const add = (entity: PurgeTombstone['entity'], id: string, canonicalKey?: string) => {
    const key = `${entity}:${id}`;
    const prev = byKey.get(key);
    if (!prev || purgedAt >= prev.purgedAt) {
      byKey.set(key, { entity, id, ...(canonicalKey ? { canonicalKey } : {}), purgedAt, purgedBy: deviceId });
    }
  };
  for (const p of remoteSnapshot.projects) if (!localProjectIds.has(p.id)) add('projects', p.id);
  for (const g of remoteSnapshot.boardGroups ?? []) if (!localGroupIds.has(g.id)) add('boardGroups', g.id);
  for (const i of remoteSnapshot.items) {
    if (!localItemIds.has(i.id) && !localItemKeys.has(i.canonicalKey)) add('items', i.id, i.canonicalKey);
  }
  for (const n of remoteSnapshot.notes) if (!localNoteIds.has(n.id)) add('notes', n.id);
  return [...byKey.values()];
}

function buildLocalBookmarksOverwriteTombstones(
  localPublicStore: LocalBookmarksStore,
  remoteStore: LocalBookmarksStore,
  now: number,
  deviceId: string,
): LocalBookmarkEntry[] {
  const localIds = new Set(localPublicStore.bookmarks.map(e => e.id));
  const localLocations = new Set(
    localPublicStore.bookmarks
      .filter(e => e.deletedAt === null)
      .map(e => locationKey(e.canonicalKey, e.rootFolder, e.folderPath)),
  );
  const overwriteTombstones: LocalBookmarkEntry[] = [];
  for (const entry of remoteStore.bookmarks) {
    if (entry.deletedAt !== null) continue;
    const loc = locationKey(entry.canonicalKey, entry.rootFolder, entry.folderPath);
    if (localIds.has(entry.id) || localLocations.has(loc)) continue;
    const tombAt = Math.max(now, entry.updatedAt + 1);
    overwriteTombstones.push({
      ...stripLocalBookmarkFields(entry),
      updatedAt: tombAt,
      deletedAt: tombAt,
      updatedBy: deviceId,
      syncVersion: (entry.syncVersion ?? 0) + 1,
    });
  }
  return overwriteTombstones;
}

export async function testRemoteConnection(
  provider: RemoteProviderKind,
  storeOverride?: RemoteBlobStore,
): Promise<RemoteTestResult> {
  const ctx = await resolveProviderContext(provider, storeOverride);
  if (!ctx) return { ok: false, error: 'NOT_CONFIGURED' };
  const result = await ctx.store.testConnection();
  await updateProviderMeta(provider, { lastError: result.ok ? undefined : result.error }, ctx.stored.configGeneration).catch(() => {});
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

  const [localBoardRaw, privateProjectIds, localBookmarksRaw, privateBookmarkFilter, bookmarksApi] = await Promise.all([
    scope.syncBoard ? getBoardSyncSnapshot(now) : Promise.resolve<BoardSyncSnapshot>({ projects: [], boardGroups: [], items: [], notes: [], purges: [] }),
    scope.syncBoard && scope.excludePrivateFolders ? getPrivateProjectIds() : Promise.resolve<string[]>([]),
    scope.syncBookmarks ? getLocalBookmarksStore() : Promise.resolve<LocalBookmarksStore>({ updatedAt: 0, bookmarks: [] }),
    scope.syncBookmarks ? resolvePrivateBookmarkFilter(scope.excludePrivateFolders) : Promise.resolve<PrivateBookmarkFilter>({ privateChromeBookmarkIds: new Set(), privateFolderPrefixes: [] }),
    scope.syncBookmarks ? resolveAuthorizedBookmarksApi() : Promise.resolve(undefined),
  ]);

  const boardPartition = partitionPrivateBoard(localBoardRaw, new Set(privateProjectIds));
  const localBoardCounts = countActiveBoardSnapshot(boardPartition.publicSnapshot);
  const { publicStore: localPublicBookmarks } = partitionPrivateBookmarks(localBookmarksRaw, privateBookmarkFilter);
  let localBookmarkCount = countActiveBookmarks(localPublicBookmarks.bookmarks);
  if (scope.syncBookmarks && bookmarksApi && !(await hasCompletedBookmarkSync())) {
    const liveTree = extractBookmarkTreeFromChrome(await bookmarksApi.getTree());
    const prunedLiveTree = prunePrivateTreeSnapshot(liveTree, privateBookmarkFilter);
    localBookmarkCount = Math.max(localBookmarkCount, countBookmarkNodesInTree(prunedLiveTree));
  }

  let remoteEncrypted = false;
  let remoteBoardCounts = { projects: 0, items: 0, notes: 0 };
  let remoteBookmarkCount = 0;

  if (scope.syncBoard) {
    const boardRev = await store.read(REMOTE_BOARD_STATE_FILENAME);
    if (boardRev.content !== null) {
      const { data, wasEncrypted } = await decodeRemoteJson<RemoteBoardStateFile>(boardRev.content, passphrase);
      if (wasEncrypted) remoteEncrypted = true;
      const parsed = normalizeRemoteBoardSnapshot(data);
      remoteBoardCounts = countActiveBoardSnapshot(parsed.snapshot);
    }
  }

  if (scope.syncBookmarks) {
    const bmRev = await store.read(REMOTE_BOOKMARKS_STATE_FILENAME);
    if (bmRev.content !== null) {
      const { data, wasEncrypted } = await decodeRemoteJson<RemoteBookmarksStateFile>(bmRev.content, passphrase);
      if (wasEncrypted) remoteEncrypted = true;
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
      let html = await getLocalBookmarksBackupHtml();
      if (!html) {
        const bookmarksApi = await resolveAuthorizedBookmarksApi();
        if (bookmarksApi) {
          const liveTree = extractBookmarkTreeFromChrome(await bookmarksApi.getTree());
          if (hasNodesInBookmarkTree(liveTree)) {
            html = buildBookmarkHtmlFromTree(liveTree);
          }
        }
      }
      result.bookmarksHtml = html ?? buildBookmarkHtml([]);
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
  expectedGeneration: number;
  now: number;
  prefetchedLocalSnapshot?: BoardSyncSnapshot;
  prefetchedPrivateProjectIds?: string[];
}): Promise<{
  aborted?: boolean;
  boardPulled: number;
  boardPushed: boolean;
  boardNoteConflicts: number;
  localChanged: boolean;
  finalRev: string | null;
  syncRootId: string;
  localDigest: string;
  localBoardEpoch: string;
  privateProjectsKey: string;
}> {
  const { provider, store, passphrase, scope, mode, deviceId, expectedGeneration, now } = params;
  // Fail closed when excludePrivateFolders is enabled.
  const privateProjectIdsList = scope.excludePrivateFolders
    ? (params.prefetchedPrivateProjectIds ?? await getPrivateProjectIds())
    : [];
  const privateProjectsKey = [...privateProjectIdsList].sort().join(',');
  const privateProjectSet = new Set(privateProjectIdsList);
  const localNoteBaselines = await readRemoteNoteBaselines(provider);

  let boardPulled = 0;
  let boardPushed = false;
  let boardNoteConflicts = 0;
  let localChanged = false;
  let syncRootId = params.initialSyncRootId ?? createUuid();

  for (let attempt = 0; attempt <= MAX_CAS_RETRIES; attempt++) {
    const remoteRev = await store.read(REMOTE_BOARD_STATE_FILENAME);
    const remoteExists = remoteRev.exists ?? remoteRev.content !== null;
    let remoteSnapshot: BoardSyncSnapshot | undefined;
    let remoteWatermark = 0;
    let remoteSyncRootId: string | undefined;
    let wasEncrypted = false;

    if (remoteRev.content !== null) {
      if (mode === 'local') {
        if (isEncryptedRemotePayload(remoteRev.content)) {
          // Fail-closed: always verify passphrase before overwriting an encrypted remote blob.
          const decoded = await decodeRemoteJson<RemoteBoardStateFile>(remoteRev.content, passphrase);
          try {
            const parsed = normalizeRemoteBoardSnapshot(decoded.data);
            remoteSnapshot = parsed.snapshot;
            remoteSyncRootId = parsed.syncRootId;
            if (parsed.syncRootId && !params.initialSyncRootId) syncRootId = parsed.syncRootId;
            remoteWatermark = parsed.tombstoneWatermark;
          } catch {
            // Overwriting remote authoritatively in 'local' mode after verifying passphrase.
          }
        } else {
          try {
            // Supports both plain JSON and plaintext gzip (>= 16 KB) envelopes.
            const decoded = await decodeRemoteJson<RemoteBoardStateFile>(remoteRev.content, passphrase);
            const parsed = normalizeRemoteBoardSnapshot(decoded.data);
            remoteSnapshot = parsed.snapshot;
            remoteSyncRootId = parsed.syncRootId;
            if (parsed.syncRootId && !params.initialSyncRootId) syncRootId = parsed.syncRootId;
            remoteWatermark = parsed.tombstoneWatermark;
          } catch {
            // Overwriting malformed non-E2EE remote authoritatively in 'local' mode.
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

    const epochBeforeRead = await getLocalBoardEpoch();
    const localSnapshot = attempt === 0 && params.prefetchedLocalSnapshot
      ? params.prefetchedLocalSnapshot
      : await getBoardSyncSnapshot(now);
    const [rawPurgeMarkers, privateRegistry] = scope.excludePrivateFolders
      ? await Promise.all([readRawPrivatePurgeMarkers(), readPrivateBoardEntityRegistry()])
      : [undefined, undefined];
    const partition = partitionPrivateBoard(
      localSnapshot,
      privateProjectSet,
      scope.excludePrivateFolders
        ? {
          rawPurgeEntityKeys: rawPurgeMarkers?.entityKeys,
          rawPurgeItemKeys: rawPurgeMarkers?.itemCanonicalKeys,
          registry: privateRegistry,
        }
        : undefined,
    );
    if (scope.excludePrivateFolders) {
      await syncPrivateBoardEntityRegistry(partition, {
        projectIds: new Set(partition.publicSnapshot.projects.map(p => p.id)),
        groupIds: new Set((partition.publicSnapshot.boardGroups ?? []).map(g => g.id)),
        itemIds: new Set(partition.publicSnapshot.items.map(i => i.id)),
        itemKeys: new Set(partition.publicSnapshot.items.map(i => i.canonicalKey)),
        noteIds: new Set(partition.publicSnapshot.notes.map(n => n.id)),
      });
    }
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

      const contentChanged = remoteRev.content === null
        || !boardSnapshotsStructurallyEqual(targetPublic, remoteSnapshot)
        || wasEncrypted !== scope.e2eeEnabled;
      shouldWriteRemote = contentChanged;
    } else if (mode === 'remote') {
      targetPublic = remoteSnapshot ?? { projects: [], boardGroups: [], items: [], notes: [], purges: [] };
      shouldWriteRemote = remoteRev.content !== null && wasEncrypted !== scope.e2eeEnabled;
    } else {
      if (remoteSnapshot) {
        const purgeAt = Math.max(now, maxSnapshotTimestamp(remoteSnapshot) + 1);
        const overwritePurges = buildLocalBoardOverwritePurges(localPublic, remoteSnapshot, purgeAt, deviceId);
        targetPublic = { ...localPublic, purges: overwritePurges };
      } else {
        targetPublic = localPublic;
      }
      shouldWriteRemote = true;
    }

    const targetLocal = reattachPrivateBoard(targetPublic, partition);
    let finalRev: string | null = remoteRev.rev;

    if (shouldWriteRemote) {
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
      const writeResult = await store.write(
        REMOTE_BOARD_STATE_FILENAME,
        payload,
        remoteRev.rev,
        { expectedExists: remoteExists },
      );

      if (!writeResult.ok) {
        if (writeResult.conflict) {
          if (attempt < MAX_CAS_RETRIES) continue;
          throw new Error('REMOTE_CONFLICT');
        }
        throw new Error(writeResult.error || 'REMOTE_WRITE_FAILED');
      }
      boardPushed = true;
      finalRev = writeResult.newRev;
    }

    // Abort local writes if user disconnected or reconfigured sync while network I/O was in flight.
    if (!(await isConfigGenerationCurrent(expectedGeneration))) {
      return {
        aborted: true,
        boardPulled: 0,
        boardPushed,
        boardNoteConflicts: 0,
        localChanged: false,
        finalRev,
        syncRootId,
        localDigest: '',
        localBoardEpoch: epochBeforeRead,
        privateProjectsKey,
      };
    }

    // Persist local convergence ONLY after remote CAS write succeeds (or when no remote write was needed),
    // preventing stale localNoteBaselines from triggering false-positive conflictCopyMd on CAS retries.
    const applied = await applyRemoteBoardMerge(targetLocal, { origin: 'remote-cloud', now });
    if (applied.changed) {
      localChanged = true;
      boardPulled += applied.projectsWritten + applied.itemsWritten + applied.notesWritten;
    }
    await writeRemoteNoteBaselines(provider, targetPublic.notes, targetPublic.items);

    return {
      boardPulled,
      boardPushed,
      boardNoteConflicts,
      localChanged,
      finalRev,
      syncRootId,
      localDigest: computeLocalBoardDigest(targetLocal, privateProjectIdsList),
      localBoardEpoch: epochBeforeRead,
      privateProjectsKey,
    };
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
  expectedGeneration: number;
  now: number;
  prefetchedLocalStore?: LocalBookmarksStore;
  prefetchedPrivateFolderIds?: string[];
}): Promise<{
  aborted?: boolean;
  bookmarksPulled: number;
  bookmarksPushed: boolean;
  finalRev: string | null;
  syncRootId: string;
  localDigest: string;
  localBookmarksEpoch: string;
  privateBookmarksKey: string;
  hasDeferredBrowserDelta?: boolean;
}> {
  const { store, passphrase, scope, mode, deviceId, expectedGeneration, now } = params;
  const bookmarksApi = await resolveAuthorizedBookmarksApi();

  // Step 1: Absorb local browser bookmark changes into LocalBookmarksStore WITHOUT mutating Chrome
  // or pruning tombstones prematurely (also handles first-time sync when hasCompletedBookmarkSync() is false).
  let absorbedFromBrowser = false;
  if (bookmarksApi) {
    if (mode !== 'remote' || (scope.excludePrivateFolders && !(await hasCompletedBookmarkSync()))) {
      await absorbBrowserBookmarkChanges(bookmarksApi, { now });
      absorbedFromBrowser = true;
    }
  }

  const privateFolderIdsList = scope.excludePrivateFolders
    ? (params.prefetchedPrivateFolderIds ?? await getPrivateBookmarkFolderIds())
    : [];
  const privateBookmarksKey = [...privateFolderIdsList].sort().join(',');
  const privateFilter = await resolvePrivateBookmarkFilter(scope.excludePrivateFolders);

  let bookmarksPulled = 0;
  let bookmarksPushed = false;
  let syncRootId = params.initialSyncRootId ?? createUuid();

  for (let attempt = 0; attempt <= MAX_CAS_RETRIES; attempt++) {
    const remoteRev = await store.read(REMOTE_BOOKMARKS_STATE_FILENAME);
    const remoteExists = remoteRev.exists ?? remoteRev.content !== null;
    let remoteStore: LocalBookmarksStore | undefined;
    let remoteWatermark = 0;
    let wasEncrypted = false;

    if (remoteRev.content !== null) {
      if (mode === 'local') {
        if (isEncryptedRemotePayload(remoteRev.content)) {
          const decoded = await decodeRemoteJson<RemoteBookmarksStateFile>(remoteRev.content, passphrase);
          try {
            const parsed = normalizeRemoteBookmarksFile(decoded.data);
            remoteStore = parsed.store;
            if (parsed.syncRootId && !params.initialSyncRootId) syncRootId = parsed.syncRootId;
            remoteWatermark = parsed.tombstoneWatermark;
          } catch {
            // Overwriting remote authoritatively in 'local' mode after verifying passphrase.
          }
        } else {
          try {
            // Supports both plain JSON and plaintext gzip (>= 16 KB) envelopes.
            const decoded = await decodeRemoteJson<RemoteBookmarksStateFile>(remoteRev.content, passphrase);
            const parsed = normalizeRemoteBookmarksFile(decoded.data);
            remoteStore = parsed.store;
            if (parsed.syncRootId && !params.initialSyncRootId) syncRootId = parsed.syncRootId;
            remoteWatermark = parsed.tombstoneWatermark;
          } catch {
            // Overwriting malformed non-E2EE remote authoritatively in 'local' mode.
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

    const epochBeforeRead = await getLocalBookmarksEpoch();
    const localStore = attempt === 0 && !absorbedFromBrowser && params.prefetchedLocalStore
      ? params.prefetchedLocalStore
      : await getLocalBookmarksStore();
    const { publicStore: localPublicStore, privateEntries } = partitionPrivateBookmarks(localStore, privateFilter);

    let targetPublicStore: LocalBookmarksStore;
    let shouldWriteRemote = false;
    let shouldSaveLocal = false;

    if (mode === 'merge') {
      if (remoteStore) {
        const merged = mergeBookmarkStores(localPublicStore, remoteStore, { now, pruneTombstones: true });
        targetPublicStore = merged.store;
        if (merged.appliedFromRemote > 0) bookmarksPulled += merged.appliedFromRemote;
      } else {
        targetPublicStore = localPublicStore;
      }

      shouldWriteRemote = remoteRev.content === null
        || !bookmarkStoresStructurallyEqual(targetPublicStore, remoteStore)
        || wasEncrypted !== scope.e2eeEnabled;
    } else if (mode === 'remote') {
      targetPublicStore = remoteStore ?? { updatedAt: now, deviceId, bookmarks: [] };
      bookmarksPulled = countActiveBookmarks(targetPublicStore.bookmarks);
      shouldSaveLocal = true;
      shouldWriteRemote = remoteRev.content !== null && wasEncrypted !== scope.e2eeEnabled;
    } else {
      if (remoteStore) {
        const overwriteTombstones = buildLocalBookmarksOverwriteTombstones(localPublicStore, remoteStore, now, deviceId);
        targetPublicStore = overwriteTombstones.length > 0
          ? {
            ...localPublicStore,
            updatedAt: Math.max(now, localPublicStore.updatedAt),
            bookmarks: [...localPublicStore.bookmarks, ...overwriteTombstones],
          }
          : localPublicStore;
        shouldSaveLocal = overwriteTombstones.length > 0;
      } else {
        targetPublicStore = localPublicStore;
      }
      shouldWriteRemote = true;
    }

    const targetLocalStore = reattachPrivateBookmarks(targetPublicStore, privateEntries, localStore.structure, privateFilter);
    if (mode === 'merge' && !bookmarkStoresStructurallyEqual(targetLocalStore, localStore)) {
      shouldSaveLocal = true;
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
      const writeResult = await store.write(
        REMOTE_BOOKMARKS_STATE_FILENAME,
        payload,
        remoteRev.rev,
        { expectedExists: remoteExists },
      );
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

    if (!(await isConfigGenerationCurrent(expectedGeneration))) {
      return {
        aborted: true,
        bookmarksPulled: 0,
        bookmarksPushed,
        finalRev,
        syncRootId,
        localDigest: '',
        localBookmarksEpoch: epochBeforeRead,
        privateBookmarksKey,
      };
    }

    if (shouldSaveLocal) {
      await saveLocalBookmarksStore(targetLocalStore, { now, pruneTombstones: true });
    }

    // Step 3: Project merged/remote bookmarks back to browser if authorized.
    let hasDeferredBrowserDelta = false;
    let effectivePrivateFolderIds = privateFolderIdsList;
    let effectivePrivateBookmarksKey = privateBookmarksKey;
    if (bookmarksApi) {
      if (mode === 'remote') {
        // Authoritatively overwrite browser bookmarks with remote + preserved local private folders
        // instead of letting runBookmarkSync pull stale local Chrome bookmarks back.
        await overwriteBrowserBookmarksFromLocalStore(bookmarksApi, { now, keepTombstones: true });
        if (scope.excludePrivateFolders && privateFilter.privateFolderPrefixes.length > 0) {
          effectivePrivateFolderIds = await rebindRecreatedPrivateBookmarkFolders(
            bookmarksApi,
            privateFolderIdsList,
            privateFilter.privateFolderPrefixes,
          );
          effectivePrivateBookmarksKey = [...effectivePrivateFolderIds].sort().join(',');
        }
        // Restore remote syncVersion/updatedAt/updatedBy metadata on the newly bound Chrome entries
        // so the very next merge sync does not spuriously re-upload unchanged remote bookmarks.
        const afterOverwrite = await getLocalBookmarksStore();
        const targetById = new Map(targetLocalStore.bookmarks.map(e => [e.id, e]));
        const restoredBookmarks = afterOverwrite.bookmarks.map(entry => {
          const orig = targetById.get(entry.id);
          if (!orig) return entry;
          return {
            ...entry,
            updatedAt: orig.updatedAt,
            ...(orig.updatedBy !== undefined ? { updatedBy: orig.updatedBy } : { updatedBy: undefined }),
            ...(orig.syncVersion !== undefined ? { syncVersion: orig.syncVersion } : { syncVersion: undefined }),
            ...(orig.isPrivate ? { isPrivate: true } : {}),
          };
        });
        await saveLocalBookmarksStore(
          {
            ...afterOverwrite,
            updatedAt: targetLocalStore.updatedAt,
            bookmarks: restoredBookmarks,
            ...(targetLocalStore.structure ? { structure: targetLocalStore.structure } : {}),
          },
          { now, pruneTombstones: true, skipSanitize: true },
        );
      } else if (bookmarksPulled > 0) {
        const projected = await runBookmarkSync(bookmarksApi, { now });
        if (projected.pulled > 0 || projected.deletedLocal > 0) {
          // Concurrent browser bookmark mutations occurred mid-sync; ensure next cycle pushes them.
          hasDeferredBrowserDelta = true;
        }
      }
    }

    const finalLocalStore = bookmarksApi && (mode === 'remote' || bookmarksPulled > 0)
      ? await getLocalBookmarksStore()
      : targetLocalStore;
    const finalEpoch = hasDeferredBrowserDelta
      ? epochBeforeRead
      : await getLocalBookmarksEpoch();

    return {
      bookmarksPulled,
      bookmarksPushed,
      finalRev,
      syncRootId,
      localDigest: computeLocalBookmarksDigest(finalLocalStore, effectivePrivateFolderIds),
      localBookmarksEpoch: finalEpoch,
      privateBookmarksKey: effectivePrivateBookmarksKey,
      hasDeferredBrowserDelta,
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
  const startGeneration = stored.configGeneration;

  if (!options.storeOverride && source !== 'manual' && !meta.enabled) {
    return { status: 'not-configured', provider };
  }
  const { scope } = meta;
  if (!scope.syncBoard && !scope.syncBookmarks) {
    return { status: 'unchanged', provider, syncedAt: meta.lastSyncedAt };
  }

  const now = Date.now();
  const pendingTokenBefore = await getLocalHandle<string>(REMOTE_SYNC_PENDING_HANDLE_ID);
  let prefetchedBoardSnapshot: BoardSyncSnapshot | undefined;
  let prefetchedPrivateProjectIds: string[] | undefined;
  let prefetchedLocalBookmarks: LocalBookmarksStore | undefined;
  let prefetchedPrivateFolderIds: string[] | undefined;

  // O(1) idle quick-skip on alarm/auto: compare lightweight local epochs + privacy keys + remote revision
  // without scanning all 5 Dexie tables or parsing multi-MB bookmark JSON.
  if (mode === 'merge' && (source === 'alarm' || source === 'auto') && !isPendingSyncToken(pendingTokenBefore)) {
    let localUnchanged = true;

    if (scope.syncBoard) {
      const [currentBoardEpoch, privProjects] = await Promise.all([
        getLocalBoardEpoch(),
        scope.excludePrivateFolders ? getPrivateProjectIds() : Promise.resolve<string[]>([]),
      ]);
      prefetchedPrivateProjectIds = privProjects;
      const privKey = [...privProjects].sort().join(',');
      if (meta.lastLocalBoardEpoch !== undefined) {
        if (meta.lastLocalBoardEpoch !== currentBoardEpoch
          || (scope.excludePrivateFolders && meta.lastPrivateProjectsKey !== privKey)) {
          localUnchanged = false;
        }
      } else {
        // Legacy fallback once after upgrade before lastLocalBoardEpoch is populated.
        prefetchedBoardSnapshot = await getBoardSyncSnapshot(now);
        const digest = computeLocalBoardDigest(prefetchedBoardSnapshot, privProjects);
        if (!meta.lastLocalBoardDigest || meta.lastLocalBoardDigest !== digest) localUnchanged = false;
      }
    }

    if (localUnchanged && scope.syncBookmarks) {
      const [currentBmEpoch, privFolders, changeLog] = await Promise.all([
        getLocalBookmarksEpoch(),
        scope.excludePrivateFolders ? getPrivateBookmarkFolderIds() : Promise.resolve<string[]>([]),
        getBrowserBookmarkChangeLog().catch(() => ({})),
      ]);
      prefetchedPrivateFolderIds = privFolders;
      const privKey = [...privFolders].sort().join(',');
      const hasBrowserDelta = Object.keys(changeLog).length > 0;
      if (hasBrowserDelta) {
        localUnchanged = false;
      } else if (meta.lastLocalBookmarksEpoch !== undefined) {
        if (meta.lastLocalBookmarksEpoch !== currentBmEpoch
          || (scope.excludePrivateFolders && meta.lastPrivateBookmarksKey !== privKey)) {
          localUnchanged = false;
        }
      } else {
        prefetchedLocalBookmarks = await getLocalBookmarksStore();
        const digest = computeLocalBookmarksDigest(prefetchedLocalBookmarks, privFolders);
        if (!meta.lastLocalBookmarksDigest || meta.lastLocalBookmarksDigest !== digest) {
          localUnchanged = false;
        }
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
        remoteErrorBackoff.delete(provider);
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
  let nextBoardEpoch = meta.lastLocalBoardEpoch;
  let nextPrivateProjectsKey = meta.lastPrivateProjectsKey;

  let bookmarksPulled = 0;
  let bookmarksPushed = false;
  let nextBookmarksRev = meta.lastBookmarksRev;
  let nextBookmarksDigest = meta.lastLocalBookmarksDigest;
  let nextBookmarksEpoch = meta.lastLocalBookmarksEpoch;
  let nextPrivateBookmarksKey = meta.lastPrivateBookmarksKey;
  let hasDeferredBookmarkDelta = false;

  try {
    if (scope.syncBoard) {
      const boardRes = await syncBoardDomain({
        provider, store, passphrase, scope, mode, deviceId,
        initialSyncRootId: syncRootId, expectedGeneration: startGeneration, now,
        prefetchedLocalSnapshot: prefetchedBoardSnapshot,
        prefetchedPrivateProjectIds,
      });
      if (boardRes.aborted) {
        return { status: 'unchanged', provider };
      }
      boardPulled = boardRes.boardPulled;
      boardPushed = boardRes.boardPushed;
      boardNoteConflicts = boardRes.boardNoteConflicts;
      localBoardChanged = boardRes.localChanged;
      nextBoardRev = boardRes.finalRev;
      nextBoardDigest = boardRes.localDigest;
      nextBoardEpoch = boardRes.localBoardEpoch;
      nextPrivateProjectsKey = boardRes.privateProjectsKey;
      syncRootId = boardRes.syncRootId;
    }

    if (scope.syncBookmarks) {
      const bmRes = await syncBookmarksDomain({
        store, passphrase, scope, mode, deviceId,
        initialSyncRootId: syncRootId, expectedGeneration: startGeneration, now,
        prefetchedLocalStore: prefetchedLocalBookmarks,
        prefetchedPrivateFolderIds,
      });
      if (bmRes.aborted) {
        return { status: 'unchanged', provider };
      }
      bookmarksPulled = bmRes.bookmarksPulled;
      bookmarksPushed = bmRes.bookmarksPushed;
      nextBookmarksRev = bmRes.finalRev;
      nextBookmarksDigest = bmRes.localDigest;
      nextBookmarksEpoch = bmRes.localBookmarksEpoch;
      nextPrivateBookmarksKey = bmRes.privateBookmarksKey;
      hasDeferredBookmarkDelta = Boolean(bmRes.hasDeferredBrowserDelta);
      syncRootId = bmRes.syncRootId;

      // On GitHub (shared branch HEAD SHA), reuse bmRes.finalRev directly without an extra HTTP call.
      // Gitea and GitLab track per-file revisions, so pushing bookmarks does not alter board rev.
      if (bookmarksPushed && store.kind === 'git' && stored.git.provider === 'github' && scope.syncBoard && bmRes.finalRev) {
        nextBoardRev = bmRes.finalRev;
      }
    }

    const syncedAt = Date.now();
    const metaUpdated = await updateProviderMeta(provider, {
      connected: true,
      syncRootId: syncRootId ?? createUuid(),
      lastSyncedAt: syncedAt,
      lastBoardRev: nextBoardRev,
      lastBookmarksRev: nextBookmarksRev,
      lastLocalBoardDigest: nextBoardDigest,
      lastLocalBookmarksDigest: nextBookmarksDigest,
      lastLocalBoardEpoch: nextBoardEpoch,
      lastLocalBookmarksEpoch: nextBookmarksEpoch,
      lastPrivateProjectsKey: nextPrivateProjectsKey,
      lastPrivateBookmarksKey: nextPrivateBookmarksKey,
      lastError: undefined,
    }, startGeneration);

    if (!metaUpdated) {
      return { status: 'unchanged', provider };
    }

    remoteErrorBackoff.delete(provider);
    if (!meta.connected && scope.autoSync) {
      void syncRemoteSyncAlarm().catch(() => {});
    }

    if (hasDeferredBookmarkDelta) {
      await markRemoteSyncPending();
    } else {
      const pendingTokenAfter = await getLocalHandle<string>(REMOTE_SYNC_PENDING_HANDLE_ID);
      if (pendingTokenAfter === pendingTokenBefore) {
        await deleteLocalHandle(REMOTE_SYNC_PENDING_HANDLE_ID);
      }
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
    recordRemoteSyncErrorBackoff(provider, code);
    await updateProviderMeta(provider, { lastError: code }, startGeneration).catch(() => {});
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

  // Never auto-upload or run repeated unpaired inspection polls before explicit initial pairing (`connected: true`).
  if (!meta.connected) {
    return { status: 'unchanged', provider: active, syncedAt: meta.lastSyncedAt };
  }

  const now = Date.now();
  if (getRemoteErrorBackoffUntil(active) > now) {
    return { status: 'unchanged', provider: active, syncedAt: meta.lastSyncedAt };
  }

  if (!storeOverride) {
    const rateLimitedUntil = active === 'git'
      ? getGitRateLimitUntil(cfg.git.provider, cfg.git.apiBaseUrl, cfg.git.owner, cfg.git.repo)
      : getWebDavRateLimitUntil(cfg.webdav.endpoint);
    if (rateLimitedUntil > now) {
      return { status: 'unchanged', provider: active, syncedAt: meta.lastSyncedAt };
    }
  }

  return runRemoteSync(active, { source, storeOverride });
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

export async function requestGitSyncBootstrap(input: GitBootstrapInput): Promise<GitBootstrapResult> {
  const res = await sendRuntimeRemoteMessage<GitBootstrapResult>({
    type: REMOTE_SYNC_MSG_GIT_BOOTSTRAP,
    input,
  });
  if (res.handled) {
    return res.ok
      ? res.data
      : { ok: false, error: res.error, ...(res.detail ? { detail: res.detail } : {}) };
  }
  return bootstrapGitSyncRepo(input);
}

export async function requestGitHubDeviceFlowStart(clientId: string): Promise<GitHubDeviceFlowStart> {
  const res = await sendRuntimeRemoteMessage<GitHubDeviceFlowStart>({
    type: REMOTE_SYNC_MSG_GITHUB_DEVICE_START,
    clientId,
  });
  if (res.handled) {
    if (res.ok) return res.data;
    throw new Error(res.error);
  }
  return startGitHubDeviceFlow(clientId);
}

export async function requestGitHubDeviceFlowPoll(
  clientId: string,
  deviceCode: string,
  currentInterval?: number,
): Promise<GitHubDeviceFlowPollResult> {
  const res = await sendRuntimeRemoteMessage<GitHubDeviceFlowPollResult>({
    type: REMOTE_SYNC_MSG_GITHUB_DEVICE_POLL,
    clientId,
    deviceCode,
    ...(currentInterval !== undefined ? { currentInterval } : {}),
  });
  if (res.handled) {
    return res.ok
      ? res.data
      : { status: 'error', error: res.error, ...(res.detail ? { detail: res.detail } : {}) };
  }
  return pollGitHubDeviceFlowOnce(clientId, deviceCode, currentInterval);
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
  scope?: RemoteSyncScope;
}

async function resolveRemoteSyncProfilePayload(
  provider: RemoteProviderKind,
  draft?: RemoteSyncConfigExportDraft,
): Promise<SyncProfilePayload> {
  const stored = await readStoredRemoteSyncConfig();

  if (provider === 'webdav') {
    const secret = await getRemoteSyncSecret('sync-webdav');
    const rawEndpoint = (draft?.endpoint ?? stored.webdav.endpoint).trim();
    if (!rawEndpoint) {
      throw new Error('REMOTE_SYNC_NOT_CONFIGURED');
    }
    const endpoint = normalizeWebDavEndpoint(rawEndpoint);
    const username = (draft?.username ?? stored.webdav.username).trim();
    const rawRemoteDir = draft?.remoteDir !== undefined ? draft.remoteDir : stored.webdav.remoteDir;
    const remoteDir = normalizeRemotePathSegment(rawRemoteDir);
    const sameOrigin = Boolean(secret?.endpoint && extractOrigin(secret.endpoint) === extractOrigin(endpoint));
    let password: string | undefined;
    if (draft?.password && draft.password.length > 0) {
      password = draft.password;
    } else if (sameOrigin) {
      password = secret?.password || undefined;
    } else if (secret?.password || username.length > 0) {
      throw new Error('REMOTE_SYNC_NOT_CONFIGURED');
    }
    const baseScope = draft?.scope ?? stored.webdav.scope;
    const e2eeEnabled = draft?.e2eeEnabled ?? baseScope.e2eeEnabled;
    const e2eePassphrase = e2eeEnabled
      ? ((draft?.e2eePassphrase && draft.e2eePassphrase.length > 0
        ? draft.e2eePassphrase
        : secret?.e2eePassphrase) || undefined)
      : undefined;

    return {
      provider: 'webdav',
      endpoint,
      username,
      remoteDir,
      ...(password ? { password } : {}),
      e2eeEnabled,
      ...(e2eePassphrase ? { e2eePassphrase } : {}),
      scope: { ...DEFAULT_REMOTE_SYNC_SCOPE, ...baseScope, e2eeEnabled },
    };
  }

  const secret = await getRemoteSyncSecret('sync-git');
  const platform = draft?.gitProvider ?? stored.git.provider;
  const rawBaseUrl = (draft?.apiBaseUrl ?? stored.git.apiBaseUrl).trim() || DEFAULT_GIT_API_BASE[platform];
  const owner = (draft?.owner ?? stored.git.owner).trim();
  const repo = (draft?.repo ?? stored.git.repo).trim();
  if (!rawBaseUrl || !owner || !repo) {
    throw new Error('REMOTE_SYNC_NOT_CONFIGURED');
  }
  const apiBaseUrl = normalizeGitApiBaseUrl(platform, rawBaseUrl);
  const sameOriginAndProvider = Boolean(
    secret
    && secret.provider === platform
    && extractOrigin(secret.apiBaseUrl) === extractOrigin(apiBaseUrl),
  );
  const token = (draft?.token?.trim() || (sameOriginAndProvider ? secret?.token : '') || '').trim();
  if (!token) {
    throw new Error('REMOTE_SYNC_NOT_CONFIGURED');
  }
  const branch = (draft?.branch ?? stored.git.branch).trim() || 'main';
  const rawPathPrefix = draft?.pathPrefix !== undefined ? draft.pathPrefix : stored.git.pathPrefix;
  const pathPrefix = normalizeRemotePathSegment(rawPathPrefix);
  const baseScope = draft?.scope ?? stored.git.scope;
  const e2eeEnabled = draft?.e2eeEnabled ?? baseScope.e2eeEnabled;
  const e2eePassphrase = e2eeEnabled
    ? ((draft?.e2eePassphrase && draft.e2eePassphrase.length > 0
      ? draft.e2eePassphrase
      : secret?.e2eePassphrase) || undefined)
    : undefined;

  return {
    provider: 'git',
    platform,
    apiBaseUrl,
    owner,
    repo,
    branch,
    pathPrefix,
    token,
    e2eeEnabled,
    ...(e2eePassphrase ? { e2eePassphrase } : {}),
    scope: { ...DEFAULT_REMOTE_SYNC_SCOPE, ...baseScope, e2eeEnabled },
  };
}

/**
 * Exports a portable `.dotmark-sync.json` recovery profile file (optionally encrypted with a
 * user-chosen recovery passphrase, without forcing global Privacy Lock setup).
 */
export async function exportRemoteSyncProfileFile(
  provider: RemoteProviderKind,
  draft?: RemoteSyncConfigExportDraft,
  options?: { passphrase?: string },
): Promise<{ json: string; filename: string; label: string; encrypted: boolean }> {
  const payload = await resolveRemoteSyncProfilePayload(provider, draft);
  const encrypted = Boolean(options?.passphrase && options.passphrase.trim().length > 0);
  const json = await serializeSyncProfileFile(payload, encrypted ? { passphrase: options!.passphrase } : undefined);
  return {
    json,
    filename: buildSyncProfileFilename(provider),
    label: buildSyncProfileLabel(payload),
    encrypted,
  };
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
    if (
      typeof auth.password !== 'string'
      || auth.password.trim().length === 0
      || Array.from(auth.password).length < PRIVACY_LOCK_MIN_PASSWORD_LENGTH
    ) {
      throw new Error('PRIVACY_LOCK_PASSWORD_TOO_SHORT');
    }
  }

  const payload = await resolveRemoteSyncProfilePayload(provider, draft);
  const configBlock = payload.provider === 'webdav'
    ? buildPortableRemoteSyncConfigBlock({
      provider: 'webdav',
      endpoint: payload.endpoint,
      username: payload.username,
      remotePath: payload.remoteDir,
      password: payload.password,
      e2eeEnabled: payload.e2eeEnabled,
      e2eePassphrase: payload.e2eePassphrase,
    })
    : buildPortableRemoteSyncConfigBlock({
      provider: 'git',
      platform: payload.platform,
      apiBaseUrl: payload.apiBaseUrl,
      owner: payload.owner,
      repo: payload.repo,
      branch: payload.branch,
      remotePath: payload.pathPrefix,
      token: payload.token,
      e2eeEnabled: payload.e2eeEnabled,
      e2eePassphrase: payload.e2eePassphrase,
    });

  // Only persist privacy lock after config validation & block serialization fully succeed.
  if (auth.mode === 'setup') {
    await enablePrivacyLock(auth.password, lockStatus.autoLockMinutes);
  }
  return configBlock;
}
