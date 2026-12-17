export type { ModernBridgeComponentOptions } from './types';
export type {
  CreateReactRemoteOptions,
  ReactRemoteProps,
  ReactRemoteErrorInfo,
  CreateReactRemote,
  ReactRemoteComponent,
  RemoteSource,
  RemoteExportName,
  InferRemoteProps,
  BridgeProvider,
} from '@module-federation/bridge-react/base';

export {
  prefetchBridgeService,
  clearPrefetchedBridgeServices,
  type BridgeServicePrefetchRequest,
  type BridgeServicePrefetchOptions,
  type BridgeServicePrefetchHandle,
} from '@module-federation/bridge-react/base';

export {
  defineDataLoader,
  prefetchRouteLoader,
  consumeRouteLoader,
  type DataLoaderCallable,
  type DataLoaderExecuteContext,
  type DefineDataLoaderObjectOptions,
  type DefineDataLoaderOptions,
} from '../data-loader';
export {
  prefetch,
  prefetchPlugin,
  type PrefetchOptions as RemotePrefetchOptions,
} from '@module-federation/bridge-react/prefetch';

export { shouldUpdateRemote, updateRemotes } from './update';
export type {
  RemoteUpdateTarget,
  RemoteUpdateOptions,
  RemoteUpdateReceipt,
  RemoteUpdateResult,
} from './update';

export { useDiscovery } from './discovery/context';
export {
  createSnapshotExpiredError,
  isSnapshotExpiredError,
  SnapshotExpiredError,
  DiscoveryError,
  SNAPSHOT_EXPIRED_CODE,
} from './discovery/errors';
export {
  createDiscoveryStore,
  getDynamicServiceRemotes,
  type DiscoveryStore,
  type DynamicServiceRemoteRecord,
} from './discovery/store';
export type {
  GlobalModuleInfo,
  DiscoveryStrategy,
  DiscoveryPhase,
  DiscoveryPriority,
  DiscoverySnapshotAssetsMode,
  DiscoverySnapshotOptions,
  RouteSkeleton,
  RemoteRoute,
  DiscoveredRoute,
  ApplicationRef,
  DiscoveryContext,
  DiscoveryLoadResult,
  DiscoveryLoadFn,
  SnapshotExpiredEvent,
  OnSnapshotExpired,
  DiscoveryLifecycle,
  DiscoveryResolverModule,
  DiscoverOptions,
  EnsureRouteOptions,
  PrefetchOptions,
  DiscoveredContext,
  DiscoverResult,
  DiscoveryService,
  SerializedDiscoveryState,
  DiscoveryDiagnostic,
  DiscoveryStoreOptions,
} from './discovery/types';
