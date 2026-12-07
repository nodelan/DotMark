import { createRoot } from 'react-dom/client';
import { logRuntimeErrors } from '../core/db/library';
import { initObsidianAutoSync } from '../core/sync/obsidian';
import { Collection } from './collection';
import { browserLanguage } from './messages';
import './theme.css';
import './shell.css';

const root = document.getElementById('root');

if (root) {
  logRuntimeErrors('side-panel');
  initObsidianAutoSync('window');
  document.documentElement.lang = browserLanguage();
  createRoot(root).render(<Collection />);
}
