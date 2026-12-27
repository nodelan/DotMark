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

const GEMINI_FLASH_THINKING_PATTERN = /^gemini-(?:2\.5|3(?:\.\d+)?)-flash/i;
const GEMINI_THINKING_PATTERN = /^gemini-(?:2\.5|3(?:\.\d+)?)(?:-|$)/i;

function extractGeminiText(
  payload: unknown,
  allowReasoningFallback = false,
): { text: string; hadThoughtOnly: boolean } {
  const root = asRecord(payload);
  const candidates = Array.isArray(root?.candidates) ? root.candidates : [];
  const first = asRecord(candidates[0]);
  const content = asRecord(first?.content);
  const parts = Array.isArray(content?.parts) ? content.parts : [];
  const answerParts: string[] = [];
  const thoughtParts: string[] = [];
  for (const part of parts) {
    const record = asRecord(part);
    if (typeof record?.text !== 'string' || !record.text) continue;
    if (record.thought === true) {
      thoughtParts.push(record.text);
      continue;
    }
    answerParts.push(record.text);
  }
  const answer = answerParts.join('\n').trim();
  if (answer) return { text: answer, hadThoughtOnly: false };
  const thought = thoughtParts.join('\n').trim();
  if (allowReasoningFallback && thought) return { text: thought, hadThoughtOnly: false };
  return { text: '', hadThoughtOnly: Boolean(thought) };
}

export function createGeminiProvider(config: AiConfig): AiProvider {
  const baseUrl = normalizeBaseUrl(config.baseUrl);
  const model = config.model.trim().replace(/^models\//i, '');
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

    const isGeminiFlashThinking = GEMINI_FLASH_THINKING_PATTERN.test(model);
    const isGeminiThinking = GEMINI_THINKING_PATTERN.test(model);

    const buildBody = (disableThinking: boolean): Record<string, unknown> => {
      const effectiveMaxTokens = request.maxTokens
        ? (request.jsonMode && request.maxTokens >= 1_024
          ? Math.max(request.maxTokens, 8_192)
          : isGeminiThinking && !disableThinking
            ? Math.max(request.maxTokens, 2_048)
            : request.maxTokens)
        : undefined;
      const generationConfig: Record<string, unknown> = {
        ...(!request.omitTemperature ? { temperature: request.temperature ?? 0.2 } : {}),
        ...(effectiveMaxTokens ? { maxOutputTokens: effectiveMaxTokens } : {}),
        ...(request.jsonMode ? { responseMimeType: 'application/json' } : {}),
        ...(disableThinking ? { thinkingConfig: { thinkingBudget: 0 } } : {}),
      };
      return {
        ...(systemText ? { systemInstruction: { parts: [{ text: systemText }] } } : {}),
        contents: userContents.length ? userContents : [{ role: 'user', parts: [{ text: '' }] }],
        generationConfig,
      };
    };

    const endpoint = `${baseUrl}/models/${encodeURIComponent(model)}:generateContent`;
    const postGenerate = (disableThinking: boolean) => postAiJson(
      endpoint,
      { 'x-goog-api-key': apiKey },
      buildBody(disableThinking),
      {
        timeoutMs: request.timeoutMs,
        signal: request.signal,
        redactKey: apiKey,
      },
    );

    let data: unknown;
    try {
      data = await postGenerate(isGeminiFlashThinking);
    } catch (error) {
      if (
        isGeminiFlashThinking
        && error instanceof AiError
        && error.code === 'AI_NETWORK_ERROR'
        && /thinking[_\s-]?config|thinking[_\s-]?budget/i.test(error.message)
      ) {
        data = await postGenerate(false);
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

    const { text, hadThoughtOnly } = extractGeminiText(data, Boolean(request.allowReasoningFallback));
    if (!text) {
      const first = asRecord(Array.isArray(root?.candidates) ? root.candidates[0] : undefined);
      const finishReason = typeof first?.finishReason === 'string' ? first.finishReason : '';
      throw new AiError(
        'AI_INVALID_RESPONSE',
        finishReason === 'MAX_TOKENS' || hadThoughtOnly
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

  return { kind: 'gemini', complete, testConnection };
}
