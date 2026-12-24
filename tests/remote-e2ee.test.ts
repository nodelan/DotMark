import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { db } from '../src/core/db/database';
import {
  clearAiSecret, clearRemoteSyncSecret, createProject, exportLibraryData,
  getAiSecret, getRemoteSyncSecret, saveAiSecret, savePageWithNote, saveRemoteSyncSecret,
} from '../src/core/db/library';
import type { GitLocalSecret, WebDavLocalSecret } from '../src/core/db/types';
import {
  decodeUtf8Base64, decryptRemotePayload, E2EE_FORMAT, E2EE_ITERATIONS, E2EE_VERSION,
  encodeUtf8Base64, encryptRemotePayload, isEncryptedRemotePayload,
} from '../src/core/sync/e2ee';
import type { RemoteEncryptedEnvelope } from '../src/core/sync/remote-types';

afterEach(async () => {
  await Promise.all([
    db.projects.clear(),
    db.boardGroups.clear(),
    db.items.clear(),
    db.notes.clear(),
    db.settings.clear(),
    db.localHandles.clear(),
    db.localSecrets.clear(),
    db.diagnostics.clear(),
  ]);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('remote sync E2EE (Web Crypto AES-256-GCM + PBKDF2-SHA256)', () => {
  it('round-trips UTF-8 base64 helpers with ASCII, CJK, and emoji', () => {
    const sample = 'Hello DotMark! 中文書籤・日本語・Español 🚀🔐✨';
    const encoded = encodeUtf8Base64(sample);
    expect(decodeUtf8Base64(encoded)).toBe(sample);
    // Tolerates embedded newlines/whitespace (e.g. Git API base64 lines)
    expect(decodeUtf8Base64(`${encoded.slice(0, 10)}\n  ${encoded.slice(10)}`)).toBe(sample);
  });

  it('encrypts and decrypts ASCII, Chinese, emoji, empty string, and large JSON payloads', async () => {
    const passphrase = 'correct horse 🔋 battery staple 中文密码';

    // Default iteration count envelope verification
    const simplePlaintext = 'Hello DotMark sync!';
    const simpleEncrypted = await encryptRemotePayload(simplePlaintext, passphrase);
    expect(isEncryptedRemotePayload(simpleEncrypted)).toBe(true);
    const parsedEnvelope = JSON.parse(simpleEncrypted) as RemoteEncryptedEnvelope;
    expect(parsedEnvelope).toMatchObject({
      format: E2EE_FORMAT,
      version: E2EE_VERSION,
      alg: 'AES-256-GCM',
      kdf: 'PBKDF2-SHA256',
      iterations: E2EE_ITERATIONS,
    });
    expect(await decryptRemotePayload(simpleEncrypted, passphrase)).toBe(simplePlaintext);

    // Multilingual + emoji + special characters
    const multilingual = JSON.stringify({
      title: '中文标题 / 日本語タイトル / Título en español 🚀🔐',
      note: 'Line 1\nLine 2\t"quoted" — café naïve 👨‍👩‍👧‍👦',
    });
    const encMulti = await encryptRemotePayload(multilingual, passphrase, { iterations: 10_000 });
    expect(await decryptRemotePayload(encMulti, passphrase)).toBe(multilingual);

    // Empty plaintext still encrypts cleanly (GCM tag is 16 bytes)
    const encEmpty = await encryptRemotePayload('', passphrase, { iterations: 10_000 });
    expect(await decryptRemotePayload(encEmpty, passphrase)).toBe('');

    // Large JSON payload (~120 KB) verifies chunked base64 without call-stack overflow
    const largePayload = JSON.stringify({
      schemaVersion: 1,
      items: Array.from({ length: 600 }, (_, i) => ({
        id: `item-${i}`,
        title: `文章标题 #${i} — Deep Dive into Sync Engines 📚`,
        url: `https://example.com/articles/${i}?ref=dotmark`,
        summary: 'A'.repeat(120),
      })),
    });
    expect(largePayload.length).toBeGreaterThan(100_000);
    const encLarge = await encryptRemotePayload(largePayload, passphrase, { iterations: 10_000 });
    expect(await decryptRemotePayload(encLarge, passphrase)).toBe(largePayload);
  });

  it('produces unique random salt and IV on every encryption of identical plaintext', async () => {
    const plaintext = '{"same":"payload"}';
    const passphrase = 'same-passphrase';
    const encA = JSON.parse(await encryptRemotePayload(plaintext, passphrase, { iterations: 10_000 })) as RemoteEncryptedEnvelope;
    const encB = JSON.parse(await encryptRemotePayload(plaintext, passphrase, { iterations: 10_000 })) as RemoteEncryptedEnvelope;

    expect(encA.salt).not.toBe(encB.salt);
    expect(encA.iv).not.toBe(encB.iv);
    expect(encA.ct).not.toBe(encB.ct);
    expect(await decryptRemotePayload(JSON.stringify(encA), passphrase)).toBe(plaintext);
    expect(await decryptRemotePayload(JSON.stringify(encB), passphrase)).toBe(plaintext);
  });

  it('accurately detects encrypted vs plaintext payloads with isEncryptedRemotePayload', async () => {
    const encrypted = await encryptRemotePayload('{"ok":true}', 'pass123', { iterations: 10_000 });
    expect(isEncryptedRemotePayload(encrypted)).toBe(true);
    expect(isEncryptedRemotePayload(`  \n${encrypted}\n  `)).toBe(true);

    expect(isEncryptedRemotePayload('{"schemaVersion":1,"projects":[]}')).toBe(false);
    expect(isEncryptedRemotePayload('{"format":"dotmark-export","version":3}')).toBe(false);
    expect(isEncryptedRemotePayload('[]')).toBe(false);
    expect(isEncryptedRemotePayload('not-json')).toBe(false);
    expect(isEncryptedRemotePayload('')).toBe(false);
  });

  it('throws specific error codes for wrong passphrase, missing passphrase, tampered ciphertext, and invalid envelopes', async () => {
    const encrypted = await encryptRemotePayload('secret-board-data', 'right-passphrase', { iterations: 10_000 });

    // Empty / whitespace passphrase
    await expect(encryptRemotePayload('hello', '')).rejects.toThrow('E2EE_PASSPHRASE_REQUIRED');
    await expect(encryptRemotePayload('hello', '   ')).rejects.toThrow('E2EE_PASSPHRASE_REQUIRED');
    await expect(decryptRemotePayload(encrypted, '')).rejects.toThrow('E2EE_PASSPHRASE_REQUIRED');
    await expect(decryptRemotePayload(encrypted, '   ')).rejects.toThrow('E2EE_PASSPHRASE_REQUIRED');

    // Wrong passphrase
    await expect(decryptRemotePayload(encrypted, 'wrong-passphrase')).rejects.toThrow('E2EE_DECRYPT_FAILED');

    // Tampered ciphertext
    const env = JSON.parse(encrypted) as RemoteEncryptedEnvelope;
    const ctChars = env.ct.split('');
    ctChars[0] = ctChars[0] === 'A' ? 'B' : 'A';
    const tamperedCt = JSON.stringify({ ...env, ct: ctChars.join('') });
    await expect(decryptRemotePayload(tamperedCt, 'right-passphrase')).rejects.toThrow('E2EE_DECRYPT_FAILED');

    // Tampered IV
    const ivChars = env.iv.split('');
    ivChars[0] = ivChars[0] === 'A' ? 'B' : 'A';
    const tamperedIv = JSON.stringify({ ...env, iv: ivChars.join('') });
    await expect(decryptRemotePayload(tamperedIv, 'right-passphrase')).rejects.toThrow('E2EE_DECRYPT_FAILED');

    // Invalid envelopes & DoS iteration bounds
    await expect(decryptRemotePayload('not-json', 'right-passphrase')).rejects.toThrow('E2EE_INVALID_ENVELOPE');
    await expect(decryptRemotePayload(JSON.stringify({ ...env, format: 'other' }), 'right-passphrase')).rejects.toThrow('E2EE_INVALID_ENVELOPE');
    await expect(decryptRemotePayload(JSON.stringify({ ...env, version: 2 }), 'right-passphrase')).rejects.toThrow('E2EE_INVALID_ENVELOPE');
    await expect(decryptRemotePayload(JSON.stringify({ ...env, alg: 'AES-128-CBC' }), 'right-passphrase')).rejects.toThrow('E2EE_INVALID_ENVELOPE');
    await expect(decryptRemotePayload(JSON.stringify({ ...env, iterations: 9_999 }), 'right-passphrase')).rejects.toThrow('E2EE_INVALID_ENVELOPE');
    await expect(decryptRemotePayload(JSON.stringify({ ...env, iterations: 2_000_001 }), 'right-passphrase')).rejects.toThrow('E2EE_INVALID_ENVELOPE');
    await expect(decryptRemotePayload(JSON.stringify({ ...env, iterations: 10_000.5 }), 'right-passphrase')).rejects.toThrow('E2EE_INVALID_ENVELOPE');
    await expect(decryptRemotePayload(JSON.stringify({ ...env, iv: encodeUtf8Base64('short') }), 'right-passphrase')).rejects.toThrow('E2EE_INVALID_ENVELOPE');
    await expect(decryptRemotePayload(JSON.stringify({ ...env, ct: '!!!invalid-base64!!!' }), 'right-passphrase')).rejects.toThrow('E2EE_INVALID_ENVELOPE');
    await expect(encryptRemotePayload('hello', 'right-passphrase', { iterations: 500 })).rejects.toThrow('E2EE_INVALID_ENVELOPE');
    await expect(encryptRemotePayload('hello', 'right-passphrase', { iterations: 5_000_000 })).rejects.toThrow('E2EE_INVALID_ENVELOPE');

    // Unsupported Web Crypto environment
    vi.stubGlobal('crypto', undefined);
    await expect(encryptRemotePayload('hello', 'right-passphrase', { iterations: 10_000 })).rejects.toThrow('E2EE_UNSUPPORTED');
    await expect(decryptRemotePayload(encrypted, 'right-passphrase')).rejects.toThrow('E2EE_UNSUPPORTED');
  });
});

describe('localSecrets remote sync CRUD & export isolation', () => {
  it('stores, narrows, updates, and clears WebDAV & Git secrets independently of AI secret', async () => {
    expect(await getAiSecret()).toBeUndefined();
    expect(await getRemoteSyncSecret('sync-webdav')).toBeUndefined();
    expect(await getRemoteSyncSecret('sync-git')).toBeUndefined();

    const webdavSecret: WebDavLocalSecret = {
      id: 'sync-webdav',
      endpoint: 'https://dav.example.com/dav',
      username: 'alice@example.com',
      password: 'app-password-webdav-secret',
      remoteDir: 'DotMark',
      e2eePassphrase: 'e2ee-webdav-passphrase',
    };
    const gitSecret: GitLocalSecret = {
      id: 'sync-git',
      provider: 'github',
      apiBaseUrl: 'https://api.github.com',
      owner: 'alice',
      repo: 'dotmark-sync-private',
      branch: 'main',
      pathPrefix: 'dotmark',
      token: 'github_pat_super_secret_token',
      e2eePassphrase: 'e2ee-git-passphrase',
    };

    await saveAiSecret({
      provider: 'openai',
      apiKey: 'sk-ai-secret-key',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
    });
    await saveRemoteSyncSecret(webdavSecret);
    await saveRemoteSyncSecret(gitSecret);

    // Narrowed lookups return exact records
    const loadedAi = await getAiSecret();
    const loadedWebDav = await getRemoteSyncSecret('sync-webdav');
    const loadedGit = await getRemoteSyncSecret('sync-git');

    expect(loadedAi).toEqual({
      id: 'ai',
      provider: 'openai',
      apiKey: 'sk-ai-secret-key',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
    });
    expect(loadedWebDav).toEqual(webdavSecret);
    expect(loadedGit).toEqual(gitSecret);

    // saveAiSecret also accepts full AiLocalSecret (with id: 'ai')
    await saveAiSecret({
      id: 'ai',
      provider: 'anthropic',
      apiKey: 'sk-ant-secret-key',
      baseUrl: 'https://api.anthropic.com/v1',
      model: 'claude-3-5-haiku-latest',
    });
    expect((await getAiSecret())?.provider).toBe('anthropic');

    // Export never leaks any localSecrets (AI, WebDAV, Git, or E2EE passphrases)
    const project = await createProject('Research');
    await savePageWithNote({
      url: 'https://example.com/paper',
      title: 'Paper',
      summary: 'Notes on sync',
      siteName: 'example.com',
      coverUrl: '',
      faviconUrl: '',
    }, { handwrittenMd: 'Private note text', displayMode: 'text' }, project.id);

    const exported = await exportLibraryData();
    const exportedJson = JSON.stringify(exported);
    expect(exportedJson).not.toContain('sk-ant-secret-key');
    expect(exportedJson).not.toContain('app-password-webdav-secret');
    expect(exportedJson).not.toContain('e2ee-webdav-passphrase');
    expect(exportedJson).not.toContain('github_pat_super_secret_token');
    expect(exportedJson).not.toContain('e2ee-git-passphrase');

    // Clearing one secret does not affect the others
    await clearRemoteSyncSecret('sync-webdav');
    expect(await getRemoteSyncSecret('sync-webdav')).toBeUndefined();
    expect(await getRemoteSyncSecret('sync-git')).toEqual(gitSecret);
    expect((await getAiSecret())?.apiKey).toBe('sk-ant-secret-key');

    await clearAiSecret();
    expect(await getAiSecret()).toBeUndefined();
    expect(await getRemoteSyncSecret('sync-git')).toEqual(gitSecret);

    await clearRemoteSyncSecret('sync-git');
    expect(await getRemoteSyncSecret('sync-git')).toBeUndefined();
  });
});
