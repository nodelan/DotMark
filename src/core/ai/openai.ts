import { asRecord, webUrl } from '../sync/shared';
import {
  AiError,
  classifyAiHttpError,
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

    const postCompletion = (includeResponseFormat: boolean) => {
      const body: Record<string, unknown> = {
        model,
        messages: request.messages,
        temperature: request.temperature ?? 0.2,
        ...(request.maxTokens ? { max_tokens: request.maxTokens } : {}),
        ...(includeResponseFormat ? { response_format: { type: 'json_object' } } : {}),
      };
      return postAiJson(`${baseUrl}/chat/completions`, headers, body, {
        timeoutMs: request.timeoutMs,
        signal: request.signal,
      });
    };

    let data: unknown;
    try {
      data = await postCompletion(Boolean(request.jsonMode));
    } catch (error) {
      if (
        request.jsonMode
        && error instanceof AiError
        && error.code === 'AI_NETWORK_ERROR'
        && /response_format|json_object/i.test(error.message)
      ) {
        data = await postCompletion(false);
      } else {
        throw error;
      }
    }

    const root = asRecord(data);
    const errorRecord = asRecord(root?.error);
    if (errorRecord && typeof errorRecord.message === 'string' && errorRecord.message.trim()) {
      const detail = errorRecord.message.trim().slice(0, 240);
      throw new AiError(classifyAiHttpError(400, detail, JSON.stringify(errorRecord).slice(0, 1_000)), detail);
    }

    const text = extractOpenAiText(data);
    if (!text) {
      const choices = Array.isArray(root?.choices) ? root.choices : [];
      const first = asRecord(choices[0]);
      const finishReason = typeof first?.finish_reason === 'string' ? first.finish_reason : '';
      throw new AiError(
        'AI_INVALID_RESPONSE',
        finishReason === 'length'
          ? 'OpenAI-compatible output truncated by max_tokens before completing response'
          : 'OpenAI-compatible provider returned empty content',
      );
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
