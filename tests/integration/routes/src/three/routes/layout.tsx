import {
  Link,
  Outlet,
  useLoaderData,
  useSearchParams,
} from '@modern-js/runtime/router';

export default function Layout() {
  const data = useLoaderData() as {
    message: string;
  };
  const [search] = useSearchParams();
  const coldProfile = search.has('cold-profile');
  const profilePrefetch = coldProfile ? 'none' : 'intent';

  return (
    <div data-testid="route-root-layout">
      {data?.message}
      <Link to="/" className="root-btn">
        /home
      </Link>
      <Link to="user" className="user-btn" prefetch="intent">
        /user
      </Link>
      <Link to="user?section=recent" className="recent-users-link">
        Recent users
      </Link>
      <Link
        to="user/profile"
        className="user-profile-btn"
        prefetch={profilePrefetch}
      >
        /user/profile
      </Link>
      <Link to="error/loader" className="loader-error-btn">
        /error/loader
      </Link>
      <Link
        to="error/response"
        className="loader-error-response"
        prefetch="intent"
      >
        /error/response
      </Link>
      <Link to="redirect" className="redirect-btn">
        /redirect
      </Link>
      <Link to="client-loader" className="client-loader-btn">
        /client-loader
      </Link>
      <Link to="user/333?revalidate=true" className="force-revalidate">
        /user/333
      </Link>
      <Link className="should-revalidate" to="user/111">
        /user/111
      </Link>
      <Link
        className="skip-revalidation-on-click"
        to="user/222?revalidate=false"
      >
        Open user 222
      </Link>
      <Link
        className="should-not-revalidate"
        to="user/222?revalidate=false"
        prefetch="intent"
      >
        /user/222
      </Link>
      <Outlet />
    </div>
  );
}
