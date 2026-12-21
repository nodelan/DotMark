import { getSettings, webUrl } from '../core/db/library';
import type { Language, Theme } from '../core/db/types';
import { operationError } from './operation-input';

export type SaveToastErrorCode = 'NO_WEB_PAGE' | 'CAPTURE_FAILED';

export type SaveToastPayload =
  | { kind: 'page'; title?: string }
  | { kind: 'window'; count: number }
  | { kind: 'link' }
  | { kind: 'quote' }
  | { kind: 'error'; code: SaveToastErrorCode };

export interface InjectedToastOptions {
  message: string;
  tone: 'success' | 'error';
  theme: Theme;
  closeLabel: string;
  durationMs: number;
}

export const toastDurationMs = 3000;
export const badgeDurationMs = 2500;

let badgeTimer: ReturnType<typeof setTimeout> | undefined;

export function resetSaveToastBadge() {
  if (badgeTimer !== undefined) {
    clearTimeout(badgeTimer);
    badgeTimer = undefined;
  }
}

export function saveErrorCode(error: unknown): SaveToastErrorCode {
  const code = operationError(error);
  return code === 'STALE_PAGE' ? 'CAPTURE_FAILED' : code;
}

export function formatSaveToast(
  payload: SaveToastPayload,
  language: Language,
): Pick<InjectedToastOptions, 'message' | 'tone' | 'closeLabel'> {
  const english = language === 'en';
  const closeLabel = english ? 'Dismiss' : '关闭';

  switch (payload.kind) {
    case 'page': {
      const title = payload.title?.trim();
      return {
        tone: 'success',
        closeLabel,
        message: english
          ? (title ? `Saved · ${title}` : 'Saved current page')
          : (title ? `已收藏 · ${title}` : '已收藏当前网页'),
      };
    }
    case 'window':
      return {
        tone: 'success',
        closeLabel,
        message: english
          ? `Saved ${payload.count} tabs in this window`
          : `已收藏当前窗口 ${payload.count} 个网页`,
      };
    case 'link':
      return {
        tone: 'success',
        closeLabel,
        message: english ? 'Saved link' : '已收藏链接',
      };
    case 'quote':
      return {
        tone: 'success',
        closeLabel,
        message: english ? 'Quoted selection to note' : '已引用段落到笔记',
      };
    case 'error':
      return {
        tone: 'error',
        closeLabel,
        message: payload.code === 'NO_WEB_PAGE'
          ? (english ? 'Cannot save this page' : '当前页面无法收藏')
          : (english ? 'Could not save page' : '收藏失败，请重试'),
      };
  }
}

// Serialized by chrome.scripting.executeScript into the active tab; must stay self-contained.
export function mountSaveToast(options: InjectedToastOptions) {
  const scope = globalThis as typeof globalThis & { __dotMarkSaveToastDismiss?: () => void };
  scope.__dotMarkSaveToastDismiss?.();
  document.querySelectorAll('[data-dotmark="save-toast"]').forEach(node => node.remove());

  const css = `
    :host {
      all: initial;
      position: fixed;
      top: 16px;
      right: 16px;
      z-index: 2147483647;
      max-width: min(360px, calc(100vw - 32px));
      font: 500 13px/1.4 system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
      color: #1B1B1B;
      color-scheme: light;
      --panel: linear-gradient(155deg, rgba(255, 255, 255, 0.92), rgba(243, 243, 243, 0.84));
      --edge: rgba(0, 0, 0, 0.12);
      --shine: rgba(255, 255, 255, 0.88);
      --hover: rgba(0, 0, 0, 0.08);
      --dot-ok: #1B1B1B;
      --dot-ok-ring: rgba(0, 0, 0, 0.1);
      --dot-err: #BA1A1A;
      --dot-err-ring: rgba(186, 26, 26, 0.18);
    }
    :host([data-theme='dark']) {
      color: #E2E2E2;
      color-scheme: dark;
      --panel: linear-gradient(155deg, rgba(38, 38, 38, 0.94), rgba(20, 20, 20, 0.86));
      --edge: rgba(255, 255, 255, 0.16);
      --shine: rgba(255, 255, 255, 0.14);
      --hover: rgba(255, 255, 255, 0.12);
      --dot-ok: #E2E2E2;
      --dot-ok-ring: rgba(255, 255, 255, 0.16);
      --dot-err: #FFB4AB;
      --dot-err-ring: rgba(255, 180, 171, 0.2);
    }
    @media (prefers-color-scheme: dark) {
      :host([data-theme='system']) {
        color: #E2E2E2;
        color-scheme: dark;
        --panel: linear-gradient(155deg, rgba(38, 38, 38, 0.94), rgba(20, 20, 20, 0.86));
        --edge: rgba(255, 255, 255, 0.16);
        --shine: rgba(255, 255, 255, 0.14);
        --hover: rgba(255, 255, 255, 0.12);
        --dot-ok: #E2E2E2;
        --dot-ok-ring: rgba(255, 255, 255, 0.16);
        --dot-err: #FFB4AB;
        --dot-err-ring: rgba(255, 180, 171, 0.2);
      }
    }
    .pill {
      box-sizing: border-box;
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 6px 6px 6px 12px;
      border: 1px solid var(--edge);
      border-radius: 999px;
      background: var(--panel);
      backdrop-filter: blur(24px) saturate(180%);
      -webkit-backdrop-filter: blur(24px) saturate(180%);
      box-shadow: inset 0 1px var(--shine), 0 14px 32px -12px rgba(0, 0, 0, 0.28);
      transition: opacity 180ms ease, transform 180ms ease;
    }
    .pill.closing {
      opacity: 0;
      transform: translateY(-4px);
    }
    .dot {
      width: 7px;
      height: 7px;
      border-radius: 999px;
      flex: none;
      background: var(--dot-ok);
      box-shadow: 0 0 0 3px var(--dot-ok-ring);
    }
    .pill[data-tone='error'] .dot {
      background: var(--dot-err);
      box-shadow: 0 0 0 3px var(--dot-err-ring);
    }
    .text {
      flex: 1;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .close {
      appearance: none;
      box-sizing: border-box;
      flex: none;
      width: 26px;
      height: 26px;
      padding: 0;
      border: none;
      border-radius: 999px;
      background: none;
      color: inherit;
      font: 500 16px/1 system-ui, sans-serif;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
    }
    .close:hover { background: var(--hover); }
    .close:focus-visible { outline: 2px solid currentColor; outline-offset: -2px; }
    @media (prefers-reduced-motion: reduce) {
      .pill { transition: none; }
    }
  `;

  const host = document.createElement('div');
  host.dataset.dotmark = 'save-toast';
  host.dataset.theme = options.theme;
  const shadow = host.attachShadow({ mode: 'closed' });

  if (typeof CSSStyleSheet === 'function' && 'adoptedStyleSheets' in shadow) {
    try {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(css);
      shadow.adoptedStyleSheets = [sheet];
    } catch {
      const style = document.createElement('style');
      style.textContent = css;
      shadow.append(style);
    }
  } else {
    const style = document.createElement('style');
    style.textContent = css;
    shadow.append(style);
  }

  const pill = document.createElement('div');
  pill.className = 'pill';
  pill.dataset.tone = options.tone;
  pill.setAttribute('role', options.tone === 'error' ? 'alert' : 'status');
  pill.setAttribute('aria-live', options.tone === 'error' ? 'assertive' : 'polite');

  const dot = document.createElement('span');
  dot.className = 'dot';
  dot.setAttribute('aria-hidden', 'true');

  const text = document.createElement('span');
  text.className = 'text';
  text.textContent = options.message;

  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'close';
  close.textContent = '×';
  close.setAttribute('aria-label', options.closeLabel);

  let autoTimer: ReturnType<typeof setTimeout> | undefined;
  let removeTimer: ReturnType<typeof setTimeout> | undefined;
  let dismissed = false;

  const cleanup = () => {
    clearTimeout(autoTimer);
    clearTimeout(removeTimer);
    host.remove();
    if (scope.__dotMarkSaveToastDismiss === dismissNow) delete scope.__dotMarkSaveToastDismiss;
  };

  const dismissNow = () => {
    if (dismissed) return;
    dismissed = true;
    cleanup();
  };

  const fadeOut = () => {
    if (dismissed) return;
    dismissed = true;
    clearTimeout(autoTimer);
    pill.classList.add('closing');
    removeTimer = setTimeout(cleanup, 180);
  };

  const schedule = () => {
    clearTimeout(autoTimer);
    if (!dismissed) autoTimer = setTimeout(fadeOut, options.durationMs);
  };

  close.addEventListener('click', dismissNow);
  pill.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    event.stopPropagation();
    dismissNow();
  });
  host.addEventListener('mouseenter', () => { clearTimeout(autoTimer); });
  host.addEventListener('mouseleave', schedule);
  host.addEventListener('focusin', () => { clearTimeout(autoTimer); });
  host.addEventListener('focusout', schedule);

  pill.append(dot, text, close);
  shadow.append(pill);
  (document.documentElement ?? document.body)?.append(host);
  scope.__dotMarkSaveToastDismiss = dismissNow;
  schedule();
}

export function flashActionBadge(tone: 'success' | 'error') {
  resetSaveToastBadge();
  const action = typeof chrome !== 'undefined' ? chrome.action : undefined;
  if (!action?.setBadgeText) return;
  const color = tone === 'error' ? '#474747' : '#1B1B1B';
  void Promise.resolve(action.setBadgeBackgroundColor?.({ color })).catch(() => {});
  void Promise.resolve(action.setBadgeTextColor?.({ color: '#FFFFFF' })).catch(() => {});
  void Promise.resolve(action.setBadgeText({ text: tone === 'error' ? '!' : '✓' })).catch(() => {});
  badgeTimer = setTimeout(() => {
    badgeTimer = undefined;
    const currentAction = typeof chrome !== 'undefined' ? chrome.action : undefined;
    void Promise.resolve(currentAction?.setBadgeText?.({ text: '' })).catch(() => {});
  }, badgeDurationMs);
}

export async function showSaveToast(
  tab: Pick<chrome.tabs.Tab, 'id' | 'url'> | undefined,
  payload: SaveToastPayload,
): Promise<'toast' | 'badge'> {
  const settings = await getSettings().catch(() => ({
    language: 'zh-CN' as Language,
    theme: 'system' as Theme,
  }));
  const { message, tone, closeLabel } = formatSaveToast(payload, settings.language);
  const executeScript = typeof chrome !== 'undefined' ? chrome.scripting?.executeScript : undefined;

  if (tab?.id !== undefined && webUrl(tab.url) && typeof executeScript === 'function') {
    try {
      await executeScript({
        target: { tabId: tab.id },
        func: mountSaveToast,
        args: [{ message, tone, theme: settings.theme, closeLabel, durationMs: toastDurationMs }],
      });
      return 'toast';
    } catch {
      // Restricted pages or missing host access fall back to the monochrome toolbar badge.
    }
  }

  flashActionBadge(tone);
  return 'badge';
}

export function showSaveErrorToast(
  tab: Pick<chrome.tabs.Tab, 'id' | 'url'> | undefined,
  error: unknown,
) {
  return showSaveToast(tab, { kind: 'error', code: saveErrorCode(error) });
}
