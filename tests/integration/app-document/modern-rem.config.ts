import { applyBaseConfig } from '../../utils/applyBaseConfig';

export default applyBaseConfig({
  html: {
    favicon: './static/a.icon',
  },
  source: {
    alias: {
      '../test/App$': './src/utils/aliasModule',
    },
  },
  output: {
    distPath: {
      root: 'dist-1',
      js: 'static/js',
    },
    convertToRem: {
      inlineRuntime: false,
      screenWidth: 400,
      rootFontSize: 60,
    },
  },
  performance: {
    buildCache: false,
  },
});
