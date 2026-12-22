import {
  AiError,
  DEFAULT_AI_TIMEOUT_MS,
  type AiCompletionRequest,
  type AiConfig,
  type AiProvider,
} from './types';

interface ChromeNanoSession {
  prompt(input: string, options?: { signal?: AbortSignal }): Promise<string>;
  destroy?: () => void;
}

interface ModernLanguageModelApi {
  availability?: () => Promise<string>;
  create: (options?: Record<string, unknown>) => Promise<ChromeNanoSession>;
}

interface LegacyLanguageModelApi {
  capabilities?: () => Promise<{ available?: string }>;
  availability?: () => Promise<string>;
  create: (options?: Record<string, unknown>) => Promise<ChromeNanoSession>;
}

type GlobalWithChromeAi = typeof globalThis & {
  LanguageModel?: ModernLanguageModelApi;
  ai?: { languageModel?: LegacyLanguageModelApi };
};

export interface ChromeNanoAvailability {
  available: boolean;
  status: string;
  reason?: string;
}

function resolvePromptApi():
  | { kind: 'modern'; api: ModernLanguageModelApi }
  | { kind: 'legacy'; api: LegacyLanguageModelApi }
  | null {
  const scope = globalThis as GlobalWithChromeAi;
  if (scope.LanguageModel && typeof scope.LanguageModel.create === 'function') {
    return { kind: 'modern', api: scope.LanguageModel };
  }
  if (scope.ai?.languageModel && typeof scope.ai.languageModel.create === 'function') {
    return { kind: 'legacy', api: scope.ai.languageModel };
  }
  return null;
}

export async function checkChromeNanoAvailability(): Promise<ChromeNanoAvailability> {
  const resolved = resolvePromptApi();
  if (!resolved) {
    return {
      available: false,
      status: 'unsupported',
      reason: 'Chrome Built-in AI Prompt API is not available in this browser',
    };
  }

  try {
    let status = 'available';
    if (resolved.kind === 'modern') {
      status = typeof resolved.api.availability === 'function'
        ? String(await resolved.api.availability())
        : 'available';
    } else if (typeof resolved.api.capabilities === 'function') {
      const caps = await resolved.api.capabilities();
      status = String(caps?.available ?? 'no');
    } else if (typeof resolved.api.availability === 'function') {
      status = String(await resolved.api.availability());
    }

    if (status === 'available' || status === 'readily') {
      return { available: true, status };
    }
    if (status === 'downloadable' || status === 'downloading' || status === 'after-download') {
      return {
        available: false,
        status,
        reason: `Chrome built-in Gemini Nano model is not ready yet (${status})`,
      };
    }
    return {
      available: false,
      status,
      reason: `Chrome built-in AI is unavailable (${status})`,
    };
  } catch (err) {
    return {
      available: false,
      status: 'error',
      reason: err instanceof Error ? err.message : 'Failed to probe Chrome built-in AI availability',
    };
  }
}

async function runWithTimeout<T>(task: Promise<T>, timeoutMs: number, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) throw new AiError('AI_TIMEOUT', 'AI request aborted');
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      task,
      new Promise<never>((_, reject) => {
        timer = globalThis.setTimeout(() => reject(new AiError('AI_TIMEOUT', 'Chrome built-in AI request timed out')), timeoutMs);
        if (signal) {
          onAbort = () => reject(new AiError('AI_TIMEOUT', 'AI request aborted'));
          signal.addEventListener('abort', onAbort, { once: true });
        }
      }),
    ]);
  } finally {
    if (timer !== undefined) globalThis.clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
  }
}

export function createChromeNanoProvider(_config?: AiConfig): AiProvider {
  void _config;

  async function complete(request: AiCompletionRequest): Promise<string> {
    const resolved = resolvePromptApi();
    if (!resolved) {
      throw new AiError('AI_UNAVAILABLE', 'Chrome Built-in AI Prompt API is not available in this browser');
    }

    const probe = await checkChromeNanoAvailability();
    if (!probe.available) {
      throw new AiError('AI_UNAVAILABLE', probe.reason ?? 'Chrome built-in AI is unavailable');
    }

    const systemText = request.messages
      .filter(message => message.role === 'system')
      .map(message => message.content.trim())
      .filter(Boolean)
      .join('\n\n');
    const userText = request.messages
      .filter(message => message.role !== 'system')
      .map(message => message.content.trim())
      .filter(Boolean)
      .join('\n\n');

    const timeoutMs = Math.max(1, request.timeoutMs ?? DEFAULT_AI_TIMEOUT_MS);
    let session: ChromeNanoSession | undefined;
    let promptInput = userText;

    try {
      if (resolved.kind === 'modern') {
        const options = systemText ? { initialPrompts: [{ role: 'system', content: systemText }] } : undefined;
        try {
          session = await runWithTimeout(resolved.api.create(options), timeoutMs, request.signal);
        } catch (err) {
          if (err instanceof AiError) throw err;
          session = await runWithTimeout(resolved.api.create(), timeoutMs, request.signal);
          promptInput = systemText ? `${systemText}\n\n${userText}` : userText;
        }
      } else {
        const options = systemText ? { systemPrompt: systemText } : undefined;
        try {
          session = await runWithTimeout(resolved.api.create(options), timeoutMs, request.signal);
        } catch (err) {
          if (err instanceof AiError) throw err;
          session = await runWithTimeout(resolved.api.create(), timeoutMs, request.signal);
          promptInput = systemText ? `${systemText}\n\n${userText}` : userText;
        }
      }

      const raw = await runWithTimeout(session.prompt(promptInput), timeoutMs, request.signal);
      const trimmed = typeof raw === 'string' ? raw.trim() : '';
      if (!trimmed) {
        throw new AiError('AI_INVALID_RESPONSE', 'Chrome built-in AI returned empty content');
      }
      return trimmed;
    } catch (err) {
      if (err instanceof AiError) throw err;
      throw new AiError('AI_UNAVAILABLE', err instanceof Error ? err.message : 'Chrome built-in AI prompt failed');
    } finally {
      try {
        session?.destroy?.();
      } catch {
        // Ignore session cleanup errors.
      }
    }
  }

  async function testConnection(): Promise<{ ok: boolean; detail?: string }> {
    try {
      await complete({
        messages: [{ role: 'user', content: 'Reply with OK.' }],
        maxTokens: 16,
        temperature: 0,
        timeoutMs: 15_000,
      });
      return { ok: true, detail: 'gemini-nano' };
    } catch (err) {
      return { ok: false, detail: err instanceof Error ? err.message : String(err) };
    }
  }

  return { kind: 'chrome', complete, testConnection };
}
