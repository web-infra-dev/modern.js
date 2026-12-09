import { createBridgeSSRController } from '@module-federation/bridge-react/ssr-node';
import { createBridgeStreamRuntimePlugin } from './bridgeStreamPlugin.shared';

/** Modern supplies the request and document lifecycle. Core owns stream composition. */
export const bridgeStreamPlugin = createBridgeStreamRuntimePlugin(
  createBridgeSSRController,
  true,
);
