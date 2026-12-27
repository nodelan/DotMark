// Ported and adapted from LaterOn (MIT License, Copyright (c) 2026 yiiiii).
// Source: background.js at a1a531325e4237f94a74a626296261991b16b4e0.
import { getPrivateProjectIds } from '../core/ai/privacy-folders';
import { db } from '../core/db/database';
import { AI_PRIVATE_PROJECTS_HANDLE_ID } from '../core/db/handle-ids';
import type { Item } from '../core/db/types';
import {
  getPrivacyLockStatus, isPrivateContentLocked, onPrivacyLockChanged,
  PRIVACY_LOCK_CONFIG_HANDLE_ID, PRIVACY_LOCK_SECRET_ID, type PrivacyLockStatus,
} from '../core/privacy-lock';
import { escapeHtml } from '../core/sync/shared';

const MAX_SUGGESTIONS = 5;

interface IndexedEntry {
  item: Item;
  titleLower: string;
  haystackLower: string;
  isPrivate: boolean;
}

let sessionActive = false;
let cachedIndex: IndexedEntry[] | undefined;
let loadingIndex: Promise<IndexedEntry[]> | undefined;
let cacheVersion = 0;

let cachedLockStatus: PrivacyLockStatus | undefined;
let loadingLockStatus: Promise<PrivacyLockStatus> | undefined;
let lockStatusVersion = 0;

onPrivacyLockChanged(nextStatus => {
  lockStatusVersion++;
  cachedLockStatus = nextStatus;
  loadingLockStatus = undefined;
});

export function invalidateOmniboxPrivacyStatus(): void {
  lockStatusVersion++;
  cachedLockStatus = undefined;
  loadingLockStatus = undefined;
}

function handleLocalHandleMutation(primKey: unknown): void {
  if (primKey === AI_PRIVATE_PROJECTS_HANDLE_ID) {
    invalidateOmniboxCache();
  } else if (primKey === PRIVACY_LOCK_CONFIG_HANDLE_ID) {
    invalidateOmniboxPrivacyStatus();
  }
}

db.localHandles.hook('creating', primKey => { handleLocalHandleMutation(primKey); });
db.localHandles.hook('updating', (_mods, primKey) => { handleLocalHandleMutation(primKey); });
db.localHandles.hook('deleting', primKey => { handleLocalHandleMutation(primKey); });
db.localSecrets.hook('creating', primKey => { if (primKey === PRIVACY_LOCK_SECRET_ID) invalidateOmniboxPrivacyStatus(); });
db.localSecrets.hook('updating', (_mods, primKey) => { if (primKey === PRIVACY_LOCK_SECRET_ID) invalidateOmniboxPrivacyStatus(); });
db.localSecrets.hook('deleting', primKey => { if (primKey === PRIVACY_LOCK_SECRET_ID) invalidateOmniboxPrivacyStatus(); });

async function getCachedPrivacyLockStatus(now = Date.now()): Promise<PrivacyLockStatus> {
  if (cachedLockStatus) {
    if (!cachedLockStatus.enabled || !cachedLockStatus.unlocked) {
      return cachedLockStatus;
    }
    if (cachedLockStatus.unlockExpiresAt === null || cachedLockStatus.unlockExpiresAt > now) {
      return cachedLockStatus;
    }
    // Cached unlock expired locally: refresh from storage (which also clears expired session key).
    cachedLockStatus = undefined;
  }
  if (loadingLockStatus) return loadingLockStatus;
  const version = lockStatusVersion;
  const task = getPrivacyLockStatus(now).then(status => {
    if (lockStatusVersion === version) cachedLockStatus = status;
    return status;
  }).finally(() => {
    if (loadingLockStatus === task) loadingLockStatus = undefined;
  });
  loadingLockStatus = task;
  return task;
}

function insertTopMatch(top: Array<{ item: Item; score: number }>, item: Item, score: number) {
  let pos = top.length;
  while (pos > 0) {
    const prev = top[pos - 1]!;
    if (prev.score > score || (prev.score === score && prev.item.savedAt >= item.savedAt)) break;
    pos--;
  }
  if (pos >= MAX_SUGGESTIONS) return;
  top.splice(pos, 0, { item, score });
  if (top.length > MAX_SUGGESTIONS) top.pop();
}

function scoreEntry(titleLower: string, haystackLower: string, phrase: string, words: readonly string[]): number {
  for (let i = 0; i < words.length; i++) {
    if (!haystackLower.includes(words[i]!)) return -1;
  }
  if (!phrase) return 0;
  if (titleLower.startsWith(phrase)) return 4;
  if (titleLower.includes(phrase)) return 3;
  for (let i = 0; i < words.length; i++) {
    if (!titleLower.includes(words[i]!)) return 1;
  }
  return 2;
}

function rankIndexed(entries: readonly IndexedEntry[], query: string, excludePrivate = false): Item[] {
  const phrase = query.trim().toLowerCase().replace(/\s+/g, ' ');
  const words = phrase ? phrase.split(' ') : [];
  const top: Array<{ item: Item; score: number }> = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    if (excludePrivate && entry.isPrivate) continue;
    const score = scoreEntry(entry.titleLower, entry.haystackLower, phrase, words);
    if (score >= 0) insertTopMatch(top, entry.item, score);
  }
  return top.map(({ item }) => item);
}

export function rankMatches(items: Item[], query: string, projectNames: ReadonlyMap<string, string>) {
  const phrase = query.trim().toLowerCase().replace(/\s+/g, ' ');
  const words = phrase ? phrase.split(' ') : [];
  const top: Array<{ item: Item; score: number }> = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    const titleLower = item.title.toLowerCase();
    const project = (item.projectId && projectNames.get(item.projectId)) || '';
    const haystackLower = `${titleLower} ${item.summary} ${item.siteName} ${item.url} ${project}`.toLowerCase();
    const score = scoreEntry(titleLower, haystackLower, phrase, words);
    if (score >= 0) insertTopMatch(top, item, score);
  }
  return top.map(({ item }) => item);
}

async function buildOmniboxIndex(): Promise<IndexedEntry[]> {
  // Fail closed on getPrivateProjectIds() errors (never silently treat private projects as public).
  const [items, projects, privateProjectIds] = await Promise.all([
    db.items.filter(item =>
      item.entryType === 'webpage' && item.deletedAt === null && item.archivedAt === null).toArray(),
    db.projects.toArray(),
    getPrivateProjectIds(),
  ]);
  const privateSet = new Set(privateProjectIds);
  const inactive = new Set<string>();
  const activeNames = new Map<string, string>();
  for (const p of projects) {
    if (p.archivedAt !== null || p.deletedAt !== null) inactive.add(p.id);
    else activeNames.set(p.id, p.name);
  }
  const entries: IndexedEntry[] = [];
  for (const item of items) {
    if (item.projectId && inactive.has(item.projectId)) continue;
    const titleLower = item.title.toLowerCase();
    const project = (item.projectId && activeNames.get(item.projectId)) || '';
    entries.push({
      item,
      titleLower,
      haystackLower: `${titleLower} ${item.summary} ${item.siteName} ${item.url} ${project}`.toLowerCase(),
      isPrivate: Boolean(item.projectId && privateSet.has(item.projectId)),
    });
  }
  return entries;
}

function loadSessionIndex(): Promise<IndexedEntry[]> {
  if (cachedIndex) return Promise.resolve(cachedIndex);
  if (loadingIndex) return loadingIndex;
  const version = cacheVersion;
  const task = buildOmniboxIndex().then(entries => {
    if (sessionActive && cacheVersion === version) cachedIndex = entries;
    return entries;
  }).finally(() => {
    if (loadingIndex === task) loadingIndex = undefined;
  });
  loadingIndex = task;
  return task;
}

export function beginOmniboxSession(): void {
  // Clear any leftover cache from a prior session (e.g. if Chromium skipped onInputCancelled).
  invalidateOmniboxCache();
  sessionActive = true;
  void loadSessionIndex().catch(() => {});
}

export function invalidateOmniboxCache(): void {
  cacheVersion++;
  cachedIndex = undefined;
  loadingIndex = undefined;
}

export function endOmniboxSession(): void {
  sessionActive = false;
  invalidateOmniboxCache();
  invalidateOmniboxPrivacyStatus();
}

export async function isItemBlockedByPrivacyLock(item: Pick<Item, 'projectId'>): Promise<boolean> {
  if (!item.projectId) return false;
  try {
    const [lockStatus, privateIds] = await Promise.all([
      getCachedPrivacyLockStatus(),
      getPrivateProjectIds(),
    ]);
    return isPrivateContentLocked(lockStatus) && privateIds.includes(item.projectId);
  } catch {
    // Fail closed if privacy lock state or private project list cannot be read.
    return true;
  }
}

export async function searchLibrary(query: string) {
  const [entries, lockStatus] = await Promise.all([
    sessionActive ? loadSessionIndex() : buildOmniboxIndex(),
    getCachedPrivacyLockStatus(),
  ]);
  return rankIndexed(entries, query, isPrivateContentLocked(lockStatus));
}

export function suggestion(item: Item): chrome.omnibox.SuggestResult {
  return {
    content: item.url,
    description: `<match>${escapeHtml(item.title.slice(0, 110))}</match> <dim>· ${escapeHtml(item.siteName)}</dim>`,
  };
}
