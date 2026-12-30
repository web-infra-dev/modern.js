import { render } from '@modern-js/runtime/browser';
import { createRoot } from '@modern-js/runtime/react';
import { showStartupStatus } from '../../client-startup';

const App = createRoot();
showStartupStatus('Unrequested home startup');
render(<App />);
