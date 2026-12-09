import { type ModuleActivator, isRouteReadyInMemory } from './activation';
import {
  isResolvedRemoteRoute,
  matchDynamicRoute,
  normalizeRoutePattern,
  toRouteSkeleton,
  validateRemoteRoutes,
} from './match';
import {
  type MountState,
  type StagedLayer,
  createMountState,
  getEffectiveMountRoutes,
  mergeRoutesIntoMount,
} from './mountState';
import { projectAllModuleInfo, selectScopedModuleInfo } from './snapshot';
import type {
  DiscoveredRoute,
  DiscoveryLifecycle,
  DiscoverySnapshotOptions,
  DiscoveryStrategy,
  GlobalModuleInfo,
  RemoteRoute,
  SerializedDiscoveryState,
} from './types';

function buildSerializedMountHeader(
  mount: MountState,
  matchedResolved: RemoteRoute | undefined,
) {
  return {
    mountId: mount.mountId,
    ...(mount.parentMountId ? { parentMountId: mount.parentMountId } : {}),
    consumer: mount.consumer,
    basename: mount.basename,
    ...(matchedResolved ? { matchedRoute: matchedResolved } : {}),
    ...(mount.sid !== undefined ? { sid: mount.sid } : {}),
  };
}

export function dehydrateDiscoveryState(params: {
  mounts: Map<string, MountState>;
  target: { pathname: string; search: string };
  strategy: DiscoveryStrategy;
  indexedModuleInfo: GlobalModuleInfo;
  hasIndexedModuleInfo: boolean;
  snapshotOptions: DiscoverySnapshotOptions;
  lifecycle: DiscoveryLifecycle;
}): SerializedDiscoveryState | undefined {
  const {
    mounts,
    target,
    strategy,
    indexedModuleInfo,
    hasIndexedModuleInfo,
    snapshotOptions,
    lifecycle,
  } = params;
  if (!mounts.size) return undefined;
  const targetKey = `${target.pathname}${target.search}`;

  const matchedRoutesForPayload: RemoteRoute[] = [];
  const contexts = [...mounts.values()].map(mount => {
    const allRoutes = getEffectiveMountRoutes(mount);
    const matched =
      mount.targets.get(targetKey)?.matched ??
      matchDynamicRoute(allRoutes, target.pathname, mount.basename)?.route;
    const matchedPattern = matched
      ? normalizeRoutePattern(matched.route)
      : undefined;
    const matchedResolved = isResolvedRemoteRoute(matched)
      ? matched
      : undefined;

    if (matchedResolved) {
      matchedRoutesForPayload.push(matchedResolved);
    }

    const header = buildSerializedMountHeader(mount, matchedResolved);
    const allRoutesReady =
      allRoutes.length > 0 &&
      allRoutes.every(r => isRouteReadyInMemory(r, indexedModuleInfo));

    if (strategy === 'eager') {
      return { ...header, routes: allRoutes };
    }

    // Respect explicit `hasCompletion: false` when all routes are already resolved,
    // avoiding unnecessary client `phase: 'completion'` requests for SSR-only resolvers.
    if (mount.hasCompletion === false && allRoutesReady) {
      for (const route of allRoutes) {
        if (isResolvedRemoteRoute(route)) {
          matchedRoutesForPayload.push(route);
        }
      }
      return { ...header, routes: allRoutes, hasCompletion: false };
    }

    // Stage 1 ('matched-then-idle' & 'on-demand'):
    // Serialize full route list with ONLY matched route fully addressed and
    // all unmatched sibling routes projected to pure lightweight skeletons.
    let hasUnmatchedOrSkeleton = mount.hasCompletion === true;
    const slimRoutes: DiscoveredRoute[] = allRoutes.map(route => {
      const pattern = normalizeRoutePattern(route.route);
      if (matchedPattern !== undefined && pattern === matchedPattern) {
        if (!isResolvedRemoteRoute(route)) {
          hasUnmatchedOrSkeleton = true;
        }
        return route;
      }
      hasUnmatchedOrSkeleton = true;
      return toRouteSkeleton(route);
    });

    return {
      ...header,
      routes: slimRoutes,
      ...(hasUnmatchedOrSkeleton ? { hasCompletion: true } : {}),
    };
  });

  let serializedModuleInfo: GlobalModuleInfo | undefined;
  if (hasIndexedModuleInfo) {
    const projected =
      strategy === 'eager'
        ? projectAllModuleInfo(indexedModuleInfo, snapshotOptions)
        : selectScopedModuleInfo(
            indexedModuleInfo,
            matchedRoutesForPayload,
            snapshotOptions,
          );
    if (Object.keys(projected).length > 0) {
      serializedModuleInfo = projected;
    }
  }

  let lifecycleState: unknown;
  try {
    lifecycleState = lifecycle.dehydrate?.();
  } catch (error) {
    console.error(error);
  }

  return {
    version: 1,
    target,
    contexts,
    ...(serializedModuleInfo ? { moduleInfo: serializedModuleInfo } : {}),
    ...(lifecycleState !== undefined ? { lifecycleState } : {}),
  };
}

export function hydrateDiscoveryState(params: {
  state: SerializedDiscoveryState;
  mounts: Map<string, MountState>;
  activator: ModuleActivator;
  indexModuleInfo: (moduleInfo?: GlobalModuleInfo) => void;
  lifecycle: DiscoveryLifecycle;
}):
  | { touched: string[]; target: { pathname: string; search: string } }
  | undefined {
  const { state, mounts, activator, indexModuleInfo, lifecycle } = params;
  if (!state || state.version !== 1 || !Array.isArray(state.contexts)) {
    return undefined;
  }
  const targetKey = `${state.target.pathname}${state.target.search}`;
  const layers: StagedLayer[] = state.contexts.map((ctx, index) => {
    const validated = validateRemoteRoutes(
      ctx.routes,
      ctx.consumer,
      ctx.mountId,
      targetKey,
    );
    const matchedRoute =
      ctx.matchedRoute ??
      matchDynamicRoute(validated, state.target.pathname, ctx.basename)?.route;
    return {
      mountId: ctx.mountId,
      parentMountId: ctx.parentMountId,
      consumer: ctx.consumer,
      basename: ctx.basename,
      routes: validated,
      matchedRoute,
      moduleInfo: index === 0 ? state.moduleInfo : undefined,
      sid: ctx.sid,
      hasCompletion: ctx.hasCompletion,
    };
  });

  activator.registerMFModulesForLayers(layers, targetKey);

  const touched: string[] = [];
  for (const layer of layers) {
    const mount = createMountState(layer);
    mergeRoutesIntoMount(mount, layer.routes);
    mount.targets.set(targetKey, {
      routes: layer.routes,
      matched: layer.matchedRoute,
    });
    mounts.set(layer.mountId, mount);
    touched.push(layer.mountId);
  }
  indexModuleInfo(state.moduleInfo);
  if (state.lifecycleState !== undefined) {
    lifecycle.hydrate?.(state.lifecycleState);
  }

  return { touched, target: state.target };
}
