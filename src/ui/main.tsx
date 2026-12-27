import { createRoot } from 'react-dom/client';
import { logRuntimeErrors } from '../core/db/library';
import { initObsidianAutoSyncLazy } from '../core/sync/obsidian-auto-sync-client';
import { initRemoteAutoSync } from '../core/sync/remote-auto-sync-client';
import { Collection } from './collection';
import { browserLanguage } from './messages';
import './theme.css';
import './shell.css';

const root = document.getElementById('root');

if (root) {
  logRuntimeErrors('side-panel');
  initObsidianAutoSyncLazy('window');
  initRemoteAutoSync('window');
  document.documentElement.lang = browserLanguage();
  createRoot(root).render(<Collection />);
}
