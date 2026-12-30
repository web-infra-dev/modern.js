import { appTools, defineConfig } from '@modern-js/app-tools';
import { i18nPlugin } from '@modern-js/plugin-i18n';
import { moduleFederationPlugin } from '@module-federation/modern-js-v3';

export default defineConfig({
  dev: {
    // Keep remote loading independent of route compilation and hot updates.
    lazyCompilation: false,
  },
  server: {
    port: Number(process.env.PORT) || 3007,
  },
  performance: {
    buildCache: false,
  },
  plugins: [
    appTools(),
    i18nPlugin({
      localeDetection: {
        localePathRedirect: true,
        languages: ['zh', 'en'],
        fallbackLanguage: 'en',
      },
    }),
    moduleFederationPlugin(),
  ],
});
