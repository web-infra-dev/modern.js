import { useState } from 'react';

export default function Page() {
  const [confirmed, setConfirmed] = useState(false);
  return (
    <div id="hydration-page">
      Hydrated page
      <button type="button" onClick={() => setConfirmed(true)}>
        {confirmed ? 'Confirmed' : 'Confirm page'}
      </button>
    </div>
  );
}
