import {
  type ModuleFederation,
  helpers,
} from '@module-federation/enhanced/runtime';
import { DiscoveryError } from './errors';
import { isResolvedRemoteRoute, isUrlLike } from './match';
import type { StagedLayer } from './mountState';
import { findModuleInfoKey, selectModuleInfoSlice } from './snapshot';
import type {
  ApplicationRef,
  DiscoveredRoute,
  DiscoveryStrategy,
  GlobalModuleInfo,
  RemoteRoute,
} from './types';

const DYNAMIC_SERVICE_REMOTES_SYMBOL = Symbol.for(
  'modern-js.mf.discovery.service-remotes',
);
const SERVER_DISCOVERY_RESOLVER_SYMBOL = Symbol.for(
  'modern-js.mf.discovery.server-resolver',
);

const dynamicRegisteredByInstance = new WeakMap<
  ModuleFederation,
  Set<string>
>();

function getDynamicRegisteredNames(instance: ModuleFederation): Set<string> {
  let set = dynamicRegisteredByInstance.get(instance);
  if (!set) {
    set = new Set();
    dynamicRegisteredByInstance.set(instance, set);
  }
  return set;
}

export type ServerDynamicServiceResolver = (
  moduleId: string,
  request?: Request,
) => Promise<DynamicServiceRemoteRecord | undefined>;

export function registerServerDynamicServiceResolver(
  resolver: ServerDynamicServiceResolver | undefined,
): void {
  const globalObj = globalThis as Record<symbol, unknown>;
  if (resolver) {
    globalObj[SERVER_DISCOVERY_RESOLVER_SYMBOL] = resolver;
  } else {
    delete globalObj[SERVER_DISCOVERY_RESOLVER_SYMBOL];
  }
}

export function getServerDynamicServiceResolver():
  ServerDynamicServiceResolver | undefined {
  return (globalThis as Record<symbol, unknown>)[
    SERVER_DISCOVERY_RESOLVER_SYMBOL
  ] as ServerDynamicServiceResolver | undefined;
}

export interface DynamicServiceRemoteRecord {
  name: string;
  entry?: string;
  version?: string;
}

export function getDynamicServiceRemotes(): DynamicServiceRemoteRecord[] {
  const map = (globalThis as Record<symbol, unknown>)[
    DYNAMIC_SERVICE_REMOTES_SYMBOL
  ] as Map<string, DynamicServiceRemoteRecord> | undefined;
  return map ? [...map.values()] : [];
}

function recordDynamicServiceRemote(record: DynamicServiceRemoteRecord): void {
  const globalObj = globalThis as Record<symbol, unknown>;
  let map = globalObj[DYNAMIC_SERVICE_REMOTES_SYMBOL] as
    Map<string, DynamicServiceRemoteRecord> | undefined;
  if (!map) {
    map = new Map();
    globalObj[DYNAMIC_SERVICE_REMOTES_SYMBOL] = map;
  }
  map.set(record.name, record);
}

export function hasVersionInModuleInfo(
  moduleInfo: GlobalModuleInfo | undefined,
  moduleName: string,
  version: string,
): boolean {
  if (findModuleInfoKey(moduleInfo, moduleName, version)) {
    return true;
  }
  try {
    return Boolean(
      findModuleInfoKey(
        helpers.global.getGlobalSnapshot() as GlobalModuleInfo,
        moduleName,
        version,
      ),
    );
  } catch {
    return false;
  }
}

export function isRouteReadyInMemory(
  route: DiscoveredRoute | undefined,
  indexedModuleInfo: GlobalModuleInfo,
  extraModuleInfo?: GlobalModuleInfo,
): route is RemoteRoute {
  if (!isResolvedRemoteRoute(route)) return false;
  if (isUrlLike(route.versionOrUrl)) return true;
  return (
    hasVersionInModuleInfo(
      extraModuleInfo,
      route.moduleName,
      route.versionOrUrl,
    ) ||
    hasVersionInModuleInfo(
      indexedModuleInfo,
      route.moduleName,
      route.versionOrUrl,
    )
  );
}

export interface ModuleActivator {
  activateRouteModules(
    routes: readonly RemoteRoute[],
    availableModuleInfo: GlobalModuleInfo | undefined,
    context: {
      consumer: ApplicationRef | null;
      mountId: string;
      target: string;
      registerFullModuleInfo?: boolean;
    },
  ): void;
  registerMFModulesForLayers(
    layers: readonly StagedLayer[],
    target: string,
  ): void;
}

export function createModuleActivator(options: {
  strategy: DiscoveryStrategy;
  indexedModuleInfo: GlobalModuleInfo;
  resolveInstance: () => ModuleFederation | null | undefined;
}): ModuleActivator {
  const { strategy, indexedModuleInfo, resolveInstance } = options;
  const registeredModules = new Map<string, string>();

  const activateRouteModules: ModuleActivator['activateRouteModules'] = (
    routes,
    availableModuleInfo,
    context,
  ) => {
    const instance = resolveInstance();
    const mergedLookup: GlobalModuleInfo = availableModuleInfo
      ? { ...indexedModuleInfo, ...availableModuleInfo }
      : indexedModuleInfo;

    const candidates = new Map<
      string,
      {
        route: RemoteRoute;
        name: string;
        entry?: string;
        version?: string;
        rawVersionOrUrl: string;
      }
    >();

    for (const route of routes) {
      const existing = candidates.get(route.moduleName);
      if (existing && existing.rawVersionOrUrl !== route.versionOrUrl) {
        throw new DiscoveryError(
          `Conflicting versions for module "${route.moduleName}" across discovered layers ("${existing.rawVersionOrUrl}" vs "${route.versionOrUrl}").`,
          {
            code: 'MODULE_CONFLICT',
            consumer: context.consumer,
            mountId: context.mountId,
            target: context.target,
          },
        );
      }
      const prevRegistered = registeredModules.get(route.moduleName);
      if (prevRegistered && prevRegistered !== route.versionOrUrl) {
        throw new DiscoveryError(
          `Module "${route.moduleName}" is already registered with "${prevRegistered}" and conflicts with "${route.versionOrUrl}".`,
          {
            code: 'MODULE_CONFLICT',
            consumer: context.consumer,
            mountId: context.mountId,
            target: context.target,
          },
        );
      }

      if (isUrlLike(route.versionOrUrl)) {
        candidates.set(route.moduleName, {
          route,
          name: route.moduleName,
          entry: route.versionOrUrl,
          rawVersionOrUrl: route.versionOrUrl,
        });
      } else {
        if (
          !hasVersionInModuleInfo(
            mergedLookup,
            route.moduleName,
            route.versionOrUrl,
          )
        ) {
          throw new DiscoveryError(
            `Cannot resolve version "${route.versionOrUrl}" for module "${route.moduleName}": missing snapshot metadata in moduleInfo.`,
            {
              code: 'UNRESOLVED_VERSION',
              consumer: context.consumer,
              mountId: context.mountId,
              target: context.target,
            },
          );
        }
        candidates.set(route.moduleName, {
          route,
          name: route.moduleName,
          version: route.versionOrUrl,
          rawVersionOrUrl: route.versionOrUrl,
        });
      }
    }

    // Validate against already registered remotes on the active MF instance.
    // Static host remotes reject conflicting entries/versions with MODULE_CONFLICT.
    // Remotes previously registered dynamically by an earlier SSR request's
    // DiscoveryStore are allowed to advance to a new deployment version without
    // tearing down active in-flight share scopes via `force: true`.
    const dynamicNames = instance
      ? getDynamicRegisteredNames(instance)
      : undefined;
    const updatedDynamicRemotes: Array<{
      name: string;
      entry?: string;
      version?: string;
      moduleInfo?: Record<string, unknown>;
    }> = [];
    if (instance) {
      const existingRemotes = instance.options?.remotes || [];
      for (const candidate of candidates.values()) {
        const registered = existingRemotes.find(
          item => item.name === candidate.name || item.alias === candidate.name,
        );
        if (!registered) continue;
        const entryChanged = Boolean(
          candidate.entry &&
          'entry' in registered &&
          registered.entry &&
          registered.entry !== candidate.entry,
        );
        const versionChanged = Boolean(
          candidate.version &&
          'version' in registered &&
          registered.version &&
          registered.version !== '*' &&
          registered.version !== candidate.version,
        );
        if (!entryChanged && !versionChanged) continue;
        if (!dynamicNames?.has(candidate.name)) {
          if (entryChanged) {
            throw new DiscoveryError(
              `Module "${candidate.name}" is already registered with entry "${(registered as { entry?: string }).entry}" and conflicts with "${candidate.entry}".`,
              { code: 'MODULE_CONFLICT', target: context.target },
            );
          }
          throw new DiscoveryError(
            `Module "${candidate.name}" is already registered with version "${(registered as { version?: string }).version}" and conflicts with "${candidate.version}".`,
            { code: 'MODULE_CONFLICT', target: context.target },
          );
        }
        // Advance the dynamic remote descriptor in-place for subsequent
        // snapshot/Service resolution without calling `removeRemote` mid-stream.
        if (candidate.entry) {
          (registered as { entry?: string; version?: string }).entry =
            candidate.entry;
          delete (registered as { version?: string }).version;
        } else if (candidate.version) {
          (registered as { entry?: string; version?: string }).version =
            candidate.version;
          delete (registered as { entry?: string }).entry;
        }
        const snapKey = findModuleInfoKey(
          mergedLookup,
          candidate.name,
          candidate.rawVersionOrUrl,
        );
        updatedDynamicRemotes.push({
          name: candidate.name,
          ...(candidate.entry ? { entry: candidate.entry } : {}),
          ...(candidate.version ? { version: candidate.version } : {}),
          ...(snapKey && mergedLookup[snapKey]
            ? { moduleInfo: mergedLookup[snapKey] }
            : {}),
        });
      }
    }

    if (context.registerFullModuleInfo) {
      if (availableModuleInfo && Object.keys(availableModuleInfo).length > 0) {
        helpers.global.addGlobalSnapshot(availableModuleInfo as any);
      }
    } else if (routes.length > 0) {
      const scoped = selectModuleInfoSlice(mergedLookup, routes);
      if (Object.keys(scoped).length > 0) {
        helpers.global.addGlobalSnapshot(scoped as any);
      }
    }

    const newRemotes: Array<
      { name: string; entry: string } | { name: string; version: string }
    > = [];
    for (const candidate of candidates.values()) {
      registeredModules.set(candidate.name, candidate.rawVersionOrUrl);
      recordDynamicServiceRemote({
        name: candidate.name,
        ...(candidate.entry ? { entry: candidate.entry } : {}),
        ...(candidate.version ? { version: candidate.version } : {}),
      });
      if (!instance) continue;
      const alreadyRegistered = (instance.options?.remotes || []).some(
        item => item.name === candidate.name || item.alias === candidate.name,
      );
      if (!alreadyRegistered) {
        if (candidate.entry) {
          newRemotes.push({ name: candidate.name, entry: candidate.entry });
          dynamicNames?.add(candidate.name);
        } else if (candidate.version) {
          newRemotes.push({ name: candidate.name, version: candidate.version });
          dynamicNames?.add(candidate.name);
        }
      }
    }

    if (instance && newRemotes.length > 0) {
      instance.registerRemotes(newRemotes);
    }

    // If an in-process Node container was already loaded into `instance.moduleCache`
    // and its dynamic remote version changed, defer recycling through Modern's
    // SSRUpdateManager drain boundary instead of mutating live share scopes.
    if (instance && updatedDynamicRemotes.length > 0) {
      const loadedChanges = updatedDynamicRemotes.filter(
        item => item.entry && instance.moduleCache?.has(item.name),
      );
      if (loadedChanges.length > 0) {
        try {
          const protocol = (globalThis as Record<symbol, any>)[
            Symbol.for('modern-js.mf.ssr.update-manager')
          ];
          const activeManager =
            protocol?.context?.getStore?.() ??
            (protocol?.applications?.size === 1
              ? protocol.applications.values().next().value
              : undefined);
          if (typeof activeManager?.updateRemotes === 'function') {
            activeManager.updateRemotes(
              loadedChanges.map(item => ({
                name: item.name,
                entry: item.entry!,
                ...(item.moduleInfo ? { moduleInfo: item.moduleInfo } : {}),
              })),
              { defer: 'after-response', trigger: 'discovery-version-change' },
            );
          }
        } catch {
          // Best-effort deferred drain when outside a coordinated SSR owner.
        }
      }
    }
  };

  const registerMFModulesForLayers: ModuleActivator['registerMFModulesForLayers'] =
    (layers, target) => {
      const mergedLayerModuleInfo: GlobalModuleInfo = {};
      let hasLayerModuleInfo = false;
      for (const layer of layers) {
        if (layer.moduleInfo && typeof layer.moduleInfo === 'object') {
          Object.assign(mergedLayerModuleInfo, layer.moduleInfo);
          hasLayerModuleInfo = true;
        }
      }

      // Always detect cross-layer conflicting versions among addressed routes.
      const seenAcrossLayers = new Map<string, string>();
      for (const layer of layers) {
        for (const route of layer.routes) {
          if (!isResolvedRemoteRoute(route)) continue;
          const prev = seenAcrossLayers.get(route.moduleName);
          if (prev && prev !== route.versionOrUrl) {
            throw new DiscoveryError(
              `Conflicting versions for module "${route.moduleName}" across discovered layers ("${prev}" vs "${route.versionOrUrl}").`,
              {
                code: 'MODULE_CONFLICT',
                consumer: layer.consumer,
                mountId: layer.mountId,
                target,
              },
            );
          }
          seenAcrossLayers.set(route.moduleName, route.versionOrUrl);
        }
      }

      const routesToActivate: RemoteRoute[] = [];
      if (strategy === 'eager') {
        for (const layer of layers) {
          for (const route of layer.routes) {
            if (isResolvedRemoteRoute(route)) {
              routesToActivate.push(route);
            }
          }
        }
        activateRouteModules(
          routesToActivate,
          hasLayerModuleInfo ? mergedLayerModuleInfo : undefined,
          {
            consumer: layers[0]?.consumer ?? null,
            mountId: layers[0]?.mountId ?? 'root',
            target,
            registerFullModuleInfo: true,
          },
        );
        return;
      }

      // Progressive modes ('matched-then-idle' & 'on-demand'):
      // Register ONLY the currently matched resolved route(s); never eagerly
      // register hundreds of unvisited sibling apps or throw UNRESOLVED_VERSION
      // for unmatched siblings whose moduleInfo will be fetched lazily.
      for (const layer of layers) {
        if (isResolvedRemoteRoute(layer.matchedRoute)) {
          routesToActivate.push(layer.matchedRoute);
        }
      }

      if (routesToActivate.length > 0) {
        activateRouteModules(
          routesToActivate,
          hasLayerModuleInfo ? mergedLayerModuleInfo : undefined,
          {
            consumer: layers[0]?.consumer ?? null,
            mountId: layers[0]?.mountId ?? 'root',
            target,
            registerFullModuleInfo: false,
          },
        );
      }
    };

  return {
    activateRouteModules,
    registerMFModulesForLayers,
  };
}
