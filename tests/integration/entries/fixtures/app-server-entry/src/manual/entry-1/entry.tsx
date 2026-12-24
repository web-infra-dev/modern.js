import { createRoot } from 'react-dom/client';
import { showStartupStatus } from '../../client-startup';
import { App } from './App';

const container = document.getElementById('root');
if (container) {
  showStartupStatus('Mounted with React DOM');
  createRoot(container).render(<App />);
}
