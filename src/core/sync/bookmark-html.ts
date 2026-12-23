import { webUrl } from '../db/library';
import { escapeHtml, nullableFiniteTime } from './shared';
import type {
  BookmarkRootKey, BookmarkSnapshotFolderNode, BookmarkSnapshotNode, BookmarkTreeSnapshot,
  LocalBookmarkEntry, LocalBookmarkImportInput,
} from './types';

interface ParsedBookmarkHtml { entries: LocalBookmarkImportInput[]; tree: BookmarkTreeSnapshot; folderCount: number }

export const BOOKMARK_ROOT_KEYS: readonly BookmarkRootKey[] = ['bookmarks-bar', 'other', 'mobile'];
export const positiveTime = (value: unknown): number | undefined => nullableFiniteTime(value) ?? undefined;
export const normalizeBookmarkTitle = (title: unknown, fallbackUrl: string): string =>
  (typeof title === 'string' ? title.trim().slice(0, 500) : '') || fallbackUrl;
export const normalizeFolderSegment = (title: unknown): string =>
  typeof title === 'string' ? title.trim().slice(0, 60) : '';

const DECODE_MAP: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'" };

function decodeHtml(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|#39);/gi, (match, entity: string) => {
    const lower = entity.toLowerCase();
    if (lower in DECODE_MAP) return DECODE_MAP[lower]!;
    const hex = lower.startsWith('#x');
    const code = Number.parseInt(lower.slice(hex ? 2 : 1), hex ? 16 : 10);
    return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
  });
}

export const hasNodesInBookmarkTree = (tree: BookmarkTreeSnapshot | undefined): tree is BookmarkTreeSnapshot =>
  Boolean(tree?.roots && BOOKMARK_ROOT_KEYS.some(key => tree.roots[key]?.length));

function countFoldersInBookmarkTree(tree: BookmarkTreeSnapshot): number {
  const seen = new Set<string>();
  const walk = (rootKey: BookmarkRootKey, nodes: BookmarkSnapshotNode[] | undefined, prefix: string[]) => {
    for (const node of nodes ?? []) {
      if (node.kind !== 'folder') continue;
      const nextPath = [...prefix, node.title.toLocaleLowerCase()];
      seen.add(`${rootKey}\0${nextPath.join('\0')}`);
      walk(rootKey, node.children, nextPath);
    }
  };
  for (const key of BOOKMARK_ROOT_KEYS) walk(key, tree.roots[key], []);
  return seen.size;
}

function computeFirstAddedAt(
  nodes: BookmarkSnapshotNode[],
  memo: WeakMap<BookmarkSnapshotFolderNode, number>,
): number {
  for (const node of nodes) {
    const direct = positiveTime(node.addedAt);
    if (direct) return direct;
    if (node.kind === 'folder') {
      let cached = memo.get(node);
      if (cached === undefined) {
        cached = computeFirstAddedAt(node.children, memo);
        memo.set(node, cached);
      }
      if (cached > 0) return cached;
    }
  }
  return 0;
}

function firstAddedAt(
  nodes: BookmarkSnapshotNode[],
  fallback: number,
  memo: WeakMap<BookmarkSnapshotFolderNode, number>,
): number {
  const found = computeFirstAddedAt(nodes, memo);
  return found > 0 ? found : fallback;
}

function emitNodes(
  lines: string[],
  nodes: BookmarkSnapshotNode[],
  depth: number,
  nowMs: number,
  memo: WeakMap<BookmarkSnapshotFolderNode, number>,
) {
  const indent = '    '.repeat(depth);
  for (const node of nodes) {
    if (node.kind === 'folder') {
      let folderMs = positiveTime(node.addedAt);
      if (!folderMs) {
        let cached = memo.get(node);
        if (cached === undefined) {
          cached = computeFirstAddedAt(node.children, memo);
          memo.set(node, cached);
        }
        folderMs = cached > 0 ? cached : nowMs;
      }
      const sec = Math.floor(folderMs / 1000);
      lines.push(`${indent}<DT><H3 ADD_DATE="${sec}" LAST_MODIFIED="${sec}">${escapeHtml(node.title)}</H3>`, `${indent}<DL><p>`);
      emitNodes(lines, node.children, depth + 1, nowMs, memo);
      lines.push(`${indent}</DL><p>`);
      continue;
    }
    const sec = Math.floor((positiveTime(node.addedAt) ?? nowMs) / 1000);
    lines.push(`${indent}<DT><A HREF="${escapeHtml(node.url)}" ADD_DATE="${sec}">${escapeHtml(node.title)}</A>`);
  }
}

interface OrderedFolderBuilder { folderByKey: Map<string, OrderedFolderBuilder>; children: BookmarkSnapshotNode[] }

export function buildBookmarkTreeFromEntries(bookmarks: LocalBookmarkEntry[]): BookmarkTreeSnapshot {
  const make = (): OrderedFolderBuilder => ({ folderByKey: new Map(), children: [] });
  const buckets: Record<BookmarkRootKey, OrderedFolderBuilder> = { 'bookmarks-bar': make(), other: make(), mobile: make() };
  for (const entry of bookmarks) {
    let cursor = buckets[entry.rootFolder ?? 'other'];
    for (const segment of entry.folderPath) {
      const cleaned = segment.trim();
      if (!cleaned) continue;
      const key = cleaned.toLocaleLowerCase();
      let next = cursor.folderByKey.get(key);
      if (!next) {
        next = make();
        cursor.folderByKey.set(key, next);
        cursor.children.push({ kind: 'folder', title: cleaned, addedAt: entry.addedAt, children: next.children });
      }
      cursor = next;
    }
    cursor.children.push({ kind: 'bookmark', title: entry.title, url: entry.url, addedAt: entry.addedAt });
  }
  const roots: Partial<Record<BookmarkRootKey, BookmarkSnapshotNode[]>> = {};
  for (const key of BOOKMARK_ROOT_KEYS) if (buckets[key].children.length) roots[key] = buckets[key].children;
  return { roots };
}

// Chrome-compatible Netscape Bookmark HTML 1.0 writer: Bookmarks Bar uses PERSONAL_TOOLBAR_FOLDER="true",
// and Other Bookmarks children sit directly inside outer <DL><p> so Chrome re-import avoids extra nesting.
export function buildBookmarkHtmlFromTree(tree: BookmarkTreeSnapshot, nowMs = Date.now()): string {
  const lines = [
    '<!DOCTYPE NETSCAPE-Bookmark-file-1>',
    '<!-- This is an automatically generated file.', '     It will be read and overwritten.', '     DO NOT EDIT! -->',
    '<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">',
    '<TITLE>Bookmarks</TITLE>', '<H1>Bookmarks</H1>', '<DL><p>',
  ];
  const memo = new WeakMap<BookmarkSnapshotFolderNode, number>();
  const emitRoot = (nodes: BookmarkSnapshotNode[] | undefined, title: string, extraAttr = '') => {
    if (!nodes?.length) return;
    const sec = Math.floor(firstAddedAt(nodes, nowMs, memo) / 1000);
    lines.push(`    <DT><H3 ADD_DATE="${sec}" LAST_MODIFIED="${sec}"${extraAttr}>${title}</H3>`, '    <DL><p>');
    emitNodes(lines, nodes, 2, nowMs, memo);
    lines.push('    </DL><p>');
  };
  emitRoot(tree.roots['bookmarks-bar'], 'Bookmarks Bar', ' PERSONAL_TOOLBAR_FOLDER="true"');
  if (tree.roots.other?.length) emitNodes(lines, tree.roots.other, 1, nowMs, memo);
  emitRoot(tree.roots.mobile, 'Mobile Bookmarks');
  lines.push('</DL><p>');
  return `${lines.join('\n')}\n`;
}

export const buildBookmarkHtml = (bookmarks: LocalBookmarkEntry[], structure?: BookmarkTreeSnapshot): string =>
  buildBookmarkHtmlFromTree(hasNodesInBookmarkTree(structure) ? structure : buildBookmarkTreeFromEntries(bookmarks));

const ROOT_LABELS: Record<string, BookmarkRootKey> = {
  'bookmarks bar': 'bookmarks-bar', 'bookmarks toolbar': 'bookmarks-bar', 'favorites bar': 'bookmarks-bar',
  '书签栏': 'bookmarks-bar', '收藏夹栏': 'bookmarks-bar', '書籤列': 'bookmarks-bar',
  'ブックマーク バー': 'bookmarks-bar', 'ブックマークバー': 'bookmarks-bar', 'お気に入りバー': 'bookmarks-bar',
  'barra de marcadores': 'bookmarks-bar', 'barra de favoritos': 'bookmarks-bar',
  'other bookmarks': 'other', '其他书签': 'other', '其他書籤': 'other',
  'その他のブックマーク': 'other', 'その他のお気に入り': 'other',
  'otros marcadores': 'other', 'otros favoritos': 'other',
  'mobile bookmarks': 'mobile', '移动设备书签': 'mobile', '行動裝置書籤': 'mobile',
  'モバイルのブックマーク': 'mobile', 'モバイル ブックマーク': 'mobile',
  'marcadores de móviles': 'mobile', 'marcadores móviles': 'mobile', 'favoritos móviles': 'mobile',
};
const WRAPPER_FOLDERS = new Set(['bookmarks', 'bookmarks menu', 'favorites', 'dotmark', 'dotmark bookmarks', '书签', '收藏夹', '書籤']);

const ATTR_HREF_RE = /(?:^|\s)href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;
const ATTR_ADD_DATE_RE = /(?:^|\s)add_date\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;
const ATTR_PERSONAL_TOOLBAR_RE = /(?:^|\s)personal_toolbar_folder\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;
const ICON_DATA_ATTR_RE = /\sicon\s*=\s*(?:"data:[^"]*"|'data:[^']*')/gi;

function readAttr(attrs: string, regex: RegExp): string | undefined {
  const m = regex.exec(attrs);
  const raw = m?.[1] ?? m?.[2] ?? m?.[3];
  return raw !== undefined ? decodeHtml(raw) : undefined;
}

function parseTimestampAttr(raw: string | undefined): number | undefined {
  const parsed = raw ? Number.parseInt(raw, 10) : Number.NaN;
  return Number.isFinite(parsed) && parsed > 0 ? (parsed > 1e12 ? parsed : parsed * 1000) : undefined;
}

type PendingHeader = { kind: 'none' | 'wrapper' } | { kind: 'root'; root: BookmarkRootKey } | { kind: 'folder'; title: string; addedAt?: number };

export function parseBookmarkHtmlTree(html: string): ParsedBookmarkHtml {
  const cleanedHtml = html.replace(/<!--[\s\S]*?-->/g, '').replace(ICON_DATA_ATTR_RE, '');
  if (!/<a\b|<h3\b|<dl\b/i.test(cleanedHtml)) throw new Error('INVALID_HTML');

  const entries: LocalBookmarkImportInput[] = [];
  const implicitTopChildren: BookmarkSnapshotNode[] = [];
  const explicitRoots: Record<BookmarkRootKey, BookmarkSnapshotNode[]> = { 'bookmarks-bar': [], other: [], mobile: [] };
  let hasExplicitRoot = false;
  const folderStack: Array<{
    segment: string | null;
    root?: BookmarkRootKey;
    inheritedRoot?: BookmarkRootKey;
    path: string[];
    children: BookmarkSnapshotNode[];
  }> = [];
  let pending: PendingHeader = { kind: 'none' };

  const topFrame = () => folderStack[folderStack.length - 1];
  const currentChildren = () => topFrame()?.children ?? implicitTopChildren;
  const stripText = (raw: string) => decodeHtml(raw.replace(/<[^>]*>/g, '')).trim();
  const tokenRegex = /<(\/)?(dl|h3|a)\b([^>]*)>([\s\S]*?)(?=<\/?(?:dl|h3|a|dt|p|dd)\b|$)/gi;

  for (let match = tokenRegex.exec(cleanedHtml); match; match = tokenRegex.exec(cleanedHtml)) {
    const closing = Boolean(match[1]);
    const tag = match[2]!.toLowerCase();
    const attrs = match[3] ?? '';
    const trailing = match[4] ?? '';

    if (tag === 'dl') {
      if (closing) folderStack.pop();
      else if (pending.kind === 'root') {
        folderStack.push({
          segment: null, root: pending.root, inheritedRoot: pending.root, path: [], children: explicitRoots[pending.root],
        });
      } else if (pending.kind === 'folder') {
        const parent = topFrame();
        const folderNode: BookmarkSnapshotFolderNode = { kind: 'folder', title: pending.title, ...(pending.addedAt ? { addedAt: pending.addedAt } : {}), children: [] };
        (parent?.children ?? implicitTopChildren).push(folderNode);
        folderStack.push({
          segment: pending.title,
          inheritedRoot: parent?.inheritedRoot,
          path: parent ? [...parent.path, pending.title] : [pending.title],
          children: folderNode.children,
        });
      } else {
        const parent = topFrame();
        folderStack.push({
          segment: null,
          inheritedRoot: parent?.inheritedRoot,
          path: parent ? parent.path : [],
          children: parent?.children ?? implicitTopChildren,
        });
      }
      pending = { kind: 'none' };
      continue;
    }
    if (closing) continue;

    if (tag === 'h3') {
      const label = stripText(trailing);
      const parent = topFrame();
      const atTopLevel = !parent || (parent.path.length === 0 && !parent.inheritedRoot);
      const detectedRoot = label && atTopLevel
        ? (readAttr(attrs, ATTR_PERSONAL_TOOLBAR_RE)?.toLowerCase() === 'true' ? 'bookmarks-bar' : ROOT_LABELS[label.toLocaleLowerCase()])
        : undefined;
      const isDocumentWrapper = atTopLevel && !hasExplicitRoot && implicitTopChildren.length === 0 && entries.length === 0
        && WRAPPER_FOLDERS.has(label.toLocaleLowerCase());
      if (detectedRoot) { hasExplicitRoot = true; pending = { kind: 'root', root: detectedRoot }; }
      else if (label && !isDocumentWrapper) {
        const addedAt = parseTimestampAttr(readAttr(attrs, ATTR_ADD_DATE_RE));
        pending = { kind: 'folder', title: label.slice(0, 60), ...(addedAt ? { addedAt } : {}) };
      } else {
        pending = { kind: 'wrapper' };
      }
      continue;
    }

    pending = { kind: 'none' };
    const valid = webUrl(readAttr(attrs, ATTR_HREF_RE));
    if (!valid) continue;
    const title = normalizeBookmarkTitle(stripText(trailing), valid.href);
    const addedAt = parseTimestampAttr(readAttr(attrs, ATTR_ADD_DATE_RE));
    const frame = topFrame();
    const rootFolder = frame?.inheritedRoot;
    currentChildren().push({ kind: 'bookmark', title, url: valid.href, ...(addedAt ? { addedAt } : {}) });
    entries.push({
      url: valid.href, title, ...(rootFolder ? { rootFolder } : {}),
      folderPath: frame ? [...frame.path] : [], addedAt,
    });
  }

  if (hasExplicitRoot) for (const entry of entries) if (!entry.rootFolder) entry.rootFolder = 'other';
  const roots: Partial<Record<BookmarkRootKey, BookmarkSnapshotNode[]>> = {};
  if (explicitRoots['bookmarks-bar'].length) roots['bookmarks-bar'] = explicitRoots['bookmarks-bar'];
  const combinedOther = [...explicitRoots.other, ...implicitTopChildren];
  if (combinedOther.length) roots.other = combinedOther;
  if (explicitRoots.mobile.length) roots.mobile = explicitRoots.mobile;
  const tree: BookmarkTreeSnapshot = { roots };
  return { entries, tree, folderCount: countFoldersInBookmarkTree(tree) };
}

export const parseBookmarkHtml = (html: string): LocalBookmarkImportInput[] => parseBookmarkHtmlTree(html).entries;
