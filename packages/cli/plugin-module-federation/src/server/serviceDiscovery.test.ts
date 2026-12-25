import { afterEach, beforeEach, expect, it, rs } from '@rstest/core';
import {
  createInstance,
  helpers,
  type ModuleFederation,
  type ModuleFederationRuntimePlugin,
} from '@module-federation/enhanced/runtime';
import { getNodeInstanceLifecycle } from '@module-federation/node/lifecycle';
import { createBridgeServiceIngressMiddleware } from './service';

const scopes: ReturnType<typeof createBridgeServiceIngressMiddleware>[] = [];
const providers: ModuleFederation[] = [];
beforeEach(() => {
  rs.spyOn(globalThis, 'fetch').mockImplementation(
    async () =>
      new Response(JSON.stringify({ error: 'Version conflict' }), {
        status: 409,
        headers: { 'content-type': 'application/json' },
      }),
  );
});
afterEach(async () => {
  rs.restoreAllMocks();
  for (const ingress of scopes.splice(0)) await ingress.dispose();
  const instances = helpers.global.Global.__FEDERATION__.__INSTANCES__;
  for (const provider of providers.splice(0)) {
    const index = instances.indexOf(provider);
    if (index !== -1) instances.splice(index, 1);
    const shares = helpers.share.getGlobalShareScope();
    for (const [id, scope] of Object.entries(shares))
      if (scope === provider.shareScopeMap) delete shares[id];
  }
});

function invoke(
  ingress: ReturnType<typeof createBridgeServiceIngressMiddleware>,
) {
  return ingress(
    {
      get: () => undefined,
      req: {
        raw: new Request('https://host.test/_modern/mf/service/catalog%2FApp', {
          method: 'POST',
          headers: { origin: 'https://host.test' },
          body: JSON.stringify({
            protocol: 'module-federation/bridge-ssr/producer/v1',
            buildVersion: 'old-browser',
            request: {
              moduleName: 'catalog/App',
              instanceId: 'app',
              identifierPrefix: 'app-',
              basename: '/',
              url: 'https://host.test/',
              props: {},
            },
          }),
        }),
      },
    },
    async () => {},
  );
}
function snapshotPlugin(
  name: string,
  hooks: Partial<ModuleFederationRuntimePlugin> = {},
): ModuleFederationRuntimePlugin {
  return {
    name,
    loadSnapshot(args) {
      return {
        ...args,
        remoteSnapshot: {
          version: 'https://producer.test/manifest.json',
          buildVersion: 'current',
          remoteEntry: 'entry.js',
          ssrRemoteEntry: 'node.js',
          remotesInfo: {},
          serviceBaseUrl: 'https://producer.test/',
          modules: [
            {
              moduleName: 'App',
              modulePath: './App',
              render: 'bridge',
              servicePath: 'render',
              assets: {
                js: { sync: [], async: [] },
                css: { sync: [], async: [] },
              },
            },
          ],
        },
      };
    },
    ...hooks,
  };
}
function ingress(plugins: () => Promise<ModuleFederationRuntimePlugin[]>) {
  const middleware = createBridgeServiceIngressMiddleware(
    {},
    {
      name: 'discovery-consumer',
      remotes: [
        { name: 'catalog', entry: 'https://producer.test/manifest.json' },
      ],
      plugins,
    },
  );
  scopes.push(middleware);
  return middleware;
}

it('releases discovery plugins and local metadata without retiring an existing producer', async () => {
  const provider = createInstance({ name: 'catalog', id: 'catalog:current' });
  providers.push(provider);
  const clearContainer = rs.fn();
  const container = { get: rs.fn() };
  const clearers: WeakMap<object, (preserveShared: boolean) => boolean> = ((
    globalThis as any
  )[Symbol.for('module-federation.clear-cache.containers')] ||= new WeakMap());
  clearers.set(container.get, clearContainer);
  (globalThis as any).discoveryCatalogContainer = container;
  let discovery: ModuleFederation | undefined;
  const disposed = rs.fn();
  const plugins = [
    snapshotPlugin('discovery-lifetime', {
      apply(instance) {
        discovery = instance;
      },
      dispose(args) {
        disposed(args.origin);
      },
    }),
  ];
  const middleware = ingress(async () => plugins);
  try {
    expect((await invoke(middleware))?.status).toBe(409);
    expect(discovery!.moduleCache.size).toBe(1);
    expect(getNodeInstanceLifecycle(discovery!)).toBeUndefined();
    const ownedShareScope = discovery!.shareScopeMap;
    expect(Object.values(helpers.share.getGlobalShareScope())).toContain(
      ownedShareScope,
    );
    expect(helpers.global.getGlobalSnapshot()[discovery!.name]).toBeDefined();
    await middleware.dispose();
    expect(Object.values(helpers.share.getGlobalShareScope())).not.toContain(
      ownedShareScope,
    );
    expect(Object.values(helpers.share.getGlobalShareScope())).toContain(
      provider.shareScopeMap,
    );
    expect(helpers.global.getGlobalSnapshot()[discovery!.name]).toBeUndefined();
    expect(disposed).toHaveBeenCalledExactlyOnceWith(discovery);
    expect(discovery!.moduleCache.size).toBe(0);
    expect(helpers.global.Global.__FEDERATION__.__INSTANCES__).toContain(
      provider,
    );
    expect(clearContainer).not.toHaveBeenCalled();
    expect((globalThis as any).discoveryCatalogContainer).toBe(container);
  } finally {
    delete (globalThis as any).discoveryCatalogContainer;
  }
});

it('waits for in-flight discovery before releasing a replaced plugin scope', async () => {
  let unblock!: () => void;
  const blocked = new Promise<void>(resolve => {
    unblock = resolve;
  });
  let entered!: () => void;
  const started = new Promise<void>(resolve => {
    entered = resolve;
  });
  const firstDisposed = rs.fn();
  const secondDisposed = rs.fn();
  const secondApplied = rs.fn();
  const first = snapshotPlugin('discovery-first', {
    async loadSnapshot(args) {
      entered();
      await blocked;
      return snapshotPlugin('snapshot').loadSnapshot!(args);
    },
    dispose: firstDisposed,
  });
  let plugins = [first];
  const middleware = ingress(async () => plugins);
  const oldRequest = invoke(middleware);
  await started;
  plugins = [
    snapshotPlugin('discovery-second', {
      apply: secondApplied,
      dispose: secondDisposed,
    }),
  ];
  const newRequest = invoke(middleware);
  await Promise.resolve();
  await Promise.resolve();
  expect(firstDisposed).not.toHaveBeenCalled();
  expect(secondApplied).not.toHaveBeenCalled();
  unblock();
  expect((await oldRequest)?.status).toBe(409);
  expect((await newRequest)?.status).toBe(409);
  expect(firstDisposed).toHaveBeenCalledTimes(1);
  expect(secondApplied).toHaveBeenCalledTimes(1);
  await middleware.dispose();
  expect(firstDisposed).toHaveBeenCalledTimes(1);
  expect(secondDisposed).toHaveBeenCalledTimes(1);
});

it('keeps a failed discovery cleanup reachable for retry and notifies every plugin', async () => {
  let fail = true;
  const first = rs.fn(() => {
    if (fail) throw new Error('cleanup failed');
  });
  const second = rs.fn();
  const plugins = [
    snapshotPlugin('cleanup-first', { dispose: first }),
    { name: 'cleanup-second', dispose: second },
  ];
  const middleware = ingress(async () => plugins);
  expect((await invoke(middleware))?.status).toBe(409);
  await expect(middleware.dispose()).rejects.toThrow();
  expect(second).toHaveBeenCalledTimes(1);
  fail = false;
  await middleware.dispose();
  expect(first).toHaveBeenCalledTimes(2);
  expect(second).toHaveBeenCalledTimes(2);
});

it('detaches hung discovery after timeout (504) or client abort so dispose and hot-reload complete immediately with 200', async () => {
  const ndjsonResponse = (label: string) =>
    new Response(
      [
        JSON.stringify({
          type: 'meta',
          protocol: 'module-federation/bridge-ssr/producer/v1',
          buildVersion: label,
          identifierPrefix: 'app-',
          hydration: 'progressive',
        }),
        JSON.stringify({ type: 'html', html: `<div>${label}</div>` }),
        JSON.stringify({ type: 'ready', snapshot: {} }),
        JSON.stringify({ type: 'done' }),
      ].join('\n') + '\n',
      {
        status: 200,
        headers: { 'content-type': 'application/x-ndjson' },
      },
    );

  rs.spyOn(globalThis, 'fetch').mockImplementation(async () =>
    ndjsonResponse('reloaded-ok'),
  );

  const invokeWithSignal = (
    middleware: ReturnType<typeof createBridgeServiceIngressMiddleware>,
    signal?: AbortSignal,
  ) =>
    middleware(
      {
        get: () => undefined,
        req: {
          raw: new Request(
            'https://host.test/_modern/mf/service/catalog%2FApp',
            {
              method: 'POST',
              headers: { origin: 'https://host.test' },
              signal,
              body: JSON.stringify({
                protocol: 'module-federation/bridge-ssr/producer/v1',
                buildVersion: 'v1',
                request: {
                  moduleName: 'catalog/App',
                  instanceId: 'app',
                  identifierPrefix: 'app-',
                  basename: '/',
                  url: 'https://host.test/',
                  props: {},
                },
              }),
            },
          ),
        },
      },
      async () => {},
    );

  // 1. Hung loadSnapshot times out with 504 -> dispose() and subsequent hot-reload succeed immediately without unblocking the hung hook.
  let enteredTimeoutHook!: () => void;
  const timeoutHookStarted = new Promise<void>(resolve => {
    enteredTimeoutHook = resolve;
  });
  let activePlugins: ModuleFederationRuntimePlugin[] = [
    {
      name: 'hung-timeout-discovery',
      loadSnapshot() {
        enteredTimeoutHook();
        return new Promise<never>(() => {});
      },
    },
  ];
  const timeoutMiddleware = createBridgeServiceIngressMiddleware(
    {},
    {
      name: 'discovery-timeout-hot-reload',
      timeoutMs: 25,
      remotes: [
        { name: 'catalog', entry: 'https://producer.test/manifest.json' },
      ],
      plugins: async () => activePlugins,
    },
  );
  scopes.push(timeoutMiddleware);

  const timedOutReq = invokeWithSignal(timeoutMiddleware);
  await timeoutHookStarted;
  const timedOutRes = await timedOutReq;
  expect(timedOutRes?.status).toBe(504);

  activePlugins = [snapshotPlugin('healthy-after-timeout')];
  await timeoutMiddleware.dispose();
  const reloadedRes1 = await invokeWithSignal(timeoutMiddleware);
  expect(reloadedRes1?.status).toBe(200);
  expect(await reloadedRes1!.text()).toContain('reloaded-ok');

  // 2. Hung loadSnapshot aborted by client signal -> dispose() and subsequent hot-reload succeed immediately without unblocking the hung hook.
  let enteredAbortHook!: () => void;
  const abortHookStarted = new Promise<void>(resolve => {
    enteredAbortHook = resolve;
  });
  let abortPlugins: ModuleFederationRuntimePlugin[] = [
    {
      name: 'hung-abort-discovery',
      loadSnapshot() {
        enteredAbortHook();
        return new Promise<never>(() => {});
      },
    },
  ];
  const abortMiddleware = createBridgeServiceIngressMiddleware(
    {},
    {
      name: 'discovery-abort-hot-reload',
      timeoutMs: 5000,
      remotes: [
        { name: 'catalog', entry: 'https://producer.test/manifest.json' },
      ],
      plugins: async () => abortPlugins,
    },
  );
  scopes.push(abortMiddleware);

  const clientAbort = new AbortController();
  const abortedReq = invokeWithSignal(abortMiddleware, clientAbort.signal);
  await abortHookStarted;
  clientAbort.abort(new Error('client-disconnected-in-discovery'));
  await expect(abortedReq).rejects.toThrow('client-disconnected-in-discovery');

  abortPlugins = [snapshotPlugin('healthy-after-abort')];
  await abortMiddleware.dispose();
  const reloadedRes2 = await invokeWithSignal(abortMiddleware);
  expect(reloadedRes2?.status).toBe(200);
  expect(await reloadedRes2!.text()).toContain('reloaded-ok');
});

it('keeps shared slow manifest discovery alive when one concurrent waiter aborts, and aborts it once the last waiter leaves', async () => {
  const makeManifest = (name: string) => ({
    id: name,
    name,
    metaData: {
      name,
      globalName: name,
      type: 'app',
      buildInfo: { buildVersion: 'shared-v1', buildName: name },
      remoteEntry: { name: 'entry.js', path: '', type: 'global' },
      publicPath: 'https://producer.test/assets/',
      serviceBaseUrl: 'https://producer.test/',
    },
    exposes: [
      {
        id: `${name}:App`,
        name: 'App',
        path: './App',
        render: 'bridge',
        servicePath: 'render',
        assets: { js: { sync: [], async: [] }, css: { sync: [], async: [] } },
      },
    ],
    shared: [],
    remotes: [],
  });

  const sharedRemoteName = `catalog_shared_${Math.random().toString(36).slice(2, 8)}`;
  const soleRemoteName = `catalog_sole_${Math.random().toString(36).slice(2, 8)}`;

  let manifestFetches = 0;
  let manifestSignal: AbortSignal | undefined;
  let markManifestEntered!: () => void;
  let manifestEntered = new Promise<void>(resolve => {
    markManifestEntered = resolve;
  });
  let releaseManifest!: () => void;
  let manifestGate = new Promise<void>(resolve => {
    releaseManifest = resolve;
  });

  rs.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input);
    if (url.endsWith('/manifest.json')) {
      const targetName = url.includes(soleRemoteName)
        ? soleRemoteName
        : sharedRemoteName;
      manifestFetches++;
      manifestSignal = init?.signal ?? undefined;
      markManifestEntered();
      await new Promise<void>((resolve, reject) => {
        if (init?.signal?.aborted) {
          reject(init.signal.reason);
          return;
        }
        const onAbort = () => reject(init?.signal?.reason);
        init?.signal?.addEventListener('abort', onAbort, { once: true });
        manifestGate.then(() => {
          init?.signal?.removeEventListener('abort', onAbort);
          resolve();
        });
      });
      return new Response(JSON.stringify(makeManifest(targetName)), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(
      [
        JSON.stringify({
          type: 'meta',
          protocol: 'module-federation/bridge-ssr/producer/v1',
          buildVersion: 'shared-v1',
          identifierPrefix: 'app-',
          hydration: 'progressive',
        }),
        JSON.stringify({ type: 'html', html: '<div>shared-discovery-ok</div>' }),
        JSON.stringify({ type: 'ready', snapshot: {} }),
        JSON.stringify({ type: 'done' }),
      ].join('\n') + '\n',
      {
        status: 200,
        headers: { 'content-type': 'application/x-ndjson' },
      },
    );
  });

  const sendTo = (
    targetMiddleware: ReturnType<typeof createBridgeServiceIngressMiddleware>,
    remoteName: string,
    signal?: AbortSignal,
  ) =>
    targetMiddleware(
      {
        get: () => undefined,
        req: {
          raw: new Request(
            `https://host.test/_modern/mf/service/${encodeURIComponent(`${remoteName}/App`)}`,
            {
              method: 'POST',
              headers: { origin: 'https://host.test' },
              signal,
              body: JSON.stringify({
                protocol: 'module-federation/bridge-ssr/producer/v1',
                buildVersion: 'shared-v1',
                request: {
                  moduleName: `${remoteName}/App`,
                  instanceId: 'app',
                  identifierPrefix: 'app-',
                  basename: '/',
                  url: 'https://host.test/',
                  props: {},
                },
              }),
            },
          ),
        },
      },
      async () => {},
    );

  const middleware = createBridgeServiceIngressMiddleware(
    {},
    {
      name: 'shared-discovery-consumer',
      timeoutMs: 5000,
      remotes: [
        {
          name: sharedRemoteName,
          entry: `https://producer.test/${sharedRemoteName}/manifest.json`,
        },
      ],
    },
  );
  scopes.push(middleware);

  // 1. Concurrent Request A & Request B share one manifest fetch; aborting A must NOT kill B's shared discovery.
  const abortA = new AbortController();
  const reqA = sendTo(middleware, sharedRemoteName, abortA.signal);
  const reqB = sendTo(middleware, sharedRemoteName);
  await manifestEntered;
  // Allow Request B to finish reading its request envelope and attach to the shared discovery task.
  await new Promise(resolve => setTimeout(resolve, 10));
  expect(manifestFetches).toBe(1);
  expect(manifestSignal).toBeDefined();
  expect(manifestSignal!.aborted).toBe(false);

  abortA.abort(new Error('request-a-cancelled'));
  await expect(reqA).rejects.toThrow('request-a-cancelled');
  expect(manifestSignal!.aborted).toBe(false);

  releaseManifest();
  const resB = await reqB;
  expect(resB?.status).toBe(200);
  expect(await resB!.text()).toContain('shared-discovery-ok');
  expect(manifestFetches).toBe(1);

  // 2. When the sole waiter aborts on an uncached remote, the underlying manifest fetch signal IS cascade-aborted.
  const soleMiddleware = createBridgeServiceIngressMiddleware(
    {},
    {
      name: 'sole-discovery-consumer',
      timeoutMs: 5000,
      remotes: [
        {
          name: soleRemoteName,
          entry: `https://producer.test/${soleRemoteName}/manifest.json`,
        },
      ],
    },
  );
  scopes.push(soleMiddleware);
  manifestSignal = undefined;
  manifestEntered = new Promise<void>(resolve => {
    markManifestEntered = resolve;
  });
  manifestGate = new Promise<void>(resolve => {
    releaseManifest = resolve;
  });

  const abortC = new AbortController();
  const reqC = sendTo(soleMiddleware, soleRemoteName, abortC.signal);
  await manifestEntered;
  expect(manifestSignal).toBeDefined();
  expect(manifestSignal!.aborted).toBe(false);

  abortC.abort(new Error('sole-waiter-cancelled'));
  await expect(reqC).rejects.toThrow('sole-waiter-cancelled');
  expect(manifestSignal!.aborted).toBe(true);
});
