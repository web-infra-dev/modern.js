export { createBridgeComponent } from '@module-federation/bridge-react/v18';
export { createModernBridgeComponent } from './mf/provider';
export { render, hydrate, renderStream } from './mf/callbacks';
export {
  createReactRemote,
  ReactRemote,
  createModernReactRemote,
  useRemoteBasename,
  type ModernReactRemoteByIdProps,
  type ModernReactRemoteComponent,
} from './mf/remote';
export {
  mfDiscoveryPlugin,
  type DiscoveryRuntimePluginConfig,
  type DiscoveryRuntimePlugin,
} from './mf/discovery/plugin';
export * from './mf/exports.shared';
