import type { Language } from './db/types';

const DEFAULT_LOCALE_KEY = '__default__';
const MAX_CACHE_ENTRIES = 32;

function createLocaleCache<T>(factory: (locale?: string) => T): (locale?: Language | string) => T {
  const cache = new Map<string, T>();
  return (locale?: Language | string) => {
    const trimmed = locale?.trim();
    const key = trimmed || DEFAULT_LOCALE_KEY;
    const existing = cache.get(key);
    if (existing) return existing;
    if (cache.size >= MAX_CACHE_ENTRIES) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    const created = factory(trimmed || undefined);
    cache.set(key, created);
    return created;
  };
}

export const getCollator = createLocaleCache(
  locale => new Intl.Collator(locale, { sensitivity: 'base', numeric: true }),
);

export const getLongDateFormatter = createLocaleCache(
  locale => new Intl.DateTimeFormat(locale, { dateStyle: 'long' }),
);

export const getNumberFormatter = createLocaleCache(locale => new Intl.NumberFormat(locale));

export interface FormattedSavedDate {
  iso: string;
  full: string;
  short: string;
}

export function formatSavedDate(
  locale: Language | string | undefined,
  timestamp: number,
  now = Date.now(),
): FormattedSavedDate {
  const date = new Date(timestamp);
  const year = date.getFullYear();
  const currentYear = new Date(now).getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return {
    iso: `${year}-${month}-${day}`,
    full: getLongDateFormatter(locale).format(date),
    short: year === currentYear ? `${month}/${day}` : `${year}/${month}`,
  };
}
