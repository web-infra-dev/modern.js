import { useEffect, useId, useState } from 'react';

function Field({ name }: { name: string }) {
  const id = useId();
  const hintId = `${id}-hint`;
  const [ready, setReady] = useState(false);
  const [showLink, setShowLink] = useState(false);
  useEffect(() => setReady(true), []);

  return (
    <section aria-label={name}>
      <label htmlFor={id}>{name}</label>
      <input id={id} aria-describedby={hintId} />
      <p id={hintId}>Enter {name.toLowerCase()}.</p>
      <button type="button" disabled={!ready} onClick={() => setShowLink(true)}>
        Show review link
      </button>
      {showLink && <a href={`#${id}`}>Review {name}</a>}
    </section>
  );
}

export default function Page() {
  return (
    <main>
      <h1>Delivery details</h1>
      <Field name="Address" />
      <Field name="Postcode" />
    </main>
  );
}
