import dataFetchMiddleWare from './dataFetchMiddleware';

import type { ServerPlugin } from '@modern-js/server-runtime';

const dataFetchServePlugin = (): ServerPlugin => ({
  name: 'mf-data-fetch-server-plugin',
  setup: api => {
    api.onPrepare(() => {
      const { middlewares } = api.getServerContext();
      middlewares.push({
        name: 'module-federation-serve-manifest',
        handler: dataFetchMiddleWare,
      });
    });
  },
});

export default dataFetchServePlugin;
