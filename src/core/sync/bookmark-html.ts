import { webUrl } from '../db/library';
import type {
  BookmarkRootKey, BookmarkSnapshotFolderNode, BookmarkSnapshotNode, BookmarkTreeSnapshot,
  LocalBookmarkEntry, LocalBookmarkImportInput,
} from './types';

export interface ParsedBookmarkHtml {
  entries: LocalBookmarkImportInput[];
  tree: BookmarkTreeSnapshot;
  folderCount: number;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function decodeHtml(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|#39);/gi, (match, entity: string) => {
    const lower = entity.toLowerCase();
    if (lower === 'amp') return '&';
    if (lower === 'lt') return '<';
    if (lower === 'gt') return '>';
    if (lower === 'quot') return '"';
    if (lower === 'apos' || lower === '#39') return "'";
    if (lower.startsWith('#x')) {
      const code = Number.parseInt(lower.slice(2), 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    if (lower.startsWith('#')) {
      const code = Number.parseInt(lower.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    return match;
  });
}

export function hasNodesInBookmarkTree(tree: BookmarkTreeSnapshot | undefined): tree is BookmarkTreeSnapshot {
  if (!tree || typeof tree !== 'object' || !tree.roots) return false;
  return Boolean(
    tree.roots['bookmarks-bar']?.length
    || tree.roots.other?.length
    || tree.roots.mobile?.length,
  );
}

export function countFoldersInBookmarkTree(tree: BookmarkTreeSnapshot): number {
  const seen = new Set<string>();
  function walk(rootKey: BookmarkRootKey, nodes: BookmarkSnapshotNode[] | undefined, prefix: string[]) {
    if (!nodes) return;
    for (const node of nodes) {
      if (node.kind === 'folder') {
        const nextPath = [...prefix, node.title.toLocaleLowerCase()];
        seen.add(`${rootKey}\0${nextPath.join('\0')}`);
        walk(rootKey, node.children, nextPath);
      }
    }
  }
  walk('bookmarks-bar', tree.roots['bookmarks-bar'], []);
  walk('other', tree.roots.other, []);
  walk('mobile', tree.roots.mobile, []);
  return seen.size;
}

function earliestAddedAt(nodes: BookmarkSnapshotNode[], fallback: number): number {
  for (const node of nodes) {
    if (node.addedAt && Number.isFinite(node.addedAt) && node.addedAt > 0) return node.addedAt;
    if (node.kind === 'folder') {
      const nested = earliestAddedAt(node.children, 0);
      if (nested > 0) return nested;
    }
  }
  return fallback;
}

function emitNodes(lines: string[], nodes: BookmarkSnapshotNode[], depth: number, nowMs: number) {
  const indent = '    '.repeat(depth);
  for (const node of nodes) {
    if (node.kind === 'folder') {
      const folderTime = node.addedAt && Number.isFinite(node.addedAt) && node.addedAt > 0
        ? node.addedAt
        : earliestAddedAt(node.children, nowMs);
      const sec = Math.floor(folderTime / 1000);
      lines.push(`${indent}<DT><H3 ADD_DATE="${sec}" LAST_MODIFIED="${sec}">${escapeHtml(node.title)}</H3>`);
      lines.push(`${indent}<DL><p>`);
      emitNodes(lines, node.children, depth + 1, nowMs);
      lines.push(`${indent}</DL><p>`);
      continue;
    }
    const addedSec = Math.floor((node.addedAt && Number.isFinite(node.addedAt) && node.addedAt > 0 ? node.addedAt : nowMs) / 1000);
    lines.push(`${indent}<DT><A HREF="${escapeHtml(node.url)}" ADD_DATE="${addedSec}">${escapeHtml(node.title)}</A>`);
  }
}

interface OrderedFolderBuilder {
  folderByKey: Map<string, { node: BookmarkSnapshotFolderNode; builder: OrderedFolderBuilder }>;
  children: BookmarkSnapshotNode[];
}

function createOrderedFolderBuilder(): OrderedFolderBuilder {
  return { folderByKey: new Map(), children: [] };
}

function insertIntoOrderedTree(root: OrderedFolderBuilder, entry: LocalBookmarkEntry) {
  let cursor = root;
  for (const segment of entry.folderPath) {
    const cleaned = segment.trim();
    if (!cleaned) continue;
    const key = cleaned.toLocaleLowerCase();
    let child = cursor.folderByKey.get(key);
    if (!child) {
      const folderNode: BookmarkSnapshotFolderNode = {
        kind: 'folder',
        title: cleaned,
        addedAt: entry.addedAt,
        children: [],
      };
      const builder = createOrderedFolderBuilder();
      child = { node: folderNode, builder };
      cursor.folderByKey.set(key, child);
      cursor.children.push(folderNode);
    }
    cursor = child.builder;
    // Keep folderNode.children aligned with builder.children
    child.node.children = cursor.children;
  }
  cursor.children.push({
    kind: 'bookmark',
    title: entry.title,
    url: entry.url,
    addedAt: entry.addedAt,
  });
}

export function buildBookmarkTreeFromEntries(bookmarks: LocalBookmarkEntry[]): BookmarkTreeSnapshot {
  const buckets: Record<BookmarkRootKey, OrderedFolderBuilder> = {
    'bookmarks-bar': createOrderedFolderBuilder(),
    other: createOrderedFolderBuilder(),
    mobile: createOrderedFolderBuilder(),
  };

  for (const entry of bookmarks) {
    const rootKey: BookmarkRootKey = entry.rootFolder ?? 'other';
    insertIntoOrderedTree(buckets[rootKey], entry);
  }

  const roots: Partial<Record<BookmarkRootKey, BookmarkSnapshotNode[]>> = {};
  if (buckets['bookmarks-bar'].children.length > 0) roots['bookmarks-bar'] = buckets['bookmarks-bar'].children;
  if (buckets.other.children.length > 0) roots.other = buckets.other.children;
  if (buckets.mobile.children.length > 0) roots.mobile = buckets.mobile.children;
  return { roots };
}

// Chrome-compatible Netscape Bookmark HTML 1.0 writer:
// - Bookmarks Bar is emitted with PERSONAL_TOOLBAR_FOLDER="true".
// - Other Bookmarks children are emitted directly inside the outer <DL><p> (exact Chrome bookmark_html_writer convention)
//   so importing back into Chrome never creates an extra nested "Other Bookmarks" subfolder.
// - Mobile Bookmarks (when present) is emitted as a top-level "Mobile Bookmarks" folder.
// - Interleaved order of folders and links plus empty folders are preserved at every depth.
export function buildBookmarkHtmlFromTree(tree: BookmarkTreeSnapshot, nowMs = Date.now()): string {
  const lines: string[] = [
    '<!DOCTYPE NETSCAPE-Bookmark-file-1>',
    '<!-- This is an automatically generated file.',
    '     It will be read and overwritten.',
    '     DO NOT EDIT! -->',
    '<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">',
    '<TITLE>Bookmarks</TITLE>',
    '<H1>Bookmarks</H1>',
    '<DL><p>',
  ];

  const barNodes = tree.roots['bookmarks-bar'];
  if (barNodes && barNodes.length > 0) {
    const sec = Math.floor(earliestAddedAt(barNodes, nowMs) / 1000);
    lines.push(`    <DT><H3 ADD_DATE="${sec}" LAST_MODIFIED="${sec}" PERSONAL_TOOLBAR_FOLDER="true">Bookmarks Bar</H3>`);
    lines.push('    <DL><p>');
    emitNodes(lines, barNodes, 2, nowMs);
    lines.push('    </DL><p>');
  }

  const otherNodes = tree.roots.other;
  if (otherNodes && otherNodes.length > 0) {
    emitNodes(lines, otherNodes, 1, nowMs);
  }

  const mobileNodes = tree.roots.mobile;
  if (mobileNodes && mobileNodes.length > 0) {
    const sec = Math.floor(earliestAddedAt(mobileNodes, nowMs) / 1000);
    lines.push(`    <DT><H3 ADD_DATE="${sec}" LAST_MODIFIED="${sec}">Mobile Bookmarks</H3>`);
    lines.push('    <DL><p>');
    emitNodes(lines, mobileNodes, 2, nowMs);
    lines.push('    </DL><p>');
  }

  lines.push('</DL><p>');
  return `${lines.join('\n')}\n`;
}

export function buildBookmarkHtml(bookmarks: LocalBookmarkEntry[], structure?: BookmarkTreeSnapshot): string {
  if (hasNodesInBookmarkTree(structure)) {
    return buildBookmarkHtmlFromTree(structure);
  }
  return buildBookmarkHtmlFromTree(buildBookmarkTreeFromEntries(bookmarks));
}

const BOOKMARKS_BAR_LABELS = new Set([
  'bookmarks bar',
  'bookmarks toolbar',
  'favorites bar',
  '书签栏',
  '收藏夹栏',
  '書籤列',
]);

const OTHER_BOOKMARKS_LABELS = new Set([
  'other bookmarks',
  '其他书签',
  '其他書籤',
]);

const MOBILE_BOOKMARKS_LABELS = new Set([
  'mobile bookmarks',
  '移动设备书签',
  '行動裝置書籤',
]);

const WRAPPER_FOLDERS = new Set([
  'bookmarks',
  'bookmarks menu',
  'favorites',
  'dotmark',
  'dotmark bookmarks',
  '书签',
  '收藏夹',
  '書籤',
]);

function readAttribute(attrs: string, name: string): string | undefined {
  const pattern = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i');
  const match = pattern.exec(attrs);
  const raw = match?.[1] ?? match?.[2] ?? match?.[3];
  return raw !== undefined ? decodeHtml(raw) : undefined;
}

function detectRootContainer(label: string, attrs: string): BookmarkRootKey | undefined {
  if (readAttribute(attrs, 'personal_toolbar_folder')?.toLowerCase() === 'true') {
    return 'bookmarks-bar';
  }
  const lower = label.toLocaleLowerCase();
  if (BOOKMARKS_BAR_LABELS.has(lower)) return 'bookmarks-bar';
  if (OTHER_BOOKMARKS_LABELS.has(lower)) return 'other';
  if (MOBILE_BOOKMARKS_LABELS.has(lower)) return 'mobile';
  return undefined;
}

function parseTimestampAttr(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return undefined;
  return parsed > 1e12 ? parsed : parsed * 1000;
}

type PendingHeader =
  | { kind: 'none' }
  | { kind: 'root'; root: BookmarkRootKey }
  | { kind: 'wrapper' }
  | { kind: 'folder'; title: string; addedAt?: number };

interface ParseFrame {
  segment: string | null;
  root?: BookmarkRootKey;
  children: BookmarkSnapshotNode[];
}

export function parseBookmarkHtmlTree(html: string): ParsedBookmarkHtml {
  const cleanedHtml = html.replace(/<!--[\s\S]*?-->/g, '');
  if (!/<a\b|<h3\b|<dl\b/i.test(cleanedHtml)) throw new Error('INVALID_HTML');

  const entries: LocalBookmarkImportInput[] = [];
  const implicitTopChildren: BookmarkSnapshotNode[] = [];
  const explicitRoots: Record<BookmarkRootKey, BookmarkSnapshotNode[]> = {
    'bookmarks-bar': [],
    other: [],
    mobile: [],
  };
  let hasExplicitRoot = false;

  const folderStack: ParseFrame[] = [];
  let pending: PendingHeader = { kind: 'none' };

  const tokenRegex = /<(\/)?(dl|h3|a)\b([^>]*)>([\s\S]*?)(?=<\/?(?:dl|h3|a|dt|p|dd)\b|$)/gi;
  let match: RegExpExecArray | null;

  function currentFolderPath(): string[] {
    return folderStack
      .map(frame => frame.segment)
      .filter((segment): segment is string => Boolean(segment));
  }

  function currentRootFolder(): BookmarkRootKey | undefined {
    for (let i = folderStack.length - 1; i >= 0; i--) {
      if (folderStack[i]?.root) return folderStack[i]!.root;
    }
    return undefined;
  }

  function currentChildren(): BookmarkSnapshotNode[] {
    return folderStack[folderStack.length - 1]?.children ?? implicitTopChildren;
  }

  while ((match = tokenRegex.exec(cleanedHtml)) !== null) {
    const closing = Boolean(match[1]);
    const tag = match[2]!.toLowerCase();
    const attrs = match[3] ?? '';
    const trailing = match[4] ?? '';

    if (tag === 'dl') {
      if (closing) {
        if (folderStack.length > 0) folderStack.pop();
        pending = { kind: 'none' };
      } else {
        if (pending.kind === 'root') {
          folderStack.push({ segment: null, root: pending.root, children: explicitRoots[pending.root] });
        } else if (pending.kind === 'folder') {
          const folderNode: BookmarkSnapshotFolderNode = {
            kind: 'folder',
            title: pending.title,
            ...(pending.addedAt ? { addedAt: pending.addedAt } : {}),
            children: [],
          };
          currentChildren().push(folderNode);
          folderStack.push({ segment: pending.title, children: folderNode.children });
        } else {
          folderStack.push({ segment: null, children: currentChildren() });
        }
        pending = { kind: 'none' };
      }
      continue;
    }

    if (closing) continue;

    if (tag === 'h3') {
      const label = decodeHtml(trailing.replace(/<[^>]*>/g, '')).trim();
      const atTopLevel = folderStack.every(frame => frame.segment === null && !frame.root);
      const detectedRoot = label && atTopLevel ? detectRootContainer(label, attrs) : undefined;
      if (detectedRoot) {
        hasExplicitRoot = true;
        pending = { kind: 'root', root: detectedRoot };
      } else if (label && !(atTopLevel && WRAPPER_FOLDERS.has(label.toLocaleLowerCase()))) {
        const addedAt = parseTimestampAttr(readAttribute(attrs, 'add_date'));
        pending = { kind: 'folder', title: label.slice(0, 60), ...(addedAt ? { addedAt } : {}) };
      } else {
        pending = { kind: 'wrapper' };
      }
      continue;
    }

    if (tag === 'a') {
      pending = { kind: 'none' };
      const href = readAttribute(attrs, 'href');
      const valid = webUrl(href);
      if (!valid) continue;
      const title = decodeHtml(trailing.replace(/<[^>]*>/g, '')).trim().slice(0, 500) || valid.href;
      const addedAt = parseTimestampAttr(readAttribute(attrs, 'add_date'));
      const rootFolder = currentRootFolder();
      currentChildren().push({
        kind: 'bookmark',
        title,
        url: valid.href,
        ...(addedAt ? { addedAt } : {}),
      });
      entries.push({
        url: valid.href,
        title,
        ...(rootFolder ? { rootFolder } : {}),
        folderPath: currentFolderPath(),
        addedAt,
      });
    }
  }

  // In Chrome's native Netscape HTML export, "Other Bookmarks" items appear directly under outer <DL><p>
  // alongside the PERSONAL_TOOLBAR_FOLDER="true" Bookmarks Bar. When an explicit root exists in the file,
  // tag those top-level entries as 'other' so restore places them accurately under Other Bookmarks.
  if (hasExplicitRoot) {
    for (const entry of entries) {
      if (!entry.rootFolder) entry.rootFolder = 'other';
    }
  }

  const roots: Partial<Record<BookmarkRootKey, BookmarkSnapshotNode[]>> = {};
  if (explicitRoots['bookmarks-bar'].length > 0) {
    roots['bookmarks-bar'] = explicitRoots['bookmarks-bar'];
  }
  const combinedOther = [...explicitRoots.other, ...implicitTopChildren];
  if (combinedOther.length > 0) {
    roots.other = combinedOther;
  }
  if (explicitRoots.mobile.length > 0) {
    roots.mobile = explicitRoots.mobile;
  }

  const tree: BookmarkTreeSnapshot = { roots };
  return {
    entries,
    tree,
    folderCount: countFoldersInBookmarkTree(tree),
  };
}

export function parseBookmarkHtml(html: string): LocalBookmarkImportInput[] {
  return parseBookmarkHtmlTree(html).entries;
}
