import loadable from '@modern-js/runtime/loadable';
import { Suspense, lazy, useEffect, useState } from 'react';
import './b.css';

const C = lazy(() => import('./C'));
const D = loadable(() => import('./D'), {
  fallback: <div>Loading D...</div>,
});

export default function Details() {
  const [ready, setReady] = useState(false);
  const [shown, setShown] = useState(false);
  useEffect(() => setReady(true), []);

  return (
    <div className="b-deep">
      <div>B content</div>
      <button type="button" disabled={!ready} onClick={() => setShown(true)}>
        Show about details
      </button>
      {shown && <output>About details are ready</output>}
      <Suspense fallback={<div>Loading C...</div>}>
        <C />
      </Suspense>
      <D />
    </div>
  );
}
