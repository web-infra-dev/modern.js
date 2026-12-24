import { applyBaseConfig } from '../../../../utils/applyBaseConfig';

export default applyBaseConfig({
  server: {
    ssr: {
      mode: 'string',
    },
  },
  output: { distPath: { js: 'initial-scripts', jsAsync: 'startup-chunks' } },
  source: {
    enableAsyncEntry: true,
    enableAsyncPreEntry: true,
    preEntry: ['./src/pre.ts'],
  },
});
