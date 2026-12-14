import { type RouteObject, useLocation } from '@modern-js/runtime-utils/router';
import React, { useEffect } from 'react';
import { createModernReactRemote, useRemoteBasename } from '../remote';
import { isResolvedRemoteRoute, normalizeRoutePattern } from './match';
import { createDynamicRouteComponent, tagDynamicRoute } from './routes.shared';
import type { DiscoveryStore } from './store';
import type { DiscoveredRoute, RemoteRoute } from './types';

const MAX_RESOURCE_CACHE_SIZE = 64;
const browserRouteAdapter = { createModernReactRemote, useRemoteBasename };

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
  const unsubscribeStore = store?.subscribe(touchedMounts => {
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
      Component = createDynamicRouteComponent(
        browserRouteAdapter,
        route,
        parentMountId,
        store,
      );
      remoteComponentCache.set(key, Component);
    }
    return Component;
  };

  const build = (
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

  return Object.assign(build, {
    dispose() {
      unsubscribeStore?.();
      resourceCache.clear();
      shellCache.clear();
      remoteComponentCache.clear();
    },
  });
}
