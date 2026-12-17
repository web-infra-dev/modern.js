import { styledComponentsPlugin } from '@modern-js/plugin-styled-components';
import { applyBaseConfig } from '../../../../utils/applyBaseConfig';

const enableStyledComponents = true;

export default applyBaseConfig({
  server: {
    ssr: {
      mode: 'stream',
    },
  },
  plugins: enableStyledComponents
    ? [
        styledComponentsPlugin({
          minify: process.env.NODE_ENV === 'production',
          namespace: 'my-styled-components',
        }),
      ]
    : [],
});
