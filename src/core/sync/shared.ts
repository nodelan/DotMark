// Shared sync primitives safe for both foreground pages and MV3 Service Worker.
// Must not import from src/core/db/, reference DOM globals, or depend on FileSystemDirectoryHandle.

export const DEVICE_ID_HANDLE_ID = 'device-id';

export function createUuid(): string {
  const cryptoApi = globalThis.crypto;
  if (typeof cryptoApi?.randomUUID === 'function') {
    return cryptoApi.randomUUID();
  }
  if (typeof cryptoApi?.getRandomValues === 'function') {
    const bytes = cryptoApi.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6]! & 0x0f) | 0x40;
    bytes[8] = (bytes[8]! & 0x3f) | 0x80;
    const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  return `${Date.now().toString(16)}-${Math.random().toString(16).slice(2, 10)}`;
}

export function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function finiteTime(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

export function nullableFiniteTime(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

export function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

export function decodeNoteAnchor(value: unknown) {
  const row = asRecord(value);
  if (!row) return undefined;
  const { blockId, point, exactQuote, textFragmentUrl } = row;
  if (typeof blockId !== 'string' || typeof point !== 'string'
    || typeof exactQuote !== 'string' || typeof textFragmentUrl !== 'string') return undefined;
  const { heading, headingId, prefix, suffix, imageUrl } = row;
  return {
    blockId,
    point,
    exactQuote,
    textFragmentUrl,
    ...(typeof heading === 'string' ? { heading } : {}),
    ...(typeof headingId === 'string' ? { headingId } : {}),
    ...(typeof prefix === 'string' ? { prefix } : {}),
    ...(typeof suffix === 'string' ? { suffix } : {}),
    ...(typeof imageUrl === 'string' ? { imageUrl } : {}),
  };
}

export function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function asBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

export function sleep(ms: number): Promise<void> {
  return new Promise(resolve => { setTimeout(resolve, Math.max(0, ms)); });
}

export function createAsyncMutex(): <T>(task: () => Promise<T>) => Promise<T> {
  let tail: Promise<void> = Promise.resolve();
  return async <T>(task: () => Promise<T>): Promise<T> => {
    const previous = tail;
    let release!: () => void;
    tail = new Promise<void>(resolve => { release = resolve; });
    await previous;
    try {
      return await task();
    } finally {
      release();
    }
  };
}

type WebLockRequest = {
  <T>(name: string, callback: (lock: unknown) => Promise<T>): Promise<T>;
  <T>(name: string, options: { ifAvailable?: boolean }, callback: (lock: unknown) => Promise<T>): Promise<T>;
};

type WebLocksApi = {
  request?: WebLockRequest;
  query?(): Promise<{ held?: Array<{ name?: string }> }>;
};

function getWebLocks(): WebLocksApi | undefined {
  return (globalThis.navigator as { locks?: WebLocksApi } | undefined)?.locks;
}

export interface WebLockOptions<T> {
  ifAvailable?: boolean;
  onBusy?: () => T | Promise<T>;
}

export async function withWebLock<T>(
  name: string,
  task: () => Promise<T>,
  options?: WebLockOptions<T>,
): Promise<T> {
  const locks = getWebLocks();
  if (!locks || typeof locks.request !== 'function') {
    return task();
  }
  if (options?.ifAvailable) {
    return locks.request(name, { ifAvailable: true }, async lock => {
      if (lock === null) {
        if (options.onBusy) return options.onBusy();
        throw new Error('LOCK_BUSY');
      }
      return task();
    });
  }
  return locks.request(name, async () => task());
}

export async function isWebLockHeld(name: string): Promise<boolean> {
  const locks = getWebLocks();
  if (!locks || typeof locks.query !== 'function') return false;
  try {
    const snapshot = await locks.query();
    return Boolean(snapshot?.held?.some(lock => lock?.name === name));
  } catch {
    return false;
  }
}

export interface SyncSchedulerConfig<
  TResult,
  TOptions extends { delayMs?: number } = { delayMs?: number },
> {
  defaultDelayMs: number;
  run: (options: TOptions) => Promise<TResult | undefined>;
  mergeOptions?: (pending: TOptions, incoming: TOptions) => TOptions;
}

export interface SyncScheduler<
  TResult,
  TOptions extends { delayMs?: number } = { delayMs?: number },
> {
  schedule(options?: TOptions): void;
  flush(): Promise<TResult | undefined>;
  reset(): void;
  isRunning(): boolean;
}

export function createSyncScheduler<
  TResult,
  TOptions extends { delayMs?: number } = { delayMs?: number },
>(config: SyncSchedulerConfig<TResult, TOptions>): SyncScheduler<TResult, TOptions> {
  const merge = config.mergeOptions ?? ((pending: TOptions, incoming: TOptions) => ({
    ...pending,
    ...incoming,
  }));

  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false;
  let rerun = false;
  let activePromise: Promise<TResult | undefined> | undefined;
  let pendingOptions: TOptions = {} as TOptions;
  let lastResult: TResult | undefined;
  let generation = 0;

  async function drain(): Promise<TResult | undefined> {
    if (running) {
      rerun = true;
      return activePromise;
    }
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
            if (generation === runGeneration) {
              lastResult = result;
            }
          } catch {
            if (generation === runGeneration) {
              lastResult = undefined;
            }
          }
        } while (rerun && generation === runGeneration);
        return generation === runGeneration ? lastResult : undefined;
      } finally {
        if (generation === runGeneration) {
          running = false;
          activePromise = undefined;
        }
      }
    })();
    return activePromise;
  }

  return {
    schedule(options?: TOptions): void {
      const incoming = (options ?? {}) as TOptions;
      const rawDelay = incoming.delayMs ?? config.defaultDelayMs;
      const delayMs = Number.isFinite(rawDelay) ? Math.max(0, rawDelay) : Math.max(0, config.defaultDelayMs);
      pendingOptions = merge(pendingOptions, incoming);
      if (running) {
        rerun = true;
        return;
      }
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      timer = setTimeout(() => {
        timer = undefined;
        void drain();
      }, delayMs);
    },

    async flush(): Promise<TResult | undefined> {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
        return drain();
      }
      if (activePromise) return activePromise;
      return lastResult;
    },

    reset(): void {
      generation++;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      running = false;
      rerun = false;
      activePromise = undefined;
      pendingOptions = {} as TOptions;
      lastResult = undefined;
    },

    isRunning(): boolean {
      return running;
    },
  };
}
