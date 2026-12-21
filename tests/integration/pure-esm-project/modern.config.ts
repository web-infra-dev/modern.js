import { appendFile } from 'node:fs/promises';
import { bffPlugin } from '@modern-js/plugin-bff';
import { applyBaseConfig } from '../../utils/applyBaseConfig';

// https://modernjs.dev/docs/apis/app/config
export default applyBaseConfig({
  bff: {
    enableHandleWeb: true,
    prefix: '/api',
  },
  dev: {
    // Keep this fixture focused on ESM loaders rather than lazy compilation.
    lazyCompilation: false,
  },
  server: {
    ssr: {
      mode: 'stream',
    },
  },
  output: {
    disableTsChecker: true,
    distPath: {
      root: process.env.TEST_DIST || 'dist',
    },
  },
  performance: {
    parallelBuild: process.env.TEST_PARALLEL_BUILD === 'true',
  },
  builderPlugins: [
    {
      name: 'pure-esm-compiler-trace',
      setup(api) {
        const trace = process.env.PURE_ESM_TEST_COMPILER_TRACE;
        if (trace) {
          api.onAfterEnvironmentCompile(async ({ environment, stats }) => {
            if (stats && !stats.hasErrors()) {
              await appendFile(trace, `${environment.name} ${process.pid}\n`);
            }
          });
        }
      },
    },
  ],
  plugins: [bffPlugin()],
});
