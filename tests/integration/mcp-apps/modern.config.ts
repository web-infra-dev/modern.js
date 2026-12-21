import { appTools, type AppUserConfig } from '@modern-js/app-tools';
import { bffPlugin } from '@modern-js/plugin-bff';
import { mcpAppsPlugin } from '@modern-js/mcp-apps/cli';
import { moduleFederationPlugin } from '@module-federation/modern-js-v3';

const stdioProbe = process.env.MCP_TEST_STDIO === '1';
const ignoreLocalDependency = false;

export default {
  ...(ignoreLocalDependency
    ? ({
        tools: {
          rspack(config) {
            config.watchOptions ??= {};
            const previous = config.watchOptions.ignored;
            const dependency = /[/\\]local-label\.ts$/;
            config.watchOptions.ignored =
              typeof previous === 'function'
                ? entry => previous(entry) || dependency.test(entry)
                : [
                    ...[previous].flat().filter(rule => rule !== undefined),
                    dependency,
                  ];
          },
        },
      } satisfies AppUserConfig)
    : {}),
  server: {
    port: Number(process.env.PORT ?? 8080),
    routes: process.env.MCP_TEST_CUSTOM_ROUTE
      ? { 'mcp-ui-local': { route: process.env.MCP_TEST_CUSTOM_ROUTE } }
      : undefined,
  },
  ...(process.env.MCP_TEST_APP_ENTRY_COLLISION
    ? {
        source: {
          entries: { 'mcp-ui-local': './src/components/LocalTodos.tsx' },
        },
      }
    : {}),
  ...(stdioProbe
    ? {
        output: {
          tempDir: 'node_modules/.mcp-test-wrapper',
        },
      }
    : {}),
  plugins: [
    appTools(),
    // Entry-name validation exercises only component views, not BFF or MF.
    ...(process.env.MCP_TEST_FIXED_VIEWS
      ? []
      : [
          bffPlugin(),
          ...(process.env.MCP_TEST_LOCAL_LIFECYCLE === '1'
            ? []
            : [moduleFederationPlugin()]),
        ]),
    mcpAppsPlugin({
      inline: stdioProbe ? 'dev' : process.env.MCP_TEST_INLINE === '1',
      views: './mcp-views.json',
      ...(process.env.MCP_TEST_VIEWS
        ? { views: process.env.MCP_TEST_VIEWS }
        : {}),
    }),
  ],
};
