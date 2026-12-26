const operationErrors = ['NO_WEB_PAGE', 'STALE_PAGE', 'CAPTURE_FAILED'] as const;

// Diagnostics contain only fixed codes. Never store error messages or operation payloads here.
export const diagnosticDetails = {
  capture: ['none', 'generic-skipped', 'share', 'image_src', 'itemprop', 'douyin', 'douyin-lark',
    'jsonld', 'poster', 'background', 'lazy', 'biggest', 'youtube', 'server'],
  'save-page': operationErrors,
  'save-window': [...operationErrors, 'saved', 'tab-failed', 'recovery-failed'],
  'save-note': operationErrors,
  'capture-anchor': operationErrors,
  'jump-anchor': [...operationErrors, 'in-page', 'degraded', 'text-fragment'],
  'open-item': operationErrors,
  'open-note': operationErrors,
  'open-board': operationErrors,
  'side-panel': [...operationErrors, 'open-failed', 'close-failed', 'runtime-error'],
  'shortcut-save-page': [...operationErrors, 'saved'],
  'shortcut-save-window': [...operationErrors, 'saved'],
  'shortcut-toggle-panel': ['opened', 'closed', 'failed'],
  'context-menu': operationErrors,
  'reading-position': ['CAPTURE_FAILED'],
  preview: ['CAPTURE_FAILED'],
  library: ['CAPTURE_FAILED'],
  enrichment: ['failed'],
  background: ['menu-failed', 'runtime-error'],
  board: ['runtime-error'],
  bookmarks: ['read-failed', 'permission-failed'],
  'bookmark-sync': ['previewed', 'synced', 'permission-denied', 'failed'],
  transfer: ['json-exported', 'json-imported', 'html-exported', 'html-imported', 'failed'],
  'obsidian-export': ['exported', 'auto-synced', 'zip-exported', 'permission-needed', 'lock-busy', 'failed'],
  cleanup: ['trash-cleaned', 'auto-trash-cleaned', 'read-cleaned', 'auto-read-cleaned', 'failed'],
  settings: ['read-failed', 'save-failed', 'count-failed', 'shortcut-read-failed', 'shortcut-open-failed', 'runtime-error'],
  update: [
    'manual', 'no_update', 'update_available', 'throttled', 'failed',
    'store-available', 'store-current', 'store-ahead', 'store-unavailable', 'store-throttled', 'store-reloading',
    'local-current', 'local-available', 'local-rebuild', 'local-reloading', 'local-reloaded', 'local-unsupported',
    'online-available', 'online-current', 'online-ahead', 'online-no-release', 'online-repo-private', 'online-rate-limited',
  ],
  ai: [
    'not-configured', 'disabled', 'permission-denied', 'test-ok', 'test-failed',
    'summary', 'classify', 'note-gen', 'organize-board', 'organize-bookmarks', 'failed',
    'quota-exceeded', 'context-too-long', 'board-lens', 'health-probe',
  ],
} as const satisfies Record<string, readonly string[]>;

export type DiagnosticEvent = keyof typeof diagnosticDetails;
export type DiagnosticDetail<Event extends DiagnosticEvent> = typeof diagnosticDetails[Event][number];

export function isDiagnosticCode(event: string, detail: string) {
  return Object.hasOwn(diagnosticDetails, event)
    && (diagnosticDetails[event as DiagnosticEvent] as readonly string[]).includes(detail);
}
