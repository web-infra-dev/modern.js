import { applyBaseConfig } from '../../../../utils/applyBaseConfig';

export default applyBaseConfig({
  builderPlugins: [
    {
      name: 'test:chunk-loading-global',
      setup(api) {
        api.modifyRspackConfig((config, { target }) => {
          if (target !== 'web') {
            return;
          }

          config.plugins ??= [];
          config.plugins.push({
            apply(compiler) {
              compiler.options.output.chunkLoadingGlobal =
                'modernJsLoadableChunks';
            },
          });
        });
      },
    },
  ],
  tools: {
    rspack(config, { isServer }) {
      if (!isServer) {
        config.output.chunkFilename = 'lazy-components/[name].js';
      }
    },
  },
  server: {
    ssr: {
      mode: 'string',
    },
  },
});
