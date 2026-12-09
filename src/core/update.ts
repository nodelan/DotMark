import {
  deleteLocalHandle, getLocalHandle, logDiagnostic, readJsonLocalHandle, setLocalHandle, writeJsonLocalHandle,
} from './db/library';

export type UpdateChannel = 'local' | 'cloud';

export interface BuildMeta {
  version: string;
  buildId: string;
}

export interface AvailableUpdateInfo {
  channel: UpdateChannel;
  kind: 'version' | 'rebuild' | 'cloud';
  currentVersion: string;
  nextVersion?: string;
  nextBuildId?: string;
  readyToReload: boolean;
  detectedAt: number;
}

export interface LocalHotUpgradePending {
  fromVersion: string;
  fromBuildId: string;
  targetVersion?: string;
  targetBuildId?: string;
  requestedAt: number;
  reopenSettings: boolean;
  reopenWindowId?: number;
}

export interface LocalHotUpgradeResult {
  fromVersion: string;
  toVersion: string;
  fromBuildId: string;
  toBuildId: string;
  upgradedAt: number;
  versionChanged: boolean;
  buildChanged: boolean;
}

export type LocalUpdateCheckResult =
  | { status: 'local_current'; currentVersion: string }
  | {
    status: 'local_available';
    currentVersion: string;
    nextVersion: string;
    nextBuildId?: string;
    kind: 'version' | 'rebuild';
  }
  | { status: 'local_unsupported' }
  | { status: 'failed' };

export const UPDATE_CHANNEL_HANDLE_ID = 'update-channel';
export const AVAILABLE_UPDATE_HANDLE_ID = 'available-update';
export const CLOUD_UPDATE_LAST_CHECK_HANDLE_ID = 'cloud-update-last-check';
export const LOCAL_HOT_UPGRADE_PENDING_HANDLE_ID = 'local-hot-upgrade-pending';
export const LOCAL_HOT_UPGRADE_RESULT_HANDLE_ID = 'local-hot-upgrade-result';
export const HOT_UPGRADE_PENDING_TTL_MS = 120_000;
export const HOT_UPGRADE_RESULT_TTL_MS = 300_000;
export const LOCAL_UPDATE_POLL_INTERVAL_MS = 30_000;
export const UPDATE_FOCUS_COOLDOWN_MS = 5_000;
export const CLOUD_UPDATE_COOLDOWN_MS = 6 * 60 * 60 * 1000;

export function getRunningBuildId(): string {
  return typeof __DOTMARK_BUILD_ID__ === 'string' ? __DOTMARK_BUILD_ID__ : '';
}

export function compareVersions(left: string, right: string): number {
  const parse = (input: string) => (input.trim().split('-')[0] ?? '')
    .split('.')
    .map(part => {
      const value = Number.parseInt(part, 10);
      return Number.isFinite(value) ? value : 0;
    });
  const a = parse(left);
  const b = parse(right);
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

export function resolveDefaultUpdateChannel(installType?: string): UpdateChannel {
  return installType === 'development' ? 'local' : 'cloud';
}

export async function getSavedUpdateChannel(): Promise<UpdateChannel | undefined> {
  const value = await getLocalHandle<string>(UPDATE_CHANNEL_HANDLE_ID);
  return value === 'local' || value === 'cloud' ? value : undefined;
}

export async function setUpdateChannel(channel: UpdateChannel): Promise<void> {
  await setLocalHandle(UPDATE_CHANNEL_HANDLE_ID, channel);
}

export async function loadUpdateChannel(
  getSelf?: () => Promise<{ installType?: string }>,
): Promise<UpdateChannel> {
  const saved = await getSavedUpdateChannel();
  if (saved) return saved;
  try {
    const self = await (getSelf ? getSelf() : chrome.management?.getSelf?.());
    return resolveDefaultUpdateChannel(self?.installType);
  } catch {
    return 'cloud';
  }
}

export function normalizeAvailableUpdate(
  raw: unknown,
  runningVersion?: string,
  runningBuildId?: string,
): AvailableUpdateInfo | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Partial<AvailableUpdateInfo>;
  if ((record.channel !== 'local' && record.channel !== 'cloud')
    || (record.kind !== 'version' && record.kind !== 'rebuild' && record.kind !== 'cloud')
    || typeof record.currentVersion !== 'string' || !record.currentVersion
    || typeof record.detectedAt !== 'number' || !Number.isFinite(record.detectedAt)) {
    return null;
  }
  if (runningVersion && record.currentVersion !== runningVersion) return null;
  if (record.kind === 'rebuild' && runningBuildId && record.nextBuildId && record.nextBuildId === runningBuildId) {
    return null;
  }
  return {
    channel: record.channel,
    kind: record.kind,
    currentVersion: record.currentVersion,
    ...(typeof record.nextVersion === 'string' && record.nextVersion ? { nextVersion: record.nextVersion } : {}),
    ...(typeof record.nextBuildId === 'string' && record.nextBuildId ? { nextBuildId: record.nextBuildId } : {}),
    readyToReload: Boolean(record.readyToReload),
    detectedAt: record.detectedAt,
  };
}

export async function getAvailableUpdate(options?: {
  runningVersion?: string;
  runningBuildId?: string;
}): Promise<AvailableUpdateInfo | null> {
  const saved = await readJsonLocalHandle<unknown>(AVAILABLE_UPDATE_HANDLE_ID);
  const runningVersion = options?.runningVersion ?? chrome.runtime?.getManifest?.()?.version;
  const runningBuildId = options?.runningBuildId ?? getRunningBuildId();
  return normalizeAvailableUpdate(saved, runningVersion, runningBuildId);
}

export async function setAvailableUpdate(info: AvailableUpdateInfo | null): Promise<void> {
  if (!info) {
    await deleteLocalHandle(AVAILABLE_UPDATE_HANDLE_ID);
    return;
  }
  await writeJsonLocalHandle(AVAILABLE_UPDATE_HANDLE_ID, info);
}

export async function clearAvailableUpdate(): Promise<void> {
  await deleteLocalHandle(AVAILABLE_UPDATE_HANDLE_ID);
}

export async function recordCloudUpdateAvailable(
  version?: string,
  options?: { runningVersion?: string; now?: number; readyToReload?: boolean },
): Promise<AvailableUpdateInfo> {
  const currentVersion = options?.runningVersion ?? chrome.runtime.getManifest().version;
  const info: AvailableUpdateInfo = {
    channel: 'cloud',
    kind: 'cloud',
    currentVersion,
    ...(typeof version === 'string' && version.trim() ? { nextVersion: version.trim() } : {}),
    readyToReload: options?.readyToReload ?? true,
    detectedAt: options?.now ?? Date.now(),
  };
  await setAvailableUpdate(info);
  return info;
}

async function readLocalJson<T>(url: string, fetchImpl: typeof fetch): Promise<T | null> {
  try {
    const response = await fetchImpl(url, { cache: 'no-store' });
    if (!response.ok) return null;
    const data: unknown = await response.json();
    return data && typeof data === 'object' ? data as T : null;
  } catch {
    return null;
  }
}

export async function checkLocalDiskUpdate(options?: {
  runningVersion?: string;
  runningBuildId?: string;
  fetchImpl?: typeof fetch;
  getURL?: (path: string) => string;
  getSelf?: () => Promise<{ installType?: string }>;
}): Promise<LocalUpdateCheckResult> {
  const runningVersion = options?.runningVersion ?? chrome.runtime?.getManifest?.()?.version ?? '';
  const runningBuildId = options?.runningBuildId ?? getRunningBuildId();
  const fetchImpl = options?.fetchImpl ?? globalThis.fetch;
  const getURL = options?.getURL ?? (path => chrome.runtime?.getURL?.(path) ?? '');
  if (!runningVersion || typeof fetchImpl !== 'function') return { status: 'failed' };

  try {
    const self = await (options?.getSelf ? options.getSelf() : chrome.management?.getSelf?.());
    if (self && self.installType !== 'development') {
      return { status: 'local_unsupported' };
    }
  } catch {
    // Continue if chrome.management is unavailable in a given environment.
  }

  const manifest = await readLocalJson<{ version?: unknown }>(getURL('manifest.json'), fetchImpl);
  const diskVersion = typeof manifest?.version === 'string' ? manifest.version.trim() : '';
  if (!diskVersion) return { status: 'failed' };

  const meta = await readLocalJson<{ version?: unknown; buildId?: unknown }>(getURL('build-meta.json'), fetchImpl);
  const diskBuildId = typeof meta?.buildId === 'string' ? meta.buildId.trim() : '';

  if (diskVersion !== runningVersion) {
    return {
      status: 'local_available',
      currentVersion: runningVersion,
      nextVersion: diskVersion,
      ...(diskBuildId ? { nextBuildId: diskBuildId } : {}),
      kind: 'version',
    };
  }

  if (diskBuildId && runningBuildId && diskBuildId !== runningBuildId) {
    return {
      status: 'local_available',
      currentVersion: runningVersion,
      nextVersion: diskVersion,
      nextBuildId: diskBuildId,
      kind: 'rebuild',
    };
  }

  return { status: 'local_current', currentVersion: runningVersion };
}

export async function detectAvailableUpdate(options?: {
  runningVersion?: string;
  runningBuildId?: string;
  now?: number;
  fetchImpl?: typeof fetch;
  getURL?: (path: string) => string;
  getSelf?: () => Promise<{ installType?: string }>;
  requestUpdateCheck?: () => Promise<chrome.runtime.RequestUpdateCheckResult>;
}): Promise<AvailableUpdateInfo | null> {
  const now = options?.now ?? Date.now();
  const runningVersion = options?.runningVersion ?? chrome.runtime?.getManifest?.()?.version ?? '';
  const runningBuildId = options?.runningBuildId ?? getRunningBuildId();
  if (!runningVersion) return null;
  const channel = await loadUpdateChannel(options?.getSelf);

  if (channel === 'local') {
    const result = await checkLocalDiskUpdate({
      runningVersion,
      runningBuildId,
      fetchImpl: options?.fetchImpl,
      getURL: options?.getURL,
      getSelf: options?.getSelf,
    });
    if (result.status === 'local_available') {
      const info: AvailableUpdateInfo = {
        channel: 'local',
        kind: result.kind,
        currentVersion: result.currentVersion,
        nextVersion: result.nextVersion,
        ...(result.nextBuildId ? { nextBuildId: result.nextBuildId } : {}),
        readyToReload: true,
        detectedAt: now,
      };
      await setAvailableUpdate(info);
      return info;
    }
    if (result.status === 'local_current' || result.status === 'local_unsupported') {
      await clearAvailableUpdate();
    }
    return null;
  }

  const cached = await getAvailableUpdate({ runningVersion, runningBuildId });
  if (cached?.channel === 'cloud') return cached;

  let installType: string | undefined;
  try {
    const self = await (options?.getSelf ? options.getSelf() : chrome.management?.getSelf?.());
    installType = self?.installType;
  } catch {
    installType = undefined;
  }
  // Never perform background cloud checks for unpacked development builds.
  if (installType === 'development') {
    if (cached) await clearAvailableUpdate();
    return null;
  }

  const lastRaw = await getLocalHandle<string>(CLOUD_UPDATE_LAST_CHECK_HANDLE_ID);
  const lastCheckAt = lastRaw ? Number(lastRaw) : 0;
  if (Number.isFinite(lastCheckAt) && lastCheckAt > 0 && now - lastCheckAt < CLOUD_UPDATE_COOLDOWN_MS) {
    return null;
  }

  const checkFn = options?.requestUpdateCheck ?? chrome.runtime?.requestUpdateCheck?.bind(chrome.runtime);
  if (!checkFn) return null;

  await setLocalHandle(CLOUD_UPDATE_LAST_CHECK_HANDLE_ID, String(now));
  try {
    const result = await checkFn();
    if (result.status === 'update_available') {
      return await recordCloudUpdateAvailable(result.version, {
        runningVersion,
        now,
        readyToReload: false,
      });
    }
    if (result.status === 'no_update' && cached) {
      await clearAvailableUpdate();
    }
  } catch {
    // Silent failure for passive background checks.
  }
  return null;
}

export async function triggerLocalHotUpgrade(options?: {
  targetVersion?: string;
  targetBuildId?: string;
  reopenSettings?: boolean;
  reopenWindowId?: number;
  runningVersion?: string;
  runningBuildId?: string;
  now?: number;
  reload?: () => void;
}): Promise<void> {
  const reopenWindowId = typeof options?.reopenWindowId === 'number'
    && Number.isInteger(options.reopenWindowId) && options.reopenWindowId >= 0
    ? options.reopenWindowId : undefined;
  const pending: LocalHotUpgradePending = {
    fromVersion: options?.runningVersion ?? chrome.runtime.getManifest().version,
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

export async function finalizePendingLocalHotUpgrade(options?: {
  runningVersion?: string;
  runningBuildId?: string;
  now?: number;
}): Promise<{ result: LocalHotUpgradeResult; reopenSettings: boolean; reopenWindowId?: number } | null> {
  const pending = await readJsonLocalHandle<Partial<LocalHotUpgradePending>>(LOCAL_HOT_UPGRADE_PENDING_HANDLE_ID);
  if (!pending) return null;
  await deleteLocalHandle(LOCAL_HOT_UPGRADE_PENDING_HANDLE_ID);
  await clearAvailableUpdate();

  const now = options?.now ?? Date.now();
  const requestedAt = typeof pending.requestedAt === 'number' ? pending.requestedAt : 0;
  if (!requestedAt || now - requestedAt > HOT_UPGRADE_PENDING_TTL_MS || now + 60_000 < requestedAt) {
    return null;
  }

  const fromVersion = typeof pending.fromVersion === 'string' ? pending.fromVersion : '';
  const fromBuildId = typeof pending.fromBuildId === 'string' ? pending.fromBuildId : '';
  const toVersion = options?.runningVersion ?? chrome.runtime.getManifest().version;
  const toBuildId = options?.runningBuildId ?? getRunningBuildId();
  const result: LocalHotUpgradeResult = {
    fromVersion,
    toVersion,
    fromBuildId,
    toBuildId,
    upgradedAt: now,
    versionChanged: Boolean(fromVersion && toVersion && fromVersion !== toVersion),
    buildChanged: Boolean(fromBuildId && toBuildId && fromBuildId !== toBuildId),
  };
  await writeJsonLocalHandle(LOCAL_HOT_UPGRADE_RESULT_HANDLE_ID, result);
  await logDiagnostic('update', 'local-reloaded');
  const reopenWindowId = typeof pending.reopenWindowId === 'number'
    && Number.isInteger(pending.reopenWindowId) && pending.reopenWindowId >= 0
    ? pending.reopenWindowId : undefined;
  return {
    result,
    reopenSettings: pending.reopenSettings !== false,
    ...(reopenWindowId !== undefined ? { reopenWindowId } : {}),
  };
}

export async function consumeLocalHotUpgradeResult(now = Date.now()): Promise<LocalHotUpgradeResult | null> {
  const saved = await readJsonLocalHandle<Partial<LocalHotUpgradeResult>>(LOCAL_HOT_UPGRADE_RESULT_HANDLE_ID);
  if (!saved) return null;
  await deleteLocalHandle(LOCAL_HOT_UPGRADE_RESULT_HANDLE_ID);

  const upgradedAt = typeof saved.upgradedAt === 'number' ? saved.upgradedAt : 0;
  const toVersion = typeof saved.toVersion === 'string' ? saved.toVersion : '';
  if (!upgradedAt || !toVersion || now - upgradedAt > HOT_UPGRADE_RESULT_TTL_MS) return null;

  return {
    fromVersion: typeof saved.fromVersion === 'string' ? saved.fromVersion : '',
    toVersion,
    fromBuildId: typeof saved.fromBuildId === 'string' ? saved.fromBuildId : '',
    toBuildId: typeof saved.toBuildId === 'string' ? saved.toBuildId : '',
    upgradedAt,
    versionChanged: Boolean(saved.versionChanged),
    buildChanged: Boolean(saved.buildChanged),
  };
}
