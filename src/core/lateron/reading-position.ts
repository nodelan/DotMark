// Ported and adapted from LaterOn (MIT License, Copyright (c) 2026 yiiiii).
// Source: reading-position-background.js at a1a531325e4237f94a74a626296261991b16b4e0.
import type { Language, Theme } from '../db/types';
import { canonicalKey } from './url';

export interface ReadingPositionConfig {
  itemId: string;
  url: string;
  savedY: number;
  language?: Language;
  theme?: Theme;
}

export interface StartReadingMessage extends ReadingPositionConfig {
  type: 'DOTMARK_START_READING';
}

export interface ReadingPositionMessage {
  type: 'DOTMARK_READING_POSITION';
  itemId: string;
  url: string;
  scrollY: number;
}

export function shouldOfferReadingRestore(savedY: number, currentY: number) {
  return Number.isFinite(savedY) && savedY >= 160 && Math.abs(currentY - savedY) >= 120;
}

export async function sendReadingBridgeMessage<T>(tabId: number, message: unknown): Promise<T | undefined> {
  try {
    const results = await chrome.scripting.executeScript({ target: { tabId }, files: ['reading-position.js'] });
    const documentId = results.find(result => result.frameId === 0)?.documentId;
    if (!documentId) return undefined;
    return await chrome.tabs.sendMessage(tabId, message, { documentId }) as T;
  } catch {
    // Restricted pages, missing host access and navigation during injection are normal.
    return undefined;
  }
}

export async function startReadingPosition(tabId: number, config: ReadingPositionConfig) {
  if (!canonicalKey(config.url)) return false;
  const message: StartReadingMessage = { type: 'DOTMARK_START_READING', ...config };
  return (await sendReadingBridgeMessage<unknown>(tabId, message)) === true;
}
