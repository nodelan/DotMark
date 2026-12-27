import { asRecord, webUrl } from '../sync/shared';
import {
  AiError,
  classifyAiHttpError,
  normalizeBaseUrl,
  postAiJson,
  redactAiSecret,
  type AiCompletionRequest,
  type AiConfig,
  type AiProvider,
} from './types';

const ANTHROPIC_VERSION = '2023-06-01';
const DEFAULT_MAX_TOKENS = 2_048;

function extractAnthropicText(payload: unknown, allowReasoningFallback = false): string {
  const root = asRecord(payload);
  const blocks = Array.isArray(root?.content) ? root.content : [];
  const text = blocks
    .map(block => {
      const record = asRecord(block);
      return record?.type === 'text' && typeof record.text === 'string' ? record.text : '';
    })
    .filter(Boolean)
    .join('\n')
    .trim();
  if (text || !allowReasoningFallback) return text;
  return blocks
    .map(block => {
      const record = asRecord(block);
      return record?.type === 'thinking' && typeof record.thinking === 'string' ? record.thinking : '';
    })
    .filter(Boolean)
    .join('\n')
    .trim();
}

export function createAnthropicProvider(config: AiConfig): AiProvider {
  const baseUrl = normalizeBaseUrl(config.baseUrl);
  const model = config.model.trim();
  const apiKey = config.apiKey.trim();

  async function complete(request: AiCompletionRequest): Promise<string> {
    if (!baseUrl || !webUrl(baseUrl)) {
      throw new AiError('AI_NOT_CONFIGURED', 'Anthropic base URL is missing or invalid');
    }
    if (!model) {
      throw new AiError('AI_NOT_CONFIGURED', 'Anthropic model is missing');
    }
    if (!apiKey) {
      throw new AiError('AI_NOT_CONFIGURED', 'Anthropic API key is missing');
    }

    const system = request.messages
      .filter(message => message.role === 'system')
      .map(message => message.content.trim())
      .filter(Boolean)
      .join('\n\n');
    const messages = request.messages
      .filter(message => message.role !== 'system')
      .map(message => ({ role: 'user' as const, content: message.content }));

    const buildBody = (includeTemperature: boolean): Record<string, unknown> => ({
      model,
      max_tokens: request.maxTokens ?? DEFAULT_MAX_TOKENS,
      ...(includeTemperature ? { temperature: request.temperature ?? 0.2 } : {}),
      ...(system ? { system } : {}),
      messages: messages.length ? messages : [{ role: 'user', content: '' }],
    });

    const headers = {
      'x-api-key': apiKey,
      'anthropic-version': ANTHROPIC_VERSION,
      'anthropic-dangerous-direct-browser-access': 'true',
    };
    const postMessages = (includeTemperature: boolean) => postAiJson(
      `${baseUrl}/messages`,
      headers,
      buildBody(includeTemperature),
      {
        timeoutMs: request.timeoutMs,
        signal: request.signal,
        redactKey: apiKey,
      },
    );

    const shouldSendTemp = !request.omitTemperature;
    let data: unknown;
    try {
      data = await postMessages(shouldSendTemp);
    } catch (error) {
      if (
        shouldSendTemp
        && error instanceof AiError
        && error.code === 'AI_NETWORK_ERROR'
        && /temperature|温度|溫度/i.test(error.message)
      ) {
        data = await postMessages(false);
      } else {
        throw error;
      }
    }
    const root = asRecord(data);
    const errorRecord = asRecord(root?.error);
    if (errorRecord && typeof errorRecord.message === 'string' && errorRecord.message.trim()) {
      const detail = redactAiSecret(errorRecord.message.trim(), apiKey).slice(0, 240);
      const rawError = redactAiSecret(JSON.stringify(errorRecord), apiKey).slice(0, 1_000);
      throw new AiError(classifyAiHttpError(400, detail, rawError), detail);
    }
    const text = extractAnthropicText(data, Boolean(request.allowReasoningFallback));
    if (!text) {
      const stopReason = typeof root?.stop_reason === 'string' ? root.stop_reason : '';
      throw new AiError(
        'AI_INVALID_RESPONSE',
        stopReason === 'max_tokens'
          ? 'Anthropic output truncated by max_tokens before completing response'
          : 'Anthropic returned empty content',
      );
    }
    return text;
  }

  async function testConnection(): Promise<{ ok: boolean; detail?: string }> {
    try {
      await complete({
        messages: [{ role: 'user', content: 'Reply with OK.' }],
        maxTokens: 1_024,
        omitTemperature: true,
        allowReasoningFallback: true,
        timeoutMs: 25_000,
      });
      return { ok: true, detail: model };
    } catch (err) {
      return { ok: false, detail: redactAiSecret(err instanceof Error ? err.message : String(err), apiKey) };
    }
  }

  return { kind: 'anthropic', complete, testConnection };
}
