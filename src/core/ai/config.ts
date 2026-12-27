import { webUrl } from '../sync/shared';
import {
  isLocalhostUrl,
  normalizeBaseUrl,
  type AiConfig,
  type AiProviderKind,
} from './types';

export { isLocalhostUrl };
export {
  AI_LIST_MODELS_TIMEOUT_MS,
  isAiModelsEndpointReady,
  isNonChatModelId,
  listAiModels,
  type AiListModelsConfig,
  type AiListModelsResult,
} from './models';
export {
  AI_PRESETS,
  findAiPresetByConfig,
  getAiPresetById,
  type AiPresetId,
  type AiPresetRegion,
  type AiProviderPreset,
} from './presets';

export const DEFAULT_AI_PRESETS: Record<AiProviderKind, { baseUrl: string; model: string }> = {
  openai: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
  anthropic: { baseUrl: 'https://api.anthropic.com/v1', model: 'claude-3-5-haiku-latest' },
  gemini: { baseUrl: 'https://generativelanguage.googleapis.com/v1beta', model: 'gemini-2.5-flash' },
};

const VALID_PROVIDERS = new Set<AiProviderKind>(['openai', 'anthropic', 'gemini']);

export function isValidAiProviderKind(value: unknown): value is AiProviderKind {
  return typeof value === 'string' && VALID_PROVIDERS.has(value as AiProviderKind);
}

export function normalizeAiConfig(config: Partial<AiConfig> | undefined): AiConfig {
  const provider: AiProviderKind = isValidAiProviderKind(config?.provider) ? config.provider : 'openai';
  const preset = DEFAULT_AI_PRESETS[provider];
  const apiKey = (config?.apiKey ?? '').trim();
  const baseUrl = normalizeBaseUrl(config?.baseUrl?.trim() || preset.baseUrl);
  const model = (config?.model ?? '').trim() || preset.model;
  return { provider, apiKey, baseUrl, model };
}

export function isAiConfigReady(config: Partial<AiConfig> | undefined): boolean {
  if (!config || !isValidAiProviderKind(config.provider)) return false;
  const normalized = normalizeAiConfig(config);
  if (!webUrl(normalized.baseUrl) || !normalized.model) return false;
  if (normalized.apiKey.length > 0) return true;
  return normalized.provider === 'openai' && isLocalhostUrl(normalized.baseUrl);
}

export function aiOriginPattern(config: Pick<AiConfig, 'provider' | 'baseUrl'>): string | undefined {
  if (!isValidAiProviderKind(config.provider)) return undefined;
  const fallback = DEFAULT_AI_PRESETS[config.provider].baseUrl;
  const url = webUrl(config.baseUrl.trim() || fallback);
  return url ? `${url.protocol}//${url.hostname}/*` : undefined;
}

export async function hasAiHostPermission(config: Pick<AiConfig, 'provider' | 'baseUrl'>): Promise<boolean> {
  const pattern = aiOriginPattern(config);
  if (!pattern) return false;
  const contains = globalThis.chrome?.permissions?.contains;
  if (typeof contains !== 'function') return false;
  try {
    return Boolean(await contains({ origins: [pattern] }));
  } catch {
    return false;
  }
}

export async function requestAiHostPermission(config: Pick<AiConfig, 'provider' | 'baseUrl'>): Promise<boolean> {
  const pattern = aiOriginPattern(config);
  if (!pattern) return false;
  const request = globalThis.chrome?.permissions?.request;
  if (typeof request !== 'function') return false;
  try {
    return Boolean(await request({ origins: [pattern] }));
  } catch {
    return false;
  }
}
