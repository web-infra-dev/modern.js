import { applyBaseConfig } from '../../../../utils/applyBaseConfig';

export default applyBaseConfig({
  server: {
    ssr: { mode: 'string' },
    useJsonScript: true,
  },
});
