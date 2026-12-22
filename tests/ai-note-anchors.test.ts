import { parseHTML } from 'linkedom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildNoteGenMessages,
  generateAnchoredNote,
  MAX_NOTE_GEN_BLOCKS,
  MAX_NOTE_GEN_CHARS,
  type AiConfig,
  type PageBlock,
} from '../src/core/ai';
import { extractPageBlocks } from '../src/core/lateron/anchors';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('AI anchored note generation & hallucination guard', () => {
  const config: AiConfig = {
    provider: 'openai',
    apiKey: 'sk-test-anchor',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
  };

  it('compiles verified blockIds into dual-mode NoteAnchors and degrades hallucinated blockId B999 to plain text', async () => {
    const pageUrl = 'https://example.com/architecture#intro';
    const { document } = parseHTML(`<!doctype html><html><body>
      <article>
        <h2 id="sec-storage">Local Storage Design</h2>
        <figure>
          <img src="https://cdn.example.com/storage-flow.png" />
          <p>DotMark persists all items locally in IndexedDB via Dexie without any remote cloud dependency.</p>
        </figure>
        <p>Paragraph anchors combine exact quotes, prefix and suffix context, and W3C Text Fragment URLs for cross-device fallback.</p>
        <h2 id="sec-privacy">Privacy Boundaries</h2>
        <p>Unconfigured AI providers never initiate network traffic and API keys remain strictly inside localSecrets.</p>
      </article>
    </body></html>`);

    const blocks = extractPageBlocks(document, pageUrl);
    expect(blocks).toHaveLength(3);

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({
      choices: [{
        message: {
          content: JSON.stringify({
            overview: 'DotMark combines local-first Dexie persistence with verifiable paragraph anchors.',
            points: [
              { point: 'All bookmarks and notes stay local in IndexedDB via Dexie.', blockId: 'B1' },
              { point: 'Dual-mode anchors pair local fingerprints with Text Fragment URLs.', blockId: '[B2]' },
              // Duplicate reference to B1 should not emit a duplicate NoteAnchor.
              { point: 'Zero cloud dependency keeps data private by default.', blockId: 'B1' },
              // Hallucinated blockId B999 must be degraded to plain bullet with zero fake anchor.
              { point: 'Fabricated point claiming nonexistent section.', blockId: 'B999' },
            ],
          }),
        },
      }],
    })));

    const result = await generateAnchoredNote(config, {
      pageUrl,
      title: 'DotMark Architecture',
      blocks,
      language: 'en',
    });

    expect(result.verifiedCount).toBe(2);
    expect(result.droppedCount).toBe(1);
    expect(result.anchors).toHaveLength(2);

    const [firstAnchor, secondAnchor] = result.anchors;
    expect(firstAnchor).toBeDefined();
    expect(firstAnchor!.blockId).toBe('B1');
    expect(firstAnchor!.point).toBe('All bookmarks and notes stay local in IndexedDB via Dexie.');
    expect(firstAnchor!.exactQuote).toContain('DotMark persists all items locally in IndexedDB');
    expect(firstAnchor!.heading).toBe('Local Storage Design');
    expect(firstAnchor!.headingId).toBe('sec-storage');
    expect(firstAnchor!.imageUrl).toBe('https://cdn.example.com/storage-flow.png');
    expect(firstAnchor!.suffix).toBeTruthy();
    expect(firstAnchor!.textFragmentUrl).toMatch(/^https:\/\/example\.com\/architecture#:~:text=/);

    expect(secondAnchor).toBeDefined();
    expect(secondAnchor!.blockId).toBe('B2');
    expect(secondAnchor!.prefix).toBeTruthy();
    expect(secondAnchor!.suffix).toBeTruthy();
    expect(secondAnchor!.heading).toBe('Local Storage Design');
    expect(secondAnchor!.textFragmentUrl).toContain('#:~:text=');

    // Zero fake anchors for B999, yet plain text bullet is preserved cleanly in aiSummaryMd.
    expect(result.anchors.some(anchor => anchor.blockId === 'B999')).toBe(false);
    expect(result.aiSummaryMd).toContain('DotMark combines local-first Dexie persistence with verifiable paragraph anchors.');
    expect(result.aiSummaryMd).toContain('- All bookmarks and notes stay local in IndexedDB via Dexie.');
    expect(result.aiSummaryMd).toContain('- Fabricated point claiming nonexistent section.');
  });

  it('caps note-generation prompt payload at MAX_NOTE_GEN_BLOCKS and MAX_NOTE_GEN_CHARS', () => {
    const blocks: PageBlock[] = Array.from({ length: 120 }, (_, idx) => ({
      blockId: `B${idx + 1}`,
      tagName: 'p',
      text: `Paragraph ${idx + 1}: ${'x'.repeat(250)}`,
      exactQuote: `Paragraph ${idx + 1}`,
      heading: 'Long Article',
    }));

    const messages = buildNoteGenMessages({
      pageUrl: 'https://example.com/long',
      title: 'Long Article',
      blocks,
      language: 'zh-CN',
    });

    const userContent = messages[1]!.content;
    expect(userContent).toContain('[B1]');
    expect(userContent).not.toContain(`[B${MAX_NOTE_GEN_BLOCKS + 1}]`);

    const blocksSection = userContent.split('Blocks:\n')[1] ?? '';
    expect(blocksSection.length).toBeLessThanOrEqual(MAX_NOTE_GEN_CHARS);
    expect(messages[0]!.content).toContain('Simplified Chinese');
  });

  it('returns empty result with 0 fetch calls when blocks are empty', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const res = await generateAnchoredNote(config, {
      pageUrl: 'https://example.com/empty',
      title: 'Empty Page',
      blocks: [],
      language: 'en',
    });

    expect(res).toEqual({
      aiSummaryMd: '',
      anchors: [],
      verifiedCount: 0,
      droppedCount: 0,
    });
    expect(fetchMock).toHaveBeenCalledTimes(0);
  });
});
