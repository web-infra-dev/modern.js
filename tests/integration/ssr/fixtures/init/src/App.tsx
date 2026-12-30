import { RuntimeContext } from '@modern-js/runtime';
import { use, useEffect, useState } from 'react';

const App = () => {
  const { initialData } = use(RuntimeContext);
  const [mounted, setMounted] = useState(false);
  const [confirmed, setConfirmed] = useState('');
  useEffect(() => setMounted(true), []);

  // A browser-only value is not part of the server's first render.
  const name = String(
    initialData?.name ?? (mounted ? (initialData?.browserName ?? '') : ''),
  );
  return (
    <main>
      <h1>Initial data</h1>
      <output id="data">{name}</output>
      <button
        type="button"
        disabled={!mounted}
        onClick={() => setConfirmed(name)}
      >
        Confirm value
      </button>
      <output id="confirmed">{confirmed}</output>
    </main>
  );
};

export default App;
