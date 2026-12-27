// Ported and adapted from LaterOn (MIT License, Copyright (c) 2026 yiiiii).
// Source: content-reading-position.js at a1a531325e4237f94a74a626296261991b16b4e0.
import { defineUnlistedScript } from 'wxt/utils/define-unlisted-script';
import dotMarkLogo from '../../docs/brand/logo.svg?raw';
import type { Language, Theme } from '../core/db/types';
import {
  ANCHOR_HIGHLIGHT_ATTR, ANCHOR_HIGHLIGHT_DURATION_MS, captureSelectionOrVisibleAnchor,
  extractPageBlocks, locateAnchorInDocument, type CaptureAnchorMessage, type ExtractBlocksMessage,
  type JumpToAnchorMessage,
} from '../core/lateron/anchors';
import { shouldOfferReadingRestore, type ReadingPositionMessage, type StartReadingMessage } from '../core/lateron/reading-position';
import { canonicalKey } from '../core/lateron/url';

const READING_POSITION_COPY: Record<Language, {
  dismiss: string;
  degradedAnchor: string;
  continueReading: string;
}> = {
  'zh-CN': {
    dismiss: '关闭',
    degradedAnchor: '原网页已改版，已定位到附近标题',
    continueReading: '继续上次位置',
  },
  'zh-TW': {
    dismiss: '關閉',
    degradedAnchor: '原網頁已改版，已定位至附近標題',
    continueReading: '繼續上次位置',
  },
  en: {
    dismiss: 'Dismiss',
    degradedAnchor: 'Page updated — jumped to nearest heading',
    continueReading: 'Continue reading',
  },
  ja: {
    dismiss: '閉じる',
    degradedAnchor: 'ページが更新されたため、近い見出しに移動しました',
    continueReading: '続きを読む',
  },
  es: {
    dismiss: 'Cerrar',
    degradedAnchor: 'La página cambió — se fue al título más cercano',
    continueReading: 'Seguir leyendo',
  },
};

const readingCopy = (language?: Language) =>
  (language && READING_POSITION_COPY[language]) || READING_POSITION_COPY['zh-CN'];

const scrollKeys = new Set(['ArrowDown', 'ArrowUp', 'PageDown', 'PageUp', 'Home', 'End', ' ']);

const glassHostCss = (hostLayout: string, extraCss: string) => {
  const darkVars = `color:#f0f0f0;color-scheme:dark;--panel:linear-gradient(155deg,#262626f2,#141414df);--edge:#ffffff26;--shine:#ffffff22;--hover:#ffffff16;`;
  return `
    :host{all:initial;position:fixed;z-index:2147483647;color:#1a1a1a;color-scheme:light;--panel:linear-gradient(155deg,#ffffffea,#f3f3f3d6);--edge:#00000018;--shine:#ffffffdf;--hover:#00000010;${hostLayout}}
    :host([data-theme='dark']){${darkVars}}
    @media(prefers-color-scheme:dark){:host([data-theme='system']){${darkVars}}}
    .pill{box-sizing:border-box;display:flex;align-items:center;border:1px solid var(--edge);border-radius:999px;background:var(--panel);backdrop-filter:blur(24px) saturate(180%);-webkit-backdrop-filter:blur(24px) saturate(180%);box-shadow:inset 0 1px var(--shine),0 14px 32px -12px #0005;transition:opacity 180ms ease;}
    .pill.closing{opacity:0;}
    button{appearance:none;box-sizing:border-box;color:inherit;background:none;border:none;border-radius:999px;font:inherit;cursor:pointer;}
    button:hover{background:var(--hover);}
    button:focus-visible{outline:2px solid currentColor;outline-offset:-2px;}
    @media(prefers-reduced-motion:reduce){.pill{transition:none;}}
    ${extraCss}`;
};

const pillCss = glassHostCss(
  `inset:50% 20px auto auto;transform:translateY(-50%);max-width:calc(100% - 40px);font:600 13px/1.4 system-ui,sans-serif;`,
  `.pill{padding:5px;gap:2px;}.mark{width:18px;height:18px;margin-inline:7px 2px;flex:none;background:currentColor;mask:url('data:image/svg+xml,${encodeURIComponent(dotMarkLogo)}') center/contain no-repeat;}button{padding:7px 9px;}.close{flex:none;min-width:30px;font-size:17px;line-height:1;}`,
);

const degradedToastCss = glassHostCss(
  `top:16px;right:16px;max-width:min(360px,calc(100vw - 32px));font:500 13px/1.4 system-ui,-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;`,
  `.pill{gap:8px;padding:6px 6px 6px 12px;}.close{width:26px;height:26px;font:500 16px/1 system-ui,sans-serif;}`,
);

const anchorHighlightCss = `
  @keyframes dotmark-anchor-pulse{0%{background-color:rgba(127,127,127,.26);box-shadow:0 0 0 6px rgba(127,127,127,.22),inset 0 0 0 1px rgba(127,127,127,.38);}55%{background-color:rgba(127,127,127,.16);box-shadow:0 0 0 3px rgba(127,127,127,.14),inset 0 0 0 1px rgba(127,127,127,.28);}100%{background-color:transparent;box-shadow:0 0 0 0 transparent,inset 0 0 0 1px transparent;}}
  [${ANCHOR_HIGHLIGHT_ATTR}="true"]{border-radius:8px;animation:dotmark-anchor-pulse ${ANCHOR_HIGHLIGHT_DURATION_MS}ms ease-out forwards;}
  @media(prefers-reduced-motion:reduce){[${ANCHOR_HIGHLIGHT_ATTR}="true"]{animation:none;background-color:rgba(127,127,127,.2);box-shadow:0 0 0 3px rgba(127,127,127,.24);}}`;

interface ReadingSession { itemId: string; urlKey: string; savedY: number; lastReportedY: number; armed: boolean }
interface FloatingPill { host: HTMLElement; remove(): void }
interface ReadingTracker { alive(): boolean; dispose(): void }

const prefersReducedMotion = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;

function mountFloatingPill(options: {
  marker: string; theme: Theme; css: string; language?: Language;
  durationMs: number; pauseOnFocus?: boolean; build: (pill: HTMLElement, close: () => void) => void;
}): FloatingPill {
  const host = document.createElement('div');
  host.dataset.dotmark = options.marker;
  host.dataset.theme = options.theme;
  const shadow = host.attachShadow({ mode: 'closed' });
  let styled = false;
  if (typeof CSSStyleSheet === 'function' && 'adoptedStyleSheets' in shadow) {
    try {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(options.css);
      shadow.adoptedStyleSheets = [sheet];
      styled = true;
    } catch { /* Fall back to inline <style>. */ }
  }
  if (!styled) {
    const style = document.createElement('style');
    style.textContent = options.css;
    shadow.append(style);
  }

  const pill = document.createElement('div');
  pill.className = 'pill';
  let timer: number | undefined;
  let removed = false;
  const remove = () => {
    if (removed) return;
    removed = true;
    window.clearTimeout(timer);
    host.remove();
  };
  const schedule = () => {
    if (removed) return;
    window.clearTimeout(timer);
    pill.classList.remove('closing');
    timer = window.setTimeout(() => { pill.classList.add('closing'); timer = window.setTimeout(remove, 180); }, options.durationMs);
  };

  options.build(pill, remove);
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'close';
  closeBtn.textContent = '×';
  closeBtn.setAttribute('aria-label', readingCopy(options.language).dismiss);
  closeBtn.addEventListener('click', remove);
  pill.append(closeBtn);

  if (options.pauseOnFocus) {
    host.addEventListener('focusin', () => { window.clearTimeout(timer); pill.classList.remove('closing'); });
    host.addEventListener('focusout', schedule);
  }
  shadow.append(pill);
  (document.documentElement ?? document.body)?.append(host);
  schedule();
  return { host, remove };
}

export default defineUnlistedScript(() => {
  const scope = globalThis as typeof globalThis & { dotMarkReadingTracker?: ReadingTracker };
  if (scope.dotMarkReadingTracker?.alive()) return;
  scope.dotMarkReadingTracker?.dispose();

  const runtime = chrome.runtime;
  const extensionId = runtime.id;
  if (!extensionId) return;

  let disposed = false;
  let session: ReadingSession | undefined;
  let offer: FloatingPill | undefined;
  let degradedToast: FloatingPill | undefined;
  let saveTimer: number | undefined;
  let restoreTimers: number[] = [];
  let highlightedEl: Element | undefined;
  let highlightTimer: number | undefined;

  const clearAnchorHighlight = () => {
    window.clearTimeout(highlightTimer);
    highlightTimer = undefined;
    highlightedEl?.removeAttribute(ANCHOR_HIGHLIGHT_ATTR);
    highlightedEl = undefined;
  };

  function pulseAnchorElement(element: Element) {
    if (!document.querySelector('style[data-dotmark="anchor-highlight-style"]')) {
      const style = document.createElement('style');
      style.dataset.dotmark = 'anchor-highlight-style';
      style.textContent = anchorHighlightCss;
      (document.head ?? document.documentElement).append(style);
    }
    clearAnchorHighlight();
    element.scrollIntoView?.({ behavior: prefersReducedMotion() ? 'instant' : 'smooth', block: 'center' });
    element.setAttribute(ANCHOR_HIGHLIGHT_ATTR, 'true');
    highlightedEl = element;
    highlightTimer = window.setTimeout(() => { if (highlightedEl === element) clearAnchorHighlight(); }, ANCHOR_HIGHLIGHT_DURATION_MS);
  }

  function showDegradedToast(language?: Language, theme: Theme = 'system') {
    degradedToast?.remove();
    degradedToast = mountFloatingPill({
      marker: 'anchor-degraded-toast', theme, css: degradedToastCss, language, durationMs: 4000,
      build: pill => {
        pill.setAttribute('role', 'status');
        const text = document.createElement('span');
        text.textContent = readingCopy(language).degradedAnchor;
        pill.append(text);
      },
    });
  }

  const removeOffer = () => { offer?.remove(); offer = undefined; };
  const cancelRestore = () => { for (const t of restoreTimers) window.clearTimeout(t); restoreTimers = []; };
  const clearSession = () => { window.clearTimeout(saveTimer); cancelRestore(); removeOffer(); session = undefined; };
  const currentSession = () => {
    if (session && canonicalKey(location.href) !== session.urlKey) clearSession();
    return session;
  };

  function sendPosition() {
    const current = currentSession();
    if (!current?.armed) return;
    const scrollY = Math.max(0, Math.round(window.scrollY));
    if (!Number.isFinite(scrollY) || scrollY === current.lastReportedY) return;
    const previousY = current.lastReportedY;
    current.lastReportedY = scrollY;
    const message: ReadingPositionMessage = { type: 'DOTMARK_READING_POSITION', itemId: current.itemId, url: location.href, scrollY };
    try {
      void runtime.sendMessage(message).catch((error: unknown) => {
        if (/context invalidated/i.test(String(error))) dispose();
        else if (current.lastReportedY === scrollY) current.lastReportedY = previousY;
      });
    } catch {
      dispose();
    }
  }

  const scheduleSave = () => {
    if (!session?.armed) return;
    window.clearTimeout(saveTimer);
    saveTimer = window.setTimeout(sendPosition, 500);
  };

  function userStartedReading(event: Event) {
    if (offer && event.composedPath().includes(offer.host)) return;
    if (event instanceof KeyboardEvent && (
      !scrollKeys.has(event.key) || event.altKey || event.ctrlKey || event.metaKey
      || (event.target instanceof HTMLElement && (event.target.isContentEditable || event.target.closest('input, select, textarea, button')))
    )) return;
    const current = currentSession();
    if (!current) return;
    cancelRestore();
    removeOffer();
    current.armed = true;
    scheduleSave();
  }

  function restorePosition(current: ReadingSession) {
    if (currentSession() !== current) return;
    removeOffer();
    window.scrollTo({ top: current.savedY, behavior: prefersReducedMotion() ? 'instant' : 'smooth' });
    // Lazy content may change the maximum scroll depth shortly after the first attempt.
    for (const delay of [450, 1100]) {
      restoreTimers.push(window.setTimeout(() => {
        if (currentSession() !== current) return;
        window.scrollTo({ top: current.savedY, behavior: 'instant' });
        if (delay === 1100) { current.armed = true; sendPosition(); }
      }, delay));
    }
  }

  function showOffer(current: ReadingSession, { theme = 'system', language }: StartReadingMessage) {
    offer = mountFloatingPill({
      marker: 'reading-position', theme, css: pillCss, language, durationMs: 6000, pauseOnFocus: true,
      build: (panel, close) => {
        const mark = document.createElement('span');
        mark.className = 'mark';
        mark.setAttribute('aria-hidden', 'true');
        const resume = document.createElement('button');
        resume.type = 'button';
        resume.textContent = readingCopy(language).continueReading;
        resume.addEventListener('click', () => restorePosition(current));
        panel.addEventListener('keydown', event => { if (event.key === 'Escape') { event.stopPropagation(); close(); } });
        panel.append(mark, resume);
      },
    });
  }

  const windowListeners: Array<[string, EventListener, AddEventListenerOptions?]> = [
    ['scroll', scheduleSave, { passive: true }],
    ['wheel', userStartedReading, { passive: true }],
    ['pointerdown', userStartedReading, { passive: true }],
    ['touchstart', userStartedReading, { passive: true }],
    ['keydown', userStartedReading],
    ['pagehide', sendPosition],
  ];

  function dispose() {
    if (disposed) return;
    disposed = true;
    clearSession();
    clearAnchorHighlight();
    degradedToast?.remove();
    degradedToast = undefined;
    for (const [event, listener] of windowListeners) window.removeEventListener(event, listener);
    try { runtime.onMessage.removeListener(handleStart); } catch { /* Extension was reloaded. */ }
  }

  const urlMismatches = (url: unknown): boolean => {
    if (typeof url !== 'string') return false;
    const key = canonicalKey(url);
    return !key || key !== canonicalKey(location.href);
  };

  function handleStart(message: unknown, sender: chrome.runtime.MessageSender, respond: (result: unknown) => void) {
    if (disposed || sender.id !== extensionId || typeof message !== 'object' || !message) return;
    const type = (message as { type?: unknown }).type;
    if (type === 'DOTMARK_EXTRACT_BLOCKS') {
      const req = message as Partial<ExtractBlocksMessage>;
      respond(urlMismatches(req.url) ? { ok: false, blocks: [] } : { ok: true, blocks: extractPageBlocks(document, location.href) });
      return;
    }
    if (type === 'DOTMARK_CAPTURE_ANCHOR') {
      const req = message as Partial<CaptureAnchorMessage>;
      respond(urlMismatches(req.url) ? { ok: false, anchor: null } : { ok: true, anchor: captureSelectionOrVisibleAnchor(document, window, location.href) });
      return;
    }
    if (type === 'DOTMARK_JUMP_TO_ANCHOR') {
      const req = message as Partial<JumpToAnchorMessage>;
      const located = req.anchor && typeof req.anchor === 'object' ? locateAnchorInDocument(document, req.anchor) : undefined;
      if (located?.element) {
        pulseAnchorElement(located.element);
        if (located.degraded) showDegradedToast(req.language, req.theme);
        respond({ ok: true, tier: located.tier, degraded: located.degraded });
      } else {
        respond({ ok: false, tier: 'not-found', degraded: true });
      }
      return;
    }

    const config = message as Partial<StartReadingMessage>;
    if (config.type !== 'DOTMARK_START_READING' || typeof config.itemId !== 'string' || !config.itemId
      || typeof config.url !== 'string' || typeof config.savedY !== 'number') return;
    const urlKey = canonicalKey(config.url);
    if (!urlKey || urlKey !== canonicalKey(location.href)) return;
    if (session?.itemId === config.itemId && session.urlKey === urlKey) { respond(true); return; }

    clearSession();
    const savedY = Number.isFinite(config.savedY) ? Math.max(0, config.savedY) : 0;
    const shouldOffer = shouldOfferReadingRestore(savedY, window.scrollY);
    session = { itemId: config.itemId, urlKey, savedY, lastReportedY: Math.max(0, Math.round(window.scrollY)), armed: !shouldOffer };
    if (shouldOffer) showOffer(session, config as StartReadingMessage);
    respond(true);
  }

  try {
    runtime.onMessage.addListener(handleStart);
    for (const [event, listener, options] of windowListeners) window.addEventListener(event, listener, options);
    scope.dotMarkReadingTracker = {
      alive: () => { try { return !disposed && Boolean(runtime.id); } catch { return false; } },
      dispose,
    };
  } catch {
    dispose();
  }
});
