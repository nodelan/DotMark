// Ported and adapted from LaterOn (MIT License, Copyright (c) 2026 yiiiii).
// Source: background.js at a1a531325e4237f94a74a626296261991b16b4e0.
import { db } from '../core/db/database';
import type { Item } from '../core/db/types';
import { escapeHtml } from '../core/sync/shared';

export function rankMatches(items: Item[], query: string, projectNames: ReadonlyMap<string, string>) {
  const phrase = query.trim().toLocaleLowerCase().replace(/\s+/g, ' ');
  const words = phrase ? phrase.split(' ') : [];
  return items.flatMap(item => {
    const title = item.title.toLocaleLowerCase();
    const project = (item.projectId && projectNames.get(item.projectId)) || '';
    const haystack = `${title} ${item.summary} ${item.siteName} ${item.url} ${project}`.toLocaleLowerCase();
    if (words.some(word => !haystack.includes(word))) return [];
    const score = !phrase ? 0
      : title.startsWith(phrase) ? 4
      : title.includes(phrase) ? 3
      : words.every(word => title.includes(word)) ? 2 : 1;
    return [{ item, score }];
  }).sort((a, b) => b.score - a.score || b.item.savedAt - a.item.savedAt)
    .slice(0, 5).map(({ item }) => item);
}

export async function searchLibrary(query: string) {
  const [items, projects] = await Promise.all([
    db.items.filter(item =>
      item.entryType === 'webpage' && item.deletedAt === null && item.archivedAt === null).toArray(),
    db.projects.toArray(),
  ]);
  const inactive = new Set(projects.filter(p => p.archivedAt !== null || p.deletedAt !== null).map(p => p.id));
  const activeNames = new Map(projects.filter(p => !inactive.has(p.id)).map(p => [p.id, p.name]));
  return rankMatches(items.filter(item => !item.projectId || !inactive.has(item.projectId)), query, activeNames);
}

export function suggestion(item: Item): chrome.omnibox.SuggestResult {
  return {
    content: item.url,
    description: `<match>${escapeHtml(item.title.slice(0, 110))}</match> <dim>· ${escapeHtml(item.siteName)}</dim>`,
  };
}
