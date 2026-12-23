import { asRecord, webUrl } from '../sync/shared';
import {
  AiError,
  classifyAiHttpError,
  isLocalhostUrl,
  normalizeBaseUrl,
  postAiJson,
  redactAiSecret,
  type AiCompletionRequest,
  type AiConfig,
  type AiProvider,
} from './types';

const OPENAI_REASONING_MODEL_PATTERN = /^(?:o[134](?:$|-)|gpt-5(?:$|-))/i;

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

    const isReasoningModel = OPENAI_REASONING_MODEL_PATTERN.test(model);
    const headers: Record<string, string> = {};
    if (apiKey) headers.authorization = `Bearer ${apiKey}`;

    const postCompletion = (opts: {
      includeResponseFormat: boolean;
      useMaxCompletionTokens: boolean;
      includeTemperature: boolean;
    }) => {
      const effectiveMaxTokens = request.maxTokens
        ? (opts.useMaxCompletionTokens ? Math.max(request.maxTokens, 1_024) : request.maxTokens)
        : undefined;
      const body: Record<string, unknown> = {
        model,
        messages: request.messages,
        ...(opts.includeTemperature ? { temperature: request.temperature ?? 0.2 } : {}),
        ...(effectiveMaxTokens
          ? (opts.useMaxCompletionTokens
            ? { max_completion_tokens: effectiveMaxTokens }
            : { max_tokens: effectiveMaxTokens })
          : {}),
        ...(opts.includeResponseFormat ? { response_format: { type: 'json_object' } } : {}),
      };
      return postAiJson(`${baseUrl}/chat/completions`, headers, body, {
        timeoutMs: request.timeoutMs,
        signal: request.signal,
        redactKey: apiKey,
      });
    };

    const opts = {
      includeResponseFormat: Boolean(request.jsonMode),
      useMaxCompletionTokens: isReasoningModel,
      includeTemperature: !isReasoningModel,
    };

    let data: unknown;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        data = await postCompletion(opts);
        break;
      } catch (error) {
        if (!(error instanceof AiError) || error.code !== 'AI_NETWORK_ERROR') {
          throw error;
        }
        let adjusted = false;
        if (opts.includeResponseFormat && /response_format|json_object/i.test(error.message)) {
          opts.includeResponseFormat = false;
          adjusted = true;
        }
        if (!opts.useMaxCompletionTokens && request.maxTokens && /max_completion_tokens|max_tokens/i.test(error.message)) {
          opts.useMaxCompletionTokens = true;
          adjusted = true;
        }
        if (opts.includeTemperature && /temperature/i.test(error.message)) {
          opts.includeTemperature = false;
          adjusted = true;
        }
        if (!adjusted || attempt === 3) {
          throw error;
        }
      }
    }

    const root = asRecord(data);
    const errorRecord = asRecord(root?.error);
    if (errorRecord && typeof errorRecord.message === 'string' && errorRecord.message.trim()) {
      const detail = redactAiSecret(errorRecord.message.trim(), apiKey).slice(0, 240);
      const rawError = redactAiSecret(JSON.stringify(errorRecord), apiKey).slice(0, 1_000);
      throw new AiError(classifyAiHttpError(400, detail, rawError), detail);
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
      return { ok: false, detail: redactAiSecret(err instanceof Error ? err.message : String(err), apiKey) };
    }
  }

  return { kind: 'openai', complete, testConnection };
}
