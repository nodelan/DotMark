import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  allWebOrigins,
  allWebSitesPermission,
  hasAllSitePermissions,
  requestAllSitePermissions,
  shouldRequestSiteAccess,
  type SiteAccessOptions,
} from '../src/ui/site-permissions';

const baseOptions: SiteAccessOptions = {
  allSitesGranted: false,
  hasCover: false,
  coverEdited: false,
  canReadPage: false,
  previewCoverUrl: '',
  hasMetadata: true,
  needsCover: false,
  hasWebUrl: true,
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('site permissions helpers', () => {
  it('defines all-sites HTTP and HTTPS origin patterns', () => {
    expect(allWebOrigins).toEqual(['http://*/*', 'https://*/*']);
    expect(allWebSitesPermission).toEqual({ origins: ['http://*/*', 'https://*/*'] });
  });

  it('checks whether all-sites permissions are already granted', async () => {
    const contains = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    vi.stubGlobal('chrome', { permissions: { contains } });

    await expect(hasAllSitePermissions()).resolves.toBe(true);
    await expect(hasAllSitePermissions()).resolves.toBe(false);
    expect(contains).toHaveBeenNthCalledWith(1, allWebSitesPermission);
    expect(contains).toHaveBeenNthCalledWith(2, allWebSitesPermission);
  });

  it('returns false when checking permissions rejects or throws', async () => {
    vi.stubGlobal('chrome', {
      permissions: { contains: vi.fn().mockRejectedValue(new Error('unavailable')) },
    });
    await expect(hasAllSitePermissions()).resolves.toBe(false);

    vi.stubGlobal('chrome', {
      permissions: { contains: vi.fn(() => { throw new Error('sync error'); }) },
    });
    await expect(hasAllSitePermissions()).resolves.toBe(false);
  });

  it('requests all-sites permissions synchronously inside the caller turn', async () => {
    let calledSynchronously = false;
    const request = vi.fn(() => {
      calledSynchronously = true;
      return Promise.resolve(true);
    });
    vi.stubGlobal('chrome', { permissions: { request } });

    const pending = requestAllSitePermissions();
    expect(calledSynchronously).toBe(true);
    expect(request).toHaveBeenCalledWith(allWebSitesPermission);
    await expect(pending).resolves.toBe(true);
  });

  it('returns false when requesting permissions is denied, rejects, or throws', async () => {
    vi.stubGlobal('chrome', {
      permissions: { request: vi.fn().mockResolvedValue(false) },
    });
    await expect(requestAllSitePermissions()).resolves.toBe(false);

    vi.stubGlobal('chrome', {
      permissions: { request: vi.fn().mockRejectedValue(new Error('gesture expired')) },
    });
    await expect(requestAllSitePermissions()).resolves.toBe(false);

    vi.stubGlobal('chrome', {
      permissions: { request: vi.fn(() => { throw new Error('no api'); }) },
    });
    await expect(requestAllSitePermissions()).resolves.toBe(false);
  });
});

describe('shouldRequestSiteAccess', () => {
  it('returns true when site access is needed to read a web page cover', () => {
    expect(shouldRequestSiteAccess(baseOptions)).toBe(true);
  });

  it('returns true when repairing a missing cover even before preview metadata arrives', () => {
    expect(shouldRequestSiteAccess({ ...baseOptions, hasMetadata: false, needsCover: true })).toBe(true);
  });

  it('skips requesting permission when all-sites access is already granted', () => {
    expect(shouldRequestSiteAccess({ ...baseOptions, allSitesGranted: true })).toBe(false);
  });

  it('skips requesting permission when there is no web URL', () => {
    expect(shouldRequestSiteAccess({ ...baseOptions, hasWebUrl: false })).toBe(false);
  });

  it('skips requesting permission when a cover already exists or was manually edited', () => {
    expect(shouldRequestSiteAccess({ ...baseOptions, hasCover: true })).toBe(false);
    expect(shouldRequestSiteAccess({ ...baseOptions, coverEdited: true })).toBe(false);
  });

  it('skips requesting permission when the page is already readable or preview found a cover', () => {
    expect(shouldRequestSiteAccess({ ...baseOptions, canReadPage: true })).toBe(false);
    expect(shouldRequestSiteAccess({ ...baseOptions, previewCoverUrl: 'https://example.com/cover.png' })).toBe(false);
  });

  it('skips requesting permission while preview metadata is still pending and no cover repair is needed', () => {
    expect(shouldRequestSiteAccess({ ...baseOptions, hasMetadata: false, needsCover: false })).toBe(false);
  });
});
