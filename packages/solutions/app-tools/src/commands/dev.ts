import path from 'node:path';
import type { CLIPluginAPI } from '@modern-js/plugin';
import { applyPlugins } from '@modern-js/prod-server';
import {
  type ApplyPlugins,
  type ModernDevServerOptions,
  createDevServer,
} from '@modern-js/server';
import {
  type Alias,
  DEFAULT_DEV_HOST,
  SERVER_DIR,
  getAddressUrls,
  getMeta,
  logger,
} from '@modern-js/utils';
import type { ConfigChain } from '@rsbuild/core';
import type { AppNormalizedConfig, AppTools } from '../types';
import { setServer } from '../utils/createServer';
import { markDevLockReady } from '../utils/devLock';
import { loadServerPlugins } from '../utils/loadPlugins';
import { printInstructions } from '../utils/printInstructions';
import { setupTsRuntime } from '../utils/register';
import { generateRoutes } from '../utils/routes';
import type { DevOptions } from '../utils/types';

interface ExtraServerOptions {
  applyPlugins?: ApplyPlugins;
}

export const dev = async (
  api: CLIPluginAPI<AppTools>,
  options: DevOptions,
  devServerOptions?: ExtraServerOptions,
) => {
  if (options.analyze) {
    // Builder will read this env var to enable bundle analyzer
    process.env.BUNDLE_ANALYZE = 'true';
  }
  const normalizedConfig = api.getNormalizedConfig();
  const appContext = api.getAppContext();
  const hooks = api.getHooks();

  const combinedAlias = ([] as unknown[])
    .concat(normalizedConfig?.resolve?.alias ?? [])
    .concat(normalizedConfig?.source?.alias ?? []) as ConfigChain<Alias>;

  // Setup swc hooks and tsconfig paths for TypeScript runtime support
  await setupTsRuntime(
    appContext.appDirectory,
    appContext.distDirectory,
    combinedAlias,
    {
      moduleType: appContext.moduleType,
      tsconfigPath: normalizedConfig?.server?.tsconfigPath,
      metaName: appContext.metaName,
    },
  );

  const { appDirectory, port, apiOnly, metaName, serverRoutes } = appContext;

  const meta = getMeta(metaName);
  const serverConfigPath = path.resolve(
    appDirectory,
    SERVER_DIR,
    `${meta}.server`,
  );

  await hooks.onBeforeDev.call();

  if (!appContext.builder && !apiOnly) {
    throw new Error(
      'Expect the Builder to have been initialized, But the appContext.builder received `undefined`',
    );
  }

  await generateRoutes(appContext);

  const pluginInstances = await loadServerPlugins(api, appDirectory, metaName);

  const serverOptions: ModernDevServerOptions = {
    metaName,
    dev: {
      https: normalizedConfig.dev.https,
      setupMiddlewares: normalizedConfig.dev.setupMiddlewares,
    },
    appContext: {
      appDirectory,
      internalDirectory: appContext.internalDirectory,
      apiDirectory: appContext.apiDirectory,
      lambdaDirectory: appContext.lambdaDirectory,
      sharedDirectory: appContext.sharedDirectory,
      bffRuntimeFramework: appContext.bffRuntimeFramework,
    },
    serverConfigPath,
    routes: serverRoutes,
    pwd: appDirectory,
    config: normalizedConfig as any,
    plugins: pluginInstances,
    ...devServerOptions,
  };

  const host = normalizedConfig.dev?.host || DEFAULT_DEV_HOST;

  // Same protocol/host derivation as `prettyInstructions`, so the URLs in
  // the lock file match what the terminal prints (HTTPS, custom host, IPv6).
  const markLockReady = () => {
    const isHttps = Boolean(
      normalizedConfig.dev?.https ||
      (normalizedConfig.tools as { devServer?: { https?: unknown } })?.devServer
        ?.https,
    );
    markDevLockReady(appDirectory, metaName, {
      port,
      host,
      urls:
        typeof port === 'number'
          ? getAddressUrls(
              isHttps ? 'https' : 'http',
              port,
              normalizedConfig.dev?.host,
            ).map(({ url }) => url)
          : undefined,
    });
  };

  if (apiOnly) {
    const { server } = await createDevServer(
      {
        ...serverOptions,
        runCompile: false,
      },
      devServerOptions?.applyPlugins || applyPlugins,
    );

    server.listen(
      {
        port,
        host,
      },
      () => {
        markLockReady();
        printInstructions(
          hooks,
          appContext,
          normalizedConfig as AppNormalizedConfig,
        );
      },
    );
    setServer(server);
  } else {
    const { server, afterListen } = await createDevServer(
      {
        ...serverOptions,
        builder: appContext.builder,
      },
      devServerOptions?.applyPlugins || applyPlugins,
    );

    server.listen(
      {
        port,
        host,
      },
      async (err?: Error) => {
        if (err) {
          logger.error('Occur error %s, when start dev server', err);
          // Never mark the lock ready for a server that failed to listen.
          return;
        }

        logger.debug('listen dev server done');

        markLockReady();

        await afterListen();
      },
    );

    setServer(server);
  }
};
