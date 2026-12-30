import type { LoaderFunction } from '@modern-js/runtime/router';

export const loader: LoaderFunction = ({ params }) => {
  return Response.json(
    { id: params.id },
    { headers: { 'x-fixture-loader': 'user-page' } },
  );
};
