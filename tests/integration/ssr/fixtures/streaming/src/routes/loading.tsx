import { useEffect, useState } from 'react';

export default function Loading() {
  const [connected, setConnected] = useState(false);
  useEffect(() => setConnected(true), []);
  return (
    <div id="root-hydration-loading">
      {connected ? 'Retrieving root data' : 'Loading root data'}
    </div>
  );
}
