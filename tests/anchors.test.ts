import 'fake-indexeddb/auto';
import { parseHTML } from 'linkedom';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { db } from '../src/core/db/database';
import {
  appendItemNoteAnchor, getBoardSyncSnapshot, getItemNote, removeItemNoteAnchor, savePageWithAnchor, savePageWithNote,
} from '../src/core/db/library';
import type { NoteAnchor } from '../src/core/db/types';
import {
  ANCHOR_HIGHLIGHT_ATTR, ANCHOR_HIGHLIGHT_DURATION_MS, buildManualSelectionAnchor, buildTextFragmentUrl,
  captureSelectionOrVisibleAnchor, compileBlockAnchor, extractPageBlocks, locateAnchorInDocument,
  MAX_PAGE_BLOCKS,
} from '../src/core/lateron/anchors';
import { mergeBoardSnapshots } from '../src/core/sync/board-merge';
import {
  composeManagedMarkdown, extractManagedSections, renderItemMarkdown,
} from '../src/core/sync/obsidian-markdown';
import readingPositionScript from '../src/entrypoints/reading-position';
import { boardMessages } from '../src/ui/board-messages';
import { BoardNoteDrawer } from '../src/ui/board-note';
import { messages } from '../src/ui/messages';
import { PopupNoteView } from '../src/ui/popup-panels';
import { PureNotePanel } from '../src/ui/pure-note-panel';

function setupUiDom() {
  const { document, window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', window);
  vi.stubGlobal('document', document);
  vi.stubGlobal('HTMLElement', window.HTMLElement);
  vi.stubGlobal('navigator', { platform: 'MacIntel', language: 'zh-CN' });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  return { document, window, container: document.getElementById('root')! };
}

afterEach(async () => {
  const scope = globalThis as typeof globalThis & { dotMarkReadingTracker?: { dispose: () => void } };
  scope.dotMarkReadingTracker?.dispose();
  delete scope.dotMarkReadingTracker;
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await Promise.all([db.items.clear(), db.notes.clear(), db.projects.clear(), db.settings.clear()]);
});

describe('S1.1 semantic block extraction & W3C Text Fragment compilation', () => {
  it('extracts denoised semantic blocks with heading, prefix, suffix, and valid web imageUrl, capped at 200', () => {
    const paragraphs = Array.from({ length: 215 }, (_, idx) => `<p>Paragraph number ${idx + 1} with meaningful content.</p>`).join('');
    const { document } = parseHTML(`<!doctype html><html><body>
      <header><p>Site Header Navigation Noise</p></header>
      <nav><p>Sidebar Navigation Noise</p></nav>
      <main>
        <h2 id="sec-intro">Introduction</h2>
        <figure>
          <img src="https://cdn.example.com/diagram.png" />
          <p>First real content block describing DotMark architecture cleanly.</p>
        </figure>
        <p><img src="data:image/png;base64,AAAA" />Second content block ignores base64 inline images safely.</p>
        ${paragraphs}
      </main>
      <footer><p>Footer Copyright Noise</p></footer>
    </body></html>`);

    const blocks = extractPageBlocks(document, 'https://example.com/article#old-hash');
    expect(blocks).toHaveLength(MAX_PAGE_BLOCKS);
    expect(blocks[0]?.blockId).toBe('B1');
    expect(blocks[0]?.heading).toBe('Introduction');
    expect(blocks[0]?.headingId).toBe('sec-intro');
    expect(blocks[0]?.imageUrl).toBe('https://cdn.example.com/diagram.png');
    expect(blocks[1]?.blockId).toBe('B2');
    expect(blocks[1]?.imageUrl).toBeUndefined();
    expect(blocks[1]?.prefix).toContain('cleanly.');
    expect(blocks.some(block => block.text.includes('Navigation Noise'))).toBe(false);
    expect(blocks.some(block => block.text.includes('Footer Copyright'))).toBe(false);
  });

  it('builds valid W3C Text Fragment URLs encoding special directive chars and stripping old hashes', () => {
    const url = buildTextFragmentUrl('https://example.com/docs/spec#top', {
      exactQuote: 'client-side, zero-dependency & fast',
      prefix: 'before-term',
      suffix: 'after-term',
    });
    expect(url.startsWith('https://example.com/docs/spec#:~:text=')).toBe(true);
    expect(url).toContain('before%2Dterm-,');
    expect(url).toContain('client%2Dside%2C%20zero%2Ddependency%20%26%20fast');
    expect(url).toContain(',-after%2Dterm');
    expect(url).not.toContain('#top');

    const headingOnly = buildTextFragmentUrl('https://example.com/docs/spec', {
      exactQuote: '',
      headingId: 'section-2',
    });
    expect(headingOnly).toBe('https://example.com/docs/spec#section-2');
  });

  it('captures active text selection with context and generates non-colliding blockIds inside the same paragraph', () => {
    const { document, window } = parseHTML(`<!doctype html><html><body>
      <article>
        <h2 id="notes">Reading Notes</h2>
        <p id="p1">Alpha sentence opens the discussion. Beta sentence adds key evidence. Gamma sentence closes the thought.</p>
      </article>
    </body></html>`);
    const p1 = document.getElementById('p1')!;
    const mockSelection = (text: string) => ({
      toString: () => text,
      rangeCount: 1,
      anchorNode: p1.firstChild,
      getRangeAt: () => ({ commonAncestorContainer: p1.firstChild }),
    });

    let currentSelection = mockSelection('Alpha sentence opens');
    Object.defineProperty(window, 'getSelection', {
      configurable: true,
      value: () => currentSelection as unknown as Selection,
    });
    const first = captureSelectionOrVisibleAnchor(document, window, 'https://example.com/read');
    currentSelection = mockSelection('Gamma sentence closes');
    const second = captureSelectionOrVisibleAnchor(document, window, 'https://example.com/read');

    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect(first!.blockId).not.toBe(second!.blockId);
    expect(first!.heading).toBe('Reading Notes');
    expect(first!.headingId).toBe('notes');
    expect(second!.prefix).toContain('key evidence.');
    expect(second!.textFragmentUrl).toContain('#:~:text=');
  });
});

describe('S1.1 same-heading 5 paragraphs precise jump, 2s pulse highlight, and degraded heading fallback', () => {
  it('anchors 5 paragraphs under one heading and jumps to the 5th with smooth center scroll + 2s pulse highlight', () => {
    vi.useFakeTimers();
    const { document, window } = parseHTML(`<!doctype html><html><head></head><body>
      <article>
        <h2 id="deep-dive">Deep Dive Section</h2>
        <p id="p1">Paragraph one introduces the repeated core principle in context A.</p>
        <p id="p2">Paragraph two compares the repeated core principle in context B.</p>
        <p id="p3">Paragraph three tests the repeated core principle in context C.</p>
        <p id="p4">Paragraph four refines the repeated core principle in context D.</p>
        <p id="p5">Paragraph five verifies the repeated core principle in final context E.</p>
      </article>
    </body></html>`);

    const blocks = extractPageBlocks(document, 'https://example.com/deep-dive');
    expect(blocks).toHaveLength(5);
    const anchors = blocks.map(block => compileBlockAnchor('https://example.com/deep-dive', block));
    const fifthAnchor = anchors[4]!;
    expect(fifthAnchor.heading).toBe('Deep Dive Section');
    expect(fifthAnchor.headingId).toBe('deep-dive');

    // Also prove disambiguation when exactQuote is identical across paragraphs via prefix/suffix.
    const fifthEl = document.getElementById('p5')!;
    const located = locateAnchorInDocument(document, fifthAnchor);
    expect(located.tier).toBe('exact-context');
    expect(located.degraded).toBe(false);
    expect(located.element).toBe(fifthEl);

    // Wire reading-position.ts listener and verify real DOTMARK_JUMP_TO_ANCHOR message flow.
    const listeners: Array<(msg: unknown, sender: chrome.runtime.MessageSender, respond: (res: unknown) => void) => void> = [];
    vi.stubGlobal('window', window);
    vi.stubGlobal('document', document);
    vi.stubGlobal('location', { href: 'https://example.com/deep-dive' });
    vi.stubGlobal('chrome', {
      runtime: {
        id: 'dotmark-ext',
        onMessage: {
          addListener: (fn: (msg: unknown, sender: chrome.runtime.MessageSender, respond: (res: unknown) => void) => void) => listeners.push(fn),
          removeListener: vi.fn(),
        },
        sendMessage: vi.fn().mockResolvedValue(undefined),
      },
    });
    const scrollIntoView = vi.fn();
    (fifthEl as unknown as { scrollIntoView: typeof scrollIntoView }).scrollIntoView = scrollIntoView;

    readingPositionScript.main();
    expect(listeners).toHaveLength(1);

    let response: unknown;
    listeners[0]!({
      type: 'DOTMARK_JUMP_TO_ANCHOR',
      anchor: fifthAnchor,
      language: 'zh-CN',
      theme: 'light',
    }, { id: 'dotmark-ext' } as chrome.runtime.MessageSender, res => { response = res; });

    expect(response).toEqual({ ok: true, tier: 'exact-context', degraded: false });
    expect(scrollIntoView).toHaveBeenCalledWith({ behavior: 'smooth', block: 'center' });
    expect(fifthEl.getAttribute(ANCHOR_HIGHLIGHT_ATTR)).toBe('true');
    expect(document.querySelector('[data-dotmark="anchor-degraded-toast"]')).toBeNull();

    // After 2000ms highlight attribute is cleaned up automatically.
    vi.advanceTimersByTime(ANCHOR_HIGHLIGHT_DURATION_MS + 10);
    expect(fifthEl.getAttribute(ANCHOR_HIGHLIGHT_ATTR)).toBeNull();
  });

  it('degrades gracefully to heading location and shows soft top-right toast when page content changed', () => {
    vi.useFakeTimers();
    const { document, window } = parseHTML(`<!doctype html><html><head></head><body>
      <article>
        <h2 id="deep-dive">Deep Dive Section</h2>
        <p id="p-new">Completely rewritten paragraph after article revision.</p>
      </article>
    </body></html>`);

    const staleAnchor: NoteAnchor = {
      blockId: 'B5',
      point: 'Old fifth paragraph',
      exactQuote: 'Paragraph five verifies the repeated core principle in final context E.',
      heading: 'Deep Dive Section',
      headingId: 'deep-dive',
      prefix: 'in context D.',
      textFragmentUrl: 'https://example.com/deep-dive#:~:text=Paragraph%20five',
    };

    const headingEl = document.getElementById('deep-dive')!;
    const scrollIntoView = vi.fn();
    (headingEl as unknown as { scrollIntoView: typeof scrollIntoView }).scrollIntoView = scrollIntoView;

    const listeners: Array<(msg: unknown, sender: chrome.runtime.MessageSender, respond: (res: unknown) => void) => void> = [];
    vi.stubGlobal('window', window);
    vi.stubGlobal('document', document);
    vi.stubGlobal('location', { href: 'https://example.com/deep-dive' });
    vi.stubGlobal('chrome', {
      runtime: {
        id: 'dotmark-ext',
        onMessage: {
          addListener: (fn: (msg: unknown, sender: chrome.runtime.MessageSender, respond: (res: unknown) => void) => void) => listeners.push(fn),
          removeListener: vi.fn(),
        },
        sendMessage: vi.fn().mockResolvedValue(undefined),
      },
    });

    readingPositionScript.main();

    let response: unknown;
    listeners[0]!({
      type: 'DOTMARK_JUMP_TO_ANCHOR',
      anchor: staleAnchor,
      language: 'zh-CN',
      theme: 'light',
    }, { id: 'dotmark-ext' } as chrome.runtime.MessageSender, res => { response = res; });

    expect(response).toEqual({ ok: true, tier: 'heading-fallback', degraded: true });
    expect(scrollIntoView).toHaveBeenCalledWith({ behavior: 'smooth', block: 'center' });
    expect(headingEl.getAttribute(ANCHOR_HIGHLIGHT_ATTR)).toBe('true');
    expect(document.querySelector('[data-dotmark="anchor-degraded-toast"]')).not.toBeNull();
  });
});

describe('S1.1 DB persistence & Obsidian export integration', () => {
  it('saves, appends, removes anchors without clobbering handwrittenMd and exports clean Obsidian Highlights', async () => {
    const meta = {
      url: 'https://example.com/guide',
      title: 'Guide',
      summary: 'A helpful guide',
      siteName: 'example.com',
      coverUrl: '',
      faviconUrl: '',
    };
    const { item } = await savePageWithNote(meta, { handwrittenMd: 'My personal thoughts', displayMode: 'text' });
    const a1 = buildManualSelectionAnchor(meta.url, 'First quoted insight', {
      blockId: 'B1',
      heading: 'Chapter 1',
      headingId: 'ch-1',
    })!;
    const a2 = buildManualSelectionAnchor(meta.url, 'Second quoted insight', {
      blockId: 'B2',
      heading: 'Chapter 2',
    })!;

    const afterFirst = await savePageWithAnchor(meta, a1);
    expect(afterFirst.item.id).toBe(item.id);
    expect(afterFirst.note.handwrittenMd).toBe('My personal thoughts');
    expect(afterFirst.note.anchors).toHaveLength(1);

    const afterSecond = await appendItemNoteAnchor(item.id, a2);
    expect(afterSecond.anchors).toHaveLength(2);

    // Obsidian export renders ## Highlights with clickable textFragmentUrl links and does NOT leak into ## Note on pull.
    const rendered = renderItemMarkdown(afterFirst.item, 'Research', afterSecond);
    expect(rendered.frontmatter).toContain('has_note: true');
    expect(rendered.managedBody).toContain('## Note\n\nMy personal thoughts');
    expect(rendered.managedBody).toContain('## Highlights');
    expect(rendered.managedBody).toContain(`[First quoted insight ↗](${a1.textFragmentUrl}) — _Chapter 1_`);
    expect(rendered.managedBody).toContain(`[Second quoted insight ↗](${a2.textFragmentUrl}) — _Chapter 2_`);

    const fullMd = composeManagedMarkdown(rendered);
    const extracted = extractManagedSections(fullMd);
    expect(extracted.noteMd).toBe('My personal thoughts');
    expect(extracted.aiSummaryMd).toBe('');

    const snapshotBeforeRemove = await getBoardSyncSnapshot();
    const afterRemove = await removeItemNoteAnchor(item.id, 'B1');
    expect(afterRemove?.anchors.map(a => a.blockId)).toEqual(['B2']);
    expect(afterRemove?.fieldClock?.anchors).toBeTruthy();
    expect((await getItemNote(item.id))?.anchors.map(a => a.blockId)).toEqual(['B2']);

    // Merging with an older remote Obsidian snapshot must NOT resurrect the deleted B1 anchor.
    const snapshotAfterRemove = await getBoardSyncSnapshot();
    const merged = mergeBoardSnapshots(snapshotAfterRemove, snapshotBeforeRemove);
    expect(merged.snapshot.notes[0]?.anchors.map(a => a.blockId)).toEqual(['B2']);
  });
});

describe('S1.1 Note UI panels (PureNotePanel, PopupNoteView, BoardNoteDrawer)', () => {
  const sampleAnchor: NoteAnchor = {
    blockId: 'B5',
    point: 'Fifth paragraph insight',
    exactQuote: 'Paragraph five verifies the repeated core principle in final context E.',
    heading: 'Deep Dive Section',
    headingId: 'deep-dive',
    textFragmentUrl: 'https://example.com/deep-dive#:~:text=Paragraph%20five',
  };

  it('PureNotePanel preserves default read mode, conflict banner, quote button, and degraded jump feedback', async () => {
    const { document, container } = setupUiDom();
    const root = createRoot(container);
    const onCaptureAnchor = vi.fn().mockResolvedValue(undefined);
    const onJumpAnchor = vi.fn().mockResolvedValue({ degraded: true });
    const onRemoveAnchor = vi.fn().mockResolvedValue(undefined);

    try {
      await act(async () => root.render(createElement(PureNotePanel, {
        note: {
          id: 'n1',
          itemId: 'i1',
          sourceUrl: 'https://example.com/deep-dive',
          handwrittenMd: 'Read mode body',
          aiSummaryMd: '',
          displayMode: 'text',
          anchors: [sampleAnchor],
          conflictCopyMd: 'Peer edit preserved',
          createdAt: 1,
          updatedAt: 1,
          deletedAt: null,
        },
        messages: messages['zh-CN'],
        onBack: vi.fn(),
        onSave: vi.fn().mockResolvedValue(undefined),
        onResolveConflict: vi.fn().mockResolvedValue(undefined),
        onCaptureAnchor,
        onJumpAnchor,
        onRemoveAnchor,
      })));

      // Default read mode & conflict copy remain intact
      expect(document.querySelector('[data-note-mode="read"]')?.getAttribute('aria-pressed')).toBe('true');
      expect(document.querySelector('[data-testid="note-conflict-banner"]')?.textContent).toContain('Peer edit preserved');

      // Quote button shows the bottom-right arrow SVG icon instead of the duplicate bookmark icon
      const quoteBtn = document.querySelector<HTMLButtonElement>('[data-testid="quote-anchor-btn"]')!;
      expect(quoteBtn.textContent).toContain('引用选中');
      expect(quoteBtn.querySelector('.material-symbols-outlined')).toBeNull();
      expect(quoteBtn.querySelector('svg.note-quote-icon')).not.toBeNull();
      await act(async () => quoteBtn.click());
      expect(onCaptureAnchor).toHaveBeenCalledTimes(1);

      // Jump button works and surfaces degraded heading notice
      const jumpBtn = document.querySelector<HTMLButtonElement>('.note-anchor-jump')!;
      await act(async () => jumpBtn.click());
      expect(onJumpAnchor).toHaveBeenCalledWith(sampleAnchor);
      expect(document.querySelector('.note-anchor-notice')?.textContent).toContain('原网页已改版');

      // Remove button works
      const removeBtn = document.querySelector<HTMLButtonElement>('.note-anchor-remove')!;
      await act(async () => removeBtn.click());
      expect(onRemoveAnchor).toHaveBeenCalledWith('B5');
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('PopupNoteView and BoardNoteDrawer render anchors and trigger jump callbacks cleanly', async () => {
    const { document, container } = setupUiDom();
    const root = createRoot(container);
    const onCaptureAnchor = vi.fn().mockResolvedValue(undefined);
    const onJumpAnchor = vi.fn().mockResolvedValue({ degraded: false });

    try {
      await act(async () => root.render(createElement(PopupNoteView, {
        locale: 'en',
        value: 'Draft text',
        savedValue: 'Draft text',
        hasSavedNote: true,
        anchors: [sampleAnchor],
        saved: true,
        pageAvailable: true,
        onChange: vi.fn(),
        onSave: vi.fn().mockResolvedValue(undefined),
        onCaptureAnchor,
        onJumpAnchor,
      })));
      const popupQuoteBtn = document.querySelector<HTMLButtonElement>('[data-testid="quote-anchor-btn"]')!;
      expect(popupQuoteBtn.textContent).toContain('Quote selection');
      expect(popupQuoteBtn.querySelector('.material-symbols-outlined')).toBeNull();
      expect(popupQuoteBtn.querySelector('svg.note-quote-icon')).not.toBeNull();
      await act(async () => document.querySelector<HTMLButtonElement>('.note-anchor-jump')!.click());
      expect(onJumpAnchor).toHaveBeenCalledWith(sampleAnchor);

      const onBoardJump = vi.fn().mockResolvedValue({ degraded: true });
      await act(async () => root.render(createElement(BoardNoteDrawer, {
        item: {
          id: 'i1',
          entryType: 'webpage',
          url: 'https://example.com/deep-dive',
          canonicalKey: 'example.com/deep-dive',
          title: 'Deep Dive',
          summary: 'Summary',
          siteName: 'example.com',
          coverUrl: '',
          faviconUrl: '',
          titleEdited: false,
          summaryEdited: false,
          projectId: null,
          readState: 'reading',
          readAt: null,
          scrollY: 0,
          sortOrder: 0,
          savedAt: 1,
          createdAt: 1,
          updatedAt: 1,
          deletedAt: null,
          archivedAt: null,
          aiSuggestion: null,
        },
        note: {
          id: 'n1',
          itemId: 'i1',
          sourceUrl: 'https://example.com/deep-dive',
          handwrittenMd: 'Note body',
          aiSummaryMd: '',
          displayMode: 'text',
          anchors: [sampleAnchor],
          createdAt: 1,
          updatedAt: 1,
          deletedAt: null,
        },
        messages: boardMessages.en,
        onClose: vi.fn(),
        onOpen: vi.fn(),
        onSave: vi.fn().mockResolvedValue(undefined),
        onJumpAnchor: onBoardJump,
      })));
      await act(async () => document.querySelector<HTMLButtonElement>('.board-anchor')!.click());
      expect(onBoardJump).toHaveBeenCalledWith(sampleAnchor);
      expect(document.querySelector('.note-anchor-notice')?.textContent).toContain('nearest heading');
    } finally {
      await act(async () => root.unmount());
    }
  });
});
