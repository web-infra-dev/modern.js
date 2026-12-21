import { render } from '@modern-js/runtime/browser';
import { createRoot } from '@modern-js/runtime/react';

const ModernRoot = createRoot();

document.title = 'Custom component startup';
render(<ModernRoot />);
