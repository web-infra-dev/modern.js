import {
  projectGlobalModuleInfo,
  projectModuleInfoEntry,
  type SlimGlobalModuleInfo,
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
  if (!moduleInfo || typeof moduleInfo !== 'object') return undefined;
  if (version) {
    const exact = `${moduleName}:${version}`;
    if (moduleInfo[exact]) return exact;
    for (const key of Object.keys(moduleInfo)) {
      if (key.endsWith(`:${moduleName}:${version}`)) return key;
    }
  }
  const direct = moduleInfo[moduleName];
  if (direct && typeof direct === 'object') {
    if (
      version &&
      'version' in direct &&
      direct.version &&
      direct.version !== version
    ) {
      return undefined;
    }
    return moduleName;
  }
  return undefined;
}

/**
 * Extract only the `moduleInfo` entries required by the specified routes
 * (plus their transitive `remotesInfo` dependency closure and matching
 * consumer `remotesInfo` entries), delegating entry projection to
 * `@module-federation/sdk`.
 */
export function selectScopedModuleInfo(
  moduleInfo: GlobalModuleInfo | undefined,
  routes: readonly RemoteRoute[],
  snapshotOptions?: DiscoverySnapshotOptions,
): GlobalModuleInfo {
  if (!moduleInfo || typeof moduleInfo !== 'object' || routes.length === 0) {
    return {};
  }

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
  if (rootKeys.length === 0) {
    return {};
  }

  const scoped = (
    snapshotOptions
      ? projectGlobalModuleInfo(moduleInfo as SlimGlobalModuleInfo, {
          ...snapshotOptions,
          keys: rootKeys,
          includeTransitiveRemotes: true,
        })
      : projectGlobalModuleInfo(moduleInfo as SlimGlobalModuleInfo, {
          keys: rootKeys,
          includeTransitiveRemotes: true,
          assetsMode: 'all',
          includeShared: true,
          omitDefaultRemoteEntryType: false,
          preferStaticPublicPath: false,
        })
  ) as GlobalModuleInfo;

  // Derive the retained module names (direct + transitive) to scope consumer-only root entries.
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
