import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { db } from '../src/core/db/database';
import {
  diagnosticLimit, diagnosticRetentionDays, diagnosticRetentionMs, listDiagnostics, logDiagnostic,
  pruneExpiredDiagnostics,
} from '../src/core/db/library';

afterEach(async () => {
  await db.diagnostics.clear();
  vi.restoreAllMocks();
});

describe('diagnostics 7-day retention', () => {
  it('exposes a 7-day retention window and returns entries within 7 days newest-first', async () => {
    expect(diagnosticRetentionDays).toBe(7);
    expect(diagnosticRetentionMs).toBe(7 * 24 * 60 * 60 * 1000);

    const now = Date.UTC(2026, 11, 8, 12, 0, 0);
    await db.diagnostics.bulkAdd([
      { at: now - diagnosticRetentionMs, event: 'capture', detail: 'server' },
      { at: now - 24 * 60 * 60 * 1000, event: 'obsidian-export', detail: 'exported' },
      { at: now - 1000, event: 'update', detail: 'no_update' },
    ]);

    expect(await listDiagnostics(now)).toEqual([
      { at: now - 1000, event: 'update', detail: 'no_update' },
      { at: now - 24 * 60 * 60 * 1000, event: 'obsidian-export', detail: 'exported' },
      { at: now - diagnosticRetentionMs, event: 'capture', detail: 'server' },
    ]);
  });

  it('excludes expired entries in read-only listDiagnostics and deletes them via pruneExpiredDiagnostics and logDiagnostic', async () => {
    const now = Date.UTC(2026, 11, 8, 12, 0, 0);
    const expiredAt = now - diagnosticRetentionMs - 1000;
    const recentAt = now - 60_000;

    await db.diagnostics.bulkAdd([
      { at: expiredAt, event: 'capture', detail: 'none' },
      { at: recentAt, event: 'capture', detail: 'server' },
    ]);

    // listDiagnostics must remain read-only while hiding rows older than 7 days.
    expect(await listDiagnostics(now)).toEqual([
      { at: recentAt, event: 'capture', detail: 'server' },
    ]);
    expect(await db.diagnostics.count()).toBe(2);

    const deleted = await pruneExpiredDiagnostics(now);
    expect(deleted).toBe(1);
    expect(await db.diagnostics.count()).toBe(1);

    // logDiagnostic also prunes rows older than 7 days inside its transaction.
    await db.diagnostics.add({ at: expiredAt, event: 'update', detail: 'failed' });
    expect(await db.diagnostics.count()).toBe(2);
    vi.spyOn(Date, 'now').mockReturnValue(now);

    await logDiagnostic('obsidian-export', 'auto-synced');

    expect(await db.diagnostics.count()).toBe(2);
    expect(await listDiagnostics(now)).toEqual([
      { at: now, event: 'obsidian-export', detail: 'auto-synced' },
      { at: recentAt, event: 'capture', detail: 'server' },
    ]);
  });

  it('filters out invalid or unsafe diagnostic codes and non-finite timestamps', async () => {
    const now = Date.UTC(2026, 11, 8, 12, 0, 0);
    await db.diagnostics.bulkAdd([
      { at: now - 5000, event: 'capture', detail: 'server' },
      { at: now - 4000, event: 'capture', detail: 'https://private.example.org/token' },
      { at: now - 3000, event: 'unknown-event' as 'capture', detail: 'failed' },
      { at: Number.NaN, event: 'capture', detail: 'youtube' },
      { at: Number.POSITIVE_INFINITY, event: 'capture', detail: 'poster' },
      { at: 1e16, event: 'capture', detail: 'lazy' },
      { at: now - 1000, event: 'update', detail: 'manual' },
    ]);

    expect(await listDiagnostics(now)).toEqual([
      { at: now - 1000, event: 'update', detail: 'manual' },
      { at: now - 5000, event: 'capture', detail: 'server' },
    ]);
  });

  it('keeps concurrent logDiagnostic calls bounded by diagnosticLimit', async () => {
    const totalWrites = diagnosticLimit + 25;
    await Promise.all(
      Array.from({ length: totalWrites }, () => logDiagnostic('shortcut-save-page', 'saved')),
    );

    expect(await db.diagnostics.count()).toBe(diagnosticLimit);
    const entries = await listDiagnostics();
    expect(entries).toHaveLength(diagnosticLimit);
    expect(entries.every(entry => entry.event === 'shortcut-save-page' && entry.detail === 'saved')).toBe(true);
  });
});
