import { applyBaseConfig } from '../../../../utils/applyBaseConfig';

const enableAssetPolicy = true;
const policy = process.env.TEST_RESOURCE_POLICY;
const crossOrigin = policy === 'builder' || policy === 'ssr';

export default applyBaseConfig({
  server: { ssr: true },
  performance: { resourceStages: {} },
  ...(process.env.TEST_RESOURCE_ASSET_ORIGIN
    ? { output: { assetPrefix: process.env.TEST_RESOURCE_ASSET_ORIGIN } }
    : {}),
  ...(enableAssetPolicy && policy === 'sri' ? { security: { sri: true } } : {}),
  ...(enableAssetPolicy && policy === 'ssr'
    ? { html: { crossorigin: 'use-credentials' } }
    : {}),
  ...(enableAssetPolicy && crossOrigin
    ? {
        tools: {
          rspack(config, { isServer }) {
            if (!isServer) config.output.crossOriginLoading = 'anonymous';
          },
        },
      }
    : {}),
});
