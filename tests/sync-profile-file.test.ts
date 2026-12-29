import { describe, expect, it } from 'vitest';
import type { Language } from '../src/core/db/types';
import {
  buildPortableRemoteSyncConfigBlock,
  buildRemoteSyncAiPrompt,
} from '../src/core/sync/ai-setup-prompt';
import {
  buildSyncProfileFilename,
  buildSyncProfileLabel,
  decryptSyncProfileFile,
  inspectSyncProfileInput,
  serializeSyncProfileFile,
  SYNC_PROFILE_FILE_FORMAT,
  SYNC_PROFILE_FILE_VERSION,
  type SyncProfileFileEnvelope,
  type SyncProfileGitPayload,
  type SyncProfileWebDavPayload,
} from '../src/core/sync/sync-profile-file';

const FAST_ITERATIONS = 10_000;

const SAMPLE_GITHUB_PAYLOAD: SyncProfileGitPayload = {
  provider: 'git',
  platform: 'github',
  apiBaseUrl: 'https://api.github.com/',
  owner: 'nodelan',
  repo: 'dotmark-sync',
  branch: 'main',
  pathPrefix: '/dotmark/v1/',
  token: 'github_pat_11AAbbCCddEEff22334455',
  e2eeEnabled: true,
  e2eePassphrase: 'Correct-Horse-Battery-99!',
  scope: {
    syncBoard: true,
    syncBookmarks: true,
    excludePrivateFolders: true,
    e2eeEnabled: true,
    autoSync: false,
  },
};

const SAMPLE_WEBDAV_PAYLOAD: SyncProfileWebDavPayload = {
  provider: 'webdav',
  endpoint: 'https://dav.example.com/remote.php/dav/files/alice/',
  username: 'alice@example.com',
  remoteDir: '/DotMark/Sync/',
  password: 'app-pass-7f3d9a1c',
  e2eeEnabled: true,
  e2eePassphrase: 'VaultPassphrase!2026',
  scope: {
    syncBoard: true,
    syncBookmarks: true,
    excludePrivateFolders: false,
    e2eeEnabled: true,
    autoSync: true,
  },
};

describe('buildSyncProfileLabel & buildSyncProfileFilename', () => {
  it('builds readable labels for GitHub, Gitea, GitLab, and WebDAV', () => {
    expect(buildSyncProfileLabel(SAMPLE_GITHUB_PAYLOAD)).toBe('GitHub · nodelan/dotmark-sync');
    expect(buildSyncProfileLabel({
      ...SAMPLE_GITHUB_PAYLOAD,
      platform: 'gitea',
      apiBaseUrl: 'https://git.home.local/api/v1',
    })).toBe('Gitea · nodelan/dotmark-sync');
    expect(buildSyncProfileLabel({
      ...SAMPLE_GITHUB_PAYLOAD,
      platform: 'gitlab',
      apiBaseUrl: 'https://gitlab.com/api/v4',
      owner: 'team/sub',
    })).toBe('GitLab · team/sub/dotmark-sync');
    expect(buildSyncProfileLabel(SAMPLE_WEBDAV_PAYLOAD)).toBe('WebDAV · dav.example.com/DotMark/Sync');
    expect(buildSyncProfileLabel({
      ...SAMPLE_WEBDAV_PAYLOAD,
      remoteDir: '',
    })).toBe('WebDAV · dav.example.com');
  });

  it('formats recovery filenames with explicit or default date stamps', () => {
    expect(buildSyncProfileFilename('git', '2026-05-01')).toBe('dotmark-git-sync-profile-2026-05-01.dotmark-sync.json');
    expect(buildSyncProfileFilename('webdav', '2026-05-01')).toBe('dotmark-webdav-sync-profile-2026-05-01.dotmark-sync.json');
    expect(buildSyncProfileFilename('git')).toMatch(/^dotmark-git-sync-profile-\d{4}-\d{2}-\d{2}\.dotmark-sync\.json$/);
  });
});

describe('sync-profile-file plaintext round-trip', () => {
  it('round-trips GitHub, Gitea, and GitLab profiles preserving scope, E2EE passphrase, and secrets', async () => {
    const platforms: Array<{ platform: 'github' | 'gitea' | 'gitlab'; apiBaseUrl: string; expectedBase: string }> = [
      { platform: 'github', apiBaseUrl: 'https://api.github.com/', expectedBase: 'https://api.github.com' },
      { platform: 'gitea', apiBaseUrl: 'https://git.local.example/api/v1/', expectedBase: 'https://git.local.example/api/v1' },
      { platform: 'gitlab', apiBaseUrl: 'https://gitlab.com/api/v4/', expectedBase: 'https://gitlab.com/api/v4' },
    ];

    for (const item of platforms) {
      const serialized = await serializeSyncProfileFile({
        ...SAMPLE_GITHUB_PAYLOAD,
        platform: item.platform,
        apiBaseUrl: item.apiBaseUrl,
      }, { exportedAt: 1_700_000_000_000 });

      const parsedRaw = JSON.parse(serialized) as SyncProfileFileEnvelope;
      expect(parsedRaw.format).toBe(SYNC_PROFILE_FILE_FORMAT);
      expect(parsedRaw.version).toBe(SYNC_PROFILE_FILE_VERSION);
      expect(parsedRaw.encrypted).toBe(false);
      expect(parsedRaw.provider).toBe('git');
      expect(parsedRaw.exportedAt).toBe(1_700_000_000_000);

      const inspected = inspectSyncProfileInput(serialized);
      expect(inspected.ok).toBe(true);
      if (!inspected.ok || inspected.kind !== 'plain') {
        throw new Error('Expected plain profile result');
      }
      expect(inspected.exportedAt).toBe(1_700_000_000_000);
      expect(inspected.payload).toEqual({
        provider: 'git',
        platform: item.platform,
        apiBaseUrl: item.expectedBase,
        owner: 'nodelan',
        repo: 'dotmark-sync',
        branch: 'main',
        pathPrefix: 'dotmark/v1',
        token: 'github_pat_11AAbbCCddEEff22334455',
        e2eeEnabled: true,
        e2eePassphrase: 'Correct-Horse-Battery-99!',
        scope: {
          syncBoard: true,
          syncBookmarks: true,
          excludePrivateFolders: true,
          e2eeEnabled: true,
          autoSync: false,
        },
      });
    }
  });

  it('round-trips WebDAV profiles and strips e2eePassphrase when e2eeEnabled is false', async () => {
    const serialized = await serializeSyncProfileFile(SAMPLE_WEBDAV_PAYLOAD);
    const inspected = inspectSyncProfileInput(serialized);
    expect(inspected.ok).toBe(true);
    if (!inspected.ok || inspected.kind !== 'plain') {
      throw new Error('Expected plain WebDAV profile');
    }
    expect(inspected.label).toBe('WebDAV · dav.example.com/DotMark/Sync');
    expect(inspected.payload).toEqual({
      provider: 'webdav',
      endpoint: 'https://dav.example.com/remote.php/dav/files/alice',
      username: 'alice@example.com',
      remoteDir: 'DotMark/Sync',
      password: 'app-pass-7f3d9a1c',
      e2eeEnabled: true,
      e2eePassphrase: 'VaultPassphrase!2026',
      scope: {
        syncBoard: true,
        syncBookmarks: true,
        excludePrivateFolders: false,
        e2eeEnabled: true,
        autoSync: true,
      },
    });

    const plainNoE2ee = await serializeSyncProfileFile({
      ...SAMPLE_WEBDAV_PAYLOAD,
      e2eeEnabled: false,
      e2eePassphrase: 'should-not-be-serialized',
      scope: {
        syncBoard: true,
        syncBookmarks: false,
        excludePrivateFolders: false,
        e2eeEnabled: true,
        autoSync: true,
      },
    });
    expect(plainNoE2ee).not.toContain('should-not-be-serialized');
    const inspectedNoE2ee = inspectSyncProfileInput(plainNoE2ee);
    expect(inspectedNoE2ee.ok).toBe(true);
    if (!inspectedNoE2ee.ok || inspectedNoE2ee.kind !== 'plain') {
      throw new Error('Expected plain WebDAV profile');
    }
    expect(inspectedNoE2ee.payload.e2eeEnabled).toBe(false);
    expect(inspectedNoE2ee.payload.scope.e2eeEnabled).toBe(false);
    expect(inspectedNoE2ee.payload.e2eePassphrase).toBeUndefined();
  });

  it('fills missing scope booleans with safe defaults when inspecting manually edited plain profiles', () => {
    const raw = JSON.stringify({
      format: SYNC_PROFILE_FILE_FORMAT,
      version: SYNC_PROFILE_FILE_VERSION,
      encrypted: false,
      provider: 'git',
      label: 'GitHub · nodelan/dotmark-sync',
      exportedAt: 1_700_000_000_000,
      config: {
        provider: 'git',
        platform: 'github',
        owner: 'nodelan',
        repo: 'dotmark-sync',
        token: 'github_pat_11AAbbCCddEEff22334455',
        e2eeEnabled: false,
      },
    });
    const inspected = inspectSyncProfileInput(raw);
    expect(inspected.ok).toBe(true);
    if (!inspected.ok || inspected.kind !== 'plain' || inspected.payload.provider !== 'git') {
      throw new Error('Expected plain git profile');
    }
    expect(inspected.payload.apiBaseUrl).toBe('https://api.github.com');
    expect(inspected.payload.branch).toBe('main');
    expect(inspected.payload.pathPrefix).toBe('dotmark');
    expect(inspected.payload.scope).toEqual({
      syncBoard: true,
      syncBookmarks: false,
      excludePrivateFolders: false,
      e2eeEnabled: false,
      autoSync: true,
    });
  });
});

describe('sync-profile-file encrypted round-trip', () => {
  it('encrypts with AES-256-GCM, hides secrets in output, inspects as encrypted, and decrypts cleanly', async () => {
    const encrypted = await serializeSyncProfileFile(SAMPLE_GITHUB_PAYLOAD, {
      passphrase: 'Recovery-Passphrase#42',
      iterations: FAST_ITERATIONS,
      exportedAt: 1_710_000_000_000,
    });

    expect(encrypted).not.toContain(SAMPLE_GITHUB_PAYLOAD.token);
    expect(encrypted).not.toContain(SAMPLE_GITHUB_PAYLOAD.e2eePassphrase!);

    const inspected = inspectSyncProfileInput(encrypted);
    expect(inspected).toEqual({
      ok: true,
      kind: 'encrypted',
      provider: 'git',
      label: 'GitHub · nodelan/dotmark-sync',
      exportedAt: 1_710_000_000_000,
    });

    const emptyPass = await decryptSyncProfileFile(encrypted, '   ');
    expect(emptyPass).toEqual({ ok: false, error: 'PASSPHRASE_REQUIRED' });

    const wrongPass = await decryptSyncProfileFile(encrypted, 'Wrong-Passphrase');
    expect(wrongPass).toEqual({ ok: false, error: 'DECRYPT_FAILED' });

    const decrypted = await decryptSyncProfileFile(encrypted, 'Recovery-Passphrase#42');
    expect(decrypted.ok).toBe(true);
    if (!decrypted.ok) throw new Error('Expected successful decryption');
    expect(decrypted.payload).toEqual({
      provider: 'git',
      platform: 'github',
      apiBaseUrl: 'https://api.github.com',
      owner: 'nodelan',
      repo: 'dotmark-sync',
      branch: 'main',
      pathPrefix: 'dotmark/v1',
      token: 'github_pat_11AAbbCCddEEff22334455',
      e2eeEnabled: true,
      e2eePassphrase: 'Correct-Horse-Battery-99!',
      scope: SAMPLE_GITHUB_PAYLOAD.scope,
    });
  });

  it('encrypts and decrypts WebDAV profiles and rejects tampered ciphertexts', async () => {
    const encrypted = await serializeSyncProfileFile(SAMPLE_WEBDAV_PAYLOAD, {
      passphrase: 'WebDav-Recovery-Key!',
      iterations: FAST_ITERATIONS,
    });

    expect(encrypted).not.toContain(SAMPLE_WEBDAV_PAYLOAD.password!);
    expect(encrypted).not.toContain(SAMPLE_WEBDAV_PAYLOAD.e2eePassphrase!);

    const parsed = JSON.parse(encrypted) as SyncProfileFileEnvelope;
    expect(parsed.encrypted).toBe(true);
    expect(parsed.envelope?.format).toBe('dotmark-e2ee');

    // Tamper with ciphertext
    const tamperedEnvelope = {
      ...parsed,
      envelope: {
        ...parsed.envelope!,
        ct: `${parsed.envelope!.ct.slice(0, -4)}AAAA`,
      },
    };
    const tamperedRaw = JSON.stringify(tamperedEnvelope);
    const tamperedInspect = inspectSyncProfileInput(tamperedRaw);
    expect(tamperedInspect.ok).toBe(true);
    const tamperedDecrypt = await decryptSyncProfileFile(tamperedRaw, 'WebDav-Recovery-Key!');
    expect(tamperedDecrypt).toEqual({ ok: false, error: 'DECRYPT_FAILED' });

    // Valid decrypt succeeds
    const validDecrypt = await decryptSyncProfileFile(encrypted, 'WebDav-Recovery-Key!');
    expect(validDecrypt.ok).toBe(true);
    if (!validDecrypt.ok || validDecrypt.payload.provider !== 'webdav') {
      throw new Error('Expected decrypted WebDAV payload');
    }
    expect(validDecrypt.payload.password).toBe('app-pass-7f3d9a1c');
    expect(validDecrypt.payload.e2eePassphrase).toBe('VaultPassphrase!2026');
  });

  it('treats whitespace-only passphrase in serializeSyncProfileFile as unencrypted plaintext', async () => {
    const serialized = await serializeSyncProfileFile(SAMPLE_WEBDAV_PAYLOAD, { passphrase: '   ' });
    const inspected = inspectSyncProfileInput(serialized);
    expect(inspected.ok).toBe(true);
    if (!inspected.ok) throw new Error('Expected ok');
    expect(inspected.kind).toBe('plain');
  });
});

describe('sync-profile-file legacy text auto-detection', () => {
  it('auto-detects fenced dotmark-sync-config blocks for both Git and WebDAV regardless of preferredProvider', () => {
    const gitBlock = buildPortableRemoteSyncConfigBlock({
      provider: 'git',
      platform: 'github',
      apiBaseUrl: 'https://api.github.com',
      owner: 'nodelan',
      repo: 'dotmark-sync',
      branch: 'main',
      remotePath: 'dotmark',
      token: 'github_pat_11AAbbCCddEEff22334455',
      e2eeEnabled: true,
      e2eePassphrase: 'E2eeSecret!1',
    });
    const webdavBlock = buildPortableRemoteSyncConfigBlock({
      provider: 'webdav',
      endpoint: 'https://dav.example.com/dav/',
      username: 'alice',
      remotePath: 'DotMark',
      password: 'app-pass-7f3d9a1c',
      e2eeEnabled: false,
    });

    const gitWithWebDavPref = inspectSyncProfileInput(gitBlock, 'webdav');
    expect(gitWithWebDavPref.ok).toBe(true);
    if (!gitWithWebDavPref.ok || gitWithWebDavPref.kind !== 'legacy-text') {
      throw new Error('Expected legacy-text git result');
    }
    expect(gitWithWebDavPref.provider).toBe('git');
    expect(gitWithWebDavPref.parsed.git?.owner).toBe('nodelan');
    expect(gitWithWebDavPref.parsed.git?.token).toBe('github_pat_11AAbbCCddEEff22334455');

    const webdavWithGitPref = inspectSyncProfileInput(webdavBlock, 'git');
    expect(webdavWithGitPref.ok).toBe(true);
    if (!webdavWithGitPref.ok || webdavWithGitPref.kind !== 'legacy-text') {
      throw new Error('Expected legacy-text webdav result');
    }
    expect(webdavWithGitPref.provider).toBe('webdav');
    expect(webdavWithGitPref.parsed.webdav?.endpoint).toBe('https://dav.example.com/dav');
    expect(webdavWithGitPref.parsed.webdav?.password).toBe('app-pass-7f3d9a1c');

    const webdavDefaultPref = inspectSyncProfileInput(webdavBlock);
    expect(webdavDefaultPref.ok).toBe(true);
    if (!webdavDefaultPref.ok || webdavDefaultPref.kind !== 'legacy-text') {
      throw new Error('Expected legacy-text webdav result');
    }
    expect(webdavDefaultPref.provider).toBe('webdav');
  });
});

describe('sync-profile-file error handling', () => {
  it('handles empty input, invalid JSON, unsupported version, malformed envelopes, incomplete configs, and invalid URLs', async () => {
    expect(inspectSyncProfileInput('')).toEqual({ ok: false, error: 'EMPTY_INPUT' });
    expect(inspectSyncProfileInput('   \n\t  ')).toEqual({ ok: false, error: 'EMPTY_INPUT' });
    expect(inspectSyncProfileInput('{not-valid-json')).toEqual({ ok: false, error: 'INVALID_FORMAT' });
    expect(inspectSyncProfileInput('just some random text')).toEqual({ ok: false, error: 'INVALID_FORMAT' });

    const futureVersion = JSON.stringify({
      format: SYNC_PROFILE_FILE_FORMAT,
      version: 99,
      encrypted: false,
      provider: 'git',
      config: SAMPLE_GITHUB_PAYLOAD,
    });
    expect(inspectSyncProfileInput(futureVersion)).toEqual({ ok: false, error: 'UNSUPPORTED_VERSION' });

    const brokenEncryptedEnvelope = JSON.stringify({
      format: SYNC_PROFILE_FILE_FORMAT,
      version: 1,
      encrypted: true,
      provider: 'git',
      label: 'GitHub · nodelan/dotmark-sync',
      exportedAt: Date.now(),
      envelope: { format: 'dotmark-e2ee' },
    });
    expect(inspectSyncProfileInput(brokenEncryptedEnvelope)).toEqual({ ok: false, error: 'INVALID_FORMAT' });
    expect(await decryptSyncProfileFile(brokenEncryptedEnvelope, 'pass')).toEqual({ ok: false, error: 'INVALID_FORMAT' });

    const incompleteGitJson = JSON.stringify({
      format: SYNC_PROFILE_FILE_FORMAT,
      version: 1,
      encrypted: false,
      provider: 'git',
      config: {
        provider: 'git',
        platform: 'github',
        owner: 'nodelan',
        repo: '',
        token: '',
        e2eeEnabled: false,
      },
    });
    expect(inspectSyncProfileInput(incompleteGitJson)).toEqual({ ok: false, error: 'INCOMPLETE_CONFIG' });

    const badUrlProfileJson = JSON.stringify({
      format: SYNC_PROFILE_FILE_FORMAT,
      version: 1,
      encrypted: false,
      provider: 'webdav',
      config: {
        provider: 'webdav',
        endpoint: 'ftp://invalid.example.com/dav',
        username: 'alice',
        remoteDir: 'DotMark',
        e2eeEnabled: false,
      },
    });
    expect(inspectSyncProfileInput(badUrlProfileJson)).toEqual({ ok: false, error: 'INVALID_FORMAT' });

    await expect(
      serializeSyncProfileFile({
        ...SAMPLE_GITHUB_PAYLOAD,
        token: '   ',
      }),
    ).rejects.toThrow('INCOMPLETE_CONFIG');

    await expect(
      serializeSyncProfileFile({
        ...SAMPLE_GITHUB_PAYLOAD,
        owner: '',
      }),
    ).rejects.toThrow('INCOMPLETE_CONFIG');

    await expect(
      serializeSyncProfileFile({
        ...SAMPLE_WEBDAV_PAYLOAD,
        endpoint: '',
      }),
    ).rejects.toThrow('INCOMPLETE_CONFIG');

    await expect(
      serializeSyncProfileFile({
        ...SAMPLE_WEBDAV_PAYLOAD,
        endpoint: 'https://user:pass@dav.example.com/dav',
      }),
    ).rejects.toThrow('INVALID_ENDPOINT');

    await expect(
      serializeSyncProfileFile({
        ...SAMPLE_GITHUB_PAYLOAD,
        platform: 'gitea',
        apiBaseUrl: 'ftp://bad.host/api/v1',
      }),
    ).rejects.toThrow('INVALID_ENDPOINT');
  });

  it('maps E2EE_INVALID_ENVELOPE (out-of-range iterations or malformed base64) to INVALID_FORMAT during decrypt', async () => {
    const encrypted = await serializeSyncProfileFile(SAMPLE_GITHUB_PAYLOAD, {
      passphrase: 'Recovery-Passphrase#42',
      iterations: FAST_ITERATIONS,
    });
    const parsed = JSON.parse(encrypted) as SyncProfileFileEnvelope;

    const outOfRangeIterations = JSON.stringify({
      ...parsed,
      envelope: {
        ...parsed.envelope!,
        iterations: 500,
      },
    });
    expect(await decryptSyncProfileFile(outOfRangeIterations, 'Recovery-Passphrase#42'))
      .toEqual({ ok: false, error: 'INVALID_FORMAT' });

    const malformedBase64 = JSON.stringify({
      ...parsed,
      envelope: {
        ...parsed.envelope!,
        salt: '!!!not-valid-base64!!!',
      },
    });
    expect(await decryptSyncProfileFile(malformedBase64, 'Recovery-Passphrase#42'))
      .toEqual({ ok: false, error: 'INVALID_FORMAT' });
  });
});

describe('AI setup prompt reinstall reuse guidance', () => {
  const locales: readonly Language[] = ['zh-CN', 'zh-TW', 'en', 'ja', 'es'];

  it('prioritizes checking and reusing an existing dotmark-sync repo across all 5 locales for Git providers', () => {
    const reuseKeywords: Record<Language, string> = {
      'zh-CN': '优先检测复用',
      'zh-TW': '優先檢查並沿用',
      en: 'Check & reuse an existing',
      ja: '優先確認・再利用',
      es: 'Comprueba y reutiliza primero',
    };

    for (const locale of locales) {
      for (const provider of ['github', 'gitea', 'gitlab'] as const) {
        const prompt = buildRemoteSyncAiPrompt(provider, locale);
        expect(prompt).toContain(reuseKeywords[locale]);
        expect(prompt).toContain('<owner>/dotmark-sync');
      }
    }
  });
});
