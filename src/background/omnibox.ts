// Ported and adapted from LaterOn (MIT License, Copyright (c) 2026 yiiiii).
// Source: background.js at a1a531325e4237f94a74a626296261991b16b4e0.
import { db } from '../core/db/database';
import type { Item } from '../core/db/types';

function escapeXml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

export function rankMatches(items: Item[], query: string, projectNames: ReadonlyMap<string, string>) {
  const phrase = query.trim().toLocaleLowerCase().replace(/\s+/g, ' ');
  const words = phrase ? phrase.split(' ') : [];
  return items.flatMap(item => {
    const title = item.title.toLocaleLowerCase();
    const project = (item.projectId && projectNames.get(item.projectId)) || '';
    const haystack = [title, item.summary, item.siteName, item.url, project, ...item.tags]
      .join(' ').toLocaleLowerCase();
    if (words.some(word => !haystack.includes(word))) return [];
    const score = !phrase ? 0
      : title.startsWith(phrase) ? 4
      : title.includes(phrase) ? 3
      : words.every(word => title.includes(word)) ? 2 : 1;
    return [{ item, score }];
  }).sort((left, right) => right.score - left.score || right.item.savedAt - left.item.savedAt)
    .slice(0, 5).map(({ item }) => item);
}

export async function searchLibrary(query: string) {
  const [items, projects] = await Promise.all([
    db.items.filter(item =>
      item.entryType === 'webpage' && item.deletedAt === null && item.archivedAt === null).toArray(),
    db.projects.toArray(),
  ]);
  const archived = new Set(projects.filter(project => project.archivedAt !== null).map(project => project.id));
  return rankMatches(items.filter(item => !item.projectId || !archived.has(item.projectId)), query,
    new Map(projects.map(project => [project.id, project.name])));
}

export function suggestion(item: Item): chrome.omnibox.SuggestResult {
  return {
    content: item.url,
    description: `<match>${escapeXml(item.title.slice(0, 110))}</match> <dim>· ${escapeXml(item.siteName)}</dim>`,
  };
}
