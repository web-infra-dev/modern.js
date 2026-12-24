import { appTools } from '@modern-js/app-tools';
import { bffPlugin } from '@modern-js/plugin-bff';
import { mcpAppsPlugin } from '@modern-js/mcp-apps/cli';
import { moduleFederationPlugin } from '@module-federation/modern-js-v3';

export default {
  server: {
    port: Number(process.env.PORT ?? 8080),
    routes: {
      'mcp-ui-local': { route: '/people/mcp-apps/app-123/todos' },
    },
  },
  plugins: [
    appTools(),
    bffPlugin(),
    moduleFederationPlugin(),
    mcpAppsPlugin({
      views: process.env.MCP_VIEWS_FILE ?? './mcp-views.json',
      inline:
        process.env.MCP_INLINE === 'dev'
          ? 'dev'
          : process.env.MCP_INLINE === 'true',
    }),
  ],
};
