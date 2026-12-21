import { applyBaseConfig } from '../../../../utils/applyBaseConfig';

const enableServerRendering = true;
const mode = process.env.TEST_ROUTE_RENDER_MODE;

export default applyBaseConfig({
  output: { splitRouteChunks: true },
  server: {
    ssr:
      enableServerRendering && mode !== 'csr'
        ? { mode: mode === 'stream' ? 'stream' : 'string' }
        : false,
  },
});
