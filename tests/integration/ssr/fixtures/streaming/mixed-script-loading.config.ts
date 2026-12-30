import { applyBaseConfig } from '../../../../utils/applyBaseConfig';

export default applyBaseConfig({
  source: {
    disableDefaultEntries: true,
    preEntry: ['./src/probe.ts'],
    entries: {
      csr: './src/csr/routes',
      string: './src/string/routes',
      stream: './src/stream/routes',
    },
  },
  server: {
    ssr: true,
    ssrByEntries: {
      csr: false,
      string: { mode: 'string' },
      stream: true,
    },
  },
  html: {
    inject: 'body',
    template: './template.html',
  },
  builderPlugins: [
    {
      name: 'test-html-implementation',
      setup(api) {
        api.modifyRsbuildConfig(config => {
          config.html = {
            ...config.html,
            implementation: '__IMPLEMENTATION__',
          };
        });
      },
    },
  ],
  tools: {
    // Native HTML accepts a boolean, not Modern's JS minifier callback.
    ...(__NATIVE__ ? { htmlPlugin: { minify: false } } : {}),
    rspack(config, { isServer }) {
      if (!isServer && __MERGED__) {
        config.optimization.runtimeChunk = false;
      }
    },
  },
});
