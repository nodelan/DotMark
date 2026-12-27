import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createWebDavBlobStore,
  normalizeRemotePathSegment,
  normalizeWebDavEndpoint,
  normalizeWebDavOriginPattern,
  resetWebDavStoreCaches,
} from '../src/core/sync/webdav-store';
import {
  createGitBlobStore,
  DEFAULT_GIT_API_BASE,
  normalizeGitApiBaseUrl,
  normalizeGitOriginPattern,
  resetGitStoreCaches,
} from '../src/core/sync/git-store';

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

function toBase64Utf8(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64');
}

function assertPrivacyFetchInit(init: RequestInit | undefined): void {
  expect(init?.credentials).toBe('omit');
  expect(init?.referrerPolicy).toBe('no-referrer');
  expect(init?.cache).toBe('no-store');
  expect(init?.signal).toBeInstanceOf(AbortSignal);
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetGitStoreCaches();
  resetWebDavStoreCaches();
});

describe('WebDAV URL and path helpers', () => {
  it('normalizes valid http/https endpoints and rejects unsafe URLs', () => {
    expect(normalizeWebDavEndpoint('https://dav.jianguoyun.com/dav///')).toBe('https://dav.jianguoyun.com/dav');
    expect(normalizeWebDavEndpoint('http://nas.local:5006/webdav/')).toBe('http://nas.local:5006/webdav');

    expect(() => normalizeWebDavEndpoint('')).toThrow('INVALID_ENDPOINT');
    expect(() => normalizeWebDavEndpoint('ftp://files.example.com/dav')).toThrow('INVALID_ENDPOINT');
    expect(() => normalizeWebDavEndpoint('file:///etc/passwd')).toThrow('INVALID_ENDPOINT');
    expect(() => normalizeWebDavEndpoint('https://user:pass@dav.example.com/dav')).toThrow('INVALID_ENDPOINT');
    expect(() => normalizeWebDavEndpoint('https://user@dav.example.com/dav')).toThrow('INVALID_ENDPOINT');
    expect(() => normalizeWebDavEndpoint('https://@dav.example.com/dav')).toThrow('INVALID_ENDPOINT');
    expect(() => normalizeWebDavEndpoint('https://dav.example.com/dav?token=1')).toThrow('INVALID_ENDPOINT');
  });

  it('builds Chrome host permission origin patterns without ports', () => {
    expect(normalizeWebDavOriginPattern('https://dav.jianguoyun.com/dav/')).toBe('https://dav.jianguoyun.com/*');
    expect(normalizeWebDavOriginPattern('http://nas.local:5006/webdav')).toBe('http://nas.local/*');
  });

  it('sanitizes remote path segments', () => {
    expect(normalizeRemotePathSegment('/DotMark/sync/')).toBe('DotMark/sync');
    expect(normalizeRemotePathSegment('../DotMark/./sub\\dir//')).toBe('DotMark/sub/dir');
    expect(normalizeRemotePathSegment('   ///  ')).toBe('');
  });
});

describe('WebDAV RemoteBlobStore', () => {
  it('encodes UTF-8 Basic Auth safely and sets privacy fetch options', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
      assertPrivacyFetchInit(init);
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe(`Basic ${toBase64Utf8('用户:密码🔑')}`);
      expect(headers.get('depth')).toBe('0');
      return new Response('', { status: 207 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const store = createWebDavBlobStore({
      endpoint: 'https://dav.jianguoyun.com/dav/',
      username: '用户',
      password: '密码🔑',
      remoteDir: 'DotMark',
    });

    const result = await store.testConnection();
    expect(result).toEqual({ ok: true, status: 207 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://dav.jianguoyun.com/dav/DotMark/');
    expect(fetchMock.mock.calls[0]?.[1]?.method).toBe('PROPFIND');
  });

  it('omits Authorization header when both username and password are empty', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
      assertPrivacyFetchInit(init);
      const headers = new Headers(init?.headers);
      expect(headers.has('authorization')).toBe(false);
      return new Response('', { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const store = createWebDavBlobStore({
      endpoint: 'http://nas.local:5006/dav',
      username: '',
      password: '',
    });

    const result = await store.testConnection();
    expect(result).toEqual({ ok: true, status: 200 });
  });

  it('creates nested directories via MKCOL when testConnection receives 404 on subdir', async () => {
    const calls: Array<{ method: string; url: string }> = [];
    let propfindCount = 0;

    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      assertPrivacyFetchInit(init);
      const method = init?.method ?? 'GET';
      const urlStr = String(url);
      calls.push({ method, url: urlStr });

      if (method === 'PROPFIND') {
        propfindCount += 1;
        return new Response('', { status: propfindCount === 1 ? 404 : 207 });
      }
      if (method === 'MKCOL' && urlStr.endsWith('/DotMark')) {
        return new Response('', { status: 405 }); // already exists
      }
      if (method === 'MKCOL' && urlStr.endsWith('/DotMark/sync')) {
        return new Response('', { status: 201 });
      }
      return new Response('', { status: 500 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const store = createWebDavBlobStore({
      endpoint: 'https://dav.example.com/dav',
      username: 'alice',
      password: 'secret',
      remoteDir: '/DotMark/sync/',
    });

    const result = await store.testConnection();
    expect(result).toEqual({ ok: true, status: 207 });
    expect(calls).toEqual([
      { method: 'PROPFIND', url: 'https://dav.example.com/dav/DotMark/sync/' },
      { method: 'MKCOL', url: 'https://dav.example.com/dav/DotMark' },
      { method: 'MKCOL', url: 'https://dav.example.com/dav/DotMark/sync' },
      { method: 'PROPFIND', url: 'https://dav.example.com/dav/DotMark/sync/' },
    ]);
  });

  it('falls back to OPTIONS when PROPFIND returns 405 and maps auth/network errors', async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('', { status: 405 }))
      .mockResolvedValueOnce(new Response('', { status: 200 }))
      .mockResolvedValueOnce(new Response('', { status: 401 }))
      .mockRejectedValueOnce(new Error('Failed to fetch'));
    vi.stubGlobal('fetch', fetchMock);

    const store = createWebDavBlobStore({
      endpoint: 'https://dav.example.com/dav',
      username: 'alice',
      password: 'secret',
    });

    expect(await store.testConnection()).toEqual({ ok: true, status: 200 });
    expect(fetchMock.mock.calls[1]?.[1]?.method).toBe('OPTIONS');

    expect(await store.testConnection()).toEqual({ ok: false, error: 'AUTH_FAILED', status: 401 });
    expect(await store.testConnection()).toEqual({
      ok: false,
      error: 'NETWORK_ERROR',
      detail: 'Failed to fetch',
    });
  });

  it('supports HEAD peekRevision and GET read for 404, 200, and auth errors', async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(new Response(null, { status: 200, headers: { ETag: ' "etag-1" ' } }))
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(new Response('', { status: 404 }))
      .mockResolvedValueOnce(
        new Response('{"title":"你好🌍"}', {
          status: 200,
          headers: { 'Last-Modified': 'Mon, 24 Dec 2026 10:00:00 GMT' },
        }),
      );
    vi.stubGlobal('fetch', fetchMock);

    const store = createWebDavBlobStore({
      endpoint: 'https://dav.example.com/dav',
      username: 'alice',
      password: 'secret',
      remoteDir: 'DotMark',
    });

    expect(await store.peekRevision('state.json')).toBeNull();
    expect(await store.peekRevision('state.json')).toBe('"etag-1"');
    await expect(store.peekRevision('state.json')).rejects.toThrow('AUTH_FAILED');

    expect(await store.read('state.json')).toEqual({ rev: null, content: null });
    expect(await store.read('state.json')).toEqual({
      rev: 'Mon, 24 Dec 2026 10:00:00 GMT',
      content: '{"title":"你好🌍"}',
    });
  });

  it('writes with If-None-Match / If-Match, lazily creates dirs on 409 and memoizes MKCOL, and reports 412 conflict', async () => {
    const methods: string[] = [];
    let dirCreated = false;
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      assertPrivacyFetchInit(init);
      const method = init?.method ?? 'GET';
      methods.push(`${method} ${String(url)}`);
      const headers = new Headers(init?.headers);

      if (method === 'MKCOL') {
        if (String(url).endsWith('/DotMark/sync')) dirCreated = true;
        return new Response('', { status: 201 });
      }
      if (method === 'PUT' && !dirCreated) {
        return new Response('', { status: 409 });
      }
      if (method === 'PUT' && headers.get('if-none-match') === '*') {
        expect(headers.get('content-type')).toBe('application/json; charset=utf-8');
        return new Response('', { status: 201, headers: { ETag: '"rev-1"' } });
      }
      if (method === 'PUT' && headers.get('if-match') === '"rev-1"') {
        return new Response(null, { status: 204 });
      }
      if (method === 'HEAD') {
        return new Response(null, { status: 200, headers: { ETag: '"rev-2"' } });
      }
      if (method === 'PUT' && headers.get('if-match') === '"stale-rev"') {
        return new Response('', { status: 412 });
      }
      return new Response('', { status: 500 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const store = createWebDavBlobStore({
      endpoint: 'https://dav.example.com/dav',
      username: 'alice',
      password: 'secret',
      remoteDir: 'DotMark/sync',
    });

    const first = await store.write('dotmark-board-state.json', '{"v":1}', null);
    expect(first).toEqual({ ok: true, newRev: '"rev-1"' });

    const second = await store.write('dotmark-board-state.json', '{"v":2}', '"rev-1"');
    expect(second).toEqual({ ok: true, newRev: '"rev-2"' });

    const conflict = await store.write('dotmark-board-state.json', '{"v":3}', '"stale-rev"');
    expect(conflict).toEqual({ ok: false, conflict: true });

    // MKCOL only triggered lazily after 409 on first write, zero MKCOL calls on subsequent writes.
    expect(methods.filter(m => m.startsWith('MKCOL '))).toEqual([
      'MKCOL https://dav.example.com/dav/DotMark',
      'MKCOL https://dav.example.com/dav/DotMark/sync',
    ]);
  });

  it('handles 501 conditional-header fallback for simplified WebDAV servers', async () => {
    let remoteRev: string | null = '"rev-1"';
    let storedContent = '{"v":1}';

    const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
      assertPrivacyFetchInit(init);
      const method = init?.method ?? 'GET';
      const headers = new Headers(init?.headers);

      if (method === 'HEAD') {
        if (!remoteRev) return new Response(null, { status: 404 });
        return new Response(null, { status: 200, headers: { ETag: remoteRev } });
      }
      if (method === 'PUT') {
        if (headers.has('if-match') || headers.has('if-none-match')) {
          return new Response('', { status: 501 });
        }
        storedContent = String(init?.body ?? '');
        remoteRev = '"rev-2"';
        return new Response('', { status: 200, headers: { ETag: remoteRev } });
      }
      return new Response('', { status: 500 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const store = createWebDavBlobStore({
      endpoint: 'https://alist.example.com/dav',
      username: 'u',
      password: 'p',
    });

    // Matching revision -> fallback HEAD passes and unconditional PUT succeeds.
    const okWrite = await store.write('state.json', '{"v":2}', '"rev-1"');
    expect(okWrite).toEqual({ ok: true, newRev: '"rev-2"' });
    expect(storedContent).toBe('{"v":2}');

    // Mismatched revision -> fallback HEAD detects concurrent change and returns conflict.
    const conflictWrite = await store.write('state.json', '{"v":3}', '"rev-1"');
    expect(conflictWrite).toEqual({ ok: false, conflict: true });
    expect(storedContent).toBe('{"v":2}');
  });

  it('uses pre-write HEAD check instead of If-Match when expectedRev is a Last-Modified date', async () => {
    const putHeadersSeen: Headers[] = [];
    let currentLastMod = 'Mon, 24 Dec 2026 10:00:00 GMT';

    const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
      assertPrivacyFetchInit(init);
      if (init?.method === 'HEAD') {
        return new Response(null, { status: 200, headers: { 'Last-Modified': currentLastMod } });
      }
      if (init?.method === 'PUT') {
        putHeadersSeen.push(new Headers(init.headers));
        currentLastMod = 'Tue, 25 Dec 2026 10:00:00 GMT';
        return new Response('', { status: 200, headers: { 'Last-Modified': currentLastMod } });
      }
      return new Response('', { status: 500 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const store = createWebDavBlobStore({
      endpoint: 'https://dav.example.com/dav',
      username: 'u',
      password: 'p',
    });

    const ok = await store.write('state.json', '{"v":2}', 'Mon, 24 Dec 2026 10:00:00 GMT');
    expect(ok).toEqual({ ok: true, newRev: 'Tue, 25 Dec 2026 10:00:00 GMT' });
    expect(putHeadersSeen).toHaveLength(1);
    expect(putHeadersSeen[0]?.has('if-match')).toBe(false);

    // Now stale date should conflict before any PUT is sent.
    const conflict = await store.write('state.json', '{"v":3}', 'Mon, 24 Dec 2026 10:00:00 GMT');
    expect(conflict).toEqual({ ok: false, conflict: true });
    expect(putHeadersSeen).toHaveLength(1);
  });

  it('aborts stalled requests on timeout and fails fast on 401 during MKCOL', async () => {
    const fetchMock = vi.fn<typeof fetch>((_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('Aborted')));
    }));
    vi.stubGlobal('fetch', fetchMock);

    const fastTimeoutStore = createWebDavBlobStore({
      endpoint: 'https://dav.example.com/dav',
      username: 'u',
      password: 'p',
      timeoutMs: 15,
    });
    const res = await fastTimeoutStore.testConnection();
    expect(res.ok).toBe(false);
    expect(res.error).toBe('NETWORK_ERROR');

    const authFailFetch = vi.fn<typeof fetch>(async () => new Response('', { status: 401 }));
    vi.stubGlobal('fetch', authFailFetch);

    const nestedStore = createWebDavBlobStore({
      endpoint: 'https://dav.example.com/dav',
      username: 'u',
      password: 'wrong',
      remoteDir: 'DotMark/sync',
    });
    const writeRes = await nestedStore.write('state.json', '{}', null);
    expect(writeRes).toEqual({ ok: false, conflict: false, error: 'AUTH_FAILED', status: 401 });
    expect(authFailFetch).toHaveBeenCalledTimes(1);
    expect(authFailFetch.mock.calls[0]?.[1]?.method).toBe('PUT');
  });

  it('detects existing file on 501 fallback when expectedRev is null even without ETag', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
      const method = init?.method ?? 'GET';
      const headers = new Headers(init?.headers);
      if (method === 'PUT' && headers.has('if-none-match')) {
        return new Response('', { status: 501 });
      }
      if (method === 'HEAD') {
        return new Response(null, { status: 200 }); // file exists, no ETag/Last-Modified
      }
      return new Response('', { status: 500 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const store = createWebDavBlobStore({
      endpoint: 'https://alist.example.com/dav',
      username: 'u',
      password: 'p',
    });
    const res = await store.write('state.json', '{"v":1}', null);
    expect(res).toEqual({ ok: false, conflict: true });
    expect(fetchMock).toHaveBeenCalledTimes(2); // PUT(501) -> HEAD(200) -> conflict, no second PUT
  });
});

describe('Git API URL helpers', () => {
  it('provides provider defaults, normalizes API URLs, and builds origin patterns', () => {
    expect(DEFAULT_GIT_API_BASE).toEqual({
      github: 'https://api.github.com',
      gitea: '',
      gitlab: 'https://gitlab.com/api/v4',
    });

    expect(normalizeGitApiBaseUrl('github')).toBe('https://api.github.com');
    expect(normalizeGitApiBaseUrl('gitlab')).toBe('https://gitlab.com/api/v4');
    expect(normalizeGitApiBaseUrl('gitea', 'https://git.example.com/api/v1///')).toBe(
      'https://git.example.com/api/v1',
    );
    expect(normalizeGitOriginPattern('github')).toBe('https://api.github.com/*');
    expect(normalizeGitOriginPattern('gitea', 'http://git.local:3000/api/v1')).toBe('http://git.local/*');

    expect(() => normalizeGitApiBaseUrl('gitea', '')).toThrow('INVALID_ENDPOINT');
    expect(() => normalizeGitApiBaseUrl('github', 'https://tok:x@api.github.com')).toThrow('INVALID_ENDPOINT');
    expect(() => normalizeGitApiBaseUrl('gitlab', 'ssh://gitlab.com')).toThrow('INVALID_ENDPOINT');
  });
});

describe('GitHub Git Data API RemoteBlobStore', () => {
  const baseConfig = {
    provider: 'github' as const,
    owner: 'octocat',
    repo: 'dotmark-sync',
    branch: 'main',
    pathPrefix: 'sync',
    token: 'ghp_secret_token',
  };

  it('verifies connection, push permission, auth failure, and missing repo', async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockImplementationOnce(async (url, init) => {
        assertPrivacyFetchInit(init);
        expect(url).toBe('https://api.github.com/repos/octocat/dotmark-sync');
        const headers = new Headers(init?.headers);
        expect(headers.get('authorization')).toBe('Bearer ghp_secret_token');
        expect(headers.get('accept')).toBe('application/vnd.github+json');
        expect(headers.get('x-github-api-version')).toBe('2022-11-28');
        return jsonResponse({ id: 1, permissions: { push: true } }, 200);
      })
      .mockResolvedValueOnce(jsonResponse({ id: 1, permissions: { push: false } }, 200))
      .mockResolvedValueOnce(jsonResponse({ message: 'Bad credentials' }, 401))
      .mockResolvedValueOnce(jsonResponse({ message: 'Not Found' }, 404));
    vi.stubGlobal('fetch', fetchMock);

    const store = createGitBlobStore(baseConfig);
    expect(await store.testConnection()).toEqual({ ok: true, status: 200 });
    expect(await store.testConnection()).toEqual({
      ok: false,
      error: 'AUTH_FAILED',
      detail: 'NO_PUSH_PERMISSION',
      status: 200,
    });
    expect(await store.testConnection()).toEqual({ ok: false, error: 'AUTH_FAILED', status: 401 });
    expect(await store.testConnection()).toEqual({ ok: false, error: 'REPO_NOT_FOUND', status: 404 });
  });

  it('peeks branch SHA and reads existing / missing / empty-repo files with CJK and emoji', async () => {
    const payload = JSON.stringify({ title: '書籤與筆記 🚀✨', count: 42 });
    const wrappedBase64 = toBase64Utf8(payload).replace(/(.{16})/g, '$1\n');

    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      assertPrivacyFetchInit(init);
      const u = String(url);
      if (u.endsWith('/git/ref/heads/main')) {
        return jsonResponse({ object: { sha: 'commit-1' } });
      }
      if (u.endsWith('/git/commits/commit-1')) {
        return jsonResponse({ tree: { sha: 'tree-1' } });
      }
      if (u.endsWith('/git/trees/tree-1?recursive=1')) {
        return jsonResponse({
          tree: [
            { path: 'README.md', type: 'blob', sha: 'blob-readme' },
            { path: 'sync/dotmark-board-state.json', type: 'blob', sha: 'blob-board' },
          ],
        });
      }
      if (u.endsWith('/git/blobs/blob-board')) {
        return jsonResponse({ encoding: 'base64', content: wrappedBase64 });
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    const store = createGitBlobStore(baseConfig);

    expect(await store.peekRevision('dotmark-board-state.json')).toBe('commit-1');
    expect(await store.read('dotmark-board-state.json')).toEqual({
      rev: 'commit-1',
      content: payload,
    });

    // Existing branch but file not in tree -> preserves branch commitSha as rev!
    expect(await store.read('dotmark-bookmarks-state.json')).toEqual({
      rev: 'commit-1',
      content: null,
    });

    // Empty repo (409) -> rev: null, content: null
    fetchMock.mockImplementationOnce(async () => jsonResponse({ message: 'Git Repository is empty.' }, 409));
    expect(await store.read('dotmark-board-state.json')).toEqual({ rev: null, content: null });
  });

  it('performs atomic 5-step Git Data API write and detects 422 non-fast-forward conflict', async () => {
    const steps: string[] = [];
    let patchStatus = 200;

    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      assertPrivacyFetchInit(init);
      const method = init?.method ?? 'GET';
      const u = String(url);
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;

      if (method === 'GET' && u.endsWith('/git/commits/commit-1')) {
        steps.push('get-commit');
        return jsonResponse({ tree: { sha: 'base-tree-1' } });
      }
      if (method === 'POST' && u.endsWith('/git/blobs')) {
        steps.push('post-blob');
        expect(body).toEqual({ content: '{"hello":"世界🎉"}', encoding: 'utf-8' });
        return jsonResponse({ sha: 'new-blob-sha' }, 201);
      }
      if (method === 'POST' && u.endsWith('/git/trees')) {
        steps.push('post-tree');
        expect(body).toEqual({
          base_tree: 'base-tree-1',
          tree: [{ path: 'sync/dotmark-board-state.json', mode: '100644', type: 'blob', sha: 'new-blob-sha' }],
        });
        return jsonResponse({ sha: 'new-tree-sha' }, 201);
      }
      if (method === 'POST' && u.endsWith('/git/commits')) {
        steps.push('post-commit');
        expect(body).toEqual({
          message: 'chore(dotmark): sync state',
          tree: 'new-tree-sha',
          parents: ['commit-1'],
        });
        return jsonResponse({ sha: 'commit-2' }, 201);
      }
      if (method === 'PATCH' && u.endsWith('/git/refs/heads/main')) {
        steps.push('patch-ref');
        expect(body).toEqual({ sha: 'commit-2', force: false });
        return jsonResponse({ object: { sha: 'commit-2' } }, patchStatus);
      }
      return jsonResponse({}, 500);
    });
    vi.stubGlobal('fetch', fetchMock);

    const store = createGitBlobStore(baseConfig);

    const ok = await store.write('dotmark-board-state.json', '{"hello":"世界🎉"}', 'commit-1');
    expect(ok).toEqual({ ok: true, newRev: 'commit-2' });
    expect(steps).toEqual(['get-commit', 'post-blob', 'post-tree', 'post-commit', 'patch-ref']);

    // Simulate concurrent update on branch (non-fast-forward 422); cached commit->tree skips redundant get-commit.
    steps.length = 0;
    patchStatus = 422;
    const conflict = await store.write('dotmark-board-state.json', '{"hello":"世界🎉"}', 'commit-1');
    expect(conflict).toEqual({ ok: false, conflict: true });
    expect(steps).toEqual(['post-blob', 'post-tree', 'post-commit', 'patch-ref']);
  });

  it('bootstraps an empty GitHub repo via Contents API and rejects expectedRev=null when ref exists', async () => {
    const fetchMock = vi.fn<typeof fetch>()
      // Case 1: ref already exists -> conflict
      .mockResolvedValueOnce(jsonResponse({ object: { sha: 'existing-commit' } }, 200))
      // Case 2: empty repo (409) -> PUT /contents
      .mockResolvedValueOnce(jsonResponse({ message: 'Git Repository is empty.' }, 409))
      .mockImplementationOnce(async (url, init) => {
        assertPrivacyFetchInit(init);
        expect(url).toBe('https://api.github.com/repos/octocat/dotmark-sync/contents/sync/dotmark-board-state.json');
        expect(init?.method).toBe('PUT');
        const body = JSON.parse(String(init?.body)) as Record<string, string>;
        expect(body.branch).toBe('main');
        expect(Buffer.from(String(body.content ?? ''), 'base64').toString('utf8')).toBe('{"init":"你好"}');
        return jsonResponse({ commit: { sha: 'init-commit-1' } }, 201);
      });
    vi.stubGlobal('fetch', fetchMock);

    const store = createGitBlobStore(baseConfig);

    expect(await store.write('dotmark-board-state.json', '{"init":"你好"}', null)).toEqual({
      ok: false,
      conflict: true,
    });
    expect(await store.write('dotmark-board-state.json', '{"init":"你好"}', null)).toEqual({
      ok: true,
      newRev: 'init-commit-1',
    });
  });

  it('encodes and decodes large (>64KB) UTF-8 payloads cleanly without stack overflow', async () => {
    const largePayload = JSON.stringify({ data: '同步笔记🚀'.repeat(12_000) });
    let uploadedBase64 = '';

    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      const u = String(url);
      if (init?.method === 'PUT' && u.includes('/contents/')) {
        const body = JSON.parse(String(init.body)) as { content: string };
        uploadedBase64 = body.content;
        return jsonResponse({ commit: { sha: 'commit-large' } }, 201);
      }
      if (u.endsWith('/git/ref/heads/main')) {
        return uploadedBase64
          ? jsonResponse({ object: { sha: 'commit-large' } }, 200)
          : jsonResponse({ message: 'Empty' }, 409);
      }
      if (u.endsWith('/git/commits/commit-large')) {
        return jsonResponse({ tree: { sha: 'tree-large' } });
      }
      if (u.endsWith('/git/trees/tree-large?recursive=1')) {
        return jsonResponse({
          tree: [{ path: 'sync/dotmark-board-state.json', type: 'blob', sha: 'blob-large' }],
        });
      }
      if (u.endsWith('/git/blobs/blob-large')) {
        return jsonResponse({ encoding: 'base64', content: uploadedBase64 });
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    const store = createGitBlobStore(baseConfig);
    const written = await store.write('dotmark-board-state.json', largePayload, null);
    expect(written).toEqual({ ok: true, newRev: 'commit-large' });
    const loaded = await store.read('dotmark-board-state.json');
    expect(loaded).toEqual({ rev: 'commit-large', content: largePayload });
  });
});

describe('Gitea / Forgejo RemoteBlobStore', () => {
  const giteaConfig = {
    provider: 'gitea' as const,
    apiBaseUrl: 'https://git.example.com/api/v1/',
    owner: 'team',
    repo: 'bookmarks',
    branch: 'main',
    pathPrefix: 'dotmark',
    token: 'gitea_tok_123',
  };

  it('supports testConnection, read, create (POST), update (PUT), and conflict detection', async () => {
    const payload = '{"note":"テスト🚀"}';
    const fetchMock = vi.fn<typeof fetch>()
      // testConnection
      .mockImplementationOnce(async (url, init) => {
        assertPrivacyFetchInit(init);
        expect(url).toBe('https://git.example.com/api/v1/repos/team/bookmarks');
        expect(new Headers(init?.headers).get('authorization')).toBe('token gitea_tok_123');
        return jsonResponse({ id: 10 }, 200);
      })
      // read 404
      .mockResolvedValueOnce(jsonResponse({ message: 'Not Found' }, 404))
      // create POST
      .mockImplementationOnce(async (url, init) => {
        assertPrivacyFetchInit(init);
        expect(url).toBe('https://git.example.com/api/v1/repos/team/bookmarks/contents/dotmark/state.json');
        expect(init?.method).toBe('POST');
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        expect(body.sha).toBeUndefined();
        expect(Buffer.from(String(body.content), 'base64').toString('utf8')).toBe(payload);
        return jsonResponse({ content: { sha: 'gitea-sha-1' } }, 201);
      })
      // read 200
      .mockResolvedValueOnce(jsonResponse({ sha: 'gitea-sha-1', content: `${toBase64Utf8(payload)}\n` }, 200))
      // update PUT
      .mockImplementationOnce(async (_url, init) => {
        assertPrivacyFetchInit(init);
        expect(init?.method).toBe('PUT');
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        expect(body.sha).toBe('gitea-sha-1');
        return jsonResponse({ content: { sha: 'gitea-sha-2' } }, 200);
      })
      // conflict 409
      .mockResolvedValueOnce(jsonResponse({ message: 'sha does not match' }, 409));
    vi.stubGlobal('fetch', fetchMock);

    const store = createGitBlobStore(giteaConfig);
    expect(await store.testConnection()).toEqual({ ok: true, status: 200 });
    expect(await store.read('state.json')).toEqual({ rev: null, content: null });
    expect(await store.write('state.json', payload, null)).toEqual({ ok: true, newRev: 'gitea-sha-1' });
    expect(await store.read('state.json')).toEqual({ rev: 'gitea-sha-1', content: payload });
    expect(await store.write('state.json', '{"v":2}', 'gitea-sha-1')).toEqual({
      ok: true,
      newRev: 'gitea-sha-2',
    });
    expect(await store.write('state.json', '{"v":3}', 'gitea-sha-1')).toEqual({
      ok: false,
      conflict: true,
    });
  });
});

describe('GitLab RemoteBlobStore', () => {
  const gitlabConfig = {
    provider: 'gitlab' as const,
    owner: 'my-group',
    repo: 'dotmark-backup',
    branch: 'main',
    pathPrefix: 'sync',
    token: 'glpat-secret',
  };

  it('supports testConnection, read, create/update with peek fallback, and 400/409 conflict', async () => {
    const payload = '{"msg":"¡Hola! 同步✨"}';
    const expectedFileUrl =
      'https://gitlab.com/api/v4/projects/my-group%2Fdotmark-backup/repository/files/sync%2Fstate.json';

    const fetchMock = vi.fn<typeof fetch>()
      // testConnection
      .mockImplementationOnce(async (url, init) => {
        assertPrivacyFetchInit(init);
        expect(url).toBe('https://gitlab.com/api/v4/projects/my-group%2Fdotmark-backup');
        expect(new Headers(init?.headers).get('private-token')).toBe('glpat-secret');
        return jsonResponse({ id: 99 }, 200);
      })
      // read 200
      .mockImplementationOnce(async (url, init) => {
        assertPrivacyFetchInit(init);
        expect(url).toBe(`${expectedFileUrl}?ref=main`);
        return jsonResponse({
          last_commit_id: 'gl-commit-1',
          blob_id: 'gl-blob-1',
          encoding: 'base64',
          content: toBase64Utf8(payload),
        });
      })
      // create POST (returns minimal GitLab response -> triggers peekRevision fallback)
      .mockImplementationOnce(async (url, init) => {
        assertPrivacyFetchInit(init);
        expect(url).toBe(expectedFileUrl);
        expect(init?.method).toBe('POST');
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        expect(body.last_commit_id).toBeUndefined();
        expect(body.content).toBe(payload);
        return jsonResponse({ file_path: 'sync/state.json', branch: 'main' }, 201);
      })
      // peekRevision fallback after POST
      .mockResolvedValueOnce(jsonResponse({ last_commit_id: 'gl-commit-2' }, 200))
      // update PUT with last_commit_id
      .mockImplementationOnce(async (url, init) => {
        assertPrivacyFetchInit(init);
        expect(url).toBe(expectedFileUrl);
        expect(init?.method).toBe('PUT');
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        expect(body.last_commit_id).toBe('gl-commit-2');
        return jsonResponse({ file_path: 'sync/state.json', branch: 'main' }, 200);
      })
      // peekRevision fallback after PUT
      .mockResolvedValueOnce(jsonResponse({ blob_id: 'gl-blob-3' }, 200))
      // conflict 400 with GitLab conflict message
      .mockResolvedValueOnce(
        jsonResponse({ message: 'You are attempting to update a file that has changed since last_commit_id' }, 400),
      )
      // conflict 409
      .mockResolvedValueOnce(jsonResponse({ message: 'Conflict' }, 409));
    vi.stubGlobal('fetch', fetchMock);

    const store = createGitBlobStore(gitlabConfig);
    expect(await store.testConnection()).toEqual({ ok: true, status: 200 });
    expect(await store.read('state.json')).toEqual({ rev: 'gl-commit-1', content: payload });
    expect(await store.write('state.json', payload, null)).toEqual({ ok: true, newRev: 'gl-commit-2' });
    expect(await store.write('state.json', '{"v":2}', 'gl-commit-2')).toEqual({
      ok: true,
      newRev: 'gl-blob-3',
    });
    expect(await store.write('state.json', '{"v":3}', 'gl-commit-1')).toEqual({
      ok: false,
      conflict: true,
    });
    expect(await store.write('state.json', '{"v":4}', 'gl-commit-1')).toEqual({
      ok: false,
      conflict: true,
    });
  });
});
