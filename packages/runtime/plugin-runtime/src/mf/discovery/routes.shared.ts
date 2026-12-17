import type {
  LoaderFunctionArgs,
  RouteObject,
} from '@modern-js/runtime-utils/router';
import type { CreateReactRemote } from '@module-federation/bridge-react/base';
import { getInstance, helpers } from '@module-federation/enhanced/runtime';
import React from 'react';
import { composeRemoteId, deriveMountId } from './match';
import { findModuleInfoKey } from './snapshot';
import type { DiscoveryStore } from './store';
import {
  DYNAMIC_ROUTE_SYMBOL,
  type DiscoveredRoute,
  type DiscoveryService,
  type GlobalModuleInfo,
  INTERNAL_CONSUMER_KEY,
  INTERNAL_MOUNT_ID_KEY,
  INTERNAL_STORE_KEY,
  type RemoteRoute,
} from './types';

const WRAPPED_LOADER_SYMBOL = Symbol.for(
  'modern-js.mf.discovery.wrapped-loader',
);

function isCatchAllRoute(route: RouteObject): boolean {
  const path = route.path?.trim();
  return path === '*' || path === '/*';
}

function isDynamicRoute(route: RouteObject): boolean {
  return Boolean((route as Record<symbol, unknown>)[DYNAMIC_ROUTE_SYMBOL]);
}

function cloneStaticTree(routes: RouteObject[]): RouteObject[] {
  return routes
    .filter(route => !isDynamicRoute(route))
    .map(route => {
      if (route.index) {
        return { ...route };
      }
      return {
        ...route,
        ...(route.children
          ? { children: cloneStaticTree(route.children) }
          : {}),
      };
    });
}

function findRootLayout(routes: RouteObject[]): RouteObject | undefined {
  let candidate: RouteObject | undefined;
  for (const route of routes) {
    if (isDynamicRoute(route) || isCatchAllRoute(route) || route.index) {
      continue;
    }
    if (
      Array.isArray(route.children) ||
      !route.path ||
      route.path === '/' ||
      route.id?.endsWith('_layout') ||
      route.id?.endsWith('layout')
    ) {
      candidate = route;
      break;
    }
  }
  // For scoped apps (e.g. createRoot({ route: '/weather-application' })), the
  // outer root layout may simply wrap a single root-level layout child.
  // Descend so dynamic child routes render inside the scoped app's layout Outlet.
  while (
    candidate &&
    Array.isArray(candidate.children) &&
    candidate.children.length === 1
  ) {
    const onlyChild = candidate.children[0];
    if (
      !onlyChild ||
      onlyChild.index ||
      isDynamicRoute(onlyChild) ||
      isCatchAllRoute(onlyChild) ||
      !Array.isArray(onlyChild.children) ||
      (onlyChild.path && onlyChild.path !== '/')
    ) {
      break;
    }
    candidate = onlyChild;
  }
  return candidate;
}

/**
 * Merge dynamic routes into a clean static base tree while preserving priority:
 * exact static routes > dynamic mounted routes > local catch-all (*) routes.
 */
export function mergeDynamicRoutes(
  baseRoutes: RouteObject[],
  dynamicRoutes: RouteObject[],
): RouteObject[] {
  const cloned = cloneStaticTree(baseRoutes);
  if (!dynamicRoutes.length) {
    return cloned;
  }

  const rootLayout = findRootLayout(cloned);
  if (rootLayout && !rootLayout.index) {
    const existingChildren = Array.isArray(rootLayout.children)
      ? rootLayout.children
      : [];
    const exactStatic: RouteObject[] = [];
    const catchAllStatic: RouteObject[] = [];
    for (const child of existingChildren) {
      if (isCatchAllRoute(child)) catchAllStatic.push(child);
      else exactStatic.push(child);
    }
    rootLayout.children = [...exactStatic, ...dynamicRoutes, ...catchAllStatic];
    return cloned;
  }

  const exactStatic: RouteObject[] = [];
  const catchAllStatic: RouteObject[] = [];
  for (const route of cloned) {
    if (isCatchAllRoute(route)) catchAllStatic.push(route);
    else exactStatic.push(route);
  }
  return [...exactStatic, ...dynamicRoutes, ...catchAllStatic];
}

/**
 * Attach `context.discovery` to every route loader without clobbering
 * existing server RequestContext (`get`/`set`) properties.
 */
export function injectDiscoveryIntoLoaders(
  routes: RouteObject[],
  service: DiscoveryService,
): RouteObject[] {
  for (const route of routes) {
    if (typeof route.loader === 'function') {
      const original = route.loader as ((
        args: LoaderFunctionArgs,
      ) => unknown) & {
        [WRAPPED_LOADER_SYMBOL]?: boolean;
      };
      if (!original[WRAPPED_LOADER_SYMBOL]) {
        const wrapped = (args: LoaderFunctionArgs) => {
          const baseContext = args.context;
          const nextContext =
            baseContext && typeof baseContext === 'object'
              ? Object.assign(baseContext, { discovery: service })
              : { discovery: service };
          return original({
            ...args,
            context: nextContext as LoaderFunctionArgs['context'],
          });
        };
        (wrapped as unknown as Record<symbol, unknown>)[WRAPPED_LOADER_SYMBOL] =
          true;
        route.loader = wrapped;
      }
    }
    if (Array.isArray(route.children) && route.children.length > 0) {
      injectDiscoveryIntoLoaders(route.children, service);
    }
  }
  return routes;
}

export function tagDynamicRoute(route: RouteObject): RouteObject {
  // Keep enumerable so downstream modifyRoutes hooks using `{ ...route }`
  // preserve the symbol tag across shallow clones (Symbols remain omitted from
  // Object.keys and JSON.stringify).
  Object.defineProperty(route, DYNAMIC_ROUTE_SYMBOL, {
    value: true,
    enumerable: true,
    configurable: true,
  });
  return route;
}

/**
 * Detect pure CSR producers (e.g. legacy browser-only MF / Vmok manifests)
 * whose global snapshot has a browser `remoteEntry` but neither a Node
 * `ssrRemoteEntry` nor a Service App endpoint (`serviceBaseUrl` / `servicePath`).
 * Passing `noSSR: true` on both server and browser ensures SSR skips executing
 * browser-only entries on Node (`window is not defined`) and browser hydration
 * matches the server placeholder without hydration mismatches.
 */
export function isClientOnlyRemoteSnapshot(route: RemoteRoute): boolean {
  try {
    const globalSnapshot = helpers.global.getGlobalSnapshot() as
      GlobalModuleInfo | undefined;
    if (!globalSnapshot || typeof globalSnapshot !== 'object') return false;
    const key = findModuleInfoKey(
      globalSnapshot,
      route.moduleName,
      route.versionOrUrl,
    );
    const entry = key ? globalSnapshot[key] : undefined;
    if (!entry || typeof entry !== 'object') return false;

    const hasBrowserEntry =
      typeof entry.remoteEntry === 'string' && entry.remoteEntry.length > 0;
    if (!hasBrowserEntry) return false;

    const hasSsrEntry =
      typeof entry.ssrRemoteEntry === 'string' &&
      entry.ssrRemoteEntry.length > 0;
    if (hasSsrEntry) return false;

    const hasServiceBaseUrl =
      typeof entry.serviceBaseUrl === 'string' &&
      entry.serviceBaseUrl.length > 0;
    if (hasServiceBaseUrl) return false;

    if (Array.isArray(entry.modules)) {
      const hasServicePath = (
        entry.modules as Array<Record<string, unknown>>
      ).some(mod => typeof mod?.servicePath === 'string' && mod.servicePath);
      if (hasServicePath) return false;
    }

    return true;
  } catch {
    return false;
  }
}

export interface DynamicRouteAdapter {
  createModernReactRemote: CreateReactRemote;
  useRemoteBasename: () => string;
}

/**
 * Shared Browser/Node route component wrapper preserving identical `noSSR`
 * detection, lazy MF instance lookup, and internal mount metadata override order.
 */
export function createDynamicRouteComponent(
  adapter: DynamicRouteAdapter,
  route: RemoteRoute,
  parentMountId: string,
  store?: DiscoveryStore,
): React.ComponentType {
  const requestId = composeRemoteId(route.moduleName, route.expose);
  const resolvedInstance = store?.getFederationInstance?.() ?? undefined;
  const noSSR = isClientOnlyRemoteSnapshot(route);
  const Remote = adapter.createModernReactRemote({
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
    const matchedBasename = adapter.useRemoteBasename();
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
      ...(store && typeof window === 'undefined'
        ? { [INTERNAL_STORE_KEY]: store }
        : {}),
    };
    return React.createElement(Remote, mergedProps);
  };
}

export type DynamicRouteBuilder = (
  routes: readonly DiscoveredRoute[],
  parentMountId: string,
  parentBasename: string,
) => RouteObject[];
