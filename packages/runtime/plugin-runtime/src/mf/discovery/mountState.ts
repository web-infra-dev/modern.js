import { isResolvedRemoteRoute, normalizeRoutePattern } from './match';
import type {
  ApplicationRef,
  DiscoveredContext,
  DiscoveredRoute,
  DiscoveryPriority,
  GlobalModuleInfo,
} from './types';

export type CompletionStatus =
  'idle' | 'scheduled' | 'in-flight' | 'completed' | 'failed';

export interface TargetRecord {
  routes: DiscoveredRoute[];
  matched?: DiscoveredRoute;
}

export interface MountState {
  mountId: string;
  parentMountId?: string;
  consumer: ApplicationRef | null;
  basename: string;
  routesByPattern: Map<string, DiscoveredRoute>;
  targets: Map<string, TargetRecord>;
  /** Monotonic generation incremented on explicit `cache: 'reload'` to fence stale in-flight phase writes. */
  generation: number;
  sid?: string;
  /** Monotonic counter incremented whenever `sid` changes to fence out-of-order concurrent responses. */
  sidEpoch: number;
  /** Last committed `sidEpoch` recorded for each observed `sid`. */
  sidEpochs: Map<string, number>;
  /**
   * Tri-state completion hint:
   * - `true`: resolver explicitly signalled pending background completion
   * - `false`: resolver explicitly signalled no completion needed
   * - `undefined`: infer from unready/skeleton routes or dedicated `loadCompletion`
   */
  hasCompletion?: boolean;
  completionStatus: CompletionStatus;
  cancelIdleHandle?: () => void;
  completionController?: AbortController;
  completionPromise?: Promise<void>;
}

export interface StagedLayer {
  mountId: string;
  parentMountId?: string;
  consumer: ApplicationRef | null;
  basename: string;
  routes: DiscoveredRoute[];
  matchedRoute?: DiscoveredRoute;
  moduleInfo?: GlobalModuleInfo;
  sid?: string;
  hasCompletion?: boolean;
  preserveExistingResolved?: boolean;
}

export function advanceMountSid(
  mount: MountState,
  nextSid: string | undefined,
  resetHistory = false,
): void {
  if (resetHistory) {
    mount.sidEpochs.clear();
    mount.sidEpoch = 0;
    mount.sid = undefined;
  }
  if (nextSid === undefined) {
    return;
  }
  if (mount.sid !== nextSid) {
    mount.sidEpoch += 1;
    mount.sid = nextSid;
  } else if (mount.sidEpoch === 0) {
    mount.sidEpoch = 1;
  }
  mount.sidEpochs.set(nextSid, mount.sidEpoch);
}

export function isStaleConcurrentSid(
  mount: MountState,
  floorSidEpoch: number,
  receivedSid: string | undefined,
): boolean {
  if (mount.sid === undefined || mount.sidEpoch <= floorSidEpoch) {
    return false;
  }
  if (receivedSid === undefined) {
    return true;
  }
  if (receivedSid === mount.sid) {
    return false;
  }
  const recordedEpoch = mount.sidEpochs.get(receivedSid);
  return recordedEpoch !== undefined && recordedEpoch < mount.sidEpoch;
}

export function mergeDiscoveredRoute(
  existing: DiscoveredRoute | undefined,
  incoming: DiscoveredRoute,
): DiscoveredRoute {
  if (!existing) return incoming;
  const existingResolved = isResolvedRemoteRoute(existing);
  const incomingResolved = isResolvedRemoteRoute(incoming);
  if (existingResolved && !incomingResolved) {
    // Preserve resolved addressing while merging any newly supplied display metadata.
    return {
      ...existing,
      ...(incoming.title !== undefined && existing.title === undefined
        ? { title: incoming.title }
        : {}),
      ...(incoming.meta && !existing.meta
        ? { meta: { ...incoming.meta } }
        : {}),
    };
  }
  if (incomingResolved) {
    return {
      ...incoming,
      ...(incoming.title === undefined && existing.title !== undefined
        ? { title: existing.title }
        : {}),
      ...(!incoming.meta && existing.meta
        ? { meta: { ...existing.meta } }
        : {}),
      ...(!incoming.props && existing.props
        ? { props: { ...existing.props } }
        : {}),
    };
  }
  return {
    ...existing,
    ...incoming,
  };
}

export function getEffectiveMountRoutes(mount: MountState): DiscoveredRoute[] {
  return [...mount.routesByPattern.values()];
}

export function mergeRoutesIntoMount(
  mount: MountState,
  routes: readonly DiscoveredRoute[],
  options?: { preserveResolved?: boolean },
): void {
  const preserveResolved = options?.preserveResolved ?? false;
  for (const route of routes) {
    const pattern = normalizeRoutePattern(route.route);
    const existing = mount.routesByPattern.get(pattern);
    if (preserveResolved && isResolvedRemoteRoute(existing)) {
      continue;
    }
    mount.routesByPattern.set(pattern, mergeDiscoveredRoute(existing, route));
  }
}

export function createMountState(layer: StagedLayer): MountState {
  const sidEpochs = new Map<string, number>();
  const sidEpoch = layer.sid !== undefined ? 1 : 0;
  if (layer.sid !== undefined) {
    sidEpochs.set(layer.sid, sidEpoch);
  }
  return {
    mountId: layer.mountId,
    parentMountId: layer.parentMountId,
    consumer: layer.consumer,
    basename: layer.basename,
    routesByPattern: new Map(),
    targets: new Map(),
    generation: 0,
    sid: layer.sid,
    sidEpoch,
    sidEpochs,
    hasCompletion: layer.hasCompletion,
    completionStatus: 'idle',
  };
}

export function upsertMountLayer(
  mounts: Map<string, MountState>,
  layer: StagedLayer,
  targetKey: string,
  cacheMode: 'default' | 'reload' = 'default',
): MountState {
  let mount = mounts.get(layer.mountId);
  if (!mount) {
    mount = createMountState(layer);
    mounts.set(layer.mountId, mount);
  } else {
    mount.parentMountId = layer.parentMountId;
    mount.consumer = layer.consumer;
    mount.basename = layer.basename;
    if (cacheMode === 'reload') {
      advanceMountSid(mount, layer.sid, true);
    } else if (!layer.preserveExistingResolved) {
      advanceMountSid(mount, layer.sid);
    }
    if (layer.hasCompletion !== undefined) {
      mount.hasCompletion = layer.hasCompletion;
    }
  }

  if (cacheMode === 'reload') {
    const reloadedByPattern = new Map<string, DiscoveredRoute>();
    for (const route of layer.routes) {
      reloadedByPattern.set(normalizeRoutePattern(route.route), route);
    }

    const previousMatch = mount.targets.get(targetKey)?.matched;
    const prevMatchedPattern = previousMatch
      ? normalizeRoutePattern(previousMatch.route)
      : undefined;
    const revokedPattern =
      prevMatchedPattern !== undefined &&
      !reloadedByPattern.has(prevMatchedPattern)
        ? prevMatchedPattern
        : undefined;

    mount.targets.set(targetKey, {
      routes: layer.routes,
      matched: layer.matchedRoute,
    });

    // Propagate authoritative reload updates (both revoked pattern removal and
    // replaced/demoted route definitions) into sibling target caches so a later
    // reload of an unrelated target can never resurrect withdrawn addressing.
    for (const [cachedKey, record] of mount.targets.entries()) {
      if (cachedKey === targetKey) continue;
      let changed = false;
      const nextRoutes: DiscoveredRoute[] = [];
      for (const route of record.routes) {
        const pattern = normalizeRoutePattern(route.route);
        if (pattern === revokedPattern) {
          changed = true;
          continue;
        }
        const authoritative = reloadedByPattern.get(pattern);
        if (authoritative !== undefined) {
          nextRoutes.push(authoritative);
          if (authoritative !== route) changed = true;
          continue;
        }
        nextRoutes.push(route);
      }
      if (changed) {
        const matchedPattern = record.matched
          ? normalizeRoutePattern(record.matched.route)
          : undefined;
        const nextMatched =
          matchedPattern === undefined || matchedPattern === revokedPattern
            ? undefined
            : (reloadedByPattern.get(matchedPattern) ?? record.matched);
        mount.targets.set(cachedKey, {
          routes: nextRoutes,
          matched: nextMatched,
        });
      }
    }

    const rebuilt = new Map<string, DiscoveredRoute>();
    for (const record of mount.targets.values()) {
      for (const route of record.routes) {
        const pattern = normalizeRoutePattern(route.route);
        rebuilt.set(pattern, mergeDiscoveredRoute(rebuilt.get(pattern), route));
      }
    }
    mount.routesByPattern = rebuilt;
    mount.generation += 1;
    mount.cancelIdleHandle?.();
    mount.cancelIdleHandle = undefined;
    mount.completionController?.abort(
      new Error('Background completion superseded by discovery reload.'),
    );
    mount.completionController = undefined;
    mount.completionPromise = undefined;
    mount.completionStatus =
      layer.hasCompletion === false &&
      [...rebuilt.values()].every(r => isResolvedRemoteRoute(r))
        ? 'completed'
        : 'idle';
  } else {
    mount.targets.set(targetKey, {
      routes: layer.routes,
      matched: layer.matchedRoute,
    });
    mergeRoutesIntoMount(mount, layer.routes, {
      preserveResolved: layer.preserveExistingResolved,
    });
  }

  return mount;
}

export function buildDiscoveredContext(
  mount: MountState,
  targetKey?: string,
): DiscoveredContext {
  const rawMatched = targetKey
    ? mount.targets.get(targetKey)?.matched
    : undefined;
  return {
    mountId: mount.mountId,
    parentMountId: mount.parentMountId,
    consumer: mount.consumer,
    basename: mount.basename,
    routes: Object.freeze(getEffectiveMountRoutes(mount)),
    matchedRoute: isResolvedRemoteRoute(rawMatched) ? rawMatched : undefined,
    ...(mount.sid !== undefined ? { sid: mount.sid } : {}),
    ...(mount.hasCompletion === true ? { hasCompletion: true } : {}),
  };
}

export type { DiscoveryPriority };
