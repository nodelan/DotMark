import { createRoot } from 'react-dom/client';
import { logRuntimeErrors } from '../core/db/library';
import { initObsidianAutoSyncLazy } from '../core/sync/obsidian-auto-sync-client';
import { initRemoteAutoSync } from '../core/sync/remote-auto-sync-client';
import { SettingsPage } from './settings-page';
import './theme.css';
import './shell.css';
import './settings.css';

const root = document.getElementById('root');

if (root) {
  logRuntimeErrors('settings');
  initObsidianAutoSyncLazy('window');
  initRemoteAutoSync('window');
  createRoot(root).render(<SettingsPage />);
}
