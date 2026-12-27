import { asRecord, webUrl } from '../sync/shared';
import { getAiPresetById } from './presets';
import {
  classifyAiHttpError,
  extractHttpErrorInfo,
  isLocalhostUrl,
  normalizeBaseUrl,
  redactAiSecret,
  type AiConfig,
  type AiErrorCode,
  type AiProviderKind,
} from './types';

export const AI_LIST_MODELS_TIMEOUT_MS = 15_000;
const ANTHROPIC_VERSION = '2023-06-01';
const MAX_ERROR_DETAIL_CHARS = 160;
const VALID_PROVIDERS = new Set<AiProviderKind>(['openai', 'anthropic', 'gemini']);

export type AiListModelsConfig = Pick<AiConfig, 'provider' | 'apiKey' | 'baseUrl'>;

export type AiListModelsResult =
  | { ok: true; models: string[] }
  | { ok: false; errorCode: AiErrorCode; detail?: string };

const NON_CHAT_MODEL_PATTERN = new RegExp(
  [
    '(?:^|[-_/.:])(?:text-)?embed(?:ding)?s?(?:$|[-_/.:\\d])',
    '(?:^|[-_/.:])(?:bge|e5|gte|m3e|nomic-embed|mxbai-embed|jina-embeddings|snowflake-arctic-embed)(?:$|[-_/.:\\d])',
    '(?:^|[-_/.:])(?:tts|whisper|transcribe|transcription|speech|realtime|audio|cosyvoice|sambert|paraformer|sensevoice|fun-asr)(?:$|[-_/.:\\d])',
    '(?:^|[-_/.:])(?:dall-e|gpt-image|imagen|flux|stable-diffusion|sdxl|midjourney|cogview|cogvideo|wanx|seedream|seedance|sora|veo|kling|vidu|image)(?:$|[-_/.:\\d])',
    '(?:^|[-_/.:])(?:image-gen(?:eration)?|text-to-image|text-to-video|image-only)(?:$|[-_/.:\\d])',
    '(?:^|[-_/.:])(?:moderation|omni-moderation|rerank(?:er)?|ocr|davinci-002|babbage-002|aqa)(?:$|[-_/.:\\d])',
  ].join('|'),
  'i',
);

function sanitizeErrorDetail(detail: string | undefined, apiKey?: string): string | undefined {
  if (typeof detail !== 'string') return undefined;
  const cleaned = redactAiSecret(detail.replace(/\s+/g, ' ').trim(), apiKey);
  if (!cleaned) return undefined;
  return cleaned.slice(0, MAX_ERROR_DETAIL_CHARS).trim() || undefined;
}

export function isNonChatModelId(modelId: string): boolean {
  return NON_CHAT_MODEL_PATTERN.test(modelId.trim());
}

function dedupeAndSortModels(ids: readonly string[]): string[] {
  const unique = new Set<string>();
  for (const raw of ids) {
    const trimmed = raw.trim();
    if (trimmed) unique.add(trimmed);
  }
  return [...unique].sort((a, b) => a.localeCompare(b, 'en', { numeric: true, sensitivity: 'base' }));
}

function extractEntryId(entry: unknown, stripGeminiPrefix = false): string {
  if (typeof entry === 'string') {
    const trimmed = entry.trim();
    return stripGeminiPrefix ? trimmed.replace(/^models\//i, '') : trimmed;
  }
  const record = asRecord(entry);
  if (!record) return '';
  const raw = typeof record.id === 'string' && record.id.trim()
    ? record.id.trim()
    : typeof record.name === 'string' && record.name.trim()
      ? record.name.trim()
      : '';
  return stripGeminiPrefix ? raw.replace(/^models\//i, '') : raw;
}

function parseOpenAiCompatibleModels(payload: unknown): string[] | null {
  const list = Array.isArray(payload)
    ? payload
    : (() => {
      const root = asRecord(payload);
      if (Array.isArray(root?.data)) return root.data;
      if (Array.isArray(root?.models)) return root.models;
      return null;
    })();
  if (!list) return null;

  const rawIds = list.map(entry => extractEntryId(entry)).filter(Boolean);
  const all = dedupeAndSortModels(rawIds);
  const chatOnly = all.filter(id => !isNonChatModelId(id));
  return chatOnly.length > 0 ? chatOnly : all;
}

function parseAnthropicModels(payload: unknown): string[] | null {
  const list = Array.isArray(payload)
    ? payload
    : (() => {
      const root = asRecord(payload);
      if (Array.isArray(root?.data)) return root.data;
      if (Array.isArray(root?.models)) return root.models;
      return null;
    })();
  if (!list) return null;
  return dedupeAndSortModels(list.map(entry => extractEntryId(entry)).filter(Boolean));
}

function parseGeminiModels(payload: unknown): string[] | null {
  const list = Array.isArray(payload)
    ? payload
    : (() => {
      const root = asRecord(payload);
      if (Array.isArray(root?.models)) return root.models;
      if (Array.isArray(root?.data)) return root.data;
      return null;
    })();
  if (!list) return null;

  const ids: string[] = [];
  for (const entry of list) {
    const record = asRecord(entry);
    if (record && Array.isArray(record.supportedGenerationMethods)) {
      const methods = record.supportedGenerationMethods.filter((m): m is string => typeof m === 'string');
      if (!methods.includes('generateContent')) continue;
    }
    const id = extractEntryId(entry, true);
    if (id) ids.push(id);
  }

  const all = dedupeAndSortModels(ids);
  const chatOnly = all.filter(id => !isNonChatModelId(id));
  return chatOnly.length > 0 ? chatOnly : all;
}

function buildModelsRequest(provider: AiProviderKind, baseUrl: string, apiKey: string): {
  url: string;
  headers: Record<string, string>;
} {
  const url = `${baseUrl}/models`;
  switch (provider) {
    case 'anthropic':
      return {
        url,
        headers: {
          'x-api-key': apiKey,
          'anthropic-version': ANTHROPIC_VERSION,
          'anthropic-dangerous-direct-browser-access': 'true',
        },
      };
    case 'gemini':
      return {
        url,
        headers: {
          'x-goog-api-key': apiKey,
        },
      };
    case 'openai':
    default:
      return {
        url,
        headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {},
      };
  }
}

function isSupportedProvider(value: unknown): value is AiProviderKind {
  return typeof value === 'string' && VALID_PROVIDERS.has(value as AiProviderKind);
}

function defaultBaseUrlForProvider(provider: AiProviderKind): string {
  return getAiPresetById(provider)?.baseUrl ?? '';
}

export function isAiModelsEndpointReady(config: Partial<AiListModelsConfig> | undefined): boolean {
  if (!config || !isSupportedProvider(config.provider)) return false;
  const fallback = defaultBaseUrlForProvider(config.provider);
  const baseUrl = normalizeBaseUrl(config.baseUrl?.trim() || fallback);
  if (!webUrl(baseUrl)) return false;
  const apiKey = (config.apiKey ?? '').trim();
  if (apiKey.length > 0) return true;
  return config.provider === 'openai' && isLocalhostUrl(baseUrl);
}

export async function listAiModels(
  config: AiListModelsConfig,
  options?: { timeoutMs?: number; signal?: AbortSignal },
): Promise<AiListModelsResult> {
  if (!isAiModelsEndpointReady(config)) {
    return {
      ok: false,
      errorCode: 'AI_NOT_CONFIGURED',
      detail: 'AI provider is not configured',
    };
  }

  const provider = config.provider;
  const baseUrl = normalizeBaseUrl(config.baseUrl.trim() || defaultBaseUrlForProvider(provider));
  const apiKey = config.apiKey.trim();
  const timeoutMs = Math.max(1, options?.timeoutMs ?? AI_LIST_MODELS_TIMEOUT_MS);

  if (options?.signal?.aborted) {
    return { ok: false, errorCode: 'AI_TIMEOUT', detail: 'AI model list request aborted' };
  }

  const { url, headers } = buildModelsRequest(provider, baseUrl, apiKey);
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
        method: 'GET',
        headers,
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        signal: controller.signal,
      });
    } catch (err) {
      if (isAbortLike(err)) {
        return {
          ok: false,
          errorCode: 'AI_TIMEOUT',
          detail: timedOut ? 'AI model list request timed out' : 'AI model list request aborted',
        };
      }
      const message = err instanceof Error ? err.message : 'Network request failed';
      return {
        ok: false,
        errorCode: 'AI_NETWORK_ERROR',
        detail: sanitizeErrorDetail(message, apiKey) ?? 'Network request failed',
      };
    }

    if (!response.ok) {
      const unsupportedEndpoint = response.status === 404 || response.status === 405 || response.status === 501;
      try {
        const { detail, rawText } = await extractHttpErrorInfo(response, apiKey);
        const errorCode = unsupportedEndpoint
          ? 'AI_UNAVAILABLE'
          : classifyAiHttpError(response.status, detail, rawText);
        return {
          ok: false,
          errorCode,
          detail: sanitizeErrorDetail(detail, apiKey),
        };
      } catch (err) {
        if (isAbortLike(err)) {
          return {
            ok: false,
            errorCode: 'AI_TIMEOUT',
            detail: timedOut ? 'AI model list request timed out' : 'AI model list request aborted',
          };
        }
        return {
          ok: false,
          errorCode: unsupportedEndpoint ? 'AI_UNAVAILABLE' : 'AI_NETWORK_ERROR',
          detail: `HTTP ${response.status}`,
        };
      }
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch (err) {
      if (isAbortLike(err)) {
        return {
          ok: false,
          errorCode: 'AI_TIMEOUT',
          detail: timedOut ? 'AI model list request timed out' : 'AI model list request aborted',
        };
      }
      return {
        ok: false,
        errorCode: 'AI_INVALID_RESPONSE',
        detail: 'AI provider returned invalid JSON',
      };
    }

    const root = asRecord(payload);
    const errorRecord = asRecord(root?.error);
    if (errorRecord && typeof errorRecord.message === 'string' && errorRecord.message.trim()) {
      const safeDetail = sanitizeErrorDetail(errorRecord.message, apiKey) ?? 'Provider error';
      const rawError = redactAiSecret(JSON.stringify(errorRecord), apiKey).slice(0, 1_000);
      return {
        ok: false,
        errorCode: classifyAiHttpError(400, safeDetail, rawError),
        detail: safeDetail,
      };
    }

    const models = provider === 'anthropic'
      ? parseAnthropicModels(payload)
      : provider === 'gemini'
        ? parseGeminiModels(payload)
        : parseOpenAiCompatibleModels(payload);

    if (!models) {
      return {
        ok: false,
        errorCode: 'AI_INVALID_RESPONSE',
        detail: 'AI provider returned unexpected model list format',
      };
    }

    return { ok: true, models };
  } finally {
    globalThis.clearTimeout(timer);
    options?.signal?.removeEventListener('abort', onExternalAbort);
  }
}
