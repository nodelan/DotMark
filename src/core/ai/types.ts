import type { AiLocalSecret, Language, NoteAnchor } from '../db/types';
import type { extractPageBlocks } from '../lateron/anchors';
import { asRecord, webUrl } from '../sync/shared';

export type PageBlock = ReturnType<typeof extractPageBlocks>[number];

export type AiProviderKind = AiLocalSecret['provider'];
export type AiConfig = Omit<AiLocalSecret, 'id'>;

export type AiErrorCode =
  | 'AI_NOT_CONFIGURED'
  | 'AI_FEATURE_DISABLED'
  | 'AI_PERMISSION_DENIED'
  | 'AI_AUTH_FAILED'
  | 'AI_QUOTA_EXCEEDED'
  | 'AI_CONTEXT_TOO_LONG'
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
  omitTemperature?: boolean;
  allowReasoningFallback?: boolean;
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

export interface AiBoardLensItemInput {
  id: string;
  title: string;
  url: string;
  summary: string;
  projectId: string | null;
  readState: string;
  updatedAt: number;
}

export interface AiBoardLensGroupInput {
  id: string;
  name: string;
}

export interface AiBoardLensProjectInput {
  id: string;
  name: string;
  description?: string;
  groups?: AiBoardLensGroupInput[];
}

export interface AiBoardLensVirtualFolder {
  id: string;
  name: string;
  reason: string;
  itemIds: string[];
}

export interface AiBoardLensVirtualGroup {
  id: string;
  projectId: string;
  name: string;
  itemIds: string[];
}

export interface AiBoardLensItemNote {
  summary?: string;
  reason?: string;
}

export interface AiBoardLensPlan {
  scopeKey: string;
  fingerprint: string;
  structureFingerprint?: string;
  language?: Language;
  generatedAt: number;
  /** Maps unsorted itemId -> existing projectId */
  existingAssignments: Record<string, string>;
  /** Maps unsorted itemId -> existing BoardGroup id inside existingAssignments[itemId] (omitted -> ungrouped) */
  existingGroupAssignments?: Record<string, string>;
  /** Maps existing ungrouped project itemId -> existing BoardGroup id inside its own project */
  projectGroupAssignments?: Record<string, string>;
  /** Strictly vetted AI-generated virtual sub-groups inside existing projects (>= 2 items each) */
  virtualGroups?: AiBoardLensVirtualGroup[];
  /** All item IDs already evaluated by AI (including items intentionally kept ungrouped) */
  evaluatedItemIds?: string[];
  /** Cohesive AI-generated virtual project folders for unmatched unsorted items */
  virtualFolders: AiBoardLensVirtualFolder[];
  /** Optional concise per-item AI rationale/summary */
  itemNotes: Record<string, AiBoardLensItemNote>;
}

export interface AiProjectGroupMove {
  itemId: string;
  title: string;
  url: string;
  toGroupId: string;
  toGroupName: string;
  reason: string;
}

export interface AiProjectGroupPlan {
  projectId: string;
  projectName: string;
  moves: AiProjectGroupMove[];
}

export interface AiBookmarkLensItemInput {
  id: string;
  title: string;
  url: string;
  parentId: string;
  added?: number;
}

export interface AiBookmarkLensFolderInput {
  id: string;
  title: string;
  path: string;
}

export interface AiBookmarkLensVirtualFolder {
  id: string;
  name: string;
  itemIds: string[];
  /** When set, this AI virtual folder nests inside an existing mixed folder rather than at root */
  parentFolderId?: string;
}

export interface AiBookmarkLensPlan {
  scopeKey: string;
  fingerprint: string;
  structureFingerprint?: string;
  language?: Language;
  generatedAt: number;
  /** Maps loose root bookmarkId -> existing folderId */
  existingAssignments: Record<string, string>;
  /** All bookmark IDs already evaluated by AI (including items intentionally kept in place) */
  evaluatedItemIds?: string[];
  /** Locally generated AI virtual bookmark folders (never mutates browser bookmarks) */
  virtualFolders: AiBookmarkLensVirtualFolder[];
}

export interface AiFolderBookmarkInput {
  id: string;
  title: string;
  url: string;
  parentId: string;
  subfolderPath: string;
}

export interface AiFolderSubfolderInput {
  id: string;
  title: string;
  path: string;
}

export interface AiFolderOrganizeGroup {
  key: string;
  name: string;
  existingFolderId?: string;
  bookmarkIds: string[];
}

export interface AiFolderOrganizePlan {
  folderId: string;
  folderTitle: string;
  groups: AiFolderOrganizeGroup[];
}

export const DEFAULT_AI_TIMEOUT_MS = 25_000;
export const AI_BATCH_TIMEOUT_MS = 60_000;

const QUOTA_ERROR_PATTERN = /insufficient[_\s-]?quota|insufficient[_\s-]?balance|credit\s+balance|quota\s+exceeded|resource[_\s-]?exhausted|exceeded\s+your\s+current\s+quota|billing|out\s+of\s+credits|balance\s+is\s+not\s+enough|余额不足/i;
const CONTEXT_TOO_LONG_PATTERN = /context[_\s-]?length[_\s-]?exceeded|maximum\s+context\s+length|too\s+many\s+tokens|token\s+limit|prompt\s+is\s+too\s+long|input\s+is\s+too\s+long|exceed(?:s|ed)?\s+(?:the\s+)?max_tokens|max_tokens\s+(?:exceeded|limit|too\s+large)/i;

export function redactAiSecret(text: string, apiKey?: string): string {
  let cleaned = text;
  const trimmedKey = apiKey?.trim();
  if (trimmedKey && trimmedKey.length >= 3) {
    cleaned = cleaned.split(trimmedKey).join('[REDACTED]');
    const encoded = encodeURIComponent(trimmedKey);
    if (encoded !== trimmedKey) {
      cleaned = cleaned.split(encoded).join('[REDACTED]');
    }
  }
  return cleaned
    .replace(/\bBearer\s+\S+/gi, 'Bearer [REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]{6,}/g, '[REDACTED]')
    .replace(/\bAIza[A-Za-z0-9_-]{8,}/g, '[REDACTED]')
    .replace(/\b(?:gsk_|pplx-|fw_|or-)[A-Za-z0-9_-]{6,}/g, '[REDACTED]')
    .replace(/([?&]key=)[^&\s]+/gi, '$1[REDACTED]');
}

export function normalizeBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '');
}

export function isLocalhostUrl(url: string): boolean {
  const parsed = webUrl(url);
  if (!parsed) return false;
  const host = parsed.hostname.toLowerCase();
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1';
}

export async function extractHttpErrorInfo(
  response: Response,
  redactKey?: string,
): Promise<{ detail: string; rawText: string }> {
  const fallback = `HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}`;
  let raw = '';
  try {
    raw = (await response.text()).trim();
  } catch (err) {
    if (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError')) {
      throw err;
    }
    return { detail: fallback, rawText: '' };
  }
  if (!raw) return { detail: fallback, rawText: '' };
  const safeRaw = redactAiSecret(raw, redactKey);
  try {
    const parsed = asRecord(JSON.parse(raw));
    const nested = asRecord(parsed?.error);
    const message = typeof nested?.message === 'string'
      ? nested.message
      : typeof parsed?.message === 'string'
        ? parsed.message
        : raw;
    const safeDetail = redactAiSecret(message.trim(), redactKey);
    return {
      detail: safeDetail.slice(0, 240) || fallback,
      rawText: safeRaw.slice(0, 1_000),
    };
  } catch {
    return { detail: safeRaw.slice(0, 240) || fallback, rawText: safeRaw.slice(0, 1_000) };
  }
}

export function classifyAiHttpError(status: number, detail: string, rawText = ''): AiErrorCode {
  const haystack = rawText ? `${detail}\n${rawText}` : detail;
  if (
    status === 402
    || ((status === 400 || status === 402 || status === 403 || status === 429) && QUOTA_ERROR_PATTERN.test(haystack))
  ) {
    return 'AI_QUOTA_EXCEEDED';
  }
  if ((status === 400 || status === 413 || status === 422) && CONTEXT_TOO_LONG_PATTERN.test(haystack)) {
    return 'AI_CONTEXT_TOO_LONG';
  }
  if (status === 401 || status === 403) {
    return 'AI_AUTH_FAILED';
  }
  if (status === 429) {
    return 'AI_RATE_LIMITED';
  }
  if (status === 408 || status === 504) {
    return 'AI_TIMEOUT';
  }
  return 'AI_NETWORK_ERROR';
}

function inferRedactKey(headers: Record<string, string>, explicitKey?: string): string | undefined {
  if (explicitKey?.trim()) return explicitKey.trim();
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (lower === 'authorization') {
      const stripped = value.replace(/^Bearer\s+/i, '').trim();
      if (stripped) return stripped;
    } else if (lower === 'x-api-key' || lower === 'x-goog-api-key') {
      const trimmed = value.trim();
      if (trimmed) return trimmed;
    }
  }
  return undefined;
}

export async function postAiJson(
  url: string,
  headers: Record<string, string>,
  body: unknown,
  options?: { timeoutMs?: number; signal?: AbortSignal; redactKey?: string },
): Promise<unknown> {
  const timeoutMs = Math.max(1, options?.timeoutMs ?? DEFAULT_AI_TIMEOUT_MS);
  if (options?.signal?.aborted) {
    throw new AiError('AI_TIMEOUT', 'AI request aborted');
  }

  const redactKey = inferRedactKey(headers, options?.redactKey);
  const controller = new AbortController();
  let timedOut = false;
  const timer = globalThis.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onExternalAbort = () => controller.abort();
  options?.signal?.addEventListener('abort', onExternalAbort, { once: true });

  const isAbortLike = (err: unknown): boolean =>
    timedOut
    || controller.signal.aborted
    || (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError'));

  try {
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
      if (isAbortLike(err)) {
        throw new AiError('AI_TIMEOUT', timedOut ? 'AI request timed out' : 'AI request aborted');
      }
      const message = err instanceof Error ? redactAiSecret(err.message, redactKey) : 'Network request failed';
      throw new AiError('AI_NETWORK_ERROR', message || 'Network request failed');
    }

    if (!response.ok) {
      try {
        const { detail, rawText } = await extractHttpErrorInfo(response, redactKey);
        throw new AiError(classifyAiHttpError(response.status, detail, rawText), detail);
      } catch (err) {
        if (err instanceof AiError) throw err;
        if (isAbortLike(err)) {
          throw new AiError('AI_TIMEOUT', timedOut ? 'AI request timed out' : 'AI request aborted');
        }
        throw new AiError('AI_NETWORK_ERROR', `HTTP ${response.status}`);
      }
    }

    try {
      return await response.json();
    } catch (err) {
      if (isAbortLike(err)) {
        throw new AiError('AI_TIMEOUT', timedOut ? 'AI request timed out' : 'AI request aborted');
      }
      throw new AiError('AI_INVALID_RESPONSE', 'AI provider returned invalid JSON');
    }
  } finally {
    globalThis.clearTimeout(timer);
    options?.signal?.removeEventListener('abort', onExternalAbort);
  }
}
