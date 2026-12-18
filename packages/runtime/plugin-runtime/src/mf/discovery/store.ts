import {
  type ModuleFederation,
  getInstance,
} from '@module-federation/enhanced/runtime';
import { prefetch as prefetchRemote } from '@module-federation/bridge-react/prefetch';
import { normalizeBasename } from '../location';
import {
  type DynamicServiceRemoteRecord,
  createModuleActivator,
  getDynamicServiceRemotes,
  isRouteReadyInMemory,
} from './activation';
import { DiscoveryError, isSnapshotExpiredError } from './errors';
import {
  assertSidMatches,
  createSnapshotExpirationHandler,
} from './expiration';
import {
  deriveMountId,
  isResolvedRemoteRoute,
  matchDynamicRoute,
  normalizeRoutePattern,
  validateRemoteRoutes,
} from './match';
import {
  type MountState,
  type StagedLayer,
  advanceMountSid,
  buildDiscoveredContext,
  getEffectiveMountRoutes,
  isStaleConcurrentSid,
  mergeRoutesIntoMount,
  upsertMountLayer,
} from './mountState';
import {
  dehydrateDiscoveryState,
  hydrateDiscoveryState,
} from './serialization';
import { mergeGlobalModuleInfo } from './snapshot';
import {
  type ApplicationRef,
  type DiscoverOptions,
  type DiscoverResult,
  type DiscoveredContext,
  type DiscoveredRoute,
  type DiscoveryContext,
  type DiscoveryLifecycle,
  type DiscoveryLoadFn,
  type DiscoveryLoadResult,
  type DiscoveryPhase,
  type DiscoveryPriority,
  type DiscoveryResolverModule,
  type DiscoveryService,
  type DiscoverySnapshotOptions,
  type DiscoveryStoreOptions,
  type DiscoveryStrategy,
  type EnsureRouteOptions,
  type GlobalModuleInfo,
  INTERNAL_CONSUMER_KEY,
  INTERNAL_MOUNT_ID_KEY,
  type IdleScheduleHandle,
  type PrefetchOptions,
  RemoteRoute,
  SerializedDiscoveryState,
} from './types';

export { getDynamicServiceRemotes, type DynamicServiceRemoteRecord };

const DEFAULT_MAX_DEPTH = 8;
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_IDLE_TIMEOUT_MS = 2_000;
const DEFAULT_MAX_RELOADS = 2;
const DEFAULT_RELOAD_WINDOW_MS = 15_000;

interface InFlightTask {
  controller: AbortController;
  callers: number;
  promise: Promise<DiscoverResult>;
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
  return { pathname, search, key: `${pathname}${search}` };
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
    strictSid = false,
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

  const indexModuleInfo = (
    moduleInfo?: GlobalModuleInfo,
    mergeOptions?: { preserveExisting?: boolean },
  ) => {
    if (moduleInfo && typeof moduleInfo === 'object') {
      mergeGlobalModuleInfo(indexedModuleInfo, moduleInfo, mergeOptions);
      hasIndexedModuleInfo = true;
    }
  };

  const activator = createModuleActivator({
    strategy,
    strictSid,
    indexedModuleInfo,
    resolveInstance,
  });

  const handleSnapshotExpired = createSnapshotExpirationHandler({
    isBrowser,
    maxReloads,
    reloadWindowMs,
    reloadPage,
    resolver,
    mounts,
    onDiagnostic,
  });

  const safeDiscard = (transactionId: string, error: unknown) => {
    try {
      lifecycle.onDiscard?.(transactionId, error);
    } catch (discardError) {
      console.error(discardError);
    }
  };

  const notifyListeners = (mountIds: readonly string[]) => {
    for (const listener of listeners) {
      try {
        listener(mountIds);
      } catch (error) {
        console.error(error);
      }
    }
  };

  const isRouteReady = (
    route: DiscoveredRoute | undefined,
    extraModuleInfo?: GlobalModuleInfo,
  ): route is RemoteRoute =>
    isRouteReadyInMemory(route, indexedModuleInfo, extraModuleInfo);

  const getCachedChain = (
    pathname: string,
    _search: string,
    targetKey: string,
  ): DiscoveredContext[] | undefined => {
    const rootMount = mounts.get('root');
    if (!rootMount || !rootMount.targets.has(targetKey)) {
      return undefined;
    }
    const contexts: DiscoveredContext[] = [];
    let currentMount: MountState | undefined = rootMount;
    const visited = new Set<string>();

    while (currentMount) {
      if (!currentMount.targets.has(targetKey)) {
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
      if (matched && !isRouteReady(matched.route)) {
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
        ...(currentMount.hasCompletion === true ? { hasCompletion: true } : {}),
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

  const needsCompletion = (mount: MountState): boolean => {
    if (disposed || !isBrowser || strategy !== 'matched-then-idle') {
      return false;
    }
    if (mount.completionStatus === 'completed') {
      return false;
    }
    if (mount.hasCompletion === true) {
      return true;
    }
    for (const route of mount.routesByPattern.values()) {
      if (!isRouteReady(route)) {
        return true;
      }
    }
    // Respect explicit `hasCompletion: false` when all routes in this mount are already resolved.
    if (mount.hasCompletion === false) {
      return false;
    }
    return (
      typeof resolver?.loadCompletion === 'function' &&
      mount.completionStatus === 'idle'
    );
  };

  /**
   * Shared stateless context + validation + index-merge helper for Stage 2
   * (`completion`) and Stage 3 (`route`) calls; each caller retains its own
   * commit point, AbortSignal, error recovery, and activation boundaries.
   */
  const executeMountPhaseFetch = async (params: {
    mount: MountState;
    fn: DiscoveryLoadFn;
    phase: 'completion' | 'route';
    priority: DiscoveryPriority;
    pathname: string;
    search: string;
    targetKey: string;
    transactionId: string;
    signal: AbortSignal;
    abortMessage: string;
    invalidResultMessage: string;
  }): Promise<void> => {
    const {
      mount,
      fn,
      phase,
      priority,
      pathname,
      search,
      targetKey,
      transactionId,
      signal,
      abortMessage,
      invalidResultMessage,
    } = params;

    const expectedGeneration = mount.generation;
    const requestSidEpoch = mount.sidEpoch;
    const buildPhaseCtx = (): DiscoveryContext => ({
      consumer: mount.consumer,
      pathname,
      search,
      basename: mount.basename,
      mountId: mount.mountId,
      ...(mount.parentMountId ? { parentMountId: mount.parentMountId } : {}),
      transactionId,
      signal,
      phase,
      priority,
      ...(mount.sid !== undefined ? { sid: mount.sid } : {}),
    });

    const validatePhaseResult = (candidate: unknown) => {
      if (
        disposed ||
        signal.aborted ||
        mount.generation !== expectedGeneration
      ) {
        throw (
          signal.reason ??
          new DiscoveryError(abortMessage, {
            code: 'ABORTED',
            target: targetKey,
            mountId: mount.mountId,
          })
        );
      }
      if (!candidate || typeof candidate !== 'object') {
        throw new DiscoveryError(invalidResultMessage, {
          code: 'INVALID_RESULT',
          target: targetKey,
          consumer: mount.consumer,
          mountId: mount.mountId,
        });
      }
      return candidate as Awaited<ReturnType<DiscoveryLoadFn>>;
    };

    let rawResult = validatePhaseResult(
      await Promise.resolve(fn(buildPhaseCtx())),
    );
    let preserveExistingResolved = false;

    if (
      !strictSid &&
      isStaleConcurrentSid(mount, requestSidEpoch, rawResult.sid)
    ) {
      rawResult = validatePhaseResult(
        await Promise.resolve(fn(buildPhaseCtx())),
      );
      if (isStaleConcurrentSid(mount, 0, rawResult.sid)) {
        if (phase === 'completion') {
          return;
        }
        preserveExistingResolved = true;
      }
    }

    if (strictSid) {
      assertSidMatches(mount, rawResult.sid);
    }

    const validatedRoutes = validateRemoteRoutes(
      rawResult.routes,
      mount.consumer,
      mount.mountId,
      targetKey,
    );

    // Index routes and moduleInfo into memory ONLY; never eagerly call
    // addGlobalSnapshot or instance.registerRemotes for unvisited siblings.
    mergeRoutesIntoMount(mount, validatedRoutes, {
      preserveResolved: preserveExistingResolved,
    });
    indexModuleInfo(rawResult.moduleInfo, {
      preserveExisting: preserveExistingResolved,
    });
    if (!preserveExistingResolved) {
      advanceMountSid(mount, rawResult.sid);
    }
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
    const expectedGeneration = mount.generation;
    mount.completionStatus = 'in-flight';
    mount.completionController = controller;

    const promise = (async () => {
      try {
        await executeMountPhaseFetch({
          mount,
          fn: completionFn,
          phase: 'completion',
          priority,
          pathname: mount.basename,
          search: '',
          targetKey: mount.basename,
          transactionId,
          signal: controller.signal,
          abortMessage: 'Background completion aborted.',
          invalidResultMessage:
            'Application discovery completion must return an object containing routes.',
        });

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
        safeDiscard(transactionId, error);
        const isCurrent =
          mount.completionController === controller &&
          mount.generation === expectedGeneration;
        if (isCurrent) {
          mount.completionController = undefined;
          mount.completionPromise = undefined;
          if (mount.completionStatus === 'in-flight') {
            mount.completionStatus = 'failed';
          }
        }
        if (
          isCurrent &&
          !controller.signal.aborted &&
          isSnapshotExpiredError(error)
        ) {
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
          outcome:
            controller.signal.aborted || !isCurrent ? 'aborted' : 'error',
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
      await executeMountPhaseFetch({
        mount,
        fn: routeFn,
        phase: 'route',
        priority,
        pathname: target.pathname,
        search: target.search,
        targetKey: target.key,
        transactionId,
        signal,
        abortMessage: `Single-route discovery aborted for "${target.key}".`,
        invalidResultMessage:
          'Application discovery route loader must return an object containing routes.',
      });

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
      safeDiscard(transactionId, error);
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
        const requestSidEpoch = existingMount?.sidEpoch ?? 0;
        const buildDiscoverCtx = (sid?: string): DiscoveryContext => ({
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
          ...(sid !== undefined ? { sid } : {}),
          ...(!isBrowser && request ? { request } : {}),
        });

        const validateDiscoverResult = (candidate: unknown) => {
          assertActive();
          if (!candidate || typeof candidate !== 'object') {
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
          return candidate as Awaited<ReturnType<DiscoveryLoadFn>>;
        };

        let rawCandidate: unknown;
        if (
          isBrowser &&
          depth === 0 &&
          currentMountId === 'root' &&
          cacheMode === 'default'
        ) {
          const earlySlot = (
            globalThis as unknown as {
              __MODERN_EARLY_DISCOVERY__?: {
                pathname?: string;
                search?: string;
                promise?: Promise<DiscoveryLoadResult>;
              };
            }
          ).__MODERN_EARLY_DISCOVERY__;
          if (
            earlySlot &&
            earlySlot.pathname === target.pathname &&
            earlySlot.search === target.search &&
            earlySlot.promise
          ) {
            delete (
              globalThis as unknown as { __MODERN_EARLY_DISCOVERY__?: unknown }
            ).__MODERN_EARLY_DISCOVERY__;
            try {
              rawCandidate = await callWithTimeout(
                Promise.resolve(earlySlot.promise),
              );
            } catch {
              rawCandidate = undefined;
            }
          }
        }
        if (rawCandidate === undefined) {
          hookCalls += 1;
          rawCandidate = await callWithTimeout(
            Promise.resolve(loadFn(buildDiscoverCtx(existingMount?.sid))),
          );
        }
        let rawResult = validateDiscoverResult(rawCandidate);
        let preserveExistingResolved = false;

        const latestMount = mounts.get(currentMountId);
        if (
          cacheMode === 'default' &&
          !strictSid &&
          latestMount &&
          isStaleConcurrentSid(latestMount, requestSidEpoch, rawResult.sid)
        ) {
          hookCalls += 1;
          rawResult = validateDiscoverResult(
            await callWithTimeout(
              Promise.resolve(loadFn(buildDiscoverCtx(latestMount.sid))),
            ),
          );
          const afterRetryMount = mounts.get(currentMountId);
          if (
            afterRetryMount &&
            isStaleConcurrentSid(afterRetryMount, 0, rawResult.sid)
          ) {
            preserveExistingResolved = true;
          }
        }

        const currentCommittedMount = mounts.get(currentMountId);
        if (strictSid && currentCommittedMount) {
          assertSidMatches(currentCommittedMount, rawResult.sid);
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
        const preservedMatched =
          preserveExistingResolved && matched && currentCommittedMount
            ? currentCommittedMount.routesByPattern.get(
                normalizeRoutePattern(matched.route.route),
              )
            : undefined;
        const effectiveMatchedRoute = isResolvedRemoteRoute(preservedMatched)
          ? preservedMatched
          : matched?.route;

        stagedLayers.push({
          mountId: currentMountId,
          parentMountId: currentParentMountId,
          consumer: currentConsumer,
          basename: currentBasename,
          routes: validatedRoutes,
          matchedRoute: effectiveMatchedRoute,
          moduleInfo: rawResult.moduleInfo,
          sid: preserveExistingResolved
            ? currentCommittedMount?.sid
            : rawResult.sid,
          hasCompletion: rawResult.hasCompletion,
          ...(preserveExistingResolved
            ? { preserveExistingResolved: true }
            : {}),
        });

        if (
          !matched ||
          !isResolvedRemoteRoute(effectiveMatchedRoute) ||
          !effectiveMatchedRoute.discoverChildren
        ) {
          break;
        }

        const nextBasename = matched.matchedBasename;
        if (nextBasename === currentBasename && depth > 0) {
          throw new DiscoveryError(
            `Application discovery did not advance basename ("${currentBasename}") at module "${effectiveMatchedRoute.moduleName}".`,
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
          effectiveMatchedRoute.moduleName,
          effectiveMatchedRoute.expose,
        );
        currentConsumer = {
          moduleName: effectiveMatchedRoute.moduleName,
          expose: effectiveMatchedRoute.expose,
          versionOrUrl: effectiveMatchedRoute.versionOrUrl,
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
      activator.registerMFModulesForLayers(stagedLayers, target.key);

      // Commit staged layers atomically.
      const touchedMounts: string[] = [];
      for (const layer of stagedLayers) {
        if (cacheMode === 'reload') {
          for (const key of [...inFlightRouteResolutions.keys()]) {
            if (key.startsWith(`${layer.mountId}::`)) {
              inFlightRouteResolutions.delete(key);
            }
          }
        }
        upsertMountLayer(mounts, layer, target.key, cacheMode);
        touchedMounts.push(layer.mountId);
        indexModuleInfo(layer.moduleInfo, {
          preserveExisting: layer.preserveExistingResolved,
        });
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
        ...(layer.hasCompletion === true ? { hasCompletion: true } : {}),
      }));

      return {
        target: { pathname: target.pathname, search: target.search },
        contexts: Object.freeze(contexts),
      };
    } catch (error) {
      safeDiscard(transactionId, error);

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
      task = { controller, callers: 0, promise };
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

  /**
   * Discover missing nested children after a parent route has already committed.
   * Each child layer owns its own transaction with a single terminal state
   * (`onCommit` OR `onDiscard`): grandchild recursion runs strictly AFTER the
   * current child layer has exited its `try/catch` and committed.
   */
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
    if (disposed || signal?.aborted) {
      throw (
        signal?.reason ??
        new DiscoveryError(
          `Nested application discovery aborted for "${target.key}".`,
          { code: 'ABORTED', target: target.key, depth },
        )
      );
    }

    const childMountId = deriveMountId(
      parentMount.mountId,
      matchedBasename,
      resolved.moduleName,
      resolved.expose,
    );
    if (visited.has(childMountId)) return;
    visited.add(childMountId);

    const existingChild = mounts.get(childMountId);
    if (existingChild?.targets.has(target.key)) {
      const existingMatch = matchDynamicRoute(
        getEffectiveMountRoutes(existingChild),
        target.pathname,
        existingChild.basename,
      );
      if (
        existingMatch &&
        isResolvedRemoteRoute(existingMatch.route) &&
        isRouteReady(existingMatch.route)
      ) {
        activator.activateRouteModules([existingMatch.route], undefined, {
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
    const startedAt = Date.now();
    const transactionId = `tx_${++txCounter}_${startedAt}`;
    const childConsumer: ApplicationRef = {
      moduleName: resolved.moduleName,
      expose: resolved.expose,
      versionOrUrl: resolved.versionOrUrl,
    };
    const childPhase: DiscoveryPhase =
      strategy === 'eager' ? 'eager' : 'initial';

    let committedChildMount: MountState | undefined;
    let nextChildMatch:
      { route: RemoteRoute; matchedBasename: string } | undefined;

    try {
      const childRequestSidEpoch = existingChild?.sidEpoch ?? 0;
      const buildChildCtx = (sid?: string): DiscoveryContext => ({
        consumer: childConsumer,
        pathname: target.pathname,
        search: target.search,
        basename: matchedBasename,
        mountId: childMountId,
        parentMountId: parentMount.mountId,
        transactionId,
        signal: controller.signal,
        phase: childPhase,
        priority: 'high',
        ...(sid !== undefined ? { sid } : {}),
      });

      const assertChildNotAborted = () => {
        if (disposed || controller.signal.aborted) {
          throw (
            controller.signal.reason ??
            new DiscoveryError(
              `Nested application discovery aborted for "${target.key}".`,
              {
                code: 'ABORTED',
                target: target.key,
                consumer: childConsumer,
                mountId: childMountId,
                depth,
              },
            )
          );
        }
      };

      let rawChild = await Promise.resolve(
        loadFn(buildChildCtx(existingChild?.sid)),
      );
      assertChildNotAborted();
      if (!rawChild || typeof rawChild !== 'object') {
        lifecycle.onCommit?.(transactionId);
        return;
      }

      let preserveChildResolved = false;
      const latestChild = mounts.get(childMountId);
      if (
        !strictSid &&
        latestChild &&
        isStaleConcurrentSid(latestChild, childRequestSidEpoch, rawChild.sid)
      ) {
        rawChild = await Promise.resolve(
          loadFn(buildChildCtx(latestChild.sid)),
        );
        assertChildNotAborted();
        if (!rawChild || typeof rawChild !== 'object') {
          lifecycle.onCommit?.(transactionId);
          return;
        }
        const afterRetryChild = mounts.get(childMountId);
        if (
          afterRetryChild &&
          isStaleConcurrentSid(afterRetryChild, 0, rawChild.sid)
        ) {
          preserveChildResolved = true;
        }
      }

      const currentCommittedChild = mounts.get(childMountId);
      if (strictSid && currentCommittedChild) {
        assertSidMatches(currentCommittedChild, rawChild.sid);
      }

      const childRoutes = validateRemoteRoutes(
        rawChild.routes,
        childConsumer,
        childMountId,
        target.key,
      );
      const childMatch = matchDynamicRoute(
        childRoutes,
        target.pathname,
        matchedBasename,
      );
      const preservedChildMatch =
        preserveChildResolved && childMatch && currentCommittedChild
          ? currentCommittedChild.routesByPattern.get(
              normalizeRoutePattern(childMatch.route.route),
            )
          : undefined;
      const effectiveChildMatch = isResolvedRemoteRoute(preservedChildMatch)
        ? preservedChildMatch
        : childMatch?.route;

      const layer: StagedLayer = {
        mountId: childMountId,
        parentMountId: parentMount.mountId,
        consumer: childConsumer,
        basename: matchedBasename,
        routes: childRoutes,
        matchedRoute: effectiveChildMatch,
        moduleInfo: rawChild.moduleInfo,
        sid: preserveChildResolved ? currentCommittedChild?.sid : rawChild.sid,
        hasCompletion: rawChild.hasCompletion,
        ...(preserveChildResolved ? { preserveExistingResolved: true } : {}),
      };
      activator.registerMFModulesForLayers([layer], target.key);

      committedChildMount = upsertMountLayer(mounts, layer, target.key);
      indexModuleInfo(rawChild.moduleInfo, {
        preserveExisting: preserveChildResolved,
      });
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
        nextChildMatch = {
          route: childMatch.route,
          matchedBasename: childMatch.matchedBasename,
        };
      }
    } catch (error) {
      safeDiscard(transactionId, error);
      if (isSnapshotExpiredError(error)) {
        await handleSnapshotExpired(error, {
          pathname: target.pathname,
          search: target.search,
          targetKey: target.key,
          mountId: childMountId,
          consumer: childConsumer,
          depth,
          hookCalls: 1,
          startedAt,
          phase: childPhase,
          priority: 'high',
        });
        return;
      }
      throw error;
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }

    // Recurse AFTER the current child transaction has exited its try/catch so
    // a grandchild failure never invokes onDiscard on the already-committed tx.
    if (committedChildMount && nextChildMatch) {
      await discoverNestedChildrenIfNeeded(
        committedChildMount,
        nextChildMatch.route,
        nextChildMatch.matchedBasename,
        target,
        signal,
        depth + 1,
        visited,
      );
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
    if (initialMatch && isRouteReady(initialMatch.route)) {
      const readyRoute = initialMatch.route;
      activator.activateRouteModules([readyRoute], undefined, {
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
        if (afterEscalation && isRouteReady(afterEscalation.route)) {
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
                if (afterCompletion && isRouteReady(afterCompletion.route)) {
                  routeController.abort();
                  finishWith(afterCompletion.route);
                } else {
                  failures += 1;
                  if (failures >= 2) finishWith(undefined);
                }
              },
              err => failWith(err),
            );

            // Leg 2: High-priority single-route wins -> mount immediately while
            // leaving completionLeg running silently to populate the cache!
            routeLeg.then(
              route => {
                if (settled) return;
                if (route) {
                  finishWith(route);
                } else {
                  failures += 1;
                  if (failures >= 2) finishWith(undefined);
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
        activator.activateRouteModules([resolved], undefined, {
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
      if (instance) {
        const hasFullRuntime = Boolean(
          (instance as unknown as { snapshotHandler?: unknown })
            .snapshotHandler &&
          (instance as unknown as { remoteHandler?: unknown }).remoteHandler,
        );
        if (hasFullRuntime) {
          const cleanExpose = resolved.expose.replace(/^\.\//, '');
          const moduleId =
            !cleanExpose || cleanExpose === '.'
              ? resolved.moduleName
              : `${resolved.moduleName}/${cleanExpose}`;
          const rawSearch = callOptions?.search || '';
          const search =
            rawSearch && !rawSearch.startsWith('?')
              ? `?${rawSearch}`
              : rawSearch;
          const origin =
            typeof window !== 'undefined' && window.location?.origin
              ? window.location.origin
              : 'http://localhost';
          const targetUrl = `${origin}${pathname}${search}`;
          const parentMountId = callOptions?.mountId || 'root';
          const mount = mounts.get(parentMountId);
          const matchedBasename = mount
            ? matchDynamicRoute(
                getEffectiveMountRoutes(mount),
                pathname,
                mount.basename,
              )?.matchedBasename
            : undefined;
          const prefetchProps: Record<string, unknown> | undefined =
            matchedBasename !== undefined
              ? {
                  ...(resolved.props || {}),
                  [INTERNAL_MOUNT_ID_KEY]: deriveMountId(
                    parentMountId,
                    matchedBasename,
                    resolved.moduleName,
                    resolved.expose,
                  ),
                  [INTERNAL_CONSUMER_KEY]: {
                    moduleName: resolved.moduleName,
                    expose: resolved.expose,
                    versionOrUrl: resolved.versionOrUrl,
                  },
                }
              : resolved.props;
          void prefetchRemote({
            id: moduleId,
            instance: instance as ModuleFederation,
            url: targetUrl,
            ...(matchedBasename ? { basename: matchedBasename } : {}),
            ...(prefetchProps ? { props: prefetchProps } : {}),
            ...(callOptions?.signal ? { signal: callOptions.signal } : {}),
            preloadComponentResource: true,
          }).catch(() => {});
        } else if (typeof instance.preloadRemote === 'function') {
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
        const hasTarget = [...childMount.targets.keys()].some(
          k => k === pathname || k.startsWith(`${pathname}?`),
        );
        if (!hasTarget && childMount.completionStatus !== 'completed') {
          return false;
        }
        return true;
      }
      if (!isRouteReady(childMatch.route)) {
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
    if (!route || !isRouteReady(route)) {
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
    activator.activateRouteModules([route], undefined, {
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

  const dehydrate = (): SerializedDiscoveryState | undefined =>
    dehydrateDiscoveryState({
      mounts,
      target: lastTarget ?? getLocation(),
      strategy,
      indexedModuleInfo,
      hasIndexedModuleInfo,
      snapshotOptions,
      lifecycle,
    });

  const hydrate = (state: SerializedDiscoveryState): void => {
    const result = hydrateDiscoveryState({
      state,
      mounts,
      activator,
      indexModuleInfo,
      lifecycle,
    });
    if (!result) return;
    lastTarget = result.target;
    notifyListeners(result.touched);

    // Stage 2: After SSR hydration in browser, schedule idle low-priority completion.
    if (isBrowser && strategy === 'matched-then-idle') {
      for (const mountId of result.touched) {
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
