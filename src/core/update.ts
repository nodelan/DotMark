import {
  deleteLocalHandle, getLocalHandle, logDiagnostic, readJsonLocalHandle, setLocalHandle, writeJsonLocalHandle,
} from './db/library';
import { asNumber, asRecord, asString, parseNonNegativeId } from './sync/shared';

export type UpdateChannel = 'local' | 'cloud';

export interface AvailableUpdateInfo {
  channel: UpdateChannel;
  kind: 'version' | 'rebuild' | 'cloud';
  currentVersion: string;
  nextVersion?: string;
  nextBuildId?: string;
  readyToReload: boolean;
  detectedAt: number;
}

interface LocalHotUpgradePending {
  fromVersion: string; fromBuildId: string; targetVersion?: string; targetBuildId?: string;
  requestedAt: number; reopenSettings: boolean; reopenWindowId?: number;
}

interface LocalHotUpgradeResult {
  fromVersion: string; toVersion: string; fromBuildId: string; toBuildId: string;
  upgradedAt: number; versionChanged: boolean; buildChanged: boolean;
}

export type LocalUpdateCheckResult =
  | { status: 'local_current'; currentVersion: string }
  | { status: 'local_available'; currentVersion: string; nextVersion: string; nextBuildId?: string; kind: 'version' | 'rebuild' }
  | { status: 'local_unsupported' }
  | { status: 'failed' };

export type OnlineUpdateCheckResult =
  | { status: 'online_update_available'; currentVersion: string; latestVersion: string; releaseUrl: string }
  | { status: 'online_current'; currentVersion: string; latestVersion: string }
  | { status: 'online_ahead'; currentVersion: string; latestVersion: string }
  | { status: 'online_no_release'; currentVersion: string }
  | { status: 'online_repo_private'; currentVersion: string }
  | { status: 'online_rate_limited'; currentVersion: string }
  | { status: 'failed' };

export const GITHUB_RELEASES_API_URL = 'https://api.github.com/repos/nodelan/DotMark/releases/latest';
export const GITHUB_TAGS_API_URL = 'https://api.github.com/repos/nodelan/DotMark/tags?per_page=100';
export const GITHUB_PACKAGE_JSON_URL = 'https://raw.githubusercontent.com/nodelan/DotMark/main/package.json';
export const GITHUB_REPO_PAGE_URL = 'https://github.com/nodelan/DotMark';
export const GITHUB_TAGS_PAGE_URL = 'https://github.com/nodelan/DotMark/tags';
const ONLINE_CHECK_TIMEOUT_MS = 10_000;
const MAX_GITHUB_TAGS_PAGES = 5;

const UPDATE_CHANNEL_HANDLE_ID = 'update-channel';
const AVAILABLE_UPDATE_HANDLE_ID = 'available-update';
const CLOUD_UPDATE_LAST_CHECK_HANDLE_ID = 'cloud-update-last-check';
const LOCAL_HOT_UPGRADE_PENDING_HANDLE_ID = 'local-hot-upgrade-pending';
const LOCAL_HOT_UPGRADE_RESULT_HANDLE_ID = 'local-hot-upgrade-result';
const HOT_UPGRADE_RESULT_TTL_MS = 300_000;
const CLOCK_SKEW_TOLERANCE_MS = 60_000;

export const HOT_UPGRADE_PENDING_TTL_MS = 120_000;
export const LOCAL_UPDATE_POLL_INTERVAL_MS = 30_000;
export const UPDATE_FOCUS_COOLDOWN_MS = 5_000;
export const CLOUD_UPDATE_COOLDOWN_MS = 6 * 60 * 60 * 1000;

type GetSelfFn = () => Promise<{ installType?: string }>;
interface RunningOptions { runningVersion?: string; runningBuildId?: string }
interface DiskCheckOptions extends RunningOptions { fetchImpl?: typeof fetch; getURL?: (path: string) => string; getSelf?: GetSelfFn }

const manifestVersion = () => chrome.runtime?.getManifest?.()?.version ?? '';
const getRunningBuildId = (): string => (typeof __DOTMARK_BUILD_ID__ === 'string' ? __DOTMARK_BUILD_ID__ : '');
const isWithinTtl = (at: unknown, now: number, ttlMs: number): at is number => {
  const n = asNumber(at);
  return n !== undefined && n > 0 && now - n <= ttlMs && now + CLOCK_SKEW_TOLERANCE_MS >= n;
};

async function resolveInstallType(getSelf?: GetSelfFn): Promise<string | undefined> {
  try { return (await (getSelf ? getSelf() : chrome.management?.getSelf?.()))?.installType; } catch { return undefined; }
}

async function takeJsonLocalHandle<T>(id: string): Promise<T | null> {
  const saved = await readJsonLocalHandle<T>(id);
  if (!saved) return null;
  await deleteLocalHandle(id);
  return saved;
}

export function normalizeVersionTag(raw: string): string {
  const cleaned = raw.trim().replace(/^[vV]/, '');
  return /^\d+(?:\.\d+)+(?:[-+].+)?$/.test(cleaned) ? cleaned : '';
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

export const resolveDefaultUpdateChannel = (installType?: string): UpdateChannel =>
  (installType === 'development' ? 'local' : 'cloud');
export const setUpdateChannel = (channel: UpdateChannel): Promise<void> => setLocalHandle(UPDATE_CHANNEL_HANDLE_ID, channel);

export async function loadUpdateChannel(getSelf?: GetSelfFn): Promise<UpdateChannel> {
  const saved = await getLocalHandle<string>(UPDATE_CHANNEL_HANDLE_ID);
  return saved === 'local' || saved === 'cloud' ? saved : resolveDefaultUpdateChannel(await resolveInstallType(getSelf));
}

function normalizeAvailableUpdate(raw: unknown, runningVersion?: string, runningBuildId?: string): AvailableUpdateInfo | null {
  const r = asRecord(raw);
  const currentVersion = asString(r?.currentVersion);
  const detectedAt = asNumber(r?.detectedAt);
  if (!r || (r.channel !== 'local' && r.channel !== 'cloud')
    || (r.kind !== 'version' && r.kind !== 'rebuild' && r.kind !== 'cloud')
    || !currentVersion || detectedAt === undefined) return null;
  if (runningVersion && currentVersion !== runningVersion) return null;
  const nextVersion = asString(r.nextVersion);
  const nextBuildId = asString(r.nextBuildId);
  if (r.kind === 'rebuild' && runningBuildId && nextBuildId && nextBuildId === runningBuildId) return null;
  return {
    channel: r.channel, kind: r.kind, currentVersion,
    ...(nextVersion ? { nextVersion } : {}), ...(nextBuildId ? { nextBuildId } : {}),
    readyToReload: Boolean(r.readyToReload), detectedAt,
  };
}

export async function getAvailableUpdate(options?: RunningOptions): Promise<AvailableUpdateInfo | null> {
  return normalizeAvailableUpdate(
    await readJsonLocalHandle<unknown>(AVAILABLE_UPDATE_HANDLE_ID),
    options?.runningVersion ?? manifestVersion(),
    options?.runningBuildId ?? getRunningBuildId(),
  );
}

export async function setAvailableUpdate(info: AvailableUpdateInfo | null): Promise<void> {
  if (!info) await deleteLocalHandle(AVAILABLE_UPDATE_HANDLE_ID);
  else await writeJsonLocalHandle(AVAILABLE_UPDATE_HANDLE_ID, info);
}

export const clearAvailableUpdate = (): Promise<void> => deleteLocalHandle(AVAILABLE_UPDATE_HANDLE_ID);

export async function recordCloudUpdateAvailable(
  version?: string,
  options?: { runningVersion?: string; now?: number; readyToReload?: boolean },
): Promise<AvailableUpdateInfo> {
  const nextVersion = (asString(version) ?? '').trim();
  const info: AvailableUpdateInfo = {
    channel: 'cloud', kind: 'cloud', currentVersion: options?.runningVersion ?? manifestVersion(),
    ...(nextVersion ? { nextVersion } : {}), readyToReload: options?.readyToReload ?? true, detectedAt: options?.now ?? Date.now(),
  };
  await setAvailableUpdate(info);
  return info;
}

async function readLocalJson<T>(url: string, fetchImpl: typeof fetch): Promise<T | null> {
  if (!url) return null;
  try {
    const response = await fetchImpl(url, { cache: 'no-store' });
    if (!response.ok) return null;
    const data: unknown = await response.json();
    return asRecord(data) ? data as T : null;
  } catch {
    return null;
  }
}

function parseNextLinkHeader(linkHeader: string): string | undefined {
  for (const part of linkHeader.split(',')) {
    const match = /<([^>]+)>\s*;\s*rel="next"/i.exec(part);
    const nextUrl = match?.[1];
    if (nextUrl && nextUrl.startsWith('https://api.github.com/')) return nextUrl;
  }
  return undefined;
}

async function fetchGitHubJson(
  url: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  accept = 'application/vnd.github+json',
): Promise<{ status: number; data: unknown; linkHeader: string } | null> {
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
    const linkHeader = response.headers?.get?.('link') ?? '';
    if (!response.ok) return { status: response.status, data: null, linkHeader };
    return { status: response.status, data: await response.json(), linkHeader };
  } catch {
    return null;
  } finally {
    if (timer !== undefined) globalThis.clearTimeout(timer);
  }
}

export async function checkOnlineGitHubUpdate(options?: {
  runningVersion?: string; fetchImpl?: typeof fetch; timeoutMs?: number;
}): Promise<OnlineUpdateCheckResult> {
  const currentVersion = normalizeVersionTag(options?.runningVersion ?? manifestVersion()) || (options?.runningVersion ?? manifestVersion()).trim();
  const fetchImpl = options?.fetchImpl ?? globalThis.fetch;
  if (!currentVersion || typeof fetchImpl !== 'function') return { status: 'failed' };

  const runningPrerelease = isPrereleaseVersion(currentVersion);
  const timeoutMs = Math.max(1, options?.timeoutMs ?? ONLINE_CHECK_TIMEOUT_MS);
  let latestVersion = '';
  let releaseUrl = GITHUB_TAGS_PAGE_URL;
  let tagsSucceeded = false;
  let tagsStatus = 0;
  let sawRateLimit = false;

  const releaseRes = await fetchGitHubJson(GITHUB_RELEASES_API_URL, fetchImpl, timeoutMs);
  if (!releaseRes) return { status: 'failed' };
  if (releaseRes.status === 200) {
    const rec = asRecord(releaseRes.data);
    const parsed = normalizeVersionTag(asString(rec?.tag_name) ?? '');
    if (parsed && (runningPrerelease || !isPrereleaseVersion(parsed))) {
      latestVersion = parsed;
      const htmlUrl = asString(rec?.html_url);
      if (htmlUrl && htmlUrl.startsWith('https://github.com/')) releaseUrl = htmlUrl;
    }
  } else if (releaseRes.status === 403 || releaseRes.status === 429) {
    sawRateLimit = true;
  } else if (releaseRes.status !== 404) {
    return { status: 'failed' };
  }

  if (!latestVersion && !sawRateLimit) {
    let bestTagName = '';
    let nextTagsUrl: string | undefined = GITHUB_TAGS_API_URL;
    for (let page = 0; page < MAX_GITHUB_TAGS_PAGES && nextTagsUrl; page++) {
      const tagsRes = await fetchGitHubJson(nextTagsUrl, fetchImpl, timeoutMs);
      if (!tagsRes) {
        if (tagsSucceeded) break;
        return { status: 'failed' };
      }
      tagsStatus = tagsRes.status;
      if (tagsRes.status === 200 && Array.isArray(tagsRes.data)) {
        tagsSucceeded = true;
        for (const entry of tagsRes.data) {
          const name = asString(asRecord(entry)?.name) ?? '';
          const parsed = normalizeVersionTag(name);
          if (!parsed || (!runningPrerelease && isPrereleaseVersion(parsed))) continue;
          if (!latestVersion || compareVersions(parsed, latestVersion) > 0) {
            latestVersion = parsed;
            bestTagName = name;
          }
        }
        nextTagsUrl = parseNextLinkHeader(tagsRes.linkHeader);
      } else if (tagsRes.status === 403 || tagsRes.status === 429) {
        if (tagsSucceeded) break;
        sawRateLimit = true;
        break;
      } else if (tagsRes.status === 404) {
        break;
      } else {
        if (tagsSucceeded) break;
        return { status: 'failed' };
      }
    }
    if (latestVersion) {
      releaseUrl = bestTagName ? `https://github.com/nodelan/DotMark/releases/tag/${encodeURIComponent(bestTagName)}` : GITHUB_TAGS_PAGE_URL;
    }
  }

  if (!latestVersion) {
    const pkgRes = await fetchGitHubJson(GITHUB_PACKAGE_JSON_URL, fetchImpl, timeoutMs, 'application/json');
    if (pkgRes?.status === 200) {
      const parsed = normalizeVersionTag(asString(asRecord(pkgRes.data)?.version) ?? '');
      if (parsed && (runningPrerelease || !isPrereleaseVersion(parsed))) {
        latestVersion = parsed;
        releaseUrl = GITHUB_REPO_PAGE_URL;
      }
    }
    if (!latestVersion) {
      if (tagsSucceeded) return { status: 'online_no_release', currentVersion };
      if (sawRateLimit) return { status: 'online_rate_limited', currentVersion };
      if (releaseRes.status === 404 && tagsStatus === 404 && pkgRes?.status === 404) {
        return { status: 'online_repo_private', currentVersion };
      }
      return { status: 'failed' };
    }
  }

  const cmp = compareVersions(currentVersion, latestVersion);
  if (cmp < 0) return { status: 'online_update_available', currentVersion, latestVersion, releaseUrl };
  if (cmp > 0) return { status: 'online_ahead', currentVersion, latestVersion };
  return { status: 'online_current', currentVersion, latestVersion };
}

export async function checkLocalDiskUpdate(options?: DiskCheckOptions): Promise<LocalUpdateCheckResult> {
  const runningVersion = options?.runningVersion ?? manifestVersion();
  const runningBuildId = options?.runningBuildId ?? getRunningBuildId();
  const fetchImpl = options?.fetchImpl ?? globalThis.fetch;
  const getURL = options?.getURL ?? (path => chrome.runtime?.getURL?.(path) ?? '');
  if (!runningVersion || typeof fetchImpl !== 'function') return { status: 'failed' };

  const installType = await resolveInstallType(options?.getSelf);
  if (installType && installType !== 'development') return { status: 'local_unsupported' };

  const manifest = await readLocalJson<{ version?: unknown }>(getURL('manifest.json'), fetchImpl);
  const diskVersion = (asString(manifest?.version) ?? '').trim();
  if (!diskVersion) return { status: 'failed' };

  const meta = await readLocalJson<{ version?: unknown; buildId?: unknown }>(getURL('build-meta.json'), fetchImpl);
  const diskBuildId = (asString(meta?.buildId) ?? '').trim();
  const kind = diskVersion !== runningVersion ? 'version'
    : (diskBuildId && runningBuildId && diskBuildId !== runningBuildId ? 'rebuild' : null);
  if (!kind) return { status: 'local_current', currentVersion: runningVersion };
  return { status: 'local_available', currentVersion: runningVersion, nextVersion: diskVersion, ...(diskBuildId ? { nextBuildId: diskBuildId } : {}), kind };
}

export async function detectAvailableUpdate(options?: DiskCheckOptions & {
  now?: number; requestUpdateCheck?: () => Promise<chrome.runtime.RequestUpdateCheckResult>;
}): Promise<AvailableUpdateInfo | null> {
  const now = options?.now ?? Date.now();
  const runningVersion = options?.runningVersion ?? manifestVersion();
  const runningBuildId = options?.runningBuildId ?? getRunningBuildId();
  if (!runningVersion) return null;

  if (await loadUpdateChannel(options?.getSelf) === 'local') {
    const result = await checkLocalDiskUpdate({ ...options, runningVersion, runningBuildId });
    if (result.status === 'local_available') {
      const info: AvailableUpdateInfo = {
        channel: 'local', kind: result.kind, currentVersion: result.currentVersion, nextVersion: result.nextVersion,
        ...(result.nextBuildId ? { nextBuildId: result.nextBuildId } : {}), readyToReload: true, detectedAt: now,
      };
      await setAvailableUpdate(info);
      return info;
    }
    if (result.status === 'local_current' || result.status === 'local_unsupported') await clearAvailableUpdate();
    return null;
  }

  const cached = await getAvailableUpdate({ runningVersion, runningBuildId });
  if (cached?.channel === 'cloud') return cached;
  if (cached) await clearAvailableUpdate();
  // Never perform background cloud checks for unpacked development builds.
  if (await resolveInstallType(options?.getSelf) === 'development') return null;

  const lastCheckAt = Number(await getLocalHandle<string>(CLOUD_UPDATE_LAST_CHECK_HANDLE_ID) ?? 0);
  if (Number.isFinite(lastCheckAt) && lastCheckAt > 0 && now >= lastCheckAt && now - lastCheckAt < CLOUD_UPDATE_COOLDOWN_MS) return null;

  const checkFn = options?.requestUpdateCheck ?? chrome.runtime?.requestUpdateCheck?.bind(chrome.runtime);
  if (!checkFn) return null;
  await setLocalHandle(CLOUD_UPDATE_LAST_CHECK_HANDLE_ID, String(now));
  try {
    const result = await checkFn();
    if (result.status === 'update_available') return await recordCloudUpdateAvailable(result.version, { runningVersion, now, readyToReload: false });
  } catch { /* Silent failure for passive background checks. */ }
  return null;
}

export async function triggerLocalHotUpgrade(options?: RunningOptions & {
  targetVersion?: string; targetBuildId?: string; reopenSettings?: boolean; reopenWindowId?: number;
  now?: number; reload?: () => void;
}): Promise<void> {
  const reopenWindowId = parseNonNegativeId(options?.reopenWindowId);
  const pending: LocalHotUpgradePending = {
    fromVersion: options?.runningVersion ?? manifestVersion(),
    fromBuildId: options?.runningBuildId ?? getRunningBuildId(),
    ...(options?.targetVersion ? { targetVersion: options.targetVersion } : {}),
    ...(options?.targetBuildId ? { targetBuildId: options.targetBuildId } : {}),
    requestedAt: options?.now ?? Date.now(),
    reopenSettings: options?.reopenSettings ?? true,
    ...(reopenWindowId !== undefined ? { reopenWindowId } : {}),
  };
  await writeJsonLocalHandle(LOCAL_HOT_UPGRADE_PENDING_HANDLE_ID, pending);
  await clearAvailableUpdate();
  await logDiagnostic('update', 'local-reloading');
  (options?.reload ?? (() => chrome.runtime.reload()))();
}

export async function finalizePendingLocalHotUpgrade(options?: RunningOptions & {
  now?: number;
}): Promise<{ result: LocalHotUpgradeResult; reopenSettings: boolean; reopenWindowId?: number } | null> {
  const pending = await takeJsonLocalHandle<Partial<LocalHotUpgradePending>>(LOCAL_HOT_UPGRADE_PENDING_HANDLE_ID);
  if (!pending) return null;
  await clearAvailableUpdate();
  const now = options?.now ?? Date.now();
  if (!isWithinTtl(pending.requestedAt, now, HOT_UPGRADE_PENDING_TTL_MS)) return null;

  const fromVersion = asString(pending.fromVersion) ?? '';
  const fromBuildId = asString(pending.fromBuildId) ?? '';
  const toVersion = options?.runningVersion ?? manifestVersion();
  const toBuildId = options?.runningBuildId ?? getRunningBuildId();
  const result: LocalHotUpgradeResult = {
    fromVersion, toVersion, fromBuildId, toBuildId, upgradedAt: now,
    versionChanged: Boolean(fromVersion && toVersion && fromVersion !== toVersion),
    buildChanged: Boolean(fromBuildId && toBuildId && fromBuildId !== toBuildId),
  };
  await writeJsonLocalHandle(LOCAL_HOT_UPGRADE_RESULT_HANDLE_ID, result);
  await logDiagnostic('update', 'local-reloaded');
  const reopenWindowId = parseNonNegativeId(pending.reopenWindowId);
  return { result, reopenSettings: pending.reopenSettings !== false, ...(reopenWindowId !== undefined ? { reopenWindowId } : {}) };
}

export async function consumeLocalHotUpgradeResult(now = Date.now()): Promise<LocalHotUpgradeResult | null> {
  const saved = await takeJsonLocalHandle<Partial<LocalHotUpgradeResult>>(LOCAL_HOT_UPGRADE_RESULT_HANDLE_ID);
  const toVersion = asString(saved?.toVersion);
  if (!saved || !toVersion || !isWithinTtl(saved.upgradedAt, now, HOT_UPGRADE_RESULT_TTL_MS)) return null;
  return {
    fromVersion: asString(saved.fromVersion) ?? '', toVersion,
    fromBuildId: asString(saved.fromBuildId) ?? '', toBuildId: asString(saved.toBuildId) ?? '',
    upgradedAt: saved.upgradedAt, versionChanged: Boolean(saved.versionChanged), buildChanged: Boolean(saved.buildChanged),
  };
}
