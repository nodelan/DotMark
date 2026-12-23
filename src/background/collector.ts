// Ported and adapted from LaterOn (MIT License, Copyright (c) 2026 yiiiii).
// Source: background.js at a1a531325e4237f94a74a626296261991b16b4e0.
import { logCapture, pageOriginPattern, savePage, webUrl, type PageCaptureMetadata } from '../core/db/library';
import { extractServerMetadata, type PageMetadata } from '../core/lateron/metadata';
import { canonicalKey, isDouyinUrl, youtubeThumbnailUrls } from '../core/lateron/url';

export type CaptureTarget = Partial<Pick<chrome.tabs.Tab, 'id' | 'url' | 'title' | 'favIconUrl' | 'discarded'>>;

const maxCaptureMs = 3000;
const savePreviewMs = 400;
const snapshotLifetimeMs = 15_000;
const maxSnapshots = 32;
const snapshots = new Map<number, { url: string; expires: number; page: Promise<PageMetadata | undefined> }>();

export const invalidateCapturePreview = (tabId?: number) => {
  if (tabId === undefined) snapshots.clear(); else snapshots.delete(tabId);
};

async function within<T>(task: Promise<T>, timeLeft: number): Promise<T | undefined> {
  let timer: number | undefined;
  try {
    return await Promise.race([
      task,
      new Promise<undefined>(resolve => { timer = globalThis.setTimeout(resolve, Math.max(0, timeLeft)); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// Scripting serializes this function when the current tab grants temporary site access; must stay self-contained.
async function fetchHtmlHead(href: string, deadline: number): Promise<{ html: string; finalUrl: string }> {
  const timeLeft = deadline - Date.now();
  if (timeLeft <= 0 || (typeof document !== 'undefined' && location.origin !== new URL(href).origin)) return { html: '', finalUrl: href };
  const response = await fetch(href, {
    credentials: 'omit', referrerPolicy: 'no-referrer',
    redirect: 'error',
    signal: AbortSignal.timeout(timeLeft),
  });
  if (!response.body) return { html: '', finalUrl: href };
  const abort = (finalUrl = href) => { void response.body!.cancel().catch(() => {}); return { html: '', finalUrl }; };
  const finalUrl = response.url || href;
  try {
    const parsed = new URL(finalUrl);
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password) return abort();
  } catch { return abort(); }
  if (!response.ok || !/text\/html|application\/xhtml\+xml/i.test(response.headers.get('content-type') ?? '')) return abort(finalUrl);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let remaining = 200_000;
  let html = '';
  try {
    while (remaining > 0) {
      const { done, value } = await reader.read();
      if (done) break;
      const part = value.subarray(0, remaining);
      html += decoder.decode(part, { stream: true });
      remaining -= part.byteLength;
      if (/<\/head\s*>/i.test(html)) break;
    }
    return { html: html + decoder.decode(), finalUrl };
  } finally {
    void reader.cancel().catch(() => {});
  }
}

const maxRedirectHops = 3;

// Service-worker-only fetch that validates host permission on every redirect hop before following.
async function fetchHtmlHeadWithAuthorizedRedirects(href: string, deadline: number): Promise<{ html: string; finalUrl: string }> {
  let currentHref = href;
  for (let hop = 0; hop <= maxRedirectHops; hop++) {
    const timeLeft = deadline - Date.now();
    if (timeLeft <= 0) return { html: '', finalUrl: currentHref };
    const response = await fetch(currentHref, {
      credentials: 'omit', referrerPolicy: 'no-referrer',
      redirect: 'manual',
      signal: AbortSignal.timeout(timeLeft),
    });
    if (response.type === 'opaqueredirect') {
      void response.body?.cancel().catch(() => {});
      return { html: '', finalUrl: currentHref };
    }
    if (response.status >= 300 && response.status < 400) {
      const locationHeader = response.headers.get('location') ?? undefined;
      void response.body?.cancel().catch(() => {});
      if (hop >= maxRedirectHops || !locationHeader) return { html: '', finalUrl: currentHref };
      const nextUrl = webUrl(locationHeader, currentHref);
      if (!nextUrl) return { html: '', finalUrl: currentHref };
      const nextPattern = pageOriginPattern(nextUrl.href);
      if (!nextPattern || !await within(chrome.permissions.contains({ origins: [nextPattern] }), deadline - Date.now())) {
        return { html: '', finalUrl: currentHref };
      }
      currentHref = nextUrl.href;
      continue;
    }
    if (!response.body) return { html: '', finalUrl: currentHref };
    const abort = (finalUrl = currentHref) => { void response.body!.cancel().catch(() => {}); return { html: '', finalUrl }; };
    const finalUrl = response.url || currentHref;
    const parsedFinal = webUrl(finalUrl);
    if (!parsedFinal) return abort();
    if (!response.ok || !/text\/html|application\/xhtml\+xml/i.test(response.headers.get('content-type') ?? '')) return abort(finalUrl);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let remaining = 200_000;
    let html = '';
    try {
      while (remaining > 0) {
        const { done, value } = await reader.read();
        if (done) break;
        const part = value.subarray(0, remaining);
        html += decoder.decode(part, { stream: true });
        remaining -= part.byteLength;
        if (/<\/head\s*>/i.test(html)) break;
      }
      return { html: html + decoder.decode(), finalUrl };
    } finally {
      void reader.cancel().catch(() => {});
    }
  }
  return { html: '', finalUrl: currentHref };
}

async function refetch(url: URL, deadline: number, tabId?: number, allowRedirect = false) {
  let hadAccess = tabId !== undefined;
  if (Date.now() >= deadline) return { hadAccess };
  try {
    const pattern = pageOriginPattern(url.href);
    let fetched: { html: string; finalUrl: string } | undefined;
    if (pattern && await within(chrome.permissions.contains({ origins: [pattern] }), deadline - Date.now())) {
      hadAccess = true;
      fetched = allowRedirect
        ? await fetchHtmlHeadWithAuthorizedRedirects(url.href, deadline)
        : await fetchHtmlHead(url.href, deadline);
    } else if (tabId !== undefined && Date.now() < deadline) {
      const results = await within(chrome.scripting.executeScript({
        target: { tabId }, func: fetchHtmlHead, args: [url.href, deadline], injectImmediately: true,
      }), deadline - Date.now());
      fetched = results?.find(r => r.frameId === 0)?.result;
    }
    return { metadata: fetched?.html ? extractServerMetadata(fetched.html, fetched.finalUrl) : undefined, hadAccess };
  } catch {
    return { hadAccess };
  }
}

async function extractFromTab(tabId: number, expectedKey: string, timeLeft: number): Promise<PageMetadata | undefined> {
  if (timeLeft <= 0) return undefined;
  try {
    const result = await within(chrome.scripting.executeScript({
      target: { tabId }, files: ['metadata-extractor.js'], injectImmediately: true,
    }), timeLeft);
    const page = result?.find(f => f.frameId === 0)?.result as PageMetadata | undefined;
    return page && canonicalKey(page.url) === expectedKey ? page : undefined;
  } catch {
    return undefined;
  }
}

function domSnapshot(tabId: number, url: URL, key: string, retryUnavailable: boolean): Promise<PageMetadata | undefined> {
  const cached = snapshots.get(tabId);
  if (cached?.url === url.href && cached.expires > Date.now()) {
    // A pending preview may have started before the user granted site access.
    return retryUnavailable ? cached.page.then(page => page ?? domSnapshot(tabId, url, key, false)) : cached.page;
  }
  const page = extractFromTab(tabId, key, isDouyinUrl(url.href) ? 900 : 1150).then(result => {
    if (snapshots.get(tabId)?.page === page && result?.url !== url.href) snapshots.delete(tabId);
    return result;
  });
  snapshots.delete(tabId);
  snapshots.set(tabId, { url: url.href, expires: Date.now() + snapshotLifetimeMs, page });
  if (snapshots.size > maxSnapshots) {
    const oldest = snapshots.keys().next().value;
    if (oldest !== undefined) snapshots.delete(oldest);
  }
  return page;
}

const stillSettling = (page: PageMetadata) => Boolean(page.videoId && page.expectedVideoId && page.videoId !== page.expectedVideoId);
const hasWeakTitle = (page?: PageMetadata) => !page?.title || (page.coverSource === 'generic-skipped' && page.titleSource !== 'dom-headline');

function describePage(target: CaptureTarget, url: URL, page?: PageMetadata, remote?: PageMetadata) {
  const [primaryText, fallbackText] = hasWeakTitle(page) && remote?.title ? [remote, page] : [page, remote];
  const videoCover = youtubeThumbnailUrls(url.href)[0];
  const rootIcon = new URL('/favicon.ico', url).href;
  const pageIcon = page?.faviconUrl;
  const metadata: PageCaptureMetadata = {
    url: url.href,
    title: primaryText?.title || fallbackText?.title || (page && stillSettling(page) ? '' : target.title) || '',
    summary: primaryText?.summary || fallbackText?.summary || '',
    siteName: page?.siteName || remote?.siteName || '',
    coverUrl: page?.coverUrl || remote?.coverUrl || videoCover || '',
    faviconUrl: (pageIcon !== rootIcon ? pageIcon : '') || target.favIconUrl || remote?.faviconUrl || pageIcon || rootIcon,
  };
  const coverSource: PageMetadata['coverSource'] = page?.coverUrl ? page.coverSource : remote?.coverUrl ? 'server' : videoCover ? 'youtube' : 'none';
  return { metadata, coverSource, canReadPage: Boolean(page), canFetchCover: Boolean(page) };
}

function startInspection(target: CaptureTarget, retryUnavailable: boolean) {
  const url = webUrl(target.url);
  const key = url && canonicalKey(url.href);
  if (!url || !key) throw new Error('NO_WEB_PAGE');
  const deadline = Date.now() + maxCaptureMs;
  const tabId = target.discarded ? undefined : target.id;
  const snapshot = tabId === undefined ? Promise.resolve(undefined) : domSnapshot(tabId, url, key, retryUnavailable);
  const finish = async () => {
    let page = await snapshot;
    if (tabId !== undefined && page && stillSettling(page)) {
      const pollUntil = Math.min(deadline, Date.now() + 850);
      while (Date.now() + 150 < pollUntil && stillSettling(page)) {
        await new Promise(resolve => setTimeout(resolve, 150));
        const updated = await extractFromTab(tabId, key, pollUntil - Date.now());
        if (!updated) break;
        page = updated;
      }
    }
    const remote = !page?.coverUrl || hasWeakTitle(page) ? await refetch(url, deadline, page ? tabId : undefined) : undefined;
    const inspection = describePage(target, url, page, remote?.metadata);
    return { ...inspection, canFetchCover: inspection.canReadPage || Boolean(remote?.hadAccess) };
  };
  return { url, snapshot, finish };
}

export async function inspectPage(target: CaptureTarget, allowRefetch = false) {
  const { url, snapshot, finish } = startInspection(target, allowRefetch);
  return allowRefetch ? finish() : describePage(target, url, await snapshot);
}

export async function inspectQuickCapture(target: CaptureTarget) {
  const { url, snapshot, finish } = startInspection(target, true);
  const page = await within(snapshot, savePreviewMs);
  const initial = describePage(target, url, page);
  return { initial, finish, needsEnrichment: !initial.metadata.coverUrl || hasWeakTitle(page) };
}

export async function inspectBookmarkUrl(href: string, title?: string) {
  const url = webUrl(href);
  if (!url || !canonicalKey(url.href)) throw new Error('NO_WEB_PAGE');
  const remote = await refetch(url, Date.now() + maxCaptureMs, undefined, true);
  const videoCover = youtubeThumbnailUrls(url.href)[0] ?? '';
  const metadata: PageCaptureMetadata = {
    url: url.href, title: remote.metadata?.title || title || '', summary: remote.metadata?.summary || '',
    siteName: remote.metadata?.siteName || '', coverUrl: remote.metadata?.coverUrl || videoCover,
    // Keep faviconUrl empty unless discovered in the page so the UI falls back to Chrome's local _favicon cache.
    faviconUrl: remote.metadata?.faviconUrl || '',
  };
  const coverSource: PageMetadata['coverSource'] = remote.metadata?.coverUrl ? 'server' : videoCover ? 'youtube' : 'none';
  return { metadata, coverSource, canReadPage: false, canFetchCover: Boolean(remote.hadAccess) };
}

export async function capture(target: CaptureTarget, projectId?: string | null) {
  const { metadata, coverSource } = await inspectPage(target, true);
  const item = await savePage(metadata, projectId);
  await logCapture(coverSource);
  return item;
}
