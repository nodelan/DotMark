import type { Item, Language } from './db/types';

export type SearchableItem = Pick<Item, 'title' | 'summary' | 'url' | 'siteName'>;

interface CachedHaystack {
  locale: string;
  projectName: string;
  haystack: string;
}

const itemHaystackCache = new WeakMap<SearchableItem, CachedHaystack>();

export function tokenizeQuery(query: string, locale?: Language | string): string[] {
  const trimmed = query.trim();
  if (!trimmed) return [];
  return trimmed.toLocaleLowerCase(locale).split(/\s+/).filter(Boolean);
}

export function getItemSearchHaystack(
  item: SearchableItem,
  projectName?: string,
  locale?: Language | string,
): string {
  const normalizedLocale = locale ?? '';
  const normalizedProject = projectName ?? '';
  const cached = itemHaystackCache.get(item);
  if (cached && cached.locale === normalizedLocale && cached.projectName === normalizedProject) {
    return cached.haystack;
  }
  const haystack = [item.title, item.summary, item.url, item.siteName, normalizedProject]
    .join(' ')
    .toLocaleLowerCase(locale);
  itemHaystackCache.set(item, {
    locale: normalizedLocale,
    projectName: normalizedProject,
    haystack,
  });
  return haystack;
}

export function matchesItemWords(
  item: SearchableItem,
  words: readonly string[],
  projectName?: string,
  locale?: Language | string,
): boolean {
  if (words.length === 0) return true;
  const haystack = getItemSearchHaystack(item, projectName, locale);
  return words.every(word => haystack.includes(word));
}
