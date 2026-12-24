import type { LoaderFunctionArgs } from '@modern-js/runtime/router';

export const loader = ({ request }: LoaderFunctionArgs) => {
  const name = new URL(request.url).searchParams.get('name');
  return name ? `Hello ${name}` : 'Hello Modern.js';
};
