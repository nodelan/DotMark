// Ported and adapted from LaterOn (MIT License, Copyright (c) 2026 yiiiii).
// Source: content-reading-position.js at a1a531325e4237f94a74a626296261991b16b4e0.
import { defineUnlistedScript } from 'wxt/utils/define-unlisted-script';
import dotMarkLogo from '../../docs/brand/logo.svg?raw';
import { shouldOfferReadingRestore, type ReadingPositionMessage, type StartReadingMessage } from '../core/lateron/reading-position';
import { canonicalKey } from '../core/lateron/url';

const scrollKeys = new Set(['ArrowDown', 'ArrowUp', 'PageDown', 'PageUp', 'Home', 'End', ' ']);
const pillCss = `
  :host {
    all: initial;
    position: fixed;
    inset: 50% 20px auto auto;
    z-index: 2147483647;
    transform: translateY(-50%);
    max-width: calc(100% - 40px);
    font: 600 13px/1.4 system-ui, sans-serif;
    color: #1a1a1a;
    color-scheme: light;
    --panel: linear-gradient(155deg, #ffffffea, #f3f3f3d6);
    --edge: #00000018;
    --shine: #ffffffdf;
    --hover: #00000010;
  }
  :host([data-theme='dark']) {
    color: #f0f0f0;
    color-scheme: dark;
    --panel: linear-gradient(155deg, #262626f2, #141414df);
    --edge: #ffffff26;
    --shine: #ffffff22;
    --hover: #ffffff16;
  }
  @media (prefers-color-scheme: dark) {
    :host([data-theme='system']) {
      color: #f0f0f0;
      color-scheme: dark;
      --panel: linear-gradient(155deg, #262626f2, #141414df);
      --edge: #ffffff26;
      --shine: #ffffff22;
      --hover: #ffffff16;
    }
  }
  .pill {
    border: 1px solid var(--edge);
    padding: 5px;
    display: flex;
    gap: 2px;
    align-items: center;
    background: var(--panel);
    backdrop-filter: blur(24px) saturate(180%);
    box-shadow: inset 0 1px var(--shine), 0 14px 32px -12px #0005;
    border-radius: 999px;
    transition: opacity 180ms ease;
  }
  .pill.closing { opacity: 0; }
  .mark {
    width: 18px;
    height: 18px;
    margin-inline: 7px 2px;
    flex: none;
    background: currentColor;
    mask: url('data:image/svg+xml,${encodeURIComponent(dotMarkLogo)}') center / contain no-repeat;
  }
  button {
    appearance: none;
    box-sizing: border-box;
    color: inherit;
    background: none;
    border: none;
    border-radius: 999px;
    padding: 7px 9px;
    font: inherit;
    cursor: pointer;
  }
  button:hover { background: var(--hover); }
  button:focus-visible { outline: 2px solid currentColor; outline-offset: -2px; }
  .close { flex: none; min-width: 30px; font-size: 17px; line-height: 1; }
  @media (prefers-reduced-motion: reduce) { .pill { transition: none; } }
`;

interface ReadingSession {
  itemId: string;
  urlKey: string;
  savedY: number;
  lastReportedY: number;
  armed: boolean;
}

interface ReadingTracker {
  alive(): boolean;
  dispose(): void;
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
  let offer: HTMLElement | undefined;
  let offerTimer: number | undefined;
  let saveTimer: number | undefined;
  let restoreTimers: number[] = [];

  function removeOffer() {
    window.clearTimeout(offerTimer);
    const oldOffer = offer;
    offer = undefined;
    oldOffer?.remove();
  }

  function cancelRestore() {
    for (const timer of restoreTimers) window.clearTimeout(timer);
    restoreTimers = [];
  }

  function clearSession() {
    window.clearTimeout(saveTimer);
    cancelRestore();
    removeOffer();
    session = undefined;
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    clearSession();
    window.removeEventListener('scroll', scheduleSave);
    window.removeEventListener('pagehide', sendPosition);
    window.removeEventListener('wheel', userStartedReading);
    window.removeEventListener('pointerdown', userStartedReading);
    window.removeEventListener('touchstart', userStartedReading);
    window.removeEventListener('keydown', userStartedReading);
    try { runtime.onMessage.removeListener(handleStart); } catch { /* Extension was reloaded. */ }
  }

  function currentSession() {
    if (session && canonicalKey(location.href) !== session.urlKey) clearSession();
    return session;
  }

  function sendPosition() {
    const current = currentSession();
    if (!current?.armed) return;
    const scrollY = Math.max(0, Math.round(window.scrollY));
    if (!Number.isFinite(scrollY) || scrollY === current.lastReportedY) return;

    const previousY = current.lastReportedY;
    current.lastReportedY = scrollY;
    const message: ReadingPositionMessage = {
      type: 'DOTMARK_READING_POSITION', itemId: current.itemId, url: location.href, scrollY,
    };
    try {
      void runtime.sendMessage(message).catch((error: unknown) => {
        if (/context invalidated/i.test(String(error))) dispose();
        else if (current.lastReportedY === scrollY) current.lastReportedY = previousY;
      });
    } catch {
      dispose();
    }
  }

  function scheduleSave() {
    if (!session?.armed) return;
    window.clearTimeout(saveTimer);
    saveTimer = window.setTimeout(sendPosition, 500);
  }

  function userStartedReading(event: Event) {
    if (offer && event.composedPath().includes(offer)) return;
    if (event instanceof KeyboardEvent && (
      !scrollKeys.has(event.key) || event.altKey || event.ctrlKey || event.metaKey ||
      (event.target instanceof HTMLElement && (
        event.target.isContentEditable || event.target.closest('input, select, textarea, button')
      ))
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
    const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    window.scrollTo({ top: current.savedY, behavior: reduceMotion ? 'instant' : 'smooth' });

    // Lazy content may change the maximum scroll depth shortly after the first attempt.
    for (const delay of [450, 1100]) {
      const timer = window.setTimeout(() => {
        if (currentSession() !== current) return;
        window.scrollTo({ top: current.savedY, behavior: 'instant' });
        if (delay === 1100) {
          current.armed = true;
          sendPosition();
        }
      }, delay);
      restoreTimers.push(timer);
    }
  }

  function showOffer(current: ReadingSession, { theme = 'system', language }: StartReadingMessage) {
    const host = document.createElement('div');
    host.dataset.dotmark = 'reading-position';
    host.dataset.theme = theme;
    const shadow = host.attachShadow({ mode: 'closed' });
    const style = new CSSStyleSheet();
    style.replaceSync(pillCss);
    shadow.adoptedStyleSheets = [style];

    const panel = document.createElement('div');
    panel.className = 'pill';
    const mark = document.createElement('span');
    mark.className = 'mark';
    mark.setAttribute('aria-hidden', 'true');

    const resume = document.createElement('button');
    resume.type = 'button';
    resume.textContent = language === 'en' ? 'Continue reading' : '继续上次位置';
    resume.addEventListener('click', () => restorePosition(current));

    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'close';
    close.textContent = '×';
    close.setAttribute('aria-label', language === 'en' ? 'Dismiss' : '关闭');
    close.addEventListener('click', removeOffer);
    panel.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      removeOffer();
    });

    function scheduleDismissal() {
      if (offer !== host) return;
      window.clearTimeout(offerTimer);
      panel.classList.remove('closing');
      offerTimer = window.setTimeout(() => {
        panel.classList.add('closing');
        offerTimer = window.setTimeout(removeOffer, 180);
      }, 6000);
    }

    host.addEventListener('focusin', () => {
      window.clearTimeout(offerTimer);
      panel.classList.remove('closing');
    });
    host.addEventListener('focusout', () => scheduleDismissal());

    panel.append(mark, resume, close);
    shadow.append(panel);
    document.documentElement.append(host);
    offer = host;
    scheduleDismissal();
  }

  function handleStart(message: unknown, sender: chrome.runtime.MessageSender, respond: (ok: boolean) => void) {
    if (disposed || sender.id !== extensionId || typeof message !== 'object' || !message) return;
    const config = message as Partial<StartReadingMessage>;
    if (config.type !== 'DOTMARK_START_READING' || typeof config.itemId !== 'string' || !config.itemId ||
      typeof config.url !== 'string' || typeof config.savedY !== 'number') return;
    const urlKey = canonicalKey(config.url);
    if (!urlKey || urlKey !== canonicalKey(location.href)) return;

    if (session?.itemId === config.itemId && session.urlKey === urlKey) {
      respond(true);
      return;
    }

    clearSession();
    const savedY = Number.isFinite(config.savedY) ? Math.max(0, config.savedY) : 0;
    const shouldOffer = shouldOfferReadingRestore(savedY, window.scrollY);
    session = { itemId: config.itemId, urlKey, savedY, lastReportedY: Math.max(0, Math.round(window.scrollY)), armed: !shouldOffer };
    if (shouldOffer) showOffer(session, config as StartReadingMessage);
    respond(true);
  }

  try {
    runtime.onMessage.addListener(handleStart);
    window.addEventListener('scroll', scheduleSave, { passive: true });
    window.addEventListener('wheel', userStartedReading, { passive: true });
    window.addEventListener('pointerdown', userStartedReading, { passive: true });
    window.addEventListener('touchstart', userStartedReading, { passive: true });
    window.addEventListener('keydown', userStartedReading);
    window.addEventListener('pagehide', sendPosition);
    scope.dotMarkReadingTracker = {
      alive() {
        try { return !disposed && Boolean(runtime.id); } catch { return false; }
      },
      dispose,
    };
  } catch {
    dispose();
  }
});
