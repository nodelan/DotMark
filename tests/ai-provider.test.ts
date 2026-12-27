import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AI_BATCH_TIMEOUT_MS,
  AiError,
  aiOriginPattern,
  buildClassifyMessages,
  buildOrganizeBoardMessages,
  classifyPageToProject,
  createAiProvider,
  DEFAULT_AI_PRESETS,
  generateBoardLens,
  generatePageSummary,
  hasAiHostPermission,
  isAiConfigReady,
  isLocalhostUrl,
  normalizeAiConfig,
  parseJsonPayload,
  planBoardOrganization,
  planBookmarkOrganization,
  requestAiHostPermission,
  testAiConnection,
  type AiConfig,
  type AiProviderKind,
} from '../src/core/ai';

function jsonResponse(body: unknown, status = 200, statusText = 'OK'): Response {
  return new Response(JSON.stringify(body), {
    status,
    statusText,
    headers: { 'content-type': 'application/json' },
  });
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('AI config normalization, readiness, and host permissions', () => {
  it('applies presets, detects localhost URLs, computes MV3 origin patterns, and safely degrades legacy chrome config', async () => {
    expect(AI_BATCH_TIMEOUT_MS).toBe(60_000);
    expect(Object.keys(DEFAULT_AI_PRESETS).sort()).toEqual(['anthropic', 'gemini', 'openai']);
    expect(normalizeAiConfig({ provider: 'openai', apiKey: ' sk-123 ', baseUrl: 'https://api.deepseek.com/v1///', model: '' })).toEqual({
      provider: 'openai',
      apiKey: 'sk-123',
      baseUrl: 'https://api.deepseek.com/v1',
      model: DEFAULT_AI_PRESETS.openai.model,
    });

    const legacyChrome = {
      provider: 'chrome' as unknown as AiProviderKind,
      apiKey: '',
      baseUrl: 'http://localhost:11434/v1',
      model: 'gemini-nano',
    };
    expect(normalizeAiConfig(legacyChrome)).toEqual({
      provider: 'openai',
      apiKey: '',
      baseUrl: 'http://localhost:11434/v1',
      model: 'gemini-nano',
    });

    expect(isLocalhostUrl('http://localhost:11434/v1')).toBe(true);
    expect(isLocalhostUrl('http://127.0.0.1:8080/v1')).toBe(true);
    expect(isLocalhostUrl('https://api.openai.com/v1')).toBe(false);

    expect(isAiConfigReady(undefined)).toBe(false);
    expect(isAiConfigReady({ provider: 'openai', apiKey: '', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' })).toBe(false);
    expect(isAiConfigReady({ provider: 'openai', apiKey: '', baseUrl: 'http://localhost:11434/v1', model: 'llama3.2' })).toBe(true);
    expect(isAiConfigReady({ provider: 'anthropic', apiKey: '', baseUrl: 'http://localhost:8000', model: 'claude-3-5-haiku-latest' })).toBe(false);
    expect(isAiConfigReady(legacyChrome)).toBe(false);

    expect(aiOriginPattern({ provider: 'openai', baseUrl: 'https://api.deepseek.com/v1' })).toBe('https://api.deepseek.com/*');
    expect(aiOriginPattern({ provider: 'openai', baseUrl: 'http://localhost:11434/v1' })).toBe('http://localhost/*');
    expect(aiOriginPattern({ provider: legacyChrome.provider, baseUrl: '' })).toBeUndefined();

    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    expect(await testAiConnection(legacyChrome)).toMatchObject({ ok: false, errorCode: 'AI_NOT_CONFIGURED' });
    expect(fetchMock).toHaveBeenCalledTimes(0);
  });

  it('checks and requests chrome.permissions for remote providers and denies invalid legacy providers', async () => {
    const contains = vi.fn().mockResolvedValue(true);
    const request = vi.fn().mockResolvedValue(true);
    vi.stubGlobal('chrome', { permissions: { contains, request } });

    const legacyProvider = 'chrome' as unknown as AiProviderKind;
    expect(await hasAiHostPermission({ provider: legacyProvider, baseUrl: '' })).toBe(false);
    expect(await requestAiHostPermission({ provider: legacyProvider, baseUrl: '' })).toBe(false);
    expect(contains).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();

    expect(await hasAiHostPermission({ provider: 'gemini', baseUrl: DEFAULT_AI_PRESETS.gemini.baseUrl })).toBe(true);
    expect(contains).toHaveBeenCalledWith({ origins: ['https://generativelanguage.googleapis.com/*'] });
    expect(await requestAiHostPermission({ provider: 'anthropic', baseUrl: DEFAULT_AI_PRESETS.anthropic.baseUrl })).toBe(true);
    expect(request).toHaveBeenCalledWith({ origins: ['https://api.anthropic.com/*'] });
  });
});

describe('Privacy redline: unconfigured providers never call fetch', () => {
  it('throws AI_NOT_CONFIGURED with 0 fetch calls for remote providers without apiKey', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const unconfiguredOpenAi: AiConfig = { provider: 'openai', apiKey: '   ', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' };
    const unconfiguredAnthropic: AiConfig = { provider: 'anthropic', apiKey: '', baseUrl: 'https://api.anthropic.com/v1', model: 'claude-3-5-haiku-latest' };
    const unconfiguredGemini: AiConfig = { provider: 'gemini', apiKey: '', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', model: 'gemini-2.5-flash' };

    await expect(createAiProvider(unconfiguredOpenAi).complete({ messages: [{ role: 'user', content: 'Hi' }] }))
      .rejects.toMatchObject({ name: 'AiError', code: 'AI_NOT_CONFIGURED' });
    await expect(createAiProvider(unconfiguredAnthropic).complete({ messages: [{ role: 'user', content: 'Hi' }] }))
      .rejects.toMatchObject({ name: 'AiError', code: 'AI_NOT_CONFIGURED' });
    await expect(createAiProvider(unconfiguredGemini).complete({ messages: [{ role: 'user', content: 'Hi' }] }))
      .rejects.toMatchObject({ name: 'AiError', code: 'AI_NOT_CONFIGURED' });

    const testResult = await testAiConnection(unconfiguredOpenAi);
    expect(testResult).toMatchObject({ ok: false, errorCode: 'AI_NOT_CONFIGURED' });
    await expect(generatePageSummary(unconfiguredOpenAi, { title: 'T', url: 'https://example.com', language: 'en' }))
      .rejects.toMatchObject({ code: 'AI_NOT_CONFIGURED' });

    expect(fetchMock).toHaveBeenCalledTimes(0);
  });
});

describe('Remote AI providers (OpenAI-compatible, Anthropic, Gemini)', () => {
  it('calls OpenAI-compatible DeepSeek endpoint with privacy flags and maps HTTP 401/429 errors', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ choices: [{ message: { content: '{"summary":"Concise summary"}' } }] }))
      .mockResolvedValueOnce(jsonResponse({ error: { message: 'Invalid API key' } }, 401, 'Unauthorized'))
      .mockResolvedValueOnce(jsonResponse({ error: { message: 'Too many requests' } }, 429, 'Too Many Requests'));
    vi.stubGlobal('fetch', fetchMock);

    const config: AiConfig = {
      provider: 'openai',
      apiKey: 'ds-secret-key',
      baseUrl: 'https://api.deepseek.com/v1/',
      model: 'deepseek-chat',
    };
    const provider = createAiProvider(config);
    const output = await provider.complete({
      messages: [
        { role: 'system', content: 'Return JSON.' },
        { role: 'user', content: 'Hello' },
      ],
      jsonMode: true,
      maxTokens: 120,
    });

    expect(output).toBe('{"summary":"Concise summary"}');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.deepseek.com/v1/chat/completions');
    expect(init.credentials).toBe('omit');
    expect(init.referrerPolicy).toBe('no-referrer');
    expect(init.headers).toMatchObject({
      'content-type': 'application/json',
      authorization: 'Bearer ds-secret-key',
    });
    expect(JSON.parse(String(init.body))).toMatchObject({
      model: 'deepseek-chat',
      response_format: { type: 'json_object' },
      max_tokens: 120,
    });

    await expect(provider.complete({ messages: [{ role: 'user', content: 'Auth test' }] }))
      .rejects.toMatchObject({ code: 'AI_AUTH_FAILED' });
    await expect(provider.complete({ messages: [{ role: 'user', content: 'Rate test' }] }))
      .rejects.toMatchObject({ code: 'AI_RATE_LIMITED' });
  });

  it('allows local Ollama via OpenAI-compatible localhost URL without an API key', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({
      choices: [{ message: { content: 'OK' } }],
    }));
    vi.stubGlobal('fetch', fetchMock);

    const ollamaConfig: AiConfig = {
      provider: 'openai',
      apiKey: '',
      baseUrl: 'http://127.0.0.1:11434/v1/',
      model: 'qwen2.5:7b',
    };
    const res = await testAiConnection(ollamaConfig);
    expect(res).toEqual({ ok: true, detail: 'qwen2.5:7b' });

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:11434/v1/chat/completions');
    expect((init.headers as Record<string, string>).authorization).toBeUndefined();
    expect(init.credentials).toBe('omit');
    expect(init.referrerPolicy).toBe('no-referrer');
  });

  it('calls Anthropic Messages API with x-api-key, anthropic-version, and top-level system field', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({
      content: [{ type: 'text', text: '{"summary":"Anthropic summary"}' }],
    }));
    vi.stubGlobal('fetch', fetchMock);

    const config: AiConfig = {
      provider: 'anthropic',
      apiKey: 'sk-ant-test',
      baseUrl: 'https://api.anthropic.com/v1/',
      model: 'claude-3-5-haiku-latest',
    };
    const out = await createAiProvider(config).complete({
      messages: [
        { role: 'system', content: 'System rule 1' },
        { role: 'user', content: 'User payload' },
      ],
      maxTokens: 256,
    });

    expect(out).toBe('{"summary":"Anthropic summary"}');
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.anthropic.com/v1/messages');
    expect(init.credentials).toBe('omit');
    expect(init.referrerPolicy).toBe('no-referrer');
    expect(init.headers).toMatchObject({
      'content-type': 'application/json',
      'x-api-key': 'sk-ant-test',
      'anthropic-version': '2023-06-01',
    });
    expect(JSON.parse(String(init.body))).toEqual({
      model: 'claude-3-5-haiku-latest',
      max_tokens: 256,
      temperature: 0.2,
      system: 'System rule 1',
      messages: [{ role: 'user', content: 'User payload' }],
    });
  });

  it('calls Gemini API with x-goog-api-key header (never query param) and systemInstruction', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({
      candidates: [{ content: { parts: [{ text: '{"summary":"Gemini summary"}' }] } }],
    }));
    vi.stubGlobal('fetch', fetchMock);

    const config: AiConfig = {
      provider: 'gemini',
      apiKey: 'AIza-secret-test',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta/',
      model: 'gemini-2.5-flash',
    };
    const out = await createAiProvider(config).complete({
      messages: [
        { role: 'system', content: 'Be terse.' },
        { role: 'user', content: 'Summarize this.' },
      ],
      jsonMode: true,
      maxTokens: 300,
    });

    expect(out).toBe('{"summary":"Gemini summary"}');
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent');
    expect(url).not.toContain('key=');
    expect(url).not.toContain('AIza-secret-test');
    expect(init.credentials).toBe('omit');
    expect(init.referrerPolicy).toBe('no-referrer');
    expect(init.headers).toMatchObject({
      'content-type': 'application/json',
      'x-goog-api-key': 'AIza-secret-test',
    });
    expect(JSON.parse(String(init.body))).toEqual({
      systemInstruction: { parts: [{ text: 'Be terse.' }] },
      contents: [{ role: 'user', parts: [{ text: 'Summarize this.' }] }],
      generationConfig: {
        temperature: 0.2,
        maxOutputTokens: 300,
        responseMimeType: 'application/json',
        thinkingConfig: { thinkingBudget: 0 },
      },
    });
  });

  it('aborts hung requests cleanly with AI_TIMEOUT', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockImplementation((_url: string, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const err = new Error('Aborted');
          err.name = 'AbortError';
          reject(err);
        });
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const provider = createAiProvider({
      provider: 'openai',
      apiKey: 'sk-timeout',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
    });
    const pending = provider.complete({
      messages: [{ role: 'user', content: 'Slow call' }],
      timeoutMs: 2_000,
    });
    const assertion = expect(pending).rejects.toMatchObject({ code: 'AI_TIMEOUT' });
    await vi.advanceTimersByTimeAsync(2_100);
    await assertion;
  });
});

describe('JSON parsing and high-level classification & organization validation', () => {
  const openAiConfig: AiConfig = {
    provider: 'openai',
    apiKey: 'sk-valid',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
  };

  it('parses markdown-fenced JSON and rejects malformed output with AI_INVALID_RESPONSE', () => {
    expect(parseJsonPayload<{ summary: string }>('```json\n{"summary":"Clean"}\n```')).toEqual({ summary: 'Clean' });
    expect(parseJsonPayload<{ ok: boolean }>('Result follows:\n{"ok":true}\nThanks!')).toEqual({ ok: true });
    // Strips <think> reasoning blocks, trailing commas, comments, and raw newlines inside strings.
    expect(parseJsonPayload<{ assignments: Array<{ itemId: string; projectId: string }> }>(
      '<think>Maybe {unbalanced or {"toy":1}</think>\n```json\n{\n  // assignment list\n  "assignments": [\n    {"itemId": "I1", "projectId": "P1",},\n  ],\n}\n```',
    )).toEqual({ assignments: [{ itemId: 'I1', projectId: 'P1' }] });
    // Recovers truncated JSON output when max_tokens cuts off mid-array.
    expect(parseJsonPayload<{ assignments: Array<{ itemId: string; projectId: string }> }>(
      '```json\n{"assignments":[{"itemId":"I1","projectId":"P1"},{"itemId":"I2","projectId":"P2"},{"itemId":"I3","proj',
    )).toEqual({
      assignments: [
        { itemId: 'I1', projectId: 'P1' },
        { itemId: 'I2', projectId: 'P2' },
      ],
    });
    expect(() => parseJsonPayload('not json at all')).toThrow(AiError);
    expect(() => parseJsonPayload('{broken')).toThrow(AiError);
    try {
      parseJsonPayload('[1, 2, 3]');
    } catch (err) {
      expect(err).toBeInstanceOf(AiError);
      expect((err as AiError).code).toBe('AI_INVALID_RESPONSE');
    }
  });

  it('ignores Gemini thought parts and retries generateBoardLens once on malformed JSON', async () => {
    const geminiConfig: AiConfig = {
      provider: 'gemini',
      apiKey: 'gm-test-key',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      model: 'gemini-2.5-flash',
    };
    const fetchMock = vi.fn()
      // 1st attempt: returns malformed non-JSON text -> triggers automatic compact retry.
      .mockResolvedValueOnce(jsonResponse({
        candidates: [{
          content: {
            parts: [
              { thought: true, text: 'Let me think about {folders}...' },
              { text: 'Sorry, here is an explanation without JSON.' },
            ],
          },
        }],
      }))
      // 2nd attempt: returns thought part + valid JSON answer part.
      .mockResolvedValueOnce(jsonResponse({
        candidates: [{
          content: {
            parts: [
              { thought: true, text: 'Drafting {unbalanced reasoning...' },
              { text: '{"assignments":[{"itemId":"I1","projectId":"P1",}]}' },
            ],
          },
        }],
      }));
    vi.stubGlobal('fetch', fetchMock);

    const plan = await generateBoardLens(geminiConfig, {
      scopeKey: 'inbox',
      items: [{
        id: 'item-1',
        title: 'Vite Guide',
        url: 'https://vite.dev',
        summary: 'Build tool',
        projectId: null,
        readState: 'unread',
        updatedAt: 1000,
      }],
      projects: [{ id: 'proj-1', name: 'Engineering' }],
      language: 'zh-CN',
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(plan.existingAssignments).toEqual({ 'item-1': 'proj-1' });
  });

  it('handles double-encoded JSON, invalid escapes, unclosed <think>, smart quotes, root arrays, chunking, bisection, and OpenAI response_format fallback', async () => {
    // 1. Double-encoded JSON string, invalid escapes (\_, \', \*), unclosed <think>, and smart quotes.
    expect(parseJsonPayload<{ summary: string }>(
      JSON.stringify('{"summary":"Wrapped"}'),
    )).toEqual({ summary: 'Wrapped' });
    expect(parseJsonPayload<{ reason: string }>(
      '{"reason":"Uses \\_ and \\\' and \\* patterns"}',
    )).toEqual({ reason: "Uses \\_ and ' and \\* patterns" });
    expect(parseJsonPayload<{ ok: boolean }>(
      '<think>Reasoning without close tag...\n{"ok":true}',
    )).toEqual({ ok: true });
    expect(parseJsonPayload<{ ok: boolean }>(
      '{“ok”: true}',
    )).toEqual({ ok: true });
    try {
      parseJsonPayload('plain refusal text');
    } catch (err) {
      expect(err).toBeInstanceOf(AiError);
      expect((err as AiError).message).toContain('len=18');
      expect((err as AiError).message).toContain('plain refusal text');
    }

    // 2. Root-level JSON array + NDJSON + map-shaped responses in generateBoardLens.
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(jsonResponse({
      choices: [{
        message: {
          content: '[{"itemId":"I1","projectId":"P1","groupId":"G1"},{"itemId":"I2","newFolderName":"Tools"}]',
        },
      }],
    })));
    const arrayPlan = await generateBoardLens(openAiConfig, {
      scopeKey: 'inbox',
      items: [
        { id: 'i1', title: 'A', url: 'https://a.example', summary: '', projectId: null, readState: 'unread', updatedAt: 1 },
        { id: 'i2', title: 'B', url: 'https://b.example', summary: '', projectId: null, readState: 'unread', updatedAt: 2 },
      ],
      projects: [{ id: 'p1', name: 'Dev', groups: [{ id: 'g1', name: 'Core' }] }],
      language: 'zh-CN',
    });
    expect(arrayPlan.existingAssignments).toEqual({ i1: 'p1' });
    expect(arrayPlan.existingGroupAssignments).toEqual({ i1: 'g1' });
    expect(arrayPlan.virtualFolders).toEqual([expect.objectContaining({ name: 'Tools', itemIds: ['i2'] })]);

    // 3. Chunking >20 items passes reusableFolders across batches.
    const items25 = Array.from({ length: 25 }, (_, i) => ({
      id: `item-${i + 1}`,
      title: `Card ${i + 1}`,
      url: `https://example.com/${i + 1}`,
      summary: '',
      projectId: null,
      readState: 'unread',
      updatedAt: i + 1,
    }));
    const chunkFetch = vi.fn()
      .mockResolvedValueOnce(jsonResponse({
        choices: [{
          message: {
            content: JSON.stringify({
              assignments: Array.from({ length: 20 }, (_, i) => ({
                itemId: `I${i + 1}`,
                newFolderName: 'AI Research',
              })),
            }),
          },
        }],
      }))
      .mockResolvedValueOnce(jsonResponse({
        choices: [{
          message: {
            content: JSON.stringify({
              assignments: Array.from({ length: 5 }, (_, i) => ({
                itemId: `I${i + 1}`,
                newFolderName: 'AI Research',
              })),
            }),
          },
        }],
      }));
    vi.stubGlobal('fetch', chunkFetch);
    const chunkedPlan = await generateBoardLens(openAiConfig, {
      scopeKey: 'inbox',
      items: items25,
      projects: [{ id: 'p1', name: 'Dev' }],
      language: 'en',
    });
    expect(chunkFetch).toHaveBeenCalledTimes(2);
    const secondPayload = JSON.parse(JSON.parse(String((chunkFetch.mock.calls[1]![1] as RequestInit).body)).messages[1].content);
    expect(secondPayload.reusableFolders).toEqual(['AI Research']);
    expect(chunkedPlan.virtualFolders).toHaveLength(1);
    expect(chunkedPlan.virtualFolders[0]?.itemIds).toHaveLength(25);

    // 4. Adaptive bisection when a 6-item batch returns malformed output twice, then succeeds in two 3-item halves.
    const items6 = items25.slice(0, 6);
    const bisectFetch = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ choices: [{ message: { content: 'garbled 1' } }] }))
      .mockResolvedValueOnce(jsonResponse({ choices: [{ message: { content: 'garbled 2' } }] }))
      .mockResolvedValueOnce(jsonResponse({
        choices: [{ message: { content: JSON.stringify({ assignments: { I1: 'P1', I2: 'P1', I3: 'P1' } }) } }],
      }))
      .mockResolvedValueOnce(jsonResponse({
        choices: [{ message: { content: '{"itemId":"I1","projectId":"P1"}\n{"itemId":"I2","projectId":"P1"}\n{"itemId":"I3","projectId":"P1"}' } }],
      }));
    vi.stubGlobal('fetch', bisectFetch);
    const bisectedPlan = await generateBoardLens(openAiConfig, {
      scopeKey: 'inbox',
      items: items6,
      projects: [{ id: 'p1', name: 'Dev' }],
      language: 'en',
    });
    expect(bisectFetch).toHaveBeenCalledTimes(4);
    expect(Object.keys(bisectedPlan.existingAssignments)).toHaveLength(6);

    // 5. OpenAI-compatible provider falls back when endpoint rejects response_format and classifies HTTP 200 error envelopes.
    const compatFetch = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ error: { message: 'response_format json_object is not supported' } }, 400))
      .mockResolvedValueOnce(jsonResponse({ choices: [{ message: { content: '{"summary":"Fallback OK"}' } }] }))
      .mockResolvedValueOnce(jsonResponse({ error: { message: 'insufficient_quota' } }, 200));
    vi.stubGlobal('fetch', compatFetch);
    const summaryRes = await generatePageSummary(openAiConfig, {
      title: 'Test', url: 'https://example.com', language: 'en',
    });
    expect(summaryRes.summary).toBe('Fallback OK');
    expect(JSON.parse(String((compatFetch.mock.calls[1]![1] as RequestInit).body)).response_format).toBeUndefined();
    await expect(generatePageSummary(openAiConfig, {
      title: 'Test', url: 'https://example.com', language: 'en',
    })).rejects.toMatchObject({ code: 'AI_QUOTA_EXCEEDED' });
  });

  it('classifyPageToProject sends only safe metadata and rejects fabricated project IDs', async () => {
    const messages = buildClassifyMessages({
      title: 'React 19 Docs',
      url: 'https://react.dev/blog',
      summary: 'Official React release notes',
      projects: [{ id: 'p-fe', name: 'Frontend' }],
      language: 'en',
    });
    expect(JSON.parse(messages[1]!.content)).toEqual({
      outputLanguage: 'English',
      title: 'React 19 Docs',
      url: 'https://react.dev/blog',
      summary: 'Official React release notes',
      existingProjects: [{ id: 'p-fe', name: 'Frontend' }],
    });

    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({
        choices: [{ message: { content: '```json\n{"projectId":"p-fe","reason":"Matches frontend docs"}\n```' } }],
      }))
      .mockResolvedValueOnce(jsonResponse({
        choices: [{ message: { content: '{"projectId":"p-hallucinated","reason":"Made up"}' } }],
      }));
    vi.stubGlobal('fetch', fetchMock);

    const valid = await classifyPageToProject(openAiConfig, {
      title: 'React 19 Docs',
      url: 'https://react.dev/blog',
      projects: [{ id: 'p-fe', name: 'Frontend' }],
      language: 'en',
    });
    expect(valid).toEqual({
      projectId: 'p-fe',
      projectName: 'Frontend',
      reason: 'Matches frontend docs',
    });

    const fabricated = await classifyPageToProject(openAiConfig, {
      title: 'Unknown Topic',
      url: 'https://example.com/x',
      projects: [{ id: 'p-fe', name: 'Frontend' }],
      language: 'en',
    });
    expect(fabricated).toEqual({
      projectId: null,
      reason: 'Made up',
    });
  });

  it('planBoardOrganization maps compact aliases (I#/P#), resolves raw UUIDs, and creates newProjects even when toProjectId is "new"/"null"/slug', async () => {
    const items = [
      { id: '11111111-1111-4111-8111-111111111111', title: 'WXT Docs', url: 'https://wxt.dev', summary: 'Extension framework', projectId: null },
      { id: '22222222-2222-4222-8222-222222222222', title: 'TypeScript', url: 'https://typescriptlang.org', summary: 'TS docs', projectId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
      { id: '33333333-3333-4333-8333-333333333333', title: 'Figma Tokens', url: 'https://example.com/tokens', summary: 'Design tokens', projectId: null },
      { id: '44444444-4444-4444-8444-444444444444', title: 'Liquid Glass Guide', url: 'https://example.com/glass', summary: 'UI tokens', projectId: null },
      { id: '55555555-5555-4555-8555-555555555555', title: 'Empty Proposal', url: 'https://example.com/empty', summary: '', projectId: null },
    ];
    const projects = [{ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Dev' }];

    const promptMessages = buildOrganizeBoardMessages(items, projects, 'en');
    const promptPayload = JSON.parse(promptMessages[1]!.content) as {
      projects: Array<{ id: string; name: string }>;
      items: Array<{ id: string; projectId: string | null }>;
    };
    expect(promptPayload.projects[0]).toMatchObject({ id: 'P1', name: 'Dev' });
    expect(promptPayload.items.map(i => i.id)).toEqual(['I1', 'I2', 'I3', 'I4', 'I5']);
    expect(promptPayload.items[1]!.projectId).toBe('P1');

    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({
      choices: [{
        message: {
          content: JSON.stringify({
            moves: [
              // Valid move by short aliases I1 -> P1
              { itemId: '[I1]', toProjectId: '[P1]', toProjectName: 'Dev', reason: 'Code repo' },
              // No-op move (already in p-dev via case-insensitive name match + raw UUID)
              { itemId: '22222222-2222-4222-8222-222222222222', toProjectId: null, toProjectName: 'dev', reason: 'Same project' },
              // Invalid itemId (hallucinated) -> ignored
              { itemId: 'I99', toProjectId: 'P1', toProjectName: 'Dev', reason: 'Fake item' },
              // Invented slug / "new" toProjectId with valid toProjectName -> MUST NOT be dropped!
              { itemId: 'I3', toProjectId: 'new', toProjectName: 'Design Systems', reason: 'Token spec' },
              // String "null" toProjectId with case-variant new project name -> deduplicates newProjects
              { itemId: '44444444-4444-4444-8444-444444444444', toProjectId: 'null', toProjectName: 'design systems', reason: 'UI cluster' },
              // Both toProjectId unmatched and toProjectName empty -> ignored
              { itemId: 'I5', toProjectId: 'none', toProjectName: '', reason: 'Unclassified' },
              // Duplicate itemId -> ignored
              { itemId: 'I4', toProjectId: 'P1', toProjectName: 'Dev', reason: 'Duplicate' },
            ],
          }),
        },
      }],
    }));
    vi.stubGlobal('fetch', fetchMock);

    const plan = await planBoardOrganization(openAiConfig, {
      items,
      projects,
      language: 'en',
    });

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(String(init.body)).max_tokens).toBe(4_096);

    expect(plan.newProjects).toEqual(['Design Systems']);
    expect(plan.moves).toEqual([
      {
        itemId: '11111111-1111-4111-8111-111111111111',
        title: 'WXT Docs',
        url: 'https://wxt.dev',
        fromProjectId: null,
        toProjectId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        toProjectName: 'Dev',
        reason: 'Code repo',
      },
      {
        itemId: '33333333-3333-4333-8333-333333333333',
        title: 'Figma Tokens',
        url: 'https://example.com/tokens',
        fromProjectId: null,
        toProjectId: null,
        toProjectName: 'Design Systems',
        reason: 'Token spec',
        createProject: true,
      },
      {
        itemId: '44444444-4444-4444-8444-444444444444',
        title: 'Liquid Glass Guide',
        url: 'https://example.com/glass',
        fromProjectId: null,
        toProjectId: null,
        toProjectName: 'Design Systems',
        reason: 'UI cluster',
        createProject: true,
      },
    ]);
  });

  it('planBookmarkOrganization drops invalid bookmarkIds, skips same-folder moves, and tracks newFolders', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({
      choices: [{
        message: {
          content: JSON.stringify({
            moves: [
              // Valid move to existing folder matched by name
              { bookmarkId: 'bm-1', toFolderId: null, toFolderName: 'engineering', reason: 'Tech article' },
              // No-op move (already in folder f-eng)
              { bookmarkId: 'bm-2', toFolderId: 'f-eng', toFolderName: 'Engineering', reason: 'Already there' },
              // Invalid bookmarkId -> ignored
              { bookmarkId: 'bm-missing', toFolderId: 'f-eng', toFolderName: 'Engineering', reason: 'Missing' },
              // New folder proposal
              { bookmarkId: 'bm-3', toFolderId: null, toFolderName: 'Travel Guides', reason: 'Trip planning' },
            ],
          }),
        },
      }],
    }));
    vi.stubGlobal('fetch', fetchMock);

    const plan = await planBookmarkOrganization(openAiConfig, {
      bookmarks: [
        { id: 'bm-1', title: 'Vite Guide', url: 'https://vite.dev', parentId: 'f-unsorted', folderPath: 'Unsorted' },
        { id: 'bm-2', title: 'MDN Fetch', url: 'https://developer.mozilla.org', parentId: 'f-eng', folderPath: 'Engineering' },
        { id: 'bm-3', title: 'Kyoto Map', url: 'https://example.com/kyoto', parentId: 'f-unsorted', folderPath: 'Unsorted' },
      ],
      folders: [
        { id: 'f-unsorted', title: 'Unsorted', path: 'Unsorted' },
        { id: 'f-eng', title: 'Engineering', path: 'Engineering' },
      ],
      language: 'en',
    });

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(String(init.body)).max_tokens).toBe(4_096);

    expect(plan.newFolders).toEqual(['Travel Guides']);
    expect(plan.moves).toEqual([
      {
        bookmarkId: 'bm-1',
        title: 'Vite Guide',
        url: 'https://vite.dev',
        fromParentId: 'f-unsorted',
        fromFolderPath: 'Unsorted',
        toFolderId: 'f-eng',
        toFolderName: 'Engineering',
        reason: 'Tech article',
      },
      {
        bookmarkId: 'bm-3',
        title: 'Kyoto Map',
        url: 'https://example.com/kyoto',
        fromParentId: 'f-unsorted',
        fromFolderPath: 'Unsorted',
        toFolderName: 'Travel Guides',
        reason: 'Trip planning',
        createFolder: true,
      },
    ]);
  });

  it('testAiConnection omits temperature, uses >= 1024 tokens, and handles reasoning/thinking responses across OpenAI, Anthropic, and Gemini 3', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({
        choices: [{ message: { content: '', reasoning_content: 'Thinking: reply OK' }, finish_reason: 'length' }],
      }))
      .mockResolvedValueOnce(jsonResponse({
        content: [{ type: 'thinking', thinking: 'Checking connection' }],
        stop_reason: 'max_tokens',
      }))
      .mockResolvedValueOnce(jsonResponse({
        candidates: [{ content: { parts: [{ text: 'Thinking...', thought: true }] }, finishReason: 'MAX_TOKENS' }],
      }));
    vi.stubGlobal('fetch', fetchMock);

    const openAiRes = await testAiConnection({
      provider: 'openai',
      apiKey: 'sk-gpt6-test',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-6-luna',
    });
    expect(openAiRes).toEqual({ ok: true, detail: 'gpt-6-luna' });
    const openAiBody = JSON.parse(String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body)) as Record<string, unknown>;
    expect(openAiBody.temperature).toBeUndefined();
    expect(openAiBody.max_completion_tokens).toBe(1_024);

    const anthropicRes = await testAiConnection({
      provider: 'anthropic',
      apiKey: 'sk-ant-test',
      baseUrl: 'https://api.minimaxi.com/anthropic/v1',
      model: 'MiniMax-M4',
    });
    expect(anthropicRes).toEqual({ ok: true, detail: 'MiniMax-M4' });
    const anthropicBody = JSON.parse(String((fetchMock.mock.calls[1] as [string, RequestInit])[1].body)) as Record<string, unknown>;
    expect(anthropicBody.temperature).toBeUndefined();
    expect(anthropicBody.max_tokens).toBe(1_024);

    const geminiRes = await testAiConnection({
      provider: 'gemini',
      apiKey: 'AIza-test',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      model: 'gemini-3-flash-preview',
    });
    expect(geminiRes).toEqual({ ok: true, detail: 'gemini-3-flash-preview' });
    const geminiBody = JSON.parse(String((fetchMock.mock.calls[2] as [string, RequestInit])[1].body)) as {
      generationConfig: Record<string, unknown>;
    };
    expect(geminiBody.generationConfig.temperature).toBeUndefined();
    expect(geminiBody.generationConfig.maxOutputTokens).toBe(1_024);
    expect(geminiBody.generationConfig.thinkingConfig).toEqual({ thinkingBudget: 0 });
  });
});
