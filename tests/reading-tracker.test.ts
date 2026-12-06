import { parseHTML } from 'linkedom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import readingTracker from '../src/entrypoints/reading-position';

const extensionId = 'dotmark-test';
const originalUrl = 'https://example.com/article';
const secondUrl = 'https://example.com/another-article';
type ReadingListener = Parameters<typeof chrome.runtime.onMessage.addListener>[0];
type TrackerScope = typeof globalThis & { dotMarkReadingTracker?: { dispose(): void } };

afterEach(() => {
  const scope = globalThis as TrackerScope;
  scope.dotMarkReadingTracker?.dispose();
  delete scope.dotMarkReadingTracker;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function setupTracker() {
  vi.useFakeTimers();
  const { document, HTMLElement } = parseHTML('<html><body></body></html>');
  const attachShadow = HTMLElement.prototype.attachShadow;
  vi.spyOn(HTMLElement.prototype, 'attachShadow').mockImplementation(function (this: HTMLElement) {
    return attachShadow.call(this, { mode: 'open' });
  });
  const location = new URL(originalUrl);
  const windowEvents = new EventTarget();
  const listeners = new Set<ReadingListener>();
  let scrollY = 0;
  const scrollTo = vi.fn(({ top }: ScrollToOptions) => { scrollY = top ?? scrollY; });
  const sendMessage = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('window', {
    addEventListener: windowEvents.addEventListener.bind(windowEvents),
    removeEventListener: windowEvents.removeEventListener.bind(windowEvents),
    setTimeout,
    clearTimeout,
    get scrollY() { return scrollY; },
    scrollTo,
    matchMedia: () => ({ matches: false }),
  });
  vi.stubGlobal('location', location);
  vi.stubGlobal('document', document);
  vi.stubGlobal('CSSStyleSheet', class { replaceSync = vi.fn(); });
  vi.stubGlobal('KeyboardEvent', class extends Event {});
  vi.stubGlobal('chrome', {
    runtime: {
      id: extensionId,
      sendMessage,
      onMessage: {
        addListener: (listener: ReadingListener) => listeners.add(listener),
        removeListener: (listener: ReadingListener) => listeners.delete(listener),
      },
    },
  });

  readingTracker.main();
  return {
    location,
    scrollTo,
    sendMessage,
    input: windowEvents,
    init(url: string, savedY: number) {
      const respond = vi.fn();
      for (const listener of listeners) {
        listener({ type: 'DOTMARK_START_READING', itemId: 'test-item', url, savedY }, { id: extensionId }, respond);
      }
      return respond;
    },
    get resume() {
      return document.querySelector('[data-dotmark="reading-position"]')?.shadowRoot?.querySelector('button');
    },
  };
}

describe('on-demand reading tracker', () => {
  it('cancels lazy-content rechecks when an SPA route changes', () => {
    const page = setupTracker();
    expect(page.init(originalUrl, 320)).toHaveBeenCalledWith(true);
    expect(page.resume).toBeTruthy();

    page.resume?.click();
    expect(page.scrollTo).toHaveBeenCalledExactlyOnceWith({ top: 320, behavior: 'smooth' });
    page.location.href = secondUrl;
    vi.advanceTimersByTime(1100);

    expect(page.scrollTo).toHaveBeenCalledTimes(1);
    expect(page.sendMessage).not.toHaveBeenCalled();
  });

  it('keeps the save debounce and flushes the correct article once', () => {
    const page = setupTracker();
    page.init(originalUrl, 0);
    readingTracker.main();
    expect(page.init(originalUrl, 320)).toHaveBeenCalledExactlyOnceWith(true);
    expect(page.resume).toBeFalsy();

    page.scrollTo({ top: 190 });
    page.input.dispatchEvent(new Event('scroll'));
    vi.advanceTimersByTime(350);
    page.scrollTo({ top: 250 });
    page.input.dispatchEvent(new Event('scroll'));
    vi.advanceTimersByTime(499);
    expect(page.sendMessage).not.toHaveBeenCalled();

    page.input.dispatchEvent(new Event('pagehide'));
    vi.advanceTimersByTime(1);
    expect(page.sendMessage).toHaveBeenCalledExactlyOnceWith({
      type: 'DOTMARK_READING_POSITION', url: originalUrl, itemId: 'test-item', scrollY: 250,
    });
  });
});
