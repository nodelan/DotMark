import { deleteLocalHandle, writeJsonLocalHandle } from '../db/clock';
import { db } from '../db/database';
import { asRecord } from '../sync/shared';
import { checkChromeNanoAvailability } from './chrome-nano';
import { isAiConfigReady, normalizeAiConfig } from './provider';
import {
  classifyAiHttpError,
  extractHttpErrorInfo,
  type AiConfig,
  type AiErrorCode,
} from './types';

export const AI_HEALTH_HANDLE_ID = 'ai-health';

const PROBE_TIMEOUT_MS = 8_000;
const MAX_ERROR_DETAIL_CHARS = 160;

export type AiHealthStatus =
  | 'unverified'
  | 'healthy'
  | 'quota_exceeded'
  | 'context_too_long'
  | 'auth_failed'
  | 'rate_limited'
  | 'unavailable'
  | 'network_error';

export interface AiHealthRecord {
  configFingerprint: string;
  verifiedAt: number | null;
  healthStatus: AiHealthStatus;
  errorCode?: AiErrorCode;
  errorDetail?: string;
  checkedAt: number;
}

export interface AiHealthProbeResult {
  ok: boolean;
  zeroToken: boolean;
  skipped?: boolean;
  errorCode?: AiErrorCode;
  detail?: string;
}

const VALID_HEALTH_STATUSES = new Set<AiHealthStatus>([
  'unverified',
  'healthy',
  'quota_exceeded',
  'context_too_long',
  'auth_failed',
  'rate_limited',
  'unavailable',
  'network_error',
]);

const VALID_ERROR_CODES = new Set<AiErrorCode>([
  'AI_NOT_CONFIGURED',
  'AI_FEATURE_DISABLED',
  'AI_PERMISSION_DENIED',
  'AI_AUTH_FAILED',
  'AI_QUOTA_EXCEEDED',
  'AI_CONTEXT_TOO_LONG',
  'AI_RATE_LIMITED',
  'AI_NETWORK_ERROR',
  'AI_INVALID_RESPONSE',
  'AI_UNAVAILABLE',
  'AI_TIMEOUT',
]);

const VERIFICATION_INVALIDATING_ERRORS = new Set<AiErrorCode>([
  'AI_AUTH_FAILED',
  'AI_NOT_CONFIGURED',
  'AI_UNAVAILABLE',
]);

function fnv1aDualHex(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= (code ^ (i & 0xff)) & 0xffff;
    h2 = Math.imul(h2, 0x01000193);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

function sanitizeErrorDetail(detail: string | undefined, apiKey?: string): string | undefined {
  if (typeof detail !== 'string') return undefined;
  let cleaned = detail.replace(/\s+/g, ' ').trim();
  if (!cleaned) return undefined;

  const trimmedKey = apiKey?.trim();
  if (trimmedKey && trimmedKey.length >= 3) {
    cleaned = cleaned.split(trimmedKey).join('[REDACTED]');
  }
  cleaned = cleaned.replace(/\bBearer\s+\S+/gi, 'Bearer [REDACTED]');
  return cleaned.slice(0, MAX_ERROR_DETAIL_CHARS).trim() || undefined;
}

export function computeAiConfigFingerprint(config: Partial<AiConfig> | undefined): string {
  if (!isAiConfigReady(config)) return '';
  const normalized = normalizeAiConfig(config);
  const keyHash = fnv1aDualHex(normalized.apiKey);
  return `${normalized.provider}|${normalized.baseUrl}|${normalized.model}|${keyHash}`;
}

export function mapAiErrorToHealthStatus(code?: AiErrorCode): AiHealthStatus {
  switch (code) {
    case 'AI_QUOTA_EXCEEDED':
      return 'quota_exceeded';
    case 'AI_CONTEXT_TOO_LONG':
      return 'context_too_long';
    case 'AI_AUTH_FAILED':
      return 'auth_failed';
    case 'AI_RATE_LIMITED':
      return 'rate_limited';
    case 'AI_UNAVAILABLE':
    case 'AI_NOT_CONFIGURED':
    case 'AI_FEATURE_DISABLED':
    case 'AI_PERMISSION_DENIED':
      return 'unavailable';
    case 'AI_NETWORK_ERROR':
    case 'AI_TIMEOUT':
    case 'AI_INVALID_RESPONSE':
      return 'network_error';
    default:
      return 'unverified';
  }
}

export function isAiActionableErrorCode(
  code?: string,
): code is 'AI_QUOTA_EXCEEDED' | 'AI_CONTEXT_TOO_LONG' | 'AI_AUTH_FAILED' | 'AI_RATE_LIMITED' {
  return code === 'AI_QUOTA_EXCEEDED'
    || code === 'AI_CONTEXT_TOO_LONG'
    || code === 'AI_AUTH_FAILED'
    || code === 'AI_RATE_LIMITED';
}

function decodeAiHealthRecord(raw: unknown): AiHealthRecord | null {
  const row = asRecord(raw);
  if (!row) return null;
  const configFingerprint = typeof row.configFingerprint === 'string' ? row.configFingerprint.trim() : '';
  const healthStatus = typeof row.healthStatus === 'string' && VALID_HEALTH_STATUSES.has(row.healthStatus as AiHealthStatus)
    ? row.healthStatus as AiHealthStatus
    : null;
  const checkedAt = typeof row.checkedAt === 'number' && Number.isFinite(row.checkedAt) && row.checkedAt > 0
    ? row.checkedAt
    : null;
  const verifiedAt = row.verifiedAt === null
    ? null
    : typeof row.verifiedAt === 'number' && Number.isFinite(row.verifiedAt) && row.verifiedAt > 0
      ? row.verifiedAt
      : undefined;

  if (!configFingerprint || !healthStatus || checkedAt === null || verifiedAt === undefined) {
    return null;
  }

  const errorCode = typeof row.errorCode === 'string' && VALID_ERROR_CODES.has(row.errorCode as AiErrorCode)
    ? row.errorCode as AiErrorCode
    : undefined;
  const errorDetail = typeof row.errorDetail === 'string' && row.errorDetail.trim()
    ? row.errorDetail.trim().slice(0, MAX_ERROR_DETAIL_CHARS)
    : undefined;

  return {
    configFingerprint,
    verifiedAt,
    healthStatus,
    ...(errorCode ? { errorCode } : {}),
    ...(errorDetail ? { errorDetail } : {}),
    checkedAt,
  };
}

export async function getAiHealth(): Promise<AiHealthRecord | null> {
  // Read directly from db.localHandles so Dexie liveQuery tracks changes automatically.
  const entry = await db.localHandles.get(AI_HEALTH_HANDLE_ID);
  if (typeof entry?.value !== 'string' || !entry.value) return null;
  try {
    return decodeAiHealthRecord(JSON.parse(entry.value));
  } catch {
    return null;
  }
}

export function isAiHealthVerified(
  secret: Partial<AiConfig> | undefined,
  health: AiHealthRecord | null | undefined,
): boolean {
  if (!isAiConfigReady(secret) || !health) return false;
  if (typeof health.verifiedAt !== 'number' || !Number.isFinite(health.verifiedAt) || health.verifiedAt <= 0) {
    return false;
  }
  const fingerprint = computeAiConfigFingerprint(secret);
  return Boolean(fingerprint && health.configFingerprint === fingerprint);
}

export async function recordAiHealthSuccess(config: AiConfig, now = Date.now()): Promise<AiHealthRecord> {
  const configFingerprint = computeAiConfigFingerprint(config);
  const record: AiHealthRecord = {
    configFingerprint,
    verifiedAt: now,
    healthStatus: 'healthy',
    checkedAt: now,
  };
  await writeJsonLocalHandle(AI_HEALTH_HANDLE_ID, record);
  return record;
}

export async function recordAiHealthFailure(
  config: AiConfig,
  errorCode: AiErrorCode,
  detail?: string,
  now = Date.now(),
): Promise<AiHealthRecord> {
  const configFingerprint = computeAiConfigFingerprint(config);
  const existing = await getAiHealth();
  const shouldPreserveVerified = !VERIFICATION_INVALIDATING_ERRORS.has(errorCode)
    && existing !== null
    && Boolean(configFingerprint)
    && existing.configFingerprint === configFingerprint
    && typeof existing.verifiedAt === 'number'
    && existing.verifiedAt > 0;

  const safeDetail = sanitizeErrorDetail(detail, config.apiKey);
  const record: AiHealthRecord = {
    configFingerprint,
    verifiedAt: shouldPreserveVerified ? existing.verifiedAt : null,
    healthStatus: mapAiErrorToHealthStatus(errorCode),
    errorCode,
    ...(safeDetail ? { errorDetail: safeDetail } : {}),
    checkedAt: now,
  };
  await writeJsonLocalHandle(AI_HEALTH_HANDLE_ID, record);
  return record;
}

export async function clearAiHealth(): Promise<void> {
  await deleteLocalHandle(AI_HEALTH_HANDLE_ID);
}

export async function probeAiHealthLightweight(config: AiConfig): Promise<AiHealthProbeResult> {
  const normalized = normalizeAiConfig(config);
  if (!isAiConfigReady(normalized)) {
    return {
      ok: false,
      zeroToken: true,
      errorCode: 'AI_NOT_CONFIGURED',
      detail: 'AI provider is not configured',
    };
  }

  if (normalized.provider === 'chrome') {
    const availability = await checkChromeNanoAvailability();
    if (availability.available) {
      return { ok: true, zeroToken: true, detail: availability.status };
    }
    return {
      ok: false,
      zeroToken: true,
      errorCode: 'AI_UNAVAILABLE',
      detail: availability.reason ?? availability.status,
    };
  }

  if (normalized.provider === 'anthropic' || normalized.provider === 'gemini') {
    return { ok: true, zeroToken: true, skipped: true };
  }

  const controller = new AbortController();
  let timedOut = false;
  const timer = globalThis.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, PROBE_TIMEOUT_MS);

  let response: Response;
  try {
    const headers: Record<string, string> = {};
    if (normalized.apiKey) {
      headers.authorization = `Bearer ${normalized.apiKey}`;
    }
    response = await fetch(`${normalized.baseUrl}/models`, {
      method: 'GET',
      headers,
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      signal: controller.signal,
    });
  } catch (err) {
    if (timedOut || controller.signal.aborted || (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError'))) {
      return { ok: false, zeroToken: true, errorCode: 'AI_TIMEOUT', detail: 'AI health probe timed out' };
    }
    return {
      ok: false,
      zeroToken: true,
      errorCode: 'AI_NETWORK_ERROR',
      detail: sanitizeErrorDetail(err instanceof Error ? err.message : 'Network request failed', normalized.apiKey),
    };
  } finally {
    globalThis.clearTimeout(timer);
  }

  if (response.ok) {
    return { ok: true, zeroToken: true };
  }
  if (response.status === 404 || response.status === 405) {
    return { ok: true, zeroToken: true, skipped: true };
  }

  const { detail, rawText } = await extractHttpErrorInfo(response);
  const errorCode = classifyAiHttpError(response.status, detail, rawText);
  return {
    ok: false,
    zeroToken: true,
    errorCode,
    detail: sanitizeErrorDetail(detail, normalized.apiKey),
  };
}
