import { Outlet } from '@modern-js/runtime/router';

export default function Layout() {
  return (
    <main aria-label="Account">
      <Outlet />
    </main>
  );
}
