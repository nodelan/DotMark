import { createHash } from 'node:crypto';
import { open, readdir, readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const OBSIDIAN_STATE_FILE = '.dotmark-sync-state.json';
const REMOTE_BOARD_STATE_FILE = 'dotmark-board-state.json';
const REMOTE_BOOKMARKS_STATE_FILE = 'dotmark-bookmarks-state.json';
const AI_KNOWLEDGE_DEFAULT_FILE = 'dotmark-ai-knowledge.json';
const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
const FRONTMATTER_CLOSED_RE = /^---\n([\s\S]*?)\n---\n/;
const MANAGED_START = '<!-- dotmark:start -->';
const MANAGED_END = '<!-- dotmark:end -->';
const NOTE_END_MARKER = '<!-- dotmark:note:end -->';
const AI_SUMMARY_END_MARKER = '<!-- dotmark:ai-summary:end -->';
const VAULT_SCAN_CONCURRENCY = 16;
const FRONTMATTER_HEAD_BYTES = 8192;

const YOUTUBE_HOSTS = new Set([
  'youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com',
  'youtube-nocookie.com', 'www.youtube-nocookie.com',
]);
const YOUTUBE_SHORT_HOSTS = new Set(['youtu.be', 'www.youtu.be']);
const TRACKING_PARAM = /^(?:utm_|mc_|(?:fbclid|gclid|ref|spm|igshid)$)/i;
const SCRIPT_BOUNDARY_LATIN_TO_CJK = /([a-z0-9])([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}])/gu;
const SCRIPT_BOUNDARY_CJK_TO_LATIN = /([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}])([a-z0-9])/gu;
const UNSORTED_BOARD_ALIASES = new Set([
  'unsorted',
  'unfiled',
  '未整理',
  '未分类',
  '未分類',
  'sin clasificar',
  'sin organizar',
]);

function expandHomePath(rawPath) {
  const trimmed = rawPath.trim();
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/')) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  if (trimmed.startsWith('~\\')) {
    return path.join(os.homedir(), trimmed.slice(2).replace(/\\/g, path.sep));
  }
  return trimmed;
}

function resolveDataPath(rawPath) {
  return path.resolve(expandHomePath(rawPath));
}

function stripBom(text) {
  const str = String(text ?? '');
  return str.charCodeAt(0) === 0xfeff ? str.slice(1) : str;
}

function normalizeSearchText(text) {
  return String(text ?? '').normalize('NFKC').toLocaleLowerCase();
}

function compareCodeUnits(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

async function runWithConcurrency(items, concurrency, worker) {
  if (!items.length) return;
  const limit = Math.max(1, Math.min(Math.floor(concurrency), items.length));
  let cursor = 0;
  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (cursor < items.length) {
        const index = cursor++;
        await worker(items[index], index);
      }
    }),
  );
}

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

function videoIdFromYoutubeUrl(parsed) {
  if (parsed.port) return undefined;
  const host = parsed.hostname.toLowerCase();
  let id;
  if (YOUTUBE_SHORT_HOSTS.has(host)) {
    id = /^\/([^/]+)\/?$/.exec(parsed.pathname)?.[1];
  } else if (YOUTUBE_HOSTS.has(host)) {
    id = /^\/watch\/?$/.test(parsed.pathname)
      ? parsed.searchParams.get('v')
      : /^\/(?:shorts|embed|live|v)\/([^/]+)\/?$/.exec(parsed.pathname)?.[1];
  }
  return id && /^[\w-]{11}$/.test(id) ? id : undefined;
}

function normalizeUrlForLookup(raw) {
  const parsed = safeWebUrl(raw);
  if (!parsed) return '';
  const videoId = videoIdFromYoutubeUrl(parsed);
  if (videoId) return `youtube.com/watch?v=${videoId}`;

  // Preserve non-default ports via parsed.host (omits :80/:443 automatically).
  const host = parsed.host.toLowerCase().replace(/^www\./, '');
  const pathname = (parsed.pathname.replace(/\/+$/, '') || '/').toLowerCase();
  const search = Array.from(parsed.searchParams)
    .filter(([name]) => !TRACKING_PARAM.test(name))
    .sort(([a], [b]) => compareCodeUnits(a, b))
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
    .join('&')
    .toLowerCase();
  const hashWithoutDirective = parsed.hash.split(':~:')[0] ?? '';
  const route = /^#(?:\/|!)/.test(hashWithoutDirective) ? hashWithoutDirective.toLowerCase() : '';
  return `${host}${pathname}${search ? `?${search}` : ''}${route}`;
}

function normalizeEol(text) {
  return stripBom(text).replace(/\r\n/g, '\n');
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
    .map(entry => entry.split(/[\\/]+/).map(seg => normalizeSearchText(seg.trim())).filter(Boolean))
    .filter(segments => segments.length > 0);
}

function matchesExcludedFolder(folderPath, rootFolder, rules) {
  if (!rules.length) return false;
  const pathLower = folderPath.map(seg => normalizeSearchText(seg));
  const rootLower = rootFolder ? normalizeSearchText(rootFolder) : '';
  const withRoot = rootLower ? [rootLower, ...pathLower] : pathLower;
  return rules.some(rule => {
    if (rule.length === 1) {
      const target = rule[0];
      return pathLower.includes(target) || (rootLower ? rootLower === target : false);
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
  const excludeBoardSet = new Set(parseExcludeList(options.excludeBoards).map(s => normalizeSearchText(s)));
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
  const excludedProjectIdsLower = new Set(
    [...embeddedPrivateProjectIds].map(id => normalizeSearchText(id)),
  );
  const rawProjects = Array.isArray(raw.projects) ? raw.projects : [];

  // Pass 1: collect all deleted, private, or excluded project IDs across every entry
  // (including aliases such as sanitized folder names) so duplicate project IDs can never leak.
  for (const entry of rawProjects) {
    const row = asRecord(entry);
    if (!row) continue;
    const id = asString(row.id)?.trim();
    const name = asString(row.name)?.trim();
    if (!id || !name) continue;

    const deleted = row.deletedAt !== undefined && row.deletedAt !== null;
    const idNorm = normalizeSearchText(id);
    const nameNorm = normalizeSearchText(name);
    const aliases = Array.isArray(row.aliases)
      ? row.aliases.filter(a => typeof a === 'string').map(a => normalizeSearchText(a.trim())).filter(Boolean)
      : [];
    const excludedByList = excludeBoardSet.has(idNorm)
      || excludeBoardSet.has(nameNorm)
      || aliases.some(alias => excludeBoardSet.has(alias));
    if (deleted || isMarkedPrivate(row) || excludedProjectIds.has(id) || excludedProjectIdsLower.has(idNorm) || excludedByList) {
      excludedProjectIds.add(id);
      excludedProjectIdsLower.add(idNorm);
    }
  }

  // Pass 2: admit only surviving unique projects.
  const projects = [];
  const projectIds = new Set();

  for (const entry of rawProjects) {
    const row = asRecord(entry);
    if (!row) continue;
    const id = asString(row.id)?.trim();
    const name = asString(row.name)?.trim();
    if (!id || !name) continue;
    const idNorm = normalizeSearchText(id);
    if (excludedProjectIds.has(id) || excludedProjectIdsLower.has(idNorm)) continue;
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
    if (
      deleted
      || isMarkedPrivate(row)
      || excludedProjectIds.has(projectId)
      || excludedProjectIdsLower.has(normalizeSearchText(projectId))
      || !projectIds.has(projectId)
    ) {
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
    const rawProjectIdNorm = rawProjectId ? normalizeSearchText(rawProjectId) : '';
    if (
      rawProjectId
      && (excludedProjectIds.has(rawProjectId) || excludedProjectIdsLower.has(rawProjectIdNorm) || excludeBoardSet.has(rawProjectIdNorm))
    ) {
      continue;
    }
    if (rawProjectName && excludeBoardSet.has(normalizeSearchText(rawProjectName))) {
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
  if (!trimmed) return '';
  if (trimmed.startsWith('"')) {
    let escaped = false;
    for (let i = 1; i < trimmed.length; i++) {
      const ch = trimmed[i];
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        continue;
      }
      if (ch === '"') {
        const rest = trimmed.slice(i + 1).trim();
        if (!rest || rest.startsWith('#')) {
          const quoted = trimmed.slice(0, i + 1);
          try {
            const parsed = JSON.parse(quoted);
            if (typeof parsed === 'string') return parsed;
          } catch {
            return trimmed.slice(1, i);
          }
        }
        break;
      }
    }
  }
  if (trimmed.startsWith("'")) {
    for (let i = 1; i < trimmed.length; i++) {
      if (trimmed[i] === "'") {
        if (trimmed[i + 1] === "'") {
          i++;
          continue;
        }
        const rest = trimmed.slice(i + 1).trim();
        if (!rest || rest.startsWith('#')) {
          return trimmed.slice(1, i).replaceAll("''", "'");
        }
        break;
      }
    }
  }
  if (trimmed.startsWith('#')) return '';
  // YAML 1.2 inline comments start with `#` preceded by whitespace, preserving URL `#fragments`.
  const commentIdx = trimmed.search(/\s+#/);
  return (commentIdx >= 0 ? trimmed.slice(0, commentIdx) : trimmed).trim();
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
      const m = /^-\s+\[(.+?)(?:\s*↗)?\]\((https?:\/\/\S+)\)(?:\s+—\s+_(.+?)_)?\s*$/.exec(line.trim());
      if (!m) continue;
      const label = m[1].trim();
      const validUrl = safeWebUrl(m[2].trim());
      if (!validUrl) continue;
      const heading = m[3]?.trim();
      anchors.push({
        blockId: `H${idx++}`,
        point: label,
        exactQuote: label,
        textFragmentUrl: validUrl.href,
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

async function collectObsidianMarkdownEntries(rootDir, relPrefix = '', depth = 0, out = []) {
  if (depth > 3) return out;
  const entries = await readdir(rootDir, { withFileTypes: true }).catch(() => []);
  const subdirs = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const fullPath = path.join(rootDir, entry.name);
    const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    // Dirent.isDirectory() / isFile() return false for symlinks, preventing symlink escape or loops.
    if (entry.isDirectory()) {
      subdirs.push({ fullPath, relPath });
      continue;
    }
    if (!entry.isFile() || !entry.name.endsWith('.md') || (depth === 0 && entry.name === 'Index.md')) continue;
    out.push({
      fullPath,
      relPath,
      folderSegment: relPrefix.split('/')[0] ?? '',
      fileName: entry.name,
    });
  }
  if (subdirs.length > 0 && depth < 3) {
    await runWithConcurrency(subdirs, VAULT_SCAN_CONCURRENCY, async sub => {
      await collectObsidianMarkdownEntries(sub.fullPath, sub.relPath, depth + 1, out);
    });
  }
  if (depth === 0) {
    out.sort((a, b) => compareCodeUnits(a.relPath, b.relPath));
  }
  return out;
}

async function readFrontmatterOnly(fullPath) {
  let handle;
  try {
    handle = await open(fullPath, 'r');
    const buf = Buffer.allocUnsafe(FRONTMATTER_HEAD_BYTES);
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
    if (bytesRead === 0) return '';
    const head = normalizeEol(buf.subarray(0, bytesRead).toString('utf8'));
    if (!head.startsWith('---\n')) return '';
    if (bytesRead < FRONTMATTER_HEAD_BYTES || FRONTMATTER_CLOSED_RE.test(head)) {
      return head;
    }
  } finally {
    await handle?.close().catch(() => {});
  }
  return readFile(fullPath, 'utf8');
}

async function scanObsidianMarkdownDir(rootDir, options = {}) {
  const frontmatterOnly = Boolean(options.frontmatterOnly);
  const mdEntries = await collectObsidianMarkdownEntries(rootDir);
  if (mdEntries.length === 0) return [];

  const results = new Array(mdEntries.length);
  await runWithConcurrency(mdEntries, VAULT_SCAN_CONCURRENCY, async (entry, idx) => {
    try {
      if (frontmatterOnly) {
        const head = await readFrontmatterOnly(entry.fullPath);
        if (!head) return;
        const frontmatter = parseMarkdownFrontmatter(head);
        if (frontmatter.dotmark_index === 'true') return;
        if (!isMarkedPrivate(frontmatter)) return;
        results[idx] = {
          folderSegment: entry.folderSegment,
          fileName: entry.fileName,
          lastModified: 0,
          frontmatter,
          managed: { hasManagedBlock: false, noteMd: '', aiSummaryMd: '', anchors: [] },
        };
        return;
      }

      const [content, fileStat] = await Promise.all([
        readFile(entry.fullPath, 'utf8'),
        stat(entry.fullPath).catch(() => undefined),
      ]);
      const frontmatter = parseMarkdownFrontmatter(content);
      if (frontmatter.dotmark_index === 'true') return;
      const managed = parseManagedMarkdown(content);
      const fmUrl = safeWebUrl(frontmatter.url)?.href;
      if (!frontmatter.dotmark_id && !(fmUrl && managed.hasManagedBlock)) return;
      results[idx] = {
        folderSegment: entry.folderSegment,
        fileName: entry.fileName,
        lastModified: fileStat ? Math.floor(fileStat.mtimeMs) : 0,
        frontmatter,
        managed,
      };
    } catch {
      // Skip unreadable markdown files.
    }
  });
  return results.filter(Boolean);
}

function extractProjectNameFromWikilink(rawProject) {
  if (typeof rawProject !== 'string') return '';
  const match = /\[\[[^\]|]+\|([^\]]+)\]\]/.exec(rawProject.trim());
  const name = match?.[1]?.trim() ?? '';
  const lower = name.toLocaleLowerCase();
  if (!name || lower === 'unsorted' || lower === 'archive') return '';
  return name;
}

function buildRawSnapshotFromMarkdownFiles(scannedFiles) {
  const projectsById = new Map();
  const projectsByLower = new Map();
  const projects = [];
  const items = [];
  const notes = [];

  const addProjectAlias = (project, alias) => {
    const cleanAlias = alias?.trim();
    if (!cleanAlias) return;
    if (!project.aliases.includes(cleanAlias)) project.aliases.push(cleanAlias);
    const aliasLower = normalizeSearchText(cleanAlias);
    if (!projectsByLower.has(aliasLower)) projectsByLower.set(aliasLower, project);
  };

  const ensureProject = (name, preferredId, alias) => {
    const clean = name.trim();
    if (!clean) return undefined;
    const lower = normalizeSearchText(clean);
    const existing = (preferredId ? projectsById.get(preferredId) : undefined) ?? projectsByLower.get(lower);
    if (existing) {
      if (preferredId && !projectsById.has(preferredId)) projectsById.set(preferredId, existing);
      addProjectAlias(existing, clean);
      addProjectAlias(existing, alias);
      return existing;
    }
    const project = {
      id: preferredId || `vault-board-${projects.length + 1}`,
      name: clean,
      aliases: [],
      description: '',
      icon: 'folder',
      pinned: false,
      sortOrder: projects.length,
      archivedAt: null,
      deletedAt: null,
      createdAt: 0,
      updatedAt: 0,
    };
    addProjectAlias(project, alias);
    projectsById.set(project.id, project);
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
      const displayName = extractProjectNameFromWikilink(fm.project) || file.folderSegment;
      const proj = ensureProject(displayName, fm.board_id?.trim() || undefined, file.folderSegment);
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
    return JSON.parse(stripBom(raw));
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
  const directIndex = await stat(path.join(dirPath, 'Index.md')).catch(() => undefined);
  if (!directIndex?.isFile()) {
    const subStat = await stat(subDir).catch(() => undefined);
    if (subStat?.isDirectory()) {
      const topEntries = await readdir(dirPath, { withFileTypes: true }).catch(() => []);
      const visible = topEntries.filter(e => !e.name.startsWith('.'));
      if (visible.length === 1 && visible[0].name === 'DotMark') return subDir;
    }
  }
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
  const resolvedPath = resolveDataPath(dataPath);
  const entryStat = await stat(resolvedPath).catch(() => undefined);
  if (!entryStat) {
    throw new Error(`DATA_PATH_NOT_FOUND: Cannot access "${resolvedPath}"`);
  }

  if (entryStat.isFile()) {
    const rawText = await readFile(resolvedPath, 'utf8');
    let parsed;
    try {
      parsed = JSON.parse(stripBom(rawText));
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

    // 3. Obsidian Vault directory (.dotmark-sync-state.json + frontmatter privacy scan, or markdown-only legacy vault)
    const vaultDir = await resolveVaultDir(resolvedPath);
    const stateJson = await readJsonFileIfExists(path.join(vaultDir, OBSIDIAN_STATE_FILE));

    if (stateJson) {
      const parsedState = parseJsonSourceObject(stateJson);
      // Fast frontmatter-only parallel scan to enforce manual `is_private: true` overrides.
      const privateMdFiles = await scanObsidianMarkdownDir(vaultDir, { frontmatterOnly: true });
      const privateItemIdsFromMd = new Set();
      const privateKeysFromMd = new Set();
      for (const file of privateMdFiles) {
        if (file.frontmatter.dotmark_id) privateItemIdsFromMd.add(file.frontmatter.dotmark_id.trim());
        if (file.frontmatter.canonical_key) {
          const fmKey = file.frontmatter.canonical_key.trim();
          privateKeysFromMd.add(fmKey);
          const normFmKey = normalizeUrlForLookup(fmKey);
          if (normFmKey) privateKeysFromMd.add(normFmKey);
        }
        const u = safeWebUrl(file.frontmatter.url)?.href;
        if (u) privateKeysFromMd.add(normalizeUrlForLookup(u));
      }
      if (privateItemIdsFromMd.size > 0 || privateKeysFromMd.size > 0) {
        parsedState.items = (parsedState.items ?? []).filter(item => {
          const rec = asRecord(item);
          if (!rec) return false;
          const id = asString(rec.id)?.trim();
          const key = asString(rec.canonicalKey)?.trim();
          const normKey = key ? normalizeUrlForLookup(key) : '';
          const normUrl = normalizeUrlForLookup(asString(rec.url));
          return (
            !privateItemIdsFromMd.has(id)
            && !privateKeysFromMd.has(key)
            && (!normKey || !privateKeysFromMd.has(normKey))
            && !privateKeysFromMd.has(normUrl)
          );
        });
      }
      return sanitizeKnowledgeData(parsedState, options);
    }

    const scannedMd = await scanObsidianMarkdownDir(vaultDir, { frontmatterOnly: false });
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
  const normalized = normalizeSearchText(query)
    .replace(SCRIPT_BOUNDARY_LATIN_TO_CJK, '$1 $2')
    .replace(SCRIPT_BOUNDARY_CJK_TO_LATIN, '$1 $2')
    .trim();
  if (!normalized) return [];
  return [...new Set(normalized.split(/\s+/).filter(Boolean))];
}

function sliceCodePoints(text, start, end) {
  const points = Array.from(text);
  return points.slice(start, end).join('');
}

function buildExcerpt(text, tokens, maxChars = 180) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  const points = Array.from(clean);
  if (points.length <= maxChars) return clean;
  if (tokens.length > 0) {
    const normalized = normalizeSearchText(clean);
    const firstHit = tokens.map(t => normalized.indexOf(t)).filter(i => i >= 0).sort((a, b) => a - b)[0];
    if (firstHit !== undefined && firstHit > 40) {
      const start = Math.min(Math.max(0, firstHit - 40), Math.max(0, points.length - maxChars));
      const slice = sliceCodePoints(clean, start, start + maxChars).trim();
      return `…${slice}${start + maxChars < points.length ? '…' : ''}`;
    }
  }
  return `${points.slice(0, maxChars).join('').trim()}…`;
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
  const projectNameNorms = data.projects.map(p => ({ id: p.id, nameNorm: normalizeSearchText(p.name) }));

  // O(1) lookup maps & pre-extracted metadata for fast queries at 1k-10k+ docs.
  const itemById = new Map();
  const itemByUrl = new Map();
  const itemByCanonicalKey = new Map();
  const itemByNormalizedUrl = new Map();

  const indexedItems = data.items.map(item => {
    itemById.set(item.id, item);
    if (!itemByUrl.has(item.url)) itemByUrl.set(item.url, item);
    if (item.canonicalKey && !itemByCanonicalKey.has(item.canonicalKey)) {
      itemByCanonicalKey.set(item.canonicalKey, item);
    }
    const normUrl = normalizeUrlForLookup(item.url);
    if (normUrl && !itemByNormalizedUrl.has(normUrl)) itemByNormalizedUrl.set(normUrl, item);
    if (item.canonicalKey) {
      const normKey = normalizeUrlForLookup(item.canonicalKey);
      if (normKey && !itemByNormalizedUrl.has(normKey)) itemByNormalizedUrl.set(normKey, item);
    }

    const board = item.projectId ? projectById.get(item.projectId) : undefined;
    const group = item.groupId ? groupById.get(item.groupId) : undefined;
    const note = noteByItemId.get(item.id);
    return {
      item,
      board,
      group,
      note,
      hasNote: Boolean(note),
      host: extractHostname(item.url),
      siteLower: normalizeSearchText(item.siteName),
      groupIdLower: group ? normalizeSearchText(group.id) : '',
      groupNameLower: group ? normalizeSearchText(group.name) : '',
      // Lazily populated once on first keyword search.
      titleLower: '',
      summaryLower: '',
      urlLower: '',
      boardLower: '',
      noteLower: '',
      aiSummaryLower: '',
      highlightsText: '',
      highlightsLower: '',
    };
  });

  let pageSearchIndexReady = false;
  function ensurePageSearchIndex() {
    if (pageSearchIndexReady) return;
    for (const row of indexedItems) {
      row.titleLower = normalizeSearchText(row.item.title);
      row.summaryLower = normalizeSearchText(row.item.summary);
      row.urlLower = normalizeSearchText(row.item.url);
      row.boardLower = row.board ? normalizeSearchText(row.board.name) : '';
      row.noteLower = row.note ? normalizeSearchText(row.note.handwrittenMd) : '';
      row.aiSummaryLower = row.note ? normalizeSearchText(row.note.aiSummaryMd) : '';
      if (row.note && row.note.anchors.length > 0) {
        row.highlightsText = row.note.anchors
          .map(a => `${a.point} ${a.exactQuote} ${a.heading ?? ''}`)
          .join(' ');
        row.highlightsLower = normalizeSearchText(row.highlightsText);
      }
    }
    pageSearchIndexReady = true;
  }

  const indexedBookmarks = [];
  const allFolderSet = new Set();
  for (const bm of data.bookmarks) {
    const folderDisplay = bm.folderPath.join(' / ');
    if (folderDisplay) allFolderSet.add(folderDisplay);
    indexedBookmarks.push({
      bm,
      host: extractHostname(bm.url),
      folderDisplay,
      displayLower: normalizeSearchText(folderDisplay),
      slashLower: normalizeSearchText(bm.folderPath.join('/')),
      titleLower: '',
      urlLower: '',
    });
  }
  const allFoldersSorted = [...allFolderSet].sort((a, b) => a.localeCompare(b));

  let bookmarkSearchIndexReady = false;
  function ensureBookmarkSearchIndex() {
    if (bookmarkSearchIndexReady) return;
    for (const row of indexedBookmarks) {
      row.titleLower = normalizeSearchText(row.bm.title);
      row.urlLower = normalizeSearchText(row.bm.url);
    }
    bookmarkSearchIndexReady = true;
  }

  let cachedOverviewBase = null;
  function getOverviewBase() {
    if (cachedOverviewBase) return cachedOverviewBase;
    let activePages = 0;
    let archivedPages = 0;
    let unreadPages = 0;
    let readingPages = 0;
    let readPages = 0;
    const domainCounts = new Map();
    const boardCounts = new Map();
    const boardNoteCounts = new Map();
    const activeItems = [];

    for (const row of indexedItems) {
      const { item, host, hasNote } = row;
      if (item.archivedAt !== null) archivedPages++;
      else {
        activePages++;
        activeItems.push(row);
      }
      if (item.readState === 'read') readPages++;
      else if (item.readState === 'reading') readingPages++;
      else unreadPages++;

      if (host) domainCounts.set(host, (domainCounts.get(host) ?? 0) + 1);

      if (item.archivedAt === null && item.projectId) {
        boardCounts.set(item.projectId, (boardCounts.get(item.projectId) ?? 0) + 1);
        if (hasNote) {
          boardNoteCounts.set(item.projectId, (boardNoteCounts.get(item.projectId) ?? 0) + 1);
        }
      }
    }

    let totalHighlights = 0;
    for (const note of data.notes) totalHighlights += note.anchors.length;

    const topDomains = [...domainCounts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 30)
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

    activeItems.sort((a, b) => b.item.savedAt - a.item.savedAt || b.item.updatedAt - a.item.updatedAt);
    const recentPages = activeItems.slice(0, 20).map(({ item, board, hasNote }) => ({
      id: item.id,
      title: item.title,
      url: item.url,
      siteName: item.siteName,
      boardName: board?.name ?? null,
      readState: item.readState,
      hasNote,
      savedAt: item.savedAt,
    }));

    cachedOverviewBase = {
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
        highlights: totalHighlights,
        bookmarks: data.bookmarks.length,
      },
      boards,
      topDomains,
      recentPages,
    };
    return cachedOverviewBase;
  }

  let cachedHighlightEntries = null;
  let highlightHaystacksReady = false;
  function getIndexedHighlightEntries(needHaystack) {
    if (!cachedHighlightEntries) {
      const entries = [];
      for (const { item, board, note } of indexedItems) {
        if (!note) continue;
        if (note.anchors.length > 0) {
          for (const anchor of note.anchors) {
            entries.push({
              kind: 'highlight',
              projectId: item.projectId,
              itemId: item.id,
              pageTitle: item.title,
              pageUrl: item.url,
              boardId: board?.id ?? null,
              boardName: board?.name ?? null,
              blockId: anchor.blockId,
              heading: anchor.heading,
              point: anchor.point,
              exactQuote: anchor.exactQuote,
              textFragmentUrl: anchor.textFragmentUrl,
              noteText: '',
              updatedAt: note.updatedAt || item.updatedAt,
              haystack: '',
            });
          }
        } else if (note.handwrittenMd.trim() || note.aiSummaryMd.trim()) {
          const noteText = note.handwrittenMd.trim() || note.aiSummaryMd.trim();
          entries.push({
            kind: 'note',
            projectId: item.projectId,
            itemId: item.id,
            pageTitle: item.title,
            pageUrl: item.url,
            boardId: board?.id ?? null,
            boardName: board?.name ?? null,
            blockId: '',
            heading: undefined,
            point: '',
            exactQuote: '',
            textFragmentUrl: '',
            noteText,
            updatedAt: note.updatedAt || item.updatedAt,
            haystack: '',
          });
        }
      }
      entries.sort((a, b) => b.updatedAt - a.updatedAt || a.pageTitle.localeCompare(b.pageTitle));
      cachedHighlightEntries = entries;
    }
    if (needHaystack && !highlightHaystacksReady) {
      for (const entry of cachedHighlightEntries) {
        entry.haystack = entry.kind === 'highlight'
          ? normalizeSearchText(`${entry.pageTitle} ${entry.boardName ?? ''} ${entry.heading ?? ''} ${entry.point} ${entry.exactQuote}`)
          : normalizeSearchText(`${entry.pageTitle} ${entry.boardName ?? ''} ${entry.noteText}`);
      }
      highlightHaystacksReady = true;
    }
    return cachedHighlightEntries;
  }

  function resolveBoardFilter(boardInput) {
    if (typeof boardInput !== 'string' || !boardInput.trim()) return undefined;
    const raw = boardInput.trim();
    const byId = projectById.get(raw);
    if (byId) return { kind: 'projects', projectIds: new Set([byId.id]) };

    const normalized = normalizeSearchText(raw);
    const exactMatches = projectNameNorms.filter(p => p.nameNorm === normalized);
    if (exactMatches.length > 0) {
      return { kind: 'projects', projectIds: new Set(exactMatches.map(p => p.id)) };
    }
    if (UNSORTED_BOARD_ALIASES.has(normalized)) {
      return { kind: 'unsorted' };
    }
    const partialMatches = projectNameNorms.filter(p => p.nameNorm.includes(normalized));
    if (partialMatches.length > 0) {
      return { kind: 'projects', projectIds: new Set(partialMatches.map(p => p.id)) };
    }
    return { kind: 'none' };
  }

  function getOverview(args = {}) {
    const topDomainsLimit = clampInt(args.topDomainsLimit, 10, 1, 30);
    const recentLimit = clampInt(args.recentLimit, 8, 1, 20);
    const base = getOverviewBase();
    return {
      privacyFiltered: true,
      sourceFormat: data.sourceFormat,
      ...(data.exportedAt ? { exportedAt: data.exportedAt } : {}),
      counts: { ...base.counts },
      boards: base.boards.map(b => ({ ...b })),
      topDomains: base.topDomains.slice(0, topDomainsLimit).map(d => ({ ...d })),
      recentPages: base.recentPages.slice(0, recentLimit).map(p => ({ ...p })),
    };
  }

  function listBoards(args = {}) {
    const includeArchived = Boolean(args.includeArchived);
    const includeUnsorted = args.includeUnsorted !== false;

    const statsByProject = new Map();
    const countByGroup = new Map();
    const unsorted = { itemCount: 0, unreadCount: 0, readingCount: 0, readCount: 0, noteCount: 0 };

    const bump = (bucket, item, hasNote) => {
      bucket.itemCount++;
      if (item.readState === 'read') bucket.readCount++;
      else if (item.readState === 'reading') bucket.readingCount++;
      else bucket.unreadCount++;
      if (hasNote) bucket.noteCount++;
    };

    for (const { item, board, hasNote } of indexedItems) {
      if (!includeArchived && item.archivedAt !== null) continue;
      if (item.projectId && board) {
        let bucket = statsByProject.get(item.projectId);
        if (!bucket) {
          bucket = { itemCount: 0, unreadCount: 0, readingCount: 0, readCount: 0, noteCount: 0 };
          statsByProject.set(item.projectId, bucket);
        }
        bump(bucket, item, hasNote);
        if (item.groupId) {
          countByGroup.set(item.groupId, (countByGroup.get(item.groupId) ?? 0) + 1);
        }
      } else {
        bump(unsorted, item, hasNote);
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
    const groupQuery = typeof args.group === 'string' ? normalizeSearchText(args.group.trim()) : '';
    const domainQuery = typeof args.domain === 'string'
      ? normalizeSearchText(args.domain.trim()).replace(/^www\./, '')
      : '';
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

    const hasQuery = tokens.length > 0;
    if (hasQuery) ensurePageSearchIndex();

    const scored = [];
    for (const row of indexedItems) {
      const { item, board, group, note, hasNote } = row;
      if (!includeArchived && item.archivedAt !== null) continue;
      if (boardFilter?.kind === 'unsorted' && item.projectId !== null) continue;
      if (boardFilter?.kind === 'projects' && (!item.projectId || !boardFilter.projectIds.has(item.projectId))) continue;

      if (groupQuery) {
        const matchesGroup = group && (row.groupIdLower === groupQuery || row.groupNameLower.includes(groupQuery));
        if (!matchesGroup) continue;
      }

      if (domainQuery) {
        if (!row.host.includes(domainQuery) && !row.siteLower.includes(domainQuery)) continue;
      }

      if (readStateFilter && item.readState !== readStateFilter) continue;
      if (inDashboardFilter !== undefined && item.inDashboard !== inDashboardFilter) continue;
      if (hasNoteFilter !== undefined && hasNote !== hasNoteFilter) continue;

      let score = 0;
      let matchedInNote = false;
      let matchedInHighlights = false;

      if (hasQuery) {
        let allMatched = true;
        for (const token of tokens) {
          let tokenScore = 0;
          if (row.titleLower.includes(token)) tokenScore += 10;
          if (row.summaryLower.includes(token)) tokenScore += 6;
          if (row.boardLower.includes(token)) tokenScore += 5;
          if (row.siteLower.includes(token) || row.urlLower.includes(token)) tokenScore += 4;
          if (row.highlightsLower.includes(token)) {
            tokenScore += 7;
            matchedInHighlights = true;
          }
          if (row.noteLower.includes(token) || row.aiSummaryLower.includes(token)) {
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

      scored.push({
        score,
        row,
        matchedInNote,
        matchedInHighlights,
      });
    }

    scored.sort((a, b) => {
      if (sort === 'title') return a.row.item.title.localeCompare(b.row.item.title);
      if (sort === 'updated') return b.row.item.updatedAt - a.row.item.updatedAt || b.row.item.savedAt - a.row.item.savedAt;
      if (sort === 'recent') return b.row.item.savedAt - a.row.item.savedAt;
      return b.score - a.score || b.row.item.savedAt - a.row.item.savedAt;
    });

    const slice = scored.slice(offset, offset + limit).map(({ row, matchedInNote, matchedInHighlights }) => {
      const { item, board, group, note } = row;
      const snippetSource = matchedInHighlights
        ? row.highlightsText
        : matchedInNote
          ? (note?.handwrittenMd || note?.aiSummaryMd || '')
          : (item.summary || note?.handwrittenMd || note?.aiSummaryMd || '');
      const snippet = buildExcerpt(snippetSource, tokens, 180);
      return {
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
      };
    });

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
      found = itemById.get(id);
    }
    if (!found && rawUrl) {
      const normalizedLookup = normalizeUrlForLookup(rawUrl);
      found = itemByUrl.get(rawUrl)
        ?? itemByCanonicalKey.get(rawUrl)
        ?? (normalizedLookup ? itemByNormalizedUrl.get(normalizedLookup) : undefined);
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

    const hasQuery = tokens.length > 0;
    const allEntries = getIndexedHighlightEntries(hasQuery);

    let matched;
    if (!boardFilter && includeNoteOnly && !hasQuery) {
      matched = allEntries;
    } else {
      matched = [];
      for (const entry of allEntries) {
        if (!includeNoteOnly && entry.kind === 'note') continue;
        if (boardFilter?.kind === 'unsorted' && entry.projectId !== null) continue;
        if (boardFilter?.kind === 'projects' && (!entry.projectId || !boardFilter.projectIds.has(entry.projectId))) continue;
        if (hasQuery && !tokens.every(t => entry.haystack.includes(t))) continue;
        matched.push(entry);
      }
    }

    const slice = matched.slice(offset, offset + limit).map(entry => (
      entry.kind === 'highlight'
        ? {
          kind: 'highlight',
          itemId: entry.itemId,
          pageTitle: entry.pageTitle,
          pageUrl: entry.pageUrl,
          boardId: entry.boardId,
          boardName: entry.boardName,
          blockId: entry.blockId,
          ...(entry.heading ? { heading: entry.heading } : {}),
          point: entry.point,
          exactQuote: entry.exactQuote,
          textFragmentUrl: entry.textFragmentUrl,
          updatedAt: entry.updatedAt,
        }
        : {
          kind: 'note',
          itemId: entry.itemId,
          pageTitle: entry.pageTitle,
          pageUrl: entry.pageUrl,
          boardId: entry.boardId,
          boardName: entry.boardName,
          noteExcerpt: buildExcerpt(entry.noteText, tokens, 360),
          updatedAt: entry.updatedAt,
        }
    ));

    return {
      privacyFiltered: true,
      total: matched.length,
      returned: slice.length,
      offset,
      items: slice,
    };
  }

  function searchBookmarks(args = {}) {
    const tokens = tokenizeQuery(args.query);
    const folderQuery = typeof args.folder === 'string' ? normalizeSearchText(args.folder.trim()) : '';
    const rootFilter = args.rootFolder === 'bookmarks-bar' || args.rootFolder === 'other' || args.rootFolder === 'mobile'
      ? args.rootFolder
      : undefined;
    const domainQuery = typeof args.domain === 'string'
      ? normalizeSearchText(args.domain.trim()).replace(/^www\./, '')
      : '';
    const limit = clampInt(args.limit, 30, 1, 100);
    const offset = clampInt(args.offset, 0, 0, 10_000);

    const hasQuery = tokens.length > 0;
    if (hasQuery) ensureBookmarkSearchIndex();

    const matched = [];
    for (const row of indexedBookmarks) {
      const { bm, folderDisplay } = row;
      if (rootFilter && bm.rootFolder !== rootFilter) continue;
      if (folderQuery && !row.displayLower.includes(folderQuery) && !row.slashLower.includes(folderQuery)) continue;
      if (domainQuery && !row.host.includes(domainQuery)) continue;

      let score = 0;
      if (hasQuery) {
        let allMatched = true;
        for (const token of tokens) {
          let tokenScore = 0;
          if (row.titleLower.includes(token)) tokenScore += 10;
          if (row.displayLower.includes(token)) tokenScore += 6;
          if (row.urlLower.includes(token)) tokenScore += 4;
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
      folders: [...allFoldersSorted],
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
  const resolved = resolveDataPath(dataPath);
  const st = await stat(resolved);
  if (st.isFile()) return `file:${st.mtimeMs}:${st.size}`;
  if (st.isDirectory()) {
    const parts = [`dir:${st.mtimeMs}`];
    const directAiStat = await stat(path.join(resolved, AI_KNOWLEDGE_DEFAULT_FILE)).catch(() => undefined);
    if (directAiStat?.isFile()) {
      parts.push(`ai:${directAiStat.mtimeMs}:${directAiStat.size}`);
      return parts.join('|');
    }

    const remoteBoardStat = await stat(path.join(resolved, REMOTE_BOARD_STATE_FILE)).catch(() => undefined);
    const remoteBookmarksStat = await stat(path.join(resolved, REMOTE_BOOKMARKS_STATE_FILE)).catch(() => undefined);
    if (remoteBoardStat?.isFile() || remoteBookmarksStat?.isFile()) {
      if (remoteBoardStat?.isFile()) parts.push(`rb:${remoteBoardStat.mtimeMs}:${remoteBoardStat.size}`);
      if (remoteBookmarksStat?.isFile()) parts.push(`rbm:${remoteBookmarksStat.mtimeMs}:${remoteBookmarksStat.size}`);
      return parts.join('|');
    }

    // Obsidian Vault directory (with or without .dotmark-sync-state.json):
    // Recursively aggregate all `.md` (relPath, mtimeMs, size) with bounded concurrency so editing
    // any existing markdown file (e.g. adding `is_private: true`) always invalidates the cache.
    const vaultDir = await resolveVaultDir(resolved);
    const stateStat = await stat(path.join(vaultDir, OBSIDIAN_STATE_FILE)).catch(() => undefined);
    if (stateStat?.isFile()) {
      parts.push(`state:${stateStat.mtimeMs}:${stateStat.size}`);
    }

    const mdEntries = await collectObsidianMarkdownEntries(vaultDir);
    const mdStats = new Array(mdEntries.length);
    await runWithConcurrency(mdEntries, VAULT_SCAN_CONCURRENCY, async (entry, idx) => {
      const fStat = await stat(entry.fullPath).catch(() => undefined);
      mdStats[idx] = fStat ? `${entry.relPath}\0${fStat.mtimeMs}\0${fStat.size}\n` : `${entry.relPath}\0missing\n`;
    });
    const hash = createHash('sha256');
    for (const line of mdStats) hash.update(line);
    parts.push(`md:${mdEntries.length}:${hash.digest('hex')}`);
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
  let inFlightLoad = null;

  return {
    async getStore() {
      if (!dataPath) {
        throw new Error(
          'DATA_PATH_NOT_CONFIGURED: Set DOTMARK_DATA_PATH or pass --data <path/to/dotmark-ai-knowledge.json>. Export one from DotMark Settings -> AI & MCP Knowledge.',
        );
      }
      if (inFlightLoad) return inFlightLoad;

      const loadPromise = (async () => {
        let signature = '';
        let sigError = null;
        try {
          signature = await computeSourceSignature(dataPath);
        } catch (error) {
          sigError = error;
        }

        if (cachedStore) {
          if (signature && signature === cachedSignature) {
            return cachedStore;
          }
          // Keep cache valid on transient signature I/O error without permanently disabling caching.
          if (sigError && sigError.code !== 'ENOENT' && sigError.code !== 'ENOTDIR') {
            return cachedStore;
          }
        }

        const sanitized = await loadKnowledgeSource(dataPath, { excludeBoards, excludeFolders });
        const nextStore = createKnowledgeStore(sanitized);
        cachedStore = nextStore;
        if (signature) {
          cachedSignature = signature;
        } else {
          const postSig = await computeSourceSignature(dataPath).catch(() => '');
          if (postSig) cachedSignature = postSig;
        }
        return nextStore;
      })().finally(() => {
        if (inFlightLoad === loadPromise) inFlightLoad = null;
      });

      inFlightLoad = loadPromise;
      return loadPromise;
    },
  };
}
