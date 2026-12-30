import { appTools, defineConfig } from '@modern-js/app-tools';
import { bffPlugin } from '@modern-js/plugin-bff';
import { mcpAppsPlugin } from '@modern-js/mcp-apps/cli';
import { RsdoctorRspackPlugin } from '@rsdoctor/core';

export default defineConfig({
  html: { title: 'Rsdoctor · 构建分析' },
  server: { port: Number(process.env.PORT ?? 8090) },
  plugins: [
    appTools(),
    bffPlugin(),
    mcpAppsPlugin({ views: './mcp-views.json', inline: true }),
  ],
  tools: {
    rspack(_config, { appendPlugins, isProd, target }) {
      // Profile the preview itself. Keep source-bearing shards outside dist.
      if (isProd && target === 'web') {
        appendPlugins(
          new RsdoctorRspackPlugin({
            autoOpenBrowser: false,
            disableClientServer: true,
            output: {
              mode: 'normal',
              reportCodeType: 'noCode',
              reportDir: process.cwd(),
            },
          }),
        );
      }
    },
  },
});
