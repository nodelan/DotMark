import { asRecord, webUrl } from '../sync/shared';
import {
  AiError,
  isLocalhostUrl,
  normalizeBaseUrl,
  postAiJson,
  type AiCompletionRequest,
  type AiConfig,
  type AiProvider,
} from './types';

function extractOpenAiText(payload: unknown): string {
  const root = asRecord(payload);
  const choices = Array.isArray(root?.choices) ? root.choices : [];
  const first = asRecord(choices[0]);
  const message = asRecord(first?.message);
  const content = message?.content;

  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    return content
      .map(part => {
        const record = asRecord(part);
        return typeof record?.text === 'string' ? record.text : '';
      })
      .filter(Boolean)
      .join('\n')
      .trim();
  }
  return '';
}

export function createOpenAiProvider(config: AiConfig): AiProvider {
  const baseUrl = normalizeBaseUrl(config.baseUrl);
  const model = config.model.trim();
  const apiKey = config.apiKey.trim();
  const localEndpoint = isLocalhostUrl(baseUrl);

  async function complete(request: AiCompletionRequest): Promise<string> {
    if (!baseUrl || !webUrl(baseUrl)) {
      throw new AiError('AI_NOT_CONFIGURED', 'OpenAI-compatible base URL is missing or invalid');
    }
    if (!model) {
      throw new AiError('AI_NOT_CONFIGURED', 'OpenAI-compatible model is missing');
    }
    if (!apiKey && !localEndpoint) {
      throw new AiError('AI_NOT_CONFIGURED', 'API key is required for remote OpenAI-compatible endpoints');
    }

    const headers: Record<string, string> = {};
    if (apiKey) headers.authorization = `Bearer ${apiKey}`;

    const body: Record<string, unknown> = {
      model,
      messages: request.messages,
      temperature: request.temperature ?? 0.2,
      ...(request.maxTokens ? { max_tokens: request.maxTokens } : {}),
      ...(request.jsonMode ? { response_format: { type: 'json_object' } } : {}),
    };

    const data = await postAiJson(`${baseUrl}/chat/completions`, headers, body, {
      timeoutMs: request.timeoutMs,
      signal: request.signal,
    });
    const text = extractOpenAiText(data);
    if (!text) {
      throw new AiError('AI_INVALID_RESPONSE', 'OpenAI-compatible provider returned empty content');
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

  return { kind: 'openai', complete, testConnection };
}
