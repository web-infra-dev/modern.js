import { useEffect, useState } from 'react';

export default function App() {
  const [ready, setReady] = useState(false);
  const [count, setCount] = useState(0);
  useEffect(() => setReady(true), []);

  return (
    <main>
      <h1>Modern APP-1</h1>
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
