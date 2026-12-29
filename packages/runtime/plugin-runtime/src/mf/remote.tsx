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
} from '@module-federation/react';
import { useContext } from 'react';
import { addBasename } from './location';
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

  if (!navigationContext) {
    // Outside a Modern Router: returning null lets @module-federation/react
    // fall back to built-in createBrowserNavigation() in browsers.
    return null;
  }

  if (isServer) {
    return { basename };
  }

  const dataRouter = dataRouterContext?.router;
  const router = {
    location: locationContext.location,
    routerBasename: navigationContext.basename,
    basename,
    createHref: (to: string) => navigationContext.navigator.createHref(to),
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
      if (options?.replace) {
        navigationContext.navigator.replace(fullTarget, options?.state);
      } else {
        navigationContext.navigator.push(fullTarget, options?.state);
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
