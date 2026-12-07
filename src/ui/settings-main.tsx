import { createRoot } from 'react-dom/client';
import { logRuntimeErrors } from '../core/db/library';
import { SettingsPage } from './settings-page';
import './theme.css';
import './shell.css';
import './settings.css';

const root = document.getElementById('root');

if (root) {
  logRuntimeErrors('settings');
  createRoot(root).render(<SettingsPage />);
}
