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
  hostName?: string;
  hostVersion?: string;
  alias?: string;
  entry?: string;
  version?: string;
  snapshot?: Record<string, unknown>;
}

function getRecordHostKey(record: ConsumedRemoteRecord): string | undefined {
  if (!record.hostName) {
    return undefined;
  }
  const bareName = stripTypePrefix(record.hostName);
  if (record.hostVersion) {
    return `${bareName}:${record.hostVersion}`;
  }
  return bareName;
}

function getInstanceExplicitVersion(
  inst: FederationInstanceLike,
): string | undefined {
  // Note: `inst.version` on a real ModuleFederation instance is the runtime-core
  // package version (`__VERSION__`), NOT the application version.
  if (inst.options?.version) {
    return inst.options.version;
  }
  const instRawName = inst.options?.name || inst.name;
  if (
    instRawName &&
    typeof inst.options?.id === 'string' &&
    inst.options.id.startsWith(`${instRawName}:`)
  ) {
    const suffix = inst.options.id.slice(instRawName.length + 1);
    if (suffix) {
      return suffix;
    }
  }
  return undefined;
}

function instanceMatchesHostKey(
  inst: FederationInstanceLike,
  hostKey: string,
  exactUnversioned = false,
): boolean {
  const parsed = parseModuleInfoKey(hostKey, {
    typePrefixes: SNAPSHOT_TYPE_PREFIXES,
  });
  const instRawName = inst.options?.name || inst.name;
  if (!instRawName) {
    return false;
  }
  const instBareName = stripTypePrefix(instRawName);
  if (instBareName !== parsed.name) {
    return false;
  }
  const explicitVersion = getInstanceExplicitVersion(inst);
  if (!parsed.hasVersion || !parsed.version) {
    return exactUnversioned ? !explicitVersion : true;
  }
  return explicitVersion === parsed.version;
}

const SERVER_ONLY_SNAPSHOT_FIELDS = [
  'ssrRemoteEntry',
  'ssrRemoteEntryType',
  'ssrPublicPath',
] as const;

const SNAPSHOT_TYPE_PREFIXES = ['app', 'npm', 'bnpm'] as const;
const URL_LIKE_PATTERN = /^(?:https?:)?\/\//i;

function isManifestUrl(value: string): boolean {
  if (!URL_LIKE_PATTERN.test(value)) {
    return false;
  }
  const clean = value.replace(/[#?].*$/, '');
  return clean.endsWith('.json');
}

function stableNormalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stableNormalizeValue);
  }
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const normalized: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      const val = record[key];
      if (val !== undefined) {
        normalized[key] = stableNormalizeValue(val);
      }
    }
    return normalized;
  }
  return value;
}

function areSnapshotValuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) {
    return true;
  }
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') {
    return false;
  }
  try {
    return (
      JSON.stringify(stableNormalizeValue(a)) ===
      JSON.stringify(stableNormalizeValue(b))
    );
  } catch {
    return false;
  }
}

const PRODUCER_ARTIFACT_FIELDS = [
  'remoteEntry',
  'ssrRemoteEntry',
  'publicPath',
  'getPublicPath',
  'serviceBaseUrl',
  'servicePath',
  'globalName',
  'buildVersion',
] as const;

function hasProducerArtifactFields(entry: Record<string, unknown>): boolean {
  for (const field of PRODUCER_ARTIFACT_FIELDS) {
    const val = entry[field];
    if (val !== undefined && val !== '') {
      return true;
    }
  }
  if (Array.isArray(entry.modules) && entry.modules.length > 0) {
    return true;
  }
  if (Array.isArray(entry.shared) && entry.shared.length > 0) {
    return true;
  }
  return false;
}

function isPointerOnlySnapshotEntry(entry: Record<string, unknown>): boolean {
  return (
    Boolean(
      entry.remotesInfo &&
        typeof entry.remotesInfo === 'object' &&
        !Array.isArray(entry.remotesInfo),
    ) && !hasProducerArtifactFields(entry)
  );
}

function isConcreteProducerSnapshot(snapshot: Record<string, unknown>): boolean {
  if (
    typeof snapshot.remoteEntry === 'string' &&
    snapshot.remoteEntry &&
    !snapshot.remoteEntry.includes('.json')
  ) {
    return true;
  }
  for (const field of [
    'publicPath',
    'getPublicPath',
    'serviceBaseUrl',
    'servicePath',
    'globalName',
    'buildVersion',
  ] as const) {
    const val = snapshot[field];
    if (val !== undefined && val !== '') {
      return true;
    }
  }
  if (Array.isArray(snapshot.modules) && snapshot.modules.length > 0) {
    return true;
  }
  if (Array.isArray(snapshot.shared) && snapshot.shared.length > 0) {
    return true;
  }
  return false;
}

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
  // Pointer-only entries emitted in SSR snapshots represent consumer hosts whose own
  // client fields should be preserved; entries with producer artifacts (including
  // unversioned single-slot providers that also carry `remotesInfo`) must be replaced
  // atomically by the SSR snapshot.
  const consumerKeys: string[] = [];
  for (const [key, entry] of Object.entries(normalizedSsr)) {
    if (isPointerOnlySnapshotEntry(entry)) {
      consumerKeys.push(key);
    }
  }
  const merged = mergeGlobalModuleInfo(normalizedClient, normalizedSsr, {
    priority: 'incoming',
    typePrefixes: SNAPSHOT_TYPE_PREFIXES,
    consumerKeys,
  });
  if (
    clientSnapshot &&
    typeof clientSnapshot === 'object' &&
    clientSnapshot.extendInfos &&
    typeof clientSnapshot.extendInfos === 'object' &&
    !Array.isArray(clientSnapshot.extendInfos) &&
    !(
      ssrSnapshot &&
      typeof ssrSnapshot === 'object' &&
      ssrSnapshot.extendInfos
    )
  ) {
    merged.extendInfos = clientSnapshot.extendInfos as Record<string, unknown>;
  }
  return merged;
}

function isEntryCompatibleWithRecordSnapshot(
  entry: Record<string, unknown>,
  snapshot: Record<string, unknown> | undefined,
): boolean {
  if (!snapshot) {
    return true;
  }
  for (const field of [
    'remoteEntry',
    'buildVersion',
    'publicPath',
    'getPublicPath',
    'globalName',
    'serviceBaseUrl',
    'servicePath',
    'realVersion',
  ] as const) {
    if (
      typeof snapshot[field] === 'string' &&
      snapshot[field] &&
      typeof entry[field] === 'string' &&
      entry[field] &&
      entry[field] !== snapshot[field]
    ) {
      return false;
    }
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
  /**
   * Snapshot entries already serialized into this response (e.g. from Discovery
   * `__MODERN_DISCOVERY_DATA__` or earlier streaming SSR snapshot chunks).
   * Entries are only deduplicated when their serialized content matches what SSR rendered.
   */
  alreadySerializedSnapshot?: Record<string, unknown>;
  excludeKeys?: ReadonlySet<string>;
  instances?: readonly FederationInstanceLike[];
}): Record<string, Record<string, unknown>> {
  const {
    consumedRemotes,
    globalModuleInfo,
    hostNames,
    alreadySerializedSnapshot,
    excludeKeys,
  } = options;
  if (consumedRemotes.size === 0) {
    return {};
  }

  const normalizedGlobal = normalizeSnapshotMap(globalModuleInfo);
  const normalizedAlreadySerialized = normalizeSnapshotMap(
    alreadySerializedSnapshot,
  );
  const globalEntries = Object.entries(normalizedGlobal);
  const consumedNames = new Set<string>();
  for (const [key, rec] of consumedRemotes.entries()) {
    if (rec.name) {
      consumedNames.add(stripTypePrefix(rec.name));
    } else if (key) {
      consumedNames.add(stripTypePrefix(key));
    }
    if (rec.alias) consumedNames.add(stripTypePrefix(rec.alias));
  }

  const knownHostKeys = new Set<string>();
  const knownHostNames = new Set<string>();
  if (hostNames) {
    for (const h of hostNames) {
      if (h) {
        const bare = stripTypePrefix(h);
        const parsed = parseModuleInfoKey(bare, {
          typePrefixes: SNAPSHOT_TYPE_PREFIXES,
        });
        if (!consumedNames.has(parsed.name)) {
          if (parsed.hasVersion) {
            knownHostKeys.add(bare);
          } else {
            knownHostNames.add(bare);
          }
        }
      }
    }
  }
  const globalEntryCountByModName = new Map<string, number>();
  for (const [key, val] of globalEntries) {
    const modName = extractEntryModuleName(key, val);
    if (modName) {
      globalEntryCountByModName.set(
        modName,
        (globalEntryCountByModName.get(modName) ?? 0) + 1,
      );
    }
  }
  const isUniqueVersionedFallback = (
    entryKey: string,
    modName: string,
  ): boolean =>
    entryKey !== modName &&
    !normalizedGlobal[modName] &&
    globalEntryCountByModName.get(modName) === 1;

  const hasKnownHosts = knownHostKeys.size > 0 || knownHostNames.size > 0;
  const matchesKnownHost = (
    entryKey: string,
    entryVal: Record<string, unknown>,
    modName: string,
  ): boolean => {
    if (knownHostNames.has(modName)) {
      if (entryKey === modName || isUniqueVersionedFallback(entryKey, modName)) {
        return true;
      }
    }
    if (knownHostKeys.has(entryKey)) {
      return true;
    }
    const parsedEntry = parseModuleInfoKey(entryKey, {
      typePrefixes: SNAPSHOT_TYPE_PREFIXES,
    });
    if (!parsedEntry.hasVersion) {
      for (const hk of knownHostKeys) {
        const parsedHk = parseModuleInfoKey(hk, {
          typePrefixes: SNAPSHOT_TYPE_PREFIXES,
        });
        if (
          parsedHk.name === modName &&
          !normalizedGlobal[hk] &&
          (!entryVal.version || String(entryVal.version) === parsedHk.version)
        ) {
          return true;
        }
      }
    }
    return false;
  };

  const rootInstanceHosts = new Set<string>();
  const rootSource =
    options.rootInstanceNames !== undefined
      ? options.rootInstanceNames
      : hostNames;
  if (rootSource) {
    for (const h of rootSource) {
      if (h) {
        const bare = stripTypePrefix(h);
        const parsed = parseModuleInfoKey(bare, {
          typePrefixes: SNAPSHOT_TYPE_PREFIXES,
        });
        if (!consumedNames.has(parsed.name)) {
          rootInstanceHosts.add(bare);
        }
      }
    }
  }

  const consumerEntries: Array<[string, Record<string, unknown>]> = [];
  const preferredVersions = new Map<string, string>();
  const preferredVersionsByHost = new Map<string, Map<string, string>>();

  for (const [key, val] of globalEntries) {
    const modName = extractEntryModuleName(key, val);
    if (!modName || consumedNames.has(modName)) {
      continue;
    }
    const isConsumer = hasKnownHosts
      ? matchesKnownHost(key, val, modName)
      : Boolean(
          val.remotesInfo &&
            !val.remoteEntry &&
            !val.ssrRemoteEntry &&
            !val.serviceBaseUrl,
        );
    if (isConsumer) {
      consumerEntries.push([key, val]);
      if (val.remotesInfo && typeof val.remotesInfo === 'object') {
        let hostPrefs = preferredVersionsByHost.get(key);
        if (!hostPrefs) {
          hostPrefs = new Map();
          preferredVersionsByHost.set(key, hostPrefs);
        }
        for (const [depKey, depMeta] of Object.entries(
          val.remotesInfo as Record<string, { matchedVersion?: string }>,
        )) {
          const bareDep = stripTypePrefix(depKey);
          if (bareDep && typeof depMeta?.matchedVersion === 'string') {
            hostPrefs.set(bareDep, depMeta.matchedVersion);
            if (!preferredVersions.has(bareDep)) {
              preferredVersions.set(bareDep, depMeta.matchedVersion);
            }
          }
        }
      }
    }
  }

  const scoped: Record<string, Record<string, unknown>> = {};
  const resolvedEntries = new Map<string, Record<string, unknown>>();
  const includedModules = new Set<string>();
  const includedSnapshotKeys = new Set<string>();
  const unscopedDirectModules = new Set<string>();
  const unscopedResolvedVersionByModule = new Map<string, string>();
  const directModulesByHost = new Map<string, Set<string>>();
  const resolvedVersionByHost = new Map<string, Map<string, string>>();
  const anchoredDirectKeys = new Set<string>();
  const visitedSnapshotKeys = new Set<string>();
  const visitedQueueKeys = new Set<string>();
  const transitiveQueue: Array<{
    target: string;
    version?: string;
    isDirect?: boolean;
    alias?: string;
    hostName?: string;
  }> = [];

  const enqueueRemotesInfoDeps = (entry: Record<string, unknown>) => {
    if (!entry.remotesInfo || typeof entry.remotesInfo !== 'object') {
      return;
    }
    for (const [depKey, depMeta] of Object.entries(
      entry.remotesInfo as Record<string, { matchedVersion?: string }>,
    )) {
      const bareDep = stripTypePrefix(depKey);
      if (!bareDep) {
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
    isDirect: boolean,
    alias?: string,
    isAnchored = false,
    recordHost?: string,
  ): boolean => {
    const bareAlias = alias ? stripTypePrefix(alias) : undefined;
    const bareHost = recordHost ? stripTypePrefix(recordHost) : undefined;
    const recordDirectPointer = () => {
      if (!isDirect) {
        return;
      }
      if (isAnchored) {
        anchoredDirectKeys.add(mKey);
      }
      const parsedKey = parseModuleInfoKey(mKey, {
        typePrefixes: SNAPSHOT_TYPE_PREFIXES,
      });
      const resolvedVer =
        parsedKey.version ||
        (typeof mVal.version === 'string' && mVal.version
          ? mVal.version
          : undefined);
      if (bareHost) {
        let hostModules = directModulesByHost.get(bareHost);
        if (!hostModules) {
          hostModules = new Set();
          directModulesByHost.set(bareHost, hostModules);
        }
        hostModules.add(modName);
        if (bareAlias) {
          hostModules.add(bareAlias);
        }
        if (resolvedVer) {
          let hostVersions = resolvedVersionByHost.get(bareHost);
          if (!hostVersions) {
            hostVersions = new Map();
            resolvedVersionByHost.set(bareHost, hostVersions);
          }
          hostVersions.set(modName, resolvedVer);
          if (bareAlias) {
            hostVersions.set(bareAlias, resolvedVer);
          }
        }
      } else {
        unscopedDirectModules.add(modName);
        if (bareAlias) {
          unscopedDirectModules.add(bareAlias);
        }
        if (resolvedVer) {
          unscopedResolvedVersionByModule.set(modName, resolvedVer);
          if (bareAlias) {
            unscopedResolvedVersionByModule.set(bareAlias, resolvedVer);
          }
        }
      }
    };

    if (visitedSnapshotKeys.has(mKey)) {
      recordDirectPointer();
      return true;
    }
    const sanitized = sanitizeBrowserModuleInfoEntry(mVal);
    if (!sanitized) {
      return false;
    }
    visitedSnapshotKeys.add(mKey);
    resolvedEntries.set(mKey, sanitized);
    includedModules.add(modName);
    includedSnapshotKeys.add(mKey);
    recordDirectPointer();
    const existingRaw = normalizedAlreadySerialized[mKey];
    const existingSanitized = existingRaw
      ? sanitizeBrowserModuleInfoEntry(existingRaw)
      : undefined;
    const coveredByAlreadySerialized = Boolean(
      existingSanitized && areSnapshotValuesEqual(existingSanitized, sanitized),
    );
    if (!coveredByAlreadySerialized && !excludeKeys?.has(mKey)) {
      scoped[mKey] = sanitized;
    }
    enqueueRemotesInfoDeps(mVal);
    return true;
  };

  // 1) Resolve anchored direct consumed remotes first using request-captured
  //    version / entry / snapshot so live process state cannot override them.
  const unanchoredDirectRecords: ConsumedRemoteRecord[] = [];

  for (const record of consumedRemotes.values()) {
    const target = stripTypePrefix(record.name);
    const recHost = getRecordHostKey(record);
    if (!target || knownHostNames.has(target)) {
      continue;
    }
    if (!isRecordAnchored(record)) {
      unanchoredDirectRecords.push(record);
      continue;
    }

    // When the request captured a concrete producer snapshot, treat it as authoritative
    // so a mutated process-global entry with the same key/remoteEntry (e.g. different
    // publicPath or chunk list) can never replace what this request actually rendered.
    if (record.snapshot && isConcreteProducerSnapshot(record.snapshot)) {
      if (record.entry && hasUrlCredentials(record.entry)) {
        continue;
      }
      let snapKey: string;
      const snapshotManifestVersion =
        typeof record.snapshot.version === 'string' &&
        isManifestUrl(record.snapshot.version)
          ? record.snapshot.version
          : undefined;
      if (record.version) {
        snapKey = `${target}:${record.version}`;
      } else if (
        snapshotManifestVersion &&
        (!record.entry || !isManifestUrl(record.entry))
      ) {
        snapKey = `${target}:${snapshotManifestVersion}`;
      } else if (record.entry) {
        snapKey = `${target}:${record.entry}`;
      } else if (
        typeof record.snapshot.version === 'string' &&
        record.snapshot.version
      ) {
        const versionedKey = `${target}:${record.snapshot.version}`;
        snapKey =
          normalizedGlobal[target] && !normalizedGlobal[versionedKey]
            ? target
            : versionedKey;
      } else {
        snapKey = target;
      }
      recordResolvedEntry(
        target,
        snapKey,
        record.snapshot,
        true,
        record.alias,
        true,
        recHost,
      );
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
        recordResolvedEntry(
          target,
          mKey,
          mVal,
          true,
          record.alias,
          true,
          recHost,
        );
      }
      continue;
    }

    if (record.snapshot) {
      if (record.entry && hasUrlCredentials(record.entry)) {
        continue;
      }
      const keySuffix =
        record.version ||
        record.entry ||
        (typeof record.snapshot.version === 'string' && record.snapshot.version
          ? record.snapshot.version
          : undefined);
      const snapKey = keySuffix ? `${target}:${keySuffix}` : target;
      recordResolvedEntry(
        target,
        snapKey,
        record.snapshot,
        true,
        record.alias,
        true,
        recHost,
      );
      continue;
    }

    // Anchored by version/entry with no inline snapshot and no exact global match:
    // allow an unversioned entry ONLY if its version/remoteEntry does not contradict the anchor.
    const compatibleUnversioned = globalEntries.find(
      ([key, val]) =>
        key === target &&
        (!record.version ||
          !val.version ||
          String(val.version) === record.version ||
          String(val.realVersion ?? '') === record.version) &&
        (!record.entry ||
          !val.remoteEntry ||
          String(val.remoteEntry) === record.entry),
    );
    if (compatibleUnversioned) {
      recordResolvedEntry(
        target,
        compatibleUnversioned[0],
        compatibleUnversioned[1],
        true,
        record.alias,
        true,
        recHost,
      );
    }
  }

  // 2) Use SDK's instance-aware `getLoadedGlobalModuleInfo` ONLY for unanchored direct
  //    remotes (and their transitive deps), strictly scoped per host to avoid cross-host leakage.
  const resolvedBySdk = new Set<string>();
  const sdkHostRemotesByKey = new Map<string, Record<string, unknown>>();
  const activeInstances = options.instances;
  if (
    unanchoredDirectRecords.length > 0 &&
    globalModuleInfo &&
    Array.isArray(activeInstances) &&
    activeInstances.some(
      inst => inst?.moduleCache instanceof Map && inst.moduleCache.size > 0,
    )
  ) {
    const unanchoredGroups = new Map<string, ConsumedRemoteRecord[]>();
    for (const rec of unanchoredDirectRecords) {
      const groupKey = getRecordHostKey(rec) ?? '';
      const list = unanchoredGroups.get(groupKey) ?? [];
      list.push(rec);
      unanchoredGroups.set(groupKey, list);
    }

    for (const [groupHost, groupRecords] of unanchoredGroups.entries()) {
      const groupDirectNames = new Set<string>();
      const groupRecordByToken = new Map<string, ConsumedRemoteRecord>();
      for (const rec of groupRecords) {
        const bareName = stripTypePrefix(rec.name);
        groupDirectNames.add(bareName);
        groupRecordByToken.set(bareName, rec);
        if (rec.alias) {
          const bareAlias = stripTypePrefix(rec.alias);
          groupDirectNames.add(bareAlias);
          groupRecordByToken.set(bareAlias, rec);
        }
      }
      let groupInstances = activeInstances;
      let groupInstanceNames: string[] | undefined;
      if (groupHost) {
        const parsedGroup = parseModuleInfoKey(groupHost, {
          typePrefixes: SNAPSHOT_TYPE_PREFIXES,
        });
        groupInstanceNames = [parsedGroup.name];
        if (parsedGroup.hasVersion) {
          const hasMatchingRoot = activeInstances.some(inst =>
            instanceMatchesHostKey(inst, groupHost),
          );
          if (!hasMatchingRoot) {
            continue;
          }
          // Only exclude other versions of the same root host name; keep all non-root
          // instances (e.g. nested containers like `cart:1`) so SDK BFS can inspect
          // their `moduleCache` when resolving transitive dependencies.
          groupInstances = activeInstances.filter(inst => {
            const instRawName = inst.options?.name || inst.name;
            const instBareName = instRawName
              ? stripTypePrefix(instRawName)
              : '';
            if (instBareName !== parsedGroup.name) {
              return true;
            }
            return instanceMatchesHostKey(inst, groupHost);
          });
        } else {
          // If an unversioned root host coexists with versioned hosts of the same name
          // (e.g. `host` alongside `host:2`), keep only the unversioned `host` as root
          // while preserving all non-root transitive container instances.
          const hasExactUnversionedRoot = activeInstances.some(inst =>
            instanceMatchesHostKey(inst, groupHost, true),
          );
          if (hasExactUnversionedRoot) {
            groupInstances = activeInstances.filter(inst => {
              const instRawName = inst.options?.name || inst.name;
              const instBareName = instRawName
                ? stripTypePrefix(instRawName)
                : '';
              if (instBareName !== parsedGroup.name) {
                return true;
              }
              return instanceMatchesHostKey(inst, groupHost, true);
            });
          }
        }
      } else if (rootInstanceHosts.size > 0) {
        const parsedRoots = [...rootInstanceHosts].map(hk => ({
          raw: hk,
          parsed: parseModuleInfoKey(hk, {
            typePrefixes: SNAPSHOT_TYPE_PREFIXES,
          }),
        }));
        const rootNames = new Set(parsedRoots.map(r => r.parsed.name));
        const exactUnversionedRootNames = new Set<string>();
        for (const r of parsedRoots) {
          if (
            !r.parsed.hasVersion &&
            activeInstances.some(inst =>
              instanceMatchesHostKey(inst, r.raw, true),
            )
          ) {
            exactUnversionedRootNames.add(r.parsed.name);
          }
        }
        const scopedRootNames = new Set([
          ...parsedRoots
            .filter(r => r.parsed.hasVersion)
            .map(r => r.parsed.name),
          ...exactUnversionedRootNames,
        ]);
        if (scopedRootNames.size > 0) {
          const matchesAnyRoot = (inst: FederationInstanceLike) =>
            parsedRoots.some(r =>
              instanceMatchesHostKey(
                inst,
                r.raw,
                !r.parsed.hasVersion &&
                  exactUnversionedRootNames.has(r.parsed.name),
              ),
            );
          const hasMatchingRoot = activeInstances.some(matchesAnyRoot);
          if (!hasMatchingRoot) {
            continue;
          }
          groupInstances = activeInstances.filter(inst => {
            const instRawName = inst.options?.name || inst.name;
            const instBareName = instRawName
              ? stripTypePrefix(instRawName)
              : '';
            if (!scopedRootNames.has(instBareName)) {
              return true;
            }
            return matchesAnyRoot(inst);
          });
        }
        groupInstanceNames = [...rootNames];
      }
      const sdkSlice = getLoadedGlobalModuleInfo({
        federationGlobal: {
          moduleInfo: globalModuleInfo,
          __INSTANCES__: groupInstances,
        },
        ...(groupInstanceNames ? { instanceNames: groupInstanceNames } : {}),
        remoteNames: [...groupDirectNames],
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
        if (!modName) {
          continue;
        }
        const isConsumerOnly = Boolean(
          val.remotesInfo &&
            !val.remoteEntry &&
            !val.ssrRemoteEntry &&
            !val.serviceBaseUrl,
        );
        if (isConsumerOnly || matchesKnownHost(mKey, val, modName)) {
          if (
            val.remotesInfo &&
            typeof val.remotesInfo === 'object' &&
            !Array.isArray(val.remotesInfo)
          ) {
            const normalizedRemotes: Record<string, unknown> = {
              ...(sdkHostRemotesByKey.get(mKey) ?? {}),
            };
            for (const [rKey, rVal] of Object.entries(
              val.remotesInfo as Record<string, unknown>,
            )) {
              normalizedRemotes[stripTypePrefix(rKey)] = rVal;
            }
            sdkHostRemotesByKey.set(mKey, normalizedRemotes);
          }
          continue;
        }
        const directRec = groupRecordByToken.get(modName);
        const isDirectUnanchored = Boolean(
          directRec || groupDirectNames.has(modName),
        );
        if (isDirectUnanchored) {
          resolvedBySdk.add(
            groupHost ? `${groupHost}\0${modName}` : modName,
          );
        }
        if (anchoredDirectKeys.has(mKey)) {
          if (isDirectUnanchored) {
            recordResolvedEntry(
              modName,
              mKey,
              val,
              true,
              directRec?.alias,
              false,
              groupHost || undefined,
            );
          }
          continue;
        }
        recordResolvedEntry(
          modName,
          mKey,
          val,
          isDirectUnanchored,
          directRec?.alias,
          false,
          groupHost || undefined,
        );
      }
    }
  }

  // 3) Fallback resolution for remaining unanchored direct remotes and transitive
  //    `remotesInfo` dependencies discovered from anchored or SDK-resolved entries.
  for (const rec of unanchoredDirectRecords) {
    const targetName = stripTypePrefix(rec.name);
    const recHost = getRecordHostKey(rec);
    const recBareHost = rec.hostName ? stripTypePrefix(rec.hostName) : undefined;
    const sdkResolvedKey = recHost ? `${recHost}\0${targetName}` : targetName;
    if (targetName && !resolvedBySdk.has(sdkResolvedKey)) {
      const hostPref =
        (recHost
          ? preferredVersionsByHost.get(recHost)?.get(targetName)
          : undefined) ??
        (recBareHost && recBareHost !== recHost
          ? preferredVersionsByHost.get(recBareHost)?.get(targetName)
          : undefined);
      transitiveQueue.push({
        target: targetName,
        version: hostPref ?? preferredVersions.get(targetName),
        isDirect: true,
        alias: rec.alias,
        hostName: recHost,
      });
    }
  }

  while (transitiveQueue.length > 0) {
    const next = transitiveQueue.shift()!;
    const target = next.target;
    const baseVisitKey = next.version ? `${target}:${next.version}` : target;
    const visitKey =
      next.isDirect && next.hostName
        ? `${next.hostName}\0${baseVisitKey}`
        : baseVisitKey;
    if (!target || visitedQueueKeys.has(visitKey)) {
      continue;
    }
    visitedQueueKeys.add(visitKey);

    const prefVer =
      next.version ||
      (next.hostName
        ? preferredVersionsByHost.get(next.hostName)?.get(target)
        : undefined) ||
      preferredVersions.get(target);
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
            String(val.realVersion ?? '') === prefVer ||
            (key === target && (!val.version || String(val.version) === prefVer)),
        );
        if (exact.length > 0) {
          selected = exact;
        } else if (next.version) {
          // Do not substitute a contradicting version when a specific transitive version was requested.
          selected = [];
        }
      }

      for (const [mKey, mVal] of selected) {
        recordResolvedEntry(
          target,
          mKey,
          mVal,
          Boolean(next.isDirect),
          next.alias,
          false,
          next.hostName,
        );
      }
    }
  }

  if (includedModules.size === 0) {
    return {};
  }

  const hasExactTargetInIncluded = (
    depName: string,
    matchedVersion: string | undefined,
  ): boolean => {
    if (matchedVersion) {
      if (includedSnapshotKeys.has(`${depName}:${matchedVersion}`)) {
        return true;
      }
      if (includedSnapshotKeys.has(depName)) {
        const singleSlot =
          resolvedEntries.get(depName) ??
          scoped[depName] ??
          normalizedGlobal[depName];
        if (
          singleSlot &&
          (!singleSlot.version ||
            String(singleSlot.version) === matchedVersion ||
            String(singleSlot.realVersion ?? '') === matchedVersion)
        ) {
          return true;
        }
      }
      return false;
    }
    for (const k of includedSnapshotKeys) {
      if (k === depName || k.startsWith(`${depName}:`)) {
        return true;
      }
    }
    return false;
  };

  const allIncludedCoveredByExcluded = Boolean(
    excludeKeys && [...includedSnapshotKeys].every(k => excludeKeys.has(k)),
  );

  for (const [cKey, cVal] of consumerEntries) {
    if (
      cKey in scoped ||
      !cVal.remotesInfo ||
      typeof cVal.remotesInfo !== 'object'
    ) {
      continue;
    }
    const coveredByExcluded = Boolean(
      excludeKeys?.has(cKey) && allIncludedCoveredByExcluded,
    );
    if (coveredByExcluded) {
      continue;
    }
    const cModName = extractEntryModuleName(cKey, cVal);
    const cVersionedFallbackKey =
      cModName &&
      cKey === cModName &&
      typeof cVal.version === 'string' &&
      cVal.version
        ? `${cModName}:${cVal.version}`
        : undefined;
    const allowBareNameFallback = Boolean(
      cModName && isUniqueVersionedFallback(cKey, cModName),
    );
    const hostDirectModules =
      directModulesByHost.get(cKey) ??
      (cVersionedFallbackKey
        ? directModulesByHost.get(cVersionedFallbackKey)
        : undefined) ??
      (allowBareNameFallback && cModName
        ? directModulesByHost.get(cModName)
        : undefined);
    const hostResolvedVersions =
      resolvedVersionByHost.get(cKey) ??
      (cVersionedFallbackKey
        ? resolvedVersionByHost.get(cVersionedFallbackKey)
        : undefined) ??
      (allowBareNameFallback && cModName
        ? resolvedVersionByHost.get(cModName)
        : undefined);
    const sdkRemotesForHost = sdkHostRemotesByKey.get(cKey);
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
      const isDirectDep = Boolean(
        hostDirectModules?.has(bareDep) ||
          (depAlias && hostDirectModules?.has(depAlias)) ||
          unscopedDirectModules.has(bareDep) ||
          (depAlias && unscopedDirectModules.has(depAlias)),
      );
      const sdkDepMeta = sdkRemotesForHost?.[bareDep] as
        | { matchedVersion?: string }
        | undefined;
      if (isDirectDep) {
        const resolvedVer =
          hostResolvedVersions?.get(bareDep) ??
          (depAlias ? hostResolvedVersions?.get(depAlias) : undefined) ??
          unscopedResolvedVersionByModule.get(bareDep) ??
          (depAlias ? unscopedResolvedVersionByModule.get(depAlias) : undefined) ??
          (typeof sdkDepMeta?.matchedVersion === 'string'
            ? sdkDepMeta.matchedVersion
            : undefined);
        if (
          resolvedVer &&
          depMeta &&
          typeof depMeta === 'object' &&
          depMeta.matchedVersion !== resolvedVer
        ) {
          filteredRemotes[bareDep] = {
            ...depMeta,
            matchedVersion: resolvedVer,
          };
        } else {
          filteredRemotes[bareDep] = depMeta;
        }
      } else if (
        hasExactTargetInIncluded(bareDep, depMeta?.matchedVersion)
      ) {
        filteredRemotes[bareDep] = depMeta;
      }
    }
    if (sdkRemotesForHost) {
      for (const [sdkDepKey, sdkDepMeta] of Object.entries(sdkRemotesForHost)) {
        if (!(sdkDepKey in filteredRemotes)) {
          filteredRemotes[sdkDepKey] = sdkDepMeta;
        }
      }
    }
    if (Object.keys(filteredRemotes).length > 0) {
      const existingConsumer = normalizedAlreadySerialized[cKey];
      const existingConsumerRemotes =
        existingConsumer &&
        existingConsumer.remotesInfo &&
        typeof existingConsumer.remotesInfo === 'object' &&
        !Array.isArray(existingConsumer.remotesInfo)
          ? (existingConsumer.remotesInfo as Record<string, unknown>)
          : undefined;
      if (existingConsumerRemotes) {
        const diffRemotes: Record<string, unknown> = {};
        for (const [depKey, depMeta] of Object.entries(filteredRemotes)) {
          if (
            !Object.prototype.hasOwnProperty.call(
              existingConsumerRemotes,
              depKey,
            ) ||
            !areSnapshotValuesEqual(existingConsumerRemotes[depKey], depMeta)
          ) {
            diffRemotes[depKey] = depMeta;
          }
        }
        const versionMatches =
          typeof cVal.version !== 'string' ||
          typeof existingConsumer?.version !== 'string' ||
          existingConsumer.version === cVal.version;
        if (Object.keys(diffRemotes).length === 0 && versionMatches) {
          continue;
        }
        scoped[cKey] = {
          ...(typeof cVal.version === 'string'
            ? { version: cVal.version }
            : {}),
          remotesInfo:
            Object.keys(diffRemotes).length > 0 ? diffRemotes : filteredRemotes,
        };
      } else {
        scoped[cKey] = {
          ...(typeof cVal.version === 'string'
            ? { version: cVal.version }
            : {}),
          remotesInfo: filteredRemotes,
        };
      }
    }
  }

  return scoped;
}

export function extractExistingDiscoverySnapshot(
  html: string,
): Record<string, Record<string, unknown>> {
  const marker = `id="${DISCOVERY_DATA_SCRIPT_ID}"`;
  const idx = html.indexOf(marker);
  if (idx === -1) {
    return {};
  }
  const openEnd = html.indexOf('>', idx);
  const closeStart = openEnd === -1 ? -1 : html.indexOf('</script>', openEnd);
  if (openEnd === -1 || closeStart === -1) {
    return {};
  }
  try {
    const parsed = JSON.parse(html.slice(openEnd + 1, closeStart));
    if (parsed?.moduleInfo && typeof parsed.moduleInfo === 'object') {
      return normalizeSnapshotMap(parsed.moduleInfo as Record<string, unknown>);
    }
  } catch {
    // Ignore malformed discovery script payloads.
  }
  return {};
}

export function extractExistingDiscoveryKeys(html: string): Set<string> {
  return new Set(Object.keys(extractExistingDiscoverySnapshot(html)));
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
