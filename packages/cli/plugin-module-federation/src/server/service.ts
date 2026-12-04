import {
  collectSSRRuntimeGraph,
  isSSRRuntimeReferenced,
  getSSRRemoteSnapshot,
} from './ssrRuntimeGraph';
import { randomUUID } from 'node:crypto';
import nodeRuntimePlugin from '@module-federation/node/runtimePlugin';
import { destroyNodeInstance } from '@module-federation/node/lifecycle';
import {
  createInstance,
  ModuleFederation,
  helpers,
} from '@module-federation/enhanced/runtime';
import {
  generateSnapshotFromManifest,
  getResourceUrl,
  getServiceUrl,
} from '@module-federation/sdk';
import {
  createBridgeServiceHandler,
  fetchBridgeService,
  type BridgeServiceCacheOptions,
  type BridgeServices,
} from '@module-federation/bridge-react/service-node';
import type { BridgeProviderInstance } from '@module-federation/bridge-react/ssr';
import { normalizeBridgeSSR } from '@module-federation/bridge-react/ssr-node';
import type { Manifest } from '@module-federation/sdk';
import type { SSRRequestWork } from '@modern-js/server-core/node';
import ssrOwnership from '../cli/mfRuntimePlugins/ssr-ownership';
import { createSSRUpdateSnapshotPlugin } from './ssrUpdateCandidates';
import {
  currentSSRUpdateOwner,
  getSSRUpdateOwner,
  runWithSSRUpdateOwner,
} from './ssrUpdateOwner';
import { debugMFSSR, isMFSSRDebugEnabled } from './ssrLogger';

export interface BridgeServiceMiddlewareOptions {
  ownerId?: string;
  path: string;
  manifest: string | { url: string; data: Manifest };
  module: string;
  cache?: BridgeServiceCacheOptions;
  onError?: (error: Error) => void;
  authorize?: (request: Request) => void | Response | Promise<void | Response>;
}
type Context = {
  req: { raw: Request };
  get(name: 'ssrWork'): SSRRequestWork | undefined;
};

function resolveServiceAssetPrefix(prefix: string, origin: string): string {
  // Keep explicit deployment URLs unchanged, including CDN and signed URLs.
  if (/^[a-z][a-z\d+.-]*:/i.test(prefix)) return prefix;
  return new URL(prefix, origin).href;
}

/** This runtime is producer-only: it loads the real Node application, with no
 * Service short-circuit plugin. The consumer runtime remains independent. */
function deployment(
  manifest: BridgeServiceMiddlewareOptions['manifest'],
  module: string,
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
      runtime = createInstance({
        name: `modern_service_${name}_${owner}`,
        remotes: [{ name, entry: manifestUrl }],
        // The producer's local build snapshot takes precedence over snapshots
        // retained by other runtimes, including after a development rebuild.
        plugins: [
          nodeRuntimePlugin(),
          ssrOwnership(),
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
      });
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
      const remote = await runtime!.loadRemote<{
        default: () => BridgeProviderInstance;
      }>(module);
      info.signal.throwIfAborted();
      const provider = remote?.default();
      if (!provider?.renderStream)
        throw Error('Service application has no Node renderStream provider.');
      const snapshot = match.remoteSnapshot;
      const renderInfo =
        snapshot &&
        'publicPath' in snapshot &&
        typeof snapshot.publicPath === 'string'
          ? Object.assign(
              { ...info },
              {
                [Symbol.for('modern-js.mf.rsc.asset-prefix')]:
                  snapshot.publicPath,
              },
            )
          : info;
      const result = await provider.renderStream(renderInfo);
      const metadata =
        snapshot && 'modules' in snapshot
          ? snapshot.modules.find(
              item =>
                item.modulePath === match.expose ||
                item.moduleName === match.expose.replace(/^\.\//, ''),
            )
          : undefined;
      const stylesheets =
        snapshot && metadata
          ? metadata.assets.css.sync.map(asset =>
              getResourceUrl(snapshot, asset),
            )
          : [];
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
      const client = () => ({
        name: match.remote.name,
        expose: match.expose,
        snapshot: structuredClone(snapshot!),
        dependencies: dependencies(),
      });
      const initialClient = client();
      let previous = JSON.stringify(initialClient);
      const normalized = await normalizeBridgeSSR(result, info);
      return {
        ...normalized,
        client: initialClient,
        messages: normalized.messages.pipeThrough(
          new TransformStream({
            transform(message, controller) {
              const current = client();
              const serialized = JSON.stringify(current);
              if (serialized !== previous) {
                previous = serialized;
                controller.enqueue({ type: 'client', client: current });
              }
              controller.enqueue(message);
            },
          }),
        ),
        stylesheets: [
          ...new Set([...(result.stylesheets || []), ...stylesheets]),
        ],
      };
    },
  };
}

/** Low-level middleware for custom deployments. Modern automatically registers
 * ordinary Service producers. Authentication runs before every cache lookup. */
export function createBridgeServiceMiddleware(
  options: BridgeServiceMiddlewareOptions,
) {
  const producer = deployment(options.manifest, options.module);
  const handler = createBridgeServiceHandler({
    ...producer,
    cache: options.cache,
    authorize: options.authorize,
    onError: options.onError || console.error,
  });
  const middleware = async (context: Context, next: () => Promise<void>) => {
    if (new URL(context.req.raw.url).pathname !== options.path) {
      await next();
      return;
    }
    const invoke = () =>
      handler(context.req.raw, { work: context.get('ssrWork') });
    const owner = getSSRUpdateOwner(options.ownerId);
    return owner ? runWithSSRUpdateOwner(owner, invoke) : invoke();
  };
  return Object.assign(middleware, { dispose: producer.dispose });
}

import { SERVICE_INGRESS_PREFIX, serviceIngressPath } from '../servicePath';
import type { ServiceRemote } from '../serviceRemotes';
import type { ModuleFederationRuntimePlugin } from '@module-federation/enhanced/runtime';
import { resolveBridgeServicePolicy } from './edgeService';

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

const DYNAMIC_SERVICE_REMOTES_SYMBOL = Symbol.for(
  'modern-js.mf.discovery.service-remotes',
);

function getDynamicServiceRemotes(): ServiceRemote[] {
  const map = (globalThis as Record<symbol, unknown>)[
    DYNAMIC_SERVICE_REMOTES_SYMBOL
  ] as
    Map<string, { name: string; entry?: string; version?: string }> | undefined;
  if (!map) return [];
  const result: ServiceRemote[] = [];
  for (const record of map.values()) {
    if (record.entry) {
      result.push({ name: record.name, entry: record.entry });
    } else if (record.version) {
      result.push({
        name: record.name,
        version: record.version,
      } as ServiceRemote);
    }
  }
  return result;
}

/** Resolve only configured remotes (plus committed discovered remotes when applications is enabled). */
export function createBridgeServiceIngressMiddleware(
  services: BridgeServices,
  options: {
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
  const publicOrigin = options.origin ? new URL(options.origin) : undefined;
  const consumerId = `${options.ownerId || 'service'}:${randomUUID()}`;
  if (
    publicOrigin &&
    (!['http:', 'https:'].includes(publicOrigin.protocol) ||
      publicOrigin.origin !== options.origin)
  )
    throw Error('Service ingress origin must be an HTTP or HTTPS origin.');
  type DiscoveryScope = {
    runtime: ModuleFederation;
    plugins: ModuleFederationRuntimePlugin[] | undefined;
    pending: Set<Promise<void>>;
    closing: boolean;
  };
  let scope: DiscoveryScope | undefined;
  let selections: Promise<unknown> = Promise.resolve();
  let disposal: Promise<void> | undefined;
  let lastResolvedVersions: Map<string, string> | undefined;
  const releaseScope = async (current: DiscoveryScope) => {
    lastResolvedVersions?.clear();
    current.closing = true;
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
  const effectiveRemotes = (): ServiceRemote[] => {
    const staticRemotes = options.remotes || [];
    if (!options.allowDynamicRemotes) return staticRemotes;
    const dynamicRemotes = getDynamicServiceRemotes();
    if (!dynamicRemotes.length) return staticRemotes;
    const merged = new Map<string, ServiceRemote>();
    for (const remote of staticRemotes) merged.set(remote.name, remote);
    for (const remote of dynamicRemotes) {
      if (!merged.has(remote.name)) merged.set(remote.name, remote);
    }
    return [...merged.values()];
  };
  const acquireScope = () => {
    const selected = selections.then(async () => {
      const plugins =
        typeof options.plugins === 'function'
          ? await options.plugins()
          : options.plugins;
      if (!scope || scope.closing || plugins !== scope.plugins) {
        if (scope) {
          await releaseScope(scope);
          scope = undefined;
        }
        // Scoped discovery never enters the global instance registry.
        scope = {
          runtime: new ModuleFederation({
            id: `${consumerId}:${randomUUID()}`,
            name: `${options.name || 'modern'}_service_ingress_${consumerId}`,
            remotes: effectiveRemotes(),
            plugins: [
              ...(plugins || []),
              createSSRUpdateSnapshotPlugin(
                () => options.ownerId || getSSRUpdateOwner()?.id,
              ),
            ],
            shared: {},
            shareStrategy: 'loaded-first',
          }),
          plugins,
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
      const current = scope;
      let finish!: () => void;
      const work = new Promise<void>(resolve => {
        finish = resolve;
      });
      current.pending.add(work);
      return {
        runtime: current.runtime,
        release() {
          current.pending.delete(work);
          finish();
        },
      };
    });
    // A failed replacement stays reachable for an explicit cleanup retry.
    selections = selected.then(
      () => {},
      () => {},
    );
    return selected;
  };
  const resolve = async (id: string) => {
    const selected = await acquireScope();
    try {
      const { remoteMatchInfo: match } =
        await selected.runtime.remoteHandler.getRemoteModuleAndOptions({ id });
      const snapshot = match.remoteSnapshot;
      if (!snapshot || !('modules' in snapshot))
        throw Error(`Service '${id}' has no module Snapshot.`);
      const metadata = snapshot.modules.find(
        item =>
          item.modulePath === match.expose ||
          item.moduleName === match.expose.replace(/^\.\//, ''),
      );
      if (
        !metadata ||
        !('servicePath' in metadata) ||
        metadata.render !== 'bridge'
      )
        throw Error(`Module '${id}' is not a Service Bridge application.`);
      if (!snapshot?.buildVersion)
        throw Error(`Service '${id}' has no build identity.`);
      const url = getServiceUrl(snapshot.serviceBaseUrl, metadata.servicePath!);
      if (isMFSSRDebugEnabled()) {
        lastResolvedVersions ||= new Map();
        const previousVersion = lastResolvedVersions.get(id);
        if (previousVersion !== snapshot.buildVersion) {
          lastResolvedVersions.set(id, snapshot.buildVersion);
          debugMFSSR('service-ingress-resolved', () => ({
            module: id,
            fromVer: previousVersion,
            buildVersion: snapshot.buildVersion,
            serviceUrl: url,
          }));
        }
      }
      return {
        url,
        buildVersion: snapshot.buildVersion,
        expose: match.expose,
      };
    } finally {
      selected.release();
    }
  };
  const middleware = async (context: Context, next: () => Promise<void>) => {
    const request = context.req.raw;
    const url = new URL(request.url);
    if (!url.pathname.startsWith(SERVICE_INGRESS_PREFIX)) {
      await next();
      return;
    }
    let id: string;
    try {
      id = decodeURIComponent(
        url.pathname.slice(SERVICE_INGRESS_PREFIX.length),
      );
      if (serviceIngressPath(id) !== url.pathname)
        throw Error('Invalid module encoding');
    } catch {
      return new Response('Invalid Service module', { status: 400 });
    }
    const expectedOrigin = publicOrigin?.origin || url.origin;
    if (
      request.headers.get('origin') !== expectedOrigin ||
      request.headers.get('sec-fetch-site') === 'cross-site'
    )
      return new Response('Invalid Service request origin', { status: 403 });
    const remote = effectiveRemotes().find(
      remote =>
        id === remote.name ||
        id.startsWith(`${remote.name}/`) ||
        (remote.alias &&
          (id === remote.alias || id.startsWith(`${remote.alias}/`))),
    );
    if (!remote)
      return new Response('Unconfigured Service remote', { status: 400 });
    const policy = resolveBridgeServicePolicy(services, id, remote);
    let deployment: Awaited<ReturnType<typeof resolve>>;
    const proxy = createBridgeServiceHandler({
      forwardHttpErrors: true,
      async buildVersion() {
        deployment = await resolve(id);
        return deployment.buildVersion;
      },
      validate(info) {
        if (
          info.moduleName !== id ||
          new URL(info.url).origin !== expectedOrigin
        )
          return new Response('Invalid Service module or page URL', {
            status: 400,
          });
      },
      async render(info) {
        const headers: Record<string, string> = {};
        for (const name of policy.forwardHeaders || []) {
          const value = request.headers.get(name);
          if (value !== null) headers[name.toLowerCase()] = value;
        }
        const requestInfo = { ...info, headers };
        const customFetch =
          (await policy.resolveFetch?.({
            id,
            remoteName: remote.name,
            expose: deployment.expose,
            url: deployment.url,
            request: requestInfo,
          })) ?? policy.fetch;
        return fetchBridgeService(requestInfo, {
          ...policy,
          ...deployment,
          ...(customFetch ? { fetch: customFetch } : {}),
        });
      },
    });
    return proxy(request, { work: context.get('ssrWork') });
  };
  return Object.assign(middleware, {
    dispose() {
      if (disposal) return disposal;
      lastResolvedVersions?.clear();
      // Updates release the current discovery generation but keep the HTTP
      // middleware. Later requests queue behind cleanup and create a new scope.
      const release = selections.then(async () => {
        if (scope) await releaseScope(scope);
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
