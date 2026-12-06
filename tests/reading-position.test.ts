import { afterEach, describe, expect, it, vi } from 'vitest';
import { shouldOfferReadingRestore, startReadingPosition } from '../src/core/lateron/reading-position';

const config = { itemId: 'item', url: 'https://example.com/article', savedY: 320 };

afterEach(() => vi.unstubAllGlobals());

describe('shouldOfferReadingRestore', () => {
  it('requires at least 160 pixels of saved progress and 120 pixels of displacement', () => {
    expect(shouldOfferReadingRestore(159, 0)).toBe(false);
    expect(shouldOfferReadingRestore(160, 40)).toBe(true);
    expect(shouldOfferReadingRestore(160, 41)).toBe(false);
    expect(shouldOfferReadingRestore(160, 280)).toBe(true);
    expect(shouldOfferReadingRestore(Infinity, 0)).toBe(false);
  });
});

describe('startReadingPosition', () => {
  it('initializes only the top document in which the tracker was injected', async () => {
    const executeScript = vi.fn().mockResolvedValue([
      { frameId: 2, documentId: 'frame-doc' }, { frameId: 0, documentId: 'main-doc' },
    ]);
    const sendMessage = vi.fn().mockResolvedValue(true);
    vi.stubGlobal('chrome', { scripting: { executeScript }, tabs: { sendMessage } });

    expect(await startReadingPosition(12, config)).toBe(true);
    expect(executeScript).toHaveBeenCalledWith({ target: { tabId: 12 }, files: ['reading-position.js'] });
    expect(sendMessage).toHaveBeenCalledExactlyOnceWith(12, {
      type: 'DOTMARK_START_READING', ...config,
    }, { documentId: 'main-doc' });
  });

  it('avoids sending tab-wide messages when the top document is missing', async () => {
    const sendMessage = vi.fn();
    vi.stubGlobal('chrome', {
      scripting: { executeScript: vi.fn().mockResolvedValue([{ frameId: 2, documentId: 'frame-doc' }]) },
      tabs: { sendMessage },
    });

    expect(await startReadingPosition(12, config)).toBe(false);
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it('exits cleanly when navigation discards the injected document', async () => {
    const sendMessage = vi.fn().mockRejectedValue(new Error('The message port closed'));
    vi.stubGlobal('chrome', {
      scripting: { executeScript: vi.fn().mockResolvedValue([{ frameId: 0, documentId: 'old-doc' }]) },
      tabs: { sendMessage },
    });

    expect(await startReadingPosition(12, config)).toBe(false);
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });
});
