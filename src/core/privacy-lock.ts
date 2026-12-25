import { isBookmarkFolderPrivate } from './ai/bookmark-lens';
import type { TrashedBookmark } from './bookmark-trash';
import {
  clearPrivacyLockSecret,
  getPrivacyLockSecret,
  readJsonLocalHandle,
  savePrivacyLockSecret,
  writeJsonLocalHandle,
} from './db/library';
import type { Item, PrivacyLockLocalSecret } from './db/types';
import { asRecord } from './sync/shared';

export const PRIVACY_LOCK_SECRET_ID = 'privacy-lock-credential' as const;
export const PRIVACY_LOCK_CONFIG_HANDLE_ID = 'privacy-lock-config' as const;
export const PRIVACY_UNLOCK_UNTIL_STORAGE_KEY = 'dotmark_privacy_unlock_until' as const;
export const PRIVACY_LOCK_CHANGED_MESSAGE = 'DOTMARK_PRIVACY_LOCK_CHANGED' as const;

export const PRIVACY_LOCK_ITERATIONS = 250_000;
export const PRIVACY_LOCK_MIN_PASSWORD_LENGTH = 4;
export const PRIVACY_AUTO_LOCK_OPTIONS = [5, 15, 30, 0] as const;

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

export type PrivacyLockErrorCode =
  | 'PRIVACY_LOCK_PASSWORD_TOO_SHORT'
  | 'PRIVACY_LOCK_WRONG_PASSWORD'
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
const SESSION_UNLOCK_NO_EXPIRY = Number.MAX_SAFE_INTEGER;

const textEncoder = new TextEncoder();

// Clean in-memory fallback when chrome.storage.session is unavailable (e.g. non-session or unit test contexts).
let memoryUnlockUntil: number | undefined;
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

async function readSessionUnlockUntil(): Promise<number | undefined> {
  const session = getChromeSessionStorage();
  if (session) {
    try {
      const record = await session.get(PRIVACY_UNLOCK_UNTIL_STORAGE_KEY);
      const raw = record?.[PRIVACY_UNLOCK_UNTIL_STORAGE_KEY];
      return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : undefined;
    } catch {
      return undefined;
    }
  }
  return memoryUnlockUntil;
}

async function writeSessionUnlockUntil(until: number): Promise<void> {
  memoryUnlockUntil = until;
  const session = getChromeSessionStorage();
  if (session) {
    try {
      await session.set({ [PRIVACY_UNLOCK_UNTIL_STORAGE_KEY]: until });
    } catch {
      // Keep memory fallback updated if storage write fails unexpectedly.
    }
  }
}

async function clearSessionUnlockUntil(): Promise<void> {
  memoryUnlockUntil = undefined;
  const session = getChromeSessionStorage();
  if (session && typeof session.remove === 'function') {
    try {
      await session.remove(PRIVACY_UNLOCK_UNTIL_STORAGE_KEY);
    } catch {
      // Ignore removal error when storage is unavailable.
    }
  }
}

async function readPrivacyLockConfig(): Promise<PrivacyLockConfig> {
  const raw = await readJsonLocalHandle<unknown>(PRIVACY_LOCK_CONFIG_HANDLE_ID);
  const rec = asRecord(raw);
  return {
    enabled: rec?.enabled === true,
    autoLockMinutes: normalizeAutoLockMinutes(rec?.autoLockMinutes),
  };
}

async function writePrivacyLockConfig(config: PrivacyLockConfig): Promise<void> {
  await writeJsonLocalHandle(PRIVACY_LOCK_CONFIG_HANDLE_ID, {
    enabled: Boolean(config.enabled),
    autoLockMinutes: normalizeAutoLockMinutes(config.autoLockMinutes),
  });
}

function computeUnlockUntil(autoLockMinutes: PrivacyAutoLockMinutes, now: number): number {
  return autoLockMinutes === 0 ? SESSION_UNLOCK_NO_EXPIRY : now + autoLockMinutes * MINUTE_MS;
}

export async function getPrivacyLockStatus(now = Date.now()): Promise<PrivacyLockStatus> {
  const [config, credential, unlockUntil] = await Promise.all([
    readPrivacyLockConfig(),
    getPrivacyLockSecret(),
    readSessionUnlockUntil(),
  ]);
  const hasPassword = Boolean(credential?.saltB64 && credential?.hashB64);
  const enabled = config.enabled && hasPassword;

  if (!enabled) {
    return {
      enabled: false,
      hasPassword,
      unlocked: false,
      unlockExpiresAt: null,
      autoLockMinutes: config.autoLockMinutes,
    };
  }

  if (unlockUntil === SESSION_UNLOCK_NO_EXPIRY) {
    return {
      enabled: true,
      hasPassword: true,
      unlocked: true,
      unlockExpiresAt: null,
      autoLockMinutes: config.autoLockMinutes,
    };
  }

  if (typeof unlockUntil === 'number' && unlockUntil > now) {
    return {
      enabled: true,
      hasPassword: true,
      unlocked: true,
      unlockExpiresAt: unlockUntil,
      autoLockMinutes: config.autoLockMinutes,
    };
  }

  // Expired session timestamp: clear lazily so storage stays clean.
  if (typeof unlockUntil === 'number' && unlockUntil <= now) {
    void clearSessionUnlockUntil();
  }

  return {
    enabled: true,
    hasPassword: true,
    unlocked: false,
    unlockExpiresAt: null,
    autoLockMinutes: config.autoLockMinutes,
  };
}

export async function enablePrivacyLock(
  password: string,
  autoLockMinutes?: PrivacyAutoLockMinutes,
  options?: { iterations?: number; now?: number },
): Promise<PrivacyLockStatus> {
  const existing = await readPrivacyLockConfig();
  const nextAutoLock = autoLockMinutes !== undefined
    ? normalizeAutoLockMinutes(autoLockMinutes)
    : existing.autoLockMinutes;
  const credential = await hashPrivacyPassword(password, options);
  await savePrivacyLockSecret(credential);
  await writePrivacyLockConfig({ enabled: true, autoLockMinutes: nextAutoLock });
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
  const [config, credential] = await Promise.all([readPrivacyLockConfig(), getPrivacyLockSecret()]);
  if (!config.enabled || !credential) {
    throw new Error('PRIVACY_LOCK_NOT_ENABLED');
  }
  const verified = await verifyPrivacyPassword(currentPassword, credential);
  if (!verified) {
    throw new Error('PRIVACY_LOCK_WRONG_PASSWORD');
  }
  const nextCredential = await hashPrivacyPassword(nextPassword, options);
  await savePrivacyLockSecret(nextCredential);
  await clearSessionUnlockUntil();
  const status = await getPrivacyLockStatus(options?.now);
  emitPrivacyLockChanged(status);
  return status;
}

export async function disablePrivacyLock(currentPassword: string): Promise<PrivacyLockStatus> {
  const [config, credential] = await Promise.all([readPrivacyLockConfig(), getPrivacyLockSecret()]);
  if (!config.enabled || !credential) {
    throw new Error('PRIVACY_LOCK_NOT_ENABLED');
  }
  const verified = await verifyPrivacyPassword(currentPassword, credential);
  if (!verified) {
    throw new Error('PRIVACY_LOCK_WRONG_PASSWORD');
  }
  await writePrivacyLockConfig({ enabled: false, autoLockMinutes: config.autoLockMinutes });
  await clearPrivacyLockSecret();
  await clearSessionUnlockUntil();
  const status = await getPrivacyLockStatus();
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
  if (!config.enabled || !credential) {
    return true;
  }
  const verified = await verifyPrivacyPassword(password, credential);
  if (!verified) return false;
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
export async function verifyCurrentPrivacyPassword(password: string): Promise<boolean> {
  const [config, credential] = await Promise.all([readPrivacyLockConfig(), getPrivacyLockSecret()]);
  if (!config.enabled || !credential) {
    throw new Error('PRIVACY_LOCK_NOT_ENABLED');
  }
  return verifyPrivacyPassword(password, credential);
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
