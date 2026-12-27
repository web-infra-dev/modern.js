import type { RuntimePlugin, RuntimePluginExtends } from '@modern-js/plugin';
import { clearStore } from '@module-federation/react';
import { SSRLiveReload } from './SSRLiveReload';

function flushDataFetch(): void {
  const g = globalThis as Record<string, unknown>;
  g.__MF_DATA_FETCH_MAP__ = {};
  g.MF_SSR_DOWNGRADE = undefined;
  clearStore();
}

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
