import type { LoaderFunctionArgs } from '@modern-js/runtime/router';

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const missing = new URL(request.url).searchParams.get('pending-layout');
  if (missing !== 'nested') return { title: 'Hydrated layout' };
  if (request.headers.get('sec-fetch-mode') === 'navigate') return undefined;

  const response = await fetch(
    `${process.env.TEST_DEFERRED_USER_ORIGIN}/users/62`,
  );
  if (!response.ok) throw new Error('Nested layout data unavailable');
  const data: { name: string } = await response.json();
  return { title: data.name };
};
