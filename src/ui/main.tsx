import { createRoot } from 'react-dom/client';
import { Collection } from './collection';
import { browserLanguage } from './messages';
import './theme.css';
import './shell.css';

const root = document.getElementById('root');

if (root) {
  document.documentElement.lang = browserLanguage();
  createRoot(root).render(<Collection />);
}
