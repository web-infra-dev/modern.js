import { useLayoutEffect, useRef, useState } from 'react';

function CartSummary({ quantity }: { quantity: number }) {
  const commits = useRef<HTMLOutputElement>(null);
  // Count committed renders without changing React state or counting render attempts.
  useLayoutEffect(() => {
    const output = commits.current;
    if (output) {
      output.value = String(Number(output.value) + 1);
    }
  });

  return (
    <section aria-label="Cart summary">
      Items: <output data-testid="quantity">{quantity}</output>
      {' · '}Committed renders: <output ref={commits} data-testid="commits" />
    </section>
  );
}

export default function App() {
  const [quantity, setQuantity] = useState(1);
  const [showHelp, setShowHelp] = useState(false);
  return (
    <main>
      <button type="button" onClick={() => setQuantity(quantity + 1)}>
        Add item
      </button>
      <button type="button" onClick={() => setShowHelp(!showHelp)}>
        Toggle help
      </button>
      {showHelp && <p role="note">Add an item to update your cart.</p>}
      <CartSummary quantity={quantity} />
    </main>
  );
}
