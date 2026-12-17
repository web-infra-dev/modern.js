import {
  type SlimGlobalModuleInfo,
  projectGlobalModuleInfo,
  projectModuleInfoEntry,
  findModuleInfoKey as sdkFindModuleInfoKey,
} from '@module-federation/sdk';
import type {
  DiscoverySnapshotOptions,
  GlobalModuleInfo,
  RemoteRoute,
} from './types';

export function findModuleInfoKey(
  moduleInfo: GlobalModuleInfo | undefined,
  moduleName: string,
  version?: string,
): string | undefined {
  return sdkFindModuleInfoKey(
    moduleInfo as SlimGlobalModuleInfo | undefined,
    moduleName,
    version,
  );
}

function collectRouteRootKeys(
  moduleInfo: GlobalModuleInfo,
  routes: readonly RemoteRoute[],
): string[] {
  const rootKeys: string[] = [];
  for (const route of routes) {
    const key = findModuleInfoKey(
      moduleInfo,
      route.moduleName,
      route.versionOrUrl,
    );
    if (key) {
      rootKeys.push(key);
    }
  }
  return rootKeys;
}

function appendConsumerOnlyEntries(
  moduleInfo: GlobalModuleInfo,
  scoped: GlobalModuleInfo,
  routes: readonly RemoteRoute[],
  snapshotOptions?: DiscoverySnapshotOptions,
): GlobalModuleInfo {
  const selectedModuleNames = new Set<string>(routes.map(r => r.moduleName));
  for (const [key, entry] of Object.entries(scoped)) {
    const baseName = key.includes(':') ? key.slice(0, key.indexOf(':')) : key;
    selectedModuleNames.add(baseName);
    const remotesInfo = entry?.remotesInfo as
      Record<string, { matchedVersion?: string }> | undefined;
    if (remotesInfo && typeof remotesInfo === 'object') {
      for (const depName of Object.keys(remotesInfo)) {
        selectedModuleNames.add(depName);
      }
    }
  }

  // Include consumer-only root entries (no `remoteEntry`) scoped to the selected remotes.
  for (const [key, entry] of Object.entries(moduleInfo)) {
    if (key in scoped || !entry || typeof entry !== 'object') continue;
    if ('remoteEntry' in entry && entry.remoteEntry) continue;
    const remotesInfo = entry.remotesInfo as
      Record<string, { matchedVersion: string }> | undefined;
    if (!remotesInfo || typeof remotesInfo !== 'object') continue;
    const filteredRemotes: Record<string, { matchedVersion: string }> = {};
    for (const [depName, depMeta] of Object.entries(remotesInfo)) {
      if (selectedModuleNames.has(depName)) {
        filteredRemotes[depName] = depMeta;
      }
    }
    if (Object.keys(filteredRemotes).length > 0) {
      const nextConsumer = { ...entry, remotesInfo: filteredRemotes };
      scoped[key] = snapshotOptions
        ? (projectModuleInfoEntry(
            nextConsumer as SlimGlobalModuleInfo[string],
            snapshotOptions,
          ) as Record<string, unknown>)
        : nextConsumer;
    }
  }

  return scoped;
}

/**
 * Pure key + transitive `remotesInfo` closure slice WITHOUT field projection.
 * Used during runtime route activation so retained entries keep all fields intact.
 */
export function selectModuleInfoSlice(
  moduleInfo: GlobalModuleInfo | undefined,
  routes: readonly RemoteRoute[],
): GlobalModuleInfo {
  if (!moduleInfo || typeof moduleInfo !== 'object' || routes.length === 0) {
    return {};
  }
  const rootKeys = collectRouteRootKeys(moduleInfo, routes);
  if (rootKeys.length === 0) {
    return {};
  }

  const scoped: GlobalModuleInfo = {};
  const queue = [...rootKeys];
  while (queue.length > 0) {
    const key = queue.shift()!;
    if (key in scoped) continue;
    const entry = moduleInfo[key];
    if (!entry) continue;
    scoped[key] = entry;
    const remotesInfo = entry.remotesInfo as
      Record<string, { matchedVersion?: string }> | undefined;
    if (remotesInfo && typeof remotesInfo === 'object') {
      for (const [depName, depMeta] of Object.entries(remotesInfo)) {
        const depKey = findModuleInfoKey(
          moduleInfo,
          depName,
          depMeta?.matchedVersion,
        );
        if (depKey && !(depKey in scoped)) {
          queue.push(depKey);
        }
      }
    }
  }

  return appendConsumerOnlyEntries(moduleInfo, scoped, routes);
}

/**
 * Extract and slim-project only the `moduleInfo` entries required by the
 * specified routes (plus their transitive `remotesInfo` closure and matching
 * consumer `remotesInfo` entries), delegating entry projection to `@module-federation/sdk`.
 */
export function selectScopedModuleInfo(
  moduleInfo: GlobalModuleInfo | undefined,
  routes: readonly RemoteRoute[],
  snapshotOptions?: DiscoverySnapshotOptions,
): GlobalModuleInfo {
  if (!snapshotOptions) {
    return selectModuleInfoSlice(moduleInfo, routes);
  }
  if (!moduleInfo || typeof moduleInfo !== 'object' || routes.length === 0) {
    return {};
  }
  const rootKeys = collectRouteRootKeys(moduleInfo, routes);
  if (rootKeys.length === 0) {
    return {};
  }

  const scoped = projectGlobalModuleInfo(moduleInfo as SlimGlobalModuleInfo, {
    ...snapshotOptions,
    keys: rootKeys,
    includeTransitiveRemotes: true,
  }) as GlobalModuleInfo;

  return appendConsumerOnlyEntries(moduleInfo, scoped, routes, snapshotOptions);
}

export function mergeGlobalModuleInfo(
  target: GlobalModuleInfo,
  incoming?: GlobalModuleInfo,
  options?: { preserveExisting?: boolean },
): GlobalModuleInfo {
  if (!incoming || typeof incoming !== 'object') {
    return target;
  }
  const preserveExisting = options?.preserveExisting ?? false;
  for (const [key, nextEntry] of Object.entries(incoming)) {
    if (!nextEntry || typeof nextEntry !== 'object') {
      if (!preserveExisting || target[key] === undefined) {
        target[key] = nextEntry;
      }
      continue;
    }
    const prevEntry = target[key];
    const isNextConsumerOnly = !(
      'remoteEntry' in nextEntry && nextEntry.remoteEntry
    );
    const isPrevConsumerOnly =
      prevEntry &&
      typeof prevEntry === 'object' &&
      !('remoteEntry' in prevEntry && prevEntry.remoteEntry);

    if (
      prevEntry &&
      typeof prevEntry === 'object' &&
      isNextConsumerOnly &&
      isPrevConsumerOnly
    ) {
      const prevRemotes =
        prevEntry.remotesInfo && typeof prevEntry.remotesInfo === 'object'
          ? (prevEntry.remotesInfo as Record<string, unknown>)
          : undefined;
      const nextRemotes =
        nextEntry.remotesInfo && typeof nextEntry.remotesInfo === 'object'
          ? (nextEntry.remotesInfo as Record<string, unknown>)
          : undefined;
      target[key] = {
        ...(preserveExisting ? nextEntry : prevEntry),
        ...(preserveExisting ? prevEntry : nextEntry),
        ...(prevRemotes || nextRemotes
          ? {
              remotesInfo: preserveExisting
                ? { ...(nextRemotes || {}), ...(prevRemotes || {}) }
                : { ...(prevRemotes || {}), ...(nextRemotes || {}) },
            }
          : {}),
      };
      continue;
    }

    if (preserveExisting && prevEntry !== undefined) {
      continue;
    }
    target[key] = nextEntry;
  }
  return target;
}

export function projectAllModuleInfo(
  moduleInfo: GlobalModuleInfo | undefined,
  snapshotOptions?: DiscoverySnapshotOptions,
): GlobalModuleInfo {
  if (!moduleInfo || typeof moduleInfo !== 'object') return {};
  if (!snapshotOptions) return { ...moduleInfo };
  return projectGlobalModuleInfo(
    moduleInfo as SlimGlobalModuleInfo,
    snapshotOptions,
  ) as GlobalModuleInfo;
}
