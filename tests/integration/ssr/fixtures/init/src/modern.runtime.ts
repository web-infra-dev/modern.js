import { type RuntimePlugin, defineRuntimeConfig } from '@modern-js/runtime';

const initPlugin = (): RuntimePlugin => ({
  name: 'init-plugin',
  setup(api) {
    api.onBeforeRender(context => {
      if (context.isBrowser) {
        if (!context.initialData?.name) {
          context.initialData = {
            ...context.initialData,
            browserName: 'client',
          };
        }
      } else {
        const { request } = context.requestContext!;
        if (!request.query.browser) {
          context.initialData = {
            ...context.initialData,
            name: request.headers['x-initial-name'] ?? 'server',
          };
        }
      }
      return {};
    });
  },
});
export default defineRuntimeConfig({ plugins: [initPlugin()] });
