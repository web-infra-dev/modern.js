import {
  ModuleFederation,
  helpers,
  type ModuleFederationRuntimePlugin,
} from '@module-federation/enhanced/runtime';
import {
  generateSnapshotFromManifest,
  getResourceUrl,
  getServiceUrl,
  type Manifest,
} from '@module-federation/sdk';
import {
  createBridgeServiceHandler,
  fetchBridgeService,
  type BridgeServiceCacheOptions,
  type BridgeServicePolicy,
  type BridgeServiceRequestContext,
  type BridgeServices,
} from '@module-federation/bridge-react/service-node';
import type { BridgeProviderInstance } from '@module-federation/bridge-react/ssr';
import { normalizeBridgeSSR } from '@module-federation/bridge-react/ssr-server';
import type {
  MiddlewareHandler,
  ServerPlugin,
} from '@modern-js/server-runtime';
import { SERVICE_INGRESS_PREFIX, serviceIngressPath } from '../servicePath';
import { serviceProviderRoutes } from '../serviceProvider';
import type { ServiceRemote } from '../serviceRemotes';
import {
  getServiceConfig,
  hasServiceConfig,
  registerServiceConfig,
  unregisterServiceConfig,
} from './serviceConfig';

export {
  getServiceConfig,
  hasServiceConfig,
  registerServiceConfig,
  unregisterServiceConfig,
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
  /** Static map of expose keys (e.g. './App' or '.') to imported Bridge Provider modules. */
  providers: Record<string, StaticBridgeProviderModule>;
  /** Base URL paths served by this Producer (defaults to ['/']). */
  basePaths?: string[];
  /** Completed-render transcript cache (Edge defaults: 4 MiB / 64 entries / 512 KiB). */
  cache?: BridgeServiceCacheOptions;
  onError?: (error: Error) => void;
  authorize?: (request: Request) => void | Response | Promise<void | Response>;
}

function resolveServiceAssetPrefix(prefix: string, origin: string): string {
  // Keep explicit deployment URLs unchanged, including CDN and signed URLs.
  if (/^[a-z][a-z\d+.-]*:/i.test(prefix)) return prefix;
  return new URL(prefix, origin).href;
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

export function resolveBridgeServicePolicy(
  services: BridgeServices,
  id: string,
  remote: { name: string; alias?: string },
): BridgeServicePolicy {
  const prefix =
    id === remote.name || id.startsWith(`${remote.name}/`)
      ? remote.name
      : remote.alias || remote.name;
  const expose = id.slice(prefix.length);
  const canonical = remote.name + expose;
  const alias = (remote.alias || remote.name) + expose;
  return {
    ...services['*'],
    ...services[remote.name],
    ...(remote.alias ? services[remote.alias] : undefined),
    ...services[canonical],
    ...services[alias],
    ...services[id],
  };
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
    const baseUrl = manifest.metaData.serviceBaseUrl;
    if (!baseUrl) {
      throw new Error(
        'Static Service provider requires manifest.metaData.serviceBaseUrl.',
      );
    }
    const origin = new URL(baseUrl).origin;
    const publicPath =
      'publicPath' in manifest.metaData &&
      manifest.metaData.publicPath &&
      manifest.metaData.publicPath !== 'auto'
        ? manifest.metaData.publicPath
        : '/';
    const assetBase = new URL(
      publicPath.endsWith('/') ? publicPath : `${publicPath}/`,
      `${origin}/`,
    );
    const manifestUrl = new URL('mf-manifest.json', assetBase).href;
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

    for (const route of routes) {
      const loadFactory = resolveProviderLoader(providers, route.expose);
      if (!loadFactory) {
        throw new Error(
          `Static Service provider is missing compiled expose '${route.expose}' for route '${route.path}'.`,
        );
      }
      const metadata =
        'modules' in snapshot
          ? snapshot.modules.find(
              item =>
                item.modulePath === route.expose ||
                item.moduleName === route.expose.replace(/^\.\//, ''),
            )
          : undefined;
      const stylesheets = metadata
        ? metadata.assets.css.sync.map(asset => getResourceUrl(snapshot, asset))
        : [];

      const handler = createBridgeServiceHandler({
        buildVersion,
        cache: edgeCache,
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
          const result = await provider.renderStream(info);
          const normalized = await normalizeBridgeSSR(result, info);
          return {
            ...normalized,
            client: {
              name: manifest.name,
              expose: route.expose === '.' ? './' : route.expose,
              snapshot: structuredClone(snapshot),
              dependencies: [],
            },
            stylesheets: [
              ...new Set([...(result.stylesheets || []), ...stylesheets]),
            ],
          };
        },
      });
      handlers.set(route.path, handler);
    }
  }

  const handle = async (
    request: Request,
    context?: BridgeServiceRequestContext,
  ): Promise<Response | undefined> => {
    if (request.method !== 'POST') return undefined;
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
  plugins?:
    | ModuleFederationRuntimePlugin[]
    | (() => Promise<ModuleFederationRuntimePlugin[]>);
}

/**
 * Pure WinterTC (zero node:*, zero @module-federation/node) same-origin Service ingress middleware.
 * Supports static or dynamic `services` tables with custom `fetch` / `resolveFetch` (e.g. Service Bindings).
 */
export function createEdgeBridgeServiceIngressMiddleware(
  servicesOrGetter: BridgeServices | (() => BridgeServices),
  options: EdgeBridgeServiceIngressOptions = {},
) {
  const publicOrigin = options.origin ? new URL(options.origin) : undefined;
  const consumerId = `edge-service:${createId()}`;
  if (
    publicOrigin &&
    (!['http:', 'https:'].includes(publicOrigin.protocol) ||
      publicOrigin.origin !== options.origin)
  ) {
    throw new Error('Service ingress origin must be an HTTP or HTTPS origin.');
  }

  let runtime: ModuleFederation | undefined;
  const getRuntime = async () => {
    if (!runtime) {
      const plugins =
        typeof options.plugins === 'function'
          ? await options.plugins()
          : options.plugins;
      runtime = new ModuleFederation({
        id: `${consumerId}:${createId()}`,
        name: `${options.name || 'modern'}_edge_service_ingress_${consumerId}`,
        remotes: options.remotes || [],
        plugins: plugins || [],
        shared: {},
        shareStrategy: 'loaded-first',
      });
    }
    return runtime;
  };

  const resolveDeployment = async (id: string) => {
    const instance = await getRuntime();
    const { remoteMatchInfo: match } =
      await instance.remoteHandler.getRemoteModuleAndOptions({ id });
    const snapshot = match.remoteSnapshot;
    if (!snapshot || !('modules' in snapshot)) {
      throw new Error(`Service '${id}' has no module Snapshot.`);
    }
    const metadata = snapshot.modules.find(
      item =>
        item.modulePath === match.expose ||
        item.moduleName === match.expose.replace(/^\.\//, ''),
    );
    if (
      !metadata ||
      !('servicePath' in metadata) ||
      metadata.render !== 'bridge'
    ) {
      throw new Error(`Module '${id}' is not a Service Bridge application.`);
    }
    if (!snapshot.buildVersion) {
      throw new Error(`Service '${id}' has no build identity.`);
    }
    return {
      url: getServiceUrl(snapshot.serviceBaseUrl, metadata.servicePath!),
      buildVersion: snapshot.buildVersion,
      expose: match.expose,
    };
  };

  const middleware = async (
    context: {
      req: { raw: Request };
      get(name: 'ssrWork'): BridgeServiceRequestContext['work'];
    },
    next: () => Promise<void>,
  ) => {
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
      if (serviceIngressPath(id) !== url.pathname) {
        throw new Error('Invalid module encoding');
      }
    } catch {
      return new Response('Invalid Service module', { status: 400 });
    }
    const expectedOrigin = publicOrigin?.origin || url.origin;
    if (
      request.headers.get('origin') !== expectedOrigin ||
      request.headers.get('sec-fetch-site') === 'cross-site'
    ) {
      return new Response('Invalid Service request origin', { status: 403 });
    }
    const remote = (options.remotes || []).find(
      item =>
        id === item.name ||
        id.startsWith(`${item.name}/`) ||
        (item.alias && (id === item.alias || id.startsWith(`${item.alias}/`))),
    );
    if (!remote) {
      return new Response('Unconfigured Service remote', { status: 400 });
    }
    const services =
      typeof servicesOrGetter === 'function'
        ? servicesOrGetter()
        : servicesOrGetter;
    const policy = resolveBridgeServicePolicy(services, id, remote);
    let deployment: Awaited<ReturnType<typeof resolveDeployment>>;
    const proxy = createBridgeServiceHandler({
      forwardHttpErrors: true,
      async buildVersion() {
        deployment = await resolveDeployment(id);
        return deployment.buildVersion;
      },
      validate(info) {
        if (
          info.moduleName !== id ||
          new URL(info.url).origin !== expectedOrigin
        ) {
          return new Response('Invalid Service module or page URL', {
            status: 400,
          });
        }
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
    async dispose() {
      if (!runtime) return;
      const instance = runtime;
      runtime = undefined;
      await helpers.dispose.notifyDispose(instance);
      delete helpers.global.getGlobalSnapshot()[instance.name];
      instance.moduleCache.clear();
    },
  });
}
