import React, { useEffect } from 'react';
import { getInstance } from '@module-federation/enhanced/runtime';
import { useLocation, type RouteObject } from '@modern-js/runtime-utils/router';
import { createModernReactRemote, useRemoteBasename } from '../remote';
import {
  composeRemoteId,
  deriveMountId,
  isResolvedRemoteRoute,
  normalizeRoutePattern,
} from './match';
import { isClientOnlyRemoteSnapshot, tagDynamicRoute } from './routes.shared';
import {
  INTERNAL_CONSUMER_KEY,
  INTERNAL_MOUNT_ID_KEY,
  INTERNAL_STORE_KEY,
  type DiscoveredRoute,
  type RemoteRoute,
} from './types';
import type { DiscoveryStore } from './store';

const MAX_RESOURCE_CACHE_SIZE = 64;

interface RouteResolutionResource {
  status: 'pending' | 'fulfilled' | 'rejected';
  promise: Promise<RemoteRoute | undefined>;
  value?: RemoteRoute;
  error?: unknown;
}

export interface BrowserDynamicRoutesOptions {
  /**
   * Custom fallback element for the lazy placeholder route shell `<Suspense>`.
   * Pass `false` to omit the built-in `<Suspense>` boundary and let an outer
   * layout `<Suspense>` handle pending transitions.
   */
  fallback?: React.ReactNode | false;
}

function createDynamicRouteComponent(
  route: RemoteRoute,
  parentMountId: string,
  store?: DiscoveryStore,
): React.ComponentType {
  const requestId = composeRemoteId(route.moduleName, route.expose);
  const resolvedInstance = store?.getFederationInstance?.() ?? undefined;
  const noSSR = isClientOnlyRemoteSnapshot(route);
  const Remote = createModernReactRemote({
    ...(resolvedInstance ? { instance: resolvedInstance } : {}),
    // Forward optional render hint so legacy Bridge producers lacking
    // manifest `exposes[i].render` metadata are still mounted via Bridge.
    ...(route.render ? { render: route.render } : {}),
    // Match server-side noSSR placeholder for pure CSR producers to avoid
    // hydration mismatches on initial SSR documents.
    ...(noSSR ? { noSSR: true } : {}),
    remote: () => {
      const instance = store?.getFederationInstance?.() ?? getInstance();
      if (!instance) {
        throw new Error(
          `[Modern.js Module Federation] An initialized MF runtime instance is required to load "${requestId}".`,
        );
      }
      return instance.loadRemote(requestId);
    },
  });

  return function DynamicApplicationRoute() {
    const matchedBasename = useRemoteBasename();
    const mountId = deriveMountId(
      parentMountId,
      matchedBasename,
      route.moduleName,
      route.expose,
    );
    const mergedProps: Record<string, unknown> = {
      ...(route.props || {}),
      [INTERNAL_MOUNT_ID_KEY]: mountId,
      [INTERNAL_CONSUMER_KEY]: {
        moduleName: route.moduleName,
        expose: route.expose,
        versionOrUrl: route.versionOrUrl,
      },
      ...(store ? { [INTERNAL_STORE_KEY]: store } : {}),
    };
    return <Remote {...mergedProps} />;
  };
}

function SuspendedRouteLoader({
  store,
  parentMountId,
  normalizedPath,
  pathname,
  search,
  getRemoteComponent,
  resourceCache,
}: {
  store: DiscoveryStore;
  parentMountId: string;
  normalizedPath: string;
  pathname: string;
  search: string;
  getRemoteComponent: (route: RemoteRoute) => React.ComponentType;
  resourceCache: Map<string, RouteResolutionResource>;
}) {
  const resourceKey = `${parentMountId}::${normalizedPath}::${pathname}`;

  // Reclaim completed Suspense resource entries after React commits so
  // parameterized dynamic URLs never accumulate unboundedly in memory.
  useEffect(() => {
    const entry = resourceCache.get(resourceKey);
    if (entry && entry.status === 'fulfilled') {
      resourceCache.delete(resourceKey);
    }
  }, [resourceCache, resourceKey]);

  const readySync = store.getResolvedRouteSync(
    parentMountId,
    normalizedPath,
    pathname,
  );
  if (readySync) {
    store.ensureRouteModuleActivated(readySync, parentMountId, pathname);
    const Component = getRemoteComponent(readySync);
    return <Component />;
  }

  let resource = resourceCache.get(resourceKey);
  if (!resource) {
    if (resourceCache.size >= MAX_RESOURCE_CACHE_SIZE) {
      const oldestKey = resourceCache.keys().next().value;
      if (oldestKey !== undefined) {
        resourceCache.delete(oldestKey);
      }
    }
    const promise = store.ensureRouteResolved(pathname, {
      mountId: parentMountId,
      routePattern: normalizedPath,
      search,
    });
    resource = {
      status: 'pending',
      promise,
    };
    const activeResource = resource;
    promise.then(
      value => {
        activeResource.status = 'fulfilled';
        activeResource.value = value;
      },
      error => {
        activeResource.status = 'rejected';
        activeResource.error = error;
      },
    );
    resourceCache.set(resourceKey, activeResource);
  }

  if (resource.status === 'pending') {
    throw resource.promise;
  }
  if (resource.status === 'rejected') {
    resourceCache.delete(resourceKey);
    throw resource.error;
  }
  if (!resource.value) {
    return null;
  }
  const Component = getRemoteComponent(resource.value);
  return <Component />;
}

export function createBrowserDynamicRoutesBuilder(
  store?: DiscoveryStore,
  options: BrowserDynamicRoutesOptions = {},
) {
  const shellCache = new Map<string, React.ComponentType>();
  const remoteComponentCache = new Map<string, React.ComponentType>();
  const resourceCache = new Map<string, RouteResolutionResource>();

  // Invalidate cached Suspense resources whenever a mount is updated or reloaded.
  store?.subscribe(touchedMounts => {
    if (!resourceCache.size) return;
    for (const key of [...resourceCache.keys()]) {
      for (const mountId of touchedMounts) {
        if (key.startsWith(`${mountId}::`)) {
          resourceCache.delete(key);
          break;
        }
      }
    }
  });

  const getRemoteComponent = (
    route: RemoteRoute,
    parentMountId: string,
    normalizedPath: string,
  ): React.ComponentType => {
    const key = `${parentMountId}::${normalizedPath}::${route.moduleName}::${route.expose}::${route.versionOrUrl}::${route.render || ''}::${JSON.stringify(route.props || null)}`;
    let Component = remoteComponentCache.get(key);
    if (!Component) {
      Component = createDynamicRouteComponent(route, parentMountId, store);
      remoteComponentCache.set(key, Component);
    }
    return Component;
  };

  return (
    routes: readonly DiscoveredRoute[],
    parentMountId: string,
  ): RouteObject[] =>
    routes.map(route => {
      const normalizedPath = normalizeRoutePattern(route.route) || '/';
      const shellKey = `${parentMountId}::${normalizedPath}`;
      let ShellComponent = shellCache.get(shellKey);
      if (!ShellComponent) {
        const fallbackRoute = route;
        ShellComponent = function DynamicApplicationRouteShell() {
          const location = useLocation();
          const readySync = store
            ? store.getResolvedRouteSync(
                parentMountId,
                normalizedPath,
                location.pathname,
              )
            : isResolvedRemoteRoute(fallbackRoute)
              ? fallbackRoute
              : undefined;

          if (readySync) {
            store?.ensureRouteModuleActivated(
              readySync,
              parentMountId,
              location.pathname,
            );
            const Component = getRemoteComponent(
              readySync,
              parentMountId,
              normalizedPath,
            );
            return <Component />;
          }

          if (!store) {
            return null;
          }

          const loaderElement = (
            <SuspendedRouteLoader
              store={store}
              parentMountId={parentMountId}
              normalizedPath={normalizedPath}
              pathname={location.pathname}
              search={location.search}
              getRemoteComponent={resolved =>
                getRemoteComponent(resolved, parentMountId, normalizedPath)
              }
              resourceCache={resourceCache}
            />
          );

          if (options.fallback === false) {
            return loaderElement;
          }

          return (
            <React.Suspense
              fallback={
                options.fallback ?? <div data-modern-mf-discovery-loading="" />
              }
            >
              {loaderElement}
            </React.Suspense>
          );
        };
        shellCache.set(shellKey, ShellComponent);
      }
      return tagDynamicRoute({
        id: `mf_app_${parentMountId}_${normalizedPath}`,
        path: normalizedPath,
        Component: ShellComponent,
      });
    });
}
