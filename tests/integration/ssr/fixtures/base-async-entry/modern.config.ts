import { applyBaseConfig } from '../../../../utils/applyBaseConfig';

export default applyBaseConfig({
  server: {
    ssr: {
      mode: 'string',
    },
  },
  output: { distPath: { cssAsync: 'split-styles', jsAsync: 'split-scripts' } },
  source: {
    enableAsyncEntry: true,
  },
});
