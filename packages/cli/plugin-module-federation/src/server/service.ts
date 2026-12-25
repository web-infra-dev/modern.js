import {
  collectSSRRuntimeGraph,
  isSSRRuntimeReferenced,
  getSSRRemoteSnapshot,
} from './ssrRuntimeGraph';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import nodeRuntimePlugin from '@module-federation/node/runtimePlugin';
import { destroyNodeInstance } from '@module-federation/node/lifecycle';
import {
  createInstance,
  ModuleFederation,
  helpers,
} from '@module-federation/enhanced/runtime';
import { generateSnapshotFromManifest } from '@module-federation/sdk';
import {
  createBridgeServiceHandler,
  type BridgeServiceAuthorizeOutcome,
  type BridgeServiceAuthorizeResult,
  type BridgeServiceCacheOptions,
  type BridgeServiceHandlerOptions,
  type BridgeServiceRequestContext,
  type BridgeServices,
} from '@module-federation/bridge-react/service-node';
import {
  normalizeBridgeSSR,
  type BridgeProviderInstance,
} from '@module-federation/bridge-react/ssr';
import { createBridgeServiceProxyHandler } from '@module-federation/bridge-react/service';
import { SERVICE_INGRESS_PREFIX } from '../servicePath';
import type { ServiceConsumerServerOptions } from './serviceServerConfig';
import type { Manifest } from '@module-federation/sdk';
import type { SSRRequestWork } from '@modern-js/server-core/node';
import ssrOwnership from '../cli/mfRuntimePlugins/ssr-ownership';
import { createSSRUpdateSnapshotPlugin } from './ssrUpdateCandidates';
import {
  currentSSRUpdateOwner,
  getSSRUpdateOwner,
  runWithSSRRemoteLoad,
  runWithSSRUpdateOwner,
} from './ssrUpdateOwner';
import { debugMFSSR, isMFSSRDebugEnabled } from './ssrLogger';
import {
  attachProducerRscAssetPrefix,
  composeProducerServiceRenderResult,
  mergeEffectiveServiceRemotes,
  trackServiceIngressResponse,
  resolveServiceAssetPrefix,
  resolveServiceExposeStylesheets,
} from './edgeService';
import type { ServiceProviderForwardHeaders } from '../serviceProvider';
import { createLocalBundlesRuntimePlugin } from './localBundles';

const RUNTIME_ASYNC_LOCAL_STORAGE_SYMBOL = Symbol.for(
  'modern-js.runtime-utils.async-local-storage',
);
const discoveryAbortStorage = new AsyncLocalStorage<AbortSignal>();

function createDiscoveryAbortPlugin(
  getSignal: (remoteName?: string) => AbortSignal | undefined,
  hasUserFetchPlugin: boolean,
): ModuleFederationRuntimePlugin {
  return {
    name: 'modern-service-discovery-abort',
    fetch(url, config, remoteInfo) {
      const signal = getSignal(remoteInfo?.name);
      if (!signal) return undefined;
      const init: RequestInit = config ? { ...config } : {};
      if (!init.signal) {
        init.signal = signal;
        if (config && !config.signal) {
          config.signal = signal;
        }
      }
      if (!hasUserFetchPlugin) {
        return fetch(url, init);
      }
      return undefined;
    },
  };
}

function getServiceRequestAsyncStorage(): AsyncLocalStorage<
  Record<string, unknown>
> {
  const globalStore = globalThis as Record<symbol, unknown>;
  let instance = globalStore[RUNTIME_ASYNC_LOCAL_STORAGE_SYMBOL] as
    AsyncLocalStorage<Record<string, unknown>> | undefined;
  if (!instance) {
    instance = new AsyncLocalStorage();
    globalStore[RUNTIME_ASYNC_LOCAL_STORAGE_SYMBOL] = instance;
  }
  return instance;
}

function runWithServiceRequestStorage<T>(
  info: {
    url: string;
    headers?: Record<string, string>;
    signal: AbortSignal;
    work?: SSRRequestWork;
  },
  fn: () => Promise<T>,
): Promise<T> {
  const als = getServiceRequestAsyncStorage();
  const request = new Request(info.url, {
    headers: info.headers,
    signal: info.signal,
  });
  const headers: Record<string, string> = {};
  request.headers.forEach((value, key) => {
    headers[key] = value;
  });
  const noop = () => {};
  return als.run(
    {
      request,
      headers,
      work: info.work,
      monitors: {
        error: noop,
        warn: noop,
        info: noop,
        debug: noop,
        trace: noop,
        push: noop,
        timing: noop,
        counter: noop,
      },
    },
    fn,
  );
}

export interface BridgeServiceMiddlewareOptions {
  ownerId?: string;
  path: string;
  manifest: string | { url: string; data: Manifest };
  module: string;
  /** Local build output directory for direct-from-disk loading of this producer's own SSR bundles. */
  distDirectory?: string;
  /** Server bundle subdirectory relative to `distDirectory` (defaults to `'bundles'`). */
  serverBundleDir?: string;
  /** Prefer local disk reads for this producer's own SSR bundles when `distDirectory` is set. @default true */
  localBundles?: boolean;
  cache?: BridgeServiceCacheOptions;
  cors?: boolean | string | string[];
  /** Allowlist of outer HTTP headers to merge into `BridgeSSRRequest.headers` before caching/rendering. */
  forwardHeaders?: ServiceProviderForwardHeaders;
  onError?: (error: Error) => void;
  authorize?: BridgeServiceHandlerOptions['authorize'];
}
type Context = {
  req: { raw: Request };
  get(name: 'ssrWork'): SSRRequestWork | undefined;
};

/** This runtime is producer-only: it loads the real Node application, with no
 * Service short-circuit plugin. The consumer runtime remains independent. */
function deployment(
  manifest: BridgeServiceMiddlewareOptions['manifest'],
  module: string,
  localBundleOptions?: {
    distDirectory?: string;
    serverBundleDir?: string;
    localBundles?: boolean;
  },
) {
  const manifestUrl = typeof manifest === 'string' ? manifest : manifest.url;
  // Independent middleware instances may expose the same remote under several
  // routes. Shared ownership follows the consumer name, not the remote name.
  const owner = randomUUID();
  // A scoped MF name includes one leading slash. Use the final module separator
  // resolved against the manifest's name instead of guessing an expose path.
  let runtime: ReturnType<typeof createInstance> | undefined;
  let match: Awaited<
    ReturnType<
      NonNullable<typeof runtime>['remoteHandler']['getRemoteModuleAndOptions']
    >
  >['remoteMatchInfo'];
  let prepared: Promise<void> | undefined;
  const prepare = () =>
    (prepared ||= (async () => {
      let data: Manifest;
      if (typeof manifest === 'string') {
        const response = await fetch(manifest);
        if (!response.ok)
          throw Error(`Service manifest returned HTTP ${response.status}`);
        data = await response.json();
      } else data = manifest.data;
      const name = data.name;
      if (
        typeof name !== 'string' ||
        (module !== name && !module.startsWith(`${name}/`))
      )
        throw Error('Service module must belong to its configured manifest.');
      const localBundlesPlugin =
        localBundleOptions?.distDirectory &&
        localBundleOptions.localBundles !== false
          ? [
              createLocalBundlesRuntimePlugin({
                name,
                distDirectory: localBundleOptions.distDirectory,
                serverBundleDir: localBundleOptions.serverBundleDir,
                manifest: data,
                manifestUrl,
              }),
            ]
          : [];
      runtime = runWithSSRRemoteLoad(() =>
        createInstance({
          name: `modern_service_${name}_${owner}`,
          remotes: [{ name, entry: manifestUrl }],
          // The producer's local build snapshot takes precedence over snapshots
          // retained by other runtimes, including after a development rebuild.
          plugins: [
            nodeRuntimePlugin(),
            ssrOwnership(),
            ...localBundlesPlugin,
            ...(typeof manifest === 'string'
              ? []
              : [
                  {
                    name: 'modern-service-local-snapshot',
                    loadSnapshot(args) {
                      if (args.moduleInfo.name !== name) return args;
                      const snapshot = generateSnapshotFromManifest(data, {
                        version: manifestUrl,
                      });
                      // Modern resource prefixes are independent of server.baseUrl.
                      // Resolve each relative prefix from the producer origin, not
                      // from another asset prefix or the manifest's directory.
                      // Absolute CDN prefixes and SDK-resolved `auto` stay intact.
                      const assetOrigin = `${new URL(data.metaData.serviceBaseUrl!).origin}/`;
                      if ('publicPath' in snapshot) {
                        snapshot.publicPath = resolveServiceAssetPrefix(
                          snapshot.publicPath,
                          assetOrigin,
                        );
                        if (typeof snapshot.ssrPublicPath === 'string')
                          snapshot.ssrPublicPath = resolveServiceAssetPrefix(
                            snapshot.ssrPublicPath,
                            assetOrigin,
                          );
                      }
                      return {
                        ...args,
                        remoteSnapshot: snapshot,
                      };
                    },
                  } satisfies ModuleFederationRuntimePlugin,
                ]),
          ],
          shared: {},
          shareStrategy: 'loaded-first',
        }),
      );
      currentSSRUpdateOwner()?.serviceInstances.add(runtime);
      match = (
        await runtime.remoteHandler.getRemoteModuleAndOptions({ id: module })
      ).remoteMatchInfo;
      const snapshot = match.remoteSnapshot;
      const metadata =
        snapshot && 'modules' in snapshot
          ? snapshot.modules.find(
              item =>
                item.modulePath === match.expose ||
                item.moduleName === match.expose.replace(/^\.\//, ''),
            )
          : undefined;
      if (
        !metadata?.servicePath ||
        !snapshot ||
        !('serviceBaseUrl' in snapshot) ||
        !snapshot.serviceBaseUrl ||
        metadata.render !== 'bridge'
      )
        throw Error(
          'Service deployment requires a Bridge application expose with servicePath and serviceBaseUrl.',
        );
    })().catch(async error => {
      try {
        if (runtime) await destroyNodeInstance(runtime);
      } catch (disposalError) {
        // Keep this runtime and the rejected preparation reachable for dispose()
        // to retry. A new preparation must not overwrite an uncleared owner.
        throw new AggregateError(
          [error, disposalError],
          'Service preparation and runtime cleanup failed.',
        );
      }
      runtime = undefined;
      prepared = undefined;
      throw error;
    }));
  return {
    async dispose() {
      await prepared?.catch(() => {});
      if (runtime) {
        const graph = collectSSRRuntimeGraph([runtime], {
          includeRetained: true,
        });
        await destroyNodeInstance(runtime);
        for (const instance of graph) {
          if (instance === runtime) continue;
          if (isSSRRuntimeReferenced(instance, graph)) graph.delete(instance);
          else await destroyNodeInstance(instance);
        }
      }
      runtime = undefined;
      prepared = undefined;
    },
    async buildVersion() {
      await prepare();
      const version = match.remoteSnapshot?.buildVersion;
      if (!version) throw Error('Service manifest has no build identity.');
      return version;
    },
    async render(
      info: Parameters<NonNullable<BridgeProviderInstance['renderStream']>>[0],
    ) {
      await prepare();
      const remote = await runWithSSRRemoteLoad(() =>
        runtime!.loadRemote<{
          default: () => BridgeProviderInstance;
        }>(module),
      );
      info.signal.throwIfAborted();
      const provider = remote?.default();
      if (!provider?.renderStream)
        throw Error('Service application has no Node renderStream provider.');
      const snapshot = match.remoteSnapshot;
      const stylesheets = resolveServiceExposeStylesheets(
        snapshot,
        match.expose,
      );
      const dependencies = () =>
        [...collectSSRRuntimeGraph([runtime!])].flatMap(consumer =>
          [...consumer.moduleCache.values()].flatMap(loaded => {
            const info = loaded.remoteInfo;
            if (info.name === match.remote.name) return [];
            const selected = getSSRRemoteSnapshot(consumer, info.name);
            return selected &&
              'remoteEntry' in selected &&
              'modules' in selected &&
              'buildVersion' in selected
              ? [{ name: info.name, snapshot: structuredClone(selected) }]
              : [];
          }),
        );
      return runWithServiceRequestStorage(info, async () => {
        const renderInfo = attachProducerRscAssetPrefix(info, snapshot);
        const result = await provider.renderStream!(renderInfo);
        return composeProducerServiceRenderResult({
          result,
          info,
          client: () => ({
            name: match.remote.name,
            expose: match.expose,
            snapshot: structuredClone(snapshot!),
            dependencies: dependencies(),
          }),
          stylesheets,
          normalize: normalizeBridgeSSR,
        });
      });
    },
  };
}

/** Low-level middleware for custom deployments. Modern automatically registers
 * ordinary Service producers. Authentication runs before every cache lookup. */
export function createBridgeServiceMiddleware(
  options: BridgeServiceMiddlewareOptions,
) {
  const producer = deployment(options.manifest, options.module, {
    distDirectory: options.distDirectory,
    serverBundleDir: options.serverBundleDir,
    localBundles: options.localBundles,
  });
  const handler = createBridgeServiceHandler({
    ...producer,
    cache: options.cache,
    cors: options.cors,
    forwardHeaders: options.forwardHeaders,
    authorize: options.authorize,
    onError: options.onError || console.error,
  });
  const middleware = async (context: Context, next: () => Promise<void>) => {
    if (new URL(context.req.raw.url).pathname !== options.path) {
      await next();
      return;
    }
    const invoke = () =>
      handler(context.req.raw, {
        work: context.get('ssrWork'),
      });
    const owner = getSSRUpdateOwner(options.ownerId);
    return owner ? runWithSSRUpdateOwner(owner, invoke) : invoke();
  };
  return Object.assign(middleware, { dispose: producer.dispose });
}

import type { ServiceRemote } from '../serviceRemotes';
import type { ModuleFederationRuntimePlugin } from '@module-federation/enhanced/runtime';

export type {
  BridgeServiceAuthorizeOutcome,
  BridgeServiceAuthorizeResult,
  BridgeServiceRequestContext,
};
export type {
  ServiceProviderForwardHeaderPatterns,
  ServiceProviderForwardHeaders,
} from '../serviceProvider';
export {
  createEdgeBridgeServiceIngressMiddleware,
  createStaticBridgeServiceProvider,
  getServiceConfig,
  hasServiceConfig,
  registerServiceConfig,
  unregisterServiceConfig,
  type EdgeBridgeServiceIngressOptions,
  type StaticBridgeProviderModule,
  type StaticBridgeServiceProviderOptions,
} from './edgeService';

/** Resolve only configured remotes (plus committed discovered remotes when applications is enabled). */
export function createBridgeServiceIngressMiddleware(
  services: BridgeServices,
  options: Omit<ServiceConsumerServerOptions, 'remotes' | 'services'> & {
    origin?: string;
    name?: string;
    ownerId?: string;
    remotes?: ServiceRemote[];
    allowDynamicRemotes?: boolean;
    plugins?:
      | ModuleFederationRuntimePlugin[]
      | (() => Promise<ModuleFederationRuntimePlugin[]>);
  } = {},
) {
  const consumerId = `${options.ownerId || 'service'}:${randomUUID()}`;
  type ResolvedRemoteMatch = Awaited<
    ReturnType<ModuleFederation['remoteHandler']['getRemoteModuleAndOptions']>
  >['remoteMatchInfo'];
  type SharedDiscoveryTask = {
    waiters: Set<symbol>;
    promise: Promise<ResolvedRemoteMatch>;
    settled: boolean;
    detached: boolean;
    detach: () => void;
  };
  type RemoteDiscoveryState = {
    controller: AbortController;
    waiters: Set<symbol>;
    tasks: Map<string, SharedDiscoveryTask>;
  };
  type DiscoveryScope = {
    runtime: ModuleFederation;
    plugins: ModuleFederationRuntimePlugin[] | undefined;
    abortController: AbortController;
    remoteDiscoveries: Map<string, RemoteDiscoveryState>;
    pending: Set<Promise<void>>;
    closing: boolean;
  };
  let scope: DiscoveryScope | undefined;
  let selections: Promise<unknown> = Promise.resolve();
  let disposal: Promise<void> | undefined;
  let lastResolvedVersions: Map<string, string> | undefined;
  const abortScopeDiscoveries = (current: DiscoveryScope, reason: unknown) => {
    if (!current.abortController.signal.aborted) {
      current.abortController.abort(reason);
    }
    for (const remoteState of [...current.remoteDiscoveries.values()]) {
      if (!remoteState.controller.signal.aborted) {
        remoteState.controller.abort(reason);
      }
      for (const task of [...remoteState.tasks.values()]) {
        task.detach();
      }
      remoteState.tasks.clear();
      remoteState.waiters.clear();
    }
    current.remoteDiscoveries.clear();
  };
  const releaseScope = async (
    current: DiscoveryScope,
    releaseOptions?: { abortPending?: boolean },
  ) => {
    lastResolvedVersions?.clear();
    current.closing = true;
    if (releaseOptions?.abortPending) {
      abortScopeDiscoveries(
        current,
        new Error('Service discovery scope disposed'),
      );
    }
    await Promise.allSettled([...current.pending]);
    const instance = current.runtime;
    // Discovery owns only local metadata and plugin resources. It must never
    // remove a remote or retire a producer loaded by another SSR consumer.
    await helpers.dispose.notifyDispose(instance);
    const shareScopes = helpers.share.getGlobalShareScope();
    for (const [id, shares] of Object.entries(shareScopes))
      if (shares === instance.shareScopeMap) delete shareScopes[id];
    // This generated discovery name belongs only to this middleware scope.
    delete helpers.global.getGlobalSnapshot()[instance.name];
    instance.moduleCache.clear();
    instance.remoteHandler.idToRemoteMap = {};
    instance.snapshotHandler.manifestCache?.clear();
    instance.snapshotHandler.loadingHostSnapshot = null;
    instance.sharedHandler.initTokens = {};
    instance.shareScopeMap = instance.sharedHandler.shareScopeMap = {};
    instance.options.remotes = [];
    instance.options.shared = {};
    instance.options.plugins = [];
    for (const system of [
      instance.hooks,
      instance.remoteHandler.hooks,
      instance.sharedHandler.hooks,
      instance.snapshotHandler.hooks,
      instance.loaderHook,
      instance.bridgeHook,
    ]) {
      for (const hook of Object.values(system.lifecycle)) hook.removeAll();
      system.registerPlugins = {};
    }
  };
  const effectiveRemotes = () =>
    mergeEffectiveServiceRemotes(options.remotes, options.allowDynamicRemotes);
  const acquireDiscovery = (
    id: string,
    remoteKey: string,
    requestSignal?: AbortSignal,
  ) => {
    const selected = selections.then(async () => {
      requestSignal?.throwIfAborted();
      const plugins =
        typeof options.plugins === 'function'
          ? await options.plugins()
          : options.plugins;
      requestSignal?.throwIfAborted();
      if (!scope || scope.closing || plugins !== scope.plugins) {
        if (scope) {
          await releaseScope(scope);
          scope = undefined;
        }
        requestSignal?.throwIfAborted();
        const abortController = new AbortController();
        const remoteDiscoveries = new Map<string, RemoteDiscoveryState>();
        const hasUserFetchPlugin = (plugins || []).some(
          plugin => typeof plugin.fetch === 'function',
        );
        // Scoped discovery never enters the global instance registry.
        scope = {
          runtime: new ModuleFederation({
            id: `${consumerId}:${randomUUID()}`,
            name: `${options.name || 'modern'}_service_ingress_${consumerId}`,
            remotes: effectiveRemotes(),
            plugins: [
              createDiscoveryAbortPlugin(
                remoteName =>
                  (remoteName
                    ? remoteDiscoveries.get(remoteName)?.controller.signal
                    : undefined) ??
                  discoveryAbortStorage.getStore() ??
                  abortController.signal,
                hasUserFetchPlugin,
              ),
              ...(plugins || []),
              createSSRUpdateSnapshotPlugin(
                () => options.ownerId || getSSRUpdateOwner()?.id,
              ),
            ],
            shared: {},
            shareStrategy: 'loaded-first',
          }),
          plugins,
          abortController,
          remoteDiscoveries,
          pending: new Set(),
          closing: false,
        };
      } else if (options.allowDynamicRemotes) {
        const currentNames = new Set(
          scope.runtime.options.remotes.map(item => item.name),
        );
        const missing = effectiveRemotes().filter(
          item => !currentNames.has(item.name),
        );
        if (missing.length) {
          scope.runtime.registerRemotes(missing);
        }
      }
      requestSignal?.throwIfAborted();
      const current = scope;
      let remoteState = current.remoteDiscoveries.get(remoteKey);
      if (!remoteState || remoteState.controller.signal.aborted) {
        remoteState = {
          controller: new AbortController(),
          waiters: new Set(),
          tasks: new Map(),
        };
        current.remoteDiscoveries.set(remoteKey, remoteState);
      }
      const token = Symbol(id);
      remoteState.waiters.add(token);

      let task = remoteState.tasks.get(id);
      if (!task || task.detached) {
        let finishPending!: () => void;
        const work = new Promise<void>(resolvePending => {
          finishPending = resolvePending;
        });
        current.pending.add(work);
        const activeRemoteState = remoteState;
        const createdTask: SharedDiscoveryTask = {
          waiters: new Set(),
          promise: undefined as unknown as Promise<ResolvedRemoteMatch>,
          settled: false,
          detached: false,
          detach() {
            if (createdTask.detached) return;
            createdTask.detached = true;
            if (activeRemoteState.tasks.get(id) === createdTask) {
              activeRemoteState.tasks.delete(id);
            }
            current.pending.delete(work);
            finishPending();
          },
        };
        const rawPromise = discoveryAbortStorage.run(
          activeRemoteState.controller.signal,
          () => current.runtime.remoteHandler.getRemoteModuleAndOptions({ id }),
        );
        createdTask.promise = rawPromise.then(
          ({ remoteMatchInfo: match }) => {
            createdTask.settled = true;
            if (!current.closing && !createdTask.detached) {
              const buildVersion = match.remoteSnapshot?.buildVersion;
              if (isMFSSRDebugEnabled()) {
                lastResolvedVersions ||= new Map();
                const previousVersion = lastResolvedVersions.get(id);
                if (buildVersion && previousVersion !== buildVersion) {
                  lastResolvedVersions.set(id, buildVersion);
                  debugMFSSR('service-ingress-resolved', () => ({
                    module: id,
                    fromVer: previousVersion,
                    buildVersion,
                  }));
                }
              }
            }
            createdTask.detach();
            return match;
          },
          error => {
            createdTask.settled = true;
            createdTask.detach();
            throw error;
          },
        );
        // Swallow late rejections if all waiters detached before the hung discovery settles.
        void createdTask.promise.catch(() => {});
        activeRemoteState.tasks.set(id, createdTask);
        task = createdTask;
      }
      task.waiters.add(token);
      return {
        scope: current,
        remoteState,
        task,
        token,
      };
    });
    // A failed replacement stays reachable for an explicit cleanup retry.
    selections = selected.then(
      () => {},
      () => {},
    );
    return selected;
  };
  const resolve = async (
    id: string,
    remote?: { name: string; alias?: string },
    context?: { signal?: AbortSignal },
  ) => {
    const requestSignal = context?.signal;
    requestSignal?.throwIfAborted();
    const remoteKey = remote?.name || id;
    const {
      scope: current,
      remoteState,
      task,
      token,
    } = await acquireDiscovery(id, remoteKey, requestSignal);

    let released = false;
    const releaseWaiter = (abortReason?: { value: unknown }) => {
      if (released) return;
      released = true;
      task.waiters.delete(token);
      remoteState.waiters.delete(token);
      if (task.waiters.size === 0 && !task.settled) {
        task.detach();
      }
      if (remoteState.waiters.size === 0) {
        if (current.remoteDiscoveries.get(remoteKey) === remoteState) {
          current.remoteDiscoveries.delete(remoteKey);
        }
        if (abortReason && !remoteState.controller.signal.aborted) {
          remoteState.controller.abort(abortReason.value);
        }
      }
    };

    if (requestSignal?.aborted) {
      releaseWaiter({ value: requestSignal.reason });
      throw requestSignal.reason;
    }
    if (current.abortController.signal.aborted) {
      releaseWaiter({ value: current.abortController.signal.reason });
      throw current.abortController.signal.reason;
    }

    return new Promise<ResolvedRemoteMatch>((resolveMatch, rejectMatch) => {
      let done = false;
      const cleanupListeners = () => {
        requestSignal?.removeEventListener('abort', onRequestAbort);
        current.abortController.signal.removeEventListener(
          'abort',
          onScopeAbort,
        );
      };
      const onRequestAbort = () => {
        if (done) return;
        done = true;
        cleanupListeners();
        const reason = requestSignal!.reason;
        releaseWaiter({ value: reason });
        rejectMatch(reason);
      };
      const onScopeAbort = () => {
        if (done) return;
        done = true;
        cleanupListeners();
        const reason = current.abortController.signal.reason;
        releaseWaiter({ value: reason });
        rejectMatch(reason);
      };
      requestSignal?.addEventListener('abort', onRequestAbort, { once: true });
      current.abortController.signal.addEventListener('abort', onScopeAbort, {
        once: true,
      });

      task.promise.then(
        match => {
          if (done) return;
          done = true;
          cleanupListeners();
          releaseWaiter();
          resolveMatch(match);
        },
        error => {
          if (done) return;
          done = true;
          cleanupListeners();
          releaseWaiter();
          rejectMatch(error);
        },
      );
    });
  };
  const proxy = createBridgeServiceProxyHandler({
    ...options,
    basePath: SERVICE_INGRESS_PREFIX,
    publicOrigin: options.publicOrigin ?? options.origin,
    remotes: effectiveRemotes,
    services,
    resolveSnapshot: resolve,
  });
  const middleware = async (context: Context, next: () => Promise<void>) =>
    new URL(context.req.raw.url).pathname.startsWith(SERVICE_INGRESS_PREFIX)
      ? trackServiceIngressResponse(
          await proxy(context.req.raw),
          context.get('ssrWork'),
        )
      : next();
  return Object.assign(middleware, {
    dispose() {
      if (disposal) return disposal;
      lastResolvedVersions?.clear();
      // Updates release the current discovery generation but keep the HTTP
      // middleware. Later requests queue behind cleanup and create a new scope.
      const release = selections.then(async () => {
        if (scope) await releaseScope(scope, { abortPending: true });
        scope = undefined;
      });
      selections = release.then(
        () => {},
        () => {},
      );
      disposal = release.finally(() => {
        disposal = undefined;
      });
      return disposal;
    },
  });
}
