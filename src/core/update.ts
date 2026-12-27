import { db } from './db/database';
import {
  deleteLocalHandle, getLocalHandle, logDiagnostic, pageOriginPattern, readJsonLocalHandle, setLocalHandle,
  writeJsonLocalHandle,
} from './db/library';
import { asNumber, asRecord, asString } from './sync/shared';

export type StoreTarget = 'chrome' | 'edge' | 'github';

export interface AvailableUpdateInfo {
  store: StoreTarget;
  currentVersion: string;
  nextVersion?: string;
  storeUrl: string;
  readyToReload: boolean;
  detectedAt: number;
}

export type StoreUpdateCheckResult =
  | { status: 'store_update_available'; store: StoreTarget; currentVersion: string; latestVersion?: string; storeUrl: string; readyToReload: boolean }
  | { status: 'store_current'; store: StoreTarget; currentVersion: string; latestVersion?: string; storeUrl: string }
  | { status: 'store_ahead'; store: StoreTarget; currentVersion: string; latestVersion: string; storeUrl: string }
  | { status: 'store_unavailable'; store: StoreTarget; currentVersion: string; storeUrl: string }
  | { status: 'store_throttled'; store: StoreTarget; currentVersion: string; storeUrl: string }
  | { status: 'failed'; store: StoreTarget; storeUrl: string };

export const CHROME_STORE_EXTENSION_ID = 'ajhaedglpjkkmmfdmkejljnpdiippohi';
export const EDGE_STORE_EXTENSION_ID = 'pnmeamdighlfhppaalkgcmaipllojfnc';

export const CHROME_WEB_STORE_URL = `https://chromewebstore.google.com/detail/dotmark/${CHROME_STORE_EXTENSION_ID}`;
export const EDGE_ADDONS_STORE_URL = `https://microsoftedge.microsoft.com/addons/detail/dotmark/${EDGE_STORE_EXTENSION_ID}`;
export const GITHUB_RELEASES_URL = 'https://github.com/nodelan/DotMark/releases';
export const GITHUB_LATEST_RELEASE_API_URL = 'https://api.github.com/repos/nodelan/DotMark/releases/latest';

export const CHROME_STORE_UPDATE_URL = `https://clients2.google.com/service/update2/crx?response=xml&prod=chromiumcrx&prodchannel=unknown&prodversion=130.0.0.0&acceptformat=crx2,crx3&x=id%3D${CHROME_STORE_EXTENSION_ID}%26v%3D0.0.0.0%26installsource%3Dondemand%26uc`;
export const EDGE_STORE_DETAILS_API_URL = `https://microsoftedge.microsoft.com/addons/getproductdetailsbycrxid/${EDGE_STORE_EXTENSION_ID}`;
export const EDGE_STORE_UPDATE_URL = `https://edge.microsoft.com/extensionwebstorebase/v1/crx?response=xml&x=id%3D${EDGE_STORE_EXTENSION_ID}%26v%3D0.0.0.0%26uc`;

const STORE_CHECK_TIMEOUT_MS = 10_000;
const AVAILABLE_UPDATE_HANDLE_ID = 'available-update';
const STORE_UPDATE_LAST_CHECK_HANDLE_ID = 'cloud-update-last-check';
const LEGACY_LOCAL_HANDLE_IDS = ['update-channel', 'local-hot-upgrade-pending', 'local-hot-upgrade-result'] as const;

export const UPDATE_FOCUS_COOLDOWN_MS = 5_000;
export const STORE_UPDATE_COOLDOWN_MS = 6 * 60 * 60 * 1000;

export interface ResolveStoreOptions {
  isEdgeBuild?: boolean;
  extensionId?: string;
  userAgent?: string;
  installType?: string;
}

interface RunningOptions {
  runningVersion?: string;
}

const manifestVersion = () => chrome.runtime?.getManifest?.()?.version ?? '';

export function resolveStoreTarget(options?: ResolveStoreOptions): 'chrome' | 'edge' {
  const isEdgeBuild = options?.isEdgeBuild ?? Boolean(import.meta.env.EDGE);
  if (isEdgeBuild) return 'edge';
  const extId = options?.extensionId ?? chrome.runtime?.id ?? '';
  if (extId === EDGE_STORE_EXTENSION_ID) return 'edge';
  if (extId === CHROME_STORE_EXTENSION_ID) return 'chrome';
  const ua = options?.userAgent ?? (typeof navigator !== 'undefined' ? navigator.userAgent : '');
  if (/\bEdg\//.test(ua)) return 'edge';
  return 'chrome';
}

export function resolveDistributionChannelSync(options?: ResolveStoreOptions): StoreTarget {
  const installType = options?.installType;
  if (installType === 'development' || installType === 'sideload') return 'github';
  const extId = options?.extensionId ?? chrome.runtime?.id ?? '';
  if (extId === EDGE_STORE_EXTENSION_ID) return 'edge';
  if (extId === CHROME_STORE_EXTENSION_ID) return 'chrome';
  if (extId) return 'github';
  if (installType === 'normal') return resolveStoreTarget(options);
  return 'github';
}

export async function resolveDistributionChannel(options?: ResolveStoreOptions & {
  getSelf?: () => Promise<{ installType?: string }>;
}): Promise<StoreTarget> {
  let installType = options?.installType;
  if (!installType) {
    try {
      const selfInfo = await (options?.getSelf ? options.getSelf() : chrome.management?.getSelf?.());
      installType = selfInfo?.installType;
    } catch { /* Fall back to extensionId / build inspection. */ }
  }
  return resolveDistributionChannelSync({ ...options, installType });
}

export function getStorePageUrl(store: StoreTarget): string {
  if (store === 'edge') return EDGE_ADDONS_STORE_URL;
  if (store === 'chrome') return CHROME_WEB_STORE_URL;
  return GITHUB_RELEASES_URL;
}

function normalizeGitHubReleaseUrl(raw?: string): string {
  const url = raw?.trim() ?? '';
  return url.startsWith('https://github.com/nodelan/DotMark/releases/') ? url : GITHUB_RELEASES_URL;
}

export function normalizeVersionTag(raw: string): string {
  const cleaned = raw.trim().replace(/^[vV]/, '');
  if (!/^\d+(?:\.\d+)+(?:[-+].+)?$/.test(cleaned)) return '';
  // Normalize 4-part Chromium CRX versions like "1.4.3.0" -> "1.4.3" when trailing segment is 0.
  const match = /^(\d+\.\d+\.\d+)\.0$/.exec(cleaned);
  return match ? match[1]! : cleaned;
}

function parseSemver(input: string): { core: number[]; prerelease: string[] } {
  const withoutBuild = input.trim().replace(/^[vV]/, '').split('+')[0] ?? '';
  const dashIndex = withoutBuild.indexOf('-');
  const corePart = dashIndex >= 0 ? withoutBuild.slice(0, dashIndex) : withoutBuild;
  const prePart = dashIndex >= 0 ? withoutBuild.slice(dashIndex + 1) : '';
  return {
    core: corePart.split('.').map(p => Number.parseInt(p, 10) || 0),
    prerelease: prePart ? prePart.split('.').filter(Boolean) : [],
  };
}

const isPrereleaseVersion = (input: string): boolean => parseSemver(input).prerelease.length > 0;

export function compareVersions(left: string, right: string): number {
  const a = parseSemver(left);
  const b = parseSemver(right);
  for (let i = 0; i < Math.max(a.core.length, b.core.length); i++) {
    const diff = (a.core[i] ?? 0) - (b.core[i] ?? 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  const aPre = a.prerelease;
  const bPre = b.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;
  for (let i = 0; i < Math.min(aPre.length, bPre.length); i++) {
    const x = aPre[i]!;
    const y = bPre[i]!;
    if (x === y) continue;
    const xNum = /^\d+$/.test(x);
    const yNum = /^\d+$/.test(y);
    if (xNum && yNum) return Number(x) > Number(y) ? 1 : -1;
    if (xNum !== yNum) return xNum ? -1 : 1;
    return x > y ? 1 : -1;
  }
  return aPre.length === bPre.length ? 0 : (aPre.length > bPre.length ? 1 : -1);
}

function normalizeAvailableUpdate(raw: unknown, runningVersion?: string): AvailableUpdateInfo | null {
  const r = asRecord(raw);
  const rawCurrentVersion = asString(r?.currentVersion);
  const detectedAt = asNumber(r?.detectedAt);
  if (!r || !rawCurrentVersion || detectedAt === undefined) return null;
  // Drop legacy local-channel update records cleanly on upgrade.
  if (r.channel === 'local') return null;
  const currentVersion = normalizeVersionTag(rawCurrentVersion) || rawCurrentVersion.trim();
  const normalizedRunning = runningVersion
    ? (normalizeVersionTag(runningVersion) || runningVersion.trim())
    : '';
  if (normalizedRunning && currentVersion !== normalizedRunning) return null;
  const store: StoreTarget = r.store === 'edge' || r.store === 'chrome' || r.store === 'github'
    ? r.store
    : resolveDistributionChannelSync();
  const nextVersion = normalizeVersionTag(asString(r.nextVersion) ?? '');
  if (normalizedRunning && nextVersion && compareVersions(normalizedRunning, nextVersion) >= 0) return null;
  const storeUrl = asString(r.storeUrl) || getStorePageUrl(store);
  return {
    store,
    currentVersion,
    ...(nextVersion ? { nextVersion } : {}),
    storeUrl,
    readyToReload: Boolean(r.readyToReload),
    detectedAt,
  };
}

export async function getAvailableUpdate(options?: RunningOptions): Promise<AvailableUpdateInfo | null> {
  return normalizeAvailableUpdate(
    await readJsonLocalHandle<unknown>(AVAILABLE_UPDATE_HANDLE_ID),
    options?.runningVersion ?? manifestVersion(),
  );
}

export async function setAvailableUpdate(info: AvailableUpdateInfo | null): Promise<void> {
  if (!info) await deleteLocalHandle(AVAILABLE_UPDATE_HANDLE_ID);
  else await writeJsonLocalHandle(AVAILABLE_UPDATE_HANDLE_ID, info);
}

export async function clearAvailableUpdate(): Promise<void> {
  const keys = [AVAILABLE_UPDATE_HANDLE_ID, ...LEGACY_LOCAL_HANDLE_IDS];
  const existing = await db.localHandles.bulkGet(keys);
  const presentKeys = keys.filter((_, index) => existing[index] !== undefined);
  if (presentKeys.length > 0) {
    await db.localHandles.bulkDelete(presentKeys);
  }
}

export async function recordStoreUpdateAvailable(
  version?: string,
  options?: { store?: StoreTarget; storeUrl?: string; runningVersion?: string; now?: number; readyToReload?: boolean },
): Promise<AvailableUpdateInfo> {
  const store = options?.store ?? resolveDistributionChannelSync();
  const rawRunning = options?.runningVersion ?? manifestVersion();
  const currentVersion = normalizeVersionTag(rawRunning) || rawRunning.trim();
  const nextVersion = normalizeVersionTag(asString(version) ?? '');
  const existing = await getAvailableUpdate({ runningVersion: currentVersion });
  let readyToReload = options?.readyToReload ?? true;
  let resolvedNextVersion = nextVersion;
  // Never downgrade an already-downloaded readyToReload update for the same or newer version.
  if (!readyToReload && existing?.readyToReload && existing.store === store) {
    if (!nextVersion || (existing.nextVersion && compareVersions(existing.nextVersion, nextVersion) >= 0)) {
      readyToReload = true;
      if (!resolvedNextVersion && existing.nextVersion) {
        resolvedNextVersion = existing.nextVersion;
      }
    }
  }
  const info: AvailableUpdateInfo = {
    store,
    currentVersion,
    ...(resolvedNextVersion ? { nextVersion: resolvedNextVersion } : {}),
    storeUrl: options?.storeUrl || getStorePageUrl(store),
    readyToReload,
    detectedAt: options?.now ?? Date.now(),
  };
  await setAvailableUpdate(info);
  return info;
}

export async function applyReadyStoreUpdate(options?: { reload?: () => void }): Promise<void> {
  await clearAvailableUpdate();
  await logDiagnostic('update', 'store-reloading');
  (options?.reload ?? (() => chrome.runtime.reload()))();
}

type CrxXmlResult =
  | { status: 'ok'; version: string }
  | { status: 'not_published' }
  | { status: 'failed' };

export function parseCrxUpdateXmlVersion(xml: string): CrxXmlResult {
  if (/status\s*=\s*["']error-unknownApplication["']/i.test(xml)) {
    return { status: 'not_published' };
  }
  const updateCheckMatch = /<updatecheck\b[^>]*>/i.exec(xml);
  if (!updateCheckMatch) return { status: 'failed' };
  const tag = updateCheckMatch[0];
  if (/status\s*=\s*["']noupdate["']/i.test(tag)) return { status: 'not_published' };
  const verMatch = /\bversion\s*=\s*["']([^"']+)["']/i.exec(tag);
  const parsed = normalizeVersionTag(verMatch?.[1] ?? '');
  return parsed ? { status: 'ok', version: parsed } : { status: 'failed' };
}

async function fetchWithTimeout(
  url: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  accept: string,
): Promise<{ status: number; text: string } | null> {
  const controller = typeof AbortController === 'function' ? new AbortController() : undefined;
  const timer = controller ? globalThis.setTimeout(() => controller.abort(), timeoutMs) : undefined;
  try {
    const response = await fetchImpl(url, {
      cache: 'no-store',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      headers: { accept },
      ...(controller ? { signal: controller.signal } : {}),
    });
    const text = await response.text();
    return { status: response.status, text };
  } catch {
    return null;
  } finally {
    if (timer !== undefined) globalThis.clearTimeout(timer);
  }
}

async function hasEndpointHostPermission(url: string): Promise<boolean> {
  const contains = globalThis.chrome?.permissions?.contains;
  if (typeof contains !== 'function') return true;
  const origin = pageOriginPattern(url);
  if (!origin) return false;
  try {
    return Boolean(await contains({ origins: [origin] }));
  } catch {
    return false;
  }
}

async function fetchStorePublishedVersion(
  store: StoreTarget,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  options?: { allowCrxXml?: boolean },
): Promise<CrxXmlResult> {
  const allowCrxXml = options?.allowCrxXml ?? true;
  if (store === 'edge') {
    if (await hasEndpointHostPermission(EDGE_STORE_DETAILS_API_URL)) {
      const details = await fetchWithTimeout(EDGE_STORE_DETAILS_API_URL, fetchImpl, timeoutMs, 'application/json');
      if (details?.status === 200) {
        try {
          const parsedJson = JSON.parse(details.text) as unknown;
          const ver = normalizeVersionTag(asString(asRecord(parsedJson)?.version) ?? '');
          if (ver) return { status: 'ok', version: ver };
        } catch { /* Fall back to Edge CRX XML endpoint. */ }
      } else if (details?.status === 404) {
        return { status: 'not_published' };
      }
    }
    if (!allowCrxXml || !(await hasEndpointHostPermission(EDGE_STORE_UPDATE_URL))) {
      return { status: 'failed' };
    }
    const xmlRes = await fetchWithTimeout(EDGE_STORE_UPDATE_URL, fetchImpl, timeoutMs, 'application/xml, text/xml');
    if (!xmlRes) return { status: 'failed' };
    if (xmlRes.status === 404) return { status: 'not_published' };
    if (xmlRes.status !== 200) return { status: 'failed' };
    return parseCrxUpdateXmlVersion(xmlRes.text);
  }

  if (!allowCrxXml || !(await hasEndpointHostPermission(CHROME_STORE_UPDATE_URL))) {
    return { status: 'failed' };
  }
  const xmlRes = await fetchWithTimeout(CHROME_STORE_UPDATE_URL, fetchImpl, timeoutMs, 'application/xml, text/xml');
  if (!xmlRes) return { status: 'failed' };
  if (xmlRes.status === 404) return { status: 'not_published' };
  if (xmlRes.status !== 200) return { status: 'failed' };
  return parseCrxUpdateXmlVersion(xmlRes.text);
}

async function checkGitHubReleaseUpdate(
  currentVersion: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  now: number,
): Promise<StoreUpdateCheckResult> {
  const res = await fetchWithTimeout(
    GITHUB_LATEST_RELEASE_API_URL,
    fetchImpl,
    timeoutMs,
    'application/vnd.github+json',
  );
  if (!res) return { status: 'failed', store: 'github', storeUrl: GITHUB_RELEASES_URL };
  if (res.status === 404) {
    await clearAvailableUpdate();
    return { status: 'store_unavailable', store: 'github', currentVersion, storeUrl: GITHUB_RELEASES_URL };
  }
  if (res.status === 403 || res.status === 429) {
    return { status: 'store_throttled', store: 'github', currentVersion, storeUrl: GITHUB_RELEASES_URL };
  }
  if (res.status !== 200) return { status: 'failed', store: 'github', storeUrl: GITHUB_RELEASES_URL };

  let parsed: Record<string, unknown> | undefined;
  try {
    parsed = asRecord(JSON.parse(res.text) as unknown);
  } catch {
    return { status: 'failed', store: 'github', storeUrl: GITHUB_RELEASES_URL };
  }
  const latestVersion = normalizeVersionTag(asString(parsed?.tag_name) ?? '');
  if (!latestVersion) return { status: 'failed', store: 'github', storeUrl: GITHUB_RELEASES_URL };
  const releaseUrl = normalizeGitHubReleaseUrl(asString(parsed?.html_url));

  const runningPrerelease = isPrereleaseVersion(currentVersion);
  if (!runningPrerelease && isPrereleaseVersion(latestVersion)) {
    await clearAvailableUpdate();
    return { status: 'store_current', store: 'github', currentVersion, latestVersion, storeUrl: releaseUrl };
  }

  const cmp = compareVersions(currentVersion, latestVersion);
  if (cmp < 0) {
    await recordStoreUpdateAvailable(latestVersion, {
      store: 'github',
      storeUrl: releaseUrl,
      runningVersion: currentVersion,
      now,
      readyToReload: false,
    });
    return {
      status: 'store_update_available',
      store: 'github',
      currentVersion,
      latestVersion,
      storeUrl: releaseUrl,
      readyToReload: false,
    };
  }
  await clearAvailableUpdate();
  if (cmp > 0) return { status: 'store_ahead', store: 'github', currentVersion, latestVersion, storeUrl: releaseUrl };
  return { status: 'store_current', store: 'github', currentVersion, latestVersion, storeUrl: releaseUrl };
}

export async function checkStoreUpdate(options?: RunningOptions & {
  store?: StoreTarget;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  requestUpdateCheck?: () => Promise<chrome.runtime.RequestUpdateCheckResult>;
  getSelf?: () => Promise<{ installType?: string }>;
  now?: number;
}): Promise<StoreUpdateCheckResult> {
  const store = options?.store ?? await resolveDistributionChannel({ getSelf: options?.getSelf });
  const storeUrl = getStorePageUrl(store);
  const currentVersion = normalizeVersionTag(options?.runningVersion ?? manifestVersion())
    || (options?.runningVersion ?? manifestVersion()).trim();
  if (!currentVersion) return { status: 'failed', store, storeUrl };

  const now = options?.now ?? Date.now();
  const fetchImpl = options?.fetchImpl ?? globalThis.fetch;
  const timeoutMs = Math.max(1, options?.timeoutMs ?? STORE_CHECK_TIMEOUT_MS);

  if (store === 'github') {
    if (typeof fetchImpl !== 'function') return { status: 'failed', store: 'github', storeUrl };
    return checkGitHubReleaseUpdate(currentVersion, fetchImpl, timeoutMs, now);
  }

  const cached = await getAvailableUpdate({ runningVersion: currentVersion });
  if (cached?.readyToReload && cached.store === store) {
    return {
      status: 'store_update_available',
      store: cached.store,
      currentVersion,
      ...(cached.nextVersion ? { latestVersion: cached.nextVersion } : {}),
      storeUrl: cached.storeUrl,
      readyToReload: true,
    };
  }

  // 1. Prefer Chromium / Edge native store update check (zero CORS, matches installed store).
  let nativeNoUpdate = false;
  let nativeThrottled = false;
  const checkFn = options?.requestUpdateCheck ?? chrome.runtime?.requestUpdateCheck?.bind(chrome.runtime);
  if (typeof checkFn === 'function') {
    try {
      const nativeResult = await checkFn();
      if (nativeResult.status === 'update_available') {
        const latestVersion = normalizeVersionTag(asString(nativeResult.version) ?? '') || undefined;
        const recorded = await recordStoreUpdateAvailable(latestVersion, {
          store,
          runningVersion: currentVersion,
          now,
          readyToReload: false,
        });
        return {
          status: 'store_update_available',
          store: recorded.store,
          currentVersion,
          ...(recorded.nextVersion ? { latestVersion: recorded.nextVersion } : {}),
          storeUrl: recorded.storeUrl,
          readyToReload: recorded.readyToReload,
        };
      }
      if (nativeResult.status === 'no_update') nativeNoUpdate = true;
      else if (nativeResult.status === 'throttled') nativeThrottled = true;
    } catch {
      // Fall back to direct store lookup (e.g., when running outside a store-managed install).
    }
  }

  // 2. Query the corresponding public store endpoint (Chrome Web Store / Microsoft Edge Add-ons).
  // Skip redundant non-CORS CRX XML fetches when native requestUpdateCheck already confirmed no_update.
  if (typeof fetchImpl === 'function') {
    const storeRes = await fetchStorePublishedVersion(store, fetchImpl, timeoutMs, {
      allowCrxXml: !nativeNoUpdate,
    });
    if (storeRes.status === 'ok') {
      const latestVersion = storeRes.version;
      const runningPrerelease = isPrereleaseVersion(currentVersion);
      if (runningPrerelease || !isPrereleaseVersion(latestVersion)) {
        const cmp = compareVersions(currentVersion, latestVersion);
        if (cmp < 0) {
          const recorded = await recordStoreUpdateAvailable(latestVersion, {
            store,
            runningVersion: currentVersion,
            now,
            readyToReload: false,
          });
          return {
            status: 'store_update_available',
            store: recorded.store,
            currentVersion,
            latestVersion: recorded.nextVersion ?? latestVersion,
            storeUrl: recorded.storeUrl,
            readyToReload: recorded.readyToReload,
          };
        }
        await clearAvailableUpdate();
        if (cmp > 0) return { status: 'store_ahead', store, currentVersion, latestVersion, storeUrl };
        return { status: 'store_current', store, currentVersion, latestVersion, storeUrl };
      }
    }
    if (storeRes.status === 'not_published') {
      if (nativeNoUpdate) {
        await clearAvailableUpdate();
        return { status: 'store_current', store, currentVersion, storeUrl };
      }
      await clearAvailableUpdate();
      return { status: 'store_unavailable', store, currentVersion, storeUrl };
    }
  }

  if (nativeNoUpdate) {
    await clearAvailableUpdate();
    return { status: 'store_current', store, currentVersion, storeUrl };
  }
  if (nativeThrottled) {
    return { status: 'store_throttled', store, currentVersion, storeUrl };
  }
  return { status: 'failed', store, storeUrl };
}

export async function detectAvailableUpdate(options?: RunningOptions & {
  store?: StoreTarget;
  now?: number;
  requestUpdateCheck?: () => Promise<chrome.runtime.RequestUpdateCheckResult>;
  getSelf?: () => Promise<{ installType?: string }>;
}): Promise<AvailableUpdateInfo | null> {
  const now = options?.now ?? Date.now();
  const rawRunning = options?.runningVersion ?? manifestVersion();
  const runningVersion = normalizeVersionTag(rawRunning) || rawRunning.trim();
  if (!runningVersion) return null;

  // Read chrome.management.getSelf() at most once and reuse installType for both channel and passive guard.
  let installType: string | undefined;
  try {
    const selfInfo = await (options?.getSelf ? options.getSelf() : chrome.management?.getSelf?.());
    installType = selfInfo?.installType;
  } catch { /* Proceed if management API is unavailable. */ }

  const store = options?.store ?? resolveDistributionChannelSync({ installType });
  const handleKeys = [AVAILABLE_UPDATE_HANDLE_ID, ...LEGACY_LOCAL_HANDLE_IDS];
  const handleRows = await db.localHandles.bulkGet(handleKeys);
  const rawAvailable = handleRows[0]?.value;
  let parsedAvailable: unknown;
  if (typeof rawAvailable === 'string' && rawAvailable) {
    try {
      parsedAvailable = JSON.parse(rawAvailable) as unknown;
    } catch {
      parsedAvailable = undefined;
    }
  }
  const cached = normalizeAvailableUpdate(parsedAvailable, runningVersion);
  if (cached) return cached;

  // Never run passive background network checks or churn IDB for community/unpacked builds.
  if (store === 'github' || installType === 'development' || installType === 'sideload') return null;

  // Clean up stale/legacy update handles ONLY when any of those keys actually exist (0 writes in the common case).
  const staleKeys = handleKeys.filter((_, index) => handleRows[index] !== undefined);
  if (staleKeys.length > 0) {
    await db.localHandles.bulkDelete(staleKeys);
  }

  const lastCheckAt = Number(await getLocalHandle<string>(STORE_UPDATE_LAST_CHECK_HANDLE_ID) ?? 0);
  if (Number.isFinite(lastCheckAt) && lastCheckAt > 0 && now >= lastCheckAt && now - lastCheckAt < STORE_UPDATE_COOLDOWN_MS) {
    return null;
  }

  const checkFn = options?.requestUpdateCheck ?? chrome.runtime?.requestUpdateCheck?.bind(chrome.runtime);
  if (!checkFn) return null;
  await setLocalHandle(STORE_UPDATE_LAST_CHECK_HANDLE_ID, String(now));
  try {
    const result = await checkFn();
    if (result.status === 'update_available') {
      return await recordStoreUpdateAvailable(result.version, { store, runningVersion, now, readyToReload: false });
    }
  } catch { /* Silent failure for passive background checks. */ }
  return null;
}
