import { getMonitors } from '@modern-js/runtime';
import type { LoaderFunctionArgs } from '@modern-js/runtime/router';

export const loader = ({ request }: LoaderFunctionArgs) => {
  const monitors = getMonitors();

  const report = new URL(request.url).searchParams.get('report') ?? 'overview';
  monitors.error('report:user-loader', report);

  return { exist: typeof monitors.error === 'function', report };
};
