import { applyBaseConfig } from '../../../utils/applyBaseConfig';

export default applyBaseConfig({
  resolve: {
    // The app provides the React peer dependency of workspace components.
    dedupe: ['react'],
  },
  experiments: {
    sourceBuild: true,
  },
});
