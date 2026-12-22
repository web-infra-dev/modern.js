import { render } from '@modern-js/runtime/browser';
import { createRoot } from '@modern-js/runtime/react';

const ModernRoot = createRoot();
async function openStore() {
  const store =
    new URL(location.href).searchParams.get('store') ?? 'Storefront';
  document.title = store;
}

openStore().then(() => render(<ModernRoot />));
