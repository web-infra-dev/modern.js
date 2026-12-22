import { appTools, defineConfig } from '@modern-js/app-tools';
import bff from '@modern-js/plugin-bff';

const mode = process.env.DEPLOY_MODE;
const server = mode !== 'csr';
const cacheControl = {
  hashed: 'public, max-age=86400',
  unhashed: 'public, max-age=300',
};

export default defineConfig({
  plugins: server && mode !== 'ssr' ? [appTools(), bff()] : [appTools()],
  performance: {
    buildCache: false,
  },
  html: {
    title: ({ entryName }) => `Deploy site: ${entryName}`,
  },
  output: {
    distPath: {
      root: process.env.TEST_DIST || 'dist',
    },
  },
  server: {
    ssr: server,
    staticCacheControl: cacheControl,
    // gzip first, to tell the configured order from the default one.
    compress: { encodings: ['gzip', 'br'] },
  },
});
