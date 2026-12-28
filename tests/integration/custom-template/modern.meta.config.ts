import { applyBaseConfig } from '../../utils/applyBaseConfig';

export default applyBaseConfig({
  html: {
    template: './src/index.html',
    meta: ({ value }) => ({
      ...value,
      viewport: `${value.viewport}, viewport-fit=cover`,
      'format-detection': 'telephone=no',
    }),
  },
  output: {
    distPath: {
      root: 'dist/meta',
    },
  },
});
