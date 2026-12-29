import 'fake-indexeddb/auto';
import { parseHTML } from 'linkedom';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { db } from '../src/core/db/database';
import type { Language } from '../src/core/db/types';
import {
  buildRemoteSyncAiPrompt,
  isPlaceholderSecret,
  parseAiRemoteSyncConfig,
  type AiSetupSyncProvider,
  type AiSyncFieldKey,
} from '../src/core/sync/ai-setup-prompt';
import { getRemoteSyncConfig, saveWebDavConfig } from '../src/core/sync/remote-sync';
import { settingsMessages } from '../src/ui/board-messages';
import { SettingsProjectBoards } from '../src/ui/settings-sync-methods';
import { settingsSyncPromptMessages } from '../src/ui/settings-sync-prompt-messages';

const ALL_PROVIDERS: readonly AiSetupSyncProvider[] = ['webdav', 'github', 'gitea', 'gitlab'];
const ALL_LOCALES: readonly Language[] = ['zh-CN', 'zh-TW', 'en', 'ja', 'es'];
const ALL_FIELD_KEYS: readonly AiSyncFieldKey[] = [
  'endpoint',
  'username',
  'remoteDir',
  'password',
  'provider',
  'apiBaseUrl',
  'owner',
  'repo',
  'branch',
  'pathPrefix',
  'token',
  'e2eeEnabled',
  'e2eePassphrase',
];

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await Promise.all([
    db.settings.clear(),
    db.items.clear(),
    db.projects.clear(),
    db.boardGroups.clear(),
    db.notes.clear(),
    db.localHandles.clear(),
    db.localSecrets.clear(),
    db.diagnostics.clear(),
  ]);
});

function extractTaggedJson(prompt: string): Record<string, unknown> {
  const match = /```dotmark-sync-config\n([\s\S]*?)\n```/.exec(prompt);
  expect(match).not.toBeNull();
  return JSON.parse(match![1]!) as Record<string, unknown>;
}

describe('buildRemoteSyncAiPrompt', () => {
  it.each(ALL_PROVIDERS)('generates valid localized prompts for %s across all 5 locales', provider => {
    for (const locale of ALL_LOCALES) {
      const prompt = buildRemoteSyncAiPrompt(provider, locale);
      expect(prompt.length).toBeGreaterThan(250);
      expect(prompt).toContain('```dotmark-sync-config');
      expect(prompt).toContain('<OPTIONAL_E2EE_PASSPHRASE>');

      const templateJson = extractTaggedJson(prompt);
      if (provider === 'webdav') {
        expect(prompt).toContain('<YOUR_PASSWORD>');
        expect(templateJson).toMatchObject({
          provider: 'webdav',
          remotePath: 'DotMark',
          password: '<YOUR_PASSWORD>',
          e2eePassphrase: '<OPTIONAL_E2EE_PASSPHRASE>',
        });
        expect(typeof templateJson.endpoint).toBe('string');
        expect(typeof templateJson.username).toBe('string');
      } else {
        expect(prompt).toContain('<YOUR_TOKEN>');
        expect(templateJson).toMatchObject({
          provider: 'git',
          platform: provider,
          repo: 'dotmark-sync',
          branch: 'main',
          remotePath: 'dotmark',
          token: '<YOUR_TOKEN>',
          e2eePassphrase: '<OPTIONAL_E2EE_PASSPHRASE>',
        });
        expect(typeof templateJson.apiBaseUrl).toBe('string');
        expect(typeof templateJson.owner).toBe('string');
      }

      if (provider === 'github') {
        expect(templateJson.apiBaseUrl).toBe('https://api.github.com');
        expect(prompt).toContain('Fine-grained');
        expect(prompt).toContain('gh api user');
        expect(prompt).toContain('https://github.com/settings/personal-access-tokens/new');
      } else if (provider === 'gitea') {
        expect(prompt).toContain('/api/v1');
      } else if (provider === 'gitlab') {
        expect(templateJson.apiBaseUrl).toBe('https://gitlab.com/api/v4');
        expect(prompt).toContain('/api/v4');
        expect(prompt).toContain('`api`');
        expect(prompt).toContain('glab api user');
      }
    }
  });

  it('enforces one-shot auto-execution without multi-turn tutorials and injects non-secret draft fields only', () => {
    const zhGithub = buildRemoteSyncAiPrompt('github', 'zh-CN', {
      owner: 'nodelan',
      repo: 'my-dotmark',
      branch: 'sync',
      remotePath: 'vault',
    });
    expect(zhGithub).toContain('不要写长篇教程');
    expect(zhGithub).toContain('本轮必须输出 JSON 块');
    const json = extractTaggedJson(zhGithub);
    expect(json).toMatchObject({
      provider: 'git',
      platform: 'github',
      apiBaseUrl: 'https://api.github.com',
      owner: 'nodelan',
      repo: 'my-dotmark',
      branch: 'sync',
      remotePath: 'vault',
      token: '<YOUR_TOKEN>',
      e2eePassphrase: '<OPTIONAL_E2EE_PASSPHRASE>',
    });

    const enWebdav = buildRemoteSyncAiPrompt('webdav', 'en', {
      endpoint: 'https://dav.example.com/dav',
      username: 'alice',
      remotePath: 'MyDotMark',
    });
    expect(enWebdav).toContain('Do NOT write a long tutorial');
    expect(extractTaggedJson(enWebdav)).toMatchObject({
      provider: 'webdav',
      endpoint: 'https://dav.example.com/dav',
      username: 'alice',
      remotePath: 'MyDotMark',
      password: '<YOUR_PASSWORD>',
      e2eePassphrase: '<OPTIONAL_E2EE_PASSPHRASE>',
    });
  });

  it('produces distinct localized wording for zh-CN, zh-TW, en, ja, and es', () => {
    const prompts = new Set(ALL_LOCALES.map(locale => buildRemoteSyncAiPrompt('webdav', locale)));
    expect(prompts.size).toBe(5);
    expect(buildRemoteSyncAiPrompt('webdav', 'zh-CN')).toContain('安全红线');
    expect(buildRemoteSyncAiPrompt('webdav', 'zh-TW')).toContain('安全紅線');
    expect(buildRemoteSyncAiPrompt('webdav', 'en')).toContain('Strict security rules');
    expect(buildRemoteSyncAiPrompt('webdav', 'ja')).toContain('厳守すべきセキュリティルール');
    expect(buildRemoteSyncAiPrompt('webdav', 'es')).toContain('Reglas estrictas de seguridad');
  });

  it('never leaks placeholder secrets or placeholder endpoints if the raw template prompt is pasted back', () => {
    const webdavPrompt = buildRemoteSyncAiPrompt('webdav', 'en');
    const parsedWebdav = parseAiRemoteSyncConfig(webdavPrompt, 'webdav');
    expect(parsedWebdav.webdav?.endpoint).toBeUndefined();
    expect(parsedWebdav.webdav?.username).toBeUndefined();
    expect(parsedWebdav.webdav?.password).toBeUndefined();
    expect(parsedWebdav.webdav?.e2eePassphrase).toBeUndefined();
    expect(parsedWebdav.webdav?.e2eeEnabled).toBeUndefined();
    expect(parsedWebdav.strippedSecretFields).toEqual(expect.arrayContaining(['password', 'e2eePassphrase']));

    const giteaPrompt = buildRemoteSyncAiPrompt('gitea', 'zh-CN');
    const parsedGitea = parseAiRemoteSyncConfig(giteaPrompt, 'git');
    expect(parsedGitea.git?.provider).toBe('gitea');
    expect(parsedGitea.git?.apiBaseUrl).toBeUndefined();
    expect(parsedGitea.git?.owner).toBeUndefined();
    expect(parsedGitea.git?.token).toBeUndefined();
    expect(parsedGitea.missingFields).toEqual(expect.arrayContaining(['apiBaseUrl', 'owner']));
    expect(parsedGitea.requiredSecrets).toContain('token');
  });
});

describe('isPlaceholderSecret', () => {
  it.each([
    '<YOUR_PASSWORD>',
    '<YOUR_TOKEN>',
    '<OPTIONAL_E2EE_PASSPHRASE>',
    '{{YOUR_TOKEN}}',
    '${TOKEN}',
    '[YOUR_PASSWORD]',
    'YOUR_TOKEN',
    'your-app-password',
    'paste_token_here',
    'xxx',
    'XXXX-XXXX',
    '***',
    '••••••••',
    'ghp_xxxxxx',
    'github_pat_****',
    'changeme',
    'password',
    '请填写应用密码',
    'パスワードを入力',
    'tu_token',
  ])('detects placeholder secret: %s', candidate => {
    expect(isPlaceholderSecret(candidate)).toBe(true);
  });

  it.each([
    'github_pat_11AAbbCCddEEff22334455',
    'glpat-9Kz82aLmP4qR1wXy',
    'Correct-Horse-Battery-99!',
    'app-pass-7f3d9a1c',
  ])('preserves genuine non-placeholder secret: %s', candidate => {
    expect(isPlaceholderSecret(candidate)).toBe(false);
  });
});

describe('parseAiRemoteSyncConfig', () => {
  it('parses a fenced dotmark-sync-config WebDAV block inside conversational prose and strips placeholder secrets', () => {
    const aiReply = [
      'Here is your Nextcloud WebDAV setup summary:',
      '1. Open Nextcloud Settings -> Security -> Devices & sessions to create an App Password.',
      '2. Paste this reply into DotMark:',
      '',
      '```dotmark-sync-config',
      '{',
      '  "provider": "webdav",',
      '  "endpoint": "https://cloud.example.com/remote.php/dav/files/alice/",',
      '  "username": "alice",',
      '  "remotePath": "/DotMark/Sync/",',
      '  "password": "<YOUR_PASSWORD>",',
      '  "e2eePassphrase": "<OPTIONAL_E2EE_PASSPHRASE>"',
      '}',
      '```',
    ].join('\n');

    const parsed = parseAiRemoteSyncConfig(aiReply, 'webdav');
    expect(parsed.ok).toBe(true);
    expect(parsed.sourceFormat).toBe('json');
    expect(parsed.webdav).toEqual({
      endpoint: 'https://cloud.example.com/remote.php/dav/files/alice',
      username: 'alice',
      remoteDir: 'DotMark/Sync',
    });
    expect(parsed.filledFields).toEqual(['endpoint', 'username', 'remoteDir']);
    expect(parsed.missingFields).toEqual([]);
    expect(parsed.requiredSecrets).toEqual(['password']);
    expect(parsed.strippedSecretFields).toEqual(['e2eePassphrase', 'password']);
    expect(parsed.warnings).toEqual(expect.arrayContaining([
      { code: 'PLACEHOLDER_SECRET_STRIPPED', field: 'password' },
      { code: 'PLACEHOLDER_SECRET_STRIPPED', field: 'e2eePassphrase' },
    ]));
  });

  it('prefers the final dotmark-sync-config block over earlier yaml/json blocks and tolerates relaxed JSON comments', () => {
    const aiReply = [
      'First deploy Gitea with Docker:',
      '```yaml',
      'services:',
      '  gitea:',
      '    image: gitea/gitea:latest',
      '```',
      '',
      'Then use this config:',
      '```json',
      '{',
      '  // Gitea / Forgejo instance',
      '  "provider": "git",',
      '  "platform": "Forgejo",',
      '  "apiBaseUrl": "https://git.myhome.org/api/v1/",',
      '  "owner": "@steven",',
      '  "repo": "dotmark-sync.git",',
      '  "branch": "main",',
      '  "remotePath": "../dotmark//v1/",',
      '  "token": "YOUR_TOKEN",',
      '}',
      '```',
    ].join('\n');

    const parsed = parseAiRemoteSyncConfig(aiReply, 'git');
    expect(parsed.ok).toBe(true);
    expect(parsed.sourceFormat).toBe('json');
    expect(parsed.git).toEqual({
      provider: 'gitea',
      apiBaseUrl: 'https://git.myhome.org/api/v1',
      owner: 'steven',
      repo: 'dotmark-sync',
      branch: 'main',
      pathPrefix: 'dotmark/v1',
    });
    expect(parsed.missingFields).toEqual([]);
    expect(parsed.requiredSecrets).toEqual(['token']);
    expect(parsed.strippedSecretFields).toEqual(['token']);
  });

  it('parses bare JSON without code fences and defaults GitHub/GitLab API URLs when omitted', () => {
    const bareGitLab = '{"platform":"gitlab","owner":"team/sub","repo":"dotmark-vault","token":"***"}';
    const parsed = parseAiRemoteSyncConfig(bareGitLab, 'git');
    expect(parsed.ok).toBe(true);
    expect(parsed.sourceFormat).toBe('json');
    expect(parsed.git).toEqual({
      provider: 'gitlab',
      apiBaseUrl: 'https://gitlab.com/api/v4',
      owner: 'team/sub',
      repo: 'dotmark-vault',
    });
    expect(parsed.missingFields).toEqual([]);
    expect(parsed.requiredSecrets).toEqual(['token']);
    expect(parsed.strippedSecretFields).toEqual(['token']);
  });

  it('parses localized and markdown key-value lines when no JSON block is present', () => {
    const kvZh = [
      '配置信息如下：',
      '- **服务器地址**：`https://dav.jianguoyun.com/dav/`',
      '- **用户名**：`alice@example.com`',
      '- **远端目录**：`DotMark`',
      '- **密码**：`xxx`',
    ].join('\n');

    const parsedWebdav = parseAiRemoteSyncConfig(kvZh, 'webdav');
    expect(parsedWebdav.ok).toBe(true);
    expect(parsedWebdav.sourceFormat).toBe('key-value');
    expect(parsedWebdav.webdav).toEqual({
      endpoint: 'https://dav.jianguoyun.com/dav',
      username: 'alice@example.com',
      remoteDir: 'DotMark',
    });
    expect(parsedWebdav.strippedSecretFields).toEqual(['password']);

    const kvGit = [
      'Platform = GitHub',
      'Repository: https://github.com/octocat/dotmark-sync.git',
      'Branch: sync',
      'Path prefix: notes',
      'Token: <YOUR_TOKEN>',
    ].join('\n');

    const parsedGit = parseAiRemoteSyncConfig(kvGit, 'git');
    expect(parsedGit.ok).toBe(true);
    expect(parsedGit.sourceFormat).toBe('key-value');
    expect(parsedGit.git).toEqual({
      provider: 'github',
      apiBaseUrl: 'https://api.github.com',
      owner: 'octocat',
      repo: 'dotmark-sync',
      branch: 'sync',
      pathPrefix: 'notes',
    });
    expect(parsedGit.strippedSecretFields).toEqual(['token']);
  });

  it('rejects invalid or unsafe URLs and reports clear warnings', () => {
    const badUrls = [
      'javascript:alert(1)',
      'ftp://files.example.com/dav',
      'https://user:pass@dav.example.com/dav',
      'https://dav.example.com/dav?token=123',
      'not-a-url',
    ];

    for (const badUrl of badUrls) {
      const parsed = parseAiRemoteSyncConfig(
        JSON.stringify({ provider: 'webdav', endpoint: badUrl, password: '<YOUR_PASSWORD>' }),
        'webdav',
      );
      expect(parsed.ok).toBe(false);
      expect(parsed.errorCode).toBe('NO_VALID_FIELDS');
      expect(parsed.webdav?.endpoint).toBeUndefined();
      expect(parsed.missingFields).toContain('endpoint');
      expect(parsed.warnings).toContainEqual({ code: 'INVALID_URL_REJECTED', field: 'endpoint' });
    }

    // Partial fill: invalid URL rejected while valid fields still returned
    const partial = parseAiRemoteSyncConfig(
      JSON.stringify({
        provider: 'git',
        platform: 'gitea',
        apiBaseUrl: 'ftp://bad.host/api/v1',
        owner: 'alice',
        repo: 'dotmark-sync',
      }),
      'git',
    );
    expect(partial.ok).toBe(true);
    expect(partial.git?.apiBaseUrl).toBeUndefined();
    expect(partial.git?.owner).toBe('alice');
    expect(partial.missingFields).toEqual(['apiBaseUrl']);
    expect(partial.warnings).toContainEqual({ code: 'INVALID_URL_REJECTED', field: 'apiBaseUrl' });
  });

  it('detects provider mismatches, empty input, unparseable prose, and unrecognized Git platforms', () => {
    expect(parseAiRemoteSyncConfig('   ', 'webdav').errorCode).toBe('EMPTY_INPUT');
    expect(parseAiRemoteSyncConfig('Hello! Just follow the steps in your browser.', 'git').errorCode).toBe('NO_CONFIG_FOUND');

    const gitInWebdav = parseAiRemoteSyncConfig(
      JSON.stringify({ provider: 'git', platform: 'github', owner: 'octocat', repo: 'dotmark-sync' }),
      'webdav',
    );
    expect(gitInWebdav.ok).toBe(false);
    expect(gitInWebdav.errorCode).toBe('PROVIDER_MISMATCH');

    const webdavInGit = parseAiRemoteSyncConfig(
      JSON.stringify({ provider: 'webdav', endpoint: 'https://dav.example.com/dav', username: 'alice' }),
      'git',
    );
    expect(webdavInGit.ok).toBe(false);
    expect(webdavInGit.errorCode).toBe('PROVIDER_MISMATCH');

    const unknownPlatform = parseAiRemoteSyncConfig(
      JSON.stringify({ provider: 'git', platform: 'bitbucket', owner: 'alice', repo: 'dotmark' }),
      'git',
    );
    expect(unknownPlatform.ok).toBe(true);
    expect(unknownPlatform.git?.provider).toBeUndefined();
    expect(unknownPlatform.warnings).toContainEqual({ code: 'UNRECOGNIZED_PLATFORM', field: 'provider' });
  });
});

describe('settingsSyncPromptMessages', () => {
  it('provides complete localized copy across zh-CN, en, ja, and es', () => {
    for (const locale of ALL_LOCALES) {
      const m = settingsSyncPromptMessages[locale];
      expect(m.title.length).toBeGreaterThan(0);
      expect(m.copyPromptButton.length).toBeGreaterThan(0);
      expect(m.pasteToggleButton.length).toBeGreaterThan(0);
      expect(m.applyButton.length).toBeGreaterThan(0);
      for (const provider of ALL_PROVIDERS) {
        expect(m.providerLabels[provider].length).toBeGreaterThan(0);
        expect(m.description(m.providerLabels[provider]).length).toBeGreaterThan(0);
        expect(m.copiedFeedback(m.providerLabels[provider]).length).toBeGreaterThan(0);
      }
      for (const fieldKey of ALL_FIELD_KEYS) {
        expect(m.fieldLabels[fieldKey].length).toBeGreaterThan(0);
      }
      expect(m.filledSummary(['A'], ['B'], ['C'], ['D']).length).toBeGreaterThan(0);
    }
  });
});

function setupDom(options?: { clipboardWriteText?: ReturnType<typeof vi.fn> | null }) {
  const { document, window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', window);
  vi.stubGlobal('document', document);
  vi.stubGlobal('HTMLElement', window.HTMLElement);
  vi.stubGlobal('Element', window.Element);
  vi.stubGlobal('Node', window.Node);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

  const clipboardWriteText = options?.clipboardWriteText === undefined
    ? vi.fn().mockResolvedValue(undefined)
    : options.clipboardWriteText;

  vi.stubGlobal('navigator', {
    platform: 'MacIntel',
    clipboard: clipboardWriteText ? { writeText: clipboardWriteText } : undefined,
  });

  vi.stubGlobal('chrome', {
    permissions: {
      contains: vi.fn().mockResolvedValue(true),
      request: vi.fn().mockResolvedValue(true),
    },
    runtime: {
      sendMessage: vi.fn().mockResolvedValue({ ok: true, data: { ok: true } }),
      getManifest: () => ({ version: '1.3.0' }),
    },
    alarms: {
      create: vi.fn().mockResolvedValue(undefined),
      clear: vi.fn().mockResolvedValue(true),
    },
  });

  return { document, window, clipboardWriteText };
}

async function setControlValue(
  window: { Event: typeof Event },
  element: HTMLInputElement | HTMLTextAreaElement,
  value: string,
) {
  element.value = value;
  const propsKey = Object.keys(element).find(key => key.startsWith('__reactProps$'));
  const props = propsKey
    ? (element as unknown as Record<string, { onChange?: (e: { currentTarget: typeof element; target: typeof element }) => void }>)[propsKey]
    : undefined;
  await act(async () => {
    if (props?.onChange) props.onChange({ currentTarget: element, target: element });
    else element.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
}

async function openRemoteTab(document: Document, locale: Language, tabLabel: 'WebDAV' | 'Git') {
  const configureBtn = [...document.querySelectorAll<HTMLButtonElement>('[data-testid="board-sync-card"] button')]
    .find(btn => btn.textContent === settingsMessages[locale].configure)!;
  await act(async () => configureBtn.click());
  const dialog = document.querySelector('[aria-labelledby="sync-methods-modal-title"]')!;
  const tab = [...dialog.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
    .find(btn => btn.textContent === tabLabel)!;
  await act(async () => tab.click());
  return dialog;
}

describe('SettingsRemoteSyncAiHelper UI integration', () => {
  it('copies WebDAV prompt, auto-fills form from AI output without auto-saving or overwriting existing password', async () => {
    const { document, window, clipboardWriteText } = setupDom();
    const root = createRoot(document.getElementById('root')!);

    try {
      await act(async () => root.render(createElement(SettingsProjectBoards, { locale: 'en' })));
      const dialog = await openRemoteTab(document, 'en', 'WebDAV');
      expect(dialog.querySelector('[data-testid="remote-sync-details-panel"]')).toBeNull();

      // Expand details to access the nested AI helper & manual connection fields.
      await act(async () => dialog.querySelector<HTMLButtonElement>('[data-testid="remote-sync-details-toggle"]')!.click());

      const copyBtn = dialog.querySelector<HTMLButtonElement>('[data-testid="remote-ai-copy-prompt-btn"]')!;
      await act(async () => copyBtn.click());

      expect(clipboardWriteText).toHaveBeenCalledTimes(1);
      expect(clipboardWriteText).toHaveBeenCalledWith(buildRemoteSyncAiPrompt('webdav', 'en'));
      expect(dialog.querySelector('[data-testid="remote-ai-helper-feedback"]')?.textContent)
        .toContain('WebDAV');

      // Enter a local password beforehand — pasting AI output must NOT overwrite it.
      const passwordInput = dialog.querySelector<HTMLInputElement>('[data-testid="webdav-password-input"]')!;
      await setControlValue(window, passwordInput, 'my-real-local-password');

      const toggleBtn = dialog.querySelector<HTMLButtonElement>('[data-testid="remote-ai-paste-toggle-btn"]')!;
      await act(async () => toggleBtn.click());

      const pasteInput = dialog.querySelector<HTMLTextAreaElement>('[data-testid="remote-ai-paste-input"]')!;
      expect(pasteInput).not.toBeNull();

      const aiResponse = [
        'Done! Here is your WebDAV config:',
        '```dotmark-sync-config',
        '{',
        '  "provider": "webdav",',
        '  "endpoint": "https://dav.example.com/dav/",',
        '  "username": "alice@example.com",',
        '  "remotePath": "DotMarkSync",',
        '  "password": "<YOUR_PASSWORD>",',
        '  "e2eePassphrase": "<OPTIONAL_E2EE_PASSPHRASE>"',
        '}',
        '```',
      ].join('\n');

      await setControlValue(window, pasteInput, aiResponse);
      const applyBtn = dialog.querySelector<HTMLButtonElement>('[data-testid="remote-ai-apply-btn"]')!;
      await act(async () => applyBtn.click());

      expect(dialog.querySelector<HTMLInputElement>('[data-testid="webdav-endpoint-input"]')!.value)
        .toBe('https://dav.example.com/dav');
      expect(dialog.querySelector<HTMLInputElement>('[data-testid="webdav-username-input"]')!.value)
        .toBe('alice@example.com');
      expect(dialog.querySelector<HTMLInputElement>('[data-testid="webdav-remote-dir-input"]')!.value)
        .toBe('DotMarkSync');
      expect(passwordInput.value).toBe('my-real-local-password');

      // Paste panel collapses on success and shows summary.
      expect(dialog.querySelector('[data-testid="remote-ai-paste-panel"]')).toBeNull();
      const feedbackText = dialog.querySelector('[data-testid="remote-ai-helper-feedback"]')?.textContent ?? '';
      expect(feedbackText).toContain('Server URL');
      expect(feedbackText).toContain('not saved yet');

      // Verify NO auto-save occurred.
      const savedConfig = await getRemoteSyncConfig();
      expect(savedConfig.activeProvider).toBeNull();
      expect(savedConfig.webdav.endpoint).toBe('');
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('tracks active Git platform for prompt copy, auto-fills Gitea fields, and reports required local token', async () => {
    const { document, window, clipboardWriteText } = setupDom();
    const root = createRoot(document.getElementById('root')!);

    try {
      await act(async () => root.render(createElement(SettingsProjectBoards, { locale: 'zh-CN' })));
      const dialog = await openRemoteTab(document, 'zh-CN', 'Git');

      // Expand details and switch to GitLab, then copy prompt
      await act(async () => dialog.querySelector<HTMLButtonElement>('[data-testid="remote-sync-details-toggle"]')!.click());
      const gitlabBtn = dialog.querySelector<HTMLButtonElement>('[data-testid="git-platform-select"] button[value="gitlab"]')!;
      await act(async () => gitlabBtn.click());

      await act(async () => dialog.querySelector<HTMLButtonElement>('[data-testid="remote-ai-copy-prompt-btn"]')!.click());
      expect(clipboardWriteText).toHaveBeenCalledWith(buildRemoteSyncAiPrompt('gitlab', 'zh-CN'));

      // Paste a Gitea AI config and verify form switches platform and fills all fields cleanly
      await act(async () => dialog.querySelector<HTMLButtonElement>('[data-testid="remote-ai-paste-toggle-btn"]')!.click());
      const pasteInput = dialog.querySelector<HTMLTextAreaElement>('[data-testid="remote-ai-paste-input"]')!;
      await setControlValue(window, pasteInput, [
        '```dotmark-sync-config',
        '{',
        '  "provider": "git",',
        '  "platform": "gitea",',
        '  "apiBaseUrl": "https://git.local.example/api/v1",',
        '  "owner": "steven",',
        '  "repo": "dotmark-sync",',
        '  "branch": "main",',
        '  "remotePath": "sync-data",',
        '  "token": "<YOUR_TOKEN>"',
        '}',
        '```',
      ].join('\n'));
      await act(async () => dialog.querySelector<HTMLButtonElement>('[data-testid="remote-ai-apply-btn"]')!.click());

      expect(dialog.querySelector<HTMLButtonElement>('[data-testid="git-platform-select"] button[value="gitea"]')?.getAttribute('aria-pressed'))
        .toBe('true');
      expect(dialog.querySelector<HTMLInputElement>('[data-testid="git-api-base-url-input"]')!.value)
        .toBe('https://git.local.example/api/v1');
      expect(dialog.querySelector<HTMLInputElement>('[data-testid="git-owner-input"]')!.value).toBe('steven');
      expect(dialog.querySelector<HTMLInputElement>('[data-testid="git-repo-input"]')!.value).toBe('dotmark-sync');
      expect(dialog.querySelector<HTMLInputElement>('[data-testid="git-branch-input"]')!.value).toBe('main');
      expect(dialog.querySelector<HTMLInputElement>('[data-testid="git-path-prefix-input"]')!.value).toBe('sync-data');
      expect(dialog.querySelector<HTMLInputElement>('[data-testid="git-token-input"]')!.value).toBe('');

      const feedbackText = dialog.querySelector('[data-testid="remote-ai-helper-feedback"]')?.textContent ?? '';
      expect(feedbackText).toContain('访问令牌（PAT）');
      expect(feedbackText).toContain('尚未保存');
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('shows manual prompt fallback when clipboard is unavailable and preserves saved secrets on paste', async () => {
    await saveWebDavConfig({
      endpoint: 'https://old.example.com/dav',
      username: 'olduser',
      password: 'saved-real-password',
      remoteDir: 'DotMark',
      scope: {
        syncBoard: true,
        syncBookmarks: false,
        excludePrivateFolders: false,
        e2eeEnabled: false,
        autoSync: true,
      },
    });

    const { document, window } = setupDom({ clipboardWriteText: null });
    const root = createRoot(document.getElementById('root')!);

    try {
      await act(async () => root.render(createElement(SettingsProjectBoards, { locale: 'en' })));
      const dialog = await openRemoteTab(document, 'en', 'WebDAV');
      await act(async () => dialog.querySelector<HTMLButtonElement>('[data-testid="remote-sync-details-toggle"]')!.click());

      await act(async () => dialog.querySelector<HTMLButtonElement>('[data-testid="remote-ai-copy-prompt-btn"]')!.click());
      const fallback = dialog.querySelector<HTMLTextAreaElement>('[data-testid="remote-ai-prompt-fallback"]')!;
      expect(fallback).not.toBeNull();
      const expectedPrompt = buildRemoteSyncAiPrompt('webdav', 'en', {
        endpoint: 'https://old.example.com/dav',
        username: 'olduser',
        remotePath: 'DotMark',
      });
      expect(fallback.value || fallback.defaultValue).toBe(expectedPrompt);
      expect(fallback.value || fallback.defaultValue).not.toContain('saved-real-password');

      // Paste invalid provider config -> shows error and keeps panel open
      await act(async () => dialog.querySelector<HTMLButtonElement>('[data-testid="remote-ai-paste-toggle-btn"]')!.click());
      const pasteInput = dialog.querySelector<HTMLTextAreaElement>('[data-testid="remote-ai-paste-input"]')!;
      await setControlValue(window, pasteInput, '{"provider":"git","platform":"github","owner":"a","repo":"b"}');
      await act(async () => dialog.querySelector<HTMLButtonElement>('[data-testid="remote-ai-apply-btn"]')!.click());

      expect(dialog.querySelector('[data-testid="remote-ai-paste-panel"]')).not.toBeNull();
      expect(dialog.querySelector('[data-testid="remote-ai-helper-feedback"]')?.getAttribute('role')).toBe('alert');
      expect(dialog.querySelector<HTMLInputElement>('[data-testid="webdav-endpoint-input"]')!.value)
        .toBe('https://old.example.com/dav');

      // Paste same-origin WebDAV update with a different real-looking password -> since saved password exists for this origin, password input stays empty (preserving saved secret)
      await setControlValue(window, pasteInput, JSON.stringify({
        provider: 'webdav',
        endpoint: 'https://old.example.com/dav/v2',
        username: 'newuser',
        password: 'some-pasted-password-123',
      }));
      await act(async () => dialog.querySelector<HTMLButtonElement>('[data-testid="remote-ai-apply-btn"]')!.click());

      expect(dialog.querySelector<HTMLInputElement>('[data-testid="webdav-endpoint-input"]')!.value)
        .toBe('https://old.example.com/dav/v2');
      expect(dialog.querySelector<HTMLInputElement>('[data-testid="webdav-password-input"]')!.value).toBe('');
      const feedback = dialog.querySelector('[data-testid="remote-ai-helper-feedback"]')?.textContent ?? '';
      expect(feedback).not.toContain('Password / App password');
    } finally {
      await act(async () => root.unmount());
    }
  });
});
