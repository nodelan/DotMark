import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { db } from '../src/core/db/database';
import { listDiagnostics, setLocalHandle } from '../src/core/db/library';
import {
  applyReadyStoreUpdate, checkStoreUpdate, CHROME_STORE_EXTENSION_ID, CHROME_WEB_STORE_URL,
  clearAvailableUpdate, compareVersions, detectAvailableUpdate, EDGE_ADDONS_STORE_URL,
  EDGE_STORE_EXTENSION_ID, getAvailableUpdate, GITHUB_RELEASES_URL, normalizeVersionTag, parseCrxUpdateXmlVersion,
  recordStoreUpdateAvailable, resolveDistributionChannel, resolveDistributionChannelSync, resolveStoreTarget,
  STORE_UPDATE_COOLDOWN_MS,
} from '../src/core/update';

afterEach(async () => {
  await Promise.all([db.localHandles.clear(), db.diagnostics.clear()]);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Chrome Web Store & Microsoft Edge Add-ons online update logic', () => {
  it('compares semantic versions numerically and normalizes 4-part CRX versions', () => {
    expect(compareVersions('1.4.11', '1.4.10')).toBe(1);
    expect(compareVersions('1.4.10', '1.4.9')).toBe(1);
    expect(compareVersions('1.4.3', '1.4.3')).toBe(0);
    expect(compareVersions('1.4.2', '1.4.3')).toBe(-1);
    expect(compareVersions('2.0.0-beta.1', '1.9.99')).toBe(1);
    expect(normalizeVersionTag('v1.4.3.0')).toBe('1.4.3');
    expect(normalizeVersionTag('1.4.3.2')).toBe('1.4.3.2');
  });

  it('resolves Chrome vs Edge store target from build flag, extension id, and user agent', async () => {
    expect(resolveStoreTarget({ isEdgeBuild: true, extensionId: CHROME_STORE_EXTENSION_ID, userAgent: 'Chrome/131' })).toBe('edge');
    expect(resolveStoreTarget({ isEdgeBuild: false, extensionId: EDGE_STORE_EXTENSION_ID, userAgent: 'Chrome/131' })).toBe('edge');
    expect(resolveStoreTarget({ isEdgeBuild: false, extensionId: CHROME_STORE_EXTENSION_ID, userAgent: 'Edg/131' })).toBe('chrome');
    expect(resolveStoreTarget({ isEdgeBuild: false, extensionId: 'custom-unpacked-id', userAgent: 'Mozilla/5.0 Edg/131.0' })).toBe('edge');
    expect(resolveStoreTarget({ isEdgeBuild: false, extensionId: 'custom-unpacked-id', userAgent: 'Mozilla/5.0 Chrome/131.0' })).toBe('chrome');
    expect(resolveDistributionChannelSync({ extensionId: CHROME_STORE_EXTENSION_ID, installType: 'normal' })).toBe('chrome');
    expect(resolveDistributionChannelSync({ extensionId: EDGE_STORE_EXTENSION_ID, installType: 'normal' })).toBe('edge');
    expect(resolveDistributionChannelSync({ extensionId: CHROME_STORE_EXTENSION_ID, installType: 'development' })).toBe('github');
    expect(resolveDistributionChannelSync({ extensionId: 'unpacked-local-id', installType: 'normal' })).toBe('github');
    expect(await resolveDistributionChannel({
      extensionId: 'unpacked-local-id',
      getSelf: async () => ({ installType: 'development' }),
    })).toBe('github');
  });

  it('checks GitHub Releases for Community edition builds and returns direct release URL', async () => {
    const releaseUrl = 'https://github.com/nodelan/DotMark/releases/tag/v1.5.0';
    const githubNewFetch = vi.fn(async () => new Response(JSON.stringify({
      tag_name: 'v1.5.0',
      html_url: releaseUrl,
    }), { status: 200 })) as unknown as typeof fetch;

    expect(await checkStoreUpdate({
      store: 'github',
      runningVersion: '1.4.14',
      fetchImpl: githubNewFetch,
    })).toEqual({
      status: 'store_update_available',
      store: 'github',
      currentVersion: '1.4.14',
      latestVersion: '1.5.0',
      storeUrl: releaseUrl,
      readyToReload: false,
    });
    expect(await getAvailableUpdate({ runningVersion: '1.4.14' })).toMatchObject({
      store: 'github',
      nextVersion: '1.5.0',
      storeUrl: releaseUrl,
      readyToReload: false,
    });

    const githubSameFetch = vi.fn(async () => new Response(JSON.stringify({
      tag_name: 'v1.4.14',
      html_url: 'https://github.com/nodelan/DotMark/releases/tag/v1.4.14',
    }), { status: 200 })) as unknown as typeof fetch;
    expect(await checkStoreUpdate({
      store: 'github',
      runningVersion: '1.4.14',
      fetchImpl: githubSameFetch,
    })).toMatchObject({ status: 'store_current', store: 'github', latestVersion: '1.4.14' });

    const githubOlderFetch = vi.fn(async () => new Response(JSON.stringify({
      tag_name: 'v1.4.11',
      html_url: 'https://github.com/nodelan/DotMark/releases/tag/v1.4.11',
    }), { status: 200 })) as unknown as typeof fetch;
    expect(await checkStoreUpdate({
      store: 'github',
      runningVersion: '1.4.14',
      fetchImpl: githubOlderFetch,
    })).toMatchObject({ status: 'store_ahead', store: 'github', latestVersion: '1.4.11' });

    const githubThrottledFetch = vi.fn(async () => new Response(null, { status: 403 })) as unknown as typeof fetch;
    expect(await checkStoreUpdate({
      store: 'github',
      runningVersion: '1.4.14',
      fetchImpl: githubThrottledFetch,
    })).toEqual({
      status: 'store_throttled',
      store: 'github',
      currentVersion: '1.4.14',
      storeUrl: GITHUB_RELEASES_URL,
    });
  });

  it('parses Chromium and Edge CRX update XML responses accurately', () => {
    expect(parseCrxUpdateXmlVersion(
      '<?xml version="1.0"?><gupdate><app appid="pnmeamdighlfhppaalkgcmaipllojfnc" status="ok"><updatecheck status="ok" version="1.4.3.0" /></app></gupdate>',
    )).toEqual({ status: 'ok', version: '1.4.3' });
    expect(parseCrxUpdateXmlVersion(
      '<?xml version="1.0"?><gupdate><app appid="ajhaedglpjkkmmfdmkejljnpdiippohi" status="error-unknownApplication"/></gupdate>',
    )).toEqual({ status: 'not_published' });
    expect(parseCrxUpdateXmlVersion('<gupdate><app status="ok"><updatecheck status="noupdate"/></app></gupdate>'))
      .toEqual({ status: 'not_published' });
    expect(parseCrxUpdateXmlVersion('invalid-xml')).toEqual({ status: 'failed' });
  });

  it('checks Microsoft Edge Add-ons via native requestUpdateCheck and Edge store API / XML fallback', async () => {
    // 1. Native Edge store update available.
    const nativeAvailable = await checkStoreUpdate({
      store: 'edge',
      runningVersion: '1.4.3',
      requestUpdateCheck: async () => ({ status: 'update_available', version: '1.4.11' }),
    });
    expect(nativeAvailable).toEqual({
      status: 'store_update_available',
      store: 'edge',
      currentVersion: '1.4.3',
      latestVersion: '1.4.11',
      storeUrl: EDGE_ADDONS_STORE_URL,
      readyToReload: false,
    });
    expect(await getAvailableUpdate({ runningVersion: '1.4.3' })).toMatchObject({
      store: 'edge',
      nextVersion: '1.4.11',
      storeUrl: EDGE_ADDONS_STORE_URL,
      readyToReload: false,
    });

    // 2. Edge public JSON API detects newer version when native check returns no_update or throws.
    await clearAvailableUpdate();
    const edgeJsonFetch = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('getproductdetailsbycrxid')) {
        return new Response(JSON.stringify({ crxId: EDGE_STORE_EXTENSION_ID, version: '1.5.0' }), { status: 200 });
      }
      return new Response(null, { status: 404 });
    }) as unknown as typeof fetch;
    expect(await checkStoreUpdate({
      store: 'edge',
      runningVersion: '1.4.11',
      requestUpdateCheck: async () => { throw new Error('unpacked'); },
      fetchImpl: edgeJsonFetch,
    })).toEqual({
      status: 'store_update_available',
      store: 'edge',
      currentVersion: '1.4.11',
      latestVersion: '1.5.0',
      storeUrl: EDGE_ADDONS_STORE_URL,
      readyToReload: false,
    });

    // 3. Edge JSON matches running version -> store_current; ahead -> store_ahead.
    await clearAvailableUpdate();
    const edgeCurrentFetch = vi.fn(async () => new Response(JSON.stringify({ version: '1.4.3' }), { status: 200 })) as unknown as typeof fetch;
    expect(await checkStoreUpdate({
      store: 'edge',
      runningVersion: '1.4.3',
      requestUpdateCheck: async () => ({ status: 'no_update' }),
      fetchImpl: edgeCurrentFetch,
    })).toEqual({
      status: 'store_current',
      store: 'edge',
      currentVersion: '1.4.3',
      latestVersion: '1.4.3',
      storeUrl: EDGE_ADDONS_STORE_URL,
    });

    expect(await checkStoreUpdate({
      store: 'edge',
      runningVersion: '1.4.11',
      requestUpdateCheck: async () => ({ status: 'no_update' }),
      fetchImpl: edgeCurrentFetch,
    })).toEqual({
      status: 'store_ahead',
      store: 'edge',
      currentVersion: '1.4.11',
      latestVersion: '1.4.3',
      storeUrl: EDGE_ADDONS_STORE_URL,
    });

    // 4. Falls back to Edge CRX XML when JSON details endpoint fails.
    const edgeXmlFallbackFetch = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('getproductdetailsbycrxid')) return new Response(null, { status: 500 });
      return new Response(
        '<gupdate><app appid="pnmeamdighlfhppaalkgcmaipllojfnc" status="ok"><updatecheck status="ok" version="1.5.2.0" /></app></gupdate>',
        { status: 200 },
      );
    }) as unknown as typeof fetch;
    expect(await checkStoreUpdate({
      store: 'edge',
      runningVersion: '1.4.11',
      requestUpdateCheck: async () => { throw new Error('unpacked'); },
      fetchImpl: edgeXmlFallbackFetch,
    })).toEqual({
      status: 'store_update_available',
      store: 'edge',
      currentVersion: '1.4.11',
      latestVersion: '1.5.2',
      storeUrl: EDGE_ADDONS_STORE_URL,
      readyToReload: false,
    });
  });

  it('checks Chrome Web Store via native requestUpdateCheck and CRX XML endpoint, handling unpublished and throttled states', async () => {
    const chromeAvailableFetch = vi.fn(async () => new Response(
      '<gupdate><app appid="ajhaedglpjkkmmfdmkejljnpdiippohi" status="ok"><updatecheck status="ok" version="1.5.0" /></app></gupdate>',
      { status: 200 },
    )) as unknown as typeof fetch;
    // When native requestUpdateCheck confirms no_update, skip redundant non-CORS CRX XML fetch.
    expect(await checkStoreUpdate({
      store: 'chrome',
      runningVersion: '1.4.11',
      requestUpdateCheck: async () => ({ status: 'no_update' }),
      fetchImpl: chromeAvailableFetch,
    })).toEqual({
      status: 'store_current',
      store: 'chrome',
      currentVersion: '1.4.11',
      storeUrl: CHROME_WEB_STORE_URL,
    });
    expect(chromeAvailableFetch).not.toHaveBeenCalled();

    // When native requestUpdateCheck is unavailable/throws, fall back to CRX XML endpoint.
    expect(await checkStoreUpdate({
      store: 'chrome',
      runningVersion: '1.4.11',
      requestUpdateCheck: async () => { throw new Error('unpacked'); },
      fetchImpl: chromeAvailableFetch,
    })).toEqual({
      status: 'store_update_available',
      store: 'chrome',
      currentVersion: '1.4.11',
      latestVersion: '1.5.0',
      storeUrl: CHROME_WEB_STORE_URL,
      readyToReload: false,
    });
    expect(chromeAvailableFetch).toHaveBeenCalledTimes(1);

    // Unpublished Chrome listing without native confirmation -> store_unavailable.
    await clearAvailableUpdate();
    const unknownAppFetch = vi.fn(async () => new Response(
      '<gupdate><app appid="ajhaedglpjkkmmfdmkejljnpdiippohi" status="error-unknownApplication" /></gupdate>',
      { status: 200 },
    )) as unknown as typeof fetch;
    expect(await checkStoreUpdate({
      store: 'chrome',
      runningVersion: '1.4.11',
      requestUpdateCheck: async () => { throw new Error('unpacked'); },
      fetchImpl: unknownAppFetch,
    })).toEqual({
      status: 'store_unavailable',
      store: 'chrome',
      currentVersion: '1.4.11',
      storeUrl: CHROME_WEB_STORE_URL,
    });

    // Throttled native check + offline public check -> store_throttled.
    const offlineFetch = vi.fn(async () => { throw new Error('offline'); }) as unknown as typeof fetch;
    expect(await checkStoreUpdate({
      store: 'chrome',
      runningVersion: '1.4.11',
      requestUpdateCheck: async () => ({ status: 'throttled' }),
      fetchImpl: offlineFetch,
    })).toEqual({
      status: 'store_throttled',
      store: 'chrome',
      currentVersion: '1.4.11',
      storeUrl: CHROME_WEB_STORE_URL,
    });
  });

  it('tracks ready-to-reload store updates, applies reload cleanly, and clears legacy local handles', async () => {
    const start = 1_700_000_000_000;
    await setLocalHandle('update-channel', 'local');

    await recordStoreUpdateAvailable('1.5.0', {
      store: 'chrome',
      runningVersion: '1.4.11',
      now: start,
      readyToReload: true,
    });

    const checked = await checkStoreUpdate({ store: 'chrome', runningVersion: '1.4.11' });
    expect(checked).toEqual({
      status: 'store_update_available',
      store: 'chrome',
      currentVersion: '1.4.11',
      latestVersion: '1.5.0',
      storeUrl: CHROME_WEB_STORE_URL,
      readyToReload: true,
    });

    const reload = vi.fn();
    await applyReadyStoreUpdate({ reload });
    expect(reload).toHaveBeenCalledTimes(1);
    expect(await getAvailableUpdate({ runningVersion: '1.4.11' })).toBeNull();
    expect(await db.localHandles.get('update-channel')).toBeUndefined();

    const events = await listDiagnostics();
    expect(events.map(e => `${e.event}:${e.detail}`)).toContain('update:store-reloading');
  });

  it('respects cooldown for passive background store checks and skips development installs', async () => {
    const start = 1_700_000_000_000;
    const requestUpdateCheck = vi.fn(async () => ({ status: 'no_update' as const }));

    // Unpacked development builds do not trigger passive store checks.
    expect(await detectAvailableUpdate({
      store: 'chrome',
      runningVersion: '1.4.11',
      now: start,
      getSelf: async () => ({ installType: 'development' }),
      requestUpdateCheck,
    })).toBeNull();
    expect(requestUpdateCheck).not.toHaveBeenCalled();

    // Normal store install respects 6h cooldown.
    expect(await detectAvailableUpdate({
      store: 'chrome',
      runningVersion: '1.4.11',
      now: start,
      getSelf: async () => ({ installType: 'normal' }),
      requestUpdateCheck,
    })).toBeNull();
    expect(requestUpdateCheck).toHaveBeenCalledTimes(1);

    expect(await detectAvailableUpdate({
      store: 'chrome',
      runningVersion: '1.4.11',
      now: start + STORE_UPDATE_COOLDOWN_MS - 1_000,
      getSelf: async () => ({ installType: 'normal' }),
      requestUpdateCheck,
    })).toBeNull();
    expect(requestUpdateCheck).toHaveBeenCalledTimes(1);

    requestUpdateCheck.mockResolvedValueOnce({ status: 'update_available', version: '1.5.0' } as never);
    const detected = await detectAvailableUpdate({
      store: 'chrome',
      runningVersion: '1.4.11',
      now: start + STORE_UPDATE_COOLDOWN_MS + 1_000,
      getSelf: async () => ({ installType: 'normal' }),
      requestUpdateCheck,
    });
    expect(detected).toMatchObject({
      store: 'chrome',
      nextVersion: '1.5.0',
      storeUrl: CHROME_WEB_STORE_URL,
      readyToReload: false,
    });
  });
});
