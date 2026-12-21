import { useEffect, useState } from 'react';

export default function Page() {
  const [ready, setReady] = useState(false);
  const [shown, setShown] = useState(false);
  useEffect(() => setReady(true), []);

  return (
    <div id="hydration-page">
      Hydrated page
      <button type="button" disabled={!ready} onClick={() => setShown(true)}>
        Show hydration details
      </button>
      {shown && <output>Details are ready</output>}
    </div>
  );
}
