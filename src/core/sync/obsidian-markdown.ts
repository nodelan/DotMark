import type { Item, Note, Project } from '../db/types';
import { stripLocalOnlyItemFields } from './board-merge';
import { normalizeEol } from './shared';
import type { SyncedItem, SyncedNote, SyncedProject } from './types';

export const OBSIDIAN_INDEX_FILE = 'Index.md';
export const UNSORTED_FOLDER_NAME = 'Unsorted';
export const ARCHIVE_FOLDER_NAME = 'Archive';

const DEFAULT_OBSIDIAN_SUBDIR = 'DotMark';
const MANAGED_START = '<!-- dotmark:start -->';
const MANAGED_END = '<!-- dotmark:end -->';
const NOTE_END_MARKER = '<!-- dotmark:note:end -->';
const AI_SUMMARY_END_MARKER = '<!-- dotmark:ai-summary:end -->';

// Bijective escaping so literal DotMark comments inside user notes never terminate the managed block or subsections.
const escapeManagedMarkers = (text: string): string =>
  text.replace(/<!--\s*dotmark((?:-escaped)*):/gi, '<!-- dotmark$1-escaped:');
const unescapeManagedMarkers = (text: string): string =>
  text.replace(/<!--\s*dotmark((?:-escaped)*)-escaped:/gi, '<!-- dotmark$1:');

interface RenderedMarkdown {
  frontmatter: string;
  managedBody: string;
}

interface PlannedObsidianFolderEntry {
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

interface PlannedObsidianItem {
  item: SyncedItem;
  projectName: string;
  folderSegment: string;
  fileStem: string;
  fileName: string;
  relPath: string;
  rendered: RenderedMarkdown;
}

export interface ManagedSections {
  hasManagedBlock: boolean;
  noteMd: string;
  aiSummaryMd: string;
  originalBoardName?: string;
}

interface ObsidianFilePlan {
  folders: PlannedObsidianFolder[];
  items: PlannedObsidianItem[];
  rootIndex: { fileName: string; rendered: RenderedMarkdown };
}

const FRONTMATTER_RE = /^---\n([\s\S]*?)\n---(?:\n|$)/;
const DOTMARK_FRONTMATTER_KEYS = new Set([
  'dotmark_id', 'canonical_key', 'board_id', 'dotmark_index', 'url', 'title', 'summary', 'site_name', 'project',
  'read_state', 'has_note', 'saved_at', 'updated_at', 'archived', 'archived_at', 'in_dashboard', 'project_count',
  'item_count', 'archived_count',
]);

export function safeVaultSegment(raw: string, fallback: string): string {
  const cleaned = raw
    .replace(/[\\/:*?"<>|#^[\]]+/g, '-')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s-]+/, '')
    .slice(0, 80)
    .replace(/[.\s-]+$/, '');
  return cleaned || fallback;
}

export const normalizeSubdir = (raw: string | undefined): string => safeVaultSegment(raw ?? '', DEFAULT_OBSIDIAN_SUBDIR);

const yamlString = (value: string) => JSON.stringify(value.replace(/\r?\n/g, ' ').trim());
const escapeWikilinkAlias = (value: string) =>
  value.replaceAll('[', '(').replaceAll(']', ')').replaceAll('|', '-').replace(/\r?\n/g, ' ').trim();
const escapeHeadingAnchor = (value: string) => value.replace(/[#|^[\]]+/g, ' ').replace(/\s+/g, ' ').trim();
const escapeMarkdownLinkLabel = (value: string) =>
  value.replace(/[[\]]+/g, ' ').replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim();
const formatIsoTimestamp = (timestamp: number): string => {
  const date = new Date(timestamp);
  return Number.isFinite(date.getTime()) ? date.toISOString() : new Date(0).toISOString();
};
const formatDateYmd = (timestamp: number) => formatIsoTimestamp(timestamp).slice(0, 10);

function splitFrontmatter(normalized: string): { frontmatterBody?: string; body: string } {
  const match = FRONTMATTER_RE.exec(normalized);
  return match ? { frontmatterBody: match[1]!, body: normalized.slice(match[0].length) } : { body: normalized };
}

function splitManagedBlock(text: string): { before: string; block: string; after: string } | undefined {
  const start = text.indexOf(MANAGED_START);
  const end = start >= 0 ? text.indexOf(MANAGED_END, start + MANAGED_START.length) : -1;
  return start >= 0 && end >= 0
    ? { before: text.slice(0, start), block: text.slice(start + MANAGED_START.length, end), after: text.slice(end + MANAGED_END.length) }
    : undefined;
}

function parseCustomFrontmatterEntries(normalized: string): Array<{ key: string; lines: string[] }> {
  const { frontmatterBody } = splitFrontmatter(normalized);
  if (!frontmatterBody) return [];
  const entries: Array<{ key: string; lines: string[] }> = [];
  let current: { key: string; lines: string[] } | undefined;
  for (const line of frontmatterBody.split('\n')) {
    const keyMatch = /^([A-Za-z0-9_-]+)\s*:/.exec(line);
    if (keyMatch) {
      current = DOTMARK_FRONTMATTER_KEYS.has(keyMatch[1]!) ? undefined : { key: keyMatch[1]!, lines: [line] };
      if (current) entries.push(current);
    } else if (current) {
      current.lines.push(line);
    }
  }
  return entries;
}

function extractOutsideBody(body: string): string {
  const managed = splitManagedBlock(body);
  return managed ? [managed.before.trim(), managed.after.trim()].filter(Boolean).join('\n\n').trim() : body.trim();
}

function appendFrontmatterLines(frontmatter: string, extraLines: string[]): string {
  if (!extraLines.length) return frontmatter;
  const lines = frontmatter.split('\n');
  return lines.at(-1) === '---' ? [...lines.slice(0, -1), ...extraLines, '---'].join('\n') : frontmatter;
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
  const archivedDate = item.archivedAt !== null ? formatDateYmd(item.archivedAt) : undefined;
  const activeNote = note?.deletedAt === null ? note : undefined;
  const handwritten = activeNote?.handwrittenMd.trim() ?? '';
  const aiSummary = activeNote?.aiSummaryMd.trim() ?? '';
  const anchors = activeNote?.anchors ?? [];
  const hasNote = Boolean(handwritten || aiSummary || anchors.length > 0);
  const projectLink = `[[Index#${escapeHeadingAnchor(projectName) || UNSORTED_FOLDER_NAME}|${escapeWikilinkAlias(projectName)}]]`;

  const frontmatter = [
    '---',
    `dotmark_id: ${item.id}`,
    `canonical_key: ${yamlString(item.canonicalKey)}`,
    `board_id: ${yamlString(item.projectId ?? '')}`,
    ...(item.inDashboard ? ['in_dashboard: true'] : []),
    `url: ${yamlString(item.url)}`,
    `title: ${yamlString(item.title)}`,
    `summary: ${yamlString(item.summary)}`,
    `site_name: ${yamlString(item.siteName)}`,
    `project: ${yamlString(projectLink)}`,
    `read_state: ${item.readState}`,
    `has_note: ${hasNote}`,
    `saved_at: ${savedDate}`,
    `updated_at: ${yamlString(formatIsoTimestamp(item.updatedAt))}`,
    ...(archivedDate ? ['archived: true', `archived_at: ${archivedDate}`] : []),
    '---',
  ].join('\n');

  const bodyLines = [
    `# ${item.title.replace(/\r?\n/g, ' ').trim() || item.url}`,
    '',
    `- Source: [${item.siteName || item.url}](${item.url})`,
    `- Project: ${projectLink}`,
    ...(archivedDate && originalProjectName ? [`- Original board: ${originalProjectName}`] : []),
    `- Saved: ${savedDate}`,
    ...(archivedDate ? [`- Archived: ${archivedDate}`] : []),
    ...(item.summary.trim() ? ['', `> ${escapeManagedMarkers(item.summary.trim()).replace(/\r?\n/g, '\n> ')}`] : []),
    ...(handwritten ? ['', '## Note', '', escapeManagedMarkers(normalizeEol(handwritten)), NOTE_END_MARKER] : []),
    ...(aiSummary ? ['', '## AI Summary', '', escapeManagedMarkers(normalizeEol(aiSummary)), AI_SUMMARY_END_MARKER] : []),
  ];

  if (anchors.length > 0) {
    bodyLines.push('', '## Highlights', '');
    for (const anchor of anchors) {
      const label = escapeMarkdownLinkLabel(anchor.point || anchor.exactQuote || anchor.heading || anchor.blockId);
      const headingText = anchor.heading?.trim() ? escapeMarkdownLinkLabel(anchor.heading.trim()) : '';
      bodyLines.push(`- [${label} ↗](${(anchor.textFragmentUrl || item.url).trim()})${headingText ? ` — _${headingText}_` : ''}`);
    }
  }
  return { frontmatter, managedBody: bodyLines.join('\n') };
}

function appendIndexEntries(bodyLines: string[], entries: PlannedObsidianFolderEntry[]): void {
  for (const e of entries) {
    bodyLines.push(`- [[${e.folderSegment}/${e.fileStem}|${escapeWikilinkAlias(e.title || e.url)}]] (${formatDateYmd(e.savedAt)})`);
  }
}

function renderRootIndexMarkdown(folders: PlannedObsidianFolder[], title = DEFAULT_OBSIDIAN_SUBDIR): RenderedMarkdown {
  const projectFolders = folders.filter(f => f.kind === 'project');
  const unsortedFolder = folders.find(f => f.kind === 'unsorted');
  const archiveFolder = folders.find(f => f.kind === 'archive');
  const totalItems = folders.reduce((sum, f) => sum + f.entries.length, 0);
  const archivedCount = archiveFolder?.entries.length ?? 0;

  const frontmatter = [
    '---', 'dotmark_index: true', `project_count: ${projectFolders.length}`, `item_count: ${totalItems}`,
    ...(archivedCount > 0 ? [`archived_count: ${archivedCount}`] : []), '---',
  ].join('\n');

  const bodyLines: string[] = [`# ${title}`];
  if (projectFolders.length === 0 && !unsortedFolder?.entries.length && archivedCount === 0) {
    bodyLines.push('', '_No boards or pages yet._');
    return { frontmatter, managedBody: bodyLines.join('\n') };
  }
  if (projectFolders.length > 0) {
    bodyLines.push('', '## Projects');
    for (const folder of projectFolders) {
      bodyLines.push('', `### ${escapeHeadingAnchor(folder.projectName) || folder.folderSegment}`);
      if (folder.entries.length === 0) bodyLines.push('- _No pages yet._');
      else appendIndexEntries(bodyLines, folder.entries);
    }
  }
  for (const [heading, folder] of [[UNSORTED_FOLDER_NAME, unsortedFolder], [ARCHIVE_FOLDER_NAME, archiveFolder]] as const) {
    if (folder?.entries.length) {
      bodyLines.push('', `## ${heading}`);
      appendIndexEntries(bodyLines, folder.entries);
    }
  }
  return { frontmatter, managedBody: bodyLines.join('\n') };
}

export function hasUserContentOutsideManagedBlock(content: string): boolean {
  const normalized = normalizeEol(content);
  return parseCustomFrontmatterEntries(normalized).length > 0 || Boolean(extractOutsideBody(splitFrontmatter(normalized).body));
}

export const composeManagedMarkdown = (rendered: RenderedMarkdown): string =>
  `${rendered.frontmatter}\n\n${MANAGED_START}\n${rendered.managedBody}\n${MANAGED_END}\n`;

export function mergeManagedMarkdown(existingContent: string | undefined, rendered: RenderedMarkdown): string {
  const managedBlock = `${MANAGED_START}\n${rendered.managedBody}\n${MANAGED_END}`;
  if (existingContent === undefined) return composeManagedMarkdown(rendered);

  const normalized = normalizeEol(existingContent);
  const mergedFrontmatter = appendFrontmatterLines(
    rendered.frontmatter,
    parseCustomFrontmatterEntries(normalized).flatMap(entry => entry.lines),
  );
  const { body } = splitFrontmatter(normalized);
  const managed = splitManagedBlock(body);
  if (managed) {
    const before = managed.before.trim();
    return `${mergedFrontmatter}${before ? `\n\n${before}\n\n` : '\n\n'}${managedBlock}${managed.after || '\n'}`;
  }
  const preserved = body.trim();
  return preserved ? `${mergedFrontmatter}\n\n${managedBlock}\n\n${preserved}\n` : `${mergedFrontmatter}\n\n${managedBlock}\n`;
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
  return trimmed.startsWith("'") && trimmed.endsWith("'") ? trimmed.slice(1, -1).replaceAll("''", "'") : trimmed;
}

export function parseMarkdownFrontmatter(content: string): Record<string, string> {
  const { frontmatterBody } = splitFrontmatter(normalizeEol(content));
  if (!frontmatterBody) return {};
  const result: Record<string, string> = {};
  for (const line of frontmatterBody.split('\n')) {
    const keyMatch = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (keyMatch) result[keyMatch[1]!] = unquoteYamlScalar(keyMatch[2]!);
  }
  return result;
}

export const extractDotMarkId = (content: string): string | undefined =>
  parseMarkdownFrontmatter(content).dotmark_id?.trim() || undefined;

export function extractManagedSections(content: string): ManagedSections {
  const managed = splitManagedBlock(normalizeEol(content));
  if (!managed) return { hasManagedBlock: false, noteMd: '', aiSummaryMd: '' };
  const { block } = managed;
  const noteHeader = /(?:^|\n)## Note\s*\n/.exec(block);
  const findHeaderAfter = (pattern: RegExp, from: number): { index: number; end: number } | undefined => {
    const slice = block.slice(from);
    const match = pattern.exec(slice);
    return match ? { index: from + match.index, end: from + match.index + match[0].length } : undefined;
  };

  let noteMd = '';
  let afterNoteCursor = 0;
  if (noteHeader) {
    const noteStart = noteHeader.index + noteHeader[0].length;
    const markerIdx = block.indexOf(NOTE_END_MARKER, noteStart);
    if (markerIdx >= 0) {
      noteMd = unescapeManagedMarkers(block.slice(noteStart, markerIdx).trim());
      afterNoteCursor = markerIdx + NOTE_END_MARKER.length;
    } else {
      // Backward-compatible fallback for legacy Vault files created without section end markers.
      const legacyAi = findHeaderAfter(/(?:^|\n)## AI Summary\s*\n/, noteStart);
      const legacyHighlights = findHeaderAfter(/(?:^|\n)## Highlights\s*\n/, noteStart);
      const boundaries = [legacyAi?.index, legacyHighlights?.index].filter((idx): idx is number => idx !== undefined);
      const noteEnd = boundaries.length ? Math.min(...boundaries) : block.length;
      noteMd = unescapeManagedMarkers(block.slice(noteStart, noteEnd).trim());
      afterNoteCursor = noteEnd;
    }
  }

  let aiSummaryMd = '';
  const aiHeader = findHeaderAfter(/(?:^|\n)## AI Summary\s*\n/, afterNoteCursor);
  if (aiHeader) {
    const markerIdx = block.indexOf(AI_SUMMARY_END_MARKER, aiHeader.end);
    if (markerIdx >= 0) {
      aiSummaryMd = unescapeManagedMarkers(block.slice(aiHeader.end, markerIdx).trim());
    } else {
      const legacyHighlights = findHeaderAfter(/(?:^|\n)## Highlights\s*\n/, aiHeader.end);
      aiSummaryMd = unescapeManagedMarkers(block.slice(aiHeader.end, legacyHighlights?.index ?? block.length).trim());
    }
  }

  return {
    hasManagedBlock: true,
    noteMd,
    aiSummaryMd,
    originalBoardName: /^- Original board:\s*(.+)$/m.exec(block)?.[1]?.trim() || undefined,
  };
}

export function combineOutsideUserContent(primaryContent: string, secondaryContent: string): string {
  if (!hasUserContentOutsideManagedBlock(secondaryContent)) return primaryContent;
  let result = normalizeEol(primaryContent);
  const normSecondary = normalizeEol(secondaryContent);

  const primaryCustomKeys = new Set(parseCustomFrontmatterEntries(result).map(e => e.key));
  const missingCustomLines = parseCustomFrontmatterEntries(normSecondary)
    .filter(e => !primaryCustomKeys.has(e.key))
    .flatMap(e => e.lines);
  if (missingCustomLines.length > 0) {
    const match = FRONTMATTER_RE.exec(result);
    result = match
      ? `${appendFrontmatterLines(`---\n${match[1]!}\n---`, missingCustomLines)}\n${result.slice(match[0].length)}`
      : `---\n${missingCustomLines.join('\n')}\n---\n\n${result}`;
  }
  const extra = extractOutsideBody(splitFrontmatter(normSecondary).body);
  return extra && !result.includes(extra) ? `${result.trimEnd()}\n\n${extra}\n` : result;
}

function allocateUniqueSegment(base: string, id: string, used: Set<string>): string {
  const idTail = safeVaultSegment(id.slice(-6), 'id');
  let segment = used.has(base.toLocaleLowerCase()) ? `${base}-${idTail}` : base;
  let suffix = 2;
  while (used.has(segment.toLocaleLowerCase())) segment = `${base}-${idTail}-${suffix++}`;
  used.add(segment.toLocaleLowerCase());
  return segment;
}

export function planObsidianFiles(
  snapshot: { projects: Array<Project | SyncedProject>; items: Array<Item | SyncedItem>; notes?: Array<Note | SyncedNote> },
  subdirTitle = DEFAULT_OBSIDIAN_SUBDIR,
): ObsidianFilePlan {
  const activeProjects = [...snapshot.projects]
    .filter(p => p.deletedAt === null && p.archivedAt === null)
    .sort((a, b) => a.sortOrder - b.sortOrder || Number(b.pinned) - Number(a.pinned)
      || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  const noteByItemId = new Map((snapshot.notes ?? []).filter(n => n.deletedAt === null).map(n => [n.itemId, n]));

  // Reserve folder segments for every active project board in board tree order (including empty boards!).
  const usedFolders = new Set<string>([UNSORTED_FOLDER_NAME.toLocaleLowerCase(), ARCHIVE_FOLDER_NAME.toLocaleLowerCase()]);
  const folderByProjectId = new Map<string, PlannedObsidianFolder>();
  const projectFolders: PlannedObsidianFolder[] = activeProjects.map(project => {
    const folder: PlannedObsidianFolder = {
      kind: 'project', projectId: project.id, projectName: project.name,
      folderSegment: allocateUniqueSegment(safeVaultSegment(project.name, 'Board'), project.id, usedFolders),
      entries: [],
    };
    folderByProjectId.set(project.id, folder);
    return folder;
  });

  const unsortedFolder: PlannedObsidianFolder = {
    kind: 'unsorted', projectId: null, projectName: UNSORTED_FOLDER_NAME, folderSegment: UNSORTED_FOLDER_NAME, entries: [],
  };
  const archiveFolder: PlannedObsidianFolder = {
    kind: 'archive', projectId: null, projectName: ARCHIVE_FOLDER_NAME, folderSegment: ARCHIVE_FOLDER_NAME, entries: [],
  };

  // Sort deterministically by savedAt ascending then id so collision suffixes never shift.
  const usedStemsByFolder = new Map<string, Set<string>>();
  const plannedItems: PlannedObsidianItem[] = snapshot.items
    .filter(item => item.entryType === 'webpage' && item.deletedAt === null)
    .sort((a, b) => a.savedAt - b.savedAt || a.id.localeCompare(b.id))
    .map(rawItem => {
      const item = stripLocalOnlyItemFields(rawItem);
      const originalProjectName = item.projectId ? folderByProjectId.get(item.projectId)?.projectName : undefined;
      const folder = item.archivedAt !== null
        ? archiveFolder
        : ((item.projectId ? folderByProjectId.get(item.projectId) : undefined) ?? unsortedFolder);
      const usedStems = usedStemsByFolder.get(folder.folderSegment) ?? new Set<string>();
      usedStemsByFolder.set(folder.folderSegment, usedStems);

      const fileStem = allocateUniqueSegment(safeVaultSegment(item.title || item.siteName, 'page'), item.id, usedStems);
      const fileName = `${fileStem}.md`;
      folder.entries.push({ folderSegment: folder.folderSegment, fileStem, title: item.title, url: item.url, savedAt: item.savedAt });
      return {
        item, projectName: folder.projectName, folderSegment: folder.folderSegment,
        fileStem, fileName, relPath: `${folder.folderSegment}/${fileName}`,
        rendered: renderItemMarkdown(item, folder.projectName, noteByItemId.get(item.id), originalProjectName),
      };
    });

  for (const folder of [...projectFolders, unsortedFolder, archiveFolder]) folder.entries.sort((a, b) => b.savedAt - a.savedAt);
  const folders: PlannedObsidianFolder[] = [
    ...projectFolders,
    ...(unsortedFolder.entries.length > 0 ? [unsortedFolder] : []),
    ...(archiveFolder.entries.length > 0 ? [archiveFolder] : []),
  ];
  return {
    folders, items: plannedItems,
    rootIndex: { fileName: OBSIDIAN_INDEX_FILE, rendered: renderRootIndexMarkdown(folders, subdirTitle) },
  };
}
