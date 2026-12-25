import {
  type ConsumedRemoteRecord,
  buildSsrSnapshotScriptTag,
  extractExistingDiscoverySnapshot,
  mergeConsumedSsrSnapshot,
  normalizeSnapshotMap,
  selectConsumedGlobalSnapshot,
} from './ssrHydrationSnapshot';

export const CURRENT_SSR_REQUEST_SYMBOL = Symbol.for(
  'modern-js.mf.ssr.current-request',
);
export const CONSUMED_SSR_TRACKER_SYMBOL = Symbol.for(
  'modern-js.mf.ssr.consumed-tracker',
);
export const DISCOVERY_HYDRATED_KEYS_SYMBOL = Symbol.for(
  'modern-js.mf.ssr.discovery-keys',
);
export const DISCOVERY_HYDRATED_SNAPSHOT_SYMBOL = Symbol.for(
  'modern-js.mf.ssr.discovery-snapshot',
);

export interface RequestConsumedState {
  consumedRemotes: Map<string, ConsumedRemoteRecord>;
  hostNames: Set<string>;
  emittedKeys: Set<string>;
  emittedSnapshot: Record<string, Record<string, unknown>>;
  pendingSnapshots: WeakMap<object, Map<string, Record<string, unknown>>>;
}

interface GlobalConsumedTrackerRegistry {
  byRequest: WeakMap<object, RequestConsumedState>;
  compiledByHost: WeakMap<object, Map<string, ConsumedRemoteRecord>>;
  knownHosts: Set<WeakRef<object>>;
  unscopedPendingSnapshots: WeakMap<
    object,
    Map<string, Record<string, unknown>>
  >;
}

function getRegistry(): GlobalConsumedTrackerRegistry {
  const g = globalThis as Record<symbol, GlobalConsumedTrackerRegistry>;
  if (!g[CONSUMED_SSR_TRACKER_SYMBOL]) {
    g[CONSUMED_SSR_TRACKER_SYMBOL] = {
      byRequest: new WeakMap(),
      compiledByHost: new WeakMap(),
      knownHosts: new Set(),
      unscopedPendingSnapshots: new WeakMap(),
    };
  }
  return g[CONSUMED_SSR_TRACKER_SYMBOL];
}

function resolveCurrentRequest(): object | undefined {
  const getter = (
    globalThis as Record<symbol, (() => object | undefined) | undefined>
  )[CURRENT_SSR_REQUEST_SYMBOL];
  if (typeof getter !== 'function') {
    return undefined;
  }
  try {
    return getter();
  } catch {
    // Service Provider middleware and background loaders may invoke loadRemote
    // outside a Modern.js SSR page request AsyncLocalStorage context.
    return undefined;
  }
}

export function ensureRequestConsumedState(
  request: object | undefined,
): RequestConsumedState | undefined {
  if (!request || typeof request !== 'object') {
    return undefined;
  }
  const reg = getRegistry();
  let state = reg.byRequest.get(request);
  if (!state) {
    state = {
      consumedRemotes: new Map(),
      hostNames: new Set(),
      emittedKeys: new Set(),
      emittedSnapshot: {},
      pendingSnapshots: new WeakMap(),
    };
    reg.byRequest.set(request, state);
  }
  return state;
}

function isStashedSnapshotCompatible(
  stashed: Record<string, unknown>,
  version: string | undefined,
  entry: string | undefined,
): boolean {
  if (
    version &&
    typeof stashed.version === 'string' &&
    stashed.version &&
    stashed.version !== version &&
    stashed.realVersion !== version
  ) {
    return false;
  }
  if (entry) {
    const cleanEntry = entry.replace(/[#?].*$/, '');
    const entryIsManifest =
      /^(?:https?:)?\/\//i.test(entry) && cleanEntry.endsWith('.json');
    if (entryIsManifest) {
      if (
        typeof stashed.version === 'string' &&
        /^(?:https?:)?\/\//i.test(stashed.version) &&
        stashed.version !== entry
      ) {
        return false;
      }
      if (
        typeof stashed.remoteEntry === 'string' &&
        /^(?:https?:)?\/\//i.test(stashed.remoteEntry) &&
        stashed.remoteEntry.replace(/[#?].*$/, '').endsWith('.json') &&
        stashed.remoteEntry !== entry
      ) {
        return false;
      }
    } else if (
      typeof stashed.remoteEntry === 'string' &&
      /^(?:https?:)?\/\//i.test(stashed.remoteEntry) &&
      stashed.remoteEntry !== entry
    ) {
      return false;
    }
  }
  return true;
}

function takeStashedSnapshot(
  store: WeakMap<object, Map<string, Record<string, unknown>>>,
  origin: object,
  names: Array<string | undefined>,
  version: string | undefined,
  entry: string | undefined,
): Record<string, unknown> | undefined {
  const map = store.get(origin);
  if (!map) {
    return undefined;
  }
  for (const name of names) {
    if (!name) continue;
    const candidate = map.get(name);
    if (!candidate) continue;
    if (isStashedSnapshotCompatible(candidate, version, entry)) {
      map.delete(name);
      return candidate;
    }
  }
  return undefined;
}

export function stashPendingRemoteSnapshot(
  origin: object | undefined,
  remoteName: string | undefined,
  remoteSnapshot: Record<string, unknown> | undefined,
): void {
  if (!origin || !remoteName || !remoteSnapshot) {
    return;
  }
  const currentReq = resolveCurrentRequest();
  const reqState = ensureRequestConsumedState(currentReq);
  const store = reqState
    ? reqState.pendingSnapshots
    : getRegistry().unscopedPendingSnapshots;
  let map = store.get(origin);
  if (!map) {
    map = new Map();
    store.set(origin, map);
  }
  map.set(remoteName, remoteSnapshot);
}

function extractHostIdentity(origin: Record<string, any> | undefined): {
  hostName?: string;
  hostVersion?: string;
  hostKey?: string;
} {
  const rawName = origin?.options?.name || origin?.name;
  const hostName =
    typeof rawName === 'string' && rawName ? String(rawName) : undefined;
  if (!hostName) {
    return {};
  }
  let hostVersion: string | undefined;
  // Note: `origin.version` on a real ModuleFederation instance is the runtime-core
  // package version (`__VERSION__`), NOT the application version. Only read explicit
  // `options.version` or a `${hostName}:`-prefixed `options.id`.
  if (typeof origin?.options?.version === 'string' && origin.options.version) {
    hostVersion = origin.options.version;
  } else if (
    typeof origin?.options?.id === 'string' &&
    origin.options.id.startsWith(`${hostName}:`)
  ) {
    const suffix = origin.options.id.slice(hostName.length + 1);
    if (suffix) {
      hostVersion = suffix;
    }
  }
  const hostKey = hostVersion ? `${hostName}:${hostVersion}` : hostName;
  return { hostName, hostVersion, hostKey };
}

export function recordConsumedSSRRemote(args: {
  origin?: any;
  remote?: {
    name?: string;
    alias?: string;
    entry?: string;
    version?: string;
  };
  options?: { from?: string };
  error?: unknown;
  remoteSnapshot?: Record<string, unknown>;
  remoteMatchInfo?: {
    remoteSnapshot?: Record<string, unknown>;
  };
}): void {
  if (args.error || !args.remote?.name) {
    return;
  }
  const reg = getRegistry();
  const origin = args.origin as Record<string, any> | undefined;
  const { hostName, hostVersion, hostKey } = extractHostIdentity(origin);
  const registered = Array.isArray(origin?.options?.remotes)
    ? origin.options.remotes.find(
        (r: any) =>
          r?.name === args.remote?.name || r?.alias === args.remote?.name,
      )
    : undefined;

  const canonicalName = String(registered?.name || args.remote.name);
  const alias =
    typeof (args.remote.alias ?? registered?.alias) === 'string'
      ? (args.remote.alias ?? registered?.alias)
      : undefined;
  const entry =
    typeof (args.remote.entry ?? registered?.entry) === 'string'
      ? (args.remote.entry ?? registered?.entry)
      : undefined;
  const version =
    typeof (args.remote.version ?? registered?.version) === 'string'
      ? (args.remote.version ?? registered?.version)
      : undefined;
  const currentReq = resolveCurrentRequest();
  const reqState = ensureRequestConsumedState(currentReq);

  const snapshot =
    args.remoteSnapshot ||
    args.remoteMatchInfo?.remoteSnapshot ||
    (origin && reqState
      ? takeStashedSnapshot(
          reqState.pendingSnapshots,
          origin,
          [canonicalName, args.remote.name],
          version,
          entry,
        )
      : undefined) ||
    (origin && !reqState
      ? takeStashedSnapshot(
          reg.unscopedPendingSnapshots,
          origin,
          [canonicalName, args.remote.name],
          version,
          entry,
        )
      : undefined);

  const record: ConsumedRemoteRecord = {
    name: canonicalName,
    ...(hostName ? { hostName } : {}),
    ...(hostVersion ? { hostVersion } : {}),
    ...(alias ? { alias } : {}),
    ...(entry ? { entry } : {}),
    ...(version ? { version } : {}),
    ...(snapshot ? { snapshot } : {}),
  };
  const recordKey = hostKey ? `${hostKey}\0${canonicalName}` : canonicalName;

  if (args.options?.from === 'build' && origin && typeof origin === 'object') {
    let compiled = reg.compiledByHost.get(origin);
    if (!compiled) {
      compiled = new Map();
      reg.compiledByHost.set(origin, compiled);
      reg.knownHosts.add(new WeakRef(origin));
    }
    compiled.set(recordKey, record);
  }

  if (reqState) {
    reqState.consumedRemotes.set(recordKey, record);
    if (hostKey) {
      reqState.hostNames.add(hostKey);
    }
  }
}

export function clearCompiledConsumedHost(origin: object | undefined): void {
  if (!origin) return;
  const reg = getRegistry();
  reg.compiledByHost.delete(origin);
  reg.unscopedPendingSnapshots.delete(origin);
  for (const ref of reg.knownHosts) {
    const deref = ref.deref();
    if (!deref || deref === origin) {
      reg.knownHosts.delete(ref);
    }
  }
}

function collectEffectiveRequestState(request: object | undefined): {
  consumedRemotes: Map<string, ConsumedRemoteRecord>;
  hostNames: Set<string>;
  rootHostNames: Set<string>;
  emittedKeys: Set<string>;
  reqState: RequestConsumedState;
} | null {
  const reg = getRegistry();
  const reqState = ensureRequestConsumedState(request);
  if (!reqState) {
    return null;
  }

  const mergedRemotes = new Map<string, ConsumedRemoteRecord>(
    reqState.consumedRemotes,
  );
  const rootHostNames = new Set<string>(reqState.hostNames);

  // Include compile-time static `import()` remotes cached in active host instances
  // (Rspack serves subsequent requests from `__webpack_module_cache__` without re-invoking MF loadRemote).
  const activeInstances = new Set<object>(
    ((globalThis as any).__FEDERATION__?.__INSTANCES__ as object[]) || [],
  );
  for (const ref of reg.knownHosts) {
    const host = ref.deref() as any;
    if (!host) {
      reg.knownHosts.delete(ref);
      continue;
    }
    if (activeInstances.size > 0 && !activeInstances.has(host)) {
      continue;
    }
    const compiled = reg.compiledByHost.get(host);
    if (!compiled) continue;
    const {
      hostName: hName,
      hostVersion: hVersion,
      hostKey: hKey,
    } = extractHostIdentity(host);
    // In multi-host processes, only merge compiled static remotes from hosts that
    // belong to this request (or when no runtime host has been recorded yet, e.g.
    // subsequent requests hitting Rspack's static module cache only).
    if (reqState.hostNames.size > 0) {
      const isActiveHost = Boolean(
        (hKey && reqState.hostNames.has(hKey)) ||
          (!hVersion && hName && reqState.hostNames.has(hName)),
      );
      const isAncestorOfActiveHost = Array.from(compiled.values()).some(rec => {
        const recKey = rec.version ? `${rec.name}:${rec.version}` : rec.name;
        if (reqState.hostNames.has(recKey) || reqState.hostNames.has(rec.name)) {
          return true;
        }
        if (!rec.version) {
          for (const active of reqState.hostNames) {
            if (active.startsWith(`${rec.name}:`)) {
              return true;
            }
          }
        }
        return false;
      });
      if (!isActiveHost && !isAncestorOfActiveHost) {
        continue;
      }
    }
    if (hKey) rootHostNames.add(hKey);
    for (const [k, rec] of compiled.entries()) {
      if (!mergedRemotes.has(k)) {
        mergedRemotes.set(k, rec);
      }
    }
  }

  // Keep consumer-host recognition names scoped to request-active hosts so unrelated
  // cached producer instances in `__INSTANCES__` never leak into `knownHosts` or block
  // legitimate transitive dependencies (e.g. `cart:1 -> shop:2` while `shop:1` is cached).
  const consumedModuleNames = new Set<string>();
  for (const rec of mergedRemotes.values()) {
    if (rec.name) {
      consumedModuleNames.add(rec.name);
    }
  }
  const hostNames = new Set<string>(rootHostNames);
  if (hostNames.size === 0) {
    for (const ins of activeInstances as Set<any>) {
      const { hostName: hName, hostKey: hKey } = extractHostIdentity(ins);
      if (
        hName &&
        hKey &&
        !consumedModuleNames.has(hName) &&
        !ins?.options?.version
      ) {
        hostNames.add(hKey);
      }
    }
  }

  return {
    consumedRemotes: mergedRemotes,
    hostNames,
    rootHostNames,
    emittedKeys: reqState.emittedKeys,
    reqState,
  };
}

export function buildNextConsumedSnapshotScript(options: {
  request: object | undefined;
  nonce?: string;
  existingHtml?: string;
}): string {
  const effective = collectEffectiveRequestState(options.request);
  if (!effective || effective.consumedRemotes.size === 0) {
    return '';
  }

  // When `existingHtml` is supplied (string SSR), the serialized HTML itself is the sole
  // authoritative source of what Discovery actually emitted — never let a live request
  // getter override it or suppress SSR snapshots when no Discovery tag is in the HTML.
  // For streaming SSR (`existingHtml` omitted), read the emitted snapshot captured when
  // Discovery serialized its bootstrap tag.
  let discoverySnapshot: Record<string, Record<string, unknown>> = {};
  if (typeof options.existingHtml === 'string') {
    discoverySnapshot = extractExistingDiscoverySnapshot(options.existingHtml);
  } else {
    const requestDiscoverySnapshotGetter = (
      options.request as
        | Record<symbol, (() => Record<string, unknown> | undefined) | undefined>
        | undefined
    )?.[DISCOVERY_HYDRATED_SNAPSHOT_SYMBOL];
    if (typeof requestDiscoverySnapshotGetter === 'function') {
      const rawSnapshot = requestDiscoverySnapshotGetter();
      if (rawSnapshot && typeof rawSnapshot === 'object') {
        discoverySnapshot = normalizeSnapshotMap(rawSnapshot);
      }
    }
  }

  // Deduplicate ONLY against entries whose actual serialized snapshot content is known
  // (previous SSR chunks emitted for this request + verified Discovery snapshot entries).
  // Key-only lists without values cannot prove Discovery matches what SSR actually rendered.
  const alreadySerializedSnapshot = mergeConsumedSsrSnapshot(
    effective.reqState.emittedSnapshot,
    discoverySnapshot,
  );

  const fedGlobal = (globalThis as any).__FEDERATION__;
  const globalModuleInfo = fedGlobal?.moduleInfo as
    | Record<string, unknown>
    | undefined;
  const instances = Array.isArray(fedGlobal?.__INSTANCES__)
    ? fedGlobal.__INSTANCES__
    : undefined;
  const slice = selectConsumedGlobalSnapshot({
    consumedRemotes: effective.consumedRemotes,
    globalModuleInfo,
    hostNames: effective.hostNames,
    rootInstanceNames: effective.rootHostNames,
    alreadySerializedSnapshot,
    instances,
  });

  const keys = Object.keys(slice);
  if (keys.length === 0) {
    return '';
  }
  effective.reqState.emittedSnapshot = mergeConsumedSsrSnapshot(
    slice,
    effective.reqState.emittedSnapshot,
  );
  for (const k of keys) {
    effective.emittedKeys.add(k);
  }

  return buildSsrSnapshotScriptTag(slice, { nonce: options.nonce });
}
