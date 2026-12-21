import { applyBaseConfig } from '../../../../utils/applyBaseConfig';

export default applyBaseConfig({
  server: {
    ssr: true,
  },
  performance: {
    prefetch: true,
  },
  tools: {
    rspack(config, { isServer, rspack }) {
      const runtime = process.env.TEST_STREAM_RUNTIME;
      if (isServer || !runtime) return;
      if (runtime === 'combined') {
        config.optimization ??= {};
        config.optimization.runtimeChunk = false;
      }
      config.plugins ??= [];
      config.plugins.push(
        new rspack.BannerPlugin({
          raw: true,
          banner:
            'document.documentElement.setAttribute("data-catalog-runtime-marker", "started");',
          include:
            runtime === 'combined'
              ? /(?:^|\/)index(?:\.[^/]+)?\.js$/
              : /(?:^|\/)builder-runtime(?:\.[^/]+)?\.js$/,
        }),
      );
    },
  },
});
