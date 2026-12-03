import { getInstance, helpers } from '@module-federation/enhanced/runtime';
import type {
  GlobalModuleInfo,
  RemoteRoute,
  SnapshotExpiredEvent,
} from '@modern-js/runtime/mf';

const EXPIRED_POLICY_KEY = 'mf-lab-apps-expired-policy';

export interface TelemetryBundledSnapshot {
  consumer: string;
  routes: RemoteRoute[];
  moduleInfo: GlobalModuleInfo;
}

export interface TelemetryMountState {
  bundledChildren?: Record<string, TelemetryBundledSnapshot>;
}

export interface ClientTraceEntry {
  id: string;
  time: string;
  env: 'browser' | 'ssr';
  pathname: string;
  basename: string;
  mountId: string;
  consumer: string;
  source: string;
  deliveryMode: string;
  pathClipped: boolean;
  fetchKind: 'http' | 'bundled-memory' | 'fixed-memory' | 'root-cache';
  sid?: string;
  durationMs: number;
  routes: string[];
  moduleInfoKeys: string[];
  error?: string;
}

export interface GlobalModuleEntryView {
  key: string;
  moduleName: string;
  version?: string;
  buildVersion?: string;
  remoteEntry?: string;
  remotesInfo?: Record<string, { matchedVersion?: string }>;
  exposes?: string[];
}

export interface BundledChildPreview {
  parentKey: string;
  consumer: string;
  routes: Array<{ route: string; moduleName: string; expose: string }>;
  moduleInfoKeys: string[];
}

export interface ClientRuntimeTelemetry {
  hydratedFromSSR: boolean;
  expiredEvent?: {
    message: string;
    source?: string;
    expectedSid?: string;
    receivedSid?: string;
    action: 'reload' | 'defer';
    time: string;
  };
  acceptedSids: Record<string, string>;
  registeredRemotes: Array<{ name: string; entry?: string; version?: string }>;
  globalSnapshotKeys: string[];
  globalModuleInfo: GlobalModuleEntryView[];
  bundledChildren: BundledChildPreview[];
  traces: ClientTraceEntry[];
}

interface TelemetryStateProvider {
  getAcceptedSids(): Record<string, string>;
  getCommittedMounts(): Iterable<TelemetryMountState>;
}

const traces: ClientTraceEntry[] = [];
const traceListeners = new Set<() => void>();
let stateProvider: TelemetryStateProvider | undefined;
let hydratedFromSSR = false;
let lastExpiredEvent: ClientRuntimeTelemetry['expiredEvent'];
let forceNextNetworkFetch = false;

export function registerTelemetryStateProvider(
  provider: TelemetryStateProvider,
): void {
  stateProvider = provider;
}

export function markHydratedFromSSR(): void {
  hydratedFromSSR = true;
}

export function markForceNetworkReload(): void {
  forceNextNetworkFetch = true;
}

export function consumeForceNetworkReload(): boolean {
  const pending = forceNextNetworkFetch;
  forceNextNetworkFetch = false;
  return pending;
}

export function isForceNetworkReloadPending(): boolean {
  return forceNextNetworkFetch;
}

export function resetServerTraces(): void {
  traces.length = 0;
}

export function getSsrTracesSnapshot(): ClientTraceEntry[] {
  return traces.slice(0, 10);
}

export function restoreSsrTraces(ssrTraces: unknown): void {
  if (Array.isArray(ssrTraces)) {
    traces.splice(0, traces.length, ...(ssrTraces as ClientTraceEntry[]));
  }
}

export function clearClientTraces(): void {
  traces.length = 0;
  lastExpiredEvent = undefined;
  emitTelemetry();
}

export function getExpiredPolicy(): 'reload' | 'defer' {
  if (typeof window === 'undefined') return 'reload';
  try {
    return window.sessionStorage.getItem(EXPIRED_POLICY_KEY) === 'defer'
      ? 'defer'
      : 'reload';
  } catch {
    return 'reload';
  }
}

export function setExpiredPolicy(policy: 'reload' | 'defer'): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.setItem(EXPIRED_POLICY_KEY, policy);
  } catch {
    // ignore storage errors
  }
}

export function recordExpiredEvent(
  event: SnapshotExpiredEvent,
  action: 'reload' | 'defer',
): void {
  lastExpiredEvent = {
    message: event.error.message,
    source: event.source,
    expectedSid: event.expectedSid,
    receivedSid: event.receivedSid,
    action,
    time: new Date().toISOString(),
  };
  emitTelemetry();
}

export function recordDiscoveryTrace(
  entry: Omit<ClientTraceEntry, 'id' | 'time' | 'env'>,
): void {
  traces.unshift({
    id: `t-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    time: new Date().toISOString(),
    env: typeof window !== 'undefined' ? 'browser' : 'ssr',
    ...entry,
  });
  if (traces.length > 60) traces.length = 60;
  emitTelemetry();
}

export function subscribeTelemetry(listener: () => void): () => void {
  traceListeners.add(listener);
  return () => {
    traceListeners.delete(listener);
  };
}

export function getClientTelemetry(): ClientRuntimeTelemetry {
  const instance = getInstance();
  const registeredRemotes = (instance?.options?.remotes || []).map(remote => ({
    name: remote.name,
    ...('entry' in remote && remote.entry ? { entry: remote.entry } : {}),
    ...('version' in remote && remote.version
      ? { version: remote.version }
      : {}),
  }));

  let globalSnapshotKeys: string[] = [];
  const globalModuleInfo: GlobalModuleEntryView[] = [];
  try {
    const rawGlobal = (helpers.global.getGlobalSnapshot() || {}) as Record<
      string,
      Record<string, unknown> | undefined
    >;
    globalSnapshotKeys = Object.keys(rawGlobal);
    for (const [key, entry] of Object.entries(rawGlobal)) {
      if (!entry || typeof entry !== 'object') continue;
      const colonIdx = key.indexOf(':');
      const moduleName = colonIdx > 0 ? key.slice(0, colonIdx) : key;
      const rawModules = Array.isArray(entry.modules)
        ? (entry.modules as Array<{ modulePath?: string; moduleName?: string }>)
        : [];
      const exposes = rawModules
        .map(m => m.modulePath || m.moduleName || '')
        .filter(Boolean);
      globalModuleInfo.push({
        key,
        moduleName,
        version: typeof entry.version === 'string' ? entry.version : undefined,
        buildVersion:
          typeof entry.buildVersion === 'string'
            ? entry.buildVersion
            : undefined,
        remoteEntry:
          typeof entry.remoteEntry === 'string' ? entry.remoteEntry : undefined,
        remotesInfo:
          entry.remotesInfo && typeof entry.remotesInfo === 'object'
            ? (entry.remotesInfo as Record<string, { matchedVersion?: string }>)
            : undefined,
        ...(exposes.length ? { exposes } : {}),
      });
    }
  } catch {
    globalSnapshotKeys = [];
  }

  const bundledChildren: BundledChildPreview[] = [];
  if (stateProvider) {
    for (const record of stateProvider.getCommittedMounts()) {
      for (const [parentKey, snap] of Object.entries(
        record.bundledChildren || {},
      )) {
        bundledChildren.push({
          parentKey,
          consumer: snap.consumer,
          routes: (snap.routes || []).map(r => ({
            route: r.route,
            moduleName: r.moduleName,
            expose: r.expose,
          })),
          moduleInfoKeys: Object.keys(snap.moduleInfo || {}),
        });
      }
    }
  }

  return {
    hydratedFromSSR,
    expiredEvent: lastExpiredEvent,
    acceptedSids: stateProvider?.getAcceptedSids() ?? {},
    registeredRemotes,
    globalSnapshotKeys,
    globalModuleInfo,
    bundledChildren,
    traces: [...traces],
  };
}

export function emitTelemetry(): void {
  if (typeof window === 'undefined') return;
  const snapshot = getClientTelemetry();
  (window as unknown as Record<string, unknown>).__MF_LAB_APPS_TRACE__ =
    snapshot;
  for (const listener of traceListeners) {
    try {
      listener();
    } catch {
      // ignore listener errors
    }
  }
  try {
    if (window.parent && window.parent !== window) {
      window.parent.postMessage(
        {
          type: 'mf-lab-apps-trace',
          pathname: window.location.pathname,
          search: window.location.search,
          telemetry: snapshot,
        },
        '*',
      );
    }
  } catch {
    // ignore cross-origin postMessage errors
  }
}
