import type { LoaderFunctionArgs } from '@modern-js/runtime/router';

export const loader = ({ request }: LoaderFunctionArgs) =>
  request.headers.get('x-missing-layout') === 'nested'
    ? undefined
    : { title: 'Hydrated layout' };
