import { normalizeBaseUrl, type AiProviderKind } from './types';

export type AiPresetRegion = 'cloud' | 'local' | 'custom';

export type AiPresetId =
  | 'openai'
  | 'anthropic'
  | 'gemini'
  | 'openrouter'
  | 'xai'
  | 'groq'
  | 'deepseek'
  | 'zhipu-global'
  | 'zhipu'
  | 'zhipu-coding-global'
  | 'zhipu-coding'
  | 'dashscope-global'
  | 'dashscope'
  | 'dashscope-token-global'
  | 'dashscope-token'
  | 'dashscope-coding-global'
  | 'dashscope-coding'
  | 'moonshot-global'
  | 'moonshot'
  | 'kimi-coding-global'
  | 'kimi-coding'
  | 'minimax-global'
  | 'minimax'
  | 'minimax-coding-global'
  | 'minimax-coding'
  | 'volcengine'
  | 'volcengine-coding'
  | 'siliconflow-global'
  | 'siliconflow'
  | 'ollama'
  | 'custom';

export interface AiProviderPreset {
  readonly id: AiPresetId;
  readonly region: AiPresetRegion;
  readonly provider: AiProviderKind;
  readonly baseUrl: string;
  readonly aliasBaseUrls?: readonly string[];
  readonly defaultModel: string;
  readonly suggestedModels: readonly string[];
  readonly supportsModelList: boolean;
  readonly requiresApiKey: boolean;
  readonly apiKeyPlaceholder: string;
  readonly isCodingPlan?: boolean;
}

export const AI_PRESETS: readonly AiProviderPreset[] = [
  {
    id: 'openai',
    region: 'cloud',
    provider: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-5',
    suggestedModels: ['gpt-5', 'gpt-6-luna', 'gpt-6.2-sol', 'gpt-6.3-astra', 'gpt-4.1'],
    supportsModelList: true,
    requiresApiKey: true,
    apiKeyPlaceholder: 'sk-...',
  },
  {
    id: 'anthropic',
    region: 'cloud',
    provider: 'anthropic',
    baseUrl: 'https://api.anthropic.com/v1',
    defaultModel: 'claude-haiku-5-5',
    suggestedModels: ['claude-haiku-5-5', 'claude-sonnet-5-6', 'claude-opus-5-6', 'claude-fable-5-2'],
    supportsModelList: true,
    requiresApiKey: true,
    apiKeyPlaceholder: 'sk-ant-...',
  },
  {
    id: 'gemini',
    region: 'cloud',
    provider: 'gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    defaultModel: 'gemini-2.5-flash',
    suggestedModels: ['gemini-2.5-flash', 'gemini-2.5-pro', 'gemini-3-flash-preview', 'gemini-3.1-pro-preview'],
    supportsModelList: true,
    requiresApiKey: true,
    apiKeyPlaceholder: 'AIza...',
  },
  {
    id: 'openrouter',
    region: 'cloud',
    provider: 'openai',
    baseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'anthropic/claude-sonnet-5-6',
    suggestedModels: ['anthropic/claude-sonnet-5-6', 'openai/gpt-6.2-sol', 'google/gemini-2.5-flash', 'x-ai/grok-4.7'],
    supportsModelList: true,
    requiresApiKey: true,
    apiKeyPlaceholder: 'sk-or-v1-...',
  },
  {
    id: 'xai',
    region: 'cloud',
    provider: 'openai',
    baseUrl: 'https://api.x.ai/v1',
    aliasBaseUrls: ['https://api.grok.com/v1'],
    defaultModel: 'grok-4.7',
    suggestedModels: ['grok-4.7', 'grok-4.20-reasoning', 'grok-latest'],
    supportsModelList: true,
    requiresApiKey: true,
    apiKeyPlaceholder: 'xai-...',
  },
  {
    id: 'groq',
    region: 'cloud',
    provider: 'openai',
    baseUrl: 'https://api.groq.com/openai/v1',
    defaultModel: 'llama-3.3-70b-versatile',
    suggestedModels: ['llama-3.3-70b-versatile', 'llama-3.1-8b-instant', 'openai/gpt-oss-120b', 'openai/gpt-oss-20b'],
    supportsModelList: true,
    requiresApiKey: true,
    apiKeyPlaceholder: 'gsk_...',
  },
  {
    id: 'deepseek',
    region: 'cloud',
    provider: 'openai',
    baseUrl: 'https://api.deepseek.com',
    aliasBaseUrls: ['https://api.deepseek.com/v1'],
    defaultModel: 'deepseek-flash',
    suggestedModels: ['deepseek-flash', 'deepseek-v4-pro'],
    supportsModelList: true,
    requiresApiKey: true,
    apiKeyPlaceholder: 'sk-...',
  },
  {
    id: 'zhipu-global',
    region: 'cloud',
    provider: 'openai',
    baseUrl: 'https://api.z.ai/api/paas/v4',
    defaultModel: 'glm-5.3-flash',
    suggestedModels: ['glm-5.3-flash', 'glm-5.3', 'glm-5.4', 'glm-4.7'],
    supportsModelList: true,
    requiresApiKey: true,
    apiKeyPlaceholder: 'id.secret',
  },
  {
    id: 'zhipu',
    region: 'cloud',
    provider: 'openai',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    defaultModel: 'glm-5.3-flash',
    suggestedModels: ['glm-5.3-flash', 'glm-5.3', 'glm-5.4', 'glm-4.7'],
    supportsModelList: true,
    requiresApiKey: true,
    apiKeyPlaceholder: 'id.secret',
  },
  {
    id: 'zhipu-coding-global',
    region: 'cloud',
    provider: 'openai',
    baseUrl: 'https://api.z.ai/api/coding/paas/v4',
    defaultModel: 'glm-5.3-flash',
    suggestedModels: ['glm-5.3-flash', 'glm-5.3', 'glm-5.4', 'glm-4.7'],
    supportsModelList: false,
    requiresApiKey: true,
    apiKeyPlaceholder: 'id.secret',
    isCodingPlan: true,
  },
  {
    id: 'zhipu-coding',
    region: 'cloud',
    provider: 'openai',
    baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4',
    defaultModel: 'glm-5.3-flash',
    suggestedModels: ['glm-5.3-flash', 'glm-5.3', 'glm-5.4', 'glm-4.7'],
    supportsModelList: false,
    requiresApiKey: true,
    apiKeyPlaceholder: 'id.secret',
    isCodingPlan: true,
  },
  {
    id: 'dashscope-global',
    region: 'cloud',
    provider: 'openai',
    baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
    defaultModel: 'qwen-plus',
    suggestedModels: ['qwen-plus', 'qwen4-flash', 'qwen4-plus', 'qwen3.7-plus', 'qwen-max'],
    supportsModelList: true,
    requiresApiKey: true,
    apiKeyPlaceholder: 'sk-...',
  },
  {
    id: 'dashscope',
    region: 'cloud',
    provider: 'openai',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    defaultModel: 'qwen-plus',
    suggestedModels: ['qwen-plus', 'qwen4-flash', 'qwen4-plus', 'qwen3.7-plus', 'qwen-max'],
    supportsModelList: true,
    requiresApiKey: true,
    apiKeyPlaceholder: 'sk-...',
  },
  {
    id: 'dashscope-token-global',
    region: 'cloud',
    provider: 'openai',
    baseUrl: 'https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1',
    defaultModel: 'qwen-plus',
    suggestedModels: ['qwen-plus', 'qwen4-flash', 'qwen4-plus', 'qwen3.7-plus', 'qwen-max'],
    supportsModelList: true,
    requiresApiKey: true,
    apiKeyPlaceholder: 'sk-sp-...',
  },
  {
    id: 'dashscope-token',
    region: 'cloud',
    provider: 'openai',
    baseUrl: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
    defaultModel: 'qwen-plus',
    suggestedModels: ['qwen-plus', 'qwen4-flash', 'qwen4-plus', 'qwen3.7-plus', 'qwen-max'],
    supportsModelList: true,
    requiresApiKey: true,
    apiKeyPlaceholder: 'sk-sp-...',
  },
  {
    id: 'dashscope-coding-global',
    region: 'cloud',
    provider: 'openai',
    baseUrl: 'https://coding-intl.dashscope.aliyuncs.com/v1',
    defaultModel: 'qwen3.7-plus',
    suggestedModels: ['qwen3.7-plus', 'qwen3.6-plus', 'qwen3.5-plus', 'kimi-k2.5', 'glm-5', 'MiniMax-M2.5'],
    supportsModelList: true,
    requiresApiKey: true,
    apiKeyPlaceholder: 'sk-sp-...',
    isCodingPlan: true,
  },
  {
    id: 'dashscope-coding',
    region: 'cloud',
    provider: 'openai',
    baseUrl: 'https://coding.dashscope.aliyuncs.com/v1',
    defaultModel: 'qwen3.7-plus',
    suggestedModels: ['qwen3.7-plus', 'qwen3.6-plus', 'qwen3.5-plus', 'kimi-k2.5', 'glm-5', 'MiniMax-M2.5'],
    supportsModelList: true,
    requiresApiKey: true,
    apiKeyPlaceholder: 'sk-sp-...',
    isCodingPlan: true,
  },
  {
    id: 'moonshot-global',
    region: 'cloud',
    provider: 'openai',
    baseUrl: 'https://api.moonshot.ai/v1',
    defaultModel: 'kimi-k3.1-pro',
    suggestedModels: ['kimi-k3.1-pro', 'kimi-k3.1-pro-highspeed', 'kimi-k3', 'kimi-k3.2-flash'],
    supportsModelList: true,
    requiresApiKey: true,
    apiKeyPlaceholder: 'sk-...',
  },
  {
    id: 'moonshot',
    region: 'cloud',
    provider: 'openai',
    baseUrl: 'https://api.moonshot.cn/v1',
    defaultModel: 'kimi-k3.1-pro',
    suggestedModels: ['kimi-k3.1-pro', 'kimi-k3.1-pro-highspeed', 'kimi-k3', 'kimi-k3.2-flash'],
    supportsModelList: true,
    requiresApiKey: true,
    apiKeyPlaceholder: 'sk-...',
  },
  {
    id: 'kimi-coding-global',
    region: 'cloud',
    provider: 'openai',
    baseUrl: 'https://api.kimi.ai/coding/v1',
    defaultModel: 'k3.1-pro',
    suggestedModels: ['k3.1-pro', 'k3.1-pro-highspeed', 'k3', 'kimi-for-coding'],
    supportsModelList: false,
    requiresApiKey: true,
    apiKeyPlaceholder: 'sk-kimi-...',
    isCodingPlan: true,
  },
  {
    id: 'kimi-coding',
    region: 'cloud',
    provider: 'openai',
    baseUrl: 'https://api.kimi.com/coding/v1',
    defaultModel: 'k3.1-pro',
    suggestedModels: ['k3.1-pro', 'k3.1-pro-highspeed', 'k3', 'kimi-for-coding'],
    supportsModelList: false,
    requiresApiKey: true,
    apiKeyPlaceholder: 'sk-kimi-...',
    isCodingPlan: true,
  },
  {
    id: 'minimax-global',
    region: 'cloud',
    provider: 'openai',
    baseUrl: 'https://api.minimax.io/v1',
    defaultModel: 'MiniMax-M4',
    suggestedModels: ['MiniMax-M4', 'MiniMax-M4-Highspeed', 'MiniMax-M3.1-Flash', 'MiniMax-M3'],
    supportsModelList: true,
    requiresApiKey: true,
    apiKeyPlaceholder: 'sk-api-...',
  },
  {
    id: 'minimax',
    region: 'cloud',
    provider: 'openai',
    baseUrl: 'https://api.minimaxi.com/v1',
    defaultModel: 'MiniMax-M4',
    suggestedModels: ['MiniMax-M4', 'MiniMax-M4-Highspeed', 'MiniMax-M3.1-Flash', 'MiniMax-M3'],
    supportsModelList: true,
    requiresApiKey: true,
    apiKeyPlaceholder: 'sk-api-...',
  },
  {
    id: 'minimax-coding-global',
    region: 'cloud',
    provider: 'anthropic',
    baseUrl: 'https://api.minimax.io/anthropic/v1',
    defaultModel: 'MiniMax-M4',
    suggestedModels: ['MiniMax-M4', 'MiniMax-M3.1-Flash', 'MiniMax-M3'],
    supportsModelList: false,
    requiresApiKey: true,
    apiKeyPlaceholder: 'sk-cp-...',
    isCodingPlan: true,
  },
  {
    id: 'minimax-coding',
    region: 'cloud',
    provider: 'anthropic',
    baseUrl: 'https://api.minimaxi.com/anthropic/v1',
    defaultModel: 'MiniMax-M4',
    suggestedModels: ['MiniMax-M4', 'MiniMax-M3.1-Flash', 'MiniMax-M3'],
    supportsModelList: false,
    requiresApiKey: true,
    apiKeyPlaceholder: 'sk-cp-...',
    isCodingPlan: true,
  },
  {
    id: 'volcengine',
    region: 'cloud',
    provider: 'openai',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    defaultModel: 'doubao-seed-2.1-pro',
    suggestedModels: ['doubao-seed-2.1-pro', 'doubao-seed-2.1-lite', 'deepseek-v4.1-flash'],
    supportsModelList: false,
    requiresApiKey: true,
    apiKeyPlaceholder: 'API Key',
  },
  {
    id: 'volcengine-coding',
    region: 'cloud',
    provider: 'openai',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/coding/v3',
    defaultModel: 'ark-code-latest',
    suggestedModels: ['ark-code-latest', 'doubao-seed-2.1-pro', 'doubao-seed-2.1-lite', 'deepseek-v4.1-flash', 'kimi-k3.1-pro', 'glm-5.4'],
    supportsModelList: false,
    requiresApiKey: true,
    apiKeyPlaceholder: 'API Key',
    isCodingPlan: true,
  },
  {
    id: 'siliconflow-global',
    region: 'cloud',
    provider: 'openai',
    baseUrl: 'https://api.siliconflow.com/v1',
    defaultModel: 'deepseek-ai/DeepSeek-V3.2',
    suggestedModels: ['deepseek-ai/DeepSeek-V3.2', 'deepseek-ai/DeepSeek-V4.1-Flash', 'Qwen/Qwen3-32B', 'Qwen/Qwen3-8B'],
    supportsModelList: true,
    requiresApiKey: true,
    apiKeyPlaceholder: 'sk-...',
  },
  {
    id: 'siliconflow',
    region: 'cloud',
    provider: 'openai',
    baseUrl: 'https://api.siliconflow.cn/v1',
    defaultModel: 'deepseek-ai/DeepSeek-V3.2',
    suggestedModels: ['deepseek-ai/DeepSeek-V3.2', 'deepseek-ai/DeepSeek-V4.1-Flash', 'Qwen/Qwen3-32B', 'Qwen/Qwen3-8B'],
    supportsModelList: true,
    requiresApiKey: true,
    apiKeyPlaceholder: 'sk-...',
  },
  {
    id: 'ollama',
    region: 'local',
    provider: 'openai',
    baseUrl: 'http://localhost:11434/v1',
    aliasBaseUrls: ['http://127.0.0.1:11434/v1', 'http://[::1]:11434/v1'],
    defaultModel: 'qwen3:8b',
    suggestedModels: ['qwen3:8b', 'llama3.2', 'deepseek-r1', 'gemma4'],
    supportsModelList: true,
    requiresApiKey: false,
    apiKeyPlaceholder: '',
  },
  {
    id: 'custom',
    region: 'custom',
    provider: 'openai',
    baseUrl: '',
    defaultModel: '',
    suggestedModels: [],
    supportsModelList: true,
    requiresApiKey: true,
    apiKeyPlaceholder: 'sk-...',
  },
];

function normalizePresetUrl(raw: string | undefined): string {
  const trimmed = normalizeBaseUrl(raw ?? '');
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    const pathname = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${pathname}`;
  } catch {
    return trimmed.toLowerCase();
  }
}

const PRESET_BY_ID = new Map<string, AiProviderPreset>(
  AI_PRESETS.map(preset => [preset.id, preset]),
);

const CUSTOM_PRESET = PRESET_BY_ID.get('custom')!;

const PRESET_BY_CONFIG_KEY = new Map<string, AiProviderPreset>();
for (const preset of AI_PRESETS) {
  if (preset.id === 'custom') continue;
  const urls = [preset.baseUrl, ...(preset.aliasBaseUrls ?? [])];
  for (const url of urls) {
    const normalized = normalizePresetUrl(url);
    if (!normalized) continue;
    const key = `${preset.provider}|${normalized}`;
    if (!PRESET_BY_CONFIG_KEY.has(key)) {
      PRESET_BY_CONFIG_KEY.set(key, preset);
    }
  }
}

export function getAiPresetById(id: string | undefined): AiProviderPreset | undefined {
  if (!id) return undefined;
  return PRESET_BY_ID.get(id.trim());
}

export function findAiPresetByConfig(
  provider: AiProviderKind | string | undefined,
  baseUrl: string | undefined,
): AiProviderPreset {
  if (!provider) return CUSTOM_PRESET;
  const normalizedUrl = normalizePresetUrl(baseUrl);
  if (!normalizedUrl) return CUSTOM_PRESET;
  return PRESET_BY_CONFIG_KEY.get(`${provider}|${normalizedUrl}`) ?? CUSTOM_PRESET;
}
