import { Link, useRouteError } from '@modern-js/runtime/router';

export default function ErrorBoundary() {
  const error = useRouteError();
  return (
    <section aria-label="Directory error">
      <h1>Could not open this directory page</h1>
      <p role="alert">
        {error instanceof Error ? error.message : String(error)}
      </p>
      <Link to="/">Back to directory</Link>
    </section>
  );
}
