import {
  helpers,
  type ModuleFederationRuntimePlugin,
} from '@module-federation/enhanced/runtime';
import { clientRemote } from '../../ssr-runtime/release';
import {
  DISCOVERY_DATA_SCRIPT_ID,
  SSR_SNAPSHOT_SCRIPT_ATTR,
  mergeConsumedSsrSnapshot,
} from '../../ssr-runtime/ssrHydrationSnapshot';

const MERGED_ATTR = 'data-modern-mf-merged';

let retainedSsrScriptModuleInfo: Record<string, Record<string, unknown>> | null =
  null;
let retainedDiscoveryModuleInfo: Record<string, Record<string, unknown>> | null =
  null;
let retainedDocumentRef: unknown = null;
let discoveryChecked = false;

function readDiscoveryHydratedModuleInfo():
  Record<string, unknown> | undefined {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return undefined;
  }
  const globalDiscovery = (window as unknown as Record<string, any>)[
    DISCOVERY_DATA_SCRIPT_ID
  ];
  if (
    globalDiscovery?.moduleInfo &&
    typeof globalDiscovery.moduleInfo === 'object'
  ) {
    return globalDiscovery.moduleInfo as Record<string, unknown>;
  }
  if (typeof document.getElementById === 'function') {
    const el = document.getElementById(DISCOVERY_DATA_SCRIPT_ID);
    if (el?.textContent) {
      try {
        const parsed = JSON.parse(el.textContent);
        if (parsed?.moduleInfo && typeof parsed.moduleInfo === 'object') {
          return parsed.moduleInfo as Record<string, unknown>;
        }
      } catch {
        // Ignore malformed discovery hydration tag.
      }
    }
  }
  return undefined;
}

/**
 * Synchronize server-consumed SSR `moduleInfo` slices from HTML into
 * `globalThis.__FEDERATION__.moduleInfo` with highest priority (`preserveExisting`),
 * while preserving all non-SSR client/incremental entries as backfill.
 */
export function syncConsumedSsrSnapshots(): void {
  if (typeof document === 'undefined') {
    return;
  }
  if (document !== retainedDocumentRef) {
    retainedDocumentRef = document;
    retainedSsrScriptModuleInfo = null;
    retainedDiscoveryModuleInfo = null;
    discoveryChecked = false;
  }

  let updated = false;

  if (!discoveryChecked) {
    const discoveryModuleInfo = readDiscoveryHydratedModuleInfo();
    if (discoveryModuleInfo) {
      discoveryChecked = true;
      retainedDiscoveryModuleInfo = mergeConsumedSsrSnapshot(
        discoveryModuleInfo,
        retainedDiscoveryModuleInfo ?? undefined,
      );
      updated = true;
    }
  }

  if (typeof document.querySelectorAll === 'function') {
    const scripts = Array.from(
      document.querySelectorAll(`script[${SSR_SNAPSHOT_SCRIPT_ATTR}]`),
    );
    for (const script of scripts) {
      if (script.hasAttribute(MERGED_ATTR)) {
        continue;
      }
      script.setAttribute(MERGED_ATTR, '1');
      const raw = script.textContent || '';
      if (!raw.trim()) {
        continue;
      }
      try {
        const parsed = JSON.parse(raw);
        const incoming =
          parsed?.moduleInfo && typeof parsed.moduleInfo === 'object'
            ? (parsed.moduleInfo as Record<string, unknown>)
            : parsed && typeof parsed === 'object'
              ? (parsed as Record<string, unknown>)
              : undefined;
        if (incoming) {
          retainedSsrScriptModuleInfo = mergeConsumedSsrSnapshot(
            incoming,
            retainedSsrScriptModuleInfo ?? undefined,
          );
          updated = true;
        }
      } catch {
        // Ignore malformed snapshot script tag.
      }
    }
  }

  // Always keep SSR-consumed snapshot scripts at strictly higher priority than
  // Discovery hydration payloads regardless of script parse/arrival order.
  const retainedSsrModuleInfo = retainedSsrScriptModuleInfo
    ? retainedDiscoveryModuleInfo
      ? mergeConsumedSsrSnapshot(
          retainedSsrScriptModuleInfo,
          retainedDiscoveryModuleInfo,
        )
      : retainedSsrScriptModuleInfo
    : retainedDiscoveryModuleInfo;

  if (
    !retainedSsrModuleInfo ||
    Object.keys(retainedSsrModuleInfo).length === 0
  ) {
    return;
  }

  const nativeGlobal = (helpers?.global?.nativeGlobal ?? globalThis) as Record<
    string,
    any
  >;
  const existingGlobal = (helpers?.global?.getGlobalSnapshot?.() ??
    nativeGlobal.__FEDERATION__?.moduleInfo) as
    Record<string, unknown> | undefined;
  const hasExisting = Boolean(
    existingGlobal && Object.keys(existingGlobal).length > 0,
  );

  if (!updated && !hasExisting) {
    return;
  }

  const merged = mergeConsumedSsrSnapshot(
    retainedSsrModuleInfo,
    existingGlobal,
  );
  if (nativeGlobal.__FEDERATION__) {
    nativeGlobal.__FEDERATION__.moduleInfo = merged;
  } else if (typeof helpers?.global?.addGlobalSnapshot === 'function') {
    helpers.global.addGlobalSnapshot(merged as any);
  } else {
    nativeGlobal.__FEDERATION__ = { moduleInfo: merged };
  }
}

/** Pin startup to the public release mapping & server-consumed snapshot embedded in this HTML response. */
export default function ssrRelease(): ModuleFederationRuntimePlugin {
  return {
    name: 'modern-ssr-client-release',
    beforeInit(args) {
      if (typeof document === 'undefined') return args;
      syncConsumedSsrSnapshots();
      if (typeof document.querySelectorAll !== 'function') return args;
      for (const script of Array.from(
        document.querySelectorAll('script[data-modern-mf-release]'),
      )) {
        const payload = JSON.parse(script.textContent || '{}');
        if (payload.name !== args.userOptions.name) continue;
        if (!Array.isArray(payload.remotes))
          throw new Error('Invalid MF SSR client release');
        const configured = args.userOptions.remotes || [];
        const targets = payload.remotes
          .map(clientRemote)
          .map((remote: { name: string }) => {
            const existing = configured.find(
              item => item.name === remote.name || item.alias === remote.name,
            );
            return {
              ...existing,
              ...remote,
              name: existing?.name || remote.name,
              alias: existing?.alias,
            };
          });
        const names = new Set(
          targets.map((remote: { name: string }) => remote.name),
        );
        args.userOptions.remotes = [
          ...configured.filter(remote => !names.has(remote.name)),
          ...targets.map((remote: { name: string }) => ({
            ...configured.find(item => item.name === remote.name),
            ...remote,
          })),
        ];
        return args;
      }
      return args;
    },
    beforeRequest(args) {
      if (typeof document !== 'undefined') {
        syncConsumedSsrSnapshots();
      }
      return args;
    },
    beforeLoadRemoteSnapshot() {
      if (typeof document !== 'undefined') {
        syncConsumedSsrSnapshots();
      }
    },
    beforePreloadRemote() {
      if (typeof document !== 'undefined') {
        syncConsumedSsrSnapshots();
      }
    },
    beforeLoadRemote() {
      if (typeof document !== 'undefined') {
        syncConsumedSsrSnapshots();
      }
    },
  };
}
