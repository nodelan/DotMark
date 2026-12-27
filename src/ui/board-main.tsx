import { createRoot } from 'react-dom/client';
import { logRuntimeErrors } from '../core/db/library';
import { initObsidianAutoSyncLazy } from '../core/sync/obsidian-auto-sync-client';
import { initRemoteAutoSync } from '../core/sync/remote-auto-sync-client';
import { Board } from './board';
import { BoardBookmarkDragProvider } from './browser-bookmarks';
import { browserLanguage } from './messages';
import './theme.css';
import './shell.css';
import './board.css';

const root = document.getElementById('root');

if (root) {
  logRuntimeErrors('board');
  initObsidianAutoSyncLazy('window');
  initRemoteAutoSync('window');
  document.documentElement.lang = browserLanguage();
  createRoot(root).render(<BoardBookmarkDragProvider><Board /></BoardBookmarkDragProvider>);
}
