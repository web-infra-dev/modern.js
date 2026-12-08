import type {
  DiscoverySnapshotAssetsMode,
  DiscoverySnapshotOptions,
  GlobalModuleInfo,
  RemoteRoute,
} from './types';

const STATIC_RETURN_RE =
  /^(?:function\s*\(\s*\)\s*\{\s*|\(\s*\)\s*=>\s*\{\s*)?return\s+(['"])([^'"\\]*)\1\s*;?\s*\}?$/;
const STATIC_ARROW_RE = /^\(\s*\)\s*=>\s*(['"])([^'"\\]*)\1\s*;?$/;

function isAbsoluteUrl(value: string): boolean {
  return /^https?:\/\//i.test(value) || value.startsWith('//');
}

function inferAutoPublicPath(url: string): string {
  return url
    .replace(/#.*$/, '')
    .replace(/\?.*$/, '')
    .replace(/\/[^/]+$/, '/');
}

function extractStaticPublicPath(getPublicPath: string): string | undefined {
  const trimmed = getPublicPath.trim();
  if (!trimmed) return undefined;
  const returnMatch = STATIC_RETURN_RE.exec(trimmed);
  if (returnMatch) return returnMatch[2];
  const arrowMatch = STATIC_ARROW_RE.exec(trimmed);
  if (arrowMatch) return arrowMatch[2];
  return undefined;
}

function projectAssets(
  assets: unknown,
  assetsMode: DiscoverySnapshotAssetsMode,
): Record<string, unknown> | undefined {
  if (!assets || typeof assets !== 'object' || assetsMode === 'none') {
    return undefined;
  }
  const raw = assets as {
    js?: { sync?: string[]; async?: string[] };
    css?: { sync?: string[]; async?: string[] };
  };
  const jsSync = Array.isArray(raw.js?.sync) ? [...raw.js.sync] : [];
  const cssSync = Array.isArray(raw.css?.sync) ? [...raw.css.sync] : [];
  if (assetsMode === 'all') {
    return {
      js: {
        sync: jsSync,
        async: Array.isArray(raw.js?.async) ? [...raw.js.async] : [],
      },
      css: {
        sync: cssSync,
        async: Array.isArray(raw.css?.async) ? [...raw.css.async] : [],
      },
    };
  }
  return {
    js: { sync: jsSync },
    css: { sync: cssSync },
  };
}

export function projectModuleInfoEntry(
  entry: Record<string, unknown> | undefined,
  options: DiscoverySnapshotOptions = {},
): Record<string, unknown> | undefined {
  if (!entry || typeof entry !== 'object') return entry;

  const assetsMode = options.assetsMode ?? 'sync';
  const includeShared = options.includeShared ?? false;
  const projected: Record<string, unknown> = {};

  if (typeof entry.version === 'string' && entry.version.length > 0) {
    projected.version = entry.version;
  }
  if (typeof entry.buildVersion === 'string' && entry.buildVersion.length > 0) {
    projected.buildVersion = entry.buildVersion;
  }
  if (typeof entry.globalName === 'string' && entry.globalName.length > 0) {
    projected.globalName = entry.globalName;
  }
  if (
    typeof entry.serviceBaseUrl === 'string' &&
    entry.serviceBaseUrl.length > 0
  ) {
    projected.serviceBaseUrl = entry.serviceBaseUrl;
  }
  if (typeof entry.remoteEntry === 'string' && entry.remoteEntry.length > 0) {
    projected.remoteEntry = entry.remoteEntry;
  }
  if (
    typeof entry.remoteEntryType === 'string' &&
    entry.remoteEntryType.length > 0 &&
    entry.remoteEntryType !== 'global'
  ) {
    projected.remoteEntryType = entry.remoteEntryType;
  }
  if (
    typeof entry.ssrRemoteEntry === 'string' &&
    entry.ssrRemoteEntry.length > 0
  ) {
    projected.ssrRemoteEntry = entry.ssrRemoteEntry;
    if (
      typeof entry.ssrRemoteEntryType === 'string' &&
      entry.ssrRemoteEntryType.length > 0
    ) {
      projected.ssrRemoteEntryType = entry.ssrRemoteEntryType;
    }
  }
  if (entry.dev && typeof entry.dev === 'object') {
    projected.dev = entry.dev;
  }

  if (typeof entry.publicPath === 'string') {
    if (
      (entry.publicPath === 'auto' || entry.publicPath === '') &&
      typeof entry.version === 'string' &&
      isAbsoluteUrl(entry.version)
    ) {
      projected.publicPath = inferAutoPublicPath(entry.version);
    } else {
      projected.publicPath = entry.publicPath;
    }
    if (typeof entry.ssrPublicPath === 'string') {
      projected.ssrPublicPath = entry.ssrPublicPath;
    }
  } else if (
    typeof entry.getPublicPath === 'string' &&
    entry.getPublicPath.length > 0
  ) {
    const staticPath = extractStaticPublicPath(entry.getPublicPath);
    if (staticPath !== undefined) {
      projected.publicPath = staticPath;
    } else {
      projected.getPublicPath = entry.getPublicPath;
    }
  }

  if (
    entry.remotesInfo &&
    typeof entry.remotesInfo === 'object' &&
    !Array.isArray(entry.remotesInfo)
  ) {
    const entries = Object.entries(
      entry.remotesInfo as Record<string, { matchedVersion: string }>,
    );
    if (entries.length > 0) {
      projected.remotesInfo = Object.fromEntries(entries);
    }
  }

  if (includeShared && Array.isArray(entry.shared) && entry.shared.length > 0) {
    projected.shared = entry.shared.map(item => {
      if (!item || typeof item !== 'object') return item;
      const sharedItem = item as Record<string, unknown>;
      const nextShared: Record<string, unknown> = { ...sharedItem };
      const projectedAssets = projectAssets(sharedItem.assets, assetsMode);
      if (projectedAssets) {
        nextShared.assets = projectedAssets;
      } else {
        delete nextShared.assets;
      }
      return nextShared;
    });
  }

  if (Array.isArray(entry.modules)) {
    projected.modules = entry.modules
      .filter((mod): mod is Record<string, unknown> =>
        Boolean(mod && typeof mod === 'object'),
      )
      .map(mod => {
        const nextMod: Record<string, unknown> = {
          moduleName: mod.moduleName,
        };
        if (typeof mod.modulePath === 'string') {
          nextMod.modulePath = mod.modulePath;
        }
        if (mod.render !== undefined) {
          nextMod.render = mod.render;
        }
        if (Object.prototype.hasOwnProperty.call(mod, 'servicePath')) {
          nextMod.servicePath = mod.servicePath;
        }
        const projectedModAssets = projectAssets(mod.assets, assetsMode);
        if (projectedModAssets) {
          nextMod.assets = projectedModAssets;
        }
        return nextMod;
      });
  }

  return projected;
}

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
 * consumer `remotesInfo` entries), projected with `snapshotOptions`.
 */
export function selectScopedModuleInfo(
  moduleInfo: GlobalModuleInfo | undefined,
  routes: readonly RemoteRoute[],
  snapshotOptions?: DiscoverySnapshotOptions,
): GlobalModuleInfo {
  if (!moduleInfo || typeof moduleInfo !== 'object' || routes.length === 0) {
    return {};
  }

  const selectedKeys = new Set<string>();
  const selectedModuleNames = new Set<string>();
  const queue: string[] = [];

  for (const route of routes) {
    selectedModuleNames.add(route.moduleName);
    const key = findModuleInfoKey(
      moduleInfo,
      route.moduleName,
      route.versionOrUrl,
    );
    if (key) {
      queue.push(key);
    }
  }

  while (queue.length > 0) {
    const key = queue.shift()!;
    if (selectedKeys.has(key)) continue;
    const entry = moduleInfo[key];
    if (!entry || typeof entry !== 'object') continue;
    selectedKeys.add(key);

    const remotesInfo = entry.remotesInfo as
      Record<string, { matchedVersion?: string }> | undefined;
    if (remotesInfo && typeof remotesInfo === 'object') {
      for (const [depName, depMeta] of Object.entries(remotesInfo)) {
        selectedModuleNames.add(depName);
        const depKey = findModuleInfoKey(
          moduleInfo,
          depName,
          depMeta?.matchedVersion,
        );
        if (depKey && !selectedKeys.has(depKey)) {
          queue.push(depKey);
        }
      }
    }
  }

  const scoped: GlobalModuleInfo = {};
  for (const key of selectedKeys) {
    const entry = moduleInfo[key];
    if (!entry) continue;
    scoped[key] = snapshotOptions
      ? projectModuleInfoEntry(entry, snapshotOptions)
      : entry;
  }

  // Also include consumer-only root entries (no `remoteEntry`) scoped to selected remotes.
  for (const [key, entry] of Object.entries(moduleInfo)) {
    if (selectedKeys.has(key) || !entry || typeof entry !== 'object') continue;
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
        ? projectModuleInfoEntry(nextConsumer, snapshotOptions)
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
  const result: GlobalModuleInfo = {};
  for (const [key, entry] of Object.entries(moduleInfo)) {
    if (!entry) continue;
    const projected = projectModuleInfoEntry(entry, snapshotOptions);
    if (projected) result[key] = projected;
  }
  return result;
}
