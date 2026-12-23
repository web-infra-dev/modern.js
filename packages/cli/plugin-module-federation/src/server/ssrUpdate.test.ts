import { describe, expect, it } from '@rstest/core';
import { createInstance } from '@module-federation/enhanced/runtime';
import nodeRuntimePlugin from '@module-federation/node/runtimePlugin';
import type { GlobalModuleInfo, ProviderModuleInfo } from '@module-federation/sdk';
import ssrOwnership from '../cli/mfRuntimePlugins/ssr-ownership';
import { createSSRUpdateAdapter } from './ssrUpdate';
import { createSSRUpdateServerPlugin } from './ssrUpdateServer';
import {
  createSSRUpdateOwner,
  getSSRUpdateOwner,
  releaseSSRUpdateOwner,
  runWithSSRRemoteLoad,
  runWithSSRUpdateOwner,
  runtimeOwnerKey,
} from './ssrUpdateOwner';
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

function makeMockHost(name: string, remotes: any[] = []) {
  const host: any = {
    name,
    options: {
      name,
      id: `${name}:1`,
      remotes,
    },
    moduleCache: new Map(),
    shareScopeMap: {},
    loadRemote: async () => ({}),
    registerRemotes: () => {},
    [Symbol.for('modern-js.mf.ssr.consumption')]: {
      context: { run: (_t: unknown, fn: () => unknown) => fn() },
    },
    [Symbol.for('module-federation.node.lifecycle')]: { closed: false },
  };
  return host;
}

describe('ssrUpdate unified controller & multi-tenant isolation', () => {
  it('tracks deferred GlobalModuleInfo updates in status(), supports snapshot mode, and isolates sibling tenant candidates', async () => {
    const snapA = makeProviderSnapshot('v-A', 'http://cdn.test/a');
    const snapB1 = makeProviderSnapshot('v-B1', 'http://cdn.test/b1');
    const snapB2 = makeProviderSnapshot('v-B2', 'http://cdn.test/b2');

    const tenantA = createSSRUpdateAdapter({
      name: 'host_a',
      logger: false,
      remotes: [
        {
          name: 'cart',
          entry: 'http://cdn.test/a/mf-manifest.json',
          moduleInfo: snapA,
        },
      ],
    });
    const tenantB = createSSRUpdateAdapter({
      name: 'host_b',
      logger: false,
      remotes: [
        {
          name: 'cart',
          entry: 'http://cdn.test/b1/mf-manifest.json',
          moduleInfo: snapB1,
        },
      ],
    });
    const hostA = makeMockHost('host_a', [
      { name: 'cart', entry: 'http://cdn.test/a/mf-manifest.json' },
    ]);
    const hostB = makeMockHost('host_b', [
      { name: 'cart', entry: 'http://cdn.test/b1/mf-manifest.json' },
    ]);
    tenantA.owner.instances.add(hostA);
    tenantB.owner.instances.add(hostB);

    let deferredDone: Promise<unknown> | undefined;
    const appA = {
      status: { phase: 'serving', generation: 1 },
      update: async (fn: () => Promise<void>) => {
        await fn();
        return 2;
      },
      defer<T>(op: () => Promise<T>) {
        return {
          completed: Promise.resolve().then(() => op()),
        };
      },
    };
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
      update: async (fn: () => Promise<void>) => {
        await fn();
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

    runDeferred();
    const result: any = await deferredDone;
    expect(result).toMatchObject({
      changed: true,
      mode: 'snapshot',
      generation: 1,
    });
    expect(tenantB.status(appB as any)).toMatchObject({
      operationId: receipt.operationId,
      phase: 'applied',
    });

    // Tenant A's 'cart' candidate remains v-A, Tenant B's 'cart' candidate is v-B2 ([A, B], NOT [A, A] or [B2, B2])
    expect(
      getSSRUpdateRegistration(tenantA.owner.id, 'cart')?.moduleInfo
        ?.buildVersion,
    ).toBe('v-A');
    expect(
      getSSRUpdateRegistration(tenantB.owner.id, 'cart')?.moduleInfo
        ?.buildVersion,
    ).toBe('v-B2');

    releaseSSRUpdateOwner(tenantA.owner);
    releaseSSRUpdateOwner(tenantB.owner);
  });

  it('binds only the host root MF instance as root, inherits cross-generation registrations, and excludes remote/service containers', () => {
    const owner = createSSRUpdateOwner('host_app');
    owner.registrations = [
      { name: 'dynamic_remote', entry: 'http://cdn.test/v2/mf-manifest.json' },
    ];
    try {
      const hostPlugin = ssrOwnership();
      const hostInstance: any = {
        name: 'host_app',
        options: { name: 'host_app', remotes: [] },
        moduleCache: new Map(),
        shareScopeMap: {},
        loadRemote: async () => ({}),
        registerRemotes: () => {},
        [Symbol.for('module-federation.node.lifecycle')]: { closed: false },
      };
      hostPlugin.apply!(hostInstance);
      const hostArgs = runWithSSRUpdateOwner(owner, () =>
        hostPlugin.beforeInit!({
          origin: hostInstance,
          options: hostInstance.options,
          userOptions: { name: 'host_app', remotes: [] },
          shareInfo: {},
        } as any),
      );
      expect(owner.instances.has(hostInstance)).toBe(true);
      expect(hostInstance[runtimeOwnerKey]).toBe(owner);
      expect(hostArgs.userOptions.remotes).toEqual([
        {
          name: 'dynamic_remote',
          entry: 'http://cdn.test/v2/mf-manifest.json',
        },
      ]);

      // A remote producer container initialized inside the host's context is not a root
      const remotePlugin = ssrOwnership();
      const remoteInstance: any = {
        name: 'remote_producer',
        options: { name: 'remote_producer', remotes: [] },
        moduleCache: new Map(),
        shareScopeMap: {},
        loadRemote: async () => ({}),
        registerRemotes: () => {},
        [Symbol.for('module-federation.node.lifecycle')]: { closed: false },
      };
      remotePlugin.apply!(remoteInstance);
      const remoteArgs = runWithSSRUpdateOwner(owner, () =>
        remotePlugin.beforeInit!({
          origin: remoteInstance,
          options: remoteInstance.options,
          userOptions: { name: 'remote_producer', remotes: [] },
          shareInfo: {},
        } as any),
      );
      expect(owner.instances.has(remoteInstance)).toBe(false);
      expect(remoteInstance[runtimeOwnerKey]).toBe(owner);
      expect(remoteArgs.userOptions.remotes).toEqual([]);

      // Even a same-name container loaded via remote load (e.g. Service App producer loading its own remoteEntry) is not a root
      const selfRemotePlugin = ssrOwnership();
      const selfRemoteInstance: any = {
        name: 'host_app',
        options: { name: 'host_app', remotes: [] },
        moduleCache: new Map(),
        shareScopeMap: {},
        loadRemote: async () => ({}),
        registerRemotes: () => {},
        [Symbol.for('module-federation.node.lifecycle')]: { closed: false },
      };
      selfRemotePlugin.apply!(selfRemoteInstance);
      const selfRemoteArgs = runWithSSRUpdateOwner(owner, () =>
        runWithSSRRemoteLoad(() =>
          selfRemotePlugin.beforeInit!({
            origin: selfRemoteInstance,
            options: selfRemoteInstance.options,
            userOptions: { name: 'host_app', remotes: [] },
            shareInfo: {},
          } as any),
        ),
      );
      expect(owner.instances.has(selfRemoteInstance)).toBe(false);
      expect(selfRemoteInstance[runtimeOwnerKey]).toBe(owner);
      expect(selfRemoteArgs.userOptions.remotes).toEqual([]);
    } finally {
      releaseSSRUpdateOwner(owner);
    }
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

  it('merges cross-generation registrations across all host root instances on dispose', async () => {
    const adapter = createSSRUpdateAdapter({
      name: 'multi_entry_host',
      logger: false,
    });
    const staticRemote = {
      name: 'static_remote',
      entry: 'http://cdn.test/static/v1/mf-manifest.json',
    };
    const dynamicRemote = {
      name: 'dynamic_remote',
      entry: 'http://cdn.test/dynamic/v1/mf-manifest.json',
    };
    try {
      const host1 = adapter.run(() =>
        createInstance({
          name: 'multi_entry_host',
          remotes: [{ ...staticRemote }],
          plugins: [nodeRuntimePlugin(), ssrOwnership()],
        }),
      );
      const host2 = adapter.run(() =>
        createInstance({
          name: 'multi_entry_host',
          remotes: [{ ...staticRemote }],
          plugins: [nodeRuntimePlugin(), ssrOwnership()],
        }),
      );
      expect(adapter.owner.instances.has(host1)).toBe(true);
      expect(adapter.owner.instances.has(host2)).toBe(true);

      // Register a dynamic remote only on the second root instance (hosts[1])
      host2.registerRemotes([{ ...dynamicRemote }]);

      await adapter.dispose({ preserveRemotes: true });
      expect(adapter.owner.instances.size).toBe(0);
      expect(adapter.owner.registrations).toEqual([
        expect.objectContaining(staticRemote),
        expect.objectContaining(dynamicRemote),
      ]);

      // Next-generation root instance inherits both static and dynamic remotes
      const nextHost = adapter.run(() =>
        createInstance({
          name: 'multi_entry_host',
          remotes: [{ ...staticRemote }],
          plugins: [nodeRuntimePlugin(), ssrOwnership()],
        }),
      );
      expect(adapter.owner.instances.has(nextHost)).toBe(true);
      expect(nextHost.options.remotes).toEqual([
        expect.objectContaining(staticRemote),
        expect.objectContaining(dynamicRemote),
      ]);
    } finally {
      await adapter.dispose({ preserveRemotes: false });
    }
  });
});
