import { asRecord, webUrl } from '../sync/shared';
import {
  AiError,
  normalizeBaseUrl,
  postAiJson,
  type AiCompletionRequest,
  type AiConfig,
  type AiProvider,
} from './types';

function extractGeminiText(payload: unknown): string {
  const root = asRecord(payload);
  const candidates = Array.isArray(root?.candidates) ? root.candidates : [];
  const first = asRecord(candidates[0]);
  const content = asRecord(first?.content);
  const parts = Array.isArray(content?.parts) ? content.parts : [];
  const answerParts: string[] = [];
  const fallbackParts: string[] = [];
  for (const part of parts) {
    const record = asRecord(part);
    if (typeof record?.text !== 'string' || !record.text) continue;
    fallbackParts.push(record.text);
    if (record.thought !== true) answerParts.push(record.text);
  }
  return (answerParts.length ? answerParts : fallbackParts).join('\n').trim();
}

export function createGeminiProvider(config: AiConfig): AiProvider {
  const baseUrl = normalizeBaseUrl(config.baseUrl);
  const model = config.model.trim();
  const apiKey = config.apiKey.trim();

  async function complete(request: AiCompletionRequest): Promise<string> {
    if (!baseUrl || !webUrl(baseUrl)) {
      throw new AiError('AI_NOT_CONFIGURED', 'Gemini base URL is missing or invalid');
    }
    if (!model) {
      throw new AiError('AI_NOT_CONFIGURED', 'Gemini model is missing');
    }
    if (!apiKey) {
      throw new AiError('AI_NOT_CONFIGURED', 'Gemini API key is missing');
    }

    const systemText = request.messages
      .filter(message => message.role === 'system')
      .map(message => message.content.trim())
      .filter(Boolean)
      .join('\n\n');
    const userContents = request.messages
      .filter(message => message.role !== 'system')
      .map(message => ({ role: 'user', parts: [{ text: message.content }] }));

    const effectiveMaxTokens = request.maxTokens
      ? (request.jsonMode && request.maxTokens >= 1_024 ? Math.max(request.maxTokens, 8_192) : request.maxTokens)
      : undefined;
    const generationConfig: Record<string, unknown> = {
      temperature: request.temperature ?? 0.2,
      ...(effectiveMaxTokens ? { maxOutputTokens: effectiveMaxTokens } : {}),
      ...(request.jsonMode ? { responseMimeType: 'application/json' } : {}),
    };

    const body: Record<string, unknown> = {
      ...(systemText ? { systemInstruction: { parts: [{ text: systemText }] } } : {}),
      contents: userContents.length ? userContents : [{ role: 'user', parts: [{ text: '' }] }],
      generationConfig,
    };

    const endpoint = `${baseUrl}/models/${encodeURIComponent(model)}:generateContent`;
    const data = await postAiJson(
      endpoint,
      { 'x-goog-api-key': apiKey },
      body,
      {
        timeoutMs: request.timeoutMs,
        signal: request.signal,
      },
    );
    const text = extractGeminiText(data);
    if (!text) {
      const root = asRecord(data);
      const first = asRecord(Array.isArray(root?.candidates) ? root.candidates[0] : undefined);
      const finishReason = typeof first?.finishReason === 'string' ? first.finishReason : '';
      throw new AiError(
        'AI_INVALID_RESPONSE',
        finishReason === 'MAX_TOKENS'
          ? 'Gemini output truncated by maxOutputTokens before completing response'
          : 'Gemini returned empty content',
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

  return { kind: 'gemini', complete, testConnection };
}
