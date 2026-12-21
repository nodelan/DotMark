import type { Language, NoteAnchor, Theme } from '../db/types';
import { canonicalKey } from './url';

export const MAX_PAGE_BLOCKS = 200;
export const ANCHOR_HIGHLIGHT_DURATION_MS = 2000;
export const ANCHOR_HIGHLIGHT_ATTR = 'data-dotmark-anchor-pulse';

const NOISE_SELECTOR = [
  'nav', 'header', 'footer', 'aside', 'script', 'style', 'noscript', 'template',
  'svg', 'iframe', 'form', '[role="navigation"]', '[role="banner"]', '[role="contentinfo"]',
  '[aria-hidden="true"]', '[hidden]', '[data-dotmark]',
].join(', ');

const HEADING_TAGS = new Set(['H1', 'H2', 'H3', 'H4', 'H5', 'H6']);
const BLOCK_SELECTOR = 'h1, h2, h3, h4, h5, h6, p, li, blockquote, pre, dd, dt, td, figcaption';
const CONTAINER_BLOCK_TAGS = new Set(['LI', 'BLOCKQUOTE', 'DD', 'TD']);
const INNER_BLOCK_SELECTOR = 'p, li, blockquote, pre, h1, h2, h3, h4, h5, h6';

export interface PageBlock {
  blockId: string;
  tagName: string;
  text: string;
  exactQuote: string;
  heading?: string;
  headingId?: string;
  prefix?: string;
  suffix?: string;
  imageUrl?: string;
}

export type AnchorMatchTier = 'exact-context' | 'exact-quote' | 'heading-fallback' | 'not-found';

export interface AnchorLocationResult {
  tier: AnchorMatchTier;
  element: Element | null;
  degraded: boolean;
}

export interface ExtractBlocksMessage {
  type: 'DOTMARK_EXTRACT_BLOCKS';
  url?: string;
}

export interface CaptureAnchorMessage {
  type: 'DOTMARK_CAPTURE_ANCHOR';
  url?: string;
}

export interface JumpToAnchorMessage {
  type: 'DOTMARK_JUMP_TO_ANCHOR';
  anchor: NoteAnchor;
  language?: Language;
  theme?: Theme;
}

export interface AnchorJumpOutcome {
  ok: boolean;
  tier: AnchorMatchTier;
  degraded: boolean;
}

interface CandidateElement {
  element: Element;
  tagName: string;
  text: string;
  heading?: string;
  headingId?: string;
}

export function normalizeAnchorWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function normalizeMatchText(text: string): string {
  return normalizeAnchorWhitespace(text).toLowerCase();
}

function shortHash(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0').slice(0, 6);
}

function safeWebUrl(raw: string | null | undefined, baseUrl?: string): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || /^(?:data|blob|javascript):/i.test(trimmed)) return undefined;
  try {
    const parsed = baseUrl ? new URL(trimmed, baseUrl) : new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : undefined;
  } catch {
    return undefined;
  }
}

function trimEdgeForFragment(text: string, maxChars: number, fromEnd: boolean): string {
  const cleaned = normalizeAnchorWhitespace(text);
  if (!cleaned) return '';
  if (cleaned.length <= maxChars) return cleaned;
  if (fromEnd) {
    const slice = cleaned.slice(-maxChars);
    const spaceIdx = slice.indexOf(' ');
    return spaceIdx > 0 && spaceIdx < slice.length - 6 ? slice.slice(spaceIdx + 1).trim() : slice.trim();
  }
  const slice = cleaned.slice(0, maxChars);
  const spaceIdx = slice.lastIndexOf(' ');
  return spaceIdx >= 8 ? slice.slice(0, spaceIdx).trim() : slice.trim();
}

function clampQuote(text: string, maxChars = 140): string {
  const cleaned = normalizeAnchorWhitespace(text);
  if (cleaned.length <= maxChars) return cleaned;
  return trimEdgeForFragment(cleaned, maxChars, false);
}

function summarizePoint(quote: string, maxChars = 72): string {
  const cleaned = normalizeAnchorWhitespace(quote);
  if (cleaned.length <= maxChars) return cleaned;
  return `${trimEdgeForFragment(cleaned, maxChars - 1, false)}…`;
}

function encodeFragmentComponent(value: string): string {
  // W3C Scroll-To-Text-Fragment requires encoding '-', ',', and '&' in directive terms.
  return encodeURIComponent(value).replace(/-/g, '%2D');
}

export function buildTextFragmentUrl(
  pageUrl: string,
  anchor: Pick<NoteAnchor, 'exactQuote' | 'prefix' | 'suffix' | 'headingId'>,
): string {
  const normalizedUrl = safeWebUrl(pageUrl);
  if (!normalizedUrl) return pageUrl;
  const baseUrl = normalizedUrl.split('#')[0] ?? normalizedUrl;
  const quote = normalizeAnchorWhitespace(anchor.exactQuote);
  if (!quote) {
    return anchor.headingId ? `${baseUrl}#${encodeURIComponent(anchor.headingId)}` : baseUrl;
  }

  const prefix = anchor.prefix ? trimEdgeForFragment(anchor.prefix, 24, true) : '';
  const suffix = anchor.suffix ? trimEdgeForFragment(anchor.suffix, 24, false) : '';

  let textTerm: string;
  if (quote.length > 84) {
    const start = trimEdgeForFragment(quote, 32, false);
    const end = trimEdgeForFragment(quote, 32, true);
    textTerm = start && end && start !== end
      ? `${encodeFragmentComponent(start)},${encodeFragmentComponent(end)}`
      : encodeFragmentComponent(quote.slice(0, 84));
  } else {
    textTerm = encodeFragmentComponent(quote);
  }

  const parts: string[] = [];
  if (prefix) parts.push(`${encodeFragmentComponent(prefix)}-`);
  parts.push(textTerm);
  if (suffix) parts.push(`-${encodeFragmentComponent(suffix)}`);

  return `${baseUrl}#:~:text=${parts.join(',')}`;
}

function isInsideNoise(element: Element): boolean {
  return Boolean(element.closest(NOISE_SELECTOR));
}

function resolveHeadingId(headingEl: Element): string | undefined {
  const direct = headingEl.getAttribute('id')?.trim();
  if (direct) return direct;
  const nested = headingEl.querySelector('[id], a[name]');
  const nestedId = nested?.getAttribute('id')?.trim() || nested?.getAttribute('name')?.trim();
  return nestedId || undefined;
}

function pickContentRoot(doc: Document): Element | null {
  const preferred = doc.querySelector('article, main, [role="main"]');
  if (preferred && normalizeAnchorWhitespace(preferred.textContent ?? '').length >= 120) {
    return preferred;
  }
  return doc.body ?? doc.documentElement;
}

function findNearbyImageUrl(element: Element, pageUrl: string): string | undefined {
  const candidates = [
    element.querySelector('img'),
    element.closest('figure')?.querySelector('img') ?? null,
    element.previousElementSibling?.tagName === 'IMG' ? element.previousElementSibling : null,
    element.nextElementSibling?.tagName === 'IMG' ? element.nextElementSibling : null,
  ];
  for (const img of candidates) {
    if (!img) continue;
    const raw = img.getAttribute('src') || img.getAttribute('data-src');
    const valid = safeWebUrl(raw, pageUrl);
    if (valid) return valid;
  }
  return undefined;
}

function collectCandidateElements(doc: Document): CandidateElement[] {
  const root = pickContentRoot(doc);
  if (!root) return [];

  const nodes = Array.from(root.querySelectorAll(BLOCK_SELECTOR));
  const candidates: CandidateElement[] = [];
  let currentHeading: string | undefined;
  let currentHeadingId: string | undefined;

  for (const element of nodes) {
    if (isInsideNoise(element)) continue;
    const tagName = element.tagName.toUpperCase();
    const text = normalizeAnchorWhitespace(element.textContent ?? '');
    if (!text) continue;

    if (HEADING_TAGS.has(tagName)) {
      currentHeading = text.slice(0, 160);
      currentHeadingId = resolveHeadingId(element);
      continue;
    }

    // Avoid duplicating outer wrappers like <li><p>...</p></li> when leaf blocks exist inside.
    if (CONTAINER_BLOCK_TAGS.has(tagName) && element.querySelector(INNER_BLOCK_SELECTOR)) {
      continue;
    }
    if (text.length < 8) continue;

    candidates.push({
      element,
      tagName: tagName.toLowerCase(),
      text: text.slice(0, 600),
      heading: currentHeading,
      headingId: currentHeadingId,
    });
  }

  return candidates;
}

export function extractPageBlocks(doc: Document, pageUrl: string, maxBlocks = MAX_PAGE_BLOCKS): PageBlock[] {
  const limit = Math.max(1, Math.min(MAX_PAGE_BLOCKS, Math.floor(maxBlocks)));
  const candidates = collectCandidateElements(doc).slice(0, limit);
  const blocks: PageBlock[] = [];

  for (let index = 0; index < candidates.length; index++) {
    const current = candidates[index]!;
    const prev = candidates[index - 1];
    const next = candidates[index + 1];
    const exactQuote = clampQuote(current.text, 140);
    const quoteIdx = current.text.indexOf(exactQuote);
    const trailingInBlock = quoteIdx >= 0 ? current.text.slice(quoteIdx + exactQuote.length).trim() : '';

    const prefix = prev ? trimEdgeForFragment(prev.text, 32, true) : undefined;
    const suffix = trailingInBlock
      ? trimEdgeForFragment(trailingInBlock, 32, false)
      : (next ? trimEdgeForFragment(next.text, 32, false) : undefined);
    const imageUrl = findNearbyImageUrl(current.element, pageUrl);

    blocks.push({
      blockId: `B${index + 1}`,
      tagName: current.tagName,
      text: current.text,
      exactQuote,
      ...(current.heading ? { heading: current.heading } : {}),
      ...(current.headingId ? { headingId: current.headingId } : {}),
      ...(prefix ? { prefix } : {}),
      ...(suffix ? { suffix } : {}),
      ...(imageUrl ? { imageUrl } : {}),
    });
  }

  return blocks;
}

export function compileBlockAnchor(pageUrl: string, block: PageBlock, point?: string): NoteAnchor {
  const exactQuote = clampQuote(block.exactQuote || block.text, 160);
  const anchorBase = {
    blockId: block.blockId,
    point: summarizePoint(point?.trim() || exactQuote),
    exactQuote,
    ...(block.heading ? { heading: block.heading } : {}),
    ...(block.headingId ? { headingId: block.headingId } : {}),
    ...(block.prefix ? { prefix: block.prefix } : {}),
    ...(block.suffix ? { suffix: block.suffix } : {}),
    ...(block.imageUrl ? { imageUrl: block.imageUrl } : {}),
  };
  return {
    ...anchorBase,
    textFragmentUrl: buildTextFragmentUrl(pageUrl, anchorBase),
  };
}

export function buildManualSelectionAnchor(
  pageUrl: string,
  selectionText: string,
  options?: { heading?: string; headingId?: string; prefix?: string; suffix?: string; imageUrl?: string; blockId?: string; point?: string },
): NoteAnchor | null {
  const exactQuote = clampQuote(selectionText, 200);
  if (!exactQuote) return null;
  const prefix = options?.prefix ? trimEdgeForFragment(options.prefix, 32, true) : undefined;
  const suffix = options?.suffix ? trimEdgeForFragment(options.suffix, 32, false) : undefined;
  const imageUrl = safeWebUrl(options?.imageUrl, pageUrl);
  const blockId = options?.blockId || `M-${shortHash(`${exactQuote}|${prefix ?? ''}|${suffix ?? ''}`)}`;

  const anchorBase = {
    blockId,
    point: summarizePoint(options?.point?.trim() || exactQuote),
    exactQuote,
    ...(options?.heading ? { heading: options.heading.slice(0, 160) } : {}),
    ...(options?.headingId ? { headingId: options.headingId } : {}),
    ...(prefix ? { prefix } : {}),
    ...(suffix ? { suffix } : {}),
    ...(imageUrl ? { imageUrl } : {}),
  };
  return {
    ...anchorBase,
    textFragmentUrl: buildTextFragmentUrl(pageUrl, anchorBase),
  };
}

function closestBlockContainer(node: Node | null): Element | null {
  let current: Node | null = node;
  while (current && current.nodeType !== 1) current = current.parentNode;
  if (!current) return null;
  const el = current as Element;
  return el.closest(BLOCK_SELECTOR) ?? el.closest('div, section, article') ?? el;
}

function findHeadingBeforeElement(doc: Document, target: Element): { heading?: string; headingId?: string } {
  const root = pickContentRoot(doc) ?? doc.documentElement;
  if (!root) return {};
  const headings = Array.from(root.querySelectorAll('h1, h2, h3, h4, h5, h6'));
  let matched: Element | undefined;
  for (const heading of headings) {
    if (isInsideNoise(heading)) continue;
    if (heading === target) {
      matched = heading;
      break;
    }
    const pos = heading.compareDocumentPosition?.(target) ?? 0;
    // DOCUMENT_POSITION_FOLLOWING === 4
    if (pos & 4) {
      matched = heading;
    } else {
      break;
    }
  }
  if (!matched) return {};
  const heading = normalizeAnchorWhitespace(matched.textContent ?? '').slice(0, 160);
  return {
    ...(heading ? { heading } : {}),
    ...(resolveHeadingId(matched) ? { headingId: resolveHeadingId(matched) } : {}),
  };
}

function pickVisibleCandidateIndex(candidates: CandidateElement[], win: Window): number {
  if (candidates.length === 0) return -1;
  const viewportHeight = win.innerHeight || 720;
  const targetY = viewportHeight * 0.25;
  let bestIdx = -1;
  let bestDistance = Number.POSITIVE_INFINITY;
  let sawNonZeroRect = false;

  for (let i = 0; i < candidates.length; i++) {
    const el = candidates[i]!.element;
    const rect = el.getBoundingClientRect?.();
    if (!rect) continue;
    if (rect.width > 0 || rect.height > 0 || rect.top !== 0 || rect.bottom !== 0) {
      sawNonZeroRect = true;
    }
    if (rect.height <= 0) continue;
    if (rect.bottom < 0 || rect.top > viewportHeight) continue;
    const distance = Math.abs(rect.top - targetY);
    if (distance < bestDistance) {
      bestDistance = distance;
      bestIdx = i;
    }
  }

  if (bestIdx >= 0) return bestIdx;
  if (!sawNonZeroRect) return 0;
  return 0;
}

export function captureSelectionOrVisibleAnchor(doc: Document, win: Window, pageUrl: string): NoteAnchor | null {
  const candidates = collectCandidateElements(doc).slice(0, MAX_PAGE_BLOCKS);
  const blocks = extractPageBlocks(doc, pageUrl, MAX_PAGE_BLOCKS);

  const selection = win.getSelection?.();
  const rawSelected = selection ? normalizeAnchorWhitespace(selection.toString()) : '';
  if (rawSelected.length >= 2) {
    const anchorNode = selection?.rangeCount ? selection.getRangeAt(0).commonAncestorContainer : selection?.anchorNode ?? null;
    const container = closestBlockContainer(anchorNode);
    const candidateIndex = container
      ? candidates.findIndex(item => item.element === container || item.element.contains(container) || container.contains(item.element))
      : -1;
    const matchedCandidate = candidateIndex >= 0 ? candidates[candidateIndex] : undefined;
    const matchedBlock = candidateIndex >= 0 ? blocks[candidateIndex] : undefined;
    const blockText = matchedCandidate?.text || normalizeAnchorWhitespace(container?.textContent ?? '');

    let prefix: string | undefined;
    let suffix: string | undefined;
    const quoteIdx = blockText ? normalizeMatchText(blockText).indexOf(normalizeMatchText(rawSelected)) : -1;
    if (quoteIdx >= 0) {
      const before = blockText.slice(0, quoteIdx).trim();
      const after = blockText.slice(quoteIdx + rawSelected.length).trim();
      prefix = before
        ? trimEdgeForFragment(before, 32, true)
        : (candidateIndex > 0 ? trimEdgeForFragment(candidates[candidateIndex - 1]!.text, 32, true) : undefined);
      suffix = after
        ? trimEdgeForFragment(after, 32, false)
        : (candidateIndex >= 0 && candidateIndex + 1 < candidates.length
          ? trimEdgeForFragment(candidates[candidateIndex + 1]!.text, 32, false)
          : undefined);
    } else if (matchedBlock) {
      prefix = matchedBlock.prefix;
      suffix = matchedBlock.suffix;
    }

    const headingInfo = matchedCandidate?.heading
      ? { heading: matchedCandidate.heading, headingId: matchedCandidate.headingId }
      : (container ? findHeadingBeforeElement(doc, container) : {});
    const imageUrl = container ? findNearbyImageUrl(container, pageUrl) : matchedBlock?.imageUrl;

    const exactQuote = clampQuote(rawSelected, 200);
    const isWholeMatchedBlock = Boolean(matchedBlock && normalizeMatchText(matchedBlock.exactQuote) === normalizeMatchText(exactQuote));
    const blockId = isWholeMatchedBlock
      ? matchedBlock!.blockId
      : matchedBlock
        ? `${matchedBlock.blockId}-${shortHash(`${exactQuote}|${prefix ?? ''}|${suffix ?? ''}`)}`
        : `M-${shortHash(`${exactQuote}|${prefix ?? ''}|${suffix ?? ''}`)}`;

    return buildManualSelectionAnchor(pageUrl, exactQuote, {
      blockId,
      heading: headingInfo.heading,
      headingId: headingInfo.headingId,
      prefix,
      suffix,
      imageUrl,
    });
  }

  const visibleIdx = pickVisibleCandidateIndex(candidates, win);
  if (visibleIdx < 0 || !blocks[visibleIdx]) return null;
  return compileBlockAnchor(pageUrl, blocks[visibleIdx]!);
}

export function locateAnchorInDocument(doc: Document, anchor: NoteAnchor): AnchorLocationResult {
  const candidates = collectCandidateElements(doc);
  const normQuote = normalizeMatchText(anchor.exactQuote);
  const normPrefix = anchor.prefix ? normalizeMatchText(anchor.prefix) : '';
  const normSuffix = anchor.suffix ? normalizeMatchText(anchor.suffix) : '';
  const normHeading = anchor.heading ? normalizeMatchText(anchor.heading) : '';

  if (normQuote) {
    const quoteMatches: Array<{ index: number; candidate: CandidateElement; score: number; contextMatched: boolean }> = [];
    for (let i = 0; i < candidates.length; i++) {
      const candidate = candidates[i]!;
      const normText = normalizeMatchText(candidate.text);
      const quotePos = normText.indexOf(normQuote);
      if (quotePos < 0) continue;

      const prevText = i > 0 ? normalizeMatchText(candidates[i - 1]!.text) : '';
      const nextText = i + 1 < candidates.length ? normalizeMatchText(candidates[i + 1]!.text) : '';
      const beforeWindow = `${prevText} ${normText.slice(0, quotePos)}`.trim();
      const afterWindow = `${normText.slice(quotePos + normQuote.length)} ${nextText}`.trim();

      let score = 0;
      let contextMatched = false;
      if (normPrefix && beforeWindow.endsWith(normPrefix)) {
        score += 6;
        contextMatched = true;
      } else if (normPrefix && beforeWindow.includes(normPrefix)) {
        score += 4;
        contextMatched = true;
      }
      if (normSuffix && afterWindow.startsWith(normSuffix)) {
        score += 6;
        contextMatched = true;
      } else if (normSuffix && afterWindow.includes(normSuffix)) {
        score += 4;
        contextMatched = true;
      }
      if (anchor.headingId && candidate.headingId === anchor.headingId) score += 2;
      if (normHeading && candidate.heading && normalizeMatchText(candidate.heading) === normHeading) score += 2;

      quoteMatches.push({ index: i, candidate, score, contextMatched });
    }

    if (quoteMatches.length > 0) {
      const tier1 = quoteMatches.filter(match => match.contextMatched);
      if (tier1.length > 0) {
        tier1.sort((a, b) => b.score - a.score || a.index - b.index);
        return { tier: 'exact-context', element: tier1[0]!.candidate.element, degraded: false };
      }
      quoteMatches.sort((a, b) => b.score - a.score || a.index - b.index);
      return { tier: 'exact-quote', element: quoteMatches[0]!.candidate.element, degraded: false };
    }
  }

  // Tier 3: Heading fallback (headingId first, then heading text match).
  if (anchor.headingId) {
    const byId = doc.getElementById?.(anchor.headingId);
    if (byId && !isInsideNoise(byId)) {
      return { tier: 'heading-fallback', element: byId, degraded: true };
    }
  }

  if (normHeading) {
    const headings = Array.from(doc.querySelectorAll('h1, h2, h3, h4, h5, h6')).filter(el => !isInsideNoise(el));
    const exactHeading = headings.find(el => normalizeMatchText(el.textContent ?? '') === normHeading);
    if (exactHeading) return { tier: 'heading-fallback', element: exactHeading, degraded: true };
    const partialHeading = headings.find(el => {
      const text = normalizeMatchText(el.textContent ?? '');
      return text.includes(normHeading) || normHeading.includes(text);
    });
    if (partialHeading) return { tier: 'heading-fallback', element: partialHeading, degraded: true };
  }

  return { tier: 'not-found', element: null, degraded: true };
}

async function ensureAnchorBridgeScript(tabId: number): Promise<string | undefined> {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    files: ['reading-position.js'],
  });
  return results.find(result => result.frameId === 0)?.documentId;
}

export async function extractTabBlocks(tabId: number, url: string): Promise<PageBlock[]> {
  if (!canonicalKey(url)) return [];
  try {
    const documentId = await ensureAnchorBridgeScript(tabId);
    if (!documentId) return [];
    const message: ExtractBlocksMessage = { type: 'DOTMARK_EXTRACT_BLOCKS', url };
    const response = await chrome.tabs.sendMessage(tabId, message, { documentId }) as { ok?: boolean; blocks?: PageBlock[] } | undefined;
    return response?.ok && Array.isArray(response.blocks) ? response.blocks : [];
  } catch {
    return [];
  }
}

export async function captureTabAnchor(tabId: number, url: string): Promise<NoteAnchor | null> {
  if (!canonicalKey(url)) return null;
  try {
    const documentId = await ensureAnchorBridgeScript(tabId);
    if (!documentId) return null;
    const message: CaptureAnchorMessage = { type: 'DOTMARK_CAPTURE_ANCHOR', url };
    const response = await chrome.tabs.sendMessage(tabId, message, { documentId }) as { ok?: boolean; anchor?: NoteAnchor | null } | undefined;
    return response?.ok && response.anchor ? response.anchor : null;
  } catch {
    return null;
  }
}

export async function jumpTabToAnchor(
  tabId: number,
  anchor: NoteAnchor,
  options?: { language?: Language; theme?: Theme },
): Promise<AnchorJumpOutcome> {
  try {
    const documentId = await ensureAnchorBridgeScript(tabId);
    if (!documentId) return { ok: false, tier: 'not-found', degraded: true };
    const message: JumpToAnchorMessage = {
      type: 'DOTMARK_JUMP_TO_ANCHOR',
      anchor,
      language: options?.language,
      theme: options?.theme,
    };
    const response = await chrome.tabs.sendMessage(tabId, message, { documentId }) as AnchorJumpOutcome | undefined;
    if (response && typeof response.ok === 'boolean' && typeof response.tier === 'string') {
      return response;
    }
    return { ok: false, tier: 'not-found', degraded: true };
  } catch {
    return { ok: false, tier: 'not-found', degraded: true };
  }
}
