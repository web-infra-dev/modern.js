import type { ErrorResponse } from '@modern-js/runtime-utils/router';

// Keep the same structural check as React Router's isRouteErrorResponse.
// Importing the router at runtime pulls it into SSR entries without routes.
export function isRouteErrorResponse(value: unknown): value is ErrorResponse {
  const error = value as ErrorResponse & { internal: unknown };
  return (
    error != null &&
    typeof error.status === 'number' &&
    typeof error.statusText === 'string' &&
    typeof error.internal === 'boolean' &&
    'data' in error
  );
}

export const handleRSCRedirect = (
  headers: Headers,
  basename: string,
  status: number,
): Response => {
  const newHeaders = new Headers(headers);
  let redirectUrl = headers.get('Location')!;

  if (basename !== '/') {
    redirectUrl = redirectUrl.replace(basename, '');
  }

  newHeaders.set('X-Modernjs-Redirect', redirectUrl);
  newHeaders.set('X-Modernjs-BaseUrl', basename);
  newHeaders.delete('Location');

  return new Response(null, {
    status,
    headers: newHeaders,
  });
};
