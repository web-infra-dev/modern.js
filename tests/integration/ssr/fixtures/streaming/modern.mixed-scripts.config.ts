import { applyBaseConfig } from '../../../../utils/applyBaseConfig';

const implementation =
  process.env.TEST_HTML_IMPLEMENTATION === 'native' ? 'native' : 'js';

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
          config.html = { ...config.html, implementation };
        });
      },
    },
  ],
  tools: {
    // The native HTML plugin uses a boolean for minify.
    ...(implementation === 'native' ? { htmlPlugin: { minify: false } } : {}),
    rspack(config, { isServer }) {
      if (!isServer && process.env.TEST_STREAM_RUNTIME === 'combined') {
        config.optimization.runtimeChunk = false;
      }
    },
  },
});
