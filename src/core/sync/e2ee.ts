import type { RemoteEncryptedEnvelope } from './remote-types';

export const E2EE_FORMAT = 'dotmark-e2ee' as const;
export const E2EE_VERSION = 1 as const;
export const E2EE_ITERATIONS = 250_000;

const MIN_E2EE_ITERATIONS = 10_000;
const MAX_E2EE_ITERATIONS = 2_000_000;
const SALT_BYTES = 16;
const IV_BYTES = 12;
const GCM_TAG_BYTES = 16;
const BASE64_CHUNK_SIZE = 0x8000;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: true });

function bytesToBase64(bytes: Uint8Array): string {
  const parts: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += BASE64_CHUNK_SIZE) {
    const slice = bytes.subarray(offset, offset + BASE64_CHUNK_SIZE);
    parts.push(String.fromCharCode.apply(null, slice as unknown as number[]));
  }
  return btoa(parts.join(''));
}

function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const cleaned = b64.replace(/\s+/g, '');
  const binary = atob(cleaned);
  const buffer = new ArrayBuffer(binary.length);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function encodeUtf8Base64(text: string): string {
  return bytesToBase64(textEncoder.encode(text));
}

export function decodeUtf8Base64(b64: string): string {
  return textDecoder.decode(base64ToBytes(b64));
}

function requireWebCrypto(): Crypto {
  const cryptoApi = globalThis.crypto;
  if (!cryptoApi?.subtle || typeof cryptoApi.getRandomValues !== 'function') {
    throw new Error('E2EE_UNSUPPORTED');
  }
  return cryptoApi;
}

function assertValidIterations(iterations: number): void {
  if (
    typeof iterations !== 'number'
    || !Number.isInteger(iterations)
    || iterations < MIN_E2EE_ITERATIONS
    || iterations > MAX_E2EE_ITERATIONS
  ) {
    throw new Error('E2EE_INVALID_ENVELOPE');
  }
}

async function deriveAesKey(
  cryptoApi: Crypto,
  passphrase: string,
  salt: Uint8Array<ArrayBuffer>,
  iterations: number,
  usage: 'encrypt' | 'decrypt',
): Promise<CryptoKey> {
  const keyMaterial = await cryptoApi.subtle.importKey(
    'raw',
    textEncoder.encode(passphrase),
    'PBKDF2',
    false,
    ['deriveKey'],
  );
  return cryptoApi.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt,
      iterations,
      hash: 'SHA-256',
    },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    [usage],
  );
}

function validateEnvelopeObject(parsed: unknown): RemoteEncryptedEnvelope {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('E2EE_INVALID_ENVELOPE');
  }
  const obj = parsed as Record<string, unknown>;
  if (
    obj.format !== E2EE_FORMAT
    || obj.version !== E2EE_VERSION
    || obj.alg !== 'AES-256-GCM'
    || obj.kdf !== 'PBKDF2-SHA256'
    || typeof obj.iterations !== 'number'
    || typeof obj.salt !== 'string'
    || !obj.salt
    || typeof obj.iv !== 'string'
    || !obj.iv
    || typeof obj.ct !== 'string'
    || !obj.ct
  ) {
    throw new Error('E2EE_INVALID_ENVELOPE');
  }
  assertValidIterations(obj.iterations);
  return {
    format: E2EE_FORMAT,
    version: E2EE_VERSION,
    alg: 'AES-256-GCM',
    kdf: 'PBKDF2-SHA256',
    iterations: obj.iterations,
    salt: obj.salt,
    iv: obj.iv,
    ct: obj.ct,
  };
}

function parseEnvelope(raw: string): RemoteEncryptedEnvelope {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('E2EE_INVALID_ENVELOPE');
  }
  return validateEnvelopeObject(parsed);
}

export function isEncryptedEnvelopeObject(parsed: unknown): boolean {
  return Boolean(
    parsed
    && typeof parsed === 'object'
    && !Array.isArray(parsed)
    && (parsed as Record<string, unknown>).format === E2EE_FORMAT,
  );
}

export function isEncryptedRemotePayload(raw: string): boolean {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{')) return false;
  try {
    return isEncryptedEnvelopeObject(JSON.parse(trimmed));
  } catch {
    return false;
  }
}

export async function encryptRemotePayload(
  plaintext: string,
  passphrase: string,
  options?: { iterations?: number },
): Promise<string> {
  if (typeof passphrase !== 'string' || !passphrase.trim()) {
    throw new Error('E2EE_PASSPHRASE_REQUIRED');
  }
  const iterations = options?.iterations ?? E2EE_ITERATIONS;
  assertValidIterations(iterations);
  const cryptoApi = requireWebCrypto();

  const salt = new Uint8Array(new ArrayBuffer(SALT_BYTES));
  const iv = new Uint8Array(new ArrayBuffer(IV_BYTES));
  cryptoApi.getRandomValues(salt);
  cryptoApi.getRandomValues(iv);

  const key = await deriveAesKey(cryptoApi, passphrase, salt, iterations, 'encrypt');
  const cipherBuffer = await cryptoApi.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    textEncoder.encode(plaintext),
  );

  const envelope: RemoteEncryptedEnvelope = {
    format: E2EE_FORMAT,
    version: E2EE_VERSION,
    alg: 'AES-256-GCM',
    kdf: 'PBKDF2-SHA256',
    iterations,
    salt: bytesToBase64(salt),
    iv: bytesToBase64(iv),
    ct: bytesToBase64(new Uint8Array(cipherBuffer)),
  };
  return JSON.stringify(envelope);
}

async function decryptValidatedEnvelope(envelope: RemoteEncryptedEnvelope, passphrase: string): Promise<string> {
  let salt: Uint8Array<ArrayBuffer>;
  let iv: Uint8Array<ArrayBuffer>;
  let ct: Uint8Array<ArrayBuffer>;
  try {
    salt = base64ToBytes(envelope.salt);
    iv = base64ToBytes(envelope.iv);
    ct = base64ToBytes(envelope.ct);
  } catch {
    throw new Error('E2EE_INVALID_ENVELOPE');
  }
  if (salt.byteLength < 8 || iv.byteLength !== IV_BYTES || ct.byteLength < GCM_TAG_BYTES) {
    throw new Error('E2EE_INVALID_ENVELOPE');
  }
  if (typeof passphrase !== 'string' || !passphrase.trim()) {
    throw new Error('E2EE_PASSPHRASE_REQUIRED');
  }
  const cryptoApi = requireWebCrypto();
  const key = await deriveAesKey(cryptoApi, passphrase, salt, envelope.iterations, 'decrypt');
  let plainBuffer: ArrayBuffer;
  try {
    plainBuffer = await cryptoApi.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct);
  } catch {
    throw new Error('E2EE_DECRYPT_FAILED');
  }
  try {
    return textDecoder.decode(plainBuffer);
  } catch {
    throw new Error('E2EE_DECRYPT_FAILED');
  }
}

export async function decryptRemoteEnvelopeObject(parsed: unknown, passphrase: string): Promise<string> {
  const envelope = validateEnvelopeObject(parsed);
  return decryptValidatedEnvelope(envelope, passphrase);
}

export async function decryptRemotePayload(raw: string, passphrase: string): Promise<string> {
  const envelope = parseEnvelope(raw);
  return decryptValidatedEnvelope(envelope, passphrase);
}
