import { appTools, defineConfig } from '@modern-js/app-tools';
import { bffPlugin } from '@modern-js/plugin-bff';
import { mcpAppsPlugin } from '@modern-js/mcp-apps/cli';

export default defineConfig({
  server: { port: Number(process.env.PORT ?? 8090) },
  plugins: [
    appTools(),
    bffPlugin(),
    mcpAppsPlugin({ views: './mcp-views.json', inline: true }),
  ],
});
