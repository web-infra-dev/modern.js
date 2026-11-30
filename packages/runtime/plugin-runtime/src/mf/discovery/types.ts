import type { ModuleFederation } from '@module-federation/enhanced/runtime';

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

export interface RemoteRoute {
  route: string;
  moduleName: string;
  expose: string;
  versionOrUrl: string;
  discoverChildren: boolean;
  props?: Record<string, unknown>;
  /**
   * Optional rendering protocol hint passed to `createModernReactRemote`.
   * Required only for legacy producers (e.g. older Bridge/Vmok builds) whose
   * manifest does not emit `exposes[i].render` metadata.
   */
  render?: 'bridge' | 'component';
}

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
  /** Present during Node SSR requests only; never serialized to the browser. */
  request?: Request;
}

export interface DiscoveryLoadResult {
  routes: RemoteRoute[];
  moduleInfo?: GlobalModuleInfo;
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

export interface DiscoveredContext {
  mountId: string;
  parentMountId?: string;
  consumer: ApplicationRef | null;
  basename: string;
  routes: readonly RemoteRoute[];
  matchedRoute?: RemoteRoute;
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
  getRoutesForMount(mountId: string): readonly RemoteRoute[];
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
    routes: RemoteRoute[];
    matchedRoute?: RemoteRoute;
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
  outcome:
    'committed' | 'cached' | 'aborted' | 'expired' | 'deferred' | 'error';
  reason?: string;
}

export interface DiscoveryStoreOptions {
  resolver?: DiscoveryResolverModule;
  autoRoutes?: boolean;
  isBrowser: boolean;
  rootBasename?: string;
  maxDepth?: number;
  timeoutMs?: number;
  maxReloads?: number;
  reloadWindowMs?: number;
  getInstance?: () => ModuleFederation | null | undefined;
  reloadPage?: () => void;
  getLocation?: () => { pathname: string; search: string };
  request?: Request;
  onDiagnostic?: (diagnostic: DiscoveryDiagnostic) => void;
}
