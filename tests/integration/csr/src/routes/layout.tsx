import { Link, Outlet } from '@modern-js/runtime/router';

export default function Layout() {
  return (
    <main>
      <h1>User directory</h1>
      <Link to="/user/222?revalidate=false">
        Open user 222 without reloading data
      </Link>
      <Link to="/user/456">Open user 456</Link>
      <Link to="/user/333?revalidate=true" defaultShouldRevalidate={false}>
        Open user 333 and refresh data
      </Link>
      <Outlet />
    </main>
  );
}
