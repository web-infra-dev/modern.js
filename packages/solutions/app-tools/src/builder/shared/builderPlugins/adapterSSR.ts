import * as path from 'path';
import {
  type Rspack,
  SERVICE_WORKER_ENVIRONMENT_NAME,
  isHtmlDisabled,
} from '@modern-js/builder';
import {
  fs,
  getEntryOptions,
  getServerCombinedModuleFile,
  isStreamSSRConfig,
  isUseRsc,
  isUseSSRBundle,
  logger,
} from '@modern-js/utils';
import { getResourceStagesBundleId } from '@modern-js/utils/universal';
import {
  type RsbuildPlugin,
  type RspackChain,
  mergeRsbuildConfig,
} from '@rsbuild/core';
import type { AppNormalizedConfig } from '../../../types';
import type { AppToolsContext } from '../../../types/plugin';
import { isMainEntry } from '../../../utils/routes';
import {
  HtmlAsyncChunkPlugin,
  ResourceStagesPlugin,
  RouterPlugin,
} from '../bundlerPlugins';
import {
  aggregateEagerRouteComponentFiles,
  planSSRLazyCompilation,
} from '../lazyCompilation';
import {
  matchesPatternList,
  normalizeResourceStages,
  normalizeStagedChecks,
} from '../resourceStages/config';
import type { BuilderOptions } from '../types';

export const builderPluginAdapterSSR = (
  options: BuilderOptions,
): RsbuildPlugin => ({
  name: 'builder-plugin-adapter-modern-ssr',

  setup(api) {
    const { normalizedConfig, appContext, eagerRouteComponentFilesByEntry } =
      options;
    api.modifyRsbuildConfig(config => {
      const merged = mergeRsbuildConfig(config, {
        html: {
          inject: ({ entryName, value }) =>
            isStreamingSSR(normalizedConfig, entryName, appContext)
              ? 'head'
              : value,
        },
        server: {
          // the http-compression can't handler stream http.
          // so we disable compress when user use stream ssr temporarily.
          compress:
            isStreamingSSR(normalizedConfig) || isUseRsc(normalizedConfig)
              ? false
              : undefined,
        },
      });

      // Stream SSR + lazy compilation: route component chunks must compile
      // eagerly, otherwise first-screen chunk/CSS injection has nothing to emit.
      // Only applied when the user actually enabled lazy compilation for a
      // stream SSR project; string SSR / RSC keep their own behavior.
      const lazyCompilation = getSSRLazyCompilation(
        merged.dev?.lazyCompilation,
        normalizedConfig,
        appContext,
        eagerRouteComponentFilesByEntry,
      );
      if (lazyCompilation !== undefined) {
        merged.dev = { ...merged.dev, lazyCompilation };
      }
      return merged;
    });

    api.modifyBundlerChain(
      async (
        chain,
        {
          target,
          isProd,
          HtmlPlugin: HtmlBundlerPlugin,
          isServer,
          environment,
        },
      ) => {
        const builderConfig = environment.config;
        const { normalizedConfig } = options;

        applyRouterPlugin(
          chain,
          'route-plugin',
          options,
          HtmlBundlerPlugin as unknown as typeof Rspack.HtmlRspackPlugin,
        );

        const isServiceWorker =
          environment.name === SERVICE_WORKER_ENVIRONMENT_NAME;

        // Independent SWC macro loader for `stagedComponent()` runs on both
        // server and client environments (fast-path skips untouched files).
        applyStageComponentLoader(
          chain,
          options,
          Boolean(isServer || target === 'node' || isServiceWorker),
        );

        // Nothing is added to the build without `performance.stagedRendering`.
        if (
          normalizedConfig.performance?.stagedRendering &&
          !isHtmlDisabled(builderConfig, target)
        ) {
          applyResourceStagesPlugin(
            chain,
            options,
            HtmlBundlerPlugin as unknown as typeof Rspack.HtmlRspackPlugin,
          );
        }

        if (target === 'node' || isServiceWorker) {
          applyFilterEntriesBySSRConfig({
            isProd,
            chain,
            appNormalizedConfig: normalizedConfig,
          });
        }

        if (isUseSSRBundle(normalizedConfig) || isUseRsc(normalizedConfig)) {
          await applySSRLoaderEntry(chain, options, isServer);
          applySSRDataLoader(chain, options);
        }

        if (!isHtmlDisabled(builderConfig, target)) {
          applyAsyncChunkHtmlPlugin({
            chain,
            modernConfig: options.normalizedConfig,
            appContext,
            HtmlBundlerPlugin,
          });
        }
      },
    );
  },
});

export const isStreamingSSR = (
  userConfig: AppNormalizedConfig,
  entryName?: string,
  appContext?: Pick<AppToolsContext, 'packageName'>,
): boolean => {
  const { server } = userConfig;

  if (entryName !== undefined) {
    return isStreamSSRConfig(
      getEntryOptions(
        entryName,
        isMainEntry(entryName, userConfig.source?.mainEntryName),
        server.ssr,
        server.ssrByEntries,
        appContext?.packageName,
      ),
    );
  }

  if (isStreamSSRConfig(server.ssr)) {
    return true;
  }

  // Application-wide setup still needs the plugin when any entry streams.
  // The HTML hooks decide whether to process each individual entry.
  if (server?.ssrByEntries && typeof server.ssrByEntries === 'object') {
    for (const name of Object.keys(server.ssrByEntries)) {
      if (isStreamSSRConfig(server.ssrByEntries[name])) {
        return true;
      }
    }
  }

  return false;
};

/**
 * When a stream SSR project has lazy compilation enabled, return a
 * `lazyCompilation` value whose `test` forces route components eager (so
 * first-screen chunk/CSS injection works). Returns undefined when it does not
 * apply (not stream SSR, RSC, lazy disabled, or no route components collected),
 * so the caller leaves the config untouched.
 */
function getSSRLazyCompilation(
  current: unknown,
  normalizedConfig: AppNormalizedConfig,
  appContext: AppToolsContext,
  eagerRouteComponentFilesByEntry: BuilderOptions['eagerRouteComponentFilesByEntry'],
): Rspack.LazyCompilationOptions | undefined {
  // Only stream SSR; RSC keeps its own behavior (route-eager alone does not make
  // its flight/server channel safe under lazy compilation).
  if (
    !current ||
    isUseRsc(normalizedConfig) ||
    !isStreamingSSR(normalizedConfig)
  ) {
    return undefined;
  }
  // The route component files were collected (from the FINAL routes) by the
  // router plugin and threaded in explicitly as
  // `BuilderOptions.eagerRouteComponentFilesByEntry` (read FRESH from the app
  // context after `generateEntryCode`), so this plugin reads only the explicit
  // param — no shared-context back-channel. They are forced eager so stream SSR
  // first-screen chunk/CSS injection has the assets it needs at render time.
  const plan = planSSRLazyCompilation(
    current,
    aggregateEagerRouteComponentFiles(eagerRouteComponentFilesByEntry),
  );
  if (!plan.apply) {
    // Unresolved route components → we cannot guarantee they are eager, so we
    // skipped the optimization; warn once per app instead of silently leaving a
    // route lazy.
    if (plan.unresolvedByEntry) {
      warnUnresolvedRouteComponents(
        appContext.appDirectory,
        plan.unresolvedByEntry,
      );
    }
    return undefined;
  }
  return plan.lazyCompilation as Rspack.LazyCompilationOptions;
}

const warnedLazyApps = new Set<string>();

function warnUnresolvedRouteComponents(
  appDirectory: string,
  unresolvedByEntry: Map<string, string[]>,
): void {
  if (warnedLazyApps.has(appDirectory)) {
    return;
  }
  warnedLazyApps.add(appDirectory);
  const detail = Array.from(unresolvedByEntry)
    .map(([entry, comps]) => `${entry}: ${comps.join(', ')}`)
    .join('; ');
  logger.warn(
    `[lazyCompilation] Skipped stream SSR route-eager optimization because some route components could not be resolved to a file (${detail}). Lazy compilation may break first-screen CSS/JS for these routes.`,
  );
}

function applyAsyncChunkHtmlPlugin({
  chain,
  modernConfig,
  appContext,
  HtmlBundlerPlugin,
}: {
  chain: RspackChain;
  modernConfig: AppNormalizedConfig;
  appContext: AppToolsContext;
  HtmlBundlerPlugin: any;
}) {
  if (isStreamingSSR(modernConfig) || isUseRsc(modernConfig)) {
    chain
      .plugin('html-async-chunk')
      .use(HtmlAsyncChunkPlugin, [
        HtmlBundlerPlugin,
        (entryName: string) =>
          isUseRsc(modernConfig) ||
          isStreamingSSR(modernConfig, entryName, appContext),
      ]);
  }
}

function applyRouterPlugin(
  chain: RspackChain,
  pluginName: string,
  options: Readonly<BuilderOptions>,
  HtmlBundlerPlugin: typeof Rspack.HtmlRspackPlugin,
) {
  const { appContext, normalizedConfig } = options;
  const { entrypoints } = appContext;
  const existNestedRoutes = entrypoints.some(
    entrypoint => entrypoint.nestedRoutesEntry,
  );

  const workerSSR = Boolean(normalizedConfig.deploy.worker?.ssr);

  const { enableInlineRouteManifests, disableInlineRouteManifests } =
    normalizedConfig.output;
  const inlineRouteManifests = disableInlineRouteManifests
    ? !disableInlineRouteManifests
    : enableInlineRouteManifests;

  if (existNestedRoutes || workerSSR) {
    chain.plugin(pluginName).use(RouterPlugin, [
      {
        HtmlBundlerPlugin,
        enableInlineRouteManifests: inlineRouteManifests!,
        staticJsDir: normalizedConfig.output?.distPath?.js,
        disableFilenameHash: normalizedConfig.output?.filenameHash === false,
        scriptLoading: normalizedConfig.html?.scriptLoading,
        nonce: normalizedConfig.security?.nonce,
        useRsc: isUseRsc(normalizedConfig),
      },
    ]);
  }
}

function applyStageComponentLoader(
  chain: RspackChain,
  options: Readonly<BuilderOptions>,
  isServer: boolean,
) {
  const { appContext, normalizedConfig } = options;
  const userConfig = normalizedConfig.performance?.stagedRendering;
  const enabled = Boolean(userConfig);
  const config = typeof userConfig === 'object' ? userConfig : {};
  const include = config.include ?? [];
  const normalized = enabled ? normalizeResourceStages(config) : undefined;
  const boundaryCheck = normalized
    ? normalized.boundaryCheck
    : normalizeStagedChecks(false).boundary;
  const knownStages = normalized ? [...normalized.known] : undefined;
  const depExt = process.env.MODERN_LIB_FORMAT === 'esm' ? 'mjs' : 'js';
  chain.module
    .rule('stage-component-macro')
    .test(/\.[cm]?[jt]sx?$/)
    .exclude.add(
      (resource: string) =>
        /[\\/]node_modules[\\/]/.test(resource) &&
        !matchesPatternList(resource, include),
    )
    .end()
    .enforce('pre')
    .use('stage-component-macro')
    .loader(path.join(__dirname, `../loaders/stageComponentLoader.${depExt}`))
    .options({
      isServer,
      appDirectory: appContext.appDirectory,
      boundaryCheck,
      knownStages,
    });
}

function applyResourceStagesPlugin(
  chain: RspackChain,
  options: Readonly<BuilderOptions>,
  HtmlBundlerPlugin: typeof Rspack.HtmlRspackPlugin,
) {
  const { appContext, normalizedConfig } = options;
  const { server, source } = normalizedConfig;
  // Read again from the compilation by the plugin; `tools.rspack` and the
  // Subresource Integrity plugin can still change it.
  const crossOriginLoading = chain.output.get('crossOriginLoading');
  // Adds the declaration key to element stage declarations, so the runtime
  // prefetches their mapped files instead of calling the loader. Same files
  // as the plugin scans: application code, and packages listed in `include`.
  const userConfig = normalizedConfig.performance?.stagedRendering;
  const config = typeof userConfig === 'object' ? userConfig : {};
  const include = config.include ?? [];
  const depExt = process.env.MODERN_LIB_FORMAT === 'esm' ? 'mjs' : 'js';
  chain.module
    .rule('resource-stages-element-key')
    .test(/\.[cm]?[jt]sx?$/)
    .exclude.add(
      (resource: string) =>
        /[\\/]node_modules[\\/]/.test(resource) &&
        !matchesPatternList(resource, include),
    )
    .end()
    .enforce('pre')
    .use('resource-stages-element-key')
    .loader(
      path.join(
        __dirname,
        `../loaders/resourceStagesElementKeyLoader.${depExt}`,
      ),
    )
    .options({ appDirectory: appContext.appDirectory });
  chain.plugin('resource-stages-plugin').use(ResourceStagesPlugin, [
    {
      HtmlBundlerPlugin,
      config,
      appDirectory: appContext.appDirectory,
      distDirectory: appContext.distDirectory,
      srcDirectory: appContext.srcDirectory,
      internalDirectory: appContext.internalDirectory,
      isServerRendered: (entryName: string) =>
        Boolean(
          getEntryOptions(
            entryName,
            isMainEntry(entryName, source?.mainEntryName),
            server?.ssr,
            server?.ssrByEntries,
            appContext.packageName,
          ),
        ),
      isStreaming: (entryName: string) =>
        isStreamingSSR(normalizedConfig, entryName, appContext),
      bundleId: getResourceStagesBundleId(
        appContext.packageName || appContext.appDirectory,
      ),
      staticJsDir: normalizedConfig.output?.distPath?.js,
      disableFilenameHash: normalizedConfig.output?.filenameHash === false,
      nonce: normalizedConfig.security?.nonce,
      crossOriginLoading:
        crossOriginLoading === 'anonymous' ||
        crossOriginLoading === 'use-credentials'
          ? crossOriginLoading
          : undefined,
    },
  ]);
}

function applyFilterEntriesBySSRConfig({
  isProd,
  chain,
  appNormalizedConfig,
}: {
  isProd: boolean;
  chain: RspackChain;
  appNormalizedConfig: AppNormalizedConfig;
}) {
  const { server: serverConfig, output: outputConfig } = appNormalizedConfig;

  const entries = chain.entryPoints.entries();
  // if prod and ssg config is true or function
  if (
    isProd &&
    (outputConfig?.ssg === true || typeof outputConfig?.ssg === 'function')
  ) {
    return;
  }

  if (typeof entries === 'undefined') {
    throw new Error(
      'No entry found, one of src/routes/layout.tsx, src/App.tsx, src/index.tsx is required',
    );
  }

  // if single entry has ssg config
  // `ssg: {}` is not allowed if multi entry
  const entryNames = Object.keys(entries);
  if (isProd && entryNames.length === 1 && outputConfig?.ssg) {
    return;
  }

  // collect all ssg entries
  const ssgEntries: string[] = [];
  if (isProd && outputConfig?.ssgByEntries) {
    const { ssgByEntries } = outputConfig;
    entryNames.forEach(name => {
      if (ssgByEntries[name]) {
        ssgEntries.push(name);
      }
    });
  }

  const { ssr, ssrByEntries } = serverConfig || {};
  entryNames.forEach(name => {
    if (
      !serverConfig?.rsc &&
      !ssgEntries.includes(name) &&
      !name.includes('server-loaders') &&
      ((ssr && ssrByEntries?.[name] === false) ||
        (!ssr && !ssrByEntries?.[name]))
    ) {
      chain.entryPoints.delete(name);
    }
  });
}

async function applySSRLoaderEntry(
  chain: RspackChain,
  optinos: BuilderOptions,
  isServer: boolean,
) {
  const { appContext } = optinos;
  const { internalDirectory } = appContext;
  const { entrypoints } = appContext;

  await Promise.all(
    entrypoints.map(async entrypoint => {
      const { entryName } = entrypoint;
      const serverLoadersFile = getServerCombinedModuleFile(
        internalDirectory,
        entryName,
      );
      // the Rspack is not support virtualModule
      // so we write the combinedModule in filesystem;
      // then we load it from disk;
      if (isServer) {
        // docs: https://nodejs.org/docs/latest-v16.x/api/fs.html#fsexistspath-callback
        // In node.js docs, fs.access() is recommended instead of fs.exists().
        // the one reason is is will occur a race condition, since other processes may change the file's state between the two calls.
        //
        // > Using fs.exists() to check for the existence of a file before calling fs.open(), fs.readFile(), or fs.writeFile() is not recommended.
        // > Doing so introduces a race condition, since other processes may change the file's state between the two calls.
        // > Instead, user code should open/read/write the file directly and handle the error raised if the file does not exist.
        try {
          await fs.access(serverLoadersFile, fs.constants.F_OK);
          // if here is not occur error, it's means the file exists.
          chain.entry(`${entryName}-server-loaders`).add(serverLoadersFile);
        } catch {
          // ignore the error
        }
      }
    }),
  );
}

function applySSRDataLoader(chain: RspackChain, options: BuilderOptions) {
  const { normalizedConfig, appContext } = options;
  const { appDirectory } = appContext;

  const { entriesDir = './src' } = normalizedConfig.source;

  // Both match in Windows and Unix(Linux, Mac)
  // docs: https://github.com/webpack/webpack/issues/2073
  const absolutePath = path
    .resolve(appDirectory, entriesDir)
    .split(path.sep)
    .join('(\\\\|/)');

  const reg = new RegExp(
    `${absolutePath}.*\\.(loader|data|data.client)\\.[t|j]sx?$`,
  );

  chain.module
    .rule('ssr-data-loader')
    .test(reg)
    .use('data-loader')
    // TODO: support ESM
    .loader(require.resolve('@modern-js/plugin-data-loader/loader'))
    .end();
}
