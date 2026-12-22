import type { Item, Language } from './db/types';

export type SearchableItem = Pick<Item, 'title' | 'summary' | 'url' | 'siteName'>;

interface CachedHaystack {
  locale: string;
  projectName: string;
  haystack: string;
}

const itemHaystackCache = new WeakMap<SearchableItem, CachedHaystack>();
const normalizeLocale = (locale?: Language | string) => locale?.trim() || undefined;

export function tokenizeQuery(query: string, locale?: Language | string): string[] {
  const trimmed = query.trim();
  return trimmed ? trimmed.toLocaleLowerCase(normalizeLocale(locale)).split(/\s+/) : [];
}

export function getItemSearchHaystack(
  item: SearchableItem,
  projectName?: string,
  locale?: Language | string,
): string {
  const effectiveLocale = normalizeLocale(locale);
  const normalizedLocale = effectiveLocale ?? '';
  const normalizedProject = projectName ?? '';
  const cached = itemHaystackCache.get(item);
  if (cached && cached.locale === normalizedLocale && cached.projectName === normalizedProject) {
    return cached.haystack;
  }
  const haystack = [item.title, item.summary, item.url, item.siteName, normalizedProject]
    .join(' ')
    .toLocaleLowerCase(effectiveLocale);
  itemHaystackCache.set(item, { locale: normalizedLocale, projectName: normalizedProject, haystack });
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
