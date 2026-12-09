import { parseBookmarkHtml, parseDotMarkJson } from '../core/sync/transfer';

export const DOWNLOAD_REVOKE_DELAY_MS = 60_000;

export type SettingsFeedback = { kind: 'ok' | 'error'; text: string };

export interface BookmarkHtmlPreview {
  bookmarkCount: number;
  folderCount: number;
}

export interface DotMarkJsonPreview {
  projectCount: number;
  itemCount: number;
  noteCount: number;
  hasPreferences: boolean;
}

export function dateStamp(): string {
  return new Date().toISOString().slice(0, 10);
}

export function dateTimeStamp(now = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;
}

export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.style.display = 'none';
  document.body?.appendChild(link);
  try {
    link.click();
  } finally {
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), DOWNLOAD_REVOKE_DELAY_MS);
  }
}

export function downloadTextFile(content: string, mimeType: string, filename: string): void {
  downloadBlob(new Blob([content], { type: mimeType }), filename);
}

export function previewBookmarkHtmlFile(html: string): BookmarkHtmlPreview {
  const entries = parseBookmarkHtml(html);
  const folders = new Set<string>();
  for (const entry of entries) {
    if (entry.folderPath && entry.folderPath.length > 0) {
      folders.add(`${entry.rootFolder ?? ''}\0${entry.folderPath.map(segment => segment.toLocaleLowerCase()).join('\0')}`);
    }
  }
  return {
    bookmarkCount: entries.length,
    folderCount: folders.size,
  };
}

export function previewDotMarkJsonFile(raw: string): DotMarkJsonPreview {
  const parsed = parseDotMarkJson(raw);
  return {
    projectCount: parsed.projects.length,
    itemCount: parsed.items.length,
    noteCount: parsed.notes?.length ?? 0,
    hasPreferences: Boolean(parsed.settings),
  };
}
