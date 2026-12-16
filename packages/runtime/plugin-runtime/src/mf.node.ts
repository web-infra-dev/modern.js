export { createBridgeComponent } from '@module-federation/bridge-react/server';
export { createModernBridgeComponent } from './mf/provider.node';
export { render, hydrate, renderStream } from './mf/callbacks.node';
export {
  createReactRemote,
  ReactRemote,
  createModernReactRemote,
  useRemoteBasename,
  type ModernReactRemoteByIdProps,
  type ModernReactRemoteComponent,
} from './mf/remote.node';
export {
  mfDiscoveryPlugin,
  type DiscoveryRuntimePluginConfig,
  type DiscoveryRuntimePlugin,
} from './mf/discovery/plugin.node';
export * from './mf/exports.shared';
