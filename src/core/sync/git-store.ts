import type {
  GitProviderKind,
  RemoteBlobStore,
  RemoteRevision,
  RemoteTestResult,
  RemoteWriteResult,
} from './remote-types';

const DEFAULT_TIMEOUT_MS = 20_000;
const BASE64_CHUNK_SIZE = 0x8000;
const DEFAULT_COMMIT_MESSAGE = 'chore(dotmark): sync state';
const MAX_CACHE_ENTRIES = 16;
const MAX_BLOB_CACHE_ENTRIES = 4;
const MAX_BLOB_CACHE_BYTES = 32 * 1024 * 1024;
const MIN_RATE_LIMIT_BACKOFF_MS = 5_000;
const DEFAULT_RATE_LIMIT_BACKOFF_MS = 60_000;
const MAX_RATE_LIMIT_BACKOFF_MS = 15 * 60_000;

interface ByteBudgetBlobCache {
  readonly entries: Map<string, { content: string; bytes: number }>;
  totalBytes: number;
}

function createByteBudgetBlobCache(): ByteBudgetBlobCache {
  return { entries: new Map(), totalBytes: 0 };
}

function getBlobCache(cache: ByteBudgetBlobCache, key: string): string | undefined {
  const row = cache.entries.get(key);
  if (!row) return undefined;
  // Refresh LRU recency.
  cache.entries.delete(key);
  cache.entries.set(key, row);
  return row.content;
}

function setBlobCache(cache: ByteBudgetBlobCache, key: string, content: string): void {
  const existing = cache.entries.get(key);
  if (existing) {
    cache.totalBytes -= existing.bytes;
    cache.entries.delete(key);
  }
  const bytes = content.length * 2;
  if (bytes > MAX_BLOB_CACHE_BYTES) return;
  while (
    cache.entries.size >= MAX_BLOB_CACHE_ENTRIES
    || (cache.entries.size > 0 && cache.totalBytes + bytes > MAX_BLOB_CACHE_BYTES)
  ) {
    const oldestKey = cache.entries.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = cache.entries.get(oldestKey);
    if (oldest) cache.totalBytes -= oldest.bytes;
    cache.entries.delete(oldestKey);
  }
  cache.entries.set(key, { content, bytes });
  cache.totalBytes += bytes;
}

function clearBlobCache(cache: ByteBudgetBlobCache): void {
  cache.entries.clear();
  cache.totalBytes = 0;
}

const githubRefEtagCache = new Map<string, { etag: string; sha: string }>();
const githubCommitTreeCache = new Map<string, string>();
const githubTreeFilesCache = new Map<string, Map<string, string>>();
const githubBlobContentCache = createByteBudgetBlobCache();
const giteaFileEtagCache = new Map<string, { etag: string; sha: string }>();
const giteaBlobContentCache = createByteBudgetBlobCache();
const gitRateLimitUntilCache = new Map<string, number>();

export function resetGitStoreCaches(): void {
  githubRefEtagCache.clear();
  githubCommitTreeCache.clear();
  githubTreeFilesCache.clear();
  clearBlobCache(githubBlobContentCache);
  giteaFileEtagCache.clear();
  clearBlobCache(giteaBlobContentCache);
  gitRateLimitUntilCache.clear();
}

export function getGitBlobCacheStats(): { githubEntries: number; githubBytes: number; giteaEntries: number; giteaBytes: number } {
  return {
    githubEntries: githubBlobContentCache.entries.size,
    githubBytes: githubBlobContentCache.totalBytes,
    giteaEntries: giteaBlobContentCache.entries.size,
    giteaBytes: giteaBlobContentCache.totalBytes,
  };
}

export function getGitRateLimitUntil(provider: GitProviderKind, apiBaseUrl: string | undefined, owner: string, repo: string): number {
  try {
    const baseUrl = normalizeGitApiBaseUrl(provider, apiBaseUrl);
    const encOwner = encodeURIComponent(owner.trim());
    const encRepo = encodeURIComponent(repo.trim());
    const key = provider === 'gitlab'
      ? `${baseUrl}/projects/${encodeURIComponent(`${owner.trim()}/${repo.trim()}`)}`
      : `${baseUrl}/repos/${encOwner}/${encRepo}`;
    const until = gitRateLimitUntilCache.get(key) ?? 0;
    if (until <= Date.now()) {
      gitRateLimitUntilCache.delete(key);
      return 0;
    }
    return until;
  } catch {
    return 0;
  }
}

function setBoundedCache<V>(cache: Map<string, V>, key: string, value: V): void {
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

function parseRateLimitBackoffMs(res: Response): number | undefined {
  const retryAfterRaw = res.headers?.get?.('retry-after')?.trim();
  const remainingRaw = res.headers?.get?.('x-ratelimit-remaining')?.trim();
  const resetRaw = res.headers?.get?.('x-ratelimit-reset')?.trim();

  const isRateLimit = res.status === 429
    || (res.status === 403 && (Boolean(retryAfterRaw) || remainingRaw === '0'));
  if (!isRateLimit) return undefined;

  if (retryAfterRaw) {
    const seconds = Number(retryAfterRaw);
    if (Number.isFinite(seconds) && seconds > 0) {
      return Math.min(MAX_RATE_LIMIT_BACKOFF_MS, Math.max(MIN_RATE_LIMIT_BACKOFF_MS, Math.ceil(seconds * 1000)));
    }
    const parsedDate = Date.parse(retryAfterRaw);
    if (Number.isFinite(parsedDate)) {
      const delta = parsedDate - Date.now();
      return Math.min(MAX_RATE_LIMIT_BACKOFF_MS, Math.max(MIN_RATE_LIMIT_BACKOFF_MS, delta));
    }
  }
  if (resetRaw) {
    const epochSec = Number(resetRaw);
    if (Number.isFinite(epochSec) && epochSec > 0) {
      const delta = epochSec * 1000 - Date.now() + 1_000;
      return Math.min(MAX_RATE_LIMIT_BACKOFF_MS, Math.max(MIN_RATE_LIMIT_BACKOFF_MS, delta));
    }
  }
  return DEFAULT_RATE_LIMIT_BACKOFF_MS;
}

function recordRateLimitIfPresent(scopeKey: string, res: Response): boolean {
  const backoffMs = parseRateLimitBackoffMs(res);
  if (backoffMs === undefined) return false;
  setBoundedCache(gitRateLimitUntilCache, scopeKey, Date.now() + backoffMs);
  return true;
}

export interface GitStoreConfig {
  provider: GitProviderKind;
  apiBaseUrl?: string;
  owner: string;
  repo: string;
  branch?: string;
  pathPrefix?: string;
  token: string;
  timeoutMs?: number;
}

export const DEFAULT_GIT_API_BASE: Record<GitProviderKind, string> = {
  github: 'https://api.github.com',
  gitea: '',
  gitlab: 'https://gitlab.com/api/v4',
};

function utf8ToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let i = 0; i < bytes.length; i += BASE64_CHUNK_SIZE) {
    const slice = bytes.subarray(i, i + BASE64_CHUNK_SIZE);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

function base64ToUtf8(base64: string): string {
  const cleaned = base64.replace(/\s+/g, '');
  const binary = atob(cleaned);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder('utf-8').decode(bytes);
}

function normalizePath(path: string): string {
  return path
    .replace(/\\/g, '/')
    .split('/')
    .map(segment => segment.trim())
    .filter(segment => segment.length > 0 && segment !== '.' && segment !== '..')
    .join('/');
}

function encodePathSegments(path: string): string {
  return path.split('/').map(encodeURIComponent).join('/');
}

export function normalizeGitApiBaseUrl(provider: GitProviderKind, apiBaseUrl?: string): string {
  const candidate = (apiBaseUrl?.trim() || DEFAULT_GIT_API_BASE[provider] || '').trim();
  if (!candidate || /^https?:\/\/[^/]*@/i.test(candidate)) {
    throw new Error('INVALID_ENDPOINT');
  }
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    throw new Error('INVALID_ENDPOINT');
  }
  if (
    (url.protocol !== 'http:' && url.protocol !== 'https:')
    || !url.hostname
    || url.username
    || url.password
    || url.search
    || url.hash
  ) {
    throw new Error('INVALID_ENDPOINT');
  }
  const pathname = url.pathname.replace(/\/+$/, '');
  return `${url.origin}${pathname}`;
}

export function normalizeGitOriginPattern(provider: GitProviderKind, apiBaseUrl?: string): string {
  const normalized = normalizeGitApiBaseUrl(provider, apiBaseUrl);
  const url = new URL(normalized);
  return `${url.protocol}//${url.hostname}/*`;
}

async function safeJson(res: Response): Promise<Record<string, unknown> | undefined> {
  try {
    const parsed: unknown = await res.json();
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

async function safeErrorText(res: Response): Promise<string> {
  try {
    const text = await res.text();
    try {
      const parsed: unknown = JSON.parse(text);
      if (typeof parsed === 'object' && parsed !== null) {
        const msg = (parsed as { message?: unknown; error?: unknown }).message
          ?? (parsed as { message?: unknown; error?: unknown }).error;
        if (typeof msg === 'string') return msg;
      }
    } catch { /* Plain text response */ }
    return text;
  } catch {
    return '';
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

class StatusError extends Error {
  readonly status: number;
  constructor(code: string, status: number) {
    super(code);
    this.status = status;
  }
}

export function createGitBlobStore(config: GitStoreConfig): RemoteBlobStore {
  const baseUrl = normalizeGitApiBaseUrl(config.provider, config.apiBaseUrl);
  const owner = config.owner.trim();
  const repo = config.repo.trim();
  if (!owner || !repo) {
    throw new Error('INVALID_REPO');
  }
  const branch = (config.branch ?? '').trim() || 'main';
  const pathPrefix = normalizePath(config.pathPrefix ?? '');
  const token = (config.token ?? '').trim();
  const timeoutMs = config.timeoutMs && Number.isFinite(config.timeoutMs) && config.timeoutMs > 0
    ? config.timeoutMs
    : DEFAULT_TIMEOUT_MS;

  const encOwner = encodeURIComponent(owner);
  const encRepo = encodeURIComponent(repo);
  const encBranchPath = encodePathSegments(branch);
  const gitlabProjectId = encodeURIComponent(`${owner}/${repo}`);

  function resolveFilePath(filename: string): string {
    const cleanFile = normalizePath(filename);
    if (!cleanFile) throw new Error('INVALID_FILENAME');
    return pathPrefix ? `${pathPrefix}/${cleanFile}` : cleanFile;
  }

  async function gitFetch(
    url: string,
    init: RequestInit,
    defaultHeaders: Record<string, string>,
  ): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const headers = new Headers(defaultHeaders);
      if (init.headers) {
        new Headers(init.headers).forEach((value, key) => headers.set(key, value));
      }
      return await fetch(url, {
        ...init,
        headers,
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        cache: 'no-store',
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  if (config.provider === 'github') {
    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    };
    if (token) headers.Authorization = `Bearer ${token}`;

    const repoBase = `${baseUrl}/repos/${encOwner}/${encRepo}`;
    const refCacheKey = `${repoBase}#${branch}`;
    const commitKey = (sha: string) => `${repoBase}#commit#${sha}`;
    const treeKey = (sha: string) => `${repoBase}#tree#${sha}`;
    const blobKey = (sha: string) => `${repoBase}#blob#${sha}`;
    const ghFetch = (url: string, init: RequestInit = {}) => gitFetch(url, init, headers);

    async function testConnection(): Promise<RemoteTestResult> {
      try {
        const res = await ghFetch(repoBase, { method: 'GET' });
        if (recordRateLimitIfPresent(repoBase, res)) {
          return { ok: false, error: 'RATE_LIMITED', status: res.status };
        }
        if (res.status === 401 || res.status === 403) {
          return { ok: false, error: 'AUTH_FAILED', status: res.status };
        }
        if (res.status === 404) {
          return { ok: false, error: 'REPO_NOT_FOUND', status: 404 };
        }
        if (res.status === 200) {
          const data = await safeJson(res);
          const permissions = asRecord(data?.permissions);
          if (permissions && permissions.push === false) {
            return { ok: false, error: 'AUTH_FAILED', detail: 'NO_PUSH_PERMISSION', status: 200 };
          }
          return { ok: true, status: 200 };
        }
        return { ok: false, error: 'HTTP_ERROR', status: res.status };
      } catch (err) {
        return {
          ok: false,
          error: 'NETWORK_ERROR',
          detail: err instanceof Error ? err.message : 'Network error',
        };
      }
    }

    async function peekRevision(): Promise<string | null> {
      const cached = githubRefEtagCache.get(refCacheKey);
      const reqHeaders = cached ? { 'If-None-Match': cached.etag } : undefined;
      const res = await ghFetch(`${repoBase}/git/ref/heads/${encBranchPath}`, {
        method: 'GET',
        ...(reqHeaders ? { headers: reqHeaders } : {}),
      });
      if (res.status === 304 && cached) {
        return cached.sha;
      }
      if (res.status === 404 || res.status === 409) {
        githubRefEtagCache.delete(refCacheKey);
        return null;
      }
      if (recordRateLimitIfPresent(repoBase, res)) {
        throw new Error('RATE_LIMITED');
      }
      if (res.status === 401 || res.status === 403) {
        throw new Error('AUTH_FAILED');
      }
      if (!res.ok) {
        throw new StatusError('HTTP_ERROR', res.status);
      }
      const data = await safeJson(res);
      const sha = asString(asRecord(data?.object)?.sha);
      const etag = res.headers?.get?.('etag')?.trim();
      if (sha && etag) {
        setBoundedCache(githubRefEtagCache, refCacheKey, { etag, sha });
      } else {
        githubRefEtagCache.delete(refCacheKey);
      }
      return sha ?? null;
    }

    async function read(filename: string): Promise<RemoteRevision> {
      const filePath = resolveFilePath(filename);
      const commitSha = await peekRevision();
      if (!commitSha) return { rev: null, content: null };

      let treeSha = githubCommitTreeCache.get(commitKey(commitSha));
      if (!treeSha) {
        const commitRes = await ghFetch(
          `${repoBase}/git/commits/${encodeURIComponent(commitSha)}`,
          { method: 'GET' },
        );
        if (recordRateLimitIfPresent(repoBase, commitRes)) throw new Error('RATE_LIMITED');
        if (commitRes.status === 401 || commitRes.status === 403) throw new Error('AUTH_FAILED');
        if (!commitRes.ok) throw new StatusError('HTTP_ERROR', commitRes.status);
        const commitData = await safeJson(commitRes);
        treeSha = asString(asRecord(commitData?.tree)?.sha);
        if (!treeSha) return { rev: commitSha, content: null };
        setBoundedCache(githubCommitTreeCache, commitKey(commitSha), treeSha);
      }

      let treeFiles = githubTreeFilesCache.get(treeKey(treeSha));
      let treeTruncated = false;
      if (!treeFiles) {
        const treeRes = await ghFetch(
          `${repoBase}/git/trees/${encodeURIComponent(treeSha)}?recursive=1`,
          { method: 'GET' },
        );
        if (recordRateLimitIfPresent(repoBase, treeRes)) throw new Error('RATE_LIMITED');
        if (treeRes.status === 401 || treeRes.status === 403) throw new Error('AUTH_FAILED');
        if (!treeRes.ok) throw new StatusError('HTTP_ERROR', treeRes.status);
        const treeData = await safeJson(treeRes);
        treeTruncated = treeData?.truncated === true;
        const entries = Array.isArray(treeData?.tree) ? treeData.tree : [];
        treeFiles = new Map<string, string>();
        for (const entry of entries) {
          const row = asRecord(entry);
          const entryPath = asString(row?.path);
          const entrySha = asString(row?.sha);
          if (entryPath && entrySha && (row?.type === 'blob' || row?.type === undefined)) {
            treeFiles.set(entryPath, entrySha);
          }
        }
        if (!treeTruncated) {
          setBoundedCache(githubTreeFilesCache, treeKey(treeSha), treeFiles);
        }
      }

      let blobSha = treeFiles.get(filePath);
      if (!blobSha && treeTruncated) {
        // Large repos can truncate ?recursive=1 trees; fall back to /contents/{filePath}?ref={commitSha}
        // so we never misclassify an existing remote file as missing and overwrite it.
        const contentsRes = await ghFetch(
          `${repoBase}/contents/${encodePathSegments(filePath)}?ref=${encodeURIComponent(commitSha)}`,
          { method: 'GET' },
        );
        if (contentsRes.status === 404) {
          return { rev: commitSha, content: null };
        }
        if (recordRateLimitIfPresent(repoBase, contentsRes)) throw new Error('RATE_LIMITED');
        if (contentsRes.status === 401 || contentsRes.status === 403) throw new Error('AUTH_FAILED');
        if (!contentsRes.ok) throw new StatusError('HTTP_ERROR', contentsRes.status);
        const contentsData = await safeJson(contentsRes);
        const contentSha = asString(contentsData?.sha);
        const rawInline = asString(contentsData?.content);
        if (rawInline !== undefined) {
          const encoding = asString(contentsData?.encoding);
          const decoded = encoding === 'utf-8' ? rawInline : base64ToUtf8(rawInline);
          if (contentSha) setBlobCache(githubBlobContentCache, blobKey(contentSha), decoded);
          return { rev: commitSha, content: decoded };
        }
        blobSha = contentSha;
      }

      if (!blobSha) {
        return { rev: commitSha, content: null };
      }

      const cachedContent = getBlobCache(githubBlobContentCache, blobKey(blobSha));
      if (cachedContent !== undefined) {
        return { rev: commitSha, content: cachedContent };
      }

      const blobRes = await ghFetch(
        `${repoBase}/git/blobs/${encodeURIComponent(blobSha)}`,
        { method: 'GET' },
      );
      if (recordRateLimitIfPresent(repoBase, blobRes)) throw new Error('RATE_LIMITED');
      if (blobRes.status === 401 || blobRes.status === 403) throw new Error('AUTH_FAILED');
      if (!blobRes.ok) throw new StatusError('HTTP_ERROR', blobRes.status);
      const blobData = await safeJson(blobRes);
      const rawContent = asString(blobData?.content);
      if (rawContent === undefined) return { rev: commitSha, content: null };
      const encoding = asString(blobData?.encoding);
      const decoded = encoding === 'utf-8' ? rawContent : base64ToUtf8(rawContent);
      setBlobCache(githubBlobContentCache, blobKey(blobSha), decoded);
      return { rev: commitSha, content: decoded };
    }

    async function write(
      filename: string,
      content: string,
      expectedRev: string | null,
    ): Promise<RemoteWriteResult> {
      const filePath = resolveFilePath(filename);
      try {
        if (expectedRev === null) {
          const refRes = await ghFetch(`${repoBase}/git/ref/heads/${encBranchPath}`, { method: 'GET' });
          if (refRes.status === 200) {
            githubRefEtagCache.delete(refCacheKey);
            return { ok: false, conflict: true };
          }
          if (recordRateLimitIfPresent(repoBase, refRes)) {
            return { ok: false, conflict: false, error: 'RATE_LIMITED', status: refRes.status };
          }
          if (refRes.status === 401 || refRes.status === 403) {
            return { ok: false, conflict: false, error: 'AUTH_FAILED', status: refRes.status };
          }
          if (refRes.status !== 404 && refRes.status !== 409) {
            return { ok: false, conflict: false, error: 'HTTP_ERROR', status: refRes.status };
          }

          const putRes = await ghFetch(`${repoBase}/contents/${encodePathSegments(filePath)}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json; charset=utf-8' },
            body: JSON.stringify({
              message: DEFAULT_COMMIT_MESSAGE,
              content: utf8ToBase64(content),
              branch,
            }),
          });
          if (putRes.status === 409 || putRes.status === 422) {
            githubRefEtagCache.delete(refCacheKey);
            return { ok: false, conflict: true };
          }
          if (recordRateLimitIfPresent(repoBase, putRes)) {
            return { ok: false, conflict: false, error: 'RATE_LIMITED', status: putRes.status };
          }
          if (putRes.status === 401 || putRes.status === 403) {
            return { ok: false, conflict: false, error: 'AUTH_FAILED', status: putRes.status };
          }
          if (!putRes.ok) {
            return { ok: false, conflict: false, error: 'HTTP_ERROR', status: putRes.status };
          }
          const putData = await safeJson(putRes);
          githubRefEtagCache.delete(refCacheKey);
          const newRev = asString(asRecord(putData?.commit)?.sha) ?? (await peekRevision()) ?? '';
          return { ok: true, newRev };
        }

        // Atomic Git Data API write: commit (cached when known) -> blob -> tree -> commit -> non-force ref PATCH.
        let baseTreeSha = githubCommitTreeCache.get(commitKey(expectedRev));
        if (!baseTreeSha) {
          const baseCommitRes = await ghFetch(
            `${repoBase}/git/commits/${encodeURIComponent(expectedRev)}`,
            { method: 'GET' },
          );
          if (baseCommitRes.status === 404) {
            return { ok: false, conflict: true };
          }
          if (recordRateLimitIfPresent(repoBase, baseCommitRes)) {
            return { ok: false, conflict: false, error: 'RATE_LIMITED', status: baseCommitRes.status };
          }
          if (baseCommitRes.status === 401 || baseCommitRes.status === 403) {
            return { ok: false, conflict: false, error: 'AUTH_FAILED', status: baseCommitRes.status };
          }
          if (!baseCommitRes.ok) {
            return { ok: false, conflict: false, error: 'HTTP_ERROR', status: baseCommitRes.status };
          }
          const baseCommitData = await safeJson(baseCommitRes);
          baseTreeSha = asString(asRecord(baseCommitData?.tree)?.sha);
          if (!baseTreeSha) {
            return { ok: false, conflict: false, error: 'INVALID_RESPONSE' };
          }
          setBoundedCache(githubCommitTreeCache, commitKey(expectedRev), baseTreeSha);
        }

        const blobRes = await ghFetch(`${repoBase}/git/blobs`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json; charset=utf-8' },
          body: JSON.stringify({ content, encoding: 'utf-8' }),
        });
        if (recordRateLimitIfPresent(repoBase, blobRes)) {
          return { ok: false, conflict: false, error: 'RATE_LIMITED', status: blobRes.status };
        }
        if (blobRes.status === 401 || blobRes.status === 403) {
          return { ok: false, conflict: false, error: 'AUTH_FAILED', status: blobRes.status };
        }
        if (!blobRes.ok) {
          return { ok: false, conflict: false, error: 'HTTP_ERROR', status: blobRes.status };
        }
        const blobSha = asString((await safeJson(blobRes))?.sha);
        if (!blobSha) {
          return { ok: false, conflict: false, error: 'INVALID_RESPONSE' };
        }

        const treeRes = await ghFetch(`${repoBase}/git/trees`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json; charset=utf-8' },
          body: JSON.stringify({
            base_tree: baseTreeSha,
            tree: [{ path: filePath, mode: '100644', type: 'blob', sha: blobSha }],
          }),
        });
        if (recordRateLimitIfPresent(repoBase, treeRes)) {
          return { ok: false, conflict: false, error: 'RATE_LIMITED', status: treeRes.status };
        }
        if (treeRes.status === 401 || treeRes.status === 403) {
          return { ok: false, conflict: false, error: 'AUTH_FAILED', status: treeRes.status };
        }
        if (!treeRes.ok) {
          return { ok: false, conflict: false, error: 'HTTP_ERROR', status: treeRes.status };
        }
        const newTreeSha = asString((await safeJson(treeRes))?.sha);
        if (!newTreeSha) {
          return { ok: false, conflict: false, error: 'INVALID_RESPONSE' };
        }

        const commitRes = await ghFetch(`${repoBase}/git/commits`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json; charset=utf-8' },
          body: JSON.stringify({
            message: DEFAULT_COMMIT_MESSAGE,
            tree: newTreeSha,
            parents: [expectedRev],
          }),
        });
        if (recordRateLimitIfPresent(repoBase, commitRes)) {
          return { ok: false, conflict: false, error: 'RATE_LIMITED', status: commitRes.status };
        }
        if (commitRes.status === 401 || commitRes.status === 403) {
          return { ok: false, conflict: false, error: 'AUTH_FAILED', status: commitRes.status };
        }
        if (!commitRes.ok) {
          return { ok: false, conflict: false, error: 'HTTP_ERROR', status: commitRes.status };
        }
        const newCommitSha = asString((await safeJson(commitRes))?.sha);
        if (!newCommitSha) {
          return { ok: false, conflict: false, error: 'INVALID_RESPONSE' };
        }

        const patchRes = await ghFetch(`${repoBase}/git/refs/heads/${encBranchPath}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json; charset=utf-8' },
          body: JSON.stringify({ sha: newCommitSha, force: false }),
        });
        if (patchRes.status === 422 || patchRes.status === 409) {
          githubRefEtagCache.delete(refCacheKey);
          return { ok: false, conflict: true };
        }
        if (recordRateLimitIfPresent(repoBase, patchRes)) {
          return { ok: false, conflict: false, error: 'RATE_LIMITED', status: patchRes.status };
        }
        if (patchRes.status === 401 || patchRes.status === 403) {
          return { ok: false, conflict: false, error: 'AUTH_FAILED', status: patchRes.status };
        }
        if (!patchRes.ok) {
          return { ok: false, conflict: false, error: 'HTTP_ERROR', status: patchRes.status };
        }
        githubRefEtagCache.delete(refCacheKey);
        setBoundedCache(githubCommitTreeCache, commitKey(newCommitSha), newTreeSha);
        const prevTreeFiles = githubTreeFilesCache.get(treeKey(baseTreeSha));
        if (prevTreeFiles) {
          const nextTreeFiles = new Map(prevTreeFiles);
          nextTreeFiles.set(filePath, blobSha);
          setBoundedCache(githubTreeFilesCache, treeKey(newTreeSha), nextTreeFiles);
        }
        setBlobCache(githubBlobContentCache, blobKey(blobSha), content);
        return { ok: true, newRev: newCommitSha };
      } catch {
        return { ok: false, conflict: false, error: 'NETWORK_ERROR' };
      }
    }

    return {
      kind: 'git',
      testConnection,
      peekRevision,
      read,
      write,
    };
  }

  if (config.provider === 'gitea') {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (token) headers.Authorization = `token ${token}`;

    const repoBase = `${baseUrl}/repos/${encOwner}/${encRepo}`;
    const giteaBlobKey = (sha: string) => `${repoBase}#blob#${sha}`;
    const giteaFetch = (url: string, init: RequestInit = {}) => gitFetch(url, init, headers);

    async function testConnection(): Promise<RemoteTestResult> {
      try {
        const res = await giteaFetch(repoBase, { method: 'GET' });
        if (recordRateLimitIfPresent(repoBase, res)) {
          return { ok: false, error: 'RATE_LIMITED', status: res.status };
        }
        if (res.status === 401 || res.status === 403) {
          return { ok: false, error: 'AUTH_FAILED', status: res.status };
        }
        if (res.status === 404) {
          return { ok: false, error: 'REPO_NOT_FOUND', status: 404 };
        }
        if (res.status === 200) {
          const data = await safeJson(res);
          const permissions = asRecord(data?.permissions);
          if (permissions && permissions.push === false) {
            return { ok: false, error: 'AUTH_FAILED', detail: 'NO_PUSH_PERMISSION', status: 200 };
          }
          return { ok: true, status: 200 };
        }
        return { ok: false, error: 'HTTP_ERROR', status: res.status };
      } catch (err) {
        return {
          ok: false,
          error: 'NETWORK_ERROR',
          detail: err instanceof Error ? err.message : 'Network error',
        };
      }
    }

    async function peekRevision(filename: string): Promise<string | null> {
      const filePath = resolveFilePath(filename);
      const cacheKey = `${repoBase}#${branch}#${filePath}`;
      const cached = giteaFileEtagCache.get(cacheKey);
      const reqHeaders = cached ? { 'If-None-Match': cached.etag } : undefined;
      const url = `${repoBase}/contents/${encodePathSegments(filePath)}?ref=${encodeURIComponent(branch)}`;
      const res = await giteaFetch(url, {
        method: 'GET',
        ...(reqHeaders ? { headers: reqHeaders } : {}),
      });
      if (res.status === 304 && cached) return cached.sha;
      if (res.status === 404) {
        giteaFileEtagCache.delete(cacheKey);
        return null;
      }
      if (recordRateLimitIfPresent(repoBase, res)) throw new Error('RATE_LIMITED');
      if (res.status === 401 || res.status === 403) throw new Error('AUTH_FAILED');
      if (!res.ok) throw new StatusError('HTTP_ERROR', res.status);
      const data = await safeJson(res);
      const sha = asString(data?.sha) ?? null;
      const etag = res.headers?.get?.('etag')?.trim();
      if (sha && etag) {
        setBoundedCache(giteaFileEtagCache, cacheKey, { etag, sha });
      } else {
        giteaFileEtagCache.delete(cacheKey);
      }
      const rawContent = asString(data?.content);
      if (sha && rawContent !== undefined) {
        setBlobCache(giteaBlobContentCache, giteaBlobKey(sha), base64ToUtf8(rawContent));
      }
      return sha;
    }

    async function read(filename: string): Promise<RemoteRevision> {
      const filePath = resolveFilePath(filename);
      const cacheKey = `${repoBase}#${branch}#${filePath}`;
      const cached = giteaFileEtagCache.get(cacheKey);
      const cachedContent = cached ? getBlobCache(giteaBlobContentCache, giteaBlobKey(cached.sha)) : undefined;
      const reqHeaders = cached && cachedContent !== undefined ? { 'If-None-Match': cached.etag } : undefined;
      const url = `${repoBase}/contents/${encodePathSegments(filePath)}?ref=${encodeURIComponent(branch)}`;
      const res = await giteaFetch(url, {
        method: 'GET',
        ...(reqHeaders ? { headers: reqHeaders } : {}),
      });
      if (res.status === 304 && cached && cachedContent !== undefined) {
        return { rev: cached.sha, content: cachedContent };
      }
      if (res.status === 404) {
        giteaFileEtagCache.delete(cacheKey);
        return { rev: null, content: null };
      }
      if (recordRateLimitIfPresent(repoBase, res)) throw new Error('RATE_LIMITED');
      if (res.status === 401 || res.status === 403) throw new Error('AUTH_FAILED');
      if (!res.ok) throw new StatusError('HTTP_ERROR', res.status);
      const data = await safeJson(res);
      const rev = asString(data?.sha) ?? null;
      const etag = res.headers?.get?.('etag')?.trim();
      if (rev && etag) {
        setBoundedCache(giteaFileEtagCache, cacheKey, { etag, sha: rev });
      } else {
        giteaFileEtagCache.delete(cacheKey);
      }
      const rawContent = asString(data?.content);
      const decoded = rawContent !== undefined ? base64ToUtf8(rawContent) : null;
      if (rev && decoded !== null) {
        setBlobCache(giteaBlobContentCache, giteaBlobKey(rev), decoded);
      }
      return {
        rev,
        content: decoded,
      };
    }

    async function write(
      filename: string,
      content: string,
      expectedRev: string | null,
    ): Promise<RemoteWriteResult> {
      const filePath = resolveFilePath(filename);
      const cacheKey = `${repoBase}#${branch}#${filePath}`;
      const url = `${repoBase}/contents/${encodePathSegments(filePath)}`;
      try {
        const body: Record<string, string> = {
          content: utf8ToBase64(content),
          message: DEFAULT_COMMIT_MESSAGE,
          branch,
        };
        if (expectedRev !== null) {
          body.sha = expectedRev;
        }
        const res = await giteaFetch(url, {
          method: expectedRev !== null ? 'PUT' : 'POST',
          headers: { 'Content-Type': 'application/json; charset=utf-8' },
          body: JSON.stringify(body),
        });
        if (res.status === 409 || res.status === 422) {
          giteaFileEtagCache.delete(cacheKey);
          return { ok: false, conflict: true };
        }
        if (recordRateLimitIfPresent(repoBase, res)) {
          return { ok: false, conflict: false, error: 'RATE_LIMITED', status: res.status };
        }
        if (res.status === 401 || res.status === 403) {
          return { ok: false, conflict: false, error: 'AUTH_FAILED', status: res.status };
        }
        if (!res.ok) {
          return { ok: false, conflict: false, error: 'HTTP_ERROR', status: res.status };
        }
        const data = await safeJson(res);
        giteaFileEtagCache.delete(cacheKey);
        const newRev = asString(asRecord(data?.content)?.sha)
          ?? asString(data?.sha)
          ?? (await peekRevision(filename).catch(() => null))
          ?? '';
        if (newRev) {
          setBlobCache(giteaBlobContentCache, giteaBlobKey(newRev), content);
        }
        return { ok: true, newRev };
      } catch {
        return { ok: false, conflict: false, error: 'NETWORK_ERROR' };
      }
    }

    return {
      kind: 'git',
      testConnection,
      peekRevision,
      read,
      write,
    };
  }

  // GitLab adapter
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (token) headers['PRIVATE-TOKEN'] = token;

  const projectBase = `${baseUrl}/projects/${gitlabProjectId}`;
  const glFetch = (url: string, init: RequestInit = {}) => gitFetch(url, init, headers);

  async function testConnection(): Promise<RemoteTestResult> {
    try {
      const res = await glFetch(projectBase, { method: 'GET' });
      if (recordRateLimitIfPresent(projectBase, res)) {
        return { ok: false, error: 'RATE_LIMITED', status: res.status };
      }
      if (res.status === 401 || res.status === 403) {
        return { ok: false, error: 'AUTH_FAILED', status: res.status };
      }
      if (res.status === 404) {
        return { ok: false, error: 'REPO_NOT_FOUND', status: 404 };
      }
      if (res.status === 200) {
        return { ok: true, status: 200 };
      }
      return { ok: false, error: 'HTTP_ERROR', status: res.status };
    } catch (err) {
      return {
        ok: false,
        error: 'NETWORK_ERROR',
        detail: err instanceof Error ? err.message : 'Network error',
      };
    }
  }

  async function peekRevision(filename: string): Promise<string | null> {
    const filePath = resolveFilePath(filename);
    const url = `${projectBase}/repository/files/${encodeURIComponent(filePath)}?ref=${encodeURIComponent(branch)}`;
    const headRes = await glFetch(url, { method: 'HEAD' });
    if (headRes.status === 404) return null;
    if (recordRateLimitIfPresent(projectBase, headRes)) throw new Error('RATE_LIMITED');
    if (headRes.status === 401 || headRes.status === 403) throw new Error('AUTH_FAILED');
    if (headRes.ok) {
      const headerRev = headRes.headers?.get?.('x-gitlab-last-commit-id')?.trim()
        || headRes.headers?.get?.('x-gitlab-blob-id')?.trim();
      if (headerRev) return headerRev;
      const headBody = await safeJson(headRes);
      const bodyRev = asString(headBody?.last_commit_id) || asString(headBody?.blob_id);
      if (bodyRev) return bodyRev;
    } else if (headRes.status !== 405) {
      throw new StatusError('HTTP_ERROR', headRes.status);
    }

    const res = await glFetch(url, { method: 'GET' });
    if (res.status === 404) return null;
    if (recordRateLimitIfPresent(projectBase, res)) throw new Error('RATE_LIMITED');
    if (res.status === 401 || res.status === 403) throw new Error('AUTH_FAILED');
    if (!res.ok) throw new StatusError('HTTP_ERROR', res.status);
    const data = await safeJson(res);
    return asString(data?.last_commit_id) || asString(data?.blob_id) || null;
  }

  async function read(filename: string): Promise<RemoteRevision> {
    const filePath = resolveFilePath(filename);
    const url = `${projectBase}/repository/files/${encodeURIComponent(filePath)}?ref=${encodeURIComponent(branch)}`;
    const res = await glFetch(url, { method: 'GET' });
    if (res.status === 404) return { rev: null, content: null };
    if (recordRateLimitIfPresent(projectBase, res)) throw new Error('RATE_LIMITED');
    if (res.status === 401 || res.status === 403) throw new Error('AUTH_FAILED');
    if (!res.ok) throw new StatusError('HTTP_ERROR', res.status);
    const data = await safeJson(res);
    const rev = asString(data?.last_commit_id) || asString(data?.blob_id) || null;
    const rawContent = asString(data?.content);
    if (rawContent === undefined) return { rev, content: null };
    const encoding = asString(data?.encoding);
    const content = encoding === 'text' ? rawContent : base64ToUtf8(rawContent);
    return { rev, content };
  }

  async function write(
    filename: string,
    content: string,
    expectedRev: string | null,
  ): Promise<RemoteWriteResult> {
    const filePath = resolveFilePath(filename);
    const url = `${projectBase}/repository/files/${encodeURIComponent(filePath)}`;
    try {
      const body: Record<string, string> = {
        branch,
        content,
        commit_message: DEFAULT_COMMIT_MESSAGE,
      };
      if (expectedRev !== null) {
        body.last_commit_id = expectedRev;
      }
      const res = await glFetch(url, {
        method: expectedRev !== null ? 'PUT' : 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify(body),
      });
      if (res.status === 409) {
        return { ok: false, conflict: true };
      }
      if (recordRateLimitIfPresent(projectBase, res)) {
        return { ok: false, conflict: false, error: 'RATE_LIMITED', status: res.status };
      }
      if (res.status === 400) {
        const message = await safeErrorText(res);
        if (/already exists|has changed|changed since|conflict|last_commit_id|exists/i.test(message)) {
          return { ok: false, conflict: true };
        }
        return { ok: false, conflict: false, error: 'HTTP_ERROR', status: 400 };
      }
      if (res.status === 401 || res.status === 403) {
        return { ok: false, conflict: false, error: 'AUTH_FAILED', status: res.status };
      }
      if (!res.ok) {
        return { ok: false, conflict: false, error: 'HTTP_ERROR', status: res.status };
      }
      const data = await safeJson(res);
      const newRev = asString(data?.last_commit_id)
        || asString(data?.blob_id)
        || (await peekRevision(filename).catch(() => null))
        || '';
      return { ok: true, newRev };
    } catch {
      return { ok: false, conflict: false, error: 'NETWORK_ERROR' };
    }
  }

  return {
    kind: 'git',
    testConnection,
    peekRevision,
    read,
    write,
  };
}
