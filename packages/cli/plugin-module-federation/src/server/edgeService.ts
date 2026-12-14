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
  type ModuleInfo,
} from '@module-federation/sdk';
import {
  createBridgeServiceHandler,
  fetchBridgeService,
  type BridgeServiceCacheOptions,
  type BridgeServiceClient,
  type BridgeServicePolicy,
  type BridgeServiceRequestContext,
  type BridgeServices,
} from '@module-federation/bridge-react/service-edge';
import type { BridgeProviderInstance } from '@module-federation/bridge-react/ssr';
import { normalizeBridgeSSR } from '@module-federation/bridge-react/ssr-edge';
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
import {
  collectSSRRuntimeGraph,
  getSSRRemoteSnapshot,
} from './ssrRuntimeGraph';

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

export function resolveServiceAssetPrefix(
  prefix: string,
  origin: string,
): string {
  // Keep explicit deployment URLs unchanged, including CDN and signed URLs.
  if (/^[a-z][a-z\d+.-]*:/i.test(prefix)) return prefix;
  return new URL(prefix, origin).href;
}

export function resolveServiceExposeStylesheets(
  snapshot: ModuleInfo | undefined,
  expose: string,
): string[] {
  if (!snapshot || !('modules' in snapshot) || !Array.isArray(snapshot.modules))
    return [];
  const normalize = (value: string | undefined) =>
    !value || value === '.' || value === './'
      ? '.'
      : value.replace(/^\.\//, '');
  const normalized = normalize(expose);
  const metadata = snapshot.modules.find(
    item =>
      item.modulePath === expose ||
      normalize(item.modulePath) === normalized ||
      normalize(item.moduleName) === normalized,
  );
  if (!metadata?.assets?.css?.sync?.length) return [];
  // `meta.stylesheets` is consumed by the browser `<head>`, so always resolve
  // against client `publicPath` rather than server-only `ssrPublicPath`.
  const browserSnapshot =
    'ssrPublicPath' in snapshot
      ? { ...snapshot, ssrPublicPath: undefined }
      : snapshot;
  return metadata.assets.css.sync.map(asset =>
    getResourceUrl(browserSnapshot, asset),
  );
}

export function attachProducerRscAssetPrefix<T extends object>(
  info: T,
  snapshot: ModuleInfo | undefined,
): T {
  return snapshot &&
    'publicPath' in snapshot &&
    typeof snapshot.publicPath === 'string'
    ? Object.assign(
        { ...info },
        {
          [Symbol.for('modern-js.mf.rsc.asset-prefix')]: snapshot.publicPath,
        },
      )
    : info;
}

export async function composeProducerServiceRenderResult(options: {
  result: Awaited<
    ReturnType<NonNullable<BridgeProviderInstance['renderStream']>>
  >;
  info: Parameters<NonNullable<BridgeProviderInstance['renderStream']>>[0];
  client: () => BridgeServiceClient;
  /** Optional lightweight signature for downstream dependencies to avoid per-frame cloning. */
  dependencyKey?: () => string;
  stylesheets: string[];
  normalize: typeof normalizeBridgeSSR;
}) {
  const { result, info, client, dependencyKey, stylesheets, normalize } =
    options;
  const initialClient = client();
  let previousKey = dependencyKey
    ? dependencyKey()
    : JSON.stringify(initialClient);
  const normalized = await normalize(result, info);
  return {
    ...normalized,
    client: initialClient,
    messages: normalized.messages.pipeThrough(
      new TransformStream({
        transform(message, controller) {
          if (dependencyKey) {
            const nextKey = dependencyKey();
            if (nextKey !== previousKey) {
              previousKey = nextKey;
              controller.enqueue({ type: 'client', client: client() });
            }
          } else {
            const current = client();
            const serialized = JSON.stringify(current);
            if (serialized !== previousKey) {
              previousKey = serialized;
              controller.enqueue({ type: 'client', client: current });
            }
          }
          controller.enqueue(message);
        },
      }),
    ),
    stylesheets: [...new Set([...(result.stylesheets || []), ...stylesheets])],
  };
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

function mergeHeaderRecords(
  ...layers: Array<Record<string, string> | undefined>
): Record<string, string> | undefined {
  let merged: Record<string, string> | undefined;
  let canonicalKeys: Map<string, string> | undefined;
  for (const layer of layers) {
    if (!layer) continue;
    merged ||= {};
    canonicalKeys ||= new Map();
    for (const [key, value] of Object.entries(layer)) {
      const lower = key.toLowerCase();
      const previousKey = canonicalKeys.get(lower);
      if (previousKey !== undefined && previousKey !== key) {
        delete merged[previousKey];
      }
      canonicalKeys.set(lower, key);
      merged[key] = value;
    }
  }
  return merged;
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
  const layers = [
    services['*'],
    services[remote.name],
    remote.alias ? services[remote.alias] : undefined,
    services[canonical],
    services[alias],
    services[id],
  ];
  const mergedHeaders = mergeHeaderRecords(...layers.map(l => l?.headers));
  const mergedServiceHeaders = mergeHeaderRecords(
    ...layers.map(l => l?.serviceHeaders),
  );
  return {
    ...services['*'],
    ...services[remote.name],
    ...(remote.alias ? services[remote.alias] : undefined),
    ...services[canonical],
    ...services[alias],
    ...services[id],
    ...(mergedHeaders !== undefined ? { headers: mergedHeaders } : {}),
    ...(mergedServiceHeaders !== undefined
      ? { serviceHeaders: mergedServiceHeaders }
      : {}),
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
    const manifestUrl = new URL(
      options.manifestFileName || 'mf-manifest.json',
      assetBase,
    ).href;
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

    const collectDependencyKey = () => {
      const roots = resolveProducerRuntimes();
      if (!roots.length) return '';
      const keys = new Set<string>();
      for (const consumer of collectSSRRuntimeGraph(roots)) {
        for (const loaded of consumer.moduleCache?.values() || []) {
          const remoteInfo = loaded.remoteInfo;
          if (!remoteInfo || remoteInfo.name === manifest.name) continue;
          const selected = getSSRRemoteSnapshot(consumer, remoteInfo.name);
          if (
            selected &&
            'remoteEntry' in selected &&
            'modules' in selected &&
            'buildVersion' in selected
          ) {
            keys.add(`${remoteInfo.name}@${selected.buildVersion}`);
          }
        }
      }
      return keys.size ? [...keys].sort().join('|') : '';
    };

    const collectDependencies = () => {
      const roots = resolveProducerRuntimes();
      if (!roots.length) return [];
      const seen = new Set<string>();
      const dependencies: Array<{ name: string; snapshot: ModuleInfo }> = [];
      for (const consumer of collectSSRRuntimeGraph(roots)) {
        for (const loaded of consumer.moduleCache?.values() || []) {
          const remoteInfo = loaded.remoteInfo;
          if (!remoteInfo || remoteInfo.name === manifest.name) continue;
          const selected = getSSRRemoteSnapshot(consumer, remoteInfo.name);
          if (
            selected &&
            'remoteEntry' in selected &&
            'modules' in selected &&
            'buildVersion' in selected
          ) {
            const key = `${remoteInfo.name}@${selected.buildVersion}`;
            if (seen.has(key)) continue;
            seen.add(key);
            dependencies.push({
              name: remoteInfo.name,
              snapshot: structuredClone(selected),
            });
          }
        }
      }
      return dependencies;
    };

    for (const route of routes) {
      const loadFactory = resolveProviderLoader(providers, route.expose);
      if (!loadFactory) {
        throw new Error(
          `Static Service provider is missing compiled expose '${route.expose}' for route '${route.path}'.`,
        );
      }
      const stylesheets = resolveServiceExposeStylesheets(
        snapshot,
        route.expose,
      );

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
          const producerSnapshot = structuredClone(snapshot);
          return composeProducerServiceRenderResult({
            result,
            info,
            dependencyKey: collectDependencyKey,
            client: () => ({
              name: manifest.name,
              expose: route.expose === './' ? '.' : route.expose,
              snapshot: producerSnapshot,
              dependencies: collectDependencies(),
            }),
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

const DYNAMIC_SERVICE_REMOTES_SYMBOL = Symbol.for(
  'modern-js.mf.discovery.service-remotes',
);
const SERVER_DISCOVERY_RESOLVER_SYMBOL = Symbol.for(
  'modern-js.mf.discovery.server-resolver',
);

export type DynamicServiceRemoteResolver = (
  moduleId: string,
  request?: Request,
) => Promise<
  ServiceRemote | { name: string; entry?: string; version?: string } | undefined
>;

function recordDynamicServiceRemote(record: {
  name: string;
  entry?: string;
  version?: string;
}): void {
  const globalObj = globalThis as Record<symbol, unknown>;
  let map = globalObj[DYNAMIC_SERVICE_REMOTES_SYMBOL] as
    Map<string, { name: string; entry?: string; version?: string }> | undefined;
  if (!map) {
    map = new Map();
    globalObj[DYNAMIC_SERVICE_REMOTES_SYMBOL] = map;
  }
  map.set(record.name, record);
}

function getRegisteredServerDynamicResolver():
  DynamicServiceRemoteResolver | undefined {
  return (globalThis as Record<symbol, unknown>)[
    SERVER_DISCOVERY_RESOLVER_SYMBOL
  ] as DynamicServiceRemoteResolver | undefined;
}

export function serviceRemoteTargetKey(remote: ServiceRemote): string {
  const entry = 'entry' in remote && remote.entry ? remote.entry : '';
  const version = 'version' in remote && remote.version ? remote.version : '';
  return `${entry}::${version}`;
}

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

export function mergeEffectiveServiceRemotes(
  staticRemotes: ServiceRemote[] | undefined,
  allowDynamicRemotes?: boolean,
): ServiceRemote[] {
  const base = staticRemotes || [];
  if (!allowDynamicRemotes) return base;
  const dynamicRemotes = getDynamicServiceRemotes();
  if (!dynamicRemotes.length) return base;
  const merged = new Map<string, ServiceRemote>();
  for (const remote of base) merged.set(remote.name, remote);
  for (const remote of dynamicRemotes) {
    if (!merged.has(remote.name)) merged.set(remote.name, remote);
  }
  return [...merged.values()];
}

export function parseServiceIngressOrigin(origin?: string): URL | undefined {
  if (!origin) return undefined;
  const publicOrigin = new URL(origin);
  if (
    !['http:', 'https:'].includes(publicOrigin.protocol) ||
    publicOrigin.origin !== origin
  ) {
    throw new Error('Service ingress origin must be an HTTP or HTTPS origin.');
  }
  return publicOrigin;
}

export interface ResolvedServiceDeployment {
  url: string;
  buildVersion: string;
  expose: string;
}

export function extractResolvedServiceDeployment(
  id: string,
  match: { expose: string; remoteSnapshot?: ModuleInfo },
): ResolvedServiceDeployment {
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
}

export async function dispatchBridgeServiceIngressRequest(options: {
  request: Request;
  work?: BridgeServiceRequestContext['work'];
  next: () => Promise<void>;
  publicOrigin?: URL;
  effectiveRemotes: () => ServiceRemote[];
  allowDynamicRemotes?: boolean;
  resolveDynamicRemote?: DynamicServiceRemoteResolver;
  servicesOrGetter: BridgeServices | (() => BridgeServices);
  resolveDeployment: (id: string) => Promise<ResolvedServiceDeployment>;
  createHandler: typeof createBridgeServiceHandler;
  fetchService: typeof fetchBridgeService;
}): Promise<Response | undefined> {
  const {
    request,
    work,
    next,
    publicOrigin,
    effectiveRemotes,
    allowDynamicRemotes,
    resolveDynamicRemote,
    servicesOrGetter,
    resolveDeployment,
    createHandler,
    fetchService,
  } = options;
  const url = new URL(request.url);
  if (!url.pathname.startsWith(SERVICE_INGRESS_PREFIX)) {
    await next();
    return undefined;
  }
  let id: string;
  try {
    id = decodeURIComponent(url.pathname.slice(SERVICE_INGRESS_PREFIX.length));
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
  const findConfiguredRemote = () =>
    effectiveRemotes().find(
      item =>
        id === item.name ||
        id.startsWith(`${item.name}/`) ||
        (item.alias && (id === item.alias || id.startsWith(`${item.alias}/`))),
    );
  let remote = findConfiguredRemote();
  if (!remote && allowDynamicRemotes) {
    const serverResolver =
      resolveDynamicRemote ?? getRegisteredServerDynamicResolver();
    if (serverResolver) {
      const resolved = await serverResolver(id, request);
      if (
        resolved &&
        (('entry' in resolved && resolved.entry) ||
          ('version' in resolved && resolved.version))
      ) {
        recordDynamicServiceRemote({
          name: resolved.name,
          ...('entry' in resolved && resolved.entry
            ? { entry: resolved.entry }
            : {}),
          ...('version' in resolved && resolved.version
            ? { version: resolved.version }
            : {}),
        });
        remote = findConfiguredRemote();
      }
    }
  }
  if (!remote) {
    return new Response('Unconfigured Service remote', { status: 400 });
  }
  const services =
    typeof servicesOrGetter === 'function'
      ? servicesOrGetter()
      : servicesOrGetter;
  const policy = resolveBridgeServicePolicy(services, id, remote);
  let deployment: ResolvedServiceDeployment;
  const proxy = createHandler({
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
      return fetchService(requestInfo, {
        ...policy,
        ...deployment,
        ...(customFetch ? { fetch: customFetch } : {}),
      });
    },
  });
  return proxy(request, { work });
}

export interface EdgeBridgeServiceIngressOptions {
  origin?: string;
  name?: string;
  remotes?: ServiceRemote[];
  /** Allow dynamically discovered Service remotes (via discovery plugin). */
  allowDynamicRemotes?: boolean;
  /** Optional server-trusted resolver queried on cache miss when `allowDynamicRemotes` is true. */
  resolveDynamicRemote?: DynamicServiceRemoteResolver;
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
  const getRuntime = async () => {
    const desiredRemotes = effectiveRemotes();
    if (runtime && options.allowDynamicRemotes) {
      const existingByName = new Map(
        runtime.options.remotes.map(item => [
          item.name,
          serviceRemoteTargetKey(item as ServiceRemote),
        ]),
      );
      const changed = desiredRemotes.some(
        item =>
          existingByName.has(item.name) &&
          existingByName.get(item.name) !== serviceRemoteTargetKey(item),
      );
      if (changed) {
        // Rotate the lightweight discovery-only ingress runtime when a dynamic
        // remote changes version/entry so snapshots never stick to a stale build.
        runtime = undefined;
      } else {
        const missing = desiredRemotes.filter(
          item => !existingByName.has(item.name),
        );
        if (missing.length) {
          runtime.registerRemotes(missing);
        }
      }
    }
    if (!runtime) {
      const plugins =
        typeof options.plugins === 'function'
          ? await options.plugins()
          : options.plugins;
      runtime = new ModuleFederation({
        id: `${consumerId}:${createId()}`,
        name: `${options.name || 'modern'}_edge_service_ingress_${consumerId}`,
        remotes: desiredRemotes,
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
      allowDynamicRemotes: options.allowDynamicRemotes,
      resolveDynamicRemote: options.resolveDynamicRemote,
      servicesOrGetter,
      resolveDeployment,
      createHandler: createBridgeServiceHandler,
      fetchService: fetchBridgeService,
    });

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
