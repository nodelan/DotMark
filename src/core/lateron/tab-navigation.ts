// Ported and adapted from LaterOn (MIT License, Copyright (c) 2026 yiiiii).
// Source: tab-navigation.js at a1a531325e4237f94a74a626296261991b16b4e0.
import { canonicalKey } from './url';

const pendingOpens = new Map<string, Promise<chrome.tabs.Tab>>();

const tabKey = (tab: chrome.tabs.Tab) => canonicalKey(tab.pendingUrl || tab.url || '');
const rankTab = (tab: chrome.tabs.Tab, preferredWindowId?: number) =>
  (tab.windowId === preferredWindowId ? 2 : 0) + (tab.active ? 1 : 0);

export async function findMatchingTabs(
  url: string,
  options?: { preferredWindowId?: number; sameWindowOnly?: boolean; incognito?: boolean; skipDiscarded?: boolean },
): Promise<chrome.tabs.Tab[]> {
  const key = canonicalKey(url);
  if (!key || typeof chrome.tabs?.query !== 'function') return [];
  const tabs = await chrome.tabs.query({}).catch(() => []);
  return tabs
    .filter(tab => (
      tab.id !== undefined
      && (options?.incognito === undefined || tab.incognito === options.incognito)
      && (!options?.skipDiscarded || !tab.discarded)
      && tabKey(tab) === key
      && (!options?.sameWindowOnly || options.preferredWindowId === undefined || tab.windowId === options.preferredWindowId)
    ))
    .sort((a, b) => rankTab(b, options?.preferredWindowId) - rankTab(a, options?.preferredWindowId));
}

async function openOrActivateTab(
  url: string,
  key: string,
  source?: chrome.windows.Window,
  sameWindowOnly = false,
  preferredWindowId?: number,
) {
  const incognito = source?.incognito ?? false;
  const targetWindowId = sameWindowOnly ? (source?.id ?? preferredWindowId) : source?.id;
  const matches = await findMatchingTabs(url, { preferredWindowId: targetWindowId, sameWindowOnly, incognito });

  for (const { id } of matches) {
    const activated = await chrome.tabs.update(id!, { active: true }).catch(() => undefined);
    if (!activated || tabKey(activated) !== key) continue;
    await chrome.windows.update(activated.windowId, { focused: true }).catch(() => undefined);
    return activated;
  }

  if (targetWindowId === undefined) return chrome.tabs.create({ url });
  return chrome.tabs.create({ url, windowId: targetWindowId }).catch((error: unknown) => {
    if (incognito) throw error;
    return chrome.tabs.create({ url });
  });
}

export async function openSavedTab(
  url: string,
  preferredWindowId?: number,
  options?: { sameWindowOnly?: boolean },
): Promise<chrome.tabs.Tab> {
  const key = canonicalKey(url);
  if (!key) throw new TypeError('DotMark can only open HTTP and HTTPS pages.');
  const restrictWindow = Boolean(options?.sameWindowOnly && preferredWindowId !== undefined);
  const source = await (preferredWindowId === undefined
    ? chrome.windows.getLastFocused({ windowTypes: ['normal', 'popup'] })
    : chrome.windows.get(preferredWindowId)).catch(() => undefined);

  // A second request can find the first request's pending tab before it commits.
  const opening = Promise.resolve(pendingOpens.get(key))
    .catch(() => undefined)
    .then(() => openOrActivateTab(url, key, source, restrictWindow, preferredWindowId));
  pendingOpens.set(key, opening);
  try {
    return await opening;
  } finally {
    if (pendingOpens.get(key) === opening) pendingOpens.delete(key);
  }
}
