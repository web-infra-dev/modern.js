import { appTools, defineConfig } from '@modern-js/app-tools';
import { bffPlugin } from '@modern-js/plugin-bff';
import { mcpAppsPlugin } from '@modern-js/mcp-apps/cli';

export default defineConfig({
  html: { title: 'Pulse · 研发效能分析' },
  server: { port: Number(process.env.PORT ?? 8089) },
  plugins: [
    appTools(),
    bffPlugin(),
    mcpAppsPlugin({ views: './mcp-views.json', inline: true }),
  ],
});
