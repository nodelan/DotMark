import type { Language } from './db/types';

const DEFAULT_LOCALE_KEY = '__default__';
const MAX_CACHE_ENTRIES = 32;

const collatorCache = new Map<string, Intl.Collator>();
const longDateFormatterCache = new Map<string, Intl.DateTimeFormat>();
const numberFormatterCache = new Map<string, Intl.NumberFormat>();

function cacheKey(locale?: Language | string): string {
  return locale && locale.trim() ? locale : DEFAULT_LOCALE_KEY;
}

function getOrCreate<T>(cache: Map<string, T>, key: string, create: () => T): T {
  const existing = cache.get(key);
  if (existing) return existing;
  if (cache.size >= MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  const created = create();
  cache.set(key, created);
  return created;
}

export function getCollator(locale?: Language | string): Intl.Collator {
  const key = cacheKey(locale);
  return getOrCreate(
    collatorCache,
    key,
    () => new Intl.Collator(key === DEFAULT_LOCALE_KEY ? undefined : key, { sensitivity: 'base', numeric: true }),
  );
}

export function getLongDateFormatter(locale?: Language | string): Intl.DateTimeFormat {
  const key = cacheKey(locale);
  return getOrCreate(
    longDateFormatterCache,
    key,
    () => new Intl.DateTimeFormat(key === DEFAULT_LOCALE_KEY ? undefined : key, { dateStyle: 'long' }),
  );
}

export function getNumberFormatter(locale?: Language | string): Intl.NumberFormat {
  const key = cacheKey(locale);
  return getOrCreate(
    numberFormatterCache,
    key,
    () => new Intl.NumberFormat(key === DEFAULT_LOCALE_KEY ? undefined : key),
  );
}

export interface FormattedSavedDate {
  iso: string;
  full: string;
  short: string;
}

export function formatSavedDate(locale: Language | string | undefined, timestamp: number): FormattedSavedDate {
  const date = new Date(timestamp);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return {
    iso: `${year}-${month}-${day}`,
    full: getLongDateFormatter(locale).format(date),
    short: `${month}/${day}`,
  };
}
