import { Outlet, useLoaderData } from '@modern-js/runtime/router';

export default function Layout() {
  const data = useLoaderData() as { message: string };
  return (
    <section aria-label="User records">
      <p>{data.message}</p>
      <Outlet />
    </section>
  );
}
