import { deleteLocalHandle, getLocalHandle, setLocalHandle } from '../db/library';
import { createGitBlobStore, normalizeGitApiBaseUrl } from './git-store';
import {
  REMOTE_BOARD_STATE_FILENAME,
  REMOTE_BOOKMARKS_STATE_FILENAME,
  type GitProviderKind,
} from './remote-types';
import { asNumber, asRecord, asString } from './shared';
import { normalizeRemotePathSegment } from './webdav-store';

const DEFAULT_TIMEOUT_MS = 20_000;
const MAX_SMART_RECOVERY_CANDIDATES = 5;
const GITHUB_DEVICE_CODE_URL = 'https://github.com/login/device/code';
const GITHUB_ACCESS_TOKEN_URL = 'https://github.com/login/oauth/access_token';
const DEFAULT_REPO_DESCRIPTION = 'DotMark private sync repository';

export const DEFAULT_GITHUB_OAUTH_CLIENT_ID =
  typeof __DOTMARK_GITHUB_OAUTH_CLIENT_ID__ === 'string'
    ? __DOTMARK_GITHUB_OAUTH_CLIENT_ID__.trim()
    : '';
export const GITHUB_OAUTH_CLIENT_ID_HANDLE_ID = 'github-oauth-client-id';
export const DEFAULT_SYNC_REPO_NAME = 'dotmark-sync';
export const DEFAULT_SYNC_PATH_PREFIX = 'dotmark';

export interface GitHubDeviceFlowStart {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  expiresIn: number;
  interval: number;
}

export type GitHubDeviceFlowPollResult =
  | { status: 'pending'; interval?: number }
  | { status: 'slow_down'; interval: number }
  | {
    status: 'authorized';
    accessToken: string;
    tokenType: string;
    scope: string;
    refreshToken?: string;
    expiresIn?: number;
  }
  | { status: 'expired' }
  | { status: 'denied' }
  | { status: 'error'; error: string; detail?: string };

export interface GitBootstrapInput {
  provider: GitProviderKind;
  apiBaseUrl?: string;
  token: string;
  preferredRepo?: string;
  pathPrefix?: string;
  timeoutMs?: number;
}

export type GitBootstrapResult =
  | {
    ok: true;
    mode: 'recovered' | 'created';
    provider: GitProviderKind;
    apiBaseUrl: string;
    owner: string;
    repo: string;
    branch: string;
    pathPrefix: string;
    hasExistingData: boolean;
  }
  | {
    ok: false;
    error: string;
    detail?: string;
    status?: number;
    owner?: string;
  };

export async function getGitHubOAuthClientId(): Promise<string> {
  const stored = await getLocalHandle<string>(GITHUB_OAUTH_CLIENT_ID_HANDLE_ID);
  const trimmed = typeof stored === 'string' ? stored.trim() : '';
  return trimmed || DEFAULT_GITHUB_OAUTH_CLIENT_ID;
}

export async function saveGitHubOAuthClientId(clientId: string): Promise<string> {
  const trimmed = clientId.trim();
  if (!trimmed) {
    await deleteLocalHandle(GITHUB_OAUTH_CLIENT_ID_HANDLE_ID);
    return DEFAULT_GITHUB_OAUTH_CLIENT_ID;
  }
  await setLocalHandle(GITHUB_OAUTH_CLIENT_ID_HANDLE_ID, trimmed);
  return trimmed;
}

export function getGitHubDeviceFlowOriginPatterns(): string[] {
  return ['https://github.com/*', 'https://api.github.com/*'];
}

function resolveTimeoutMs(timeoutMs?: number): number {
  return timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0
    ? timeoutMs
    : DEFAULT_TIMEOUT_MS;
}

async function privacyFetch(
  url: string,
  init: RequestInit,
  timeoutMs?: number,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), resolveTimeoutMs(timeoutMs));
  try {
    return await fetch(url, {
      ...init,
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      cache: 'no-store',
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

async function safeJsonRecord(res: Response): Promise<Record<string, unknown> | undefined> {
  try {
    const parsed: unknown = await res.json();
    return asRecord(parsed);
  } catch {
    return undefined;
  }
}

async function safeJsonArray(res: Response): Promise<unknown[] | undefined> {
  try {
    const parsed: unknown = await res.json();
    return Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function redactSecret(text: string, secret?: string): string {
  const trimmed = text.replace(/\s+/g, ' ').trim();
  if (!trimmed) return '';
  const redacted = secret ? trimmed.split(secret).join('[REDACTED]') : trimmed;
  return redacted.slice(0, 200).trim();
}

async function safeErrorDetail(res: Response, secret?: string): Promise<string | undefined> {
  try {
    const text = await res.text();
    let candidate = text;
    try {
      const parsed: unknown = JSON.parse(text);
      const rec = asRecord(parsed);
      const msg = asString(rec?.message) ?? asString(rec?.error_description) ?? asString(rec?.error);
      if (msg) candidate = msg;
    } catch {
      // Plain text error body
    }
    const cleaned = redactSecret(candidate, secret);
    return cleaned || undefined;
  } catch {
    return undefined;
  }
}

function isValidVerificationUri(uri: string): boolean {
  try {
    const parsed = new URL(uri);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return host === 'github.com' || host.endsWith('.github.com');
  } catch {
    return false;
  }
}

function isRateLimitResponse(res: Response): boolean {
  if (res.status === 429) return true;
  if (res.status !== 403) return false;
  const retryAfter = res.headers?.get?.('retry-after')?.trim();
  const remaining = res.headers?.get?.('x-ratelimit-remaining')?.trim();
  return Boolean(retryAfter) || remaining === '0';
}

export async function startGitHubDeviceFlow(
  clientId: string,
  options?: { timeoutMs?: number },
): Promise<GitHubDeviceFlowStart> {
  const cleanClientId = (clientId ?? '').trim();
  if (!cleanClientId) {
    throw new Error('MISSING_CLIENT_ID');
  }

  let res: Response;
  try {
    res = await privacyFetch(
      GITHUB_DEVICE_CODE_URL,
      {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          client_id: cleanClientId,
          scope: 'repo',
        }).toString(),
      },
      options?.timeoutMs,
    );
  } catch {
    throw new Error('NETWORK_ERROR');
  }

  const data = await safeJsonRecord(res);
  const errorCode = asString(data?.error)?.trim().toLowerCase() ?? '';
  const errorDescription = asString(data?.error_description)?.trim() ?? '';

  if (
    errorCode === 'unauthorized_client'
    || errorCode === 'device_flow_disabled'
    || /device.?flow/i.test(errorDescription)
  ) {
    throw new Error('DEVICE_FLOW_DISABLED');
  }
  if (
    errorCode === 'incorrect_client_credentials'
    || errorCode === 'invalid_client'
    || res.status === 404
  ) {
    throw new Error('INVALID_CLIENT_ID');
  }
  if (!res.ok || errorCode) {
    throw new Error('HTTP_ERROR');
  }

  const deviceCode = asString(data?.device_code)?.trim();
  const userCode = asString(data?.user_code)?.trim();
  const verificationUri = asString(data?.verification_uri)?.trim();
  if (!deviceCode || !userCode || !verificationUri || !isValidVerificationUri(verificationUri)) {
    throw new Error('HTTP_ERROR');
  }

  const rawExpiresIn = asNumber(data?.expires_in);
  const rawInterval = asNumber(data?.interval);
  const expiresIn = rawExpiresIn !== undefined && rawExpiresIn > 0 ? Math.floor(rawExpiresIn) : 900;
  const interval = rawInterval !== undefined && rawInterval > 0 ? Math.ceil(rawInterval) : 5;

  return {
    deviceCode,
    userCode,
    verificationUri,
    expiresIn,
    interval,
  };
}

export async function pollGitHubDeviceFlowOnce(
  clientId: string,
  deviceCode: string,
  currentInterval = 5,
  options?: { timeoutMs?: number },
): Promise<GitHubDeviceFlowPollResult> {
  const cleanClientId = (clientId ?? '').trim();
  if (!cleanClientId) {
    return { status: 'error', error: 'MISSING_CLIENT_ID' };
  }
  const cleanDeviceCode = (deviceCode ?? '').trim();
  if (!cleanDeviceCode) {
    return { status: 'error', error: 'MISSING_DEVICE_CODE' };
  }

  const safeInterval = Number.isFinite(currentInterval) && currentInterval > 0
    ? Math.ceil(currentInterval)
    : 5;

  let res: Response;
  try {
    res = await privacyFetch(
      GITHUB_ACCESS_TOKEN_URL,
      {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          client_id: cleanClientId,
          device_code: cleanDeviceCode,
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        }).toString(),
      },
      options?.timeoutMs,
    );
  } catch (err) {
    const detail = err instanceof Error && err.message
      ? redactSecret(err.message, cleanDeviceCode) || undefined
      : undefined;
    return {
      status: 'error',
      error: 'NETWORK_ERROR',
      ...(detail ? { detail } : {}),
    };
  }

  const data = await safeJsonRecord(res);
  const accessToken = asString(data?.access_token)?.trim();
  if (accessToken) {
    const tokenType = asString(data?.token_type)?.trim() || 'bearer';
    const scope = asString(data?.scope) ?? '';
    const refreshToken = asString(data?.refresh_token)?.trim() || undefined;
    const rawExpiresIn = asNumber(data?.expires_in);
    const expiresIn = rawExpiresIn !== undefined && rawExpiresIn > 0 ? Math.floor(rawExpiresIn) : undefined;
    return {
      status: 'authorized',
      accessToken,
      tokenType,
      scope,
      ...(refreshToken ? { refreshToken } : {}),
      ...(expiresIn !== undefined ? { expiresIn } : {}),
    };
  }

  const errorCode = asString(data?.error)?.trim();
  const rawDetail = asString(data?.error_description)?.trim();
  const detail = rawDetail ? (redactSecret(rawDetail, cleanDeviceCode) || undefined) : undefined;
  const rawServerInterval = asNumber(data?.interval);
  const serverInterval = rawServerInterval !== undefined && rawServerInterval > 0
    ? Math.ceil(rawServerInterval)
    : undefined;

  if (errorCode === 'authorization_pending') {
    return {
      status: 'pending',
      ...(serverInterval !== undefined ? { interval: serverInterval } : {}),
    };
  }
  if (errorCode === 'slow_down') {
    const nextInterval = serverInterval !== undefined && serverInterval > safeInterval
      ? serverInterval
      : safeInterval + 5;
    return { status: 'slow_down', interval: nextInterval };
  }
  if (errorCode === 'expired_token') {
    return { status: 'expired' };
  }
  if (errorCode === 'access_denied') {
    return { status: 'denied' };
  }
  if (errorCode === 'incorrect_client_credentials' || errorCode === 'invalid_client') {
    return { status: 'error', error: 'INVALID_CLIENT_ID', ...(detail ? { detail } : {}) };
  }
  if (errorCode === 'unauthorized_client' || errorCode === 'device_flow_disabled') {
    return { status: 'error', error: 'DEVICE_FLOW_DISABLED', ...(detail ? { detail } : {}) };
  }
  if (errorCode) {
    return { status: 'error', error: errorCode, ...(detail ? { detail } : {}) };
  }
  if (!res.ok) {
    return { status: 'error', error: 'HTTP_ERROR', detail: `HTTP ${res.status}` };
  }
  return { status: 'error', error: 'INVALID_RESPONSE' };
}

function buildGitApiHeaders(provider: GitProviderKind, token: string): Record<string, string> {
  if (provider === 'github') {
    return {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      Authorization: `Bearer ${token}`,
    };
  }
  if (provider === 'gitea') {
    return {
      Accept: 'application/json',
      Authorization: `token ${token}`,
    };
  }
  return {
    Accept: 'application/json',
    Authorization: `Bearer ${token}`,
  };
}

async function probeRepoHasExistingData(params: {
  provider: GitProviderKind;
  apiBaseUrl: string;
  owner: string;
  repo: string;
  branch: string;
  pathPrefix: string;
  token: string;
  timeoutMs?: number;
}): Promise<boolean> {
  try {
    const store = createGitBlobStore({
      provider: params.provider,
      apiBaseUrl: params.apiBaseUrl,
      owner: params.owner,
      repo: params.repo,
      branch: params.branch,
      pathPrefix: params.pathPrefix,
      token: params.token,
      timeoutMs: params.timeoutMs,
    });
    const board = await store.read(REMOTE_BOARD_STATE_FILENAME);
    if (board.content !== null) return true;
    const bookmarks = await store.read(REMOTE_BOOKMARKS_STATE_FILENAME);
    return bookmarks.content !== null;
  } catch {
    return false;
  }
}

function extractRecoveryCandidates(
  provider: GitProviderKind,
  rawList: unknown[],
  owner: string,
  excludedRepo: string,
): Array<{ name: string; branch: string }> {
  const ownerLower = owner.toLowerCase();
  const excludedLower = excludedRepo.toLowerCase();
  const seen = new Set<string>();
  const candidates: Array<{ name: string; branch: string }> = [];

  for (const entry of rawList) {
    const rec = asRecord(entry);
    if (!rec || rec.archived === true) continue;

    if (provider === 'gitlab') {
      const repoSlug = asString(rec.path)?.trim() || asString(rec.name)?.trim();
      if (!repoSlug) continue;
      const slugLower = repoSlug.toLowerCase();
      if (!slugLower.includes('dotmark') || slugLower === excludedLower || seen.has(slugLower)) continue;

      const ns = asRecord(rec.namespace);
      const nsPath = asString(ns?.full_path)?.trim() || asString(ns?.path)?.trim();
      if (nsPath && nsPath.toLowerCase() !== ownerLower) continue;

      const permissions = asRecord(rec.permissions);
      if (permissions) {
        const projectLevel = asNumber(asRecord(permissions.project_access)?.access_level);
        const groupLevel = asNumber(asRecord(permissions.group_access)?.access_level);
        const maxLevel = Math.max(projectLevel ?? -1, groupLevel ?? -1);
        if (maxLevel >= 0 && maxLevel < 30) continue;
      }

      seen.add(slugLower);
      candidates.push({
        name: repoSlug,
        branch: asString(rec.default_branch)?.trim() || 'main',
      });
    } else {
      const repoName = asString(rec.name)?.trim();
      if (!repoName) continue;
      const nameLower = repoName.toLowerCase();
      if (!nameLower.includes('dotmark') || nameLower === excludedLower || seen.has(nameLower)) continue;

      const ownerObj = asRecord(rec.owner);
      const repoOwner = asString(ownerObj?.login)?.trim() || asString(ownerObj?.username)?.trim();
      if (repoOwner && repoOwner.toLowerCase() !== ownerLower) continue;

      const permissions = asRecord(rec.permissions);
      if (permissions && permissions.push === false) continue;

      seen.add(nameLower);
      candidates.push({
        name: repoName,
        branch: asString(rec.default_branch)?.trim() || 'main',
      });
    }

    if (candidates.length >= MAX_SMART_RECOVERY_CANDIDATES) break;
  }

  return candidates;
}

export async function bootstrapGitSyncRepo(input: GitBootstrapInput): Promise<GitBootstrapResult> {
  const provider = input.provider;
  const token = (input.token ?? '').trim();
  if (!token) {
    return { ok: false, error: 'AUTH_FAILED' };
  }

  let apiBaseUrl: string;
  try {
    apiBaseUrl = normalizeGitApiBaseUrl(provider, input.apiBaseUrl);
  } catch {
    return { ok: false, error: 'INVALID_ENDPOINT' };
  }

  const headers = buildGitApiHeaders(provider, token);
  const timeoutMs = input.timeoutMs;
  let owner: string | undefined;

  try {
    // 1. Fetch authenticated user
    const userRes = await privacyFetch(`${apiBaseUrl}/user`, { method: 'GET', headers }, timeoutMs);
    if (isRateLimitResponse(userRes)) {
      return { ok: false, error: 'RATE_LIMITED', status: userRes.status };
    }
    if (userRes.status === 401 || userRes.status === 403) {
      return { ok: false, error: 'AUTH_FAILED', status: userRes.status };
    }
    if (!userRes.ok) {
      const detail = await safeErrorDetail(userRes, token);
      return { ok: false, error: 'HTTP_ERROR', status: userRes.status, ...(detail ? { detail } : {}) };
    }

    const userData = await safeJsonRecord(userRes);
    const resolvedOwner = provider === 'gitlab'
      ? asString(userData?.username)?.trim()
      : asString(userData?.login)?.trim();
    if (!resolvedOwner) {
      return { ok: false, error: 'AUTH_FAILED', status: userRes.status, detail: 'MISSING_OWNER' };
    }
    owner = resolvedOwner;

    const explicitRepo = (input.preferredRepo ?? '').trim();
    const targetRepo = explicitRepo || DEFAULT_SYNC_REPO_NAME;
    const pathPrefix = normalizeRemotePathSegment(input.pathPrefix ?? DEFAULT_SYNC_PATH_PREFIX);

    // 2. Check if {owner}/{targetRepo} already exists
    const repoCheckUrl = provider === 'gitlab'
      ? `${apiBaseUrl}/projects/${encodeURIComponent(`${owner}/${targetRepo}`)}`
      : `${apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(targetRepo)}`;

    const repoRes = await privacyFetch(repoCheckUrl, { method: 'GET', headers }, timeoutMs);
    if (repoRes.status === 200) {
      const repoData = await safeJsonRecord(repoRes);
      if (provider !== 'gitlab') {
        const permissions = asRecord(repoData?.permissions);
        if (permissions && permissions.push === false) {
          return {
            ok: false,
            error: 'AUTH_FAILED',
            detail: 'NO_PUSH_PERMISSION',
            owner,
            status: 200,
          };
        }
      }
      const branch = asString(repoData?.default_branch)?.trim() || 'main';
      const hasExistingData = await probeRepoHasExistingData({
        provider,
        apiBaseUrl,
        owner,
        repo: targetRepo,
        branch,
        pathPrefix,
        token,
        timeoutMs,
      });
      return {
        ok: true,
        mode: 'recovered',
        provider,
        apiBaseUrl,
        owner,
        repo: targetRepo,
        branch,
        pathPrefix,
        hasExistingData,
      };
    }

    if (isRateLimitResponse(repoRes)) {
      return { ok: false, error: 'RATE_LIMITED', owner, status: repoRes.status };
    }
    if (repoRes.status === 401 || repoRes.status === 403) {
      return { ok: false, error: 'AUTH_FAILED', owner, status: repoRes.status };
    }
    if (repoRes.status !== 404) {
      const detail = await safeErrorDetail(repoRes, token);
      return { ok: false, error: 'HTTP_ERROR', owner, status: repoRes.status, ...(detail ? { detail } : {}) };
    }

    // 3. Smart recovery scan when default repo was 404 and user did not specify preferredRepo
    if (!explicitRepo) {
      try {
        const listUrl = provider === 'github'
          ? `${apiBaseUrl}/user/repos?affiliation=owner&sort=updated&per_page=30`
          : provider === 'gitea'
            ? `${apiBaseUrl}/user/repos?limit=30`
            : `${apiBaseUrl}/projects?owned=true&search=dotmark&per_page=20`;
        const listRes = await privacyFetch(listUrl, { method: 'GET', headers }, timeoutMs);
        if (isRateLimitResponse(listRes)) {
          return { ok: false, error: 'RATE_LIMITED', owner, status: listRes.status };
        }
        if (listRes.status === 200) {
          const listData = await safeJsonArray(listRes);
          if (listData && listData.length > 0) {
            const candidates = extractRecoveryCandidates(provider, listData, owner, targetRepo);
            for (const candidate of candidates) {
              const hasData = await probeRepoHasExistingData({
                provider,
                apiBaseUrl,
                owner,
                repo: candidate.name,
                branch: candidate.branch,
                pathPrefix,
                token,
                timeoutMs,
              });
              if (hasData) {
                return {
                  ok: true,
                  mode: 'recovered',
                  provider,
                  apiBaseUrl,
                  owner,
                  repo: candidate.name,
                  branch: candidate.branch,
                  pathPrefix,
                  hasExistingData: true,
                };
              }
            }
          }
        }
      } catch {
        // Fall through to auto-create if smart recovery scan encounters a transient issue.
      }
    }

    // 4. Auto-create private repo
    const createUrl = provider === 'gitlab' ? `${apiBaseUrl}/projects` : `${apiBaseUrl}/user/repos`;
    const createBody = provider === 'github'
      ? {
        name: targetRepo,
        private: true,
        auto_init: true,
        description: DEFAULT_REPO_DESCRIPTION,
      }
      : provider === 'gitea'
        ? {
          name: targetRepo,
          private: true,
          auto_init: true,
          default_branch: 'main',
          description: DEFAULT_REPO_DESCRIPTION,
        }
        : {
          name: targetRepo,
          path: targetRepo,
          visibility: 'private',
          initialize_with_readme: true,
          description: DEFAULT_REPO_DESCRIPTION,
        };

    const createRes = await privacyFetch(
      createUrl,
      {
        method: 'POST',
        headers: {
          ...headers,
          'Content-Type': 'application/json; charset=utf-8',
        },
        body: JSON.stringify(createBody),
      },
      timeoutMs,
    );

    if (createRes.status === 200 || createRes.status === 201) {
      const createdData = await safeJsonRecord(createRes);
      const branch = asString(createdData?.default_branch)?.trim() || 'main';
      return {
        ok: true,
        mode: 'created',
        provider,
        apiBaseUrl,
        owner,
        repo: targetRepo,
        branch,
        pathPrefix,
        hasExistingData: false,
      };
    }

    if (isRateLimitResponse(createRes)) {
      return { ok: false, error: 'RATE_LIMITED', owner, status: createRes.status };
    }
    const detail = await safeErrorDetail(createRes, token);
    if (createRes.status === 401 || createRes.status === 403 || createRes.status === 422) {
      return {
        ok: false,
        error: 'REPO_CREATE_PERMISSION_DENIED',
        owner,
        status: createRes.status,
        ...(detail ? { detail } : {}),
      };
    }
    return {
      ok: false,
      error: 'HTTP_ERROR',
      owner,
      status: createRes.status,
      ...(detail ? { detail } : {}),
    };
  } catch (err) {
    return {
      ok: false,
      error: 'NETWORK_ERROR',
      ...(owner ? { owner } : {}),
      detail: err instanceof Error ? redactSecret(err.message, token) || 'Network error' : 'Network error',
    };
  }
}
