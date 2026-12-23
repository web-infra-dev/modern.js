import type {
  GlobalModuleInfo,
  Manifest,
  ProviderModuleInfo,
} from '@module-federation/sdk';
import * as nodeLifecycle from '@module-federation/node/lifecycle';
import {
  applyNodeGlobalModuleInfo,
  destroyNodeInstance,
  diffNodeGlobalModuleInfo,
  lookupProviderInGlobalModuleInfo,
  resolveTargetModuleInfo,
  updateNodeRemotes,
  type RegisteredRemoteDescriptor,
} from '@module-federation/node/lifecycle';
import { helpers } from '@module-federation/enhanced/runtime';
import {
  clientRemote,
  releaseScript,
  type SSRClientRemote,
} from '../ssr-runtime/release';
import {
  collectSSRRuntimeGraph,
  collectScopeSharedRecords,
} from './ssrRuntimeGraph';
import {
  clearSSRUpdateCandidates,
  getSSRUpdateRegistration,
  setSSRUpdateCandidates,
} from './ssrUpdateCandidates';
import {
  createRemoteUpdateController,
  type RemoteCheckOptions,
  type RemoteUpdateTarget,
} from './remoteUpdate';
import {
  bindSSRRuntime,
  createSSRUpdateOwner,
  releaseSSRUpdateOwner,
  requireSSRNodeLifecycle,
  runWithSSRUpdateOwner,
  type SSRUpdateOwner,
} from './ssrUpdateOwner';
import {
  createMFSSRLogger,
  debugMFSSR,
  extractTargetVersion,
  isMFSSRDebugEnabled,
  type MFSSRLogger,
} from './ssrLogger';

export type SSRUpdatePlan = {
  mode: 'snapshot' | 'application';
};

export interface SSRRemoteReplacement {
  name: string;
  entry: string;
  type?: string;
  entryGlobalName?: string;
  client?: Omit<SSRClientRemote, 'name'>;
  manifest?: Manifest;
  moduleInfo?: ProviderModuleInfo;
  /** Development subscriptions retain transitive build identities separately. */
  dependencies?: {
    name: string;
    entry: string;
    buildVersion: string;
  }[];
}

export interface SSRUpdateOptions extends RemoteCheckOptions {
  revision?: number;
  /** Submit from SSR without waiting for the response that must drain first. */
  defer?: 'after-response';
  /** Diagnostic metadata identifying what initiated this update. */
  trigger?: string;
}

export interface SSRUpdateReceipt {
  operationId: string;
  revision: number;
  phase: 'scheduled' | 'pending' | 'applied';
}

const consumptionKey = Symbol.for('modern-js.mf.ssr.consumption');

function isGlobalModuleInfoInput(value: unknown): value is GlobalModuleInfo {
  return Boolean(
    value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      !(
        typeof (value as { name?: unknown }).name === 'string' &&
        typeof (value as { entry?: unknown }).entry === 'string'
      ),
  );
}

function stripReplacementMeta<
  T extends {
    client?: unknown;
    manifest?: unknown;
    moduleInfo?: unknown;
    dependencies?: unknown;
  },
>(value: T) {
  const {
    client: _client,
    manifest: _manifest,
    moduleInfo: _info,
    dependencies: _deps,
    ...server
  } = value;
  return server;
}

/**
 * Coordinates whole-application generational SSR rebuilds and in-place snapshot
 * updates for unloaded remotes.
 */
export function createSSRUpdateAdapter(options: {
  name: string;
  owner?: SSRUpdateOwner;
  /** Diagnostic mode tag used for structured SSR update logs. */
  mode?: 'dev' | 'prod';
  /** Optional custom logger for SSR update logs; pass `false` to disable. */
  logger?: MFSSRLogger | false;
  /** Immutable public entries paired with the initial server release. */
  hydration?: { remotes: SSRClientRemote[] };
  remotes?: SSRRemoteReplacement[];
  maxPendingUpdates?: number;
  invalidate?: (remotes: SSRRemoteReplacement[]) => Promise<void>;
}) {
  const logMode = options.mode ?? 'prod';
  const ssrLog = createMFSSRLogger({
    app: options.name,
    mode: logMode,
    logger: options.logger,
  });
  const describeRemoteTransition = (
    name: string,
    previous:
      | { entry?: string; manifest?: unknown; moduleInfo?: unknown }
      | undefined,
    next: {
      entry: string;
      manifest?: unknown;
      moduleInfo?: unknown;
      dependencies?: unknown[];
    },
  ) => {
    const fromVersion = extractTargetVersion(previous);
    const toVersion = extractTargetVersion(next);
    const note =
      !toVersion && previous?.entry && previous.entry !== next.entry
        ? 'url-changed'
        : !toVersion && next.dependencies?.length
          ? 'deps-changed'
          : undefined;
    return { name, fromVersion, toVersion, note };
  };
  const owner = options.owner || createSSRUpdateOwner(options.name);
  const clientTargets = new Map(
    options.hydration?.remotes.map(value => {
      const remote = clientRemote(value);
      return [remote.name, remote] as const;
    }),
  );
  let targetRevision = 0;
  let hydrationEnabled = Boolean(options.hydration);
  const instances = () => [...owner.instances];
  const states = () => instances().map(instance => instance[consumptionKey]);
  const detachRuntimeAdapters = (hosts: any[]) => {
    const runtimes = new Set<any>();
    for (const host of hosts)
      for (const runtime of host[
        Symbol.for('module-federation.clear-cache.adapters')
      ]?.bindings || [])
        runtimes.add(runtime);
    for (const runtime of runtimes) runtime.federation?.disposeClearCache?.();
  };
  const registrations = new WeakMap<object, Map<string, any>>();
  const retiringProviders = new Set<any>();
  const canonicalName = (name: string) => {
    for (const instance of instances()) {
      const remote =
        instance.options?.remotes.find(
          (item: any) => item.name === name || item.alias === name,
        ) ||
        [...(registrations.get(instance)?.values() || [])].find(
          (item: any) => item.name === name || item.alias === name,
        );
      if (remote) return remote.name as string;
    }
    return name;
  };
  const canonicalClientTargets = () =>
    new Map(
      [...clientTargets.values()].map(remote => {
        const name = canonicalName(remote.name);
        return [name, { ...remote, name }] as const;
      }),
    );
  const commitClientTargets = (
    items: Array<{
      name: string;
      client?: Omit<SSRClientRemote, 'name'>;
    }>,
    advanceRevision = true,
  ) => {
    if (!options.hydration && !items.some(item => Boolean(item.client))) return;
    hydrationEnabled = true;
    for (const item of items) {
      if (!item.client) continue;
      const canonical = canonicalName(item.name);
      clientTargets.set(
        canonical,
        clientRemote({ ...item.client, name: canonical } as SSRClientRemote),
      );
    }
    if (advanceRevision) targetRevision++;
  };

  type Replacement = Omit<SSRRemoteReplacement, 'name'>;
  type Change = { name: string; replacement: Replacement };

  function validateChanges(hosts: any[], changes: Change[]) {
    if (!hosts.length && !owner.registrations && !options.remotes)
      throw new Error('Missing MF application instance');
    for (const instance of hosts) {
      const names = changes.map(({ name }) => {
        const existing =
          instance.options.remotes.find(
            (remote: any) => remote.name === name || remote.alias === name,
          ) || registrations.get(instance)?.get(name);
        if (
          !existing &&
          instance.options.remotes.some(
            (remote: any) => remote.alias && name.startsWith(remote.alias),
          )
        )
          throw new Error(
            `Remote name conflicts with a registered alias: ${name}`,
          );
        return existing?.name || name;
      });
      if (new Set(names).size !== names.length)
        throw new Error('Multiple replacements target the same remote');
    }
  }

  async function performUpdate(
    application: {
      readonly status?: { phase: string };
      assertUpdateAllowed?(): void;
      defer?<T>(operation: () => Promise<T>): { completed: Promise<T> };
      update(invalidate: () => Promise<void>): Promise<number>;
    },
    changes: Change[],
    onMutation: () => void,
    onStage: (stage: string) => void,
  ) {
    const token = {};
    const ownedStates = new Set<any>();
    try {
      const execute = () => {
        onStage('analyze');
        validateChanges(instances(), changes);
        onStage('drain');
        return application.update(async () => {
          onStage('clear');
          validateChanges(instances(), changes);
          for (const state of states())
            if (state) {
              state.owner = token;
              ownedStates.add(state);
            }
          setSSRUpdateCandidates(
            owner.id,
            changes.map(({ name, replacement }) => ({
              ...replacement,
              name: canonicalName(name),
            })),
          );
          await options.invalidate?.(
            changes.map(({ name, replacement }) => ({
              name,
              ...replacement,
            })),
          );
          const hosts = instances();
          if (!hosts.length) {
            const previous =
              owner.registrations ||
              options.remotes?.map(remote => ({
                ...remote,
                ...getSSRUpdateRegistration(owner.id, remote.name),
              }));
            if (!previous) throw new Error('Missing MF application instance');
            const targets = new Map(
              previous.map(remote => [remote.name, remote]),
            );
            for (const { name, replacement } of changes) {
              const existing = previous.find(
                remote => remote.name === name || remote.alias === name,
              );
              const resolvedName = existing?.name || name;
              targets.set(resolvedName, {
                ...existing,
                ...stripReplacementMeta(replacement),
                name: resolvedName,
              });
            }
            owner.registrations = [...targets.values()];
            onMutation();
            onStage('rebuild');
            return;
          }
          for (const instance of collectSSRRuntimeGraph(hosts, {
            includeRetained: true,
          }))
            requireSSRNodeLifecycle(instance);
          onMutation();
          detachRuntimeAdapters(hosts);
          const outcomes = await Promise.allSettled(
            hosts.map(async instance => {
              const next = changes.map(({ name, replacement }) => {
                const registered = instance.options.remotes.find(
                  (remote: any) =>
                    remote.name === name || remote.alias === name,
                );
                let remembered = registrations.get(instance);
                if (!remembered) {
                  remembered = new Map();
                  registrations.set(instance, remembered);
                }
                const previous = registered ||
                  remembered.get(name) || { name };
                const target = {
                  ...previous,
                  ...stripReplacementMeta(replacement),
                  name: previous.name,
                  alias: previous.alias,
                };
                remembered.set(name, target);
                return target;
              });
              const state = instance[consumptionKey];
              const replace = async () => {
                onMutation();
                const targets = [
                  ...new Map(
                    [
                      ...registrations.get(instance)!.values(),
                      ...next,
                    ].map(remote => [remote.name, remote]),
                  ).values(),
                ];
                const known = [
                  ...((globalThis as any).__FEDERATION__?.__INSTANCES__ || []),
                  ...(instance.retainedProviders || []),
                  ...retiringProviders,
                ];
                for (const target of targets) {
                  const module = instance.moduleCache?.get(target.name);
                  if (!module) continue;
                  const provider = helpers.global.getRemoteFederationInstance(
                    module.remoteInfo,
                    known,
                  );
                  if (provider) {
                    requireSSRNodeLifecycle(provider);
                    retiringProviders.add(provider);
                  }
                }
                await (typeof instance.updateRemotes === 'function'
                  ? instance.updateRemotes(targets)
                  : updateNodeRemotes(instance, targets));
              };
              if (state) await state.context.run(token, replace);
              else await replace();
            }),
          );
          const failures = outcomes.filter(
            result => result.status === 'rejected',
          );
          if (failures.length)
            throw new AggregateError(
              failures.map(result => result.reason),
              'SSR remote replacement failed',
            );
          onStage('rebuild');
        });
      };
      const authorized = states()
        .filter(Boolean)
        .reduce<() => Promise<number>>(
          (next, state) => () => state.context.run(token, next),
          execute,
        );
      const generation = await authorized();
      return { mode: 'application' as const, generation };
    } finally {
      for (const state of ownedStates)
        if (state.owner === token) {
          state.owner = undefined;
        }
    }
  }

  type Application = Parameters<typeof performUpdate>[0];

  const controller = createRemoteUpdateController<
    Application,
    { mode: SSRUpdatePlan['mode']; generation: number }
  >({
    maxPendingUpdates: options.maxPendingUpdates,
    resolve(name) {
      let registered = [
        ...collectSSRRuntimeGraph([...instances(), ...owner.serviceInstances]),
      ]
        .flatMap(instance => [
          ...(instance.options?.remotes || []),
          ...(registrations.get(instance)?.values() || []),
        ])
        .concat(owner.registrations || [], options.remotes || [])
        .find(remote => remote.name === name || remote.alias === name);
      if (!registered) return undefined;
      Object.assign(
        (registered = { ...registered }),
        getSSRUpdateRegistration(owner.id, registered.name),
      );
      const publicTarget = canonicalClientTargets().get(registered.name);
      if (!publicTarget) return { ...registered };
      const { name: _name, ...client } = publicTarget;
      return { ...registered, client };
    },
    baseline(target) {
      for (const instance of instances()) {
        const manifest = instance.snapshotHandler?.manifestCache?.get(
          target.entry,
        );
        if (manifest) return manifest;
      }
      return undefined;
    },
    apply(application, targets, onMutation, onStage, meta) {
      ssrLog.updateStart({
        trigger: meta.trigger,
        operationId: meta.operationId,
        remotes: targets.map(target =>
          describeRemoteTransition(
            target.name,
            meta.previousTargets.get(target.name),
            target,
          ),
        ),
      });
      const changes = targets.map(({ name, ...replacement }) => {
        const registered = instances()
          .flatMap(instance => instance.options?.remotes || [])
          .find(remote => remote.name === name);
        return { name: registered?.alias || name, replacement };
      });
      return performUpdate(
        application,
        changes,
        () => {
          onMutation();
          commitClientTargets(targets);
        },
        onStage,
      );
    },
    onApplied({ targets, result, operationId, timingsMs }) {
      ssrLog.updateReady({
        remotes: targets.map(target => target.name),
        planMode: result.mode,
        generation: result.generation,
        timingsMs,
        operationId,
      });
    },
    onError({
      application,
      targets,
      operationId,
      failedStage,
      mutationStarted,
      timingsMs,
      error,
      mode,
    }) {
      ssrLog.updateFailed({
        mode,
        remotes: targets.map(target => target.name),
        stage: failedStage,
        mutationStarted,
        phase: application.status?.phase,
        timingsMs,
        operationId,
        error,
      });
    },
  });

  function collectExtraRemotes(): RegisteredRemoteDescriptor[] {
    const raw = [...(owner.registrations || []), ...(options.remotes || [])];
    return raw.map(remote => {
      const candidate = getSSRUpdateRegistration(owner.id, remote.name);
      return {
        name: remote.name,
        alias: (remote as any).alias,
        entry: candidate?.entry ?? remote.entry,
        type: candidate?.type ?? remote.type,
        entryGlobalName: candidate?.entryGlobalName ?? remote.entryGlobalName,
      };
    });
  }

  function computeGlobalDiff(
    application: Application,
    globalModuleInfo: GlobalModuleInfo,
  ) {
    const hosts = instances();
    const extraRemotes = collectExtraRemotes();
    const diff = diffNodeGlobalModuleInfo(globalModuleInfo, {
      instances: hosts,
      remotes: extraRemotes,
      host: { name: options.name },
      resolveCurrentModuleInfo(remote) {
        const appliedTarget = controller.getApplied(application, remote.name);
        if (appliedTarget?.manifest || appliedTarget?.moduleInfo) {
          return resolveTargetModuleInfo({
            entry: appliedTarget.entry,
            manifest: appliedTarget.manifest,
            moduleInfo: appliedTarget.moduleInfo,
          });
        }
        return getSSRUpdateRegistration(owner.id, remote.name)?.moduleInfo;
      },
    });
    return { diff, hosts, extraRemotes };
  }

  function toGlobalTarget(item: {
    name: string;
    entry: string;
    type?: string;
    entryGlobalName?: string;
    moduleInfo: ProviderModuleInfo;
    clientEntry?: string;
  }): RemoteUpdateTarget {
    const hasClient =
      Boolean(item.clientEntry) &&
      (Boolean(options.hydration) || canonicalClientTargets().has(item.name));
    return {
      name: item.name,
      entry: item.entry,
      ...(item.type ? { type: item.type } : {}),
      ...(item.entryGlobalName ? { entryGlobalName: item.entryGlobalName } : {}),
      moduleInfo: item.moduleInfo,
      ...(hasClient && item.clientEntry
        ? { client: { entry: item.clientEntry } }
        : {}),
    };
  }

  function syncTenantGlobalSnapshot(
    snapshotCopy: GlobalModuleInfo,
    hosts: any[],
    extraRemotes: RegisteredRemoteDescriptor[],
    remoteNames?: string[],
  ) {
    const hasScopedCandidates =
      hosts.length > 0 && hosts.every(host => Boolean(host[consumptionKey]));
    if (!hasScopedCandidates) {
      applyNodeGlobalModuleInfo(snapshotCopy, {
        instances: hosts,
        remotes: extraRemotes,
        host: { name: options.name },
        ...(remoteNames ? { remoteNames } : {}),
      });
      return;
    }
    if (!remoteNames) return;
    const allowed = new Set(remoteNames);
    for (const host of hosts) {
      for (const remote of host.options?.remotes || []) {
        if (!allowed.has(remote.name)) continue;
        const candidate = getSSRUpdateRegistration(owner.id, remote.name);
        if (candidate?.entry) remote.entry = candidate.entry;
      }
    }
  }

  function shouldUpdateRemote(
    application: Application,
    remoteOrGlobal: SSRRemoteReplacement | GlobalModuleInfo,
    input?: RemoteCheckOptions,
  ): Promise<boolean> {
    if (isGlobalModuleInfoInput(remoteOrGlobal)) {
      return Promise.resolve().then(() => {
        input?.signal?.throwIfAborted();
        const { diff } = computeGlobalDiff(application, remoteOrGlobal);
        return application.status?.phase === 'unavailable' || diff.changed;
      });
    }
    return controller.shouldUpdateRemote(application, remoteOrGlobal, input);
  }

  function updateRemotes(
    application: Application,
    remotes: SSRRemoteReplacement[] | GlobalModuleInfo,
    input: SSRUpdateOptions & { defer: 'after-response' },
  ): SSRUpdateReceipt;
  function updateRemotes(
    application: Application,
    remotes: SSRRemoteReplacement[] | GlobalModuleInfo,
    input?: SSRUpdateOptions & { defer?: undefined },
  ): Promise<any>;
  function updateRemotes(
    application: Application,
    remotes: SSRRemoteReplacement[] | GlobalModuleInfo,
    input?: SSRUpdateOptions,
  ): Promise<any> | SSRUpdateReceipt;
  function updateRemotes(
    application: Application,
    remotes: SSRRemoteReplacement[] | GlobalModuleInfo,
    input: SSRUpdateOptions = {},
  ): Promise<any> | SSRUpdateReceipt {
    try {
      if (isGlobalModuleInfoInput(remotes)) {
        const { diff: preflight } = computeGlobalDiff(application, remotes);
        const snapshotCopy = structuredClone(remotes);
        const pendingTargets = [
          ...preflight.unloadedRemotes,
          ...preflight.loadedRemotes,
        ].map(toGlobalTarget);

        return controller.submitCustom(
          application,
          pendingTargets,
          input,
          async ({ operation, advanceStage, onMutation, setLogTargets }) => {
            const { diff, hosts, extraRemotes } = computeGlobalDiff(
              application,
              snapshotCopy,
            );
            const recovering = application.status?.phase === 'unavailable';

            if (diff.unloadedRemotes.length > 0) {
              const unloadedTargets = diff.unloadedRemotes.map(toGlobalTarget);
              setSSRUpdateCandidates(owner.id, unloadedTargets);
              syncTenantGlobalSnapshot(
                snapshotCopy,
                hosts,
                extraRemotes,
                diff.unloadedRemotes.map(item => item.name),
              );
              commitClientTargets(unloadedTargets, false);
              controller.recordApplied(application, unloadedTargets);
            }

            let activeLoaded = diff.loadedRemotes;
            if (!activeLoaded.length && recovering) {
              const allRegistered = collectExtraRemotes();
              for (const host of hosts) {
                for (const reg of host.options?.remotes || []) {
                  if (!allRegistered.some(r => r.name === reg.name))
                    allRegistered.push({
                      name: reg.name,
                      alias: reg.alias,
                      entry: 'entry' in reg ? reg.entry : undefined,
                    });
                }
              }
              activeLoaded = allRegistered.flatMap(reg => {
                const found = lookupProviderInGlobalModuleInfo(
                  snapshotCopy,
                  reg,
                  { name: options.name },
                );
                if (!found) return [];
                return [
                  {
                    name: reg.name,
                    alias: reg.alias,
                    entry: reg.entry || found.moduleInfo.remoteEntry,
                    key: found.key,
                    matchedVersion: found.matchedVersion,
                    moduleInfo: found.moduleInfo,
                    loaded: true,
                  },
                ];
              });
            }

            if (!activeLoaded.length && !recovering) {
              if (diff.hasSnapshotDiff) {
                syncTenantGlobalSnapshot(snapshotCopy, hosts, extraRemotes);
              }
              return {
                changed: diff.changed,
                result: diff.changed
                  ? {
                      mode: 'snapshot' as const,
                      generation: (application.status as any)?.generation ?? 0,
                    }
                  : undefined,
              };
            }

            const loadedTargets = activeLoaded.map(toGlobalTarget);
            setLogTargets(loadedTargets);
            ssrLog.updateStart({
              mode: 'global',
              trigger: input.trigger || (input.defer ? 'api-defer' : 'api'),
              operationId: operation.operationId,
              remotes: activeLoaded.map(item => ({
                name: item.name,
                fromVersion: extractTargetVersion(
                  controller.getApplied(application, item.name),
                ),
                toVersion: extractTargetVersion({
                  moduleInfo: item.moduleInfo,
                }),
              })),
            });

            const changes: Change[] = activeLoaded.map((item, idx) => {
              const { name: _name, ...replacement } = loadedTargets[idx];
              return { name: item.alias || item.name, replacement };
            });

            const result = await performUpdate(
              application,
              changes,
              () => {
                onMutation();
                syncTenantGlobalSnapshot(
                  snapshotCopy,
                  instances(),
                  collectExtraRemotes(),
                );
                commitClientTargets(loadedTargets);
              },
              advanceStage,
            );
            controller.recordApplied(application, loadedTargets);
            return { result, changed: true };
          },
        );
      }

      const targets = remotes.map(remote => {
        if (
          !options.hydration &&
          !remote.client &&
          !canonicalClientTargets().has(canonicalName(remote.name))
        )
          return remote;
        const client = clientRemote({
          ...remote.client,
          name: remote.name,
        } as SSRClientRemote);
        const { name: _name, ...target } = client;
        return { ...remote, client: target };
      });
      return controller.updateRemotes(application, targets, input);
    } catch (error) {
      if (input.defer) throw error;
      return Promise.reject(error);
    }
  }

  return {
    owner,
    run: <T>(operation: () => T): T => runWithSSRUpdateOwner(owner, operation),
    bindRuntime: (instance: any) => bindSSRRuntime(owner, instance),
    shouldUpdateRemote,
    shouldUpdateRemotes: controller.shouldUpdateRemotes,
    updateRemotes,
    whenIdle: controller.whenIdle,
    /** Run in Modern's unpublished resource validation hook, before publication. */
    prepareResources(resources: { templates: Record<string, string> }) {
      owner.registrations = undefined;
      if (!hydrationEnabled) return;
      const script = releaseScript(options.name, targetRevision, [
        ...canonicalClientTargets().values(),
      ]);
      resources.templates = Object.fromEntries(
        Object.entries(resources.templates).map(([key, html]) => {
          const clean = html.replace(
            /<script type="application\/json" data-modern-mf-release>[\s\S]*?<\/script>/g,
            '',
          );
          if (!/<head(?:\s[^>]*)?>/i.test(clean))
            throw new Error('SSR release bootstrap requires an HTML head');
          return [
            key,
            clean.replace(/<head(?:\s[^>]*)?>/i, head => head + script),
          ];
        }),
      );
    },
    status: (application: Application) => controller.status(application),
    async dispose({ preserveRemotes = true } = {}) {
      const hosts = instances();
      if (!preserveRemotes) {
        owner.registrations = undefined;
        clearSSRUpdateCandidates(owner.id);
      }
      if (preserveRemotes && hosts.length) {
        const mergedRemotes = new Map<string, any>();
        for (const host of hosts) {
          for (const remote of host.options.remotes || []) {
            mergedRemotes.set(remote.name, { ...remote });
          }
        }
        owner.registrations = [...mergedRemotes.values()];
        owner.providerIdentities = new Map(
          hosts.flatMap(host =>
            host.options.remotes.flatMap((remote: any) => {
              const info = host.moduleCache?.get(remote.name)?.remoteInfo;
              return info?.buildVersion && remote.entry
                ? [
                    [
                      remote.name,
                      { entry: remote.entry, buildVersion: info.buildVersion },
                    ] as const,
                  ]
                : [];
            }),
          ),
        );
      }
      const providers = new Set<any>([
        ...retiringProviders,
        ...hosts.flatMap(host => [...(host.retainedProviders || [])]),
      ]);
      const globalInstances: any[] =
        (globalThis as any).__FEDERATION__?.__INSTANCES__ || [];
      const knownInstances = [...new Set([...globalInstances, ...providers])];
      for (const provider of collectSSRRuntimeGraph([...hosts, ...providers], {
        includeRetained: true,
      }))
        if (!hosts.includes(provider)) providers.add(provider);
      const scopes = (globalThis as any).__FEDERATION__?.__SHARE__ || {};
      const retainedProviders: string[] = [];
      let retained = true;
      while (retained) {
        retained = false;
        const ownedInstances = new Set([...hosts, ...providers]);
        const names = new Set(
          [...ownedInstances].map(instance => instance.name),
        );
        const otherInstances = knownInstances.filter(
          other => !ownedInstances.has(other),
        );
        for (const provider of providers) {
          const providerShared = new Set([
            ...collectScopeSharedRecords(provider.shareScopeMap),
            ...collectScopeSharedRecords(scopes[provider.options.id]),
          ]);
          const externallyUsed = [...providerShared].some(
            (shared: any) =>
              shared.from === provider.name &&
              ((shared.loading && !shared.loaded) ||
                shared.useIn?.some((name: string) => {
                  const consumers = otherInstances.filter(
                    other => other.name === name,
                  );
                  return consumers.length
                    ? consumers.some(other =>
                        collectScopeSharedRecords(other.shareScopeMap).includes(
                          shared,
                        ),
                      )
                    : !names.has(name);
                })),
          );
          const externallyLoaded = otherInstances.some(other =>
            [...(other.moduleCache?.values() || [])].some(
              (module: any) =>
                helpers.global.getRemoteFederationInstance(
                  module.remoteInfo,
                  knownInstances,
                ) === provider,
            ),
          );
          if (externallyUsed || externallyLoaded) {
            providers.delete(provider);
            if (isMFSSRDebugEnabled()) {
              const reason =
                externallyUsed && externallyLoaded
                  ? 'shared+loaded'
                  : externallyUsed
                    ? 'shared'
                    : 'loaded';
              retainedProviders.push(`${provider.name}(${reason})`);
            }
            retained = true;
          }
        }
      }
      const retiringBatch = [...new Set([...hosts, ...providers])];
      for (const instance of retiringBatch) requireSSRNodeLifecycle(instance);
      for (const host of retiringBatch) {
        const state = host[consumptionKey];
        if (state) state.disposingInstances = new Set(retiringBatch);
      }
      detachRuntimeAdapters(retiringBatch);
      if (typeof (nodeLifecycle as any).destroyNodeInstances === 'function') {
        await (nodeLifecycle as any).destroyNodeInstances(retiringBatch);
      } else {
        const disposed = await Promise.allSettled(
          retiringBatch.map(host => destroyNodeInstance(host)),
        );
        const failures = disposed.filter(r => r.status === 'rejected');
        if (failures.length)
          throw new AggregateError(
            failures.map((r: any) => r.reason),
            'SSR instance disposal failed',
          );
      }
      if (hosts.length || providers.size || retainedProviders.length) {
        debugMFSSR('dispose', () => ({
          app: options.name,
          hostsDisposed: hosts.length,
          providersDisposed: providers.size,
          providersRetained: retainedProviders,
        }));
      }
      for (const host of hosts) owner.instances.delete(host);
      retiringProviders.clear();
      if (!preserveRemotes) releaseSSRUpdateOwner(owner);
    },
  };
}

export { createSSRUpdateServerPlugin } from './ssrUpdateServer';
