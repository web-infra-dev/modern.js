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
            scheduleIdle: cb => {
              queuedIdle = cb;
              return 1;
            },
            cancelIdle: () => {
              queuedIdle = undefined;
            },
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
});
