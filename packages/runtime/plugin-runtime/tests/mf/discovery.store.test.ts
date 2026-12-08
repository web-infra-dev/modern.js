import { describe, expect, it, rs } from '@rstest/core';
import {
  DiscoveryError,
  createDiscoveryStore,
  createSnapshotExpiredError,
  isSnapshotExpiredError,
  type DiscoveryContext,
  type RemoteRoute,
} from '../../src/mf';

function createMockMFInstance() {
  const remotes: Array<{
    name: string;
    entry?: string;
    version?: string;
    alias?: string;
  }> = [];
  return {
    options: { remotes },
    registerRemotes: rs.fn((items: typeof remotes) => {
      for (const item of items) {
        if (!remotes.some(existing => existing.name === item.name)) {
          remotes.push(item);
        }
      }
    }),
  };
}

describe('MF applications discovery store', () => {
  it('discovers multi-layer routes on demand and stops at discoverChildren=false', async () => {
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
                {
                  route: 'shops/:shopId/*',
                  moduleName: 'shop',
                  expose: './App',
                  versionOrUrl:
                    'https://cdn.example.com/shop/v1/mf-manifest.json',
                  discoverChildren: true,
                },
              ],
            };
          }
          if (ctx.consumer.moduleName === 'shop') {
            return {
              routes: [
                {
                  route: 'recommend/*',
                  moduleName: 'recommendation',
                  expose: './App',
                  versionOrUrl:
                    'https://cdn.example.com/recommendation/v1/mf-manifest.json',
                  discoverChildren: false,
                },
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
      pathname: '/shops/42/recommend/detail',
      mountId: 'root',
    });
    expect(calls[1]).toMatchObject({
      consumer: 'shop',
      basename: '/shops/42',
      pathname: '/shops/42/recommend/detail',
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

    // Second default query for same target uses cache with 0 hook calls.
    await store.discover({
      pathname: '/shops/42/recommend/detail',
      search: '?tab=specs',
    });
    expect(calls).toHaveLength(2);
  });

  it('prunes revoked routes on reload without deleting other cached targets', async () => {
    const instance = createMockMFInstance();
    let shopEnabled = true;

    const store = createDiscoveryStore({
      isBrowser: true,
      getInstance: () => instance as any,
      resolver: {
        default: async ctx => {
          if (ctx.pathname.startsWith('/shop')) {
            return {
              routes: shopEnabled
                ? [
                    {
                      route: 'shop/*',
                      moduleName: 'shop',
                      expose: './App',
                      versionOrUrl:
                        'https://cdn.example.com/shop/mf-manifest.json',
                      discoverChildren: false,
                    },
                  ]
                : [],
            };
          }
          if (ctx.pathname.startsWith('/orders')) {
            return {
              routes: [
                {
                  route: 'orders/*',
                  moduleName: 'orders',
                  expose: './App',
                  versionOrUrl:
                    'https://cdn.example.com/orders/mf-manifest.json',
                  discoverChildren: false,
                },
              ],
            };
          }
          return { routes: [] };
        },
      },
    });

    await store.discover({ pathname: '/shop/home' });
    await store.discover({ pathname: '/orders/list' });
    expect(
      store
        .getRoutesForMount('root')
        .map(r => r.moduleName)
        .sort(),
    ).toEqual(['orders', 'shop']);

    shopEnabled = false;
    await store.discover({
      pathname: '/shop/home',
      cache: 'reload',
    });
    expect(store.getRoutesForMount('root').map(r => r.moduleName)).toEqual([
      'orders',
    ]);
  });

  it('rejects missing discoverChildren, conflicting versions, unresolved semver, and cycles', async () => {
    const instance = createMockMFInstance();

    const missingFlagStore = createDiscoveryStore({
      isBrowser: true,
      getInstance: () => instance as any,
      resolver: {
        default: async () => ({
          routes: [
            {
              route: 'shop/*',
              moduleName: 'shop',
              expose: './App',
              versionOrUrl: 'https://cdn.example.com/shop/mf-manifest.json',
            } as unknown as RemoteRoute,
          ],
        }),
      },
    });
    await expect(
      missingFlagStore.discover({ pathname: '/shop' }),
    ).rejects.toMatchObject({ code: 'MISSING_DISCOVER_CHILDREN' });

    const conflictStore = createDiscoveryStore({
      isBrowser: true,
      getInstance: () => instance as any,
      resolver: {
        default: async () => ({
          routes: [
            {
              route: 'shop-a/*',
              moduleName: 'shop',
              expose: './App',
              versionOrUrl: 'https://cdn.example.com/shop/v1/mf-manifest.json',
              discoverChildren: false,
            },
            {
              route: 'shop-b/*',
              moduleName: 'shop',
              expose: './App',
              versionOrUrl: 'https://cdn.example.com/shop/v2/mf-manifest.json',
              discoverChildren: false,
            },
          ],
        }),
      },
    });
    await expect(
      conflictStore.discover({ pathname: '/shop-a' }),
    ).rejects.toMatchObject({ code: 'MODULE_CONFLICT' });

    const unresolvedVersionStore = createDiscoveryStore({
      isBrowser: true,
      getInstance: () => instance as any,
      resolver: {
        default: async () => ({
          routes: [
            {
              route: 'shop/*',
              moduleName: 'unlisted_shop_module',
              expose: './App',
              versionOrUrl: '1.2.3',
              discoverChildren: false,
            },
          ],
        }),
      },
    });
    await expect(
      unresolvedVersionStore.discover({ pathname: '/shop' }),
    ).rejects.toMatchObject({ code: 'UNRESOLVED_VERSION' });

    const cycleStore = createDiscoveryStore({
      isBrowser: true,
      getInstance: () => instance as any,
      resolver: {
        default: async () => ({
          routes: [
            {
              route: 'loop/*',
              moduleName: 'loopApp',
              expose: './App',
              versionOrUrl: 'https://cdn.example.com/loop/mf-manifest.json',
              discoverChildren: true,
            },
          ],
        }),
      },
      maxDepth: 3,
    });
    await expect(
      cycleStore.discover({ pathname: '/loop/loop/loop/loop' }),
    ).rejects.toMatchObject({ code: 'MAX_DEPTH_EXCEEDED' });
  });

  it('dedupes shared in-flight requests and keeps other callers alive when one aborts', async () => {
    const instance = createMockMFInstance();
    let resolveLoad!: (routes: RemoteRoute[]) => void;
    let loadCount = 0;

    const store = createDiscoveryStore({
      isBrowser: true,
      getInstance: () => instance as any,
      resolver: {
        default: async () => {
          loadCount += 1;
          const routes = await new Promise<RemoteRoute[]>(resolve => {
            resolveLoad = resolve;
          });
          return { routes };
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

    resolveLoad([
      {
        route: 'shop/*',
        moduleName: 'shop',
        expose: './App',
        versionOrUrl: 'https://cdn.example.com/shop/mf-manifest.json',
        discoverChildren: false,
      },
    ]);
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
    const deferred = await browserDeferStore.discover({
      pathname: '/shop',
    });
    expect(deferred.target.pathname).toBe('/shop');
    expect(reloadFn).not.toHaveBeenCalled();

    const browserReloadStore = createDiscoveryStore({
      isBrowser: true,
      reloadPage: reloadFn,
      resolver: {
        default: async () => {
          throw expiredErr;
        },
      },
    });
    await expect(
      browserReloadStore.discover({ pathname: '/shop' }),
    ).rejects.toThrow('Deployment changed');
    expect(reloadFn).toHaveBeenCalledTimes(1);
  });

  it('dehydrates SSR state without request secrets and hydrates browser with 0 load calls', async () => {
    const serverInstance = createMockMFInstance();
    const browserInstance = createMockMFInstance();
    let lifecycleHydrated: unknown;

    const serverStore = createDiscoveryStore({
      isBrowser: false,
      request: new Request('https://portal.test/shop/item', {
        headers: { cookie: 'secret=token' },
      }),
      getInstance: () => serverInstance as any,
      resolver: {
        default: async ctx => {
          expect(ctx.request?.headers.get('cookie')).toBe('secret=token');
          return {
            routes: [
              {
                route: 'shop/*',
                moduleName: 'shop',
                expose: './App',
                versionOrUrl: 'https://cdn.example.com/shop/mf-manifest.json',
                discoverChildren: false,
              },
            ],
          };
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
      {
        name: 'shop',
        entry: 'https://cdn.example.com/shop/mf-manifest.json',
      },
    ]);

    const res = await browserStore.discover({
      pathname: '/shop/item',
    });
    expect(browserLoad).not.toHaveBeenCalled();
    expect((res.contexts[0].routes[0] as RemoteRoute).moduleName).toBe('shop');
  });

  it('decouples route skeletons from moduleInfo and lazily registers only matched/activated modules without throwing UNRESOLVED_VERSION for siblings', async () => {
    const instance = createMockMFInstance();
    const store = createDiscoveryStore({
      isBrowser: false,
      strategy: 'matched-then-idle',
      getInstance: () => instance as any,
      resolver: {
        default: async () => ({
          sid: 'sid-100',
          routes: [
            {
              route: 'shop/*',
              moduleName: 'shop',
              expose: './App',
              versionOrUrl: '1.0.0',
              discoverChildren: false,
              title: 'Shop',
              meta: { icon: 'cart' },
            },
            // Pure skeleton sibling without moduleName/expose/versionOrUrl
            {
              route: 'orders/*',
              title: 'Orders',
              meta: { icon: 'box' },
            },
            // Versioned sibling whose moduleInfo is intentionally omitted on initial load
            {
              route: 'billing/*',
              moduleName: 'billing',
              expose: './App',
              versionOrUrl: '2.0.0',
              discoverChildren: false,
            },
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
              remoteTypesZip: 'types.zip',
              consumerList: ['portal'],
              shared: [],
              remotesInfo: {
                ui_lib: { matchedVersion: '3.0.0' },
              },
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
    // Only matched `shop` is registered — unmatched `billing` and skeleton `orders` are NOT!
    expect(instance.options.remotes).toEqual([
      { name: 'shop', version: '1.0.0' },
    ]);

    // Dehydrated SSR payload strips unmatched siblings to pure skeletons & slims moduleInfo to sync-only.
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
      {
        route: 'orders/*',
        title: 'Orders',
        meta: { icon: 'box' },
      },
      {
        route: 'billing/*',
      },
    ]);
    expect(Object.keys(serialized.moduleInfo || {}).sort()).toEqual([
      'portal',
      'shop:1.0.0',
      'ui_lib:3.0.0',
    ]);
    const dehydratedShop = serialized.moduleInfo?.['shop:1.0.0'] as any;
    expect(dehydratedShop.publicPath).toBe('https://cdn.example.com/shop/');
    expect(dehydratedShop.getPublicPath).toBeUndefined();
    expect(dehydratedShop.remoteEntryType).toBeUndefined();
    expect(dehydratedShop.remoteTypes).toBeUndefined();
    expect(dehydratedShop.shared).toBeUndefined();
    expect(dehydratedShop.modules[0]).toEqual({
      moduleName: 'App',
      modulePath: './App',
      render: 'bridge',
      servicePath: '/__mf_service/App',
      assets: {
        js: { sync: ['shop.sync.js'] },
        css: { sync: ['shop.sync.css'] },
      },
    });
  });

  it('runs Stage 2 idle low-priority completion after hydration and only registers sibling remotes on activation', async () => {
    const instance = createMockMFInstance();
    let queuedIdle: (() => void) | undefined;
    const seenCalls: Array<{
      phase: string;
      priority?: string;
      sid?: string;
    }> = [];

    const store = createDiscoveryStore({
      isBrowser: true,
      strategy: 'matched-then-idle',
      getInstance: () => instance as any,
      scheduleIdle: cb => {
        queuedIdle = cb;
        return 1;
      },
      cancelIdle: () => {
        queuedIdle = undefined;
      },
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
              {
                route: 'shop/*',
                moduleName: 'shop',
                expose: './App',
                versionOrUrl: '1.0.0',
                discoverChildren: false,
              },
              {
                route: 'orders/*',
                moduleName: 'orders',
                expose: './App',
                versionOrUrl: '2.0.0',
                discoverChildren: false,
              },
              {
                route: 'billing/*',
                moduleName: 'billing',
                expose: './App',
                versionOrUrl: '3.0.0',
                discoverChildren: false,
              },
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

    store.hydrate({
      version: 1,
      target: { pathname: '/shop/home', search: '' },
      contexts: [
        {
          mountId: 'root',
          consumer: null,
          basename: '/',
          sid: 'sid-1',
          hasCompletion: true,
          routes: [
            {
              route: 'shop/*',
              moduleName: 'shop',
              expose: './App',
              versionOrUrl: '1.0.0',
              discoverChildren: false,
            },
            { route: 'orders/*', title: 'Orders' },
            { route: 'billing/*', title: 'Billing' },
          ],
        },
      ],
      moduleInfo: {
        'shop:1.0.0': {
          version: '1.0.0',
          globalName: 'shop',
          remoteEntry: 'https://cdn.example.com/shop/remoteEntry.js',
          modules: [],
        },
      },
    });

    // Only matched `shop` registered initially; idle completion is queued.
    expect(instance.options.remotes).toEqual([
      { name: 'shop', version: '1.0.0' },
    ]);
    expect(queuedIdle).toBeDefined();
    expect(seenCalls).toHaveLength(0);

    // Trigger idle callback -> fires single low-priority completion with sid-1.
    queuedIdle!();
    await new Promise(resolve => setTimeout(resolve, 10));

    expect(seenCalls).toEqual([
      { phase: 'completion', priority: 'low', sid: 'sid-1' },
    ]);
    // Siblings are indexed in memory ONLY — still NOT registered on MF instance!
    expect(instance.options.remotes).toEqual([
      { name: 'shop', version: '1.0.0' },
    ]);
    expect(store.getResolvedRouteSync('root', 'orders/*')?.moduleName).toBe(
      'orders',
    );
    expect(store.getResolvedRouteSync('root', 'orders/*')?.title).toBe(
      'Orders',
    );

    // Clicking /orders hits memory synchronously with 0 extra network calls and activates ONLY orders.
    const resolvedOrders = await store.ensureRouteResolved('/orders/42');
    expect(resolvedOrders?.moduleName).toBe('orders');
    expect(seenCalls).toHaveLength(1);
    expect(instance.options.remotes).toEqual([
      { name: 'shop', version: '1.0.0' },
      { name: 'orders', version: '2.0.0' },
    ]);
  });

  it('cancels queued idle callback and escalates completion to priority: high on immediate click', async () => {
    const instance = createMockMFInstance();
    let idleCancelled = false;
    let queuedIdle: (() => void) | undefined;
    const seenCalls: Array<{
      phase: string;
      priority?: string;
      sid?: string;
    }> = [];

    const store = createDiscoveryStore({
      isBrowser: true,
      strategy: 'matched-then-idle',
      getInstance: () => instance as any,
      scheduleIdle: cb => {
        queuedIdle = cb;
        return 77;
      },
      cancelIdle: handle => {
        if (handle === 77) {
          idleCancelled = true;
          queuedIdle = undefined;
        }
      },
      resolver: {
        loadCompletion: async ctx => {
          seenCalls.push({
            phase: ctx.phase,
            priority: ctx.priority,
            sid: ctx.sid,
          });
          return {
            sid: 'sid-esc',
            routes: [
              {
                route: 'orders/*',
                moduleName: 'orders',
                expose: './App',
                versionOrUrl: 'https://cdn.example.com/orders/remoteEntry.js',
                discoverChildren: false,
              },
            ],
          };
        },
      },
    });

    store.hydrate({
      version: 1,
      target: { pathname: '/shop', search: '' },
      contexts: [
        {
          mountId: 'root',
          consumer: null,
          basename: '/',
          sid: 'sid-esc',
          hasCompletion: true,
          routes: [
            {
              route: 'shop/*',
              moduleName: 'shop',
              expose: './App',
              versionOrUrl: 'https://cdn.example.com/shop/remoteEntry.js',
              discoverChildren: false,
            },
            { route: 'orders/*', title: 'Orders' },
          ],
        },
      ],
    });

    expect(queuedIdle).toBeDefined();
    // User clicks immediately before idle callback fires.
    const resolved = await store.ensureRouteResolved('/orders/9');
    expect(idleCancelled).toBe(true);
    expect(resolved?.moduleName).toBe('orders');
    expect(seenCalls).toEqual([
      { phase: 'completion', priority: 'high', sid: 'sid-esc' },
    ]);
  });

  it('races in-flight low-priority completion against high-priority single-route request (both single-wins and completion-wins)', async () => {
    // Scenario A: single-route wins first -> mounts immediately while completion finishes silently in background.
    const instanceA = createMockMFInstance();
    let queuedIdleA: (() => void) | undefined;
    let resolveCompletionA!: (val: any) => void;
    let resolveRouteA!: (val: any) => void;
    const callsA: Array<{ phase: string; priority?: string; sid?: string }> =
      [];

    const storeA = createDiscoveryStore({
      isBrowser: true,
      strategy: 'matched-then-idle',
      getInstance: () => instanceA as any,
      scheduleIdle: cb => {
        queuedIdleA = cb;
        return 1;
      },
      cancelIdle: () => {
        queuedIdleA = undefined;
      },
      resolver: {
        loadCompletion: async ctx => {
          callsA.push({
            phase: ctx.phase,
            priority: ctx.priority,
            sid: ctx.sid,
          });
          return new Promise(resolve => {
            resolveCompletionA = resolve;
          });
        },
        loadRoute: async ctx => {
          callsA.push({
            phase: ctx.phase,
            priority: ctx.priority,
            sid: ctx.sid,
          });
          return new Promise(resolve => {
            resolveRouteA = resolve;
          });
        },
      },
    });

    storeA.hydrate({
      version: 1,
      target: { pathname: '/shop', search: '' },
      contexts: [
        {
          mountId: 'root',
          consumer: null,
          basename: '/',
          sid: 'sid-race',
          hasCompletion: true,
          routes: [
            {
              route: 'shop/*',
              moduleName: 'shop',
              expose: './App',
              versionOrUrl: 'https://cdn.example.com/shop/remoteEntry.js',
              discoverChildren: false,
            },
            { route: 'orders/*' },
            { route: 'billing/*' },
          ],
        },
      ],
    });

    // Start low-priority background completion (in-flight).
    queuedIdleA!();
    expect(callsA).toEqual([
      { phase: 'completion', priority: 'low', sid: 'sid-race' },
    ]);

    // Click /orders while completion is in-flight -> triggers concurrent high-priority single-route.
    const ordersPromise = storeA.ensureRouteResolved('/orders/1');
    // Deduplication: second caller for same route joins the same promise.
    const ordersPromise2 = storeA.ensureRouteResolved('/orders/2');
    expect(ordersPromise).toBe(ordersPromise2);
    expect(callsA).toEqual([
      { phase: 'completion', priority: 'low', sid: 'sid-race' },
      { phase: 'route', priority: 'high', sid: 'sid-race' },
    ]);

    // Single-route resolves first!
    resolveRouteA({
      sid: 'sid-race',
      routes: [
        {
          route: 'orders/*',
          moduleName: 'orders',
          expose: './App',
          versionOrUrl: 'https://cdn.example.com/orders/remoteEntry.js',
          discoverChildren: false,
        },
      ],
    });
    const ordersResolved = await ordersPromise;
    expect(ordersResolved?.moduleName).toBe('orders');
    expect(storeA.getResolvedRouteSync('root', 'billing/*')).toBeUndefined();

    // Background completion finishes silently later and fills the cache for billing!
    resolveCompletionA({
      sid: 'sid-race',
      routes: [
        {
          route: 'orders/*',
          moduleName: 'orders',
          expose: './App',
          versionOrUrl: 'https://cdn.example.com/orders/remoteEntry.js',
          discoverChildren: false,
        },
        {
          route: 'billing/*',
          moduleName: 'billing',
          expose: './App',
          versionOrUrl: 'https://cdn.example.com/billing/remoteEntry.js',
          discoverChildren: false,
        },
      ],
    });
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(storeA.getResolvedRouteSync('root', 'billing/*')?.moduleName).toBe(
      'billing',
    );

    // Scenario B: full completion wins first -> single-route AbortSignal is aborted!
    const instanceB = createMockMFInstance();
    let queuedIdleB: (() => void) | undefined;
    let resolveCompletionB!: (val: any) => void;
    let routeSignalB: AbortSignal | undefined;

    const storeB = createDiscoveryStore({
      isBrowser: true,
      strategy: 'matched-then-idle',
      getInstance: () => instanceB as any,
      scheduleIdle: cb => {
        queuedIdleB = cb;
        return 2;
      },
      cancelIdle: () => {
        queuedIdleB = undefined;
      },
      resolver: {
        loadCompletion: async () =>
          new Promise(resolve => {
            resolveCompletionB = resolve;
          }),
        loadRoute: async ctx => {
          routeSignalB = ctx.signal;
          return new Promise(() => {});
        },
      },
    });

    storeB.hydrate({
      version: 1,
      target: { pathname: '/shop', search: '' },
      contexts: [
        {
          mountId: 'root',
          consumer: null,
          basename: '/',
          sid: 'sid-race-b',
          hasCompletion: true,
          routes: [
            {
              route: 'shop/*',
              moduleName: 'shop',
              expose: './App',
              versionOrUrl: 'https://cdn.example.com/shop/remoteEntry.js',
              discoverChildren: false,
            },
            { route: 'orders/*' },
          ],
        },
      ],
    });

    queuedIdleB!();
    const pendingB = storeB.ensureRouteResolved('/orders/5');
    expect(routeSignalB?.aborted).toBe(false);

    // Full completion resolves first!
    resolveCompletionB({
      sid: 'sid-race-b',
      routes: [
        {
          route: 'orders/*',
          moduleName: 'orders',
          expose: './App',
          versionOrUrl: 'https://cdn.example.com/orders/remoteEntry.js',
          discoverChildren: false,
        },
      ],
    });

    const winnerB = await pendingB;
    expect(winnerB?.moduleName).toBe('orders');
    expect(routeSignalB?.aborted).toBe(true);
  });

  it('triggers onSnapshotExpired when completion or route resolution returns a drifted sid', async () => {
    const reloadFn = rs.fn();
    const expiredEvents: Array<{ expectedSid?: string; receivedSid?: string }> =
      [];

    const store = createDiscoveryStore({
      isBrowser: true,
      strategy: 'on-demand',
      reloadPage: reloadFn,
      resolver: {
        default: async () => ({
          sid: 'sid-v2',
          routes: [
            {
              route: 'orders/*',
              moduleName: 'orders',
              expose: './App',
              versionOrUrl: 'https://cdn.example.com/orders/remoteEntry.js',
              discoverChildren: false,
            },
          ],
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

    store.hydrate({
      version: 1,
      target: { pathname: '/shop', search: '' },
      contexts: [
        {
          mountId: 'root',
          consumer: null,
          basename: '/',
          sid: 'sid-v1',
          routes: [
            {
              route: 'shop/*',
              moduleName: 'shop',
              expose: './App',
              versionOrUrl: 'https://cdn.example.com/shop/remoteEntry.js',
              discoverChildren: false,
            },
            { route: 'orders/*' },
          ],
        },
      ],
    });

    await expect(store.ensureRouteResolved('/orders/1')).rejects.toThrow(
      /sid changed from "sid-v1" to "sid-v2"/,
    );
    expect(expiredEvents).toEqual([
      { expectedSid: 'sid-v1', receivedSid: 'sid-v2' },
    ]);
    expect(reloadFn).toHaveBeenCalledTimes(1);
  });

  it('supports on-demand strategy with prefetch (and preloadRemote) as well as eager strategy', async () => {
    // 1. on-demand: never schedules idle completion; prefetch warms metadata & preloadRemote.
    const preloadRemote = rs.fn(async () => {});
    const onDemandInstance = {
      ...createMockMFInstance(),
      preloadRemote,
    };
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
            return {
              sid: 'od-1',
              routes: [
                {
                  route: 'orders/*',
                  moduleName: 'orders',
                  expose: './App',
                  versionOrUrl: 'https://cdn.example.com/orders/remoteEntry.js',
                  discoverChildren: false,
                },
              ],
            };
          }
          return {
            sid: 'od-1',
            routes: [
              {
                route: 'shop/*',
                moduleName: 'shop',
                expose: './App',
                versionOrUrl: 'https://cdn.example.com/shop/remoteEntry.js',
                discoverChildren: false,
              },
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

    // Subsequent ensureRouteResolved hits memory with 0 extra network calls.
    await onDemandStore.ensureRouteResolved('/orders/detail');
    expect(onDemandCalls).toHaveLength(2);

    // 2. eager: calls resolver with phase: 'eager' and registers all remotes upfront.
    const eagerInstance = createMockMFInstance();
    const eagerPhases: string[] = [];
    const eagerStore = createDiscoveryStore({
      isBrowser: true,
      strategy: 'eager',
      scheduleIdle: scheduleIdleSpy,
      getInstance: () => eagerInstance as any,
      resolver: {
        default: async ctx => {
          eagerPhases.push(ctx.phase);
          return {
            routes: [
              {
                route: 'shop/*',
                moduleName: 'shop',
                expose: './App',
                versionOrUrl: 'https://cdn.example.com/shop/remoteEntry.js',
                discoverChildren: false,
              },
              {
                route: 'orders/*',
                moduleName: 'orders',
                expose: './App',
                versionOrUrl: 'https://cdn.example.com/orders/remoteEntry.js',
                discoverChildren: false,
              },
            ],
          };
        },
      },
    });

    await eagerStore.discover({ pathname: '/shop/home' });
    expect(eagerPhases).toEqual(['eager']);
    expect(scheduleIdleSpy).not.toHaveBeenCalled();
    expect(eagerInstance.options.remotes.map(r => r.name).sort()).toEqual([
      'orders',
      'shop',
    ]);
  });

  it('slims moduleInfo by default in eager dehydrate and respects explicit hasCompletion: false for SSR-only resolvers', async () => {
    // 1. eager strategy slims moduleInfo by default (sync-only, strips async/shared/default remoteEntryType)
    const eagerInstance = createMockMFInstance();
    const eagerServerStore = createDiscoveryStore({
      isBrowser: false,
      strategy: 'eager',
      getInstance: () => eagerInstance as any,
      resolver: {
        default: async () => ({
          routes: [
            {
              route: 'shop/*',
              moduleName: 'shop',
              expose: './App',
              versionOrUrl: '1.0.0',
              discoverChildren: false,
            },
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
        }),
      },
    });
    await eagerServerStore.discover({ pathname: '/shop' });
    const eagerDehydrated = eagerServerStore.dehydrate()!;
    const eagerShop = eagerDehydrated.moduleInfo?.['shop:1.0.0'] as any;
    expect(eagerShop.remoteEntryType).toBeUndefined();
    expect(eagerShop.remoteTypes).toBeUndefined();
    expect(eagerShop.shared).toBeUndefined();
    expect(eagerShop.modules[0].assets.js.async).toBeUndefined();
    expect(eagerShop.modules[0].assets.js.sync).toEqual(['shop.sync.js']);

    // 2. Explicit hasCompletion: false with fully resolved routes skips client completion even under matched-then-idle
    const ssrOnlyInstance = createMockMFInstance();
    const ssrStore = createDiscoveryStore({
      isBrowser: false,
      strategy: 'matched-then-idle',
      getInstance: () => ssrOnlyInstance as any,
      resolver: {
        default: async () => ({
          hasCompletion: false,
          routes: [
            {
              route: 'shop/*',
              moduleName: 'shop',
              expose: './App',
              versionOrUrl: 'https://cdn.example.com/shop/remoteEntry.js',
              discoverChildren: false,
            },
            {
              route: 'orders/*',
              moduleName: 'orders',
              expose: './App',
              versionOrUrl: 'https://cdn.example.com/orders/remoteEntry.js',
              discoverChildren: false,
            },
          ],
        }),
      },
    });
    await ssrStore.discover({ pathname: '/shop' });
    const ssrState = ssrStore.dehydrate()!;
    expect(ssrState.contexts[0].hasCompletion).toBe(false);
    expect(ssrState.contexts[0].routes).toHaveLength(2);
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
      resolver: {
        default: browserLoadSpy,
        loadCompletion: browserLoadSpy,
      },
    });
    browserStore.hydrate(ssrState);
    expect(browserIdleSpy).not.toHaveBeenCalled();
    expect(browserLoadSpy).not.toHaveBeenCalled();
  });
});
