// Shared sync primitives safe for both foreground pages and MV3 Service Worker.
// Must not import from src/core/db/, reference DOM globals, or depend on FileSystemDirectoryHandle.

export const DEVICE_ID_HANDLE_ID = 'device-id';
export const DAY_MS = 24 * 60 * 60 * 1000;
export const OBSIDIAN_SYNC_MESSAGE = 'DOTMARK_OBSIDIAN_SYNC_TRIGGER';
export const LIBRARY_CHANGED_MESSAGE = 'DOTMARK_LIBRARY_CHANGED';

let pendingSyncSeq = 0;
export const createPendingSyncToken = (): string => `${Date.now()}-${++pendingSyncSeq}-${createUuid().slice(0, 8)}`;
export const isPendingSyncToken = (value: unknown): boolean => typeof value === 'string' && value.length > 0 && value !== '0';

export function notifyLibraryChanged(): void {
  try { void globalThis.chrome?.runtime?.sendMessage?.({ type: LIBRARY_CHANGED_MESSAGE })?.catch?.(() => {}); }
  catch { /* Ignore when chrome.runtime is absent in tests. */ }
}

export const normalizeEol = (text: string): string => text.replace(/\r\n/g, '\n');
export const parseNonNegativeId = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined;

const HTML_ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const escapeHtml = (value: string): string => value.replace(/[&<>"']/g, ch => HTML_ESCAPES[ch]!);

export function webUrl(value: string | undefined, base?: string): URL | undefined {
  if (!value) return undefined;
  try {
    const url = base ? new URL(value, base) : new URL(value);
    if ((url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password) return url;
  } catch { /* Non-web URLs and incomplete values cannot be captured. */ }
}

export const isBookmarksBarNode = (node: { id: string; folderType?: string }): boolean =>
  node.folderType === 'bookmarks-bar' || node.id === '1';

export function findBookmarksBarNode<T extends { id: string; folderType?: string }>(nodes: Iterable<T>): T | undefined {
  let byIdOne: T | undefined;
  for (const node of nodes) {
    if (node.folderType === 'bookmarks-bar') return node;
    if (!byIdOne && node.id === '1') byIdOne = node;
  }
  return byIdOne;
}

export function createUuid(): string {
  const cryptoApi = globalThis.crypto;
  if (typeof cryptoApi?.randomUUID === 'function') return cryptoApi.randomUUID();
  if (typeof cryptoApi?.getRandomValues === 'function') {
    const bytes = cryptoApi.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6]! & 0x0f) | 0x40;
    bytes[8] = (bytes[8]! & 0x3f) | 0x80;
    return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('').replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-');
  }
  return `${Date.now().toString(16)}-${Math.random().toString(16).slice(2, 10)}`;
}

export function pushGrouped<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value); else map.set(key, [value]);
}

export const compareCodeUnits = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort().filter(key => record[key] !== undefined);
  return `{${keys.map(key => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(',')}}`;
}

export const finiteTime = (value: unknown, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
export const nullableFiniteTime = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
export const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
export const asString = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);
export const asNumber = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);
export const asBoolean = (value: unknown): boolean | undefined => (typeof value === 'boolean' ? value : undefined);

export function decodeNoteAnchor(value: unknown) {
  const row = asRecord(value);
  if (!row) return undefined;
  const { blockId, point, exactQuote, textFragmentUrl, heading, headingId, prefix, suffix, imageUrl } = row;
  if (typeof blockId !== 'string' || typeof point !== 'string'
    || typeof exactQuote !== 'string' || typeof textFragmentUrl !== 'string') return undefined;
  return {
    blockId, point, exactQuote, textFragmentUrl,
    ...(typeof heading === 'string' ? { heading } : {}),
    ...(typeof headingId === 'string' ? { headingId } : {}),
    ...(typeof prefix === 'string' ? { prefix } : {}),
    ...(typeof suffix === 'string' ? { suffix } : {}),
    ...(typeof imageUrl === 'string' ? { imageUrl } : {}),
  };
}

export function sanitizeNoteAnchors(value: unknown) {
  if (!Array.isArray(value)) return [];
  return value.flatMap(entry => {
    const anchor = decodeNoteAnchor(entry);
    const trimmedUrl = anchor?.textFragmentUrl.trim() ?? '';
    const parsedUrl = webUrl(trimmedUrl);
    if (!anchor?.blockId || !anchor.point || !anchor.exactQuote || !parsedUrl) return [];
    // Preserve clean http(s) strings without mutating bare origins; normalize whitespace/control chars via URL.href.
    const textFragmentUrl = /^https?:\/\//i.test(trimmedUrl) && !/[\s\u0000-\u001f\u007f]/.test(trimmedUrl)
      ? trimmedUrl
      : parsedUrl.href;
    const { imageUrl, ...rest } = anchor;
    const normalizedImageUrl = webUrl(imageUrl)?.href;
    return [{ ...rest, textFragmentUrl, ...(normalizedImageUrl ? { imageUrl: normalizedImageUrl } : {}) }];
  });
}

export async function runWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
  if (!items.length) return;
  const limit = Math.max(1, Math.min(Math.floor(concurrency), items.length));
  let cursor = 0;
  const runWorker = async () => {
    while (cursor < items.length) {
      const index = cursor++;
      await worker(items[index]!, index);
    }
  };
  await Promise.all(Array.from({ length: limit }, runWorker));
}

export const sleep = (ms: number): Promise<void> => new Promise(resolve => { setTimeout(resolve, Math.max(0, ms)); });

export function createAsyncMutex(): <T>(task: () => Promise<T>) => Promise<T> {
  let tail: Promise<void> = Promise.resolve();
  return async <T>(task: () => Promise<T>): Promise<T> => {
    const previous = tail;
    let release!: () => void;
    tail = new Promise<void>(resolve => { release = resolve; });
    await previous;
    try { return await task(); } finally { release(); }
  };
}

type WebLockRequest = {
  <T>(name: string, callback: (lock: unknown) => Promise<T>): Promise<T>;
  <T>(name: string, options: { ifAvailable?: boolean }, callback: (lock: unknown) => Promise<T>): Promise<T>;
};
type WebLocksApi = { request?: WebLockRequest; query?(): Promise<{ held?: Array<{ name?: string }> }> };
const getWebLocks = (): WebLocksApi | undefined => (globalThis.navigator as { locks?: WebLocksApi } | undefined)?.locks;

interface WebLockOptions<T> { ifAvailable?: boolean; onBusy?: () => T | Promise<T> }

export async function withWebLock<T>(name: string, task: () => Promise<T>, options?: WebLockOptions<T>): Promise<T> {
  const locks = getWebLocks();
  if (!locks || typeof locks.request !== 'function') return task();
  if (!options?.ifAvailable) return locks.request(name, async () => task());
  return locks.request(name, { ifAvailable: true }, async lock => {
    if (lock !== null) return task();
    if (options.onBusy) return options.onBusy();
    throw new Error('LOCK_BUSY');
  });
}

export function createCrossTabMutex(lockName: string): <T>(task: () => Promise<T>) => Promise<T> {
  const withInProcess = createAsyncMutex();
  return <T>(task: () => Promise<T>): Promise<T> => withInProcess(() => withWebLock(lockName, task));
}

export async function isWebLockHeld(name: string): Promise<boolean> {
  const locks = getWebLocks();
  if (!locks || typeof locks.query !== 'function') return false;
  try { return Boolean((await locks.query())?.held?.some(lock => lock?.name === name)); } catch { return false; }
}

interface SyncSchedulerConfig<TResult, TOptions extends { delayMs?: number } = { delayMs?: number }> {
  defaultDelayMs: number;
  run: (options: TOptions) => Promise<TResult | undefined>;
  mergeOptions?: (pending: TOptions, incoming: TOptions) => TOptions;
}

interface SyncScheduler<TResult, TOptions extends { delayMs?: number } = { delayMs?: number }> {
  schedule(options?: TOptions): void;
  flush(): Promise<TResult | undefined>;
  reset(): void;
  isRunning(): boolean;
}

export function createSyncScheduler<TResult, TOptions extends { delayMs?: number } = { delayMs?: number }>(
  config: SyncSchedulerConfig<TResult, TOptions>,
): SyncScheduler<TResult, TOptions> {
  const merge = config.mergeOptions ?? ((pending: TOptions, incoming: TOptions) => ({ ...pending, ...incoming }));
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false;
  let rerun = false;
  let activePromise: Promise<TResult | undefined> | undefined;
  let pendingOptions = {} as TOptions;
  let lastResult: TResult | undefined;
  let generation = 0;

  async function drain(): Promise<TResult | undefined> {
    if (running) { rerun = true; return activePromise; }
    const runGeneration = generation;
    running = true;
    activePromise = (async () => {
      try {
        do {
          rerun = false;
          const currentOpts = pendingOptions;
          pendingOptions = {} as TOptions;
          try {
            const result = await config.run(currentOpts);
            if (generation === runGeneration) lastResult = result;
          } catch {
            if (generation === runGeneration) lastResult = undefined;
          }
        } while (rerun && generation === runGeneration);
        return generation === runGeneration ? lastResult : undefined;
      } finally {
        if (generation === runGeneration) { running = false; activePromise = undefined; }
      }
    })();
    return activePromise;
  }

  return {
    schedule(options?: TOptions): void {
      const incoming = (options ?? {}) as TOptions;
      const rawDelay = incoming.delayMs ?? config.defaultDelayMs;
      const delayMs = Math.max(0, Number.isFinite(rawDelay) ? rawDelay : config.defaultDelayMs);
      pendingOptions = merge(pendingOptions, incoming);
      if (running) { rerun = true; return; }
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(() => { timer = undefined; void drain(); }, delayMs);
    },
    async flush(): Promise<TResult | undefined> {
      if (timer !== undefined) { clearTimeout(timer); timer = undefined; return drain(); }
      return activePromise ?? lastResult;
    },
    reset(): void {
      generation++;
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      running = false;
      rerun = false;
      activePromise = undefined;
      pendingOptions = {} as TOptions;
      lastResult = undefined;
    },
    isRunning: () => running,
  };
}
