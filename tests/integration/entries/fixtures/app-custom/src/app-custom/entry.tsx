import { render } from '@modern-js/runtime/browser';
import { createRoot } from '@modern-js/runtime/react';

const ModernRoot = createRoot();

document.title = 'Main app startup';
render(<ModernRoot />);
