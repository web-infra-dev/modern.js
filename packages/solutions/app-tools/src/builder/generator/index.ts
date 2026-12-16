import {
  type BuilderInstance,
  type BundlerType,
  createBuilder,
} from '@modern-js/builder';
import { type EnvironmentConfig, mergeRsbuildConfig } from '@rsbuild/core';
import { planParallelBuild } from '../parallel';
import type { BuilderOptions } from '../shared';
import {
  builderPluginAdapterBasic,
  builderPluginAdapterHooks,
  builderPluginAdapterHtml,
  builderPluginAdapterSSR,
} from '../shared/builderPlugins';
import { builderPluginAdapterCopy } from './adapterCopy';
import { createBuilderProviderConfig } from './createBuilderProviderConfig';
import { getBuilderEnvironments } from './getBuilderEnvironments';

/**
 * @param options BuilderOptions
 * @param bundlerType BundlerType
 * @returns BuilderInstance
 */
export async function generateBuilder(
  options: BuilderOptions,
  bundlerType: BundlerType,
) {
  const { normalizedConfig, appContext } = options;

  // create provider
  const tempBuilderConfig = createBuilderProviderConfig(
    normalizedConfig,
    appContext,
  );

  const { environments, builderConfig } = getBuilderEnvironments(
    normalizedConfig,
    appContext,
    tempBuilderConfig,
  );

  if (builderConfig.environments) {
    const mergedEnvironments: Record<string, EnvironmentConfig> = {
      ...environments,
    };

    for (const name in builderConfig.environments) {
      if (environments[name]) {
        mergedEnvironments[name] = mergeRsbuildConfig(
          environments[name],
          builderConfig.environments[name],
        );
      } else {
        mergedEnvironments[name] = builderConfig.environments[name];
      }
    }

    builderConfig.environments = mergedEnvironments;
  } else {
    builderConfig.environments = environments;
  }

  // Allow plugins to transform the fully-merged builder environments map after
  // the static framework env-merge and before the builder is created. Mirrors
  // `modifyEntrypoints`: a transform-object hook whose non-undefined return
  // replaces `environments`; with no taps the map is left untouched (identity).
  const hooks = appContext._internalContext.pluginAPI?.getHooks();
  if (hooks?.modifyBuilderEnvironments) {
    const { environments: modifiedEnvironments } =
      await hooks.modifyBuilderEnvironments.call({
        environments: builderConfig.environments as Record<
          string,
          EnvironmentConfig
        >,
      });
    builderConfig.environments = modifiedEnvironments;
  }

  // A production build with a server environment (SSR or SSG) can compile it in a worker
  // process: the worker is created with `environmentNames`, and the process
  // that delegates drops those environments from its own builder.
  const allEnvironments = builderConfig.environments as Record<
    string,
    EnvironmentConfig
  >;
  const { environmentNames } = options;
  const delegated = environmentNames
    ? []
    : planParallelBuild(normalizedConfig, Object.keys(allEnvironments));
  if (environmentNames || delegated.length > 0) {
    builderConfig.environments = Object.fromEntries(
      Object.entries(allEnvironments).filter(([name]) =>
        environmentNames
          ? environmentNames.includes(name)
          : !delegated.includes(name),
      ),
    );
  }

  const builder = await createBuilder({
    cwd: appContext.appDirectory,
    rscClientRuntimePath: `@${appContext.metaName}/runtime/rsc/client`,
    rscServerRuntimePath: `@${appContext.metaName}/runtime/rsc/server`,
    internalDirectory: appContext.internalDirectory,
    frameworkConfigPath: appContext.configFile || undefined,
    tsconfigUpgradeHint: appContext.tsconfigUpgradeHint,
    bundlerType,
    config: builderConfig,
  });

  await applyBuilderPlugins(builder, options);

  return builder;
}

async function applyBuilderPlugins(
  builder: BuilderInstance,
  options: BuilderOptions,
) {
  builder.addPlugins([
    builderPluginAdapterBasic(options),
    builderPluginAdapterSSR(options),
    builderPluginAdapterHtml(options),
    builderPluginAdapterHooks(options),
  ]);

  if (
    !options.environmentNames ||
    options.environmentNames.includes('client')
  ) {
    builder.addPlugins([builderPluginAdapterCopy(options)], {
      environment: 'client',
    });
  }
}
