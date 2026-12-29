import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../src/core/db/database';
import {
  bootstrapGitSyncRepo,
  DEFAULT_GITHUB_OAUTH_CLIENT_ID,
  DEFAULT_SYNC_PATH_PREFIX,
  DEFAULT_SYNC_REPO_NAME,
  getGitHubDeviceFlowOriginPatterns,
  getGitHubOAuthClientId,
  GITHUB_OAUTH_CLIENT_ID_HANDLE_ID,
  pollGitHubDeviceFlowOnce,
  saveGitHubOAuthClientId,
  startGitHubDeviceFlow,
} from '../src/core/sync/git-quick-connect';
import { resetGitStoreCaches } from '../src/core/sync/git-store';
import {
  REMOTE_SYNC_MSG_GIT_BOOTSTRAP,
  REMOTE_SYNC_MSG_GITHUB_DEVICE_POLL,
  REMOTE_SYNC_MSG_GITHUB_DEVICE_START,
  requestGitHubDeviceFlowPoll,
  requestGitHubDeviceFlowStart,
  requestGitSyncBootstrap,
} from '../src/core/sync/remote-sync';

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

beforeEach(async () => {
  await db.localHandles.clear();
  resetGitStoreCaches();
});

afterEach(async () => {
  await db.localHandles.clear();
  resetGitStoreCaches();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('GitHub OAuth Client ID storage and origin helpers', () => {
  it('stores, trims, reads, and clears custom GitHub OAuth Client ID in localHandles', async () => {
    expect(await getGitHubOAuthClientId()).toBe(DEFAULT_GITHUB_OAUTH_CLIENT_ID);

    const saved = await saveGitHubOAuthClientId('  Ov23liCustomClientId  ');
    expect(saved).toBe('Ov23liCustomClientId');
    expect(await getGitHubOAuthClientId()).toBe('Ov23liCustomClientId');
    const row = await db.localHandles.get(GITHUB_OAUTH_CLIENT_ID_HANDLE_ID);
    expect(row?.value).toBe('Ov23liCustomClientId');

    const cleared = await saveGitHubOAuthClientId('   ');
    expect(cleared).toBe(DEFAULT_GITHUB_OAUTH_CLIENT_ID);
    expect(await db.localHandles.get(GITHUB_OAUTH_CLIENT_ID_HANDLE_ID)).toBeUndefined();
    expect(await getGitHubOAuthClientId()).toBe(DEFAULT_GITHUB_OAUTH_CLIENT_ID);
  });

  it('returns the required GitHub Device Flow host permission origin patterns', () => {
    expect(getGitHubDeviceFlowOriginPatterns()).toEqual([
      'https://github.com/*',
      'https://api.github.com/*',
    ]);
  });
});

describe('GitHub OAuth Device Flow', () => {
  it('starts Device Flow with form-urlencoded body, no client_secret, and privacy fetch options', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      assertPrivacyFetchInit(init);
      expect(url).toBe('https://github.com/login/device/code');
      expect(init?.method).toBe('POST');
      const headers = new Headers(init?.headers);
      expect(headers.get('accept')).toBe('application/json');
      expect(headers.get('content-type')).toBe('application/x-www-form-urlencoded');
      const params = new URLSearchParams(String(init?.body ?? ''));
      expect(params.get('client_id')).toBe('Ov23liApp123');
      expect(params.get('scope')).toBe('repo');
      expect(params.has('client_secret')).toBe(false);
      return jsonResponse({
        device_code: 'dev_code_abc',
        user_code: 'ABCD-1234',
        verification_uri: 'https://github.com/login/device',
        expires_in: 900,
        interval: 5,
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const started = await startGitHubDeviceFlow(' Ov23liApp123 ');
    expect(started).toEqual({
      deviceCode: 'dev_code_abc',
      userCode: 'ABCD-1234',
      verificationUri: 'https://github.com/login/device',
      expiresIn: 900,
      interval: 5,
    });
  });

  it('maps startGitHubDeviceFlow validation, GitHub, HTTP, and network errors accurately', async () => {
    await expect(startGitHubDeviceFlow('   ')).rejects.toThrow('MISSING_CLIENT_ID');

    vi.stubGlobal('fetch', vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ error: 'incorrect_client_credentials' }, 400))
      .mockResolvedValueOnce(jsonResponse({ message: 'Not Found' }, 404))
      .mockResolvedValueOnce(jsonResponse({
        error: 'unauthorized_client',
        error_description: 'Device flow is not enabled for this application',
      }, 400))
      .mockResolvedValueOnce(jsonResponse({ message: 'Internal error' }, 500))
      .mockRejectedValueOnce(new Error('offline')));

    await expect(startGitHubDeviceFlow('bad-id')).rejects.toThrow('INVALID_CLIENT_ID');
    await expect(startGitHubDeviceFlow('missing-id')).rejects.toThrow('INVALID_CLIENT_ID');
    await expect(startGitHubDeviceFlow('disabled-id')).rejects.toThrow('DEVICE_FLOW_DISABLED');
    await expect(startGitHubDeviceFlow('server-err')).rejects.toThrow('HTTP_ERROR');
    await expect(startGitHubDeviceFlow('net-err')).rejects.toThrow('NETWORK_ERROR');
  });

  it('restricts verification_uri strictly to https://github.com or https://*.github.com', async () => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({
        device_code: 'dev_1',
        user_code: 'AAAA-1111',
        verification_uri: 'https://enterprise.github.com/login/device',
        expires_in: 900,
        interval: 5,
      }))
      .mockResolvedValueOnce(jsonResponse({
        device_code: 'dev_2',
        user_code: 'AAAA-2222',
        verification_uri: 'https://evilgithub.com/login/device',
        expires_in: 900,
        interval: 5,
      }))
      .mockResolvedValueOnce(jsonResponse({
        device_code: 'dev_3',
        user_code: 'AAAA-3333',
        verification_uri: 'https://github.com.evil.com/login/device',
        expires_in: 900,
        interval: 5,
      }))
      .mockResolvedValueOnce(jsonResponse({
        device_code: 'dev_4',
        user_code: 'AAAA-4444',
        verification_uri: 'http://github.com/login/device',
        expires_in: 900,
        interval: 5,
      })));

    const validSubdomain = await startGitHubDeviceFlow('cid-ok');
    expect(validSubdomain.verificationUri).toBe('https://enterprise.github.com/login/device');
    await expect(startGitHubDeviceFlow('cid-evil1')).rejects.toThrow('HTTP_ERROR');
    await expect(startGitHubDeviceFlow('cid-evil2')).rejects.toThrow('HTTP_ERROR');
    await expect(startGitHubDeviceFlow('cid-http')).rejects.toThrow('HTTP_ERROR');
  });

  it('handles pending, slow_down, expired, denied, authorized, and error poll outcomes', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      assertPrivacyFetchInit(init);
      expect(url).toBe('https://github.com/login/oauth/access_token');
      const params = new URLSearchParams(String(init?.body ?? ''));
      expect(params.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:device_code');
      expect(params.has('client_secret')).toBe(false);
      return jsonResponse({ error: 'authorization_pending' });
    })
      .mockResolvedValueOnce(jsonResponse({ error: 'authorization_pending' }))
      .mockResolvedValueOnce(jsonResponse({ error: 'slow_down' }))
      .mockResolvedValueOnce(jsonResponse({ error: 'slow_down', interval: 15 }))
      .mockResolvedValueOnce(jsonResponse({ error: 'expired_token' }))
      .mockResolvedValueOnce(jsonResponse({ error: 'access_denied' }))
      .mockResolvedValueOnce(jsonResponse({
        access_token: 'gho_secret_token',
        token_type: 'bearer',
        scope: 'repo',
        refresh_token: 'ghr_refresh',
        expires_in: 28800,
      }))
      .mockRejectedValueOnce(new Error('socket closed'));
    vi.stubGlobal('fetch', fetchMock);

    expect(await pollGitHubDeviceFlowOnce('cid', 'dcode', 5)).toEqual({ status: 'pending' });
    expect(await pollGitHubDeviceFlowOnce('cid', 'dcode', 5)).toEqual({ status: 'slow_down', interval: 10 });
    expect(await pollGitHubDeviceFlowOnce('cid', 'dcode', 5)).toEqual({ status: 'slow_down', interval: 15 });
    expect(await pollGitHubDeviceFlowOnce('cid', 'dcode', 5)).toEqual({ status: 'expired' });
    expect(await pollGitHubDeviceFlowOnce('cid', 'dcode', 5)).toEqual({ status: 'denied' });
    expect(await pollGitHubDeviceFlowOnce('cid', 'dcode', 5)).toEqual({
      status: 'authorized',
      accessToken: 'gho_secret_token',
      tokenType: 'bearer',
      scope: 'repo',
      refreshToken: 'ghr_refresh',
      expiresIn: 28800,
    });
    expect(await pollGitHubDeviceFlowOnce('cid', 'dcode', 5)).toEqual({
      status: 'error',
      error: 'NETWORK_ERROR',
      detail: 'socket closed',
    });

    expect(await pollGitHubDeviceFlowOnce('', 'dcode')).toEqual({
      status: 'error',
      error: 'MISSING_CLIENT_ID',
    });
    expect(await pollGitHubDeviceFlowOnce('cid', '')).toEqual({
      status: 'error',
      error: 'MISSING_DEVICE_CODE',
    });
  });

  it('redacts deviceCode from pollGitHubDeviceFlowOnce error details on both API errors and caught exceptions', async () => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({
        error: 'bad_verification_code',
        error_description: 'The device_code secret_dev_code_999 is invalid',
      }, 400))
      .mockRejectedValueOnce(new Error('Request failed for secret_dev_code_999')));

    const apiErr = await pollGitHubDeviceFlowOnce('cid', 'secret_dev_code_999', 5);
    expect(apiErr).toEqual({
      status: 'error',
      error: 'bad_verification_code',
      detail: 'The device_code [REDACTED] is invalid',
    });

    const netErr = await pollGitHubDeviceFlowOnce('cid', 'secret_dev_code_999', 5);
    expect(netErr).toEqual({
      status: 'error',
      error: 'NETWORK_ERROR',
      detail: 'Request failed for [REDACTED]',
    });
  });
});

describe('bootstrapGitSyncRepo', () => {
  it('returns AUTH_FAILED on empty token or 401/403 from /user, and INVALID_ENDPOINT on bad URL', async () => {
    expect(await bootstrapGitSyncRepo({ provider: 'github', token: '   ' })).toEqual({
      ok: false,
      error: 'AUTH_FAILED',
    });
    expect(await bootstrapGitSyncRepo({
      provider: 'gitea',
      apiBaseUrl: 'ftp://invalid.example.com',
      token: 'tok',
    })).toEqual({
      ok: false,
      error: 'INVALID_ENDPOINT',
    });

    vi.stubGlobal('fetch', vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ message: 'Bad credentials' }, 401))
      .mockResolvedValueOnce(jsonResponse({ message: 'Forbidden' }, 403)));

    expect(await bootstrapGitSyncRepo({ provider: 'github', token: 'bad' })).toEqual({
      ok: false,
      error: 'AUTH_FAILED',
      status: 401,
    });
    expect(await bootstrapGitSyncRepo({ provider: 'gitlab', token: 'bad' })).toEqual({
      ok: false,
      error: 'AUTH_FAILED',
      status: 403,
    });
  });

  it('detects 429 and 403 rate-limit headers (x-ratelimit-remaining: 0 / retry-after) in bootstrapGitSyncRepo', async () => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>()
      // 403 with x-ratelimit-remaining: 0 on /user
      .mockResolvedValueOnce(jsonResponse(
        { message: 'API rate limit exceeded' },
        403,
        { 'x-ratelimit-remaining': '0' },
      ))
      // 403 with retry-after on repo check
      .mockResolvedValueOnce(jsonResponse({ login: 'alice' }, 200))
      .mockResolvedValueOnce(jsonResponse(
        { message: 'Secondary rate limit' },
        403,
        { 'retry-after': '60' },
      ))
      // 403 with x-ratelimit-remaining: 0 on repo create
      .mockResolvedValueOnce(jsonResponse({ login: 'alice' }, 200))
      .mockResolvedValueOnce(jsonResponse({}, 404))
      .mockResolvedValueOnce(jsonResponse(
        { message: 'API rate limit exceeded' },
        403,
        { 'x-ratelimit-remaining': '0' },
      ))
      // 429 on /user
      .mockResolvedValueOnce(jsonResponse({ message: 'Too Many Requests' }, 429)));

    expect(await bootstrapGitSyncRepo({ provider: 'github', token: 'gh_tok' })).toEqual({
      ok: false,
      error: 'RATE_LIMITED',
      status: 403,
    });
    expect(await bootstrapGitSyncRepo({ provider: 'github', token: 'gh_tok' })).toEqual({
      ok: false,
      error: 'RATE_LIMITED',
      owner: 'alice',
      status: 403,
    });
    expect(await bootstrapGitSyncRepo({
      provider: 'github',
      token: 'gh_tok',
      preferredRepo: 'custom-sync',
    })).toEqual({
      ok: false,
      error: 'RATE_LIMITED',
      owner: 'alice',
      status: 403,
    });
    expect(await bootstrapGitSyncRepo({ provider: 'github', token: 'gh_tok' })).toEqual({
      ok: false,
      error: 'RATE_LIMITED',
      status: 429,
    });
  });

  it('recovers existing GitHub default repo with existing sync data and detects read-only push permission', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      assertPrivacyFetchInit(init);
      const u = String(url);
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe('Bearer gh_tok');
      if (u === 'https://api.github.com/user') {
        return jsonResponse({ login: 'alice' });
      }
      if (u === 'https://api.github.com/repos/alice/dotmark-sync') {
        return jsonResponse({ default_branch: 'master', permissions: { push: true } });
      }
      if (u === 'https://api.github.com/repos/alice/dotmark-sync/git/ref/heads/master') {
        return jsonResponse({ object: { sha: 'commit-1' } });
      }
      if (u === 'https://api.github.com/repos/alice/dotmark-sync/git/commits/commit-1') {
        return jsonResponse({ tree: { sha: 'tree-1' } });
      }
      if (u === 'https://api.github.com/repos/alice/dotmark-sync/git/trees/tree-1?recursive=1') {
        return jsonResponse({
          truncated: false,
          tree: [{ path: 'dotmark/dotmark-board-state.json', sha: 'blob-1', type: 'blob' }],
        });
      }
      if (u === 'https://api.github.com/repos/alice/dotmark-sync/git/blobs/blob-1') {
        return jsonResponse({ content: toBase64Utf8('{"schemaVersion":1}'), encoding: 'base64' });
      }
      return jsonResponse({ message: 'Not Found' }, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    const recovered = await bootstrapGitSyncRepo({ provider: 'github', token: 'gh_tok' });
    expect(recovered).toEqual({
      ok: true,
      mode: 'recovered',
      provider: 'github',
      apiBaseUrl: 'https://api.github.com',
      owner: 'alice',
      repo: DEFAULT_SYNC_REPO_NAME,
      branch: 'master',
      pathPrefix: DEFAULT_SYNC_PATH_PREFIX,
      hasExistingData: true,
    });

    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async url => {
      const u = String(url);
      if (u === 'https://api.github.com/user') return jsonResponse({ login: 'alice' });
      if (u === 'https://api.github.com/repos/alice/dotmark-sync') {
        return jsonResponse({ default_branch: 'main', permissions: { push: false } });
      }
      return jsonResponse({}, 404);
    }));

    const noPush = await bootstrapGitSyncRepo({ provider: 'github', token: 'gh_tok' });
    expect(noPush).toEqual({
      ok: false,
      error: 'AUTH_FAILED',
      detail: 'NO_PUSH_PERMISSION',
      owner: 'alice',
      status: 200,
    });
  });

  it('smart-discovers another DotMark repo on GitHub when default dotmark-sync is 404', async () => {
    const fetchMock = vi.fn<typeof fetch>(async url => {
      const u = String(url);
      if (u === 'https://api.github.com/user') return jsonResponse({ login: 'alice' });
      if (u === 'https://api.github.com/repos/alice/dotmark-sync') return jsonResponse({}, 404);
      if (u === 'https://api.github.com/user/repos?affiliation=owner&sort=updated&per_page=30') {
        return jsonResponse([
          { name: 'unrelated-repo', default_branch: 'main', owner: { login: 'alice' }, permissions: { push: true } },
          { name: 'dotmark-readonly', default_branch: 'main', owner: { login: 'alice' }, permissions: { push: false } },
          { name: 'my-dotmark-vault', default_branch: 'main', owner: { login: 'alice' }, permissions: { push: true } },
        ]);
      }
      if (u === 'https://api.github.com/repos/alice/my-dotmark-vault/git/ref/heads/main') {
        return jsonResponse({ object: { sha: 'commit-2' } });
      }
      if (u === 'https://api.github.com/repos/alice/my-dotmark-vault/git/commits/commit-2') {
        return jsonResponse({ tree: { sha: 'tree-2' } });
      }
      if (u === 'https://api.github.com/repos/alice/my-dotmark-vault/git/trees/tree-2?recursive=1') {
        return jsonResponse({
          truncated: false,
          tree: [{ path: 'dotmark/dotmark-bookmarks-state.json', sha: 'blob-2', type: 'blob' }],
        });
      }
      if (u === 'https://api.github.com/repos/alice/my-dotmark-vault/git/blobs/blob-2') {
        return jsonResponse({ content: toBase64Utf8('{"schemaVersion":1}'), encoding: 'base64' });
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await bootstrapGitSyncRepo({ provider: 'github', token: 'gh_tok' });
    expect(result).toEqual({
      ok: true,
      mode: 'recovered',
      provider: 'github',
      apiBaseUrl: 'https://api.github.com',
      owner: 'alice',
      repo: 'my-dotmark-vault',
      branch: 'main',
      pathPrefix: 'dotmark',
      hasExistingData: true,
    });
  });

  it('auto-creates a private GitHub repo when none exist, and handles REPO_CREATE_PERMISSION_DENIED safely', async () => {
    const createBodies: unknown[] = [];
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      assertPrivacyFetchInit(init);
      const u = String(url);
      if (u === 'https://api.github.com/user') return jsonResponse({ login: 'alice' });
      if (u === 'https://api.github.com/repos/alice/dotmark-sync') return jsonResponse({}, 404);
      if (u === 'https://api.github.com/user/repos?affiliation=owner&sort=updated&per_page=30') {
        return jsonResponse([]);
      }
      if (u === 'https://api.github.com/user/repos' && init?.method === 'POST') {
        createBodies.push(JSON.parse(String(init.body)));
        return jsonResponse({ name: 'dotmark-sync', default_branch: 'main' }, 201);
      }
      return jsonResponse({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);

    const created = await bootstrapGitSyncRepo({ provider: 'github', token: 'gh_tok' });
    expect(created).toEqual({
      ok: true,
      mode: 'created',
      provider: 'github',
      apiBaseUrl: 'https://api.github.com',
      owner: 'alice',
      repo: 'dotmark-sync',
      branch: 'main',
      pathPrefix: 'dotmark',
      hasExistingData: false,
    });
    expect(createBodies).toEqual([{
      name: 'dotmark-sync',
      private: true,
      auto_init: true,
      description: 'DotMark private sync repository',
    }]);

    // Permission denied on create (also verify token redaction and skipping scan when preferredRepo is set)
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (url, init) => {
      const u = String(url);
      calls.push(`${init?.method ?? 'GET'} ${u}`);
      if (u === 'https://api.github.com/user') return jsonResponse({ login: 'alice' });
      if (u === 'https://api.github.com/repos/alice/custom-sync') return jsonResponse({}, 404);
      if (u === 'https://api.github.com/user/repos' && init?.method === 'POST') {
        return jsonResponse({ message: 'Resource not accessible with gh_secret_xyz' }, 403);
      }
      return jsonResponse({}, 404);
    }));

    const denied = await bootstrapGitSyncRepo({
      provider: 'github',
      token: 'gh_secret_xyz',
      preferredRepo: 'custom-sync',
    });
    expect(denied).toEqual({
      ok: false,
      error: 'REPO_CREATE_PERMISSION_DENIED',
      owner: 'alice',
      status: 403,
      detail: 'Resource not accessible with [REDACTED]',
    });
    expect(calls.some(c => c.includes('affiliation=owner'))).toBe(false);
  });

  it('supports Gitea recover, smart-discover, and private repo creation with token auth', async () => {
    const base = 'https://git.local/api/v1';
    const createdPayloads: unknown[] = [];

    // 1. Smart discover existing Gitea repo
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (url, init) => {
      assertPrivacyFetchInit(init);
      const u = String(url);
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe('token gt_tok');
      if (u === `${base}/user`) return jsonResponse({ login: 'bob' });
      if (u === `${base}/repos/bob/dotmark-sync`) return jsonResponse({}, 404);
      if (u === `${base}/user/repos?limit=30`) {
        return jsonResponse([
          { name: 'bob-dotmark-backup', default_branch: 'main', owner: { login: 'bob' }, permissions: { push: true } },
        ]);
      }
      if (u === `${base}/repos/bob/bob-dotmark-backup/contents/dotmark/dotmark-board-state.json?ref=main`) {
        return jsonResponse({ sha: 'file-sha-1', content: toBase64Utf8('{"schemaVersion":1}') });
      }
      return jsonResponse({}, 404);
    }));

    const discovered = await bootstrapGitSyncRepo({
      provider: 'gitea',
      apiBaseUrl: base,
      token: 'gt_tok',
    });
    expect(discovered).toEqual({
      ok: true,
      mode: 'recovered',
      provider: 'gitea',
      apiBaseUrl: base,
      owner: 'bob',
      repo: 'bob-dotmark-backup',
      branch: 'main',
      pathPrefix: 'dotmark',
      hasExistingData: true,
    });

    // 2. Auto-create private Gitea repo
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (url, init) => {
      const u = String(url);
      if (u === `${base}/user`) return jsonResponse({ login: 'bob' });
      if (u === `${base}/repos/bob/dotmark-sync`) return jsonResponse({}, 404);
      if (u === `${base}/user/repos?limit=30`) return jsonResponse([]);
      if (u === `${base}/user/repos` && init?.method === 'POST') {
        createdPayloads.push(JSON.parse(String(init.body)));
        return jsonResponse({ name: 'dotmark-sync', default_branch: 'main' }, 201);
      }
      return jsonResponse({}, 404);
    }));

    const created = await bootstrapGitSyncRepo({
      provider: 'gitea',
      apiBaseUrl: base,
      token: 'gt_tok',
    });
    expect(created).toEqual({
      ok: true,
      mode: 'created',
      provider: 'gitea',
      apiBaseUrl: base,
      owner: 'bob',
      repo: 'dotmark-sync',
      branch: 'main',
      pathPrefix: 'dotmark',
      hasExistingData: false,
    });
    expect(createdPayloads).toEqual([{
      name: 'dotmark-sync',
      private: true,
      auto_init: true,
      default_branch: 'main',
      description: 'DotMark private sync repository',
    }]);
  });

  it('supports GitLab recover, smart-discover, and private project creation', async () => {
    const base = 'https://gitlab.com/api/v4';
    const createdPayloads: unknown[] = [];

    // 1. Recover existing GitLab project (empty)
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (url, init) => {
      assertPrivacyFetchInit(init);
      const u = String(url);
      if (u === `${base}/user`) {
        expect(new Headers(init?.headers).get('authorization')).toBe('Bearer gl_tok');
        return jsonResponse({ username: 'carol' });
      }
      if (u === `${base}/projects/${encodeURIComponent('carol/dotmark-sync')}`) {
        return jsonResponse({ path: 'dotmark-sync', default_branch: 'main' });
      }
      return jsonResponse({}, 404);
    }));

    const recovered = await bootstrapGitSyncRepo({
      provider: 'gitlab',
      token: 'gl_tok',
      pathPrefix: '/custom/sub/',
    });
    expect(recovered).toEqual({
      ok: true,
      mode: 'recovered',
      provider: 'gitlab',
      apiBaseUrl: base,
      owner: 'carol',
      repo: 'dotmark-sync',
      branch: 'main',
      pathPrefix: 'custom/sub',
      hasExistingData: false,
    });

    // 2. Smart discover + auto-create fallback on GitLab
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async url => {
      const u = String(url);
      if (u === `${base}/user`) return jsonResponse({ username: 'carol' });
      if (u === `${base}/projects/${encodeURIComponent('carol/dotmark-sync')}`) return jsonResponse({}, 404);
      if (u === `${base}/projects?owned=true&search=dotmark&per_page=20`) {
        return jsonResponse([
          { path: 'carol-dotmark-old', default_branch: 'develop', namespace: { full_path: 'carol' } },
        ]);
      }
      if (u.includes('carol%2Fcarol-dotmark-old/repository/files/dotmark%2Fdotmark-board-state.json')) {
        return jsonResponse({
          last_commit_id: 'gl-rev-1',
          encoding: 'base64',
          content: toBase64Utf8('{"schemaVersion":1}'),
        });
      }
      return jsonResponse({}, 404);
    }));

    const discovered = await bootstrapGitSyncRepo({ provider: 'gitlab', token: 'gl_tok' });
    expect(discovered).toEqual({
      ok: true,
      mode: 'recovered',
      provider: 'gitlab',
      apiBaseUrl: base,
      owner: 'carol',
      repo: 'carol-dotmark-old',
      branch: 'develop',
      pathPrefix: 'dotmark',
      hasExistingData: true,
    });

    // 3. Auto-create private GitLab project
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (url, init) => {
      const u = String(url);
      if (u === `${base}/user`) return jsonResponse({ username: 'carol' });
      if (u === `${base}/projects/${encodeURIComponent('carol/dotmark-sync')}`) return jsonResponse({}, 404);
      if (u === `${base}/projects?owned=true&search=dotmark&per_page=20`) return jsonResponse([]);
      if (u === `${base}/projects` && init?.method === 'POST') {
        createdPayloads.push(JSON.parse(String(init.body)));
        return jsonResponse({ path: 'dotmark-sync', default_branch: 'main' }, 201);
      }
      return jsonResponse({}, 404);
    }));

    const created = await bootstrapGitSyncRepo({ provider: 'gitlab', token: 'gl_tok' });
    expect(created).toEqual({
      ok: true,
      mode: 'created',
      provider: 'gitlab',
      apiBaseUrl: base,
      owner: 'carol',
      repo: 'dotmark-sync',
      branch: 'main',
      pathPrefix: 'dotmark',
      hasExistingData: false,
    });
    expect(createdPayloads).toEqual([{
      name: 'dotmark-sync',
      path: 'dotmark-sync',
      visibility: 'private',
      initialize_with_readme: true,
      description: 'DotMark private sync repository',
    }]);
  });
});

describe('SW-first runtime request helpers in remote-sync', () => {
  it('delegates to chrome.runtime.sendMessage when available and falls back directly when absent', async () => {
    const sendMessage = vi.fn(async (msg: Record<string, unknown>) => {
      if (msg.type === REMOTE_SYNC_MSG_GIT_BOOTSTRAP) {
        return {
          ok: true,
          data: {
            ok: true,
            mode: 'created',
            provider: 'github',
            apiBaseUrl: 'https://api.github.com',
            owner: 'alice',
            repo: 'dotmark-sync',
            branch: 'main',
            pathPrefix: 'dotmark',
            hasExistingData: false,
          },
        };
      }
      if (msg.type === REMOTE_SYNC_MSG_GITHUB_DEVICE_START) {
        return {
          ok: true,
          data: {
            deviceCode: 'dc-1',
            userCode: '1111-2222',
            verificationUri: 'https://github.com/login/device',
            expiresIn: 900,
            interval: 5,
          },
        };
      }
      if (msg.type === REMOTE_SYNC_MSG_GITHUB_DEVICE_POLL) {
        return { ok: true, data: { status: 'pending' } };
      }
      return undefined;
    });
    vi.stubGlobal('chrome', { runtime: { sendMessage } });

    const boot = await requestGitSyncBootstrap({ provider: 'github', token: 'gh_tok' });
    expect(boot).toMatchObject({ ok: true, mode: 'created', owner: 'alice', repo: 'dotmark-sync' });
    expect(sendMessage).toHaveBeenCalledWith({
      type: REMOTE_SYNC_MSG_GIT_BOOTSTRAP,
      input: { provider: 'github', token: 'gh_tok' },
    });

    const start = await requestGitHubDeviceFlowStart('cid-1');
    expect(start.userCode).toBe('1111-2222');
    expect(sendMessage).toHaveBeenCalledWith({
      type: REMOTE_SYNC_MSG_GITHUB_DEVICE_START,
      clientId: 'cid-1',
    });

    const poll = await requestGitHubDeviceFlowPoll('cid-1', 'dc-1', 5);
    expect(poll).toEqual({ status: 'pending' });
    expect(sendMessage).toHaveBeenCalledWith({
      type: REMOTE_SYNC_MSG_GITHUB_DEVICE_POLL,
      clientId: 'cid-1',
      deviceCode: 'dc-1',
      currentInterval: 5,
    });

    // Direct fallback when chrome.runtime is absent
    vi.unstubAllGlobals();
    await expect(requestGitHubDeviceFlowStart('')).rejects.toThrow('MISSING_CLIENT_ID');
    expect(await requestGitHubDeviceFlowPoll('', 'dc-1')).toEqual({
      status: 'error',
      error: 'MISSING_CLIENT_ID',
    });
    expect(await requestGitSyncBootstrap({ provider: 'github', token: '' })).toEqual({
      ok: false,
      error: 'AUTH_FAILED',
    });
  });
});
