import { createBridgeSSRController } from '@module-federation/bridge-react/ssr-edge';
import { createBridgeStreamRuntimePlugin } from './bridgeStreamPlugin.shared';

/** Edge / webworker builds compose Web ReadableStreams without node:stream. */
export const bridgeStreamPlugin = createBridgeStreamRuntimePlugin(
  createBridgeSSRController,
  false,
);
