import {
  ModuleFederation,
  helpers,
  type ModuleFederationRuntimePlugin,
} from '@module-federation/enhanced/runtime';
import {
  generateSnapshotFromManifest,
  getResourceUrl,
  type Manifest,
  type ModuleInfo,
} from '@module-federation/sdk';
import {
  createBridgeServiceHandler,
  type BridgeServiceAuthorizeOutcome,
  type BridgeServiceAuthorizeResult,
  type BridgeServiceCacheOptions,
  type BridgeServiceClient,
  type BridgeServiceHandlerOptions,
  type BridgeServiceRequestContext,
  type BridgeServices,
} from '@module-federation/bridge-react/service-edge';
import {
  normalizeBridgeSSR,
  type BridgeProviderInstance,
} from '@module-federation/bridge-react/ssr';
import { createBridgeServiceProxyHandler } from '@module-federation/bridge-react/service';
import { normalizeServiceProviderCacheOptions } from '../serviceProvider';
import {
  mergeBridgeServices,
  mergeServiceServerRemotes,
  servicePolicies,
  type ServiceConsumerServerOptions,
} from './serviceServerConfig';
import type {
  MiddlewareHandler,
  ServerPlugin,
} from '@modern-js/server-runtime';
import { SERVICE_INGRESS_PREFIX } from '../servicePath';
import {
  MF_SERVICE_CACHE_SCOPE_KEY,
  serviceProviderRoutes,
  type ServiceProviderForwardHeaders,
} from '../serviceProvider';
import type { ServiceRemote } from '../serviceRemotes';
import {
  getServiceConfig,
  getServiceRemotes,
  hasServiceConfig,
  registerServiceConfig,
  unregisterServiceConfig,
} from './serviceConfig';
import {
  collectSSRRuntimeGraph,
  getSSRRemoteSnapshot,
} from './ssrRuntimeGraph';

export {
  MF_SERVICE_CACHE_SCOPE_KEY,
  getServiceConfig,
  hasServiceConfig,
  registerServiceConfig,
  unregisterServiceConfig,
};
export type {
  BridgeServiceAuthorizeOutcome,
  BridgeServiceAuthorizeResult,
  BridgeServiceRequestContext,
};

const RUNTIME_ASYNC_LOCAL_STORAGE_SYMBOL = Symbol.for(
  'modern-js.runtime-utils.async-local-storage',
);

type AsyncLocalStorageLike = {
  run?: <R>(store: Record<string, unknown>, cb: () => Promise<R>) => Promise<R>;
};
type AsyncLocalStorageConstructor = new () => AsyncLocalStorageLike;

function resolveSharedServiceAsyncLocalStorage():
  AsyncLocalStorageLike | undefined {
  const globalStore = globalThis as Record<symbol, unknown> & {
    AsyncLocalStorage?: AsyncLocalStorageConstructor;
    process?: {
      getBuiltinModule?: (id: string) => {
        AsyncLocalStorage?: AsyncLocalStorageConstructor;
      };
    };
  };
  const existing = globalStore[RUNTIME_ASYNC_LOCAL_STORAGE_SYMBOL] as
    AsyncLocalStorageLike | undefined;
  if (existing && typeof existing.run === 'function') {
    return existing;
  }
  let Ctor: AsyncLocalStorageConstructor | undefined;
  if (typeof globalStore.AsyncLocalStorage === 'function') {
    Ctor = globalStore.AsyncLocalStorage;
  } else if (typeof globalStore.process?.getBuiltinModule === 'function') {
    try {
      const mod = globalStore.process.getBuiltinModule('node:async_hooks');
      if (typeof mod?.AsyncLocalStorage === 'function') {
        Ctor = mod.AsyncLocalStorage;
      }
    } catch {
      // Pure WinterTC / Edge isolates without nodejs_als fall back cleanly.
    }
  }
  if (!Ctor) return undefined;
  const instance = new Ctor();
  globalStore[RUNTIME_ASYNC_LOCAL_STORAGE_SYMBOL] = instance;
  return instance;
}

function runWithSharedServiceRequestStorage<T>(
  info: {
    url: string;
    headers?: Record<string, string>;
    signal: AbortSignal;
    work?: BridgeServiceRequestContext['work'];
  },
  fn: () => Promise<T>,
): Promise<T> {
  const als = resolveSharedServiceAsyncLocalStorage();
  if (!als || typeof als.run !== 'function') {
    return fn();
  }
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
  /** Allowlist of outer HTTP headers to merge into `BridgeSSRRequest.headers` before caching/rendering. */
  forwardHeaders?: ServiceProviderForwardHeaders;
  /** Optional MF runtime instance (or getter) for collecting nested downstream dependency snapshots. */
  runtime?: ModuleFederation | (() => ModuleFederation | undefined);
  onError?: (error: Error) => void;
  authorize?: BridgeServiceHandlerOptions['authorize'];
}

export function resolveServiceAssetPrefix(
  prefix: string,
  origin: string,
): string {
  // Keep explicit deployment URLs unchanged, including CDN and signed URLs.
  if (/^[a-z][a-z\d+.-]*:/i.test(prefix)) return prefix;
  return new URL(prefix, origin).href;
}

const CSS_CONTENT_HASH_RE = /\.([0-9a-f]{8,})\.css(?:[?#].*)?$/i;

function extractCssContentHash(asset: string): string | undefined {
  return asset.match(CSS_CONTENT_HASH_RE)?.[1]?.toLowerCase();
}

function isWildcardRouteAsset(asset: string): boolean {
  const pathname = asset.replace(/[?#].*$/, '');
  return /(?:^|[/_])\$(?:[/_]|\.)/.test(pathname);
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
  const syncCss = metadata?.assets?.css?.sync ?? [];
  const asyncCss = metadata?.assets?.css?.async ?? [];
  if (!syncCss.length && !asyncCss.length) return [];

  // Conventional file-system route Service Apps expose `.` with React.lazy
  // route chunks, so Rspack / MF manifest records route CSS under `css.async`
  // while `css.sync` is empty. Collect both (sync first, then async) so the
  // initial NDJSON `meta` frame carries route stylesheets and avoids FOUC.
  // Re-exported wildcard routes (`src/routes/$/page.tsx` or `src/routes/$.tsx`)
  // can emit duplicate CSS chunks with the same contenthash as non-wildcard
  // routes; prefer non-wildcard paths and skip duplicate contenthashes only on
  // wildcard route assets (skipping hash dedup for hashes shared across
  // multiple non-wildcard files, such as `[fullhash]` builds).
  const orderedAsyncCss = [...asyncCss].sort(
    (a, b) => Number(isWildcardRouteAsset(a)) - Number(isWildcardRouteAsset(b)),
  );
  const seenAssets = new Set<string>();
  const uniqueAssets: string[] = [];
  for (const asset of [...syncCss, ...orderedAsyncCss]) {
    if (!asset || seenAssets.has(asset)) continue;
    seenAssets.add(asset);
    uniqueAssets.push(asset);
  }

  const nonWildcardHashCounts = new Map<string, number>();
  for (const asset of uniqueAssets) {
    if (isWildcardRouteAsset(asset)) continue;
    const hash = extractCssContentHash(asset);
    if (hash) {
      nonWildcardHashCounts.set(
        hash,
        (nonWildcardHashCounts.get(hash) ?? 0) + 1,
      );
    }
  }
  const sharedBuildHashes = new Set<string>();
  for (const [hash, count] of nonWildcardHashCounts) {
    if (count > 1) sharedBuildHashes.add(hash);
  }

  const seenHashes = new Set<string>();
  const dedupedAssets: string[] = [];
  for (const asset of uniqueAssets) {
    const hash = extractCssContentHash(asset);
    if (
      isWildcardRouteAsset(asset) &&
      hash &&
      !sharedBuildHashes.has(hash) &&
      seenHashes.has(hash)
    ) {
      continue;
    }
    if (hash) seenHashes.add(hash);
    dedupedAssets.push(asset);
  }

  // `meta.stylesheets` is consumed by the browser `<head>`, so always resolve
  // against client `publicPath` rather than server-only `ssrPublicPath`.
  const browserSnapshot =
    'ssrPublicPath' in snapshot
      ? { ...snapshot, ssrPublicPath: undefined }
      : snapshot;
  return dedupedAssets.map(asset => getResourceUrl(browserSnapshot, asset));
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
  stylesheets: string[];
  normalize: typeof normalizeBridgeSSR;
}) {
  const { result, info, client, stylesheets, normalize } = options;
  const initialClient = client();
  let previous = JSON.stringify(initialClient);
  const normalized = await normalize(result, info);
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

type ServiceAuthorizeFn = NonNullable<BridgeServiceHandlerOptions['authorize']>;

/**
 * Stack distinct Service authorizers sequentially with function-reference deduplication.
 * Any `Response` rejection short-circuits immediately; when all pass, non-empty
 * `cacheScope` values are stably combined to preserve tenant cache isolation.
 */
export function composeServiceAuthorizers(
  ...authorizers: Array<ServiceAuthorizeFn | undefined>
): ServiceAuthorizeFn | undefined {
  const unique: ServiceAuthorizeFn[] = [];
  for (const fn of authorizers) {
    if (typeof fn === 'function' && !unique.includes(fn)) {
      unique.push(fn);
    }
  }
  if (!unique.length) return undefined;
  if (unique.length === 1) return unique[0];
  return async request => {
    const scopes: string[] = [];
    let hasResultObject = false;
    for (const authorize of unique) {
      const outcome = await authorize(request);
      if (outcome instanceof Response) return outcome;
      if (outcome !== undefined) {
        if (
          !outcome ||
          typeof outcome !== 'object' ||
          (outcome.cacheScope !== undefined &&
            typeof outcome.cacheScope !== 'string')
        ) {
          throw new Error(
            'Bridge service authorize() must return void, a Response, or { cacheScope?: string }.',
          );
        }
        hasResultObject = true;
        if (outcome.cacheScope) {
          scopes.push(outcome.cacheScope);
        }
      }
    }
    if (scopes.length > 1) {
      return { cacheScope: JSON.stringify(scopes) };
    }
    if (scopes.length === 1) {
      return { cacheScope: scopes[0] };
    }
    return hasResultObject ? {} : undefined;
  };
}

/**
 * Shared Edge/Worker consumer policy source combining static `mfService.consumer`
 * config with dynamic `registerServiceConfig()` registrations (such as Service Bindings).
 */
export function resolveEdgeServicePolicies(
  name: string | undefined,
  consumer?: ServiceConsumerServerOptions,
): BridgeServices {
  const base = servicePolicies(consumer);
  if (!name || !hasServiceConfig(name)) return base;
  return mergeBridgeServices(base, getServiceConfig(name));
}

export function resolveEdgeServiceRemotes(
  name: string | undefined,
  defaults: ServiceRemote[] = [],
  staticOverrides?: ServiceRemote[],
): ServiceRemote[] {
  const withStatic = staticOverrides?.length
    ? mergeServiceServerRemotes(defaults, staticOverrides)
    : defaults;
  const dynamicOverrides = name ? getServiceRemotes(name) : undefined;
  return dynamicOverrides?.length
    ? mergeServiceServerRemotes(withStatic, dynamicOverrides)
    : withStatic;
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
  let handlers = new Map<
    string,
    ReturnType<typeof createBridgeServiceHandler>
  >();
  let policyAuthorize: ServiceAuthorizeFn | undefined;
  let getServerContextAuthorize:
    | (() => ServiceAuthorizeFn | undefined)
    | undefined;
  const combinedAuthorize: ServiceAuthorizeFn = request =>
    composeServiceAuthorizers(
      options.authorize,
      policyAuthorize,
      getServerContextAuthorize?.(),
    )?.(request);

  let cors = options.cors;
  const configure = (policy = options) => {
    cors = policy.cors;
    handlers = new Map();
    if (!routes.length) return;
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

    const edgeCache = policy.cache
      ? {
          runtime: 'edge' as const,
          ...normalizeServiceProviderCacheOptions(policy.cache)!,
        }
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
        cors,
        forwardHeaders:
          options.forwardHeaders ?? manifest.metaData.serviceForwardHeaders,
        authorize: combinedAuthorize,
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
          return runWithSharedServiceRequestStorage(info, async () => {
            const renderInfo = attachProducerRscAssetPrefix(info, snapshot);
            const result = await provider.renderStream!(renderInfo);
            return composeProducerServiceRenderResult({
              result,
              info,
              client: () => ({
                name: manifest.name,
                expose: route.expose === '.' ? './' : route.expose,
                snapshot: structuredClone(snapshot),
                dependencies: collectDependencies(),
              }),
              stylesheets,
              normalize: normalizeBridgeSSR,
            });
          });
        },
      });
      handlers.set(route.path, handler);
    }
  };
  configure();

  const handle = async (
    request: Request,
    context?: BridgeServiceRequestContext,
  ): Promise<Response | undefined> => {
    if (request.method !== 'POST' && !(cors && request.method === 'OPTIONS'))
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
    const cacheScope = context.get(MF_SERVICE_CACHE_SCOPE_KEY as never) as
      string | undefined;
    const response = await handle(context.req.raw, {
      work: context.get('ssrWork' as never),
      ...(cacheScope !== undefined ? { cacheScope } : {}),
    });
    if (response) return response;
    return next();
  };

  const plugin: ServerPlugin = {
    name: '@modern-js/module-federation/edge-service-provider',
    setup(api) {
      api.onPrepare(() => {
        const policy = api.getServerConfig?.().mfService?.provider;
        if (policy) configure({ ...options, ...policy });
        policyAuthorize = policy?.authorize;
        getServerContextAuthorize = () =>
          api.getServerContext().mfServiceAuthorize;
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

/** Modern owns response work for SSR resource updates; Core owns proxy policy. */
export async function trackServiceIngressResponse(
  response: Response,
  work?: BridgeServiceRequestContext['work'],
): Promise<Response> {
  if (!work || !response.body) return response;
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const transfer = work.track(response.body.pipeTo(writable));
  void transfer.catch(() => {});
  return new Response(readable, {
    status: response.status,
    headers: response.headers,
  });
}

export interface EdgeBridgeServiceIngressOptions extends Omit<
  ServiceConsumerServerOptions,
  'remotes' | 'services'
> {
  origin?: string;
  name?: string;
  remotes?: ServiceRemote[] | (() => ServiceRemote[]);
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
  const consumerId = `edge-service:${createId()}`;
  const effectiveRemotes = () =>
    mergeEffectiveServiceRemotes(
      typeof options.remotes === 'function'
        ? options.remotes()
        : options.remotes,
      options.allowDynamicRemotes,
    );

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
        remotes: effectiveRemotes(),
        plugins: plugins || [],
        shared: {},
        shareStrategy: 'loaded-first',
      });
    } else if (
      options.allowDynamicRemotes ||
      typeof options.remotes === 'function'
    ) {
      const currentByName = new Map(
        runtime.options.remotes.map(item => [item.name, item]),
      );
      const added: ServiceRemote[] = [];
      const changed: ServiceRemote[] = [];
      for (const item of effectiveRemotes()) {
        const existing = currentByName.get(item.name);
        if (!existing) {
          added.push(item);
        } else if (
          ('entry' in item &&
            'entry' in existing &&
            item.entry !== existing.entry) ||
          ('version' in item &&
            'version' in existing &&
            item.version !== existing.version) ||
          item.alias !== existing.alias
        ) {
          changed.push(item);
        }
      }
      if (added.length) {
        runtime.registerRemotes(added);
      }
      if (changed.length) {
        runtime.registerRemotes(changed, { force: true });
      }
    }
    return runtime;
  };

  const resolveDeployment = async (id: string) => {
    const instance = await getRuntime();
    const { remoteMatchInfo: match } =
      await instance.remoteHandler.getRemoteModuleAndOptions({ id });
    return match;
  };

  const proxy = createBridgeServiceProxyHandler({
    ...options,
    basePath: SERVICE_INGRESS_PREFIX,
    publicOrigin: options.publicOrigin ?? options.origin,
    remotes: effectiveRemotes,
    services: servicesOrGetter,
    resolveSnapshot: resolveDeployment,
  });
  const middleware = async (
    context: {
      req: { raw: Request };
      get(name: 'ssrWork'): BridgeServiceRequestContext['work'];
    },
    next: () => Promise<void>,
  ) =>
    new URL(context.req.raw.url).pathname.startsWith(SERVICE_INGRESS_PREFIX)
      ? trackServiceIngressResponse(
          await proxy(context.req.raw),
          context.get('ssrWork'),
        )
      : next();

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
