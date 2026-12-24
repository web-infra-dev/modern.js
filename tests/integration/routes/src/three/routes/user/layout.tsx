import { Outlet, useLoaderData } from '@modern-js/runtime/router';

export default function Layout() {
  const data = useLoaderData() as {
    message: string;
  };

  return (
    <section aria-label="User">
      <span className="user-layout">{`${data?.message} layout`}</span>
      <Outlet />
    </section>
  );
}
