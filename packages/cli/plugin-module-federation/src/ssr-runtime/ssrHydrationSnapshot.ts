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

function isEntryCompatibleWithRecordSnapshot(
  entry: Record<string, unknown>,
  snapshot: Record<string, unknown> | undefined,
): boolean {
  if (!snapshot) {
    return true;
  }
  if (
    typeof snapshot.remoteEntry === 'string' &&
    snapshot.remoteEntry &&
    typeof entry.remoteEntry === 'string' &&
    entry.remoteEntry &&
    entry.remoteEntry !== snapshot.remoteEntry
  ) {
    return false;
  }
  if (
    typeof snapshot.buildVersion === 'string' &&
    snapshot.buildVersion &&
    typeof entry.buildVersion === 'string' &&
    entry.buildVersion &&
    entry.buildVersion !== snapshot.buildVersion
  ) {
    return false;
  }
  if (
    typeof snapshot.version === 'string' &&
    snapshot.version &&
    typeof entry.version === 'string' &&
    entry.version &&
    entry.version !== snapshot.version &&
    entry.realVersion !== snapshot.version
  ) {
    return false;
  }
  return true;
}

function matchesAnchoredRecord(
  mKey: string,
  mVal: Record<string, unknown>,
  target: string,
  record: ConsumedRemoteRecord,
): boolean {
  if (!isEntryCompatibleWithRecordSnapshot(mVal, record.snapshot)) {
    return false;
  }
  const anchorVer = record.version;
  if (anchorVer) {
    return (
      mKey === `${target}:${anchorVer}` ||
      String(mVal.version ?? '') === anchorVer ||
      String(mVal.realVersion ?? '') === anchorVer
    );
  }
  const anchorEntry = record.entry;
  if (anchorEntry) {
    return (
      mKey === `${target}:${anchorEntry}` ||
      String(mVal.remoteEntry ?? '') === anchorEntry
    );
  }
  const snapVer =
    typeof record.snapshot?.version === 'string' && record.snapshot.version
      ? record.snapshot.version
      : undefined;
  if (snapVer) {
    return (
      mKey === `${target}:${snapVer}` ||
      String(mVal.version ?? '') === snapVer ||
      String(mVal.realVersion ?? '') === snapVer
    );
  }
  const snapEntry =
    typeof record.snapshot?.remoteEntry === 'string' &&
    record.snapshot.remoteEntry
      ? record.snapshot.remoteEntry
      : undefined;
  if (snapEntry) {
    return (
      mKey === `${target}:${snapEntry}` ||
      String(mVal.remoteEntry ?? '') === snapEntry
    );
  }
  return true;
}

function isRecordAnchored(record: ConsumedRemoteRecord): boolean {
  return Boolean(record.version || record.entry || record.snapshot);
}

/**
 * Select ONLY the `moduleInfo` entries actually consumed during this SSR render
 * (plus transitive `remotesInfo` dependencies and slimmed host `remotesInfo` mappings).
 *
 * Direct consumed remotes are anchored first to the request-captured `version`, `entry`,
 * or `snapshot` so concurrent process-wide cache drift cannot override what this request
 * actually rendered. `@module-federation/sdk`'s `getLoadedGlobalModuleInfo` is used for
 * unanchored direct remotes and transitive instance dependencies, scoped strictly to
 * `rootInstanceNames`.
 */
export function selectConsumedGlobalSnapshot(options: {
  consumedRemotes: ReadonlyMap<string, ConsumedRemoteRecord>;
  globalModuleInfo?: Record<string, unknown>;
  hostNames?: Iterable<string>;
  /**
   * Request-active host instance names allowed as traversal roots in `getLoadedGlobalModuleInfo`.
   * Kept separate from `hostNames` so unrelated cached producer instances in `__INSTANCES__`
   * do not leak their cached dependencies into this request.
   */
  rootInstanceNames?: Iterable<string>;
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

  const rootInstanceHosts = new Set<string>();
  const rootSource =
    options.rootInstanceNames !== undefined
      ? options.rootInstanceNames
      : hostNames;
  if (rootSource) {
    for (const h of rootSource) {
      if (h) {
        const bare = stripTypePrefix(h);
        if (!consumedNames.has(bare)) {
          rootInstanceHosts.add(bare);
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
  const anchoredDirectModules = new Set<string>();
  const resolvedVersionByModule = new Map<string, string>();
  const visitedTransitive = new Set<string>();
  const transitiveQueue: Array<{ target: string; version?: string }> = [];

  const enqueueRemotesInfoDeps = (entry: Record<string, unknown>) => {
    if (!entry.remotesInfo || typeof entry.remotesInfo !== 'object') {
      return;
    }
    for (const [depKey, depMeta] of Object.entries(
      entry.remotesInfo as Record<string, { matchedVersion?: string }>,
    )) {
      const bareDep = stripTypePrefix(depKey);
      if (!bareDep || knownHosts.has(bareDep)) {
        continue;
      }
      const matchedVer =
        typeof depMeta?.matchedVersion === 'string'
          ? depMeta.matchedVersion
          : undefined;
      if (matchedVer && !preferredVersions.has(bareDep)) {
        preferredVersions.set(bareDep, matchedVer);
      }
      transitiveQueue.push({ target: bareDep, version: matchedVer });
    }
  };

  const recordResolvedEntry = (
    modName: string,
    mKey: string,
    mVal: Record<string, unknown>,
    isDirectAnchor: boolean,
  ): boolean => {
    const sanitized = sanitizeBrowserModuleInfoEntry(mVal);
    if (!sanitized) {
      return false;
    }
    includedModules.add(modName);
    if (isDirectAnchor) {
      anchoredDirectModules.add(modName);
      const parsedKey = parseModuleInfoKey(mKey, {
        typePrefixes: SNAPSHOT_TYPE_PREFIXES,
      });
      if (parsedKey.version) {
        resolvedVersionByModule.set(modName, parsedKey.version);
      }
    }
    if (!excludeKeys?.has(mKey)) {
      scoped[mKey] = sanitized;
    }
    enqueueRemotesInfoDeps(mVal);
    return true;
  };

  // 1) Resolve anchored direct consumed remotes first using request-captured
  //    version / entry / snapshot so live process state cannot override them.
  const unanchoredDirectNames = new Set<string>();
  const unanchoredDirectRecords: ConsumedRemoteRecord[] = [];

  for (const record of consumedRemotes.values()) {
    const target = stripTypePrefix(record.name);
    if (!target || knownHosts.has(target)) {
      continue;
    }
    if (!isRecordAnchored(record)) {
      unanchoredDirectNames.add(target);
      if (record.alias) {
        unanchoredDirectNames.add(stripTypePrefix(record.alias));
      }
      unanchoredDirectRecords.push(record);
      continue;
    }

    const exactMatches = globalEntries.filter(
      ([key, val]) =>
        extractEntryModuleName(key, val) === target &&
        matchesAnchoredRecord(key, val, target, record),
    );

    if (exactMatches.length > 0) {
      const preferredExactKey = record.version
        ? `${target}:${record.version}`
        : record.entry
          ? `${target}:${record.entry}`
          : undefined;
      const exactKeyMatch = preferredExactKey
        ? exactMatches.find(([k]) => k === preferredExactKey)
        : undefined;
      const chosen = exactKeyMatch ? [exactKeyMatch] : exactMatches;
      for (const [mKey, mVal] of chosen) {
        recordResolvedEntry(target, mKey, mVal, true);
      }
      visitedTransitive.add(target);
      continue;
    }

    if (record.snapshot) {
      if (record.entry && hasUrlCredentials(record.entry)) {
        visitedTransitive.add(target);
        continue;
      }
      const keySuffix =
        record.version ||
        record.entry ||
        (typeof record.snapshot.version === 'string' && record.snapshot.version
          ? record.snapshot.version
          : undefined);
      const snapKey = keySuffix ? `${target}:${keySuffix}` : target;
      recordResolvedEntry(target, snapKey, record.snapshot, true);
      visitedTransitive.add(target);
      continue;
    }

    // Anchored by version/entry with no inline snapshot and no exact global match:
    // allow an unversioned entry ONLY if its version does not contradict the anchor.
    const compatibleUnversioned = globalEntries.find(
      ([key, val]) =>
        key === target &&
        (!record.version ||
          !val.version ||
          String(val.version) === record.version ||
          String(val.realVersion ?? '') === record.version),
    );
    if (compatibleUnversioned) {
      recordResolvedEntry(
        target,
        compatibleUnversioned[0],
        compatibleUnversioned[1],
        true,
      );
    }
    visitedTransitive.add(target);
  }

  // 2) Use SDK's instance-aware `getLoadedGlobalModuleInfo` ONLY for unanchored direct
  //    remotes (and their transitive deps), strictly scoped to `rootInstanceHosts`.
  const resolvedBySdk = new Set<string>();
  const activeInstances = options.instances;
  if (
    unanchoredDirectNames.size > 0 &&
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
      ...(rootInstanceHosts.size > 0
        ? { instanceNames: [...rootInstanceHosts] }
        : {}),
      remoteNames: [...unanchoredDirectNames],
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
      if (!modName || knownHosts.has(modName) || anchoredDirectModules.has(modName)) {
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
      recordResolvedEntry(modName, mKey, val, false);
    }
  }

  // 3) Fallback resolution for remaining unanchored direct remotes and transitive
  //    `remotesInfo` dependencies discovered from anchored entries.
  for (const rec of unanchoredDirectRecords) {
    const targetName = stripTypePrefix(rec.name);
    if (targetName && !resolvedBySdk.has(targetName)) {
      transitiveQueue.push({
        target: targetName,
        version: preferredVersions.get(targetName),
      });
    }
  }

  while (transitiveQueue.length > 0) {
    const next = transitiveQueue.shift()!;
    const target = next.target;
    const visitKey = next.version ? `${target}:${next.version}` : target;
    if (
      !target ||
      visitedTransitive.has(visitKey) ||
      visitedTransitive.has(target) ||
      resolvedBySdk.has(target) ||
      knownHosts.has(target)
    ) {
      continue;
    }
    visitedTransitive.add(visitKey);

    const prefVer = next.version || preferredVersions.get(target);
    const providerMatches = globalEntries.filter(
      ([key, val]) => extractEntryModuleName(key, val) === target,
    );

    if (providerMatches.length > 0) {
      let selected = providerMatches;
      if (prefVer) {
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
        recordResolvedEntry(target, mKey, mVal, false);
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
      cVal.remotesInfo as Record<
        string,
        { alias?: string; matchedVersion?: string }
      >,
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
        const anchoredVer =
          resolvedVersionByModule.get(bareDep) ??
          (depAlias ? resolvedVersionByModule.get(depAlias) : undefined);
        if (
          anchoredVer &&
          depMeta &&
          typeof depMeta === 'object' &&
          depMeta.matchedVersion !== anchoredVer
        ) {
          filteredRemotes[bareDep] = {
            ...depMeta,
            matchedVersion: anchoredVer,
          };
        } else {
          filteredRemotes[bareDep] = depMeta;
        }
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
