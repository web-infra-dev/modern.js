import {
  getInstance,
  helpers,
  type ModuleFederation,
} from '@module-federation/enhanced/runtime';
import { normalizeBasename } from '../location';
import {
  createSnapshotExpiredError,
  DiscoveryError,
  isSnapshotExpiredError,
  type SnapshotExpiredError,
} from './errors';
import {
  deriveMountId,
  isResolvedRemoteRoute,
  isUrlLike,
  matchDynamicRoute,
  normalizeRoutePattern,
  toRouteSkeleton,
  validateRemoteRoutes,
} from './match';
import {
  findModuleInfoKey,
  projectAllModuleInfo,
  selectScopedModuleInfo,
} from './snapshot';
import type {
  ApplicationRef,
  DiscoveredContext,
  DiscoveredRoute,
  DiscoverOptions,
  DiscoverResult,
  DiscoveryContext,
  DiscoveryLifecycle,
  DiscoveryPhase,
  DiscoveryPriority,
  DiscoveryResolverModule,
  DiscoveryService,
  DiscoverySnapshotOptions,
  DiscoveryStoreOptions,
  DiscoveryStrategy,
  EnsureRouteOptions,
  GlobalModuleInfo,
  IdleScheduleHandle,
  PrefetchOptions,
  RemoteRoute,
  SerializedDiscoveryState,
} from './types';

const DEFAULT_MAX_DEPTH = 8;
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_IDLE_TIMEOUT_MS = 2_000;
const DEFAULT_MAX_RELOADS = 2;
const DEFAULT_RELOAD_WINDOW_MS = 15_000;
const RELOAD_STORAGE_PREFIX = '__modern_mf_app_reload__:';

const DYNAMIC_SERVICE_REMOTES_SYMBOL = Symbol.for(
  'modern-js.mf.discovery.service-remotes',
);

export interface DynamicServiceRemoteRecord {
  name: string;
  entry?: string;
  version?: string;
}

export function getDynamicServiceRemotes(): DynamicServiceRemoteRecord[] {
  const map = (globalThis as Record<symbol, unknown>)[
    DYNAMIC_SERVICE_REMOTES_SYMBOL
  ] as Map<string, DynamicServiceRemoteRecord> | undefined;
  return map ? [...map.values()] : [];
}

function recordDynamicServiceRemote(record: DynamicServiceRemoteRecord): void {
  const globalObj = globalThis as Record<symbol, unknown>;
  let map = globalObj[DYNAMIC_SERVICE_REMOTES_SYMBOL] as
    Map<string, DynamicServiceRemoteRecord> | undefined;
  if (!map) {
    map = new Map();
    globalObj[DYNAMIC_SERVICE_REMOTES_SYMBOL] = map;
  }
  map.set(record.name, record);
}

type CompletionStatus =
  'idle' | 'scheduled' | 'in-flight' | 'completed' | 'failed';

interface MountState {
  mountId: string;
  parentMountId?: string;
  consumer: ApplicationRef | null;
  basename: string;
  routesByPattern: Map<string, DiscoveredRoute>;
  routesByTarget: Map<string, DiscoveredRoute[]>;
  matchedByTarget: Map<string, DiscoveredRoute | undefined>;
  sid?: string;
  hasCompletion: boolean;
  explicitNoCompletion?: boolean;
  completionStatus: CompletionStatus;
  completionPriority?: DiscoveryPriority;
  cancelIdleHandle?: () => void;
  completionController?: AbortController;
  completionPromise?: Promise<void>;
}

interface InFlightTask {
  controller: AbortController;
  callers: number;
  promise: Promise<DiscoverResult>;
}

interface StagedLayer {
  mountId: string;
  parentMountId?: string;
  consumer: ApplicationRef | null;
  basename: string;
  routes: DiscoveredRoute[];
  matchedRoute?: DiscoveredRoute;
  moduleInfo?: GlobalModuleInfo;
  sid?: string;
  hasCompletion?: boolean;
}

function normalizeTarget(
  options: { pathname?: string; search?: string } | undefined,
  getLocation: () => { pathname: string; search: string },
): { pathname: string; search: string; key: string } {
  const current = getLocation();
  let pathname = options?.pathname ?? current.pathname ?? '/';
  let search =
    options?.search ??
    (options?.pathname !== undefined ? '' : (current.search ?? ''));

  if (pathname.includes('?') && options?.search === undefined) {
    const [pathPart, queryPart] = pathname.split('?', 2);
    pathname = pathPart || '/';
    search = queryPart ? `?${queryPart}` : '';
  }
  if (!pathname.startsWith('/')) {
    pathname = `/${pathname}`;
  }
  if (search && !search.startsWith('?')) {
    search = `?${search}`;
  }
  return {
    pathname,
    search,
    key: `${pathname}${search}`,
  };
}

function consumerKey(consumer: ApplicationRef | null): string {
  if (!consumer) return 'root';
  return `${consumer.moduleName}::${consumer.expose}::${consumer.versionOrUrl}`;
}

function resolveLifecycle(
  resolver?: DiscoveryResolverModule,
): DiscoveryLifecycle {
  if (!resolver) return {};
  return {
    onCommit: resolver.lifecycle?.onCommit ?? resolver.onCommit,
    onDiscard: resolver.lifecycle?.onDiscard ?? resolver.onDiscard,
    dehydrate: resolver.lifecycle?.dehydrate ?? resolver.dehydrate,
    hydrate: resolver.lifecycle?.hydrate ?? resolver.hydrate,
  };
}

function resolveLoadFn(resolver?: DiscoveryResolverModule) {
  if (!resolver) return undefined;
  return typeof resolver.default === 'function'
    ? resolver.default
    : typeof resolver.load === 'function'
      ? resolver.load
      : undefined;
}

function mergeDiscoveredRoute(
  existing: DiscoveredRoute | undefined,
  incoming: DiscoveredRoute,
): DiscoveredRoute {
  if (!existing) return incoming;
  const existingResolved = isResolvedRemoteRoute(existing);
  const incomingResolved = isResolvedRemoteRoute(incoming);
  if (existingResolved && !incomingResolved) {
    // Preserve resolved addressing while merging any newly supplied display metadata.
    return {
      ...existing,
      ...(incoming.title !== undefined && existing.title === undefined
        ? { title: incoming.title }
        : {}),
      ...(incoming.meta && !existing.meta
        ? { meta: { ...incoming.meta } }
        : {}),
    };
  }
  if (incomingResolved) {
    return {
      ...incoming,
      ...(incoming.title === undefined && existing.title !== undefined
        ? { title: existing.title }
        : {}),
      ...(!incoming.meta && existing.meta
        ? { meta: { ...existing.meta } }
        : {}),
      ...(!incoming.props && existing.props
        ? { props: { ...existing.props } }
        : {}),
    };
  }
  return {
    ...existing,
    ...incoming,
  };
}

function getEffectiveMountRoutes(mount: MountState): DiscoveredRoute[] {
  return [...mount.routesByPattern.values()];
}

function rebuildRoutesByPattern(mount: MountState): void {
  const next = new Map<string, DiscoveredRoute>();
  for (const list of mount.routesByTarget.values()) {
    for (const route of list) {
      const pattern = normalizeRoutePattern(route.route);
      next.set(pattern, mergeDiscoveredRoute(next.get(pattern), route));
    }
  }
  mount.routesByPattern = next;
}

function hasVersionInModuleInfo(
  moduleInfo: GlobalModuleInfo | undefined,
  moduleName: string,
  version: string,
): boolean {
  if (findModuleInfoKey(moduleInfo, moduleName, version)) {
    return true;
  }
  try {
    return Boolean(
      findModuleInfoKey(
        helpers.global.getGlobalSnapshot() as GlobalModuleInfo,
        moduleName,
        version,
      ),
    );
  } catch {
    return false;
  }
}

function defaultScheduleIdle(
  callback: () => void,
  timeoutMs: number,
): IdleScheduleHandle {
  const g = globalThis as {
    requestIdleCallback?: (
      cb: () => void,
      opts?: { timeout?: number },
    ) => number;
  };
  if (typeof g.requestIdleCallback === 'function') {
    return g.requestIdleCallback(() => callback(), { timeout: timeoutMs });
  }
  return setTimeout(callback, 0);
}

function defaultCancelIdle(handle: IdleScheduleHandle): void {
  const g = globalThis as {
    cancelIdleCallback?: (id: number) => void;
    requestIdleCallback?: unknown;
  };
  if (
    typeof g.requestIdleCallback === 'function' &&
    typeof g.cancelIdleCallback === 'function' &&
    typeof handle === 'number'
  ) {
    g.cancelIdleCallback(handle);
    return;
  }
  clearTimeout(handle as ReturnType<typeof setTimeout>);
}

export interface DiscoveryStore {
  readonly autoRoutes: boolean;
  readonly strategy: DiscoveryStrategy;
  readonly service: DiscoveryService;
  getFederationInstance(): ModuleFederation | null | undefined;
  discover(options?: DiscoverOptions): Promise<DiscoverResult>;
  ensureRouteResolved(
    pathname: string,
    options?: EnsureRouteOptions,
  ): Promise<RemoteRoute | undefined>;
  prefetch(
    pathname: string,
    options?: PrefetchOptions,
  ): Promise<RemoteRoute | undefined>;
  getResolvedRouteSync(
    mountId: string,
    routePattern: string,
    pathname?: string,
  ): RemoteRoute | undefined;
  ensureRouteModuleActivated(
    route: RemoteRoute,
    mountId: string,
    target?: string,
  ): void;
  hasRouteForPathname(pathname: string, mountId?: string): boolean;
  getRoutesForMount(mountId: string): readonly DiscoveredRoute[];
  getMountContext(mountId: string): DiscoveredContext | undefined;
  subscribe(listener: (mountIds: readonly string[]) => void): () => void;
  dehydrate(): SerializedDiscoveryState | undefined;
  hydrate(state: SerializedDiscoveryState): void;
  dispose(): void;
}

export function createDiscoveryStore(
  options: DiscoveryStoreOptions,
): DiscoveryStore {
  const {
    resolver,
    autoRoutes = true,
    strategy = 'matched-then-idle',
    snapshot: explicitSnapshotOptions,
    idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
    isBrowser,
    rootBasename = '/',
    maxDepth = DEFAULT_MAX_DEPTH,
    timeoutMs: defaultTimeoutMs = DEFAULT_TIMEOUT_MS,
    maxReloads = DEFAULT_MAX_RELOADS,
    reloadWindowMs = DEFAULT_RELOAD_WINDOW_MS,
    getInstance: resolveInstance = () => getInstance(),
    reloadPage = () => {
      if (typeof window !== 'undefined') {
        window.location.reload();
      }
    },
    getLocation = () =>
      typeof window !== 'undefined'
        ? { pathname: window.location.pathname, search: window.location.search }
        : { pathname: '/', search: '' },
    request,
    onDiagnostic,
    scheduleIdle = defaultScheduleIdle,
    cancelIdle = defaultCancelIdle,
  } = options;

  const snapshotOptions: DiscoverySnapshotOptions = {
    assetsMode: explicitSnapshotOptions?.assetsMode ?? 'sync',
    includeShared: explicitSnapshotOptions?.includeShared ?? false,
  };

  const loadFn = resolveLoadFn(resolver);
  const lifecycle = resolveLifecycle(resolver);
  const mounts = new Map<string, MountState>();
  const indexedModuleInfo: GlobalModuleInfo = {};
  let hasIndexedModuleInfo = false;
  const registeredModules = new Map<string, string>();
  let lastTarget: { pathname: string; search: string } | undefined;
  const inFlight = new Map<string, InFlightTask>();
  const inFlightRouteResolutions = new Map<
    string,
    Promise<RemoteRoute | undefined>
  >();
  const listeners = new Set<(mountIds: readonly string[]) => void>();
  const targetEpoch = new Map<string, number>();
  let txCounter = 0;
  let disposed = false;

  const notifyListeners = (mountIds: readonly string[]) => {
    for (const listener of listeners) {
      try {
        listener(mountIds);
      } catch (error) {
        console.error(error);
      }
    }
  };

  const isRouteReadyInMemory = (
    route: DiscoveredRoute | undefined,
    extraModuleInfo?: GlobalModuleInfo,
  ): route is RemoteRoute => {
    if (!isResolvedRemoteRoute(route)) return false;
    if (isUrlLike(route.versionOrUrl)) return true;
    return (
      hasVersionInModuleInfo(
        extraModuleInfo,
        route.moduleName,
        route.versionOrUrl,
      ) ||
      hasVersionInModuleInfo(
        indexedModuleInfo,
        route.moduleName,
        route.versionOrUrl,
      )
    );
  };

  const activateRouteModules = (
    routes: readonly RemoteRoute[],
    availableModuleInfo: GlobalModuleInfo | undefined,
    context: {
      consumer: ApplicationRef | null;
      mountId: string;
      target: string;
      registerFullModuleInfo?: boolean;
    },
  ): void => {
    const instance = resolveInstance();
    const mergedLookup: GlobalModuleInfo = availableModuleInfo
      ? { ...indexedModuleInfo, ...availableModuleInfo }
      : indexedModuleInfo;

    const candidates = new Map<
      string,
      {
        route: RemoteRoute;
        name: string;
        entry?: string;
        version?: string;
        rawVersionOrUrl: string;
      }
    >();

    for (const route of routes) {
      const existing = candidates.get(route.moduleName);
      if (existing && existing.rawVersionOrUrl !== route.versionOrUrl) {
        throw new DiscoveryError(
          `Conflicting versions for module "${route.moduleName}" across discovered layers ("${existing.rawVersionOrUrl}" vs "${route.versionOrUrl}").`,
          {
            code: 'MODULE_CONFLICT',
            consumer: context.consumer,
            mountId: context.mountId,
            target: context.target,
          },
        );
      }
      const prevRegistered = registeredModules.get(route.moduleName);
      if (prevRegistered && prevRegistered !== route.versionOrUrl) {
        throw new DiscoveryError(
          `Module "${route.moduleName}" is already registered with "${prevRegistered}" and conflicts with "${route.versionOrUrl}".`,
          {
            code: 'MODULE_CONFLICT',
            consumer: context.consumer,
            mountId: context.mountId,
            target: context.target,
          },
        );
      }

      if (isUrlLike(route.versionOrUrl)) {
        candidates.set(route.moduleName, {
          route,
          name: route.moduleName,
          entry: route.versionOrUrl,
          rawVersionOrUrl: route.versionOrUrl,
        });
      } else {
        if (
          !hasVersionInModuleInfo(
            mergedLookup,
            route.moduleName,
            route.versionOrUrl,
          )
        ) {
          throw new DiscoveryError(
            `Cannot resolve version "${route.versionOrUrl}" for module "${route.moduleName}": missing snapshot metadata in moduleInfo.`,
            {
              code: 'UNRESOLVED_VERSION',
              consumer: context.consumer,
              mountId: context.mountId,
              target: context.target,
            },
          );
        }
        candidates.set(route.moduleName, {
          route,
          name: route.moduleName,
          version: route.versionOrUrl,
          rawVersionOrUrl: route.versionOrUrl,
        });
      }
    }

    // Validate against already registered remotes on the active MF instance.
    if (instance) {
      const existingRemotes = instance.options?.remotes || [];
      for (const candidate of candidates.values()) {
        const registered = existingRemotes.find(
          item => item.name === candidate.name || item.alias === candidate.name,
        );
        if (!registered) continue;
        if (
          candidate.entry &&
          'entry' in registered &&
          registered.entry &&
          registered.entry !== candidate.entry
        ) {
          throw new DiscoveryError(
            `Module "${candidate.name}" is already registered with entry "${registered.entry}" and conflicts with "${candidate.entry}".`,
            { code: 'MODULE_CONFLICT', target: context.target },
          );
        }
        if (
          candidate.version &&
          'version' in registered &&
          registered.version &&
          registered.version !== '*' &&
          registered.version !== candidate.version
        ) {
          throw new DiscoveryError(
            `Module "${candidate.name}" is already registered with version "${registered.version}" and conflicts with "${candidate.version}".`,
            { code: 'MODULE_CONFLICT', target: context.target },
          );
        }
      }
    }

    if (context.registerFullModuleInfo) {
      if (availableModuleInfo && Object.keys(availableModuleInfo).length > 0) {
        helpers.global.addGlobalSnapshot(availableModuleInfo as any);
      }
    } else if (routes.length > 0) {
      const scoped = selectScopedModuleInfo(mergedLookup, routes);
      if (Object.keys(scoped).length > 0) {
        helpers.global.addGlobalSnapshot(scoped as any);
      }
    }

    const newRemotes: Array<
      { name: string; entry: string } | { name: string; version: string }
    > = [];
    for (const candidate of candidates.values()) {
      registeredModules.set(candidate.name, candidate.rawVersionOrUrl);
      recordDynamicServiceRemote({
        name: candidate.name,
        ...(candidate.entry ? { entry: candidate.entry } : {}),
        ...(candidate.version ? { version: candidate.version } : {}),
      });
      if (!instance) continue;
      const alreadyRegistered = (instance.options?.remotes || []).some(
        item => item.name === candidate.name || item.alias === candidate.name,
      );
      if (!alreadyRegistered) {
        if (candidate.entry) {
          newRemotes.push({ name: candidate.name, entry: candidate.entry });
        } else if (candidate.version) {
          newRemotes.push({ name: candidate.name, version: candidate.version });
        }
      }
    }

    if (instance && newRemotes.length > 0) {
      instance.registerRemotes(newRemotes);
    }
  };

  const registerMFModulesForLayers = (
    layers: readonly StagedLayer[],
    target: string,
  ): void => {
    const mergedLayerModuleInfo: GlobalModuleInfo = {};
    let hasLayerModuleInfo = false;
    for (const layer of layers) {
      if (layer.moduleInfo && typeof layer.moduleInfo === 'object') {
        Object.assign(mergedLayerModuleInfo, layer.moduleInfo);
        hasLayerModuleInfo = true;
      }
    }

    // Always detect cross-layer conflicting versions among addressed routes.
    const seenAcrossLayers = new Map<string, string>();
    for (const layer of layers) {
      for (const route of layer.routes) {
        if (!isResolvedRemoteRoute(route)) continue;
        const prev = seenAcrossLayers.get(route.moduleName);
        if (prev && prev !== route.versionOrUrl) {
          throw new DiscoveryError(
            `Conflicting versions for module "${route.moduleName}" across discovered layers ("${prev}" vs "${route.versionOrUrl}").`,
            {
              code: 'MODULE_CONFLICT',
              consumer: layer.consumer,
              mountId: layer.mountId,
              target,
            },
          );
        }
        seenAcrossLayers.set(route.moduleName, route.versionOrUrl);
      }
    }

    const routesToActivate: RemoteRoute[] = [];
    if (strategy === 'eager') {
      for (const layer of layers) {
        for (const route of layer.routes) {
          if (isResolvedRemoteRoute(route)) {
            routesToActivate.push(route);
          }
        }
      }
      activateRouteModules(
        routesToActivate,
        hasLayerModuleInfo ? mergedLayerModuleInfo : undefined,
        {
          consumer: layers[0]?.consumer ?? null,
          mountId: layers[0]?.mountId ?? 'root',
          target,
          registerFullModuleInfo: true,
        },
      );
      return;
    }

    // Progressive modes ('matched-then-idle' & 'on-demand'):
    // Register ONLY the currently matched resolved route(s); never eagerly
    // register hundreds of unvisited sibling apps or throw UNRESOLVED_VERSION
    // for unmatched siblings whose moduleInfo will be fetched lazily.
    for (const layer of layers) {
      if (isResolvedRemoteRoute(layer.matchedRoute)) {
        routesToActivate.push(layer.matchedRoute);
      }
    }

    if (routesToActivate.length > 0) {
      activateRouteModules(
        routesToActivate,
        hasLayerModuleInfo ? mergedLayerModuleInfo : undefined,
        {
          consumer: layers[0]?.consumer ?? null,
          mountId: layers[0]?.mountId ?? 'root',
          target,
          registerFullModuleInfo: false,
        },
      );
    }
  };

  const buildDiscoveredContext = (
    mount: MountState,
    targetKey?: string,
  ): DiscoveredContext => {
    const rawMatched = targetKey
      ? mount.matchedByTarget.get(targetKey)
      : undefined;
    return {
      mountId: mount.mountId,
      parentMountId: mount.parentMountId,
      consumer: mount.consumer,
      basename: mount.basename,
      routes: Object.freeze(getEffectiveMountRoutes(mount)),
      matchedRoute: isResolvedRemoteRoute(rawMatched) ? rawMatched : undefined,
      ...(mount.sid !== undefined ? { sid: mount.sid } : {}),
      ...(mount.hasCompletion ? { hasCompletion: true } : {}),
    };
  };

  const getCachedChain = (
    pathname: string,
    _search: string,
    targetKey: string,
  ): DiscoveredContext[] | undefined => {
    const rootMount = mounts.get('root');
    if (!rootMount || !rootMount.routesByTarget.has(targetKey)) {
      return undefined;
    }
    const contexts: DiscoveredContext[] = [];
    let currentMount: MountState | undefined = rootMount;
    const visited = new Set<string>();

    while (currentMount) {
      if (!currentMount.routesByTarget.has(targetKey)) {
        return undefined;
      }
      const routes = getEffectiveMountRoutes(currentMount);
      const matched = matchDynamicRoute(
        routes,
        pathname,
        currentMount.basename,
      );
      const matchedResolved =
        matched && isResolvedRemoteRoute(matched.route)
          ? matched.route
          : undefined;

      // If matched route is still an unresolved skeleton, cannot satisfy from cache.
      if (matched && !isRouteReadyInMemory(matched.route)) {
        return undefined;
      }

      contexts.push({
        mountId: currentMount.mountId,
        parentMountId: currentMount.parentMountId,
        consumer: currentMount.consumer,
        basename: currentMount.basename,
        routes: Object.freeze(routes),
        matchedRoute: matchedResolved,
        ...(currentMount.sid !== undefined ? { sid: currentMount.sid } : {}),
        ...(currentMount.hasCompletion ? { hasCompletion: true } : {}),
      });

      if (!matched || !matchedResolved || !matchedResolved.discoverChildren) {
        break;
      }

      const nextMountId = deriveMountId(
        currentMount.mountId,
        matched.matchedBasename,
        matchedResolved.moduleName,
        matchedResolved.expose,
      );
      if (visited.has(nextMountId)) return undefined;
      visited.add(nextMountId);
      currentMount = mounts.get(nextMountId);
      if (!currentMount) {
        return undefined;
      }
    }

    return contexts;
  };

  const readReloadCounter = (targetKey: string): number => {
    if (!isBrowser || typeof sessionStorage === 'undefined') return 0;
    try {
      const raw = sessionStorage.getItem(
        `${RELOAD_STORAGE_PREFIX}${targetKey}`,
      );
      if (!raw) return 0;
      const parsed = JSON.parse(raw) as { count?: number; ts?: number };
      if (
        typeof parsed.ts === 'number' &&
        Date.now() - parsed.ts > reloadWindowMs
      ) {
        sessionStorage.removeItem(`${RELOAD_STORAGE_PREFIX}${targetKey}`);
        return 0;
      }
      return typeof parsed.count === 'number' ? parsed.count : 0;
    } catch {
      return 0;
    }
  };

  const incrementReloadCounter = (targetKey: string, nextCount: number) => {
    if (!isBrowser || typeof sessionStorage === 'undefined') return;
    try {
      sessionStorage.setItem(
        `${RELOAD_STORAGE_PREFIX}${targetKey}`,
        JSON.stringify({ count: nextCount, ts: Date.now() }),
      );
    } catch {
      // Ignore storage quota / private-mode restrictions.
    }
  };

  const handleSnapshotExpired = async (
    error: SnapshotExpiredError,
    ctx: {
      pathname: string;
      search: string;
      targetKey: string;
      mountId: string;
      consumer: ApplicationRef | null;
      depth: number;
      hookCalls: number;
      startedAt: number;
      phase?: DiscoveryPhase;
      priority?: DiscoveryPriority;
    },
  ): Promise<DiscoverResult> => {
    if (!isBrowser) {
      onDiagnostic?.({
        target: ctx.targetKey,
        consumer: ctx.consumer,
        mountId: ctx.mountId,
        depth: ctx.depth,
        hookCalls: ctx.hookCalls,
        durationMs: Date.now() - ctx.startedAt,
        phase: ctx.phase,
        priority: ctx.priority,
        outcome: 'expired',
        reason: error.message,
      });
      throw error;
    }

    const reloadCount = readReloadCounter(ctx.targetKey);
    const decision = resolver?.onSnapshotExpired
      ? await resolver.onSnapshotExpired({
          reason: error.message,
          error,
          source: error.source,
          expectedSid: error.expectedSid,
          receivedSid: error.receivedSid,
          pathname: ctx.pathname,
          search: ctx.search,
          mountId: ctx.mountId,
          consumer: ctx.consumer,
          reloadCount,
        })
      : 'reload';

    if (decision === 'defer') {
      onDiagnostic?.({
        target: ctx.targetKey,
        consumer: ctx.consumer,
        mountId: ctx.mountId,
        depth: ctx.depth,
        hookCalls: ctx.hookCalls,
        durationMs: Date.now() - ctx.startedAt,
        phase: ctx.phase,
        priority: ctx.priority,
        outcome: 'deferred',
        reason: error.message,
      });
      const existing = [...mounts.values()].map(m =>
        buildDiscoveredContext(m, ctx.targetKey),
      );
      return {
        target: { pathname: ctx.pathname, search: ctx.search },
        contexts: Object.freeze(existing),
      };
    }

    if (reloadCount >= maxReloads) {
      onDiagnostic?.({
        target: ctx.targetKey,
        consumer: ctx.consumer,
        mountId: ctx.mountId,
        depth: ctx.depth,
        hookCalls: ctx.hookCalls,
        durationMs: Date.now() - ctx.startedAt,
        phase: ctx.phase,
        priority: ctx.priority,
        outcome: 'error',
        reason: 'reload-loop-prevented',
      });
      throw new DiscoveryError(
        `Snapshot expired repeatedly (${reloadCount} reloads within ${reloadWindowMs}ms); aborting reload to prevent an infinite loop.`,
        {
          code: 'RELOAD_LOOP',
          target: ctx.targetKey,
          consumer: ctx.consumer,
          mountId: ctx.mountId,
          depth: ctx.depth,
          cause: error,
        },
      );
    }

    incrementReloadCounter(ctx.targetKey, reloadCount + 1);
    onDiagnostic?.({
      target: ctx.targetKey,
      consumer: ctx.consumer,
      mountId: ctx.mountId,
      depth: ctx.depth,
      hookCalls: ctx.hookCalls,
      durationMs: Date.now() - ctx.startedAt,
      phase: ctx.phase,
      priority: ctx.priority,
      outcome: 'expired',
      reason: 'reloading',
    });
    reloadPage();
    throw error;
  };

  const assertSidMatches = (
    mount: MountState,
    receivedSid: string | undefined,
  ): void => {
    if (
      mount.sid !== undefined &&
      receivedSid !== undefined &&
      mount.sid !== receivedSid
    ) {
      throw createSnapshotExpiredError(
        `Discovery mount "${mount.mountId}" snapshot sid changed from "${mount.sid}" to "${receivedSid}".`,
        {
          source: mount.mountId,
          expectedSid: mount.sid,
          receivedSid,
        },
      );
    }
  };

  const needsCompletion = (mount: MountState): boolean => {
    if (disposed || !isBrowser || strategy !== 'matched-then-idle') {
      return false;
    }
    if (mount.completionStatus === 'completed') {
      return false;
    }
    if (mount.hasCompletion) {
      return true;
    }
    let hasUnreadyRoute = false;
    for (const route of mount.routesByPattern.values()) {
      if (!isRouteReadyInMemory(route)) {
        hasUnreadyRoute = true;
        break;
      }
    }
    if (hasUnreadyRoute) {
      return true;
    }
    // Respect explicit `hasCompletion: false` when all routes in this mount are already resolved.
    if (mount.explicitNoCompletion) {
      return false;
    }
    if (
      typeof resolver?.loadCompletion === 'function' &&
      mount.completionStatus === 'idle'
    ) {
      return true;
    }
    return false;
  };

  const startCompletion = (
    mount: MountState,
    priority: DiscoveryPriority,
  ): Promise<void> => {
    if (disposed) {
      return Promise.reject(
        new DiscoveryError('Discovery store has been disposed.', {
          code: 'ABORTED',
          mountId: mount.mountId,
        }),
      );
    }
    if (mount.completionStatus === 'completed') {
      return Promise.resolve();
    }
    if (mount.completionStatus === 'in-flight' && mount.completionPromise) {
      return mount.completionPromise;
    }

    mount.cancelIdleHandle?.();
    mount.cancelIdleHandle = undefined;

    const completionFn = resolver?.loadCompletion ?? loadFn;
    if (!completionFn) {
      mount.completionStatus = 'completed';
      mount.hasCompletion = false;
      return Promise.resolve();
    }

    const startedAt = Date.now();
    const transactionId = `tx_${++txCounter}_${startedAt}`;
    const controller = new AbortController();
    mount.completionStatus = 'in-flight';
    mount.completionPriority = priority;
    mount.completionController = controller;

    const promise = (async () => {
      try {
        const ctx: DiscoveryContext = {
          consumer: mount.consumer,
          pathname: mount.basename,
          search: '',
          basename: mount.basename,
          mountId: mount.mountId,
          ...(mount.parentMountId
            ? { parentMountId: mount.parentMountId }
            : {}),
          transactionId,
          signal: controller.signal,
          phase: 'completion',
          priority,
          ...(mount.sid !== undefined ? { sid: mount.sid } : {}),
        };

        const rawResult = await Promise.resolve(completionFn(ctx));
        if (disposed || controller.signal.aborted) {
          throw new DiscoveryError('Background completion aborted.', {
            code: 'ABORTED',
            mountId: mount.mountId,
          });
        }
        if (!rawResult || typeof rawResult !== 'object') {
          throw new DiscoveryError(
            'Application discovery completion must return an object containing routes.',
            {
              code: 'INVALID_RESULT',
              consumer: mount.consumer,
              mountId: mount.mountId,
            },
          );
        }

        assertSidMatches(mount, rawResult.sid);

        const validatedRoutes = validateRemoteRoutes(
          rawResult.routes,
          mount.consumer,
          mount.mountId,
          mount.basename,
        );

        // Index routes and moduleInfo into memory ONLY; never eagerly call
        // addGlobalSnapshot or instance.registerRemotes for unvisited siblings.
        for (const route of validatedRoutes) {
          const pattern = normalizeRoutePattern(route.route);
          const merged = mergeDiscoveredRoute(
            mount.routesByPattern.get(pattern),
            route,
          );
          mount.routesByPattern.set(pattern, merged);
        }
        if (rawResult.moduleInfo && typeof rawResult.moduleInfo === 'object') {
          Object.assign(indexedModuleInfo, rawResult.moduleInfo);
          hasIndexedModuleInfo = true;
        }
        if (mount.sid === undefined && rawResult.sid !== undefined) {
          mount.sid = rawResult.sid;
        }

        mount.hasCompletion = false;
        mount.completionStatus = 'completed';
        mount.completionController = undefined;
        lifecycle.onCommit?.(transactionId);

        onDiagnostic?.({
          target: mount.basename,
          consumer: mount.consumer,
          mountId: mount.mountId,
          depth: 1,
          hookCalls: 1,
          durationMs: Date.now() - startedAt,
          phase: 'completion',
          priority,
          outcome: 'completed',
        });
      } catch (error) {
        try {
          lifecycle.onDiscard?.(transactionId, error);
        } catch (discardError) {
          console.error(discardError);
        }
        mount.completionController = undefined;
        mount.completionPromise = undefined;
        if (mount.completionStatus === 'in-flight') {
          mount.completionStatus = 'failed';
        }
        if (isSnapshotExpiredError(error)) {
          await handleSnapshotExpired(error, {
            pathname: lastTarget?.pathname ?? mount.basename,
            search: lastTarget?.search ?? '',
            targetKey: `${lastTarget?.pathname ?? mount.basename}${lastTarget?.search ?? ''}`,
            mountId: mount.mountId,
            consumer: mount.consumer,
            depth: 1,
            hookCalls: 1,
            startedAt,
            phase: 'completion',
            priority,
          });
          return;
        }
        onDiagnostic?.({
          target: mount.basename,
          consumer: mount.consumer,
          mountId: mount.mountId,
          depth: 1,
          hookCalls: 1,
          durationMs: Date.now() - startedAt,
          phase: 'completion',
          priority,
          outcome: controller.signal.aborted ? 'aborted' : 'error',
          reason: error instanceof Error ? error.message : String(error),
        });
        throw error;
      }
    })();

    // Prevent unhandled rejection when completion runs detached in the background.
    void promise.catch(() => {});
    mount.completionPromise = promise;
    return promise;
  };

  const scheduleIdleCompletion = (mountId: string): void => {
    const mount = mounts.get(mountId);
    if (
      !mount ||
      !needsCompletion(mount) ||
      mount.completionStatus !== 'idle'
    ) {
      return;
    }
    mount.completionStatus = 'scheduled';
    const handle = scheduleIdle(() => {
      if (disposed || mount.completionStatus !== 'scheduled') {
        return;
      }
      mount.cancelIdleHandle = undefined;
      void startCompletion(mount, 'low');
    }, idleTimeoutMs);
    mount.cancelIdleHandle = () => {
      cancelIdle(handle);
    };
  };

  const fetchSingleRoute = async (
    mount: MountState,
    target: { pathname: string; search: string; key: string },
    priority: DiscoveryPriority,
    signal: AbortSignal,
  ): Promise<RemoteRoute | undefined> => {
    const routeFn = resolver?.loadRoute ?? loadFn;
    if (!routeFn) {
      throw new DiscoveryError(
        `Application discovery requires a resolver to resolve "${target.key}" (mount "${mount.mountId}").`,
        {
          code: 'RESOLVER_MISSING',
          target: target.key,
          consumer: mount.consumer,
          mountId: mount.mountId,
        },
      );
    }

    const startedAt = Date.now();
    const transactionId = `tx_${++txCounter}_${startedAt}`;
    try {
      const ctx: DiscoveryContext = {
        consumer: mount.consumer,
        pathname: target.pathname,
        search: target.search,
        basename: mount.basename,
        mountId: mount.mountId,
        ...(mount.parentMountId ? { parentMountId: mount.parentMountId } : {}),
        transactionId,
        signal,
        phase: 'route',
        priority,
        ...(mount.sid !== undefined ? { sid: mount.sid } : {}),
      };

      const rawResult = await Promise.resolve(routeFn(ctx));
      if (disposed || signal.aborted) {
        throw (
          signal.reason ??
          new DiscoveryError(
            `Single-route discovery aborted for "${target.key}".`,
            { code: 'ABORTED', target: target.key, mountId: mount.mountId },
          )
        );
      }
      if (!rawResult || typeof rawResult !== 'object') {
        throw new DiscoveryError(
          'Application discovery route loader must return an object containing routes.',
          {
            code: 'INVALID_RESULT',
            target: target.key,
            consumer: mount.consumer,
            mountId: mount.mountId,
          },
        );
      }

      assertSidMatches(mount, rawResult.sid);

      const validatedRoutes = validateRemoteRoutes(
        rawResult.routes,
        mount.consumer,
        mount.mountId,
        target.key,
      );

      for (const route of validatedRoutes) {
        const pattern = normalizeRoutePattern(route.route);
        const merged = mergeDiscoveredRoute(
          mount.routesByPattern.get(pattern),
          route,
        );
        mount.routesByPattern.set(pattern, merged);
      }
      if (rawResult.moduleInfo && typeof rawResult.moduleInfo === 'object') {
        Object.assign(indexedModuleInfo, rawResult.moduleInfo);
        hasIndexedModuleInfo = true;
      }
      if (mount.sid === undefined && rawResult.sid !== undefined) {
        mount.sid = rawResult.sid;
      }

      lifecycle.onCommit?.(transactionId);

      const matched = matchDynamicRoute(
        getEffectiveMountRoutes(mount),
        target.pathname,
        mount.basename,
      );
      const resolved =
        matched && isResolvedRemoteRoute(matched.route)
          ? matched.route
          : undefined;

      onDiagnostic?.({
        target: target.key,
        consumer: mount.consumer,
        mountId: mount.mountId,
        depth: 1,
        hookCalls: 1,
        durationMs: Date.now() - startedAt,
        phase: 'route',
        priority,
        outcome: 'resolved',
      });

      return resolved;
    } catch (error) {
      try {
        lifecycle.onDiscard?.(transactionId, error);
      } catch (discardError) {
        console.error(discardError);
      }
      if (isSnapshotExpiredError(error)) {
        await handleSnapshotExpired(error, {
          pathname: target.pathname,
          search: target.search,
          targetKey: target.key,
          mountId: mount.mountId,
          consumer: mount.consumer,
          depth: 1,
          hookCalls: 1,
          startedAt,
          phase: 'route',
          priority,
        });
        return undefined;
      }
      throw error;
    }
  };

  const runDiscoveryChain = async (
    target: { pathname: string; search: string; key: string },
    cacheMode: 'default' | 'reload',
    controller: AbortController,
    timeoutMs: number,
  ): Promise<DiscoverResult> => {
    const startedAt = Date.now();
    const transactionId = `tx_${++txCounter}_${startedAt}`;
    const epoch = (targetEpoch.get(target.key) || 0) + 1;
    targetEpoch.set(target.key, epoch);

    const initialPhase: DiscoveryPhase =
      strategy === 'eager' ? 'eager' : 'initial';
    const stagedLayers: StagedLayer[] = [];
    let currentConsumer: ApplicationRef | null = null;
    let currentBasename = normalizeBasename(rootBasename);
    let currentMountId = 'root';
    let currentParentMountId: string | undefined;
    let depth = 0;
    let hookCalls = 0;
    const visitedChain = new Set<string>();
    let timedOut = false;

    const assertActive = () => {
      if (disposed) {
        throw new DiscoveryError('Discovery store has been disposed.', {
          code: 'ABORTED',
          target: target.key,
        });
      }
      if (timedOut) {
        throw new DiscoveryError(
          `Application discovery timed out after ${timeoutMs}ms for "${target.key}".`,
          {
            code: 'TIMEOUT',
            target: target.key,
            consumer: currentConsumer,
            mountId: currentMountId,
            depth,
          },
        );
      }
      if (controller.signal.aborted) {
        throw (
          controller.signal.reason ??
          new DiscoveryError(
            `Application discovery aborted for "${target.key}".`,
            {
              code: 'ABORTED',
              target: target.key,
              consumer: currentConsumer,
              mountId: currentMountId,
              depth,
            },
          )
        );
      }
    };

    const callWithTimeout = async <T>(work: Promise<T>): Promise<T> => {
      const remaining = timeoutMs - (Date.now() - startedAt);
      if (remaining <= 0) {
        timedOut = true;
        controller.abort();
        assertActive();
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          work,
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => {
              timedOut = true;
              const timeoutError = new DiscoveryError(
                `Application discovery timed out after ${timeoutMs}ms for "${target.key}".`,
                {
                  code: 'TIMEOUT',
                  target: target.key,
                  consumer: currentConsumer,
                  mountId: currentMountId,
                  depth,
                },
              );
              controller.abort(timeoutError);
              reject(timeoutError);
            }, remaining);
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    };

    try {
      while (true) {
        assertActive();
        if (depth >= maxDepth) {
          throw new DiscoveryError(
            `Application discovery exceeded max depth (${maxDepth}) while resolving "${target.key}".`,
            {
              code: 'MAX_DEPTH_EXCEEDED',
              target: target.key,
              consumer: currentConsumer,
              mountId: currentMountId,
              depth,
            },
          );
        }

        const visitKey = `${consumerKey(currentConsumer)}@${currentBasename}`;
        if (visitedChain.has(visitKey)) {
          throw new DiscoveryError(
            `Detected cyclic application discovery at "${visitKey}" while resolving "${target.key}".`,
            {
              code: 'CYCLE_DETECTED',
              target: target.key,
              consumer: currentConsumer,
              mountId: currentMountId,
              depth,
            },
          );
        }
        visitedChain.add(visitKey);

        if (!loadFn) {
          throw new DiscoveryError(
            `Application discovery requires a resolver load() function to resolve "${target.key}" (mount "${currentMountId}").`,
            {
              code: 'RESOLVER_MISSING',
              target: target.key,
              consumer: currentConsumer,
              mountId: currentMountId,
              depth,
            },
          );
        }

        const existingMount = mounts.get(currentMountId);
        const ctx: DiscoveryContext = {
          consumer: currentConsumer,
          pathname: target.pathname,
          search: target.search,
          basename: currentBasename,
          mountId: currentMountId,
          ...(currentParentMountId
            ? { parentMountId: currentParentMountId }
            : {}),
          transactionId,
          signal: controller.signal,
          phase: initialPhase,
          priority: 'high',
          ...(existingMount?.sid !== undefined
            ? { sid: existingMount.sid }
            : {}),
          ...(!isBrowser && request ? { request } : {}),
        };

        hookCalls += 1;
        const rawResult = await callWithTimeout(Promise.resolve(loadFn(ctx)));
        assertActive();

        if (!rawResult || typeof rawResult !== 'object') {
          throw new DiscoveryError(
            'Application discovery load() must return an object containing routes.',
            {
              code: 'INVALID_RESULT',
              target: target.key,
              consumer: currentConsumer,
              mountId: currentMountId,
              depth,
            },
          );
        }

        if (existingMount) {
          assertSidMatches(existingMount, rawResult.sid);
        }

        const validatedRoutes = validateRemoteRoutes(
          rawResult.routes,
          currentConsumer,
          currentMountId,
          target.key,
        );
        const matched = matchDynamicRoute(
          validatedRoutes,
          target.pathname,
          currentBasename,
        );

        stagedLayers.push({
          mountId: currentMountId,
          parentMountId: currentParentMountId,
          consumer: currentConsumer,
          basename: currentBasename,
          routes: validatedRoutes,
          matchedRoute: matched?.route,
          moduleInfo: rawResult.moduleInfo,
          sid: rawResult.sid,
          hasCompletion: rawResult.hasCompletion,
        });

        if (
          !matched ||
          !isResolvedRemoteRoute(matched.route) ||
          !matched.route.discoverChildren
        ) {
          break;
        }

        const nextBasename = matched.matchedBasename;
        if (nextBasename === currentBasename && depth > 0) {
          throw new DiscoveryError(
            `Application discovery did not advance basename ("${currentBasename}") at module "${matched.route.moduleName}".`,
            {
              code: 'CYCLE_DETECTED',
              target: target.key,
              consumer: currentConsumer,
              mountId: currentMountId,
              depth,
            },
          );
        }

        currentParentMountId = currentMountId;
        currentMountId = deriveMountId(
          currentParentMountId,
          nextBasename,
          matched.route.moduleName,
          matched.route.expose,
        );
        currentConsumer = {
          moduleName: matched.route.moduleName,
          expose: matched.route.expose,
          versionOrUrl: matched.route.versionOrUrl,
        };
        currentBasename = nextBasename;
        depth += 1;
      }

      assertActive();

      if (targetEpoch.get(target.key) !== epoch) {
        throw new DiscoveryError(
          `Superseded discovery result for "${target.key}".`,
          { code: 'ABORTED', target: target.key, depth },
        );
      }

      // Register MF snapshots and remotes BEFORE committing store state.
      registerMFModulesForLayers(stagedLayers, target.key);

      // Commit staged layers atomically.
      const touchedMounts: string[] = [];
      for (const layer of stagedLayers) {
        let mount = mounts.get(layer.mountId);
        if (!mount) {
          mount = {
            mountId: layer.mountId,
            parentMountId: layer.parentMountId,
            consumer: layer.consumer,
            basename: layer.basename,
            routesByPattern: new Map(),
            routesByTarget: new Map(),
            matchedByTarget: new Map(),
            sid: layer.sid,
            hasCompletion: Boolean(layer.hasCompletion),
            explicitNoCompletion: layer.hasCompletion === false,
            completionStatus: 'idle',
          };
          mounts.set(layer.mountId, mount);
        } else {
          mount.parentMountId = layer.parentMountId;
          mount.consumer = layer.consumer;
          mount.basename = layer.basename;
          if (mount.sid === undefined && layer.sid !== undefined) {
            mount.sid = layer.sid;
          }
          if (layer.hasCompletion === true) {
            mount.hasCompletion = true;
            mount.explicitNoCompletion = false;
          } else if (layer.hasCompletion === false) {
            mount.hasCompletion = false;
            mount.explicitNoCompletion = true;
          }
        }

        if (cacheMode === 'reload') {
          const previousMatch = mount.matchedByTarget.get(target.key);
          if (previousMatch) {
            const prevPattern = normalizeRoutePattern(previousMatch.route);
            const stillPresent = layer.routes.some(
              r => normalizeRoutePattern(r.route) === prevPattern,
            );
            if (!stillPresent) {
              for (const [cachedKey, cachedList] of mount.routesByTarget) {
                if (cachedKey === target.key) continue;
                const filtered = cachedList.filter(
                  r => normalizeRoutePattern(r.route) !== prevPattern,
                );
                if (filtered.length !== cachedList.length) {
                  mount.routesByTarget.set(cachedKey, filtered);
                }
              }
            }
          }
        }

        mount.routesByTarget.set(target.key, layer.routes);
        mount.matchedByTarget.set(target.key, layer.matchedRoute);

        if (cacheMode === 'reload') {
          rebuildRoutesByPattern(mount);
        } else {
          for (const route of layer.routes) {
            const pattern = normalizeRoutePattern(route.route);
            mount.routesByPattern.set(
              pattern,
              mergeDiscoveredRoute(mount.routesByPattern.get(pattern), route),
            );
          }
        }

        touchedMounts.push(layer.mountId);

        if (layer.moduleInfo && typeof layer.moduleInfo === 'object') {
          Object.assign(indexedModuleInfo, layer.moduleInfo);
          hasIndexedModuleInfo = true;
        }
      }

      lastTarget = { pathname: target.pathname, search: target.search };
      lifecycle.onCommit?.(transactionId);
      notifyListeners(touchedMounts);

      // Stage 2: Schedule idle background completion in browser for 'matched-then-idle'.
      if (isBrowser && strategy === 'matched-then-idle') {
        for (const mountId of touchedMounts) {
          scheduleIdleCompletion(mountId);
        }
      }

      onDiagnostic?.({
        target: target.key,
        consumer: null,
        mountId: 'root',
        depth: stagedLayers.length,
        hookCalls,
        durationMs: Date.now() - startedAt,
        phase: initialPhase,
        priority: 'high',
        outcome: 'committed',
      });

      const contexts: DiscoveredContext[] = stagedLayers.map(layer => ({
        mountId: layer.mountId,
        parentMountId: layer.parentMountId,
        consumer: layer.consumer,
        basename: layer.basename,
        routes: Object.freeze([...layer.routes]),
        matchedRoute: isResolvedRemoteRoute(layer.matchedRoute)
          ? layer.matchedRoute
          : undefined,
        ...(layer.sid !== undefined ? { sid: layer.sid } : {}),
        ...(layer.hasCompletion ? { hasCompletion: true } : {}),
      }));

      return {
        target: { pathname: target.pathname, search: target.search },
        contexts: Object.freeze(contexts),
      };
    } catch (error) {
      try {
        lifecycle.onDiscard?.(transactionId, error);
      } catch (discardError) {
        console.error(discardError);
      }

      if (isSnapshotExpiredError(error)) {
        return handleSnapshotExpired(error, {
          pathname: target.pathname,
          search: target.search,
          targetKey: target.key,
          mountId: currentMountId,
          consumer: currentConsumer,
          depth,
          hookCalls,
          startedAt,
          phase: initialPhase,
          priority: 'high',
        });
      }

      onDiagnostic?.({
        target: target.key,
        consumer: currentConsumer,
        mountId: currentMountId,
        depth,
        hookCalls,
        durationMs: Date.now() - startedAt,
        phase: initialPhase,
        priority: 'high',
        outcome: controller.signal.aborted && !timedOut ? 'aborted' : 'error',
        reason: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  };

  const discover = async (
    callOptions?: DiscoverOptions,
  ): Promise<DiscoverResult> => {
    const target = normalizeTarget(callOptions, getLocation);
    const cacheMode = callOptions?.cache ?? 'default';
    const callerSignal = callOptions?.signal;
    const timeoutMs = callOptions?.timeoutMs ?? defaultTimeoutMs;

    if (callerSignal?.aborted) {
      throw (
        callerSignal.reason ??
        new DiscoveryError(
          `Application discovery aborted for "${target.key}".`,
          { code: 'ABORTED', target: target.key },
        )
      );
    }

    if (cacheMode === 'default') {
      const cached = getCachedChain(target.pathname, target.search, target.key);
      if (cached) {
        onDiagnostic?.({
          target: target.key,
          consumer: null,
          mountId: 'root',
          depth: cached.length,
          hookCalls: 0,
          durationMs: 0,
          outcome: 'cached',
        });
        return {
          target: { pathname: target.pathname, search: target.search },
          contexts: Object.freeze(cached),
        };
      }
    }

    const dedupeKey = cacheMode === 'default' ? target.key : undefined;
    let task = dedupeKey ? inFlight.get(dedupeKey) : undefined;
    if (!task) {
      const controller = new AbortController();
      const promise = runDiscoveryChain(
        target,
        cacheMode,
        controller,
        timeoutMs,
      ).finally(() => {
        if (dedupeKey && inFlight.get(dedupeKey) === task) {
          inFlight.delete(dedupeKey);
        }
      });
      void promise.catch(() => {});
      task = {
        controller,
        callers: 0,
        promise,
      };
      if (dedupeKey) {
        inFlight.set(dedupeKey, task);
      }
    }

    const activeTask = task;
    activeTask.callers += 1;

    if (!callerSignal) {
      return activeTask.promise.finally(() => {
        activeTask.callers = Math.max(0, activeTask.callers - 1);
      });
    }

    return new Promise<DiscoverResult>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        callerSignal.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        activeTask.callers = Math.max(0, activeTask.callers - 1);
        if (activeTask.callers === 0) {
          activeTask.controller.abort(callerSignal.reason);
        }
        reject(
          callerSignal.reason ??
            new DiscoveryError(
              `Application discovery aborted for "${target.key}".`,
              { code: 'ABORTED', target: target.key },
            ),
        );
      };
      callerSignal.addEventListener('abort', onAbort, { once: true });
      activeTask.promise.then(
        value => {
          if (settled) return;
          settled = true;
          cleanup();
          activeTask.callers = Math.max(0, activeTask.callers - 1);
          resolve(value);
        },
        error => {
          if (settled) return;
          settled = true;
          cleanup();
          activeTask.callers = Math.max(0, activeTask.callers - 1);
          reject(error);
        },
      );
    });
  };

  const discoverNestedChildrenIfNeeded = async (
    parentMount: MountState,
    resolved: RemoteRoute,
    matchedBasename: string,
    target: { pathname: string; search: string; key: string },
    signal?: AbortSignal,
    depth = 1,
    visited = new Set<string>(),
  ): Promise<void> => {
    if (!resolved.discoverChildren || !loadFn || depth >= maxDepth) return;
    const childMountId = deriveMountId(
      parentMount.mountId,
      matchedBasename,
      resolved.moduleName,
      resolved.expose,
    );
    if (visited.has(childMountId)) return;
    visited.add(childMountId);

    const existingChild = mounts.get(childMountId);
    if (existingChild && existingChild.routesByTarget.has(target.key)) {
      const existingMatch = matchDynamicRoute(
        getEffectiveMountRoutes(existingChild),
        target.pathname,
        existingChild.basename,
      );
      if (
        existingMatch &&
        isResolvedRemoteRoute(existingMatch.route) &&
        isRouteReadyInMemory(existingMatch.route)
      ) {
        activateRouteModules([existingMatch.route], undefined, {
          consumer: existingChild.consumer,
          mountId: childMountId,
          target: target.key,
        });
        if (existingMatch.route.discoverChildren) {
          await discoverNestedChildrenIfNeeded(
            existingChild,
            existingMatch.route,
            existingMatch.matchedBasename,
            target,
            signal,
            depth + 1,
            visited,
          );
        }
        return;
      }
    }

    const controller = new AbortController();
    const onAbort = () => controller.abort(signal?.reason);
    signal?.addEventListener('abort', onAbort, { once: true });
    const transactionId = `tx_${++txCounter}_${Date.now()}`;
    try {
      const childCtx: DiscoveryContext = {
        consumer: {
          moduleName: resolved.moduleName,
          expose: resolved.expose,
          versionOrUrl: resolved.versionOrUrl,
        },
        pathname: target.pathname,
        search: target.search,
        basename: matchedBasename,
        mountId: childMountId,
        parentMountId: parentMount.mountId,
        transactionId,
        signal: controller.signal,
        phase: strategy === 'eager' ? 'eager' : 'initial',
        priority: 'high',
      };
      const rawChild = await Promise.resolve(loadFn(childCtx));
      if (!rawChild || typeof rawChild !== 'object') return;
      const childRoutes = validateRemoteRoutes(
        rawChild.routes,
        childCtx.consumer,
        childMountId,
        target.key,
      );
      const childMatch = matchDynamicRoute(
        childRoutes,
        target.pathname,
        matchedBasename,
      );
      const layer: StagedLayer = {
        mountId: childMountId,
        parentMountId: parentMount.mountId,
        consumer: childCtx.consumer,
        basename: matchedBasename,
        routes: childRoutes,
        matchedRoute: childMatch?.route,
        moduleInfo: rawChild.moduleInfo,
        sid: rawChild.sid,
        hasCompletion: rawChild.hasCompletion,
      };
      registerMFModulesForLayers([layer], target.key);

      let childMount = mounts.get(childMountId);
      if (!childMount) {
        childMount = {
          mountId: childMountId,
          parentMountId: parentMount.mountId,
          consumer: childCtx.consumer,
          basename: matchedBasename,
          routesByPattern: new Map(),
          routesByTarget: new Map(),
          matchedByTarget: new Map(),
          sid: rawChild.sid,
          hasCompletion: Boolean(rawChild.hasCompletion),
          explicitNoCompletion: rawChild.hasCompletion === false,
          completionStatus: 'idle',
        };
        mounts.set(childMountId, childMount);
      } else if (rawChild.hasCompletion === false) {
        childMount.hasCompletion = false;
        childMount.explicitNoCompletion = true;
      }
      childMount.routesByTarget.set(target.key, childRoutes);
      childMount.matchedByTarget.set(target.key, childMatch?.route);
      for (const r of childRoutes) {
        const pattern = normalizeRoutePattern(r.route);
        childMount.routesByPattern.set(
          pattern,
          mergeDiscoveredRoute(childMount.routesByPattern.get(pattern), r),
        );
      }
      if (rawChild.moduleInfo && typeof rawChild.moduleInfo === 'object') {
        Object.assign(indexedModuleInfo, rawChild.moduleInfo);
        hasIndexedModuleInfo = true;
      }
      lifecycle.onCommit?.(transactionId);
      notifyListeners([childMountId]);
      if (isBrowser && strategy === 'matched-then-idle') {
        scheduleIdleCompletion(childMountId);
      }

      if (
        childMatch &&
        isResolvedRemoteRoute(childMatch.route) &&
        childMatch.route.discoverChildren
      ) {
        await discoverNestedChildrenIfNeeded(
          childMount,
          childMatch.route,
          childMatch.matchedBasename,
          target,
          signal,
          depth + 1,
          visited,
        );
      }
    } catch (error) {
      lifecycle.onDiscard?.(transactionId, error);
      throw error;
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  };

  const resolveRouteInternal = (
    pathname: string,
    callOptions: EnsureRouteOptions & {
      preferredPriority?: DiscoveryPriority;
      allowEscalation?: boolean;
    } = {},
  ): Promise<RemoteRoute | undefined> => {
    const mountId = callOptions.mountId ?? 'root';
    const target = normalizeTarget(
      { pathname, search: callOptions.search },
      getLocation,
    );
    const mount = mounts.get(mountId);
    if (!mount) {
      return discover({
        pathname: target.pathname,
        search: target.search,
        signal: callOptions.signal,
        timeoutMs: callOptions.timeoutMs,
      }).then(
        discovered =>
          discovered.contexts.find(c => c.mountId === mountId)?.matchedRoute,
      );
    }

    const findMatch = () => {
      if (callOptions.routePattern !== undefined) {
        const normalized = normalizeRoutePattern(callOptions.routePattern);
        const byPattern = mount.routesByPattern.get(normalized);
        if (byPattern) {
          const matched = matchDynamicRoute(
            [byPattern],
            target.pathname,
            mount.basename,
          );
          return {
            route: byPattern,
            matchedBasename: matched?.matchedBasename ?? mount.basename,
          };
        }
      }
      return matchDynamicRoute(
        getEffectiveMountRoutes(mount),
        target.pathname,
        mount.basename,
      );
    };

    const initialMatch = findMatch();
    if (initialMatch && isRouteReadyInMemory(initialMatch.route)) {
      const readyRoute = initialMatch.route;
      activateRouteModules([readyRoute], undefined, {
        consumer: mount.consumer,
        mountId: mount.mountId,
        target: target.key,
      });
      return discoverNestedChildrenIfNeeded(
        mount,
        readyRoute,
        initialMatch.matchedBasename,
        target,
        callOptions.signal,
      ).then(() => readyRoute);
    }

    const dedupePattern =
      callOptions.routePattern !== undefined
        ? normalizeRoutePattern(callOptions.routePattern)
        : initialMatch
          ? normalizeRoutePattern(initialMatch.route.route)
          : target.pathname;
    const dedupeKey = `${mountId}::${dedupePattern}`;

    const existingPromise = inFlightRouteResolutions.get(dedupeKey);
    if (existingPromise) {
      return existingPromise;
    }

    const allowEscalation = callOptions.allowEscalation ?? true;
    const priority = callOptions.preferredPriority ?? 'high';

    const workPromise = (async (): Promise<RemoteRoute | undefined> => {
      let resolved: RemoteRoute | undefined;
      let skipFallbackRouteFetch = false;

      // Stage 3A: Queued in requestIdleCallback -> cancel idle & escalate to priority: 'high'.
      if (
        allowEscalation &&
        strategy === 'matched-then-idle' &&
        mount.completionStatus === 'scheduled'
      ) {
        await startCompletion(mount, 'high');
        const afterEscalation = findMatch();
        if (afterEscalation && isRouteReadyInMemory(afterEscalation.route)) {
          resolved = afterEscalation.route;
        }
      } else if (
        // Stage 3B: Low-priority completion already in-flight -> keep it running
        // AND race a concurrent priority: 'high' single-route request!
        allowEscalation &&
        strategy === 'matched-then-idle' &&
        mount.completionStatus === 'in-flight' &&
        mount.completionPromise
      ) {
        skipFallbackRouteFetch = true;
        const routeController = new AbortController();
        const completionLeg = mount.completionPromise;
        const routeLeg = fetchSingleRoute(
          mount,
          target,
          'high',
          routeController.signal,
        );
        // Prevent unhandled rejection when the losing leg settles later.
        void routeLeg.catch(() => {});

        resolved = await new Promise<RemoteRoute | undefined>(
          (resolveRace, rejectRace) => {
            let settled = false;
            let failures = 0;
            let lastError: unknown;

            const finishWith = (route: RemoteRoute | undefined) => {
              if (settled) return;
              settled = true;
              resolveRace(route);
            };
            const failWith = (err: unknown) => {
              if (settled) return;
              if (isSnapshotExpiredError(err)) {
                settled = true;
                routeController.abort();
                mount.completionController?.abort();
                rejectRace(err);
                return;
              }
              failures += 1;
              lastError = err;
              if (failures >= 2) {
                settled = true;
                rejectRace(lastError);
              }
            };

            // Leg 1: Background full completion wins -> abort single-route request!
            completionLeg.then(
              () => {
                if (settled) return;
                const afterCompletion = findMatch();
                if (
                  afterCompletion &&
                  isRouteReadyInMemory(afterCompletion.route)
                ) {
                  routeController.abort();
                  finishWith(afterCompletion.route);
                } else {
                  // Completion finished without resolving this route; let routeLeg decide.
                  failures += 1;
                  if (failures >= 2) {
                    finishWith(undefined);
                  }
                }
              },
              err => failWith(err),
            );

            // Leg 2: High-priority single-route wins -> mount immediately while
            // leaving completionLeg running silently to populate the cache!
            routeLeg.then(
              route => {
                if (settled) return;
                if (route && isRouteReadyInMemory(route)) {
                  finishWith(route);
                } else if (route) {
                  // Route returned without required versioned moduleInfo; let activation throw UNRESOLVED_VERSION or wait if completion still running.
                  finishWith(route);
                } else {
                  failures += 1;
                  if (failures >= 2) {
                    finishWith(undefined);
                  }
                }
              },
              err => failWith(err),
            );
          },
        );
      }

      // Stage 3C: on-demand, idle/failed completion, or fallback single-route lookup.
      if (!resolved && !skipFallbackRouteFetch) {
        const controller = new AbortController();
        const onAbort = () => controller.abort(callOptions.signal?.reason);
        callOptions.signal?.addEventListener('abort', onAbort, { once: true });
        try {
          resolved = await fetchSingleRoute(
            mount,
            target,
            priority,
            controller.signal,
          );
        } finally {
          callOptions.signal?.removeEventListener('abort', onAbort);
        }
      }

      if (!resolved) {
        const finalMatch = findMatch();
        if (finalMatch && isResolvedRemoteRoute(finalMatch.route)) {
          resolved = finalMatch.route;
        }
      }

      if (resolved) {
        activateRouteModules([resolved], undefined, {
          consumer: mount.consumer,
          mountId: mount.mountId,
          target: target.key,
        });
        const finalMatch = findMatch();
        await discoverNestedChildrenIfNeeded(
          mount,
          resolved,
          finalMatch?.matchedBasename ?? mount.basename,
          target,
          callOptions.signal,
        );
      }

      return resolved;
    })().finally(() => {
      if (inFlightRouteResolutions.get(dedupeKey) === workPromise) {
        inFlightRouteResolutions.delete(dedupeKey);
      }
    });

    inFlightRouteResolutions.set(dedupeKey, workPromise);
    return workPromise;
  };

  const ensureRouteResolved = (
    pathname: string,
    callOptions?: EnsureRouteOptions,
  ): Promise<RemoteRoute | undefined> =>
    resolveRouteInternal(pathname, {
      ...callOptions,
      preferredPriority: 'high',
      allowEscalation: true,
    });

  const prefetch = async (
    pathname: string,
    callOptions?: PrefetchOptions,
  ): Promise<RemoteRoute | undefined> => {
    const resolved = await resolveRouteInternal(pathname, {
      mountId: callOptions?.mountId,
      search: callOptions?.search,
      signal: callOptions?.signal,
      preferredPriority: 'low',
      // Prefetching a single menu item should not prematurely escalate full completion.
      allowEscalation: false,
    });
    if (resolved && callOptions?.preloadAssets !== false) {
      const instance = resolveInstance();
      if (instance && typeof instance.preloadRemote === 'function') {
        void Promise.resolve(
          instance.preloadRemote([
            {
              nameOrAlias: resolved.moduleName,
              exposes: [resolved.expose],
              resourceCategory: 'sync',
              share: false,
              depsRemote: false,
            },
          ]),
        ).catch(() => {});
      }
    }
    return resolved;
  };

  const isChildChainReadyForPathname = (
    parentMount: MountState,
    route: RemoteRoute,
    pathname: string,
  ): boolean => {
    let currentMount = parentMount;
    let currentRoute: RemoteRoute = route;
    const visited = new Set<string>();

    while (currentRoute.discoverChildren) {
      const matched = matchDynamicRoute(
        [currentRoute],
        pathname,
        currentMount.basename,
      );
      if (!matched) {
        return false;
      }
      const childMountId = deriveMountId(
        currentMount.mountId,
        matched.matchedBasename,
        currentRoute.moduleName,
        currentRoute.expose,
      );
      if (visited.has(childMountId)) return true;
      visited.add(childMountId);

      const childMount = mounts.get(childMountId);
      if (!childMount) {
        return false;
      }

      const childRoutes = getEffectiveMountRoutes(childMount);
      const childMatch = matchDynamicRoute(
        childRoutes,
        pathname,
        childMount.basename,
      );
      if (!childMatch) {
        const hasTarget = [...childMount.routesByTarget.keys()].some(
          k => k === pathname || k.startsWith(`${pathname}?`),
        );
        if (!hasTarget && childMount.completionStatus !== 'completed') {
          return false;
        }
        return true;
      }
      if (!isRouteReadyInMemory(childMatch.route)) {
        return false;
      }
      currentMount = childMount;
      currentRoute = childMatch.route;
    }

    return true;
  };

  const getResolvedRouteSync = (
    mountId: string,
    routePattern: string,
    pathname?: string,
  ): RemoteRoute | undefined => {
    const mount = mounts.get(mountId);
    if (!mount) return undefined;
    const normalized = normalizeRoutePattern(routePattern);
    const route = mount.routesByPattern.get(normalized);
    if (!route || !isRouteReadyInMemory(route)) {
      return undefined;
    }
    if (
      pathname !== undefined &&
      route.discoverChildren &&
      !isChildChainReadyForPathname(mount, route, pathname)
    ) {
      return undefined;
    }
    return route;
  };

  const ensureRouteModuleActivated = (
    route: RemoteRoute,
    mountId: string,
    target = route.route,
  ): void => {
    const mount = mounts.get(mountId);
    activateRouteModules([route], undefined, {
      consumer: mount?.consumer ?? null,
      mountId,
      target,
    });
  };

  const hasRouteForPathname = (pathname: string, mountId = 'root'): boolean => {
    const mount = mounts.get(mountId);
    if (!mount) return false;
    return Boolean(
      matchDynamicRoute(
        getEffectiveMountRoutes(mount),
        pathname,
        mount.basename,
      ),
    );
  };

  const getRoutesForMount = (mountId: string): readonly DiscoveredRoute[] => {
    const mount = mounts.get(mountId);
    return mount ? getEffectiveMountRoutes(mount) : [];
  };

  const getMountContext = (mountId: string): DiscoveredContext | undefined => {
    const mount = mounts.get(mountId);
    return mount ? buildDiscoveredContext(mount) : undefined;
  };

  const service: DiscoveryService = {
    discover,
    ensureRouteResolved,
    prefetch,
    getRoutesForMount,
    getMountContext,
  };

  const dehydrate = (): SerializedDiscoveryState | undefined => {
    if (!mounts.size) return undefined;
    const target = lastTarget ?? getLocation();
    const targetKey = `${target.pathname}${target.search}`;

    const matchedRoutesForPayload: RemoteRoute[] = [];
    const contexts = [...mounts.values()].map(mount => {
      const allRoutes = getEffectiveMountRoutes(mount);
      const matched =
        mount.matchedByTarget.get(targetKey) ??
        matchDynamicRoute(allRoutes, target.pathname, mount.basename)?.route;
      const matchedPattern = matched
        ? normalizeRoutePattern(matched.route)
        : undefined;
      const matchedResolved = isResolvedRemoteRoute(matched)
        ? matched
        : undefined;

      if (matchedResolved) {
        matchedRoutesForPayload.push(matchedResolved);
      }

      const allRoutesReady =
        allRoutes.length > 0 && allRoutes.every(r => isRouteReadyInMemory(r));

      if (strategy === 'eager') {
        return {
          mountId: mount.mountId,
          ...(mount.parentMountId
            ? { parentMountId: mount.parentMountId }
            : {}),
          consumer: mount.consumer,
          basename: mount.basename,
          routes: allRoutes,
          ...(matchedResolved ? { matchedRoute: matchedResolved } : {}),
          ...(mount.sid !== undefined ? { sid: mount.sid } : {}),
        };
      }

      // Respect explicit `hasCompletion: false` when all routes are already resolved,
      // avoiding unnecessary client `phase: 'completion'` requests for SSR-only resolvers.
      if (mount.explicitNoCompletion && allRoutesReady) {
        for (const route of allRoutes) {
          if (isResolvedRemoteRoute(route)) {
            matchedRoutesForPayload.push(route);
          }
        }
        return {
          mountId: mount.mountId,
          ...(mount.parentMountId
            ? { parentMountId: mount.parentMountId }
            : {}),
          consumer: mount.consumer,
          basename: mount.basename,
          routes: allRoutes,
          ...(matchedResolved ? { matchedRoute: matchedResolved } : {}),
          ...(mount.sid !== undefined ? { sid: mount.sid } : {}),
          hasCompletion: false,
        };
      }

      // Stage 1 ('matched-then-idle' & 'on-demand'):
      // Serialize full route list with ONLY matched route fully addressed and
      // all unmatched sibling routes projected to pure lightweight skeletons.
      let hasUnmatchedOrSkeleton = mount.hasCompletion;
      const slimRoutes: DiscoveredRoute[] = allRoutes.map(route => {
        const pattern = normalizeRoutePattern(route.route);
        if (matchedPattern !== undefined && pattern === matchedPattern) {
          if (!isResolvedRemoteRoute(route)) {
            hasUnmatchedOrSkeleton = true;
          }
          return route;
        }
        hasUnmatchedOrSkeleton = true;
        return toRouteSkeleton(route);
      });

      return {
        mountId: mount.mountId,
        ...(mount.parentMountId ? { parentMountId: mount.parentMountId } : {}),
        consumer: mount.consumer,
        basename: mount.basename,
        routes: slimRoutes,
        ...(matchedResolved ? { matchedRoute: matchedResolved } : {}),
        ...(mount.sid !== undefined ? { sid: mount.sid } : {}),
        ...(hasUnmatchedOrSkeleton ? { hasCompletion: true } : {}),
      };
    });

    let serializedModuleInfo: GlobalModuleInfo | undefined;
    if (hasIndexedModuleInfo) {
      if (strategy === 'eager') {
        const projected = projectAllModuleInfo(
          indexedModuleInfo,
          snapshotOptions,
        );
        if (Object.keys(projected).length > 0) {
          serializedModuleInfo = projected;
        }
      } else {
        const scoped = selectScopedModuleInfo(
          indexedModuleInfo,
          matchedRoutesForPayload,
          snapshotOptions,
        );
        if (Object.keys(scoped).length > 0) {
          serializedModuleInfo = scoped;
        }
      }
    }

    let lifecycleState: unknown;
    try {
      lifecycleState = lifecycle.dehydrate?.();
    } catch (error) {
      console.error(error);
    }

    return {
      version: 1,
      target,
      contexts,
      ...(serializedModuleInfo ? { moduleInfo: serializedModuleInfo } : {}),
      ...(lifecycleState !== undefined ? { lifecycleState } : {}),
    };
  };

  const hydrate = (state: SerializedDiscoveryState): void => {
    if (!state || state.version !== 1 || !Array.isArray(state.contexts)) {
      return;
    }
    const targetKey = `${state.target.pathname}${state.target.search}`;
    const layers: StagedLayer[] = state.contexts.map((ctx, index) => {
      const validated = validateRemoteRoutes(
        ctx.routes,
        ctx.consumer,
        ctx.mountId,
        targetKey,
      );
      const matchedRoute =
        ctx.matchedRoute ??
        matchDynamicRoute(validated, state.target.pathname, ctx.basename)
          ?.route;
      return {
        mountId: ctx.mountId,
        parentMountId: ctx.parentMountId,
        consumer: ctx.consumer,
        basename: ctx.basename,
        routes: validated,
        matchedRoute,
        moduleInfo: index === 0 ? state.moduleInfo : undefined,
        sid: ctx.sid,
        hasCompletion: ctx.hasCompletion,
      };
    });

    registerMFModulesForLayers(layers, targetKey);

    const touched: string[] = [];
    for (const layer of layers) {
      const routesByPattern = new Map<string, DiscoveredRoute>();
      for (const route of layer.routes) {
        routesByPattern.set(normalizeRoutePattern(route.route), route);
      }
      mounts.set(layer.mountId, {
        mountId: layer.mountId,
        parentMountId: layer.parentMountId,
        consumer: layer.consumer,
        basename: layer.basename,
        routesByPattern,
        routesByTarget: new Map([[targetKey, layer.routes]]),
        matchedByTarget: new Map([[targetKey, layer.matchedRoute]]),
        sid: layer.sid,
        hasCompletion: Boolean(layer.hasCompletion),
        explicitNoCompletion: layer.hasCompletion === false,
        completionStatus: 'idle',
      });
      touched.push(layer.mountId);
    }
    if (state.moduleInfo && typeof state.moduleInfo === 'object') {
      Object.assign(indexedModuleInfo, state.moduleInfo);
      hasIndexedModuleInfo = true;
    }
    lastTarget = state.target;
    if (state.lifecycleState !== undefined) {
      lifecycle.hydrate?.(state.lifecycleState);
    }
    notifyListeners(touched);

    // Stage 2: After SSR hydration in browser, schedule idle low-priority completion.
    if (isBrowser && strategy === 'matched-then-idle') {
      for (const mountId of touched) {
        scheduleIdleCompletion(mountId);
      }
    }
  };

  const dispose = () => {
    disposed = true;
    for (const mount of mounts.values()) {
      mount.cancelIdleHandle?.();
      mount.cancelIdleHandle = undefined;
      mount.completionController?.abort(new Error('Discovery store disposed'));
      mount.completionController = undefined;
    }
    for (const task of inFlight.values()) {
      task.controller.abort(new Error('Discovery store disposed'));
    }
    inFlight.clear();
    inFlightRouteResolutions.clear();
    listeners.clear();
  };

  return {
    autoRoutes,
    strategy,
    service,
    getFederationInstance: () => resolveInstance(),
    discover,
    ensureRouteResolved,
    prefetch,
    getResolvedRouteSync,
    ensureRouteModuleActivated,
    hasRouteForPathname,
    getRoutesForMount,
    getMountContext,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    dehydrate,
    hydrate,
    dispose,
  };
}
