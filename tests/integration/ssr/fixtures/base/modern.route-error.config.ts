import { applyBaseConfig } from '../../../../utils/applyBaseConfig';

const mode = process.env.TEST_ROUTE_RENDER_MODE;

export default applyBaseConfig({
  output: { splitRouteChunks: true },
  server: {
    ssr:
      mode === 'csr'
        ? false
        : { mode: mode === 'stream' ? 'stream' : 'string' },
  },
});
