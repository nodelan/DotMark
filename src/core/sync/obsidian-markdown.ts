import type { Item, Note, Project } from '../db/types';
import { stripLocalOnlyItemFields } from './board-merge';
import type { SyncedItem, SyncedNote, SyncedProject } from './types';

export const OBSIDIAN_INDEX_FILE = 'Index.md';
export const DEFAULT_OBSIDIAN_SUBDIR = 'DotMark';
export const UNSORTED_FOLDER_NAME = 'Unsorted';
export const ARCHIVE_FOLDER_NAME = 'Archive';
export const MANAGED_START = '<!-- dotmark:start -->';
export const MANAGED_END = '<!-- dotmark:end -->';

export interface RenderedMarkdown {
  frontmatter: string;
  managedBody: string;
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

export interface ManagedSections {
  hasManagedBlock: boolean;
  noteMd: string;
  aiSummaryMd: string;
  originalBoardName?: string;
}

export interface ObsidianFilePlan {
  folders: PlannedObsidianFolder[];
  items: PlannedObsidianItem[];
  rootIndex: PlannedObsidianRootIndex;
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

function escapeMarkdownLinkLabel(value: string): string {
  return value.replace(/[[\]]+/g, ' ').replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim();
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
  const anchors = note && note.deletedAt === null ? note.anchors : [];
  const hasNote = Boolean(handwritten || aiSummary || anchors.length > 0);
  const headingAnchor = escapeHeadingAnchor(projectName) || UNSORTED_FOLDER_NAME;
  const projectLink = `[[Index#${headingAnchor}|${escapeWikilinkAlias(projectName)}]]`;
  const frontmatterLines = [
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
  if (anchors.length > 0) {
    bodyLines.push('', '## Highlights', '');
    for (const anchor of anchors) {
      const label = escapeMarkdownLinkLabel(anchor.point || anchor.exactQuote || anchor.heading || anchor.blockId);
      const target = (anchor.textFragmentUrl || item.url).trim();
      const headingText = anchor.heading?.trim() ? escapeMarkdownLinkLabel(anchor.heading.trim()) : '';
      const suffix = headingText ? ` — _${headingText}_` : '';
      bodyLines.push(`- [${label} ↗](${target})${suffix}`);
    }
  }

  return {
    frontmatter: frontmatterLines.join('\n'),
    managedBody: bodyLines.join('\n'),
  };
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
  'in_dashboard',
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

export function extractManagedSections(content: string): ManagedSections {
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
  const highlightsHeaderMatch = /(?:^|\n)## Highlights\s*\n/.exec(block);

  let noteMd = '';
  if (noteHeaderMatch) {
    const start = noteHeaderMatch.index + noteHeaderMatch[0].length;
    const nextBoundaries = [aiHeaderMatch?.index, highlightsHeaderMatch?.index]
      .filter((idx): idx is number => idx !== undefined && idx >= start);
    const end = nextBoundaries.length > 0 ? Math.min(...nextBoundaries) : block.length;
    noteMd = block.slice(start, end).trim();
  }

  let aiSummaryMd = '';
  if (aiHeaderMatch) {
    const start = aiHeaderMatch.index + aiHeaderMatch[0].length;
    const end = highlightsHeaderMatch && highlightsHeaderMatch.index >= start
      ? highlightsHeaderMatch.index
      : block.length;
    aiSummaryMd = block.slice(start, end).trim();
  }

  return { hasManagedBlock: true, noteMd, aiSummaryMd, originalBoardName };
}

export function combineOutsideUserContent(primaryContent: string, secondaryContent: string): string {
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

export function planObsidianFiles(
  snapshot: { projects: Array<Project | SyncedProject>; items: Array<Item | SyncedItem>; notes?: Array<Note | SyncedNote> },
  subdirTitle = DEFAULT_OBSIDIAN_SUBDIR,
): ObsidianFilePlan {
  const activeProjects = [...snapshot.projects]
    .filter(project => project.deletedAt === null && project.archivedAt === null)
    .sort((first, second) => first.sortOrder - second.sortOrder || Number(second.pinned) - Number(first.pinned)
      || first.name.localeCompare(second.name) || first.id.localeCompare(second.id));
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
