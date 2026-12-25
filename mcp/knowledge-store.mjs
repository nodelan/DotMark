import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';

const OBSIDIAN_STATE_FILE = '.dotmark-sync-state.json';
const REMOTE_BOARD_STATE_FILE = 'dotmark-board-state.json';
const REMOTE_BOOKMARKS_STATE_FILE = 'dotmark-bookmarks-state.json';
const AI_KNOWLEDGE_DEFAULT_FILE = 'dotmark-ai-knowledge.json';
const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
const MANAGED_START = '<!-- dotmark:start -->';
const MANAGED_END = '<!-- dotmark:end -->';
const NOTE_END_MARKER = '<!-- dotmark:note:end -->';
const AI_SUMMARY_END_MARKER = '<!-- dotmark:ai-summary:end -->';

function asRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value : undefined;
}

function asString(value) {
  return typeof value === 'string' ? value : undefined;
}

function asNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function asBoolean(value) {
  return typeof value === 'boolean' ? value : undefined;
}

function safeWebUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  try {
    const parsed = new URL(raw.trim());
    if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && !parsed.username && !parsed.password) {
      return parsed;
    }
  } catch {
    // Ignore non-web URLs (javascript:, data:, file:, etc.).
  }
  return undefined;
}

function normalizeUrlForLookup(raw) {
  const parsed = safeWebUrl(raw);
  if (!parsed) return '';
  const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
  const pathname = parsed.pathname.replace(/\/+$/, '') || '/';
  return `${host}${pathname}${parsed.search}`.toLowerCase();
}

function normalizeEol(text) {
  return String(text ?? '').replace(/\r\n/g, '\n');
}

function unescapeManagedMarkers(text) {
  return text.replace(/<!--\s*dotmark((?:-escaped)*)-escaped:/gi, '<!-- dotmark$1:');
}

function extractHostname(rawUrl) {
  const parsed = safeWebUrl(rawUrl);
  return parsed ? parsed.hostname.toLowerCase().replace(/^www\./, '') : '';
}

function isTruthyPrivateFlag(value) {
  if (value === true) return true;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    return normalized === 'true' || normalized === '1' || normalized === 'yes';
  }
  return false;
}

/**
 * Checks explicit Privacy Mode markers on an entity.
 * Note: Intentionally does NOT treat DotMark's legacy `visibility: 'private'` field as Privacy Mode,
 * because all normal DotMark projects default to `visibility: 'private'`.
 */
export function isMarkedPrivate(entity) {
  const rec = asRecord(entity);
  if (!rec) return false;
  return (
    isTruthyPrivateFlag(rec.isPrivate)
    || isTruthyPrivateFlag(rec.private)
    || isTruthyPrivateFlag(rec.privacyMode)
    || isTruthyPrivateFlag(rec.dotmarkPrivate)
    || isTruthyPrivateFlag(rec.is_private)
    || isTruthyPrivateFlag(rec.dotmark_private)
    || isTruthyPrivateFlag(rec.privacy_mode)
  );
}

export function parseExcludeList(raw) {
  if (Array.isArray(raw)) {
    return raw.map(v => String(v ?? '').trim()).filter(Boolean);
  }
  if (typeof raw !== 'string') return [];
  return raw
    .split(/[\n,;]+/)
    .map(part => part.trim())
    .filter(Boolean);
}

function compileExcludeFolderRules(rawFolders) {
  return parseExcludeList(rawFolders)
    .map(entry => entry.split(/[\\/]+/).map(seg => seg.trim().toLocaleLowerCase()).filter(Boolean))
    .filter(segments => segments.length > 0);
}

function matchesExcludedFolder(folderPath, rootFolder, rules) {
  if (!rules.length) return false;
  const pathLower = folderPath.map(seg => seg.toLocaleLowerCase());
  const withRoot = rootFolder ? [rootFolder.toLocaleLowerCase(), ...pathLower] : pathLower;
  return rules.some(rule => {
    if (rule.length === 1) {
      const target = rule[0];
      return pathLower.includes(target) || (rootFolder ? rootFolder.toLocaleLowerCase() === target : false);
    }
    const matchesPrefix = candidate =>
      candidate.length >= rule.length && rule.every((seg, idx) => candidate[idx] === seg);
    return matchesPrefix(pathLower) || matchesPrefix(withRoot);
  });
}

function sanitizeAnchors(rawAnchors) {
  if (!Array.isArray(rawAnchors)) return [];
  const out = [];
  for (const entry of rawAnchors) {
    const row = asRecord(entry);
    if (!row) continue;
    const blockId = asString(row.blockId)?.trim();
    const point = asString(row.point)?.trim();
    const exactQuote = asString(row.exactQuote)?.trim();
    const textFragmentUrl = safeWebUrl(asString(row.textFragmentUrl))?.href;
    if (!blockId || !point || !exactQuote || !textFragmentUrl) continue;
    const heading = asString(row.heading)?.trim();
    const headingId = asString(row.headingId)?.trim();
    const prefix = asString(row.prefix)?.trim();
    const suffix = asString(row.suffix)?.trim();
    const imageUrl = safeWebUrl(asString(row.imageUrl))?.href;
    out.push({
      blockId,
      point,
      exactQuote,
      textFragmentUrl,
      ...(heading ? { heading } : {}),
      ...(headingId ? { headingId } : {}),
      ...(prefix ? { prefix } : {}),
      ...(suffix ? { suffix } : {}),
      ...(imageUrl ? { imageUrl } : {}),
    });
  }
  return out;
}

/**
 * Layer 2 Defense-in-Depth Privacy Hard Filter.
 * Strips ALL private boards/groups/items/notes/bookmarks, ALL soft-deleted entities,
 * and ALL sensitive/local-only fields regardless of source format.
 */
export function sanitizeKnowledgeData(rawInput, options = {}) {
  const raw = asRecord(rawInput) ?? {};
  const excludeBoardSet = new Set(parseExcludeList(options.excludeBoards).map(s => s.toLocaleLowerCase()));
  const excludeFolderRules = compileExcludeFolderRules(options.excludeFolders);

  // Honor privateProjectIds / privateBookmarkFolderIds if accidentally present in raw payloads, then discard them.
  const embeddedPrivateProjectIds = new Set(
    Array.isArray(raw.privateProjectIds)
      ? raw.privateProjectIds.filter(id => typeof id === 'string' && id.trim()).map(id => id.trim())
      : [],
  );
  const embeddedPrivateFolderIds = new Set(
    Array.isArray(raw.privateBookmarkFolderIds)
      ? raw.privateBookmarkFolderIds.filter(id => typeof id === 'string' && id.trim()).map(id => id.trim())
      : [],
  );

  const excludedProjectIds = new Set(embeddedPrivateProjectIds);
  const rawProjects = Array.isArray(raw.projects) ? raw.projects : [];
  const projects = [];
  const projectIds = new Set();

  for (const entry of rawProjects) {
    const row = asRecord(entry);
    if (!row) continue;
    const id = asString(row.id)?.trim();
    const name = asString(row.name)?.trim();
    if (!id || !name) continue;

    const deleted = row.deletedAt !== undefined && row.deletedAt !== null;
    const excludedByList = excludeBoardSet.has(id.toLocaleLowerCase()) || excludeBoardSet.has(name.toLocaleLowerCase());
    if (deleted || isMarkedPrivate(row) || excludedProjectIds.has(id) || excludedByList) {
      excludedProjectIds.add(id);
      continue;
    }

    if (projectIds.has(id)) continue;
    projectIds.add(id);
    const createdAt = asNumber(row.createdAt) ?? 0;
    projects.push({
      id,
      name,
      description: asString(row.description)?.trim() ?? '',
      icon: asString(row.icon)?.trim() || 'folder',
      pinned: Boolean(asBoolean(row.pinned)),
      sortOrder: asNumber(row.sortOrder) ?? createdAt,
      archivedAt: asNumber(row.archivedAt) ?? null,
      createdAt,
      updatedAt: asNumber(row.updatedAt) ?? createdAt,
    });
  }

  const rawGroups = Array.isArray(raw.groups)
    ? raw.groups
    : Array.isArray(raw.boardGroups)
      ? raw.boardGroups
      : [];
  const groups = [];
  const groupIds = new Set();

  for (const entry of rawGroups) {
    const row = asRecord(entry);
    if (!row) continue;
    const id = asString(row.id)?.trim();
    const projectId = asString(row.projectId)?.trim();
    const name = asString(row.name)?.trim();
    if (!id || !projectId || !name) continue;
    const deleted = row.deletedAt !== undefined && row.deletedAt !== null;
    if (deleted || isMarkedPrivate(row) || excludedProjectIds.has(projectId) || !projectIds.has(projectId)) {
      continue;
    }
    if (groupIds.has(id)) continue;
    groupIds.add(id);
    const createdAt = asNumber(row.createdAt) ?? 0;
    groups.push({
      id,
      projectId,
      name,
      sortOrder: asNumber(row.sortOrder) ?? createdAt,
      collapsed: Boolean(asBoolean(row.collapsed)),
      createdAt,
      updatedAt: asNumber(row.updatedAt) ?? createdAt,
    });
  }

  const rawItems = Array.isArray(raw.items) ? raw.items : [];
  const items = [];
  const itemIds = new Set();

  for (const entry of rawItems) {
    const row = asRecord(entry);
    if (!row) continue;
    const id = asString(row.id)?.trim();
    const urlObj = safeWebUrl(asString(row.url));
    if (!id || !urlObj) continue;

    const deleted = row.deletedAt !== undefined && row.deletedAt !== null;
    if (deleted || isMarkedPrivate(row)) continue;
    if (row.entryType !== undefined && row.entryType !== 'webpage') continue;

    const rawProjectId = asString(row.projectId)?.trim() || null;
    const rawProjectName = asString(row.projectName)?.trim() || '';
    if (rawProjectId && (excludedProjectIds.has(rawProjectId) || excludeBoardSet.has(rawProjectId.toLocaleLowerCase()))) {
      continue;
    }
    if (rawProjectName && excludeBoardSet.has(rawProjectName.toLocaleLowerCase())) {
      continue;
    }

    if (itemIds.has(id)) continue;
    itemIds.add(id);

    const projectId = rawProjectId && projectIds.has(rawProjectId) ? rawProjectId : null;
    const rawGroupId = asString(row.groupId)?.trim() || null;
    const groupId = projectId && rawGroupId && groupIds.has(rawGroupId) ? rawGroupId : null;
    const savedAt = asNumber(row.savedAt) ?? asNumber(row.createdAt) ?? 0;
    const createdAt = asNumber(row.createdAt) ?? savedAt;
    const readState = row.readState === 'reading' || row.readState === 'read' ? row.readState : 'unread';

    // Explicit allowlist: NEVER retain scrollY, localSecrets, localHandles, aiSuggestion, or fieldClock.
    items.push({
      id,
      url: urlObj.href,
      canonicalKey: asString(row.canonicalKey)?.trim() || normalizeUrlForLookup(urlObj.href),
      title: asString(row.title)?.trim() || urlObj.href,
      summary: asString(row.summary)?.trim() ?? '',
      siteName: asString(row.siteName)?.trim() || urlObj.hostname,
      coverUrl: safeWebUrl(asString(row.coverUrl))?.href ?? '',
      faviconUrl: safeWebUrl(asString(row.faviconUrl))?.href ?? '',
      projectId,
      groupId,
      inDashboard: Boolean(asBoolean(row.inDashboard)),
      readState,
      readAt: readState === 'read' ? (asNumber(row.readAt) ?? null) : null,
      sortOrder: asNumber(row.sortOrder) ?? savedAt,
      savedAt,
      archivedAt: asNumber(row.archivedAt) ?? null,
      createdAt,
      updatedAt: asNumber(row.updatedAt) ?? createdAt,
    });
  }

  const rawNotes = Array.isArray(raw.notes) ? raw.notes : [];
  const notes = [];
  const notesByItemId = new Map();

  for (const entry of rawNotes) {
    const row = asRecord(entry);
    if (!row) continue;
    const itemId = asString(row.itemId)?.trim();
    if (!itemId || !itemIds.has(itemId)) continue;
    const deleted = row.deletedAt !== undefined && row.deletedAt !== null;
    if (deleted || isMarkedPrivate(row)) continue;

    const handwrittenMd = asString(row.handwrittenMd) ?? '';
    const aiSummaryMd = asString(row.aiSummaryMd) ?? '';
    const anchors = sanitizeAnchors(row.anchors);
    if (!handwrittenMd.trim() && !aiSummaryMd.trim() && anchors.length === 0) continue;

    const createdAt = asNumber(row.createdAt) ?? 0;
    const sanitizedNote = {
      id: asString(row.id)?.trim() || `note-${itemId}`,
      itemId,
      sourceUrl: safeWebUrl(asString(row.sourceUrl))?.href ?? '',
      handwrittenMd,
      aiSummaryMd,
      displayMode: row.displayMode === 'rich' ? 'rich' : 'text',
      anchors,
      createdAt,
      updatedAt: asNumber(row.updatedAt) ?? createdAt,
    };

    const existing = notesByItemId.get(itemId);
    if (!existing || sanitizedNote.updatedAt >= existing.updatedAt) {
      notesByItemId.set(itemId, sanitizedNote);
    }
  }
  for (const note of notesByItemId.values()) notes.push(note);

  const rawBookmarks = Array.isArray(raw.bookmarks) ? raw.bookmarks : [];
  const bookmarks = [];
  const seenBookmarkKeys = new Set();

  for (const entry of rawBookmarks) {
    const row = asRecord(entry);
    if (!row) continue;
    const urlObj = safeWebUrl(asString(row.url));
    if (!urlObj) continue;

    const deleted = row.deletedAt !== undefined && row.deletedAt !== null;
    if (deleted || isMarkedPrivate(row)) continue;

    const folderId = asString(row.folderId)?.trim() || asString(row.parentId)?.trim();
    if (folderId && embeddedPrivateFolderIds.has(folderId)) continue;

    const rootFolder = row.rootFolder === 'bookmarks-bar' || row.rootFolder === 'other' || row.rootFolder === 'mobile'
      ? row.rootFolder
      : undefined;
    const folderPath = Array.isArray(row.folderPath)
      ? row.folderPath.filter(seg => typeof seg === 'string').map(seg => seg.trim()).filter(Boolean)
      : [];

    if (matchesExcludedFolder(folderPath, rootFolder, excludeFolderRules)) continue;

    const canonical = asString(row.canonicalKey)?.trim() || normalizeUrlForLookup(urlObj.href);
    const dedupeKey = `${canonical}\0${rootFolder ?? ''}\0${folderPath.map(s => s.toLocaleLowerCase()).join('\0')}`;
    if (seenBookmarkKeys.has(dedupeKey)) continue;
    seenBookmarkKeys.add(dedupeKey);

    const addedAt = asNumber(row.addedAt) ?? 0;
    // Explicit allowlist: NEVER retain chromeBookmarkId, lastSyncedVersion, or deletedAt.
    bookmarks.push({
      id: asString(row.id)?.trim() || `bm-${bookmarks.length + 1}`,
      title: asString(row.title)?.trim() || urlObj.href,
      url: urlObj.href,
      canonicalKey: canonical,
      ...(rootFolder ? { rootFolder } : {}),
      folderPath,
      addedAt,
      updatedAt: asNumber(row.updatedAt) ?? addedAt,
    });
  }

  return {
    sourceFormat: asString(raw.sourceFormat) || asString(raw.format) || 'unknown',
    exportedAt: asString(raw.exportedAt) ?? null,
    privacyFiltered: true,
    projects,
    groups,
    items,
    notes,
    bookmarks,
  };
}

function unquoteYamlScalar(raw) {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === 'string') return parsed;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed.startsWith("'") && trimmed.endsWith("'")
    ? trimmed.slice(1, -1).replaceAll("''", "'")
    : trimmed;
}

function parseMarkdownFrontmatter(content) {
  const normalized = normalizeEol(content);
  const match = FRONTMATTER_RE.exec(normalized);
  if (!match) return {};
  const result = {};
  for (const line of match[1].split('\n')) {
    const keyMatch = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (keyMatch) result[keyMatch[1]] = unquoteYamlScalar(keyMatch[2]);
  }
  return result;
}

function parseManagedMarkdown(content) {
  const normalized = normalizeEol(content);
  const start = normalized.indexOf(MANAGED_START);
  const end = start >= 0 ? normalized.indexOf(MANAGED_END, start + MANAGED_START.length) : -1;
  if (start < 0 || end < 0) return { hasManagedBlock: false, noteMd: '', aiSummaryMd: '', anchors: [] };
  const block = normalized.slice(start + MANAGED_START.length, end);

  const findHeaderAfter = (pattern, from) => {
    const slice = block.slice(from);
    const match = pattern.exec(slice);
    return match ? { index: from + match.index, end: from + match.index + match[0].length } : undefined;
  };

  let noteMd = '';
  let cursor = 0;
  const noteHeader = /(?:^|\n)## Note\s*\n/.exec(block);
  if (noteHeader) {
    const noteStart = noteHeader.index + noteHeader[0].length;
    const markerIdx = block.indexOf(NOTE_END_MARKER, noteStart);
    if (markerIdx >= 0) {
      noteMd = unescapeManagedMarkers(block.slice(noteStart, markerIdx).trim());
      cursor = markerIdx + NOTE_END_MARKER.length;
    } else {
      const legacyAi = findHeaderAfter(/(?:^|\n)## AI Summary\s*\n/, noteStart);
      const legacyHl = findHeaderAfter(/(?:^|\n)## Highlights\s*\n/, noteStart);
      const bounds = [legacyAi?.index, legacyHl?.index].filter(v => v !== undefined);
      const noteEnd = bounds.length ? Math.min(...bounds) : block.length;
      noteMd = unescapeManagedMarkers(block.slice(noteStart, noteEnd).trim());
      cursor = noteEnd;
    }
  }

  let aiSummaryMd = '';
  const aiHeader = findHeaderAfter(/(?:^|\n)## AI Summary\s*\n/, cursor);
  if (aiHeader) {
    const markerIdx = block.indexOf(AI_SUMMARY_END_MARKER, aiHeader.end);
    if (markerIdx >= 0) {
      aiSummaryMd = unescapeManagedMarkers(block.slice(aiHeader.end, markerIdx).trim());
      cursor = markerIdx + AI_SUMMARY_END_MARKER.length;
    } else {
      const legacyHl = findHeaderAfter(/(?:^|\n)## Highlights\s*\n/, aiHeader.end);
      aiSummaryMd = unescapeManagedMarkers(block.slice(aiHeader.end, legacyHl?.index ?? block.length).trim());
      cursor = legacyHl?.index ?? block.length;
    }
  }

  const anchors = [];
  const hlHeader = findHeaderAfter(/(?:^|\n)## Highlights\s*\n/, cursor);
  if (hlHeader) {
    const hlBody = block.slice(hlHeader.end);
    let idx = 1;
    for (const line of hlBody.split('\n')) {
      const m = /^-\s+\[(.+?)\s*↗?\]\((https?:\/\/[^)\s]+)\)(?:\s+—\s+_(.+?)_)?\s*$/.exec(line.trim());
      if (!m) continue;
      const label = m[1].trim();
      const textFragmentUrl = m[2].trim();
      const heading = m[3]?.trim();
      anchors.push({
        blockId: `H${idx++}`,
        point: label,
        exactQuote: label,
        textFragmentUrl,
        ...(heading ? { heading } : {}),
      });
    }
  }

  return {
    hasManagedBlock: true,
    noteMd,
    aiSummaryMd,
    anchors,
    originalBoardName: /^- Original board:\s*(.+)$/m.exec(block)?.[1]?.trim() || undefined,
  };
}

function parseDateTimestamp(raw, fallback = 0) {
  if (!raw) return fallback;
  const trimmed = String(raw).trim();
  const parsed = /^\d{10,16}$/.test(trimmed) ? Number(trimmed) : Date.parse(trimmed);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

async function scanObsidianMarkdownDir(rootDir, relPrefix = '', depth = 0, out = []) {
  if (depth > 3) return out;
  const entries = await readdir(rootDir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const fullPath = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      await scanObsidianMarkdownDir(fullPath, relPrefix ? `${relPrefix}/${entry.name}` : entry.name, depth + 1, out);
      continue;
    }
    if (!entry.isFile() || !entry.name.endsWith('.md') || (depth === 0 && entry.name === 'Index.md')) continue;
    try {
      const content = await readFile(fullPath, 'utf8');
      const frontmatter = parseMarkdownFrontmatter(content);
      if (frontmatter.dotmark_index === 'true') continue;
      const managed = parseManagedMarkdown(content);
      const fmUrl = safeWebUrl(frontmatter.url)?.href;
      if (!frontmatter.dotmark_id && !(fmUrl && managed.hasManagedBlock)) continue;
      const fileStat = await stat(fullPath).catch(() => undefined);
      out.push({
        folderSegment: relPrefix.split('/')[0] ?? '',
        fileName: entry.name,
        lastModified: fileStat ? Math.floor(fileStat.mtimeMs) : 0,
        frontmatter,
        managed,
      });
    } catch {
      // Skip unreadable markdown files.
    }
  }
  return out;
}

function buildRawSnapshotFromMarkdownFiles(scannedFiles) {
  const projectsByLower = new Map();
  const projects = [];
  const items = [];
  const notes = [];

  const ensureProject = (name, preferredId) => {
    const clean = name.trim();
    if (!clean) return undefined;
    const lower = clean.toLocaleLowerCase();
    const existing = projectsByLower.get(lower);
    if (existing) return existing;
    const project = {
      id: preferredId || `vault-board-${projects.length + 1}`,
      name: clean,
      description: '',
      icon: 'folder',
      pinned: false,
      sortOrder: projects.length,
      archivedAt: null,
      deletedAt: null,
      createdAt: 0,
      updatedAt: 0,
    };
    projectsByLower.set(lower, project);
    projects.push(project);
    return project;
  };

  for (const file of scannedFiles) {
    const fm = file.frontmatter;
    if (isMarkedPrivate(fm)) continue;
    const urlObj = safeWebUrl(fm.url);
    if (!urlObj) continue;

    const folderLower = file.folderSegment.toLocaleLowerCase();
    const isArchived = folderLower === 'archive' || fm.archived === 'true';
    let projectId = null;
    let projectName = '';

    if (isArchived) {
      if (file.managed.originalBoardName) {
        const proj = ensureProject(file.managed.originalBoardName, fm.board_id?.trim() || undefined);
        projectId = proj?.id ?? null;
        projectName = proj?.name ?? '';
      }
    } else if (folderLower && folderLower !== 'unsorted') {
      const proj = ensureProject(file.folderSegment, fm.board_id?.trim() || undefined);
      projectId = proj?.id ?? null;
      projectName = proj?.name ?? '';
    }

    const savedAt = parseDateTimestamp(fm.saved_at, file.lastModified);
    const updatedAt = parseDateTimestamp(fm.updated_at, Math.max(savedAt, file.lastModified));
    const itemId = fm.dotmark_id?.trim() || `vault-item-${items.length + 1}`;
    const readState = fm.read_state === 'reading' || fm.read_state === 'read' ? fm.read_state : 'unread';

    items.push({
      id: itemId,
      url: urlObj.href,
      canonicalKey: fm.canonical_key?.trim() || normalizeUrlForLookup(urlObj.href),
      title: fm.title?.trim() || file.fileName.replace(/\.md$/i, '') || urlObj.href,
      summary: fm.summary?.trim() ?? '',
      siteName: fm.site_name?.trim() || urlObj.hostname,
      coverUrl: '',
      faviconUrl: '',
      projectId,
      projectName,
      groupId: null,
      inDashboard: fm.in_dashboard === 'true',
      readState,
      readAt: readState === 'read' ? updatedAt : null,
      sortOrder: savedAt,
      savedAt,
      archivedAt: isArchived ? parseDateTimestamp(fm.archived_at, updatedAt) : null,
      deletedAt: null,
      createdAt: savedAt,
      updatedAt,
    });

    if (file.managed.noteMd.trim() || file.managed.aiSummaryMd.trim() || file.managed.anchors.length > 0) {
      notes.push({
        id: `vault-note-${itemId}`,
        itemId,
        sourceUrl: urlObj.href,
        handwrittenMd: file.managed.noteMd,
        aiSummaryMd: file.managed.aiSummaryMd,
        displayMode: 'text',
        anchors: file.managed.anchors,
        createdAt: savedAt,
        updatedAt,
        deletedAt: null,
      });
    }
  }

  return { sourceFormat: 'obsidian-vault-markdown', projects, groups: [], items, notes, bookmarks: [] };
}

function parseJsonSourceObject(parsed) {
  const rec = asRecord(parsed);
  if (!rec) throw new Error('INVALID_JSON_SOURCE: Root value must be a JSON object');
  if (rec.format === 'dotmark-e2ee') {
    throw new Error(
      'E2EE_UNSUPPORTED: This file is end-to-end encrypted (dotmark-e2ee). Export a sanitized dotmark-ai-knowledge.json from DotMark Settings instead.',
    );
  }
  if (rec.format === 'dotmark-ai-knowledge') {
    return {
      sourceFormat: 'dotmark-ai-knowledge',
      exportedAt: asString(rec.exportedAt),
      projects: Array.isArray(rec.projects) ? rec.projects : [],
      groups: Array.isArray(rec.groups) ? rec.groups : [],
      items: Array.isArray(rec.items) ? rec.items : [],
      notes: Array.isArray(rec.notes) ? rec.notes : [],
      bookmarks: Array.isArray(rec.bookmarks) ? rec.bookmarks : [],
      privateProjectIds: rec.privateProjectIds,
      privateBookmarkFolderIds: rec.privateBookmarkFolderIds,
    };
  }
  if (rec.format === 'dotmark-export') {
    return {
      sourceFormat: 'dotmark-export',
      exportedAt: asString(rec.exportedAt),
      projects: Array.isArray(rec.projects) ? rec.projects : [],
      groups: Array.isArray(rec.boardGroups) ? rec.boardGroups : [],
      items: Array.isArray(rec.items) ? rec.items : [],
      notes: Array.isArray(rec.notes) ? rec.notes : [],
      bookmarks: Array.isArray(rec.bookmarks) ? rec.bookmarks : [],
      privateProjectIds: rec.privateProjectIds,
      privateBookmarkFolderIds: rec.privateBookmarkFolderIds,
    };
  }
  if (rec.format === 'dotmark-bookmarks-state' || asRecord(rec.store)?.bookmarks) {
    const store = asRecord(rec.store);
    return {
      sourceFormat: 'dotmark-bookmarks-state',
      exportedAt: asNumber(rec.updatedAt) ? new Date(rec.updatedAt).toISOString() : undefined,
      projects: [],
      groups: [],
      items: [],
      notes: [],
      bookmarks: Array.isArray(store?.bookmarks) ? store.bookmarks : [],
      privateBookmarkFolderIds: rec.privateBookmarkFolderIds,
    };
  }
  // Obsidian .dotmark-sync-state.json or remote dotmark-board-state.json
  if (Array.isArray(rec.projects) || Array.isArray(rec.items) || Array.isArray(rec.bookmarks)) {
    const sourceFormat = asString(rec.format)
      || (asString(rec.vaultSyncId) ? 'obsidian-sync-state' : 'dotmark-board-state');
    return {
      sourceFormat,
      exportedAt: asString(rec.exportedAt)
        || (asNumber(rec.updatedAt) ? new Date(rec.updatedAt).toISOString() : undefined),
      projects: Array.isArray(rec.projects) ? rec.projects : [],
      groups: Array.isArray(rec.boardGroups) ? rec.boardGroups : (Array.isArray(rec.groups) ? rec.groups : []),
      items: Array.isArray(rec.items) ? rec.items : [],
      notes: Array.isArray(rec.notes) ? rec.notes : [],
      bookmarks: Array.isArray(rec.bookmarks) ? rec.bookmarks : [],
      privateProjectIds: rec.privateProjectIds,
      privateBookmarkFolderIds: rec.privateBookmarkFolderIds,
    };
  }
  throw new Error('UNSUPPORTED_FORMAT: Unrecognized DotMark JSON data source');
}

async function readJsonFileIfExists(filePath) {
  try {
    const raw = await readFile(filePath, 'utf8');
    return JSON.parse(raw);
  } catch (error) {
    if (error && typeof error === 'object' && error.code === 'ENOENT') return undefined;
    throw error;
  }
}

async function resolveVaultDir(dirPath) {
  const directState = await stat(path.join(dirPath, OBSIDIAN_STATE_FILE)).catch(() => undefined);
  if (directState?.isFile()) return dirPath;
  const subDir = path.join(dirPath, 'DotMark');
  const subState = await stat(path.join(subDir, OBSIDIAN_STATE_FILE)).catch(() => undefined);
  if (subState?.isFile()) return subDir;
  const subIndex = await stat(path.join(subDir, 'Index.md')).catch(() => undefined);
  if (subIndex?.isFile()) return subDir;
  return dirPath;
}

/**
 * Loads a DotMark knowledge data source from a file or directory and runs it through
 * Layer 2 defense-in-depth privacy sanitization.
 */
export async function loadKnowledgeSource(dataPath, options = {}) {
  if (!dataPath || typeof dataPath !== 'string' || !dataPath.trim()) {
    throw new Error('DATA_PATH_NOT_CONFIGURED: Set DOTMARK_DATA_PATH or pass --data <path>');
  }
  const resolvedPath = path.resolve(dataPath.trim());
  const entryStat = await stat(resolvedPath).catch(() => undefined);
  if (!entryStat) {
    throw new Error(`DATA_PATH_NOT_FOUND: Cannot access "${resolvedPath}"`);
  }

  if (entryStat.isFile()) {
    const rawText = await readFile(resolvedPath, 'utf8');
    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      throw new Error(`INVALID_JSON_SOURCE: Failed to parse JSON at "${resolvedPath}"`);
    }
    return sanitizeKnowledgeData(parseJsonSourceObject(parsed), options);
  }

  if (entryStat.isDirectory()) {
    // 1. Direct dotmark-ai-knowledge.json inside directory
    const aiPack = await readJsonFileIfExists(path.join(resolvedPath, AI_KNOWLEDGE_DEFAULT_FILE));
    if (aiPack) {
      return sanitizeKnowledgeData(parseJsonSourceObject(aiPack), options);
    }

    // 2. Remote sync directory (dotmark-board-state.json + optional dotmark-bookmarks-state.json)
    const remoteBoard = await readJsonFileIfExists(path.join(resolvedPath, REMOTE_BOARD_STATE_FILE));
    const remoteBookmarks = await readJsonFileIfExists(path.join(resolvedPath, REMOTE_BOOKMARKS_STATE_FILE));
    if (remoteBoard || remoteBookmarks) {
      const boardObj = remoteBoard ? parseJsonSourceObject(remoteBoard) : { projects: [], groups: [], items: [], notes: [] };
      const bmObj = remoteBookmarks ? parseJsonSourceObject(remoteBookmarks) : { bookmarks: [] };
      return sanitizeKnowledgeData(
        {
          sourceFormat: remoteBoard && remoteBookmarks ? 'dotmark-remote-sync' : (boardObj.sourceFormat || bmObj.sourceFormat),
          exportedAt: boardObj.exportedAt || bmObj.exportedAt,
          projects: boardObj.projects ?? [],
          groups: boardObj.groups ?? [],
          items: boardObj.items ?? [],
          notes: boardObj.notes ?? [],
          bookmarks: bmObj.bookmarks ?? [],
          privateProjectIds: boardObj.privateProjectIds,
          privateBookmarkFolderIds: bmObj.privateBookmarkFolderIds,
        },
        options,
      );
    }

    // 3. Obsidian Vault directory (.dotmark-sync-state.json + markdown overlay, or markdown-only legacy vault)
    const vaultDir = await resolveVaultDir(resolvedPath);
    const stateJson = await readJsonFileIfExists(path.join(vaultDir, OBSIDIAN_STATE_FILE));
    const scannedMd = await scanObsidianMarkdownDir(vaultDir);

    if (stateJson) {
      const parsedState = parseJsonSourceObject(stateJson);
      // Defense-in-depth: if any scanned .md file marks frontmatter is_private: true, exclude that item too.
      const privateItemIdsFromMd = new Set();
      const privateKeysFromMd = new Set();
      for (const file of scannedMd) {
        if (!isMarkedPrivate(file.frontmatter)) continue;
        if (file.frontmatter.dotmark_id) privateItemIdsFromMd.add(file.frontmatter.dotmark_id.trim());
        if (file.frontmatter.canonical_key) privateKeysFromMd.add(file.frontmatter.canonical_key.trim());
        const u = safeWebUrl(file.frontmatter.url)?.href;
        if (u) privateKeysFromMd.add(normalizeUrlForLookup(u));
      }
      if (privateItemIdsFromMd.size > 0 || privateKeysFromMd.size > 0) {
        parsedState.items = (parsedState.items ?? []).filter(item => {
          const rec = asRecord(item);
          if (!rec) return false;
          const id = asString(rec.id)?.trim();
          const key = asString(rec.canonicalKey)?.trim();
          const normUrl = normalizeUrlForLookup(asString(rec.url));
          return !privateItemIdsFromMd.has(id) && !privateKeysFromMd.has(key) && !privateKeysFromMd.has(normUrl);
        });
      }
      return sanitizeKnowledgeData(parsedState, options);
    }

    if (scannedMd.length > 0) {
      return sanitizeKnowledgeData(buildRawSnapshotFromMarkdownFiles(scannedMd), options);
    }

    throw new Error(
      `EMPTY_DATA_DIRECTORY: No DotMark knowledge file or Obsidian Vault notes found in "${resolvedPath}"`,
    );
  }

  throw new Error(`UNSUPPORTED_PATH: "${resolvedPath}" is neither a file nor a directory`);
}

function tokenizeQuery(query) {
  if (typeof query !== 'string') return [];
  return query
    .trim()
    .toLocaleLowerCase()
    .split(/\s+/)
    .filter(Boolean);
}

function buildExcerpt(text, tokens, maxChars = 180) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  if (clean.length <= maxChars) return clean;
  if (tokens.length > 0) {
    const lower = clean.toLocaleLowerCase();
    const firstHit = tokens.map(t => lower.indexOf(t)).filter(i => i >= 0).sort((a, b) => a - b)[0];
    if (firstHit !== undefined && firstHit > 40) {
      const start = Math.max(0, firstHit - 40);
      const slice = clean.slice(start, start + maxChars).trim();
      return `…${slice}${start + maxChars < clean.length ? '…' : ''}`;
    }
  }
  return `${clean.slice(0, maxChars).trim()}…`;
}

function clampInt(value, fallback, min, max) {
  const num = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : fallback;
  return Math.max(min, Math.min(max, num));
}

export function createKnowledgeStore(sanitizedData) {
  const data = sanitizedData;
  const projectById = new Map(data.projects.map(p => [p.id, p]));
  const groupById = new Map(data.groups.map(g => [g.id, g]));
  const noteByItemId = new Map(data.notes.map(n => [n.itemId, n]));
  const groupsByProjectId = new Map();
  for (const group of data.groups) {
    const list = groupsByProjectId.get(group.projectId) ?? [];
    list.push(group);
    groupsByProjectId.set(group.projectId, list);
  }
  for (const list of groupsByProjectId.values()) {
    list.sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name));
  }

  const sortedProjects = [...data.projects].sort(
    (a, b) => Number(b.pinned) - Number(a.pinned) || a.sortOrder - b.sortOrder || a.name.localeCompare(b.name),
  );

  function countHighlights() {
    let total = 0;
    for (const note of data.notes) total += note.anchors.length;
    return total;
  }

  function resolveBoardFilter(boardInput) {
    if (typeof boardInput !== 'string' || !boardInput.trim()) return undefined;
    const raw = boardInput.trim();
    const lower = raw.toLocaleLowerCase();
    if (lower === 'unsorted' || lower === 'unfiled' || lower === '未整理') {
      return { kind: 'unsorted' };
    }
    const byId = projectById.get(raw);
    if (byId) return { kind: 'project', projectId: byId.id };
    const byExactName = data.projects.find(p => p.name.toLocaleLowerCase() === lower);
    if (byExactName) return { kind: 'project', projectId: byExactName.id };
    const byPartialName = data.projects.find(p => p.name.toLocaleLowerCase().includes(lower));
    if (byPartialName) return { kind: 'project', projectId: byPartialName.id };
    return { kind: 'none' };
  }

  function getOverview(args = {}) {
    const topDomainsLimit = clampInt(args.topDomainsLimit, 10, 1, 30);
    const recentLimit = clampInt(args.recentLimit, 8, 1, 20);

    let activePages = 0;
    let archivedPages = 0;
    let unreadPages = 0;
    let readingPages = 0;
    let readPages = 0;
    const domainCounts = new Map();
    const boardCounts = new Map();
    const boardNoteCounts = new Map();

    for (const item of data.items) {
      if (item.archivedAt !== null) archivedPages++;
      else activePages++;
      if (item.readState === 'read') readPages++;
      else if (item.readState === 'reading') readingPages++;
      else unreadPages++;

      const domain = extractHostname(item.url);
      if (domain) domainCounts.set(domain, (domainCounts.get(domain) ?? 0) + 1);

      if (item.archivedAt === null && item.projectId) {
        boardCounts.set(item.projectId, (boardCounts.get(item.projectId) ?? 0) + 1);
        if (noteByItemId.has(item.id)) {
          boardNoteCounts.set(item.projectId, (boardNoteCounts.get(item.projectId) ?? 0) + 1);
        }
      }
    }

    const topDomains = [...domainCounts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, topDomainsLimit)
      .map(([domain, count]) => ({ domain, count }));

    const boards = sortedProjects
      .filter(p => p.archivedAt === null)
      .map(p => ({
        id: p.id,
        name: p.name,
        ...(p.description ? { description: p.description } : {}),
        pinned: p.pinned,
        itemCount: boardCounts.get(p.id) ?? 0,
        groupCount: (groupsByProjectId.get(p.id) ?? []).length,
        noteCount: boardNoteCounts.get(p.id) ?? 0,
      }));

    const recentPages = [...data.items]
      .filter(i => i.archivedAt === null)
      .sort((a, b) => b.savedAt - a.savedAt || b.updatedAt - a.updatedAt)
      .slice(0, recentLimit)
      .map(item => ({
        id: item.id,
        title: item.title,
        url: item.url,
        siteName: item.siteName,
        boardName: item.projectId ? (projectById.get(item.projectId)?.name ?? null) : null,
        readState: item.readState,
        hasNote: noteByItemId.has(item.id),
        savedAt: item.savedAt,
      }));

    return {
      privacyFiltered: true,
      sourceFormat: data.sourceFormat,
      ...(data.exportedAt ? { exportedAt: data.exportedAt } : {}),
      counts: {
        boards: boards.length,
        groups: data.groups.length,
        pages: data.items.length,
        activePages,
        archivedPages,
        unreadPages,
        readingPages,
        readPages,
        pagesWithNotes: data.notes.length,
        highlights: countHighlights(),
        bookmarks: data.bookmarks.length,
      },
      boards,
      topDomains,
      recentPages,
    };
  }

  function listBoards(args = {}) {
    const includeArchived = Boolean(args.includeArchived);
    const includeUnsorted = args.includeUnsorted !== false;

    const statsByProject = new Map();
    const countByGroup = new Map();
    const unsorted = { itemCount: 0, unreadCount: 0, readingCount: 0, readCount: 0, noteCount: 0 };

    const bump = (bucket, item) => {
      bucket.itemCount++;
      if (item.readState === 'read') bucket.readCount++;
      else if (item.readState === 'reading') bucket.readingCount++;
      else bucket.unreadCount++;
      if (noteByItemId.has(item.id)) bucket.noteCount++;
    };

    for (const item of data.items) {
      if (!includeArchived && item.archivedAt !== null) continue;
      if (item.projectId && projectById.has(item.projectId)) {
        let bucket = statsByProject.get(item.projectId);
        if (!bucket) {
          bucket = { itemCount: 0, unreadCount: 0, readingCount: 0, readCount: 0, noteCount: 0 };
          statsByProject.set(item.projectId, bucket);
        }
        bump(bucket, item);
        if (item.groupId) {
          countByGroup.set(item.groupId, (countByGroup.get(item.groupId) ?? 0) + 1);
        }
      } else {
        bump(unsorted, item);
      }
    }

    const boards = sortedProjects
      .filter(p => includeArchived || p.archivedAt === null)
      .map(p => {
        const st = statsByProject.get(p.id) ?? { itemCount: 0, unreadCount: 0, readingCount: 0, readCount: 0, noteCount: 0 };
        const boardGroups = (groupsByProjectId.get(p.id) ?? []).map(g => ({
          id: g.id,
          name: g.name,
          itemCount: countByGroup.get(g.id) ?? 0,
        }));
        return {
          id: p.id,
          name: p.name,
          ...(p.description ? { description: p.description } : {}),
          pinned: p.pinned,
          archivedAt: p.archivedAt,
          ...st,
          groups: boardGroups,
        };
      });

    return {
      privacyFiltered: true,
      boards,
      ...(includeUnsorted ? { unsorted } : {}),
    };
  }

  function searchPages(args = {}) {
    const tokens = tokenizeQuery(args.query);
    const boardFilter = resolveBoardFilter(args.board);
    const groupQuery = typeof args.group === 'string' ? args.group.trim().toLocaleLowerCase() : '';
    const domainQuery = typeof args.domain === 'string' ? args.domain.trim().toLocaleLowerCase().replace(/^www\./, '') : '';
    const readStateFilter = args.readState === 'unread' || args.readState === 'reading' || args.readState === 'read'
      ? args.readState
      : undefined;
    const includeArchived = Boolean(args.includeArchived);
    const hasNoteFilter = typeof args.hasNote === 'boolean' ? args.hasNote : undefined;
    const inDashboardFilter = typeof args.inDashboard === 'boolean' ? args.inDashboard : undefined;
    const sort = args.sort === 'recent' || args.sort === 'updated' || args.sort === 'title' ? args.sort : 'relevance';
    const limit = clampInt(args.limit, 20, 1, 50);
    const offset = clampInt(args.offset, 0, 0, 10_000);

    if (boardFilter?.kind === 'none') {
      return { privacyFiltered: true, total: 0, returned: 0, offset, items: [] };
    }

    const scored = [];
    for (const item of data.items) {
      if (!includeArchived && item.archivedAt !== null) continue;
      if (boardFilter?.kind === 'unsorted' && item.projectId !== null) continue;
      if (boardFilter?.kind === 'project' && item.projectId !== boardFilter.projectId) continue;

      const group = item.groupId ? groupById.get(item.groupId) : undefined;
      if (groupQuery) {
        const matchesGroup = group
          && (group.id.toLocaleLowerCase() === groupQuery || group.name.toLocaleLowerCase().includes(groupQuery));
        if (!matchesGroup) continue;
      }

      if (domainQuery) {
        const host = extractHostname(item.url);
        if (!host.includes(domainQuery) && !item.siteName.toLocaleLowerCase().includes(domainQuery)) continue;
      }

      if (readStateFilter && item.readState !== readStateFilter) continue;
      if (inDashboardFilter !== undefined && item.inDashboard !== inDashboardFilter) continue;

      const note = noteByItemId.get(item.id);
      const hasNote = Boolean(note);
      if (hasNoteFilter !== undefined && hasNote !== hasNoteFilter) continue;

      const board = item.projectId ? projectById.get(item.projectId) : undefined;
      const titleLower = item.title.toLocaleLowerCase();
      const summaryLower = item.summary.toLocaleLowerCase();
      const urlLower = item.url.toLocaleLowerCase();
      const siteLower = item.siteName.toLocaleLowerCase();
      const boardLower = (board?.name ?? '').toLocaleLowerCase();
      const noteLower = (note?.handwrittenMd ?? '').toLocaleLowerCase();
      const aiSummaryLower = (note?.aiSummaryMd ?? '').toLocaleLowerCase();
      const highlightsText = (note?.anchors ?? [])
        .map(a => `${a.point} ${a.exactQuote} ${a.heading ?? ''}`)
        .join(' ');
      const highlightsLower = highlightsText.toLocaleLowerCase();

      let score = 0;
      let matchedInNote = false;
      let matchedInHighlights = false;

      if (tokens.length > 0) {
        let allMatched = true;
        for (const token of tokens) {
          let tokenScore = 0;
          if (titleLower.includes(token)) tokenScore += 10;
          if (summaryLower.includes(token)) tokenScore += 6;
          if (boardLower.includes(token)) tokenScore += 5;
          if (siteLower.includes(token) || urlLower.includes(token)) tokenScore += 4;
          if (highlightsLower.includes(token)) {
            tokenScore += 7;
            matchedInHighlights = true;
          }
          if (noteLower.includes(token) || aiSummaryLower.includes(token)) {
            tokenScore += 6;
            matchedInNote = true;
          }
          if (tokenScore === 0) {
            allMatched = false;
            break;
          }
          score += tokenScore;
        }
        if (!allMatched) continue;
      }

      const snippetSource = matchedInHighlights
        ? highlightsText
        : matchedInNote
          ? (note?.handwrittenMd || note?.aiSummaryMd || '')
          : (item.summary || note?.handwrittenMd || note?.aiSummaryMd || '');

      scored.push({
        score,
        item,
        board,
        group,
        note,
        snippet: buildExcerpt(snippetSource, tokens, 180),
      });
    }

    scored.sort((a, b) => {
      if (sort === 'title') return a.item.title.localeCompare(b.item.title);
      if (sort === 'updated') return b.item.updatedAt - a.item.updatedAt || b.item.savedAt - a.item.savedAt;
      if (sort === 'recent') return b.item.savedAt - a.item.savedAt;
      return b.score - a.score || b.item.savedAt - a.item.savedAt;
    });

    const slice = scored.slice(offset, offset + limit).map(({ item, board, group, note, snippet }) => ({
      id: item.id,
      title: item.title,
      url: item.url,
      siteName: item.siteName,
      ...(item.summary ? { summary: item.summary } : {}),
      ...(snippet && snippet !== item.summary ? { snippet } : {}),
      boardId: board?.id ?? null,
      boardName: board?.name ?? null,
      groupId: group?.id ?? null,
      groupName: group?.name ?? null,
      readState: item.readState,
      inDashboard: item.inDashboard,
      archivedAt: item.archivedAt,
      hasNote: Boolean(note),
      highlightCount: note?.anchors.length ?? 0,
      savedAt: item.savedAt,
      updatedAt: item.updatedAt,
    }));

    return {
      privacyFiltered: true,
      total: scored.length,
      returned: slice.length,
      offset,
      items: slice,
    };
  }

  function getPageDetail(args = {}) {
    const id = typeof args.id === 'string' ? args.id.trim() : '';
    const rawUrl = typeof args.url === 'string' ? args.url.trim() : '';
    if (!id && !rawUrl) {
      return { found: false, error: 'INVALID_PARAMS: Provide either "id" or "url"' };
    }

    let found;
    if (id) {
      found = data.items.find(item => item.id === id);
    }
    if (!found && rawUrl) {
      const normalizedLookup = normalizeUrlForLookup(rawUrl);
      found = data.items.find(
        item => item.url === rawUrl || item.canonicalKey === rawUrl || normalizeUrlForLookup(item.url) === normalizedLookup,
      );
    }

    if (!found) {
      // Neutral response: never disclose whether the item exists in Privacy Mode.
      return { found: false, error: 'Page not found in non-private DotMark knowledge base' };
    }

    const board = found.projectId ? projectById.get(found.projectId) : undefined;
    const group = found.groupId ? groupById.get(found.groupId) : undefined;
    const note = noteByItemId.get(found.id);

    return {
      found: true,
      privacyFiltered: true,
      page: {
        id: found.id,
        title: found.title,
        url: found.url,
        canonicalKey: found.canonicalKey,
        siteName: found.siteName,
        summary: found.summary,
        board: board ? { id: board.id, name: board.name } : null,
        group: group ? { id: group.id, name: group.name } : null,
        readState: found.readState,
        readAt: found.readAt,
        inDashboard: found.inDashboard,
        savedAt: found.savedAt,
        updatedAt: found.updatedAt,
        archivedAt: found.archivedAt,
        note: note
          ? {
            id: note.id,
            handwrittenMd: note.handwrittenMd,
            aiSummaryMd: note.aiSummaryMd,
            displayMode: note.displayMode,
            updatedAt: note.updatedAt,
            highlights: note.anchors,
          }
          : null,
      },
    };
  }

  function listHighlights(args = {}) {
    const tokens = tokenizeQuery(args.query);
    const boardFilter = resolveBoardFilter(args.board);
    const includeNoteOnly = args.includeNoteOnly !== false;
    const limit = clampInt(args.limit, 30, 1, 100);
    const offset = clampInt(args.offset, 0, 0, 10_000);

    if (boardFilter?.kind === 'none') {
      return { privacyFiltered: true, total: 0, returned: 0, offset, items: [] };
    }

    const entries = [];
    for (const item of data.items) {
      if (boardFilter?.kind === 'unsorted' && item.projectId !== null) continue;
      if (boardFilter?.kind === 'project' && item.projectId !== boardFilter.projectId) continue;

      const note = noteByItemId.get(item.id);
      if (!note) continue;
      const board = item.projectId ? projectById.get(item.projectId) : undefined;

      if (note.anchors.length > 0) {
        for (const anchor of note.anchors) {
          const haystack = `${item.title} ${board?.name ?? ''} ${anchor.heading ?? ''} ${anchor.point} ${anchor.exactQuote}`.toLocaleLowerCase();
          if (tokens.length > 0 && !tokens.every(t => haystack.includes(t))) continue;
          entries.push({
            kind: 'highlight',
            itemId: item.id,
            pageTitle: item.title,
            pageUrl: item.url,
            boardId: board?.id ?? null,
            boardName: board?.name ?? null,
            blockId: anchor.blockId,
            ...(anchor.heading ? { heading: anchor.heading } : {}),
            point: anchor.point,
            exactQuote: anchor.exactQuote,
            textFragmentUrl: anchor.textFragmentUrl,
            updatedAt: note.updatedAt || item.updatedAt,
          });
        }
      } else if (includeNoteOnly && (note.handwrittenMd.trim() || note.aiSummaryMd.trim())) {
        const noteText = note.handwrittenMd.trim() || note.aiSummaryMd.trim();
        const haystack = `${item.title} ${board?.name ?? ''} ${noteText}`.toLocaleLowerCase();
        if (tokens.length > 0 && !tokens.every(t => haystack.includes(t))) continue;
        entries.push({
          kind: 'note',
          itemId: item.id,
          pageTitle: item.title,
          pageUrl: item.url,
          boardId: board?.id ?? null,
          boardName: board?.name ?? null,
          noteExcerpt: buildExcerpt(noteText, tokens, 360),
          updatedAt: note.updatedAt || item.updatedAt,
        });
      }
    }

    entries.sort((a, b) => b.updatedAt - a.updatedAt || a.pageTitle.localeCompare(b.pageTitle));
    const slice = entries.slice(offset, offset + limit);

    return {
      privacyFiltered: true,
      total: entries.length,
      returned: slice.length,
      offset,
      items: slice,
    };
  }

  function searchBookmarks(args = {}) {
    const tokens = tokenizeQuery(args.query);
    const folderQuery = typeof args.folder === 'string' ? args.folder.trim().toLocaleLowerCase() : '';
    const rootFilter = args.rootFolder === 'bookmarks-bar' || args.rootFolder === 'other' || args.rootFolder === 'mobile'
      ? args.rootFolder
      : undefined;
    const domainQuery = typeof args.domain === 'string' ? args.domain.trim().toLocaleLowerCase().replace(/^www\./, '') : '';
    const limit = clampInt(args.limit, 30, 1, 100);
    const offset = clampInt(args.offset, 0, 0, 10_000);

    const matched = [];
    const folderSet = new Set();

    for (const bm of data.bookmarks) {
      const folderDisplay = bm.folderPath.join(' / ');
      if (folderDisplay) folderSet.add(folderDisplay);
      if (rootFilter && bm.rootFolder !== rootFilter) continue;
      if (folderQuery) {
        const displayLower = folderDisplay.toLocaleLowerCase();
        const slashLower = bm.folderPath.join('/').toLocaleLowerCase();
        if (!displayLower.includes(folderQuery) && !slashLower.includes(folderQuery)) continue;
      }
      if (domainQuery) {
        const host = extractHostname(bm.url);
        if (!host.includes(domainQuery)) continue;
      }

      let score = 0;
      if (tokens.length > 0) {
        const titleLower = bm.title.toLocaleLowerCase();
        const urlLower = bm.url.toLocaleLowerCase();
        const folderLower = folderDisplay.toLocaleLowerCase();
        let allMatched = true;
        for (const token of tokens) {
          let tokenScore = 0;
          if (titleLower.includes(token)) tokenScore += 10;
          if (folderLower.includes(token)) tokenScore += 6;
          if (urlLower.includes(token)) tokenScore += 4;
          if (tokenScore === 0) {
            allMatched = false;
            break;
          }
          score += tokenScore;
        }
        if (!allMatched) continue;
      }

      matched.push({ score, bm, folderDisplay });
    }

    matched.sort((a, b) => b.score - a.score || b.bm.addedAt - a.bm.addedAt || a.bm.title.localeCompare(b.bm.title));
    const slice = matched.slice(offset, offset + limit).map(({ bm, folderDisplay }) => ({
      id: bm.id,
      title: bm.title,
      url: bm.url,
      ...(bm.rootFolder ? { rootFolder: bm.rootFolder } : {}),
      folderPath: bm.folderPath,
      folderDisplay,
      addedAt: bm.addedAt,
      updatedAt: bm.updatedAt,
    }));

    return {
      privacyFiltered: true,
      total: matched.length,
      returned: slice.length,
      offset,
      folders: [...folderSet].sort((a, b) => a.localeCompare(b)),
      bookmarks: slice,
    };
  }

  function renderHighlightsMarkdown() {
    const lines = ['# DotMark Highlights & Notes (Non-Private)', ''];
    const result = listHighlights({ limit: 100, offset: 0, includeNoteOnly: true });
    if (result.items.length === 0) {
      lines.push('_No highlights or notes available._');
      return lines.join('\n');
    }

    const byBoard = new Map();
    for (const entry of result.items) {
      const boardLabel = entry.boardName || 'Unsorted';
      const list = byBoard.get(boardLabel) ?? [];
      list.push(entry);
      byBoard.set(boardLabel, list);
    }

    for (const [boardLabel, entries] of byBoard.entries()) {
      lines.push(`## ${boardLabel}`, '');
      for (const entry of entries) {
        if (entry.kind === 'highlight') {
          const headingSuffix = entry.heading ? ` — _${entry.heading}_` : '';
          lines.push(`- **[${entry.pageTitle}](${entry.textFragmentUrl || entry.pageUrl})**${headingSuffix}`);
          if (entry.point && entry.point !== entry.exactQuote) {
            lines.push(`  - Point: ${entry.point}`);
          }
          lines.push(`  > ${entry.exactQuote}`);
        } else {
          lines.push(`- **[${entry.pageTitle}](${entry.pageUrl})** (Note)`);
          lines.push(`  > ${entry.noteExcerpt}`);
        }
      }
      lines.push('');
    }

    return lines.join('\n').trimEnd() + '\n';
  }

  return {
    data,
    getOverview,
    listBoards,
    searchPages,
    getPageDetail,
    listHighlights,
    searchBookmarks,
    renderHighlightsMarkdown,
  };
}

async function computeSourceSignature(dataPath) {
  const resolved = path.resolve(dataPath);
  const st = await stat(resolved);
  if (st.isFile()) return `file:${Math.floor(st.mtimeMs)}:${st.size}`;
  if (st.isDirectory()) {
    const probes = [
      AI_KNOWLEDGE_DEFAULT_FILE,
      REMOTE_BOARD_STATE_FILE,
      REMOTE_BOOKMARKS_STATE_FILE,
      OBSIDIAN_STATE_FILE,
      path.join('DotMark', OBSIDIAN_STATE_FILE),
    ];
    const parts = [`dir:${Math.floor(st.mtimeMs)}`];
    let foundJsonProbe = false;
    for (const rel of probes) {
      const pStat = await stat(path.join(resolved, rel)).catch(() => undefined);
      if (pStat) {
        foundJsonProbe = true;
        parts.push(`${rel}:${Math.floor(pStat.mtimeMs)}:${pStat.size}`);
      }
    }
    if (!foundJsonProbe) {
      const vaultDir = await resolveVaultDir(resolved);
      const entries = await readdir(vaultDir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries.slice(0, 64)) {
        if (entry.name.startsWith('.')) continue;
        const pStat = await stat(path.join(vaultDir, entry.name)).catch(() => undefined);
        if (pStat) parts.push(`v:${entry.name}:${Math.floor(pStat.mtimeMs)}`);
      }
    }
    return parts.join('|');
  }
  return 'unknown';
}

export function createLiveKnowledgeProvider(config = {}) {
  const dataPath = config.dataPath?.trim() || '';
  const excludeBoards = parseExcludeList(config.excludeBoards);
  const excludeFolders = parseExcludeList(config.excludeFolders);
  let cachedSignature = '';
  let cachedStore = null;

  return {
    async getStore() {
      if (!dataPath) {
        throw new Error(
          'DATA_PATH_NOT_CONFIGURED: Set DOTMARK_DATA_PATH or pass --data <path/to/dotmark-ai-knowledge.json>. Export one from DotMark Settings -> AI & MCP Knowledge.',
        );
      }
      const signature = await computeSourceSignature(dataPath).catch(() => '');
      if (cachedStore && signature && signature === cachedSignature) {
        return cachedStore;
      }
      const sanitized = await loadKnowledgeSource(dataPath, { excludeBoards, excludeFolders });
      cachedStore = createKnowledgeStore(sanitized);
      cachedSignature = signature;
      return cachedStore;
    },
  };
}
