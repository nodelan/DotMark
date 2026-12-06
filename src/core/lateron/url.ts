// Ported and adapted from LaterOn (MIT License, Copyright (c) 2026 yiiiii).
// Source: url-utils.js, library.js and background.js at a1a531325e4237f94a74a626296261991b16b4e0.

const YOUTUBE_HOSTS = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'music.youtube.com',
  'youtube-nocookie.com',
  'www.youtube-nocookie.com',
]);
const YOUTUBE_SHORT_HOSTS = new Set(['youtu.be', 'www.youtu.be']);
const TRACKING_PARAM = /^(?:utm_|mc_|(?:fbclid|gclid|ref|spm|igshid)$)/i;
const YOUTUBE_THUMBNAILS = ['maxresdefault', 'hq720', 'hqdefault', 'mqdefault'];

function webUrl(input: string): URL | undefined {
  try {
    const parsed = new URL(input);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return parsed;
  } catch {
    // Browser extension pages and incomplete URLs cannot be collected.
  }
}

function videoIdFromYoutubeUrl(parsed: URL): string | undefined {
  if (parsed.port) return;
  let id: string | null | undefined;
  if (YOUTUBE_SHORT_HOSTS.has(parsed.hostname)) {
    id = /^\/([^/]+)\/?$/.exec(parsed.pathname)?.[1];
  } else if (YOUTUBE_HOSTS.has(parsed.hostname)) {
    id = /^\/watch\/?$/.test(parsed.pathname)
      ? parsed.searchParams.get('v')
      : /^\/(?:shorts|embed|live|v)\/([^/]+)\/?$/.exec(parsed.pathname)?.[1];
  }
  return id && /^[\w-]{11}$/.test(id) ? id : undefined;
}

export function youtubeVideoId(input: string): string | undefined {
  const parsed = webUrl(input);
  return parsed && videoIdFromYoutubeUrl(parsed);
}

export function youtubeThumbnailUrls(input: string): string[] {
  const id = youtubeVideoId(input);
  return id ? YOUTUBE_THUMBNAILS.map((name) => `https://i.ytimg.com/vi/${id}/${name}.jpg`) : [];
}

export function canonicalKey(input: string): string | undefined {
  const parsed = webUrl(input);
  if (!parsed || parsed.username || parsed.password) return;

  const videoId = videoIdFromYoutubeUrl(parsed);
  if (videoId) return `https://youtube.com/watch?v=${videoId}`;

  const host = parsed.host.replace(/^www\./i, '');
  const path = parsed.pathname.replace(/\/+$/, '') || '/';
  const entries = Array.from(parsed.searchParams)
    .filter(([name]) => !TRACKING_PARAM.test(name))
    .sort(([first], [second]) => first < second ? -1 : first > second ? 1 : 0);
  const search = entries.map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`).join('&');
  const route = /^#(?:\/|!)/.test(parsed.hash) ? parsed.hash : '';
  return `${parsed.protocol}//${host}${path}${search ? `?${search}` : ''}${route}`;
}

export function isDouyinUrl(input: string): boolean {
  const parsed = webUrl(input);
  return Boolean(parsed && /(?:^|\.)(?:douyin|iesdouyin)\.com$/.test(parsed.hostname));
}

export function douyinVideoId(input: string): string | undefined {
  if (!isDouyinUrl(input)) return;
  const parsed = new URL(input);
  const pathnameId = /^\/(?:video|note)\/(\d{10,})(?:\/|$)/.exec(parsed.pathname)?.[1];
  return [pathnameId, parsed.searchParams.get('modal_id'), parsed.searchParams.get('vid')]
    .find((candidate): candidate is string => Boolean(candidate && /^\d{10,}$/.test(candidate)));
}
