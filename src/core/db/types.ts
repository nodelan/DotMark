import type { DiagnosticEvent } from '../diagnostics';

export type ReadState = 'unread' | 'reading' | 'read';
export type Theme = 'light' | 'dark' | 'system';
export const SUPPORTED_LANGUAGES = ['zh-CN', 'zh-TW', 'en', 'ja', 'es'] as const;
export type Language = (typeof SUPPORTED_LANGUAGES)[number];
export type LanguageSource = 'auto' | 'manual';

export function isSupportedLanguage(value: unknown): value is Language {
  return typeof value === 'string' && (SUPPORTED_LANGUAGES as readonly string[]).includes(value);
}

function readNavigatorLanguage(): string {
  const nav = globalThis.navigator;
  if (!nav) return '';
  if (typeof nav.language === 'string' && nav.language.trim()) return nav.language.trim();
  if (Array.isArray(nav.languages)) {
    for (const entry of nav.languages) {
      if (typeof entry === 'string' && entry.trim()) return entry.trim();
    }
  }
  return '';
}

function readChromeUiLanguage(): string {
  try {
    const value = typeof globalThis.chrome?.i18n?.getUILanguage === 'function'
      ? globalThis.chrome.i18n.getUILanguage()
      : '';
    return typeof value === 'string' ? value.trim() : '';
  } catch {
    return '';
  }
}

export function detectBrowserLanguage(raw?: string): Language {
  const tag = raw !== undefined
    ? (typeof raw === 'string' ? raw.trim() : '')
    : (readNavigatorLanguage() || readChromeUiLanguage());
  const parts = tag.toLowerCase().split(/[-_]/).filter(Boolean);
  const primary = parts[0];
  if (primary === 'zh') {
    const subtags = parts.slice(1);
    if (subtags.includes('hans')) return 'zh-CN';
    const isTraditional = subtags.some(part => part === 'hant' || part === 'tw' || part === 'hk' || part === 'mo');
    return isTraditional ? 'zh-TW' : 'zh-CN';
  }
  if (primary === 'ja') return 'ja';
  if (primary === 'es') return 'es';
  return 'en';
}
export type Sort = 'custom' | 'time' | 'name' | 'domain';

interface Entity { id: string; createdAt: number; updatedAt: number; deletedAt: number | null; fieldClock?: Record<string, string> }

export interface Project extends Entity {
  name: string; description: string; icon: string; pinned: boolean; sortOrder: number;
  coverItemIds: string[]; archivedAt: number | null; visibility: 'private' | 'public';
}

export interface BoardGroup extends Entity {
  projectId: string; name: string; sortOrder: number; collapsed: boolean;
}

export interface Item extends Entity {
  entryType: 'webpage' | 'quick_note' | 'voice_memo';
  url: string; canonicalKey: string; title: string; summary: string; siteName: string;
  coverUrl: string; faviconUrl: string; titleEdited: boolean; summaryEdited: boolean; coverEdited?: boolean;
  projectId: string | null; groupId?: string | null; inDashboard?: boolean; readState: ReadState; readAt: number | null;
  scrollY: number; sortOrder: number; savedAt: number; archivedAt: number | null;
  aiSuggestion: { projectId?: string; summary?: string } | null;
}

export interface NoteAnchor {
  blockId: string; point: string; exactQuote: string; textFragmentUrl: string;
  heading?: string; headingId?: string; prefix?: string; suffix?: string; imageUrl?: string;
}

export interface Note extends Entity {
  itemId: string; sourceUrl: string; handwrittenMd: string; aiSummaryMd: string;
  displayMode: 'text' | 'rich'; anchors: NoteAnchor[]; baseVersion?: string | null; conflictCopyMd?: string | null;
}

export interface Settings {
  id: 'preferences'; language: Language; languageSource?: LanguageSource; theme: Theme; defaultSort: Sort;
  askFolderOnSingle: boolean; askFolderOnBatch: boolean; autoMarkReading: boolean;
  archiveCleanDays?: 7 | 30 | 90; trashCleanDays: 7 | 30 | 90;
  readCleanupMode: 'manual' | 'auto'; readCleanDays: 30 | 90 | 180;
  aiFeatures: {
    autoClassify: 'manual' | 'auto'; summary: boolean; noteGen: boolean;
    organizeBookmarks: boolean; organizeBoard: boolean;
  };
  updatedAt?: number; fieldClock?: Record<string, string>;
}

export interface BookmarkMap {
  profileKey: string; itemId: string; chromeBookmarkId: string;
  targetFolderId: string; lastSyncedHash: string; updatedAt: number;
}

export interface AiLocalSecret {
  id: 'ai';
  provider: 'openai' | 'anthropic' | 'gemini';
  apiKey: string;
  baseUrl: string;
  model: string;
}
export interface WebDavLocalSecret {
  id: 'sync-webdav';
  endpoint: string;
  username: string;
  password: string;
  remoteDir: string;
  e2eePassphrase?: string;
}
export interface GitLocalSecret {
  id: 'sync-git';
  provider: 'github' | 'gitea' | 'gitlab';
  apiBaseUrl: string;
  owner: string;
  repo: string;
  branch: string;
  pathPrefix: string;
  token: string;
  e2eePassphrase?: string;
}
export type RemoteSyncSecret = WebDavLocalSecret | GitLocalSecret;
export interface PrivacyLockLocalSecret {
  id: 'privacy-lock-credential';
  saltB64: string;
  hashB64: string;
  iterations: number;
  updatedAt: number;
}
export type LocalSecret = AiLocalSecret | RemoteSyncSecret | PrivacyLockLocalSecret;
export interface LocalHandle { id: string; value: string | FileSystemDirectoryHandle }

export interface OutboxRecord {
  id: string; entity: 'projects' | 'boardGroups' | 'items' | 'notes' | 'settings'; entityId: string;
  opType?: 'upsert' | 'hard_delete'; changedAt: number; changes: Record<string, unknown>;
  fieldClocks?: Record<string, string>; baseVersion?: string | null;
}

export interface Diagnostic { id?: number; at: number; event: DiagnosticEvent; detail: string }
