import {
  ModuleFederation,
  helpers,
  type ModuleFederationRuntimePlugin,
} from '@module-federation/enhanced/runtime';
import {
  generateSnapshotFromManifest,
  type Manifest,
} from '@module-federation/sdk';
import {
  createBridgeServiceHandler,
  fetchBridgeService,
  type BridgeServiceCacheOptions,
  type BridgeServiceRequestContext,
  type BridgeServices,
} from '@module-federation/bridge-react/service-edge';
import type { BridgeProviderInstance } from '@module-federation/bridge-react/ssr';
import { normalizeBridgeSSR } from '@module-federation/bridge-react/ssr-edge';
import type {
  MiddlewareHandler,
  ServerPlugin,
} from '@modern-js/server-runtime';
import { serviceProviderRoutes } from '../serviceProvider';
import type { ServiceRemote } from '../serviceRemotes';
import {
  getServiceConfig,
  hasServiceConfig,
  registerServiceConfig,
  unregisterServiceConfig,
} from './serviceConfig';
import {
  attachProducerRscAssetPrefix,
  captureRuntimeDependencies,
  composeProducerServiceRenderResult,
  dispatchBridgeServiceIngressRequest,
  extractExposeStylesheets,
  extractResolvedServiceDeployment,
  mergeEffectiveServiceRemotes,
  parseServiceIngressOrigin,
  resolveBridgeServicePolicy,
  resolveProducerManifestUrl,
  resolveServiceAssetPrefix,
  syncDynamicServiceRemotes,
  type ResolvedServiceDeployment,
} from './serviceShared';

export {
  attachProducerRscAssetPrefix,
  composeProducerServiceRenderResult,
  dispatchBridgeServiceIngressRequest,
  extractResolvedServiceDeployment,
  getServiceConfig,
  hasServiceConfig,
  mergeEffectiveServiceRemotes,
  parseServiceIngressOrigin,
  registerServiceConfig,
  resolveBridgeServicePolicy,
  resolveServiceAssetPrefix,
  unregisterServiceConfig,
  type ResolvedServiceDeployment,
};

export type StaticBridgeProviderModule =
  | (() => BridgeProviderInstance)
  | { default?: () => BridgeProviderInstance }
  | (() => Promise<
      | (() => BridgeProviderInstance)
      | { default?: () => BridgeProviderInstance }
    >);

export interface StaticBridgeServiceProviderOptions {
  /** Finalized browser manifest emitted by the Producer build. */
  manifest: Manifest;
  /** Manifest filename relative to publicPath (defaults to 'mf-manifest.json'). */
  manifestFileName?: string;
  /** Static map of expose keys (e.g. './App' or '.') to imported Bridge Provider modules. */
  providers: Record<string, StaticBridgeProviderModule>;
  /** Base URL paths served by this Producer (defaults to ['/']). */
  basePaths?: string[];
  /** Completed-render transcript cache (Edge defaults: 4 MiB / 64 entries / 512 KiB). */
  cache?: BridgeServiceCacheOptions;
  /** Optional CORS policy (`true`, single origin, or origin allowlist) for pure static CSR hosts using `direct: true`. */
  cors?: boolean | string | string[];
  /** Optional MF runtime instance (or getter) for collecting nested downstream dependency snapshots. */
  runtime?: ModuleFederation | (() => ModuleFederation | undefined);
  onError?: (error: Error) => void;
  authorize?: (request: Request) => void | Response | Promise<void | Response>;
}

function resolveProviderLoader(
  providers: Record<string, StaticBridgeProviderModule>,
  expose: string,
): (() => Promise<() => BridgeProviderInstance>) | undefined {
  const normalized =
    expose === '.' || expose === './'
      ? '.'
      : expose.startsWith('./')
        ? expose
        : `./${expose}`;
  const candidates =
    normalized === '.' ? ['.', './'] : [normalized, normalized.slice(2)];
  for (const key of candidates) {
    const entry = providers[key];
    if (!entry) continue;
    let cached: (() => BridgeProviderInstance) | undefined;
    if (typeof entry === 'object' && typeof entry.default === 'function') {
      const factory = entry.default;
      return async () => factory;
    }
    if (typeof entry === 'function') {
      return async () => {
        if (cached) return cached;
        const result = entry();
        if (
          result &&
          typeof (result as PromiseLike<unknown>).then === 'function'
        ) {
          const loaded = await result;
          const factory =
            typeof loaded === 'function'
              ? loaded
              : loaded && 'default' in loaded
                ? loaded.default
                : undefined;
          if (typeof factory !== 'function') {
            throw new Error(
              `Static Service expose '${expose}' did not export a Bridge provider factory.`,
            );
          }
          cached = factory;
          return cached;
        }
        cached = entry as () => BridgeProviderInstance;
        return () => result as BridgeProviderInstance;
      };
    }
  }
  return undefined;
}

function createId(): string {
  if (
    typeof crypto !== 'undefined' &&
    typeof crypto.randomUUID === 'function'
  ) {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Pure WinterTC (zero node:*, zero eval/vm) static Service Producer.
 * Binds compile-time statically imported Bridge Providers directly to Web-standard
 * `createBridgeServiceHandler` and serves `/_modern/mf/service/*` NDJSON streams.
 */
export function createStaticBridgeServiceProvider(
  options: StaticBridgeServiceProviderOptions,
) {
  const { manifest, providers, basePaths = ['/'] } = options;
  const routes = serviceProviderRoutes(manifest, basePaths);
  const handlers = new Map<
    string,
    ReturnType<typeof createBridgeServiceHandler>
  >();

  if (routes.length) {
    const { origin, manifestUrl } = resolveProducerManifestUrl(
      manifest,
      options.manifestFileName,
    );
    const snapshot = generateSnapshotFromManifest(manifest, {
      version: manifestUrl,
    });
    if ('publicPath' in snapshot) {
      snapshot.publicPath = resolveServiceAssetPrefix(
        snapshot.publicPath,
        `${origin}/`,
      );
    }
    const buildVersion = snapshot.buildVersion;
    if (!buildVersion) {
      throw new Error('Service manifest has no build identity.');
    }

    const edgeCache = options.cache
      ? { runtime: 'edge' as const, ...options.cache }
      : undefined;

    const resolveProducerRuntimes = (): ModuleFederation[] => {
      if (options.runtime) {
        const resolved =
          typeof options.runtime === 'function'
            ? options.runtime()
            : options.runtime;
        return resolved ? [resolved] : [];
      }
      const instances =
        (
          globalThis as {
            __FEDERATION__?: { __INSTANCES__?: ModuleFederation[] };
          }
        ).__FEDERATION__?.__INSTANCES__ || [];
      return instances.filter(instance => instance.name === manifest.name);
    };

    for (const route of routes) {
      const loadFactory = resolveProviderLoader(providers, route.expose);
      if (!loadFactory) {
        throw new Error(
          `Static Service provider is missing compiled expose '${route.expose}' for route '${route.path}'.`,
        );
      }
      const stylesheets = extractExposeStylesheets(snapshot, route.expose);

      const handler = createBridgeServiceHandler({
        buildVersion,
        cache: edgeCache,
        cors: options.cors,
        authorize: options.authorize,
        onError: options.onError || console.error,
        async render(info) {
          info.signal.throwIfAborted();
          const factory = await loadFactory();
          info.signal.throwIfAborted();
          const provider = factory();
          if (!provider?.renderStream) {
            throw new Error(
              `Service expose '${route.expose}' has no server renderStream provider.`,
            );
          }
          const renderInfo = attachProducerRscAssetPrefix(info, snapshot);
          const result = await provider.renderStream(renderInfo);
          return composeProducerServiceRenderResult({
            result,
            info,
            rootClient: {
              name: manifest.name,
              expose: route.expose,
              snapshot,
            },
            captureDependencies: () =>
              captureRuntimeDependencies(
                resolveProducerRuntimes(),
                manifest.name,
              ),
            stylesheets,
            normalize: normalizeBridgeSSR,
          });
        },
      });
      handlers.set(route.path, handler);
    }
  }

  const handle = async (
    request: Request,
    context?: BridgeServiceRequestContext,
  ): Promise<Response | undefined> => {
    if (
      request.method !== 'POST' &&
      !(options.cors && request.method === 'OPTIONS')
    )
      return undefined;
    const pathname = new URL(request.url).pathname;
    const handler = handlers.get(pathname);
    if (!handler) return undefined;
    return handler(request, context);
  };

  const fetchHandler = async (
    request: Request,
    context?: BridgeServiceRequestContext,
  ): Promise<Response> => {
    const response = await handle(request, context);
    return response ?? new Response('Not found', { status: 404 });
  };

  const middleware: MiddlewareHandler = async (context, next) => {
    const response = await handle(context.req.raw, {
      work: context.get('ssrWork' as never),
    });
    if (response) return response;
    return next();
  };

  const plugin: ServerPlugin = {
    name: '@modern-js/module-federation/edge-service-provider',
    setup(api) {
      api.onPrepare(() => {
        api.getServerContext().middlewares.push({
          name: 'mf-edge-service-provider',
          handler: middleware,
        });
      });
    },
  };

  return {
    routes: [...handlers.keys()],
    handle,
    fetch: fetchHandler,
    middleware,
    plugin,
  };
}

export interface EdgeBridgeServiceIngressOptions {
  origin?: string;
  name?: string;
  remotes?: ServiceRemote[];
  /** Allow dynamically discovered Service remotes (via discovery plugin). */
  allowDynamicRemotes?: boolean;
  plugins?:
    | ModuleFederationRuntimePlugin[]
    | (() => Promise<ModuleFederationRuntimePlugin[]>);
}

/**
 * Pure WinterTC (zero node:*, zero @module-federation/node) same-origin Service ingress middleware.
 * Supports static or dynamic `services` tables with custom `fetch` / `resolveFetch` (e.g. Service Bindings),
 * as well as dynamically discovered Service remotes when `allowDynamicRemotes` is enabled.
 */
export function createEdgeBridgeServiceIngressMiddleware(
  servicesOrGetter: BridgeServices | (() => BridgeServices),
  options: EdgeBridgeServiceIngressOptions = {},
) {
  const publicOrigin = parseServiceIngressOrigin(options.origin);
  const consumerId = `edge-service:${createId()}`;
  const effectiveRemotes = () =>
    mergeEffectiveServiceRemotes(options.remotes, options.allowDynamicRemotes);

  let runtime: ModuleFederation | undefined;
  let runtimePromise: Promise<ModuleFederation> | undefined;
  const getRuntime = async () => {
    if (!runtime) {
      runtimePromise ||= (async () => {
        const plugins =
          typeof options.plugins === 'function'
            ? await options.plugins()
            : options.plugins;
        const created = new ModuleFederation({
          id: `${consumerId}:${createId()}`,
          name: `${options.name || 'modern'}_edge_service_ingress_${consumerId}`,
          remotes: effectiveRemotes(),
          plugins: plugins || [],
          shared: {},
          shareStrategy: 'loaded-first',
        });
        runtime = created;
        return created;
      })().catch(error => {
        runtimePromise = undefined;
        throw error;
      });
      await runtimePromise;
    }
    if (options.allowDynamicRemotes && runtime) {
      syncDynamicServiceRemotes(runtime, effectiveRemotes());
    }
    return runtime!;
  };

  const resolveDeployment = async (id: string) => {
    const instance = await getRuntime();
    const { remoteMatchInfo: match } =
      await instance.remoteHandler.getRemoteModuleAndOptions({ id });
    return extractResolvedServiceDeployment(id, match);
  };

  const middleware = async (
    context: {
      req: { raw: Request };
      get(name: 'ssrWork'): BridgeServiceRequestContext['work'];
    },
    next: () => Promise<void>,
  ) =>
    dispatchBridgeServiceIngressRequest({
      request: context.req.raw,
      work: context.get('ssrWork'),
      next,
      publicOrigin,
      effectiveRemotes,
      servicesOrGetter,
      resolveDeployment,
      createHandler: createBridgeServiceHandler,
      fetchService: fetchBridgeService,
    });

  return Object.assign(middleware, {
    async dispose() {
      const pending = runtimePromise;
      runtimePromise = undefined;
      const instance = runtime ?? (await pending?.catch(() => undefined));
      runtime = undefined;
      if (!instance) return;
      await helpers.dispose.notifyDispose(instance);
      delete helpers.global.getGlobalSnapshot()[instance.name];
      instance.moduleCache.clear();
    },
  });
}
