import { getSettings, webUrl } from '../core/db/library';
import { detectBrowserLanguage, type Language, type Theme } from '../core/db/types';
import { operationError } from './operation-input';

type SaveToastErrorCode = 'NO_WEB_PAGE' | 'CAPTURE_FAILED';
type SaveToastPayload =
  | { kind: 'page'; title?: string } | { kind: 'window'; count: number }
  | { kind: 'link' } | { kind: 'quote' } | { kind: 'error'; code: SaveToastErrorCode };

export interface InjectedToastOptions {
  message: string; tone: 'success' | 'error'; theme: Theme; closeLabel: string; durationMs: number;
}

export const toastDurationMs = 3000;
export const badgeDurationMs = 2500;
let badgeTimer: ReturnType<typeof setTimeout> | undefined;

export function resetSaveToastBadge() {
  if (badgeTimer !== undefined) { clearTimeout(badgeTimer); badgeTimer = undefined; }
}

export function saveErrorCode(error: unknown): SaveToastErrorCode {
  const code = operationError(error);
  return code === 'STALE_PAGE' ? 'CAPTURE_FAILED' : code;
}

const SAVE_TOAST_COPY: Record<Language, {
  closeLabel: string;
  savedTitle: (title: string) => string;
  savedPage: string;
  savedWindow: (count: number) => string;
  savedLink: string;
  quotedSelection: string;
  noWebPage: string;
  captureFailed: string;
}> = {
  'zh-CN': {
    closeLabel: '关闭',
    savedTitle: title => `已收藏 · ${title}`,
    savedPage: '已收藏当前网页',
    savedWindow: count => `已收藏当前窗口 ${count} 个网页`,
    savedLink: '已收藏链接',
    quotedSelection: '已引用段落到笔记',
    noWebPage: '当前页面无法收藏',
    captureFailed: '收藏失败，请重试',
  },
  'zh-TW': {
    closeLabel: '關閉',
    savedTitle: title => `已收藏 · ${title}`,
    savedPage: '已收藏目前網頁',
    savedWindow: count => `已收藏目前視窗 ${count} 個網頁`,
    savedLink: '已收藏連結',
    quotedSelection: '已引用段落至筆記',
    noWebPage: '目前頁面無法收藏',
    captureFailed: '收藏失敗，請重試',
  },
  en: {
    closeLabel: 'Dismiss',
    savedTitle: title => `Saved · ${title}`,
    savedPage: 'Saved current page',
    savedWindow: count => `Saved ${count} tabs in this window`,
    savedLink: 'Saved link',
    quotedSelection: 'Quoted selection to note',
    noWebPage: 'Cannot save this page',
    captureFailed: 'Could not save page',
  },
  ja: {
    closeLabel: '閉じる',
    savedTitle: title => `保存しました · ${title}`,
    savedPage: 'このページを保存しました',
    savedWindow: count => `このウィンドウの ${count} 件を保存しました`,
    savedLink: 'リンクを保存しました',
    quotedSelection: '選択箇所をノートに引用しました',
    noWebPage: 'このページは保存できません',
    captureFailed: '保存できませんでした',
  },
  es: {
    closeLabel: 'Cerrar',
    savedTitle: title => `Guardado · ${title}`,
    savedPage: 'Página guardada',
    savedWindow: count => (count === 1 ? '1 pestaña guardada en esta ventana' : `${count} pestañas guardadas en esta ventana`),
    savedLink: 'Enlace guardado',
    quotedSelection: 'Cita añadida a la nota',
    noWebPage: 'No se puede guardar esta página',
    captureFailed: 'No se pudo guardar la página',
  },
};

export function formatSaveToast(
  payload: SaveToastPayload, language: Language,
): Pick<InjectedToastOptions, 'message' | 'tone' | 'closeLabel'> {
  const copy = SAVE_TOAST_COPY[language] ?? SAVE_TOAST_COPY.en;
  const tone = payload.kind === 'error' ? 'error' : 'success';
  const message = payload.kind === 'page'
    ? (() => { const t = payload.title?.trim(); return t ? copy.savedTitle(t) : copy.savedPage; })()
    : payload.kind === 'window' ? copy.savedWindow(payload.count)
    : payload.kind === 'link' ? copy.savedLink
    : payload.kind === 'quote' ? copy.quotedSelection
    : payload.code === 'NO_WEB_PAGE' ? copy.noWebPage
    : copy.captureFailed;
  return { tone, closeLabel: copy.closeLabel, message };
}

// Serialized by chrome.scripting.executeScript into the active tab; must stay self-contained.
export function mountSaveToast(options: InjectedToastOptions) {
  const scope = globalThis as typeof globalThis & { __dotMarkSaveToastDismiss?: () => void };
  scope.__dotMarkSaveToastDismiss?.();
  document.querySelectorAll('[data-dotmark="save-toast"]').forEach(node => node.remove());

  const darkVars = `color:#E2E2E2;color-scheme:dark;--panel:linear-gradient(155deg,rgba(38,38,38,.94),rgba(20,20,20,.86));--edge:rgba(255,255,255,.16);--shine:rgba(255,255,255,.14);--hover:rgba(255,255,255,.12);--dot-ok:#E2E2E2;--dot-ok-ring:rgba(255,255,255,.16);--dot-err:#FFB4AB;--dot-err-ring:rgba(255,180,171,.2);`;
  const css = `
    :host{all:initial;position:fixed;top:16px;right:16px;z-index:2147483647;max-width:min(360px,calc(100vw - 32px));font:500 13px/1.4 system-ui,-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;color:#1B1B1B;color-scheme:light;--panel:linear-gradient(155deg,rgba(255,255,255,.92),rgba(243,243,243,.84));--edge:rgba(0,0,0,.12);--shine:rgba(255,255,255,.88);--hover:rgba(0,0,0,.08);--dot-ok:#1B1B1B;--dot-ok-ring:rgba(0,0,0,.1);--dot-err:#BA1A1A;--dot-err-ring:rgba(186,26,26,.18);}
    :host([data-theme='dark']){${darkVars}}
    @media(prefers-color-scheme:dark){:host([data-theme='system']){${darkVars}}}
    .pill{box-sizing:border-box;display:flex;align-items:center;gap:8px;padding:6px 6px 6px 12px;border:1px solid var(--edge);border-radius:999px;background:var(--panel);backdrop-filter:blur(24px) saturate(180%);-webkit-backdrop-filter:blur(24px) saturate(180%);box-shadow:inset 0 1px var(--shine),0 14px 32px -12px rgba(0,0,0,.28);transition:opacity 180ms ease,transform 180ms ease;}
    .pill.closing{opacity:0;transform:translateY(-4px);}
    .dot{width:7px;height:7px;border-radius:999px;flex:none;background:var(--dot-ok);box-shadow:0 0 0 3px var(--dot-ok-ring);}
    .pill[data-tone='error'] .dot{background:var(--dot-err);box-shadow:0 0 0 3px var(--dot-err-ring);}
    .text{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
    .close{appearance:none;box-sizing:border-box;flex:none;width:26px;height:26px;padding:0;border:none;border-radius:999px;background:none;color:inherit;cursor:pointer;font:500 16px/1 system-ui,sans-serif;display:inline-flex;align-items:center;justify-content:center;}
    .close:hover{background:var(--hover);}
    .close:focus-visible{outline:2px solid currentColor;outline-offset:-2px;}
    @media(prefers-reduced-motion:reduce){.pill{transition:none;}}`;

  const host = document.createElement('div');
  host.dataset.dotmark = 'save-toast';
  host.dataset.theme = options.theme;
  const shadow = host.attachShadow({ mode: 'closed' });
  let styled = false;
  if (typeof CSSStyleSheet === 'function' && 'adoptedStyleSheets' in shadow) {
    try { const s = new CSSStyleSheet(); s.replaceSync(css); shadow.adoptedStyleSheets = [s]; styled = true; } catch { /* fallback */ }
  }
  if (!styled) { const s = document.createElement('style'); s.textContent = css; shadow.append(s); }

  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string) => {
    const node = document.createElement(tag);
    node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const pill = el('div', 'pill');
  pill.dataset.tone = options.tone;
  pill.setAttribute('role', options.tone === 'error' ? 'alert' : 'status');
  pill.setAttribute('aria-live', options.tone === 'error' ? 'assertive' : 'polite');
  const dot = el('span', 'dot');
  dot.setAttribute('aria-hidden', 'true');
  const text = el('span', 'text', options.message);
  const close = el('button', 'close', '×');
  close.type = 'button';
  close.setAttribute('aria-label', options.closeLabel);

  let autoTimer: ReturnType<typeof setTimeout> | undefined;
  let removeTimer: ReturnType<typeof setTimeout> | undefined;
  let fading = false;
  let removed = false;
  const cleanup = () => {
    if (removed) return;
    removed = true;
    clearTimeout(autoTimer);
    clearTimeout(removeTimer);
    host.remove();
    if (scope.__dotMarkSaveToastDismiss === cleanup) delete scope.__dotMarkSaveToastDismiss;
  };
  const schedule = () => {
    clearTimeout(autoTimer);
    if (!fading && !removed) {
      autoTimer = setTimeout(() => {
        if (fading || removed) return;
        fading = true;
        clearTimeout(autoTimer);
        pill.classList.add('closing');
        removeTimer = setTimeout(cleanup, 180);
      }, options.durationMs);
    }
  };

  close.addEventListener('click', cleanup);
  pill.addEventListener('keydown', e => { if (e.key === 'Escape') { e.stopPropagation(); cleanup(); } });
  for (const ev of ['mouseenter', 'focusin'] as const) host.addEventListener(ev, () => clearTimeout(autoTimer));
  for (const ev of ['mouseleave', 'focusout'] as const) host.addEventListener(ev, schedule);
  pill.append(dot, text, close);
  shadow.append(pill);
  (document.documentElement ?? document.body)?.append(host);
  scope.__dotMarkSaveToastDismiss = cleanup;
  schedule();
}

function flashActionBadge(tone: 'success' | 'error') {
  resetSaveToastBadge();
  const action = typeof chrome !== 'undefined' ? chrome.action : undefined;
  if (!action?.setBadgeText) return;
  const ignore = (p: unknown) => { void Promise.resolve(p).catch(() => {}); };
  ignore(action.setBadgeBackgroundColor?.({ color: tone === 'error' ? '#474747' : '#1B1B1B' }));
  ignore(action.setBadgeTextColor?.({ color: '#FFFFFF' }));
  ignore(action.setBadgeText({ text: tone === 'error' ? '!' : '✓' }));
  badgeTimer = setTimeout(() => {
    badgeTimer = undefined;
    ignore(typeof chrome !== 'undefined' ? chrome.action?.setBadgeText?.({ text: '' }) : undefined);
  }, badgeDurationMs);
}

export async function showSaveToast(tab: Pick<chrome.tabs.Tab, 'id' | 'url'> | undefined, payload: SaveToastPayload): Promise<'toast' | 'badge'> {
  const settings = await getSettings().catch(() => ({ language: detectBrowserLanguage(), theme: 'system' as Theme }));
  const { message, tone, closeLabel } = formatSaveToast(payload, settings.language);
  const executeScript = typeof chrome !== 'undefined' ? chrome.scripting?.executeScript : undefined;
  if (tab?.id !== undefined && webUrl(tab.url) && typeof executeScript === 'function') {
    try {
      await executeScript({ target: { tabId: tab.id }, func: mountSaveToast, args: [{ message, tone, theme: settings.theme, closeLabel, durationMs: toastDurationMs }] });
      return 'toast';
    } catch { /* Restricted pages or missing host access fall back to the monochrome toolbar badge. */ }
  }
  flashActionBadge(tone);
  return 'badge';
}

export const showSaveErrorToast = (tab: Pick<chrome.tabs.Tab, 'id' | 'url'> | undefined, error: unknown) =>
  showSaveToast(tab, { kind: 'error', code: saveErrorCode(error) });
