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
    },
    convertToRem: {
      inlineRuntime: false,
      screenWidth: 375,
      rootFontSize: 50,
    },
  },
  performance: {
    buildCache: false,
  },
});
