import { parseAiRemoteSyncConfig, type ParsedAiSyncConfig } from './ai-setup-prompt';
import {
  decryptRemoteEnvelopeObject,
  E2EE_FORMAT,
  E2EE_VERSION,
  encryptRemotePayload,
  isEncryptedEnvelopeObject,
} from './e2ee';
import { normalizeGitApiBaseUrl } from './git-store';
import type {
  GitProviderKind,
  RemoteEncryptedEnvelope,
  RemoteProviderKind,
  RemoteSyncScope,
} from './remote-types';
import { asRecord } from './shared';
import { normalizeRemotePathSegment, normalizeWebDavEndpoint } from './webdav-store';

export const SYNC_PROFILE_FILE_FORMAT = 'dotmark-sync-profile' as const;
export const SYNC_PROFILE_FILE_VERSION = 1 as const;

export interface SyncProfileWebDavPayload {
  provider: 'webdav';
  endpoint: string;
  username: string;
  remoteDir: string;
  password?: string;
  e2eeEnabled: boolean;
  e2eePassphrase?: string;
  scope: RemoteSyncScope;
}

export interface SyncProfileGitPayload {
  provider: 'git';
  platform: GitProviderKind;
  apiBaseUrl: string;
  owner: string;
  repo: string;
  branch: string;
  pathPrefix: string;
  token: string;
  e2eeEnabled: boolean;
  e2eePassphrase?: string;
  scope: RemoteSyncScope;
}

export type SyncProfilePayload = SyncProfileWebDavPayload | SyncProfileGitPayload;

export interface SyncProfileFileEnvelope {
  format: 'dotmark-sync-profile';
  version: 1;
  encrypted: boolean;
  provider: RemoteProviderKind;
  label: string;
  exportedAt: number;
  envelope?: RemoteEncryptedEnvelope;
  config?: SyncProfilePayload;
}

export type SyncProfileInspectResult =
  | { ok: true; kind: 'encrypted'; provider: RemoteProviderKind; label: string; exportedAt?: number }
  | { ok: true; kind: 'plain'; payload: SyncProfilePayload; label: string; exportedAt?: number }
  | { ok: true; kind: 'legacy-text'; provider: RemoteProviderKind; parsed: ParsedAiSyncConfig }
  | { ok: false; error: 'EMPTY_INPUT' | 'INVALID_FORMAT' | 'UNSUPPORTED_VERSION' | 'INCOMPLETE_CONFIG' };

export type SyncProfileDecryptResult =
  | { ok: true; payload: SyncProfilePayload }
  | { ok: false; error: 'PASSPHRASE_REQUIRED' | 'DECRYPT_FAILED' | 'INVALID_FORMAT' | 'INCOMPLETE_CONFIG' };

const GIT_PLATFORM_LABELS: Record<GitProviderKind, string> = {
  github: 'GitHub',
  gitea: 'Gitea',
  gitlab: 'GitLab',
};

function isRemoteProviderKind(value: unknown): value is RemoteProviderKind {
  return value === 'webdav' || value === 'git';
}

function isGitProviderKind(value: unknown): value is GitProviderKind {
  return value === 'github' || value === 'gitea' || value === 'gitlab';
}

function hasEncryptedEnvelopeShape(value: unknown): value is RemoteEncryptedEnvelope {
  if (!isEncryptedEnvelopeObject(value)) return false;
  const obj = value as Record<string, unknown>;
  return (
    obj.format === E2EE_FORMAT
    && obj.version === E2EE_VERSION
    && obj.alg === 'AES-256-GCM'
    && obj.kdf === 'PBKDF2-SHA256'
    && typeof obj.iterations === 'number'
    && Number.isInteger(obj.iterations)
    && typeof obj.salt === 'string'
    && obj.salt.length > 0
    && typeof obj.iv === 'string'
    && obj.iv.length > 0
    && typeof obj.ct === 'string'
    && obj.ct.length > 0
  );
}

function normalizeScope(rawScope: unknown, e2eeEnabled: boolean): RemoteSyncScope {
  const scopeObj = asRecord(rawScope);
  return {
    syncBoard: typeof scopeObj?.syncBoard === 'boolean' ? scopeObj.syncBoard : true,
    syncBookmarks: typeof scopeObj?.syncBookmarks === 'boolean' ? scopeObj.syncBookmarks : false,
    excludePrivateFolders: typeof scopeObj?.excludePrivateFolders === 'boolean' ? scopeObj.excludePrivateFolders : false,
    e2eeEnabled,
    autoSync: typeof scopeObj?.autoSync === 'boolean' ? scopeObj.autoSync : true,
  };
}

type NormalizePayloadResult =
  | { ok: true; payload: SyncProfilePayload }
  | { ok: false; error: 'INVALID_FORMAT' | 'INCOMPLETE_CONFIG' | 'INVALID_ENDPOINT' };

function normalizeSyncProfilePayload(raw: unknown): NormalizePayloadResult {
  const obj = asRecord(raw);
  if (!obj || !isRemoteProviderKind(obj.provider)) {
    return { ok: false, error: 'INVALID_FORMAT' };
  }

  const rawScope = asRecord(obj.scope);
  const e2eeEnabled = typeof obj.e2eeEnabled === 'boolean'
    ? obj.e2eeEnabled
    : typeof rawScope?.e2eeEnabled === 'boolean'
      ? rawScope.e2eeEnabled
      : false;
  const scope = normalizeScope(rawScope, e2eeEnabled);
  const e2eePassphrase = e2eeEnabled
    && typeof obj.e2eePassphrase === 'string'
    && obj.e2eePassphrase.trim().length > 0
    ? obj.e2eePassphrase
    : undefined;

  if (obj.provider === 'webdav') {
    const rawEndpoint = typeof obj.endpoint === 'string' ? obj.endpoint.trim() : '';
    if (!rawEndpoint) {
      return { ok: false, error: 'INCOMPLETE_CONFIG' };
    }
    let endpoint: string;
    try {
      endpoint = normalizeWebDavEndpoint(rawEndpoint);
    } catch {
      return { ok: false, error: 'INVALID_ENDPOINT' };
    }
    const username = typeof obj.username === 'string' ? obj.username.trim() : '';
    const remoteDir = typeof obj.remoteDir === 'string' ? normalizeRemotePathSegment(obj.remoteDir) : '';
    const password = typeof obj.password === 'string' && obj.password.length > 0 ? obj.password : undefined;

    return {
      ok: true,
      payload: {
        provider: 'webdav',
        endpoint,
        username,
        remoteDir,
        ...(password !== undefined ? { password } : {}),
        e2eeEnabled,
        ...(e2eePassphrase !== undefined ? { e2eePassphrase } : {}),
        scope,
      },
    };
  }

  if (!isGitProviderKind(obj.platform)) {
    return { ok: false, error: obj.platform === undefined ? 'INCOMPLETE_CONFIG' : 'INVALID_FORMAT' };
  }

  const owner = typeof obj.owner === 'string' ? obj.owner.trim() : '';
  const repo = typeof obj.repo === 'string' ? obj.repo.trim() : '';
  const token = typeof obj.token === 'string' ? obj.token.trim() : '';
  if (!owner || !repo || !token) {
    return { ok: false, error: 'INCOMPLETE_CONFIG' };
  }

  const rawApiBaseUrl = typeof obj.apiBaseUrl === 'string' ? obj.apiBaseUrl : undefined;
  let apiBaseUrl: string;
  try {
    apiBaseUrl = normalizeGitApiBaseUrl(obj.platform, rawApiBaseUrl);
  } catch {
    return { ok: false, error: 'INVALID_ENDPOINT' };
  }

  const branch = typeof obj.branch === 'string' && obj.branch.trim() ? obj.branch.trim() : 'main';
  const pathPrefix = typeof obj.pathPrefix === 'string' ? normalizeRemotePathSegment(obj.pathPrefix) : 'dotmark';

  return {
    ok: true,
    payload: {
      provider: 'git',
      platform: obj.platform,
      apiBaseUrl,
      owner,
      repo,
      branch,
      pathPrefix,
      token,
      e2eeEnabled,
      ...(e2eePassphrase !== undefined ? { e2eePassphrase } : {}),
      scope,
    },
  };
}

function formatLocalDateStamp(date = new Date()): string {
  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

export function buildSyncProfileLabel(payload: SyncProfilePayload): string {
  if (payload.provider === 'git') {
    const platformLabel = GIT_PLATFORM_LABELS[payload.platform];
    const owner = payload.owner.trim();
    const repo = payload.repo.trim();
    const slug = [owner, repo].filter(Boolean).join('/');
    return slug ? `${platformLabel} · ${slug}` : platformLabel;
  }

  let host = '';
  try {
    host = new URL(payload.endpoint.trim()).host;
  } catch {
    host = payload.endpoint.trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
  }
  const remoteDir = normalizeRemotePathSegment(payload.remoteDir ?? '');
  const target = [host, remoteDir].filter(Boolean).join('/');
  return target ? `WebDAV · ${target}` : 'WebDAV';
}

export function buildSyncProfileFilename(provider: RemoteProviderKind, dateStamp?: string): string {
  const cleaned = dateStamp
    ?.trim()
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const stamp = cleaned && cleaned.length > 0 ? cleaned : formatLocalDateStamp();
  return `dotmark-${provider}-sync-profile-${stamp}.dotmark-sync.json`;
}

export async function serializeSyncProfileFile(
  payload: SyncProfilePayload,
  options?: { passphrase?: string; iterations?: number; exportedAt?: number },
): Promise<string> {
  const normalized = normalizeSyncProfilePayload(payload);
  if (!normalized.ok) {
    throw new Error(normalized.error === 'INVALID_ENDPOINT' ? 'INVALID_ENDPOINT' : 'INCOMPLETE_CONFIG');
  }

  const label = buildSyncProfileLabel(normalized.payload);
  const exportedAt = typeof options?.exportedAt === 'number' && Number.isFinite(options.exportedAt)
    ? options.exportedAt
    : Date.now();
  const passphrase = options?.passphrase;

  if (typeof passphrase === 'string' && passphrase.trim().length > 0) {
    const encryptedJson = await encryptRemotePayload(
      JSON.stringify(normalized.payload),
      passphrase,
      options?.iterations !== undefined ? { iterations: options.iterations } : undefined,
    );
    const envelope = JSON.parse(encryptedJson) as RemoteEncryptedEnvelope;
    const fileEnvelope: SyncProfileFileEnvelope = {
      format: SYNC_PROFILE_FILE_FORMAT,
      version: SYNC_PROFILE_FILE_VERSION,
      encrypted: true,
      provider: normalized.payload.provider,
      label,
      exportedAt,
      envelope,
    };
    return JSON.stringify(fileEnvelope, null, 2);
  }

  const fileEnvelope: SyncProfileFileEnvelope = {
    format: SYNC_PROFILE_FILE_FORMAT,
    version: SYNC_PROFILE_FILE_VERSION,
    encrypted: false,
    provider: normalized.payload.provider,
    label,
    exportedAt,
    config: normalized.payload,
  };
  return JSON.stringify(fileEnvelope, null, 2);
}

export function inspectSyncProfileInput(
  rawText: string,
  preferredProvider?: RemoteProviderKind,
): SyncProfileInspectResult {
  if (typeof rawText !== 'string' || !rawText.trim()) {
    return { ok: false, error: 'EMPTY_INPUT' };
  }

  const trimmed = rawText.trim();
  if (trimmed.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      const obj = asRecord(parsed);
      if (obj && obj.format === SYNC_PROFILE_FILE_FORMAT) {
        if (obj.version !== SYNC_PROFILE_FILE_VERSION) {
          return { ok: false, error: 'UNSUPPORTED_VERSION' };
        }
        const exportedAt = typeof obj.exportedAt === 'number' && Number.isFinite(obj.exportedAt)
          ? obj.exportedAt
          : undefined;

        if (obj.encrypted === true) {
          if (!isRemoteProviderKind(obj.provider) || !hasEncryptedEnvelopeShape(obj.envelope)) {
            return { ok: false, error: 'INVALID_FORMAT' };
          }
          const label = typeof obj.label === 'string' && obj.label.trim()
            ? obj.label.trim()
            : obj.provider === 'git'
              ? 'Git'
              : 'WebDAV';
          return {
            ok: true,
            kind: 'encrypted',
            provider: obj.provider,
            label,
            ...(exportedAt !== undefined ? { exportedAt } : {}),
          };
        }

        if (obj.encrypted === false) {
          const normalized = normalizeSyncProfilePayload(obj.config);
          if (!normalized.ok) {
            return {
              ok: false,
              error: normalized.error === 'INCOMPLETE_CONFIG' ? 'INCOMPLETE_CONFIG' : 'INVALID_FORMAT',
            };
          }
          const label = typeof obj.label === 'string' && obj.label.trim()
            ? obj.label.trim()
            : buildSyncProfileLabel(normalized.payload);
          return {
            ok: true,
            kind: 'plain',
            payload: normalized.payload,
            label,
            ...(exportedAt !== undefined ? { exportedAt } : {}),
          };
        }

        return { ok: false, error: 'INVALID_FORMAT' };
      }
    } catch {
      // Not a standalone JSON object; fall through to legacy text parser.
    }
  }

  const firstProvider: RemoteProviderKind = preferredProvider ?? 'git';
  const firstParsed = parseAiRemoteSyncConfig(rawText, firstProvider);
  if (firstParsed.ok) {
    return {
      ok: true,
      kind: 'legacy-text',
      provider: firstParsed.provider,
      parsed: firstParsed,
    };
  }

  const secondProvider: RemoteProviderKind = firstProvider === 'webdav' ? 'git' : 'webdav';
  const secondParsed = parseAiRemoteSyncConfig(rawText, secondProvider);
  if (secondParsed.ok) {
    return {
      ok: true,
      kind: 'legacy-text',
      provider: secondParsed.provider,
      parsed: secondParsed,
    };
  }

  return { ok: false, error: 'INVALID_FORMAT' };
}

export async function decryptSyncProfileFile(
  rawText: string,
  passphrase: string,
): Promise<SyncProfileDecryptResult> {
  if (typeof passphrase !== 'string' || !passphrase.trim()) {
    return { ok: false, error: 'PASSPHRASE_REQUIRED' };
  }

  if (typeof rawText !== 'string' || !rawText.trim()) {
    return { ok: false, error: 'INVALID_FORMAT' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText.trim());
  } catch {
    return { ok: false, error: 'INVALID_FORMAT' };
  }

  const obj = asRecord(parsed);
  if (
    !obj
    || obj.format !== SYNC_PROFILE_FILE_FORMAT
    || obj.version !== SYNC_PROFILE_FILE_VERSION
    || obj.encrypted !== true
    || !isRemoteProviderKind(obj.provider)
    || !hasEncryptedEnvelopeShape(obj.envelope)
  ) {
    return { ok: false, error: 'INVALID_FORMAT' };
  }

  let plaintext: string;
  try {
    plaintext = await decryptRemoteEnvelopeObject(obj.envelope, passphrase);
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    if (message === 'E2EE_INVALID_ENVELOPE') {
      return { ok: false, error: 'INVALID_FORMAT' };
    }
    return { ok: false, error: 'DECRYPT_FAILED' };
  }

  let inner: unknown;
  try {
    inner = JSON.parse(plaintext);
  } catch {
    return { ok: false, error: 'INVALID_FORMAT' };
  }

  const normalized = normalizeSyncProfilePayload(inner);
  if (!normalized.ok) {
    return {
      ok: false,
      error: normalized.error === 'INCOMPLETE_CONFIG' ? 'INCOMPLETE_CONFIG' : 'INVALID_FORMAT',
    };
  }

  return { ok: true, payload: normalized.payload };
}
