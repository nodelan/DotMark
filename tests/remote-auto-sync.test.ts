import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { emitLibraryMutated } from '../src/core/db/clock';
import { db } from '../src/core/db/database';
import { createProject, recentPages, savePage } from '../src/core/db/library';
import { createGitBlobStore, resetGitStoreCaches } from '../src/core/sync/git-store';
import {
  getRemoteSyncConfig,
  hasRemoteSyncPending,
  initRemoteAutoSync,
  REMOTE_SYNC_POLL_MINUTES,
  resetRemoteAutoSyncState,
  runRemoteAutoSyncIfReady,
  saveGitConfig,
  type RemoteAutoSyncReason,
} from '../src/core/sync/remote-sync';
import type { RemoteBlobStore } from '../src/core/sync/remote-types';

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

async function seedGitSyncConfig(autoSync = true) {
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
}

describe('Remote auto-sync lifecycle (window + safe auto-pair)', () => {
  it('pushes UI-context card saves from Browser A and auto-pulls into Browser B on focus/poll', async () => {
    const sharedRemote = createMemoryRemoteStore();
    expect(REMOTE_SYNC_POLL_MINUTES).toBeLessThanOrEqual(2);

    // Browser A configures Git sync (only saved, not manually synced yet).
    await seedGitSyncConfig(true);
    const triggersA: RemoteAutoSyncReason[] = [];
    const stopA = initRemoteAutoSync('window', {
      enableAutoPull: false,
      trigger: reason => { triggersA.push(reason); },
    });

    try {
      const project = await createProject('Research');
      await savePage(pageMeta('https://example.com/new-card-1', 'New Card 1'), project.id);

      await vi.waitFor(() => {
        expect(triggersA).toContain('mutation');
      });
      expect(await hasRemoteSyncPending()).toBe(true);

      // Background auto-sync safely auto-pairs empty remote and pushes Card 1.
      const pushRes = await runRemoteAutoSyncIfReady('auto', sharedRemote);
      expect(pushRes?.status).toBe('synced');
      expect(pushRes?.boardPushed).toBe(true);
      expect((await getRemoteSyncConfig()).git.connected).toBe(true);
      expect(await hasRemoteSyncPending()).toBe(false);
    } finally {
      stopA();
    }

    // Simulate Browser B: fresh local DB, pasted config & tested connection (connected === false).
    await clearAllDb();
    resetRemoteAutoSyncState();
    await seedGitSyncConfig(true);
    expect((await getRemoteSyncConfig()).git.connected).toBe(false);

    // Browser B opens board/sidepanel -> auto-sync safely pairs (local empty) and pulls Card 1!
    const pullRes1 = await runRemoteAutoSyncIfReady('auto', sharedRemote);
    expect(pullRes1?.status).toBe('synced');
    expect(pullRes1?.boardPulled).toBeGreaterThan(0);
    expect((await getRemoteSyncConfig()).git.connected).toBe(true);

    const itemsInB1 = await recentPages();
    expect(itemsInB1.map(i => i.url)).toContain('https://example.com/new-card-1');

    // Now simulate Browser A saving a SECOND card directly to remote, then Browser B pulls on next auto check.
    const boardBefore = await db.items.toArray();
    const projectInB = (await db.projects.toArray())[0]!;
    await savePage(pageMeta('https://example.com/new-card-2', 'New Card 2'), projectInB.id);
    const pushRes2 = await runRemoteAutoSyncIfReady('auto', sharedRemote);
    expect(pushRes2?.status).toBe('synced');
    expect(pushRes2?.boardPushed).toBe(true);
    expect(boardBefore).toHaveLength(1);

    // Roll Browser B back to only Card 1 (simulating a second browser that hadn't pulled Card 2 yet).
    const allItems = await db.items.toArray();
    const card2 = allItems.find(i => i.url === 'https://example.com/new-card-2')!;
    await db.items.delete(card2.id);
    // Reset Browser B's stored rev to force remote delta detection.
    const cfgRaw = await db.localHandles.get('remote-sync-config');
    const parsedCfg = JSON.parse(cfgRaw!.value as string) as Record<string, Record<string, unknown>>;
    parsedCfg.git!.lastBoardRev = 'rev-1';
    await db.localHandles.put({ id: 'remote-sync-config', value: JSON.stringify(parsedCfg) });

    const pullRes2 = await runRemoteAutoSyncIfReady('auto', sharedRemote);
    expect(pullRes2?.status).toBe('synced');
    expect(pullRes2?.boardPulled).toBeGreaterThan(0);
    expect((await recentPages()).map(i => i.url)).toContain('https://example.com/new-card-2');
  });

  it('does NOT silently auto-merge when unpaired browser and remote both already contain data', async () => {
    const sharedRemote = createMemoryRemoteStore();

    // Seed remote with data from Browser A.
    await seedGitSyncConfig(true);
    await savePage(pageMeta('https://example.com/remote-only', 'Remote Item'));
    await runRemoteAutoSyncIfReady('auto', sharedRemote);

    // Browser B has its OWN local data and has not manually completed initial sync yet.
    await clearAllDb();
    await seedGitSyncConfig(true);
    await savePage(pageMeta('https://example.com/local-only', 'Local Item'));
    expect((await getRemoteSyncConfig()).git.connected).toBe(false);

    const autoRes = await runRemoteAutoSyncIfReady('auto', sharedRemote);
    expect(autoRes?.status).toBe('unchanged');
    expect((await getRemoteSyncConfig()).git.connected).toBe(false);
    expect((await recentPages()).map(i => i.url)).toEqual(['https://example.com/local-only']);
  });

  it('triggers window focus, visibilitychange, and foreground poll with cooldown and honors remote-cloud anti-loop', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    await seedGitSyncConfig(true);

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
});
