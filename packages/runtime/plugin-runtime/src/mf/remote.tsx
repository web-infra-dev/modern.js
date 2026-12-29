'use client';

import {
  UNSAFE_DataRouterContext,
  UNSAFE_LocationContext,
  UNSAFE_NavigationContext,
} from '@modern-js/runtime-utils/router';
import {
  createReactRemoteFactory,
  type BridgeHostRouterHookContext,
  type BridgeHostRouterState,
  type BridgeNavigationSnapshot,
} from '@module-federation/react';
import { useContext, useRef } from 'react';
import { addBasename, normalizeBasename } from './location';
import {
  resolveDefaultFederationInstance,
  useInferredMountBasename,
} from './remote.routing';

export {
  useRemoteBasename,
  type ModernCreateReactRemote,
  type ModernCreateReactRemoteOptions,
  type ModernReactRemoteAutoInject,
  type ModernReactRemoteAutoInjectOptions,
  type ModernReactRemoteByIdProps,
  type ModernReactRemoteComponent,
} from './remote.routing';

function formatLocation(loc: {
  pathname: string;
  search?: string;
  hash?: string;
}): string {
  return `${loc.pathname || '/'}${loc.search || ''}${loc.hash || ''}`;
}

function formatLocalRouterLocation(
  loc: { pathname: string; search?: string; hash?: string },
  routerBasename?: string,
): string {
  const raw = formatLocation(loc);
  const normalizedBase = normalizeBasename(routerBasename);
  return normalizedBase !== '/' ? addBasename(raw, normalizedBase) : raw;
}

function readNavigatorLocationKey(navigator: unknown): string | undefined {
  if (!navigator || typeof navigator !== 'object') return undefined;
  const loc = (navigator as { location?: { key?: unknown } }).location;
  return typeof loc?.key === 'string' && loc.key.length > 0
    ? loc.key
    : undefined;
}

/**
 * Thin Modern.js host router hook passed to `@module-federation/react`'s
 * `createReactRemoteFactory`. All `autoInject`, `memoryRoute` isolation,
 * browser fallback (`createBrowserNavigation()`), and option precedence are
 * owned by `@module-federation/react`.
 */
function useModernBrowserHostRouter({
  explicitBasename,
  inferBasename,
  hasMemoryRoute,
  isServer,
}: BridgeHostRouterHookContext): BridgeHostRouterState | null {
  const dataRouterContext = useContext(UNSAFE_DataRouterContext);
  const navigationContext = useContext(UNSAFE_NavigationContext);
  const locationContext = useContext(UNSAFE_LocationContext);
  const basename = useInferredMountBasename(
    explicitBasename,
    inferBasename,
    hasMemoryRoute,
  );
  const nonDataSnapshotRef = useRef<{
    committedLocation: unknown;
    routerBasename: string | undefined;
    snapshot: BridgeNavigationSnapshot;
  } | null>(null);

  if (!navigationContext) {
    // Outside a Modern Router: returning null lets @module-federation/react
    // fall back to built-in createBrowserNavigation() in browsers.
    return null;
  }

  if (isServer) {
    return { basename };
  }

  const dataRouter = dataRouterContext?.router;
  if (!dataRouter) {
    const committedLoc = locationContext.location;
    if (
      !nonDataSnapshotRef.current ||
      nonDataSnapshotRef.current.committedLocation !== committedLoc ||
      nonDataSnapshotRef.current.routerBasename !== navigationContext.basename
    ) {
      nonDataSnapshotRef.current = {
        committedLocation: committedLoc,
        routerBasename: navigationContext.basename,
        snapshot: {
          url: formatLocalRouterLocation(
            committedLoc,
            navigationContext.basename,
          ),
          state: committedLoc.state,
          ...(committedLoc.key !== undefined ? { key: committedLoc.key } : {}),
        },
      };
    }
  }

  const router = {
    location: locationContext.location,
    routerBasename: navigationContext.basename,
    basename,
    createHref: (to: string) => navigationContext.navigator.createHref(to),
    getSnapshot: (): BridgeNavigationSnapshot => {
      if (dataRouter) {
        const loc = dataRouter.state.location;
        return {
          url: formatLocation(loc),
          state: loc.state,
          ...(loc.key !== undefined ? { key: loc.key } : {}),
        };
      }
      if (nonDataSnapshotRef.current) {
        return nonDataSnapshotRef.current.snapshot;
      }
      const loc = locationContext.location;
      return {
        url: formatLocalRouterLocation(loc, navigationContext.basename),
        state: loc.state,
        ...(loc.key !== undefined ? { key: loc.key } : {}),
      };
    },
    go: (delta: number) =>
      dataRouter
        ? dataRouter.navigate(delta)
        : navigationContext.navigator.go(delta),
    navigate: (
      to: string | number,
      options?: { replace?: boolean; state?: unknown },
    ) => {
      if (dataRouter) {
        if (typeof to === 'number') {
          return dataRouter.navigate(to);
        }
        return dataRouter.navigate(to, options);
      }
      if (typeof to === 'number') {
        navigationContext.navigator.go(to);
        return;
      }
      const fullTarget = addBasename(to, navigationContext.basename);
      const nextState =
        options && 'state' in options ? options.state : undefined;
      if (options?.replace) {
        navigationContext.navigator.replace(fullTarget, nextState);
      } else {
        navigationContext.navigator.push(fullTarget, nextState);
      }
      if (nonDataSnapshotRef.current) {
        const nextKey = readNavigatorLocationKey(navigationContext.navigator);
        nonDataSnapshotRef.current.snapshot = {
          url: fullTarget,
          state: nextState ?? null,
          ...(nextKey !== undefined ? { key: nextKey } : {}),
        };
      }
    },
  };
  return {
    basename,
    router,
  };
}

/**
 * Create a remote React component / application wrapper for Modern.js hosts.
 *
 * Built directly on `@module-federation/react`'s `createReactRemoteFactory`,
 * supplying only Modern.js's route context (`UNSAFE_*Context`).
 */
export const { createReactRemote, ReactRemote, prefetch } =
  createReactRemoteFactory({
    getInstance: resolveDefaultFederationInstance,
    useHostRouter: useModernBrowserHostRouter,
    defaultInferBasename: true,
  });
