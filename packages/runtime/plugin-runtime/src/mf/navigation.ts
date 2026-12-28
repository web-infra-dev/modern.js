import {
  connectBridgeRouter,
  type BridgeNavigation,
} from '@module-federation/react';
import type { DataRouter } from '@modern-js/runtime-utils/router';

export { normalizeBasename, addBasename, removeBasename } from './location';

function readBrowserLogicalLocation(
  location: Window['location'],
  hashRouter: boolean,
): string {
  if (!hashRouter) {
    return `${location.pathname}${location.search}${location.hash}`;
  }
  const value = location.hash.slice(1) || '/';
  return value.startsWith('/') || value.startsWith('.') ? value : `/${value}`;
}

/** Adapt POP events per mount without mutating browser location or history state. */
export function createMountWindow(
  getRouter: () => DataRouter | undefined,
  isHashRouter: () => boolean,
  sourceWindow: Window = window,
) {
  const popListeners = new Map<EventListener, EventListener>();
  let notifyingPeers = false;

  const mountWindow = new Proxy(sourceWindow, {
    get(target, property) {
      if (property === 'addEventListener') {
        return (
          type: string,
          listener: EventListener,
          options?: AddEventListenerOptions,
        ) => {
          if (type !== 'popstate') {
            return target.addEventListener(type, listener, options);
          }
          const wrapped: EventListener = event => {
            if (notifyingPeers) return;
            const router = getRouter();
            const next = readBrowserLogicalLocation(
              target.location,
              isHashRouter(),
            );
            const pending = router?.state.navigation?.location;
            const current = pending ?? router?.state.location;
            if (
              current &&
              `${current.pathname}${current.search}${current.hash}` === next &&
              (current.key ?? 'default') ===
                (target.history.state?.key ?? 'default')
            ) {
              return;
            }
            listener(event);
          };
          popListeners.set(listener, wrapped);
          target.addEventListener(type, wrapped, options);
        };
      }
      if (property === 'dispatchEvent') {
        return (event: Event) => {
          for (const listener of popListeners.values()) listener(event);
          return true;
        };
      }
      if (property === 'removeEventListener') {
        return (
          type: string,
          listener: EventListener,
          options?: AddEventListenerOptions,
        ) => {
          target.removeEventListener(
            type,
            popListeners.get(listener) ?? listener,
            options,
          );
          popListeners.delete(listener);
        };
      }
      const value = Reflect.get(target, property);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

  return {
    window: mountWindow,
    notifyPeers() {
      notifyingPeers = true;
      try {
        sourceWindow.dispatchEvent(
          new PopStateEvent('popstate', { state: sourceWindow.history.state }),
        );
      } finally {
        notifyingPeers = false;
      }
    },
  };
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
