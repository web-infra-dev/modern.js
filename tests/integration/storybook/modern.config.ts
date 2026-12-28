import path from 'node:path';
import { appTools, defineConfig } from '@modern-js/app-tools';
import { bffPlugin } from '@modern-js/plugin-bff';

const hostAlias = {
  '@preview-button': path.resolve(__dirname, 'src/HostButton'),
};
const clientPreview = {
  output: { assetPrefix: '/host-only-client/' },
  resolve: {
    alias: { '@preview-button': path.resolve(__dirname, 'src/Button') },
  },
};

export default defineConfig({
  source: { alias: { '@components': path.resolve(__dirname, 'src') } },
  plugins: [appTools(), bffPlugin()],
  ...(process.env.NODE_ENV === 'production' && {
    resolve: { alias: hostAlias },
    output: {
      distPath: { root: 'dist' },
      cleanDistPath: true,
      filename: { js: 'host-only-[name].js' },
      assetPrefix: '/host-only-base/',
    },
    environments: {
      client: clientPreview,
      server: {
        output: { assetPrefix: '/host-only-server/' },
        resolve: { alias: hostAlias },
      },
    },
  }),
});
