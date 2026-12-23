import type { Language, NoteAnchor, Theme } from '../db/types';
import { sendReadingBridgeMessage } from './reading-position';
import { canonicalKey, resolveWebUrl } from './url';

export const MAX_PAGE_BLOCKS = 200;
export const ANCHOR_HIGHLIGHT_DURATION_MS = 2000;
export const ANCHOR_HIGHLIGHT_ATTR = 'data-dotmark-anchor-pulse';

const NOISE_SELECTOR = [
  'nav', 'header', 'footer', 'aside', 'script', 'style', 'noscript', 'template', 'svg', 'iframe', 'form',
  '[role="navigation"]', '[role="banner"]', '[role="contentinfo"]', '[aria-hidden="true"]', '[hidden]', '[data-dotmark]',
].join(', ');
const HEADING_SELECTOR = 'h1, h2, h3, h4, h5, h6';
const HEADING_TAGS = new Set(['H1', 'H2', 'H3', 'H4', 'H5', 'H6']);
const BLOCK_SELECTOR = `${HEADING_SELECTOR}, p, li, blockquote, pre, dd, dt, td, figcaption`;
const CONTAINER_BLOCK_TAGS = new Set(['LI', 'BLOCKQUOTE', 'DD', 'TD']);
const INNER_BLOCK_SELECTOR = `p, li, blockquote, pre, ${HEADING_SELECTOR}`;
const NOT_FOUND_JUMP: AnchorJumpOutcome = { ok: false, tier: 'not-found', degraded: true };

interface PageBlock {
  blockId: string; tagName: string; text: string; exactQuote: string;
  heading?: string; headingId?: string; prefix?: string; suffix?: string; imageUrl?: string;
}

export type AnchorMatchTier = 'exact-context' | 'exact-quote' | 'heading-fallback' | 'not-found';
interface AnchorLocationResult { tier: AnchorMatchTier; element: Element | null; degraded: boolean }
export interface ExtractBlocksMessage { type: 'DOTMARK_EXTRACT_BLOCKS'; url?: string }
export interface CaptureAnchorMessage { type: 'DOTMARK_CAPTURE_ANCHOR'; url?: string }
export interface JumpToAnchorMessage { type: 'DOTMARK_JUMP_TO_ANCHOR'; anchor: NoteAnchor; language?: Language; theme?: Theme }
interface AnchorJumpOutcome { ok: boolean; tier: AnchorMatchTier; degraded: boolean }
interface CandidateElement { element: Element; tagName: string; text: string; heading?: string; headingId?: string }
interface AnchorMetaOptions {
  heading?: string; headingId?: string; prefix?: string; suffix?: string; imageUrl?: string; blockId?: string; point?: string;
}

const normalizeWs = (text: string) => text.replace(/\s+/g, ' ').trim();
const normalizeMatch = (text: string) => normalizeWs(text).toLowerCase();
const isInsideNoise = (element: Element) => Boolean(element.closest(NOISE_SELECTOR));
const encodeFragment = (value: string) => encodeURIComponent(value).replace(/-/g, '%2D');

function shortHash(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) hash = Math.imul(hash ^ input.charCodeAt(i), 0x01000193);
  return (hash >>> 0).toString(16).padStart(8, '0').slice(0, 6);
}

/** Code-point-safe slice so UTF-16 surrogate pairs (emoji, CJK-B) never split before URI encoding. */
function trimEdgeForFragment(text: string, maxChars: number, fromEnd: boolean): string {
  const cleaned = normalizeWs(text);
  if (!cleaned) return '';
  const points = Array.from(cleaned);
  if (points.length <= maxChars) return cleaned;
  const slice = (fromEnd ? points.slice(-maxChars) : points.slice(0, maxChars)).join('');
  if (fromEnd) {
    const spaceIdx = slice.indexOf(' ');
    return spaceIdx > 0 && spaceIdx < slice.length - 6 ? slice.slice(spaceIdx + 1).trim() : slice.trim();
  }
  const spaceIdx = slice.lastIndexOf(' ');
  return spaceIdx >= 8 ? slice.slice(0, spaceIdx).trim() : slice.trim();
}

const clampQuote = (text: string, maxChars = 140) => trimEdgeForFragment(text, maxChars, false);
const edgeOrUndefined = (text: string | undefined, fromEnd: boolean) =>
  (text ? trimEdgeForFragment(text, 32, fromEnd) || undefined : undefined);
const summarizePoint = (quote: string, maxChars = 72): string => {
  const cleaned = normalizeWs(quote);
  return Array.from(cleaned).length <= maxChars ? cleaned : `${trimEdgeForFragment(cleaned, maxChars - 1, false)}…`;
};

export function buildTextFragmentUrl(
  pageUrl: string,
  anchor: Pick<NoteAnchor, 'exactQuote' | 'prefix' | 'suffix' | 'headingId'>,
): string {
  const normalizedUrl = resolveWebUrl(pageUrl);
  if (!normalizedUrl) return pageUrl;
  const hashIdx = normalizedUrl.indexOf('#');
  const baseUrl = hashIdx >= 0 ? normalizedUrl.slice(0, hashIdx) : normalizedUrl;
  const cleanHash = hashIdx >= 0 ? (normalizedUrl.slice(hashIdx).split(':~:')[0] ?? '') : '';
  const spaRoute = /^#(?:\/|!)/.test(cleanHash) ? cleanHash : '';
  const quote = normalizeWs(anchor.exactQuote);
  if (!quote) {
    if (spaRoute) return `${baseUrl}${spaRoute}`;
    return anchor.headingId ? `${baseUrl}#${encodeURIComponent(anchor.headingId)}` : baseUrl;
  }

  const prefix = anchor.prefix ? trimEdgeForFragment(anchor.prefix, 24, true) : '';
  const suffix = anchor.suffix ? trimEdgeForFragment(anchor.suffix, 24, false) : '';
  let textTerm: string;
  if (Array.from(quote).length > 84) {
    const start = trimEdgeForFragment(quote, 32, false);
    const end = trimEdgeForFragment(quote, 32, true);
    textTerm = start && end && start !== end
      ? `${encodeFragment(start)},${encodeFragment(end)}`
      : encodeFragment(trimEdgeForFragment(quote, 84, false));
  } else {
    textTerm = encodeFragment(quote);
  }
  const parts = [...(prefix ? [`${encodeFragment(prefix)}-`] : []), textTerm, ...(suffix ? [`-${encodeFragment(suffix)}`] : [])];
  return spaRoute
    ? `${baseUrl}${spaRoute}:~:text=${parts.join(',')}`
    : `${baseUrl}#:~:text=${parts.join(',')}`;
}

function resolveHeadingId(headingEl: Element): string | undefined {
  const direct = headingEl.getAttribute('id')?.trim();
  if (direct) return direct;
  const nested = headingEl.querySelector('[id], a[name]');
  return nested?.getAttribute('id')?.trim() || nested?.getAttribute('name')?.trim() || undefined;
}

function pickContentRoot(doc: Document): Element | null {
  const main = doc.querySelector('main, [role="main"]');
  if (main && normalizeWs(main.textContent ?? '').length >= 120) return main;
  const articles = doc.querySelectorAll('article');
  if (articles.length === 1 && normalizeWs(articles[0]!.textContent ?? '').length >= 120) return articles[0]!;
  return doc.body ?? doc.documentElement;
}

function findNearbyImageUrl(element: Element, pageUrl: string): string | undefined {
  const imgs = [
    element.querySelector('img'),
    element.closest('figure')?.querySelector('img') ?? null,
    element.previousElementSibling?.tagName === 'IMG' ? element.previousElementSibling : null,
    element.nextElementSibling?.tagName === 'IMG' ? element.nextElementSibling : null,
  ];
  for (const img of imgs) {
    const valid = img ? resolveWebUrl(img.getAttribute('src') || img.getAttribute('data-src'), pageUrl) : '';
    if (valid) return valid;
  }
  return undefined;
}

function collectCandidateElements(doc: Document, maxCount = Number.POSITIVE_INFINITY): CandidateElement[] {
  const root = pickContentRoot(doc);
  if (!root) return [];
  const candidates: CandidateElement[] = [];
  let heading: string | undefined;
  let headingId: string | undefined;

  for (const element of Array.from(root.querySelectorAll(BLOCK_SELECTOR))) {
    if (isInsideNoise(element)) continue;
    const tagName = element.tagName.toUpperCase();
    const text = normalizeWs(element.textContent ?? '');
    if (!text) continue;
    if (HEADING_TAGS.has(tagName)) { heading = text.slice(0, 160); headingId = resolveHeadingId(element); continue; }
    // Avoid duplicating outer wrappers like <li><p>...</p></li> when leaf blocks exist inside.
    if ((CONTAINER_BLOCK_TAGS.has(tagName) && element.querySelector(INNER_BLOCK_SELECTOR)) || text.length < 8) continue;
    candidates.push({ element, tagName: tagName.toLowerCase(), text, heading, headingId });
    if (candidates.length >= maxCount) break;
  }
  return candidates;
}

function buildBlock(candidates: CandidateElement[], index: number, pageUrl: string): PageBlock {
  const current = candidates[index]!;
  const clippedText = current.text.slice(0, 600);
  const exactQuote = clampQuote(clippedText, 140);
  const quoteIdx = clippedText.indexOf(exactQuote);
  const trailing = quoteIdx >= 0 ? clippedText.slice(quoteIdx + exactQuote.length).trim() : '';
  const prefix = edgeOrUndefined(candidates[index - 1]?.text, true);
  const suffix = edgeOrUndefined(trailing || candidates[index + 1]?.text, false);
  const imageUrl = findNearbyImageUrl(current.element, pageUrl);
  return {
    blockId: `B${index + 1}`, tagName: current.tagName, text: clippedText, exactQuote,
    ...(current.heading ? { heading: current.heading } : {}),
    ...(current.headingId ? { headingId: current.headingId } : {}),
    ...(prefix ? { prefix } : {}), ...(suffix ? { suffix } : {}), ...(imageUrl ? { imageUrl } : {}),
  };
}

export function extractPageBlocks(doc: Document, pageUrl: string, maxBlocks = MAX_PAGE_BLOCKS): PageBlock[] {
  const limit = Math.max(1, Math.min(MAX_PAGE_BLOCKS, Math.floor(maxBlocks)));
  // Collect one extra block so the last returned block still gets its trailing suffix context.
  const candidates = collectCandidateElements(doc, limit + 1);
  const count = Math.min(limit, candidates.length);
  const blocks: PageBlock[] = [];
  for (let i = 0; i < count; i++) blocks.push(buildBlock(candidates, i, pageUrl));
  return blocks;
}

function createAnchor(pageUrl: string, blockId: string, exactQuote: string, options?: AnchorMetaOptions): NoteAnchor {
  const fields: Omit<NoteAnchor, 'textFragmentUrl'> = {
    blockId, point: summarizePoint(options?.point?.trim() || exactQuote), exactQuote,
    ...(options?.heading ? { heading: options.heading.slice(0, 160) } : {}),
    ...(options?.headingId ? { headingId: options.headingId } : {}),
    ...(options?.prefix ? { prefix: options.prefix } : {}),
    ...(options?.suffix ? { suffix: options.suffix } : {}),
    ...(options?.imageUrl ? { imageUrl: options.imageUrl } : {}),
  };
  return { ...fields, textFragmentUrl: buildTextFragmentUrl(pageUrl, fields) };
}

export const compileBlockAnchor = (pageUrl: string, block: PageBlock, point?: string): NoteAnchor =>
  createAnchor(pageUrl, block.blockId, clampQuote(block.exactQuote || block.text, 160), { ...block, point });

export function buildManualSelectionAnchor(pageUrl: string, selectionText: string, options?: AnchorMetaOptions): NoteAnchor | null {
  const exactQuote = clampQuote(selectionText, 200);
  if (!exactQuote) return null;
  const prefix = edgeOrUndefined(options?.prefix, true);
  const suffix = edgeOrUndefined(options?.suffix, false);
  const imageUrl = resolveWebUrl(options?.imageUrl, pageUrl) || undefined;
  const blockId = options?.blockId || `M-${shortHash(`${exactQuote}|${prefix ?? ''}|${suffix ?? ''}`)}`;
  return createAnchor(pageUrl, blockId, exactQuote, { ...options, prefix, suffix, imageUrl });
}

function closestBlockContainer(node: Node | null): Element | null {
  let current: Node | null = node;
  while (current && current.nodeType !== 1) current = current.parentNode;
  const el = current as Element | null;
  return el ? (el.closest(BLOCK_SELECTOR) ?? el.closest('div, section, article') ?? el) : null;
}

function findHeadingBeforeElement(doc: Document, target: Element): { heading?: string; headingId?: string } {
  const root = pickContentRoot(doc) ?? doc.documentElement;
  if (!root) return {};
  let matched: Element | undefined;
  for (const heading of Array.from(root.querySelectorAll(HEADING_SELECTOR))) {
    if (isInsideNoise(heading)) continue;
    if (heading === target) { matched = heading; break; }
    // DOCUMENT_POSITION_FOLLOWING === 4
    if ((heading.compareDocumentPosition?.(target) ?? 0) & 4) matched = heading; else break;
  }
  if (!matched) return {};
  const heading = normalizeWs(matched.textContent ?? '').slice(0, 160);
  const headingId = resolveHeadingId(matched);
  return { ...(heading ? { heading } : {}), ...(headingId ? { headingId } : {}) };
}

function pickVisibleCandidateIndex(candidates: CandidateElement[], win: Window): number {
  if (!candidates.length) return -1;
  const viewportHeight = win.innerHeight || 720;
  const targetY = viewportHeight * 0.25;
  let bestIdx = -1;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (let i = 0; i < candidates.length; i++) {
    const rect = candidates[i]!.element.getBoundingClientRect?.();
    if (!rect || rect.height <= 0 || rect.bottom < 0 || rect.top > viewportHeight) continue;
    const distance = Math.abs(rect.top - targetY);
    if (distance < bestDistance) { bestDistance = distance; bestIdx = i; }
  }
  return bestIdx >= 0 ? bestIdx : 0;
}

export function captureSelectionOrVisibleAnchor(doc: Document, win: Window, pageUrl: string): NoteAnchor | null {
  const candidates = collectCandidateElements(doc);
  const selection = win.getSelection?.();
  const rawSelected = selection ? normalizeWs(selection.toString()) : '';

  if (rawSelected.length >= 2) {
    const anchorNode = selection?.rangeCount ? selection.getRangeAt(0).commonAncestorContainer : selection?.anchorNode ?? null;
    const container = closestBlockContainer(anchorNode);
    const candidateIdx = container
      ? candidates.findIndex(c => c.element === container || c.element.contains(container) || container.contains(c.element)) : -1;
    const matched = candidateIdx >= 0 ? candidates[candidateIdx] : undefined;
    const matchedBlock = candidateIdx >= 0 ? buildBlock(candidates, candidateIdx, pageUrl) : undefined;
    const blockText = matched?.text || normalizeWs(container?.textContent ?? '');
    const exactQuote = clampQuote(rawSelected, 200);
    const quoteIdx = blockText ? normalizeMatch(blockText).indexOf(normalizeMatch(exactQuote)) : -1;

    const prefix = quoteIdx >= 0
      ? edgeOrUndefined(blockText.slice(0, quoteIdx).trim() || candidates[candidateIdx - 1]?.text, true) : matchedBlock?.prefix;
    const suffix = quoteIdx >= 0
      ? edgeOrUndefined(blockText.slice(quoteIdx + exactQuote.length).trim() || (candidateIdx >= 0 ? candidates[candidateIdx + 1]?.text : undefined), false)
      : matchedBlock?.suffix;
    const headingInfo = matched?.heading
      ? { heading: matched.heading, headingId: matched.headingId } : (container ? findHeadingBeforeElement(doc, container) : {});
    const imageUrl = container ? findNearbyImageUrl(container, pageUrl) : matchedBlock?.imageUrl;
    const wholeBlock = Boolean(matchedBlock && normalizeMatch(matchedBlock.exactQuote) === normalizeMatch(exactQuote));
    const hash = shortHash(`${exactQuote}|${prefix ?? ''}|${suffix ?? ''}`);
    const blockId = wholeBlock ? matchedBlock!.blockId : matchedBlock ? `${matchedBlock.blockId}-${hash}` : `M-${hash}`;
    return buildManualSelectionAnchor(pageUrl, exactQuote, { ...headingInfo, blockId, prefix, suffix, imageUrl });
  }

  const visibleIdx = pickVisibleCandidateIndex(candidates, win);
  return visibleIdx < 0 ? null : compileBlockAnchor(pageUrl, buildBlock(candidates, visibleIdx, pageUrl));
}

const scoreContext = (haystack: string, needle: string, atEdge: boolean): number =>
  !needle ? 0 : atEdge ? 6 : haystack.includes(needle) ? 4 : 0;

function locateFallbackQuoteElement(
  doc: Document,
  normQuote: string,
  normPrefix: string,
  normSuffix: string,
): AnchorLocationResult | undefined {
  const root = pickContentRoot(doc) ?? doc.documentElement;
  if (!root) return undefined;

  const scoreElements = (elements: Element[]): AnchorLocationResult | undefined => {
    let best: { element: Element; score: number; contextMatched: boolean } | undefined;
    for (const element of elements) {
      if (isInsideNoise(element)) continue;
      const normText = normalizeMatch(element.textContent ?? '');
      if (normText.length < 2) continue;
      const quotePos = normText.indexOf(normQuote);
      if (quotePos < 0) continue;
      const before = normText.slice(0, quotePos).trim();
      const after = normText.slice(quotePos + normQuote.length).trim();
      const ctxScore = scoreContext(before, normPrefix, Boolean(normPrefix && before.endsWith(normPrefix)))
        + scoreContext(after, normSuffix, Boolean(normSuffix && after.startsWith(normSuffix)));
      if (!best || (ctxScore > 0 && !best.contextMatched) || ctxScore > best.score) {
        best = { element, score: ctxScore, contextMatched: ctxScore > 0 };
      }
    }
    return best ? { tier: best.contextMatched ? 'exact-context' : 'exact-quote', element: best.element, degraded: false } : undefined;
  };

  // Match headings and short semantic blocks (e.g., 2-7 char CJK paragraphs) skipped by standard block extraction.
  const semanticFallback = scoreElements(Array.from(root.querySelectorAll(BLOCK_SELECTOR)));
  if (semanticFallback) return semanticFallback;

  // Match leaf div/section containers used by non-semantic rich-text sites (Notion, Feishu, WeChat, X).
  const leafSelector = `div, section, ${BLOCK_SELECTOR}`;
  const leafContainers = Array.from(root.querySelectorAll('div, section'))
    .filter(el => !el.querySelector(leafSelector));
  return scoreElements(leafContainers);
}

export function locateAnchorInDocument(doc: Document, anchor: NoteAnchor): AnchorLocationResult {
  const candidates = collectCandidateElements(doc);
  const normQuote = normalizeMatch(anchor.exactQuote);
  const normPrefix = anchor.prefix ? normalizeMatch(anchor.prefix) : '';
  const normSuffix = anchor.suffix ? normalizeMatch(anchor.suffix) : '';
  const normHeading = anchor.heading ? normalizeMatch(anchor.heading) : '';

  if (normQuote) {
    const matches: Array<{ index: number; element: Element; score: number; contextMatched: boolean }> = [];
    for (let i = 0; i < candidates.length; i++) {
      const candidate = candidates[i]!;
      const normText = normalizeMatch(candidate.text);
      const quotePos = normText.indexOf(normQuote);
      if (quotePos < 0) continue;
      const before = `${i > 0 ? normalizeMatch(candidates[i - 1]!.text) : ''} ${normText.slice(0, quotePos)}`.trim();
      const after = `${normText.slice(quotePos + normQuote.length)} ${i + 1 < candidates.length ? normalizeMatch(candidates[i + 1]!.text) : ''}`.trim();
      const ctxScore = scoreContext(before, normPrefix, Boolean(normPrefix && before.endsWith(normPrefix)))
        + scoreContext(after, normSuffix, Boolean(normSuffix && after.startsWith(normSuffix)));
      const headingScore = (anchor.headingId && candidate.headingId === anchor.headingId ? 2 : 0)
        + (normHeading && candidate.heading && normalizeMatch(candidate.heading) === normHeading ? 2 : 0);
      matches.push({ index: i, element: candidate.element, score: ctxScore + headingScore, contextMatched: ctxScore > 0 });
    }
    if (matches.length > 0) {
      const tier1 = matches.filter(m => m.contextMatched);
      const pool = (tier1.length > 0 ? tier1 : matches).sort((a, b) => b.score - a.score || a.index - b.index);
      return { tier: tier1.length > 0 ? 'exact-context' : 'exact-quote', element: pool[0]!.element, degraded: false };
    }
    const fallbackMatch = locateFallbackQuoteElement(doc, normQuote, normPrefix, normSuffix);
    if (fallbackMatch) return fallbackMatch;
  }

  // Tier 3: Heading fallback (headingId first, then exact or non-empty partial heading text match).
  if (anchor.headingId) {
    const byId = doc.getElementById?.(anchor.headingId);
    if (byId && !isInsideNoise(byId)) return { tier: 'heading-fallback', element: byId, degraded: true };
  }
  if (normHeading) {
    const headings = Array.from(doc.querySelectorAll(HEADING_SELECTOR)).filter(el => !isInsideNoise(el));
    const found = headings.find(el => normalizeMatch(el.textContent ?? '') === normHeading)
      ?? headings.find(el => {
        const text = normalizeMatch(el.textContent ?? '');
        return Boolean(text) && (text.includes(normHeading) || normHeading.includes(text));
      });
    if (found) return { tier: 'heading-fallback', element: found, degraded: true };
  }
  return { tier: 'not-found', element: null, degraded: true };
}

export async function extractTabBlocks(tabId: number, url: string): Promise<PageBlock[]> {
  if (!canonicalKey(url)) return [];
  const res = await sendReadingBridgeMessage<{ ok?: boolean; blocks?: PageBlock[] }>(tabId, { type: 'DOTMARK_EXTRACT_BLOCKS', url });
  return res?.ok && Array.isArray(res.blocks) ? res.blocks : [];
}

export async function captureTabAnchor(tabId: number, url: string): Promise<NoteAnchor | null> {
  if (!canonicalKey(url)) return null;
  const res = await sendReadingBridgeMessage<{ ok?: boolean; anchor?: NoteAnchor | null }>(tabId, { type: 'DOTMARK_CAPTURE_ANCHOR', url });
  return res?.ok && res.anchor ? res.anchor : null;
}

export async function jumpTabToAnchor(
  tabId: number,
  anchor: NoteAnchor,
  options?: { language?: Language; theme?: Theme },
): Promise<AnchorJumpOutcome> {
  const res = await sendReadingBridgeMessage<AnchorJumpOutcome>(tabId, { type: 'DOTMARK_JUMP_TO_ANCHOR', anchor, ...options });
  return res && typeof res.ok === 'boolean' && typeof res.tier === 'string' ? res : NOT_FOUND_JUMP;
}
