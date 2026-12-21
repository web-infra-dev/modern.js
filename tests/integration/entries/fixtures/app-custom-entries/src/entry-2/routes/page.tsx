import { useEffect, useState } from 'react';

export default function Page() {
  const [ready, setReady] = useState(false);
  const [count, setCount] = useState(0);
  useEffect(() => setReady(true), []);

  return (
    <main>
      <h1>Modern APP-2</h1>
      <button
        type="button"
        disabled={!ready}
        onClick={() => setCount(value => value + 1)}
      >
        Count: {count}
      </button>
    </main>
  );
}
