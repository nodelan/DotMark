import { createRoot } from 'react-dom/client';
import { SettingsPage } from './settings-page';
import './theme.css';
import './shell.css';
import './settings.css';

const root = document.getElementById('root');

if (root) createRoot(root).render(<SettingsPage />);
