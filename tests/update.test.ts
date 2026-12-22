import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { db } from '../src/core/db/database';
import { listDiagnostics } from '../src/core/db/library';
import {
  checkLocalDiskUpdate, checkOnlineGitHubUpdate, CLOUD_UPDATE_COOLDOWN_MS, compareVersions, consumeLocalHotUpgradeResult,
  detectAvailableUpdate, finalizePendingLocalHotUpgrade, getAvailableUpdate, HOT_UPGRADE_PENDING_TTL_MS,
  loadUpdateChannel, recordCloudUpdateAvailable, resolveDefaultUpdateChannel, setUpdateChannel, triggerLocalHotUpgrade,
} from '../src/core/update';

afterEach(async () => {
  await Promise.all([db.localHandles.clear(), db.diagnostics.clear()]);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function mockJsonFetch(routes: Record<string, unknown | Error>) {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    const key = Object.keys(routes).find(route => url.endsWith(route));
    if (!key) return new Response(null, { status: 404 });
    const value = routes[key];
    if (value instanceof Error) throw value;
    return new Response(JSON.stringify(value), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;
}

describe('local and cloud update channel logic', () => {
  it('compares semantic versions numerically', () => {
    expect(compareVersions('0.1.37', '0.1.36')).toBe(1);
    expect(compareVersions('0.1.10', '0.1.9')).toBe(1);
    expect(compareVersions('0.1.37', '0.1.37')).toBe(0);
    expect(compareVersions('0.1.36', '0.1.37')).toBe(-1);
    expect(compareVersions('0.2.0-beta.1', '0.1.99')).toBe(1);
  });

  it('defaults development builds to local channel and normal builds to cloud, honoring saved overrides', async () => {
    expect(resolveDefaultUpdateChannel('development')).toBe('local');
    expect(resolveDefaultUpdateChannel('normal')).toBe('cloud');

    expect(await loadUpdateChannel(async () => ({ installType: 'development' }))).toBe('local');
    expect(await loadUpdateChannel(async () => ({ installType: 'normal' }))).toBe('cloud');

    await setUpdateChannel('cloud');
    expect(await loadUpdateChannel(async () => ({ installType: 'development' }))).toBe('cloud');

    await setUpdateChannel('local');
    expect(await loadUpdateChannel(async () => ({ installType: 'normal' }))).toBe('local');
  });

  it('detects disk version upgrades, same-version rebuilds, up-to-date state, and unsupported installs', async () => {
    const getURL = (path: string) => `chrome-extension://dotmark-test/${path}`;

    expect(await checkLocalDiskUpdate({
      runningVersion: '0.1.37',
      runningBuildId: 'build-a',
      getURL,
      getSelf: async () => ({ installType: 'normal' }),
      fetchImpl: mockJsonFetch({ 'manifest.json': { version: '0.1.38' } }),
    })).toEqual({ status: 'local_unsupported' });

    expect(await checkLocalDiskUpdate({
      runningVersion: '0.1.37',
      runningBuildId: 'build-a',
      getURL,
      getSelf: async () => ({ installType: 'development' }),
      fetchImpl: mockJsonFetch({
        'manifest.json': { version: '0.1.38' },
        'build-meta.json': { version: '0.1.38', buildId: 'build-b' },
      }),
    })).toEqual({
      status: 'local_available',
      currentVersion: '0.1.37',
      nextVersion: '0.1.38',
      nextBuildId: 'build-b',
      kind: 'version',
    });

    expect(await checkLocalDiskUpdate({
      runningVersion: '0.1.37',
      runningBuildId: 'build-a',
      getURL,
      getSelf: async () => ({ installType: 'development' }),
      fetchImpl: mockJsonFetch({
        'manifest.json': { version: '0.1.37' },
        'build-meta.json': { version: '0.1.37', buildId: 'build-b' },
      }),
    })).toEqual({
      status: 'local_available',
      currentVersion: '0.1.37',
      nextVersion: '0.1.37',
      nextBuildId: 'build-b',
      kind: 'rebuild',
    });

    expect(await checkLocalDiskUpdate({
      runningVersion: '0.1.37',
      runningBuildId: 'build-a',
      getURL,
      getSelf: async () => ({ installType: 'development' }),
      fetchImpl: mockJsonFetch({
        'manifest.json': { version: '0.1.37' },
        'build-meta.json': { version: '0.1.37', buildId: 'build-a' },
      }),
    })).toEqual({ status: 'local_current', currentVersion: '0.1.37' });

    expect(await checkLocalDiskUpdate({
      runningVersion: '0.1.37',
      runningBuildId: 'build-a',
      getURL,
      getSelf: async () => ({ installType: 'development' }),
      fetchImpl: mockJsonFetch({ 'manifest.json': new Error('disk read failed') }),
    })).toEqual({ status: 'failed' });
  });

  it('compares running version against GitHub releases and falls back to GitHub tags', async () => {
    // 1. Running version is older than GitHub latest release.
    expect(await checkOnlineGitHubUpdate({
      runningVersion: '0.1.37',
      fetchImpl: mockJsonFetch({
        '/releases/latest': { tag_name: 'v0.2.0', html_url: 'https://github.com/nodelan/DotMark/releases/tag/v0.2.0' },
      }),
    })).toEqual({
      status: 'online_update_available',
      currentVersion: '0.1.37',
      latestVersion: '0.2.0',
      releaseUrl: 'https://github.com/nodelan/DotMark/releases/tag/v0.2.0',
    });

    // 2. Running version matches GitHub latest release.
    expect(await checkOnlineGitHubUpdate({
      runningVersion: '0.2.0',
      fetchImpl: mockJsonFetch({
        '/releases/latest': { tag_name: 'v0.2.0' },
      }),
    })).toEqual({ status: 'online_current', currentVersion: '0.2.0', latestVersion: '0.2.0' });

    // 3. Running version is newer than GitHub latest release.
    expect(await checkOnlineGitHubUpdate({
      runningVersion: '0.2.5',
      fetchImpl: mockJsonFetch({
        '/releases/latest': { tag_name: 'v0.2.0' },
      }),
    })).toEqual({ status: 'online_ahead', currentVersion: '0.2.5', latestVersion: '0.2.0' });

    // 4. Falls back to /tags?per_page=100 when /releases/latest returns 404 and picks highest semver tag.
    expect(await checkOnlineGitHubUpdate({
      runningVersion: '0.1.70',
      fetchImpl: mockJsonFetch({
        '/tags?per_page=100': [{ name: 'v0.1.68' }, { name: 'v0.1.72' }, { name: 'non-semver' }],
      }),
    })).toEqual({
      status: 'online_update_available',
      currentVersion: '0.1.70',
      latestVersion: '0.1.72',
      releaseUrl: 'https://github.com/nodelan/DotMark/releases/tag/v0.1.72',
    });

    // 5. Falls back to raw package.json when GitHub API is rate-limited (403).
    const rateLimitedWithRaw = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/package.json')) {
        return new Response(JSON.stringify({ version: '0.1.75' }), { status: 200 });
      }
      return new Response(null, { status: 403 });
    }) as unknown as typeof fetch;
    expect(await checkOnlineGitHubUpdate({
      runningVersion: '0.1.70',
      fetchImpl: rateLimitedWithRaw,
    })).toEqual({
      status: 'online_update_available',
      currentVersion: '0.1.70',
      latestVersion: '0.1.75',
      releaseUrl: 'https://github.com/nodelan/DotMark',
    });

    // 6. Empty tags without package.json -> online_no_release; all 404 -> online_repo_private; pure 403 -> online_rate_limited; network failure -> failed.
    expect(await checkOnlineGitHubUpdate({
      runningVersion: '0.1.70',
      fetchImpl: mockJsonFetch({ '/tags?per_page=100': [] }),
    })).toEqual({ status: 'online_no_release', currentVersion: '0.1.70' });

    expect(await checkOnlineGitHubUpdate({
      runningVersion: '0.1.70',
      fetchImpl: mockJsonFetch({}),
    })).toEqual({ status: 'online_repo_private', currentVersion: '0.1.70' });

    expect(await checkOnlineGitHubUpdate({
      runningVersion: '0.1.70',
      fetchImpl: vi.fn(async () => new Response(null, { status: 403 })) as unknown as typeof fetch,
    })).toEqual({ status: 'online_rate_limited', currentVersion: '0.1.70' });

    expect(await checkOnlineGitHubUpdate({
      runningVersion: '0.1.70',
      fetchImpl: mockJsonFetch({ '/releases/latest': new Error('offline') }),
    })).toEqual({ status: 'failed' });
  });

  it('persists, finalizes, and consumes local hot-upgrade state once across reload', async () => {
    const reload = vi.fn();
    const start = 1_700_000_000_000;

    await triggerLocalHotUpgrade({
      runningVersion: '0.1.36',
      runningBuildId: 'build-a',
      targetVersion: '0.1.37',
      targetBuildId: 'build-b',
      reopenSettings: true,
      reopenWindowId: 42,
      now: start,
      reload,
    });
    expect(reload).toHaveBeenCalledTimes(1);

    const finalized = await finalizePendingLocalHotUpgrade({
      runningVersion: '0.1.37',
      runningBuildId: 'build-b',
      now: start + 1_500,
    });
    expect(finalized).toEqual({
      reopenSettings: true,
      reopenWindowId: 42,
      result: {
        fromVersion: '0.1.36',
        toVersion: '0.1.37',
        fromBuildId: 'build-a',
        toBuildId: 'build-b',
        upgradedAt: start + 1_500,
        versionChanged: true,
        buildChanged: true,
      },
    });
    // Pending marker was consumed idempotently.
    expect(await finalizePendingLocalHotUpgrade({ runningVersion: '0.1.37', now: start + 2_000 })).toBeNull();

    const consumed = await consumeLocalHotUpgradeResult(start + 2_000);
    expect(consumed).toMatchObject({ fromVersion: '0.1.36', toVersion: '0.1.37', versionChanged: true });
    expect(await consumeLocalHotUpgradeResult(start + 2_500)).toBeNull();

    const events = await listDiagnostics();
    expect(events.map(entry => `${entry.event}:${entry.detail}`)).toContain('update:local-reloading');
    expect(events.map(entry => `${entry.event}:${entry.detail}`)).toContain('update:local-reloaded');

    // Expired pending marker is ignored.
    await triggerLocalHotUpgrade({
      runningVersion: '0.1.37',
      runningBuildId: 'build-b',
      now: start,
      reload,
    });
    expect(await finalizePendingLocalHotUpgrade({
      runningVersion: '0.1.37',
      runningBuildId: 'build-b',
      now: start + HOT_UPGRADE_PENDING_TTL_MS + 1_000,
    })).toBeNull();
  });

  it('detects available updates for sidepanel indicator across local and cloud channels with cooldown and privacy guards', async () => {
    const getURL = (path: string) => `chrome-extension://dotmark-test/${path}`;
    const t0 = 1_700_000_000_000;

    // Local mode: detects new version and persists available update.
    const localFound = await detectAvailableUpdate({
      runningVersion: '0.1.37',
      runningBuildId: 'build-a',
      now: t0,
      getURL,
      getSelf: async () => ({ installType: 'development' }),
      fetchImpl: mockJsonFetch({
        'manifest.json': { version: '0.1.38' },
        'build-meta.json': { version: '0.1.38', buildId: 'build-b' },
      }),
    });
    expect(localFound).toMatchObject({
      channel: 'local',
      kind: 'version',
      nextVersion: '0.1.38',
      readyToReload: true,
    });
    expect(await getAvailableUpdate({ runningVersion: '0.1.37', runningBuildId: 'build-a' })).toEqual(localFound);

    // Local mode up-to-date clears cached update.
    const localCurrent = await detectAvailableUpdate({
      runningVersion: '0.1.37',
      runningBuildId: 'build-a',
      now: t0 + 10_000,
      getURL,
      getSelf: async () => ({ installType: 'development' }),
      fetchImpl: mockJsonFetch({
        'manifest.json': { version: '0.1.37' },
        'build-meta.json': { version: '0.1.37', buildId: 'build-a' },
      }),
    });
    expect(localCurrent).toBeNull();
    expect(await getAvailableUpdate({ runningVersion: '0.1.37', runningBuildId: 'build-a' })).toBeNull();

    // Cloud mode on unpacked development install never calls requestUpdateCheck in background.
    await setUpdateChannel('cloud');
    const requestUpdateCheck = vi.fn().mockResolvedValue({ status: 'update_available', version: '0.2.0' });
    expect(await detectAvailableUpdate({
      runningVersion: '0.1.37',
      now: t0,
      getSelf: async () => ({ installType: 'development' }),
      requestUpdateCheck,
    })).toBeNull();
    expect(requestUpdateCheck).not.toHaveBeenCalled();

    // Cloud mode on store install checks once and honors 6-hour cooldown.
    requestUpdateCheck.mockResolvedValueOnce({ status: 'no_update' });
    expect(await detectAvailableUpdate({
      runningVersion: '0.1.37',
      now: t0,
      getSelf: async () => ({ installType: 'normal' }),
      requestUpdateCheck,
    })).toBeNull();
    expect(requestUpdateCheck).toHaveBeenCalledTimes(1);

    // Within cooldown -> skipped.
    expect(await detectAvailableUpdate({
      runningVersion: '0.1.37',
      now: t0 + 60_000,
      getSelf: async () => ({ installType: 'normal' }),
      requestUpdateCheck,
    })).toBeNull();
    expect(requestUpdateCheck).toHaveBeenCalledTimes(1);

    // After cooldown -> detects cloud update.
    requestUpdateCheck.mockResolvedValueOnce({ status: 'update_available', version: '0.2.0' });
    const cloudFound = await detectAvailableUpdate({
      runningVersion: '0.1.37',
      now: t0 + CLOUD_UPDATE_COOLDOWN_MS + 1_000,
      getSelf: async () => ({ installType: 'normal' }),
      requestUpdateCheck,
    });
    expect(cloudFound).toMatchObject({
      channel: 'cloud',
      kind: 'cloud',
      nextVersion: '0.2.0',
      readyToReload: false,
    });

    // onUpdateAvailable marks cloud update ready to reload immediately.
    const readyCloud = await recordCloudUpdateAvailable('0.2.1', { runningVersion: '0.1.37', now: t0 + 5_000 });
    expect(readyCloud.readyToReload).toBe(true);
    expect(await getAvailableUpdate({ runningVersion: '0.1.37' })).toMatchObject({
      nextVersion: '0.2.1',
      readyToReload: true,
    });
  });
});
