import { webUrl } from '../db/library';
import type { BookmarkRootKey, LocalBookmarkEntry, LocalBookmarkImportInput } from './types';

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

interface HtmlFolderNode {
  name: string;
  folders: Map<string, HtmlFolderNode>;
  bookmarks: LocalBookmarkEntry[];
}

function insertIntoFolderTree(root: HtmlFolderNode, entry: LocalBookmarkEntry) {
  let cursor = root;
  for (const segment of entry.folderPath) {
    const cleaned = segment.trim();
    if (!cleaned) continue;
    const key = cleaned.toLocaleLowerCase();
    let child = cursor.folders.get(key);
    if (!child) {
      child = { name: cleaned, folders: new Map(), bookmarks: [] };
      cursor.folders.set(key, child);
    }
    cursor = child;
  }
  cursor.bookmarks.push(entry);
}

function emitFolder(lines: string[], node: HtmlFolderNode, depth: number) {
  const indent = '    '.repeat(depth);
  for (const folder of node.folders.values()) {
    const addedSec = Math.floor((folder.bookmarks[0]?.addedAt ?? Date.now()) / 1000);
    lines.push(`${indent}<DT><H3 ADD_DATE="${addedSec}" LAST_MODIFIED="${addedSec}">${escapeHtml(folder.name)}</H3>`);
    lines.push(`${indent}<DL><p>`);
    emitFolder(lines, folder, depth + 1);
    lines.push(`${indent}</DL><p>`);
  }
  for (const bookmark of node.bookmarks) {
    const addedSec = Math.floor(bookmark.addedAt / 1000);
    lines.push(`${indent}<DT><A HREF="${escapeHtml(bookmark.url)}" ADD_DATE="${addedSec}">${escapeHtml(bookmark.title)}</A>`);
  }
}

const ROOT_HEADER_CONFIG: Array<{ key: BookmarkRootKey; title: string; attrs?: string }> = [
  { key: 'bookmarks-bar', title: 'Bookmarks Bar', attrs: ' PERSONAL_TOOLBAR_FOLDER="true"' },
  { key: 'other', title: 'Other Bookmarks' },
  { key: 'mobile', title: 'Mobile Bookmarks' },
];

export function buildBookmarkHtml(bookmarks: LocalBookmarkEntry[]): string {
  const lines: string[] = [
    '<!DOCTYPE NETSCAPE-Bookmark-file-1>',
    '<!-- This is an automatically generated file. -->',
    '<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">',
    '<TITLE>DotMark Bookmarks</TITLE>',
    '<H1>DotMark Bookmarks</H1>',
    '<DL><p>',
  ];

  const hasExplicitRoots = bookmarks.some(entry => entry.rootFolder !== undefined);
  if (!hasExplicitRoots) {
    const root: HtmlFolderNode = { name: '', folders: new Map(), bookmarks: [] };
    for (const entry of bookmarks) insertIntoFolderTree(root, entry);
    emitFolder(lines, root, 1);
  } else {
    const buckets = new Map<BookmarkRootKey, HtmlFolderNode>([
      ['bookmarks-bar', { name: 'Bookmarks Bar', folders: new Map(), bookmarks: [] }],
      ['other', { name: 'Other Bookmarks', folders: new Map(), bookmarks: [] }],
      ['mobile', { name: 'Mobile Bookmarks', folders: new Map(), bookmarks: [] }],
    ]);
    for (const entry of bookmarks) {
      const rootKey: BookmarkRootKey = entry.rootFolder ?? 'other';
      insertIntoFolderTree(buckets.get(rootKey)!, entry);
    }
    for (const cfg of ROOT_HEADER_CONFIG) {
      const bucket = buckets.get(cfg.key)!;
      if (bucket.bookmarks.length === 0 && bucket.folders.size === 0) continue;
      const nowSec = Math.floor(Date.now() / 1000);
      lines.push(`    <DT><H3 ADD_DATE="${nowSec}" LAST_MODIFIED="${nowSec}"${cfg.attrs ?? ''}>${cfg.title}</H3>`);
      lines.push('    <DL><p>');
      emitFolder(lines, bucket, 2);
      lines.push('    </DL><p>');
    }
  }

  lines.push('</DL><p>');
  return `${lines.join('\n')}\n`;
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

export function parseBookmarkHtml(html: string): LocalBookmarkImportInput[] {
  if (!/<a\b|<h3\b|<dl\b/i.test(html)) throw new Error('INVALID_HTML');

  const entries: LocalBookmarkImportInput[] = [];
  const folderStack: Array<{ segment: string | null; root?: BookmarkRootKey }> = [];
  let pending: { segment: string | null; root?: BookmarkRootKey } = { segment: null };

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

  while ((match = tokenRegex.exec(html)) !== null) {
    const closing = Boolean(match[1]);
    const tag = match[2]!.toLowerCase();
    const attrs = match[3] ?? '';
    const trailing = match[4] ?? '';

    if (tag === 'dl') {
      if (closing) {
        if (folderStack.length > 0) folderStack.pop();
        pending = { segment: null };
      } else {
        folderStack.push(pending);
        pending = { segment: null };
      }
      continue;
    }

    if (closing) continue;

    if (tag === 'h3') {
      const label = decodeHtml(trailing.replace(/<[^>]*>/g, '')).trim();
      const atTopLevel = folderStack.length <= 1;
      const detectedRoot = label && atTopLevel ? detectRootContainer(label, attrs) : undefined;
      if (detectedRoot) {
        pending = { segment: null, root: detectedRoot };
      } else if (label && !(atTopLevel && WRAPPER_FOLDERS.has(label.toLocaleLowerCase()))) {
        pending = { segment: label };
      } else {
        pending = { segment: null };
      }
      continue;
    }

    if (tag === 'a') {
      const href = readAttribute(attrs, 'href');
      const valid = webUrl(href);
      if (!valid) continue;
      const title = decodeHtml(trailing.replace(/<[^>]*>/g, '')).trim() || valid.href;
      const addDateRaw = readAttribute(attrs, 'add_date');
      const addDateSec = addDateRaw ? Number.parseInt(addDateRaw, 10) : Number.NaN;
      const addedAt = Number.isFinite(addDateSec) && addDateSec > 0
        ? (addDateSec > 1e12 ? addDateSec : addDateSec * 1000)
        : undefined;
      const rootFolder = currentRootFolder();
      entries.push({
        url: valid.href,
        title,
        ...(rootFolder ? { rootFolder } : {}),
        folderPath: currentFolderPath(),
        addedAt,
      });
    }
  }

  return entries;
}
