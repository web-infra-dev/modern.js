import { createHash } from 'node:crypto';
import path from 'path';
import { SSRDependencyPlugin } from './SSRDependencyPlugin';
import fs from 'fs';
import {
  ModuleFederationPlugin as RspackModuleFederationPlugin,
  TreeShakingSharedPlugin as RspackTreeShakingSharedPlugin,
} from '@module-federation/enhanced/rspack';
import UniverseEntryChunkTrackerPlugin from '@module-federation/node/universe-entry-chunk-tracker-plugin';
import { logger } from '@modern-js/utils';
import { isDev } from './utils';
import {
  updateStatsAndManifest,
  SSRPublicPathPlugin,
  type StatsAssetResource,
} from '@module-federation/rsbuild-plugin/utils';
import {
  ManifestFileName,
  StatsFileName,
  simpleJoinRemoteEntry,
} from '@module-federation/sdk';
import type { moduleFederationPlugin } from '@module-federation/sdk';
import {
  isEdgeWorkerOnlyConfig,
  isWebTarget,
  isWebWorkerTarget,
  skipByTarget,
  resolveInternalPlugin,
  resolveUniversalInternalPlugin,
} from './utils';
import {
  EDGE_SERVICE_ENTRY_NAME,
  EDGE_SERVICE_MANIFEST_SENTINEL,
  injectEdgeServiceManifest,
} from './edgeServiceEntry';

import type { RsbuildPlugin, ModifyRspackConfigFn } from '@rsbuild/core';
import type { FederationCliPlugin } from '../types/cli';
import type { AssetFileNames, InternalModernPluginOptions } from '../types';
import { BridgeSSRPlugin, getBridgeSSRRuntimePlugin } from './BridgeSSRPlugin';
import { createDevHotUpdateCache } from './devManifest';
import {
  DEV_MANIFEST_WAIT_HEADER,
  DEV_MANIFEST_WAIT_TIMEOUT,
  anyAbortSignal,
} from '../ssr-runtime/devManifestWait';
import { createMFSSRLogger } from '../server/ssrLogger';

export function setEnv() {
  process.env['MF_SSR_PRJ'] = 'true';
}

export const CHAIN_MF_PLUGIN_ID = 'plugin-module-federation-server';

function getManifestAssetFileNames(
  manifestOption?: moduleFederationPlugin.ModuleFederationPluginOptions['manifest'],
): AssetFileNames {
  if (!manifestOption) {
    return {
      statsFileName: StatsFileName,
      manifestFileName: ManifestFileName,
    };
  }

  const JSON_EXT = '.json';
  const filePath =
    typeof manifestOption === 'boolean' ? '' : manifestOption.filePath || '';
  const baseFileName =
    typeof manifestOption === 'boolean' ? '' : manifestOption.fileName || '';
  const ensureExt = (name: string) =>
    name.endsWith(JSON_EXT) ? name : `${name}${JSON_EXT}`;
  const withSuffix = (name: string, suffix: string) =>
    name.replace(JSON_EXT, `${suffix}${JSON_EXT}`);
  const manifestFileName = baseFileName
    ? ensureExt(baseFileName)
    : ManifestFileName;
  const statsFileName = baseFileName
    ? withSuffix(manifestFileName, '-stats')
    : StatsFileName;

  return {
    statsFileName: simpleJoinRemoteEntry(filePath, statsFileName),
    manifestFileName: simpleJoinRemoteEntry(filePath, manifestFileName),
  };
}

type ModifyBundlerConfiguration = Parameters<ModifyRspackConfigFn>[0];
type ModifyBundlerUtils = Parameters<ModifyRspackConfigFn>[1];

const STATIC_ASSET_MODULE_TYPES = ['asset', 'asset/resource'] as const;

const preserveStaticAssetPublicPath = (
  config: ModifyBundlerConfiguration,
  publicPath: unknown,
) => {
  if (
    typeof publicPath !== 'string' ||
    publicPath === '' ||
    publicPath === 'auto'
  ) {
    return;
  }
  config.module ||= {};
  const moduleConfig = config.module as {
    generator?: Record<string, Record<string, unknown> | undefined>;
  };
  moduleConfig.generator ||= {};

  for (const moduleType of STATIC_ASSET_MODULE_TYPES) {
    moduleConfig.generator[moduleType] ||= {};
    moduleConfig.generator[moduleType]!.publicPath ??= publicPath;
  }
};

const mfSSRRsbuildPlugin = (
  pluginOptions: Required<InternalModernPluginOptions>,
  hotUpdateCache?: ReturnType<typeof createDevHotUpdateCache>,
): RsbuildPlugin => {
  return {
    name: '@modern-js/plugin-mf-post-config',
    pre: ['@modern-js/builder-plugin-ssr'],
    setup(api) {
      let csrOutputPath = '';
      let ssrOutputPath = '';
      let ssrEnv = '';
      let csrEnv = '';

      if (isDev()) {
        pluginOptions.devManifestReady = false;
        api.onAfterCreateCompiler(({ compiler }) => {
          hotUpdateCache?.attach(compiler);
          pluginOptions.devManifestPublication?.attach(compiler, () => {
            pluginOptions.devManifestReady = false;
          });
        });
        api.onBeforeDevCompile(() => {
          pluginOptions.devManifestReady = false;
        });
        // The server's default compile hook drains and prepares its generation.
        // Publish the merged manifest over HTTP only after that hook completes.
        api.onDevCompileDone({
          order: 'post',
          handler: ({ stats }) => {
            const compiled =
              !stats.hasErrors() &&
              (!pluginOptions.devManifestPublication ||
                pluginOptions.devManifestPublication.isReadyFor(stats));
            pluginOptions.devManifestReady =
              compiled &&
              (pluginOptions.devManifestPublication?.ssrReady ?? true);
            if (compiled && pluginOptions.devManifestPublication) {
              const manifest = JSON.parse(
                fs.readFileSync(
                  path.resolve(
                    pluginOptions.distOutputDir,
                    browserAssetFileNames.manifestFileName,
                  ),
                  'utf8',
                ),
              );
              pluginOptions.devManifestPublication.notifyReady(stats, {
                buildVersion: manifest.metaData.buildInfo.buildVersion,
              });
            }
          },
        });
      }

      const browserAssetFileNames =
        pluginOptions.assetFileNames.browser ||
        getManifestAssetFileNames(pluginOptions.csrConfig?.manifest);
      const nodeAssetFileNames =
        pluginOptions.assetFileNames?.node ||
        getManifestAssetFileNames(pluginOptions.ssrConfig?.manifest);

      const collectAssets = (
        assets: Record<string, { source: () => string | Buffer }>,
        fileNames: { statsFileName: string; manifestFileName: string },
        tag: 'browser' | 'node',
      ): StatsAssetResource | undefined => {
        const statsAsset = assets[fileNames.statsFileName];
        const manifestAsset = assets[fileNames.manifestFileName];

        if (!statsAsset || !manifestAsset) {
          return undefined;
        }

        try {
          const statsRaw = statsAsset.source();
          const manifestRaw = manifestAsset.source();
          const statsContent =
            typeof statsRaw === 'string' ? statsRaw : statsRaw.toString();
          const manifestContent =
            typeof manifestRaw === 'string'
              ? manifestRaw
              : manifestRaw.toString();

          return {
            stats: {
              data: JSON.parse(statsContent),
              filename: fileNames.statsFileName,
            },
            manifest: {
              data: JSON.parse(manifestContent),
              filename: fileNames.manifestFileName,
            },
          };
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          logger.error(`Failed to parse ${tag} manifest assets: ${message}`);
          return undefined;
        }
      };

      api.modifyEnvironmentConfig((config, { name }) => {
        const target = config.output.target;
        if (skipByTarget(target)) {
          return config;
        }
        if (isWebTarget(target)) {
          csrOutputPath = config.output.distPath.root;
          csrEnv = name;
        } else if (isWebWorkerTarget(target)) {
          return config;
        } else {
          ssrOutputPath = config.output.distPath.root;
          ssrEnv = name;
        }
        return config;
      });

      const modifySSRPublicPath = (
        config: ModifyBundlerConfiguration,
        utils: ModifyBundlerUtils,
      ) => {
        if (ssrEnv !== utils.environment.name) {
          return config;
        }
        const userSSRConfig = pluginOptions.userConfig.ssr
          ? typeof pluginOptions.userConfig.ssr === 'object'
            ? pluginOptions.userConfig.ssr
            : {}
          : {};
        if (!userSSRConfig.distOutputDir) {
          return;
        }
        const publicPath = config.output!.publicPath;
        preserveStaticAssetPublicPath(config, publicPath);
        config.output!.publicPath = `${publicPath}${path.relative(csrOutputPath, ssrOutputPath)}/`;
        return config;
      };
      const extractEntryImports = (entryValue: unknown): string[] => {
        if (typeof entryValue === 'string') return [entryValue];
        if (Array.isArray(entryValue)) {
          return entryValue.filter((v): v is string => typeof v === 'string');
        }
        if (
          entryValue &&
          typeof entryValue === 'object' &&
          'import' in entryValue
        ) {
          const imp = (entryValue as { import?: unknown }).import;
          if (typeof imp === 'string') return [imp];
          if (Array.isArray(imp)) {
            return imp.filter((v): v is string => typeof v === 'string');
          }
        }
        return [];
      };
      api.modifyRspackConfig((config, utils) => {
        // For Edge Worker RSC Service Apps, register the static worker service entry
        // under the MF container name (`csrConfig.name`) while keeping its emitted filename
        // as `mf-service-provider.js`. This makes Rspack's RSC ClientPlugin inject all
        // `"use client"` chunks directly into the MF container (`remoteEntry.js`) chunk group
        // so `remoteEntry.js` includes them in its jsonp chunk matcher and shared consumes.
        if (
          utils.target === 'web-worker' &&
          pluginOptions.edgeServiceEntryPath &&
          pluginOptions.rscServiceExposeKeys?.length &&
          pluginOptions.csrConfig?.name
        ) {
          const outName =
            pluginOptions.edgeServiceEntryName || EDGE_SERVICE_ENTRY_NAME;
          const containerEntryName = pluginOptions.csrConfig.name;
          if (
            typeof config.entry === 'object' &&
            config.entry !== null &&
            !Array.isArray(config.entry)
          ) {
            const existingEntry = config.entry[containerEntryName];
            const existingImports = extractEntryImports(existingEntry);
            if (
              existingEntry &&
              existingImports.some(
                imp => imp !== pluginOptions.edgeServiceEntryPath,
              )
            ) {
              throw new Error(
                `Module Federation container name "${containerEntryName}" collides with an existing application entry in Edge Worker RSC mode. Please rename moduleFederation.config.name so it does not overwrite the application SSR entry.`,
              );
            }
            config.entry = {
              ...config.entry,
              [containerEntryName]: {
                import: [pluginOptions.edgeServiceEntryPath],
                filename: `${outName}.js`,
                layer: 'server-side-rendering',
              },
            };
          }
        } else if (
          utils.target === 'node' &&
          pluginOptions.rscServerAnchorPath &&
          pluginOptions.rscServiceExposeKeys?.length &&
          pluginOptions.ssrConfig?.name
        ) {
          // For Node-mode RSC Service Apps, anchor the MF container entry name in
          // `config.entry` with `layer: 'server-side-rendering'` and static imports
          // of all generated server wrappers so Rspack's RSC ServerPlugin traces
          // `"use client"` references and syncs them into ClientPlugin / rscManifest.
          // ContainerPlugin appends ContainerEntryDependency afterwards, preserving
          // `remoteEntry.js`'s `{ get, init }` commonjs-module library exports.
          const containerEntryName = pluginOptions.ssrConfig.name;
          if (
            typeof config.entry === 'object' &&
            config.entry !== null &&
            !Array.isArray(config.entry)
          ) {
            const existingEntry = config.entry[containerEntryName];
            const existingImports = extractEntryImports(existingEntry);
            const mergedImports = existingImports.includes(
              pluginOptions.rscServerAnchorPath,
            )
              ? existingImports
              : [...existingImports, pluginOptions.rscServerAnchorPath];
            const existingObj: Record<string, any> =
              existingEntry &&
              typeof existingEntry === 'object' &&
              !Array.isArray(existingEntry)
                ? (existingEntry as Record<string, any>)
                : {};
            config.entry = {
              ...config.entry,
              [containerEntryName]: {
                ...existingObj,
                import: mergedImports,
                filename:
                  existingObj.filename ||
                  pluginOptions.ssrConfig.filename ||
                  'remoteEntry.js',
                layer: existingObj.layer || 'server-side-rendering',
                library: existingObj.library ?? pluginOptions.ssrConfig.library,
              },
            };
          }
        }
        // Dynamic public paths own their runtime prefix. Identity and publication
        // still participate in the same dev lifecycle as static public paths.
        if (pluginOptions.csrConfig.getPublicPath) return config;
        modifySSRPublicPath(config, utils);
        if (ssrEnv === utils.environment.name) {
          config.plugins ||= [];
          config.plugins.push(new SSRPublicPathPlugin());
        }
        return config;
      });

      api.processAssets(
        { stage: 'report' },
        ({ assets, environment: envContext }) => {
          const envName = envContext.name;

          if (
            pluginOptions.csrConfig?.manifest !== false &&
            csrEnv &&
            envName === csrEnv
          ) {
            const browserAssets = collectAssets(
              assets,
              browserAssetFileNames,
              'browser',
            );
            if (browserAssets) {
              pluginOptions.assetResources.browser = browserAssets;
            }
          }

          if (
            pluginOptions.ssrConfig?.manifest !== false &&
            ssrEnv &&
            envName === ssrEnv
          ) {
            const nodeAssets = collectAssets(
              assets,
              nodeAssetFileNames,
              'node',
            );
            if (nodeAssets) {
              pluginOptions.assetResources.node = nodeAssets;
            }
          }
        },
      );
    },
  };
};

export const moduleFederationSSRPlugin = (
  pluginOptions: Required<InternalModernPluginOptions>,
): FederationCliPlugin => ({
  name: '@modern-js/builtin-module-federation-ssr',
  pre: [
    '@modern-js/plugin-module-federation-config',
    '@modern-js/plugin-module-federation',
  ],
  setup: async api => {
    const modernjsConfig = api.getConfig();
    const enableSSR =
      pluginOptions.userConfig?.ssr ??
      (Boolean(modernjsConfig?.server?.ssr) ||
        Boolean(modernjsConfig?.deploy?.worker?.ssr) ||
        Boolean(modernjsConfig?.server?.rsc));
    const { secondarySharedTreeShaking } = pluginOptions;
    if (!enableSSR) {
      return;
    }

    setEnv();

    api._internalRuntimePlugins(({ entrypoint, plugins }) => {
      if (secondarySharedTreeShaking) {
        return { entrypoint, plugins };
      }
      const { fetchServerQuery } = pluginOptions;
      plugins.push(getBridgeSSRRuntimePlugin(__dirname));
      plugins.push({
        name: 'injectDataFetchFunction',
        path: resolveUniversalInternalPlugin(
          '../ssr-runtime/injectDataFetchFunctionPlugin',
        ),
        config: {
          fetchServerQuery,
        },
      });
      if (
        !isDev() ||
        (typeof pluginOptions.userConfig.ssr === 'object' &&
          pluginOptions.userConfig.ssr.cacheUpdates)
      ) {
        return { entrypoint, plugins };
      }
      plugins.push({
        name: 'mfSSRDev',
        path: resolveUniversalInternalPlugin('../ssr-runtime/devPlugin'),
        config: {},
      });
      return { entrypoint, plugins };
    });

    if (
      pluginOptions.ssrConfig.remotes &&
      !isEdgeWorkerOnlyConfig(modernjsConfig)
    ) {
      api._internalServerPlugins(({ plugins }) => {
        plugins.push({
          name: resolveInternalPlugin('./server/data-fetch-server-plugin'),
          options: {},
        });

        return { plugins };
      });
    }

    api.modifyBundlerChain(chain => {
      const target = chain.get('target');
      if (skipByTarget(target)) {
        return;
      }
      const isWeb = isWebTarget(target);
      const isWorker = isWebWorkerTarget(target);

      if (isWorker) {
        chain
          .plugin('modern-bridge-ssr')
          .use(BridgeSSRPlugin, [api.getAppContext().metaName]);
        if (
          !secondarySharedTreeShaking &&
          pluginOptions.workerConfig &&
          !chain.plugins.has(CHAIN_MF_PLUGIN_ID)
        ) {
          chain
            .plugin(CHAIN_MF_PLUGIN_ID)
            .use(RspackModuleFederationPlugin, [pluginOptions.workerConfig])
            .init((Plugin: typeof RspackModuleFederationPlugin, args) => {
              pluginOptions.workerPlugin = new Plugin(args[0]);
              return pluginOptions.workerPlugin;
            });
        }
        if (
          pluginOptions.edgeServiceEntryPath &&
          !(
            pluginOptions.rscServiceExposeKeys?.length &&
            pluginOptions.csrConfig?.name
          )
        ) {
          const entryName =
            pluginOptions.edgeServiceEntryName || EDGE_SERVICE_ENTRY_NAME;
          chain.entry(entryName).add(pluginOptions.edgeServiceEntryPath);
        }
        return;
      }

      if (!isWeb) {
        chain
          .plugin('modern-bridge-ssr')
          .use(BridgeSSRPlugin, [api.getAppContext().metaName]);
        if (!chain.plugins.has(CHAIN_MF_PLUGIN_ID)) {
          if (secondarySharedTreeShaking) {
            chain
              .plugin(CHAIN_MF_PLUGIN_ID)
              .use(RspackTreeShakingSharedPlugin, [
                {
                  mfConfig: pluginOptions.ssrConfig,
                  secondary: true,
                } as any,
              ]);
          } else {
            chain
              .plugin(CHAIN_MF_PLUGIN_ID)
              .use(RspackModuleFederationPlugin, [pluginOptions.ssrConfig])
              .init((Plugin: typeof RspackModuleFederationPlugin, args) => {
                pluginOptions.nodePlugin = new Plugin(args[0]);
                return pluginOptions.nodePlugin;
              });
          }
        }
      }

      if (!isWeb && !secondarySharedTreeShaking) {
        chain.target('async-node');
        if (isDev()) {
          chain
            .plugin('UniverseEntryChunkTrackerPlugin')
            .use(UniverseEntryChunkTrackerPlugin);
        }
      }

      if (
        !isWeb &&
        typeof pluginOptions.userConfig.ssr === 'object' &&
        pluginOptions.userConfig.ssr.cacheUpdates
      ) {
        chain.plugin('modern-ssr-dependencies').use(SSRDependencyPlugin, [
          {
            name: pluginOptions.ssrConfig.name!,
            remotes: Object.keys(pluginOptions.ssrConfig.remotes || {}),
          },
        ]);
      }

      if (isDev() && isWeb) {
        if (
          typeof pluginOptions.userConfig.ssr === 'object' &&
          pluginOptions.userConfig.ssr.cacheUpdates
        ) {
          chain.module
            .rule('mf-react-refresh-renderers')
            .test(/[/\\]react-refresh[/\\]runtime\.js$/)
            .use('mf-react-refresh-renderers')
            .loader(resolveInternalPlugin('./reactRefreshLoader'));
        }
        chain.externals({
          '@module-federation/node/utils': 'NOT_USED_IN_BROWSER',
        });
      }
    });
    const hotUpdateCache = isDev() ? createDevHotUpdateCache() : undefined;
    const ssrLog = createMFSSRLogger({ mode: 'dev' });
    const serveCachedHotUpdate = (req: any, res: any) => {
      if (
        !hotUpdateCache ||
        (req.method !== 'GET' && req.method !== 'HEAD') ||
        !req.url?.includes('.hot-update.')
      )
        return false;
      const pathname = decodeURIComponent(
        new URL(req.url, 'http://localhost').pathname,
      );
      const hit = hotUpdateCache.get(pathname);
      if (!hit) return false;
      res.statusCode = 200;
      res.setHeader('Content-Type', hit.contentType);
      res.setHeader('Content-Length', String(hit.content.length));
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader(
        'Access-Control-Allow-Methods',
        'GET, POST, PUT, DELETE, PATCH, OPTIONS',
      );
      res.setHeader('Access-Control-Allow-Headers', '*');
      if (req.method === 'HEAD') res.end();
      else res.end(hit.content);
      return true;
    };
    api.config(() => {
      return {
        builderPlugins: [mfSSRRsbuildPlugin(pluginOptions, hotUpdateCache)],
        dev: {
          setupMiddlewares: [
            middlewares => {
              middlewares.unshift(async (req, res, next) => {
                if (!enableSSR) {
                  next();
                  return;
                }
                try {
                  if (serveCachedHotUpdate(req, res)) return;
                  if (
                    req.url?.includes('.json') &&
                    !req.url?.includes('hot-update')
                  ) {
                    const outputRoot = pluginOptions.distOutputDir;
                    const pathname = decodeURIComponent(
                      new URL(req.url, 'http://localhost').pathname,
                    );
                    const filepath = path.resolve(outputRoot, `.${pathname}`);
                    if (
                      !filepath.startsWith(
                        `${path.resolve(outputRoot)}${path.sep}`,
                      )
                    )
                      return next();
                    const manifests = [
                      ...Object.values(
                        pluginOptions.assetFileNames.browser ||
                          getManifestAssetFileNames(
                            pluginOptions.csrConfig.manifest,
                          ),
                      ),
                      ...Object.values(
                        pluginOptions.assetFileNames.node ||
                          getManifestAssetFileNames(
                            pluginOptions.ssrConfig.manifest,
                          ),
                      ),
                    ];
                    if (
                      manifests.some(
                        name => path.resolve(outputRoot, name) === filepath,
                      ) &&
                      !pluginOptions.devManifestReady
                    ) {
                      const waitHeader =
                        req.headers[DEV_MANIFEST_WAIT_HEADER] === '1';
                      let waitedMs: number | undefined;
                      let waitTimedOut = false;
                      if (
                        pluginOptions.devManifestPublication?.ready &&
                        !pluginOptions.devManifestPublication.ssrReady &&
                        pluginOptions.recoverDevSSR
                      ) {
                        try {
                          await pluginOptions.recoverDevSSR();
                        } catch {
                          // Upstream producer may still be unavailable; keep manifest gated.
                        }
                        if (res.destroyed) return;
                      }
                      if (
                        !pluginOptions.devManifestReady &&
                        waitHeader &&
                        pluginOptions.devManifestPublication
                      ) {
                        const waitStarted = Date.now();
                        const disconnected = new AbortController();
                        const cancel = () => disconnected.abort();
                        req.once('aborted', cancel);
                        res.once('close', cancel);
                        if (req.aborted || res.destroyed) cancel();
                        try {
                          await pluginOptions.devManifestPublication.wait(
                            anyAbortSignal([
                              disconnected.signal,
                              AbortSignal.timeout(DEV_MANIFEST_WAIT_TIMEOUT),
                            ]),
                          );
                        } catch {
                          // Timeout and disconnect never expose a stale manifest.
                          if (!disconnected.signal.aborted) waitTimedOut = true;
                        } finally {
                          waitedMs = Date.now() - waitStarted;
                          req.off('aborted', cancel);
                          res.off('close', cancel);
                        }
                        if (res.destroyed) return;
                      }
                      if (!pluginOptions.devManifestReady) {
                        const buildReady = Boolean(
                          pluginOptions.devManifestPublication?.ready,
                        );
                        const ssrReady =
                          pluginOptions.devManifestPublication?.ssrReady;
                        const reason = waitTimedOut
                          ? 'wait-timeout'
                          : buildReady && ssrReady === false
                            ? 'ssr-not-ready'
                            : 'not-ready';
                        ssrLog.manifest503({
                          path: pathname,
                          reason,
                          waitedMs,
                          buildReady,
                          ssrReady,
                          waitHeader,
                        });
                        res.statusCode = 503;
                        res.setHeader('Cache-Control', 'no-store');
                        res.end('Federation build is not ready');
                        return;
                      }
                    } else {
                      ssrLog.clearManifest503();
                    }
                    fs.statSync(filepath);
                    res.setHeader('Cache-Control', 'no-store');
                    res.setHeader('Access-Control-Allow-Origin', '*');
                    res.setHeader(
                      'Access-Control-Allow-Methods',
                      'GET, POST, PUT, DELETE, PATCH, OPTIONS',
                    );
                    res.setHeader('Access-Control-Allow-Headers', '*');
                    fs.createReadStream(filepath).pipe(res);
                  } else {
                    next();
                  }
                } catch (err) {
                  logger.debug(err);
                  next();
                }
              });
              middlewares.push((req, res, next) => {
                try {
                  if (enableSSR && serveCachedHotUpdate(req, res)) return;
                } catch (err) {
                  logger.debug(err);
                }
                next();
              });
            },
          ],
        },
      };
    });
    const writeMergedManifest = async (compilation?: object) => {
      const { distOutputDir, assetResources } = pluginOptions;
      const browserAssets = assetResources.browser;
      const nodeAssets = assetResources.node;

      try {
        if (isDev()) {
          await pluginOptions.waitForServiceRuntimePlugins?.(compilation);
          if (
            pluginOptions.devManifestPublication &&
            (!compilation ||
              !pluginOptions.devManifestPublication.publish(compilation))
          )
            return;
        }
        if (
          distOutputDir &&
          browserAssets &&
          (nodeAssets || pluginOptions.workerDistOutputDir)
        ) {
          if (
            !isDev() &&
            browserAssets.manifest &&
            browserAssets.stats &&
            browserAssets.manifest.data.exposes?.some(
              expose => typeof expose.servicePath === 'string',
            )
          ) {
            // Keep an immutable entry beside the original so auto publicPath and
            // chunk URLs stay valid after an independent Service deployment.
            const entry = browserAssets.manifest.data.metaData.remoteEntry;
            const filename = path.resolve(
              distOutputDir,
              entry.path,
              entry.name,
            );
            const contents = fs.readFileSync(filename);
            const digest = createHash('sha256')
              .update(contents)
              .digest('hex')
              .slice(0, 20);
            const extension = path.extname(entry.name);
            const name = `${entry.name.slice(0, extension ? -extension.length : undefined)}.${digest}${extension}`;
            fs.writeFileSync(
              path.resolve(distOutputDir, entry.path, name),
              contents,
            );
            browserAssets.manifest.data.metaData.remoteEntry = {
              ...entry,
              name,
            };
            browserAssets.stats.data.metaData.remoteEntry = { ...entry, name };
          }
          if (nodeAssets) {
            updateStatsAndManifest(nodeAssets, browserAssets, distOutputDir);
          } else {
            if (browserAssets.manifest) {
              fs.writeFileSync(
                path.resolve(distOutputDir, browserAssets.manifest.filename),
                JSON.stringify(browserAssets.manifest.data, null, 2),
                'utf8',
              );
            }
            if (browserAssets.stats) {
              fs.writeFileSync(
                path.resolve(distOutputDir, browserAssets.stats.filename),
                JSON.stringify(browserAssets.stats.data, null, 2),
                'utf8',
              );
            }
          }
          if (
            pluginOptions.workerDistOutputDir &&
            pluginOptions.edgeServiceEntryName &&
            browserAssets.manifest?.data
          ) {
            const injected = injectEdgeServiceManifest(
              pluginOptions.workerDistOutputDir,
              pluginOptions.edgeServiceEntryName,
              browserAssets.manifest.data,
            );
            if (!injected) {
              throw new Error(
                `[Modern.js Module Federation] Failed to inject finalized manifest into Edge Service provider bundle '${pluginOptions.edgeServiceEntryName}' under '${pluginOptions.workerDistOutputDir}'. Sentinel '${EDGE_SERVICE_MANIFEST_SENTINEL}' was not found in any emitted worker asset.`,
              );
            }
          }
        }
      } catch (err) {
        logger.error(err);
        throw err;
      }
    };

    api.onAfterBuild(async () => {
      await writeMergedManifest();
    });
    api.onDevCompileDone(async ({ stats }) => {
      if (stats.hasErrors()) return;
      await writeMergedManifest(stats);
    });
  },
});

export default moduleFederationSSRPlugin;
