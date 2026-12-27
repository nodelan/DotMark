import 'fake-indexeddb/auto';
import { parseHTML } from 'linkedom';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { formatSaveToast } from '../src/background/save-toast';
import {
  buildClassifyMessages, buildNoteGenMessages, buildOrganizeBoardMessages, buildOrganizeBookmarksMessages,
  buildSummaryMessages, languageLabel,
} from '../src/core/ai/prompts';
import { db } from '../src/core/db/database';
import { changeSettings, getSettings } from '../src/core/db/library';
import {
  detectBrowserLanguage, isSupportedLanguage, SUPPORTED_LANGUAGES, type Language,
} from '../src/core/db/types';
import { exportDotMarkJson, importDotMarkJson, parseDotMarkJson } from '../src/core/sync/transfer';
import { boardAiLensMessages } from '../src/ui/board-ai-lens-messages';
import { boardMessages, settingsMessages } from '../src/ui/board-messages';
import { localeColon } from '../src/ui/board-types';
import { browserLanguage, messages } from '../src/ui/messages';
import { privacyLockMessages } from '../src/ui/privacy-lock-messages';
import { settingsMcpMessages } from '../src/ui/settings-mcp-messages';
import { SettingsPage } from '../src/ui/settings-page';
import { settingsSyncPromptMessages } from '../src/ui/settings-sync-prompt-messages';
import { sharedMessages } from '../src/ui/shared-messages';

afterEach(async () => {
  await Promise.all([
    db.settings.clear(), db.items.clear(), db.projects.clear(), db.boardGroups.clear(),
    db.notes.clear(), db.localHandles.clear(), db.localSecrets.clear(), db.diagnostics.clear(),
  ]);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function assertLocaleTableParity(
  name: string,
  table: Record<Language, Record<string, unknown>>,
) {
  const baseKeys = Object.keys(table.en).sort();
  for (const lang of SUPPORTED_LANGUAGES) {
    const entry = table[lang];
    expect(entry, `${name}[${lang}] missing`).toBeDefined();
    expect(Object.keys(entry).sort(), `${name}[${lang}] key parity`).toEqual(baseKeys);
    for (const key of baseKeys) {
      const baseVal = table.en[key];
      const val = entry[key];
      expect(typeof val, `${name}[${lang}].${key} type`).toBe(typeof baseVal);
      if (typeof val === 'string') {
        expect(val.trim().length, `${name}[${lang}].${key} non-empty`).toBeGreaterThan(0);
      } else if (typeof val === 'object' && val !== null) {
        expect(Object.keys(val as Record<string, unknown>).sort(), `${name}[${lang}].${key} nested keys`)
          .toEqual(Object.keys(baseVal as Record<string, unknown>).sort());
        for (const [subKey, subVal] of Object.entries(val as Record<string, unknown>)) {
          if (typeof subVal === 'string') {
            expect(subVal.trim().length, `${name}[${lang}].${key}.${subKey} non-empty`).toBeGreaterThan(0);
          } else if (Array.isArray(subVal)) {
            expect(subVal.length, `${name}[${lang}].${key}.${subKey} array non-empty`).toBeGreaterThan(0);
            for (const item of subVal) {
              expect(typeof item === 'string' && item.trim().length > 0).toBe(true);
            }
          }
        }
      }
    }
  }
}

function setupSettingsDom(initialNavLang = 'en-US') {
  const { document, window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  Object.defineProperty(window, 'location', { value: { hash: '' }, configurable: true });
  vi.stubGlobal('window', window);
  vi.stubGlobal('document', document);
  vi.stubGlobal('HTMLElement', window.HTMLElement);
  vi.stubGlobal('Element', window.Element);
  vi.stubGlobal('Node', window.Node);
  vi.stubGlobal('navigator', { language: initialNavLang, platform: 'MacIntel' });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('chrome', {
    commands: { getAll: vi.fn().mockResolvedValue([]) },
    permissions: { contains: vi.fn().mockResolvedValue(false), request: vi.fn().mockResolvedValue(false) },
    runtime: { getManifest: () => ({ version: '0.1.93' }) },
    tabs: { create: vi.fn().mockResolvedValue({}) },
  });
  return { document, window };
}

function dispatchKeyDown(
  window: { Event: typeof Event },
  target: EventTarget,
  key: string,
) {
  const event = Object.assign(new window.Event('keydown', { bubbles: true, cancelable: true }), { key });
  target.dispatchEvent(event);
  return event;
}

describe('5-language localization (zh-CN / zh-TW / en / ja / es)', () => {
  it('detects browser language accurately across regional tags and falls back to en', () => {
    expect(SUPPORTED_LANGUAGES).toEqual(['zh-CN', 'zh-TW', 'en', 'ja', 'es']);
    expect(isSupportedLanguage('zh-CN')).toBe(true);
    expect(isSupportedLanguage('zh-TW')).toBe(true);
    expect(isSupportedLanguage('en')).toBe(true);
    expect(isSupportedLanguage('ja')).toBe(true);
    expect(isSupportedLanguage('es')).toBe(true);
    expect(isSupportedLanguage('fr')).toBe(false);
    expect(isSupportedLanguage(null)).toBe(false);

    expect(detectBrowserLanguage('zh-CN')).toBe('zh-CN');
    expect(detectBrowserLanguage('zh-SG')).toBe('zh-CN');
    expect(detectBrowserLanguage('zh-Hans')).toBe('zh-CN');
    expect(detectBrowserLanguage('zh-TW')).toBe('zh-TW');
    expect(detectBrowserLanguage('zh_HK')).toBe('zh-TW');
    expect(detectBrowserLanguage('zh-MO')).toBe('zh-TW');
    expect(detectBrowserLanguage('zh-Hant')).toBe('zh-TW');
    expect(detectBrowserLanguage('zh-Hant-TW')).toBe('zh-TW');
    expect(detectBrowserLanguage('ja')).toBe('ja');
    expect(detectBrowserLanguage('ja-JP')).toBe('ja');
    expect(detectBrowserLanguage('es')).toBe('es');
    expect(detectBrowserLanguage('es-MX')).toBe('es');
    expect(detectBrowserLanguage('es-ES')).toBe('es');
    expect(detectBrowserLanguage('fr')).toBe('en');
    expect(detectBrowserLanguage('en-US')).toBe('en');
    expect(detectBrowserLanguage('')).toBe('en');

    // UI helper browserLanguage() matches detectBrowserLanguage() semantics.
    for (const [raw, expected] of [
      ['zh-CN', 'zh-CN'],
      ['zh-TW', 'zh-TW'],
      ['zh-HK', 'zh-TW'],
      ['zh-Hant', 'zh-TW'],
      ['ja-JP', 'ja'],
      ['es-MX', 'es'],
      ['fr-FR', 'en'],
    ] as const) {
      vi.stubGlobal('navigator', { language: raw });
      expect(browserLanguage()).toBe(expected);
    }
  });

  it('maintains complete 5-language parity and native copy across all UI message tables, toasts, colons, and AI prompts', () => {
    assertLocaleTableParity('sharedMessages', sharedMessages);
    assertLocaleTableParity('messages', messages);
    assertLocaleTableParity('boardMessages', boardMessages);
    assertLocaleTableParity('settingsMessages', settingsMessages);
    assertLocaleTableParity('boardAiLensMessages', boardAiLensMessages);
    assertLocaleTableParity('privacyLockMessages', privacyLockMessages);
    assertLocaleTableParity('settingsMcpMessages', settingsMcpMessages as unknown as Record<Language, Record<string, unknown>>);
    assertLocaleTableParity('settingsSyncPromptMessages', settingsSyncPromptMessages as unknown as Record<Language, Record<string, unknown>>);

    // Spot-check distinct native labels so zh-TW/ja/es are not accidental copies.
    expect(boardMessages['zh-TW'].settings).toBe('設定');
    expect(boardMessages.ja.settings).toBe('設定');
    expect(boardMessages.es.settings).toBe('Ajustes');
    expect(messages['zh-TW'].quickSave).toBe('收藏此頁');
    expect(messages.ja.quickSave).toBe('このタブを保存');
    expect(messages.es.quickSave).toBe('Guardar pestaña');
    expect(boardAiLensMessages['zh-TW'].toggleLabel).toBe('AI 檢視');
    expect(boardAiLensMessages.ja.toggleLabel).toBe('AI ビュー');
    expect(boardAiLensMessages.es.toggleLabel).toBe('Vista IA');

    // localeColon uses full-width colon for CJK (zh-CN / zh-TW / ja) and ASCII colon+space for en / es.
    expect(localeColon('zh-CN')).toBe('：');
    expect(localeColon('zh-TW')).toBe('：');
    expect(localeColon('ja')).toBe('：');
    expect(localeColon('en')).toBe(': ');
    expect(localeColon('es')).toBe(': ');

    // formatSaveToast produces non-empty native toasts for every payload kind in all 5 languages.
    for (const lang of SUPPORTED_LANGUAGES) {
      const payloads = [
        { kind: 'page' as const, title: 'DotMark' },
        { kind: 'page' as const },
        { kind: 'window' as const, count: 3 },
        { kind: 'link' as const },
        { kind: 'quote' as const },
        { kind: 'error' as const, code: 'NO_WEB_PAGE' as const },
        { kind: 'error' as const, code: 'CAPTURE_FAILED' as const },
      ];
      for (const payload of payloads) {
        const toast = formatSaveToast(payload, lang);
        expect(toast.message.trim().length).toBeGreaterThan(0);
        expect(toast.closeLabel.trim().length).toBeGreaterThan(0);
        expect(toast.tone).toBe(payload.kind === 'error' ? 'error' : 'success');
      }
    }
    expect(formatSaveToast({ kind: 'page', title: 'Doc' }, 'zh-TW').message).toBe('已收藏 · Doc');
    expect(formatSaveToast({ kind: 'page', title: 'Doc' }, 'ja').message).toBe('保存しました · Doc');
    expect(formatSaveToast({ kind: 'page', title: 'Doc' }, 'es').message).toBe('Guardado · Doc');

    // AI prompts inject the target language label cleanly for all 5 languages.
    const expectedLabels: Record<Language, string> = {
      'zh-CN': 'Simplified Chinese (简体中文)',
      'zh-TW': 'Traditional Chinese (繁體中文)',
      en: 'English',
      ja: 'Japanese (日本語)',
      es: 'Spanish (Español)',
    };
    for (const lang of SUPPORTED_LANGUAGES) {
      expect(languageLabel(lang)).toBe(expectedLabels[lang]);
      expect(buildSummaryMessages({
        title: 'Guide', url: 'https://example.org', language: lang,
      })[0]?.content).toContain(expectedLabels[lang]);
      expect(buildClassifyMessages({
        title: 'Guide', url: 'https://example.org', projects: [{ id: 'p1', name: 'Docs' }], language: lang,
      })[0]?.content).toContain(expectedLabels[lang]);
      expect(buildNoteGenMessages({
        title: 'Guide', pageUrl: 'https://example.org', blocks: [{ blockId: 'B1', tagName: 'p', text: 'Hello', exactQuote: 'Hello' }], language: lang,
      })[0]?.content).toContain(expectedLabels[lang]);
      expect(buildOrganizeBoardMessages(
        [{ id: 'i1', title: 'Guide', url: 'https://example.org', summary: '', projectId: null }],
        [{ id: 'p1', name: 'Docs' }],
        lang,
      )[0]?.content).toContain(expectedLabels[lang]);
      expect(buildOrganizeBookmarksMessages(
        [{ id: 'b1', title: 'Guide', url: 'https://example.org', parentId: '1', folderPath: 'Bar' }],
        [{ id: '1', title: 'Bar', path: 'Bar' }],
        lang,
      )[0]?.content).toContain(expectedLabels[lang]);
    }
  });

  it('operates Settings LanguageDropdown via pointer and keyboard, persists ja/es in Dexie, updates document lang, and renders localized UI', async () => {
    const { document, window } = setupSettingsDom('en-US');
    const root = createRoot(document.getElementById('root')!);

    try {
      await act(async () => root.render(createElement(SettingsPage)));
      const selectRoot = () => document.querySelector<HTMLElement>('[data-testid="settings-language-select"]')!;
      const trigger = () => selectRoot().querySelector<HTMLButtonElement>('.settings-select-trigger')!;
      const listbox = () => selectRoot().querySelector<HTMLDivElement>('[role="listbox"]');

      await vi.waitFor(async () => {
        await act(async () => {});
        expect(trigger().disabled).toBe(false);
      });
      expect(trigger().getAttribute('aria-haspopup')).toBe('listbox');
      expect(trigger().getAttribute('aria-expanded')).toBe('false');
      expect(trigger().textContent).toContain('English');
      expect(listbox()).toBeNull();

      // Clicking trigger opens listbox displaying all 5 native language names.
      await act(async () => trigger().click());
      expect(trigger().getAttribute('aria-expanded')).toBe('true');
      const options = [...listbox()!.querySelectorAll<HTMLButtonElement>('[role="option"]')];
      expect(options.map(opt => opt.dataset.language)).toEqual(['zh-CN', 'zh-TW', 'en', 'ja', 'es']);
      expect(options.map(opt => opt.querySelector('.settings-select-option-label')?.textContent)).toEqual([
        '简体中文',
        '繁體中文',
        'English',
        '日本語',
        'Español',
      ]);
      expect(options[2]?.getAttribute('aria-selected')).toBe('true');

      // Keyboard Escape closes the listbox and returns focus to the trigger.
      const focusSpy = vi.spyOn(trigger(), 'focus');
      await act(async () => { dispatchKeyDown(window, listbox()!, 'Escape'); });
      expect(listbox()).toBeNull();
      expect(trigger().getAttribute('aria-expanded')).toBe('false');
      expect(focusSpy).toHaveBeenCalled();

      // Keyboard ArrowDown on trigger opens the listbox and ArrowDown moves to the next option (ja), then Enter selects ja.
      await act(async () => { dispatchKeyDown(window, trigger(), 'ArrowDown'); });
      expect(listbox()).not.toBeNull();
      await act(async () => { dispatchKeyDown(window, listbox()!, 'ArrowDown'); });
      expect(listbox()!.querySelector<HTMLButtonElement>('[data-language="ja"]')?.getAttribute('tabindex')).toBe('0');
      expect(listbox()!.querySelector<HTMLButtonElement>('[data-language="en"]')?.getAttribute('tabindex')).toBe('-1');
      await act(async () => { dispatchKeyDown(window, listbox()!, 'Enter'); });

      await vi.waitFor(async () => {
        await act(async () => {});
        expect((await getSettings()).language).toBe('ja');
        expect(document.documentElement.lang).toBe('ja');
      });
      expect(listbox()).toBeNull();
      expect(trigger().textContent).toContain('日本語');
      expect(document.title).toBe('DotMark · 設定');
      expect(document.querySelector('h1')?.textContent).toBe('設定');
      expect(document.querySelector('#settings-appearance')?.textContent).toBe(settingsMessages.ja.appearance);
      expect(document.querySelector('#settings-boards')?.textContent).toBe(settingsMessages.ja.projectBoardsSection);
      expect(document.querySelector('header a')?.textContent).toContain(settingsMessages.ja.returnToBoard);

      // Switch to Traditional Chinese (zh-TW) via pointer click and verify Dexie persistence + zh-TW UI rendering.
      await act(async () => trigger().click());
      await act(async () => listbox()!.querySelector<HTMLButtonElement>('[data-language="zh-TW"]')!.click());

      await vi.waitFor(async () => {
        await act(async () => {});
        expect((await getSettings()).language).toBe('zh-TW');
        expect(document.documentElement.lang).toBe('zh-TW');
      });
      expect(trigger().textContent).toContain('繁體中文');
      expect(document.title).toBe('DotMark · 設定');
      expect(document.querySelector('h1')?.textContent).toBe('設定');
      expect(document.querySelector('#settings-appearance')?.textContent).toBe(settingsMessages['zh-TW'].appearance);
      expect(document.querySelector('#settings-boards')?.textContent).toBe(settingsMessages['zh-TW'].projectBoardsSection);
      expect(document.querySelector('header a')?.textContent).toContain(settingsMessages['zh-TW'].returnToBoard);

      // Switch to Spanish (es) via pointer click and verify Dexie persistence + Spanish UI rendering.
      await act(async () => trigger().click());
      await act(async () => listbox()!.querySelector<HTMLButtonElement>('[data-language="es"]')!.click());

      await vi.waitFor(async () => {
        await act(async () => {});
        expect((await getSettings()).language).toBe('es');
        expect(document.documentElement.lang).toBe('es');
      });
      expect(trigger().textContent).toContain('Español');
      expect(document.title).toBe('DotMark · Ajustes');
      expect(document.querySelector('h1')?.textContent).toBe('Ajustes');
      expect(document.querySelector('#settings-appearance')?.textContent).toBe(settingsMessages.es.appearance);
      expect(document.querySelector('#settings-boards')?.textContent).toBe(settingsMessages.es.projectBoardsSection);
      expect(document.querySelector('header a')?.textContent).toContain(settingsMessages.es.returnToBoard);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('preserves language: zh-TW, ja, and es across .dotmark.json backup and restore', async () => {
    for (const targetLang of ['zh-TW', 'ja', 'es'] as const) {
      await changeSettings({ language: targetLang, theme: 'dark', defaultSort: 'time' });
      const exported = await exportDotMarkJson({ includePreferences: true });
      expect(exported.settings?.language).toBe(targetLang);

      // Switch local preference away before restoring from backup.
      await changeSettings({ language: 'en', theme: 'light', defaultSort: 'custom' });
      expect((await getSettings()).language).toBe('en');

      const result = await importDotMarkJson(JSON.stringify(exported));
      expect(result.preferencesApplied).toBe(true);
      expect(await getSettings()).toMatchObject({
        language: targetLang,
        theme: 'dark',
        defaultSort: 'time',
      });
    }

    // Unsupported language values in a backup file are safely ignored during parse.
    const parsedInvalid = parseDotMarkJson(JSON.stringify({
      format: 'dotmark-export',
      version: 3,
      exportedAt: '2026-12-23T00:00:00.000Z',
      projects: [],
      items: [],
      notes: [],
      settings: { language: 'fr-FR', theme: 'system', defaultSort: 'custom' },
    }));
    expect(parsedInvalid.settings?.language).toBeUndefined();
  });
});
