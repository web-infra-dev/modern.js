import { RuntimeContext } from '@modern-js/runtime';
import { use, useEffect, useState } from 'react';

const App = () => {
  const { initialData, requestContext } = use(RuntimeContext);
  const [ready, setReady] = useState(false);
  const [confirmed, setConfirmed] = useState('');
  useEffect(() => setReady(true), []);

  const name = String(initialData?.name ?? '');
  // The browser-only default is not part of the server-rendered view.
  const visibleName =
    requestContext?.request.query.browser && !ready ? '' : name;

  return (
    <main>
      <h1>Hello, Modern.js.</h1>
      <p id="data">{visibleName}</p>
      <button
        type="button"
        disabled={!ready}
        onClick={() => setConfirmed(name)}
      >
        Confirm profile
      </button>
      <output aria-label="Confirmed profile">{confirmed}</output>
    </main>
  );
};

export default App;
