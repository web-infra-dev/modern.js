import { applyBaseConfig } from '../../../../utils/applyBaseConfig';

const separateRuntime = process.env.TEST_SEPARATE_RUNTIME !== 'false';

export default applyBaseConfig({
  server: {
    ssr: true,
  },
  performance: {
    prefetch: true,
  },
  tools: {
    rspack(config, { isServer }) {
      if (!isServer && !separateRuntime) {
        config.optimization.runtimeChunk = false;
      }
    },
  },
});
