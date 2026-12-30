import { useState } from 'react';

export default function Page() {
  const [pressed, setPressed] = useState(false);
  return (
    <button
      type="button"
      aria-pressed={pressed}
      onClick={() => setPressed(!pressed)}
    >
      Toggle
    </button>
  );
}
