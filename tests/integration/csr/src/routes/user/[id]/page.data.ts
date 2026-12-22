import type { LoaderFunction } from '@modern-js/runtime/router';

export const loader: LoaderFunction = ({ params }) => {
  return {
    record: `record-${params.id}`,
  };
};
