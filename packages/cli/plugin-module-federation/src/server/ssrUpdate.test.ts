import { describe, expect, it } from '@rstest/core';
import type { GlobalModuleInfo, ProviderModuleInfo } from '@module-federation/sdk';
import { createSSRUpdateAdapter } from './ssrUpdate';
import { createSSRUpdateServerPlugin } from './ssrUpdateServer';
import { getSSRUpdateOwner } from './ssrUpdateOwner';
import { getSSRUpdateRegistration } from './ssrUpdateCandidates';
import { createMFSSRLogger } from './ssrLogger';

function makeProviderSnapshot(
  version: string,
  entryUrl: string,
): ProviderModuleInfo {
  return {
    version,
    buildVersion: version,
    globalName: 'cart',
    remoteEntry: `${entryUrl}/remoteEntry.js`,
    remoteEntryType: 'commonjs-module',
    ssrRemoteEntry: `${entryUrl}/ssrRemoteEntry.js`,
    ssrRemoteEntryType: 'commonjs-module',
    publicPath: `${entryUrl}/`,
    ssrPublicPath: `${entryUrl}/bundles/`,
    modules: [
      {
        moduleName: 'Cart',
        modulePath: './Cart',
        assets: {
          js: { sync: ['cart.js'], async: [] },
          css: { sync: [], async: [] },
        },
      },
    ],
    shared: [],
  } as unknown as ProviderModuleInfo;
}

describe('ssrUpdate unified controller & multi-tenant isolation', () => {
  it('tracks deferred GlobalModuleInfo updates in status() and isolates sibling tenant candidates', async () => {
    const snapA = makeProviderSnapshot('v-A', 'http://cdn.test/a');
    const snapB1 = makeProviderSnapshot('v-B1', 'http://cdn.test/b1');
    const snapB2 = makeProviderSnapshot('v-B2', 'http://cdn.test/b2');

    const makeMockHost = (name: string, entry: string) => {
      const host: any = {
        name,
        options: {
          name,
          id: `${name}:1`,
          remotes: [{ name: 'cart', entry }],
        },
        moduleCache: new Map(),
        shareScopeMap: {},
        [Symbol.for('modern-js.mf.ssr.consumption')]: {
          dynamic: false,
          selective: false,
          context: { run: (_t: unknown, fn: () => unknown) => fn() },
        },
        [Symbol.for('module-federation.node.lifecycle')]: { closed: false },
      };
      return host;
    };

    const tenantA = createSSRUpdateAdapter({
      name: 'host_a',
      entries: ['main'],
      logger: false,
      remotes: [{ name: 'cart', entry: 'http://cdn.test/a/mf-manifest.json', moduleInfo: snapA }],
    });
    const tenantB = createSSRUpdateAdapter({
      name: 'host_b',
      entries: ['main'],
      logger: false,
      remotes: [{ name: 'cart', entry: 'http://cdn.test/b1/mf-manifest.json', moduleInfo: snapB1 }],
    });
    const hostA = makeMockHost('host_a', 'http://cdn.test/a/mf-manifest.json');
    const hostB = makeMockHost('host_b', 'http://cdn.test/b1/mf-manifest.json');
    tenantA.owner.instances.add(hostA);
    tenantB.owner.instances.add(hostB);

    let scheduledFn: (() => Promise<unknown>) | undefined;
    let deferredDone: Promise<unknown> | undefined;
    const makeApp = () => ({
      status: { phase: 'serving', generation: 1 },
      update: async (fn: (entries?: readonly string[]) => Promise<void>) => {
        await fn(undefined);
        return 2;
      },
      defer<T>(op: () => Promise<T>) {
        scheduledFn = op;
        return {
          completed: new Promise<T>((resolve, reject) => {
            deferredDone = Promise.resolve().then(() => op()).then(resolve, reject);
          }),
        };
      },
    });
    const appA = makeApp();
    await tenantA.updateRemotes(appA as any, {
      'cart:http://cdn.test/a/mf-manifest.json': snapA,
    } as GlobalModuleInfo);

    // Defer update on Tenant B with manual gate so we inspect scheduled status()
    let runDeferred!: () => void;
    const gate = new Promise<void>(r => {
      runDeferred = r;
    });
    const appB = {
      status: { phase: 'serving', generation: 1 },
      update: async (fn: (entries?: readonly string[]) => Promise<void>) => {
        await fn(undefined);
        return 2;
      },
      defer<T>(op: () => Promise<T>) {
        const completed = gate.then(() => op());
        deferredDone = completed;
        return { completed };
      },
    };

    const receipt = tenantB.updateRemotes(
      appB as any,
      { 'cart:http://cdn.test/b2/mf-manifest.json': snapB2 } as GlobalModuleInfo,
      { defer: 'after-response' },
    );
    expect(receipt.phase).toBe('scheduled');
    expect(receipt.operationId).toContain('global:');
    expect(tenantB.status(appB as any)).toMatchObject({
      operationId: receipt.operationId,
      phase: 'scheduled',
    });
    void scheduledFn;

    runDeferred();
    await deferredDone;
    expect(tenantB.status(appB as any)).toMatchObject({
      operationId: receipt.operationId,
      phase: 'applied',
    });

    // Tenant A's 'cart' candidate remains v-A, Tenant B's 'cart' candidate is v-B2 ([A, B], NOT [A, A] or [B2, B2])
    expect(getSSRUpdateRegistration(tenantA.owner.id, 'cart')?.moduleInfo?.buildVersion).toBe('v-A');
    expect(getSSRUpdateRegistration(tenantB.owner.id, 'cart')?.moduleInfo?.buildVersion).toBe('v-B2');
  });

  it('releases SSRUpdateOwner from global registry when server closes before onReady', async () => {
    const plugin = createSSRUpdateServerPlugin({
      name: 'early_close_host',
      logger: false,
    });
    const serverContext: any = {
      dev: false,
      routes: [{ isSSR: true, entryName: 'main' }],
      onServerClose: [],
    };
    let onPrepareFn!: () => void;
    plugin.setup!({
      onPrepare(fn: () => void) {
        onPrepareFn = fn;
      },
      getServerContext: () => serverContext,
      updateServerContext(patch: Record<string, unknown>) {
        Object.assign(serverContext, patch);
      },
    } as any);
    onPrepareFn();
    const ownerId = serverContext.ssrUpdateOwnerId;
    expect(typeof ownerId).toBe('string');
    expect(getSSRUpdateOwner(ownerId)).toBeDefined();

    for (const closeHook of serverContext.onServerClose) {
      await closeHook();
    }
    expect(getSSRUpdateOwner(ownerId)).toBeUndefined();
  });

  it('suppresses repeated warnings within window in timerless logger', () => {
    const warns: string[] = [];
    const log = createMFSSRLogger({
      app: 'demo',
      mode: 'prod',
      logger: { warn: msg => warns.push(String(msg)) },
    });
    const info = {
      path: '/mf-manifest.json',
      reason: 'wait-timeout' as const,
      buildReady: false,
      waitHeader: true,
    };
    log.manifest503(info);
    log.manifest503(info);
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain('[MF SSR] Manifest 503');
    log.dispose();
  });
});
