import 'fake-indexeddb/auto';
import { parseHTML } from 'linkedom';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AI_PRESETS } from '../src/core/ai/config';
import { db } from '../src/core/db/database';
import { getAiSecret, getSettings, saveAiSecret } from '../src/core/db/library';
import { SUPPORTED_LANGUAGES } from '../src/core/db/types';
import { settingsMessages } from '../src/ui/board-messages';
import { SettingsAi } from '../src/ui/settings-ai';
import { SettingsDropdown } from '../src/ui/settings-confirm-modal';

afterEach(async () => {
  await Promise.all([
    db.settings.clear(),
    db.localHandles.clear(),
    db.localSecrets.clear(),
    db.diagnostics.clear(),
  ]);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function setupDom() {
  const { document, window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  window.HTMLElement.prototype.scrollIntoView = vi.fn();
  Object.defineProperty(window, 'location', { value: { hash: '' }, configurable: true });
  vi.stubGlobal('window', window);
  vi.stubGlobal('document', document);
  vi.stubGlobal('HTMLElement', window.HTMLElement);
  vi.stubGlobal('Element', window.Element);
  vi.stubGlobal('Node', window.Node);
  vi.stubGlobal('navigator', { language: 'en', platform: 'MacIntel' });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  return { document, window };
}

async function flushAct(ticks = 2): Promise<void> {
  await act(async () => {
    for (let i = 0; i < ticks; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 0));
    }
  });
}

async function waitForAct<T>(assertion: () => T | Promise<T>, timeoutMs = 4_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      let result!: T;
      await act(async () => {
        result = await assertion();
      });
      return result;
    } catch (err) {
      lastError = err;
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 15));
      });
    }
  }
  throw lastError;
}

async function setInputValue(
  window: { Event: typeof Event },
  input: HTMLInputElement,
  value: string,
) {
  input.value = value;
  const propsKey = Object.keys(input).find(key => key.startsWith('__reactProps$'));
  const props = propsKey
    ? (input as unknown as Record<string, { onChange?: (e: { currentTarget: HTMLInputElement; target: HTMLInputElement }) => void }>)[propsKey]
    : undefined;
  await act(async () => {
    if (props?.onChange) props.onChange({ currentTarget: input, target: input });
    else input.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
}

async function chooseDropdownOption(
  container: Element,
  value: string,
  attr = 'data-option-value',
) {
  const trigger = container.querySelector<HTMLButtonElement>('.settings-select-trigger')!;
  await act(async () => trigger.click());
  const option = container.querySelector<HTMLButtonElement>(`[role="option"][${attr}="${value}"]`)!;
  expect(option, `option ${value} should exist`).not.toBeNull();
  await act(async () => option.click());
}

describe('SettingsAi presets, custom mode, auto-detect models, and 5-locale UI', () => {
  it('supports US, China Coding Plans, Local Ollama (key optional), and Custom protocol/URL flows with seamless re-hydration', async () => {
    const { document, window } = setupDom();
    const requestPermission = vi.fn().mockResolvedValue(true);
    const sendMessage = vi.fn();
    vi.stubGlobal('chrome', {
      permissions: { contains: vi.fn().mockResolvedValue(false), request: requestPermission },
      runtime: { getManifest: () => ({ version: '1.4.20' }), sendMessage },
    });

    const settings = await getSettings();
    const root = createRoot(document.getElementById('root')!);
    try {
      await act(async () => root.render(createElement(SettingsAi, { locale: 'en', settings })));
      await flushAct();

      const aiSection = document.querySelector('#ai')!;
      await act(async () => aiSection.querySelector<HTMLButtonElement>('[data-testid="ai-configure-btn"]')!.click());
      const modal = aiSection.querySelector('[data-testid="ai-config-modal"]')!;
      const providerSelect = modal.querySelector('[data-testid="ai-provider-select"]')!;

      // Verify dropdown exposes all curated presets as a single merged list (no region group headings).
      await act(async () => providerSelect.querySelector<HTMLButtonElement>('.settings-select-trigger')!.click());
      const options = [...providerSelect.querySelectorAll<HTMLButtonElement>('[role="option"]')];
      expect(options.map(opt => opt.getAttribute('data-option-value'))).toEqual(AI_PRESETS.map(p => p.id));
      expect(providerSelect.querySelectorAll('.settings-select-group-label')).toHaveLength(0);
      // Close dropdown via trigger click.
      await act(async () => providerSelect.querySelector<HTMLButtonElement>('.settings-select-trigger')!.click());

      // 1. China Coding Plan (MiniMax Coding Plan -> anthropic protocol, hidden Base URL, only API key needed!)
      await chooseDropdownOption(providerSelect, 'minimax-coding');
      expect(modal.querySelector('[data-testid="ai-protocol-select"]')).toBeNull();
      expect(modal.querySelector('[data-testid="ai-base-url-input"]')).toBeNull();
      expect(modal.querySelector('[data-testid="ai-preset-endpoint"]')?.textContent).toBe('https://api.minimaxi.com/anthropic/v1');
      expect(modal.querySelector<HTMLInputElement>('[data-testid="ai-model-input"]')?.value).toBe('MiniMax-M4');
      expect(modal.querySelector<HTMLButtonElement>('[data-testid="ai-save-btn"]')?.disabled).toBe(true);

      // Clicking a suggested model chip updates model cleanly.
      const chips = [...modal.querySelectorAll<HTMLButtonElement>('[data-testid="ai-model-suggestions"] button')];
      expect(chips.map(c => c.textContent)).toContain('MiniMax-M3.1-Flash');
      await act(async () => chips.find(c => c.textContent === 'MiniMax-M3.1-Flash')!.click());
      expect(modal.querySelector<HTMLInputElement>('[data-testid="ai-model-input"]')?.value).toBe('MiniMax-M3.1-Flash');

      await setInputValue(window, modal.querySelector<HTMLInputElement>('[data-testid="ai-api-key-input"]')!, 'sk-cp-minimax-123');
      expect(modal.querySelector<HTMLButtonElement>('[data-testid="ai-save-btn"]')?.disabled).toBe(false);
      await act(async () => modal.querySelector<HTMLButtonElement>('[data-testid="ai-save-btn"]')!.click());
      await waitForAct(async () => {
        expect(await getAiSecret()).toEqual({
          id: 'ai',
          provider: 'anthropic',
          apiKey: 'sk-cp-minimax-123',
          baseUrl: 'https://api.minimaxi.com/anthropic/v1',
          model: 'MiniMax-M3.1-Flash',
        });
        expect(aiSection.querySelector('[data-testid="ai-config-modal"]')).toBeNull();
      });
      await flushAct();
      expect(aiSection.querySelector('[data-testid="ai-config-row"]')?.textContent)
        .toContain('MiniMax (Coding Plan, China) · MiniMax-M3.1-Flash');

      // 2. Local Ollama: works with empty API key, hides Base URL, saves and closes modal immediately.
      await act(async () => aiSection.querySelector<HTMLButtonElement>('[data-testid="ai-configure-btn"]')!.click());
      const ollamaModal = aiSection.querySelector('[data-testid="ai-config-modal"]')!;
      await chooseDropdownOption(ollamaModal.querySelector('[data-testid="ai-provider-select"]')!, 'ollama');
      await setInputValue(window, ollamaModal.querySelector<HTMLInputElement>('[data-testid="ai-api-key-input"]')!, '');
      expect(ollamaModal.querySelector('[data-testid="ai-base-url-input"]')).toBeNull();
      expect(ollamaModal.querySelector('[data-testid="ai-preset-endpoint"]')?.textContent).toBe('http://localhost:11434/v1');
      expect(ollamaModal.querySelector<HTMLInputElement>('[data-testid="ai-model-input"]')?.value).toBe('qwen3:8b');
      expect(ollamaModal.querySelector<HTMLButtonElement>('[data-testid="ai-save-btn"]')?.disabled).toBe(false);
      expect(ollamaModal.querySelector<HTMLButtonElement>('[data-testid="ai-detect-models-btn"]')?.disabled).toBe(false);
      await act(async () => ollamaModal.querySelector<HTMLButtonElement>('[data-testid="ai-save-btn"]')!.click());
      await waitForAct(async () => {
        expect(await getAiSecret()).toEqual({
          id: 'ai',
          provider: 'openai',
          apiKey: '',
          baseUrl: 'http://localhost:11434/v1',
          model: 'qwen3:8b',
        });
        expect(aiSection.querySelector('[data-testid="ai-config-modal"]')).toBeNull();
      });
      await flushAct();
      expect(aiSection.querySelector('[data-testid="ai-config-row"]')?.textContent)
        .toContain('Ollama (Local) · qwen3:8b');

      // 3. Custom preset: shows protocol + Base URL + API Key + Model, requires valid URL & model.
      await act(async () => aiSection.querySelector<HTMLButtonElement>('[data-testid="ai-configure-btn"]')!.click());
      const customModal = aiSection.querySelector('[data-testid="ai-config-modal"]')!;
      await chooseDropdownOption(customModal.querySelector('[data-testid="ai-provider-select"]')!, 'custom');
      expect(customModal.querySelector('[data-testid="ai-preset-endpoint"]')).toBeNull();
      const protocolSelect = customModal.querySelector('[data-testid="ai-protocol-select"]')!;
      const baseUrlInput = customModal.querySelector<HTMLInputElement>('[data-testid="ai-base-url-input"]')!;
      const modelInput = customModal.querySelector<HTMLInputElement>('[data-testid="ai-model-input"]')!;
      expect(protocolSelect).not.toBeNull();
      expect(baseUrlInput).not.toBeNull();
      expect(baseUrlInput.value).toBe('');
      expect(modelInput.value).toBe('');
      expect(customModal.querySelector<HTMLButtonElement>('[data-testid="ai-save-btn"]')?.disabled).toBe(true);
      expect(customModal.querySelector<HTMLButtonElement>('[data-testid="ai-detect-models-btn"]')?.disabled).toBe(true);

      await chooseDropdownOption(protocolSelect, 'anthropic');
      await setInputValue(window, baseUrlInput, 'https://proxy.example.com/anthropic/v1');
      await setInputValue(window, customModal.querySelector<HTMLInputElement>('[data-testid="ai-api-key-input"]')!, 'sk-custom-777');
      // Detect models is enabled as soon as URL + key are valid, even before model is entered!
      expect(customModal.querySelector<HTMLButtonElement>('[data-testid="ai-detect-models-btn"]')?.disabled).toBe(false);
      expect(customModal.querySelector<HTMLButtonElement>('[data-testid="ai-save-btn"]')?.disabled).toBe(true);

      await setInputValue(window, modelInput, 'claude-custom-sonnet');
      expect(customModal.querySelector<HTMLButtonElement>('[data-testid="ai-save-btn"]')?.disabled).toBe(false);
      await act(async () => customModal.querySelector<HTMLButtonElement>('[data-testid="ai-save-btn"]')!.click());
      await waitForAct(async () => {
        expect(await getAiSecret()).toEqual({
          id: 'ai',
          provider: 'anthropic',
          apiKey: 'sk-custom-777',
          baseUrl: 'https://proxy.example.com/anthropic/v1',
          model: 'claude-custom-sonnet',
        });
        expect(aiSection.querySelector('[data-testid="ai-config-modal"]')).toBeNull();
      });
      await flushAct();
      expect(aiSection.querySelector('[data-testid="ai-config-row"]')?.textContent)
        .toContain('Custom API (Anthropic (Claude)) · claude-custom-sonnet');

      // Reopening modal resolves saved custom config back to 'custom' with fields populated.
      await act(async () => aiSection.querySelector<HTMLButtonElement>('[data-testid="ai-configure-btn"]')!.click());
      const reopenedModal = aiSection.querySelector('[data-testid="ai-config-modal"]')!;
      expect(reopenedModal.querySelector('[data-testid="ai-provider-select"] .settings-select-label')?.textContent).toBe('Custom API');
      expect(reopenedModal.querySelector<HTMLInputElement>('[data-testid="ai-base-url-input"]')?.value)
        .toBe('https://proxy.example.com/anthropic/v1');
      expect(reopenedModal.querySelector<HTMLInputElement>('[data-testid="ai-model-input"]')?.value)
        .toBe('claude-custom-sonnet');
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('hydrates existing saved preset config (including alias URL) seamlessly on modal open', async () => {
    const { document } = setupDom();
    vi.stubGlobal('chrome', {
      permissions: { contains: vi.fn().mockResolvedValue(false), request: vi.fn().mockResolvedValue(true) },
      runtime: { getManifest: () => ({ version: '1.4.20' }) },
    });
    await saveAiSecret({
      provider: 'openai',
      apiKey: 'sk-deepseek-saved',
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-reasoner',
    });

    const settings = await getSettings();
    const root = createRoot(document.getElementById('root')!);
    try {
      await act(async () => root.render(createElement(SettingsAi, { locale: 'zh-CN', settings })));
      await waitForAct(() => {
        expect(document.querySelector('[data-testid="ai-config-row"]')?.textContent)
          .toContain('DeepSeek · deepseek-reasoner');
      });

      await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="ai-configure-btn"]')!.click());
      const modal = document.querySelector('[data-testid="ai-config-modal"]')!;
      expect(modal.querySelector('[data-testid="ai-provider-select"] .settings-select-label')?.textContent)
        .toBe('DeepSeek');
      expect(modal.querySelector('[data-testid="ai-base-url-input"]')).toBeNull();
      expect(modal.querySelector('[data-testid="ai-preset-endpoint"]')?.textContent)
        .toBe('https://api.deepseek.com/v1');
      expect(modal.querySelector<HTMLInputElement>('[data-testid="ai-model-input"]')?.value)
        .toBe('deepseek-reasoner');
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('auto-detects models via DOTMARK_AI_LIST_MODELS, switches to dropdown, toggles manual mode, resets on URL/preset change, and falls back on errors', async () => {
    const { document, window } = setupDom();
    const requestPermission = vi.fn().mockResolvedValue(true);
    const sendMessage = vi.fn();
    vi.stubGlobal('chrome', {
      permissions: { contains: vi.fn().mockResolvedValue(false), request: requestPermission },
      runtime: { getManifest: () => ({ version: '1.4.20' }), sendMessage },
    });

    const settings = await getSettings();
    const root = createRoot(document.getElementById('root')!);
    try {
      await act(async () => root.render(createElement(SettingsAi, { locale: 'en', settings })));
      await flushAct();

      const aiSection = document.querySelector('#ai')!;
      await act(async () => aiSection.querySelector<HTMLButtonElement>('[data-testid="ai-configure-btn"]')!.click());
      let modal = aiSection.querySelector('[data-testid="ai-config-modal"]')!;
      const getProviderSelect = () => modal.querySelector('[data-testid="ai-provider-select"]')!;
      const detectBtn = () => modal.querySelector<HTMLButtonElement>('[data-testid="ai-detect-models-btn"]')!;

      // Before API key is entered on OpenAI, Fetch models is disabled.
      expect(detectBtn().disabled).toBe(true);

      await setInputValue(window, modal.querySelector<HTMLInputElement>('[data-testid="ai-api-key-input"]')!, 'sk-detect-ok');
      expect(detectBtn().disabled).toBe(false);

      // 1. Success: permission requested synchronously in click turn, DOTMARK_AI_LIST_MODELS called, Model switches to dropdown.
      sendMessage.mockResolvedValueOnce({
        ok: true,
        data: { ok: true, models: ['gpt-4.1', 'gpt-6-luna', 'o4-mini'] },
      });
      let requestedSynchronously = false;
      await act(async () => {
        detectBtn().click();
        requestedSynchronously = requestPermission.mock.calls.length === 1;
      });
      expect(requestedSynchronously).toBe(true);
      expect(requestPermission).toHaveBeenCalledWith({ origins: ['https://api.openai.com/*'] });
      await waitForAct(() => {
        expect(modal.querySelector('[data-testid="ai-model-select"]')).not.toBeNull();
      });
      await flushAct();

      expect(sendMessage).toHaveBeenCalledWith({
        type: 'DOTMARK_AI_LIST_MODELS',
        config: { provider: 'openai', apiKey: 'sk-detect-ok', baseUrl: 'https://api.openai.com/v1' },
      });
      expect(modal.querySelector('[data-testid="ai-model-input"]')).toBeNull();
      expect(modal.querySelector('[data-testid="ai-detect-feedback"]')?.textContent).toContain('Detected 3 models.');
      // Current default 'gpt-5' was not in list, so first detected model 'gpt-4.1' was auto-selected.
      expect(modal.querySelector('[data-testid="ai-model-select"] .settings-select-label')?.textContent).toBe('gpt-4.1');

      // Select 'gpt-6-luna' from the detected dropdown and save cleanly.
      await chooseDropdownOption(modal.querySelector('[data-testid="ai-model-select"]')!, 'gpt-6-luna');
      expect(modal.querySelector('[data-testid="ai-model-select"] .settings-select-label')?.textContent).toBe('gpt-6-luna');

      // Toggle back to manual text input, then back to dropdown list.
      const manualToggle = () => modal.querySelector<HTMLButtonElement>('[data-testid="ai-model-manual-toggle"]')!;
      expect(manualToggle().textContent).toBe('Manual');
      await act(async () => manualToggle().click());
      expect(modal.querySelector('[data-testid="ai-model-select"]')).toBeNull();
      expect(modal.querySelector<HTMLInputElement>('[data-testid="ai-model-input"]')?.value).toBe('gpt-6-luna');
      expect(manualToggle().textContent).toBe('List');
      await act(async () => manualToggle().click());
      expect(modal.querySelector('[data-testid="ai-model-select"]')).not.toBeNull();

      await act(async () => modal.querySelector<HTMLButtonElement>('[data-testid="ai-save-btn"]')!.click());
      await waitForAct(async () => {
        expect((await getAiSecret())?.model).toBe('gpt-6-luna');
        expect(aiSection.querySelector('[data-testid="ai-config-modal"]')).toBeNull();
      });

      // Reopen modal and detect once to verify switching preset resets detected models back to manual input.
      await act(async () => aiSection.querySelector<HTMLButtonElement>('[data-testid="ai-configure-btn"]')!.click());
      modal = aiSection.querySelector('[data-testid="ai-config-modal"]')!;
      sendMessage.mockResolvedValueOnce({
        ok: true,
        data: { ok: true, models: ['gpt-4.1', 'gpt-5'] },
      });
      await act(async () => detectBtn().click());
      await waitForAct(() => {
        expect(modal.querySelector('[data-testid="ai-model-select"]')).not.toBeNull();
      });

      // 2. Switching preset resets detected models back to manual input.
      await chooseDropdownOption(getProviderSelect(), 'deepseek');
      expect(modal.querySelector('[data-testid="ai-model-select"]')).toBeNull();
      expect(modal.querySelector('[data-testid="ai-model-manual-toggle"]')).toBeNull();
      expect(modal.querySelector<HTMLInputElement>('[data-testid="ai-model-input"]')?.value).toBe('deepseek-flash');

      // 3. Empty model list falls back to manual text input with clear message.
      sendMessage.mockResolvedValueOnce({ ok: true, data: { ok: true, models: [] } });
      await act(async () => detectBtn().click());
      await waitForAct(() => {
        expect(modal.querySelector('[data-testid="ai-detect-feedback"]')?.textContent)
          .toContain('No models returned. Enter the model ID manually.');
      });
      expect(modal.querySelector('[data-testid="ai-model-select"]')).toBeNull();
      expect(modal.querySelector<HTMLInputElement>('[data-testid="ai-model-input"]')).not.toBeNull();

      // 4. Auth failure falls back to manual text input with auth hint.
      sendMessage.mockResolvedValueOnce({
        ok: true,
        data: { ok: false, errorCode: 'AI_AUTH_FAILED', detail: 'Invalid API key' },
      });
      await act(async () => detectBtn().click());
      await waitForAct(() => {
        expect(modal.querySelector('[data-testid="ai-detect-feedback"]')?.textContent)
          .toContain('API key rejected.');
      });
      expect(modal.querySelector('[data-testid="ai-model-select"]')).toBeNull();
      expect(modal.querySelector<HTMLInputElement>('[data-testid="ai-model-input"]')).not.toBeNull();

      // 5. Quota exceeded & rate limited show specific actionable hints (not generic unsupported).
      sendMessage.mockResolvedValueOnce({
        ok: true,
        data: { ok: false, errorCode: 'AI_QUOTA_EXCEEDED', detail: 'insufficient_quota' },
      });
      await act(async () => detectBtn().click());
      await waitForAct(() => {
        expect(modal.querySelector('[data-testid="ai-detect-feedback"]')?.textContent)
          .toContain(settingsMessages.en.aiHealthQuotaExceeded);
      });

      sendMessage.mockResolvedValueOnce({
        ok: true,
        data: { ok: false, errorCode: 'AI_RATE_LIMITED', detail: 'Too many requests' },
      });
      await act(async () => detectBtn().click());
      await waitForAct(() => {
        expect(modal.querySelector('[data-testid="ai-detect-feedback"]')?.textContent)
          .toContain(settingsMessages.en.aiHealthRateLimited);
      });

      // 6. Unsupported / 404 endpoint falls back cleanly with unsupported hint.
      sendMessage.mockResolvedValueOnce({
        ok: true,
        data: { ok: false, errorCode: 'AI_UNAVAILABLE', detail: 'HTTP 404' },
      });
      await act(async () => detectBtn().click());
      await waitForAct(() => {
        expect(modal.querySelector('[data-testid="ai-detect-feedback"]')?.textContent)
          .toContain('Model list unavailable');
      });
      expect(modal.querySelector<HTMLInputElement>('[data-testid="ai-model-input"]')).not.toBeNull();

      // 7. Permission denied makes zero DOTMARK_AI_LIST_MODELS calls and shows permission error.
      const callsBeforeDeny = sendMessage.mock.calls.length;
      requestPermission.mockResolvedValueOnce(false);
      await act(async () => detectBtn().click());
      await waitForAct(() => {
        expect(modal.querySelector('[data-testid="ai-detect-feedback"]')?.textContent)
          .toContain('Host permission denied.');
      });
      expect(sendMessage).toHaveBeenCalledTimes(callsBeforeDeny);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('renders AI settings modal cleanly across all 5 supported locales', async () => {
    const { document } = setupDom();
    vi.stubGlobal('chrome', {
      permissions: { contains: vi.fn().mockResolvedValue(false), request: vi.fn().mockResolvedValue(true) },
      runtime: { getManifest: () => ({ version: '1.4.20' }) },
    });
    const settings = await getSettings();

    for (const locale of SUPPORTED_LANGUAGES) {
      const root = createRoot(document.getElementById('root')!);
      try {
        await act(async () => root.render(createElement(SettingsAi, { locale, settings })));
        await flushAct();
        await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="ai-configure-btn"]')!.click());
        const modal = document.querySelector('[data-testid="ai-config-modal"]')!;
        const t = settingsMessages[locale];
        expect(modal.textContent).toContain(t.aiProvider);
        expect(modal.textContent).toContain(t.aiDetectModels);

        const providerSelect = modal.querySelector('[data-testid="ai-provider-select"]')!;
        expect(providerSelect.getAttribute('data-solid')).toBe('true');
        await act(async () => providerSelect.querySelector<HTMLButtonElement>('.settings-select-trigger')!.click());
        const providerMenu = providerSelect.querySelector('[role="listbox"]')!;
        expect(providerMenu.classList.contains('liquid-glass-panel')).toBe(false);
        await act(async () => providerMenu.querySelector<HTMLButtonElement>('[data-option-value="custom"]')!.click());
        expect(modal.textContent).toContain(t.aiProtocol);
        expect(modal.textContent).toContain(t.aiBaseUrl);
        expect(providerSelect.querySelector('.settings-select-label')?.textContent)
          .toBe(t.aiPresets.custom);
      } finally {
        await act(async () => root.unmount());
      }
    }
  });

  it('keeps SettingsDropdown scroll on newly focused options during keyboard navigation and closes cleanly when disabled', async () => {
    const { document, window } = setupDom();
    const scrolledValues: string[] = [];
    window.HTMLElement.prototype.scrollIntoView = function mockScrollIntoView(this: HTMLElement) {
      const value = this.getAttribute('data-option-value');
      if (value) scrolledValues.push(value);
    };

    const options = Array.from({ length: 20 }, (_, i) => ({
      value: `opt-${i}`,
      label: `Option ${i}`,
    }));
    const root = createRoot(document.getElementById('root')!);
    const dispatchKey = (target: EventTarget, key: string) =>
      target.dispatchEvent(Object.assign(new window.Event('keydown', { bubbles: true, cancelable: true }), { key }));

    try {
      await act(async () => root.render(createElement(SettingsDropdown, {
        testId: 'long-dropdown',
        label: 'Long list',
        value: 'opt-0',
        options,
      })));

      const container = document.querySelector('[data-testid="long-dropdown"]')!;
      const trigger = container.querySelector<HTMLButtonElement>('.settings-select-trigger')!;

      await act(async () => trigger.click());
      expect(scrolledValues).toEqual(['opt-0']);
      scrolledValues.length = 0;

      const listbox = () => container.querySelector('[role="listbox"]')!;
      await act(async () => { dispatchKey(listbox(), 'ArrowDown'); });
      expect(scrolledValues).toEqual(['opt-1']);

      scrolledValues.length = 0;
      await act(async () => { dispatchKey(listbox(), 'PageDown'); });
      expect(scrolledValues).toEqual(['opt-9']);

      scrolledValues.length = 0;
      await act(async () => { dispatchKey(listbox(), 'End'); });
      expect(scrolledValues).toEqual(['opt-19']);

      // Disabling while open resets open state so re-enabling does not unexpectedly reopen the menu.
      await act(async () => root.render(createElement(SettingsDropdown, {
        testId: 'long-dropdown',
        label: 'Long list',
        value: 'opt-0',
        options,
        disabled: true,
      })));
      expect(container.querySelector('[role="listbox"]')).toBeNull();

      await act(async () => root.render(createElement(SettingsDropdown, {
        testId: 'long-dropdown',
        label: 'Long list',
        value: 'opt-0',
        options,
        disabled: false,
      })));
      expect(container.querySelector('[role="listbox"]')).toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('suggests switching to Custom API when a preset fails connection test and preserves draft fields on click', async () => {
    const { document, window } = setupDom();
    const requestPermission = vi.fn().mockResolvedValue(true);
    const sendMessage = vi.fn().mockResolvedValue({
      ok: true,
      data: { ok: false, errorCode: 'AI_NETWORK_ERROR', detail: 'HTTP 403 Forbidden' },
    });
    vi.stubGlobal('chrome', {
      permissions: { contains: vi.fn().mockResolvedValue(false), request: requestPermission },
      runtime: { getManifest: () => ({ version: '1.4.27' }), sendMessage },
    });

    const settings = await getSettings();
    const root = createRoot(document.getElementById('root')!);
    try {
      await act(async () => root.render(createElement(SettingsAi, { locale: 'zh-CN', settings })));
      await flushAct();

      await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="ai-configure-btn"]')!.click());
      const modal = document.querySelector('[data-testid="ai-config-modal"]')!;
      await chooseDropdownOption(modal.querySelector('[data-testid="ai-provider-select"]')!, 'kimi-coding');
      await setInputValue(window, modal.querySelector<HTMLInputElement>('[data-testid="ai-api-key-input"]')!, 'sk-kimi-test');
      expect(modal.querySelector('[data-testid="ai-custom-fallback-hint"]')).toBeNull();

      await act(async () => modal.querySelector<HTMLButtonElement>('[data-testid="ai-test-btn"]')!.click());
      await waitForAct(() => {
        expect(modal.querySelector('[data-testid="ai-custom-fallback-hint"]')?.textContent)
          .toContain(settingsMessages['zh-CN'].aiPresetFallbackHint);
      });

      // Clicking "Use Custom API" switches to Custom mode while keeping endpoint, key, and model pre-filled.
      await act(async () => modal.querySelector<HTMLButtonElement>('[data-testid="ai-switch-custom-btn"]')!.click());
      expect(modal.querySelector('[data-testid="ai-custom-fallback-hint"]')).toBeNull();
      expect(modal.querySelector('[data-testid="ai-provider-select"] .settings-select-label')?.textContent)
        .toBe(settingsMessages['zh-CN'].aiPresets.custom);
      expect(modal.querySelector<HTMLInputElement>('[data-testid="ai-base-url-input"]')?.value)
        .toBe('https://api.kimi.com/coding/v1');
      expect(modal.querySelector<HTMLInputElement>('[data-testid="ai-api-key-input"]')?.value)
        .toBe('sk-kimi-test');
      expect(modal.querySelector<HTMLInputElement>('[data-testid="ai-model-input"]')?.value)
        .toBe('k3.1-pro');
    } finally {
      await act(async () => root.unmount());
    }
  });
});
