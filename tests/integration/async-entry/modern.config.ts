import { applyBaseConfig } from '../../utils/applyBaseConfig';

export default applyBaseConfig({
  html: {
    mountId: 'async-entry-home-root',
  },
  source: {
    enableAsyncEntry: true,
  },
});
