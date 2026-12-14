import { parsedJSONFromElement } from '@modern-js/runtime-utils/parsed';
import type { DataRouter, RouteObject } from '@modern-js/runtime-utils/router';
import type React from 'react';
import { DiscoveryReactContext } from './context';
import { getActiveDiscoveryStore, setActiveDiscoveryStore } from './registry';
import { createBrowserDynamicRoutesBuilder } from './routes';
import {
  injectDiscoveryIntoLoaders,
  mergeDynamicRoutes,
} from './routes.shared';
import { type DiscoveryStore, createDiscoveryStore } from './store';
import {
  DISCOVERY_DATA_SCRIPT_ID,
  type DiscoveryRuntimePlugin,
  type DiscoveryRuntimePluginConfig,
  type SerializedDiscoveryState,
} from './types';

export type { DiscoveryRuntimePlugin, DiscoveryRuntimePluginConfig };

function readHydratedDiscoveryState(): SerializedDiscoveryState | undefined {
  if (typeof window === 'undefined') return undefined;
  const globalState = (
    window as unknown as Record<string, SerializedDiscoveryState | undefined>
  )[DISCOVERY_DATA_SCRIPT_ID];
  if (globalState && globalState.version === 1) {
    return globalState;
  }
  if (typeof document !== 'undefined') {
    const parsed = parsedJSONFromElement(DISCOVERY_DATA_SCRIPT_ID) as
      SerializedDiscoveryState | undefined;
    if (parsed && parsed.version === 1) {
      return parsed;
    }
  }
  return undefined;
}

/**
 * Shared browser Router binding for both root and child discovery mounts:
 * merges dynamic routes into static base routes, synchronizes router state on
 * store updates, and chains `onRouterCreated` / `patchRoutesOnNavigation`.
 * Store creation, hydration, and disposal ownership remain with the caller.
 */
function createBrowserRouterBinding(
  api: any,
  options: {
    getStore: () => DiscoveryStore | undefined;
    getMountId: () => string;
    autoRoutes: boolean;
    fallback?: React.ReactNode | false;
  },
) {
  let buildDynamicRoutes:
    ReturnType<typeof createBrowserDynamicRoutesBuilder> | undefined;
  let baseRoutes: RouteObject[] | undefined;
  let activeRouter: DataRouter | undefined;
  let unsubscribe: (() => void) | undefined;

  const computeMergedRoutes = (routes: RouteObject[]): RouteObject[] => {
    const activeStore = options.getStore();
    if (!activeStore) return routes;
    buildDynamicRoutes ||= createBrowserDynamicRoutesBuilder(activeStore, {
      fallback: options.fallback,
    });
    const mountId = options.getMountId();
    const dynamicRoutes = options.autoRoutes
      ? buildDynamicRoutes(activeStore.getRoutesForMount(mountId), mountId)
      : [];
    const merged = mergeDynamicRoutes(routes, dynamicRoutes);
    return injectDiscoveryIntoLoaders(merged, activeStore.service);
  };

  const syncRouterRoutes = () => {
    const activeStore = options.getStore();
    if (!activeRouter || !baseRoutes || !activeStore) return;
    const nextRoutes = computeMergedRoutes(baseRoutes);
    const internalRouter = activeRouter as DataRouter & {
      _internalSetRoutes?: (routes: RouteObject[]) => void;
    };
    if (typeof internalRouter._internalSetRoutes === 'function') {
      internalRouter._internalSetRoutes(nextRoutes);
    }
    const context = api.getRuntimeContext();
    if (context.application) {
      context.application.routes = nextRoutes;
    }
  };

  const attachToScope = (activeStore: DiscoveryStore, context: any) => {
    context.discovery = activeStore.service;
    if (!unsubscribe) {
      unsubscribe = activeStore.subscribe(touched => {
        if (touched.includes(options.getMountId())) {
          syncRouterRoutes();
        }
      });
    }

    const scope = context.application;
    if (!scope) return;

    const prevOnRouterCreated = scope.onRouterCreated;
    scope.onRouterCreated = (router: DataRouter) => {
      activeRouter = router;
      prevOnRouterCreated?.(router);
    };

    const prevPatch = scope.patchRoutesOnNavigation;
    scope.patchRoutesOnNavigation = async (args: {
      path: string;
      signal: AbortSignal;
      matches: unknown[];
      patch: (routeId: string | null, children: RouteObject[]) => void;
    }) => {
      if (prevPatch) {
        await prevPatch(args);
      }
      if (
        options.autoRoutes &&
        activeStore.hasRouteForPathname(args.path, options.getMountId())
      ) {
        return;
      }
      const search =
        typeof window !== 'undefined' ? window.location.search : '';
      await activeStore.discover({
        pathname: args.path,
        search,
        signal: args.signal,
      });
      syncRouterRoutes();
    };
  };

  api.modifyRoutes((routes: RouteObject[]) => {
    baseRoutes = routes;
    return computeMergedRoutes(routes);
  });

  api.wrapRoot((App: React.ComponentType<any> | undefined) => {
    return function DiscoveryContextWrapper(props: Record<string, unknown>) {
      const content = App ? (
        <App {...props} />
      ) : (
        (props.children as React.ReactNode)
      );
      const activeStore = options.getStore();
      if (!activeStore) return content as React.ReactElement;
      return (
        <DiscoveryReactContext.Provider value={activeStore.service}>
          {content}
        </DiscoveryReactContext.Provider>
      );
    };
  });

  return {
    attachToScope,
    cleanup() {
      unsubscribe?.();
      unsubscribe = undefined;
      buildDynamicRoutes?.dispose?.();
      buildDynamicRoutes = undefined;
    },
  };
}

/** Root browser runtime plugin registered when `moduleFederation.discovery` is enabled. */
export const mfDiscoveryPlugin = (
  config: DiscoveryRuntimePluginConfig = {},
): DiscoveryRuntimePlugin => ({
  name: '@modern-js/plugin-mf-discovery',
  post: ['@modern-js/plugin-router'],
  setup: api => {
    let store: DiscoveryStore | undefined;
    let ownsStore = false;
    let boundMountId = 'root';

    const ensureStore = (context: any): DiscoveryStore | undefined => {
      if (store) return store;
      const isFragment = context.application?.output === 'fragment';
      if (isFragment) {
        const existing = getActiveDiscoveryStore();
        if (existing) {
          store = existing;
          return store;
        }
      }
      if (!config.resolver && !isFragment) {
        return undefined;
      }
      const initialUrl = context.application?.initialUrl;
      const parsedInitial = initialUrl
        ? new URL(initialUrl, 'http://localhost')
        : undefined;
      store = createDiscoveryStore({
        resolver: config.resolver,
        autoRoutes: config.autoRoutes ?? true,
        strategy: config.strategy,
        snapshot: config.snapshot,
        idleTimeoutMs: config.idleTimeoutMs,
        isBrowser: true,
        rootBasename: context.application?.basename || '/',
        maxDepth: config.maxDepth,
        timeoutMs: config.timeoutMs,
        getLocation: () =>
          typeof window !== 'undefined'
            ? {
                pathname: window.location.pathname,
                search: window.location.search,
              }
            : {
                pathname: parsedInitial?.pathname || '/',
                search: parsedInitial?.search || '',
              },
      });
      ownsStore = true;
      if (!isFragment) {
        setActiveDiscoveryStore(store);
      }
      return store;
    };

    const binding = createBrowserRouterBinding(api, {
      getStore: () => store,
      getMountId: () => boundMountId,
      autoRoutes: config.autoRoutes ?? true,
      fallback: config.fallback,
    });

    api.onBeforeRender(async (context: any) => {
      const activeStore = ensureStore(context);
      if (!activeStore) return;
      boundMountId = context.application?.mountId || 'root';
      binding.attachToScope(activeStore, context);

      if (ownsStore) {
        const hydrated = readHydratedDiscoveryState();
        if (hydrated) {
          activeStore.hydrate(hydrated);
        } else {
          await activeStore.discover();
        }
      }
    });

    api.onDispose(() => {
      binding.cleanup();
      if (ownsStore && store) {
        if (getActiveDiscoveryStore() === store) {
          setActiveDiscoveryStore(undefined);
        }
        store.dispose();
      }
      store = undefined;
    });
  },
});

/**
 * Lightweight child Bridge runtime plugin attached automatically when a host
 * mounts a child Modern application with a discovered `mountId`.
 */
export function createChildDiscoveryPlugin(
  mountId: string,
  explicitStore?: DiscoveryStore,
): DiscoveryRuntimePlugin {
  return {
    name: '@modern-js/plugin-mf-discovery-child',
    post: ['@modern-js/plugin-router'],
    setup: (api: any) => {
      const store = explicitStore ?? getActiveDiscoveryStore();
      if (!store) return;

      const binding = createBrowserRouterBinding(api, {
        getStore: () => store,
        getMountId: () => mountId,
        autoRoutes: true,
      });

      api.onBeforeRender((context: any) => {
        binding.attachToScope(store, context);
      });
      api.onDispose(() => {
        binding.cleanup();
      });
    },
  };
}
