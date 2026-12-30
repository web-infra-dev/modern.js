import path from 'path';
import type {
  AppTools,
  AppToolsNormalizedConfig,
  CliPlugin,
} from '@modern-js/app-tools';
import type { CLIPluginAPI } from '@modern-js/plugin';
import type { Entrypoint } from '@modern-js/types';
import { LOADABLE_STATS_FILE, isUseSSRBundle } from '@modern-js/utils';
import { getResourceStagesBundleId } from '@modern-js/utils/universal';
import type { RsbuildPlugin } from '@rsbuild/core';
import { AutoEventReplayPlugin } from './autoEventReplayPlugin';
import { earlyActionScript } from './earlyActions';
import LoadableBundlerPlugin from './loadable-bundler-plugin';
import { resolveSSRMode } from './mode';

type EventReplaySetting = 'auto' | boolean | { entries: string[] };

const resolveEventReplay = (
  config: AppToolsNormalizedConfig,
): EventReplaySetting => {
  const staged = config.performance?.stagedRendering;
  if (!staged) {
    return false;
  }
  if (staged === true) {
    return 'auto';
  }
  return staged.eventReplay ?? 'auto';
};

/**
 * Check if any entry uses string SSR mode.
 * Returns true if at least one entry uses 'string' SSR mode.
 */
const checkUseStringSSR = (
  config: AppToolsNormalizedConfig,
  appDirectory?: string,
  entrypoints?: Entrypoint[],
): boolean => {
  // If entrypoints are provided, check each entry
  if (entrypoints && entrypoints.length > 0) {
    for (const entrypoint of entrypoints) {
      const ssrMode = resolveSSRMode({
        entry: entrypoint.entryName,
        config,
        appDirectory,
        nestedRoutesEntry: entrypoint.nestedRoutesEntry,
      });
      if (ssrMode === 'string') {
        return true;
      }
    }
    return false;
  }

  return true;
};

const ssrBuilderPlugin = (
  modernAPI: CLIPluginAPI<AppTools>,
  outputModule: boolean,
  exportLoadablePath: string,
): RsbuildPlugin => ({
  name: '@modern-js/builder-plugin-ssr',

  setup(api) {
    api.modifyEnvironmentConfig((config, { name, mergeEnvironmentConfig }) => {
      const isServerEnvironment =
        config.output.target === 'node' || name === 'workerSSR';
      const userConfig = modernAPI.getNormalizedConfig();

      // Maybe we can enable it for node 18 and above, but we can't ensure it in the compilation.
      const ssrEnv =
        userConfig.deploy?.worker?.ssr || userConfig.server?.rsc
          ? 'edge'
          : 'node';

      const appContext = modernAPI.getAppContext();
      const { appDirectory, entrypoints } = appContext;

      const useLoadablePlugin =
        isUseSSRBundle(userConfig) &&
        !isServerEnvironment &&
        checkUseStringSSR(userConfig, appDirectory, entrypoints);

      const useLoadableComponents =
        isUseSSRBundle(userConfig) &&
        checkUseStringSSR(userConfig, appDirectory, entrypoints);

      const useResourceStages = Boolean(
        userConfig.performance?.stagedRendering,
      );

      return mergeEnvironmentConfig(config, {
        source: {
          define: {
            'process.env.MODERN_TARGET': isServerEnvironment
              ? JSON.stringify('node')
              : JSON.stringify('browser'),
            'process.env.MODERN_SSR_ENV': JSON.stringify(ssrEnv),
            'process.env.MODERN_ENABLE_HYDRATION': JSON.stringify(
              isUseSSRBundle(userConfig),
            ),
            'process.env.MODERN_ENABLE_RSC': JSON.stringify(
              Boolean(userConfig.server?.rsc),
            ),
            'process.env.MODERN_RESOURCE_STAGES':
              JSON.stringify(useResourceStages),
            'process.env.MODERN_RESOURCE_STAGES_ID': JSON.stringify(
              getResourceStagesBundleId(
                appContext.packageName || appContext.appDirectory,
              ),
            ),
          },
        },
        output: {
          module: isServerEnvironment && outputModule,
        },
        tools: {
          // A loader can preload a route before SSR renders it. If module
          // initialization throws, subsequent imports must rethrow that error
          // instead of returning the partially initialized module's exports.
          rspack:
            isServerEnvironment && isUseSSRBundle(userConfig)
              ? { output: { strictModuleErrorHandling: true } }
              : undefined,
          bundlerChain:
            useLoadablePlugin || useLoadableComponents
              ? chain => {
                  if (useLoadablePlugin) {
                    chain
                      .plugin('loadable')
                      .use(LoadableBundlerPlugin, [
                        { filename: LOADABLE_STATS_FILE },
                      ]);
                  }
                  if (useLoadableComponents) {
                    // `loadable(stagedImport.<stage>(() => import()))`, with or
                    // without `performance.stagedRendering`: loadable needs the
                    // annotation to render it on the server. Before the SWC
                    // loader, so the loadable SWC plugin sees it.
                    chain.module
                      .rule('loadable-staged-import')
                      .test(/\.[cm]?[jt]sx?$/)
                      .exclude.add(/[\\/]node_modules[\\/]/)
                      .end()
                      .enforce('pre')
                      .use('loadable-staged-import')
                      .loader(
                        require.resolve(
                          `./loadableStagedImport${path.extname(__filename)}`,
                        ),
                      )
                      .options({
                        sources: ['@loadable/component', exportLoadablePath],
                      });
                  }
                }
              : undefined,
          swc: useLoadableComponents
            ? {
                jsc: {
                  experimental: {
                    plugins: [
                      [
                        require.resolve('@swc/plugin-loadable-components'),
                        {
                          signatures: [
                            { name: 'default', from: '@loadable/component' },
                            { name: 'lazy', from: '@loadable/component' },
                            {
                              name: 'default',
                              from: exportLoadablePath,
                            },
                            {
                              name: 'lazy',
                              from: exportLoadablePath,
                            },
                          ],
                        },
                      ],
                    ],
                  },
                },
              }
            : undefined,
        },
      });
    });

    api.modifyBundlerChain((chain, { target, isServer, HtmlPlugin }) => {
      const userConfig = modernAPI.getNormalizedConfig();
      if (
        isServer ||
        target === 'node' ||
        target === 'web-worker' ||
        resolveEventReplay(userConfig) !== 'auto'
      ) {
        return;
      }
      const appContext = modernAPI.getAppContext();
      const { appDirectory, entrypoints } = appContext;
      const entryByName = new Map(
        (entrypoints ?? []).map(ep => [ep.entryName, ep]),
      );
      chain.plugin('auto-event-replay').use(AutoEventReplayPlugin, [
        {
          HtmlBundlerPlugin: HtmlPlugin as any,
          nonce: userConfig.security?.nonce,
          isServerRendered: (entryName: string) =>
            Boolean(
              resolveSSRMode({
                entry: entryName,
                config: userConfig,
                appDirectory,
                nestedRoutesEntry:
                  entryByName.get(entryName)?.nestedRoutesEntry,
              }),
            ),
        },
      ]);
    });
  },
});

export const ssrPlugin = (): CliPlugin<AppTools> => ({
  name: '@modern-js/plugin-ssr',

  required: ['@modern-js/runtime'],

  setup: api => {
    const appContext = api.getAppContext();
    const exportLoadablePath = `@${appContext.metaName}/runtime/loadable`;
    const runtimeUtilsPath = require.resolve('@modern-js/runtime-utils/node');
    const aliasPath = runtimeUtilsPath
      .replace(`${path.sep}cjs${path.sep}`, `${path.sep}esm${path.sep}`)
      .replace(/\.js$/, '.mjs');

    api.modifyHtmlPartials(({ entrypoint, partials }) => {
      const config = api.getNormalizedConfig();
      const enabled = resolveEventReplay(config);
      const entry = entrypoint.entryName;
      if (
        enabled &&
        enabled !== 'auto' &&
        (enabled === true || enabled.entries.includes(entry)) &&
        resolveSSRMode({ entry, config })
      ) {
        partials.head.append(earlyActionScript(config.security?.nonce));
      }
    });
    api.config(() => {
      return {
        builderPlugins: [
          ssrBuilderPlugin(
            api,
            appContext.moduleType === 'module',
            exportLoadablePath,
          ),
        ],
        resolve: {
          alias: {
            // ensure that all packages use the same storage in @modern-js/runtime-utils/node
            '@modern-js/runtime-utils/node$': aliasPath,
          },
        },
      };
    });
  },
});

export default ssrPlugin;
