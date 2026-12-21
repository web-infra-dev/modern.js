import { Suspense, useEffect, useState } from 'react';

export default function Loading() {
  const [connected, setConnected] = useState(false);
  useEffect(() => setConnected(true), []);
  return (
    <Suspense>
      <div id="nested-hydration-loading">
        {connected ? 'Retrieving nested data' : 'Loading nested data'}
      </div>
    </Suspense>
  );
}
