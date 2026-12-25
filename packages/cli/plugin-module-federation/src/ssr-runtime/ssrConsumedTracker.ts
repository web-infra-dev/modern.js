import {
  type ConsumedRemoteRecord,
  buildSsrSnapshotScriptTag,
  extractExistingDiscoveryKeys,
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

export interface RequestConsumedState {
  consumedRemotes: Map<string, ConsumedRemoteRecord>;
  hostNames: Set<string>;
  emittedKeys: Set<string>;
}

interface GlobalConsumedTrackerRegistry {
  byRequest: WeakMap<object, RequestConsumedState>;
  compiledByHost: WeakMap<object, Map<string, ConsumedRemoteRecord>>;
  knownHosts: Set<WeakRef<object>>;
  pendingSnapshots: WeakMap<object, Map<string, Record<string, unknown>>>;
}

function getRegistry(): GlobalConsumedTrackerRegistry {
  const g = globalThis as Record<symbol, GlobalConsumedTrackerRegistry>;
  if (!g[CONSUMED_SSR_TRACKER_SYMBOL]) {
    g[CONSUMED_SSR_TRACKER_SYMBOL] = {
      byRequest: new WeakMap(),
      compiledByHost: new WeakMap(),
      knownHosts: new Set(),
      pendingSnapshots: new WeakMap(),
    };
  }
  return g[CONSUMED_SSR_TRACKER_SYMBOL];
}

function resolveCurrentRequest(): object | undefined {
  const getter = (
    globalThis as Record<symbol, (() => object | undefined) | undefined>
  )[CURRENT_SSR_REQUEST_SYMBOL];
  return typeof getter === 'function' ? getter() : undefined;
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
    };
    reg.byRequest.set(request, state);
  }
  return state;
}

export function stashPendingRemoteSnapshot(
  origin: object | undefined,
  remoteName: string | undefined,
  remoteSnapshot: Record<string, unknown> | undefined,
): void {
  if (!origin || !remoteName || !remoteSnapshot) {
    return;
  }
  const reg = getRegistry();
  let map = reg.pendingSnapshots.get(origin);
  if (!map) {
    map = new Map();
    reg.pendingSnapshots.set(origin, map);
  }
  map.set(remoteName, remoteSnapshot);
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
}): void {
  if (args.error || !args.remote?.name) {
    return;
  }
  const reg = getRegistry();
  const origin = args.origin as Record<string, any> | undefined;
  const hostName: string | undefined =
    origin?.options?.name || origin?.name || undefined;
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
  const snapshot =
    args.remoteSnapshot ||
    (origin
      ? reg.pendingSnapshots.get(origin)?.get(canonicalName)
      : undefined) ||
    (origin
      ? reg.pendingSnapshots.get(origin)?.get(args.remote.name)
      : undefined);

  const record: ConsumedRemoteRecord = {
    name: canonicalName,
    ...(alias ? { alias } : {}),
    ...(entry ? { entry } : {}),
    ...(version ? { version } : {}),
    ...(snapshot ? { snapshot } : {}),
  };

  if (args.options?.from === 'build' && origin && typeof origin === 'object') {
    let compiled = reg.compiledByHost.get(origin);
    if (!compiled) {
      compiled = new Map();
      reg.compiledByHost.set(origin, compiled);
      reg.knownHosts.add(new WeakRef(origin));
    }
    compiled.set(canonicalName, record);
  }

  const currentReq = resolveCurrentRequest();
  const reqState = ensureRequestConsumedState(currentReq);
  if (reqState) {
    reqState.consumedRemotes.set(canonicalName, record);
    if (hostName) {
      reqState.hostNames.add(String(hostName));
    }
  }
}

export function clearCompiledConsumedHost(origin: object | undefined): void {
  if (!origin) return;
  const reg = getRegistry();
  reg.compiledByHost.delete(origin);
  reg.pendingSnapshots.delete(origin);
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
    const hName = host?.options?.name || host?.name;
    if (hName) rootHostNames.add(String(hName));
    for (const [k, rec] of compiled.entries()) {
      if (!mergedRemotes.has(k)) {
        mergedRemotes.set(k, rec);
      }
    }
  }

  // Keep consumer-host recognition names scoped to request-active hosts so unrelated
  // cached producer instances in `__INSTANCES__` never leak into `knownHosts` or block
  // legitimate transitive dependencies (e.g. `cart:1 -> shop:2` while `shop:1` is cached).
  const hostNames = new Set<string>(rootHostNames);
  if (hostNames.size === 0) {
    for (const ins of activeInstances as Set<any>) {
      const hName = ins?.options?.name || ins?.name;
      if (
        hName &&
        !mergedRemotes.has(String(hName)) &&
        !ins?.options?.version
      ) {
        hostNames.add(String(hName));
      }
    }
  }

  return {
    consumedRemotes: mergedRemotes,
    hostNames,
    rootHostNames,
    emittedKeys: reqState.emittedKeys,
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

  const discoveryKeys = options.existingHtml
    ? extractExistingDiscoveryKeys(options.existingHtml)
    : new Set<string>();
  const requestDiscoveryGetter = (
    options.request as Record<symbol, (() => string[]) | undefined> | undefined
  )?.[DISCOVERY_HYDRATED_KEYS_SYMBOL];
  if (typeof requestDiscoveryGetter === 'function') {
    for (const rawKey of requestDiscoveryGetter() || []) {
      if (typeof rawKey === 'string' && rawKey) {
        discoveryKeys.add(rawKey.replace(/^(?:app|npm|bnpm):/, ''));
      }
    }
  }
  const excludeKeys = new Set<string>([
    ...effective.emittedKeys,
    ...discoveryKeys,
  ]);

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
    excludeKeys,
    instances,
  });

  const keys = Object.keys(slice);
  if (keys.length === 0) {
    return '';
  }
  for (const k of keys) {
    effective.emittedKeys.add(k);
  }

  return buildSsrSnapshotScriptTag(slice, { nonce: options.nonce });
}
