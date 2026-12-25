import { describe, expect, it, rs } from '@rstest/core';
import {
  DiscoveryError,
  createSnapshotExpiredError,
  isSnapshotExpiredError,
} from '../../src/mf/discovery/errors';
import { createDiscoveryStore } from '../../src/mf/discovery/store';
import type {
  DiscoveredRoute,
  DiscoveryContext,
  RemoteRoute,
  SerializedDiscoveryState,
} from '../../src/mf/discovery/types';

function createMockMFInstance() {
  const remotes: Array<{
    name: string;
    entry?: string;
    version?: string;
    alias?: string;
  }> = [];
  return {
    options: { remotes },
    registerRemotes: rs.fn(
      (items: typeof remotes, opts?: { force?: boolean }) => {
        for (const item of items) {
          const idx = remotes.findIndex(
            existing => existing.name === item.name,
          );
          if (idx === -1) {
            remotes.push(item);
          } else if (opts?.force) {
            remotes[idx] = item;
          }
        }
      },
    ),
  };
}

function makeRoute(
  route: string,
  moduleName: string,
  overrides: Partial<RemoteRoute> = {},
): RemoteRoute {
  return {
    route,
    moduleName,
    expose: './App',
    versionOrUrl: `https://cdn.example.com/${moduleName}/remoteEntry.js`,
    discoverChildren: false,
    ...overrides,
  };
}

function makeHydratedState(options: {
  pathname?: string;
  sid?: string;
  hasCompletion?: boolean;
  routes: DiscoveredRoute[];
  moduleInfo?: Record<string, Record<string, unknown>>;
}): SerializedDiscoveryState {
  return {
    version: 1,
    target: { pathname: options.pathname ?? '/shop', search: '' },
    contexts: [
      {
        mountId: 'root',
        consumer: null,
        basename: '/',
        ...(options.sid !== undefined ? { sid: options.sid } : {}),
        ...(options.hasCompletion !== undefined
          ? { hasCompletion: options.hasCompletion }
          : {}),
        routes: options.routes,
      },
    ],
    ...(options.moduleInfo ? { moduleInfo: options.moduleInfo } : {}),
  };
}

function createControllableIdle() {
  let queued: (() => void) | undefined;
  let cancelled = false;
  let nextHandle = 1;
  let activeHandle: number | undefined;
  return {
    get queued() {
      return queued;
    },
    get cancelled() {
      return cancelled;
    },
    scheduleIdle: (cb: () => void) => {
      queued = cb;
      activeHandle = nextHandle++;
      return activeHandle;
    },
    cancelIdle: (handle: number | ReturnType<typeof setTimeout>) => {
      if (handle === activeHandle) {
        cancelled = true;
        queued = undefined;
      }
    },
    flush() {
      const fn = queued;
      queued = undefined;
      fn?.();
    },
  };
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('MF applications discovery store', () => {
  it('discovers multi-layer routes on demand, caches hits, and stops at discoverChildren=false', async () => {
    const instance = createMockMFInstance();
    const calls: Array<{
      consumer: string | null;
      basename: string;
      pathname: string;
      mountId: string;
      parentMountId?: string;
    }> = [];
    const committed: string[] = [];

    const store = createDiscoveryStore({
      isBrowser: true,
      getInstance: () => instance as any,
      resolver: {
        default: async (ctx: DiscoveryContext) => {
          calls.push({
            consumer: ctx.consumer?.moduleName ?? null,
            basename: ctx.basename,
            pathname: ctx.pathname,
            mountId: ctx.mountId,
            parentMountId: ctx.parentMountId,
          });
          if (!ctx.consumer) {
            return {
              routes: [
                makeRoute('shops/:shopId/*', 'shop', {
                  versionOrUrl:
                    'https://cdn.example.com/shop/v1/mf-manifest.json',
                  discoverChildren: true,
                }),
              ],
            };
          }
          if (ctx.consumer.moduleName === 'shop') {
            return {
              routes: [
                makeRoute('recommend/*', 'recommendation', {
                  versionOrUrl:
                    'https://cdn.example.com/recommendation/v1/mf-manifest.json',
                }),
              ],
            };
          }
          return { routes: [] };
        },
        lifecycle: {
          onCommit(txId) {
            committed.push(txId);
          },
        },
      },
    });

    const result = await store.discover({
      pathname: '/shops/42/recommend/detail',
      search: '?tab=specs',
    });

    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({
      consumer: null,
      basename: '/',
      mountId: 'root',
    });
    expect(calls[1]).toMatchObject({
      consumer: 'shop',
      basename: '/shops/42',
      parentMountId: 'root',
    });
    expect(result.contexts).toHaveLength(2);
    expect(result.contexts[1].matchedRoute?.moduleName).toBe('recommendation');
    expect(committed).toHaveLength(1);
    expect(instance.registerRemotes).toHaveBeenCalledTimes(1);
    expect(instance.options.remotes).toEqual([
      {
        name: 'shop',
        entry: 'https://cdn.example.com/shop/v1/mf-manifest.json',
      },
      {
        name: 'recommendation',
        entry: 'https://cdn.example.com/recommendation/v1/mf-manifest.json',
      },
    ]);

    // Second default query hits cache with 0 hook calls.
    await store.discover({
      pathname: '/shops/42/recommend/detail',
      search: '?tab=specs',
    });
    expect(calls).toHaveLength(2);
  });

  it('prunes revoked routes and withdraws demoted route addressing on reload without deleting other cached targets', async () => {
    const instance = createMockMFInstance();
    let shopEnabled = true;
    let offersDemotedToSkeleton = false;

    const store = createDiscoveryStore({
      isBrowser: true,
      strategy: 'on-demand',
      getInstance: () => instance as any,
      resolver: {
        default: async ctx => {
          if (
            ctx.pathname.startsWith('/home') ||
            ctx.pathname.startsWith('/shop')
          ) {
            return {
              routes: [
                ...(shopEnabled ? [makeRoute('shop/*', 'shop')] : []),
                offersDemotedToSkeleton
                  ? { route: 'offers/*', title: 'updated' }
                  : makeRoute('offers/*', 'oldShop', {
                      versionOrUrl: 'https://cdn.example.com/oldShop/v1.js',
                    }),
              ],
            };
          }
          if (ctx.pathname.startsWith('/orders')) {
            return { routes: [makeRoute('orders/*', 'orders')] };
          }
          return { routes: [] };
        },
      },
    });

    await store.discover({ pathname: '/home' });
    await store.discover({ pathname: '/shop/home' });
    await store.discover({ pathname: '/orders/list' });
    expect(store.getResolvedRouteSync('root', 'offers/*')?.moduleName).toBe(
      'oldShop',
    );

    // 1. Pattern kept, addressing withdrawn to skeleton on `/shop/home` reload ->
    //    must NOT inherit oldShop /v1.js, AND a subsequent reload of unrelated `/orders/list`
    //    must NOT resurrect oldShop /v1.js from `/home`'s historical target cache!
    offersDemotedToSkeleton = true;
    await store.discover({ pathname: '/shop/home', cache: 'reload' });
    expect(store.getResolvedRouteSync('root', 'offers/*')).toBeUndefined();

    await store.discover({ pathname: '/orders/list', cache: 'reload' });
    const offersAfterSecondReload = store
      .getRoutesForMount('root')
      .find(r => r.route === 'offers/*');
    expect(offersAfterSecondReload).toEqual({
      route: 'offers/*',
      title: 'updated',
    });
    expect('moduleName' in (offersAfterSecondReload || {})).toBe(false);
    expect(store.getResolvedRouteSync('root', 'offers/*')).toBeUndefined();

    // 2. Entire matched pattern revoked -> pruned while other cached target (`orders/*`) remains intact.
    shopEnabled = false;
    await store.discover({ pathname: '/shop/home', cache: 'reload' });
    expect(
      store
        .getRoutesForMount('root')
        .map(r => r.route)
        .sort(),
    ).toEqual(['offers/*', 'orders/*']);

    // 3. In-flight Stage 2 completion started BEFORE `cache: 'reload'` (even without SID)
    //    is aborted/fenced and cannot overwrite the reloaded skeleton when it resolves late.
    const idle = createControllableIdle();
    const staleCompletion = createDeferred<{ routes: DiscoveredRoute[] }>();
    const freshCompletion = createDeferred<{ routes: DiscoveredRoute[] }>();
    let completionCall = 0;
    let reloaded = false;

    const raceStore = createDiscoveryStore({
      isBrowser: true,
      strategy: 'matched-then-idle',
      scheduleIdle: idle.scheduleIdle,
      cancelIdle: idle.cancelIdle,
      getInstance: () => createMockMFInstance() as any,
      resolver: {
        default: async ctx => {
          if (ctx.phase === 'completion') {
            completionCall += 1;
            return completionCall === 1
              ? staleCompletion.promise
              : freshCompletion.promise;
          }
          return {
            routes: [
              makeRoute('shop/*', 'shop'),
              {
                route: 'offers/*',
                title: reloaded ? 'updated-after-reload' : 'initial',
              },
            ],
          };
        },
      },
    });

    await raceStore.discover({ pathname: '/shop/home' });
    idle.flush(); // Completion #1 is now in-flight!
    expect(completionCall).toBe(1);

    reloaded = true;
    await raceStore.discover({ pathname: '/shop/home', cache: 'reload' });

    // Late resolution of pre-reload completion #1 (returning oldShop /v1.js without SID) MUST be ignored!
    staleCompletion.resolve({
      routes: [
        makeRoute('shop/*', 'shop'),
        makeRoute('offers/*', 'oldShop', {
          versionOrUrl: 'https://cdn.example.com/oldShop/v1.js',
        }),
      ],
    });
    await new Promise(resolve => setTimeout(resolve, 10));

    const afterStale = raceStore
      .getRoutesForMount('root')
      .find(r => r.route === 'offers/*');
    expect(afterStale).toEqual({
      route: 'offers/*',
      title: 'updated-after-reload',
    });
    expect('moduleName' in (afterStale || {})).toBe(false);

    // Post-reload idle completion #2 remains scheduled and upgrades to newShop /v2.js cleanly.
    expect(idle.queued).toBeDefined();
    idle.flush();
    freshCompletion.resolve({
      routes: [
        makeRoute('shop/*', 'shop'),
        makeRoute('offers/*', 'newShop', {
          versionOrUrl: 'https://cdn.example.com/newShop/v2.js',
        }),
      ],
    });
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(raceStore.getResolvedRouteSync('root', 'offers/*')?.moduleName).toBe(
      'newShop',
    );
  });

  it.each<{
    label: string;
    pathname: string;
    maxDepth?: number;
    routes: RemoteRoute[];
    expectedCode: string;
  }>([
    {
      label: 'missing discoverChildren',
      pathname: '/shop',
      routes: [
        {
          route: 'shop/*',
          moduleName: 'shop',
          expose: './App',
          versionOrUrl: 'https://cdn.example.com/shop/mf-manifest.json',
        } as unknown as RemoteRoute,
      ],
      expectedCode: 'MISSING_DISCOVER_CHILDREN',
    },
    {
      label: 'conflicting module versions within consumer',
      pathname: '/shop-a',
      routes: [
        makeRoute('shop-a/*', 'shop', {
          versionOrUrl: 'https://cdn.example.com/shop/v1/mf-manifest.json',
        }),
        makeRoute('shop-b/*', 'shop', {
          versionOrUrl: 'https://cdn.example.com/shop/v2/mf-manifest.json',
        }),
      ],
      expectedCode: 'MODULE_CONFLICT',
    },
    {
      label: 'unresolved semver without moduleInfo',
      pathname: '/shop',
      routes: [
        makeRoute('shop/*', 'unlisted_shop_module', { versionOrUrl: '1.2.3' }),
      ],
      expectedCode: 'UNRESOLVED_VERSION',
    },
    {
      label: 'max depth exceeded cycle',
      pathname: '/loop/loop/loop/loop',
      maxDepth: 3,
      routes: [makeRoute('loop/*', 'loopApp', { discoverChildren: true })],
      expectedCode: 'MAX_DEPTH_EXCEEDED',
    },
  ])(
    'rejects invalid discovery result: $label',
    async ({ pathname, maxDepth, routes, expectedCode }) => {
      const store = createDiscoveryStore({
        isBrowser: true,
        maxDepth,
        getInstance: () => createMockMFInstance() as any,
        resolver: { default: async () => ({ routes }) },
      });
      await expect(store.discover({ pathname })).rejects.toMatchObject({
        code: expectedCode,
      });
    },
  );

  it('dedupes shared in-flight requests and keeps other callers alive when one aborts', async () => {
    const deferred = createDeferred<RemoteRoute[]>();
    let loadCount = 0;

    const store = createDiscoveryStore({
      isBrowser: true,
      getInstance: () => createMockMFInstance() as any,
      resolver: {
        default: async () => {
          loadCount += 1;
          return { routes: await deferred.promise };
        },
      },
    });

    const controller1 = new AbortController();
    const controller2 = new AbortController();
    const p1 = store.discover({
      pathname: '/shop',
      signal: controller1.signal,
    });
    const p2 = store.discover({
      pathname: '/shop',
      signal: controller2.signal,
    });
    expect(loadCount).toBe(1);

    controller1.abort(new Error('caller-1-cancelled'));
    await expect(p1).rejects.toThrow('caller-1-cancelled');

    deferred.resolve([makeRoute('shop/*', 'shop')]);
    const r2 = await p2;
    expect(r2.contexts[0].routes).toHaveLength(1);
  });

  it('enforces timeout even when load() ignores AbortSignal and calls onDiscard', async () => {
    const discarded: string[] = [];
    const store = createDiscoveryStore({
      isBrowser: true,
      timeoutMs: 30,
      resolver: {
        default: () => new Promise(() => {}),
        lifecycle: {
          onDiscard(txId) {
            discarded.push(txId);
          },
        },
      },
    });

    await expect(store.discover({ pathname: '/hang' })).rejects.toBeInstanceOf(
      DiscoveryError,
    );
    expect(discarded).toHaveLength(1);
  });

  it('keeps single terminal lifecycle state per nested child transaction when grandchild throws and validates child sid drift', async () => {
    const committed: string[] = [];
    const discarded: string[] = [];
    const reloadFn = rs.fn();
    let grandchildShouldFail = true;
    let childSid = 'child-sid-1';

    const store = createDiscoveryStore({
      isBrowser: true,
      strategy: 'on-demand',
      reloadPage: reloadFn,
      getInstance: () => createMockMFInstance() as any,
      resolver: {
        default: async ctx => {
          if (!ctx.consumer) {
            return {
              routes: [makeRoute('shop/*', 'shop', { discoverChildren: true })],
            };
          }
          if (ctx.consumer.moduleName === 'shop') {
            return {
              sid: childSid,
              routes: [makeRoute('dept/*', 'dept', { discoverChildren: true })],
            };
          }
          if (ctx.consumer.moduleName === 'dept') {
            if (grandchildShouldFail) {
              throw new Error('grandchild-boom');
            }
            return { routes: [makeRoute('item/*', 'item')] };
          }
          return { routes: [] };
        },
        lifecycle: {
          onCommit(txId) {
            committed.push(txId);
          },
          onDiscard(txId) {
            discarded.push(txId);
          },
        },
      },
    });

    // Hydrate root with ready `shop` route so ensureRouteResolved enters discoverNestedChildrenIfNeeded.
    store.hydrate(
      makeHydratedState({
        pathname: '/',
        routes: [makeRoute('shop/*', 'shop', { discoverChildren: true })],
      }),
    );

    await expect(
      store.ensureRouteResolved('/shop/dept/item/1'),
    ).rejects.toThrow('grandchild-boom');

    // Child tx committed once; grandchild tx discarded once; NO tx was both committed and discarded!
    expect(committed).toHaveLength(1);
    expect(discarded).toHaveLength(1);
    expect(discarded).not.toContain(committed[0]);

    // Subsequent nested discovery on existing child mount with drifted sid advances child sid by default without reloading
    grandchildShouldFail = false;
    childSid = 'child-sid-2';
    const resolved = await store.ensureRouteResolved('/shop/dept/other');
    expect(resolved?.moduleName).toBe('shop');
    const childCtx = store
      .dehydrate()
      ?.contexts.find(ctx => ctx.consumer?.moduleName === 'shop');
    expect(childCtx?.sid).toBe('child-sid-2');
    expect(reloadFn).not.toHaveBeenCalled();

    // Explicit strictSid: true + onSnapshotExpired returning 'reload' preserves expiration reload
    const strictReloadFn = rs.fn();
    let strictChildSid = 'child-sid-1';
    const strictStore = createDiscoveryStore({
      isBrowser: true,
      strategy: 'on-demand',
      strictSid: true,
      reloadPage: strictReloadFn,
      getInstance: () => createMockMFInstance() as any,
      resolver: {
        default: async ctx => {
          if (ctx.consumer?.moduleName === 'shop') {
            return {
              sid: strictChildSid,
              routes: [makeRoute('dept/*', 'dept')],
            };
          }
          return { routes: [] };
        },
        onSnapshotExpired: async () => 'reload',
      },
    });
    strictStore.hydrate(
      makeHydratedState({
        pathname: '/',
        routes: [makeRoute('shop/*', 'shop', { discoverChildren: true })],
      }),
    );
    await strictStore.ensureRouteResolved('/shop/dept/1');
    strictChildSid = 'child-sid-2';
    await expect(
      strictStore.ensureRouteResolved('/shop/dept/2'),
    ).rejects.toThrow(/sid changed from "child-sid-1" to "child-sid-2"/);
    expect(strictReloadFn).toHaveBeenCalledTimes(1);
  });

  it('handles snapshot expiration with defer, reload, and SSR immediate rejection', async () => {
    const expiredErr = createSnapshotExpiredError('Deployment changed', {
      source: 'portal',
      expectedSid: 'sid-1',
      receivedSid: 'sid-2',
    });
    expect(isSnapshotExpiredError(expiredErr)).toBe(true);

    const ssrStore = createDiscoveryStore({
      isBrowser: false,
      resolver: {
        default: async () => {
          throw expiredErr;
        },
      },
    });
    await expect(ssrStore.discover({ pathname: '/shop' })).rejects.toThrow(
      'Deployment changed',
    );

    const reloadFn = rs.fn();
    const browserDeferStore = createDiscoveryStore({
      isBrowser: true,
      reloadPage: reloadFn,
      resolver: {
        default: async () => {
          throw expiredErr;
        },
        onSnapshotExpired: async () => 'defer',
      },
    });
    const deferred = await browserDeferStore.discover({ pathname: '/shop' });
    expect(deferred.target.pathname).toBe('/shop');
    expect(reloadFn).not.toHaveBeenCalled();

    // Default when onSnapshotExpired is omitted is 'defer' (never reload under SW HTML shells)
    const browserDefaultStore = createDiscoveryStore({
      isBrowser: true,
      reloadPage: reloadFn,
      resolver: {
        default: async () => {
          throw expiredErr;
        },
      },
    });
    const defaultDeferred = await browserDefaultStore.discover({
      pathname: '/shop',
    });
    expect(defaultDeferred.target.pathname).toBe('/shop');
    expect(reloadFn).not.toHaveBeenCalled();

    // Explicit onSnapshotExpired returning 'reload' triggers reloadPage
    const browserReloadStore = createDiscoveryStore({
      isBrowser: true,
      reloadPage: reloadFn,
      resolver: {
        default: async () => {
          throw expiredErr;
        },
        onSnapshotExpired: async () => 'reload',
      },
    });
    await expect(
      browserReloadStore.discover({ pathname: '/shop' }),
    ).rejects.toThrow('Deployment changed');
    expect(reloadFn).toHaveBeenCalledTimes(1);
  });

  it('dehydrates SSR state without request secrets and hydrates browser with 0 load calls', async () => {
    const browserInstance = createMockMFInstance();
    let lifecycleHydrated: unknown;

    const serverStore = createDiscoveryStore({
      isBrowser: false,
      request: new Request('https://portal.test/shop/item', {
        headers: { cookie: 'secret=token' },
      }),
      getInstance: () => createMockMFInstance() as any,
      resolver: {
        default: async ctx => {
          expect(ctx.request?.headers.get('cookie')).toBe('secret=token');
          return { routes: [makeRoute('shop/*', 'shop')] };
        },
        lifecycle: {
          dehydrate: () => ({ sourceMap: { root: 'portal-v1' } }),
        },
      },
    });

    await serverStore.discover({ pathname: '/shop/item' });
    const serialized = serverStore.dehydrate()!;
    expect(JSON.stringify(serialized)).not.toContain('secret=token');
    expect(serialized.lifecycleState).toEqual({
      sourceMap: { root: 'portal-v1' },
    });

    const browserLoad = rs.fn(async () => ({ routes: [] }));
    const browserStore = createDiscoveryStore({
      isBrowser: true,
      getInstance: () => browserInstance as any,
      resolver: {
        default: browserLoad,
        lifecycle: {
          hydrate(state) {
            lifecycleHydrated = state;
          },
        },
      },
    });

    browserStore.hydrate(serialized);
    expect(lifecycleHydrated).toEqual({ sourceMap: { root: 'portal-v1' } });
    expect(browserInstance.options.remotes).toEqual([
      { name: 'shop', entry: 'https://cdn.example.com/shop/remoteEntry.js' },
    ]);

    const res = await browserStore.discover({ pathname: '/shop/item' });
    expect(browserLoad).not.toHaveBeenCalled();
    expect((res.contexts[0].routes[0] as RemoteRoute).moduleName).toBe('shop');
  });

  it('decouples route skeletons from moduleInfo, lazily registers only matched modules, and slims SSR dehydrate payloads', async () => {
    const instance = createMockMFInstance();
    const store = createDiscoveryStore({
      isBrowser: false,
      strategy: 'matched-then-idle',
      getInstance: () => instance as any,
      resolver: {
        default: async () => ({
          sid: 'sid-100',
          routes: [
            makeRoute('shop/*', 'shop', {
              versionOrUrl: '1.0.0',
              title: 'Shop',
              meta: { icon: 'cart' },
            }),
            { route: 'orders/*', title: 'Orders', meta: { icon: 'box' } },
            // Versioned sibling whose moduleInfo is intentionally omitted on initial load
            makeRoute('billing/*', 'billing', { versionOrUrl: '2.0.0' }),
          ],
          moduleInfo: {
            portal: {
              version: '',
              remotesInfo: {
                shop: { matchedVersion: '1.0.0' },
                billing: { matchedVersion: '2.0.0' },
              },
            },
            'shop:1.0.0': {
              version: '1.0.0',
              buildVersion: 'b1',
              globalName: 'shop',
              remoteEntry: 'remoteEntry.js',
              remoteEntryType: 'global',
              getPublicPath: 'return "https://cdn.example.com/shop/"',
              remoteTypes: 'types.d.ts',
              shared: [],
              remotesInfo: { ui_lib: { matchedVersion: '3.0.0' } },
              modules: [
                {
                  moduleName: 'App',
                  modulePath: './App',
                  render: 'bridge',
                  servicePath: '/__mf_service/App',
                  assets: {
                    js: { sync: ['shop.sync.js'], async: ['shop.async.js'] },
                    css: { sync: ['shop.sync.css'], async: ['shop.async.css'] },
                  },
                },
              ],
            },
            'ui_lib:3.0.0': {
              version: '3.0.0',
              globalName: 'ui_lib',
              remoteEntry: 'remoteEntry.js',
              publicPath: 'https://cdn.example.com/ui/',
              modules: [],
            },
          },
        }),
      },
    });

    await store.discover({ pathname: '/shop/home' });
    expect(instance.options.remotes).toEqual([
      { name: 'shop', version: '1.0.0' },
    ]);

    const serialized = store.dehydrate()!;
    expect(serialized.contexts[0].sid).toBe('sid-100');
    expect(serialized.contexts[0].hasCompletion).toBe(true);
    expect(serialized.contexts[0].routes).toEqual([
      expect.objectContaining({
        route: 'shop/*',
        moduleName: 'shop',
        title: 'Shop',
        meta: { icon: 'cart' },
      }),
      { route: 'orders/*', title: 'Orders', meta: { icon: 'box' } },
      { route: 'billing/*' },
    ]);
    expect(Object.keys(serialized.moduleInfo || {}).sort()).toEqual([
      'portal',
      'shop:1.0.0',
      'ui_lib:3.0.0',
    ]);
    const dehydratedShop = serialized.moduleInfo?.['shop:1.0.0'] as any;
    expect(dehydratedShop.publicPath).toBe('https://cdn.example.com/shop/');
    expect(dehydratedShop.modules[0].assets).toEqual({
      js: { sync: ['shop.sync.js'] },
      css: { sync: ['shop.sync.css'] },
    });
  });

  it('runs Stage 2 idle low-priority completion after hydration and only registers sibling remotes on activation', async () => {
    const instance = createMockMFInstance();
    const idle = createControllableIdle();
    const seenCalls: Array<{ phase: string; priority?: string; sid?: string }> =
      [];

    const store = createDiscoveryStore({
      isBrowser: true,
      strategy: 'matched-then-idle',
      getInstance: () => instance as any,
      scheduleIdle: idle.scheduleIdle,
      cancelIdle: idle.cancelIdle,
      resolver: {
        default: async ctx => {
          seenCalls.push({
            phase: ctx.phase,
            priority: ctx.priority,
            sid: ctx.sid,
          });
          return {
            sid: 'sid-1',
            routes: [
              makeRoute('shop/*', 'shop', { versionOrUrl: '1.0.0' }),
              makeRoute('orders/*', 'orders', { versionOrUrl: '2.0.0' }),
              makeRoute('billing/*', 'billing', { versionOrUrl: '3.0.0' }),
            ],
            moduleInfo: {
              'orders:2.0.0': {
                version: '2.0.0',
                globalName: 'orders',
                remoteEntry: 'https://cdn.example.com/orders/remoteEntry.js',
                modules: [],
              },
              'billing:3.0.0': {
                version: '3.0.0',
                globalName: 'billing',
                remoteEntry: 'https://cdn.example.com/billing/remoteEntry.js',
                modules: [],
              },
            },
          };
        },
      },
    });

    store.hydrate(
      makeHydratedState({
        pathname: '/shop/home',
        sid: 'sid-1',
        hasCompletion: true,
        routes: [
          makeRoute('shop/*', 'shop', { versionOrUrl: '1.0.0' }),
          { route: 'orders/*', title: 'Orders' },
          { route: 'billing/*', title: 'Billing' },
        ],
        moduleInfo: {
          'shop:1.0.0': {
            version: '1.0.0',
            globalName: 'shop',
            remoteEntry: 'https://cdn.example.com/shop/remoteEntry.js',
            modules: [],
          },
        },
      }),
    );

    expect(instance.options.remotes).toEqual([
      { name: 'shop', version: '1.0.0' },
    ]);
    expect(idle.queued).toBeDefined();
    expect(seenCalls).toHaveLength(0);

    idle.flush();
    await new Promise(resolve => setTimeout(resolve, 10));

    expect(seenCalls).toEqual([
      { phase: 'completion', priority: 'low', sid: 'sid-1' },
    ]);
    // Siblings are indexed in memory ONLY — still NOT registered on MF instance.
    expect(instance.options.remotes).toEqual([
      { name: 'shop', version: '1.0.0' },
    ]);
    expect(store.getResolvedRouteSync('root', 'orders/*')).toMatchObject({
      moduleName: 'orders',
      title: 'Orders',
    });

    const resolvedOrders = await store.ensureRouteResolved('/orders/42');
    expect(resolvedOrders?.moduleName).toBe('orders');
    expect(seenCalls).toHaveLength(1);
    expect(instance.options.remotes).toEqual([
      { name: 'shop', version: '1.0.0' },
      { name: 'orders', version: '2.0.0' },
    ]);
  });

  it('Stage 3A: cancels queued idle callback and escalates completion to priority: high on immediate click', async () => {
    const idle = createControllableIdle();
    const seenCalls: Array<{ phase: string; priority?: string; sid?: string }> =
      [];

    const store = createDiscoveryStore({
      isBrowser: true,
      strategy: 'matched-then-idle',
      getInstance: () => createMockMFInstance() as any,
      scheduleIdle: idle.scheduleIdle,
      cancelIdle: idle.cancelIdle,
      resolver: {
        loadCompletion: async ctx => {
          seenCalls.push({
            phase: ctx.phase,
            priority: ctx.priority,
            sid: ctx.sid,
          });
          return { sid: 'sid-esc', routes: [makeRoute('orders/*', 'orders')] };
        },
      },
    });

    store.hydrate(
      makeHydratedState({
        sid: 'sid-esc',
        hasCompletion: true,
        routes: [
          makeRoute('shop/*', 'shop'),
          { route: 'orders/*', title: 'Orders' },
        ],
      }),
    );

    expect(idle.queued).toBeDefined();
    const resolved = await store.ensureRouteResolved('/orders/9');
    expect(idle.cancelled).toBe(true);
    expect(resolved?.moduleName).toBe('orders');
    expect(seenCalls).toEqual([
      { phase: 'completion', priority: 'high', sid: 'sid-esc' },
    ]);
  });

  it('Stage 3B: races in-flight low-priority completion against high-priority single-route (both winners)', async () => {
    const setupRace = (sid: string, routes: DiscoveredRoute[]) => {
      const idle = createControllableIdle();
      const completionDeferred = createDeferred<any>();
      const routeDeferred = createDeferred<any>();
      const calls: Array<{ phase: string; priority?: string; sid?: string }> =
        [];
      let routeSignal: AbortSignal | undefined;

      const store = createDiscoveryStore({
        isBrowser: true,
        strategy: 'matched-then-idle',
        getInstance: () => createMockMFInstance() as any,
        scheduleIdle: idle.scheduleIdle,
        cancelIdle: idle.cancelIdle,
        resolver: {
          loadCompletion: async ctx => {
            calls.push({
              phase: ctx.phase,
              priority: ctx.priority,
              sid: ctx.sid,
            });
            return completionDeferred.promise;
          },
          loadRoute: async ctx => {
            routeSignal = ctx.signal;
            calls.push({
              phase: ctx.phase,
              priority: ctx.priority,
              sid: ctx.sid,
            });
            return routeDeferred.promise;
          },
        },
      });
      store.hydrate(makeHydratedState({ sid, hasCompletion: true, routes }));
      idle.flush();
      return {
        store,
        calls,
        completionDeferred,
        routeDeferred,
        getRouteSignal: () => routeSignal,
      };
    };

    // Winner A: single-route resolves first -> mounts immediately while completion still fills sibling cache.
    const raceA = setupRace('sid-race', [
      makeRoute('shop/*', 'shop'),
      { route: 'orders/*' },
      { route: 'billing/*' },
    ]);
    const p1 = raceA.store.ensureRouteResolved('/orders/1');
    const p2 = raceA.store.ensureRouteResolved('/orders/2');
    expect(p1).toBe(p2);
    expect(raceA.calls).toEqual([
      { phase: 'completion', priority: 'low', sid: 'sid-race' },
      { phase: 'route', priority: 'high', sid: 'sid-race' },
    ]);

    raceA.routeDeferred.resolve({
      sid: 'sid-race',
      routes: [makeRoute('orders/*', 'orders')],
    });
    expect((await p1)?.moduleName).toBe('orders');
    expect(
      raceA.store.getResolvedRouteSync('root', 'billing/*'),
    ).toBeUndefined();

    raceA.completionDeferred.resolve({
      sid: 'sid-race',
      routes: [
        makeRoute('orders/*', 'orders'),
        makeRoute('billing/*', 'billing'),
      ],
    });
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(
      raceA.store.getResolvedRouteSync('root', 'billing/*')?.moduleName,
    ).toBe('billing');

    // Winner B: full completion resolves first -> single-route AbortSignal is aborted.
    const raceB = setupRace('sid-race-b', [
      makeRoute('shop/*', 'shop'),
      { route: 'orders/*' },
    ]);
    const pendingB = raceB.store.ensureRouteResolved('/orders/5');
    expect(raceB.getRouteSignal()?.aborted).toBe(false);

    raceB.completionDeferred.resolve({
      sid: 'sid-race-b',
      routes: [makeRoute('orders/*', 'orders')],
    });
    expect((await pendingB)?.moduleName).toBe('orders');
    expect(raceB.getRouteSignal()?.aborted).toBe(true);
  });

  it.each(['completion', 'route'] as const)(
    'adopts latest snapshot and advances mount sid by default when %s phase returns a drifted sid',
    async phase => {
      const reloadFn = rs.fn();
      const idle = createControllableIdle();
      const seenSids: Array<string | undefined> = [];
      let currentSid = 'sid-v2';

      const store = createDiscoveryStore({
        isBrowser: true,
        strategy: phase === 'completion' ? 'matched-then-idle' : 'on-demand',
        reloadPage: reloadFn,
        scheduleIdle: idle.scheduleIdle,
        cancelIdle: idle.cancelIdle,
        resolver: {
          default: async ctx => {
            seenSids.push(ctx.sid);
            if (ctx.pathname.startsWith('/billing')) {
              return {
                sid: currentSid,
                routes: [makeRoute('billing/*', 'billing')],
              };
            }
            return {
              sid: currentSid,
              routes: [makeRoute('orders/*', 'orders'), { route: 'billing/*' }],
            };
          },
          onSnapshotExpired: async () => 'reload',
        },
      });

      store.hydrate(
        makeHydratedState({
          sid: 'sid-v1',
          hasCompletion: phase === 'completion',
          routes: [
            makeRoute('shop/*', 'shop'),
            { route: 'orders/*' },
            { route: 'billing/*' },
          ],
        }),
      );

      if (phase === 'completion') {
        idle.flush();
        await new Promise(resolve => setTimeout(resolve, 10));
        expect(
          store
            .getRoutesForMount('root')
            .some(r => r.route === 'orders/*' && 'moduleName' in r),
        ).toBe(true);
      } else {
        const resolved = await store.ensureRouteResolved('/orders/1');
        expect(resolved?.moduleName).toBe('orders');
      }

      expect(store.getMountContext('root')?.sid).toBe('sid-v2');
      expect(seenSids).toEqual(['sid-v1']);
      expect(reloadFn).not.toHaveBeenCalled();

      // Subsequent request carries advanced sid-v2
      currentSid = 'sid-v2';
      const billing = await store.ensureRouteResolved('/billing/1');
      expect(billing?.moduleName).toBe('billing');
      expect(seenSids).toEqual(['sid-v1', 'sid-v2']);
    },
  );

  it.each(['completion', 'route'] as const)(
    'triggers onSnapshotExpired when strictSid is true and %s phase returns a drifted sid',
    async phase => {
      const reloadFn = rs.fn();
      const idle = createControllableIdle();
      const expiredEvents: Array<{
        expectedSid?: string;
        receivedSid?: string;
      }> = [];

      const store = createDiscoveryStore({
        isBrowser: true,
        strategy: phase === 'completion' ? 'matched-then-idle' : 'on-demand',
        strictSid: true,
        reloadPage: reloadFn,
        scheduleIdle: idle.scheduleIdle,
        cancelIdle: idle.cancelIdle,
        resolver: {
          default: async () => ({
            sid: 'sid-v2',
            routes: [makeRoute('orders/*', 'orders')],
          }),
          onSnapshotExpired: async event => {
            expiredEvents.push({
              expectedSid: event.expectedSid,
              receivedSid: event.receivedSid,
            });
            return 'reload';
          },
        },
      });

      store.hydrate(
        makeHydratedState({
          sid: 'sid-v1',
          hasCompletion: phase === 'completion',
          routes: [makeRoute('shop/*', 'shop'), { route: 'orders/*' }],
        }),
      );

      if (phase === 'completion') {
        idle.flush();
        await new Promise(resolve => setTimeout(resolve, 10));
      } else {
        await expect(store.ensureRouteResolved('/orders/1')).rejects.toThrow(
          /sid changed from "sid-v1" to "sid-v2"/,
        );
      }

      expect(expiredEvents).toEqual([
        { expectedSid: 'sid-v1', receivedSid: 'sid-v2' },
      ]);
      expect(reloadFn).toHaveBeenCalledTimes(1);
    },
  );

  it('supports on-demand strategy with prefetch (+ preloadRemote), eager slim dehydrate, and explicit hasCompletion: false', async () => {
    const preloadRemote = rs.fn(async () => {});
    const onDemandInstance = { ...createMockMFInstance(), preloadRemote };
    const scheduleIdleSpy = rs.fn(() => 1);
    const onDemandCalls: Array<{
      phase: string;
      priority?: string;
      pathname: string;
    }> = [];

    const onDemandStore = createDiscoveryStore({
      isBrowser: true,
      strategy: 'on-demand',
      scheduleIdle: scheduleIdleSpy,
      getInstance: () => onDemandInstance as any,
      resolver: {
        default: async ctx => {
          onDemandCalls.push({
            phase: ctx.phase,
            priority: ctx.priority,
            pathname: ctx.pathname,
          });
          if (ctx.phase === 'route') {
            return { sid: 'od-1', routes: [makeRoute('orders/*', 'orders')] };
          }
          return {
            sid: 'od-1',
            routes: [
              makeRoute('shop/*', 'shop'),
              { route: 'orders/*', title: 'Orders' },
            ],
          };
        },
      },
    });

    await onDemandStore.discover({ pathname: '/shop/home' });
    expect(scheduleIdleSpy).not.toHaveBeenCalled();

    const prefetched = await onDemandStore.prefetch('/orders/list');
    expect(prefetched?.moduleName).toBe('orders');
    expect(onDemandCalls).toEqual([
      { phase: 'initial', priority: 'high', pathname: '/shop/home' },
      { phase: 'route', priority: 'low', pathname: '/orders/list' },
    ]);
    expect(preloadRemote).toHaveBeenCalledWith([
      {
        nameOrAlias: 'orders',
        exposes: ['./App'],
        resourceCategory: 'sync',
        share: false,
        depsRemote: false,
      },
    ]);
    await onDemandStore.ensureRouteResolved('/orders/detail');
    expect(onDemandCalls).toHaveLength(2);

    // eager strategy registers all remotes upfront and slims moduleInfo on dehydrate.
    const eagerInstance = createMockMFInstance();
    const eagerPhases: string[] = [];
    const eagerStore = createDiscoveryStore({
      isBrowser: false,
      strategy: 'eager',
      scheduleIdle: scheduleIdleSpy,
      getInstance: () => eagerInstance as any,
      resolver: {
        default: async ctx => {
          eagerPhases.push(ctx.phase);
          return {
            routes: [
              makeRoute('shop/*', 'shop', { versionOrUrl: '1.0.0' }),
              makeRoute('orders/*', 'orders'),
            ],
            moduleInfo: {
              'shop:1.0.0': {
                version: '1.0.0',
                globalName: 'shop',
                remoteEntry: 'remoteEntry.js',
                remoteEntryType: 'global',
                publicPath: 'https://cdn.example.com/shop/',
                remoteTypes: 'types.d.ts',
                shared: [],
                modules: [
                  {
                    moduleName: 'App',
                    modulePath: './App',
                    assets: {
                      js: { sync: ['shop.sync.js'], async: ['shop.async.js'] },
                      css: { sync: ['shop.sync.css'], async: [] },
                    },
                  },
                ],
              },
            },
          };
        },
      },
    });

    await eagerStore.discover({ pathname: '/shop/home' });
    expect(eagerPhases).toEqual(['eager']);
    expect(eagerInstance.options.remotes.map(r => r.name).sort()).toEqual([
      'orders',
      'shop',
    ]);
    const eagerShop = eagerStore.dehydrate()!.moduleInfo?.['shop:1.0.0'] as any;
    expect(eagerShop.remoteEntryType).toBeUndefined();
    expect(eagerShop.modules[0].assets.js.async).toBeUndefined();
    expect(eagerShop.modules[0].assets.js.sync).toEqual(['shop.sync.js']);

    // Explicit hasCompletion: false skips client completion under matched-then-idle.
    const ssrStore = createDiscoveryStore({
      isBrowser: false,
      strategy: 'matched-then-idle',
      getInstance: () => createMockMFInstance() as any,
      resolver: {
        default: async () => ({
          hasCompletion: false,
          routes: [
            makeRoute('shop/*', 'shop'),
            makeRoute('orders/*', 'orders'),
          ],
        }),
      },
    });
    await ssrStore.discover({ pathname: '/shop' });
    const ssrState = ssrStore.dehydrate()!;
    expect(ssrState.contexts[0].hasCompletion).toBe(false);
    expect((ssrState.contexts[0].routes[1] as RemoteRoute).moduleName).toBe(
      'orders',
    );

    const browserIdleSpy = rs.fn(() => 1);
    const browserLoadSpy = rs.fn(async () => ({ routes: [] }));
    const browserStore = createDiscoveryStore({
      isBrowser: true,
      strategy: 'matched-then-idle',
      scheduleIdle: browserIdleSpy,
      getInstance: () => createMockMFInstance() as any,
      resolver: { default: browserLoadSpy, loadCompletion: browserLoadSpy },
    });
    browserStore.hydrate(ssrState);
    expect(browserIdleSpy).not.toHaveBeenCalled();
    expect(browserLoadSpy).not.toHaveBeenCalled();
  });

  it('prevents out-of-order concurrent responses from regressing sid or overwriting newer routes while allowing sequential rollbacks', async () => {
    const deferredA = createDeferred<{
      sid: string;
      routes: DiscoveredRoute[];
    }>();
    const deferredB = createDeferred<{
      sid: string;
      routes: DiscoveredRoute[];
    }>();
    const seenCalls: Array<{ pathname: string; sid?: string }> = [];

    const store = createDiscoveryStore({
      isBrowser: true,
      strategy: 'on-demand',
      getInstance: () => createMockMFInstance() as any,
      resolver: {
        default: async ctx => {
          seenCalls.push({ pathname: ctx.pathname, sid: ctx.sid });
          if (
            ctx.pathname === '/a' &&
            seenCalls.filter(c => c.pathname === '/a').length === 1
          ) {
            return deferredA.promise;
          }
          if (ctx.pathname === '/b') {
            return deferredB.promise;
          }
          // Retry of /a with sid=s2 or subsequent /c
          if (ctx.pathname === '/a') {
            // Even if a lagging replica/mock still returns stale s1 with outdated b@v1,
            // store must NOT regress sid from s2 to s1 or overwrite b@v2!
            return {
              sid: 's1',
              routes: [
                makeRoute('a/*', 'appA', {
                  versionOrUrl: 'https://cdn.example.com/a-v1.js',
                }),
                makeRoute('b/*', 'appB', {
                  versionOrUrl: 'https://cdn.example.com/b-v1.js',
                }),
              ],
            };
          }
          return {
            sid: 's1',
            routes: [
              makeRoute('c/*', 'appC', {
                versionOrUrl: 'https://cdn.example.com/c-rollback.js',
              }),
            ],
          };
        },
      },
    });

    store.hydrate(
      makeHydratedState({
        sid: 's1',
        routes: [
          makeRoute('home/*', 'home'),
          { route: 'a/*' },
          { route: 'b/*' },
          { route: 'c/*' },
        ],
      }),
    );

    // Fire /a and /b concurrently while mount.sid is s1
    const pendingA = store.ensureRouteResolved('/a');
    const pendingB = store.ensureRouteResolved('/b');
    expect(seenCalls).toEqual([
      { pathname: '/a', sid: 's1' },
      { pathname: '/b', sid: 's1' },
    ]);

    // /b finishes FIRST with newer snapshot s2 (b-v2.js)
    deferredB.resolve({
      sid: 's2',
      routes: [
        makeRoute('b/*', 'appB', {
          versionOrUrl: 'https://cdn.example.com/b-v2.js',
        }),
      ],
    });
    expect((await pendingB)?.versionOrUrl).toBe(
      'https://cdn.example.com/b-v2.js',
    );
    expect(store.getMountContext('root')?.sid).toBe('s2');

    // /a finishes SECOND with stale s1 (and stale b-v1.js)
    deferredA.resolve({
      sid: 's1',
      routes: [
        makeRoute('a/*', 'appA', {
          versionOrUrl: 'https://cdn.example.com/a-v1.js',
        }),
        makeRoute('b/*', 'appB', {
          versionOrUrl: 'https://cdn.example.com/b-v1.js',
        }),
      ],
    });
    expect((await pendingA)?.versionOrUrl).toBe(
      'https://cdn.example.com/a-v1.js',
    );

    // Retry of /a carried updated sid=s2, mount.sid stayed s2, and b/* stayed b-v2.js!
    expect(seenCalls[2]).toEqual({ pathname: '/a', sid: 's2' });
    expect(store.getMountContext('root')?.sid).toBe('s2');
    expect(store.getResolvedRouteSync('root', 'b/*')?.versionOrUrl).toBe(
      'https://cdn.example.com/b-v2.js',
    );

    // Next sequential request carries s2; if server intentionally rolled back to s1, sequential request adopts s1
    await store.ensureRouteResolved('/c');
    expect(seenCalls[3]).toEqual({ pathname: '/c', sid: 's2' });
    expect(store.getMountContext('root')?.sid).toBe('s1');
  });

  it('merges and force-updates already-registered remote entries when a newer snapshot updates an application mid-session', async () => {
    const instance = createMockMFInstance();
    let currentSid = 's1';
    let currentShopEntry = 'https://cdn.example.com/shop-1.js';

    const store = createDiscoveryStore({
      isBrowser: true,
      strategy: 'matched-then-idle',
      scheduleIdle: () => 1,
      getInstance: () => instance as any,
      resolver: {
        default: async () => ({
          sid: currentSid,
          routes: [
            makeRoute('shop/*', 'shop', {
              versionOrUrl: currentShopEntry,
            }),
          ],
        }),
      },
    });

    // 1. Discover /shop/a -> registers shop-1.js
    const first = await store.discover({ pathname: '/shop/a' });
    expect(first.contexts[0].sid).toBe('s1');
    expect(first.contexts[0].matchedRoute?.versionOrUrl).toBe(
      'https://cdn.example.com/shop-1.js',
    );
    expect(instance.options.remotes).toEqual([
      { name: 'shop', entry: 'https://cdn.example.com/shop-1.js' },
    ]);

    // 2. Sub-app publishes shop-2.js under s2 -> discover /shop/b merges and force-updates remote without MODULE_CONFLICT
    currentSid = 's2';
    currentShopEntry = 'https://cdn.example.com/shop-2.js';
    const second = await store.discover({ pathname: '/shop/b' });
    expect(second.contexts[0].sid).toBe('s2');
    expect(second.contexts[0].matchedRoute?.versionOrUrl).toBe(
      'https://cdn.example.com/shop-2.js',
    );
    expect(instance.registerRemotes).toHaveBeenLastCalledWith(
      [{ name: 'shop', entry: 'https://cdn.example.com/shop-2.js' }],
      { force: true },
    );
    expect(instance.options.remotes).toEqual([
      { name: 'shop', entry: 'https://cdn.example.com/shop-2.js' },
    ]);
    expect(store.getResolvedRouteSync('root', 'shop/*')?.versionOrUrl).toBe(
      'https://cdn.example.com/shop-2.js',
    );
  });

  it('preserves raw encoded dynamic params including %2F across nested child discovery and cached chains', async () => {
    const instance = createMockMFInstance();
    const seenChildCalls: Array<{ basename: string; mountId: string }> = [];
    const store = createDiscoveryStore({
      isBrowser: false,
      getInstance: () => instance as any,
      resolver: {
        default: async ctx => {
          if (ctx.consumer === null) {
            return {
              routes: [
                makeRoute('shop/:store/*', 'shop', {
                  discoverChildren: true,
                }),
              ],
            };
          }
          seenChildCalls.push({
            basename: ctx.basename,
            mountId: ctx.mountId,
          });
          return {
            routes: [
              makeRoute('detail/*', 'detail', {
                discoverChildren: false,
              }),
            ],
          };
        },
      },
    });

    for (const [pathname, expectedBasename] of [
      ['/shop/a%23b/detail/item', '/shop/a%23b'],
      ['/shop/a%2Fb/detail/item', '/shop/a%2Fb'],
      ['/shop/a%252Fb/detail/item', '/shop/a%252Fb'],
    ] as const) {
      const result = await store.discover({ pathname });
      expect(result.contexts).toHaveLength(2);
      expect(result.contexts[0].matchedRoute?.route).toBe('shop/:store/*');
      expect(result.contexts[1].basename).toBe(expectedBasename);
      expect(result.contexts[1].mountId).toBe(
        `root::${expectedBasename}::shop::./App`,
      );
      expect(result.contexts[1].matchedRoute?.route).toBe('detail/*');

      const cached = await store.discover({ pathname });
      expect(cached.contexts).toHaveLength(2);
      expect(cached.contexts[1].matchedRoute?.route).toBe('detail/*');
    }

    expect(seenChildCalls).toEqual([
      {
        basename: '/shop/a%23b',
        mountId: 'root::/shop/a%23b::shop::./App',
      },
      {
        basename: '/shop/a%2Fb',
        mountId: 'root::/shop/a%2Fb::shop::./App',
      },
      {
        basename: '/shop/a%252Fb',
        mountId: 'root::/shop/a%252Fb::shop::./App',
      },
    ]);
  });
});
