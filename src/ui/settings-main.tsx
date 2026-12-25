import { createRoot } from 'react-dom/client';
import { logRuntimeErrors } from '../core/db/library';
import { initObsidianAutoSync } from '../core/sync/obsidian';
import { initRemoteAutoSync } from '../core/sync/remote-sync';
import { SettingsPage } from './settings-page';
import './theme.css';
import './shell.css';
import './settings.css';

const root = document.getElementById('root');

if (root) {
  logRuntimeErrors('settings');
  initObsidianAutoSync('window');
  initRemoteAutoSync('window');
  createRoot(root).render(<SettingsPage />);
}
