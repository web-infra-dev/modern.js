import { Link, Outlet, useLoaderData } from '@modern-js/runtime/router';
import { useEffect, useState } from 'react';
import type { loader } from './layout.data';

export default function Layout() {
  const data = useLoaderData<typeof loader>();
  const [ready, setReady] = useState(false);
  useEffect(() => setReady(true), []);
  if (!data) return <div id="root-hydration-loading">Loading root data</div>;

  return (
    <div>
      <p id="stream-root-title">{data.title}</p>
      <div>
        <Link to="/user/1" id="user-btn" aria-disabled={!ready}>
          Go User 1
        </Link>
        <Link to="/about" id="about-btn">
          Go About
        </Link>
        <Link to="/error" id="error-btn">
          Go Error
        </Link>
        <Link to="/redirect" id="redirect-btn">
          Go Redirect
        </Link>
      </div>
      <Outlet />
    </div>
  );
}
