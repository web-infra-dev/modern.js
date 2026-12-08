import React from 'react';
import type { DataRouter, RouteObject } from '@modern-js/runtime-utils/router';
import { parsedJSONFromElement } from '@modern-js/runtime-utils/parsed';
import { DiscoveryReactContext } from './context';
import { getActiveDiscoveryStore, setActiveDiscoveryStore } from './registry';
import { createBrowserDynamicRoutesBuilder } from './routes';
import {
  injectDiscoveryIntoLoaders,
  mergeDynamicRoutes,
} from './routes.shared';
import { createDiscoveryStore, type DiscoveryStore } from './store';
import {
  DISCOVERY_DATA_SCRIPT_ID,
  type DiscoveryResolverModule,
  type DiscoverySnapshotOptions,
  type DiscoveryStrategy,
  type IdleScheduleHandle,
  type SerializedDiscoveryState,
} from './types';

export interface DiscoveryRuntimePluginConfig {
  resolver?: DiscoveryResolverModule;
  autoRoutes?: boolean;
  strategy?: DiscoveryStrategy;
  snapshot?: DiscoverySnapshotOptions;
  idleTimeoutMs?: number;
  maxDepth?: number;
  timeoutMs?: number;
  fallback?: React.ReactNode | false;
  scheduleIdle?: (
    callback: () => void,
    timeoutMs: number,
  ) => IdleScheduleHandle;
  cancelIdle?: (handle: IdleScheduleHandle) => void;
}

export interface DiscoveryRuntimePlugin {
  name: string;
  post?: string[];
  setup: (api: any) => void;
}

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

function attachRouterIntegration(
  api: any,
  store: DiscoveryStore,
  mountId: string,
  autoRoutes: boolean,
) {
  const buildDynamicRoutes = createBrowserDynamicRoutesBuilder(store);
  let baseRoutes: RouteObject[] | undefined;
  let activeRouter: DataRouter | undefined;

  const computeMergedRoutes = (routes: RouteObject[]): RouteObject[] => {
    const dynamicRoutes = autoRoutes
      ? buildDynamicRoutes(store.getRoutesForMount(mountId), mountId)
      : [];
    const merged = mergeDynamicRoutes(routes, dynamicRoutes);
    return injectDiscoveryIntoLoaders(merged, store.service);
  };

  const syncRouterRoutes = () => {
    if (!activeRouter || !baseRoutes) return;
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

  api.modifyRoutes((routes: RouteObject[]) => {
    baseRoutes = routes;
    return computeMergedRoutes(routes);
  });

  const unsubscribe = store.subscribe(touchedMounts => {
    if (touchedMounts.includes(mountId)) {
      syncRouterRoutes();
    }
  });
  api.onDispose(unsubscribe);

  api.onBeforeRender((context: any) => {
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
      if (autoRoutes && store.hasRouteForPathname(args.path, mountId)) {
        return;
      }
      const search =
        typeof window !== 'undefined' ? window.location.search : '';
      await store.discover({
        pathname: args.path,
        search,
        signal: args.signal,
      });
      syncRouterRoutes();
    };
  });

  api.wrapRoot((App: React.ComponentType<any> | undefined) => {
    return function DiscoveryContextProvider(props: Record<string, unknown>) {
      const content = App ? (
        <App {...props} />
      ) : (
        (props.children as React.ReactNode)
      );
      return (
        <DiscoveryReactContext.Provider value={store.service}>
          {content}
        </DiscoveryReactContext.Provider>
      );
    };
  });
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
        scheduleIdle: config.scheduleIdle,
        cancelIdle: config.cancelIdle,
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

    const mountIdOf = (context: any) => context.application?.mountId || 'root';

    const autoRoutes = config.autoRoutes ?? true;
    let buildDynamicRoutes:
      ReturnType<typeof createBrowserDynamicRoutesBuilder> | undefined;
    let baseRoutes: RouteObject[] | undefined;
    let activeRouter: DataRouter | undefined;
    let boundMountId = 'root';
    let unsubscribe: (() => void) | undefined;

    const computeMergedRoutes = (routes: RouteObject[]): RouteObject[] => {
      if (!store) return routes;
      buildDynamicRoutes ||= createBrowserDynamicRoutesBuilder(store, {
        fallback: config.fallback,
      });
      const dynamicRoutes = autoRoutes
        ? buildDynamicRoutes(
            store.getRoutesForMount(boundMountId),
            boundMountId,
          )
        : [];
      const merged = mergeDynamicRoutes(routes, dynamicRoutes);
      return injectDiscoveryIntoLoaders(merged, store.service);
    };

    const syncRouterRoutes = () => {
      if (!activeRouter || !baseRoutes || !store) return;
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

    api.onBeforeRender(async (context: any) => {
      const activeStore = ensureStore(context);
      if (!activeStore) return;
      boundMountId = mountIdOf(context);
      context.discovery = activeStore.service;

      if (!unsubscribe) {
        unsubscribe = activeStore.subscribe(touched => {
          if (touched.includes(boundMountId)) {
            syncRouterRoutes();
          }
        });
      }

      const scope = context.application;
      if (scope) {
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
            autoRoutes &&
            activeStore.hasRouteForPathname(args.path, boundMountId)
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
      }

      if (ownsStore) {
        const hydrated = readHydratedDiscoveryState();
        if (hydrated) {
          activeStore.hydrate(hydrated);
        } else {
          await activeStore.discover();
        }
      }
    });

    api.modifyRoutes((routes: RouteObject[]) => {
      baseRoutes = routes;
      return computeMergedRoutes(routes);
    });

    api.wrapRoot((App: React.ComponentType<any> | undefined) => {
      return function DiscoveryRootWrapper(props: Record<string, unknown>) {
        const content = App ? (
          <App {...props} />
        ) : (
          (props.children as React.ReactNode)
        );
        if (!store) return content as React.ReactElement;
        return (
          <DiscoveryReactContext.Provider value={store.service}>
            {content}
          </DiscoveryReactContext.Provider>
        );
      };
    });

    api.onDispose(() => {
      unsubscribe?.();
      unsubscribe = undefined;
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
      api.onBeforeRender((context: any) => {
        context.discovery = store.service;
      });
      attachRouterIntegration(api, store, mountId, true);
    },
  };
}
