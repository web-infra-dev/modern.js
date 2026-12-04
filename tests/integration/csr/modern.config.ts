import { appTools, defineConfig } from '@modern-js/app-tools';

export default defineConfig({
  source: {
    entries: {
      account: 'src/custom',
    },
  },
  plugins: [appTools()],
  performance: {
    buildCache: false,
  },
});
