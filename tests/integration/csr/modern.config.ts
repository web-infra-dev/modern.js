import { appTools, defineConfig } from '@modern-js/app-tools';

export default defineConfig({
  source: {
    entries: {
      account: 'src/custom',
    },
  },
  dev: { assetPrefix: true },
  // A distinct production prefix makes a lost dev prefix observable.
  output: { assetPrefix: '/prod-only/' },
  plugins: [appTools()],
  performance: {
    buildCache: false,
  },
});
