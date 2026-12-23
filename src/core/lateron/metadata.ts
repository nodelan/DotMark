// Ported and adapted from LaterOn (MIT License, Copyright (c) 2026 yiiiii).
// Source: content-metadata.js and background.js at a1a531325e4237f94a74a626296261991b16b4e0.

import { asRecord } from '../sync/shared';
import { douyinVideoId, isDouyinUrl, resolveWebUrl, youtubeThumbnailUrls, youtubeVideoId } from './url';

type CoverSource =
  | 'none' | 'generic-skipped' | 'share' | 'image_src' | 'itemprop' | 'douyin'
  | 'douyin-lark' | 'jsonld' | 'poster' | 'background' | 'lazy' | 'biggest' | 'youtube' | 'server';

type TitleSource =
  | 'none' | 'douyin' | 'douyin-lark' | 'dom-headline' | 'share' | 'meta-title'
  | 'jsonld' | 'page-title' | 'youtube' | 'server';

export interface PageMetadata {
  url: string;
  title: string;
  titleSource: TitleSource;
  summary: string;
  siteName: string;
  coverUrl: string;
  coverSource: CoverSource;
  faviconUrl: string;
  videoId?: string;
  expectedVideoId?: string;
}

interface TextFields { title: string; description: string; image: string }
type RemoteUrl = (raw: unknown) => string;
type Meta = (key: string) => string;

const EMPTY_FIELDS: TextFields = { title: '', description: '', image: '' };
const IMAGE_LIMIT = 80;
const IMAGE_METADATA_LIMIT = 8;
const PARAGRAPH_LIMIT = 200;
const SCRIPT_LIMIT = 60;
const HEAD_LIMIT = 200_000;

const SHARE_IMAGE_KEYS = ['og:image:secure_url', 'og:image', 'og:image:url', 'twitter:image', 'twitter:image:src'];
const DESCRIPTION_KEYS = ['og:description', 'description', 'twitter:description'];
const GENERIC_TITLES = new Set([
  '首页', '主页', '登录', '注册', '搜索', '搜索结果', '全部', '分类', '列表', '购物车',
  'loading', 'untitled', '无标题', 'error', 'not found', '404', 'youtube', 'watch', '抖音', 'douyin',
]);
const LAZY_IMAGE_ATTRIBUTES = ['data-src', 'data-original', 'data-lazy-src', 'data-actualsrc', 'data-echo'];
const LAZY_SRCSET_ATTRIBUTES = ['data-srcset', 'data-lazy-srcset'];
const LAZY_IMG_SELECTOR = [...LAZY_IMAGE_ATTRIBUTES, ...LAZY_SRCSET_ATTRIBUTES].map(n => `img[${n}]`).join(', ');
const HEADLINE_SELECTORS = [
  'article h1', 'main h1', 'h1', '[itemprop="headline"]', '#detail-title', '#activity-name', '#article-title',
  '[class*="rich_media_title"]', '[class*="note-title"]', '[class*="article-title"]', '[class*="post-title"]',
  '[class*="entry-title"]', '[class*="detail-title"]', '[class*="video-title"]', '[class*="question-title"]',
];
const SUMMARY_FALLBACK_SELECTORS = [
  '#detail-desc', '.note-desc', '.desc', '[class*="excerpt"]', '[class*="abstract"]', '[class*="summary"]',
];
const ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  ndash: '–', mdash: '—', hellip: '…', middot: '·', laquo: '«', raquo: '»',
};

const squeeze = (value: unknown) => (typeof value === 'string' ? value.slice(0, 8_192).replace(/\s+/g, ' ').trim() : '');
const rec = (value: unknown): Record<string, unknown> => asRecord(value) ?? {};
const sliceNodes = <T>(list: ArrayLike<T>, limit: number): T[] =>
  Array.from({ length: Math.min(limit, list.length) }, (_, i) => list[i]!);

function clip(text: string, max: number): string {
  const points = Array.from(text);
  return points.length > max ? `${points.slice(0, max).join('').trim()}…` : text;
}

function looksGenericImage(url: string): boolean {
  if (!url) return true;
  let path: string;
  try { path = new URL(url).pathname.toLowerCase(); } catch { return true; }
  return /\/(?:fe-platform|fe-static|og-image-default|default-(?:cover|image|thumb|share))\//.test(path)
    || /(?:^|[/_-])(?:favicon|apple-touch-icon|icon|logo|sprite|placeholder|spacer|blank|avatar)(?:[/_.-]|$)/.test(path)
    || /\.svg$/.test(path);
}

const firstCover = (candidates: unknown[], absolute: RemoteUrl) =>
  candidates.map(absolute).find(url => !looksGenericImage(url)) ?? '';

function pageContext(pageUrl: string, baseHref: string | null | undefined, meta: Meta) {
  const host = new URL(pageUrl).hostname.replace(/^www\./, '');
  const base = resolveWebUrl(baseHref, pageUrl) || pageUrl;
  const absolute: RemoteUrl = raw => resolveWebUrl(raw, base);
  const douyin = isDouyinUrl(pageUrl);
  const larkId = douyin ? /\d{10,}/.exec(meta('lark:url:video_iframe_url'))?.[0] : undefined;
  return { host, absolute, douyin, larkId, youtubeId: youtubeVideoId(pageUrl) };
}

function pageIcon(document: Document, absolute: RemoteUrl): string {
  const links = sliceNodes(
    document.querySelectorAll('link[rel~="icon"], link[rel~="apple-touch-icon"], link[rel~="apple-touch-icon-precomposed"]'), 12,
  );
  let icon = '';
  let bestSize = 0;
  for (const link of links) {
    const candidate = absolute(link.getAttribute('href'));
    if (!candidate) continue;
    const sizes = link.getAttribute('sizes') ?? '';
    let size = /\bany\b/i.test(sizes) || /\.svg(?:[?#]|$)/i.test(candidate) ? 256 : 0;
    for (const m of sizes.slice(0, 200).matchAll(/(\d{1,4})x(\d{1,4})/gi)) {
      size = Math.max(size, Math.min(Number(m[1]), Number(m[2])));
    }
    size ||= link.getAttribute('rel')?.includes('apple-touch-icon') ? 120 : 16;
    if (size > bestSize) { bestSize = size; icon = candidate; }
  }
  return icon;
}

function srcsetCover(value: string | null, absolute: RemoteUrl): string {
  if (!value) return '';
  const text = value.slice(0, 16_384);
  // Commas inside a URL are significant; only trailing or post-descriptor commas split candidates.
  const tokens = /[^\s,]\S*/g;
  let best = '';
  let rank = 0;
  for (let i = 0; i < 16; i++) {
    const match = tokens.exec(text);
    if (!match) break;
    const token = match[0];
    let size = 1;
    if (!token.endsWith(',')) {
      const comma = text.indexOf(',', tokens.lastIndex);
      const end = comma === -1 ? text.length : comma;
      const descriptor = text.slice(tokens.lastIndex, end).trim();
      tokens.lastIndex = end + 1;
      if (descriptor) {
        const magnitude = /^(\d+(?:\.\d+)?)[wx]$/.exec(descriptor)?.[1];
        if (!magnitude) continue;
        size = Number(magnitude);
      }
    }
    const url = absolute(token.replace(/,+$/, ''));
    if (Number.isFinite(size) && size > rank && !looksGenericImage(url)) { best = url; rank = size; }
  }
  return best;
}

const responsiveCover = (node: Element, attributes: readonly string[], absolute: RemoteUrl): string =>
  attributes.map(attr => srcsetCover(node.getAttribute(attr), absolute)).find(Boolean) ?? '';

function pictureCover(image: HTMLImageElement, absolute: RemoteUrl): string {
  const picture = image.parentElement;
  if (picture?.localName !== 'picture') return '';
  for (const node of sliceNodes(picture.children, 8)) {
    if (node === image) break;
    if (node.localName !== 'source') continue;
    const media = node.getAttribute('media');
    if (media && !image.ownerDocument.defaultView?.matchMedia?.(media).matches) continue;
    const cover = responsiveCover(node, [...LAZY_SRCSET_ATTRIBUTES, 'srcset'], absolute);
    if (cover) return cover;
  }
  return '';
}

const renderedSize = (node: Element, name: 'width' | 'height'): number => {
  const rendered = name === 'width' ? node.clientWidth : node.clientHeight;
  const declared = Number(node.getAttribute(name));
  return rendered || (Number.isFinite(declared) ? declared : 0);
};

function genericTitle(value: string, host: string, siteName: string): boolean {
  const text = value.toLowerCase();
  return !text || text === host || text === host.split('.')[0] || text === siteName.toLowerCase()
    || GENERIC_TITLES.has(text) || /^[a-z0-9-]+(?:\.[a-z]{2,}){1,2}$/.test(text) || !/[\p{L}\p{N}]/u.test(text);
}

function cleanTitle(value: unknown, names: string[], brandText = ''): string {
  let text = squeeze(value);
  const siteNames = names.filter(name => name.length >= 2).sort((a, b) => b.length - a.length);
  for (let i = 0; i < 3; i++) {
    const lowercase = text.toLowerCase();
    const knownName = siteNames.find(name => {
      if (!lowercase.endsWith(name.toLowerCase())) return false;
      const before = text.slice(0, -name.length).trimEnd();
      return /[|·•\-–—_/]$/.test(before) && before.slice(0, -1).trim().length >= 2;
    });
    if (knownName) { text = text.slice(0, -knownName.length).trimEnd().slice(0, -1).trim(); continue; }
    const fallback = /^(.*?)\s*[|·•\-–—_/]\s*([\p{Script=Han}a-z0-9]{2,10})$/iu.exec(text);
    const head = fallback?.[1]?.trim() ?? '';
    const tail = fallback?.[2]?.toLowerCase();
    if (head.length < 6 || !tail || !brandText.includes(tail)) break;
    text = head;
  }
  return text;
}

function contentTitle(document: Document, host: string, siteName: string): string {
  for (const selector of HEADLINE_SELECTORS) {
    for (const node of sliceNodes(document.querySelectorAll(selector), 10)) {
      if (node.closest('nav, aside, footer, form, [role="banner"], [role="navigation"]')) continue;
      const header = node.closest('header');
      if (header && !header.closest('article, main')) continue;
      const text = squeeze(node.textContent);
      if (text.length >= 2 && !genericTitle(text, host, siteName)) return text;
    }
  }
  return '';
}

function bodySummary(document: Document): string {
  let fallback = '';
  for (const p of sliceNodes(document.querySelectorAll('p'), PARAGRAPH_LIMIT)) {
    if (p.closest('nav, aside, footer, form')) continue;
    const text = squeeze(p.textContent);
    if (text.length < 60) continue;
    if (p.closest('article, main, [role="main"]')) return text;
    fallback ||= text;
  }
  return fallback || SUMMARY_FALLBACK_SELECTORS
    .map(sel => squeeze(document.querySelector(sel)?.textContent)).find(text => text.length >= 20) || '';
}

function structuredFields(scripts: string[], absolute: RemoteUrl): TextFields {
  const fields = { ...EMPTY_FIELDS };
  for (const script of scripts.slice(0, 8)) {
    if (script.length > HEAD_LIMIT) continue;
    let data: unknown;
    try { data = JSON.parse(script); } catch { continue; }
    const graph = rec(data)['@graph'];
    const entries = Array.isArray(data) ? data : Array.isArray(graph) ? graph : [data];
    for (const entry of entries.slice(0, 24)) {
      const value = rec(entry);
      fields.image ||= [value.image, value.thumbnailUrl, value.primaryImageOfPage]
        .flatMap(img => (Array.isArray(img) ? img.slice(0, 8) : [img]))
        .map(item => firstCover([item, rec(item).url, rec(item).contentUrl], absolute))
        .find(Boolean) ?? '';
      fields.description ||= squeeze(value.description) || squeeze(value.abstract);
      fields.title ||= squeeze(value.headline) || squeeze(value.name);
      if (fields.image && fields.description && fields.title) return fields;
    }
  }
  return fields;
}

const cssImage = (value: string | null): string => {
  const raw = /url\(\s*(?:"([^"]+)"|'([^']+)'|([^)]*?))\s*\)/i.exec(value ?? '');
  return raw?.[1] || raw?.[2] || raw?.[3] || '';
};

function layoutImage(nodes: ArrayLike<Element>, limit: number, source: (node: Element) => string, minArea: number): string {
  let bestArea = 0;
  let bestUrl = '';
  for (const node of sliceNodes(nodes, limit)) {
    const area = renderedSize(node, 'width') * renderedSize(node, 'height');
    if (area < minArea || area <= bestArea) continue;
    const url = source(node);
    if (!looksGenericImage(url)) { bestArea = area; bestUrl = url; }
  }
  return bestUrl;
}

function biggestImage(document: Document, absolute: RemoteUrl): string {
  let bestLoaded = '';
  let bestLayout = '';
  let loadedArea = 0;
  let layoutArea = 0;
  for (const image of sliceNodes(document.getElementsByTagName('img'), IMAGE_LIMIT)) {
    const url = firstCover([image.currentSrc], absolute) || pictureCover(image, absolute)
      || responsiveCover(image, ['srcset'], absolute) || firstCover([image.getAttribute('src')], absolute);
    if (!url) continue;
    const natural = image.naturalWidth * image.naturalHeight;
    if (image.naturalWidth >= 320 && image.naturalHeight >= 160 && natural > loadedArea) { bestLoaded = url; loadedArea = natural; }
    const width = renderedSize(image, 'width');
    const height = renderedSize(image, 'height');
    if (width >= 320 && height >= 160 && width * height > layoutArea) { bestLayout = url; layoutArea = width * height; }
  }
  return bestLoaded || bestLayout;
}

function douyinPlayerCover(document: Document, absolute: RemoteUrl): string {
  let fallback = '';
  for (const image of sliceNodes(document.querySelectorAll<HTMLImageElement>('[data-e2e="player-container"] img'), 8)) {
    const url = firstCover([image.currentSrc, image.getAttribute('src')], absolute);
    if (!url) continue;
    if (/(?:PackSourceEnum_AWEME_DETAIL|[?&]sc=origin_cover(?:&|$))/.test(url)) return url;
    fallback ||= url;
  }
  return fallback;
}

function chooseCover(
  document: Document, meta: Meta, absolute: RemoteUrl, shared: string[],
  structuredImage: string, canUseDouyinPlayer: boolean, douyinLarkImage: string,
): Pick<PageMetadata, 'coverUrl' | 'coverSource'> {
  const sources: [CoverSource, () => string][] = [
    ['share', () => firstCover(shared, absolute)],
    ['image_src', () => firstCover([document.querySelector('link[rel~="image_src"]')?.getAttribute('href')], absolute)],
    ['itemprop', () => firstCover([meta('image')], absolute)],
    ['douyin', () => (canUseDouyinPlayer ? douyinPlayerCover(document, absolute) : '')],
    ['douyin-lark', () => firstCover([douyinLarkImage], absolute)],
    ['jsonld', () => structuredImage],
    ['poster', () => firstCover(sliceNodes(document.querySelectorAll('video[poster]'), 6).map(n => n.getAttribute('poster')), absolute)],
    ['background', () => layoutImage(document.querySelectorAll('[style*="background"]'), 40, n => absolute(cssImage(n.getAttribute('style'))), 40_000)],
    ['lazy', () => layoutImage(
      document.querySelectorAll(LAZY_IMG_SELECTOR), 40,
      n => firstCover(LAZY_IMAGE_ATTRIBUTES.map(name => n.getAttribute(name)), absolute) || responsiveCover(n, LAZY_SRCSET_ATTRIBUTES, absolute), 1,
    )],
    ['biggest', () => biggestImage(document, absolute)],
  ];
  for (const [coverSource, find] of sources) {
    const coverUrl = find();
    if (coverUrl) return { coverUrl, coverSource };
  }
  return { coverUrl: '', coverSource: shared.some(Boolean) ? 'generic-skipped' : 'none' };
}

function balancedJson(text: string, start: number): string {
  let depth = 0;
  let quoted = false;
  for (let i = start; i < Math.min(text.length, start + 20_000); i++) {
    const char = text[i];
    if (quoted) { if (char === '\\') i++; else if (char === '"') quoted = false; }
    else if (char === '"') quoted = true;
    else if (char === '{') depth++;
    else if (char === '}' && --depth === 0) return text.slice(start, i + 1);
  }
  return '';
}

function isYoutubeImage(url: string, id: string): boolean {
  if (!url) return false;
  const parsed = new URL(url);
  return /(?:^|\.)ytimg\.com$/.test(parsed.hostname)
    && (parsed.pathname.startsWith(`/vi/${id}/`) || parsed.pathname.startsWith(`/vi_webp/${id}/`));
}

function youtubeEmbedded(document: Document, id: string, absolute: RemoteUrl): TextFields {
  for (const scriptEl of sliceNodes(document.getElementsByTagName('script'), SCRIPT_LIMIT)) {
    const script = scriptEl.textContent?.slice(0, 512_000) ?? '';
    const positions = /"videoDetails"\s*:\s*\{/g;
    for (let j = 0; j < 4 && positions.exec(script); j++) {
      const text = balancedJson(script, positions.lastIndex - 1);
      if (!text) continue;
      try {
        const details = rec(JSON.parse(text));
        if (details.videoId !== id) continue;
        const thumbnails = rec(details.thumbnail).thumbnails;
        const image = Array.isArray(thumbnails)
          ? thumbnails.slice(-12).reverse().map(e => absolute(rec(e).url)).find(u => isYoutubeImage(u, id)) ?? '' : '';
        return { title: squeeze(details.title), description: squeeze(details.shortDescription), image };
      } catch { /* Video state may not be valid JSON during navigation. */ }
    }
  }
  return EMPTY_FIELDS;
}

function youtubeFields(
  document: Document, url: string, id: string, meta: Meta, absolute: RemoteUrl, shared: string[],
): Pick<PageMetadata, 'title' | 'titleSource' | 'summary' | 'coverUrl' | 'coverSource' | 'siteName' | 'videoId'> {
  const embedded = youtubeEmbedded(document, id, absolute);
  const sharedImage = shared.map(absolute).find(image => isYoutubeImage(image, id)) ?? '';
  const currentPlayer = document.querySelector('ytd-watch-flexy[video-id]')?.getAttribute('video-id');
  const readDom = !currentPlayer || currentPlayer === id;
  const liveTitle = readDom ? document.querySelector('ytd-watch-metadata h1, ytd-reel-video-renderer[is-active] h2')?.textContent : '';
  const liveDescription = readDom
    ? document.querySelector('#description-inline-expander, ytd-watch-metadata #description, ytd-reel-video-renderer[is-active] #description')?.textContent : '';
  const title = [liveTitle, embedded.title, readDom ? document.title : '', sharedImage ? meta('og:title') : '']
    .map(value => cleanTitle(value, ['YouTube'])).find(c => !genericTitle(c, 'youtube.com', 'YouTube')) ?? '';
  const rawSummary = squeeze(liveDescription) || embedded.description || (sharedImage ? DESCRIPTION_KEYS.map(meta).find(Boolean) ?? '' : '');
  return {
    title: clip(title, 300), titleSource: title ? 'youtube' : 'none',
    summary: clip(rawSummary.replace(/\s*(?:…|\.\.\.)\s*(?:more|更多)\s*$/i, ''), 300),
    coverUrl: sharedImage || embedded.image || youtubeThumbnailUrls(url)[0] || '',
    coverSource: 'youtube', siteName: 'YouTube', videoId: id,
  };
}

export function extractPageMetadata(document: Document, pageUrl: string): PageMetadata {
  const metaSelector = (key: string) => `meta[property="${key}"], meta[name="${key}"], meta[itemprop="${key}"]`;
  const meta: Meta = key => squeeze(document.querySelector(metaSelector(key))?.getAttribute('content'));
  const { host, absolute, douyin, larkId, youtubeId } = pageContext(pageUrl, document.querySelector('base[href]')?.getAttribute('href'), meta);
  const shared = SHARE_IMAGE_KEYS.flatMap(key =>
    sliceNodes(document.querySelectorAll(metaSelector(key)), IMAGE_METADATA_LIMIT).map(n => squeeze(n.getAttribute('content'))));
  const icon = pageIcon(document, absolute);
  const fallbackIcon = resolveWebUrl('/favicon.ico', pageUrl);
  if (youtubeId) return { url: pageUrl, faviconUrl: icon || fallbackIcon, ...youtubeFields(document, pageUrl, youtubeId, meta, absolute, shared) };

  const panel = douyin ? document.querySelector('[data-e2e="detail-video-info"]') : null;
  const videoId = panel?.getAttribute('data-e2e-aweme-id') || larkId;
  const expectedVideoId = douyinVideoId(pageUrl) || larkId;
  const panelStale = Boolean(expectedVideoId && videoId && videoId !== expectedVideoId);
  const canUseLark = douyin && !(expectedVideoId && larkId && larkId !== expectedVideoId) && (!panelStale || larkId === expectedVideoId);
  const declaredSite = meta('og:site_name') || (douyin ? meta('lark:url:video_brand_name') || '抖音' : '');
  const siteName = declaredSite || host;
  const names = [
    siteName, host, ...host.split('.'), meta('application-name'), meta('apple-mobile-web-app-title'),
    squeeze(document.querySelector('header img[alt], .logo img[alt], #logo img[alt]')?.getAttribute('alt')),
  ];
  const brandText = sliceNodes(document.querySelectorAll('header, nav, footer, [class*="logo"], [class*="brand"], [id*="logo"]'), 12)
    .map(n => (n.textContent ?? '').slice(0, 4000).toLowerCase()).join(' ');
  const jsonLd = panelStale ? EMPTY_FIELDS
    : structuredFields(sliceNodes(document.querySelectorAll('script[type="application/ld+json"]'), 8).map(n => n.textContent ?? ''), absolute);

  const titleCandidates: [TitleSource, unknown][] = [
    ['douyin', panelStale ? null : panel?.querySelector('h1')?.textContent],
    ['douyin-lark', canUseLark ? meta('lark:url:video_title') : ''],
    ...(panelStale ? [] : [
      ['dom-headline', contentTitle(document, host, siteName)],
      ['share', meta('og:title') || meta('twitter:title')],
      ['meta-title', meta('title')],
      ['jsonld', jsonLd.title],
      ['page-title', document.title],
    ] as [TitleSource, unknown][]),
  ];
  const titleCandidate = titleCandidates
    .map(([source, candidate]) => ({ source, text: cleanTitle(candidate, names, brandText) }))
    .find(({ text }) => !genericTitle(text, host, declaredSite));

  let summary = panelStale ? '' : DESCRIPTION_KEYS.map(meta).find(Boolean) || jsonLd.description || '';
  if (!summary && !douyin) summary = bodySummary(document);
  if (douyin && summary) {
    const authorInfo = /[-–—]\s*([^\-–—]{2,24}?于\d{6,8}发布在抖音[^。！!]*)/.exec(summary);
    summary = (authorInfo?.[1] || summary).replace(/[，,]?\s*来抖音[，,]\s*记录美好生活[！!]?/g, '').trim();
  }

  const larkCover = canUseLark ? meta('lark:url:video_cover_image_url') : '';
  const staleCoverUrl = panelStale ? firstCover([larkCover], absolute) : '';
  const cover = panelStale
    ? { coverUrl: staleCoverUrl, coverSource: (staleCoverUrl ? 'douyin-lark' : 'none') as CoverSource }
    : chooseCover(document, meta, absolute, shared, jsonLd.image, douyin, larkCover);

  return {
    url: pageUrl, title: clip(titleCandidate?.text ?? '', douyin ? 140 : 300),
    titleSource: titleCandidate?.source ?? 'none', summary: clip(summary, 300), siteName,
    faviconUrl: icon || (douyin ? absolute(meta('lark:url:video_icon_url')) : '') || fallbackIcon,
    videoId, expectedVideoId, ...cover,
  };
}

function decodeEntities(value: string): string {
  return value.replace(/&(#(?:x[\da-f]+|\d+)|[a-z]+);/gi, (match: string, entity: string) => {
    const name = entity.toLowerCase();
    if (!name.startsWith('#')) return Object.hasOwn(ENTITIES, name) ? ENTITIES[name] ?? match : match;
    const hex = name.startsWith('#x');
    const numeric = Number.parseInt(name.slice(hex ? 2 : 1), hex ? 16 : 10);
    return numeric > 0 && numeric <= 0x10FFFF && !(numeric >= 0xD800 && numeric <= 0xDFFF)
      ? String.fromCodePoint(numeric) : '\uFFFD';
  });
}

function readAttributes(tag: string, name: string): Map<string, string> {
  const attributes = new Map<string, string>();
  const pattern = /([^\s=/<>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>\x60]+)))?/g;
  pattern.lastIndex = name.length + 1;
  for (const [, attrName, double, single, bare] of tag.replace(/\/?>$/, '').matchAll(pattern)) {
    const key = attrName?.toLowerCase();
    if (key && !attributes.has(key)) attributes.set(key, decodeEntities(double ?? single ?? bare ?? ''));
  }
  return attributes;
}

function readResponseHead(html: string) {
  const head = html.slice(0, HEAD_LIMIT);
  const data = { metadata: new Map<string, string[]>(), links: new Map<string, string>(), title: '', base: '', jsonLd: [] as string[] };
  const tags = /<!--|<\/?([a-z][\w:-]*)\b(?:[^<>"']|"[^"]*"|'[^']*')*>/gi;
  const rawElements = new Set(['script', 'style', 'title', 'noscript', 'template']);
  let match: RegExpExecArray | null;
  while ((match = tags.exec(head))) {
    const tag = match[0];
    if (tag === '<!--') {
      const end = head.indexOf('-->', tags.lastIndex);
      if (end < 0) break;
      tags.lastIndex = end + 3;
      continue;
    }
    const name = match[1]?.toLowerCase();
    const closing = tag.startsWith('</');
    if (name === 'body' || (name === 'head' && closing)) break;
    if (!name || closing) continue;
    if (rawElements.has(name)) {
      const end = new RegExp(`</${name}\\s*>`, 'gi');
      end.lastIndex = tags.lastIndex;
      const closingMatch = end.exec(head);
      if (!closingMatch) break;
      const content = head.slice(tags.lastIndex, closingMatch.index);
      tags.lastIndex = end.lastIndex;
      if (name === 'title') data.title ||= decodeEntities(content);
      if (name === 'script' && data.jsonLd.length < 8 && readAttributes(tag, name).get('type')?.toLowerCase() === 'application/ld+json') {
        data.jsonLd.push(content);
      }
      continue;
    }
    const attrs = readAttributes(tag, name);
    if (name === 'base') {
      data.base ||= attrs.get('href') ?? '';
    } else if (name === 'meta') {
      const content = attrs.get('content');
      const key = (attrs.get('property') || attrs.get('name') || attrs.get('itemprop'))?.toLowerCase();
      if (content && key) {
        const values = data.metadata.get(key);
        if (!values) data.metadata.set(key, [squeeze(content)]);
        else if (values.length < IMAGE_METADATA_LIMIT) values.push(squeeze(content));
      }
    } else if (name === 'link') {
      const href = attrs.get('href');
      if (href) for (const key of attrs.get('rel')?.toLowerCase().split(/\s+/) ?? []) if (!data.links.has(key)) data.links.set(key, href);
    }
  }
  return data;
}

/** Reads an inert, bounded HTML response in MV3 workers where DOMParser is unavailable. */
export function extractServerMetadata(html: string, pageUrl: string): PageMetadata {
  const head = readResponseHead(html);
  const meta: Meta = key => head.metadata.get(key)?.[0] ?? '';
  const { host, absolute, douyin, larkId, youtubeId } = pageContext(pageUrl, head.base, meta);
  const structured = structuredFields(head.jsonLd, absolute);
  const videoId = douyinVideoId(pageUrl);
  const larkIsCurrent = douyin && (!videoId || !larkId || videoId === larkId);
  const lark = (key: string) => (larkIsCurrent ? meta(`lark:url:video_${key}`) : '');
  const siteName = youtubeId ? 'YouTube' : meta('og:site_name') || lark('brand_name') || host;
  const titleCandidates = [lark('title'), meta('og:title'), meta('twitter:title'), meta('title'), structured.title, head.title];
  const coverCandidates = [
    ...SHARE_IMAGE_KEYS.flatMap(key => head.metadata.get(key) ?? []),
    lark('cover_image_url'), head.links.get('image_src'), meta('image'), structured.image,
  ];
  const shareBelongsToVideo = !youtubeId || coverCandidates.some(c => isYoutubeImage(absolute(c), youtubeId));
  const title = shareBelongsToVideo
    ? titleCandidates.map(c => cleanTitle(c, [siteName, host, ...host.split('.')])).find(c => !genericTitle(c, host, siteName)) || '' : '';
  const coverUrl = youtubeId
    ? coverCandidates.map(absolute).find(c => isYoutubeImage(c, youtubeId)) || youtubeThumbnailUrls(pageUrl)[0] || ''
    : firstCover(coverCandidates, absolute);
  return {
    url: pageUrl, title: clip(title, douyin ? 140 : 300), titleSource: title ? 'server' : 'none',
    summary: shareBelongsToVideo ? clip(DESCRIPTION_KEYS.map(meta).find(Boolean) || structured.description, 300) : '',
    siteName, coverUrl, coverSource: coverUrl ? 'server' : 'none',
    faviconUrl: absolute(head.links.get('icon')) || absolute(head.links.get('apple-touch-icon')) || absolute(lark('icon_url')),
  };
}
