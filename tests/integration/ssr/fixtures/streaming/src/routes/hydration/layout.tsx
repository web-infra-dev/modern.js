import { Outlet, useLoaderData } from '@modern-js/runtime/router';
import type { loader } from './layout.data';

export default function Layout() {
  const data = useLoaderData<typeof loader>();
  if (!data)
    return <div id="nested-hydration-loading">Loading nested data</div>;

  return (
    <section id="hydration-layout">
      <p id="stream-nested-title">{data.title}</p>
      <Outlet />
    </section>
  );
}
