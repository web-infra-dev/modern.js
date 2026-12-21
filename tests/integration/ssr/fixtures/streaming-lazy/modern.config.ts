import { applyBaseConfig } from '../../../../utils/applyBaseConfig';

const compileAboutOnDemand = false;

export default applyBaseConfig({
  server: {
    ssr: true,
  },
  tools: {
    rspack(config, { isServer }) {
      if (compileAboutOnDemand && !isServer) {
        config.lazyCompilation = {
          entries: false,
          imports: true,
          test: /[\\/]about[\\/]page\.tsx$/,
        };
      }
    },
  },
});
