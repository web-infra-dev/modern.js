import { createRsbuild } from '@rsbuild/core';
import type {
  RsbuildConfig,
  RsbuildInstance,
  RsbuildPlugin,
} from '@rsbuild/core';
import { getRscPlugins } from './plugins/rscConfig';
import { parseCommonConfig } from './shared/parseCommonConfig';
import { rscClientBrowserFallbackPlugin } from './shared/rsc/rscClientBrowserFallback';
import { SERVICE_WORKER_ENVIRONMENT_NAME } from './shared/utils';
import type {
  BuilderConfig,
  CreateBuilderCommonOptions,
  CreateBuilderOptions,
} from './types';

export async function parseConfig(
  builderConfig: BuilderConfig,
  options: CreateBuilderCommonOptions,
): Promise<{
  rsbuildConfig: RsbuildConfig;
  rsbuildPlugins: RsbuildPlugin[];
}> {
  builderConfig.performance ??= {};
  builderConfig.performance.buildCache ??= true;

  const { rsbuildConfig, rsbuildPlugins } = await parseCommonConfig(
    builderConfig,
    options,
  );

  const { sri } = builderConfig.security || {};
  if (sri) {
    if (sri === true) {
      rsbuildConfig.security!.sri = {
        enable: 'auto',
      };
    } else {
      const algorithm = Array.isArray(sri.hashFuncNames)
        ? (sri.hashFuncNames[0] as 'sha256' | 'sha384' | 'sha512')
        : undefined;

      rsbuildConfig.security!.sri = {
        enable: sri.enabled,
        algorithm,
      };
    }
  }

  if (Boolean(rsbuildConfig.tools!.lightningcssLoader) === false) {
    const { pluginPostcss } = await import('./plugins/postcss');
    rsbuildPlugins.push(
      pluginPostcss({ autoprefixer: builderConfig.tools?.autoprefixer }),
    );
  }

  const rscConfig = builderConfig.server?.rsc ?? false;
  const enableRsc = Boolean(rscConfig);
  if (enableRsc) {
    const explicitEnvironments =
      typeof rscConfig === 'object' ? rscConfig.environments : undefined;
    const envs = rsbuildConfig.environments || {};
    const workerEnvName = envs[SERVICE_WORKER_ENVIRONMENT_NAME]
      ? SERVICE_WORKER_ENVIRONMENT_NAME
      : Object.keys(envs).find(
          name => envs[name]?.output?.target === 'web-worker',
        );
    const rscEnvironments =
      explicitEnvironments ??
      (!envs.server && workerEnvName
        ? { server: workerEnvName, client: 'client' }
        : undefined);
    const resolvedServerEnvName = rscEnvironments?.server || 'server';
    const resolvedServerTarget = envs[resolvedServerEnvName]?.output?.target;
    const rscPlugins = await getRscPlugins(
      enableRsc,
      options.internalDirectory!,
      rscEnvironments,
      resolvedServerTarget,
    );
    rsbuildPlugins.push(...rscPlugins);
  } else {
    rsbuildPlugins.push(rscClientBrowserFallbackPlugin());
  }

  return {
    rsbuildConfig,
    rsbuildPlugins,
  };
}

export type BuilderInstance = RsbuildInstance;

export async function createRspackBuilder(
  options: CreateBuilderOptions,
): Promise<BuilderInstance> {
  const { cwd = process.cwd(), config, ...rest } = options;

  const { rsbuildConfig, rsbuildPlugins } = await parseConfig(config, {
    ...rest,
    cwd,
  });

  // builder plugins should be registered earlier than user plugins
  rsbuildConfig.plugins = [...rsbuildPlugins, ...(rsbuildConfig.plugins || [])];

  const rsbuild = await createRsbuild({
    cwd,
    rsbuildConfig,
  });

  return {
    ...rsbuild,
  };
}
