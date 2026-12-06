// Ported and adapted from LaterOn (MIT License, Copyright (c) 2026 yiiiii).
// Source: tab-navigation.js at a1a531325e4237f94a74a626296261991b16b4e0.
import { canonicalKey } from './url';

const pendingOpens = new Map<string, Promise<chrome.tabs.Tab>>();

function tabKey(tab: chrome.tabs.Tab) {
  return canonicalKey(tab.pendingUrl || tab.url || '');
}

function rankTab(tab: chrome.tabs.Tab, preferredWindowId?: number) {
  return (tab.windowId === preferredWindowId ? 2 : 0) + (tab.active ? 1 : 0);
}

async function openOrActivateTab(
  url: string,
  key: string,
  source?: chrome.windows.Window,
  sameWindowOnly = false,
  preferredWindowId?: number,
) {
  const tabs = await chrome.tabs.query({}).catch(() => []);
  const incognito = source?.incognito ?? false;
  const targetWindowId = sameWindowOnly ? (source?.id ?? preferredWindowId) : source?.id;
  const matches = tabs
    .filter((tab) => (
      tab.id !== undefined
      && tab.incognito === incognito
      && tabKey(tab) === key
      && (!sameWindowOnly || targetWindowId === undefined || tab.windowId === targetWindowId)
    ))
    .sort((a, b) => rankTab(b, targetWindowId) - rankTab(a, targetWindowId));

  for (const { id } of matches) {
    if (id === undefined) continue;
    const activated = await chrome.tabs.update(id, { active: true }).catch(() => undefined);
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
  const sourceRequest = preferredWindowId === undefined
    ? chrome.windows.getLastFocused({ windowTypes: ['normal', 'popup'] })
    : chrome.windows.get(preferredWindowId);
  const source = await sourceRequest.catch(() => undefined);

  // A second request can find the first request's pending tab before it commits.
  const earlier = pendingOpens.get(key);
  const opening = Promise.resolve(earlier)
    .catch(() => undefined)
    .then(() => openOrActivateTab(url, key, source, restrictWindow, preferredWindowId));
  pendingOpens.set(key, opening);
  try {
    return await opening;
  } finally {
    if (pendingOpens.get(key) === opening) pendingOpens.delete(key);
  }
}
