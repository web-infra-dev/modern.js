import {
  type ModuleFederation,
  helpers,
} from '@module-federation/enhanced/runtime';
import { DiscoveryError } from './errors';
import { isResolvedRemoteRoute, isUrlLike } from './match';
import type { StagedLayer } from './mountState';
import {
  findModuleInfoKey,
  mergeGlobalModuleInfo,
  selectModuleInfoSlice,
} from './snapshot';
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
  strictSid?: boolean;
  indexedModuleInfo: GlobalModuleInfo;
  resolveInstance: () => ModuleFederation | null | undefined;
}): ModuleActivator {
  const {
    strategy,
    strictSid = false,
    indexedModuleInfo,
    resolveInstance,
  } = options;
  const registeredModules = new Map<string, string>();

  const activateRouteModules: ModuleActivator['activateRouteModules'] = (
    routes,
    availableModuleInfo,
    context,
  ) => {
    const instance = resolveInstance();
    const mergedLookup: GlobalModuleInfo = availableModuleInfo
      ? mergeGlobalModuleInfo(
          mergeGlobalModuleInfo({}, indexedModuleInfo),
          availableModuleInfo,
        )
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
      if (
        strictSid &&
        prevRegistered &&
        prevRegistered !== route.versionOrUrl
      ) {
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

    type RemoteRegistration =
      { name: string; entry: string } | { name: string; version: string };
    const forceRemotes: RemoteRegistration[] = [];
    const newRemotes: RemoteRegistration[] = [];

    // Validate or prepare force-updates against already registered remotes on the active MF instance.
    const existingRemotes = instance?.options?.remotes || [];
    for (const candidate of candidates.values()) {
      const registered = instance
        ? existingRemotes.find(
            item =>
              item.name === candidate.name || item.alias === candidate.name,
          )
        : undefined;
      if (registered) {
        const entryConflict = Boolean(
          candidate.entry &&
          'entry' in registered &&
          registered.entry &&
          registered.entry !== candidate.entry,
        );
        const versionConflict = Boolean(
          candidate.version &&
          'version' in registered &&
          registered.version &&
          registered.version !== '*' &&
          registered.version !== candidate.version,
        );
        const modeConflict = Boolean(
          (candidate.entry && !('entry' in registered)) ||
          (candidate.version && !('version' in registered)),
        );

        if (strictSid) {
          if (entryConflict && 'entry' in registered) {
            throw new DiscoveryError(
              `Module "${candidate.name}" is already registered with entry "${registered.entry}" and conflicts with "${candidate.entry}".`,
              { code: 'MODULE_CONFLICT', target: context.target },
            );
          }
          if (versionConflict && 'version' in registered) {
            throw new DiscoveryError(
              `Module "${candidate.name}" is already registered with version "${registered.version}" and conflicts with "${candidate.version}".`,
              { code: 'MODULE_CONFLICT', target: context.target },
            );
          }
        }

        if (entryConflict || versionConflict || modeConflict) {
          if (candidate.entry) {
            forceRemotes.push({ name: candidate.name, entry: candidate.entry });
          } else if (candidate.version) {
            forceRemotes.push({
              name: candidate.name,
              version: candidate.version,
            });
          }
        }
      } else if (instance) {
        if (candidate.entry) {
          newRemotes.push({ name: candidate.name, entry: candidate.entry });
        } else if (candidate.version) {
          newRemotes.push({ name: candidate.name, version: candidate.version });
        }
      }
    }

    // Force-replace updated remotes BEFORE writing the new global snapshot because
    // runtime-core's `removeRemote` cleans up the previous snapshot & remotesInfo keys.
    if (instance && forceRemotes.length > 0) {
      instance.registerRemotes(forceRemotes, { force: true });
    }

    const rawSnapshotToAdd = context.registerFullModuleInfo
      ? availableModuleInfo
      : routes.length > 0
        ? selectModuleInfoSlice(mergedLookup, routes)
        : undefined;
    if (rawSnapshotToAdd && Object.keys(rawSnapshotToAdd).length > 0) {
      let existingGlobal: GlobalModuleInfo | undefined;
      try {
        existingGlobal = helpers.global.getGlobalSnapshot() as GlobalModuleInfo;
      } catch {
        // Ignore when global snapshot helper is unavailable in lightweight mocks.
      }
      const mergedForGlobal: GlobalModuleInfo = {};
      if (existingGlobal && typeof existingGlobal === 'object') {
        for (const key of Object.keys(rawSnapshotToAdd)) {
          if (existingGlobal[key]) {
            mergedForGlobal[key] = existingGlobal[key];
          }
        }
      }
      mergeGlobalModuleInfo(mergedForGlobal, rawSnapshotToAdd);
      helpers.global.addGlobalSnapshot(mergedForGlobal as any);
    }

    for (const candidate of candidates.values()) {
      registeredModules.set(candidate.name, candidate.rawVersionOrUrl);
      recordDynamicServiceRemote({
        name: candidate.name,
        ...(candidate.entry ? { entry: candidate.entry } : {}),
        ...(candidate.version ? { version: candidate.version } : {}),
      });
    }

    if (instance && newRemotes.length > 0) {
      instance.registerRemotes(newRemotes);
    }
  };

  const registerMFModulesForLayers: ModuleActivator['registerMFModulesForLayers'] =
    (layers, target) => {
      const mergedLayerModuleInfo: GlobalModuleInfo = {};
      let hasLayerModuleInfo = false;
      for (const layer of layers) {
        if (layer.moduleInfo && typeof layer.moduleInfo === 'object') {
          mergeGlobalModuleInfo(mergedLayerModuleInfo, layer.moduleInfo);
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
