export { createBridgeComponent } from '@module-federation/bridge-react/server';
export { createModernBridgeComponent } from './mf/provider.node';
export { render, hydrate, renderStream } from './mf/callbacks.node';
export type { ModernBridgeComponentOptions } from './mf/types';
export {
  createReactRemote,
  ReactRemote,
  createModernReactRemote,
  useRemoteBasename,
  type ModernReactRemoteByIdProps,
  type ModernReactRemoteComponent,
} from './mf/remote.node';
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

export { shouldUpdateRemote, updateRemotes } from './mf/update';
export type {
  RemoteUpdateTarget,
  RemoteUpdateOptions,
  RemoteUpdateReceipt,
  RemoteUpdateResult,
} from './mf/update';

export { useDiscovery } from './mf/discovery/context';
export {
  createSnapshotExpiredError,
  isSnapshotExpiredError,
  SnapshotExpiredError,
  DiscoveryError,
  SNAPSHOT_EXPIRED_CODE,
} from './mf/discovery/errors';
export {
  createDiscoveryStore,
  getDynamicServiceRemotes,
  type DiscoveryStore,
  type DynamicServiceRemoteRecord,
} from './mf/discovery/store';
export {
  mfDiscoveryPlugin,
  type DiscoveryRuntimePluginConfig,
  type DiscoveryRuntimePlugin,
} from './mf/discovery/plugin.node';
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
  IdleScheduleHandle,
  DiscoveryStoreOptions,
} from './mf/discovery/types';
