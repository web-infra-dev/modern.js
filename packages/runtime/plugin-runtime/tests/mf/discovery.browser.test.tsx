import React from 'react';
import {
  Outlet,
  useLoaderData,
  useNavigate,
} from '@modern-js/runtime-utils/router';
import { afterEach, describe, expect, it, rs } from '@rstest/core';
import { helpers, init } from '@module-federation/enhanced/runtime';
import { render as browserRender } from '../../src/core/browser';
import { setGlobalContext } from '../../src/core/context';
import {
  createRuntime,
  registerRuntimeDefinition,
} from '../../src/core/plugin';
import { createRoot as createModernRoot } from '../../src/core/react';
import {
  createScopedRoot,
  type ScopedRootDefinition,
} from '../../src/core/react/scope';
import {
  mfDiscoveryPlugin,
  render as bridgeRender,
  useDiscovery,
  type SerializedApplicationsState,
} from '../../src/mf';
import routerPlugin from '../../src/router/internal';

const DISCOVERY_DATA_SCRIPT_ID = '__MODERN_DISCOVERY_DATA__';
const INTERNAL_MOUNT_ID_KEY = '__modern_mf_mount_id__';
const INTERNAL_CONSUMER_KEY = '__modern_mf_consumer__';

const tick = (ms = 40) => new Promise(resolve => setTimeout(resolve, ms));
const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) {
    try {
      fn();
    } catch {
      // ignore test cleanup error
    }
  }
  delete (globalThis as Record<symbol, unknown>)[
    Symbol.for('modern-js.mf.applications.browser-store')
  ];
  document.getElementById(DISCOVERY_DATA_SCRIPT_ID)?.remove();
  delete (window as any)[DISCOVERY_DATA_SCRIPT_ID];
  helpers.global.resetFederationGlobalInfo();
});

function setupMockFederationHost(
  modules: Record<string, Record<string, unknown>>,
) {
  return init({
    name: 'portal',
    remotes: [],
    plugins: [
      {
        name: 'test-remote-loader',
        beforeLoadRemote({ id }) {
          const mod = modules[id];
          if (!mod) return;
          return {
            factory: () => mod,
          };
        },
      },
    ],
  });
}

describe('MF applications browser integration', () => {
  it('discovers dynamic routes on CSR mount, supports client navigation, and exposes useDiscovery + loader context', async () => {
    window.history.replaceState(null, '', '/');

    setupMockFederationHost({
      'shop/App': {
        default: function ShopPage({ region }: { region?: string }) {
          const apps = useDiscovery();
          return (
            <div data-testid="shop-page">
              {`Shop:${region || 'default'}:${String(typeof apps.discover === 'function')}`}
            </div>
          );
        },
      },
    });

    const load = rs.fn(async (ctx: any) => {
      if (ctx.pathname.startsWith('/shop')) {
        return {
          routes: [
            {
              route: 'shop/*',
              moduleName: 'shop',
              expose: './App',
              versionOrUrl: 'https://cdn.example.com/shop/remoteEntry.js',
              discoverChildren: false,
              props: { region: 'cn' },
            },
          ],
        };
      }
      return { routes: [] };
    });

    let nav!: ReturnType<typeof useNavigate>;
    let loaderHadApplications = false;

    function RootLayout() {
      nav = useNavigate();
      return (
        <div data-testid="portal-layout">
          <Outlet />
        </div>
      );
    }
    function HomePage() {
      const data = useLoaderData() as { hasApps: boolean };
      return <div data-testid="home">{`Home:${String(data.hasApps)}`}</div>;
    }

    setGlobalContext({
      entryName: 'index',
      basename: '/',
      routes: [
        {
          id: 'root_layout',
          type: 'nested',
          isRoot: true,
          path: '/',
          component: RootLayout,
          children: [
            {
              id: 'home',
              type: 'nested',
              index: true,
              component: HomePage,
              loader: ({ context }: any) => {
                loaderHadApplications =
                  typeof context?.discovery?.discover === 'function';
                return { hasApps: loaderHadApplications };
              },
            },
          ],
        },
      ],
    });
    registerRuntimeDefinition((context, instancePlugins) =>
      createRuntime(
        [mfDiscoveryPlugin({ resolver: { default: load } }), routerPlugin({})],
        undefined,
        context,
        instancePlugins,
      ),
    );

    const ModernRoot = createModernRoot();
    const container = document.createElement('div');
    document.body.append(container);
    const root = await browserRender(<ModernRoot />, container);
    cleanups.push(() => {
      root.unmount();
      container.remove();
    });
    await expect.poll(() => container.textContent).toContain('Home:true');
    expect(loaderHadApplications).toBe(true);
    expect(load).toHaveBeenCalledTimes(1);

    await nav('/shop/welcome');
    await expect.poll(() => container.textContent).toContain('Shop:cn:true');
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('respects autoRoutes=false by preparing metadata without installing routes', async () => {
    window.history.replaceState(null, '', '/shop/item');

    const instance = setupMockFederationHost({});
    const load = rs.fn(async () => ({
      routes: [
        {
          route: 'shop/*',
          moduleName: 'shop',
          expose: './App',
          versionOrUrl: 'https://cdn.example.com/shop/remoteEntry.js',
          discoverChildren: false,
        },
      ],
    }));

    function RootLayout() {
      const apps = useDiscovery();
      const routes = apps.getRoutesForMount('root');
      return (
        <div>
          <span data-testid="discovered-count">{routes.length}</span>
          <Outlet />
        </div>
      );
    }

    setGlobalContext({
      entryName: 'index',
      basename: '/',
      routes: [
        {
          id: 'root_layout',
          type: 'nested',
          isRoot: true,
          path: '/',
          component: RootLayout,
          children: [
            {
              id: 'fallback',
              type: 'nested',
              path: '*',
              component: () => <div>LocalFallback</div>,
            },
          ],
        },
      ],
    });
    registerRuntimeDefinition((context, instancePlugins) =>
      createRuntime(
        [
          mfDiscoveryPlugin({
            resolver: { default: load },
            autoRoutes: false,
          }),
          routerPlugin({}),
        ],
        undefined,
        context,
        instancePlugins,
      ),
    );

    const ModernRoot = createModernRoot();
    const container = document.createElement('div');
    document.body.append(container);
    const root = await browserRender(<ModernRoot />, container);
    cleanups.push(() => {
      root.unmount();
      container.remove();
    });
    await tick(60);

    expect(load).toHaveBeenCalledTimes(1);
    expect(instance.options.remotes.some(r => r.name === 'shop')).toBe(true);
    expect(container.textContent).toContain('1');
    expect(container.textContent).toContain('LocalFallback');
  });

  it('hydrates from SSR script with 0 load() calls', async () => {
    window.history.replaceState(null, '', '/shop/page');
    setupMockFederationHost({
      'shop/App': {
        default: () => <div>HydratedShop</div>,
      },
    });

    const serialized: SerializedApplicationsState = {
      version: 1,
      target: { pathname: '/shop/page', search: '' },
      contexts: [
        {
          mountId: 'root',
          consumer: null,
          basename: '/',
          routes: [
            {
              route: 'shop/*',
              moduleName: 'shop',
              expose: './App',
              versionOrUrl: 'https://cdn.example.com/shop/remoteEntry.js',
              discoverChildren: false,
            },
          ],
        },
      ],
    };
    const script = document.createElement('script');
    script.id = DISCOVERY_DATA_SCRIPT_ID;
    script.type = 'application/json';
    script.textContent = JSON.stringify(serialized);
    document.head.append(script);

    const load = rs.fn(async () => ({ routes: [] }));
    setGlobalContext({
      entryName: 'index',
      basename: '/',
      routes: [
        {
          id: 'root_layout',
          type: 'nested',
          isRoot: true,
          path: '/',
          component: () => <Outlet />,
        },
      ],
    });
    registerRuntimeDefinition((context, instancePlugins) =>
      createRuntime(
        [mfDiscoveryPlugin({ resolver: { default: load } }), routerPlugin({})],
        undefined,
        context,
        instancePlugins,
      ),
    );

    const ModernRoot = createModernRoot();
    const container = document.createElement('div');
    document.body.append(container);
    const root = await browserRender(<ModernRoot />, container);
    cleanups.push(() => {
      root.unmount();
      container.remove();
    });
    await tick(80);

    expect(load).not.toHaveBeenCalled();
    expect(container.textContent).toContain('HydratedShop');
  });

  it('isolates child Bridge routes by mountId and strips internal mount metadata from business props', async () => {
    window.history.replaceState(null, '', '/');

    setupMockFederationHost({
      'cn_rec/App': {
        default: () => <div>CN-Recommendation</div>,
      },
      'us_rec/App': {
        default: () => <div>US-Recommendation</div>,
      },
    });

    const load = async (ctx: any) => {
      if (!ctx.consumer) {
        return {
          routes: [
            {
              route: 'cn-shop/*',
              moduleName: 'shop',
              expose: './App',
              versionOrUrl: 'https://cdn.example.com/shop/remoteEntry.js',
              discoverChildren: true,
            },
            {
              route: 'us-shop/*',
              moduleName: 'shop',
              expose: './App',
              versionOrUrl: 'https://cdn.example.com/shop/remoteEntry.js',
              discoverChildren: true,
            },
          ],
        };
      }
      if (ctx.basename === '/cn-shop') {
        return {
          routes: [
            {
              route: 'rec/*',
              moduleName: 'cn_rec',
              expose: './App',
              versionOrUrl: 'https://cdn.example.com/cn_rec/remoteEntry.js',
              discoverChildren: false,
            },
          ],
        };
      }
      if (ctx.basename === '/us-shop') {
        return {
          routes: [
            {
              route: 'rec/*',
              moduleName: 'us_rec',
              expose: './App',
              versionOrUrl: 'https://cdn.example.com/us_rec/remoteEntry.js',
              discoverChildren: false,
            },
          ],
        };
      }
      return { routes: [] };
    };

    let appsService!: ReturnType<typeof useDiscovery>;
    setGlobalContext({
      entryName: 'index',
      basename: '/',
      routes: [
        {
          id: 'root_layout',
          type: 'nested',
          isRoot: true,
          path: '/',
          component: () => {
            appsService = useDiscovery();
            return <div>HostShell</div>;
          },
        },
      ],
    });
    registerRuntimeDefinition((context, instancePlugins) =>
      createRuntime(
        [
          mfDiscoveryPlugin({
            resolver: { default: load },
            autoRoutes: false,
          }),
          routerPlugin({}),
        ],
        undefined,
        context,
        instancePlugins,
      ),
    );

    const HostRoot = createModernRoot();
    const hostContainer = document.createElement('div');
    document.body.append(hostContainer);
    const hostRoot = await browserRender(<HostRoot />, hostContainer);
    cleanups.push(() => {
      hostRoot.unmount();
      hostContainer.remove();
    });
    await tick(50);

    const cnRes = await appsService.discover({
      pathname: '/cn-shop/rec',
    });
    const usRes = await appsService.discover({
      pathname: '/us-shop/rec',
    });
    const cnMountId = cnRes.contexts[1].mountId;
    const usMountId = usRes.contexts[1].mountId;
    expect(cnMountId).not.toBe(usMountId);

    window.history.replaceState(null, '', '/cn-shop/rec');

    const receivedProps: Array<Record<string, unknown>> = [];
    function ShopLayout(props: Record<string, unknown>) {
      receivedProps.push(props);
      return (
        <div>
          <span>ShopLayout</span>
          <Outlet />
        </div>
      );
    }

    const shopDefinition: ScopedRootDefinition = {
      routes: [
        {
          id: 'shop_root',
          type: 'nested',
          isRoot: true,
          path: '/',
          component: ShopLayout,
        },
      ],
      selected: true,
      basename: '/',
      serverLoaders: false,
      getDataBase: () => window.location.origin,
      createRuntime: (context, instancePlugins) =>
        createRuntime([routerPlugin({})], undefined, context, instancePlugins),
    };
    const ShopRoot = createScopedRoot(shopDefinition);

    const containerCN = document.createElement('div');
    const containerUS = document.createElement('div');
    document.body.append(containerCN, containerUS);

    const rootCN = await bridgeRender(
      <ShopRoot bizLabel="china" />,
      containerCN,
      {
        rootComponent: ShopRoot,
        memoryRoute: { entryPath: '/rec' },
        basename: '/cn-shop',
        bizLabel: 'china',
        [INTERNAL_MOUNT_ID_KEY]: cnMountId,
        [INTERNAL_CONSUMER_KEY]: {
          moduleName: 'shop',
          expose: './App',
          versionOrUrl: 'https://cdn.example.com/shop/remoteEntry.js',
        },
      },
    );
    const rootUS = await bridgeRender(
      <ShopRoot bizLabel="usa" />,
      containerUS,
      {
        rootComponent: ShopRoot,
        memoryRoute: { entryPath: '/rec' },
        basename: '/us-shop',
        bizLabel: 'usa',
        [INTERNAL_MOUNT_ID_KEY]: usMountId,
        [INTERNAL_CONSUMER_KEY]: {
          moduleName: 'shop',
          expose: './App',
          versionOrUrl: 'https://cdn.example.com/shop/remoteEntry.js',
        },
      },
    );
    cleanups.push(() => {
      rootCN.unmount();
      rootUS.unmount();
      containerCN.remove();
      containerUS.remove();
    });

    await tick(80);
    expect(containerCN.textContent).toContain('CN-Recommendation');
    expect(containerCN.textContent).not.toContain('US-Recommendation');
    expect(containerUS.textContent).toContain('US-Recommendation');
    expect(containerUS.textContent).not.toContain('CN-Recommendation');

    expect(receivedProps.length).toBeGreaterThanOrEqual(2);
    for (const p of receivedProps) {
      expect(INTERNAL_MOUNT_ID_KEY in p).toBe(false);
      expect(INTERNAL_CONSUMER_KEY in p).toBe(false);
    }
    expect(receivedProps.some(p => p.bizLabel === 'china')).toBe(true);
    expect(receivedProps.some(p => p.bizLabel === 'usa')).toBe(true);
  });

  it('navigates immediately to a skeleton route with Suspense loading state and fast-lane resolution', async () => {
    window.history.replaceState(null, '', '/shop/home');
    setupMockFederationHost({
      'shop/App': {
        default: () => <div data-testid="shop">Shop-Home</div>,
      },
      'orders/App': {
        default: () => <div data-testid="orders">Orders-Loaded</div>,
      },
    });

    const serialized: SerializedApplicationsState = {
      version: 1,
      target: { pathname: '/shop/home', search: '' },
      contexts: [
        {
          mountId: 'root',
          consumer: null,
          basename: '/',
          sid: 'sid-ui-1',
          hasCompletion: true,
          routes: [
            {
              route: 'shop/*',
              moduleName: 'shop',
              expose: './App',
              versionOrUrl: 'https://cdn.example.com/shop/remoteEntry.js',
              discoverChildren: false,
              title: 'Shop',
            },
            {
              route: 'orders/*',
              title: 'Orders',
              meta: { icon: 'box' },
            },
          ],
        },
      ],
    };
    const script = document.createElement('script');
    script.id = DISCOVERY_DATA_SCRIPT_ID;
    script.type = 'application/json';
    script.textContent = JSON.stringify(serialized);
    document.head.append(script);

    let queuedIdle: (() => void) | undefined;
    const origRequestIdle = (window as any).requestIdleCallback;
    const origCancelIdle = (window as any).cancelIdleCallback;
    (window as any).requestIdleCallback = (cb: () => void) => {
      queuedIdle = cb;
      return 1;
    };
    (window as any).cancelIdleCallback = () => {
      queuedIdle = undefined;
    };
    cleanups.push(() => {
      (window as any).requestIdleCallback = origRequestIdle;
      (window as any).cancelIdleCallback = origCancelIdle;
    });

    let resolveRouteFastLane!: (value: any) => void;
    let resolveCompletion!: (value: any) => void;
    const phases: Array<{ phase: string; priority?: string }> = [];

    let nav!: ReturnType<typeof useNavigate>;
    function RootLayout() {
      nav = useNavigate();
      return (
        <div>
          <nav data-testid="active-path">{window.location.pathname}</nav>
          <Outlet />
        </div>
      );
    }

    setGlobalContext({
      entryName: 'index',
      basename: '/',
      routes: [
        {
          id: 'root_layout',
          type: 'nested',
          isRoot: true,
          path: '/',
          component: RootLayout,
        },
      ],
    });
    registerRuntimeDefinition((context, instancePlugins) =>
      createRuntime(
        [
          mfDiscoveryPlugin({
            fallback: <div data-testid="route-loading">Loading-Route...</div>,
            resolver: {
              loadCompletion: async ctx => {
                phases.push({ phase: ctx.phase, priority: ctx.priority });
                return new Promise(resolve => {
                  resolveCompletion = resolve;
                });
              },
              loadRoute: async ctx => {
                phases.push({ phase: ctx.phase, priority: ctx.priority });
                return new Promise(resolve => {
                  resolveRouteFastLane = resolve;
                });
              },
            },
          }),
          routerPlugin({}),
        ],
        undefined,
        context,
        instancePlugins,
      ),
    );

    const ModernRoot = createModernRoot();
    const container = document.createElement('div');
    document.body.append(container);
    const root = await browserRender(<ModernRoot />, container);
    cleanups.push(() => {
      root.unmount();
      container.remove();
    });

    await expect.poll(() => container.textContent).toContain('Shop-Home');
    // Start low-priority background completion (in-flight).
    expect(queuedIdle).toBeDefined();
    queuedIdle!();
    expect(phases).toEqual([{ phase: 'completion', priority: 'low' }]);

    // Click /orders/42 while completion is in-flight -> URL updates IMMEDIATELY and Suspense fallback renders!
    await nav('/orders/42');
    expect(window.location.pathname).toBe('/orders/42');
    await expect
      .poll(() => container.textContent)
      .toContain('Loading-Route...');
    expect(phases).toEqual([
      { phase: 'completion', priority: 'low' },
      { phase: 'route', priority: 'high' },
    ]);

    // Fast-lane single-route resolves first -> Orders-Loaded renders immediately!
    resolveRouteFastLane({
      sid: 'sid-ui-1',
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
    await expect.poll(() => container.textContent).toContain('Orders-Loaded');

    // Background completion settles silently afterward without breaking mounted view.
    resolveCompletion({
      sid: 'sid-ui-1',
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
    await tick(30);
    expect(container.textContent).toContain('Orders-Loaded');
  });

  it('discovers nested child routes (discoverChildren: true) after Stage 2 idle completion without 404', async () => {
    window.history.replaceState(null, '', '/');

    const weatherDefinition: ScopedRootDefinition = {
      routes: [
        {
          id: 'weather_root',
          type: 'nested',
          isRoot: true,
          path: '/',
          component: () => (
            <div>
              <span>WeatherShell</span>
              <Outlet />
            </div>
          ),
        },
      ],
      selected: true,
      basename: '/',
      serverLoaders: false,
      getDataBase: () => window.location.origin,
      createRuntime: (context, instancePlugins) =>
        createRuntime([routerPlugin({})], undefined, context, instancePlugins),
    };
    const WeatherScopedRoot = createScopedRoot(weatherDefinition);

    setupMockFederationHost({
      'weather/App': {
        default: () => ({
          render(info: any) {
            return bridgeRender(<WeatherScopedRoot />, info.dom, {
              ...info,
              rootComponent: WeatherScopedRoot,
            });
          },
          destroy(info: any) {
            info?.root?.unmount?.();
          },
        }),
      },
      'wind/App': {
        default: () => <div data-testid="wind-page">Wind-Forecast-OK</div>,
      },
    });

    let queuedIdle: (() => void) | undefined;
    const origRequestIdle = (window as any).requestIdleCallback;
    const origCancelIdle = (window as any).cancelIdleCallback;
    (window as any).requestIdleCallback = (cb: () => void) => {
      queuedIdle = cb;
      return 1;
    };
    (window as any).cancelIdleCallback = () => {
      queuedIdle = undefined;
    };
    cleanups.push(() => {
      (window as any).requestIdleCallback = origRequestIdle;
      (window as any).cancelIdleCallback = origCancelIdle;
    });

    const childDiscoveryCalls: string[] = [];
    const load = async (ctx: any) => {
      if (!ctx.consumer) {
        if (ctx.phase === 'completion') {
          return {
            sid: 'sid-weather-1',
            routes: [
              {
                route: 'weather/*',
                moduleName: 'weather',
                expose: './App',
                versionOrUrl: 'https://cdn.example.com/weather/remoteEntry.js',
                discoverChildren: true,
                render: 'bridge' as const,
              },
            ],
          };
        }
        return {
          sid: 'sid-weather-1',
          hasCompletion: true,
          routes: [{ route: 'weather/*', title: 'Weather' }],
        };
      }
      if (ctx.consumer.moduleName === 'weather') {
        childDiscoveryCalls.push(ctx.pathname);
        return {
          routes: [
            {
              route: 'wind/*',
              moduleName: 'wind',
              expose: './App',
              versionOrUrl: 'https://cdn.example.com/wind/remoteEntry.js',
              discoverChildren: false,
            },
          ],
        };
      }
      return { routes: [] };
    };

    let nav!: ReturnType<typeof useNavigate>;
    setGlobalContext({
      entryName: 'index',
      basename: '/',
      routes: [
        {
          id: 'root_layout',
          type: 'nested',
          isRoot: true,
          path: '/',
          component: () => {
            nav = useNavigate();
            return (
              <div>
                <Outlet />
              </div>
            );
          },
          children: [
            {
              id: 'home',
              type: 'nested',
              index: true,
              component: () => <div>Portal-Home</div>,
            },
          ],
        },
      ],
    });
    registerRuntimeDefinition((context, instancePlugins) =>
      createRuntime(
        [
          mfDiscoveryPlugin({
            strategy: 'matched-then-idle',
            resolver: { default: load },
          }),
          routerPlugin({}),
        ],
        undefined,
        context,
        instancePlugins,
      ),
    );

    const ModernRoot = createModernRoot();
    const container = document.createElement('div');
    document.body.append(container);
    const root = await browserRender(<ModernRoot />, container);
    cleanups.push(() => {
      root.unmount();
      container.remove();
    });

    await expect.poll(() => container.textContent).toContain('Portal-Home');
    // Finish Stage 2 idle completion BEFORE clicking /weather/wind.
    expect(queuedIdle).toBeDefined();
    queuedIdle!();
    await tick(30);

    // Navigate to /weather/wind -> must still trigger nested child discovery and render WindPage!
    await nav('/weather/wind');
    await expect.poll(() => container.textContent).toContain('WeatherShell');
    await expect
      .poll(() => container.textContent)
      .toContain('Wind-Forecast-OK');
    expect(childDiscoveryCalls).toContain('/weather/wind');
  });

  it('discovers nested child routes (discoverChildren: true) under eager strategy when navigating from / to /weather/wind', async () => {
    window.history.replaceState(null, '', '/');

    const weatherDefinition: ScopedRootDefinition = {
      routes: [
        {
          id: 'weather_root_eager',
          type: 'nested',
          isRoot: true,
          path: '/',
          component: () => (
            <div>
              <span>WeatherShellEager</span>
              <Outlet />
            </div>
          ),
        },
      ],
      selected: true,
      basename: '/',
      serverLoaders: false,
      getDataBase: () => window.location.origin,
      createRuntime: (context, instancePlugins) =>
        createRuntime([routerPlugin({})], undefined, context, instancePlugins),
    };
    const WeatherScopedRoot = createScopedRoot(weatherDefinition);

    setupMockFederationHost({
      'weather/App': {
        default: () => ({
          render(info: any) {
            return bridgeRender(<WeatherScopedRoot />, info.dom, {
              ...info,
              rootComponent: WeatherScopedRoot,
            });
          },
          destroy(info: any) {
            info?.root?.unmount?.();
          },
        }),
      },
      'wind/App': {
        default: () => <div>Wind-Eager-OK</div>,
      },
    });

    const childDiscoveryCalls: string[] = [];
    const load = async (ctx: any) => {
      if (!ctx.consumer) {
        return {
          routes: [
            {
              route: 'weather/*',
              moduleName: 'weather',
              expose: './App',
              versionOrUrl: 'https://cdn.example.com/weather/remoteEntry.js',
              discoverChildren: true,
              render: 'bridge' as const,
            },
          ],
        };
      }
      if (ctx.consumer.moduleName === 'weather') {
        childDiscoveryCalls.push(ctx.pathname);
        return {
          routes: [
            {
              route: 'wind/*',
              moduleName: 'wind',
              expose: './App',
              versionOrUrl: 'https://cdn.example.com/wind/remoteEntry.js',
              discoverChildren: false,
            },
          ],
        };
      }
      return { routes: [] };
    };

    let nav!: ReturnType<typeof useNavigate>;
    setGlobalContext({
      entryName: 'index',
      basename: '/',
      routes: [
        {
          id: 'root_layout',
          type: 'nested',
          isRoot: true,
          path: '/',
          component: () => {
            nav = useNavigate();
            return (
              <div>
                <Outlet />
              </div>
            );
          },
          children: [
            {
              id: 'home',
              type: 'nested',
              index: true,
              component: () => <div>Eager-Home</div>,
            },
          ],
        },
      ],
    });
    registerRuntimeDefinition((context, instancePlugins) =>
      createRuntime(
        [
          mfDiscoveryPlugin({
            strategy: 'eager',
            resolver: { default: load },
          }),
          routerPlugin({}),
        ],
        undefined,
        context,
        instancePlugins,
      ),
    );

    const ModernRoot = createModernRoot();
    const container = document.createElement('div');
    document.body.append(container);
    const root = await browserRender(<ModernRoot />, container);
    cleanups.push(() => {
      root.unmount();
      container.remove();
    });

    await expect.poll(() => container.textContent).toContain('Eager-Home');
    await nav('/weather/wind');
    await expect
      .poll(() => container.textContent)
      .toContain('WeatherShellEager');
    await expect.poll(() => container.textContent).toContain('Wind-Eager-OK');
    expect(childDiscoveryCalls).toContain('/weather/wind');
  });

  it('loads and preloads sync assets through real MF Runtime using a dehydrated slim snapshot (with 2nd-layer remotesInfo)', async () => {
    const preloadedUrls: string[] = [];
    const loadedEntries: Array<{ entry: string; type?: string }> = [];

    const hostInstance = init({
      name: 'portal',
      remotes: [],
      plugins: [
        {
          name: 'capture-slim-runtime',
          beforeInit(args) {
            args.options.inBrowser = true;
            return args;
          },
          createLink({ url }) {
            preloadedUrls.push(url);
            const link = document.createElement('link');
            link.href = url;
            queueMicrotask(() => link.onload?.(new Event('load')));
            return link;
          },
          createScript({ url }) {
            preloadedUrls.push(url);
            const script = document.createElement('script');
            script.src = url;
            queueMicrotask(() => script.onload?.(new Event('load')));
            return script;
          },
          loadEntry({ remoteInfo }) {
            loadedEntries.push({
              entry: remoteInfo.entry,
              type: remoteInfo.type,
            });
            return {
              init() {},
              get(expose: string) {
                if (remoteInfo.name === 'appA' && expose === './App') {
                  return Promise.resolve(() => ({
                    default: () => 'appA-ok',
                  }));
                }
                if (remoteInfo.name === 'remoteB' && expose === './Widget') {
                  return Promise.resolve(() => ({
                    default: () => 'remoteB-ok',
                  }));
                }
                throw new Error(`Unexpected ${remoteInfo.name} ${expose}`);
              },
            };
          },
        },
      ],
    });

    const { createDiscoveryStore } = await import('../../src/mf');
    const serverStore = createDiscoveryStore({
      isBrowser: false,
      strategy: 'matched-then-idle',
      getInstance: () => hostInstance,
      resolver: {
        default: async () => ({
          sid: 'sid-e2e-slim',
          routes: [
            {
              route: 'app-a/*',
              moduleName: 'appA',
              expose: './App',
              versionOrUrl: '1.0.0',
              discoverChildren: false,
            },
            { route: 'unused/*', title: 'Unused' },
          ],
          moduleInfo: {
            portal: {
              version: '',
              remotesInfo: {
                appA: { matchedVersion: '1.0.0' },
              },
            },
            'appA:1.0.0': {
              version: '1.0.0',
              buildVersion: 'v1',
              globalName: 'appA',
              remoteEntry: 'remoteEntry.js',
              remoteEntryType: 'global',
              getPublicPath: 'return "https://cdn.example.com/appA/"',
              remoteTypes: 'types.d.ts',
              shared: [],
              remotesInfo: {
                remoteB: { matchedVersion: '2.0.0' },
              },
              modules: [
                {
                  moduleName: 'App',
                  modulePath: './App',
                  assets: {
                    js: {
                      sync: ['static/js/appA.sync.js'],
                      async: ['static/js/appA.async.js'],
                    },
                    css: {
                      sync: ['static/css/appA.sync.css'],
                      async: ['static/css/appA.async.css'],
                    },
                  },
                },
              ],
            },
            'remoteB:2.0.0': {
              version: '2.0.0',
              buildVersion: 'v2',
              globalName: 'remoteB',
              remoteEntry: 'https://cdn.example.com/remoteB/remoteEntry.js',
              remoteEntryType: 'global',
              publicPath: 'auto',
              shared: [],
              modules: [
                {
                  moduleName: 'Widget',
                  modulePath: './Widget',
                  assets: {
                    js: {
                      sync: ['static/js/widget.sync.js'],
                      async: ['static/js/widget.async.js'],
                    },
                    css: {
                      sync: ['static/css/widget.sync.css'],
                      async: [],
                    },
                  },
                },
              ],
            },
          },
        }),
      },
    });

    await serverStore.discover({ pathname: '/app-a/home' });
    const dehydrated = serverStore.dehydrate()!;

    // Verify dehydrated payload is slimmed (no async, no shared, no default remoteEntryType)
    // while retaining transitive remoteB and inferred static publicPath.
    const slimA = dehydrated.moduleInfo?.['appA:1.0.0'] as any;
    const slimB = dehydrated.moduleInfo?.['remoteB:2.0.0'] as any;
    expect(slimA.remoteEntryType).toBeUndefined();
    expect(slimA.shared).toBeUndefined();
    expect(slimA.modules[0].assets.js.async).toBeUndefined();
    expect(slimB.publicPath).toBe('https://cdn.example.com/remoteB/');
    expect(slimB.modules[0].assets.js.async).toBeUndefined();

    // Reset MF global snapshot and hydrate from dehydrated slim state into a browser store.
    helpers.global.resetFederationGlobalInfo();
    const browserInstance = init({
      name: 'portal',
      remotes: [],
      plugins: hostInstance.options.plugins,
    });
    const browserStore = createDiscoveryStore({
      isBrowser: true,
      strategy: 'on-demand',
      getInstance: () => browserInstance,
    });
    browserStore.hydrate(dehydrated);

    const modA = await browserInstance.loadRemote<{ default: () => string }>(
      'appA/App',
    );
    expect(modA?.default()).toBe('appA-ok');
    expect(loadedEntries).toContainEqual({
      entry: 'https://cdn.example.com/appA/remoteEntry.js',
      type: 'global',
    });
    expect(preloadedUrls).toContain(
      'https://cdn.example.com/appA/static/js/appA.sync.js',
    );
    expect(preloadedUrls).toContain(
      'https://cdn.example.com/appA/static/css/appA.sync.css',
    );
    expect(preloadedUrls).not.toContain(
      'https://cdn.example.com/appA/static/js/appA.async.js',
    );

    // Register 2nd-layer remoteB by version using the slim snapshot already added transitively.
    browserInstance.registerRemotes([{ name: 'remoteB', version: '2.0.0' }]);
    const modB = await browserInstance.loadRemote<{ default: () => string }>(
      'remoteB/Widget',
    );
    expect(modB?.default()).toBe('remoteB-ok');
    expect(preloadedUrls).toContain(
      'https://cdn.example.com/remoteB/static/js/widget.sync.js',
    );
    expect(preloadedUrls).toContain(
      'https://cdn.example.com/remoteB/static/css/widget.sync.css',
    );
  });
});
