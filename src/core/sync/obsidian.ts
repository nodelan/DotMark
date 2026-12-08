import {
  deleteLocalHandle, getLocalHandle, hasLocalHandle, listActiveLibrarySnapshot, logDiagnostic, onLibraryMutated,
  setLocalHandle,
} from '../db/library';
import type { Item, Note, Project } from '../db/types';
import type { ObsidianExportResult, ObsidianLastSync } from './types';
import { createZip, type ZipEntry } from './zip';

export const OBSIDIAN_HANDLE_ID = 'obsidian-vault';
export const OBSIDIAN_SUBDIR_ID = 'obsidian-subdir';
export const OBSIDIAN_LAST_SYNC_ID = 'obsidian-last-sync';
export const OBSIDIAN_PENDING_SYNC_ID = 'obsidian-sync-pending';
export const OBSIDIAN_SYNCED_FOLDERS_ID = 'obsidian-synced-folders';
export const OBSIDIAN_SYNC_MESSAGE = 'DOTMARK_OBSIDIAN_SYNC_TRIGGER';
export const OBSIDIAN_INDEX_FILE = 'Index.md';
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
const MAX_BUSY_RETRIES = 4;

export interface VaultFileWriter {
  write(data: string): Promise<void>;
  close(): Promise<void>;
}

export interface VaultFileHandle {
  kind: 'file';
  name: string;
  getFile(): Promise<{ text(): Promise<string> }>;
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
}

export interface ObsidianExportOptions {
  clientId?: string;
  lockTtlMs?: number;
  maxLockWaitMs?: number;
  lockRetryMs?: number;
  lockSettleMs?: number;
  source?: 'manual' | 'auto';
  onlyIfPending?: boolean;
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

function createClientId(): string {
  if (typeof crypto?.randomUUID === 'function') return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

const DEFAULT_CLIENT_ID = createClientId();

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
    };
  } catch {
    return undefined;
  }
}

export async function getObsidianVaultState(): Promise<ObsidianVaultState> {
  const [handle, subdir, lastSync, pendingFlag] = await Promise.all([
    getStoredVaultHandle(),
    getObsidianSubdir(),
    getLastObsidianSync(),
    getLocalHandle<string>(OBSIDIAN_PENDING_SYNC_ID),
  ]);
  const supported = supportsDirectoryPicker();
  const pendingSync = pendingFlag === '1';
  if (!handle) return { supported, connected: false, subdir, lastSync, pendingSync: false };
  try {
    const permission = await handle.queryPermission(READWRITE);
    return { supported, connected: true, vaultName: handle.name, permission, subdir, lastSync, pendingSync };
  } catch {
    return { supported, connected: true, vaultName: handle.name, permission: 'prompt', subdir, lastSync, pendingSync };
  }
}

export async function chooseObsidianVault(): Promise<ObsidianVaultState> {
  const picker = (globalThis as DirectoryPickerWindow).showDirectoryPicker;
  if (!picker) throw new Error('FS_UNSUPPORTED');
  const handle = await picker(READWRITE);
  await setLocalHandle(OBSIDIAN_HANDLE_ID, handle as unknown as FileSystemDirectoryHandle);
  const [permission, subdir, lastSync] = await Promise.all([
    handle.queryPermission(READWRITE),
    getObsidianSubdir(),
    getLastObsidianSync(),
  ]);
  return { supported: true, connected: true, vaultName: handle.name, permission, subdir, lastSync, pendingSync: false };
}

export async function reauthorizeObsidianVault(): Promise<ObsidianVaultState> {
  const [handle, subdir, lastSync] = await Promise.all([
    getStoredVaultHandle(),
    getObsidianSubdir(),
    getLastObsidianSync(),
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
  };
}

export async function disconnectObsidianVault(): Promise<void> {
  await Promise.all([
    deleteLocalHandle(OBSIDIAN_HANDLE_ID),
    deleteLocalHandle(OBSIDIAN_PENDING_SYNC_ID),
    deleteLocalHandle(OBSIDIAN_SYNCED_FOLDERS_ID),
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

// Privacy rule: Obsidian export writes webpage metadata, project links and associated Markdown notes
// inside the managed block. Reading position (scrollY) and API secrets never leave DotMark.
export function renderItemMarkdown(
  item: Item,
  projectName: string,
  note?: Note,
  originalProjectName?: string,
): RenderedMarkdown {
  const savedDate = formatDateYmd(item.savedAt);
  const archivedDate = item.archivedAt !== null ? formatDateYmd(item.archivedAt) : undefined;
  const handwritten = note && note.deletedAt === null ? note.handwrittenMd.trim() : '';
  const aiSummary = note && note.deletedAt === null ? note.aiSummaryMd.trim() : '';
  const hasNote = Boolean(handwritten || aiSummary);
  const headingAnchor = escapeHeadingAnchor(projectName) || UNSORTED_FOLDER_NAME;
  const projectLink = `[[Index#${headingAnchor}|${escapeWikilinkAlias(projectName)}]]`;
  const frontmatterLines = [
    '---',
    `dotmark_id: ${item.id}`,
    `url: ${yamlString(item.url)}`,
    `title: ${yamlString(item.title)}`,
    `summary: ${yamlString(item.summary)}`,
    `site_name: ${yamlString(item.siteName)}`,
    `project: ${yamlString(projectLink)}`,
    `read_state: ${item.readState}`,
    `has_note: ${hasNote}`,
    `saved_at: ${savedDate}`,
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
  'dotmark_index',
  'url',
  'title',
  'summary',
  'site_name',
  'project',
  'read_state',
  'has_note',
  'saved_at',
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

export function extractDotMarkId(content: string): string | undefined {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content);
  if (!match) return undefined;
  const idMatch = /^dotmark_id:\s*["']?([^\s"']+)["']?\s*$/m.exec(match[1]!);
  return idMatch?.[1];
}

export interface PlannedObsidianItem {
  item: Item;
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
  snapshot: { projects: Project[]; items: Item[]; notes?: Note[] },
  subdirTitle = DEFAULT_OBSIDIAN_SUBDIR,
): {
  folders: PlannedObsidianFolder[];
  items: PlannedObsidianItem[];
  rootIndex: PlannedObsidianRootIndex;
} {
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

  for (const project of snapshot.projects) {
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
  const stableItems = [...snapshot.items].sort((first, second) => first.savedAt - second.savedAt
    || first.id.localeCompare(second.id));

  const usedStemsByFolder = new Map<string, Set<string>>();
  const plannedItems: PlannedObsidianItem[] = [];

  for (const item of stableItems) {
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
  fileName: string;
  parentDir: VaultDirectoryHandle;
  content: string;
}

async function scanSubdirForIds(
  dir: VaultDirectoryHandle,
  prefix = '',
  depth = 0,
): Promise<Map<string, ScannedVaultFile>> {
  const found = new Map<string, ScannedVaultFile>();
  if (depth > 3) return found;
  for await (const [name, entry] of dir.entries()) {
    if (name.startsWith('.')) continue;
    if (entry.kind === 'directory') {
      const nested = await scanSubdirForIds(entry, prefix ? `${prefix}/${name}` : name, depth + 1);
      for (const [id, info] of nested) found.set(id, info);
      continue;
    }
    if (!name.endsWith('.md')) continue;
    try {
      const content = await (await entry.getFile()).text();
      const id = extractDotMarkId(content);
      if (id) {
        found.set(id, {
          relPath: prefix ? `${prefix}/${name}` : name,
          fileName: name,
          parentDir: dir,
          content,
        });
      }
    } catch {
      // Skip unreadable markdown files.
    }
  }
  return found;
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
      // Reclaim expired lock left behind by a crashed client.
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
// Each client writes only to its own claim file, waits a settle window, and enters the critical
// section only when its claim deterministically wins among all live claims.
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
        // Brief settle window lets any simultaneous peer claim become visible before election.
        await sleep(options.lockSettleMs);
        const contenders = await listActiveVaultLocks(rootDir, Date.now());
        const sorted = [...contenders].sort((a, b) => compareLocks(a.payload, b.payload));
        if (sorted[0]?.payload.clientId === clientId) {
          return true;
        }
        // Lost deterministic election to an earlier/lower peer claim: yield cleanly.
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
// unrelated non-DotMark user files. Returns true if the folder is now safe to delete completely.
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
        // Never delete exported Obsidian files that contain user-written notes or properties outside the managed block.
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

async function cleanupStaleBoardFolders(
  rootDir: VaultDirectoryHandle,
  plannedFolders: PlannedObsidianFolder[],
  deletedProjects: Project[],
  previousFolders: string[],
): Promise<void> {
  const plannedSet = new Set(plannedFolders.map(folder => folder.folderSegment.toLocaleLowerCase()));
  const specialFolders = new Set([
    UNSORTED_FOLDER_NAME.toLocaleLowerCase(),
    ARCHIVE_FOLDER_NAME.toLocaleLowerCase(),
  ]);
  const knownBoardNames = new Set<string>();
  for (const prev of previousFolders) {
    const key = prev.toLocaleLowerCase();
    if (!specialFolders.has(key)) knownBoardNames.add(key);
  }
  for (const project of deletedProjects) {
    const base = safeVaultSegment(project.name, 'Board');
    knownBoardNames.add(base.toLocaleLowerCase());
    knownBoardNames.add(`${base}-${project.id.slice(-6)}`.toLocaleLowerCase());
  }

  const rootEntries: Array<[string, VaultFileHandle | VaultDirectoryHandle]> = [];
  for await (const entry of rootDir.entries()) rootEntries.push(entry);

  for (const [name, entry] of rootEntries) {
    if (entry.kind !== 'directory' || name.startsWith('.')) continue;
    const key = name.toLocaleLowerCase();
    if (plannedSet.has(key)) continue;

    // For Unsorted/Archive, never delete leftover notes from trashed/cleaned items—only remove if empty.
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

    if (knownBoardNames.has(key) || await isDirectoryEffectivelyEmpty(entry)) {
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
      const [existingById, snapshot, previousFolders] = await Promise.all([
        scanSubdirForIds(rootDir),
        listActiveLibrarySnapshot(),
        getSyncedFolderSegments(),
      ]);
      const plan = planObsidianFiles(snapshot, subdir);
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

      // Ensure every active project board folder exists immediately (including newly added empty boards).
      for (const folder of plan.folders) {
        await getProjectDir(folder.folderSegment);
      }

      let created = 0;
      let updated = 0;
      let moved = 0;
      let unchanged = 0;

      for (const planned of plan.items) {
        const projectDir = await getProjectDir(planned.folderSegment);
        const tracked = existingById.get(planned.item.id);

        if (tracked && tracked.relPath !== planned.relPath) {
          const merged = mergeManagedMarkdown(tracked.content, planned.rendered);
          await writeTextFile(projectDir, planned.fileName, merged);
          try {
            await tracked.parentDir.removeEntry(tracked.fileName);
          } catch {
            // Old file already gone.
          }
          moved++;
          continue;
        }

        // Re-read the latest file content directly inside the lock before merging.
        const existingContent = await readTextIfExists(projectDir, planned.fileName) ?? tracked?.content;
        const merged = mergeManagedMarkdown(existingContent, planned.rendered);
        if (existingContent !== undefined && existingContent.replace(/\r\n/g, '\n') === merged) {
          unchanged++;
          continue;
        }
        await writeTextFile(projectDir, planned.fileName, merged);
        if (existingContent === undefined) created++;
        else updated++;
      }

      // Generate ONLY a single root directory index file (Index.md).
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

      // Clean up folders of deleted or renamed boards after all active/archived items have migrated.
      await cleanupStaleBoardFolders(rootDir, plan.folders, snapshot.deletedProjects, previousFolders);

      const lastSync: ObsidianLastSync = {
        at: Date.now(),
        vaultName: handle.name,
        subdir,
        created,
        updated,
        moved,
        unchanged,
        foldersCreated,
      };
      await Promise.all([
        setLocalHandle(OBSIDIAN_LAST_SYNC_ID, JSON.stringify(lastSync)),
        setLocalHandle(OBSIDIAN_SYNCED_FOLDERS_ID, JSON.stringify(plan.folders.map(folder => folder.folderSegment))),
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
  // Custom clientId allows tests to simulate two distinct external clients concurrently against the same Vault.
  if (options.clientId) {
    return executeObsidianExport(overrideHandle, overrideSubdir, options);
  }
  return withBrowserSyncLock(() => executeObsidianExport(overrideHandle, overrideSubdir, options));
}

// Asynchronous debounced coalescing scheduler for real-time Obsidian sync.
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
}

export function initObsidianAutoSync(
  context: 'background' | 'window',
  options: { delayMs?: number; handle?: VaultDirectoryHandle; subdir?: string } = {},
): () => void {
  const trigger = () => {
    if (context === 'window' && !options.handle) {
      // Mark pending before the debounce delay so closing the tab mid-debounce does not drop the sync.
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
        // Deduplicate broadcast across multiple open extension windows once the first window drains pending sync.
        onlyIfPending: true,
      });
    }
  };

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
  }

  return () => {
    unsubscribeMutation();
    if (context === 'window') {
      globalThis.chrome?.runtime?.onMessage?.removeListener(onMessage);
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
