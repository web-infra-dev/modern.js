import {
  Outlet,
  useLoaderData,
  useNavigate,
} from '@modern-js/runtime-utils/router';
import { helpers, init } from '@module-federation/enhanced/runtime';
import { afterEach, describe, expect, it, rs } from '@rstest/core';
import type React from 'react';
import { render as browserRender } from '../../src/core/browser';
import { setGlobalContext } from '../../src/core/context';
import {
  createRuntime,
  registerRuntimeDefinition,
} from '../../src/core/plugin';
import { createRoot as createModernRoot } from '../../src/core/react';
import {
  type ScopedRootDefinition,
  createScopedRoot,
} from '../../src/core/react/scope';
import {
  type DiscoveryRuntimePluginConfig,
  mfDiscoveryPlugin,
} from '../../src/mf/discovery/plugin';
import { useDiscovery } from '../../src/mf/discovery/context';
import { createDiscoveryStore } from '../../src/mf/discovery/store';
import type { SerializedDiscoveryState } from '../../src/mf/discovery/types';
import { render as bridgeRender } from '../../src/mf/callbacks';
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
    Symbol.for('modern-js.mf.discovery.browser-store')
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
          return { factory: () => mod };
        },
      },
    ],
  });
}

function installHydratedDiscoveryScript(state: SerializedDiscoveryState) {
  const script = document.createElement('script');
  script.id = DISCOVERY_DATA_SCRIPT_ID;
  script.type = 'application/json';
  script.textContent = JSON.stringify(state);
  document.head.append(script);
}

function installMockIdleCallback() {
  let queued: (() => void) | undefined;
  const origReq = (window as any).requestIdleCallback;
  const origCancel = (window as any).cancelIdleCallback;
  (window as any).requestIdleCallback = (cb: () => void) => {
    queued = cb;
    return 1;
  };
  (window as any).cancelIdleCallback = () => {
    queued = undefined;
  };
  cleanups.push(() => {
    (window as any).requestIdleCallback = origReq;
    (window as any).cancelIdleCallback = origCancel;
  });
  return {
    get queued() {
      return queued;
    },
    flush() {
      const fn = queued;
      queued = undefined;
      fn?.();
    },
  };
}

function createScopedBridgeRoot(
  id: string,
  component: React.ComponentType<any>,
) {
  const definition: ScopedRootDefinition = {
    routes: [{ id, type: 'nested', isRoot: true, path: '/', component }],
    selected: true,
    basename: '/',
    serverLoaders: false,
    getDataBase: () => window.location.origin,
    createRuntime: (context, instancePlugins) =>
      createRuntime([routerPlugin({})], undefined, context, instancePlugins),
  };
  return createScopedRoot(definition);
}

async function mountPortalHost(options: {
  initialPath: string;
  routes: any[];
  pluginConfig: DiscoveryRuntimePluginConfig;
  hydratedState?: SerializedDiscoveryState;
}) {
  window.history.replaceState(null, '', options.initialPath);
  if (options.hydratedState) {
    installHydratedDiscoveryScript(options.hydratedState);
  }
  setGlobalContext({
    entryName: 'index',
    basename: '/',
    routes: options.routes,
  });
  registerRuntimeDefinition((context, instancePlugins) =>
    createRuntime(
      [mfDiscoveryPlugin(options.pluginConfig), routerPlugin({})],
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
  return { container, root };
}

describe('MF applications browser integration', () => {
  it('discovers dynamic routes on CSR mount, supports client navigation, and exposes useDiscovery + loader context', async () => {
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

    const load = rs.fn(async (ctx: any) =>
      ctx.pathname.startsWith('/shop')
        ? {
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
          }
        : { routes: [] },
    );

    let nav!: ReturnType<typeof useNavigate>;
    let loaderHadApplications = false;

    const { container } = await mountPortalHost({
      initialPath: '/',
      pluginConfig: { resolver: { default: load } },
      routes: [
        {
          id: 'root_layout',
          type: 'nested',
          isRoot: true,
          path: '/',
          component: () => {
            nav = useNavigate();
            return (
              <div data-testid="portal-layout">
                <Outlet />
              </div>
            );
          },
          children: [
            {
              id: 'home',
              type: 'nested',
              index: true,
              component: () => {
                const data = useLoaderData() as { hasApps: boolean };
                return (
                  <div data-testid="home">{`Home:${String(data.hasApps)}`}</div>
                );
              },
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

    await expect.poll(() => container.textContent).toContain('Home:true');
    expect(loaderHadApplications).toBe(true);
    expect(load).toHaveBeenCalledTimes(1);

    await nav('/shop/welcome');
    await expect.poll(() => container.textContent).toContain('Shop:cn:true');
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('respects autoRoutes=false by preparing metadata without installing routes', async () => {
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

    const { container } = await mountPortalHost({
      initialPath: '/shop/item',
      pluginConfig: { resolver: { default: load }, autoRoutes: false },
      routes: [
        {
          id: 'root_layout',
          type: 'nested',
          isRoot: true,
          path: '/',
          component: () => {
            const apps = useDiscovery();
            return (
              <div>
                <span data-testid="discovered-count">
                  {apps.getRoutesForMount('root').length}
                </span>
                <Outlet />
              </div>
            );
          },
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
    await tick(60);

    expect(load).toHaveBeenCalledTimes(1);
    expect(instance.options.remotes.some(r => r.name === 'shop')).toBe(true);
    expect(container.textContent).toContain('1');
    expect(container.textContent).toContain('LocalFallback');
  });

  it('hydrates from SSR script with 0 load() calls', async () => {
    setupMockFederationHost({
      'shop/App': { default: () => <div>HydratedShop</div> },
    });
    const load = rs.fn(async () => ({ routes: [] }));

    const { container } = await mountPortalHost({
      initialPath: '/shop/page',
      pluginConfig: { resolver: { default: load } },
      hydratedState: {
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
      },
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
    await tick(80);

    expect(load).not.toHaveBeenCalled();
    expect(container.textContent).toContain('HydratedShop');
  });

  it('isolates child Bridge routes by mountId and strips internal mount metadata from business props', async () => {
    setupMockFederationHost({
      'cn_rec/App': { default: () => <div>CN-Recommendation</div> },
      'us_rec/App': { default: () => <div>US-Recommendation</div> },
    });

    const load = async (ctx: any) => {
      if (!ctx.consumer) {
        return {
          routes: ['cn-shop/*', 'us-shop/*'].map(route => ({
            route,
            moduleName: 'shop',
            expose: './App',
            versionOrUrl: 'https://cdn.example.com/shop/remoteEntry.js',
            discoverChildren: true,
          })),
        };
      }
      const mod =
        ctx.basename === '/cn-shop'
          ? 'cn_rec'
          : ctx.basename === '/us-shop'
            ? 'us_rec'
            : undefined;
      return mod
        ? {
            routes: [
              {
                route: 'rec/*',
                moduleName: mod,
                expose: './App',
                versionOrUrl: `https://cdn.example.com/${mod}/remoteEntry.js`,
                discoverChildren: false,
              },
            ],
          }
        : { routes: [] };
    };

    let appsService!: ReturnType<typeof useDiscovery>;
    await mountPortalHost({
      initialPath: '/',
      pluginConfig: { resolver: { default: load }, autoRoutes: false },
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
    await tick(50);

    const cnMountId = (await appsService.discover({ pathname: '/cn-shop/rec' }))
      .contexts[1].mountId;
    const usMountId = (await appsService.discover({ pathname: '/us-shop/rec' }))
      .contexts[1].mountId;
    expect(cnMountId).not.toBe(usMountId);

    window.history.replaceState(null, '', '/cn-shop/rec');
    const receivedProps: Array<Record<string, unknown>> = [];
    const ShopRoot = createScopedBridgeRoot(
      'shop_root',
      (props: Record<string, unknown>) => {
        receivedProps.push(props);
        return (
          <div>
            <span>ShopLayout</span>
            <Outlet />
          </div>
        );
      },
    );

    const containerCN = document.createElement('div');
    const containerUS = document.createElement('div');
    document.body.append(containerCN, containerUS);
    const consumer = {
      moduleName: 'shop',
      expose: './App',
      versionOrUrl: 'https://cdn.example.com/shop/remoteEntry.js',
    };

    const rootCN = await bridgeRender(
      <ShopRoot bizLabel="china" />,
      containerCN,
      {
        rootComponent: ShopRoot,
        memoryRoute: { entryPath: '/rec' },
        basename: '/cn-shop',
        bizLabel: 'china',
        [INTERNAL_MOUNT_ID_KEY]: cnMountId,
        [INTERNAL_CONSUMER_KEY]: consumer,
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
        [INTERNAL_CONSUMER_KEY]: consumer,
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
    setupMockFederationHost({
      'shop/App': { default: () => <div data-testid="shop">Shop-Home</div> },
      'orders/App': {
        default: () => <div data-testid="orders">Orders-Loaded</div>,
      },
    });
    const idle = installMockIdleCallback();

    let resolveRouteFastLane!: (value: any) => void;
    let resolveCompletion!: (value: any) => void;
    const phases: Array<{ phase: string; priority?: string }> = [];
    let nav!: ReturnType<typeof useNavigate>;

    const { container } = await mountPortalHost({
      initialPath: '/shop/home',
      hydratedState: {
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
              { route: 'orders/*', title: 'Orders', meta: { icon: 'box' } },
            ],
          },
        ],
      },
      pluginConfig: {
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
      },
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
                <nav data-testid="active-path">{window.location.pathname}</nav>
                <Outlet />
              </div>
            );
          },
        },
      ],
    });

    await expect.poll(() => container.textContent).toContain('Shop-Home');
    expect(idle.queued).toBeDefined();
    idle.flush();
    expect(phases).toEqual([{ phase: 'completion', priority: 'low' }]);

    await nav('/orders/42');
    expect(window.location.pathname).toBe('/orders/42');
    await expect
      .poll(() => container.textContent)
      .toContain('Loading-Route...');
    expect(phases).toEqual([
      { phase: 'completion', priority: 'low' },
      { phase: 'route', priority: 'high' },
    ]);

    const ordersPayload = {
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
    };
    resolveRouteFastLane(ordersPayload);
    await expect.poll(() => container.textContent).toContain('Orders-Loaded');

    resolveCompletion(ordersPayload);
    await tick(30);
    expect(container.textContent).toContain('Orders-Loaded');
  });

  it.each(['matched-then-idle', 'eager'] as const)(
    'discovers nested child routes (discoverChildren: true) under %s strategy without 404',
    async strategy => {
      const WeatherScopedRoot = createScopedBridgeRoot(
        `weather_root_${strategy}`,
        () => (
          <div>
            <span>{`WeatherShell:${strategy}`}</span>
            <Outlet />
          </div>
        ),
      );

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

      const idle =
        strategy === 'matched-then-idle'
          ? installMockIdleCallback()
          : undefined;
      const childDiscoveryCalls: string[] = [];
      const load = async (ctx: any) => {
        if (!ctx.consumer) {
          if (strategy === 'matched-then-idle' && ctx.phase !== 'completion') {
            return {
              sid: 'sid-weather-1',
              hasCompletion: true,
              routes: [{ route: 'weather/*', title: 'Weather' }],
            };
          }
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
      const { container } = await mountPortalHost({
        initialPath: '/',
        pluginConfig: { strategy, resolver: { default: load } },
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

      await expect.poll(() => container.textContent).toContain('Portal-Home');
      if (idle) {
        expect(idle.queued).toBeDefined();
        idle.flush();
        await tick(30);
      }

      await nav('/weather/wind');
      await expect
        .poll(() => container.textContent)
        .toContain(`WeatherShell:${strategy}`);
      await expect
        .poll(() => container.textContent)
        .toContain('Wind-Forecast-OK');
      expect(childDiscoveryCalls).toContain('/weather/wind');
    },
  );

  it('loads and preloads sync assets through real MF Runtime using a dehydrated slim snapshot (with 2nd-layer remotesInfo)', async () => {
    const preloadedUrls: string[] = [];
    const loadedEntries: Array<{ entry: string; type?: string }> = [];

    const capturePlugin = {
      name: 'capture-slim-runtime',
      beforeInit(args: any) {
        args.options.inBrowser = true;
        return args;
      },
      createLink({ url }: { url: string }) {
        preloadedUrls.push(url);
        const link = document.createElement('link');
        link.href = url;
        queueMicrotask(() => link.onload?.(new Event('load')));
        return link;
      },
      createScript({ url }: { url: string }) {
        preloadedUrls.push(url);
        const script = document.createElement('script');
        script.src = url;
        queueMicrotask(() => script.onload?.(new Event('load')));
        return script;
      },
      loadEntry({ remoteInfo }: any) {
        loadedEntries.push({ entry: remoteInfo.entry, type: remoteInfo.type });
        return {
          init() {},
          get(expose: string) {
            if (remoteInfo.name === 'appA' && expose === './App') {
              return Promise.resolve(() => ({ default: () => 'appA-ok' }));
            }
            if (remoteInfo.name === 'remoteB' && expose === './Widget') {
              return Promise.resolve(() => ({ default: () => 'remoteB-ok' }));
            }
            throw new Error(`Unexpected ${remoteInfo.name} ${expose}`);
          },
        };
      },
    };

    const serverInstance = init({
      name: 'portal',
      remotes: [],
      plugins: [capturePlugin],
    });
    const serverStore = createDiscoveryStore({
      isBrowser: false,
      strategy: 'matched-then-idle',
      getInstance: () => serverInstance,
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
              remotesInfo: { appA: { matchedVersion: '1.0.0' } },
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
              remotesInfo: { remoteB: { matchedVersion: '2.0.0' } },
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
                    css: { sync: ['static/css/widget.sync.css'], async: [] },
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
    const slimA = dehydrated.moduleInfo?.['appA:1.0.0'] as any;
    const slimB = dehydrated.moduleInfo?.['remoteB:2.0.0'] as any;
    expect(slimA.remoteEntryType).toBeUndefined();
    expect(slimA.shared).toBeUndefined();
    expect(slimA.modules[0].assets.js.async).toBeUndefined();
    expect(slimB.publicPath).toBe('https://cdn.example.com/remoteB/');
    expect(slimB.modules[0].assets.js.async).toBeUndefined();

    helpers.global.resetFederationGlobalInfo();
    const browserInstance = init({
      name: 'portal',
      remotes: [],
      plugins: [capturePlugin],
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

  it('store.prefetch triggers Service App streaming prefetch via unified prefetch() with aligned mountId/consumer props', async () => {
    const { default: bridgeServicePlugin } =
      await import('@module-federation/bridge-react/service-runtime-plugin');
    const { clearPrefetchedBridgeServices } =
      await import('@module-federation/bridge-react/base');
    const { ReactRemote } = await import('../../src/mf/remote');
    const encoder = new TextEncoder();
    const fetchBodies: any[] = [];
    const customFetch = rs.fn(async (_url: string, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body || '{}'));
      fetchBodies.push(parsed);
      const frames = [
        {
          type: 'meta',
          protocol: 'module-federation/bridge-ssr/producer/v1',
          mode: 'ssr',
          hydration: 'progressive',
          buildVersion: '1.0.0',
          identifierPrefix: parsed.request.identifierPrefix,
          stylesheets: [],
        },
        { type: 'html', seq: 1, html: '<p>prefetched-billing-stream</p>' },
        { type: 'ready', seq: 2, snapshot: {} },
        { type: 'done', seq: 3 },
      ];
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            for (const f of frames) {
              controller.enqueue(encoder.encode(`${JSON.stringify(f)}\n`));
            }
            controller.close();
          },
        }),
        { status: 200, headers: { 'content-type': 'application/x-ndjson' } },
      );
    });

    clearPrefetchedBridgeServices();
    try {
      const instance = init({
        name: 'portal',
        remotes: [],
        plugins: [
          bridgeServicePlugin({
            ingressPath: '/_modern/mf/service',
            services: {
              billing: { fetch: customFetch as unknown as typeof fetch },
            },
          }),
        ],
      });
      const store = createDiscoveryStore({
        isBrowser: true,
        strategy: 'eager',
        rootBasename: '/portal',
        getInstance: () => instance,
        resolver: {
          load: async () => ({
            routes: [
              {
                route: '/billing/*',
                moduleName: 'billing',
                expose: './App',
                versionOrUrl: '1.0.0',
                discoverChildren: false,
                props: { plan: 'pro' },
              },
            ],
            moduleInfo: {
              'billing:1.0.0': {
                version: '1.0.0',
                remoteEntry: 'remoteEntry.js',
                publicPath: 'https://cdn.example/billing/',
                serviceBaseUrl: 'https://billing.example/_modern/mf/service/',
                modules: [
                  {
                    moduleName: 'App',
                    modulePath: './App',
                    render: 'bridge',
                    servicePath: 'App',
                    assets: {
                      js: { sync: [], async: [] },
                      css: { sync: [], async: [] },
                    },
                  },
                ],
              },
            },
          }),
        },
      });
      await store.discover({ pathname: '/portal/home', search: '' });
      await store.prefetch('/portal/billing/42', { search: '?tab=1' });
      // Allow fire-and-forget unified prefetch() microtasks + dynamic import to start
      await tick(60);

      expect(customFetch).toHaveBeenCalledTimes(1);
      expect(fetchBodies[0].request.props).toEqual({
        plan: 'pro',
        [INTERNAL_MOUNT_ID_KEY]: 'root::/portal/billing::billing::./App',
        [INTERNAL_CONSUMER_KEY]: {
          moduleName: 'billing',
          expose: './App',
          versionOrUrl: '1.0.0',
        },
      });

      // Navigate to the prefetched URL and mount the real `<ReactRemote />`
      // with DynamicApplicationRoute's props (no INTERNAL_STORE_KEY in browser)
      const prevHref = window.location.href;
      window.history.replaceState(null, '', '/portal/billing/42?tab=1');
      const { render: renderRtl, waitFor } =
        await import('@testing-library/react');
      const view = renderRtl(
        <ReactRemote
          id="billing/App"
          instance={instance}
          basename="/portal/billing"
          props={{
            plan: 'pro',
            [INTERNAL_MOUNT_ID_KEY]: 'root::/portal/billing::billing::./App',
            [INTERNAL_CONSUMER_KEY]: {
              moduleName: 'billing',
              expose: './App',
              versionOrUrl: '1.0.0',
            },
          }}
        />,
      );
      try {
        await waitFor(() =>
          expect(view.container.innerHTML).toContain(
            'prefetched-billing-stream',
          ),
        );
        expect(customFetch).toHaveBeenCalledTimes(1);
      } finally {
        view.unmount();
        window.history.replaceState(null, '', prevHref);
      }
    } finally {
      clearPrefetchedBridgeServices();
    }
  });
});
