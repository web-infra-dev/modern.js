import path from 'node:path';
import { fileURLToPath } from 'node:url';

const spec = JSON.parse(process.env.LAYER3_MUTATION_SPEC);
export default {
  name: 'layer3-browser-mutator',
  setup(api) {
    api.modifyRspackConfig(config => {
      config.cache = false;
      if (spec.filePath) {
        config.module.rules.unshift({
          enforce: 'pre',
          test: resource =>
            Boolean(resource) && path.resolve(resource) === spec.filePath,
          loader: fileURLToPath(
            new URL('./browser-mutator-loader.cjs', import.meta.url),
          ),
        });
      } else {
        // Full column mappings to the physical module compiled by the loader.
        config.devtool = 'source-map';
        config.output.devtoolModuleFilenameTemplate = info =>
          info.absoluteResourcePath;
      }
    });
  },
};
