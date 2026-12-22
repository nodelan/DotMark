import { asRecord, webUrl } from '../sync/shared';
import {
  AiError,
  normalizeBaseUrl,
  postAiJson,
  type AiCompletionRequest,
  type AiConfig,
  type AiProvider,
} from './types';

const ANTHROPIC_VERSION = '2023-06-01';
const DEFAULT_MAX_TOKENS = 2_048;

function extractAnthropicText(payload: unknown): string {
  const root = asRecord(payload);
  const blocks = Array.isArray(root?.content) ? root.content : [];
  return blocks
    .map(block => {
      const record = asRecord(block);
      return record?.type === 'text' && typeof record.text === 'string' ? record.text : '';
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

    const body: Record<string, unknown> = {
      model,
      max_tokens: request.maxTokens ?? DEFAULT_MAX_TOKENS,
      temperature: request.temperature ?? 0.2,
      ...(system ? { system } : {}),
      messages: messages.length ? messages : [{ role: 'user', content: '' }],
    };

    const data = await postAiJson(
      `${baseUrl}/messages`,
      {
        'x-api-key': apiKey,
        'anthropic-version': ANTHROPIC_VERSION,
      },
      body,
      {
        timeoutMs: request.timeoutMs,
        signal: request.signal,
      },
    );
    const text = extractAnthropicText(data);
    if (!text) {
      throw new AiError('AI_INVALID_RESPONSE', 'Anthropic returned empty content');
    }
    return text;
  }

  async function testConnection(): Promise<{ ok: boolean; detail?: string }> {
    try {
      await complete({
        messages: [{ role: 'user', content: 'Reply with OK.' }],
        maxTokens: 16,
        temperature: 0,
        timeoutMs: 15_000,
      });
      return { ok: true, detail: model };
    } catch (err) {
      return { ok: false, detail: err instanceof Error ? err.message : String(err) };
    }
  }

  return { kind: 'anthropic', complete, testConnection };
}
