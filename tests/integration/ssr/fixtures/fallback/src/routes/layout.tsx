import { Outlet } from '@modern-js/runtime/router';

export default function Layout() {
  return (
    <main>
      <h1>Root layout</h1>
      <Outlet />
    </main>
  );
}
