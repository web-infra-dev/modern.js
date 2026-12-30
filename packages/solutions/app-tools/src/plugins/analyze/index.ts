import { isPromise } from 'node:util/types';
import * as path from 'path';
import type { RsbuildPlugin, RsbuildPlugins } from '@modern-js/builder';
import type { ServerRoute } from '@modern-js/types';
import {
  fs,
  createDebugger,
  getArgv,
  isApiOnly,
  isDevCommand,
} from '@modern-js/utils';
import { getMeta } from '@modern-js/utils';
import { createBuilderGenerator } from '../../builder/createBuilderGenerator';
import {
  createConfigDigest,
  getBuildWorkerPayload,
  registerParallelBuildCheck,
  startParallelBuild,
  waitForParallelBuild,
} from '../../builder/parallel';
import { initialNormalizedConfig } from '../../config';
import type { AppNormalizedConfig, AppTools, CliPlugin } from '../../types';
import { emitResolvedConfig } from '../../utils/config';
import {
  getSelectedEntries,
  parseEntryOption,
} from '../../utils/getSelectedEntries';
import { printInstructions } from '../../utils/printInstructions';
import { generateRoutes } from '../../utils/routes';
import { checkIsBuildCommands, checkIsServeCommand } from './utils';

const debug = createDebugger('plugin-analyze');

const getFlattenedPlugins = async (pluginOptions: RsbuildPlugins) => {
  let plugins = pluginOptions;
  do {
    plugins = (await Promise.all(plugins)).flat(Number.POSITIVE_INFINITY as 1);
  } while (plugins.some(v => isPromise(v)));

  return plugins as RsbuildPlugin[];
};

export default (): CliPlugin<AppTools> => ({
  name: '@modern-js/plugin-analyze',
  post: ['@modern-js/runtime'],
  setup: api => {
    let pagesDir: string[] = [];
    let nestedRouteEntries: string[] = [];
    const routesConfigFiles: string[] = [];

    api.onPrepare(async () => {
      let appContext = api.getAppContext();
      const resolvedConfig = api.getNormalizedConfig() as AppNormalizedConfig;
      const hooks = api.getHooks();

      const workerPayload = getBuildWorkerPayload();
      if (workerPayload) {
        // Build worker: planning already ran in the main process. Take its
        // results, check that this process evaluated the shared parts of the
        // configuration to the same values, and create a builder for the
        // delegated environments only.
        api.updateAppContext(workerPayload.snapshot as any);
        const snapshotContext = api.getAppContext();
        const digest = createConfigDigest(resolvedConfig, snapshotContext);
        const mismatched = Object.keys(workerPayload.digest).filter(
          key => workerPayload.digest[key] !== digest[key],
        );
        if (mismatched.length > 0) {
          throw new Error(
            `The configuration evaluated differently in the build worker: ${mismatched.join(', ')}. Values shared by the client and server builds must not depend on the time or on random values.`,
          );
        }
        const createBuilderForWorker = await createBuilderGenerator();
        const workerBuilder = await createBuilderForWorker({
          normalizedConfig: resolvedConfig as any,
          appContext: snapshotContext as any,
          eagerRouteComponentFilesByEntry:
            snapshotContext.eagerRouteComponentFilesByEntry,
          environmentNames: workerPayload.environments,
        });
        workerBuilder.onBeforeCreateCompiler(
          async ({ bundlerConfigs, environments }) => {
            await hooks.onBeforeCreateCompiler.call({
              environments,
              bundlerConfigs,
            });
          },
        );
        workerBuilder.onAfterCreateCompiler(
          async ({ compiler, environments }) => {
            await hooks.onAfterCreateCompiler.call({ environments, compiler });
          },
        );
        if (resolvedConfig.builderPlugins) {
          const plugins = await getFlattenedPlugins(
            resolvedConfig.builderPlugins,
          );
          workerBuilder.addPlugins(plugins);
        }
        registerParallelBuildCheck(workerBuilder);
        api.updateAppContext({ builder: workerBuilder });
        return;
      }

      try {
        if (checkIsBuildCommands()) {
          fs.emptydirSync(appContext.internalDirectory);
        }
      } catch {
        // FIXME:
      }

      const apiOnly = await isApiOnly(
        appContext.appDirectory,
        resolvedConfig.source?.entriesDir,
        appContext.apiDirectory,
      );

      const [{ getProdServerRoutes }] = await Promise.all([
        import('./getServerRoutes.js'),
      ]);

      if (apiOnly) {
        const routes: ServerRoute[] = [];
        if (checkIsServeCommand()) {
          routes.push(...getProdServerRoutes(appContext.distDirectory));
        } else {
          const { routes: modifiedRoutes } =
            await hooks.modifyServerRoutes.call({
              routes: [],
            });
          routes.push(...modifiedRoutes);
        }

        debug(`server routes: %o`, routes);

        api.updateAppContext({
          apiOnly,
          serverRoutes: routes,
        });
        return;
      }

      const [{ getBundleEntry }, { getServerRoutes }, { getHtmlTemplate }] =
        await Promise.all([
          import('./getBundleEntry.js'),
          import('./getServerRoutes.js'),
          import('./getHtmlTemplate.js'),
        ]);

      // get runtime entry points
      const { entrypoints } = await hooks.modifyEntrypoints.call({
        entrypoints: await getBundleEntry(hooks, appContext, resolvedConfig),
      });

      debug(`entrypoints: %o`, entrypoints);

      const routes: ServerRoute[] = [];
      if (checkIsServeCommand()) {
        routes.push(...getProdServerRoutes(appContext.distDirectory));
      } else {
        const initialRoutes = getServerRoutes(entrypoints, {
          appContext,
          config: resolvedConfig,
        });

        const { routes: modifiedRoutes } = await hooks.modifyServerRoutes.call({
          routes: initialRoutes,
        });
        routes.push(...modifiedRoutes);
      }

      debug(`server routes: %o`, routes);

      appContext = {
        ...api.getAppContext(),
        entrypoints,
        serverRoutes: routes,
      };
      api.updateAppContext(appContext);

      nestedRouteEntries = entrypoints
        .map((point: any) => point.nestedRoutesEntry)
        .filter(Boolean) as string[];

      pagesDir = entrypoints
        .map((point: any) => point.entry)
        // should only watch file-based routes
        .filter((entry: any) => entry && !path.extname(entry))
        .concat(nestedRouteEntries);

      const meta = getMeta(api.getAppContext().metaName);
      const possibleNames = [
        `${meta}.routes.ts`,
        `${meta}.routes.mts`,
        `${meta}.routes.tsx`,
        `${meta}.routes.js`,
        `${meta}.routes.mjs`,
        `${meta}.routes.jsx`,
      ];

      await Promise.all(
        entrypoints.map(async entrypoint => {
          const { absoluteEntryDir } = entrypoint;
          if (!absoluteEntryDir) {
            return;
          }
          for (const filename of possibleNames) {
            const filePath = path.resolve(absoluteEntryDir, filename);

            if (await fs.pathExists(filePath)) {
              const stats = await fs.stat(filePath);
              if (stats.isFile()) {
                routesConfigFiles.push(filePath);
              }
            }
          }
        }),
      );

      const { partialsByEntrypoint, htmlTemplates } = await getHtmlTemplate(
        entrypoints,
        hooks,
        {
          appContext,
          config: resolvedConfig,
        },
      );

      debug(`html templates: %o`, htmlTemplates);

      api.updateAppContext({
        partialsByEntrypoint,
      });

      let checkedEntries = entrypoints.map(point => point.entryName);
      if (isDevCommand()) {
        checkedEntries = await getSelectedEntries(
          parseEntryOption(getArgv()),
          entrypoints,
        );
      }

      appContext = {
        ...api.getAppContext(),
        entrypoints,
        checkedEntries,
        apiOnly,
        serverRoutes: routes,
        htmlTemplates,
      };

      api.updateAppContext(appContext);

      if (checkIsBuildCommands()) {
        await hooks.generateEntryCode.call({ entrypoints });

        const normalizedConfig =
          api.getNormalizedConfig() as AppNormalizedConfig;
        // The route component files are collected by the router plugin DURING
        // `generateEntryCode` (above) and published via `api.updateAppContext`.
        // The local `appContext` snapshot was spread BEFORE that ran, so read
        // FRESH from the app context here to pick up the collected value, then
        // thread it explicitly into the builder options (no `_internalContext`
        // read in the SSR builder plugin).
        const { eagerRouteComponentFilesByEntry } = api.getAppContext();
        const createBuilderForModern = await createBuilderGenerator();
        const builder = await createBuilderForModern({
          normalizedConfig: normalizedConfig as any,
          appContext: appContext as any,
          eagerRouteComponentFilesByEntry,
        });

        builder.onBeforeBuild(
          async ({ bundlerConfigs, isFirstCompile, environments, isWatch }) => {
            if (!isFirstCompile) {
              return;
            }
            await generateRoutes(appContext);
            await hooks.onBeforeBuild.call({
              isFirstCompile,
              isWatch,
              environments,
              bundlerConfigs,
            });
            // With `performance.parallelBuild` the server environment is
            // compiled by a worker process. It starts here, after the steps
            // above have prepared the compile inputs, like the compilers of a
            // single-process build.
            startParallelBuild(
              normalizedConfig,
              api.getAppContext(),
              environments,
            );
          },
        );

        builder.onAfterBuild(
          async ({ stats, environments, isFirstCompile, isWatch }) => {
            // With `performance.parallelBuild` the server environment is
            // compiled by a worker process; the build is complete only when
            // it has finished too.
            await waitForParallelBuild();
            await hooks.onAfterBuild.call({
              stats,
              environments,
              isFirstCompile,
              isWatch,
            });
            await emitResolvedConfig(appContext.appDirectory, normalizedConfig);
          },
        );

        builder.onDevCompileDone(
          async ({ isFirstCompile, stats, environments }) => {
            hooks.onDevCompileDone.call({
              isFirstCompile,
              stats,
              environments,
            });

            if (isFirstCompile) {
              printInstructions(hooks, appContext, normalizedConfig);
            }
          },
        );

        builder.onBeforeCreateCompiler(
          async ({ bundlerConfigs, environments }) => {
            // run modernjs framework `beforeCreateCompiler` hook
            await hooks.onBeforeCreateCompiler.call({
              environments,
              bundlerConfigs,
            });
          },
        );

        builder.onAfterCreateCompiler(async ({ compiler, environments }) => {
          // run modernjs framework afterCreateCompiler hooks
          await hooks.onAfterCreateCompiler.call({
            environments,
            compiler,
          });
        });

        builder.onAfterStartDevServer(async ({ port }) => {
          await hooks.onAfterDev.call({ port });
        });

        if (resolvedConfig.builderPlugins) {
          const plugins = await getFlattenedPlugins(
            resolvedConfig.builderPlugins,
          );
          builder.addPlugins(plugins);
        }

        registerParallelBuildCheck(builder);
        api.updateAppContext({ builder });
      }
    });

    api.addWatchFiles(() => {
      return { files: [...pagesDir, ...routesConfigFiles], isPrivate: true };
    });

    api.modifyResolvedConfig((resolved: any) => {
      const appContext = api.getAppContext();
      const config = initialNormalizedConfig(
        resolved as AppNormalizedConfig,
        appContext,
      );
      return config;
    });
  },
});
