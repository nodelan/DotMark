import {
  deleteLocalHandle, getLocalHandle, listActiveLibrarySnapshot, logDiagnostic, setLocalHandle,
} from '../db/library';
import type { Item, Note, Project } from '../db/types';
import type { ObsidianExportResult } from './types';
import { createZip, type ZipEntry } from './zip';

export const OBSIDIAN_HANDLE_ID = 'obsidian-vault';
export const OBSIDIAN_SUBDIR_ID = 'obsidian-subdir';
export const DEFAULT_OBSIDIAN_SUBDIR = 'DotMark';
export const UNSORTED_FOLDER_NAME = 'Unsorted';
export const MANAGED_START = '<!-- dotmark:start -->';
export const MANAGED_END = '<!-- dotmark:end -->';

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
  removeEntry(name: string): Promise<void>;
  entries(): AsyncIterableIterator<[string, VaultFileHandle | VaultDirectoryHandle]>;
}

export interface ObsidianVaultState {
  supported: boolean;
  connected: boolean;
  vaultName?: string;
  permission?: PermissionState;
  subdir: string;
}

const READWRITE = { mode: 'readwrite' } as const;

type DirectoryPickerWindow = typeof globalThis & {
  showDirectoryPicker?: (options: typeof READWRITE) => Promise<VaultDirectoryHandle>;
};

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

export async function getObsidianVaultState(): Promise<ObsidianVaultState> {
  const [handle, subdir] = await Promise.all([getStoredVaultHandle(), getObsidianSubdir()]);
  const supported = supportsDirectoryPicker();
  if (!handle) return { supported, connected: false, subdir };
  try {
    const permission = await handle.queryPermission(READWRITE);
    return { supported, connected: true, vaultName: handle.name, permission, subdir };
  } catch {
    return { supported, connected: true, vaultName: handle.name, permission: 'prompt', subdir };
  }
}

export async function chooseObsidianVault(): Promise<ObsidianVaultState> {
  const picker = (globalThis as DirectoryPickerWindow).showDirectoryPicker;
  if (!picker) throw new Error('FS_UNSUPPORTED');
  const handle = await picker(READWRITE);
  await setLocalHandle(OBSIDIAN_HANDLE_ID, handle as unknown as FileSystemDirectoryHandle);
  const permission = await handle.queryPermission(READWRITE);
  const subdir = await getObsidianSubdir();
  return { supported: true, connected: true, vaultName: handle.name, permission, subdir };
}

export async function reauthorizeObsidianVault(): Promise<ObsidianVaultState> {
  const handle = await getStoredVaultHandle();
  const subdir = await getObsidianSubdir();
  if (!handle) return { supported: supportsDirectoryPicker(), connected: false, subdir };
  const permission = await handle.requestPermission(READWRITE);
  return { supported: supportsDirectoryPicker(), connected: true, vaultName: handle.name, permission, subdir };
}

export async function disconnectObsidianVault(): Promise<void> {
  await deleteLocalHandle(OBSIDIAN_HANDLE_ID);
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

export interface RenderedMarkdown {
  frontmatter: string;
  managedBody: string;
}

// Privacy rule: Obsidian export writes webpage metadata, project links and associated Markdown notes
// inside the managed block. Reading position (scrollY) and API secrets never leave DotMark.
export function renderItemMarkdown(item: Item, projectName: string, note?: Note): RenderedMarkdown {
  const savedDate = formatDateYmd(item.savedAt);
  const handwritten = note && note.deletedAt === null ? note.handwrittenMd.trim() : '';
  const aiSummary = note && note.deletedAt === null ? note.aiSummaryMd.trim() : '';
  const hasNote = Boolean(handwritten || aiSummary);
  const frontmatterLines = [
    '---',
    `dotmark_id: ${item.id}`,
    `url: ${yamlString(item.url)}`,
    `title: ${yamlString(item.title)}`,
    `summary: ${yamlString(item.summary)}`,
    `site_name: ${yamlString(item.siteName)}`,
    `project: ${yamlString(`[[${escapeWikilinkAlias(projectName)}]]`)}`,
    `read_state: ${item.readState}`,
    `has_note: ${hasNote}`,
    `saved_at: ${savedDate}`,
    '---',
  ];

  const bodyLines = [
    `# ${item.title.replace(/\r?\n/g, ' ').trim() || item.url}`,
    '',
    `- Source: [${item.siteName || item.url}](${item.url})`,
    `- Project: [[${escapeWikilinkAlias(projectName)}]]`,
    `- Saved: ${savedDate}`,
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

export function renderProjectIndexMarkdown(
  projectName: string,
  entries: Array<{ folderSegment: string; fileStem: string; title: string; url: string; savedAt: number }>,
): RenderedMarkdown {
  const frontmatter = [
    '---',
    `dotmark_project: ${yamlString(projectName)}`,
    `item_count: ${entries.length}`,
    '---',
  ].join('\n');

  const bodyLines = [`# ${projectName}`, ''];
  if (entries.length === 0) {
    bodyLines.push('_No active pages._');
  } else {
    for (const entry of entries) {
      const alias = escapeWikilinkAlias(entry.title || entry.url);
      bodyLines.push(`- [[${entry.folderSegment}/${entry.fileStem}|${alias}]] (${formatDateYmd(entry.savedAt)})`);
    }
  }

  return { frontmatter, managedBody: bodyLines.join('\n') };
}

export function composeManagedMarkdown(rendered: RenderedMarkdown): string {
  return `${rendered.frontmatter}\n\n${MANAGED_START}\n${rendered.managedBody}\n${MANAGED_END}\n`;
}

export function mergeManagedMarkdown(existingContent: string | undefined, rendered: RenderedMarkdown): string {
  const managedBlock = `${MANAGED_START}\n${rendered.managedBody}\n${MANAGED_END}`;
  if (existingContent === undefined) return composeManagedMarkdown(rendered);

  const normalized = existingContent.replace(/\r\n/g, '\n');
  const bodyWithoutFrontmatter = normalized.replace(/^---\n[\s\S]*?\n---\n?/, '');
  const startIndex = bodyWithoutFrontmatter.indexOf(MANAGED_START);
  const endIndex = bodyWithoutFrontmatter.indexOf(MANAGED_END);

  if (startIndex >= 0 && endIndex > startIndex) {
    const before = bodyWithoutFrontmatter.slice(0, startIndex).trim();
    const after = bodyWithoutFrontmatter.slice(endIndex + MANAGED_END.length);
    const prefix = before ? `\n\n${before}\n\n` : '\n\n';
    const suffix = after.length > 0 ? after : '\n';
    return `${rendered.frontmatter}${prefix}${managedBlock}${suffix}`;
  }

  const preserved = bodyWithoutFrontmatter.trim();
  if (!preserved) return composeManagedMarkdown(rendered);
  return `${rendered.frontmatter}\n\n${managedBlock}\n\n${preserved}\n`;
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

export interface PlannedObsidianIndex {
  projectName: string;
  folderSegment: string;
  fileName: string;
  rendered: RenderedMarkdown;
}

export function planObsidianFiles(snapshot: { projects: Project[]; items: Item[]; notes?: Note[] }): {
  items: PlannedObsidianItem[];
  indexes: PlannedObsidianIndex[];
} {
  const projectById = new Map(snapshot.projects.map(project => [project.id, project]));
  const noteByItemId = new Map(
    (snapshot.notes ?? []).filter(note => note.deletedAt === null).map(note => [note.itemId, note]),
  );
  // Sort deterministically by savedAt ascending then id so collision suffixes never shift.
  const stableItems = [...snapshot.items].sort((first, second) => first.savedAt - second.savedAt
    || first.id.localeCompare(second.id));

  const usedStemsByFolder = new Map<string, Set<string>>();
  const plannedItems: PlannedObsidianItem[] = [];
  const entriesByFolder = new Map<string, {
    projectName: string;
    entries: Array<{ folderSegment: string; fileStem: string; title: string; url: string; savedAt: number }>;
  }>();

  for (const item of stableItems) {
    const projectName = (item.projectId ? projectById.get(item.projectId)?.name : undefined) ?? UNSORTED_FOLDER_NAME;
    const folderSegment = safeVaultSegment(projectName, UNSORTED_FOLDER_NAME);
    const usedStems = usedStemsByFolder.get(folderSegment) ?? new Set<string>();
    usedStemsByFolder.set(folderSegment, usedStems);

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
    const relPath = `${folderSegment}/${fileName}`;
    const rendered = renderItemMarkdown(item, projectName, noteByItemId.get(item.id));
    plannedItems.push({ item, projectName, folderSegment, fileStem, fileName, relPath, rendered });

    const group = entriesByFolder.get(folderSegment) ?? { projectName, entries: [] };
    group.entries.push({ folderSegment, fileStem, title: item.title, url: item.url, savedAt: item.savedAt });
    entriesByFolder.set(folderSegment, group);
  }

  const indexes: PlannedObsidianIndex[] = [];
  for (const [folderSegment, group] of entriesByFolder.entries()) {
    const sortedEntries = [...group.entries].sort((a, b) => b.savedAt - a.savedAt);
    indexes.push({
      projectName: group.projectName,
      folderSegment,
      fileName: `${folderSegment}.md`,
      rendered: renderProjectIndexMarkdown(group.projectName, sortedEntries),
    });
  }

  return { items: plannedItems, indexes };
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

export async function exportToObsidianDirectory(
  overrideHandle?: VaultDirectoryHandle,
  overrideSubdir?: string,
): Promise<ObsidianExportResult> {
  const handle = overrideHandle ?? await getStoredVaultHandle();
  const subdir = normalizeSubdir(overrideSubdir ?? await getObsidianSubdir());
  if (!handle) {
    await logDiagnostic('obsidian-export', 'permission-needed');
    return {
      status: 'permission-needed', subdir,
      created: 0, updated: 0, moved: 0, unchanged: 0, indexesWritten: 0, indexesUnchanged: 0,
    };
  }

  try {
    const permission = await handle.queryPermission(READWRITE);
    if (permission !== 'granted') {
      await logDiagnostic('obsidian-export', 'permission-needed');
      return {
        status: 'permission-needed', vaultName: handle.name, subdir,
        created: 0, updated: 0, moved: 0, unchanged: 0, indexesWritten: 0, indexesUnchanged: 0,
      };
    }

    const rootDir = await handle.getDirectoryHandle(subdir, { create: true });
    const [existingById, snapshot] = await Promise.all([
      scanSubdirForIds(rootDir),
      listActiveLibrarySnapshot(),
    ]);
    const plan = planObsidianFiles(snapshot);
    const folderCache = new Map<string, VaultDirectoryHandle>();

    async function getProjectDir(segment: string): Promise<VaultDirectoryHandle> {
      const cached = folderCache.get(segment);
      if (cached) return cached;
      const created = await rootDir.getDirectoryHandle(segment, { create: true });
      folderCache.set(segment, created);
      return created;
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

      const existingContent = tracked?.content ?? await readTextIfExists(projectDir, planned.fileName);
      const merged = mergeManagedMarkdown(existingContent, planned.rendered);
      if (existingContent !== undefined && existingContent.replace(/\r\n/g, '\n') === merged) {
        unchanged++;
        continue;
      }
      await writeTextFile(projectDir, planned.fileName, merged);
      if (existingContent === undefined) created++;
      else updated++;
    }

    let indexesWritten = 0;
    let indexesUnchanged = 0;
    for (const index of plan.indexes) {
      const existingContent = await readTextIfExists(rootDir, index.fileName);
      const merged = mergeManagedMarkdown(existingContent, index.rendered);
      if (existingContent !== undefined && existingContent.replace(/\r\n/g, '\n') === merged) {
        indexesUnchanged++;
        continue;
      }
      await writeTextFile(rootDir, index.fileName, merged);
      indexesWritten++;
    }

    await logDiagnostic('obsidian-export', 'exported');
    return {
      status: 'exported',
      vaultName: handle.name,
      subdir,
      created,
      updated,
      moved,
      unchanged,
      indexesWritten,
      indexesUnchanged,
    };
  } catch (error) {
    await logDiagnostic('obsidian-export', 'failed');
    throw error;
  }
}

export async function buildObsidianZipEntries(overrideSubdir?: string): Promise<ZipEntry[]> {
  const [snapshot, subdir] = await Promise.all([
    listActiveLibrarySnapshot(),
    overrideSubdir ? Promise.resolve(normalizeSubdir(overrideSubdir)) : getObsidianSubdir(),
  ]);
  const plan = planObsidianFiles(snapshot);
  const entries: ZipEntry[] = [];
  for (const index of plan.indexes) {
    entries.push({ path: `${subdir}/${index.fileName}`, content: composeManagedMarkdown(index.rendered) });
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
    await logDiagnostic('obsidian-export', 'zip-exported');
    return { blob: new Blob([bytes], { type: 'application/zip' }), fileCount: entries.length, subdir };
  } catch (error) {
    await logDiagnostic('obsidian-export', 'failed');
    throw error;
  }
}

export function buildObsidianNewUri(options: { file: string; content: string; vault?: string }): string {
  const params = new URLSearchParams();
  if (options.vault) params.set('vault', options.vault);
  params.set('file', options.file);
  params.set('content', options.content);
  return `obsidian://new?${params.toString()}`;
}
