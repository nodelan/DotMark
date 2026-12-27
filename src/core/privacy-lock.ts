import { isBookmarkFolderPrivate } from './ai/privacy-folders';
import type { TrashedBookmark } from './bookmark-trash';
import { db } from './db/database';
import {
  deleteLocalHandle,
  getPrivacyLockSecret,
  readJsonLocalHandle,
  writeJsonLocalHandle,
} from './db/library';
import type { Item, PrivacyLockLocalSecret } from './db/types';
import { asRecord } from './sync/shared';

export const PRIVACY_LOCK_SECRET_ID = 'privacy-lock-credential' as const;
export const PRIVACY_LOCK_CONFIG_HANDLE_ID = 'privacy-lock-config' as const;
export const PRIVACY_LOCK_ATTEMPTS_HANDLE_ID = 'privacy-lock-attempts' as const;
export const PRIVACY_UNLOCK_UNTIL_STORAGE_KEY = 'dotmark_privacy_unlock_until' as const;
export const PRIVACY_LOCK_CHANGED_MESSAGE = 'DOTMARK_PRIVACY_LOCK_CHANGED' as const;

export const PRIVACY_LOCK_ITERATIONS = 250_000;
export const PRIVACY_LOCK_MIN_PASSWORD_LENGTH = 4;
export const PRIVACY_AUTO_LOCK_OPTIONS = [5, 15, 30, 0] as const;
export const PRIVACY_LOCK_MAX_FREE_ATTEMPTS = 5;
export const PRIVACY_LOCK_SHORT_COOLDOWN_MS = 30_000;
export const PRIVACY_LOCK_LONG_COOLDOWN_MS = 5 * 60_000;
export const PRIVACY_LOCK_LONG_COOLDOWN_THRESHOLD = 10;

export type PrivacyAutoLockMinutes = (typeof PRIVACY_AUTO_LOCK_OPTIONS)[number];

export interface PrivacyLockConfig {
  enabled: boolean;
  autoLockMinutes: PrivacyAutoLockMinutes;
}

export interface PrivacyLockStatus {
  enabled: boolean;
  hasPassword: boolean;
  unlocked: boolean;
  unlockExpiresAt: number | null;
  autoLockMinutes: PrivacyAutoLockMinutes;
}

export interface PrivacyLockCoreState {
  enabled: boolean;
  hasPassword: boolean;
  autoLockMinutes: PrivacyAutoLockMinutes;
}

export type PrivacyLockErrorCode =
  | 'PRIVACY_LOCK_PASSWORD_TOO_SHORT'
  | 'PRIVACY_LOCK_WRONG_PASSWORD'
  | 'PRIVACY_LOCK_RATE_LIMITED'
  | 'PRIVACY_LOCK_NOT_ENABLED'
  | 'PRIVACY_LOCK_ALREADY_ENABLED'
  | 'PRIVACY_LOCK_NOT_CONFIGURED'
  | 'PRIVACY_LOCK_LOCKED'
  | 'PRIVACY_LOCK_UNSUPPORTED';

const DEFAULT_AUTO_LOCK_MINUTES: PrivacyAutoLockMinutes = 15;
const MIN_PBKDF2_ITERATIONS = 10_000;
const MAX_PBKDF2_ITERATIONS = 2_000_000;
const SALT_BYTES = 16;
const HASH_BYTES = 32;
const MINUTE_MS = 60_000;
export const SESSION_UNLOCK_NO_EXPIRY = Number.MAX_SAFE_INTEGER;

const textEncoder = new TextEncoder();

// Clean in-memory fallback when chrome.storage.session is unavailable or fails to persist.
let memoryUnlockUntil: number | undefined;
let sessionStorageWriteFailed = false;
type PrivacyLockChangeListener = (status?: PrivacyLockStatus) => void;
const lockChangeListeners = new Set<PrivacyLockChangeListener>();

export function onPrivacyLockChanged(listener: PrivacyLockChangeListener): () => void {
  lockChangeListeners.add(listener);
  return () => {
    lockChangeListeners.delete(listener);
  };
}

export function resetPrivacyLockSessionMemory(): void {
  memoryUnlockUntil = undefined;
  sessionStorageWriteFailed = false;
}

function emitPrivacyLockChanged(status?: PrivacyLockStatus): void {
  for (const listener of lockChangeListeners) {
    try {
      listener(status);
    } catch {
      // Listeners must never disrupt privacy lock state transitions.
    }
  }
  try {
    const send = globalThis.chrome?.runtime?.sendMessage;
    if (typeof send === 'function') {
      void Promise.resolve(send({ type: PRIVACY_LOCK_CHANGED_MESSAGE })).catch(() => {});
    }
  } catch {
    // Ignore when no background or extension page listener is attached.
  }
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const cleaned = b64.replace(/\s+/g, '');
  const binary = atob(cleaned);
  const buffer = new ArrayBuffer(binary.length);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function requireWebCrypto(): Crypto {
  const cryptoApi = globalThis.crypto;
  if (!cryptoApi?.subtle || typeof cryptoApi.getRandomValues !== 'function') {
    throw new Error('PRIVACY_LOCK_UNSUPPORTED');
  }
  return cryptoApi;
}

export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  const maxLen = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < maxLen; i += 1) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return diff === 0;
}

export function isValidAutoLockMinutes(value: unknown): value is PrivacyAutoLockMinutes {
  return typeof value === 'number'
    && (PRIVACY_AUTO_LOCK_OPTIONS as readonly number[]).includes(value);
}

export function normalizeAutoLockMinutes(value: unknown): PrivacyAutoLockMinutes {
  return isValidAutoLockMinutes(value) ? value : DEFAULT_AUTO_LOCK_MINUTES;
}

function assertValidPassword(password: string): void {
  if (
    typeof password !== 'string'
    || password.trim().length === 0
    || Array.from(password).length < PRIVACY_LOCK_MIN_PASSWORD_LENGTH
  ) {
    throw new Error('PRIVACY_LOCK_PASSWORD_TOO_SHORT');
  }
}

function assertValidIterations(iterations: number): void {
  if (
    typeof iterations !== 'number'
    || !Number.isInteger(iterations)
    || iterations < MIN_PBKDF2_ITERATIONS
    || iterations > MAX_PBKDF2_ITERATIONS
  ) {
    throw new Error('PRIVACY_LOCK_UNSUPPORTED');
  }
}

async function derivePasswordHash(
  cryptoApi: Crypto,
  password: string,
  salt: Uint8Array<ArrayBuffer>,
  iterations: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const keyMaterial = await cryptoApi.subtle.importKey(
    'raw',
    textEncoder.encode(password),
    'PBKDF2',
    false,
    ['deriveBits'],
  );
  const bits = await cryptoApi.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt,
      iterations,
      hash: 'SHA-256',
    },
    keyMaterial,
    HASH_BYTES * 8,
  );
  return new Uint8Array(bits);
}

export async function hashPrivacyPassword(
  password: string,
  options?: { iterations?: number; now?: number },
): Promise<Omit<PrivacyLockLocalSecret, 'id'>> {
  assertValidPassword(password);
  const iterations = options?.iterations ?? PRIVACY_LOCK_ITERATIONS;
  assertValidIterations(iterations);
  const cryptoApi = requireWebCrypto();

  const salt = new Uint8Array(new ArrayBuffer(SALT_BYTES));
  cryptoApi.getRandomValues(salt);
  const derived = await derivePasswordHash(cryptoApi, password, salt, iterations);

  return {
    saltB64: bytesToBase64(salt),
    hashB64: bytesToBase64(derived),
    iterations,
    updatedAt: options?.now ?? Date.now(),
  };
}

export async function verifyPrivacyPassword(
  password: string,
  credential: Pick<PrivacyLockLocalSecret, 'saltB64' | 'hashB64' | 'iterations'>,
): Promise<boolean> {
  if (typeof password !== 'string' || password.length === 0) return false;
  if (
    typeof credential.saltB64 !== 'string'
    || !credential.saltB64
    || typeof credential.hashB64 !== 'string'
    || !credential.hashB64
  ) {
    return false;
  }
  assertValidIterations(credential.iterations);
  let salt: Uint8Array<ArrayBuffer>;
  let expectedHash: Uint8Array<ArrayBuffer>;
  try {
    salt = base64ToBytes(credential.saltB64);
    expectedHash = base64ToBytes(credential.hashB64);
  } catch {
    return false;
  }
  if (salt.byteLength < 8 || expectedHash.byteLength !== HASH_BYTES) return false;

  const cryptoApi = requireWebCrypto();
  const actualHash = await derivePasswordHash(cryptoApi, password, salt, credential.iterations);
  return constantTimeEqual(actualHash, expectedHash);
}

function getChromeSessionStorage(): chrome.storage.SessionStorageArea | undefined {
  const session = globalThis.chrome?.storage?.session;
  if (!session || typeof session.get !== 'function' || typeof session.set !== 'function') {
    return undefined;
  }
  return session;
}

function parseSessionUnlockUntil(raw: unknown): number | undefined {
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : undefined;
}

export async function readPrivacyLockSessionUnlockUntil(): Promise<number | undefined> {
  const session = getChromeSessionStorage();
  if (session) {
    try {
      const record = await session.get(PRIVACY_UNLOCK_UNTIL_STORAGE_KEY);
      const parsed = parseSessionUnlockUntil(record?.[PRIVACY_UNLOCK_UNTIL_STORAGE_KEY]);
      if (parsed !== undefined) {
        sessionStorageWriteFailed = false;
        return parsed;
      }
      return sessionStorageWriteFailed ? memoryUnlockUntil : undefined;
    } catch {
      return memoryUnlockUntil;
    }
  }
  return memoryUnlockUntil;
}

export function parseSessionUnlockStorageValue(raw: unknown): number | undefined {
  return parseSessionUnlockUntil(raw);
}

async function writeSessionUnlockUntil(until: number): Promise<void> {
  memoryUnlockUntil = until;
  const session = getChromeSessionStorage();
  if (session) {
    try {
      await session.set({ [PRIVACY_UNLOCK_UNTIL_STORAGE_KEY]: until });
      sessionStorageWriteFailed = false;
    } catch {
      // Keep memory fallback active so readPrivacyLockSessionUnlockUntil stays consistent with unlock state.
      sessionStorageWriteFailed = true;
    }
  }
}

export async function clearSessionUnlockUntil(): Promise<void> {
  memoryUnlockUntil = undefined;
  sessionStorageWriteFailed = false;
  const session = getChromeSessionStorage();
  if (session && typeof session.remove === 'function') {
    try {
      await session.remove(PRIVACY_UNLOCK_UNTIL_STORAGE_KEY);
    } catch {
      // Ignore removal error when storage is unavailable.
    }
  }
}

function parsePrivacyLockConfigValue(raw: unknown): PrivacyLockConfig {
  let parsed = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      parsed = undefined;
    }
  }
  const rec = asRecord(parsed);
  return {
    enabled: rec?.enabled === true,
    autoLockMinutes: normalizeAutoLockMinutes(rec?.autoLockMinutes),
  };
}

interface FailedAttemptsRecord {
  failures: number;
  lockedUntil: number;
}

function parseFailedAttemptsRecord(raw: unknown): FailedAttemptsRecord {
  const rec = asRecord(raw);
  const failures = typeof rec?.failures === 'number' && Number.isFinite(rec.failures) && rec.failures >= 0
    ? Math.floor(rec.failures)
    : 0;
  const lockedUntil = typeof rec?.lockedUntil === 'number' && Number.isFinite(rec.lockedUntil) && rec.lockedUntil > 0
    ? rec.lockedUntil
    : 0;
  return { failures, lockedUntil };
}

async function readFailedAttempts(): Promise<FailedAttemptsRecord> {
  return parseFailedAttemptsRecord(await readJsonLocalHandle<unknown>(PRIVACY_LOCK_ATTEMPTS_HANDLE_ID));
}

export async function getPrivacyLockCooldownRemainingMs(now = Date.now()): Promise<number> {
  const record = await readFailedAttempts();
  return record.lockedUntil > now ? record.lockedUntil - now : 0;
}

export async function resetPrivacyLockAttempts(): Promise<void> {
  await deleteLocalHandle(PRIVACY_LOCK_ATTEMPTS_HANDLE_ID);
}

async function assertNotRateLimited(now: number): Promise<void> {
  const record = await readFailedAttempts();
  if (record.lockedUntil > now) {
    throw new Error('PRIVACY_LOCK_RATE_LIMITED');
  }
}

async function recordFailedPasswordAttempt(now: number): Promise<FailedAttemptsRecord> {
  return db.transaction('rw', db.localHandles, async () => {
    const rawRow = await db.localHandles.get(PRIVACY_LOCK_ATTEMPTS_HANDLE_ID);
    let parsed: unknown;
    if (typeof rawRow?.value === 'string' && rawRow.value) {
      try {
        parsed = JSON.parse(rawRow.value) as unknown;
      } catch {
        parsed = undefined;
      }
    }
    const prev = parseFailedAttemptsRecord(parsed);
    const failures = prev.failures + 1;
    let lockedUntil = 0;
    if (failures >= PRIVACY_LOCK_LONG_COOLDOWN_THRESHOLD) {
      lockedUntil = now + PRIVACY_LOCK_LONG_COOLDOWN_MS;
    } else if (failures >= PRIVACY_LOCK_MAX_FREE_ATTEMPTS) {
      lockedUntil = now + PRIVACY_LOCK_SHORT_COOLDOWN_MS;
    }
    const next: FailedAttemptsRecord = { failures, lockedUntil };
    await db.localHandles.put({ id: PRIVACY_LOCK_ATTEMPTS_HANDLE_ID, value: JSON.stringify(next) });
    return next;
  });
}

async function readPrivacyLockConfig(): Promise<PrivacyLockConfig> {
  const raw = await readJsonLocalHandle<unknown>(PRIVACY_LOCK_CONFIG_HANDLE_ID);
  return parsePrivacyLockConfigValue(raw);
}

async function writePrivacyLockConfig(config: PrivacyLockConfig): Promise<void> {
  await writeJsonLocalHandle(PRIVACY_LOCK_CONFIG_HANDLE_ID, {
    enabled: Boolean(config.enabled),
    autoLockMinutes: normalizeAutoLockMinutes(config.autoLockMinutes),
  });
}

function hasStoredCredential(credential: PrivacyLockLocalSecret | undefined): credential is PrivacyLockLocalSecret {
  return Boolean(credential?.id === PRIVACY_LOCK_SECRET_ID && credential.saltB64 && credential.hashB64);
}

export async function readPrivacyLockCoreState(): Promise<PrivacyLockCoreState> {
  const [config, credential] = await Promise.all([
    readPrivacyLockConfig(),
    getPrivacyLockSecret(),
  ]);
  const hasPassword = hasStoredCredential(credential);
  return {
    enabled: config.enabled && hasPassword,
    hasPassword,
    autoLockMinutes: config.autoLockMinutes,
  };
}

export function resolvePrivacyLockStatus(
  core: PrivacyLockCoreState,
  unlockUntil: number | undefined,
  now = Date.now(),
): { status: PrivacyLockStatus; expired: boolean } {
  if (!core.enabled) {
    return {
      status: {
        enabled: false,
        hasPassword: core.hasPassword,
        unlocked: false,
        unlockExpiresAt: null,
        autoLockMinutes: core.autoLockMinutes,
      },
      expired: false,
    };
  }

  if (unlockUntil === SESSION_UNLOCK_NO_EXPIRY) {
    return {
      status: {
        enabled: true,
        hasPassword: true,
        unlocked: true,
        unlockExpiresAt: null,
        autoLockMinutes: core.autoLockMinutes,
      },
      expired: false,
    };
  }

  if (typeof unlockUntil === 'number' && unlockUntil > now) {
    return {
      status: {
        enabled: true,
        hasPassword: true,
        unlocked: true,
        unlockExpiresAt: unlockUntil,
        autoLockMinutes: core.autoLockMinutes,
      },
      expired: false,
    };
  }

  return {
    status: {
      enabled: true,
      hasPassword: true,
      unlocked: false,
      unlockExpiresAt: null,
      autoLockMinutes: core.autoLockMinutes,
    },
    expired: typeof unlockUntil === 'number' && unlockUntil <= now,
  };
}

function computeUnlockUntil(autoLockMinutes: PrivacyAutoLockMinutes, now: number): number {
  return autoLockMinutes === 0 ? SESSION_UNLOCK_NO_EXPIRY : now + autoLockMinutes * MINUTE_MS;
}

export async function getPrivacyLockStatus(now = Date.now()): Promise<PrivacyLockStatus> {
  const [core, unlockUntil] = await Promise.all([
    readPrivacyLockCoreState(),
    readPrivacyLockSessionUnlockUntil(),
  ]);
  const { status, expired } = resolvePrivacyLockStatus(core, unlockUntil, now);
  // Expired session timestamp: clear lazily so storage stays clean.
  if (expired) {
    void clearSessionUnlockUntil();
  }
  return status;
}

export async function enablePrivacyLock(
  password: string,
  autoLockMinutes?: PrivacyAutoLockMinutes,
  options?: { iterations?: number; now?: number },
): Promise<PrivacyLockStatus> {
  const preState = await readPrivacyLockCoreState();
  if (preState.enabled) {
    throw new Error('PRIVACY_LOCK_ALREADY_ENABLED');
  }
  // Hash outside the IndexedDB transaction because WebCrypto awaits auto-commit IDB transactions.
  const credential = await hashPrivacyPassword(password, options);
  await db.transaction('rw', [db.localSecrets, db.localHandles], async () => {
    const [configRow, secretRow] = await Promise.all([
      db.localHandles.get(PRIVACY_LOCK_CONFIG_HANDLE_ID),
      db.localSecrets.get(PRIVACY_LOCK_SECRET_ID),
    ]);
    const existingConfig = parsePrivacyLockConfigValue(configRow?.value);
    const existingSecret = secretRow?.id === PRIVACY_LOCK_SECRET_ID ? secretRow : undefined;
    if (existingConfig.enabled && hasStoredCredential(existingSecret)) {
      throw new Error('PRIVACY_LOCK_ALREADY_ENABLED');
    }
    const nextAutoLock = autoLockMinutes !== undefined
      ? normalizeAutoLockMinutes(autoLockMinutes)
      : existingConfig.autoLockMinutes;
    await db.localSecrets.put({
      id: PRIVACY_LOCK_SECRET_ID,
      saltB64: credential.saltB64,
      hashB64: credential.hashB64,
      iterations: credential.iterations,
      updatedAt: credential.updatedAt,
    });
    await db.localHandles.put({
      id: PRIVACY_LOCK_CONFIG_HANDLE_ID,
      value: JSON.stringify({ enabled: true, autoLockMinutes: nextAutoLock }),
    });
    await db.localHandles.delete(PRIVACY_LOCK_ATTEMPTS_HANDLE_ID);
  });
  await clearSessionUnlockUntil();
  const status = await getPrivacyLockStatus(options?.now);
  emitPrivacyLockChanged(status);
  return status;
}

export async function changePrivacyPassword(
  currentPassword: string,
  nextPassword: string,
  options?: { iterations?: number; now?: number },
): Promise<PrivacyLockStatus> {
  const now = options?.now ?? Date.now();
  const [config, credential] = await Promise.all([readPrivacyLockConfig(), getPrivacyLockSecret()]);
  if (!config.enabled || !hasStoredCredential(credential)) {
    throw new Error('PRIVACY_LOCK_NOT_ENABLED');
  }
  await assertNotRateLimited(now);
  const verified = await verifyPrivacyPassword(currentPassword, credential);
  if (!verified) {
    await recordFailedPasswordAttempt(now);
    throw new Error('PRIVACY_LOCK_WRONG_PASSWORD');
  }
  const nextCredential = await hashPrivacyPassword(nextPassword, options);
  await db.transaction('rw', [db.localSecrets, db.localHandles], async () => {
    const [configRow, secretRow] = await Promise.all([
      db.localHandles.get(PRIVACY_LOCK_CONFIG_HANDLE_ID),
      db.localSecrets.get(PRIVACY_LOCK_SECRET_ID),
    ]);
    const latestConfig = parsePrivacyLockConfigValue(configRow?.value);
    const latestSecret = secretRow?.id === PRIVACY_LOCK_SECRET_ID ? secretRow : undefined;
    if (!latestConfig.enabled || !hasStoredCredential(latestSecret)) {
      throw new Error('PRIVACY_LOCK_NOT_ENABLED');
    }
    if (latestSecret.saltB64 !== credential.saltB64 || latestSecret.hashB64 !== credential.hashB64) {
      throw new Error('PRIVACY_LOCK_WRONG_PASSWORD');
    }
    await db.localSecrets.put({
      id: PRIVACY_LOCK_SECRET_ID,
      saltB64: nextCredential.saltB64,
      hashB64: nextCredential.hashB64,
      iterations: nextCredential.iterations,
      updatedAt: nextCredential.updatedAt,
    });
    await db.localHandles.delete(PRIVACY_LOCK_ATTEMPTS_HANDLE_ID);
  });
  await clearSessionUnlockUntil();
  const status = await getPrivacyLockStatus(options?.now);
  emitPrivacyLockChanged(status);
  return status;
}

export async function disablePrivacyLock(currentPassword: string, now = Date.now()): Promise<PrivacyLockStatus> {
  const [config, credential] = await Promise.all([readPrivacyLockConfig(), getPrivacyLockSecret()]);
  if (!config.enabled || !hasStoredCredential(credential)) {
    throw new Error('PRIVACY_LOCK_NOT_ENABLED');
  }
  await assertNotRateLimited(now);
  const verified = await verifyPrivacyPassword(currentPassword, credential);
  if (!verified) {
    await recordFailedPasswordAttempt(now);
    throw new Error('PRIVACY_LOCK_WRONG_PASSWORD');
  }
  await db.transaction('rw', [db.localSecrets, db.localHandles], async () => {
    const [configRow, secretRow] = await Promise.all([
      db.localHandles.get(PRIVACY_LOCK_CONFIG_HANDLE_ID),
      db.localSecrets.get(PRIVACY_LOCK_SECRET_ID),
    ]);
    const latestConfig = parsePrivacyLockConfigValue(configRow?.value);
    const latestSecret = secretRow?.id === PRIVACY_LOCK_SECRET_ID ? secretRow : undefined;
    if (!latestConfig.enabled || !hasStoredCredential(latestSecret)) {
      throw new Error('PRIVACY_LOCK_NOT_ENABLED');
    }
    if (latestSecret.saltB64 !== credential.saltB64 || latestSecret.hashB64 !== credential.hashB64) {
      throw new Error('PRIVACY_LOCK_WRONG_PASSWORD');
    }
    await db.localHandles.put({
      id: PRIVACY_LOCK_CONFIG_HANDLE_ID,
      value: JSON.stringify({ enabled: false, autoLockMinutes: latestConfig.autoLockMinutes }),
    });
    await db.localSecrets.delete(PRIVACY_LOCK_SECRET_ID);
    await db.localHandles.delete(PRIVACY_LOCK_ATTEMPTS_HANDLE_ID);
  });
  await clearSessionUnlockUntil();
  const status = await getPrivacyLockStatus(now);
  emitPrivacyLockChanged(status);
  return status;
}

export async function setPrivacyAutoLockMinutes(
  minutes: PrivacyAutoLockMinutes,
  now = Date.now(),
): Promise<PrivacyLockStatus> {
  const nextMinutes = normalizeAutoLockMinutes(minutes);
  const currentStatus = await getPrivacyLockStatus(now);
  if (currentStatus.enabled && !currentStatus.unlocked) {
    throw new Error('PRIVACY_LOCK_LOCKED');
  }
  await writePrivacyLockConfig({ enabled: currentStatus.enabled, autoLockMinutes: nextMinutes });
  if (currentStatus.enabled && currentStatus.unlocked) {
    await writeSessionUnlockUntil(computeUnlockUntil(nextMinutes, now));
  }
  const status = await getPrivacyLockStatus(now);
  emitPrivacyLockChanged(status);
  return status;
}

export async function unlockPrivacyMode(password: string, now = Date.now()): Promise<boolean> {
  const [config, credential] = await Promise.all([readPrivacyLockConfig(), getPrivacyLockSecret()]);
  if (!config.enabled || !hasStoredCredential(credential)) {
    return true;
  }
  await assertNotRateLimited(now);
  const verified = await verifyPrivacyPassword(password, credential);
  if (!verified) {
    await recordFailedPasswordAttempt(now);
    return false;
  }
  await resetPrivacyLockAttempts();
  await writeSessionUnlockUntil(computeUnlockUntil(config.autoLockMinutes, now));
  const status = await getPrivacyLockStatus(now);
  emitPrivacyLockChanged(status);
  return true;
}

/**
 * Verifies the configured privacy password freshly without relying on or mutating
 * the current session unlock state (used to gate sensitive local operations such
 * as copying portable sync credentials to the clipboard).
 */
export async function verifyCurrentPrivacyPassword(password: string, now = Date.now()): Promise<boolean> {
  const [config, credential] = await Promise.all([readPrivacyLockConfig(), getPrivacyLockSecret()]);
  if (!config.enabled || !hasStoredCredential(credential)) {
    throw new Error('PRIVACY_LOCK_NOT_ENABLED');
  }
  await assertNotRateLimited(now);
  const verified = await verifyPrivacyPassword(password, credential);
  if (!verified) {
    await recordFailedPasswordAttempt(now);
    return false;
  }
  await resetPrivacyLockAttempts();
  return true;
}

export async function lockPrivacyMode(): Promise<void> {
  await clearSessionUnlockUntil();
  const status = await getPrivacyLockStatus();
  emitPrivacyLockChanged(status);
}

export function isPrivateContentLocked(status: Pick<PrivacyLockStatus, 'enabled' | 'unlocked'>): boolean {
  return status.enabled && !status.unlocked;
}

export function isProjectLocked(
  projectId: string | null | undefined,
  privateProjectIds: ReadonlySet<string>,
  locked: boolean,
): boolean {
  return Boolean(locked && projectId && privateProjectIds.has(projectId));
}

export function isBookmarkFolderLocked(
  roots: readonly chrome.bookmarks.BookmarkTreeNode[] | undefined,
  folderId: string | undefined,
  privateFolderIds: ReadonlySet<string>,
  locked: boolean,
): boolean {
  return Boolean(locked && folderId && isBookmarkFolderPrivate(roots, folderId, privateFolderIds));
}

export function filterVisibleBoardItems<T extends Pick<Item, 'projectId'>>(
  items: readonly T[],
  privateProjectIds: ReadonlySet<string>,
  locked: boolean,
): T[] {
  if (!locked || privateProjectIds.size === 0) return [...items];
  return items.filter(item => !(item.projectId && privateProjectIds.has(item.projectId)));
}

export function isTrashedBookmarkLocked(
  entry: Pick<TrashedBookmark, 'parentId' | 'parentTitle' | 'isPrivate'>,
  roots: readonly chrome.bookmarks.BookmarkTreeNode[] | undefined,
  privateFolderIds: ReadonlySet<string>,
  locked: boolean,
): boolean {
  if (!locked) return false;
  if (entry.isPrivate) return true;
  if (!privateFolderIds.size) return false;
  if (privateFolderIds.has(entry.parentId)) return true;
  return isBookmarkFolderPrivate(roots, entry.parentId, privateFolderIds);
}

export function filterVisibleTrashedBookmarks<T extends Pick<TrashedBookmark, 'parentId' | 'parentTitle' | 'isPrivate'>>(
  entries: readonly T[],
  roots: readonly chrome.bookmarks.BookmarkTreeNode[] | undefined,
  privateFolderIds: ReadonlySet<string>,
  locked: boolean,
): T[] {
  if (!locked) return [...entries];
  return entries.filter(entry => !isTrashedBookmarkLocked(entry, roots, privateFolderIds, true));
}

/**
 * Strips private bookmark folders and their entire subtrees from a Chrome bookmark tree
 * when privacy lock is active (used to prevent search & locate leaks).
 */
export function stripLockedPrivateBookmarkNodes(
  roots: readonly chrome.bookmarks.BookmarkTreeNode[],
  privateFolderIds: ReadonlySet<string>,
  locked: boolean,
): chrome.bookmarks.BookmarkTreeNode[] {
  if (!locked || privateFolderIds.size === 0) return [...roots];
  const prune = (nodes: readonly chrome.bookmarks.BookmarkTreeNode[]): chrome.bookmarks.BookmarkTreeNode[] => {
    const out: chrome.bookmarks.BookmarkTreeNode[] = [];
    for (const node of nodes) {
      if (node.url === undefined && privateFolderIds.has(node.id)) continue;
      if (node.children) {
        out.push({ ...node, children: prune(node.children) });
      } else {
        out.push(node);
      }
    }
    return out;
  };
  return prune(roots);
}
