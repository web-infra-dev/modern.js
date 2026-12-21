import { applyBaseConfig } from '../../../../utils/applyBaseConfig';

export default applyBaseConfig({
  server: {
    ssr: {
      mode: 'string',
    },
  },
  source: {
    enableAsyncEntry: true,
  },
  tools: {
    rspack(config, { isServer }) {
      if (!isServer) {
        config.output.chunkFilename = 'on-demand/[name].js';
      }
    },
  },
});
