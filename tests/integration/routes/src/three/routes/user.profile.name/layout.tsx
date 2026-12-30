import { Outlet } from '@modern-js/runtime/router';

export default function Layout() {
  return (
    <section aria-label="Profile settings">
      <Outlet />
    </section>
  );
}
