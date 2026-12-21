import { useState } from 'react';

export default function Page() {
  const [count, setCount] = useState(0);

  return (
    <main>
      <h1>Async entry counter</h1>
      <button type="button" onClick={() => setCount(value => value + 1)}>
        Increment
      </button>
      <output aria-label="Count">{count}</output>
    </main>
  );
}
