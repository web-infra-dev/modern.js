import { type RuntimePlugin, defineRuntimeConfig } from '@modern-js/runtime';

const initPlugin = (): RuntimePlugin => {
  return {
    name: 'init-plugin',
    setup: api => {
      api.onBeforeRender(async context => {
        const { request } = context.requestContext!;

        if (context.isBrowser) {
          context.initialData ??= { name: 'Browser default' };
        } else if (!request.query.browser) {
          context.initialData = {
            name: `Server profile ${request.query.profile ?? 'default'}`,
          };
        }

        return {};
      });
    },
  };
};
export default defineRuntimeConfig({
  plugins: [initPlugin()],
});
