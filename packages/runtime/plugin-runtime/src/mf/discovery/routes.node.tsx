import type { RouteObject } from '@modern-js/runtime-utils/router';
import React from 'react';
import { createModernReactRemote, useRemoteBasename } from '../remote.node';
import { isResolvedRemoteRoute, normalizeRoutePattern } from './match';
import { createDynamicRouteComponent, tagDynamicRoute } from './routes.shared';
import type { DiscoveryStore } from './store';
import type { DiscoveredRoute } from './types';

const serverRouteAdapter = { createModernReactRemote, useRemoteBasename };

function SkeletonPlaceholderRoute() {
  return <div data-modern-mf-discovery-loading="" />;
}

export function createServerDynamicRoutesBuilder(store?: DiscoveryStore) {
  return (
    routes: readonly DiscoveredRoute[],
    parentMountId: string,
  ): RouteObject[] =>
    routes.map(route => {
      const normalizedPath = normalizeRoutePattern(route.route) || '/';
      const Component = isResolvedRemoteRoute(route)
        ? createDynamicRouteComponent(
            serverRouteAdapter,
            route,
            parentMountId,
            store,
          )
        : SkeletonPlaceholderRoute;
      return tagDynamicRoute({
        id: `mf_app_${parentMountId}_${normalizedPath}`,
        path: normalizedPath,
        Component,
      });
    });
}
