import type { RuntimePlugin, RuntimePluginExtends } from '@modern-js/plugin';
import { SSRLiveReload } from './SSRLiveReload';
import { flushDataFetch } from '@module-federation/bridge-react/data-fetch';

export const mfSSRDevPlugin = (): RuntimePlugin<
  Required<RuntimePluginExtends>
> => ({
  name: '@modern-js/builtin-module-federation',

  setup: api => {
    let shouldUpdate = false;
    api.onBeforeRender(async () => {
      if (typeof window !== 'undefined') {
        return;
      }
      shouldUpdate = false;
      const nodeUtils = await import('@module-federation/node/utils');
      shouldUpdate = await nodeUtils.revalidate();
      if (shouldUpdate) {
        await nodeUtils.flushChunks();
        flushDataFetch();
      }
    });
    api.wrapRoot(App => {
      const AppWrapper = (props: any) => (
        <>
          <SSRLiveReload shouldUpdate={shouldUpdate} />
          <App {...props} />
        </>
      );
      return AppWrapper;
    });
  },
});
