import type { Language, LocalSecret, NoteAnchor } from '../db/types';
import type { extractPageBlocks } from '../lateron/anchors';
import { asRecord, webUrl } from '../sync/shared';

export type PageBlock = ReturnType<typeof extractPageBlocks>[number];

export type AiProviderKind = LocalSecret['provider'];
export type AiConfig = Omit<LocalSecret, 'id'>;

export type AiErrorCode =
  | 'AI_NOT_CONFIGURED'
  | 'AI_FEATURE_DISABLED'
  | 'AI_PERMISSION_DENIED'
  | 'AI_AUTH_FAILED'
  | 'AI_RATE_LIMITED'
  | 'AI_NETWORK_ERROR'
  | 'AI_INVALID_RESPONSE'
  | 'AI_UNAVAILABLE'
  | 'AI_TIMEOUT';

export class AiError extends Error {
  readonly code: AiErrorCode;

  constructor(code: AiErrorCode, message?: string) {
    super(message || code);
    this.name = 'AiError';
    this.code = code;
  }
}

export interface AiChatMessage {
  role: 'system' | 'user';
  content: string;
}

export interface AiCompletionRequest {
  messages: AiChatMessage[];
  jsonMode?: boolean;
  maxTokens?: number;
  temperature?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface AiProvider {
  readonly kind: AiProviderKind;
  complete(request: AiCompletionRequest): Promise<string>;
  testConnection(): Promise<{ ok: boolean; detail?: string }>;
}

export interface AiSummaryInput {
  title: string;
  url: string;
  summary?: string;
  blocks?: PageBlock[];
  language: Language;
}

export interface AiSummaryResult {
  summary: string;
}

export interface AiClassifyInput {
  title: string;
  url: string;
  summary?: string;
  projects: Array<{ id: string; name: string; description?: string }>;
  language: Language;
}

export interface AiClassifyResult {
  projectId: string | null;
  projectName?: string;
  reason?: string;
}

export interface AiNoteGenInput {
  pageUrl: string;
  title: string;
  blocks: PageBlock[];
  language: Language;
}

export interface AiNoteGenResult {
  aiSummaryMd: string;
  anchors: NoteAnchor[];
  verifiedCount: number;
  droppedCount: number;
}

export interface AiOrganizeBoardItemInput {
  id: string;
  title: string;
  url: string;
  summary: string;
  projectId: string | null;
}

export interface AiOrganizeBoardInput {
  items: AiOrganizeBoardItemInput[];
  projects: Array<{ id: string; name: string; description?: string }>;
  language: Language;
}

export interface AiOrganizeBoardMove {
  itemId: string;
  title: string;
  url: string;
  fromProjectId: string | null;
  toProjectId: string | null;
  toProjectName: string;
  reason: string;
  createProject?: boolean;
}

export interface AiOrganizeBoardPlan {
  moves: AiOrganizeBoardMove[];
  newProjects: string[];
}

export interface AiOrganizeBookmarkInput {
  id: string;
  title: string;
  url: string;
  parentId: string;
  folderPath: string;
}

export interface AiOrganizeBookmarkFolderInput {
  id: string;
  title: string;
  path: string;
}

export interface AiOrganizeBookmarkPlanInput {
  bookmarks: AiOrganizeBookmarkInput[];
  folders: AiOrganizeBookmarkFolderInput[];
  language: Language;
}

export interface AiOrganizeBookmarkMove {
  bookmarkId: string;
  title: string;
  url: string;
  fromParentId: string;
  fromFolderPath: string;
  toFolderName: string;
  toFolderId?: string;
  reason: string;
  createFolder?: boolean;
}

export interface AiOrganizeBookmarkPlan {
  moves: AiOrganizeBookmarkMove[];
  newFolders: string[];
}

export const DEFAULT_AI_TIMEOUT_MS = 25_000;

export function normalizeBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '');
}

export function isLocalhostUrl(url: string): boolean {
  const parsed = webUrl(url);
  if (!parsed) return false;
  const host = parsed.hostname.toLowerCase();
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1';
}

async function extractHttpErrorDetail(response: Response): Promise<string> {
  const fallback = `HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}`;
  try {
    const raw = (await response.text()).trim();
    if (!raw) return fallback;
    try {
      const parsed = asRecord(JSON.parse(raw));
      const nested = asRecord(parsed?.error);
      const message = typeof nested?.message === 'string'
        ? nested.message
        : typeof parsed?.message === 'string'
          ? parsed.message
          : raw;
      return message.trim().slice(0, 240) || fallback;
    } catch {
      return raw.slice(0, 240);
    }
  } catch {
    return fallback;
  }
}

export async function postAiJson(
  url: string,
  headers: Record<string, string>,
  body: unknown,
  options?: { timeoutMs?: number; signal?: AbortSignal },
): Promise<unknown> {
  const timeoutMs = Math.max(1, options?.timeoutMs ?? DEFAULT_AI_TIMEOUT_MS);
  if (options?.signal?.aborted) {
    throw new AiError('AI_TIMEOUT', 'AI request aborted');
  }

  const controller = new AbortController();
  let timedOut = false;
  const timer = globalThis.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onExternalAbort = () => controller.abort();
  options?.signal?.addEventListener('abort', onExternalAbort, { once: true });

  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      signal: controller.signal,
    });
  } catch (err) {
    if (err instanceof AiError) throw err;
    if (timedOut || controller.signal.aborted || (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError'))) {
      throw new AiError('AI_TIMEOUT', timedOut ? 'AI request timed out' : 'AI request aborted');
    }
    throw new AiError('AI_NETWORK_ERROR', err instanceof Error ? err.message : 'Network request failed');
  } finally {
    globalThis.clearTimeout(timer);
    options?.signal?.removeEventListener('abort', onExternalAbort);
  }

  if (!response.ok) {
    const detail = await extractHttpErrorDetail(response);
    if (response.status === 401 || response.status === 403) {
      throw new AiError('AI_AUTH_FAILED', detail);
    }
    if (response.status === 429) {
      throw new AiError('AI_RATE_LIMITED', detail);
    }
    if (response.status === 408 || response.status === 504) {
      throw new AiError('AI_TIMEOUT', detail);
    }
    throw new AiError('AI_NETWORK_ERROR', detail);
  }

  try {
    return await response.json();
  } catch {
    throw new AiError('AI_INVALID_RESPONSE', 'AI provider returned invalid JSON');
  }
}
