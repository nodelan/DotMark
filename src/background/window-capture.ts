import { logDiagnostic, webUrl } from '../core/db/library';
import { capture, type CaptureTarget } from './collector';

interface WindowJob {
  remaining: CaptureTarget[];
  count: number;
}

export const windowCaptureAlarm = 'resume-window-capture';
const jobPrefix = 'dotmark.window-capture.';
const jobs = new Map<string, Promise<number>>();

async function runJob(key: string, job: WindowJob): Promise<number> {
  let next = job.remaining.shift();
  while (next) {
    try {
      await capture(next);
      job.count++;
    } catch {
      // One unavailable tab must not stop the rest of the window.
      await logDiagnostic('save-window', 'tab-failed');
    }
    await chrome.storage.session.set({ [key]: job });
    next = job.remaining.shift();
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
      remaining: tabs.flatMap(({ id, url, title, favIconUrl, discarded }) =>
        webUrl(url) ? [{ id, url, title, favIconUrl, discarded }] : []),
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
