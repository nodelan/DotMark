export interface SanitizeKnowledgeOptions {
  excludeBoards?: string | readonly string[];
  excludeFolders?: string | readonly string[];
}

export interface SanitizedKnowledgeData {
  sourceFormat: string;
  exportedAt: string | null;
  privacyFiltered: true;
  projects: Array<{
    id: string;
    name: string;
    description: string;
    icon: string;
    pinned: boolean;
    sortOrder: number;
    archivedAt: number | null;
    createdAt: number;
    updatedAt: number;
  }>;
  groups: Array<{
    id: string;
    projectId: string;
    name: string;
    sortOrder: number;
    collapsed: boolean;
    createdAt: number;
    updatedAt: number;
  }>;
  items: Array<{
    id: string;
    url: string;
    canonicalKey: string;
    title: string;
    summary: string;
    siteName: string;
    coverUrl: string;
    faviconUrl: string;
    projectId: string | null;
    groupId: string | null;
    inDashboard: boolean;
    readState: 'unread' | 'reading' | 'read';
    readAt: number | null;
    sortOrder: number;
    savedAt: number;
    archivedAt: number | null;
    createdAt: number;
    updatedAt: number;
  }>;
  notes: Array<{
    id: string;
    itemId: string;
    sourceUrl: string;
    handwrittenMd: string;
    aiSummaryMd: string;
    displayMode: 'text' | 'rich';
    anchors: Array<{
      blockId: string;
      point: string;
      exactQuote: string;
      textFragmentUrl: string;
      heading?: string;
      headingId?: string;
      prefix?: string;
      suffix?: string;
      imageUrl?: string;
    }>;
    createdAt: number;
    updatedAt: number;
  }>;
  bookmarks: Array<{
    id: string;
    title: string;
    url: string;
    canonicalKey: string;
    rootFolder?: 'bookmarks-bar' | 'other' | 'mobile';
    folderPath: string[];
    addedAt: number;
    updatedAt: number;
  }>;
}

export interface KnowledgeStore {
  data: SanitizedKnowledgeData;
  getOverview(args?: { topDomainsLimit?: number; recentLimit?: number }): Record<string, unknown>;
  listBoards(args?: { includeArchived?: boolean; includeUnsorted?: boolean }): Record<string, unknown>;
  searchPages(args?: Record<string, unknown>): Record<string, unknown>;
  getPageDetail(args?: { id?: string; url?: string }): Record<string, unknown>;
  listHighlights(args?: Record<string, unknown>): Record<string, unknown>;
  searchBookmarks(args?: Record<string, unknown>): Record<string, unknown>;
  renderHighlightsMarkdown(): string;
}

export interface KnowledgeStoreProvider {
  getStore(): Promise<KnowledgeStore>;
}

export function isMarkedPrivate(entity: unknown): boolean;
export function parseExcludeList(raw: unknown): string[];
export function sanitizeKnowledgeData(rawInput: unknown, options?: SanitizeKnowledgeOptions): SanitizedKnowledgeData;
export function loadKnowledgeSource(dataPath: string, options?: SanitizeKnowledgeOptions): Promise<SanitizedKnowledgeData>;
export function createKnowledgeStore(sanitizedData: SanitizedKnowledgeData): KnowledgeStore;
export function createLiveKnowledgeProvider(config?: {
  dataPath?: string;
  excludeBoards?: string | readonly string[];
  excludeFolders?: string | readonly string[];
}): KnowledgeStoreProvider;
