import { enrichSavedPage, logCapture, logDiagnostic, savePage, webUrl } from '../core/db/library';
import { canonicalKey } from '../core/lateron/url';
import { inspectQuickCapture, type CaptureTarget } from './collector';

interface WindowJob {
  remaining: CaptureTarget[];
  count: number;
}

interface EnrichmentTask {
  itemId: string;
  finish: Awaited<ReturnType<typeof inspectQuickCapture>>['finish'];
  previousTitle: string;
}

export const windowCaptureAlarm = 'resume-window-capture';
const jobPrefix = 'dotmark.window-capture.';
const quickCaptureConcurrency = 4;
const enrichmentConcurrency = 4;
const jobs = new Map<string, Promise<number>>();
const enrichmentQueue: EnrichmentTask[] = [];
const queuedOrActiveEnrichments = new Set<string>();
let activeEnrichments = 0;

function notifyLibraryChanged() {
  void chrome.runtime?.sendMessage?.({ type: 'DOTMARK_LIBRARY_CHANGED' })?.catch?.(() => {});
}

function drainEnrichmentQueue() {
  while (activeEnrichments < enrichmentConcurrency && enrichmentQueue.length > 0) {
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

function enqueueEnrichment(
  itemId: string,
  finish: Awaited<ReturnType<typeof inspectQuickCapture>>['finish'],
  previousTitle: string,
) {
  if (queuedOrActiveEnrichments.has(itemId)) return;
  queuedOrActiveEnrichments.add(itemId);
  enrichmentQueue.push({ itemId, finish, previousTitle });
  drainEnrichmentQueue();
}

function dedupeRemaining(targets: CaptureTarget[]): CaptureTarget[] {
  const seen = new Set<string>();
  const result: CaptureTarget[] = [];
  for (const target of targets) {
    const key = target.url ? canonicalKey(target.url) : null;
    if (key) {
      if (seen.has(key)) continue;
      seen.add(key);
    }
    result.push(target);
  }
  return result;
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
          const snapshot: WindowJob = {
            count: job.count,
            remaining: [...pending],
          };
          await chrome.storage.session.set({ [key]: snapshot });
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
        if (quick.needsEnrichment && item.deletedAt === null && item.archivedAt === null) {
          const previousTitle = quick.initial.metadata.title.trim().slice(0, 500);
          enqueueEnrichment(item.id, quick.finish, previousTitle);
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

  const workerCount = Math.min(quickCaptureConcurrency, queue.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  if (persistLoop) await persistLoop;
  if (persistError !== undefined) throw persistError;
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
      remaining: dedupeRemaining(tabs.flatMap(({ id, url, title, favIconUrl, discarded }) =>
        webUrl(url) ? [{ id, url, title, favIconUrl, discarded }] : [])),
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
  if (counts.some(result => result.status === 'rejected')) await logDiagnostic('save-window', 'recovery-failed');
  return counts.some(result => result.status === 'fulfilled' && result.value > 0);
}
