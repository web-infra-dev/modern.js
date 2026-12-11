import { Await, useLoaderData } from '@modern-js/runtime/router';
import { Suspense, lazy } from 'react';

// Not deferred data: string SSR leaves this boundary at its fallback too, and hydration
// still has to report it.
const Lazy = lazy(() => import('./Lazy'));

export default function Page() {
  const data = useLoaderData() as { slow: string };
  return (
    <main>
      <Suspense fallback={<p id="slow">loading</p>}>
        <Await resolve={data.slow}>
          {(text: string) => <p id="slow">{text}</p>}
        </Await>
      </Suspense>
      <Suspense fallback={<p id="lazy">loading</p>}>
        <Lazy />
      </Suspense>
    </main>
  );
}
