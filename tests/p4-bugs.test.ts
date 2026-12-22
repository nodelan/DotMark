import 'fake-indexeddb/auto';
import { parseHTML } from 'linkedom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { db } from '../src/core/db/database';
import { formatSavedDate, getCollator, getLongDateFormatter, getNumberFormatter } from '../src/core/formatters';
import {
  buildManualSelectionAnchor, buildTextFragmentUrl, captureSelectionOrVisibleAnchor, locateAnchorInDocument,
} from '../src/core/lateron/anchors';
import {
  bindNoteSplitTab, clearLastSidePanelTab, readLastSidePanelTabs, readNoteSplitTabs, setLastSidePanelTab,
  unbindNoteSplitTab, type NoteSplitTabBinding,
} from '../src/core/note-split';
import { getItemSearchHaystack, tokenizeQuery } from '../src/core/search';
import {
  checkLocalDiskUpdate, CLOUD_UPDATE_COOLDOWN_MS, detectAvailableUpdate, getAvailableUpdate, setAvailableUpdate,
  setUpdateChannel,
} from '../src/core/update';

afterEach(async () => {
  await Promise.all([db.localHandles.clear(), db.diagnostics.clear()]);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('P4 bug regressions: anchors.ts', () => {
  it('does not throw URIError when emoji/non-BMP surrogate pairs fall on slice boundaries', () => {
    // 23 ASCII chars + rocket emoji (UTF-16 code units 23..24) sits right across the 24-char prefix/suffix boundary,
    // and 31 ASCII chars + rocket emoji sits across the 32-char start/end boundary for >84-char quotes.
    const prefixWithBoundaryEmoji = `${'a'.repeat(23)}🚀`;
    const suffixWithBoundaryEmoji = `${'b'.repeat(23)}🚀tail`;
    const longQuoteWithBoundaryEmoji = `${'x'.repeat(31)}🚀${'y'.repeat(40)}🔥${'z'.repeat(31)}`;

    expect(() => buildTextFragmentUrl('https://example.com/emoji', {
      exactQuote: longQuoteWithBoundaryEmoji,
      prefix: prefixWithBoundaryEmoji,
      suffix: suffixWithBoundaryEmoji,
    })).not.toThrow();

    const url = buildTextFragmentUrl('https://example.com/emoji', {
      exactQuote: longQuoteWithBoundaryEmoji,
      prefix: prefixWithBoundaryEmoji,
      suffix: suffixWithBoundaryEmoji,
    });
    expect(url).toContain('#:~:text=');

    // Also verify buildManualSelectionAnchor when a 200-char boundary splits an emoji.
    const selection200 = `${'k'.repeat(199)}🚀 trailing words`;
    expect(() => buildManualSelectionAnchor('https://example.com/emoji', selection200)).not.toThrow();
    const anchor = buildManualSelectionAnchor('https://example.com/emoji', selection200);
    expect(anchor?.textFragmentUrl).toContain('#:~:text=');
  });

  it('does not match empty or icon-only headings in Tier 3 partial heading fallback', () => {
    const { document } = parseHTML(`<!doctype html><html><body>
      <article>
        <h1 id="empty-icon-heading"><svg aria-hidden="true"></svg></h1>
        <h2 id="real-section">Advanced Caching Strategies Overview</h2>
        <p>Revised body content without the old quote.</p>
      </article>
    </body></html>`);

    const located = locateAnchorInDocument(document, {
      blockId: 'B2',
      point: 'Missing quote',
      exactQuote: 'This paragraph was completely deleted during editing.',
      heading: 'Advanced Caching Strategies',
      textFragmentUrl: 'https://example.com/post#:~:text=deleted',
    });

    expect(located.tier).toBe('heading-fallback');
    expect(located.element?.getAttribute('id')).toBe('real-section');

    // When no heading actually matches, an empty heading must NOT cause a false positive.
    const missing = locateAnchorInDocument(document, {
      blockId: 'B3',
      point: 'Missing quote',
      exactQuote: 'Another deleted paragraph.',
      heading: 'Unrelated Nonexistent Chapter',
      textFragmentUrl: 'https://example.com/post#:~:text=unrelated',
    });
    expect(missing.tier).toBe('not-found');
    expect(missing.element).toBeNull();
  });

  it('locates quotes past char 600 of a long paragraph and computes adjacent suffix for >200-char selections', () => {
    const lead = 'Introductory filler sentence repeated for length. '.repeat(14); // 700 chars
    const tailQuote = 'Critical conclusion located well beyond six hundred characters.';
    const { document, window } = parseHTML(`<!doctype html><html><body>
      <article>
        <h2 id="long-sec">Long Analysis</h2>
        <p id="long-p">${lead}${tailQuote} Following verification words.</p>
      </article>
    </body></html>`);

    const longP = document.getElementById('long-p')!;
    const located = locateAnchorInDocument(document, {
      blockId: 'B1-tail',
      point: tailQuote,
      exactQuote: tailQuote,
      heading: 'Long Analysis',
      headingId: 'long-sec',
      textFragmentUrl: 'https://example.com/long#:~:text=Critical',
    });
    expect(located.tier).toBe('exact-quote');
    expect(located.element).toBe(longP);

    // Now test >200-char selection: suffix must immediately follow the clamped exactQuote, not skip past rawSelected.
    const longSelection = 'Alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon phi chi psi omega '
      + 'one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty.';
    expect(longSelection.length).toBeGreaterThan(200);
    const { document: doc2, window: win2 } = parseHTML(`<!doctype html><html><body>
      <article><p id="p-sel">${longSelection} AFTER_SELECTION_MARKER</p></article>
    </body></html>`);
    const pSel = doc2.getElementById('p-sel')!;
    Object.defineProperty(win2, 'getSelection', {
      configurable: true,
      value: () => ({
        toString: () => longSelection,
        rangeCount: 1,
        anchorNode: pSel.firstChild,
        getRangeAt: () => ({ commonAncestorContainer: pSel.firstChild }),
      }) as unknown as Selection,
    });
    const captured = captureSelectionOrVisibleAnchor(doc2, win2, 'https://example.com/sel');
    expect(captured).not.toBeNull();
    // Suffix should come from the immediately following text after exactQuote (inside longSelection),
    // NOT skip ahead to AFTER_SELECTION_MARKER.
    expect(captured!.suffix).toBeTruthy();
    expect(captured!.suffix).not.toContain('AFTER_SELECTION_MARKER');
    const fullText = pSel.textContent!;
    const idx = fullText.indexOf(captured!.exactQuote);
    expect(idx).toBeGreaterThanOrEqual(0);
    expect(fullText.slice(idx + captured!.exactQuote.length).trim().startsWith(captured!.suffix!)).toBe(true);
    void window;
  });
});

describe('P4 bug regressions: note-split.ts concurrent read-modify-write', () => {
  function stubDelayedSessionStorage(delayMs = 5) {
    const store: Record<string, unknown> = {};
    const get = vi.fn(async (key: string) => {
      await new Promise(r => setTimeout(r, delayMs));
      return { [key]: store[key] === undefined ? undefined : structuredClone(store[key]) };
    });
    const set = vi.fn(async (items: Record<string, unknown>) => {
      await new Promise(r => setTimeout(r, delayMs));
      for (const [k, v] of Object.entries(items)) store[k] = structuredClone(v);
    });
    const remove = vi.fn(async (key: string) => {
      await new Promise(r => setTimeout(r, delayMs));
      delete store[key];
    });
    vi.stubGlobal('chrome', { storage: { session: { get, set, remove } } });
    return { store };
  }

  it('does not lose entries on concurrent bindNoteSplitTab or resurrect on concurrent unbindNoteSplitTab', async () => {
    stubDelayedSessionStorage(5);
    const makeBinding = (tabId: number): NoteSplitTabBinding => ({
      tabId,
      windowId: 1,
      itemId: `item-${tabId}`,
      url: `https://example.com/${tabId}`,
      canonicalKey: `https://example.com/${tabId}`,
      boundAt: 1000 + tabId,
    });

    await Promise.all([
      bindNoteSplitTab(makeBinding(101)),
      bindNoteSplitTab(makeBinding(102)),
      bindNoteSplitTab(makeBinding(103)),
    ]);
    expect(Object.keys(await readNoteSplitTabs()).sort()).toEqual(['101', '102', '103']);

    await Promise.all([
      unbindNoteSplitTab(101),
      unbindNoteSplitTab(102),
    ]);
    expect(Object.keys(await readNoteSplitTabs())).toEqual(['103']);
  });

  it('does not lose entries on concurrent setLastSidePanelTab / clearLastSidePanelTab', async () => {
    stubDelayedSessionStorage(5);
    await Promise.all([
      setLastSidePanelTab(1, 10),
      setLastSidePanelTab(2, 20),
    ]);
    expect(await readLastSidePanelTabs()).toEqual({ '1': 10, '2': 20 });

    await Promise.all([
      clearLastSidePanelTab(10),
      clearLastSidePanelTab(20),
    ]);
    expect(await readLastSidePanelTabs()).toEqual({});
  });
});

describe('P4 bug regressions: update.ts', () => {
  it('clears stale local cached update when switching to cloud channel even during cooldown', async () => {
    const t0 = 1_700_000_000_000;
    const requestUpdateCheck = vi.fn().mockResolvedValue({ status: 'no_update' });

    // First record a cloud check timestamp to enter cooldown.
    await setUpdateChannel('cloud');
    await detectAvailableUpdate({
      runningVersion: '0.1.59',
      now: t0,
      getSelf: async () => ({ installType: 'normal' }),
      requestUpdateCheck,
    });

    // Simulate a stale local update remaining in localHandles.
    await setAvailableUpdate({
      channel: 'local',
      kind: 'version',
      currentVersion: '0.1.59',
      nextVersion: '0.1.60',
      readyToReload: true,
      detectedAt: t0 + 1000,
    });

    // Detect under cloud channel while still in cooldown -> stale local cache MUST be cleared.
    const detected = await detectAvailableUpdate({
      runningVersion: '0.1.59',
      now: t0 + 10_000,
      getSelf: async () => ({ installType: 'normal' }),
      requestUpdateCheck,
    });
    expect(detected).toBeNull();
    expect(await getAvailableUpdate({ runningVersion: '0.1.59' })).toBeNull();
  });

  it('does not permanently lock cloud update cooldown when system clock jumps backward', async () => {
    const futureT = 1_800_000_000_000;
    const currentT = 1_700_000_000_000; // clock moved backward
    await setUpdateChannel('cloud');
    const requestUpdateCheck = vi.fn()
      .mockResolvedValueOnce({ status: 'no_update' })
      .mockResolvedValueOnce({ status: 'update_available', version: '0.2.0' });

    // Record check at futureT.
    await detectAvailableUpdate({
      runningVersion: '0.1.59',
      now: futureT,
      getSelf: async () => ({ installType: 'normal' }),
      requestUpdateCheck,
    });
    expect(requestUpdateCheck).toHaveBeenCalledTimes(1);

    // System clock moved backward -> must not be stuck in cooldown.
    const found = await detectAvailableUpdate({
      runningVersion: '0.1.59',
      now: currentT,
      getSelf: async () => ({ installType: 'normal' }),
      requestUpdateCheck,
    });
    expect(requestUpdateCheck).toHaveBeenCalledTimes(2);
    expect(found?.nextVersion).toBe('0.2.0');
    void CLOUD_UPDATE_COOLDOWN_MS;
  });

  it('returns failed without calling fetch when getURL returns empty string', async () => {
    const fetchImpl = vi.fn();
    const res = await checkLocalDiskUpdate({
      runningVersion: '0.1.59',
      getURL: () => '',
      getSelf: async () => ({ installType: 'development' }),
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(res).toEqual({ status: 'failed' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('P4 bug regressions: search.ts & formatters.ts locale edge cases', () => {
  it('handles empty or whitespace-padded locale without throwing RangeError', () => {
    const item = { title: 'DotMark', summary: 'Guide', url: 'https://example.com', siteName: 'Example' };
    expect(() => tokenizeQuery('DotMark Guide', '')).not.toThrow();
    expect(() => tokenizeQuery('DotMark Guide', '   ')).not.toThrow();
    expect(() => getItemSearchHaystack(item, 'Docs', '')).not.toThrow();
    expect(() => getItemSearchHaystack(item, 'Docs', '  en  ')).not.toThrow();

    expect(() => getCollator(' en ')).not.toThrow();
    expect(() => getLongDateFormatter(' zh-CN ')).not.toThrow();
    expect(() => getNumberFormatter(' en ')).not.toThrow();
    expect(() => formatSavedDate(' en ', Date.UTC(2026, 3, 7))).not.toThrow();
  });
});
