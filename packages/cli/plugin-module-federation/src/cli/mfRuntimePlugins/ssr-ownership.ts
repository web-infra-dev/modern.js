import {
  clearContainerCache,
  getNodeInstanceLifecycle,
} from '@module-federation/node/lifecycle';
import { AsyncLocalStorage } from 'node:async_hooks';
import {
  collectScopeSharedRecords,
  recordSSRRemoteSnapshot,
} from '../../server/ssrRuntimeGraph';
import {
  clearCompiledConsumedHost,
  recordConsumedSSRRemote,
} from '../../ssr-runtime/ssrConsumedTracker';
import {
  helpers,
  type ModuleFederation,
  type ModuleFederationRuntimePlugin,
} from '@module-federation/enhanced/runtime';
import {
  createSSRUpdateSnapshotPlugin,
  getSSRUpdateRegistration,
} from '../../server/ssrUpdateCandidates';
import {
  bindSSRRuntime,
  currentSSRUpdateOwner,
  isInsideSSRRemoteLoad,
  requireSSRNodeLifecycle,
  runWithSSRRemoteLoad,
  runtimeOwnerKey,
  type SSRUpdateOwner,
} from '../../server/ssrUpdateOwner';

export const ownershipKey = Symbol.for('modern-js.mf.ssr.consumption');
const wrappedMutationKey = Symbol.for('modern-js.mf.ssr.wrapped-mutation');

function wrapAsyncMutations(host: any, state: any) {
  for (const [key, label] of [
    ['updateRemotes', 'Remote update'],
    ['removeRemote', 'Remote removal'],
  ] as const) {
    const current = host[key];
    if (typeof current !== 'function' || current[wrappedMutationKey]) continue;
    const wrapped = function (this: any, ...args: any[]) {
      if (state.owner && state.context.getStore() !== state.owner) {
        return Promise.reject(
          new Error(`${label} outside the active SSR update owner`),
        );
      }
      return current.apply(this, args);
    };
    Object.defineProperty(wrapped, wrappedMutationKey, { value: true });
    host[key] = wrapped;
  }
}

export default function ssrOwnership(): ModuleFederationRuntimePlugin {
  const candidates = createSSRUpdateSnapshotPlugin();
  const entries = new Map<string, { info: any; exports: any; loading: any }>();
  let sharedProviders: ModuleFederation[] = [];
  return {
    name: 'modern-ssr-consumption-owner',
    beforeLoadRemote({ origin, remote, remoteSnapshot }) {
      if (remoteSnapshot) {
        recordSSRRemoteSnapshot(origin, remote.name, remoteSnapshot);
      }
    },
    afterLoadRemote(args) {
      const remoteMatchInfo = (
        args as {
          remoteMatchInfo?: { remoteSnapshot?: Record<string, unknown> };
        }
      ).remoteMatchInfo;
      recordConsumedSSRRemote({
        origin: args.origin,
        remote: args.remote,
        options: args.options,
        error: (args as { error?: unknown }).error,
        remoteSnapshot: remoteMatchInfo?.remoteSnapshot,
      });
      return args;
    },
    loadSnapshot: candidates.loadSnapshot,
    loadRemoteSnapshot: candidates.loadRemoteSnapshot,
    beforeRegisterRemote: candidates.beforeRegisterRemote,
    beforeInit(args) {
      const currentOwner = currentSSRUpdateOwner();
      const existingOwner = (args.origin as any)[runtimeOwnerKey] as
        SSRUpdateOwner | undefined;
      const instanceName = args.userOptions.name || args.origin.name;
      // Only a host's own root MF instance initialized directly under its
      // update owner context (never a remote container loaded inside loadRemote
      // or a Service producer runtime) is bound as a root instance and inherits
      // cross-generation registrations.
      const isRoot = Boolean(
        currentOwner &&
        !isInsideSSRRemoteLoad() &&
        (!existingOwner ||
          (existingOwner === currentOwner &&
            currentOwner.instances.has(args.origin))) &&
        instanceName === currentOwner.name,
      );
      // A build-identified container can already serve another application.
      // Re-initialization must retain its physical owner rather than rebinding
      // it to whichever consumer happens to be loading it now.
      const owner = isRoot ? currentOwner : existingOwner || currentOwner;
      if (owner) bindSSRRuntime(owner, args.origin, isRoot);
      const consumptionState = (args.origin as any)[ownershipKey];
      if (consumptionState) wrapAsyncMutations(args.origin, consumptionState);
      const remotes = isRoot ? owner?.registrations : undefined;
      if (remotes)
        args.userOptions.remotes = remotes.map((remote: any) => ({
          ...remote,
        }));
      const selected = candidates.beforeInit!(args)!;
      const runtimeOwner = (args.origin as any)[runtimeOwnerKey];
      const ownerId = runtimeOwner?.id;
      sharedProviders = [];
      for (const remote of selected.userOptions.remotes ??
        selected.options.remotes) {
        const candidate = ownerId
          ? getSSRUpdateRegistration(ownerId, remote.name)
          : undefined;
        const previous = runtimeOwner?.providerIdentities?.get(remote.name);
        const snapshot =
          candidate?.moduleInfo ||
          (!candidate && 'entry' in remote && previous?.entry === remote.entry
            ? { buildVersion: previous.buildVersion, version: previous.entry }
            : helpers.global.getGlobalSnapshotInfoByModuleInfo(remote));
        if (
          !snapshot ||
          !('buildVersion' in snapshot) ||
          typeof snapshot.buildVersion !== 'string' ||
          !snapshot.buildVersion
        )
          continue;
        const provider = helpers.global.getRemoteFederationInstance({
          name: remote.name,
          buildVersion: snapshot.buildVersion,
          version:
            typeof snapshot.version === 'string' ? snapshot.version : undefined,
        });
        if (provider && !getNodeInstanceLifecycle(provider)?.closed)
          sharedProviders.push(provider);
      }
      return selected;
    },
    beforeRegisterShare(args) {
      const { origin, pkgName, shared } = args;
      if (!shared.shareConfig.singleton) return args;
      // A retained container's factories already close over its loaded
      // singletons. Adopt those exact-version records before the new host
      // evaluates its renderer, while retaining normal MF version selection.
      for (const scope of shared.scope) {
        const records = sharedProviders
          .map(
            provider =>
              provider.shareScopeMap[scope]?.[pkgName]?.[shared.version],
          )
          .filter(record => record?.loaded && typeof record.lib === 'function');
        const record = records[0];
        if (!record) continue;
        const versions = ((origin.shareScopeMap[scope] ||= {})[pkgName] ||= {});
        const current = versions[shared.version];
        if (
          records.some(value => value.lib !== record.lib) ||
          (current?.loaded && current.lib !== record.lib)
        )
          throw new Error(
            `Selected federation providers use different loaded singletons for ${pkgName}@${shared.version}`,
          );
        versions[shared.version] = record;
      }
      return args;
    },
    onLoad({ moduleInstance }) {
      const provider = helpers.global.getRemoteFederationInstance(
        moduleInstance.remoteInfo,
      );
      if (provider) requireSSRNodeLifecycle(provider);
    },
    afterLoadEntry({ remoteInfo, remoteEntryExports }) {
      if (!remoteEntryExports) return;
      const key = helpers.utils.getRemoteEntryUniqueKey(remoteInfo);
      entries.set(key, {
        info: remoteInfo,
        exports: remoteEntryExports,
        loading: (globalThis as any).__GLOBAL_LOADING_REMOTE_ENTRY__?.[key],
      });
    },
    removeRemote({ remote }) {
      // Runtime removal owns container/shared cleanup. This bookkeeping must not
      // retain an entry after the runtime releases it, including old URL versions.
      for (const [key, entry] of entries)
        if (entry.info.name === remote.name) entries.delete(key);
    },
    dispose({ origin }) {
      const ownedInstances: Set<any> =
        (origin as any)[ownershipKey]?.disposingInstances || new Set([origin]);
      const owners = new Set(
        [...ownedInstances].map(instance => instance.name),
      );
      const otherInstances = (
        (globalThis as any).__FEDERATION__?.__INSTANCES__ || []
      ).filter((instance: any) => !ownedInstances.has(instance));
      const allSharedRecords = Object.values(
        (globalThis as any).__FEDERATION__?.__SHARE__ || {},
      ).flatMap((scopes: any) => collectScopeSharedRecords(scopes));
      for (const [key, entry] of entries) {
        const externallyUsed = allSharedRecords.some(
          (shared: any) =>
            shared.from === entry.info.name &&
            shared.useIn?.some(
              (name: string) =>
                !owners.has(name) ||
                otherInstances.some((instance: any) => instance.name === name),
            ),
        );
        const externallyLoaded = otherInstances.some((instance: any) =>
          [...instance.moduleCache.values()].some(
            (module: any) => module.remoteEntryExports === entry.exports,
          ),
        );
        if (externallyUsed || externallyLoaded) continue;
        clearContainerCache(entry.exports);
        const loading = (globalThis as any).__GLOBAL_LOADING_REMOTE_ENTRY__;
        if (loading && loading[key] === entry.loading) delete loading[key];
        const globalName = entry.info.entryGlobalName;
        if (globalName && (globalThis as any)[globalName] === entry.exports) {
          if (
            Object.getOwnPropertyDescriptor(globalThis, globalName)
              ?.configurable
          )
            delete (globalThis as any)[globalName];
          else (globalThis as any)[globalName] = undefined;
        }
      }
      entries.clear();
      sharedProviders = [];
      clearCompiledConsumedHost(origin);
      (origin as any)[ownershipKey]?.context.disable();
      const owner = (origin as any)[runtimeOwnerKey];
      owner?.instances.delete(origin);
      owner?.serviceInstances.delete(origin);
    },
    apply(instance) {
      const host = instance as any;
      if (host[ownershipKey]) return;
      const state = {
        context: new AsyncLocalStorage<object>(),
        owner: undefined as object | undefined,
      };
      Object.defineProperty(host, ownershipKey, { value: state });
      for (const method of [
        'loadRemote',
        'loadShare',
        'preloadRemote',
      ] as const) {
        const current = host[method];
        if (typeof current !== 'function') continue;
        host[method] = function (this: any, ...args: any[]) {
          return runWithSSRRemoteLoad(() => current.apply(this, args));
        };
      }
      const register = instance.registerRemotes;
      host.registerRemotes = function (...args: Parameters<typeof register>) {
        if (state.owner && state.context.getStore() !== state.owner) {
          throw new Error(
            'Remote registration outside the active SSR update owner',
          );
        }
        return register.apply(this, args);
      };
      wrapAsyncMutations(host, state);
    },
  };
}
