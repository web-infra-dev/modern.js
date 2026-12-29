import fs from 'fs';
import path from 'path';
import {
  isEdgeWorkerOnlyConfig,
  isNativeEsmPackage,
  isWebTarget,
  isWebWorkerTarget,
  skipByTarget,
  resolveInternalPlugin,
  resolveUniversalInternalPlugin,
} from './utils';
import {
  EDGE_SERVICE_ENTRY_NAME,
  getEdgeServiceServerConfig,
  writeEdgeServiceRuntimePlugin,
  writeEdgeBridgeStreamPlugin,
  writeEdgeServiceProviderEntry,
} from './edgeServiceEntry';
import {
  RscContainerRuntimePlugin,
  RscServerRuntimeInitPlugin,
  prepareRscServiceExposes,
} from './rscServiceExposes';
import {
  applyAutoShared,
  collectCustomExposeLayers,
  createNonRscPackageEntryResolver,
  createPackageVersionResolver,
  hasExplicitNonRscReactLayer,
  hasTraditionalSsrExposes,
  resolveSharedRequiredVersions,
  sanitizeRscSharedConfig,
  shouldEnableAutoSharedReact,
  stripServerOnlySharedLayers,
  supportsRspackSharedIssuerLayer,
} from './sharedConfig';
import {
  moduleFederationPlugin,
  encodeName,
  getManifestFileName,
} from '@module-federation/sdk';
import { PluginOptions } from '../types';
import { PLUGIN_IDENTIFIER } from '../constant';
import {
  autoDeleteSplitChunkCacheGroups,
  addDataFetchExposes,
} from '@module-federation/rsbuild-plugin/utils';
import { rspack } from '@rsbuild/core';
import {
  SERVER_BUNDLE_DIRECTORY,
  isUseSSRBundle,
  logger,
} from '@modern-js/utils';
import { isDev } from './utils';
import { markRootExposes } from './rootExposes';
import { SERVICE_INGRESS_PREFIX } from '../servicePath';
import { serviceRemotes } from '../serviceRemotes';
import { configureServiceProvider } from './serviceProvider';
import {
  normalizeServiceOptions,
  serviceProviderBasePaths,
} from '../serviceProvider';
import { configureServiceRuntimePlugins } from './serviceRuntimePlugins';
import { createDevManifestPublication } from './devManifest';
import { createServicePrefetchBootstrapScript } from './servicePrefetchBootstrap';
import {
  resolveDiscoveryOptions,
  writeDiscoveryRuntimePlugin,
  writeEarlyDiscoveryAfterInit,
} from './discovery';
import { attachModernRouteDataAggregators } from './routeDataAggregators';
import {
  resolveExportTarget,
  resolveMfReactPackage,
  resolveRuntimePackageJson,
} from './BridgeSSRPlugin';

import type { InternalModernPluginOptions } from '../types';
import type { Rspack, RspackChain } from '@rsbuild/core';
import type {
  FederationAppConfig as AppUserConfig,
  FederationCliPlugin,
} from '../types/cli';

// Clone containers without dropping function-valued MF options.
export function cloneConfig<T>(value: T): T {
  if (Array.isArray(value)) return value.map(cloneConfig) as T;
  if (
    value &&
    typeof value === 'object' &&
    Object.getPrototypeOf(value) === Object.prototype
  ) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, cloneConfig(item)]),
    ) as T;
  }
  return value;
}

export type ConfigType = Rspack.Configuration;

type RuntimePluginEntry = NonNullable<
  moduleFederationPlugin.ModuleFederationPluginOptions['runtimePlugins']
>[number];

const resolvePackageFile = (
  packageName: string,
  esmRelativePath: string,
  cjsRelativePath: string,
): string => {
  const packageEntry = require.resolve(packageName);
  let packageRoot = path.dirname(packageEntry);
  while (!fs.existsSync(path.join(packageRoot, 'package.json'))) {
    const parentDir = path.dirname(packageRoot);
    if (parentDir === packageRoot) {
      throw new Error(
        `Unable to resolve package root for ${packageName} from ${packageEntry}`,
      );
    }
    packageRoot = parentDir;
  }

  return require.resolve(
    path.join(
      packageRoot,
      process.env.MODERN_LIB_FORMAT === 'esm'
        ? esmRelativePath
        : cjsRelativePath,
    ),
  );
};

const resolveNodeRuntimePlugin = (): string =>
  resolvePackageFile(
    '@module-federation/node',
    'dist/src/runtimePlugin.mjs',
    'dist/src/runtimePlugin.js',
  );

const resolveNodeRecordRemoteHashPlugin = (): string =>
  resolvePackageFile(
    '@module-federation/node',
    'dist/src/recordDynamicRemoteEntryHashPlugin.mjs',
    'dist/src/recordDynamicRemoteEntryHashPlugin.js',
  );

export function setEnv(enableSSR: boolean) {
  if (enableSSR) {
    process.env['MF_SSR_PRJ'] = 'true';
  }
}

export const getMFConfig = async (
  userConfig: PluginOptions,
): Promise<moduleFederationPlugin.ModuleFederationPluginOptions> => {
  const { config, configPath } = userConfig;
  if (config) {
    return config;
  }
  const mfConfigPath = path.resolve(
    configPath || 'module-federation.config.ts',
  );
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { createJiti } = require('jiti');
  const jit = createJiti(mfConfigPath, {
    interopDefault: true,
    moduleCache: false,
  });
  const configModule = await jit.import(mfConfigPath);

  const resolvedConfig = (
    configModule &&
    typeof configModule === 'object' &&
    'default' in configModule
      ? (configModule as { default: unknown }).default
      : configModule
  ) as moduleFederationPlugin.ModuleFederationPluginOptions;

  if (!resolvedConfig.name && userConfig.name) {
    return { ...resolvedConfig, name: userConfig.name };
  }
  return resolvedConfig;
};

const injectRuntimePlugins = (
  runtimePlugin: RuntimePluginEntry,
  runtimePlugins: RuntimePluginEntry[],
): void => {
  const pluginName =
    typeof runtimePlugin === 'string' ? runtimePlugin : runtimePlugin[0];

  const hasPlugin = runtimePlugins.some(existingPlugin => {
    if (typeof existingPlugin === 'string') {
      return existingPlugin === pluginName;
    }

    return existingPlugin[0] === pluginName;
  });

  if (!hasPlugin) {
    runtimePlugins.push(runtimePlugin);
  }
};

const initBaseMFConfig = (
  mfConfig: moduleFederationPlugin.ModuleFederationPluginOptions,
): RuntimePluginEntry[] => {
  mfConfig.bridge ||= {};
  mfConfig.bridge.enableBridgeRouter ??= false;
  if (mfConfig.remoteType === undefined) {
    mfConfig.remoteType = 'script';
  }
  if (!mfConfig.name) {
    throw new Error(`${PLUGIN_IDENTIFIER} mfConfig.name can not be empty!`);
  }
  mfConfig.shareStrategy ??= 'loaded-first';
  return [...(mfConfig.runtimePlugins || [])] as RuntimePluginEntry[];
};

const toEagerWorkerShared = (
  shared: moduleFederationPlugin.Shared | undefined,
): moduleFederationPlugin.Shared | undefined => {
  if (!shared) return shared;
  const toEagerEntry = (cfg: unknown) =>
    typeof cfg === 'string'
      ? { requiredVersion: cfg, eager: true }
      : cfg && typeof cfg === 'object' && !Array.isArray(cfg)
        ? { ...(cfg as Record<string, unknown>), eager: true }
        : cfg;
  if (Array.isArray(shared)) {
    return shared.map(item => {
      if (typeof item === 'string') return { [item]: { eager: true } };
      if (item && typeof item === 'object') {
        return Object.fromEntries(
          Object.entries(item).map(([k, v]) => [k, toEagerEntry(v)]),
        );
      }
      return item;
    }) as moduleFederationPlugin.Shared;
  }
  return Object.fromEntries(
    Object.entries(shared).map(([pkg, cfg]) => [pkg, toEagerEntry(cfg)]),
  ) as moduleFederationPlugin.Shared;
};

export const patchMFConfig = (
  mfConfig: moduleFederationPlugin.ModuleFederationPluginOptions,
  isServer: boolean,
) => {
  addDataFetchExposes(mfConfig.exposes, isServer);
  const runtimePlugins = initBaseMFConfig(mfConfig);

  if (isServer) {
    injectRuntimePlugins(resolveNodeRuntimePlugin(), runtimePlugins);
    injectRuntimePlugins(
      [resolveInternalPlugin('../server/serviceRuntimePlugin'), {}],
      runtimePlugins,
    );
    if (isDev()) {
      injectRuntimePlugins(resolveNodeRecordRemoteHashPlugin(), runtimePlugins);
    }
    mfConfig.library = {
      ...mfConfig.library,
      type: mfConfig.library?.type || 'commonjs-module',
      name: mfConfig.library?.name || mfConfig.name,
    };
  }

  mfConfig.runtimePlugins = runtimePlugins;

  if (!isServer) {
    if (mfConfig.library?.type === 'commonjs-module') {
      mfConfig.library.type = 'global';
    }
    return mfConfig;
  }

  if (mfConfig.experiments?.externalRuntime) {
    mfConfig.experiments = {
      ...mfConfig.experiments,
      externalRuntime: false,
    };
  }
  mfConfig.dts = false;
  mfConfig.dev = false;

  return mfConfig;
};

export const patchWorkerMFConfig = (
  mfConfig: moduleFederationPlugin.ModuleFederationPluginOptions,
  serviceRuntimePath = resolveUniversalInternalPlugin(
    '../server/edgeServiceRuntimePlugin',
  ),
) => {
  const runtimePlugins = initBaseMFConfig(mfConfig);
  injectRuntimePlugins(
    [serviceRuntimePath, { name: mfConfig.name }],
    runtimePlugins,
  );
  mfConfig.runtimePlugins = runtimePlugins;
  delete mfConfig.exposes;
  delete mfConfig.library;
  mfConfig.shared = toEagerWorkerShared(mfConfig.shared);
  mfConfig.manifest = false;
  if (
    mfConfig.experiments?.externalRuntime ||
    mfConfig.experiments?.provideExternalRuntime
  ) {
    mfConfig.experiments = {
      ...mfConfig.experiments,
      ...(mfConfig.experiments.externalRuntime
        ? { externalRuntime: false }
        : {}),
      ...(mfConfig.experiments.provideExternalRuntime
        ? { provideExternalRuntime: false }
        : {}),
    };
  }
  mfConfig.dts = false;
  mfConfig.dev = false;

  return mfConfig;
};

export const setDefaultOptimizationTarget = (
  mfConfig: moduleFederationPlugin.ModuleFederationPluginOptions,
  enableSSR: boolean,
  isServer: boolean,
  autoOptimization = true,
  isWorker = false,
) => {
  if (!autoOptimization) {
    return;
  }

  mfConfig.experiments ||= {};
  mfConfig.experiments.optimization ||= {};
  mfConfig.experiments.optimization.target ??=
    enableSSR && isWorker
      ? 'webworker'
      : enableSSR && isServer
        ? 'node'
        : 'web';
};

function patchIgnoreWarning(chain: RspackChain) {
  const ignoreWarnings = chain.get('ignoreWarnings') || [];
  const ignoredMsgs = [
    'external script',
    'process.env.WS_NO_BUFFER_UTIL',
    `Can't resolve 'utf-8-validate`,
  ];
  ignoreWarnings.push(warning => {
    if (ignoredMsgs.some(msg => warning.message.includes(msg))) {
      return true;
    }
    return false;
  });
  chain.ignoreWarnings(ignoreWarnings);
}

export function addMyTypes2Ignored(
  chain: RspackChain,
  mfConfig: moduleFederationPlugin.ModuleFederationPluginOptions,
) {
  const watchOptions = chain.get(
    'watchOptions',
  ) as Rspack.Configuration['watchOptions'];
  if (!watchOptions || !watchOptions.ignored) {
    chain.watchOptions({
      ignored: /[\\/](?:\.git|node_modules|@mf-types)[\\/]/,
    });
    return;
  }
  const ignored = watchOptions.ignored;
  const DEFAULT_IGNORED_GLOB = '**/@mf-types/**';

  if (Array.isArray(ignored)) {
    if (
      mfConfig.dts !== false &&
      typeof mfConfig.dts === 'object' &&
      typeof mfConfig.dts.consumeTypes === 'object' &&
      mfConfig.dts.consumeTypes.remoteTypesFolder
    ) {
      chain.watchOptions({
        ...watchOptions,
        ignored: ignored.concat(
          `**/${mfConfig.dts.consumeTypes.remoteTypesFolder}/**`,
        ),
      });
    } else {
      chain.watchOptions({
        ...watchOptions,
        ignored: ignored.concat(DEFAULT_IGNORED_GLOB),
      });
    }

    return;
  }

  if (typeof ignored !== 'string') {
    chain.watchOptions({
      ...watchOptions,
      ignored: /[\\/](?:\.git|node_modules|@mf-types)[\\/]/,
    });
    return;
  }

  chain.watchOptions({
    ...watchOptions,
    ignored: [ignored, DEFAULT_IGNORED_GLOB],
  });
}
export function patchBundlerConfig(options: {
  chain: RspackChain;
  isServer: boolean;
  modernjsConfig: AppUserConfig;
  mfConfig: moduleFederationPlugin.ModuleFederationPluginOptions;
  enableSSR: boolean;
  port?: number;
}) {
  const { chain, modernjsConfig, isServer, mfConfig, enableSSR, port } =
    options;

  chain.optimization.delete('runtimeChunk');

  patchIgnoreWarning(chain);

  if (!chain.output.get('chunkLoadingGlobal')) {
    chain.output.chunkLoadingGlobal(`chunk_${mfConfig.name}`);
  }
  if (!chain.output.get('uniqueName')) {
    chain.output.uniqueName(mfConfig.name!);
  }

  const splitChunkConfig = chain.optimization.splitChunks.entries();
  if (!isServer) {
    autoDeleteSplitChunkCacheGroups(mfConfig, splitChunkConfig);
  }

  if (
    !isServer &&
    enableSSR &&
    splitChunkConfig &&
    typeof splitChunkConfig === 'object' &&
    splitChunkConfig.cacheGroups
  ) {
    const previousChunks = splitChunkConfig.chunks;
    splitChunkConfig.chunks = 'async';
    if (previousChunks && previousChunks !== 'async') {
      logger.warn(
        `splitChunks.chunks = "${previousChunks}" is not allowed with stream SSR mode; forcing "async"`,
      );
    }
  }

  if (
    isDev() &&
    port !== undefined &&
    chain.output.get('publicPath') === 'auto'
  ) {
    const publicPath = `http://localhost:${port}/`;
    chain.output.publicPath(publicPath);
  }

  if (isServer && enableSSR) {
    const uniqueName = mfConfig.name || chain.output.get('uniqueName');
    const chunkFileName = chain.output.get('chunkFilename');
    if (
      typeof chunkFileName === 'string' &&
      uniqueName &&
      !chunkFileName.includes(uniqueName)
    ) {
      const suffix = `${encodeName(uniqueName)}-[contenthash].js`;
      chain.output.chunkFilename(chunkFileName.replace('.js', suffix));
    }
  }

  if (
    modernjsConfig.deploy?.microFrontend &&
    Object.keys(mfConfig.exposes || {}).length
  ) {
    logger.info(
      'optimization.usedExports is set to "global" to avoid tree shaking issues in micro frontend mode.',
    );
    chain.optimization.usedExports('global');
  }
}

export const moduleFederationConfigPlugin = (
  userConfig: InternalModernPluginOptions,
): FederationCliPlugin => ({
  name: '@modern-js/builtin-module-federation-config',
  pre: ['@modern-js/plugin-initialize'],
  post: ['@modern-js/plugin-module-federation'],
  setup: async api => {
    const modernjsConfig = api.getConfig();
    const isEdgeWorkerOnly = isEdgeWorkerOnlyConfig(modernjsConfig);
    const isRscEnabled = Boolean(modernjsConfig?.server?.rsc);
    const mfConfig = await getMFConfig(userConfig.originPluginOptions);
    const { appDirectory, internalDirectory, metaName } = api.getAppContext();
    const rawAssetPrefix = modernjsConfig.output?.assetPrefix;
    const provider = normalizeServiceOptions(
      userConfig.originPluginOptions.service,
    );
    const configuredServiceOrigin = provider?.origin;
    let buildRscAssetPrefix: string | undefined;
    if (
      typeof rawAssetPrefix === 'string' &&
      /^[a-z][a-z\d+.-]*:/i.test(rawAssetPrefix)
    ) {
      buildRscAssetPrefix = rawAssetPrefix;
    } else if (configuredServiceOrigin) {
      const pathPart =
        typeof rawAssetPrefix === 'string' &&
        rawAssetPrefix &&
        rawAssetPrefix !== 'auto'
          ? rawAssetPrefix
          : '/';
      buildRscAssetPrefix = new URL(pathPart, `${configuredServiceOrigin}/`)
        .href;
    }
    const defaultIsService = Boolean(
      provider || modernjsConfig.deploy?.worker?.ssr,
    );
    const preparedRscExposes = isRscEnabled
      ? prepareRscServiceExposes({
          exposes: mfConfig.exposes,
          appDirectory,
          internalDirectory,
          metaName,
          containerName: mfConfig.name,
          defaultIsService,
          buildAssetPrefix: buildRscAssetPrefix,
        })
      : undefined;
    if (
      !preparedRscExposes &&
      mfConfig.exposes &&
      Object.keys(mfConfig.exposes).length
    ) {
      mfConfig.exposes = markRootExposes(
        mfConfig.exposes,
        appDirectory,
        metaName,
      );
    }
    const csrConfig = userConfig.csrConfig || cloneConfig(mfConfig);
    const ssrConfig = userConfig.ssrConfig || cloneConfig(mfConfig);
    const workerConfig = userConfig.workerConfig || cloneConfig(mfConfig);
    const resolveVersion = appDirectory
      ? createPackageVersionResolver(appDirectory)
      : undefined;
    const resolveEntry = appDirectory
      ? createNonRscPackageEntryResolver(appDirectory, resolveVersion)
      : undefined;
    csrConfig.shared = stripServerOnlySharedLayers(csrConfig.shared);
    const autoShared = userConfig.originPluginOptions.autoShared ?? false;
    if (shouldEnableAutoSharedReact(autoShared)) {
      for (const cfg of [csrConfig, ssrConfig, workerConfig]) {
        cfg.shared = applyAutoShared(
          cfg.shared,
          autoShared,
          appDirectory,
          resolveVersion,
        );
      }
    } else if (appDirectory && !isRscEnabled) {
      for (const cfg of [csrConfig, ssrConfig, workerConfig]) {
        cfg.shared = resolveSharedRequiredVersions(
          cfg.shared,
          appDirectory,
          resolveVersion,
        );
      }
    }
    const browserServices = Object.fromEntries(
      Object.entries(userConfig.originPluginOptions.serviceBrowser || {}).map(
        ([id, { timeoutMs, direct, credentials, headers }]) => [
          id,
          { timeoutMs, direct, credentials, headers },
        ],
      ),
    );
    const remotes = serviceRemotes(mfConfig.remotes);
    const discovery = resolveDiscoveryOptions(
      userConfig.originPluginOptions.discovery,
      appDirectory,
    );
    const hasConfiguredRemotes = Boolean(
      remotes.length > 0 ||
      (mfConfig.remotes &&
        (Array.isArray(mfConfig.remotes)
          ? mfConfig.remotes.some(item =>
              typeof item === 'string'
                ? Boolean(item)
                : Boolean(item && Object.keys(item).length > 0),
            )
          : Object.keys(mfConfig.remotes).length > 0)),
    );
    const isRscConsumerHost = Boolean(
      hasConfiguredRemotes ||
      Object.keys(browserServices).length > 0 ||
      discovery.enabled,
    );
    const rawSsrShared = ssrConfig.shared;
    const hasNodeSsrEnabled =
      !isEdgeWorkerOnly &&
      Boolean(userConfig.userConfig?.ssr ?? isUseSSRBundle(modernjsConfig));
    const shouldEnableNodeSsrReactSharing = Boolean(
      hasTraditionalSsrExposes(mfConfig.exposes, { defaultIsService }) ||
      (hasNodeSsrEnabled && (hasConfiguredRemotes || discovery.enabled)) ||
      hasExplicitNonRscReactLayer(rawSsrShared),
    );
    let extraSsrIssuerLayers: string[] = [];
    const initialSupportsIssuerLayer = supportsRspackSharedIssuerLayer(
      rspack?.rspackVersion,
    );
    let ssrSupportsIssuerLayer = initialSupportsIssuerLayer;
    if (preparedRscExposes || isRscEnabled) {
      if (preparedRscExposes) {
        csrConfig.exposes = preparedRscExposes.csrExposes;
        ssrConfig.exposes = preparedRscExposes.ssrExposes;
        userConfig.rscServiceExposeKeys = preparedRscExposes.rscExposeKeys;
        userConfig.rscServerAnchorPath = preparedRscExposes.serverAnchorPath;
      }
      extraSsrIssuerLayers = collectCustomExposeLayers(mfConfig.exposes, {
        defaultIsService,
      });
      csrConfig.shared = sanitizeRscSharedConfig(csrConfig.shared, {
        appDirectory,
        reactSharing:
          preparedRscExposes || isRscConsumerHost ? 'paired-client' : 'client',
        resolveVersion,
      });
      ssrConfig.shared = sanitizeRscSharedConfig(rawSsrShared, {
        appDirectory,
        reactSharing:
          shouldEnableNodeSsrReactSharing && initialSupportsIssuerLayer
            ? 'ssr'
            : 'local',
        extraIssuerLayers: extraSsrIssuerLayers,
        resolveVersion,
        resolveEntry,
      });
      workerConfig.shared = sanitizeRscSharedConfig(workerConfig.shared, {
        appDirectory,
        reactSharing: 'local',
        resolveVersion,
      });
    }
    const enableSSR = Boolean(
      userConfig.userConfig?.ssr ??
      userConfig.originPluginOptions.ssr ??
      (Boolean(modernjsConfig?.server?.ssr) ||
        Boolean(modernjsConfig?.deploy?.worker?.ssr) ||
        Boolean(modernjsConfig?.server?.rsc)),
    );
    const enableNodeSsrCacheUpdates = Boolean(
      !isEdgeWorkerOnly &&
      enableSSR &&
      csrConfig.manifest !== false &&
      ssrConfig.manifest !== false &&
      !userConfig.secondarySharedTreeShaking &&
      !isNativeEsmPackage(appDirectory),
    );
    userConfig.enableNodeSsrCacheUpdates = enableNodeSsrCacheUpdates;
    const rawAppCtx = api.getAppContext() as Record<string, unknown>;
    if (rawAppCtx && typeof rawAppCtx === 'object') {
      rawAppCtx.mfReloadableSSR = enableNodeSsrCacheUpdates;
    }

    if (enableSSR && !userConfig.secondarySharedTreeShaking) {
      csrConfig.runtimePlugins ||= [];
      injectRuntimePlugins(
        resolveInternalPlugin('./mfRuntimePlugins/ssr-release'),
        csrConfig.runtimePlugins,
      );
      if (!enableNodeSsrCacheUpdates) {
        for (const serverCfg of [ssrConfig, workerConfig]) {
          serverCfg.runtimePlugins ||= [];
          injectRuntimePlugins(
            resolveInternalPlugin('./mfRuntimePlugins/ssr-consumed'),
            serverCfg.runtimePlugins,
          );
        }
      }
    }

    if (enableNodeSsrCacheUpdates) {
      ssrConfig.runtimePlugins ||= [];
      injectRuntimePlugins(
        resolveInternalPlugin('./mfRuntimePlugins/ssr-ownership'),
        ssrConfig.runtimePlugins,
      );
      if (isDev()) {
        userConfig.devManifestPublication = createDevManifestPublication();
      }
      if (isDev() && csrConfig.dev !== false) {
        csrConfig.dev = {
          ...(typeof csrConfig.dev === 'object' ? csrConfig.dev : {}),
          disableLiveReload: true,
        };
      }
    }
    let hasNodeBuild = false;
    let hasWorkerBuild = false;
    const developmentOrigin = () => {
      if (!isDev()) return undefined;
      const port = api.getAppContext().port ?? modernjsConfig.server?.port;
      if (!port)
        throw Error(
          'The Service provider dev server port has not been resolved.',
        );
      let host = modernjsConfig.dev?.host || 'localhost';
      if (host === '0.0.0.0' || host === '::') host = 'localhost';
      if (host.includes(':') && !host.startsWith('[')) host = `[${host}]`;
      return `${modernjsConfig.dev?.https ? 'https' : 'http'}://${host}:${port}`;
    };
    if (mfConfig.exposes && Object.keys(mfConfig.exposes).length) {
      for (const config of [csrConfig, ssrConfig])
        configureServiceProvider(
          config,
          provider,
          modernjsConfig.server?.baseUrl,
          developmentOrigin,
          () => (hasNodeBuild || hasWorkerBuild) && enableSSR,
          () => hasWorkerBuild && enableSSR,
        );
      if (csrConfig.manifest !== false && !isEdgeWorkerOnly) {
        const serverBundleDir = modernjsConfig.output?.distPath?.server;
        api._internalServerPlugins(({ plugins }) => {
          plugins.push({
            name: resolveInternalPlugin('../server/serviceProviderPlugin'),
            options: {
              manifestFileName: getManifestFileName(csrConfig.manifest)
                .manifestFileName,
              basePaths: serviceProviderBasePaths(
                modernjsConfig.server?.baseUrl,
              ),
              ...(serverBundleDir ? { serverBundleDir } : {}),
            },
          });
          return { plugins };
        });
      }
    }
    if (discovery.enabled) {
      if (discovery.resolverPath) {
        const watched = discovery.resolverPath;
        api.addWatchFiles(() => [watched]);
      }
      api._internalRuntimePlugins(({ entrypoint, plugins }) => {
        const currentAppContext = api.getAppContext();
        const pluginPath = writeDiscoveryRuntimePlugin({
          appDirectory: currentAppContext.appDirectory,
          internalDirectory: currentAppContext.internalDirectory,
          metaName: currentAppContext.metaName,
          resolverPath: discovery.resolverPath,
        });
        plugins.push({
          name: 'mfDiscovery',
          path: pluginPath,
          config: {
            autoRoutes: discovery.autoRoutes,
            ...(discovery.strategy !== undefined
              ? { strategy: discovery.strategy }
              : {}),
            ...(discovery.snapshot !== undefined
              ? { snapshot: discovery.snapshot }
              : {}),
            ...(discovery.idleTimeoutMs !== undefined
              ? { idleTimeoutMs: discovery.idleTimeoutMs }
              : {}),
            ...(discovery.maxDepth !== undefined
              ? { maxDepth: discovery.maxDepth }
              : {}),
            ...(discovery.timeoutMs !== undefined
              ? { timeoutMs: discovery.timeoutMs }
              : {}),
            ...(discovery.strictSid !== undefined
              ? { strictSid: discovery.strictSid }
              : {}),
          },
        });
        return { entrypoint, plugins };
      });
    }
    if (enableNodeSsrCacheUpdates) {
      const application =
        typeof userConfig.originPluginOptions.ssr === 'object'
          ? userConfig.originPluginOptions.ssr.application
          : undefined;
      userConfig.devManifestPublication?.setSSRReady(false);
      api._internalServerPlugins(({ plugins }) => {
        plugins.push({
          name: resolveInternalPlugin('../server/updatePlugin'),
          options: {
            name: ssrConfig.name,
            remotes,
            application,
            ...(isDev() && {
              devCheckPaths: serviceProviderBasePaths(
                modernjsConfig.server?.baseUrl,
              ),
            }),
            ...(userConfig.devManifestPublication && {
              canPrepareSSRResources: (stats: unknown) =>
                userConfig.devManifestPublication!.isReadyFor(stats),
              devBuild: {
                publisher: () => ({
                  name: ssrConfig.name,
                  entry: new URL(
                    getManifestFileName(csrConfig.manifest).manifestFileName,
                    `${developmentOrigin()}/`,
                  ).href,
                }),
                setReady: (ready: boolean) => {
                  userConfig.devManifestPublication!.setSSRReady(ready);
                  userConfig.devManifestReady =
                    ready && userConfig.devManifestPublication!.ready;
                },
                registerRecover: (recover?: () => Promise<void>) => {
                  userConfig.recoverDevSSR = recover;
                },
              },
            }),
          },
        });
        return { plugins };
      });
    }
    const rawServicePrefetch = userConfig.originPluginOptions.servicePrefetch;
    const prefetchOpts =
      typeof rawServicePrefetch === 'object' && rawServicePrefetch !== null
        ? rawServicePrefetch
        : undefined;
    const hasExplicitServicePrefetch =
      rawServicePrefetch === true ||
      Boolean(prefetchOpts && prefetchOpts.enabled !== false);
    const hasExplicitServiceOption = Boolean(
      userConfig.originPluginOptions.service,
    );
    const hasExplicitBrowserServices = Object.keys(browserServices).length > 0;
    const hasConfiguredExposes = Boolean(
      mfConfig.exposes &&
        (Array.isArray(mfConfig.exposes)
          ? mfConfig.exposes.length > 0
          : Object.keys(mfConfig.exposes).length > 0),
    );
    // Client-side Service plugin and CSR <head> prefetch injection ONLY opt in
    // via explicit `moduleFederation.service*` options in modern.config.*.
    // Never couple client injection to the mere presence of `server/modern.server.*`.
    const hasExplicitClientServiceConsumer = Boolean(
      hasExplicitBrowserServices ||
      hasExplicitServicePrefetch ||
      (hasExplicitServiceOption &&
        (remotes.length > 0 || discovery.enabled || !hasConfiguredExposes)),
    );
    const nodeServerConfig = appDirectory
      ? getEdgeServiceServerConfig(appDirectory, metaName)
      : undefined;
    const hasServerServiceConsumer = Boolean(
      hasExplicitClientServiceConsumer || nodeServerConfig,
    );
    if (hasServerServiceConsumer) {
      const runtimePlugins = isEdgeWorkerOnly
        ? undefined
        : configureServiceRuntimePlugins(api, mfConfig.runtimePlugins);
      userConfig.waitForServiceRuntimePlugins = runtimePlugins?.waitForBuild;
      ssrConfig.runtimePlugins ||= [];
      injectRuntimePlugins(
        [
          resolveInternalPlugin('../server/serviceRuntimePlugin'),
          { name: ssrConfig.name },
        ],
        ssrConfig.runtimePlugins,
      );
      if (!isEdgeWorkerOnly) {
        api._internalServerPlugins(({ plugins }) => {
          plugins.push({
            name: resolveInternalPlugin('../server/servicePlugin'),
            options: {
              name: ssrConfig.name,
              remotes,
              allowDynamicRemotes: discovery.enabled,
              runtimePluginsFile: runtimePlugins?.filename,
              waitForRuntimePlugins: runtimePlugins?.waitForBuild,
            },
          });
          return { plugins };
        });
      }
    }
    if (hasExplicitClientServiceConsumer) {
      csrConfig.runtimePlugins ||= [];
      const mfReactPkg = resolveMfReactPackage([appDirectory, __dirname]);
      const browserServicePluginPath =
        resolveExportTarget(
          mfReactPkg.packageDir,
          mfReactPkg.exports['./service/plugin'],
          { allowNode: false },
        ) ?? require.resolve('@module-federation/react/service/plugin');
      injectRuntimePlugins(
        [
          browserServicePluginPath,
          {
            ingressPath: SERVICE_INGRESS_PREFIX,
            services: browserServices,
          },
        ],
        csrConfig.runtimePlugins,
      );
    }
    userConfig.ssrConfig = ssrConfig;
    userConfig.csrConfig = csrConfig;
    userConfig.workerConfig = workerConfig;

    api.modifyBundlerChain((chain, utils) => {
      const target = chain.get('target');
      if (skipByTarget(target)) {
        return;
      }
      preparedRscExposes?.ensureFiles();
      const isWeb = isWebTarget(target);
      const isWorker = isWebWorkerTarget(target);
      if (
        (preparedRscExposes || isRscEnabled) &&
        !isWeb &&
        !isWorker &&
        shouldEnableNodeSsrReactSharing &&
        utils?.rspack?.rspackVersion !== undefined
      ) {
        const supportsIssuerLayer = supportsRspackSharedIssuerLayer(
          utils.rspack.rspackVersion,
        );
        if (supportsIssuerLayer !== ssrSupportsIssuerLayer) {
          ssrSupportsIssuerLayer = supportsIssuerLayer;
          ssrConfig.shared = sanitizeRscSharedConfig(rawSsrShared, {
            appDirectory,
            reactSharing: supportsIssuerLayer ? 'ssr' : 'local',
            extraIssuerLayers: extraSsrIssuerLayers,
            resolveVersion,
            resolveEntry,
          });
        }
      }

      if (isWorker) {
        hasWorkerBuild = true;
        if (isRscEnabled && (remotes.length || discovery.enabled)) {
          chain
            .plugin('modern-mf-rsc-server-runtime-init')
            .use(RscServerRuntimeInitPlugin, [workerConfig.name || 'modern']);
        }
        addMyTypes2Ignored(chain, workerConfig);
        setDefaultOptimizationTarget(
          workerConfig,
          enableSSR,
          false,
          userConfig.originPluginOptions.autoOptimization,
          true,
        );
        const workerApp = api.getAppContext();
        const serverConfig = getEdgeServiceServerConfig(
          workerApp.appDirectory,
          metaName,
        );
        if (
          remotes.length ||
          discovery.enabled ||
          serverConfig ||
          workerConfig.name
        ) {
          userConfig.edgeBridgeStreamPluginPath = writeEdgeBridgeStreamPlugin({
            ...workerApp,
            name: workerConfig.name,
            serverConfig,
            remotes,
            allowDynamicRemotes: discovery.enabled,
          });
        }
        patchWorkerMFConfig(
          workerConfig,
          serverConfig &&
            writeEdgeServiceRuntimePlugin({
              ...workerApp,
              serverConfig,
            }),
        );

        chain.optimization.delete('runtimeChunk');
        patchIgnoreWarning(chain);
        if (!chain.output.get('chunkLoadingGlobal')) {
          chain.output.chunkLoadingGlobal(`chunk_${workerConfig.name}`);
        }
        if (!chain.output.get('uniqueName')) {
          chain.output.uniqueName(workerConfig.name!);
        }
        // Keep Edge Worker bundles self-contained (no importScripts dynamic chunk loading).
        if (chain.output.get('asyncChunks') === undefined) {
          chain.output.set('asyncChunks', false);
        }
        // Preserve node:async_hooks as a runtime external (e.g. Cloudflare Workers nodejs_als).
        const existingExternals = chain.get('externals');
        const edgeAsyncHooksExternal = {
          'node:async_hooks': 'node:async_hooks',
          async_hooks: 'node:async_hooks',
        };
        if (Array.isArray(existingExternals)) {
          chain.externals([...existingExternals, edgeAsyncHooksExternal]);
        } else if (existingExternals) {
          chain.externals([existingExternals, edgeAsyncHooksExternal]);
        } else {
          chain.externals([edgeAsyncHooksExternal]);
        }

        const currentAppContext = api.getAppContext();
        userConfig.workerDistOutputDir =
          chain.output.get('path') ||
          path.resolve(
            currentAppContext.distDirectory ||
              path.join(currentAppContext.appDirectory, 'dist'),
            modernjsConfig.output?.distPath?.worker || 'worker',
          );

        const workerExposes = ssrConfig.exposes || mfConfig.exposes;
        const hasExposes = Boolean(
          workerExposes &&
          (Array.isArray(workerExposes)
            ? workerExposes.length > 0
            : Object.keys(workerExposes).length > 0),
        );
        if (enableSSR && hasExposes && workerExposes) {
          userConfig.edgeServiceEntryPath = writeEdgeServiceProviderEntry({
            appDirectory: currentAppContext.appDirectory,
            internalDirectory: currentAppContext.internalDirectory,
            cliDirectory: __dirname,
            exposes: workerExposes,
            basePaths: serviceProviderBasePaths(modernjsConfig.server?.baseUrl),
            manifestFileName: getManifestFileName(csrConfig.manifest)
              .manifestFileName,
            metaName,
          });
          userConfig.edgeServiceEntryName = EDGE_SERVICE_ENTRY_NAME;
        }
        return;
      }

      if (!isWeb) {
        hasNodeBuild = true;
        if (isRscEnabled && (remotes.length || discovery.enabled)) {
          chain
            .plugin('modern-mf-rsc-server-runtime-init')
            .use(RscServerRuntimeInitPlugin, [ssrConfig.name || 'modern']);
        }
      }
      addMyTypes2Ignored(chain, !isWeb ? ssrConfig : csrConfig);

      const explicitWebExposeKeys =
        isWeb &&
        csrConfig.exposes &&
        typeof csrConfig.exposes === 'object' &&
        !Array.isArray(csrConfig.exposes)
          ? new Set(Object.keys(csrConfig.exposes))
          : undefined;
      const targetMFConfig = !isWeb ? ssrConfig : csrConfig;
      if (isWeb) {
        const currentAppContext = api.getAppContext();
        if (!enableSSR) {
          const isEarlyRuntimeObject = (
            value: unknown,
          ): value is moduleFederationPlugin.EarlyRuntimeOptions =>
            typeof value === 'object' && value !== null;

          const userEarlyRuntime = userConfig.originPluginOptions.earlyRuntime;
          const csrEarlyRuntime = csrConfig.earlyRuntime;
          if (userEarlyRuntime === false || csrEarlyRuntime === false) {
            csrConfig.earlyRuntime = false;
          } else {
            const baseObj =
              isEarlyRuntimeObject(csrEarlyRuntime) ||
              isEarlyRuntimeObject(userEarlyRuntime)
                ? {
                    ...(isEarlyRuntimeObject(csrEarlyRuntime)
                      ? csrEarlyRuntime
                      : {}),
                    ...(isEarlyRuntimeObject(userEarlyRuntime)
                      ? userEarlyRuntime
                      : {}),
                  }
                : undefined;
            let resolved:
              | boolean
              | string
              | moduleFederationPlugin.EarlyRuntimeOptions
              | undefined;
            if (baseObj) {
              resolved =
                typeof userEarlyRuntime === 'string'
                  ? { ...baseObj, afterInit: userEarlyRuntime }
                  : !baseObj.afterInit && typeof csrEarlyRuntime === 'string'
                    ? { ...baseObj, afterInit: csrEarlyRuntime }
                    : baseObj;
            } else if (typeof userEarlyRuntime === 'string') {
              resolved = userEarlyRuntime;
            } else if (typeof csrEarlyRuntime === 'string') {
              resolved = csrEarlyRuntime;
            } else if (userEarlyRuntime === true || csrEarlyRuntime === true) {
              resolved = true;
            }

            const hasExplicitAfterInit =
              typeof resolved === 'string' ||
              (isEarlyRuntimeObject(resolved) && Boolean(resolved.afterInit));

            if (
              !hasExplicitAfterInit &&
              discovery.enabled &&
              discovery.prefetch !== false
            ) {
              const rawBaseUrl = modernjsConfig.server?.baseUrl;
              const routerBasename =
                (typeof rawServicePrefetch === 'object' &&
                rawServicePrefetch !== null
                  ? rawServicePrefetch.routerBasename
                  : undefined) ||
                (typeof rawBaseUrl === 'string' || Array.isArray(rawBaseUrl)
                  ? rawBaseUrl
                  : '/');
              const afterInit = writeEarlyDiscoveryAfterInit({
                appDirectory: currentAppContext.appDirectory,
                internalDirectory: currentAppContext.internalDirectory,
                resolverPath: discovery.resolverPath,
                routerBasename,
              });
              csrConfig.earlyRuntime = isEarlyRuntimeObject(resolved)
                ? { ...resolved, afterInit }
                : { afterInit };
            } else if (resolved !== undefined) {
              csrConfig.earlyRuntime = resolved;
            }
          }
        }
      }
      setDefaultOptimizationTarget(
        targetMFConfig,
        enableSSR,
        !isWeb,
        userConfig.originPluginOptions.autoOptimization,
      );
      patchMFConfig(targetMFConfig, !isWeb);
      if (isWeb && !preparedRscExposes) {
        const currentAppContext = api.getAppContext();
        attachModernRouteDataAggregators({
          appDirectory: currentAppContext.appDirectory,
          internalDirectory: currentAppContext.internalDirectory,
          metaName: currentAppContext.metaName,
          entrypoints: currentAppContext.entrypoints,
          exposes: csrConfig.exposes,
          explicitExposeKeys: explicitWebExposeKeys,
        });
      }

      if (
        modernjsConfig.source?.enableAsyncEntry !== true &&
        targetMFConfig.experiments?.asyncStartup !== false
      ) {
        targetMFConfig.experiments ||= {};
        targetMFConfig.experiments.asyncStartup = true;
      }

      patchBundlerConfig({
        chain,
        isServer: !isWeb,
        modernjsConfig,
        mfConfig,
        enableSSR,
        port: api.getAppContext().port ?? modernjsConfig.server?.port,
      });

      if (isWeb) {
        if (userConfig.rscServiceExposeKeys?.length && csrConfig.name) {
          chain
            .plugin('modern-mf-rsc-container-runtime')
            .use(RscContainerRuntimePlugin, [csrConfig.name]);
        }
        userConfig.distOutputDir =
          chain.output.get('path') || api.getAppContext().distDirectory;
      } else if (enableSSR) {
        userConfig.userConfig ||= {};
        userConfig.userConfig.ssr ||= {};
        if (userConfig.userConfig.ssr === true) {
          userConfig.userConfig.ssr = {};
        }
        userConfig.userConfig.ssr.distOutputDir =
          chain.output.get('path') ||
          path.resolve(
            api.getAppContext().distDirectory,
            modernjsConfig.output?.distPath?.server || SERVER_BUNDLE_DIRECTORY,
          );
      }
    });
    api.config(() => {
      const devServerConfig = modernjsConfig.tools?.devServer;
      const corsWarnMsgs = [
        'View https://module-federation.io/guide/troubleshooting/other.html#cors-warn for more details.',
      ];
      if (
        typeof devServerConfig !== 'object' ||
        !('headers' in devServerConfig)
      ) {
        corsWarnMsgs.unshift(
          'Detect devServer.headers is empty, mf modern plugin will add default cors header: devServer.headers["Access-Control-Allow-Headers"] = "*". It is recommended to specify an allowlist of trusted origins instead.',
        );
      }

      const exposes = userConfig.csrConfig?.exposes;
      const hasExposes =
        exposes && Array.isArray(exposes)
          ? exposes.length > 0
          : Object.keys(exposes ?? {}).length > 0;
      const lazyCompilationDisabledByPlugin =
        hasExposes && modernjsConfig?.dev?.lazyCompilation !== false;

      if (corsWarnMsgs.length > 1 && hasExposes) {
        logger.warn(corsWarnMsgs.join('\n'));
      }
      if (lazyCompilationDisabledByPlugin) {
        logger.warn(
          'Detected exposes in the Module Federation config. The Modern.js v3 Module Federation plugin will set dev.lazyCompilation to false for producer apps.',
        );
      }

      const corsHeaders = hasExposes
        ? {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods':
              'GET, POST, PUT, DELETE, PATCH, OPTIONS',
            'Access-Control-Allow-Headers': '*',
          }
        : undefined;

      const currentMetaName = api.getAppContext().metaName;
      let hasMetaRuntimeMf = currentMetaName === 'modern-js';
      if (!hasMetaRuntimeMf) {
        try {
          require.resolve(`@${currentMetaName}/runtime/package.json`, {
            paths: [appDirectory],
          });
          hasMetaRuntimeMf = true;
        } catch {
          hasMetaRuntimeMf = false;
        }
      }
      let fallbackRuntimeAliases: Record<string, string> | undefined;
      if (!hasMetaRuntimeMf) {
        const modernRuntimePkg = resolveRuntimePackageJson(
          appDirectory,
          'modern-js',
        );
        const resolveClientSubpath = (subpath: string): string => {
          const fallbackSpecifier = `@modern-js/runtime/${subpath}`;
          if (!modernRuntimePkg?.exports) return fallbackSpecifier;
          try {
            return (
              resolveExportTarget(
                modernRuntimePkg.packageDir,
                modernRuntimePkg.exports[`./${subpath}`],
                { allowNode: false },
              ) ?? fallbackSpecifier
            );
          } catch {
            return fallbackSpecifier;
          }
        };
        fallbackRuntimeAliases = {
          [`@${currentMetaName}/runtime/mf$`]: resolveClientSubpath('mf'),
          [`@${currentMetaName}/runtime/mf/server$`]:
            resolveClientSubpath('mf/server'),
          [`@${currentMetaName}/runtime/mf/discovery$`]:
            resolveClientSubpath('mf/discovery'),
          [`@${currentMetaName}/runtime/mf/provider$`]:
            resolveClientSubpath('mf/provider'),
          [`@${currentMetaName}/runtime/mf/provider/server$`]:
            resolveClientSubpath('mf/provider/server'),
          [`@${currentMetaName}/runtime/mf/update$`]:
            resolveClientSubpath('mf/update'),
          [`@${currentMetaName}/runtime/internal/mf/discovery$`]:
            resolveClientSubpath('internal/mf/discovery'),
          [`@${currentMetaName}/runtime/internal/mf/discovery/server$`]:
            resolveClientSubpath('internal/mf/discovery/server'),
          [`@${currentMetaName}/runtime/internal/mf/provider$`]:
            resolveClientSubpath('internal/mf/provider'),
          [`@${currentMetaName}/runtime/internal/mf/provider/server$`]:
            resolveClientSubpath('internal/mf/provider/server'),
          [`@${currentMetaName}/runtime/data-loader$`]:
            resolveClientSubpath('data-loader'),
        };
      }

      const shouldInjectServicePrefetch =
        !enableSSR &&
        rawServicePrefetch !== false &&
        prefetchOpts?.enabled !== false &&
        hasExplicitClientServiceConsumer;
      const servicePrefetchTag = shouldInjectServicePrefetch
        ? {
            tag: 'script',
            head: true,
            append: true,
            attrs: { 'data-mf-service-prefetch': '' },
            children: createServicePrefetchBootstrapScript({
              ingressPath: SERVICE_INGRESS_PREFIX,
              ...(prefetchOpts?.ttlMs !== undefined
                ? { ttlMs: prefetchOpts.ttlMs }
                : {}),
              ...(prefetchOpts?.routerBasename !== undefined
                ? { routerBasename: prefetchOpts.routerBasename }
                : {}),
              remotes: remotes.map(remote => ({
                name: remote.name,
                ...(remote.alias ? { alias: remote.alias } : {}),
              })),
              services: browserServices,
              routes: prefetchOpts?.routes || [],
            }),
          }
        : undefined;

      return {
        ...(fallbackRuntimeAliases
          ? {
              resolve: {
                alias: fallbackRuntimeAliases,
              },
            }
          : {}),
        ...(servicePrefetchTag
          ? {
              html: {
                tags: [servicePrefetchTag],
              },
            }
          : {}),
        tools: {
          devServer: {
            headers: corsHeaders,
          },
        },
        source: {
          enableAsyncEntry: modernjsConfig.source?.enableAsyncEntry ?? true,
        },
        dev: {
          assetPrefix: modernjsConfig?.dev?.assetPrefix
            ? modernjsConfig.dev.assetPrefix
            : 'auto',
          lazyCompilation: hasExposes
            ? false
            : modernjsConfig?.dev?.lazyCompilation,
        },
      };
    });
  },
});

export default moduleFederationConfigPlugin;

export { isEdgeWorkerOnlyConfig, isWebTarget, isWebWorkerTarget, skipByTarget };
