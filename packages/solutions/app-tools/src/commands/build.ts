import path from 'node:path';
import type { CLIPluginAPI } from '@modern-js/plugin';
import { fs, type Alias, logger } from '@modern-js/utils';
import type { ConfigChain } from '@rsbuild/core';
import { abortParallelBuild } from '../builder/parallel';
import type { AppTools } from '../types';
import { markLockPersistent, releaseCommandLock } from '../utils/devLock';
import { loadServerPlugins } from '../utils/loadPlugins';
import { setupTsRuntime } from '../utils/register';
import { generateRoutes } from '../utils/routes';
import type { BuildOptions } from '../utils/types';

async function copyEnvFiles(
  appDirectory: string,
  distDirectory: string,
): Promise<void> {
  try {
    const files = await fs.readdir(appDirectory);

    const envFileRegex = /^\.env(\.[a-zA-Z0-9_-]+)*$/;
    const envFiles = files.filter(file => envFileRegex.test(file));

    if (envFiles.length === 0) {
      logger.debug('No .env files found to copy');
      return;
    }

    const copyPromises = envFiles.map(async envFile => {
      const sourcePath = path.resolve(appDirectory, envFile);
      const targetPath = path.resolve(distDirectory, envFile);

      try {
        const stat = await fs.stat(sourcePath);
        if (stat.isDirectory()) {
          return;
        }

        await fs.copy(sourcePath, targetPath);
      } catch (error) {
        logger.warn(`Failed to copy ${envFile}:`, error);
      }
    });

    await Promise.all(copyPromises);
  } catch (error) {
    logger.warn('Failed to copy .env files:', error);
  }
}

/**
 * Setup swc hooks and tsconfig paths for TypeScript runtime support.
 * Compilation loads project code in the current process (the BFF loader
 * imports the API modules), so every process that compiles needs it.
 */
export const setupBuildTsRuntime = async (api: CLIPluginAPI<AppTools>) => {
  const resolvedConfig = api.getNormalizedConfig();
  const appContext = api.getAppContext();

  const combinedAlias = ([] as unknown[])
    .concat(resolvedConfig?.resolve?.alias ?? [])
    .concat(resolvedConfig?.source?.alias ?? []) as ConfigChain<Alias>;

  await setupTsRuntime(
    appContext.appDirectory,
    appContext.distDirectory,
    combinedAlias,
    {
      moduleType: appContext.moduleType,
      tsconfigPath: resolvedConfig?.server?.tsconfigPath,
      metaName: appContext.metaName,
    },
  );
};

export const build = async (
  api: CLIPluginAPI<AppTools>,
  options?: BuildOptions,
) => {
  const { appDirectory, metaName } = api.getAppContext();
  let keepLockUntilExit = false;
  try {
    if (options?.watch) {
      // A watcher keeps writing output for the lifetime of the process, so
      // nobody may queue behind its lock. The flag only becomes visible in
      // this action (after the lock was taken in `onPrepare`).
      markLockPersistent(appDirectory, metaName);
    }
    await runBuild(api, options);
    // In watch mode `builder.build()` resolves after the first compilation,
    // while the watcher continues to write output. Keep the exclusive lock
    // for the lifetime of the CLI process; `onBeforeExit` owns its cleanup.
    keepLockUntilExit = Boolean(options?.watch);
  } finally {
    // Ensure any forked `performance.parallelBuild` worker has exited before
    // releasing the build lock (including when the main build throws early).
    await abortParallelBuild();
    // The exclusive lock is taken in `onPrepare`; a bare `deploy` runs this
    // function while holding a 'deploy' lock, which this op-matched release
    // leaves alone.
    if (!keepLockUntilExit) {
      releaseCommandLock(appDirectory, metaName, 'build');
    }
  }
};

const runBuild = async (
  api: CLIPluginAPI<AppTools>,
  options?: BuildOptions,
) => {
  if (options?.analyze) {
    // Builder will read this env var to enable bundle analyzer
    process.env.BUNDLE_ANALYZE = 'true';
  }

  const appContext = api.getAppContext();
  const hooks = api.getHooks();

  // we need load server plugin to appContext for ssg & deploy commands.
  await loadServerPlugins(api, appContext.appDirectory, appContext.metaName);

  await setupBuildTsRuntime(api);

  const { apiOnly } = appContext;

  if (apiOnly) {
    await hooks.onBeforeBuild.call({
      environments: {},
      // "null" bundlerConfigs
      bundlerConfigs: undefined,
      isFirstCompile: false,
      isWatch: false,
    });

    await generateRoutes(appContext);

    await hooks.onAfterBuild.call({
      environments: {},
      // "null" stats
      stats: undefined,
      isFirstCompile: false,
      isWatch: false,
    });

    return;
  }

  logger.info('Starting production build...');
  if (!appContext.builder) {
    throw new Error(
      'Expect the Builder to have been initialized, But the appContext.builder received `undefined`',
    );
  }
  await appContext.builder.onAfterBuild(async () => {
    return copyEnvFiles(appContext.appDirectory, appContext.distDirectory);
  });
  await appContext.builder.build({
    watch: options?.watch,
  });
};
