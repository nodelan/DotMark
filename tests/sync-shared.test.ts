import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { db } from '../src/core/db/database';
import {
  BOARD_DEVICE_ID_HANDLE_ID, DEVICE_ID_HANDLE_ID as LIBRARY_DEVICE_ID_HANDLE_ID,
  getBoardDeviceId, getDeviceId, readJsonLocalHandle, setLocalHandle, writeJsonLocalHandle,
} from '../src/core/db/library';
import { compareCodeUnits as boardMergeCompareCodeUnits } from '../src/core/sync/board-merge';
import {
  asBoolean, asNumber, asRecord, asString, compareCodeUnits, createAsyncMutex, createSyncScheduler, createUuid,
  decodeNoteAnchor, DEVICE_ID_HANDLE_ID, finiteTime, isWebLockHeld, nullableFiniteTime, sleep, withWebLock,
} from '../src/core/sync/shared';

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  await Promise.all([
    db.localHandles.clear(),
    db.projects.clear(),
    db.items.clear(),
    db.notes.clear(),
  ]);
});

describe('shared sync primitives', () => {
  it('generates UUIDs via crypto.randomUUID and falls back to crypto.getRandomValues', () => {
    const id1 = createUuid();
    const id2 = createUuid();
    expect(id1).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    expect(id2).not.toBe(id1);

    const getRandomValues = vi.fn((arr: Uint8Array) => {
      for (let i = 0; i < arr.length; i++) arr[i] = i + 1;
      return arr;
    });
    vi.stubGlobal('crypto', { getRandomValues });

    const fallbackId = createUuid();
    expect(getRandomValues).toHaveBeenCalledTimes(1);
    expect(fallbackId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it('compares strings deterministically by UTF-16 code units and re-exports from board-merge', () => {
    expect(boardMergeCompareCodeUnits).toBe(compareCodeUnits);
    expect(compareCodeUnits('a', 'b')).toBe(-1);
    expect(compareCodeUnits('b', 'a')).toBe(1);
    expect(compareCodeUnits('same', 'same')).toBe(0);
    // Code-unit order is locale-independent ('Z' < 'a')
    expect(compareCodeUnits('Z', 'a')).toBe(-1);
    expect(compareCodeUnits('1700000000000:0001:a', '1700000000000:0002:a')).toBe(-1);
  });

  it('validates positive finite timestamps via finiteTime and nullableFiniteTime', () => {
    expect(finiteTime(1_700_000_000_000, 99)).toBe(1_700_000_000_000);
    expect(finiteTime(0.5, 99)).toBe(0.5);
    expect(finiteTime(0, 99)).toBe(99);
    expect(finiteTime(-10, 99)).toBe(99);
    expect(finiteTime(Number.NaN, 99)).toBe(99);
    expect(finiteTime(Number.POSITIVE_INFINITY, 99)).toBe(99);
    expect(finiteTime('1700000000000', 99)).toBe(99);
    expect(finiteTime(null, 99)).toBe(99);
    expect(finiteTime(undefined, 99)).toBe(99);

    expect(nullableFiniteTime(1_700_000_000_000)).toBe(1_700_000_000_000);
    expect(nullableFiniteTime(0)).toBeNull();
    expect(nullableFiniteTime(-1)).toBeNull();
    expect(nullableFiniteTime(Number.NaN)).toBeNull();
    expect(nullableFiniteTime(Number.POSITIVE_INFINITY)).toBeNull();
    expect(nullableFiniteTime('123')).toBeNull();
    expect(nullableFiniteTime(null)).toBeNull();
    expect(nullableFiniteTime(undefined)).toBeNull();
  });

  it('narrows unknown values with asRecord, asString, asNumber, and asBoolean', () => {
    const obj = { a: 1 };
    expect(asRecord(obj)).toBe(obj);
    expect(asRecord(null)).toBeUndefined();
    expect(asRecord(undefined)).toBeUndefined();
    expect(asRecord([1, 2])).toBeUndefined();
    expect(asRecord('text')).toBeUndefined();

    expect(asString('')).toBe('');
    expect(asString('hello')).toBe('hello');
    expect(asString(123)).toBeUndefined();
    expect(asString(null)).toBeUndefined();

    expect(asNumber(0)).toBe(0);
    expect(asNumber(-42.5)).toBe(-42.5);
    expect(asNumber(Number.NaN)).toBeUndefined();
    expect(asNumber(Number.POSITIVE_INFINITY)).toBeUndefined();
    expect(asNumber('42')).toBeUndefined();

    expect(asBoolean(true)).toBe(true);
    expect(asBoolean(false)).toBe(false);
    expect(asBoolean(1)).toBeUndefined();
    expect(asBoolean('true')).toBeUndefined();
  });

  it('resolves sleep after the requested delay', async () => {
    vi.useFakeTimers();
    let settled = false;
    const promise = sleep(25).then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(24);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await promise;
    expect(settled).toBe(true);
  });
});

describe('createAsyncMutex', () => {
  it('serializes concurrent tasks in FIFO order and recovers from task rejections', async () => {
    const withMutex = createAsyncMutex();
    const events: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });

    const p1 = withMutex(async () => {
      events.push('1:start');
      await firstGate;
      events.push('1:end');
      return 'one';
    });

    const p2 = withMutex(async () => {
      events.push('2:start');
      throw new Error('boom');
    });

    const p3 = withMutex(async () => {
      events.push('3:start');
      events.push('3:end');
      return 'three';
    });

    // Wait a microtask to ensure only task 1 has entered.
    await Promise.resolve();
    expect(events).toEqual(['1:start']);

    releaseFirst();

    await expect(p1).resolves.toBe('one');
    await expect(p2).rejects.toThrow('boom');
    await expect(p3).resolves.toBe('three');
    expect(events).toEqual(['1:start', '1:end', '2:start', '3:start', '3:end']);
  });
});

describe('withWebLock and isWebLockHeld', () => {
  it('falls back to direct execution when navigator.locks is unavailable', async () => {
    vi.stubGlobal('navigator', {});
    const result = await withWebLock('dotmark:test', async () => 'direct');
    expect(result).toBe('direct');
    expect(await isWebLockHeld('dotmark:test')).toBe(false);
  });

  it('acquires serial Web Lock when navigator.locks.request is available', async () => {
    const request = vi.fn(async (_name: string, cb: (lock: unknown) => Promise<unknown>) => cb({ name: _name }));
    vi.stubGlobal('navigator', { locks: { request } });

    const value = await withWebLock('dotmark:serial', async () => 42);
    expect(value).toBe(42);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0]?.[0]).toBe('dotmark:serial');
  });

  it('handles ifAvailable busy locks via onBusy or LOCK_BUSY error', async () => {
    let busy = true;
    const request = vi.fn(async (
      name: string,
      options: { ifAvailable?: boolean },
      cb: (lock: unknown) => Promise<unknown>,
    ) => cb(options.ifAvailable && busy ? null : { name }));
    vi.stubGlobal('navigator', { locks: { request } });

    const task = vi.fn(async () => 'ran');
    const busyResult = await withWebLock('dotmark:busy', task, {
      ifAvailable: true,
      onBusy: () => 'skipped',
    });
    expect(busyResult).toBe('skipped');
    expect(task).not.toHaveBeenCalled();

    await expect(withWebLock('dotmark:busy', task, { ifAvailable: true })).rejects.toThrow('LOCK_BUSY');
    expect(task).not.toHaveBeenCalled();

    busy = false;
    const okResult = await withWebLock('dotmark:busy', task, {
      ifAvailable: true,
      onBusy: () => 'skipped',
    });
    expect(okResult).toBe('ran');
    expect(task).toHaveBeenCalledTimes(1);
  });

  it('reports held locks safely via isWebLockHeld and swallows query errors', async () => {
    const query = vi.fn(async () => ({
      held: [{ name: 'dotmark:bookmark-sync' }, { name: 'other:lock' }],
    }));
    vi.stubGlobal('navigator', { locks: { query } });

    expect(await isWebLockHeld('dotmark:bookmark-sync')).toBe(true);
    expect(await isWebLockHeld('dotmark:obsidian-sync')).toBe(false);

    query.mockRejectedValueOnce(new Error('not allowed'));
    expect(await isWebLockHeld('dotmark:bookmark-sync')).toBe(false);
  });
});

describe('createSyncScheduler', () => {
  it('debounces rapid schedule calls and merges pending options', async () => {
    vi.useFakeTimers();
    const calls: Array<{ delayMs?: number; reason?: string; force?: boolean }> = [];
    const scheduler = createSyncScheduler<string, { delayMs?: number; reason?: string; force?: boolean }>({
      defaultDelayMs: 100,
      run: async opts => {
        calls.push(opts);
        return `done:${opts.reason}:${String(opts.force)}`;
      },
    });

    scheduler.schedule({ reason: 'edit' });
    await vi.advanceTimersByTimeAsync(50);
    scheduler.schedule({ force: true, delayMs: 80 });
    await vi.advanceTimersByTimeAsync(79);
    expect(calls).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toEqual([{ reason: 'edit', force: true, delayMs: 80 }]);
    expect(await scheduler.flush()).toBe('done:edit:true');
    expect(scheduler.isRunning()).toBe(false);
  });

  it('enforces single-flight execution and coalesces triggers arriving mid-run into one rerun', async () => {
    const seen: Array<{ tag?: string; extra?: number }> = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });

    const scheduler = createSyncScheduler<number, { delayMs?: number; tag?: string; extra?: number }>({
      defaultDelayMs: 50,
      run: async opts => {
        seen.push({ tag: opts.tag, extra: opts.extra });
        if (seen.length === 1) {
          await firstGate;
        }
        return seen.length;
      },
    });

    scheduler.schedule({ tag: 'first', delayMs: 500 });
    const flushPromise = scheduler.flush();

    // Flush starts Run 1 immediately.
    await Promise.resolve();
    expect(scheduler.isRunning()).toBe(true);
    expect(seen).toEqual([{ tag: 'first', extra: undefined }]);

    // Multiple triggers during Run 1 coalesce into a single rerun with merged options.
    scheduler.schedule({ tag: 'second' });
    scheduler.schedule({ extra: 99 });
    expect(seen).toHaveLength(1);

    releaseFirst();
    const result = await flushPromise;

    expect(result).toBe(2);
    expect(scheduler.isRunning()).toBe(false);
    expect(seen).toEqual([
      { tag: 'first', extra: undefined },
      { tag: 'second', extra: 99 },
    ]);
  });

  it('never rejects unhandled on run errors and still drains queued reruns', async () => {
    let attempts = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });

    const scheduler = createSyncScheduler<string>({
      defaultDelayMs: 10,
      run: async () => {
        attempts++;
        if (attempts === 1) {
          await firstGate;
          throw new Error('transient failure');
        }
        return 'recovered';
      },
    });

    scheduler.schedule({ delayMs: 100 });
    const flushing = scheduler.flush();
    await Promise.resolve();
    scheduler.schedule();
    releaseFirst();

    await expect(flushing).resolves.toBe('recovered');
    expect(attempts).toBe(2);
    expect(scheduler.isRunning()).toBe(false);
  });

  it('cancels pending timers and clears state on reset()', async () => {
    vi.useFakeTimers();
    const run = vi.fn(async () => 'ok');
    const scheduler = createSyncScheduler<string>({
      defaultDelayMs: 50,
      run,
    });

    scheduler.schedule();
    scheduler.reset();
    await vi.advanceTimersByTimeAsync(200);

    expect(run).not.toHaveBeenCalled();
    expect(await scheduler.flush()).toBeUndefined();
    expect(scheduler.isRunning()).toBe(false);
  });
});

describe('library device ID and JSON local handle helpers', () => {
  it('unifies DEVICE_ID_HANDLE_ID and getDeviceId / getBoardDeviceId persistence', async () => {
    expect(DEVICE_ID_HANDLE_ID).toBe('device-id');
    expect(LIBRARY_DEVICE_ID_HANDLE_ID).toBe(DEVICE_ID_HANDLE_ID);
    expect(BOARD_DEVICE_ID_HANDLE_ID).toBe(DEVICE_ID_HANDLE_ID);
    expect(getBoardDeviceId).toBe(getDeviceId);

    const created = await getDeviceId();
    expect(created).toMatch(/^dev-/);
    expect(await getBoardDeviceId()).toBe(created);

    await setLocalHandle(DEVICE_ID_HANDLE_ID, '  dev-custom-123  ');
    expect(await getDeviceId()).toBe('dev-custom-123');
  });

  it('reads and writes JSON local handles safely', async () => {
    expect(await readJsonLocalHandle('missing-key')).toBeUndefined();

    await writeJsonLocalHandle('sync-meta', { count: 3, tags: ['a', 'b'], ok: true });
    expect(await readJsonLocalHandle<{ count: number; tags: string[]; ok: boolean }>('sync-meta')).toEqual({
      count: 3,
      tags: ['a', 'b'],
      ok: true,
    });

    await setLocalHandle('corrupt-json', '{not valid json');
    expect(await readJsonLocalHandle('corrupt-json')).toBeUndefined();

    await setLocalHandle('empty-json', '');
    expect(await readJsonLocalHandle('empty-json')).toBeUndefined();

    // Non-string handle (e.g. FileSystemDirectoryHandle) must safely return undefined.
    await db.localHandles.put({ id: 'dir-handle', value: { kind: 'directory' } as unknown as FileSystemDirectoryHandle });
    expect(await readJsonLocalHandle('dir-handle')).toBeUndefined();
  });

  it('decodes NoteAnchor fields while skipping invalid records', () => {
    expect(decodeNoteAnchor(null)).toBeUndefined();
    expect(decodeNoteAnchor([])).toBeUndefined();
    expect(decodeNoteAnchor({ blockId: 'b1', point: 'p1', exactQuote: 'q' })).toBeUndefined();
    expect(decodeNoteAnchor({
      blockId: 'b1',
      point: 'p1',
      exactQuote: 'quote',
      textFragmentUrl: 'https://example.com#:~:text=quote',
      heading: 'Intro',
      headingId: 'h1',
      prefix: 'pre',
      suffix: 'suf',
      imageUrl: 'https://example.com/img.png',
    })).toEqual({
      blockId: 'b1',
      point: 'p1',
      exactQuote: 'quote',
      textFragmentUrl: 'https://example.com#:~:text=quote',
      heading: 'Intro',
      headingId: 'h1',
      prefix: 'pre',
      suffix: 'suf',
      imageUrl: 'https://example.com/img.png',
    });
  });
});
