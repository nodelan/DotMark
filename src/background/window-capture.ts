import { enrichSavedPage, logCapture, logDiagnostic, savePage, webUrl } from '../core/db/library';
import { canonicalKey } from '../core/lateron/url';
import { notifyLibraryChanged } from '../core/sync/shared';
import { inspectQuickCapture, type CaptureTarget } from './collector';

interface WindowJob { remaining: CaptureTarget[]; count: number }
interface EnrichmentTask { itemId: string; finish: Awaited<ReturnType<typeof inspectQuickCapture>>['finish']; previousTitle: string }

export const windowCaptureAlarm = 'resume-window-capture';
const jobPrefix = 'dotmark.window-capture.';
const captureConcurrency = 4;
const jobs = new Map<string, Promise<number>>();
const enrichmentQueue: EnrichmentTask[] = [];
const queuedOrActiveEnrichments = new Set<string>();
let activeEnrichments = 0;

function drainEnrichmentQueue() {
  while (activeEnrichments < captureConcurrency && enrichmentQueue.length > 0) {
    const task = enrichmentQueue.shift()!;
    activeEnrichments++;
    void (async () => {
      try {
        const result = await task.finish();
        if (await enrichSavedPage(task.itemId, result.metadata, task.previousTitle)) {
          notifyLibraryChanged();
          await logCapture(result.coverSource);
        }
      } catch {
        await logDiagnostic('enrichment', 'failed');
      } finally {
        activeEnrichments--;
        queuedOrActiveEnrichments.delete(task.itemId);
        drainEnrichmentQueue();
      }
    })();
  }
}

function dedupeRemaining(targets: CaptureTarget[]): CaptureTarget[] {
  const seen = new Set<string>();
  return targets.filter(target => {
    const key = target.url ? canonicalKey(target.url) : null;
    if (!key) return true;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

async function runJob(key: string, job: WindowJob): Promise<number> {
  const queue = dedupeRemaining(job.remaining);
  job.remaining = [...queue];
  const pending = new Set<CaptureTarget>(queue);
  let cursor = 0;
  let persistDirty = false;
  let persistLoop: Promise<void> | undefined;
  let persistError: unknown;

  function triggerPersist() {
    persistDirty = true;
    if (persistLoop) return;
    persistLoop = (async () => {
      try {
        while (persistDirty) {
          persistDirty = false;
          if (!pending.size) break;
          await chrome.storage.session.set({ [key]: { count: job.count, remaining: [...pending] } });
        }
      } catch (error) {
        persistError = error;
      } finally {
        persistLoop = undefined;
      }
    })();
  }

  async function worker() {
    while (cursor < queue.length) {
      const target = queue[cursor++]!;
      try {
        const quick = await inspectQuickCapture(target);
        const item = await savePage(quick.initial.metadata);
        await logCapture(quick.initial.coverSource);
        job.count++;
        if (quick.needsEnrichment && item.deletedAt === null && item.archivedAt === null && !queuedOrActiveEnrichments.has(item.id)) {
          queuedOrActiveEnrichments.add(item.id);
          enrichmentQueue.push({ itemId: item.id, finish: quick.finish, previousTitle: quick.initial.metadata.title.trim().slice(0, 500) });
          drainEnrichmentQueue();
        }
      } catch {
        // One unavailable tab must not stop the rest of the window.
        await logDiagnostic('save-window', 'tab-failed');
      }
      pending.delete(target);
      job.remaining = [...pending];
      if (pending.size > 0) triggerPersist();
    }
  }

  await Promise.all(Array.from({ length: Math.min(captureConcurrency, queue.length) }, () => worker()));
  if (persistLoop) await persistLoop;
  if (persistError !== undefined) {
    if (pending.size === 0) {
      await chrome.storage.session.remove(key).catch(() => {});
      await logDiagnostic('save-window', 'recovery-failed');
      return job.count;
    }
    throw persistError;
  }
  await chrome.storage.session.remove(key);
  return job.count;
}

function withJob(key: string, start: () => Promise<number>): Promise<number> {
  const ongoing = jobs.get(key);
  if (ongoing) return ongoing;
  const task = start().finally(() => jobs.delete(key));
  jobs.set(key, task);
  return task;
}

export function saveWindow(windowId: number): Promise<number> {
  const key = `${jobPrefix}${windowId}`;
  return withJob(key, async () => {
    const existing = (await chrome.storage.session.get(key))[key] as WindowJob | undefined;
    if (existing) return runJob(key, existing);
    const tabs = await chrome.tabs.query({ windowId });
    const job: WindowJob = {
      count: 0,
      remaining: dedupeRemaining(tabs.flatMap(({ id, url, pendingUrl, title, favIconUrl, discarded }) => {
        const resolvedUrl = url || pendingUrl;
        const safeFavIconUrl = webUrl(favIconUrl)?.href;
        return webUrl(resolvedUrl)
          ? [{ id, url: resolvedUrl, title, ...(safeFavIconUrl ? { favIconUrl: safeFavIconUrl } : {}), discarded }]
          : [];
      })),
    };
    if (!job.remaining.length) return 0;
    await chrome.alarms.create(windowCaptureAlarm, { delayInMinutes: 0.5 });
    await chrome.storage.session.set({ [key]: job });
    return runJob(key, job);
  });
}

export async function recoverWindowCaptures() {
  const state = await chrome.storage.session.get();
  const pending = Object.keys(state).filter(key => key.startsWith(jobPrefix));
  if (!pending.length) return false;
  // Re-arm before processing so an interrupted service worker can pick up where it left off.
  await chrome.alarms.create(windowCaptureAlarm, { delayInMinutes: 0.5 });
  const counts = await Promise.allSettled(pending.map(key => withJob(key, async () => {
    const job = (await chrome.storage.session.get(key))[key] as WindowJob | undefined;
    return job ? runJob(key, job) : 0;
  })));
  if (counts.some(r => r.status === 'rejected')) await logDiagnostic('save-window', 'recovery-failed');
  return counts.some(r => r.status === 'fulfilled' && r.value > 0);
}
