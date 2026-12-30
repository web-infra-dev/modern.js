import { appendFileSync } from 'node:fs';
import { bffPlugin } from '@modern-js/plugin-bff';
import { applyBaseConfig } from '../../utils/applyBaseConfig';

const waitForAll = false;
if (waitForAll) {
  process.env.MODERN_JS_STREAM_TO_STRING = 'true';
}

// https://modernjs.dev/docs/apis/app/config
export default applyBaseConfig({
  bff: {
    enableHandleWeb: true,
  },
  dev: {
    // This suite clicks right after `domcontentloaded`, racing hydration, and
    // the ESM CLI runtime re-imports server bundles per request in dev, so
    // under CI load the default lazy compilation's compile round-trips made
    // the client-nav test flaky. Default-on lazy compilation for stream SSR
    // stays covered by the `ssr` streaming suites.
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
  tools: {
    rspack: (config, { isServer }) => {
      const observationFile = process.env.TEST_PURE_ESM_COMPILE_PIDS;
      if (!observationFile) return;
      config.plugins ??= [];
      config.plugins.push({
        apply(compiler) {
          compiler.hooks.done.tap('ObservePureEsmCompile', () => {
            const environment = isServer ? 'server' : 'client';
            appendFileSync(observationFile, `${environment}|${process.pid}\n`);
          });
        },
      });
    },
  },
  plugins: [bffPlugin()],
});
