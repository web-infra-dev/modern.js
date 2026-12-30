import path from 'node:path';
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
    rspack(config, { appendPlugins, isProd, target }) {
      // Profile the preview itself. Keep the full report outside dist.
      if (isProd && target === 'web') {
        // Give the demo a real, reproducible JS size budget to diagnose.
        config.performance = {
          hints: 'warning',
          assetFilter: name => name.endsWith('.js'),
          maxAssetSize: 300 * 1024,
          maxEntrypointSize: 600 * 1024,
        };
        appendPlugins(
          new RsdoctorRspackPlugin({
            autoOpenBrowser: false,
            disableClientServer: true,
            output: {
              mode: 'brief',
              options: { type: ['json'] },
              reportCodeType: 'noCode',
              reportDir: path.resolve(process.cwd(), '.rsdoctor'),
            },
          }),
        );
      }
    },
  },
});
