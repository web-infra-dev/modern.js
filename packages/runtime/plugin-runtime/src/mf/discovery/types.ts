import type { ModuleFederation } from '@module-federation/enhanced/runtime';
import type {
  ProjectModuleInfoOptions,
  SnapshotAssetsMode,
} from '@module-federation/sdk';
import type React from 'react';

export type DiscoveryPhase = 'initial' | 'completion' | 'route' | 'eager';
export type DiscoveryPriority = 'high' | 'low' | 'auto';
export type DiscoverySnapshotAssetsMode = SnapshotAssetsMode;

export type GlobalModuleInfo = Record<
  string,
  Record<string, unknown> | undefined
>;

export const DYNAMIC_ROUTE_SYMBOL = Symbol.for(
  'modern-js.router.dynamic-route',
);

export const DISCOVERY_DATA_SCRIPT_ID = '__MODERN_DISCOVERY_DATA__';

export const INTERNAL_MOUNT_ID_KEY = '__modern_mf_mount_id__';
export const INTERNAL_CONSUMER_KEY = '__modern_mf_consumer__';
export const INTERNAL_STORE_KEY = '__modern_mf_discovery_store__';

export type DiscoveryStrategy = 'matched-then-idle' | 'on-demand' | 'eager';

export interface DiscoverySnapshotOptions extends Pick<
  ProjectModuleInfoOptions,
  'assetsMode' | 'includeShared'
> {}

export interface DiscoveryRuntimePluginConfig {
  resolver?: DiscoveryResolverModule;
  autoRoutes?: boolean;
  strategy?: DiscoveryStrategy;
  snapshot?: DiscoverySnapshotOptions;
  idleTimeoutMs?: number;
  maxDepth?: number;
  timeoutMs?: number;
  /**
   * When `true`, reject `sid` drift with `SnapshotExpiredError`.
   * When `false` (default), merge the latest routes/`moduleInfo` and advance `mount.sid`.
   * @default false
   */
  strictSid?: boolean;
  fallback?: React.ReactNode | false;
}

export interface DiscoveryRuntimePlugin {
  name: string;
  post?: string[];
  setup: (api: any) => void;
}

/**
 * Lightweight navigation / routing skeleton without MF module addressing.
 * Unmatched sibling routes on initial load can carry only route matching and
 * optional display metadata (`title`, `meta`) without `moduleName`, `expose`,
 * `versionOrUrl`, or `moduleInfo`.
 */
export interface RouteSkeleton {
  route: string;
  title?: string;
  meta?: Record<string, unknown>;
  discoverChildren?: boolean;
  props?: Record<string, unknown>;
}

export interface RemoteRoute extends RouteSkeleton {
  route: string;
  moduleName: string;
  expose: string;
  versionOrUrl: string;
  discoverChildren: boolean;
  props?: Record<string, unknown>;
  /**
   * Optional rendering protocol hint passed to `createReactRemote`.
   * Required only for legacy producers (e.g. older Bridge/Vmok builds) whose
   * manifest does not emit `exposes[i].render` metadata.
   */
  render?: 'bridge' | 'component';
}

export type DiscoveredRoute = RemoteRoute | RouteSkeleton;

export type ApplicationRef = Pick<
  RemoteRoute,
  'moduleName' | 'expose' | 'versionOrUrl'
>;

export interface DiscoveryContext {
  consumer: ApplicationRef | null;
  pathname: string;
  search: string;
  basename: string;
  mountId: string;
  parentMountId?: string;
  transactionId: string;
  signal: AbortSignal;
  /** Discovery phase (`'initial' | 'completion' | 'route' | 'eager'`). */
  phase: DiscoveryPhase;
  /** Suggested fetch priority (`'low'` for idle completion, `'high'` for urgent navigation/escalation). */
  priority?: DiscoveryPriority;
  /** Expected snapshot consistency ID bound on initial load. */
  sid?: string;
  /** Present during Node SSR requests only; never serialized to the browser. */
  request?: Request;
}

export interface DiscoveryLoadResult {
  routes: DiscoveredRoute[];
  moduleInfo?: GlobalModuleInfo;
  /** Snapshot consistency ID used to validate consistency across progressive phases. */
  sid?: string;
  /** Explicit hint that unmatched sibling routes require background completion. */
  hasCompletion?: boolean;
}

export type DiscoveryLoadFn = (
  ctx: DiscoveryContext,
) => Promise<DiscoveryLoadResult> | DiscoveryLoadResult;

export interface SnapshotExpiredEvent {
  reason: string;
  error: Error;
  source?: string;
  expectedSid?: string;
  receivedSid?: string;
  pathname: string;
  search: string;
  mountId: string;
  consumer: ApplicationRef | null;
  reloadCount: number;
}

export type OnSnapshotExpired = (
  event: SnapshotExpiredEvent,
) => 'reload' | 'defer' | Promise<'reload' | 'defer'>;

export interface DiscoveryLifecycle {
  onCommit?: (transactionId: string) => void;
  onDiscard?: (transactionId: string, reason?: unknown) => void;
  dehydrate?: () => unknown;
  hydrate?: (state: unknown) => void;
}

export interface DiscoveryResolverModule {
  default?: DiscoveryLoadFn;
  load?: DiscoveryLoadFn;
  /** Optional dedicated hook for Stage 2 background completion. Falls back to `default`/`load` with `phase: 'completion'`. */
  loadCompletion?: DiscoveryLoadFn;
  /** Optional dedicated hook for Stage 3 / on-demand single-route resolution. Falls back to `default`/`load` with `phase: 'route'`. */
  loadRoute?: DiscoveryLoadFn;
  onSnapshotExpired?: OnSnapshotExpired;
  lifecycle?: DiscoveryLifecycle;
  onCommit?: DiscoveryLifecycle['onCommit'];
  onDiscard?: DiscoveryLifecycle['onDiscard'];
  dehydrate?: DiscoveryLifecycle['dehydrate'];
  hydrate?: DiscoveryLifecycle['hydrate'];
}

export interface DiscoverOptions {
  pathname?: string;
  search?: string;
  cache?: 'default' | 'reload';
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface EnsureRouteOptions {
  mountId?: string;
  routePattern?: string;
  search?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface PrefetchOptions {
  mountId?: string;
  search?: string;
  signal?: AbortSignal;
  /** Also warm MF runtime `preloadRemote` for sync JS/CSS assets after resolving metadata. @default true */
  preloadAssets?: boolean;
}

export interface DiscoveredContext {
  mountId: string;
  parentMountId?: string;
  consumer: ApplicationRef | null;
  basename: string;
  routes: readonly DiscoveredRoute[];
  matchedRoute?: RemoteRoute;
  sid?: string;
  hasCompletion?: boolean;
}

export interface DiscoverResult {
  target: {
    pathname: string;
    search: string;
  };
  contexts: readonly DiscoveredContext[];
}

export interface DiscoveryService {
  discover(options?: DiscoverOptions): Promise<DiscoverResult>;
  ensureRouteResolved(
    pathname: string,
    options?: EnsureRouteOptions,
  ): Promise<RemoteRoute | undefined>;
  prefetch(
    pathname: string,
    options?: PrefetchOptions,
  ): Promise<RemoteRoute | undefined>;
  getRoutesForMount(mountId: string): readonly DiscoveredRoute[];
  getMountContext(mountId: string): DiscoveredContext | undefined;
}

export interface SerializedDiscoveryState {
  version: 1;
  target: {
    pathname: string;
    search: string;
  };
  contexts: Array<{
    mountId: string;
    parentMountId?: string;
    consumer: ApplicationRef | null;
    basename: string;
    routes: DiscoveredRoute[];
    matchedRoute?: RemoteRoute;
    sid?: string;
    hasCompletion?: boolean;
  }>;
  moduleInfo?: GlobalModuleInfo;
  lifecycleState?: unknown;
}

export interface DiscoveryDiagnostic {
  target: string;
  consumer: ApplicationRef | null;
  mountId: string;
  depth: number;
  hookCalls: number;
  durationMs: number;
  phase?: DiscoveryPhase;
  priority?: DiscoveryPriority;
  outcome:
    | 'committed'
    | 'cached'
    | 'completed'
    | 'resolved'
    | 'aborted'
    | 'expired'
    | 'deferred'
    | 'error';
  reason?: string;
}

export type IdleScheduleHandle = number | ReturnType<typeof setTimeout>;

export interface DiscoveryStoreOptions {
  resolver?: DiscoveryResolverModule;
  autoRoutes?: boolean;
  /** Progressive discovery strategy. @default 'matched-then-idle' */
  strategy?: DiscoveryStrategy;
  /** Snapshot projection options for SSR dehydration and indexing. */
  snapshot?: DiscoverySnapshotOptions;
  /** Timeout in ms passed to `requestIdleCallback` for Stage 2 completion. @default 2000 */
  idleTimeoutMs?: number;
  isBrowser: boolean;
  rootBasename?: string;
  maxDepth?: number;
  timeoutMs?: number;
  /**
   * When `true`, reject `sid` drift with `SnapshotExpiredError`.
   * When `false` (default), merge the latest routes/`moduleInfo` and advance `mount.sid`.
   * @default false
   */
  strictSid?: boolean;
  maxReloads?: number;
  reloadWindowMs?: number;
  getInstance?: () => ModuleFederation | null | undefined;
  reloadPage?: () => void;
  getLocation?: () => { pathname: string; search: string };
  request?: Request;
  onDiagnostic?: (diagnostic: DiscoveryDiagnostic) => void;
  /** Optional custom idle scheduler (primarily for deterministic testing). */
  scheduleIdle?: (
    callback: () => void,
    timeoutMs: number,
  ) => IdleScheduleHandle;
  /** Optional custom idle canceller paired with `scheduleIdle`. */
  cancelIdle?: (handle: IdleScheduleHandle) => void;
}
