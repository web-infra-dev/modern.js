import {
  connectBridgeRouter,
  createBridgeMountWindow,
  type BridgeNavigation,
} from '@module-federation/react';
import type { DataRouter } from '@modern-js/runtime-utils/router';

export { normalizeBasename, addBasename, removeBasename } from './location';

/** Adapt POP events per mount via `@module-federation/react`'s universal mount window. */
export function createMountWindow(
  getRouter: () => DataRouter | undefined,
  isHashRouter: () => boolean,
  sourceWindow: Window = window,
) {
  return createBridgeMountWindow(getRouter, isHashRouter, sourceWindow);
}

/** Connect Modern's DataRouter to `@module-federation/react`'s universal router coordinator. */
export function createBrowserRouterConnector(
  host: BridgeNavigation | undefined,
  onError: (error: unknown) => void,
  isHashRouter: () => boolean = () => false,
  notifyPeers?: () => void,
  sourceWindow: Window = window,
) {
  let activeNavigation = host;
  let currentRouter: DataRouter | undefined;
  let connected: ReturnType<typeof connectBridgeRouter> | undefined;

  return {
    attach(router: DataRouter) {
      if (connected && currentRouter === router) return;
      connected?.dispose();
      currentRouter = router;
      connected = connectBridgeRouter(router, {
        navigation: activeNavigation,
        hashRouter: isHashRouter,
        onError,
        notifyPeers,
        window: sourceWindow,
      });
    },
    setNavigation(navigation: BridgeNavigation | undefined) {
      activeNavigation = navigation;
      connected?.setNavigation(navigation);
    },
    dispose() {
      connected?.dispose();
      connected = undefined;
      currentRouter = undefined;
    },
  };
}
