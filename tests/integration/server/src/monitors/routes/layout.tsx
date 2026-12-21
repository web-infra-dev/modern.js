import { RuntimeContext, getMonitors } from '@modern-js/runtime';
import { Outlet } from '@modern-js/runtime/router';
import { use } from 'react';

export default () => {
  const { context } = use(RuntimeContext);
  const monitors = getMonitors();
  const exist = typeof monitors.warn === 'function';
  if (!context.isBrowser) {
    monitors.warn('report:layout');
  }

  return (
    <div>
      <div id="runtimeSign">
        monitors exist in RuntimeContext: {exist ? 1 : 0}
      </div>
      <Outlet />
    </div>
  );
};
