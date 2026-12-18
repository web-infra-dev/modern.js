import { Outlet, useLoaderData } from '@modern-js/runtime/router';

export default function Layout() {
  const data = useLoaderData() as string;
  return (
    <section aria-label="Profile">
      {data}
      <Outlet />
    </section>
  );
}
