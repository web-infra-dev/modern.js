import { applyBaseConfig } from '../../../../utils/applyBaseConfig';

const stageEntryResources = true;

export default applyBaseConfig({
  performance: { resourceStages: stageEntryResources ? {} : false },
  tools: {
    rspack(config) {
      const splitChunks = config.optimization?.splitChunks;
      if (splitChunks) {
        splitChunks.cacheGroups = {
          ...splitChunks.cacheGroups,
          sharedLib: {
            test: /shared-lib/,
            name: 'shared-lib',
            chunks: 'all',
            enforce: true,
          },
          onlyStyles: {
            test: /\.css$/,
            name: 'only-styles',
            chunks: 'async',
            enforce: true,
          },
        };
      }
      // Exercise CSS extraction that does not publish a JavaScript stub.
      config.plugins?.push({
        apply(compiler) {
          compiler.hooks.thisCompilation.tap(
            'fixture-css-only',
            compilation => {
              compilation.hooks.processAssets.tap(
                { name: 'fixture-css-only', stage: 1000 },
                assets => {
                  for (const name of Object.keys(assets)) {
                    if (/only-styles\.[^.]+\.js$/.test(name))
                      compilation.deleteAsset(name);
                  }
                },
              );
            },
          );
        },
      });
    },
  },
});
