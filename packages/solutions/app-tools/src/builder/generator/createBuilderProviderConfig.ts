import type { IncomingMessage } from 'node:http';
import { DEFAULT_API_PREFIX } from '@modern-js/utils';
import type { AppNormalizedConfig } from '../../types';
import type { AppToolsContext } from '../../types/plugin';
import { createUploadPattern } from './createCopyPattern';

function modifyOutputConfig(
  config: AppNormalizedConfig,
  appContext: AppToolsContext,
) {
  const defaultCopyPattern = createUploadPattern(appContext, config);
  const { copy } = config.output;
  const copyOptions = Array.isArray(copy) ? copy : copy?.patterns;
  const builderCopy = [...(copyOptions || []), defaultCopyPattern];

  config.output = {
    ...config.output,
    copy: builderCopy,
  };
}

// `parallelBuild` is handled by the framework and is not a builder option.
function omitParallelBuild(
  performance: AppNormalizedConfig['performance'],
): AppNormalizedConfig['performance'] {
  if (!performance || !('parallelBuild' in performance)) {
    return performance;
  }
  const { parallelBuild: _parallelBuild, ...rest } = performance;
  return rest;
}

export function createBuilderProviderConfig(
  resolveConfig: AppNormalizedConfig,
  appContext: AppToolsContext,
): Omit<AppNormalizedConfig, 'plugins'> {
  const builderDevConfig = { ...resolveConfig.dev };
  delete builderDevConfig.mockDir;

  const htmlConfig = { ...resolveConfig.html };
  if (!htmlConfig.template) {
    htmlConfig.template = ({ entryName }) => {
      return appContext.htmlTemplates[entryName];
    };
  }

  const serverConfig: any = {
    ...resolveConfig.server,
  };

  // If dev.cors is configured, map it to server.cors
  if (resolveConfig.dev?.server?.cors !== undefined) {
    serverConfig.cors = resolveConfig.dev?.server?.cors;
  }

  let { performance } = resolveConfig;
  if (performance?.resourceStages !== undefined) {
    // Handled by Modern.js, not a builder option.
    performance = { ...performance };
    delete performance.resourceStages;
  }

  const config = {
    ...resolveConfig,
    performance,
    plugins: [],
    resolve: {
      ...resolveConfig.resolve,
    },
    source: {
      ...resolveConfig.source,
    },
    dev: {
      ...builderDevConfig,
      port: appContext.port,
    },
    server: serverConfig,
    html: htmlConfig,
    performance: omitParallelBuild(resolveConfig.performance),
    output: {
      ...resolveConfig.output,
      // We need to do this in the app-tools prepare hook because some files will be generated into the dist directory in the analyze process
      cleanDistPath: false,
    },
    tools: {
      ...resolveConfig.tools,
      devServer: {
        ...resolveConfig.tools?.devServer,
        compress: {
          filter: (req: IncomingMessage) => {
            const bffPrefix = resolveConfig.bff?.prefix || DEFAULT_API_PREFIX;
            const url = req.url;

            if (url?.startsWith(bffPrefix)) {
              return false;
            }

            return true;
          },
        },
      },
    },
  };

  // Only works with `enableAsyncEntry`:
  // when both are enabled, `preEntry` should be handled by Modern.js entry code
  // generation (inject into `index.jsx`), not by builder.
  if (config.source?.enableAsyncEntry && config.source?.enableAsyncPreEntry) {
    delete (config.source as any).preEntry;
  }

  modifyOutputConfig(config, appContext);

  return config as AppNormalizedConfig;
}
