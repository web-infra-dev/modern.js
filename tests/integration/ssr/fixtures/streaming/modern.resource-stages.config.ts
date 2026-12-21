import { applyBaseConfig } from '../../../../utils/applyBaseConfig';

const enableStages = true;
const enableStageRouteHints = true;
const bypassRequestBudget = false;
const optInDuringDisabledProbe = false;
const declareUnknownStage = false;
const renderStagedLoadableOnServer = true;
const loadableVariant = process.env.TEST_RESOURCE_LOADABLE_VARIANT;
const disabledVariant = process.env.TEST_RESOURCE_DISABLED_VARIANT;
const declarationProbe = process.env.TEST_RESOURCE_DECLARATION_PROBE;
const requests = process.env.TEST_RESOURCE_CRITICAL_REQUESTS;
const mode = process.env.TEST_RESOURCE_RENDER_MODE;

function getResourceStages() {
  if (loadableVariant) {
    return loadableVariant === 'omitted'
      ? undefined
      : loadableVariant === 'enabled';
  }
  if (declarationProbe) {
    return declareUnknownStage
      ? { stages: { notConfigured: { after: 'visible', timeout: 500 } } }
      : {};
  }
  if (disabledVariant) {
    if (optInDuringDisabledProbe) return true;
    return disabledVariant === 'omitted' ? undefined : false;
  }
  if (!enableStages) return false;
  if (requests !== undefined) {
    return {
      budget: {
        critical: { requests: bypassRequestBudget ? 50 : Number(requests) },
      },
    };
  }
  return {
    stages: { firstReply: { after: 'interactive', timeout: 500 } },
    streamingRoutePreload: enableStageRouteHints,
  };
}

const resourceStages = getResourceStages();
export default applyBaseConfig({
  server: {
    ssr:
      mode === 'csr' || (loadableVariant && !renderStagedLoadableOnServer)
        ? false
        : { mode: mode === 'string' ? 'string' : 'stream' },
  },
  performance: resourceStages === undefined ? {} : { resourceStages },
  tools: {
    rspack(config, { isServer, rspack }) {
      if (isServer || !process.env.TEST_RESOURCE_CHUNK_WITNESS) return;
      config.plugins ??= [];
      config.plugins.push({
        apply(compiler) {
          compiler.hooks.thisCompilation.tap(
            'fixture-chunk-witness',
            compilation => {
              compilation.hooks.processAssets.tap(
                {
                  name: 'fixture-chunk-witness',
                  stage: rspack.Compilation.PROCESS_ASSETS_STAGE_REPORT,
                },
                () => {
                  const ids: Record<string, string> = {};
                  for (const chunk of compilation.chunks) {
                    if (chunk.id == null) continue;
                    for (const file of chunk.files) {
                      if (file.endsWith('.js')) ids[file] = String(chunk.id);
                    }
                  }
                  compilation.emitAsset(
                    'fixture-chunk-ids.json',
                    new rspack.sources.RawSource(JSON.stringify(ids)),
                  );
                },
              );
            },
          );
        },
      });
    },
  },
});
