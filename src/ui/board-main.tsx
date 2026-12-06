import { createRoot } from 'react-dom/client';
import { Board } from './board';
import { browserLanguage } from './messages';
import './theme.css';
import './shell.css';
import './board.css';

const root = document.getElementById('root');

if (root) {
  document.documentElement.lang = browserLanguage();
  createRoot(root).render(<Board />);
}
