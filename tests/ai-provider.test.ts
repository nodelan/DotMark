import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AiError,
  aiOriginPattern,
  buildClassifyMessages,
  checkChromeNanoAvailability,
  classifyPageToProject,
  createAiProvider,
  DEFAULT_AI_PRESETS,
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
  it('applies presets, detects localhost URLs, and computes MV3 origin patterns', () => {
    expect(normalizeAiConfig({ provider: 'openai', apiKey: ' sk-123 ', baseUrl: 'https://api.deepseek.com/v1///', model: '' })).toEqual({
      provider: 'openai',
      apiKey: 'sk-123',
      baseUrl: 'https://api.deepseek.com/v1',
      model: DEFAULT_AI_PRESETS.openai.model,
    });
    expect(normalizeAiConfig({ provider: 'chrome', apiKey: '', baseUrl: 'https://ignored.example', model: '' })).toEqual({
      provider: 'chrome',
      apiKey: '',
      baseUrl: '',
      model: 'gemini-nano',
    });

    expect(isLocalhostUrl('http://localhost:11434/v1')).toBe(true);
    expect(isLocalhostUrl('http://127.0.0.1:8080/v1')).toBe(true);
    expect(isLocalhostUrl('https://api.openai.com/v1')).toBe(false);

    expect(isAiConfigReady(undefined)).toBe(false);
    expect(isAiConfigReady({ provider: 'openai', apiKey: '', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' })).toBe(false);
    expect(isAiConfigReady({ provider: 'openai', apiKey: '', baseUrl: 'http://localhost:11434/v1', model: 'llama3.2' })).toBe(true);
    expect(isAiConfigReady({ provider: 'anthropic', apiKey: '', baseUrl: 'http://localhost:8000', model: 'claude-3-5-haiku-latest' })).toBe(false);
    expect(isAiConfigReady({ provider: 'chrome' })).toBe(true);

    expect(aiOriginPattern({ provider: 'openai', baseUrl: 'https://api.deepseek.com/v1' })).toBe('https://api.deepseek.com/*');
    expect(aiOriginPattern({ provider: 'openai', baseUrl: 'http://localhost:11434/v1' })).toBe('http://localhost/*');
    expect(aiOriginPattern({ provider: 'chrome', baseUrl: '' })).toBeUndefined();
  });

  it('checks and requests chrome.permissions for remote providers and bypasses for chrome nano', async () => {
    const contains = vi.fn().mockResolvedValue(true);
    const request = vi.fn().mockResolvedValue(true);
    vi.stubGlobal('chrome', { permissions: { contains, request } });

    expect(await hasAiHostPermission({ provider: 'chrome', baseUrl: '' })).toBe(true);
    expect(await requestAiHostPermission({ provider: 'chrome', baseUrl: '' })).toBe(true);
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

describe('Chrome Built-in AI (Gemini Nano) provider', () => {
  it('throws AI_UNAVAILABLE without calling fetch when Prompt API is absent or unavailable', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('LanguageModel', undefined);
    vi.stubGlobal('ai', undefined);

    expect((await checkChromeNanoAvailability()).available).toBe(false);
    const provider = createAiProvider({ provider: 'chrome', apiKey: '', baseUrl: '', model: 'gemini-nano' });
    await expect(provider.complete({ messages: [{ role: 'user', content: 'Hi' }] }))
      .rejects.toMatchObject({ code: 'AI_UNAVAILABLE' });

    vi.stubGlobal('LanguageModel', {
      availability: vi.fn().mockResolvedValue('downloadable'),
      create: vi.fn(),
    });
    const res = await testAiConnection({ provider: 'chrome', apiKey: '', baseUrl: '', model: 'gemini-nano' });
    expect(res.ok).toBe(false);
    expect(res.errorCode).toBe('AI_UNAVAILABLE');
    expect(fetchMock).toHaveBeenCalledTimes(0);
  });

  it('runs prompt via globalThis.LanguageModel and always calls session.destroy() even on failure', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const destroyOk = vi.fn();
    const promptOk = vi.fn().mockResolvedValue('{"summary":"Local Nano output"}');
    const createOk = vi.fn().mockResolvedValue({ prompt: promptOk, destroy: destroyOk });
    vi.stubGlobal('LanguageModel', {
      availability: vi.fn().mockResolvedValue('available'),
      create: createOk,
    });

    const provider = createAiProvider({ provider: 'chrome', apiKey: '', baseUrl: '', model: 'gemini-nano' });
    const text = await provider.complete({
      messages: [
        { role: 'system', content: 'System instruction' },
        { role: 'user', content: 'User question' },
      ],
    });
    expect(text).toBe('{"summary":"Local Nano output"}');
    expect(createOk).toHaveBeenCalledWith({
      initialPrompts: [{ role: 'system', content: 'System instruction' }],
    });
    expect(promptOk).toHaveBeenCalledWith('User question');
    expect(destroyOk).toHaveBeenCalledTimes(1);

    // Ensure destroy() is still called when prompt() rejects.
    const destroyErr = vi.fn();
    vi.stubGlobal('LanguageModel', {
      availability: vi.fn().mockResolvedValue('available'),
      create: vi.fn().mockResolvedValue({
        prompt: vi.fn().mockRejectedValue(new Error('session crashed')),
        destroy: destroyErr,
      }),
    });
    await expect(provider.complete({ messages: [{ role: 'user', content: 'Crash' }] }))
      .rejects.toMatchObject({ code: 'AI_UNAVAILABLE' });
    expect(destroyErr).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(0);
  });

  it('supports legacy globalThis.ai.languageModel fallback cleanly', async () => {
    const destroy = vi.fn();
    vi.stubGlobal('LanguageModel', undefined);
    vi.stubGlobal('ai', {
      languageModel: {
        capabilities: vi.fn().mockResolvedValue({ available: 'readily' }),
        create: vi.fn().mockResolvedValue({
          prompt: vi.fn().mockResolvedValue('Legacy OK'),
          destroy,
        }),
      },
    });

    const provider = createAiProvider({ provider: 'chrome', apiKey: '', baseUrl: '', model: 'gemini-nano' });
    expect(await provider.complete({ messages: [{ role: 'user', content: 'Ping' }] })).toBe('Legacy OK');
    expect(destroy).toHaveBeenCalledTimes(1);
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
    expect(() => parseJsonPayload('not json at all')).toThrow(AiError);
    try {
      parseJsonPayload('[1, 2, 3]');
    } catch (err) {
      expect(err).toBeInstanceOf(AiError);
      expect((err as AiError).code).toBe('AI_INVALID_RESPONSE');
    }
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

  it('planBoardOrganization drops invalid itemIds, skips no-op moves, resolves existing names, and collects newProjects', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({
      choices: [{
        message: {
          content: JSON.stringify({
            moves: [
              // Valid move by existing project ID
              { itemId: 'item-1', toProjectId: 'p-dev', toProjectName: 'Dev', reason: 'Code repo' },
              // No-op move (already in p-dev via case-insensitive name match)
              { itemId: 'item-2', toProjectId: null, toProjectName: 'dev', reason: 'Same project' },
              // Invalid itemId (hallucinated) -> ignored
              { itemId: 'item-999', toProjectId: 'p-dev', toProjectName: 'Dev', reason: 'Fake item' },
              // Bogus toProjectId with unknown name -> ignored
              { itemId: 'item-3', toProjectId: 'p-fake', toProjectName: 'Ghost', reason: 'Fake project id' },
              // New project proposal
              { itemId: 'item-4', toProjectId: null, toProjectName: 'Design Systems', reason: 'New cluster' },
              // Duplicate itemId -> ignored
              { itemId: 'item-4', toProjectId: 'p-dev', toProjectName: 'Dev', reason: 'Duplicate' },
            ],
          }),
        },
      }],
    })));

    const plan = await planBoardOrganization(openAiConfig, {
      items: [
        { id: 'item-1', title: 'WXT Docs', url: 'https://wxt.dev', summary: 'Extension framework', projectId: null },
        { id: 'item-2', title: 'TypeScript', url: 'https://typescriptlang.org', summary: 'TS docs', projectId: 'p-dev' },
        { id: 'item-3', title: 'Noise', url: 'https://example.com/3', summary: '', projectId: null },
        { id: 'item-4', title: 'Liquid Glass Guide', url: 'https://example.com/glass', summary: 'UI tokens', projectId: null },
      ],
      projects: [{ id: 'p-dev', name: 'Dev' }],
      language: 'en',
    });

    expect(plan.newProjects).toEqual(['Design Systems']);
    expect(plan.moves).toEqual([
      {
        itemId: 'item-1',
        title: 'WXT Docs',
        url: 'https://wxt.dev',
        fromProjectId: null,
        toProjectId: 'p-dev',
        toProjectName: 'Dev',
        reason: 'Code repo',
      },
      {
        itemId: 'item-4',
        title: 'Liquid Glass Guide',
        url: 'https://example.com/glass',
        fromProjectId: null,
        toProjectId: null,
        toProjectName: 'Design Systems',
        reason: 'New cluster',
        createProject: true,
      },
    ]);
  });

  it('planBookmarkOrganization drops invalid bookmarkIds, skips same-folder moves, and tracks newFolders', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({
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
    })));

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
});
