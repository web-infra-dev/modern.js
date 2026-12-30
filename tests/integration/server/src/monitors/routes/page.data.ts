import { getMonitors } from '@modern-js/runtime';
import type { LoaderFunctionArgs } from '@modern-js/runtime/router';

export const loader = ({ request }: LoaderFunctionArgs) => {
  const monitors = getMonitors();
  monitors.error('report:index-loader');

  return {
    exist: typeof monitors.error === 'function',
    report: new URL(request.url).searchParams.get('report') ?? 'overview',
  };
};
