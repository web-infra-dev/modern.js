import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  type AppTools,
  type CliPlugin,
  appTools,
  defineConfig,
} from '@modern-js/app-tools';

const assetLayout = (): CliPlugin<AppTools> => ({
  name: 'asset-layout',
  setup(api) {
    api.modifyBundlerChain(chain => {
      chain.output.filename('[name].bundle.js');
    });
    api.modifyRspackConfig(config => {
      if (typeof config.output?.filename === 'string') {
        config.output.filename = `web/${config.output.filename}`;
      }
    });
  },
});
const releaseTitle = (): CliPlugin<AppTools> => ({
  name: 'release-title',
  setup(api) {
    api.modifyRsbuildConfig(async config => {
      const manifest = JSON.parse(
        await readFile(path.join(__dirname, 'package.json'), 'utf8'),
      );
      config.html = { ...config.html, title: manifest.name };
    });
  },
});

export default defineConfig({
  plugins: [appTools(), releaseTitle(), assetLayout()],
  html: { title: 'Draft site' },
  tools: {
    bundlerChain(chain) {
      const filename = chain.output.get('filename');
      if (typeof filename === 'string') {
        chain.output.filename(`scripts/${filename}`);
      }
    },
    rspack(config) {
      if (typeof config.output?.filename === 'string') {
        config.output.filename = `releases/v1/${config.output.filename}`;
      }
    },
  },
  performance: {
    buildCache: false,
  },
});
