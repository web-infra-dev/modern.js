import type { RuntimePlugin, RuntimePluginExtends } from '@modern-js/plugin';

/**
 * Legacy SSR data-fetch bootstrap hook retained as a lightweight runtime plugin
 * entry. Data loading is now handled directly by `@module-federation/react/data-loader`
 * and `@module-federation/react/prefetch`.
 */
export const injectDataFetchFunctionPlugin = ({
  fetchServerQuery,
}: {
  fetchServerQuery?: Record<string, unknown>;
}): RuntimePlugin<Required<RuntimePluginExtends>> => ({
  name: '@module-federation/inject-data-fetch-function-plugin',

  setup: api => {
    api.onBeforeRender(async () => {
      if (typeof window === 'undefined' && fetchServerQuery) {
        (globalThis as Record<string, unknown>).__MF_FETCH_SERVER_QUERY__ =
          fetchServerQuery;
      }
    });
  },
});
