import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { emitLibraryMutated } from '../src/core/db/clock';
import { db } from '../src/core/db/database';
import { createProject, recentPages, savePage } from '../src/core/db/library';
import { createGitBlobStore, getGitRateLimitUntil, resetGitStoreCaches } from '../src/core/sync/git-store';
import {
  getRemoteSyncConfig,
  hasRemoteSyncPending,
  initRemoteAutoSync,
  REMOTE_SYNC_POLL_MINUTES,
  resetRemoteAutoSyncState,
  runRemoteAutoSyncIfReady,
  runRemoteSync,
  saveGitConfig,
  type RemoteAutoSyncReason,
} from '../src/core/sync/remote-sync';
import { REMOTE_BOARD_STATE_FILENAME, type RemoteBlobStore } from '../src/core/sync/remote-types';

function createMemoryRemoteStore(): RemoteBlobStore & { files: Map<string, { rev: string; content: string }> } {
  const files = new Map<string, { rev: string; content: string }>();
  let seq = 0;

  return {
    kind: 'git',
    files,
    async testConnection() {
      return { ok: true, status: 200 };
    },
    async peekRevision(filename: string) {
      return files.get(filename)?.rev ?? null;
    },
    async read(filename: string) {
      const entry = files.get(filename);
      return entry ? { rev: entry.rev, content: entry.content } : { rev: null, content: null };
    },
    async write(filename: string, content: string, expectedRev: string | null) {
      const current = files.get(filename);
      const currentRev = current?.rev ?? null;
      if (currentRev !== expectedRev) {
        return { ok: false, conflict: true };
      }
      const newRev = `rev-${++seq}`;
      files.set(filename, { rev: newRev, content });
      return { ok: true, newRev };
    },
  };
}

async function clearAllDb() {
  await Promise.all([
    db.settings.clear(),
    db.items.clear(),
    db.projects.clear(),
    db.boardGroups.clear(),
    db.notes.clear(),
    db.localHandles.clear(),
    db.localSecrets.clear(),
    db.diagnostics.clear(),
  ]);
}

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetRemoteAutoSyncState();
  resetGitStoreCaches();
  await clearAllDb();
});

function pageMeta(url: string, title: string) {
  return { url, title, summary: '', siteName: '', coverUrl: '', faviconUrl: '' };
}

async function seedGitSyncConfig(autoSync = true, connected = false) {
  await saveGitConfig({
    provider: 'github',
    apiBaseUrl: 'https://api.github.com',
    owner: 'nodelan',
    repo: 'dotmark-sync',
    branch: 'main',
    pathPrefix: 'dotmark',
    token: 'github_pat_11AutoSyncTestToken',
    scope: {
      syncBoard: true,
      syncBookmarks: false,
      excludePrivateFolders: false,
      e2eeEnabled: false,
      autoSync,
    },
  });
  if (connected) {
    const raw = await db.localHandles.get('remote-sync-config');
    const parsed = JSON.parse(raw!.value as string) as Record<string, Record<string, unknown>>;
    parsed.git!.connected = true;
    await db.localHandles.put({ id: 'remote-sync-config', value: JSON.stringify(parsed) });
  }
}

describe('Remote auto-sync lifecycle (window + explicit pairing guard)', () => {
  it('requires explicit initial pairing before auto-syncing, then pushes UI mutations from Browser A and auto-pulls into Browser B', async () => {
    const sharedRemote = createMemoryRemoteStore();
    expect(REMOTE_SYNC_POLL_MINUTES).toBeLessThanOrEqual(2);

    // Browser A configures Git sync (Save & Test only — not manually paired yet).
    await seedGitSyncConfig(true);
    const project = await createProject('Research');
    await savePage(pageMeta('https://example.com/new-card-1', 'New Card 1'), project.id);

    // Before explicit initial sync (`connected: false`), background auto-sync must NOT silently upload plaintext!
    const prePairAuto = await runRemoteAutoSyncIfReady('auto', sharedRemote);
    expect(prePairAuto?.status).toBe('unchanged');
    expect(sharedRemote.files.size).toBe(0);
    expect((await getRemoteSyncConfig()).git.connected).toBe(false);

    // User clicks "Sync Now" (explicit manual pairing) -> connects & uploads Card 1.
    const initialPairA = await runRemoteSync('git', { mode: 'merge', source: 'manual', storeOverride: sharedRemote });
    expect(initialPairA.status).toBe('synced');
    expect(initialPairA.boardPushed).toBe(true);
    expect((await getRemoteSyncConfig()).git.connected).toBe(true);
    expect(await hasRemoteSyncPending()).toBe(false);

    // Once paired (`connected: true`), UI-context card saves trigger background mutation push automatically.
    const triggersA: RemoteAutoSyncReason[] = [];
    const stopA = initRemoteAutoSync('window', {
      enableAutoPull: false,
      trigger: reason => { triggersA.push(reason); },
    });

    try {
      await savePage(pageMeta('https://example.com/new-card-2', 'New Card 2'), project.id);

      await vi.waitFor(() => {
        expect(triggersA).toContain('mutation');
      });
      expect(await hasRemoteSyncPending()).toBe(true);

      const pushRes = await runRemoteAutoSyncIfReady('auto', sharedRemote);
      expect(pushRes?.status).toBe('synced');
      expect(pushRes?.boardPushed).toBe(true);
      expect(await hasRemoteSyncPending()).toBe(false);
    } finally {
      stopA();
    }

    // Simulate Browser B: fresh local DB, pasted config & tested connection (`connected === false`).
    await clearAllDb();
    resetRemoteAutoSyncState();
    await seedGitSyncConfig(true);
    expect((await getRemoteSyncConfig()).git.connected).toBe(false);

    // Unpaired Browser B does not silently sync until user runs explicit initial sync.
    expect((await runRemoteAutoSyncIfReady('auto', sharedRemote))?.status).toBe('unchanged');
    expect((await getRemoteSyncConfig()).git.connected).toBe(false);

    const initialPairB = await runRemoteSync('git', { mode: 'merge', source: 'manual', storeOverride: sharedRemote });
    expect(initialPairB.status).toBe('synced');
    expect(initialPairB.boardPulled).toBeGreaterThan(0);
    expect((await getRemoteSyncConfig()).git.connected).toBe(true);

    const itemsInB1 = await recentPages();
    expect(itemsInB1.map(i => i.url)).toEqual(expect.arrayContaining([
      'https://example.com/new-card-1',
      'https://example.com/new-card-2',
    ]));

    // Now simulate Browser A pushing a THIRD card, and Browser B auto-pulling on next auto check.
    const projectInB = (await db.projects.toArray())[0]!;
    await savePage(pageMeta('https://example.com/new-card-3', 'New Card 3'), projectInB.id);
    const pushRes3 = await runRemoteAutoSyncIfReady('auto', sharedRemote);
    expect(pushRes3?.status).toBe('synced');
    expect(pushRes3?.boardPushed).toBe(true);

    // Roll Browser B back to before Card 3 and reset stored rev to simulate second browser pulling delta.
    const allItems = await db.items.toArray();
    const card3 = allItems.find(i => i.url === 'https://example.com/new-card-3')!;
    await db.items.delete(card3.id);
    const cfgRaw = await db.localHandles.get('remote-sync-config');
    const parsedCfg = JSON.parse(cfgRaw!.value as string) as Record<string, Record<string, unknown>>;
    parsedCfg.git!.lastBoardRev = 'rev-2';
    await db.localHandles.put({ id: 'remote-sync-config', value: JSON.stringify(parsedCfg) });

    const pullRes2 = await runRemoteAutoSyncIfReady('auto', sharedRemote);
    expect(pullRes2?.status).toBe('synced');
    expect(pullRes2?.boardPulled).toBeGreaterThan(0);
    expect((await recentPages()).map(i => i.url)).toContain('https://example.com/new-card-3');
  });

  it('does NOT silently auto-merge or poll remote when unpaired browser and remote both already contain data', async () => {
    const sharedRemote = createMemoryRemoteStore();
    const readSpy = vi.spyOn(sharedRemote, 'read');

    // Seed remote with data from Browser A via explicit manual sync.
    await seedGitSyncConfig(true);
    await savePage(pageMeta('https://example.com/remote-only', 'Remote Item'));
    await runRemoteSync('git', { mode: 'merge', source: 'manual', storeOverride: sharedRemote });

    // Browser B has its OWN local data and has not manually completed initial sync yet.
    await clearAllDb();
    await seedGitSyncConfig(true);
    await savePage(pageMeta('https://example.com/local-only', 'Local Item'));
    expect((await getRemoteSyncConfig()).git.connected).toBe(false);

    readSpy.mockClear();
    const autoRes = await runRemoteAutoSyncIfReady('auto', sharedRemote);
    expect(autoRes?.status).toBe('unchanged');
    expect(readSpy).not.toHaveBeenCalled();
    expect((await getRemoteSyncConfig()).git.connected).toBe(false);
    expect((await recentPages()).map(i => i.url)).toEqual(['https://example.com/local-only']);
  });

  it('triggers window focus, visibilitychange, and foreground poll with cooldown and honors remote-cloud anti-loop', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    await seedGitSyncConfig(true, true);

    const winListeners = new Map<string, Set<() => void>>();
    const docListeners = new Map<string, Set<() => void>>();
    let visibilityState: 'visible' | 'hidden' = 'visible';

    vi.stubGlobal('window', {
      addEventListener: (event: string, fn: () => void) => {
        if (!winListeners.has(event)) winListeners.set(event, new Set());
        winListeners.get(event)!.add(fn);
      },
      removeEventListener: (event: string, fn: () => void) => {
        winListeners.get(event)?.delete(fn);
      },
    });
    vi.stubGlobal('document', {
      get visibilityState() {
        return visibilityState;
      },
      addEventListener: (event: string, fn: () => void) => {
        if (!docListeners.has(event)) docListeners.set(event, new Set());
        docListeners.get(event)!.add(fn);
      },
      removeEventListener: (event: string, fn: () => void) => {
        docListeners.get(event)?.delete(fn);
      },
    });

    const triggers: RemoteAutoSyncReason[] = [];
    const dispose = initRemoteAutoSync('window', {
      pullCooldownMs: 10_000,
      pollIntervalMs: 30_000,
      trigger: reason => { triggers.push(reason); },
    });

    try {
      // Mount triggers initial pull check.
      await vi.waitFor(() => {
        expect(triggers).toEqual(['mount']);
      });

      // Immediate focus within cooldown is ignored.
      winListeners.get('focus')?.forEach(fn => fn());
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(triggers).toEqual(['mount']);

      // After cooldown expires, focus triggers pull check.
      vi.setSystemTime(Date.now() + 11_000);
      winListeners.get('focus')?.forEach(fn => fn());
      await vi.waitFor(() => {
        expect(triggers).toEqual(['mount', 'focus']);
      });

      // Hidden tab skips poll & visibilitychange.
      visibilityState = 'hidden';
      vi.advanceTimersByTime(30_000);
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(triggers).toEqual(['mount', 'focus']);

      // Becoming visible again triggers pull check.
      visibilityState = 'visible';
      docListeners.get('visibilitychange')?.forEach(fn => fn());
      await vi.waitFor(() => {
        expect(triggers).toEqual(['mount', 'focus', 'visible']);
      });

      // Foreground poll triggers while visible.
      vi.advanceTimersByTime(30_000);
      await vi.waitFor(() => {
        expect(triggers).toEqual(['mount', 'focus', 'visible', 'poll']);
      });

      // Anti-loop guard: remote-cloud mutation must NOT re-trigger push.
      const beforeCount = triggers.length;
      emitLibraryMutated('remote-cloud');
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(triggers).toHaveLength(beforeCount);

      // Local mutation MUST trigger push.
      emitLibraryMutated('local');
      await vi.waitFor(() => {
        expect(triggers[triggers.length - 1]).toBe('mutation');
      });
    } finally {
      dispose();
    }
  });

  it('does not trigger remote sync when autoSync toggle is turned off', async () => {
    await seedGitSyncConfig(false);
    const triggers: RemoteAutoSyncReason[] = [];
    const dispose = initRemoteAutoSync('window', {
      pullCooldownMs: 0,
      pollIntervalMs: 0,
      trigger: reason => { triggers.push(reason); },
    });

    try {
      emitLibraryMutated('local');
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(triggers).toEqual([]);
      expect(await hasRemoteSyncPending()).toBe(true);
      expect(await runRemoteAutoSyncIfReady('auto', createMemoryRemoteStore())).toBeUndefined();
    } finally {
      dispose();
    }
  });

  it('uses GitHub ETag / If-None-Match 304 caching in peekRevision for zero-quota foreground polling', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ object: { sha: 'sha-v1' } }), {
        status: 200,
        headers: { ETag: '"etag-v1"' },
      }))
      .mockResolvedValueOnce(new Response(null, { status: 304 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ object: { sha: 'sha-v2' } }), {
        status: 200,
        headers: { ETag: '"etag-v2"' },
      }));
    vi.stubGlobal('fetch', fetchMock);

    const store1 = createGitBlobStore({
      provider: 'github',
      owner: 'nodelan',
      repo: 'dotmark-sync',
      branch: 'main',
      token: 'github_pat_test',
    });
    expect(await store1.peekRevision('dotmark-board-state.json')).toBe('sha-v1');

    // Fresh store instance (like across Service Worker sync runs) reuses cached ETag and handles 304.
    const store2 = createGitBlobStore({
      provider: 'github',
      owner: 'nodelan',
      repo: 'dotmark-sync',
      branch: 'main',
      token: 'github_pat_test',
    });
    expect(await store2.peekRevision('dotmark-board-state.json')).toBe('sha-v1');
    const secondHeaders = fetchMock.mock.calls[1]![1]!.headers as Headers;
    expect(secondHeaders.get('If-None-Match')).toBe('"etag-v1"');

    // When remote advances, 200 updates cached SHA and ETag.
    expect(await store2.peekRevision('dotmark-board-state.json')).toBe('sha-v2');
  });

  it('skips redundant GitHub commit/tree/blob downloads and duplicate get-commit on fast-path push', async () => {
    const urlsCalled: string[] = [];
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      const method = init?.method ?? 'GET';
      const u = String(url);
      urlsCalled.push(`${method} ${u.replace('https://api.github.com/repos/nodelan/dotmark-sync', '')}`);

      if (method === 'GET' && u.endsWith('/git/ref/heads/main')) {
        const inm = (init?.headers as Headers | undefined)?.get?.('If-None-Match');
        if (inm === '"etag-c1"') return new Response(null, { status: 304 });
        return new Response(JSON.stringify({ object: { sha: 'c1' } }), {
          status: 200,
          headers: { ETag: '"etag-c1"' },
        });
      }
      if (method === 'GET' && u.endsWith('/git/commits/c1')) {
        return new Response(JSON.stringify({ tree: { sha: 't1' } }), { status: 200 });
      }
      if (method === 'GET' && u.endsWith('/git/trees/t1?recursive=1')) {
        return new Response(JSON.stringify({
          tree: [
            { path: 'dotmark/dotmark-board-state.json', type: 'blob', sha: 'b1' },
            { path: 'dotmark/dotmark-bookmarks-state.json', type: 'blob', sha: 'bm1' },
          ],
        }), { status: 200 });
      }
      if (method === 'GET' && u.endsWith('/git/blobs/b1')) {
        return new Response(JSON.stringify({ encoding: 'utf-8', content: '{"v":1}' }), { status: 200 });
      }
      if (method === 'POST' && u.endsWith('/git/blobs')) {
        return new Response(JSON.stringify({ sha: 'b2' }), { status: 201 });
      }
      if (method === 'POST' && u.endsWith('/git/trees')) {
        return new Response(JSON.stringify({ sha: 't2' }), { status: 201 });
      }
      if (method === 'POST' && u.endsWith('/git/commits')) {
        return new Response(JSON.stringify({ sha: 'c2' }), { status: 201 });
      }
      if (method === 'PATCH' && u.endsWith('/git/refs/heads/main')) {
        return new Response(JSON.stringify({ object: { sha: 'c2' } }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const store = createGitBlobStore({
      provider: 'github',
      owner: 'nodelan',
      repo: 'dotmark-sync',
      branch: 'main',
      pathPrefix: 'dotmark',
      token: 'github_pat_fast',
    });

    // Cold read: 4 requests (ref -> commit -> tree -> blob).
    expect(await store.read('dotmark-board-state.json')).toEqual({ rev: 'c1', content: '{"v":1}' });
    expect(urlsCalled).toHaveLength(4);

    // Warm read on same commit: ONLY 1 ref check (304), 0 commit/tree/blob fetches!
    urlsCalled.length = 0;
    expect(await store.read('dotmark-board-state.json')).toEqual({ rev: 'c1', content: '{"v":1}' });
    expect(urlsCalled).toEqual(['GET /git/ref/heads/main']);

    // Fast-path write: skips duplicate GET /git/commits/c1 because tree t1 is already cached!
    urlsCalled.length = 0;
    expect(await store.write('dotmark-board-state.json', '{"v":2}', 'c1')).toEqual({ ok: true, newRev: 'c2' });
    expect(urlsCalled).toEqual([
      'POST /git/blobs',
      'POST /git/trees',
      'POST /git/commits',
      'PATCH /git/refs/heads/main',
    ]);
  });

  it('compresses large remote board snapshots with gzip and round-trips losslessly across browsers', async () => {
    const sharedRemote = createMemoryRemoteStore();
    await seedGitSyncConfig(true);

    // Seed enough cards to exceed the 16 KB plain gzip threshold.
    const longSummary = 'DotMark sync performance benchmark summary with repeated structure. '.repeat(12);
    for (let i = 0; i < 30; i += 1) {
      await savePage({
        url: `https://example.com/article-${i}`,
        title: `Article ${i}`,
        summary: longSummary,
        siteName: 'Example',
        coverUrl: '',
        faviconUrl: '',
      });
    }

    const push = await runRemoteSync('git', { mode: 'merge', source: 'manual', storeOverride: sharedRemote });
    expect(push.status).toBe('synced');
    expect(push.boardPushed).toBe(true);

    const storedPayload = sharedRemote.files.get(REMOTE_BOARD_STATE_FILENAME)!.content;
    const envelope = JSON.parse(storedPayload) as { format?: string; alg?: string; data?: string };
    expect(envelope.format).toBe('dotmark-gzip');
    expect(envelope.alg).toBe('gzip');
    // Compressed payload must be drastically smaller than raw ~25+ KB JSON.
    expect(storedPayload.length).toBeLessThan(8_000);

    // Fresh Browser B pulls and transparently decompresses all 30 items.
    await clearAllDb();
    await seedGitSyncConfig(true);
    const pull = await runRemoteSync('git', { mode: 'merge', source: 'manual', storeOverride: sharedRemote });
    expect(pull.status).toBe('synced');
    expect(pull.boardPulled).toBeGreaterThanOrEqual(30);
    const restored = await recentPages();
    expect(restored).toHaveLength(30);
    expect(restored.some(item => item.url === 'https://example.com/article-29')).toBe(true);
  });

  it('uses zero-body HEAD on GitLab, ETag 304 on Gitea, and backs off on 429/403 rate limits', async () => {
    // 1. GitLab HEAD zero-body peekRevision
    const glFetch = vi.fn<typeof fetch>(async (_url, init) => {
      expect(init?.method).toBe('HEAD');
      return new Response(null, {
        status: 200,
        headers: { 'X-Gitlab-Last-Commit-Id': 'gl-head-sha-9' },
      });
    });
    vi.stubGlobal('fetch', glFetch);
    const glStore = createGitBlobStore({
      provider: 'gitlab',
      owner: 'team',
      repo: 'dotmark',
      branch: 'main',
      token: 'glpat-test',
    });
    expect(await glStore.peekRevision('dotmark-board-state.json')).toBe('gl-head-sha-9');
    expect(glFetch).toHaveBeenCalledTimes(1);

    // 2. Gitea ETag 304 peekRevision
    const giteaFetch = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ sha: 'gt-sha-1' }), {
        status: 200,
        headers: { ETag: '"gt-etag-1"' },
      }))
      .mockResolvedValueOnce(new Response(null, { status: 304 }));
    vi.stubGlobal('fetch', giteaFetch);
    const giteaStore = createGitBlobStore({
      provider: 'gitea',
      apiBaseUrl: 'https://git.local/api/v1',
      owner: 'team',
      repo: 'dotmark',
      branch: 'main',
      token: 'gt-tok',
    });
    expect(await giteaStore.peekRevision('dotmark-board-state.json')).toBe('gt-sha-1');
    expect(await giteaStore.peekRevision('dotmark-board-state.json')).toBe('gt-sha-1');
    expect((giteaFetch.mock.calls[1]![1]!.headers as Headers).get('If-None-Match')).toBe('"gt-etag-1"');

    // 3. GitHub 403 secondary rate limit with Retry-After records backoff instead of AUTH_FAILED
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => new Response(
      JSON.stringify({ message: 'You have exceeded a secondary rate limit' }),
      { status: 403, headers: { 'Retry-After': '45' } },
    )));
    const ghStore = createGitBlobStore({
      provider: 'github',
      owner: 'nodelan',
      repo: 'dotmark-sync',
      branch: 'main',
      token: 'github_pat_test',
    });
    await expect(ghStore.peekRevision('dotmark-board-state.json')).rejects.toThrow('RATE_LIMITED');
    expect(getGitRateLimitUntil('github', 'https://api.github.com', 'nodelan', 'dotmark-sync'))
      .toBeGreaterThan(Date.now() + 30_000);
  });
});
