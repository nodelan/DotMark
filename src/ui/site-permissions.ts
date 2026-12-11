export const allWebOrigins = ['http://*/*', 'https://*/*'] as const;

export const allWebSitesPermission: chrome.permissions.Permissions = {
  origins: [...allWebOrigins],
};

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

export async function removeAllSitePermissions(): Promise<boolean> {
  try {
    return await chrome.permissions.remove(allWebSitesPermission);
  } catch {
    return false;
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
