import type {
  RemoteBlobStore,
  RemoteRevision,
  RemoteTestResult,
  RemoteWriteResult,
} from './remote-types';

const DEFAULT_TIMEOUT_MS = 20_000;
const BASE64_CHUNK_SIZE = 0x8000;

export interface WebDavStoreConfig {
  endpoint: string;
  username: string;
  password: string;
  remoteDir?: string;
  timeoutMs?: number;
}

function utf8ToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let i = 0; i < bytes.length; i += BASE64_CHUNK_SIZE) {
    const slice = bytes.subarray(i, i + BASE64_CHUNK_SIZE);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

export function normalizeWebDavEndpoint(endpoint: string): string {
  const trimmed = endpoint.trim();
  if (!trimmed || /^https?:\/\/[^/]*@/i.test(trimmed)) {
    throw new Error('INVALID_ENDPOINT');
  }
  let url: URL;
  try {
    url = new URL(trimmed);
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

export function normalizeWebDavOriginPattern(endpoint: string): string {
  const normalized = normalizeWebDavEndpoint(endpoint);
  const url = new URL(normalized);
  return `${url.protocol}//${url.hostname}/*`;
}

export function normalizeRemotePathSegment(dir: string): string {
  return dir
    .replace(/\\/g, '/')
    .split('/')
    .map(segment => segment.trim())
    .filter(segment => segment.length > 0 && segment !== '.' && segment !== '..')
    .join('/');
}

function extractRevision(headers: Headers): string | null {
  const etag = headers.get('etag')?.trim();
  if (etag) return etag;
  const lastModified = headers.get('last-modified')?.trim();
  if (lastModified) return lastModified;
  return null;
}

function isHttpDateRevision(rev: string): boolean {
  const trimmed = rev.trim();
  if (/^(?:W\/)?"/.test(trimmed)) return false;
  return /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)[,\s]/i.test(trimmed)
    || (/\b(?:GMT|UTC)\b/i.test(trimmed) && !Number.isNaN(Date.parse(trimmed)));
}

function looksLikeEtag(rev: string): boolean {
  const trimmed = rev.trim();
  if (!trimmed || isHttpDateRevision(trimmed)) return false;
  if (/^(?:W\/)?"[^"]*"$/.test(trimmed)) return true;
  return !/\s/.test(trimmed) && !/^\d{13,}$/.test(trimmed);
}

function encodePathSegments(path: string): string {
  return path.split('/').map(encodeURIComponent).join('/');
}

class StatusError extends Error {
  readonly status: number;
  constructor(code: string, status: number) {
    super(code);
    this.status = status;
  }
}

export function createWebDavBlobStore(config: WebDavStoreConfig): RemoteBlobStore {
  const baseUrl = normalizeWebDavEndpoint(config.endpoint);
  const remoteDir = normalizeRemotePathSegment(config.remoteDir ?? '');
  const dirSegments = remoteDir ? remoteDir.split('/') : [];
  const timeoutMs = config.timeoutMs && Number.isFinite(config.timeoutMs) && config.timeoutMs > 0
    ? config.timeoutMs
    : DEFAULT_TIMEOUT_MS;

  const username = config.username ?? '';
  const password = config.password ?? '';
  const authHeader = username.length > 0 || password.length > 0
    ? `Basic ${utf8ToBase64(`${username}:${password}`)}`
    : undefined;

  let dirsEnsured = false;

  async function davFetch(url: string, init: RequestInit): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const headers = new Headers(init.headers);
      if (authHeader && !headers.has('Authorization')) {
        headers.set('Authorization', authHeader);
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

  function targetDirUrl(): string {
    if (dirSegments.length === 0) return `${baseUrl}/`;
    return `${baseUrl}/${dirSegments.map(encodeURIComponent).join('/')}/`;
  }

  function fileUrl(filename: string): string {
    const cleanFilename = normalizeRemotePathSegment(filename);
    if (!cleanFilename) throw new Error('INVALID_FILENAME');
    const encodedFile = encodePathSegments(cleanFilename);
    if (dirSegments.length === 0) return `${baseUrl}/${encodedFile}`;
    return `${baseUrl}/${dirSegments.map(encodeURIComponent).join('/')}/${encodedFile}`;
  }

  async function ensureDirectories(): Promise<void> {
    if (dirSegments.length === 0 || dirsEnsured) return;
    const prefix: string[] = [];
    for (const segment of dirSegments) {
      prefix.push(encodeURIComponent(segment));
      const url = `${baseUrl}/${prefix.join('/')}`;
      const res = await davFetch(url, { method: 'MKCOL' });
      if (res.status === 401 || res.status === 403) {
        throw new StatusError('AUTH_FAILED', res.status);
      }
      if (
        res.status === 200
        || res.status === 201
        || res.status === 204
        || res.status === 301
        || res.status === 405
      ) {
        continue;
      }
      throw new StatusError('MKCOL_FAILED', res.status);
    }
    dirsEnsured = true;
  }

  async function probeOptions(url: string): Promise<RemoteTestResult> {
    const res = await davFetch(url, { method: 'OPTIONS' });
    if (res.status === 200 || res.status === 204) {
      return { ok: true, status: res.status };
    }
    if (res.status === 401 || res.status === 403) {
      return { ok: false, error: 'AUTH_FAILED', status: res.status };
    }
    if (res.status === 404) {
      return { ok: false, error: 'NOT_FOUND', status: 404 };
    }
    return { ok: false, error: 'HTTP_ERROR', status: res.status };
  }

  async function testConnection(): Promise<RemoteTestResult> {
    const url = targetDirUrl();
    try {
      let res = await davFetch(url, {
        method: 'PROPFIND',
        headers: { Depth: '0' },
      });

      if (res.status === 404 && dirSegments.length > 0) {
        dirsEnsured = false;
        await ensureDirectories();
        res = await davFetch(url, {
          method: 'PROPFIND',
          headers: { Depth: '0' },
        });
      }

      if (res.status === 405) {
        return await probeOptions(url);
      }
      if (res.status === 200 || res.status === 204 || res.status === 207) {
        return { ok: true, status: res.status };
      }
      if (res.status === 401 || res.status === 403) {
        return { ok: false, error: 'AUTH_FAILED', status: res.status };
      }
      if (res.status === 404) {
        return { ok: false, error: 'NOT_FOUND', status: 404 };
      }
      return { ok: false, error: 'HTTP_ERROR', status: res.status };
    } catch (err) {
      if (err instanceof StatusError) {
        return { ok: false, error: err.message, status: err.status };
      }
      return {
        ok: false,
        error: 'NETWORK_ERROR',
        detail: err instanceof Error ? err.message : 'Network error',
      };
    }
  }

  async function peekRevision(filename: string): Promise<string | null> {
    const res = await davFetch(fileUrl(filename), { method: 'HEAD' });
    if (res.status === 404) return null;
    if (res.status === 401 || res.status === 403) {
      throw new Error('AUTH_FAILED');
    }
    if (!res.ok) {
      throw new StatusError('HTTP_ERROR', res.status);
    }
    return extractRevision(res.headers);
  }

  async function read(filename: string): Promise<RemoteRevision> {
    const res = await davFetch(fileUrl(filename), { method: 'GET' });
    if (res.status === 404) return { rev: null, content: null };
    if (res.status === 401 || res.status === 403) {
      throw new Error('AUTH_FAILED');
    }
    if (!res.ok) {
      throw new StatusError('HTTP_ERROR', res.status);
    }
    const content = await res.text();
    return { rev: extractRevision(res.headers), content };
  }

  async function checkRemoteStateForFallback(
    filename: string,
  ): Promise<{ exists: boolean; rev: string | null }> {
    const headRes = await davFetch(fileUrl(filename), { method: 'HEAD' });
    if (headRes.status === 404) return { exists: false, rev: null };
    if (headRes.status === 401 || headRes.status === 403) {
      throw new StatusError('AUTH_FAILED', headRes.status);
    }
    if (headRes.ok) {
      return { exists: true, rev: extractRevision(headRes.headers) };
    }
    if (headRes.status === 405 || headRes.status === 501 || headRes.status === 400) {
      const existing = await read(filename);
      return { exists: existing.content !== null, rev: existing.rev };
    }
    throw new StatusError('HTTP_ERROR', headRes.status);
  }

  function matchesExpectedRevision(
    state: { exists: boolean; rev: string | null },
    expectedRev: string | null,
  ): boolean {
    if (expectedRev === null) return !state.exists;
    return state.exists && state.rev === expectedRev;
  }

  async function safePeekAfterWrite(filename: string): Promise<string | null> {
    try {
      return await peekRevision(filename);
    } catch {
      return null;
    }
  }

  async function write(
    filename: string,
    content: string,
    expectedRev: string | null,
  ): Promise<RemoteWriteResult> {
    try {
      if (dirSegments.length > 0) {
        await ensureDirectories();
      }

      const url = fileUrl(filename);
      const baseHeaders: Record<string, string> = {
        'Content-Type': 'application/json; charset=utf-8',
      };
      const putHeaders: Record<string, string> = { ...baseHeaders };
      let sentConditionalHeader = false;

      if (expectedRev === null) {
        putHeaders['If-None-Match'] = '*';
        sentConditionalHeader = true;
      } else if (looksLikeEtag(expectedRev)) {
        putHeaders['If-Match'] = expectedRev;
        sentConditionalHeader = true;
      } else {
        const remoteState = await checkRemoteStateForFallback(filename);
        if (!matchesExpectedRevision(remoteState, expectedRev)) {
          return { ok: false, conflict: true };
        }
      }

      let res = await davFetch(url, {
        method: 'PUT',
        headers: putHeaders,
        body: content,
      });

      // Retry directory creation once if server reports missing parent collection (409).
      if (res.status === 409 && dirSegments.length > 0) {
        dirsEnsured = false;
        await ensureDirectories();
        res = await davFetch(url, {
          method: 'PUT',
          headers: putHeaders,
          body: content,
        });
      }

      if (res.status === 412) {
        return { ok: false, conflict: true };
      }

      // Compatibility fallback for simplified WebDAV servers rejecting conditional headers with 400/501.
      if (sentConditionalHeader && (res.status === 400 || res.status === 501)) {
        const remoteState = await checkRemoteStateForFallback(filename);
        if (!matchesExpectedRevision(remoteState, expectedRev)) {
          return { ok: false, conflict: true };
        }
        res = await davFetch(url, {
          method: 'PUT',
          headers: baseHeaders,
          body: content,
        });
        if (res.status === 412) {
          return { ok: false, conflict: true };
        }
      }

      if (res.status === 401 || res.status === 403) {
        return { ok: false, conflict: false, error: 'AUTH_FAILED', status: res.status };
      }
      if (res.status === 200 || res.status === 201 || res.status === 204) {
        const newRev = extractRevision(res.headers)
          || (await safePeekAfterWrite(filename))
          || String(Date.now());
        return { ok: true, newRev };
      }
      return { ok: false, conflict: false, error: 'HTTP_ERROR', status: res.status };
    } catch (err) {
      if (err instanceof StatusError) {
        return { ok: false, conflict: false, error: err.message, status: err.status };
      }
      if (err instanceof Error && err.message === 'AUTH_FAILED') {
        return { ok: false, conflict: false, error: 'AUTH_FAILED' };
      }
      return { ok: false, conflict: false, error: 'NETWORK_ERROR' };
    }
  }

  return {
    kind: 'webdav',
    testConnection,
    peekRevision,
    read,
    write,
  };
}
