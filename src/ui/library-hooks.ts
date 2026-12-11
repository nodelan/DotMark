import { liveQuery } from 'dexie';
import { useEffect, useEffectEvent, useState } from 'react';
import type { BookmarkTrashInput } from '../core/bookmark-trash';
import { db } from '../core/db/database';
import { getSettings, listProjects } from '../core/db/library';
import type { Item, Settings } from '../core/db/types';
import type { BrowserBookmarkItem } from './browser-bookmarks';

export type BoardCategory = 'dashboard' | 'all' | null | { projectId: string };

export function matchesBoardCategory(item: Item, category: BoardCategory) {
  if (category === 'dashboard') return item.inDashboard === true;
  return category === 'all' || item.projectId === (category?.projectId ?? null);
}

export async function loadLibraryBase() {
  const [projects, notes, ai] = await Promise.all([
    listProjects(),
    db.notes.filter(note => note.deletedAt === null).toArray(),
    db.localSecrets.get('ai'),
  ]);
  return {
    projects,
    notes: new Map(notes.map(note => [note.itemId, note])),
    aiConfigured: Boolean(ai && (ai.provider === 'chrome' || ai.apiKey)),
  };
}

export function useSettingsDocumentSync({ titleFor, onError }: {
  titleFor?: (settings: Settings) => string;
  onError?: (error: unknown) => void;
} = {}) {
  const [settings, setSettings] = useState<Settings>();
  const applySettings = useEffectEvent((value: Settings) => {
    setSettings(value);
    document.documentElement.lang = value.language;
    document.documentElement.dataset.theme = value.theme;
    if (titleFor) document.title = titleFor(value);
  });
  const handleError = useEffectEvent((error: unknown) => onError?.(error));

  useEffect(() => {
    const subscription = liveQuery(getSettings).subscribe({
      next: applySettings,
      error: handleError,
    });
    return () => subscription.unsubscribe();
  }, []);

  return settings;
}

export async function updateBrowserBookmark(
  bookmark: BrowserBookmarkItem,
  { title, url, parentId }: { title: string; url: string; parentId?: string },
) {
  await chrome.bookmarks.update(bookmark.id, { title, url });
  if (parentId && parentId !== bookmark.parentId) {
    await chrome.bookmarks.move(bookmark.id, { parentId });
  }
}

export function toBookmarkTrashInput(bookmark: BrowserBookmarkItem): BookmarkTrashInput {
  return {
    id: bookmark.id,
    parentId: bookmark.parentId,
    parentTitle: bookmark.parentTitle,
    index: bookmark.index,
    title: bookmark.title,
    url: bookmark.url,
    dateAdded: bookmark.added,
  };
}
