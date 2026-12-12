import { defineRuntimeConfig, type RuntimePlugin } from '@modern-js/runtime';
import { accountTheme } from './theme';

const workspaceRouter: RuntimePlugin = {
  name: 'workspace-router',
  setup(api) {
    api.config(() => ({
      router: {
        basename: /^\/workspace(?:\/|$)/.test(location.pathname)
          ? '/workspace'
          : '/',
      },
    }));
  },
};

export default defineRuntimeConfig(entry => ({
  plugins: [entry === 'account' ? accountTheme : workspaceRouter],
}));
