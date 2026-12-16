import { helpers } from '@module-federation/enhanced/runtime';
import type { ModuleFederation } from '@module-federation/enhanced/runtime';
import type { ModuleInfo } from '@module-federation/sdk';

const snapshotKey = Symbol.for('modern-js.mf.ssr.selected-snapshot');

export function recordSSRRemoteSnapshot(
  consumer: ModuleFederation,
  name: string,
  snapshot: ModuleInfo,
) {
  const module = consumer.moduleCache.get(name);
  if (module) (module as any)[snapshotKey] = snapshot;
}

export function getSSRRemoteSnapshot(
  consumer: ModuleFederation,
  name: string,
): ModuleInfo | undefined {
  const module = consumer.moduleCache.get(name);
  return (
    module &&
    ((module as any)[snapshotKey] ||
      helpers.global.getGlobalSnapshotInfoByModuleInfo(module.remoteInfo))
  );
}

/** Collect all Shared records across default and layered (`[LAYERED_SHARES]`) scopes. */
export function collectScopeSharedRecords(
  scopeMap: Record<string, any> | undefined,
): any[] {
  if (!scopeMap) return [];
  const getAll = (helpers.share as any)?.getAllSharedVersions as
    | ((scope: Record<string, any>) => Array<{ versions: Record<string, any> }>)
    | undefined;
  const out: any[] = [];
  for (const packages of Object.values(scopeMap)) {
    if (!packages || typeof packages !== 'object') continue;
    if (typeof getAll === 'function') {
      for (const entry of getAll(packages)) {
        out.push(...Object.values(entry.versions || {}));
      }
      continue;
    }
    for (const versions of Object.values(packages)) {
      if (versions && typeof versions === 'object') {
        out.push(...Object.values(versions));
      }
    }
    for (const sym of Object.getOwnPropertySymbols(packages)) {
      const layered = (packages as any)[sym];
      if (layered instanceof Map) {
        for (const layers of layered.values()) {
          if (layers instanceof Map) {
            for (const versions of layers.values()) {
              if (versions && typeof versions === 'object') {
                out.push(...Object.values(versions));
              }
            }
          }
        }
      }
    }
  }
  return out;
}

type SSRRuntime = ModuleFederation & {
  retainedProviders?: Set<ModuleFederation>;
};

export function collectSSRRuntimeGraph(
  roots: Iterable<ModuleFederation>,
  { includeRetained = false } = {},
): Set<ModuleFederation> {
  const pending = [...roots];
  const known = new Set<ModuleFederation>([
    ...(globalThis.__FEDERATION__?.__INSTANCES__ || []),
    ...pending,
  ]);
  const retained = [...known];
  for (const instance of retained)
    for (const provider of (instance as SSRRuntime).retainedProviders || [])
      if (!known.has(provider)) {
        known.add(provider);
        retained.push(provider);
      }
  const instances = new Set<ModuleFederation>();
  for (const instance of pending) {
    if (instances.has(instance)) continue;
    instances.add(instance);
    for (const module of instance.moduleCache?.values() || []) {
      const provider = helpers.global.getRemoteFederationInstance(
        module.remoteInfo,
        [...known],
      );
      if (provider && !instances.has(provider)) pending.push(provider);
    }
    if (includeRetained)
      for (const provider of (instance as SSRRuntime).retainedProviders || [])
        if (!instances.has(provider)) pending.push(provider);
  }
  return instances;
}

export function collectSSRRemoteRegistrations(
  roots: Iterable<ModuleFederation>,
) {
  return [...collectSSRRuntimeGraph(roots)].flatMap(consumer =>
    consumer.options.remotes.map(remote => ({
      consumer,
      remote: { ...remote },
    })),
  );
}

export function isSSRRuntimeReferenced(
  provider: ModuleFederation,
  retiring: ReadonlySet<ModuleFederation>,
) {
  const peers = (globalThis.__FEDERATION__?.__INSTANCES__ || []).filter(
    instance => !retiring.has(instance),
  );
  if (
    peers.some(
      peer =>
        (peer as SSRRuntime).retainedProviders?.has(provider) ||
        [...peer.moduleCache.values()].some(
          module =>
            helpers.global.getRemoteFederationInstance(module.remoteInfo, [
              provider,
            ]) === provider,
        ),
    )
  )
    return true;
  const owned = new Set(
    collectScopeSharedRecords(provider.shareScopeMap).filter(
      record =>
        record.from === provider.name && (record.loaded || record.loading),
    ),
  );
  return peers.some(peer =>
    collectScopeSharedRecords(peer.shareScopeMap).some(
      record => owned.has(record) && record.useIn?.includes(peer.name),
    ),
  );
}
