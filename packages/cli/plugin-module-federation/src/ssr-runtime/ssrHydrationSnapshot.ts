import {
  type FederationInstanceLike,
  getLoadedGlobalModuleInfo,
  mergeGlobalModuleInfo,
  parseModuleInfoKey,
} from '@module-federation/sdk';

export const SSR_SNAPSHOT_SCRIPT_ATTR = 'data-modern-mf-ssr-snapshot';
export const DISCOVERY_DATA_SCRIPT_ID = '__MODERN_DISCOVERY_DATA__';

export interface ConsumedRemoteRecord {
  name: string;
  alias?: string;
  entry?: string;
  version?: string;
  snapshot?: Record<string, unknown>;
}

const SERVER_ONLY_SNAPSHOT_FIELDS = [
  'ssrRemoteEntry',
  'ssrRemoteEntryType',
  'ssrPublicPath',
] as const;

const SNAPSHOT_TYPE_PREFIXES = ['app', 'npm', 'bnpm'] as const;

function stripTypePrefix(value: string): string {
  return value.replace(/^(?:app|npm|bnpm):/, '');
}

function extractEntryModuleName(key: string, val: unknown): string | undefined {
  if (key === 'extendInfos' || !val || typeof val !== 'object') {
    return undefined;
  }
  const item = val as Record<string, unknown>;
  if (typeof item.name === 'string' && item.name) {
    return stripTypePrefix(item.name);
  }
  return parseModuleInfoKey(key, { typePrefixes: SNAPSHOT_TYPE_PREFIXES }).name;
}

function hasUrlCredentials(rawUrl: unknown): boolean {
  if (typeof rawUrl !== 'string' || !rawUrl || rawUrl === 'auto') {
    return false;
  }
  try {
    const parsed = new URL(rawUrl, 'https://relative.invalid');
    return Boolean(parsed.username || parsed.password);
  } catch {
    return false;
  }
}

export function sanitizeBrowserModuleInfoEntry(
  entry: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (
    hasUrlCredentials(entry.remoteEntry) ||
    hasUrlCredentials(entry.publicPath)
  ) {
    return undefined;
  }
  const cleaned: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(entry)) {
    if (
      (SERVER_ONLY_SNAPSHOT_FIELDS as readonly string[]).includes(k) ||
      v === undefined
    ) {
      continue;
    }
    if (
      k === 'remotesInfo' &&
      v &&
      typeof v === 'object' &&
      !Array.isArray(v)
    ) {
      const normalizedRemotes: Record<string, unknown> = {};
      for (const [rKey, rVal] of Object.entries(v as Record<string, unknown>)) {
        normalizedRemotes[stripTypePrefix(rKey)] = rVal;
      }
      cleaned[k] = normalizedRemotes;
      continue;
    }
    cleaned[k] = v;
  }
  return cleaned;
}

export function normalizeSnapshotMap(
  input: Record<string, unknown> | undefined,
): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {};
  if (!input || typeof input !== 'object') {
    return out;
  }
  for (const [rawKey, rawVal] of Object.entries(input)) {
    if (
      rawKey === 'extendInfos' ||
      !rawVal ||
      typeof rawVal !== 'object' ||
      Array.isArray(rawVal)
    ) {
      continue;
    }
    const key = stripTypePrefix(rawKey);
    const val = rawVal as Record<string, unknown>;
    if (
      val.remotesInfo &&
      typeof val.remotesInfo === 'object' &&
      !Array.isArray(val.remotesInfo)
    ) {
      const normalizedRemotes: Record<string, unknown> = {};
      for (const [rKey, rVal] of Object.entries(
        val.remotesInfo as Record<string, unknown>,
      )) {
        normalizedRemotes[stripTypePrefix(rKey)] = rVal;
      }
      out[key] = { ...val, remotesInfo: normalizedRemotes };
    } else {
      out[key] = val;
    }
  }
  return out;
}

/**
 * Merge server-consumed SSR `moduleInfo` with browser/incremental `moduleInfo`.
 * Entries rendered by SSR on the current route always take highest priority,
 * while non-SSR entries and consumer `remotesInfo` pointers from client data
 * are preserved as incremental backfill.
 */
export function mergeConsumedSsrSnapshot(
  ssrSnapshot: Record<string, unknown> | undefined,
  clientSnapshot: Record<string, unknown> | undefined,
): Record<string, Record<string, unknown>> {
  const normalizedSsr = normalizeSnapshotMap(ssrSnapshot);
  const normalizedClient = normalizeSnapshotMap(clientSnapshot);
  return mergeGlobalModuleInfo(normalizedClient, normalizedSsr, {
    priority: 'incoming',
    typePrefixes: SNAPSHOT_TYPE_PREFIXES,
  });
}

/**
 * Select ONLY the `moduleInfo` entries actually consumed during this SSR render
 * (plus transitive `remotesInfo` dependencies and slimmed host `remotesInfo` mappings).
 *
 * When live Federation runtime instances with populated `moduleCache` are available,
 * delegates exact version/instance resolution to `@module-federation/sdk`'s
 * `getLoadedGlobalModuleInfo`, then applies browser sanitization and fallback handling
 * for manifest-URL remotes not indexed in `globalThis.__FEDERATION__.moduleInfo`.
 */
export function selectConsumedGlobalSnapshot(options: {
  consumedRemotes: ReadonlyMap<string, ConsumedRemoteRecord>;
  globalModuleInfo?: Record<string, unknown>;
  hostNames?: Iterable<string>;
  excludeKeys?: ReadonlySet<string>;
  instances?: readonly FederationInstanceLike[];
}): Record<string, Record<string, unknown>> {
  const { consumedRemotes, globalModuleInfo, hostNames, excludeKeys } = options;
  if (consumedRemotes.size === 0) {
    return {};
  }

  const normalizedGlobal = normalizeSnapshotMap(globalModuleInfo);
  const globalEntries = Object.entries(normalizedGlobal);
  const consumedNames = new Set<string>();
  for (const [key, rec] of consumedRemotes.entries()) {
    consumedNames.add(stripTypePrefix(key));
    if (rec.name) consumedNames.add(stripTypePrefix(rec.name));
    if (rec.alias) consumedNames.add(stripTypePrefix(rec.alias));
  }

  const knownHosts = new Set<string>();
  if (hostNames) {
    for (const h of hostNames) {
      if (h) {
        const bare = stripTypePrefix(h);
        if (!consumedNames.has(bare)) {
          knownHosts.add(bare);
        }
      }
    }
  }

  const consumerEntries: Array<[string, Record<string, unknown>]> = [];
  const preferredVersions = new Map<string, string>();

  for (const [key, val] of globalEntries) {
    const modName = extractEntryModuleName(key, val);
    if (!modName || consumedNames.has(modName)) {
      continue;
    }
    const isConsumer =
      knownHosts.has(modName) ||
      Boolean(
        val.remotesInfo &&
          !val.remoteEntry &&
          !val.ssrRemoteEntry &&
          !val.serviceBaseUrl,
      );
    if (isConsumer) {
      consumerEntries.push([key, val]);
      if (val.remotesInfo && typeof val.remotesInfo === 'object') {
        for (const [depKey, depMeta] of Object.entries(
          val.remotesInfo as Record<string, { matchedVersion?: string }>,
        )) {
          const bareDep = stripTypePrefix(depKey);
          if (bareDep && typeof depMeta?.matchedVersion === 'string') {
            preferredVersions.set(bareDep, depMeta.matchedVersion);
          }
        }
      }
    }
  }

  const scoped: Record<string, Record<string, unknown>> = {};
  const includedModules = new Set<string>();
  const resolvedBySdk = new Set<string>();

  // 1) Prefer SDK's instance-aware `getLoadedGlobalModuleInfo` when runtime instances
  //    with populated `moduleCache` are available.
  const activeInstances = options.instances;
  if (
    globalModuleInfo &&
    Array.isArray(activeInstances) &&
    activeInstances.some(
      inst => inst?.moduleCache instanceof Map && inst.moduleCache.size > 0,
    )
  ) {
    const sdkSlice = getLoadedGlobalModuleInfo({
      federationGlobal: {
        moduleInfo: globalModuleInfo,
        __INSTANCES__: activeInstances,
      },
      ...(knownHosts.size > 0 ? { instanceNames: [...knownHosts] } : {}),
      remoteNames: [...consumedNames],
      includeTransitive: true,
      pruneConsumerRemotesInfo: true,
      typePrefixes: SNAPSHOT_TYPE_PREFIXES,
    });

    for (const [rawKey, rawVal] of Object.entries(sdkSlice)) {
      if (!rawVal || typeof rawVal !== 'object' || Array.isArray(rawVal)) {
        continue;
      }
      const mKey = stripTypePrefix(rawKey);
      const val = rawVal as Record<string, unknown>;
      const modName = extractEntryModuleName(mKey, val);
      if (!modName || knownHosts.has(modName)) {
        continue;
      }
      const isConsumerOnly = Boolean(
        val.remotesInfo &&
          !val.remoteEntry &&
          !val.ssrRemoteEntry &&
          !val.serviceBaseUrl,
      );
      if (isConsumerOnly) {
        continue;
      }
      resolvedBySdk.add(modName);
      const sanitized = sanitizeBrowserModuleInfoEntry(val);
      if (!sanitized) {
        continue;
      }
      includedModules.add(modName);
      if (!excludeKeys?.has(mKey)) {
        scoped[mKey] = sanitized;
      }
    }
  }

  // 2) Fallback resolution for remaining consumed remotes (e.g., manifest-URL remotes
  //    not pre-indexed in globalModuleInfo or runtimes without populated moduleCache).
  const visited = new Set<string>(resolvedBySdk);
  const queue: string[] = [];

  for (const rec of consumedRemotes.values()) {
    const targetName = stripTypePrefix(rec.name);
    if (targetName && !visited.has(targetName)) {
      queue.push(targetName);
    }
  }

  while (queue.length > 0) {
    const target = queue.shift()!;
    if (!target || visited.has(target) || knownHosts.has(target)) {
      continue;
    }
    visited.add(target);

    const record =
      consumedRemotes.get(target) ||
      [...consumedRemotes.values()].find(
        r =>
          stripTypePrefix(r.name) === target ||
          (r.alias && stripTypePrefix(r.alias) === target),
      );

    const prefVer =
      preferredVersions.get(target) || record?.version || record?.entry;
    const providerMatches = globalEntries.filter(([key, val]) => {
      if (key.endsWith(':deploy_channel')) return false;
      return extractEntryModuleName(key, val) === target;
    });

    if (providerMatches.length > 0) {
      let selected = providerMatches;
      if (prefVer && providerMatches.length > 1) {
        const exact = providerMatches.filter(
          ([key, val]) =>
            key === `${target}:${prefVer}` ||
            String(val.version ?? '') === prefVer ||
            String(val.realVersion ?? '') === prefVer,
        );
        if (exact.length > 0) {
          selected = exact;
        }
      }

      for (const [mKey, mVal] of selected) {
        const sanitized = sanitizeBrowserModuleInfoEntry(mVal);
        if (!sanitized) {
          continue;
        }
        includedModules.add(target);
        if (!excludeKeys?.has(mKey)) {
          scoped[mKey] = sanitized;
        }
        if (mVal.remotesInfo && typeof mVal.remotesInfo === 'object') {
          for (const [depKey, depMeta] of Object.entries(
            mVal.remotesInfo as Record<string, { matchedVersion?: string }>,
          )) {
            const bareDep = stripTypePrefix(depKey);
            if (
              bareDep &&
              typeof depMeta?.matchedVersion === 'string' &&
              !preferredVersions.has(bareDep)
            ) {
              preferredVersions.set(bareDep, depMeta.matchedVersion);
            }
            if (bareDep && !visited.has(bareDep)) {
              queue.push(bareDep);
            }
          }
        }
      }
      continue;
    }

    // Fallback for manifest-URL remotes whose snapshot is not pre-indexed in globalThis.__FEDERATION__.moduleInfo.
    if (record?.snapshot) {
      if (record.entry && hasUrlCredentials(record.entry)) {
        continue;
      }
      const keySuffix = record.version || record.entry;
      const snapKey = keySuffix ? `${target}:${keySuffix}` : target;
      const sanitized = sanitizeBrowserModuleInfoEntry(record.snapshot);
      if (sanitized) {
        includedModules.add(target);
        if (!excludeKeys?.has(snapKey)) {
          scoped[snapKey] = sanitized;
        }
      }
    }
  }

  if (includedModules.size === 0) {
    return {};
  }

  for (const [cKey, cVal] of consumerEntries) {
    if (
      cKey in scoped ||
      !cVal.remotesInfo ||
      typeof cVal.remotesInfo !== 'object'
    ) {
      continue;
    }
    const filteredRemotes: Record<string, unknown> = {};
    for (const [depKey, depMeta] of Object.entries(
      cVal.remotesInfo as Record<string, { alias?: string }>,
    )) {
      const bareDep = stripTypePrefix(depKey);
      const depAlias =
        typeof depMeta?.alias === 'string'
          ? stripTypePrefix(depMeta.alias)
          : '';
      const coveredByExcluded =
        excludeKeys?.has(cKey) &&
        [...includedModules].every(mod =>
          [...(excludeKeys || [])].some(
            ek => ek === mod || ek.startsWith(`${mod}:`),
          ),
        );
      if (
        !coveredByExcluded &&
        (includedModules.has(bareDep) ||
          (depAlias && includedModules.has(depAlias)))
      ) {
        filteredRemotes[bareDep] = depMeta;
      }
    }
    if (Object.keys(filteredRemotes).length > 0) {
      scoped[cKey] = {
        ...(typeof cVal.version === 'string' ? { version: cVal.version } : {}),
        remotesInfo: filteredRemotes,
      };
    }
  }

  return scoped;
}

export function extractExistingDiscoveryKeys(html: string): Set<string> {
  const keys = new Set<string>();
  const marker = `id="${DISCOVERY_DATA_SCRIPT_ID}"`;
  const idx = html.indexOf(marker);
  if (idx === -1) {
    return keys;
  }
  const openEnd = html.indexOf('>', idx);
  const closeStart = openEnd === -1 ? -1 : html.indexOf('</script>', openEnd);
  if (openEnd === -1 || closeStart === -1) {
    return keys;
  }
  try {
    const parsed = JSON.parse(html.slice(openEnd + 1, closeStart));
    if (parsed?.moduleInfo && typeof parsed.moduleInfo === 'object') {
      for (const k of Object.keys(parsed.moduleInfo)) {
        keys.add(stripTypePrefix(k));
      }
    }
  } catch {
    // Ignore malformed discovery script payloads.
  }
  return keys;
}

export function buildSsrSnapshotScriptTag(
  moduleInfo: Record<string, Record<string, unknown>>,
  options?: { name?: string; sid?: string; nonce?: string },
): string {
  if (!moduleInfo || Object.keys(moduleInfo).length === 0) {
    return '';
  }
  const payload: Record<string, unknown> = {
    ...(options?.name ? { name: options.name } : {}),
    ...(options?.sid ? { sid: options.sid } : {}),
    moduleInfo,
  };
  const json = JSON.stringify(payload).replace(
    /[<>&\u2028\u2029]/g,
    ch => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
  const nonceAttr = options?.nonce
    ? ` nonce="${options.nonce.replace(/"/g, '&quot;')}"`
    : '';
  return `<script type="application/json" ${SSR_SNAPSHOT_SCRIPT_ATTR}${nonceAttr}>${json}</script>`;
}
