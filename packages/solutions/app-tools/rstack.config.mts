import path from 'path';
import { rslibConfig } from '@modern-js/rslib';
import { define } from 'rstack';

define.lib({
  ...rslibConfig,
  lib: rslibConfig.lib?.map(libConfig => {
    return {
      ...libConfig,
      source: {
        ...libConfig.source,
        entry: {
          index: [
            './src/**',
            '!src/plugins/deploy/platforms/templates/*.mjs',
            '!src/plugins/deploy/platforms/templates/*.cjs',
          ],
        },
      },
      output: {
        ...libConfig.output,
        // `src/esm` is matched by the `./src/**` entry and its module hooks
        // are imported, not resolved by file name, so the bundler output of
        // each format is all they need; don't copy `src/esm` as well.
        copy: [
          {
            from: 'plugins/deploy/platforms/templates/*.cjs',
            context: path.join(import.meta.dirname, 'src'),
          },
          {
            from: 'plugins/deploy/platforms/templates/*.mjs',
            context: path.join(import.meta.dirname, 'src'),
          },
        ],
      },
    };
  }),
});
