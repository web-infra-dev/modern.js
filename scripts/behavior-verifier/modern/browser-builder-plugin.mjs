import { fileURLToPath } from 'node:url';
import { realPath } from '../core/mutation-runtime.mjs';

const spec = JSON.parse(process.env.LAYER3_MUTATION_SPEC);
const target = spec.filePath && realPath(spec.filePath);
export default {
  name: 'layer3-browser-mutator',
  setup(api) {
    api.modifyRspackConfig({
      order: 'post',
      handler(config) {
        config.cache = false;
        config.module ??= {};
        config.module.rules ??= [];
        config.output ??= {};
        if (target) {
          config.module.rules.unshift({
            enforce: 'pre',
            test: resource =>
              Boolean(resource) && realPath(resource) === target,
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
      },
    });
  },
};
