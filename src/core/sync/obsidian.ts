import {
  applyRemoteBoardMerge, deleteLocalHandle, exportLibraryData, getBoardDeviceId, getBoardSyncSnapshot,
  getLocalHandle, hasLocalHandle, listActiveLibrarySnapshot, logDiagnostic, onLibraryMutated, setLocalHandle, webUrl,
} from '../db/library';
import type { Item, Note, Project, ReadState } from '../db/types';
import { canonicalKey } from '../lateron/url';
import {
  formatHlc, hashNoteContent, mergeBoardSnapshots, PURGE_TOMBSTONE_TTL_MS, stripLocalOnlyItemFields,
} from './board-merge';
import { buildDotMarkJson } from './transfer';
import type {
  BoardSyncSnapshot, DotMarkJsonSnapshot, ObsidianExportResult, ObsidianInitialSyncContext,
  ObsidianInitialSyncMode, ObsidianLastSync, ObsidianNoteEdit, ObsidianSyncStateFile, PurgeTombstone,
  SyncedItem, SyncedNote, SyncedProject,
} from './types';
import { createZip, type ZipEntry } from './zip';

export const OBSIDIAN_HANDLE_ID = 'obsidian-vault';
export const OBSIDIAN_SUBDIR_ID = 'obsidian-subdir';
export const OBSIDIAN_LAST_SYNC_ID = 'obsidian-last-sync';
export const OBSIDIAN_PENDING_SYNC_ID = 'obsidian-sync-pending';
export const OBSIDIAN_SYNCED_FOLDERS_ID = 'obsidian-synced-folders';
export const OBSIDIAN_LAST_NOTE_HASHES_ID = 'obsidian-last-note-hashes';
export const OBSIDIAN_VAULT_SYNC_ID = 'obsidian-vault-sync-id';
export const OBSIDIAN_PRE_SYNC_SAFETY_BACKUP_ID = 'obsidian-pre-sync-safety-backup';
export const OBSIDIAN_SYNC_MESSAGE = 'DOTMARK_OBSIDIAN_SYNC_TRIGGER';
export const OBSIDIAN_INDEX_FILE = 'Index.md';
export const OBSIDIAN_STATE_FILE = '.dotmark-sync-state.json';
export const OBSIDIAN_LOCK_FILE = '.dotmark-sync.lock';
export const OBSIDIAN_LOCK_PREFIX = '.dotmark-lock-';
export const DEFAULT_OBSIDIAN_SUBDIR = 'DotMark';
export const UNSORTED_FOLDER_NAME = 'Unsorted';
export const ARCHIVE_FOLDER_NAME = 'Archive';
export const MANAGED_START = '<!-- dotmark:start -->';
export const MANAGED_END = '<!-- dotmark:end -->';

const DEFAULT_LOCK_TTL_MS = 30_000;
const DEFAULT_LOCK_WAIT_MS = 8_000;
const DEFAULT_LOCK_RETRY_MS = 120;
const DEFAULT_LOCK_SETTLE_MS = 35;
const DEFAULT_AUTO_SYNC_DELAY_MS = 350;
const DEFAULT_PULL_COOLDOWN_MS = 10_000;
const DEFAULT_POLL_INTERVAL_MS = 60_000;
const MAX_BUSY_RETRIES = 4;

export interface VaultFileWriter {
  write(data: string): Promise<void>;
  close(): Promise<void>;
}

export interface VaultFileHandle {
  kind: 'file';
  name: string;
  getFile(): Promise<{ text(): Promise<string>; lastModified?: number }>;
  createWritable(): Promise<VaultFileWriter>;
}

export interface VaultDirectoryHandle {
  kind: 'directory';
  name: string;
  queryPermission(options: { mode: 'readwrite' }): Promise<PermissionState>;
  requestPermission(options: { mode: 'readwrite' }): Promise<PermissionState>;
  getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<VaultDirectoryHandle>;
  getFileHandle(name: string, options?: { create?: boolean }): Promise<VaultFileHandle>;
  removeEntry(name: string, options?: { recursive?: boolean }): Promise<void>;
  entries(): AsyncIterableIterator<[string, VaultFileHandle | VaultDirectoryHandle]>;
}

export interface ObsidianVaultState {
  supported: boolean;
  connected: boolean;
  vaultName?: string;
  permission?: PermissionState;
  subdir: string;
  lastSync?: ObsidianLastSync;
  pendingSync?: boolean;
  vaultSyncId?: string;
}

export interface ObsidianExportOptions {
  clientId?: string;
  lockTtlMs?: number;
  maxLockWaitMs?: number;
  lockRetryMs?: number;
  lockSettleMs?: number;
  source?: 'manual' | 'auto';
  onlyIfPending?: boolean;
  initialSyncMode?: ObsidianInitialSyncMode;
  requireInitialChoice?: boolean;
}

const READWRITE = { mode: 'readwrite' } as const;

type DirectoryPickerWindow = typeof globalThis & {
  showDirectoryPicker?: (options: typeof READWRITE) => Promise<VaultDirectoryHandle>;
};

type WebLocksNavigator = Navigator & {
  locks?: {
    request<T>(name: string, callback: () => Promise<T>): Promise<T>;
  };
};

interface VaultLockPayload {
  clientId: string;
  acquiredAt: number;
  expiresAt: number;
}

function createUuid(): string {
  if (typeof crypto?.randomUUID === 'function') return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

const DEFAULT_CLIENT_ID = createUuid();

// Layer 1: In-process async mutex chain + browser-wide Web Locks API serialization.
let inProcessSyncTail: Promise<void> = Promise.resolve();

async function withInProcessLock<T>(task: () => Promise<T>): Promise<T> {
  const previous = inProcessSyncTail;
  let release!: () => void;
  inProcessSyncTail = new Promise<void>(resolve => { release = resolve; });
  await previous;
  try {
    return await task();
  } finally {
    release();
  }
}

async function withBrowserSyncLock<T>(task: () => Promise<T>): Promise<T> {
  return withInProcessLock(async () => {
    const locks = (globalThis.navigator as WebLocksNavigator | undefined)?.locks;
    if (locks && typeof locks.request === 'function') {
      return locks.request('dotmark:obsidian-sync', task);
    }
    return task();
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => { setTimeout(resolve, ms); });
}

export function supportsDirectoryPicker(): boolean {
  return typeof (globalThis as DirectoryPickerWindow).showDirectoryPicker === 'function';
}

export function safeVaultSegment(raw: string, fallback: string): string {
  const cleaned = raw
    .replace(/[\\/:*?"<>|#^[\]]+/g, '-')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s-]+|[.\s-]+$/g, '')
    .slice(0, 80)
    .trim();
  return cleaned || fallback;
}

export function normalizeSubdir(raw: string | undefined): string {
  return safeVaultSegment(raw ?? '', DEFAULT_OBSIDIAN_SUBDIR);
}

export async function getObsidianSubdir(): Promise<string> {
  const stored = await getLocalHandle<string>(OBSIDIAN_SUBDIR_ID);
  return normalizeSubdir(stored);
}

export async function saveObsidianSubdir(subdir: string): Promise<string> {
  const normalized = normalizeSubdir(subdir);
  await setLocalHandle(OBSIDIAN_SUBDIR_ID, normalized);
  return normalized;
}

export async function getStoredVaultHandle(): Promise<VaultDirectoryHandle | undefined> {
  const value = await getLocalHandle<FileSystemDirectoryHandle | string>(OBSIDIAN_HANDLE_ID);
  if (!value || typeof value === 'string') return undefined;
  return value as unknown as VaultDirectoryHandle;
}

export async function getLastObsidianSync(): Promise<ObsidianLastSync | undefined> {
  const raw = await getLocalHandle<string>(OBSIDIAN_LAST_SYNC_ID);
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<ObsidianLastSync>;
    if (typeof parsed.at !== 'number' || typeof parsed.subdir !== 'string') return undefined;
    return {
      at: parsed.at,
      vaultName: typeof parsed.vaultName === 'string' ? parsed.vaultName : '',
      subdir: parsed.subdir,
      created: parsed.created ?? 0,
      updated: parsed.updated ?? 0,
      moved: parsed.moved ?? 0,
      unchanged: parsed.unchanged ?? 0,
      foldersCreated: parsed.foldersCreated ?? 0,
      ...(typeof parsed.vaultSyncId === 'string' ? { vaultSyncId: parsed.vaultSyncId } : {}),
      ...(typeof parsed.stateUpdatedAt === 'number' ? { stateUpdatedAt: parsed.stateUpdatedAt } : {}),
    };
  } catch {
    return undefined;
  }
}

export async function getObsidianVaultState(): Promise<ObsidianVaultState> {
  const [handle, subdir, lastSync, pendingFlag, vaultSyncId] = await Promise.all([
    getStoredVaultHandle(),
    getObsidianSubdir(),
    getLastObsidianSync(),
    getLocalHandle<string>(OBSIDIAN_PENDING_SYNC_ID),
    getLocalHandle<string>(OBSIDIAN_VAULT_SYNC_ID),
  ]);
  const supported = supportsDirectoryPicker();
  const pendingSync = pendingFlag === '1';
  if (!handle) return { supported, connected: false, subdir, lastSync, pendingSync: false };
  try {
    const permission = await handle.queryPermission(READWRITE);
    return {
      supported, connected: true, vaultName: handle.name, permission, subdir, lastSync, pendingSync,
      ...(vaultSyncId ? { vaultSyncId } : {}),
    };
  } catch {
    return {
      supported, connected: true, vaultName: handle.name, permission: 'prompt', subdir, lastSync, pendingSync,
      ...(vaultSyncId ? { vaultSyncId } : {}),
    };
  }
}

export async function chooseObsidianVault(): Promise<ObsidianVaultState> {
  const picker = (globalThis as DirectoryPickerWindow).showDirectoryPicker;
  if (!picker) throw new Error('FS_UNSUPPORTED');
  const handle = await picker(READWRITE);
  await Promise.all([
    setLocalHandle(OBSIDIAN_HANDLE_ID, handle as unknown as FileSystemDirectoryHandle),
    // Clear previous pairing ID so choosing a new Vault re-runs initial sync safety check.
    deleteLocalHandle(OBSIDIAN_VAULT_SYNC_ID),
  ]);
  const [permission, subdir, lastSync] = await Promise.all([
    handle.queryPermission(READWRITE),
    getObsidianSubdir(),
    getLastObsidianSync(),
  ]);
  return { supported: true, connected: true, vaultName: handle.name, permission, subdir, lastSync, pendingSync: false };
}

export async function reauthorizeObsidianVault(): Promise<ObsidianVaultState> {
  const [handle, subdir, lastSync, vaultSyncId] = await Promise.all([
    getStoredVaultHandle(),
    getObsidianSubdir(),
    getLastObsidianSync(),
    getLocalHandle<string>(OBSIDIAN_VAULT_SYNC_ID),
  ]);
  if (!handle) return { supported: supportsDirectoryPicker(), connected: false, subdir, lastSync };
  const permission = await handle.requestPermission(READWRITE);
  return {
    supported: supportsDirectoryPicker(),
    connected: true,
    vaultName: handle.name,
    permission,
    subdir,
    lastSync,
    pendingSync: permission !== 'granted',
    ...(vaultSyncId ? { vaultSyncId } : {}),
  };
}

export async function disconnectObsidianVault(): Promise<void> {
  await Promise.all([
    deleteLocalHandle(OBSIDIAN_HANDLE_ID),
    deleteLocalHandle(OBSIDIAN_PENDING_SYNC_ID),
    deleteLocalHandle(OBSIDIAN_SYNCED_FOLDERS_ID),
    deleteLocalHandle(OBSIDIAN_LAST_NOTE_HASHES_ID),
    deleteLocalHandle(OBSIDIAN_VAULT_SYNC_ID),
  ]);
}

function yamlString(value: string): string {
  return JSON.stringify(value.replace(/\r?\n/g, ' ').trim());
}

function formatDateYmd(timestamp: number): string {
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return '1970-01-01';
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function formatIsoTimestamp(timestamp: number): string {
  const date = new Date(timestamp);
  return Number.isFinite(date.getTime()) ? date.toISOString() : new Date(0).toISOString();
}

function escapeWikilinkAlias(value: string): string {
  return value.replaceAll('[', '(').replaceAll(']', ')').replaceAll('|', '-').replace(/\r?\n/g, ' ').trim();
}

function escapeHeadingAnchor(value: string): string {
  return value.replace(/[#|^[\]]+/g, ' ').replace(/\s+/g, ' ').trim();
}

export interface RenderedMarkdown {
  frontmatter: string;
  managedBody: string;
}

// Privacy rule: Obsidian sync writes webpage metadata, project links and associated Markdown notes
// inside the managed block. Reading position (scrollY) and API secrets never leave DotMark.
export function renderItemMarkdown(
  item: Item | SyncedItem,
  projectName: string,
  note?: Note | SyncedNote,
  originalProjectName?: string,
): RenderedMarkdown {
  const savedDate = formatDateYmd(item.savedAt);
  const updatedIso = formatIsoTimestamp(item.updatedAt);
  const archivedDate = item.archivedAt !== null ? formatDateYmd(item.archivedAt) : undefined;
  const handwritten = note && note.deletedAt === null ? note.handwrittenMd.trim() : '';
  const aiSummary = note && note.deletedAt === null ? note.aiSummaryMd.trim() : '';
  const hasNote = Boolean(handwritten || aiSummary);
  const headingAnchor = escapeHeadingAnchor(projectName) || UNSORTED_FOLDER_NAME;
  const projectLink = `[[Index#${headingAnchor}|${escapeWikilinkAlias(projectName)}]]`;
  const frontmatterLines = [
    '---',
    `dotmark_id: ${item.id}`,
    `canonical_key: ${yamlString(item.canonicalKey)}`,
    `board_id: ${yamlString(item.projectId ?? '')}`,
    `url: ${yamlString(item.url)}`,
    `title: ${yamlString(item.title)}`,
    `summary: ${yamlString(item.summary)}`,
    `site_name: ${yamlString(item.siteName)}`,
    `project: ${yamlString(projectLink)}`,
    `read_state: ${item.readState}`,
    `has_note: ${hasNote}`,
    `saved_at: ${savedDate}`,
    `updated_at: ${yamlString(updatedIso)}`,
    ...(archivedDate ? ['archived: true', `archived_at: ${archivedDate}`] : []),
    '---',
  ];

  const bodyLines = [
    `# ${item.title.replace(/\r?\n/g, ' ').trim() || item.url}`,
    '',
    `- Source: [${item.siteName || item.url}](${item.url})`,
    `- Project: ${projectLink}`,
    ...(archivedDate && originalProjectName ? [`- Original board: ${originalProjectName}`] : []),
    `- Saved: ${savedDate}`,
    ...(archivedDate ? [`- Archived: ${archivedDate}`] : []),
  ];
  if (item.summary.trim()) {
    bodyLines.push('', `> ${item.summary.trim().replace(/\r?\n/g, '\n> ')}`);
  }
  if (handwritten) {
    bodyLines.push('', '## Note', '', handwritten.replace(/\r\n/g, '\n'));
  }
  if (aiSummary) {
    bodyLines.push('', '## AI Summary', '', aiSummary.replace(/\r\n/g, '\n'));
  }

  return {
    frontmatter: frontmatterLines.join('\n'),
    managedBody: bodyLines.join('\n'),
  };
}

export interface PlannedObsidianFolderEntry {
  folderSegment: string;
  fileStem: string;
  title: string;
  url: string;
  savedAt: number;
}

export interface PlannedObsidianFolder {
  kind: 'project' | 'unsorted' | 'archive';
  projectId: string | null;
  projectName: string;
  folderSegment: string;
  entries: PlannedObsidianFolderEntry[];
}

export function renderRootIndexMarkdown(
  folders: PlannedObsidianFolder[],
  title = DEFAULT_OBSIDIAN_SUBDIR,
): RenderedMarkdown {
  const projectFolders = folders.filter(folder => folder.kind === 'project');
  const unsortedFolder = folders.find(folder => folder.kind === 'unsorted');
  const archiveFolder = folders.find(folder => folder.kind === 'archive');
  const totalItems = folders.reduce((sum, folder) => sum + folder.entries.length, 0);
  const archivedCount = archiveFolder?.entries.length ?? 0;

  const frontmatter = [
    '---',
    'dotmark_index: true',
    `project_count: ${projectFolders.length}`,
    `item_count: ${totalItems}`,
    ...(archivedCount > 0 ? [`archived_count: ${archivedCount}`] : []),
    '---',
  ].join('\n');

  const bodyLines: string[] = [`# ${title}`];
  if (projectFolders.length === 0
    && (!unsortedFolder || unsortedFolder.entries.length === 0)
    && archivedCount === 0) {
    bodyLines.push('', '_No boards or pages yet._');
    return { frontmatter, managedBody: bodyLines.join('\n') };
  }

  if (projectFolders.length > 0) {
    bodyLines.push('', '## Projects');
    for (const folder of projectFolders) {
      bodyLines.push('', `### ${escapeHeadingAnchor(folder.projectName) || folder.folderSegment}`);
      if (folder.entries.length === 0) {
        bodyLines.push('- _No pages yet._');
      } else {
        for (const entry of folder.entries) {
          const alias = escapeWikilinkAlias(entry.title || entry.url);
          bodyLines.push(`- [[${entry.folderSegment}/${entry.fileStem}|${alias}]] (${formatDateYmd(entry.savedAt)})`);
        }
      }
    }
  }

  if (unsortedFolder && unsortedFolder.entries.length > 0) {
    bodyLines.push('', `## ${UNSORTED_FOLDER_NAME}`);
    for (const entry of unsortedFolder.entries) {
      const alias = escapeWikilinkAlias(entry.title || entry.url);
      bodyLines.push(`- [[${entry.folderSegment}/${entry.fileStem}|${alias}]] (${formatDateYmd(entry.savedAt)})`);
    }
  }

  if (archiveFolder && archiveFolder.entries.length > 0) {
    bodyLines.push('', `## ${ARCHIVE_FOLDER_NAME}`);
    for (const entry of archiveFolder.entries) {
      const alias = escapeWikilinkAlias(entry.title || entry.url);
      bodyLines.push(`- [[${entry.folderSegment}/${entry.fileStem}|${alias}]] (${formatDateYmd(entry.savedAt)})`);
    }
  }

  return { frontmatter, managedBody: bodyLines.join('\n') };
}

const DOTMARK_FRONTMATTER_KEYS = new Set([
  'dotmark_id',
  'canonical_key',
  'board_id',
  'dotmark_index',
  'url',
  'title',
  'summary',
  'site_name',
  'project',
  'read_state',
  'has_note',
  'saved_at',
  'updated_at',
  'archived',
  'archived_at',
  'project_count',
  'item_count',
  'archived_count',
]);

function extractCustomFrontmatterLines(existingNormalized: string): string[] {
  const match = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(existingNormalized);
  if (!match) return [];
  const rawLines = match[1]!.split('\n');
  const preserved: string[] = [];
  let keepCurrent = false;
  for (const line of rawLines) {
    const keyMatch = /^([A-Za-z0-9_-]+)\s*:/.exec(line);
    if (keyMatch) {
      keepCurrent = !DOTMARK_FRONTMATTER_KEYS.has(keyMatch[1]!);
      if (keepCurrent) preserved.push(line);
    } else if (keepCurrent) {
      preserved.push(line);
    }
  }
  return preserved;
}

function mergeFrontmatter(existingNormalized: string, renderedFrontmatter: string): string {
  const customLines = extractCustomFrontmatterLines(existingNormalized);
  if (customLines.length === 0) return renderedFrontmatter;
  const lines = renderedFrontmatter.split('\n');
  if (lines.at(-1) !== '---') return renderedFrontmatter;
  return [...lines.slice(0, -1), ...customLines, '---'].join('\n');
}

export function hasUserContentOutsideManagedBlock(content: string): boolean {
  const normalized = content.replace(/\r\n/g, '\n');
  if (extractCustomFrontmatterLines(normalized).length > 0) return true;
  const bodyWithoutFrontmatter = normalized.replace(/^---\n[\s\S]*?\n---\n?/, '');
  const startIndex = bodyWithoutFrontmatter.indexOf(MANAGED_START);
  const endIndex = bodyWithoutFrontmatter.indexOf(MANAGED_END);
  if (startIndex >= 0 && endIndex > startIndex) {
    const before = bodyWithoutFrontmatter.slice(0, startIndex).trim();
    const after = bodyWithoutFrontmatter.slice(endIndex + MANAGED_END.length).trim();
    return Boolean(before || after);
  }
  return Boolean(bodyWithoutFrontmatter.trim());
}

export function composeManagedMarkdown(rendered: RenderedMarkdown): string {
  return `${rendered.frontmatter}\n\n${MANAGED_START}\n${rendered.managedBody}\n${MANAGED_END}\n`;
}

export function mergeManagedMarkdown(existingContent: string | undefined, rendered: RenderedMarkdown): string {
  const managedBlock = `${MANAGED_START}\n${rendered.managedBody}\n${MANAGED_END}`;
  if (existingContent === undefined) return composeManagedMarkdown(rendered);

  const normalized = existingContent.replace(/\r\n/g, '\n');
  const mergedFrontmatter = mergeFrontmatter(normalized, rendered.frontmatter);
  const bodyWithoutFrontmatter = normalized.replace(/^---\n[\s\S]*?\n---\n?/, '');
  const startIndex = bodyWithoutFrontmatter.indexOf(MANAGED_START);
  const endIndex = bodyWithoutFrontmatter.indexOf(MANAGED_END);

  if (startIndex >= 0 && endIndex > startIndex) {
    const before = bodyWithoutFrontmatter.slice(0, startIndex).trim();
    const after = bodyWithoutFrontmatter.slice(endIndex + MANAGED_END.length);
    const prefix = before ? `\n\n${before}\n\n` : '\n\n';
    const suffix = after.length > 0 ? after : '\n';
    return `${mergedFrontmatter}${prefix}${managedBlock}${suffix}`;
  }

  const preserved = bodyWithoutFrontmatter.trim();
  if (!preserved) return `${mergedFrontmatter}\n\n${managedBlock}\n`;
  return `${mergedFrontmatter}\n\n${managedBlock}\n\n${preserved}\n`;
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === 'string') return parsed;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replaceAll("''", "'");
  }
  return trimmed;
}

export function parseMarkdownFrontmatter(content: string): Record<string, string> {
  const normalized = content.replace(/\r\n/g, '\n');
  const match = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(normalized);
  if (!match) return {};
  const result: Record<string, string> = {};
  for (const line of match[1]!.split('\n')) {
    const keyMatch = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (!keyMatch) continue;
    result[keyMatch[1]!] = unquoteYamlScalar(keyMatch[2]!);
  }
  return result;
}

export function extractDotMarkId(content: string): string | undefined {
  const fm = parseMarkdownFrontmatter(content);
  return fm.dotmark_id?.trim() || undefined;
}

export function extractManagedSections(content: string): {
  hasManagedBlock: boolean;
  noteMd: string;
  aiSummaryMd: string;
  originalBoardName?: string;
} {
  const normalized = content.replace(/\r\n/g, '\n');
  const startIndex = normalized.indexOf(MANAGED_START);
  const endIndex = normalized.indexOf(MANAGED_END);
  if (startIndex < 0 || endIndex <= startIndex) {
    return { hasManagedBlock: false, noteMd: '', aiSummaryMd: '' };
  }
  const block = normalized.slice(startIndex + MANAGED_START.length, endIndex);
  const originalBoardMatch = /^- Original board:\s*(.+)$/m.exec(block);
  const originalBoardName = originalBoardMatch?.[1]?.trim() || undefined;

  const noteHeaderMatch = /(?:^|\n)## Note\s*\n/.exec(block);
  const aiHeaderMatch = /(?:^|\n)## AI Summary\s*\n/.exec(block);

  let noteMd = '';
  if (noteHeaderMatch) {
    const start = noteHeaderMatch.index + noteHeaderMatch[0].length;
    const end = aiHeaderMatch && aiHeaderMatch.index >= start ? aiHeaderMatch.index : block.length;
    noteMd = block.slice(start, end).trim();
  }

  let aiSummaryMd = '';
  if (aiHeaderMatch) {
    const start = aiHeaderMatch.index + aiHeaderMatch[0].length;
    aiSummaryMd = block.slice(start).trim();
  }

  return { hasManagedBlock: true, noteMd, aiSummaryMd, originalBoardName };
}

export interface PlannedObsidianItem {
  item: SyncedItem;
  projectName: string;
  folderSegment: string;
  fileStem: string;
  fileName: string;
  relPath: string;
  rendered: RenderedMarkdown;
}

export interface PlannedObsidianRootIndex {
  fileName: string;
  rendered: RenderedMarkdown;
}

export function planObsidianFiles(
  snapshot: { projects: Array<Project | SyncedProject>; items: Array<Item | SyncedItem>; notes?: Array<Note | SyncedNote> },
  subdirTitle = DEFAULT_OBSIDIAN_SUBDIR,
): {
  folders: PlannedObsidianFolder[];
  items: PlannedObsidianItem[];
  rootIndex: PlannedObsidianRootIndex;
} {
  const activeProjects = [...snapshot.projects]
    .filter(project => project.deletedAt === null && project.archivedAt === null)
    .sort((first, second) => Number(second.pinned) - Number(first.pinned)
      || first.sortOrder - second.sortOrder || first.name.localeCompare(second.name));
  const includedItems = snapshot.items.filter(item => item.entryType === 'webpage' && item.deletedAt === null);
  const noteByItemId = new Map(
    (snapshot.notes ?? []).filter(note => note.deletedAt === null).map(note => [note.itemId, note]),
  );

  // Reserve folder segments for every active project board in board tree order (including empty boards!).
  const usedFolders = new Set<string>([
    UNSORTED_FOLDER_NAME.toLocaleLowerCase(),
    ARCHIVE_FOLDER_NAME.toLocaleLowerCase(),
  ]);
  const folderByProjectId = new Map<string, PlannedObsidianFolder>();
  const projectFolders: PlannedObsidianFolder[] = [];

  for (const project of activeProjects) {
    const baseSegment = safeVaultSegment(project.name, 'Board');
    let folderSegment = baseSegment;
    if (usedFolders.has(folderSegment.toLocaleLowerCase())) {
      folderSegment = `${baseSegment}-${project.id.slice(-6)}`;
    }
    let suffix = 2;
    while (usedFolders.has(folderSegment.toLocaleLowerCase())) {
      folderSegment = `${baseSegment}-${project.id.slice(-6)}-${suffix++}`;
    }
    usedFolders.add(folderSegment.toLocaleLowerCase());
    const plannedFolder: PlannedObsidianFolder = {
      kind: 'project',
      projectId: project.id,
      projectName: project.name,
      folderSegment,
      entries: [],
    };
    folderByProjectId.set(project.id, plannedFolder);
    projectFolders.push(plannedFolder);
  }

  const unsortedFolder: PlannedObsidianFolder = {
    kind: 'unsorted',
    projectId: null,
    projectName: UNSORTED_FOLDER_NAME,
    folderSegment: UNSORTED_FOLDER_NAME,
    entries: [],
  };

  const archiveFolder: PlannedObsidianFolder = {
    kind: 'archive',
    projectId: null,
    projectName: ARCHIVE_FOLDER_NAME,
    folderSegment: ARCHIVE_FOLDER_NAME,
    entries: [],
  };

  // Sort deterministically by savedAt ascending then id so collision suffixes never shift.
  const stableItems = [...includedItems].sort((first, second) => first.savedAt - second.savedAt
    || first.id.localeCompare(second.id));

  const usedStemsByFolder = new Map<string, Set<string>>();
  const plannedItems: PlannedObsidianItem[] = [];

  for (const rawItem of stableItems) {
    const item = stripLocalOnlyItemFields(rawItem);
    const originalProjectName = item.projectId ? folderByProjectId.get(item.projectId)?.projectName : undefined;
    const folder = item.archivedAt !== null
      ? archiveFolder
      : ((item.projectId ? folderByProjectId.get(item.projectId) : undefined) ?? unsortedFolder);
    const usedStems = usedStemsByFolder.get(folder.folderSegment) ?? new Set<string>();
    usedStemsByFolder.set(folder.folderSegment, usedStems);

    const baseStem = safeVaultSegment(item.title || item.siteName, 'page');
    let fileStem = baseStem;
    if (usedStems.has(fileStem.toLocaleLowerCase())) {
      fileStem = `${baseStem}-${item.id.slice(-6)}`;
    }
    let counter = 2;
    while (usedStems.has(fileStem.toLocaleLowerCase())) {
      fileStem = `${baseStem}-${item.id.slice(-6)}-${counter++}`;
    }
    usedStems.add(fileStem.toLocaleLowerCase());

    const fileName = `${fileStem}.md`;
    const relPath = `${folder.folderSegment}/${fileName}`;
    const rendered = renderItemMarkdown(item, folder.projectName, noteByItemId.get(item.id), originalProjectName);
    plannedItems.push({
      item,
      projectName: folder.projectName,
      folderSegment: folder.folderSegment,
      fileStem,
      fileName,
      relPath,
      rendered,
    });

    folder.entries.push({
      folderSegment: folder.folderSegment,
      fileStem,
      title: item.title,
      url: item.url,
      savedAt: item.savedAt,
    });
  }

  for (const folder of projectFolders) {
    folder.entries.sort((first, second) => second.savedAt - first.savedAt);
  }
  unsortedFolder.entries.sort((first, second) => second.savedAt - first.savedAt);
  archiveFolder.entries.sort((first, second) => second.savedAt - first.savedAt);

  const folders: PlannedObsidianFolder[] = [
    ...projectFolders,
    ...(unsortedFolder.entries.length > 0 ? [unsortedFolder] : []),
    ...(archiveFolder.entries.length > 0 ? [archiveFolder] : []),
  ];

  const rootIndex: PlannedObsidianRootIndex = {
    fileName: OBSIDIAN_INDEX_FILE,
    rendered: renderRootIndexMarkdown(folders, subdirTitle),
  };

  return { folders, items: plannedItems, rootIndex };
}

interface ScannedVaultFile {
  relPath: string;
  folderSegment: string;
  fileName: string;
  parentDir: VaultDirectoryHandle;
  content: string;
  lastModified?: number;
  dotmarkId?: string;
  canonicalKey?: string;
  boardId?: string;
  frontmatter: Record<string, string>;
  managed: ReturnType<typeof extractManagedSections>;
}

interface VaultScanResult {
  topLevelFolders: string[];
  files: ScannedVaultFile[];
  byId: Map<string, ScannedVaultFile[]>;
  byCanonicalKey: Map<string, ScannedVaultFile[]>;
}

async function scanObsidianSubdir(
  dir: VaultDirectoryHandle,
  prefix = '',
  depth = 0,
): Promise<VaultScanResult> {
  const topLevelFolders: string[] = [];
  const files: ScannedVaultFile[] = [];
  const byId = new Map<string, ScannedVaultFile[]>();
  const byCanonicalKey = new Map<string, ScannedVaultFile[]>();

  if (depth > 3) return { topLevelFolders, files, byId, byCanonicalKey };

  const special = new Set([UNSORTED_FOLDER_NAME.toLocaleLowerCase(), ARCHIVE_FOLDER_NAME.toLocaleLowerCase()]);

  for await (const [name, entry] of dir.entries()) {
    if (name.startsWith('.')) continue;
    if (entry.kind === 'directory') {
      if (depth === 0 && !special.has(name.toLocaleLowerCase())) {
        topLevelFolders.push(name);
      }
      const nested = await scanObsidianSubdir(entry, prefix ? `${prefix}/${name}` : name, depth + 1);
      files.push(...nested.files);
      for (const [id, list] of nested.byId) {
        byId.set(id, [...(byId.get(id) ?? []), ...list]);
      }
      for (const [key, list] of nested.byCanonicalKey) {
        byCanonicalKey.set(key, [...(byCanonicalKey.get(key) ?? []), ...list]);
      }
      continue;
    }
    if (!name.endsWith('.md')) continue;
    if (depth === 0 && name === OBSIDIAN_INDEX_FILE) continue;
    try {
      const fileObj = await entry.getFile();
      const content = await fileObj.text();
      const frontmatter = parseMarkdownFrontmatter(content);
      if (frontmatter.dotmark_index === 'true') continue;
      const dotmarkId = frontmatter.dotmark_id?.trim() || undefined;
      const fmUrl = frontmatter.url ? webUrl(frontmatter.url)?.href : undefined;
      const key = frontmatter.canonical_key?.trim() || (fmUrl ? canonicalKey(fmUrl) : undefined) || undefined;
      const managed = extractManagedSections(content);
      if (!dotmarkId && !(fmUrl && managed.hasManagedBlock)) continue;
      const relPath = prefix ? `${prefix}/${name}` : name;
      const folderSegment = prefix.split('/')[0] ?? '';
      const scanned: ScannedVaultFile = {
        relPath,
        folderSegment,
        fileName: name,
        parentDir: dir,
        content,
        lastModified: typeof fileObj.lastModified === 'number' ? fileObj.lastModified : undefined,
        dotmarkId,
        canonicalKey: key,
        boardId: frontmatter.board_id?.trim() || undefined,
        frontmatter,
        managed,
      };
      files.push(scanned);
      if (dotmarkId) {
        byId.set(dotmarkId, [...(byId.get(dotmarkId) ?? []), scanned]);
      }
      if (key) {
        byCanonicalKey.set(key, [...(byCanonicalKey.get(key) ?? []), scanned]);
      }
    } catch {
      // Skip unreadable markdown files.
    }
  }
  return { topLevelFolders, files, byId, byCanonicalKey };
}

async function readTextIfExists(dir: VaultDirectoryHandle, fileName: string): Promise<string | undefined> {
  try {
    const file = await dir.getFileHandle(fileName);
    return await (await file.getFile()).text();
  } catch {
    return undefined;
  }
}

async function writeTextFile(dir: VaultDirectoryHandle, fileName: string, content: string): Promise<void> {
  const file = await dir.getFileHandle(fileName, { create: true });
  const writer = await file.createWritable();
  try {
    await writer.write(content);
  } finally {
    await writer.close();
  }
}

function isSyncStateConflictFileName(name: string): boolean {
  return name !== OBSIDIAN_STATE_FILE
    && name.startsWith('.dotmark-sync-state')
    && name.endsWith('.json');
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function sanitizeFieldClock(raw: unknown): Record<string, string> | undefined {
  const obj = asRecord(raw);
  if (!obj) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v === 'string' && v.trim()) out[k] = v.trim();
  }
  return Object.keys(out).length ? out : undefined;
}

function parseObsidianSyncStateFile(raw: string): ObsidianSyncStateFile | undefined {
  try {
    const root = asRecord(JSON.parse(raw));
    if (!root || root.schemaVersion !== 1 || typeof root.vaultSyncId !== 'string' || !root.vaultSyncId.trim()) {
      return undefined;
    }
    const projects: SyncedProject[] = [];
    if (Array.isArray(root.projects)) {
      for (const entry of root.projects) {
        const row = asRecord(entry);
        if (!row || typeof row.id !== 'string' || typeof row.name !== 'string') continue;
        const createdAt = typeof row.createdAt === 'number' && Number.isFinite(row.createdAt) ? row.createdAt : 0;
        const updatedAt = typeof row.updatedAt === 'number' && Number.isFinite(row.updatedAt) ? row.updatedAt : createdAt;
        const fieldClock = sanitizeFieldClock(row.fieldClock);
        projects.push({
          id: row.id,
          name: row.name,
          description: typeof row.description === 'string' ? row.description : '',
          icon: typeof row.icon === 'string' && row.icon ? row.icon : 'folder',
          pinned: Boolean(row.pinned),
          sortOrder: typeof row.sortOrder === 'number' && Number.isFinite(row.sortOrder) ? row.sortOrder : createdAt,
          coverItemIds: Array.isArray(row.coverItemIds) ? row.coverItemIds.filter((v): v is string => typeof v === 'string') : [],
          archivedAt: typeof row.archivedAt === 'number' && Number.isFinite(row.archivedAt) ? row.archivedAt : null,
          deletedAt: typeof row.deletedAt === 'number' && Number.isFinite(row.deletedAt) ? row.deletedAt : null,
          visibility: row.visibility === 'public' ? 'public' : 'private',
          createdAt,
          updatedAt,
          ...(fieldClock ? { fieldClock } : {}),
        });
      }
    }

    const items: SyncedItem[] = [];
    if (Array.isArray(root.items)) {
      for (const entry of root.items) {
        const row = asRecord(entry);
        if (!row || typeof row.id !== 'string' || typeof row.url !== 'string') continue;
        const valid = webUrl(row.url);
        const key = (typeof row.canonicalKey === 'string' && row.canonicalKey.trim())
          || (valid ? canonicalKey(valid.href) : '');
        if (!valid || !key) continue;
        const savedAt = typeof row.savedAt === 'number' && Number.isFinite(row.savedAt) ? row.savedAt : 0;
        const createdAt = typeof row.createdAt === 'number' && Number.isFinite(row.createdAt) ? row.createdAt : savedAt;
        const updatedAt = typeof row.updatedAt === 'number' && Number.isFinite(row.updatedAt) ? row.updatedAt : createdAt;
        const readState: ReadState = row.readState === 'reading' || row.readState === 'read' ? row.readState : 'unread';
        const fieldClock = sanitizeFieldClock(row.fieldClock);
        items.push({
          id: row.id,
          entryType: 'webpage',
          url: valid.href,
          canonicalKey: key,
          title: typeof row.title === 'string' ? row.title : valid.href,
          summary: typeof row.summary === 'string' ? row.summary : '',
          siteName: typeof row.siteName === 'string' ? row.siteName : valid.hostname,
          coverUrl: typeof row.coverUrl === 'string' ? (webUrl(row.coverUrl)?.href ?? '') : '',
          faviconUrl: typeof row.faviconUrl === 'string' ? (webUrl(row.faviconUrl)?.href ?? '') : '',
          titleEdited: Boolean(row.titleEdited),
          summaryEdited: Boolean(row.summaryEdited),
          ...(row.coverEdited ? { coverEdited: true } : {}),
          projectId: typeof row.projectId === 'string' ? row.projectId : null,
          readState,
          readAt: readState === 'read' && typeof row.readAt === 'number' && Number.isFinite(row.readAt) ? row.readAt : null,
          sortOrder: typeof row.sortOrder === 'number' && Number.isFinite(row.sortOrder) ? row.sortOrder : savedAt,
          savedAt,
          createdAt,
          updatedAt,
          archivedAt: typeof row.archivedAt === 'number' && Number.isFinite(row.archivedAt) ? row.archivedAt : null,
          deletedAt: typeof row.deletedAt === 'number' && Number.isFinite(row.deletedAt) ? row.deletedAt : null,
          aiSuggestion: null,
          ...(fieldClock ? { fieldClock } : {}),
        });
      }
    }

    const notes: SyncedNote[] = [];
    if (Array.isArray(root.notes)) {
      for (const entry of root.notes) {
        const row = asRecord(entry);
        if (!row || typeof row.id !== 'string' || typeof row.itemId !== 'string') continue;
        const createdAt = typeof row.createdAt === 'number' && Number.isFinite(row.createdAt) ? row.createdAt : 0;
        const updatedAt = typeof row.updatedAt === 'number' && Number.isFinite(row.updatedAt) ? row.updatedAt : createdAt;
        const fieldClock = sanitizeFieldClock(row.fieldClock);
        notes.push({
          id: row.id,
          itemId: row.itemId,
          sourceUrl: typeof row.sourceUrl === 'string' ? row.sourceUrl : '',
          handwrittenMd: typeof row.handwrittenMd === 'string' ? row.handwrittenMd : '',
          aiSummaryMd: typeof row.aiSummaryMd === 'string' ? row.aiSummaryMd : '',
          displayMode: row.displayMode === 'rich' ? 'rich' : 'text',
          anchors: Array.isArray(row.anchors) ? row.anchors : [],
          baseVersion: typeof row.baseVersion === 'string' ? row.baseVersion : null,
          conflictCopyMd: typeof row.conflictCopyMd === 'string' ? row.conflictCopyMd : null,
          createdAt,
          updatedAt,
          deletedAt: typeof row.deletedAt === 'number' && Number.isFinite(row.deletedAt) ? row.deletedAt : null,
          ...(fieldClock ? { fieldClock } : {}),
          ...(typeof row.lastExportedNoteHash === 'string' ? { lastExportedNoteHash: row.lastExportedNoteHash } : {}),
        });
      }
    }

    const purges: PurgeTombstone[] = [];
    if (Array.isArray(root.purges)) {
      for (const entry of root.purges) {
        const row = asRecord(entry);
        if (!row || (row.entity !== 'projects' && row.entity !== 'items' && row.entity !== 'notes')
          || typeof row.id !== 'string' || typeof row.purgedAt !== 'number' || !Number.isFinite(row.purgedAt)) {
          continue;
        }
        purges.push({
          entity: row.entity,
          id: row.id,
          ...(typeof row.canonicalKey === 'string' && row.canonicalKey ? { canonicalKey: row.canonicalKey } : {}),
          purgedAt: row.purgedAt,
          purgedBy: typeof row.purgedBy === 'string' && row.purgedBy ? row.purgedBy : 'remote',
        });
      }
    }

    return {
      schemaVersion: 1,
      vaultSyncId: root.vaultSyncId.trim(),
      updatedAt: typeof root.updatedAt === 'number' && Number.isFinite(root.updatedAt) ? root.updatedAt : 0,
      updatedBy: typeof root.updatedBy === 'string' ? root.updatedBy : '',
      tombstoneWatermark: typeof root.tombstoneWatermark === 'number' && Number.isFinite(root.tombstoneWatermark)
        ? root.tombstoneWatermark : 0,
      projects,
      items,
      notes,
      purges,
    };
  } catch {
    return undefined;
  }
}

function parseDateTimestamp(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const trimmed = raw.trim();
  if (/^\d{10,16}$/.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isFinite(num) && num > 0) return num;
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

// Lossless bootstrap upgrade for legacy 0.1.33 Vaults that have folders & .md files but no .dotmark-sync-state.json.
function bootstrapLegacyVaultSnapshot(scan: VaultScanResult, now: number): {
  snapshot: BoardSyncSnapshot;
  hasData: boolean;
} {
  const projectsByLowerName = new Map<string, SyncedProject>();
  const projectsById = new Map<string, SyncedProject>();
  const baseClock = formatHlc(now, 0, 'legacy-vault');

  function ensureProject(name: string, preferredId?: string): SyncedProject {
    const normalized = name.trim().slice(0, 28) || 'Board';
    if (preferredId && projectsById.has(preferredId)) return projectsById.get(preferredId)!;
    const lower = normalized.toLocaleLowerCase();
    const existing = projectsByLowerName.get(lower);
    if (existing) return existing;
    const id = preferredId && !projectsById.has(preferredId)
      ? preferredId
      : `legacy-board-${safeVaultSegment(normalized, 'board').toLocaleLowerCase().replace(/\s+/g, '-')}`;
    const project: SyncedProject = {
      id,
      name: normalized,
      description: '',
      icon: 'folder',
      pinned: false,
      sortOrder: now + projectsById.size,
      coverItemIds: [],
      archivedAt: null,
      deletedAt: null,
      visibility: 'private',
      createdAt: now,
      updatedAt: now,
      fieldClock: {
        name: baseClock,
        description: baseClock,
        icon: baseClock,
        pinned: baseClock,
        sortOrder: baseClock,
        archivedAt: baseClock,
        deletedAt: baseClock,
        visibility: baseClock,
      },
    };
    projectsById.set(project.id, project);
    projectsByLowerName.set(lower, project);
    return project;
  }

  // First inspect files inside each folder to see if any carries an explicit board_id.
  const folderBoardId = new Map<string, string>();
  for (const file of scan.files) {
    if (file.folderSegment
      && file.folderSegment.toLocaleLowerCase() !== UNSORTED_FOLDER_NAME.toLocaleLowerCase()
      && file.folderSegment.toLocaleLowerCase() !== ARCHIVE_FOLDER_NAME.toLocaleLowerCase()
      && file.boardId) {
      folderBoardId.set(file.folderSegment.toLocaleLowerCase(), file.boardId);
    }
  }

  // Create a board project for EVERY non-special folder (including empty boards!).
  for (const folderName of scan.topLevelFolders) {
    ensureProject(folderName, folderBoardId.get(folderName.toLocaleLowerCase()));
  }

  const items: SyncedItem[] = [];
  const notes: SyncedNote[] = [];

  for (const file of scan.files) {
    const fm = file.frontmatter;
    const urlObj = webUrl(fm.url);
    const key = file.canonicalKey || (urlObj ? canonicalKey(urlObj.href) : '');
    if (!urlObj || !key) continue;

    const folderLower = file.folderSegment.toLocaleLowerCase();
    const isArchived = folderLower === ARCHIVE_FOLDER_NAME.toLocaleLowerCase() || fm.archived === 'true';
    const isUnsorted = folderLower === UNSORTED_FOLDER_NAME.toLocaleLowerCase();

    let projectId: string | null = null;
    if (isArchived) {
      if (file.managed.originalBoardName) {
        projectId = ensureProject(file.managed.originalBoardName, file.boardId).id;
      } else if (file.boardId && projectsById.has(file.boardId)) {
        projectId = file.boardId;
      }
    } else if (!isUnsorted && file.folderSegment) {
      projectId = ensureProject(file.folderSegment, file.boardId).id;
    }

    const savedAt = parseDateTimestamp(fm.saved_at, file.lastModified ?? now);
    const updatedAt = parseDateTimestamp(fm.updated_at, Math.max(savedAt, file.lastModified ?? savedAt));
    const archivedAt = isArchived ? parseDateTimestamp(fm.archived_at, updatedAt) : null;
    const itemId = file.dotmarkId || `legacy-item-${hashNoteContent(key).slice(0, 12)}`;
    const readState: ReadState = fm.read_state === 'reading' || fm.read_state === 'read' ? fm.read_state : 'unread';
    const itemClock = formatHlc(updatedAt, 0, 'legacy-vault');

    const item: SyncedItem = {
      id: itemId,
      entryType: 'webpage',
      url: urlObj.href,
      canonicalKey: key,
      title: fm.title || file.fileName.replace(/\.md$/i, '') || urlObj.href,
      summary: fm.summary || '',
      siteName: fm.site_name || urlObj.hostname,
      coverUrl: '',
      faviconUrl: '',
      titleEdited: false,
      summaryEdited: false,
      projectId,
      readState,
      readAt: readState === 'read' ? updatedAt : null,
      sortOrder: savedAt,
      savedAt,
      createdAt: savedAt,
      updatedAt,
      archivedAt,
      deletedAt: null,
      aiSuggestion: null,
      fieldClock: {
        url: itemClock,
        title: itemClock,
        summary: itemClock,
        siteName: itemClock,
        projectId: itemClock,
        readState: itemClock,
        readAt: itemClock,
        sortOrder: itemClock,
        archivedAt: itemClock,
        deletedAt: itemClock,
        entryType: itemClock,
      },
    };
    items.push(item);

    if (file.managed.noteMd.trim() || file.managed.aiSummaryMd.trim()) {
      notes.push({
        id: `legacy-note-${itemId}`,
        itemId,
        sourceUrl: item.url,
        handwrittenMd: file.managed.noteMd,
        aiSummaryMd: file.managed.aiSummaryMd,
        displayMode: 'text',
        anchors: [],
        baseVersion: null,
        conflictCopyMd: null,
        createdAt: savedAt,
        updatedAt,
        deletedAt: null,
        fieldClock: {
          handwrittenMd: itemClock,
          aiSummaryMd: itemClock,
          displayMode: itemClock,
          deletedAt: itemClock,
        },
        lastExportedNoteHash: hashNoteContent(file.managed.noteMd),
      });
    }
  }

  const projects = [...projectsById.values()];
  return {
    snapshot: { projects, items, notes, purges: [] },
    hasData: projects.length > 0 || items.length > 0 || notes.length > 0,
  };
}

interface LoadedVaultState {
  vaultSyncId: string;
  hasStateFile: boolean;
  isLegacyVault: boolean;
  stateUpdatedAt: number;
  stateUpdatedBy: string;
  snapshot: BoardSyncSnapshot;
  conflictFileNames: string[];
  scan: VaultScanResult;
}

async function readVaultSyncState(rootDir: VaultDirectoryHandle, now: number): Promise<LoadedVaultState> {
  const scan = await scanObsidianSubdir(rootDir);
  const stateFiles: Array<{ name: string; state: ObsidianSyncStateFile; isConflict: boolean }> = [];
  const conflictFileNames: string[] = [];

  for await (const [name, entry] of rootDir.entries()) {
    if (entry.kind !== 'file') continue;
    if (name !== OBSIDIAN_STATE_FILE && !isSyncStateConflictFileName(name)) continue;
    try {
      const raw = await (await entry.getFile()).text();
      const parsed = parseObsidianSyncStateFile(raw);
      if (!parsed) continue;
      const isConflict = name !== OBSIDIAN_STATE_FILE;
      stateFiles.push({ name, state: parsed, isConflict });
      if (isConflict) conflictFileNames.push(name);
    } catch {
      // Skip unreadable state file.
    }
  }

  if (stateFiles.length > 0) {
    // Deterministic fold: main state file first, then conflict copies sorted by name.
    stateFiles.sort((a, b) => Number(a.isConflict) - Number(b.isConflict) || a.name.localeCompare(b.name));
    const main = stateFiles[0]!.state;
    let mergedSnapshot: BoardSyncSnapshot = {
      projects: main.projects,
      items: main.items,
      notes: main.notes,
      purges: main.purges,
    };
    let maxUpdatedAt = main.updatedAt;
    let latestUpdatedBy = main.updatedBy;

    for (let i = 1; i < stateFiles.length; i++) {
      const conflict = stateFiles[i]!.state;
      const result = mergeBoardSnapshots(mergedSnapshot, {
        projects: conflict.projects,
        items: conflict.items,
        notes: conflict.notes,
        purges: conflict.purges,
      }, { now });
      mergedSnapshot = result.snapshot;
      if (conflict.updatedAt > maxUpdatedAt) {
        maxUpdatedAt = conflict.updatedAt;
        latestUpdatedBy = conflict.updatedBy;
      }
    }

    return {
      vaultSyncId: main.vaultSyncId,
      hasStateFile: true,
      isLegacyVault: false,
      stateUpdatedAt: maxUpdatedAt,
      stateUpdatedBy: latestUpdatedBy,
      snapshot: mergedSnapshot,
      conflictFileNames,
      scan,
    };
  }

  // No .dotmark-sync-state.json exists: bootstrap losslessly from legacy 0.1.33 Vault folders & markdown files.
  const bootstrapped = bootstrapLegacyVaultSnapshot(scan, now);
  return {
    vaultSyncId: createUuid(),
    hasStateFile: false,
    isLegacyVault: bootstrapped.hasData,
    stateUpdatedAt: 0,
    stateUpdatedBy: '',
    snapshot: bootstrapped.snapshot,
    conflictFileNames: [],
    scan,
  };
}

function detectObsidianNoteEdits(loaded: LoadedVaultState, now: number): ObsidianNoteEdit[] {
  if (!loaded.hasStateFile) return [];
  const edits: ObsidianNoteEdit[] = [];
  const itemById = new Map(loaded.snapshot.items.map(item => [item.id, item]));
  const itemByKey = new Map(loaded.snapshot.items.map(item => [item.canonicalKey, item]));
  const noteByItemId = new Map(loaded.snapshot.notes.map(note => [note.itemId, note]));
  const seenItemIds = new Set<string>();

  for (const file of loaded.scan.files) {
    if (!file.managed.hasManagedBlock) continue;
    const item = (file.dotmarkId ? itemById.get(file.dotmarkId) : undefined)
      ?? (file.canonicalKey ? itemByKey.get(file.canonicalKey) : undefined);
    if (!item || item.deletedAt !== null || seenItemIds.has(item.id)) continue;

    const vaultNote = noteByItemId.get(item.id);
    const baseHash = vaultNote?.lastExportedNoteHash ?? hashNoteContent(vaultNote?.deletedAt === null ? vaultNote.handwrittenMd : '');
    const fileHash = hashNoteContent(file.managed.noteMd);

    if (fileHash !== baseHash) {
      seenItemIds.add(item.id);
      edits.push({
        itemId: item.id,
        canonicalKey: item.canonicalKey,
        handwrittenMd: file.managed.noteMd,
        editedAt: file.lastModified ?? now,
        baseHash,
      });
    }
  }
  return edits;
}

function countActiveSnapshot(snapshot: BoardSyncSnapshot): { projects: number; items: number; notes: number } {
  const activeProjects = snapshot.projects.filter(p => p.deletedAt === null && p.archivedAt === null);
  const activeItems = snapshot.items.filter(i => i.deletedAt === null);
  const itemIds = new Set(activeItems.map(i => i.id));
  const activeNotes = snapshot.notes.filter(
    n => n.deletedAt === null && itemIds.has(n.itemId) && Boolean(n.handwrittenMd.trim() || n.aiSummaryMd.trim()),
  );
  return {
    projects: activeProjects.length,
    items: activeItems.length,
    notes: activeNotes.length,
  };
}

function hasSnapshotData(counts: { projects: number; items: number; notes: number }): boolean {
  return counts.projects > 0 || counts.items > 0 || counts.notes > 0;
}

function lockFileNameFor(clientId: string): string {
  const safeId = clientId.replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 48) || 'client';
  return `${OBSIDIAN_LOCK_PREFIX}${safeId}`;
}

async function parseLockFile(dir: VaultDirectoryHandle, fileName: string): Promise<VaultLockPayload | undefined> {
  const raw = await readTextIfExists(dir, fileName);
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<VaultLockPayload>;
    if (typeof parsed.clientId !== 'string' || typeof parsed.expiresAt !== 'number') return undefined;
    return {
      clientId: parsed.clientId,
      acquiredAt: typeof parsed.acquiredAt === 'number' ? parsed.acquiredAt : 0,
      expiresAt: parsed.expiresAt,
    };
  } catch {
    return undefined;
  }
}

async function listActiveVaultLocks(
  rootDir: VaultDirectoryHandle,
  now: number,
): Promise<Array<{ fileName: string; payload: VaultLockPayload }>> {
  const active: Array<{ fileName: string; payload: VaultLockPayload }> = [];
  for await (const [name, entry] of rootDir.entries()) {
    if (entry.kind !== 'file') continue;
    if (name !== OBSIDIAN_LOCK_FILE && !name.startsWith(OBSIDIAN_LOCK_PREFIX)) continue;
    const payload = await parseLockFile(rootDir, name);
    if (!payload) continue;
    if (payload.expiresAt <= now) {
      try {
        await rootDir.removeEntry(name);
      } catch {
        // Already cleaned up by another client.
      }
      continue;
    }
    active.push({ fileName: name, payload });
  }
  return active;
}

function compareLocks(first: VaultLockPayload, second: VaultLockPayload): number {
  return first.acquiredAt - second.acquiredAt || first.clientId.localeCompare(second.clientId);
}

// Layer 2: Cooperative per-client claim-and-settle Vault lock (.dotmark-lock-<clientId>).
async function acquireVaultLock(
  rootDir: VaultDirectoryHandle,
  clientId: string,
  options: { lockTtlMs: number; maxLockWaitMs: number; lockRetryMs: number; lockSettleMs: number },
): Promise<boolean> {
  const deadline = Date.now() + options.maxLockWaitMs;
  const ownLockFile = lockFileNameFor(clientId);

  while (true) {
    const now = Date.now();
    const existingLocks = await listActiveVaultLocks(rootDir, now);
    const otherActive = existingLocks.some(lock => lock.payload.clientId !== clientId);

    if (!otherActive) {
      const payload: VaultLockPayload = {
        clientId,
        acquiredAt: now,
        expiresAt: now + options.lockTtlMs,
      };
      try {
        await writeTextFile(rootDir, ownLockFile, JSON.stringify(payload));
        await sleep(options.lockSettleMs);
        const contenders = await listActiveVaultLocks(rootDir, Date.now());
        const sorted = [...contenders].sort((a, b) => compareLocks(a.payload, b.payload));
        if (sorted[0]?.payload.clientId === clientId) {
          return true;
        }
        try {
          await rootDir.removeEntry(ownLockFile);
        } catch {
          // Ignore cleanup errors.
        }
      } catch {
        // Transient FS contention; back off and retry.
      }
    }

    if (Date.now() >= deadline) return false;
    const jitter = Math.floor(Math.random() * Math.max(10, options.lockRetryMs));
    await sleep(Math.min(options.lockRetryMs + jitter, Math.max(10, deadline - Date.now())));
  }
}

async function renewVaultLock(
  rootDir: VaultDirectoryHandle,
  clientId: string,
  acquiredAt: number,
  lockTtlMs: number,
): Promise<void> {
  const payload: VaultLockPayload = {
    clientId,
    acquiredAt,
    expiresAt: Date.now() + lockTtlMs,
  };
  try {
    await writeTextFile(rootDir, lockFileNameFor(clientId), JSON.stringify(payload));
  } catch {
    // Best-effort heartbeat renewal.
  }
}

async function releaseVaultLock(rootDir: VaultDirectoryHandle, clientId: string): Promise<void> {
  try {
    await rootDir.removeEntry(lockFileNameFor(clientId));
  } catch {
    // Lock file already removed or inaccessible.
  }
}

async function getSyncedFolderSegments(): Promise<string[]> {
  const raw = await getLocalHandle<string>(OBSIDIAN_SYNCED_FOLDERS_ID);
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === 'string') : [];
  } catch {
    return [];
  }
}

async function getLastSyncedNoteHashes(): Promise<Map<string, string>> {
  const raw = await getLocalHandle<string>(OBSIDIAN_LAST_NOTE_HASHES_ID);
  if (!raw) return new Map();
  try {
    const parsed = asRecord(JSON.parse(raw));
    if (!parsed) return new Map();
    const map = new Map<string, string>();
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'string' && v) map.set(k, v);
    }
    return map;
  } catch {
    return new Map();
  }
}

function isIgnorableSystemFile(name: string): boolean {
  return name === '.DS_Store' || name === 'Thumbs.db' || name === 'desktop.ini';
}

async function isDirectoryEffectivelyEmpty(dir: VaultDirectoryHandle): Promise<boolean> {
  for await (const [name, entry] of dir.entries()) {
    if (entry.kind === 'file' && isIgnorableSystemFile(name)) continue;
    return false;
  }
  return true;
}

// Removes DotMark-managed markdown files inside a deleted/renamed board folder while preserving any
// unrelated non-DotMark user files or files with user-written content outside the managed block.
async function pruneDeletedBoardDir(dir: VaultDirectoryHandle, depth = 0): Promise<boolean> {
  if (depth > 3) return false;
  let hasExternalFiles = false;
  const entries: Array<[string, VaultFileHandle | VaultDirectoryHandle]> = [];
  for await (const entry of dir.entries()) entries.push(entry);

  for (const [name, entry] of entries) {
    if (entry.kind === 'directory') {
      const childEmpty = await pruneDeletedBoardDir(entry, depth + 1);
      if (childEmpty) {
        try {
          await dir.removeEntry(name, { recursive: true });
        } catch {
          hasExternalFiles = true;
        }
      } else {
        hasExternalFiles = true;
      }
      continue;
    }
    if (isIgnorableSystemFile(name)) continue;
    if (name.endsWith('.md')) {
      try {
        const content = await (await entry.getFile()).text();
        if (extractDotMarkId(content) && !hasUserContentOutsideManagedBlock(content)) {
          await dir.removeEntry(name);
          continue;
        }
      } catch {
        // Keep unreadable files to be safe.
      }
    }
    hasExternalFiles = true;
  }
  return !hasExternalFiles;
}

// Safe directory cleanup based on the MERGED global state:
// NEVER deletes unknown or other devices' empty board folders. Only removes folders that correspond
// to boards explicitly deleted/archived/renamed in the merged global state or previously owned by this sync.
async function cleanupStaleBoardFolders(
  rootDir: VaultDirectoryHandle,
  plannedFolders: PlannedObsidianFolder[],
  deletedOrReplacedProjects: SyncedProject[],
  previousFolders: string[],
): Promise<void> {
  const plannedSet = new Set(plannedFolders.map(folder => folder.folderSegment.toLocaleLowerCase()));
  const specialFolders = new Set([
    UNSORTED_FOLDER_NAME.toLocaleLowerCase(),
    ARCHIVE_FOLDER_NAME.toLocaleLowerCase(),
  ]);
  const explicitlyRemovableBoardNames = new Set<string>();
  for (const prev of previousFolders) {
    const key = prev.toLocaleLowerCase();
    if (!specialFolders.has(key)) explicitlyRemovableBoardNames.add(key);
  }
  for (const project of deletedOrReplacedProjects) {
    const base = safeVaultSegment(project.name, 'Board');
    explicitlyRemovableBoardNames.add(base.toLocaleLowerCase());
    explicitlyRemovableBoardNames.add(`${base}-${project.id.slice(-6)}`.toLocaleLowerCase());
  }

  const rootEntries: Array<[string, VaultFileHandle | VaultDirectoryHandle]> = [];
  for await (const entry of rootDir.entries()) rootEntries.push(entry);

  for (const [name, entry] of rootEntries) {
    if (entry.kind !== 'directory' || name.startsWith('.')) continue;
    const key = name.toLocaleLowerCase();
    if (plannedSet.has(key)) continue;

    if (specialFolders.has(key)) {
      if (await isDirectoryEffectivelyEmpty(entry)) {
        try {
          await rootDir.removeEntry(name, { recursive: true });
        } catch {
          // Ignore removal failure.
        }
      }
      continue;
    }

    if (explicitlyRemovableBoardNames.has(key)) {
      const canRemoveDir = await pruneDeletedBoardDir(entry);
      if (canRemoveDir) {
        try {
          await rootDir.removeEntry(name, { recursive: true });
        } catch {
          // Ignore removal failure.
        }
      }
    }
  }
}

export async function inspectObsidianInitialSync(
  overrideHandle?: VaultDirectoryHandle,
  overrideSubdir?: string,
): Promise<ObsidianInitialSyncContext> {
  const handle = overrideHandle ?? await getStoredVaultHandle();
  if (!handle) throw new Error('NO_VAULT_HANDLE');
  const subdir = normalizeSubdir(overrideSubdir ?? await getObsidianSubdir());
  const now = Date.now();
  const [localSnapshot, storedVaultSyncId] = await Promise.all([
    getBoardSyncSnapshot(now),
    getLocalHandle<string>(OBSIDIAN_VAULT_SYNC_ID),
  ]);
  const localCounts = countActiveSnapshot(localSnapshot);

  let rootDir: VaultDirectoryHandle | undefined;
  try {
    rootDir = await handle.getDirectoryHandle(subdir);
  } catch {
    rootDir = undefined;
  }

  if (!rootDir) {
    return {
      vaultName: handle.name,
      subdir,
      vaultSyncId: createUuid(),
      isLegacyVault: false,
      needsChoice: false,
      localCounts,
      vaultCounts: { projects: 0, items: 0, notes: 0 },
      vaultSnapshot: { projects: [], items: [], notes: [], purges: [] },
      conflictFilesFound: 0,
    };
  }

  const loaded = await readVaultSyncState(rootDir, now);
  const vaultCounts = countActiveSnapshot(loaded.snapshot);
  const alreadyPaired = Boolean(storedVaultSyncId && storedVaultSyncId === loaded.vaultSyncId);
  const needsChoice = !alreadyPaired && hasSnapshotData(localCounts) && hasSnapshotData(vaultCounts);

  return {
    vaultName: handle.name,
    subdir,
    vaultSyncId: loaded.vaultSyncId,
    isLegacyVault: loaded.isLegacyVault,
    needsChoice,
    localCounts,
    vaultCounts,
    vaultSnapshot: loaded.snapshot,
    conflictFilesFound: loaded.conflictFileNames.length,
  };
}

export async function buildPreObsidianSyncBackup(
  mode: 'vault' | 'local',
  context: ObsidianInitialSyncContext,
): Promise<{ snapshot: DotMarkJsonSnapshot; json: string; itemCount: number; projectCount: number; noteCount: number }> {
  let snapshot: DotMarkJsonSnapshot;
  if (mode === 'vault') {
    // Vault will overwrite local: back up local IndexedDB boards, pages, notes & preferences.
    const data = await exportLibraryData({ includePreferences: true, includeNotes: true });
    snapshot = buildDotMarkJson(data);
  } else {
    // Local will overwrite Vault: back up Vault's current boards, pages & notes (no local-only fields).
    const activeProjects = context.vaultSnapshot.projects.filter(p => p.deletedAt === null);
    const activeItems = context.vaultSnapshot.items.filter(i => i.deletedAt === null);
    const itemIds = new Set(activeItems.map(i => i.id));
    const activeNotes = context.vaultSnapshot.notes.filter(n => n.deletedAt === null && itemIds.has(n.itemId));
    snapshot = buildDotMarkJson({
      projects: activeProjects.map(p => ({
        id: p.id,
        name: p.name,
        description: p.description,
        icon: p.icon,
        pinned: p.pinned,
        sortOrder: p.sortOrder,
        archivedAt: p.archivedAt,
        createdAt: p.createdAt,
        updatedAt: p.updatedAt,
      })),
      items: activeItems.map(item => ({
        id: item.id,
        entryType: 'webpage',
        url: item.url,
        canonicalKey: item.canonicalKey,
        title: item.title,
        summary: item.summary,
        siteName: item.siteName,
        coverUrl: webUrl(item.coverUrl)?.href ?? '',
        faviconUrl: webUrl(item.faviconUrl)?.href ?? '',
        titleEdited: item.titleEdited,
        summaryEdited: item.summaryEdited,
        ...(item.coverEdited ? { coverEdited: true } : {}),
        projectId: item.projectId,
        readState: item.readState,
        readAt: item.readAt,
        sortOrder: item.sortOrder,
        savedAt: item.savedAt,
        archivedAt: item.archivedAt,
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
      })),
      notes: activeNotes.map(note => ({
        id: note.id,
        itemId: note.itemId,
        sourceUrl: note.sourceUrl,
        handwrittenMd: note.handwrittenMd,
        aiSummaryMd: note.aiSummaryMd,
        displayMode: note.displayMode,
        anchors: note.anchors,
        createdAt: note.createdAt,
        updatedAt: note.updatedAt,
      })),
    });
  }
  const json = JSON.stringify(snapshot, null, 2);
  await setLocalHandle(OBSIDIAN_PRE_SYNC_SAFETY_BACKUP_ID, json);
  return {
    snapshot,
    json,
    itemCount: snapshot.items.length,
    projectCount: snapshot.projects.length,
    noteCount: snapshot.notes.length,
  };
}

export async function getPreObsidianSyncSafetyBackup(): Promise<string | undefined> {
  return getLocalHandle<string>(OBSIDIAN_PRE_SYNC_SAFETY_BACKUP_ID);
}

function combineOutsideUserContent(primaryContent: string, secondaryContent: string): string {
  if (!hasUserContentOutsideManagedBlock(secondaryContent)) return primaryContent;
  const normSecondary = secondaryContent.replace(/\r\n/g, '\n');
  const bodyWithoutFm = normSecondary.replace(/^---\n[\s\S]*?\n---\n?/, '');
  const start = bodyWithoutFm.indexOf(MANAGED_START);
  const end = bodyWithoutFm.indexOf(MANAGED_END);
  const extraParts: string[] = [];
  if (start >= 0 && end > start) {
    const before = bodyWithoutFm.slice(0, start).trim();
    const after = bodyWithoutFm.slice(end + MANAGED_END.length).trim();
    if (before) extraParts.push(before);
    if (after) extraParts.push(after);
  } else if (bodyWithoutFm.trim()) {
    extraParts.push(bodyWithoutFm.trim());
  }
  const extra = extraParts.join('\n\n').trim();
  if (!extra || primaryContent.includes(extra)) return primaryContent;
  return `${primaryContent.trimEnd()}\n\n${extra}\n`;
}

function serializeSyncStateFile(
  vaultSyncId: string,
  snapshot: BoardSyncSnapshot,
  updatedAt: number,
  deviceId: string,
): ObsidianSyncStateFile {
  const cutoff = updatedAt - PURGE_TOMBSTONE_TTL_MS;
  const notesWithHash: SyncedNote[] = snapshot.notes.map(note => ({
    ...note,
    lastExportedNoteHash: hashNoteContent(note.deletedAt === null ? note.handwrittenMd : ''),
  }));
  return {
    schemaVersion: 1,
    vaultSyncId,
    updatedAt,
    updatedBy: deviceId,
    tombstoneWatermark: cutoff,
    projects: snapshot.projects,
    items: snapshot.items.map(stripLocalOnlyItemFields),
    notes: notesWithHash,
    purges: snapshot.purges,
  };
}

async function executeObsidianExport(
  overrideHandle?: VaultDirectoryHandle,
  overrideSubdir?: string,
  options: ObsidianExportOptions = {},
): Promise<ObsidianExportResult> {
  const handle = overrideHandle ?? await getStoredVaultHandle();
  const subdir = normalizeSubdir(overrideSubdir ?? await getObsidianSubdir());
  if (!handle) {
    await logDiagnostic('obsidian-export', 'permission-needed');
    return {
      status: 'permission-needed', subdir,
      created: 0, updated: 0, moved: 0, unchanged: 0, foldersCreated: 0, indexesWritten: 0, indexesUnchanged: 0,
    };
  }

  const clientId = options.clientId ?? DEFAULT_CLIENT_ID;
  const lockOptions = {
    lockTtlMs: options.lockTtlMs ?? DEFAULT_LOCK_TTL_MS,
    maxLockWaitMs: options.maxLockWaitMs ?? DEFAULT_LOCK_WAIT_MS,
    lockRetryMs: options.lockRetryMs ?? DEFAULT_LOCK_RETRY_MS,
    lockSettleMs: options.lockSettleMs ?? DEFAULT_LOCK_SETTLE_MS,
  };

  try {
    const permission = await handle.queryPermission(READWRITE);
    if (permission !== 'granted') {
      await setLocalHandle(OBSIDIAN_PENDING_SYNC_ID, '1');
      if (options.source !== 'auto') {
        await logDiagnostic('obsidian-export', 'permission-needed');
      }
      return {
        status: 'permission-needed', vaultName: handle.name, subdir,
        created: 0, updated: 0, moved: 0, unchanged: 0, foldersCreated: 0, indexesWritten: 0, indexesUnchanged: 0,
      };
    }

    if (options.onlyIfPending && await getLocalHandle<string>(OBSIDIAN_PENDING_SYNC_ID) !== '1') {
      return {
        status: 'exported', vaultName: handle.name, subdir,
        created: 0, updated: 0, moved: 0, unchanged: 0, foldersCreated: 0, indexesWritten: 0, indexesUnchanged: 0,
      };
    }

    const rootDir = await handle.getDirectoryHandle(subdir, { create: true });
    const acquiredAt = Date.now();
    const acquired = await acquireVaultLock(rootDir, clientId, lockOptions);
    if (!acquired) {
      await logDiagnostic('obsidian-export', 'lock-busy');
      return {
        status: 'busy', vaultName: handle.name, subdir,
        created: 0, updated: 0, moved: 0, unchanged: 0, foldersCreated: 0, indexesWritten: 0, indexesUnchanged: 0,
      };
    }

    const heartbeatMs = Math.max(1000, Math.floor(lockOptions.lockTtlMs / 3));
    const heartbeat = setInterval(() => {
      void renewVaultLock(rootDir, clientId, acquiredAt, lockOptions.lockTtlMs);
    }, heartbeatMs);

    try {
      const now = Date.now();
      const [loaded, localSnapshot, previousFolders, storedVaultSyncId, deviceId, localNoteBaselines] = await Promise.all([
        readVaultSyncState(rootDir, now),
        getBoardSyncSnapshot(now),
        getSyncedFolderSegments(),
        getLocalHandle<string>(OBSIDIAN_VAULT_SYNC_ID),
        getBoardDeviceId(),
        getLastSyncedNoteHashes(),
      ]);

      const alreadyPaired = Boolean(storedVaultSyncId && storedVaultSyncId === loaded.vaultSyncId);
      const localCounts = countActiveSnapshot(localSnapshot);
      const vaultCounts = countActiveSnapshot(loaded.snapshot);
      const bothHaveData = hasSnapshotData(localCounts) && hasSnapshotData(vaultCounts);

      if (!alreadyPaired && bothHaveData && !options.initialSyncMode && (options.source === 'auto' || options.requireInitialChoice)) {
        return {
          status: 'needs-initial-choice',
          vaultName: handle.name,
          subdir,
          created: 0, updated: 0, moved: 0, unchanged: 0, foldersCreated: 0, indexesWritten: 0, indexesUnchanged: 0,
        };
      }

      // Step 1 & 2: Pull -> Merge -> Apply to local IndexedDB with origin='remote-obsidian'
      let mergedSnapshot: BoardSyncSnapshot;
      let noteConflicts = 0;
      let obsidianEditsImported = 0;
      let replacedVaultProjects: SyncedProject[] = [];

      if (options.initialSyncMode === 'vault') {
        const obsidianNoteEdits = detectObsidianNoteEdits(loaded, now);
        const vaultOnly = mergeBoardSnapshots(
          { projects: [], items: [], notes: [], purges: [] },
          loaded.snapshot,
          { obsidianNoteEdits, deviceId, now },
        );
        mergedSnapshot = vaultOnly.snapshot;
        noteConflicts = vaultOnly.stats.notesConflicted;
        obsidianEditsImported = vaultOnly.stats.obsidianNoteEditsApplied;
      } else if (options.initialSyncMode === 'local') {
        mergedSnapshot = {
          projects: localSnapshot.projects,
          items: localSnapshot.items.map(stripLocalOnlyItemFields),
          notes: localSnapshot.notes,
          purges: localSnapshot.purges,
        };
        replacedVaultProjects = loaded.snapshot.projects;
      } else {
        const obsidianNoteEdits = detectObsidianNoteEdits(loaded, now);
        const preferredItemIds = new Set(loaded.snapshot.items.map(item => item.id));
        const baselineNoteHashes = alreadyPaired ? localNoteBaselines : new Map<string, string>();
        const mergeResult = mergeBoardSnapshots(localSnapshot, loaded.snapshot, {
          preferredItemIds,
          obsidianNoteEdits,
          deviceId,
          now,
          baselineNoteHashes,
        });
        mergedSnapshot = mergeResult.snapshot;
        noteConflicts = mergeResult.stats.notesConflicted;
        obsidianEditsImported = mergeResult.stats.obsidianNoteEditsApplied;
      }

      const applied = await applyRemoteBoardMerge(mergedSnapshot, { origin: 'remote-obsidian', now });

      // Notify other extension pages (Board / Sidepanel / Settings) if remote pull modified IndexedDB.
      if (applied.changed) {
        try {
          void globalThis.chrome?.runtime?.sendMessage?.({ type: 'DOTMARK_LIBRARY_CHANGED' })?.catch?.(() => {});
        } catch {
          // Ignore when chrome.runtime is absent in tests.
        }
      }

      // Step 3: Push merged global state back to Vault (files, single root Index.md, safe folder cleanup, .dotmark-sync-state.json)
      const plan = planObsidianFiles(mergedSnapshot, subdir);
      const folderCache = new Map<string, VaultDirectoryHandle>();
      let foldersCreated = 0;

      async function getProjectDir(segment: string): Promise<VaultDirectoryHandle> {
        const cached = folderCache.get(segment);
        if (cached) return cached;
        try {
          const existing = await rootDir.getDirectoryHandle(segment);
          folderCache.set(segment, existing);
          return existing;
        } catch {
          const created = await rootDir.getDirectoryHandle(segment, { create: true });
          folderCache.set(segment, created);
          foldersCreated++;
          return created;
        }
      }

      for (const folder of plan.folders) {
        await getProjectDir(folder.folderSegment);
      }

      let created = 0;
      let updated = 0;
      let moved = 0;
      let unchanged = 0;

      for (const planned of plan.items) {
        const projectDir = await getProjectDir(planned.folderSegment);
        // Match existing markdown files by BOTH dotmark_id and canonical_key (handles cross-browser ID convergence!).
        const matchedCandidates: ScannedVaultFile[] = [];
        const seenRelPaths = new Set<string>();
        for (const candidate of [
          ...(loaded.scan.byId.get(planned.item.id) ?? []),
          ...(loaded.scan.byCanonicalKey.get(planned.item.canonicalKey) ?? []),
        ]) {
          if (!seenRelPaths.has(candidate.relPath)) {
            seenRelPaths.add(candidate.relPath);
            matchedCandidates.push(candidate);
          }
        }

        const exactMatch = matchedCandidates.find(c => c.relPath === planned.relPath);
        const primaryTracked = exactMatch ?? matchedCandidates[0];
        const redundantDuplicates = matchedCandidates.filter(c => c.relPath !== planned.relPath);

        let baseContent = primaryTracked
          ? (exactMatch ? (await readTextIfExists(projectDir, planned.fileName) ?? exactMatch.content) : primaryTracked.content)
          : await readTextIfExists(projectDir, planned.fileName);

        // Preserve any outside-managed-block user writing from duplicate files before removing them.
        for (const dup of redundantDuplicates) {
          if (dup !== primaryTracked && baseContent !== undefined) {
            baseContent = combineOutsideUserContent(baseContent, dup.content);
          }
        }

        if (primaryTracked && primaryTracked.relPath !== planned.relPath) {
          const mergedContent = mergeManagedMarkdown(baseContent, planned.rendered);
          await writeTextFile(projectDir, planned.fileName, mergedContent);
          for (const dup of redundantDuplicates) {
            try {
              await dup.parentDir.removeEntry(dup.fileName);
            } catch {
              // Old file already gone.
            }
          }
          moved++;
          continue;
        }

        const mergedContent = mergeManagedMarkdown(baseContent, planned.rendered);
        let removedDuplicate = false;
        for (const dup of redundantDuplicates) {
          try {
            await dup.parentDir.removeEntry(dup.fileName);
            removedDuplicate = true;
          } catch {
            // Duplicate already removed.
          }
        }

        if (!removedDuplicate && baseContent !== undefined && baseContent.replace(/\r\n/g, '\n') === mergedContent) {
          unchanged++;
          continue;
        }
        await writeTextFile(projectDir, planned.fileName, mergedContent);
        if (baseContent === undefined) created++;
        else updated++;
      }

      // Generate ONLY a single root Index.md strictly from the merged global state.
      let indexesWritten = 0;
      let indexesUnchanged = 0;
      const existingIndex = await readTextIfExists(rootDir, plan.rootIndex.fileName);
      const mergedIndex = mergeManagedMarkdown(existingIndex, plan.rootIndex.rendered);
      if (existingIndex !== undefined && existingIndex.replace(/\r\n/g, '\n') === mergedIndex) {
        indexesUnchanged = 1;
      } else {
        await writeTextFile(rootDir, plan.rootIndex.fileName, mergedIndex);
        indexesWritten = 1;
      }

      // Safe directory cleanup based on merged global state only (never deletes other devices' empty boards!).
      const deletedProjects = [
        ...mergedSnapshot.projects.filter(project => project.deletedAt !== null || project.archivedAt !== null),
        ...replacedVaultProjects,
      ];
      await cleanupStaleBoardFolders(rootDir, plan.folders, deletedProjects, previousFolders);

      // Write authoritative .dotmark-sync-state.json only when state changed, legacy upgrade, or conflict copies absorbed.
      const prevStateJson = await readTextIfExists(rootDir, OBSIDIAN_STATE_FILE);
      const prevParsed = prevStateJson ? parseObsidianSyncStateFile(prevStateJson) : undefined;
      const stateChanged = !prevParsed
        || loaded.conflictFileNames.length > 0
        || created > 0 || updated > 0 || moved > 0 || foldersCreated > 0 || indexesWritten > 0
        || applied.changed
        || JSON.stringify(prevParsed.projects) !== JSON.stringify(mergedSnapshot.projects)
        || JSON.stringify(prevParsed.items) !== JSON.stringify(mergedSnapshot.items.map(stripLocalOnlyItemFields))
        || JSON.stringify(prevParsed.purges) !== JSON.stringify(mergedSnapshot.purges)
        || prevParsed.notes.length !== mergedSnapshot.notes.length;

      const stateUpdatedAt = stateChanged ? Math.max(Date.now(), loaded.stateUpdatedAt + 1) : loaded.stateUpdatedAt;
      if (stateChanged) {
        const nextState = serializeSyncStateFile(loaded.vaultSyncId, mergedSnapshot, stateUpdatedAt, deviceId);
        await writeTextFile(rootDir, OBSIDIAN_STATE_FILE, JSON.stringify(nextState, null, 2));
      }

      // Clean up absorbed iCloud / Dropbox / OneDrive / Syncthing conflict copies after merged state is safely persisted.
      let conflictFilesAbsorbed = 0;
      for (const conflictName of loaded.conflictFileNames) {
        try {
          await rootDir.removeEntry(conflictName);
          conflictFilesAbsorbed++;
        } catch {
          // Ignore cleanup errors.
        }
      }

      const lastSync: ObsidianLastSync = {
        at: Date.now(),
        vaultName: handle.name,
        subdir,
        created,
        updated,
        moved,
        unchanged,
        foldersCreated,
        vaultSyncId: loaded.vaultSyncId,
        stateUpdatedAt,
      };
      const nextLocalNoteHashes: Record<string, string> = {};
      for (const note of mergedSnapshot.notes) {
        nextLocalNoteHashes[note.itemId] = hashNoteContent(note.deletedAt === null ? note.handwrittenMd : '');
      }
      await Promise.all([
        setLocalHandle(OBSIDIAN_LAST_SYNC_ID, JSON.stringify(lastSync)),
        setLocalHandle(OBSIDIAN_VAULT_SYNC_ID, loaded.vaultSyncId),
        setLocalHandle(OBSIDIAN_SYNCED_FOLDERS_ID, JSON.stringify(plan.folders.map(folder => folder.folderSegment))),
        setLocalHandle(OBSIDIAN_LAST_NOTE_HASHES_ID, JSON.stringify(nextLocalNoteHashes)),
        deleteLocalHandle(OBSIDIAN_PENDING_SYNC_ID),
        logDiagnostic('obsidian-export', options.source === 'auto' ? 'auto-synced' : 'exported'),
      ]);

      return {
        status: 'exported',
        vaultName: handle.name,
        subdir,
        created,
        updated,
        moved,
        unchanged,
        foldersCreated,
        indexesWritten,
        indexesUnchanged,
        pulledProjects: applied.projectsWritten,
        pulledItems: applied.itemsWritten,
        pulledNotes: applied.notesWritten,
        purgedLocal: applied.itemsDeleted + applied.projectsDeleted + applied.notesDeleted,
        noteConflicts,
        conflictFilesAbsorbed,
        obsidianEditsImported,
      };
    } finally {
      clearInterval(heartbeat);
      await releaseVaultLock(rootDir, clientId);
    }
  } catch (error) {
    await logDiagnostic('obsidian-export', 'failed');
    throw error;
  }
}

export async function exportToObsidianDirectory(
  overrideHandle?: VaultDirectoryHandle,
  overrideSubdir?: string,
  options: ObsidianExportOptions = {},
): Promise<ObsidianExportResult> {
  if (options.clientId) {
    return executeObsidianExport(overrideHandle, overrideSubdir, options);
  }
  return withBrowserSyncLock(() => executeObsidianExport(overrideHandle, overrideSubdir, options));
}

export async function runInitialObsidianSync(
  mode: ObsidianInitialSyncMode,
  overrideHandle?: VaultDirectoryHandle,
  overrideSubdir?: string,
  options: Omit<ObsidianExportOptions, 'initialSyncMode' | 'requireInitialChoice'> = {},
): Promise<ObsidianExportResult> {
  return exportToObsidianDirectory(overrideHandle, overrideSubdir, {
    ...options,
    source: 'manual',
    initialSyncMode: mode,
    requireInitialChoice: false,
  });
}

// Lightweight read-only change detector for active periodic polling & focus checks (zero writes if unchanged).
export async function hasObsidianVaultChanged(
  overrideHandle?: VaultDirectoryHandle,
  overrideSubdir?: string,
): Promise<boolean> {
  const handle = overrideHandle ?? await getStoredVaultHandle();
  if (!handle) return false;
  try {
    if (await handle.queryPermission(READWRITE) !== 'granted') return false;
    const [subdir, lastSync, storedVaultSyncId, pendingFlag] = await Promise.all([
      overrideSubdir ? Promise.resolve(normalizeSubdir(overrideSubdir)) : getObsidianSubdir(),
      getLastObsidianSync(),
      getLocalHandle<string>(OBSIDIAN_VAULT_SYNC_ID),
      getLocalHandle<string>(OBSIDIAN_PENDING_SYNC_ID),
    ]);
    if (pendingFlag === '1') return true;
    let rootDir: VaultDirectoryHandle;
    try {
      rootDir = await handle.getDirectoryHandle(subdir);
    } catch {
      return false;
    }

    let stateFileUpdatedAt = 0;
    let stateVaultSyncId = '';
    for await (const [name, entry] of rootDir.entries()) {
      if (entry.kind !== 'file') continue;
      if (isSyncStateConflictFileName(name)) return true;
      if (name === OBSIDIAN_STATE_FILE) {
        const fileObj = await entry.getFile();
        if (lastSync && typeof fileObj.lastModified === 'number' && fileObj.lastModified > lastSync.at) {
          return true;
        }
        const parsed = parseObsidianSyncStateFile(await fileObj.text());
        if (parsed) {
          stateFileUpdatedAt = parsed.updatedAt;
          stateVaultSyncId = parsed.vaultSyncId;
        }
      }
    }

    if (!stateVaultSyncId) return false;
    // Never auto-pull an unconfirmed new Vault that isn't paired yet (when local has data).
    if (storedVaultSyncId && storedVaultSyncId !== stateVaultSyncId) return false;
    if (!lastSync || lastSync.stateUpdatedAt === undefined) return true;
    if (stateFileUpdatedAt !== lastSync.stateUpdatedAt) return true;

    // Also detect direct Obsidian .md edits via file.lastModified.
    const scan = await scanObsidianSubdir(rootDir);
    for (const file of scan.files) {
      if (typeof file.lastModified === 'number' && file.lastModified > lastSync.at) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

// Asynchronous debounced coalescing scheduler for real-time Obsidian bidirectional sync.
interface AutoSyncOptions {
  delayMs?: number;
  handle?: VaultDirectoryHandle;
  subdir?: string;
  onlyIfPending?: boolean;
}

let autoSyncTimer: ReturnType<typeof setTimeout> | undefined;
let autoSyncRunning = false;
let autoSyncRerun = false;
let autoSyncBusyRetries = 0;
let autoSyncActivePromise: Promise<ObsidianExportResult | undefined> | undefined;
let autoSyncPendingOptions: AutoSyncOptions = {};
let autoSyncLastResult: ObsidianExportResult | undefined;
let lastAutoPullCheckAt = 0;

async function drainAutoSyncQueue(): Promise<ObsidianExportResult | undefined> {
  if (autoSyncRunning) {
    autoSyncRerun = true;
    return autoSyncActivePromise;
  }
  autoSyncRunning = true;
  autoSyncActivePromise = (async () => {
    try {
      do {
        autoSyncRerun = false;
        const currentOpts = autoSyncPendingOptions;
        autoSyncPendingOptions = {};

        const handle = currentOpts.handle ?? await getStoredVaultHandle();
        if (!handle) {
          autoSyncLastResult = undefined;
          continue;
        }

        const result = await exportToObsidianDirectory(handle, currentOpts.subdir, {
          source: 'auto',
          onlyIfPending: currentOpts.onlyIfPending,
        });
        autoSyncLastResult = result;
        lastAutoPullCheckAt = Date.now();

        if (result.status === 'busy' && autoSyncBusyRetries < MAX_BUSY_RETRIES) {
          autoSyncBusyRetries++;
          const backoff = 500 * autoSyncBusyRetries;
          scheduleObsidianAutoSync({ ...currentOpts, delayMs: backoff });
        } else if (result.status === 'exported') {
          autoSyncBusyRetries = 0;
        }
      } while (autoSyncRerun);
      return autoSyncLastResult;
    } catch {
      return undefined;
    } finally {
      autoSyncRunning = false;
      autoSyncActivePromise = undefined;
    }
  })();
  return autoSyncActivePromise;
}

export function scheduleObsidianAutoSync(options: AutoSyncOptions = {}): void {
  const delayMs = options.delayMs ?? DEFAULT_AUTO_SYNC_DELAY_MS;
  const mergedOnlyIfPending = options.onlyIfPending === false || autoSyncPendingOptions.onlyIfPending === false
    ? false
    : (options.onlyIfPending ?? autoSyncPendingOptions.onlyIfPending);
  autoSyncPendingOptions = { ...autoSyncPendingOptions, ...options, onlyIfPending: mergedOnlyIfPending };
  if (autoSyncRunning) {
    autoSyncRerun = true;
    return;
  }
  if (autoSyncTimer !== undefined) {
    clearTimeout(autoSyncTimer);
  }
  autoSyncTimer = setTimeout(() => {
    autoSyncTimer = undefined;
    void drainAutoSyncQueue();
  }, Math.max(0, delayMs));
}

export async function flushObsidianAutoSync(): Promise<ObsidianExportResult | undefined> {
  if (autoSyncTimer !== undefined) {
    clearTimeout(autoSyncTimer);
    autoSyncTimer = undefined;
    return drainAutoSyncQueue();
  }
  if (autoSyncActivePromise) return autoSyncActivePromise;
  return autoSyncLastResult;
}

export function resetObsidianAutoSyncState(): void {
  if (autoSyncTimer !== undefined) {
    clearTimeout(autoSyncTimer);
    autoSyncTimer = undefined;
  }
  autoSyncRerun = false;
  autoSyncBusyRetries = 0;
  autoSyncPendingOptions = {};
  autoSyncLastResult = undefined;
  lastAutoPullCheckAt = 0;
}

export interface InitObsidianAutoSyncOptions {
  delayMs?: number;
  handle?: VaultDirectoryHandle;
  subdir?: string;
  pullCooldownMs?: number;
  pollIntervalMs?: number;
  enableAutoPull?: boolean;
}

export function initObsidianAutoSync(
  context: 'background' | 'window',
  options: InitObsidianAutoSyncOptions = {},
): () => void {
  const pullCooldownMs = options.pullCooldownMs ?? DEFAULT_PULL_COOLDOWN_MS;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const enableAutoPull = options.enableAutoPull ?? true;

  const trigger = (origin: 'local' | 'remote-obsidian' | 'remote-cloud') => {
    // Strict anti-loop guard: changes pulled from Obsidian never re-trigger an Obsidian export.
    if (origin === 'remote-obsidian') return;
    if (context === 'window' && !options.handle) {
      void hasLocalHandle(OBSIDIAN_HANDLE_ID).then(connected => {
        if (connected) return setLocalHandle(OBSIDIAN_PENDING_SYNC_ID, '1');
      }).catch(() => {});
    }
    scheduleObsidianAutoSync({
      delayMs: options.delayMs ?? DEFAULT_AUTO_SYNC_DELAY_MS,
      handle: options.handle,
      subdir: options.subdir,
      onlyIfPending: false,
    });
  };

  const unsubscribeMutation = onLibraryMutated(trigger);

  const onMessage = (message: unknown, sender: chrome.runtime.MessageSender) => {
    if (context !== 'window') return;
    if (sender.id !== globalThis.chrome?.runtime?.id) return;
    if (typeof message === 'object' && message !== null && (message as { type?: string }).type === OBSIDIAN_SYNC_MESSAGE) {
      scheduleObsidianAutoSync({
        delayMs: options.delayMs ?? 120,
        handle: options.handle,
        subdir: options.subdir,
        onlyIfPending: true,
      });
    }
  };

  const triggerPullCheck = (respectCooldown: boolean) => {
    if (context !== 'window' || !enableAutoPull) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    const now = Date.now();
    if (respectCooldown && now - lastAutoPullCheckAt < pullCooldownMs) return;
    lastAutoPullCheckAt = now;
    void hasObsidianVaultChanged(options.handle, options.subdir).then(changed => {
      if (!changed) return;
      scheduleObsidianAutoSync({
        delayMs: options.delayMs ?? 120,
        handle: options.handle,
        subdir: options.subdir,
        onlyIfPending: false,
      });
    }).catch(() => {});
  };

  const onFocus = () => { triggerPullCheck(true); };
  const onVisibilityChange = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
      triggerPullCheck(true);
    }
  };

  let pollTimer: ReturnType<typeof setInterval> | undefined;

  if (context === 'window') {
    globalThis.chrome?.runtime?.onMessage?.addListener(onMessage);
    void getLocalHandle<string>(OBSIDIAN_PENDING_SYNC_ID).then(pending => {
      if (pending === '1') {
        scheduleObsidianAutoSync({
          delayMs: options.delayMs ?? 150,
          handle: options.handle,
          subdir: options.subdir,
          onlyIfPending: true,
        });
      }
    }).catch(() => {});

    if (enableAutoPull) {
      if (typeof globalThis.addEventListener === 'function') {
        globalThis.addEventListener('focus', onFocus);
      }
      if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        document.addEventListener('visibilitychange', onVisibilityChange);
      }
      if (pollIntervalMs > 0) {
        pollTimer = setInterval(() => {
          triggerPullCheck(false);
        }, pollIntervalMs);
      }
    }
  }

  return () => {
    unsubscribeMutation();
    if (context === 'window') {
      globalThis.chrome?.runtime?.onMessage?.removeListener(onMessage);
      if (enableAutoPull) {
        if (typeof globalThis.removeEventListener === 'function') {
          globalThis.removeEventListener('focus', onFocus);
        }
        if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
          document.removeEventListener('visibilitychange', onVisibilityChange);
        }
        if (pollTimer !== undefined) {
          clearInterval(pollTimer);
        }
      }
    }
  };
}

export async function buildObsidianZipEntries(overrideSubdir?: string): Promise<ZipEntry[]> {
  const [snapshot, subdir] = await Promise.all([
    listActiveLibrarySnapshot(),
    overrideSubdir ? Promise.resolve(normalizeSubdir(overrideSubdir)) : getObsidianSubdir(),
  ]);
  const plan = planObsidianFiles(snapshot, subdir);
  const entries: ZipEntry[] = [
    { path: `${subdir}/${plan.rootIndex.fileName}`, content: composeManagedMarkdown(plan.rootIndex.rendered) },
  ];
  for (const folder of plan.folders) {
    if (folder.entries.length === 0) {
      entries.push({ path: `${subdir}/${folder.folderSegment}/`, content: new Uint8Array(0) });
    }
  }
  for (const item of plan.items) {
    entries.push({ path: `${subdir}/${item.relPath}`, content: composeManagedMarkdown(item.rendered) });
  }
  return entries;
}

export async function exportObsidianZip(overrideSubdir?: string): Promise<{ blob: Blob; fileCount: number; subdir: string }> {
  try {
    const subdir = normalizeSubdir(overrideSubdir ?? await getObsidianSubdir());
    const entries = await buildObsidianZipEntries(subdir);
    const bytes = createZip(entries);
    const fileCount = entries.filter(entry => !entry.path.endsWith('/')).length;
    await logDiagnostic('obsidian-export', 'zip-exported');
    return { blob: new Blob([bytes], { type: 'application/zip' }), fileCount, subdir };
  } catch (error) {
    await logDiagnostic('obsidian-export', 'failed');
    throw error;
  }
}

export function buildObsidianOpenUri(options: { file: string; vault?: string }): string {
  const parts: string[] = [];
  const vault = options.vault?.trim();
  if (vault) parts.push(`vault=${encodeURIComponent(vault)}`);
  parts.push(`file=${encodeURIComponent(options.file)}`);
  return `obsidian://open?${parts.join('&')}`;
}

export function buildObsidianNewUri(options: { file: string; content: string; vault?: string }): string {
  const params = new URLSearchParams();
  if (options.vault) params.set('vault', options.vault);
  params.set('file', options.file);
  params.set('content', options.content);
  return `obsidian://new?${params.toString()}`;
}
