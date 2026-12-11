import { pageOriginPattern, webUrl } from '../core/db/library';

export const allWebOrigins = ['http://*/*', 'https://*/*'] as const;

export const allWebSitesPermission: chrome.permissions.Permissions = {
  origins: [...allWebOrigins],
};

export function originPermissionForUrl(url: string): chrome.permissions.Permissions | undefined {
  const parsed = webUrl(url);
  if (!parsed) return undefined;
  const pattern = pageOriginPattern(parsed.href);
  if (!pattern) return undefined;
  if (parsed.protocol === 'http:') {
    return { origins: [pattern, `https://${parsed.hostname}/*`] };
  }
  return { origins: [pattern] };
}

export function requestOriginPermission(url: string): Promise<boolean> {
  // Call chrome.permissions.request synchronously with no preceding await so Chrome preserves the user gesture.
  const permission = originPermissionForUrl(url);
  if (!permission || typeof chrome === 'undefined' || typeof chrome.permissions?.request !== 'function') {
    return Promise.resolve(false);
  }
  try {
    return chrome.permissions.request(permission).catch(() => false);
  } catch {
    return Promise.resolve(false);
  }
}

export interface SiteAccessOptions {
  allSitesGranted: boolean;
  hasCover: boolean;
  coverEdited: boolean;
  canReadPage: boolean;
  previewCoverUrl: string;
  hasMetadata: boolean;
  needsCover: boolean;
  hasWebUrl: boolean;
}

export async function hasAllSitePermissions(): Promise<boolean> {
  try {
    return await chrome.permissions.contains(allWebSitesPermission);
  } catch {
    return false;
  }
}

export function requestAllSitePermissions(): Promise<boolean> {
  // Call chrome.permissions.request synchronously with no preceding await so Chrome preserves the user gesture.
  try {
    return chrome.permissions.request(allWebSitesPermission).catch(() => false);
  } catch {
    return Promise.resolve(false);
  }
}

export function shouldRequestSiteAccess(options: SiteAccessOptions): boolean {
  if (
    !options.hasWebUrl
    || options.allSitesGranted
    || options.hasCover
    || options.coverEdited
    || options.canReadPage
    || Boolean(options.previewCoverUrl)
    || (!options.hasMetadata && !options.needsCover)
  ) {
    return false;
  }
  return true;
}
