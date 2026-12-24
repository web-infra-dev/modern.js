import { applyBaseConfig } from '../../../../utils/applyBaseConfig';

export default applyBaseConfig({
  performance: { prefetch: true },
  server: {
    useJsonScript: true,
    ssr: {
      mode: 'stream',
      unsafeHeaders: ['x-visitor'],
    },
  },
});
