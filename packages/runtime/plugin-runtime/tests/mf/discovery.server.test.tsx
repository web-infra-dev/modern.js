import { PassThrough, Readable } from 'node:stream';
import { Outlet, useLoaderData } from '@modern-js/runtime-utils/router';
import { helpers, init } from '@module-federation/enhanced/runtime';
import { afterEach, describe, expect, it, rs } from '@rstest/core';
import type React from 'react';
import { renderToPipeableStream, renderToString } from 'react-dom/server';
import {
  InternalRuntimeContext,
  RuntimeContext,
  setGlobalContext,
} from '../../src/core/context';
import {
  createRuntime,
  registerRuntimeDefinition,
} from '../../src/core/plugin';
import { createRequestHandler } from '../../src/core/server/server';
import {
  type DiscoveryRuntimePluginConfig,
  mfDiscoveryPlugin,
  useDiscovery,
} from '../../src/mf.node';
import routerPlugin from '../../src/router/internal';

const DISCOVERY_DATA_SCRIPT_ID = '__MODERN_DISCOVERY_DATA__';

afterEach(() => {
  helpers.global.resetFederationGlobalInfo();
});

function createServerMFHost(modules: Record<string, Record<string, unknown>>) {
  return init({
    name: 'portal-ssr',
    remotes: [],
    plugins: [
      {
        name: 'test-ssr-remote-loader',
        beforeLoadRemote({ id }) {
          const mod = modules[id];
          if (!mod) return;
          return { factory: () => mod };
        },
      },
    ],
  });
}

function wrapContext(element: React.ReactElement, runtimeContext: any) {
  return (
    <RuntimeContext.Provider value={runtimeContext}>
      <InternalRuntimeContext.Provider value={runtimeContext}>
        {element}
      </InternalRuntimeContext.Provider>
    </RuntimeContext.Provider>
  );
}

function createMockSSROptions() {
  return {
    resource: {
      entryName: 'index',
      route: { entryName: 'index', urlPath: '/', isSSR: true },
      routeManifest: {},
      loadableStats: {},
      htmlTemplate: '<html><head></head><body><!--<?- html ?>--></body></html>',
    },
    config: { ssr: { mode: 'string' } },
    params: {},
    loaderContext: new Map(),
    monitors: {
      error: () => {},
      warn: () => {},
      info: () => {},
      debug: () => {},
      trace: () => {},
      push: () => {},
      timing: () => {},
      counter: () => {},
    },
    onError: () => {},
    onTiming: () => {},
  } as any;
}

async function createDiscoverySSRHandler(options: {
  routes: any[];
  pluginConfig: DiscoveryRuntimePluginConfig;
  renderMode?: 'pipeable' | 'string';
}) {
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

  return createRequestHandler(async (_request, Root, renderOpts) => {
    if (options.renderMode === 'string') {
      return new Response(
        renderToString(wrapContext(<Root />, renderOpts.runtimeContext)),
      );
    }
    const body = await new Promise<string>((resolve, reject) => {
      const out = new PassThrough();
      const stream = Readable.toWeb(out) as ReadableStream<Uint8Array>;
      const { pipe } = renderToPipeableStream(
        wrapContext(<Root />, renderOpts.runtimeContext),
        {
          onAllReady() {
            pipe(out);
            void new Response(stream).text().then(resolve, reject);
          },
          onError: reject,
        },
      );
    });
    let html = `<html><head></head><body>${body}</body></html>`;
    for (const mod of renderOpts.runtimeContext.ssrContext?.htmlModifiers ||
      []) {
      html = mod(html);
    }
    return new Response(html, { headers: { 'content-type': 'text/html' } });
  });
}

describe('MF applications SSR integration', () => {
  it('runs async discovery with request headers before SSR routing, injects loader context, and serializes sanitized hydration state', async () => {
    createServerMFHost({
      'shop/App': {
        default: function ShopSSR({ tag }: { tag?: string }) {
          const apps = useDiscovery();
          return (
            <div>{`SSR-Shop:${tag}:${apps.getRoutesForMount('root').length}`}</div>
          );
        },
      },
    });

    const seenHeaders: string[] = [];
    const load = rs.fn(async (ctx: any) => {
      seenHeaders.push(ctx.request?.headers.get('x-tenant') || '');
      return {
        routes: [
          {
            route: 'shop/*',
            moduleName: 'shop',
            expose: './App',
            versionOrUrl: 'https://cdn.example.com/shop/remoteEntry.js',
            discoverChildren: false,
            props: { tag: 'prod' },
          },
        ],
      };
    });

    let loaderSawApplications = false;
    const handler = await createDiscoverySSRHandler({
      pluginConfig: { resolver: { default: load } },
      routes: [
        {
          id: 'root_layout',
          type: 'nested',
          isRoot: true,
          path: '/',
          component: () => {
            const data = useLoaderData() as { ready: boolean };
            return (
              <div>
                <span>{`Layout:${String(data.ready)}`}</span>
                <Outlet />
              </div>
            );
          },
          loader: ({ context }: any) => {
            loaderSawApplications =
              typeof context?.discovery?.discover === 'function';
            return { ready: loaderSawApplications };
          },
        },
      ],
    });

    const request = new Request('http://portal.test/shop/detail', {
      headers: { 'x-tenant': 'acme', cookie: 'session=top-secret' },
    });
    const html = await (await handler(request, createMockSSROptions())).text();

    expect(seenHeaders).toEqual(['acme']);
    expect(loaderSawApplications).toBe(true);
    expect(html).toContain('Layout:true');
    expect(html).toContain('SSR-Shop:prod:1');
    expect(html).toContain(`id="${DISCOVERY_DATA_SCRIPT_ID}"`);
    expect(html).toContain('"moduleName":"shop"');
    expect(html).not.toContain('top-secret');
  });

  it('isolates concurrent SSR discovery stores across requests', async () => {
    createServerMFHost({});

    const handler = await createDiscoverySSRHandler({
      renderMode: 'string',
      pluginConfig: {
        resolver: {
          default: async ctx => {
            const delay = ctx.pathname === '/alpha' ? 30 : 5;
            await new Promise(resolve => setTimeout(resolve, delay));
            const mod = ctx.pathname === '/alpha' ? 'alpha_mod' : 'beta_mod';
            return {
              routes: [
                {
                  route: `${ctx.pathname.slice(1)}/*`,
                  moduleName: mod,
                  expose: './App',
                  versionOrUrl: `https://cdn.example.com/${mod}/remoteEntry.js`,
                  discoverChildren: false,
                },
              ],
            };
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
            const apps = useDiscovery();
            const routes = apps.getRoutesForMount('root');
            return (
              <div>{`Routes:${routes.map(r => (r as any).moduleName).join(',')}`}</div>
            );
          },
        },
      ],
    });

    const [r1, r2] = await Promise.all([
      handler(
        new Request('http://portal.test/alpha'),
        createMockSSROptions(),
      ).then(r => r.text()),
      handler(
        new Request('http://portal.test/beta'),
        createMockSSROptions(),
      ).then(r => r.text()),
    ]);

    expect(r1).toContain('Routes:alpha_mod');
    expect(r1).not.toContain('beta_mod');
    expect(r2).toContain('Routes:beta_mod');
    expect(r2).not.toContain('alpha_mod');
  });

  it('inlines only matched moduleInfo (sync-only) and lightweight sibling skeletons in SSR HTML under default matched-then-idle strategy', async () => {
    const serverInstance = createServerMFHost({
      'shop/App': { default: () => <div>SSR-Matched-Shop</div> },
    });

    const load = rs.fn(async () => ({
      sid: 'ssr-sid-1',
      routes: [
        {
          route: 'shop/*',
          moduleName: 'shop',
          expose: './App',
          versionOrUrl: '1.0.0',
          discoverChildren: false,
          title: 'Shop',
        },
        {
          route: 'orders/*',
          moduleName: 'orders',
          expose: './App',
          versionOrUrl: '2.0.0',
          discoverChildren: false,
          title: 'Orders',
          meta: { icon: 'box' },
        },
      ],
      moduleInfo: {
        'portal-ssr': {
          version: '',
          remotesInfo: {
            shop: { matchedVersion: '1.0.0' },
            orders: { matchedVersion: '2.0.0' },
          },
        },
        'shop:1.0.0': {
          version: '1.0.0',
          buildVersion: 'v1',
          globalName: 'shop',
          remoteEntry: 'remoteEntry.js',
          ssrRemoteEntry: 'ssr/remoteEntry.js',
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
                css: { sync: ['shop.sync.css'], async: ['shop.async.css'] },
              },
            },
          ],
        },
        'orders:2.0.0': {
          version: '2.0.0',
          buildVersion: 'v2',
          globalName: 'orders',
          remoteEntry: 'remoteEntry.js',
          remoteEntryType: 'global',
          publicPath: 'https://cdn.example.com/orders/',
          modules: [
            {
              moduleName: 'App',
              modulePath: './App',
              assets: {
                js: { sync: ['orders.sync.js'], async: ['orders.async.js'] },
                css: { sync: ['orders.sync.css'], async: [] },
              },
            },
          ],
        },
      },
    }));

    const handler = await createDiscoverySSRHandler({
      pluginConfig: { resolver: { default: load } },
      routes: [
        {
          id: 'root_layout',
          type: 'nested',
          isRoot: true,
          path: '/',
          component: () => (
            <div>
              <Outlet />
            </div>
          ),
        },
      ],
    });

    const html = await (
      await handler(
        new Request('http://portal.test/shop/home'),
        createMockSSROptions(),
      )
    ).text();

    expect(html).toContain('SSR-Matched-Shop');
    expect(html).toContain('ssr-sid-1');
    expect(html).toContain('shop.sync.js');
    expect(html).not.toContain('shop.async.js');
    expect(html).not.toContain('orders.sync.js');
    expect(html).not.toContain('orders:2.0.0');
    expect(html).toContain('"title":"Orders"');
    expect(html).toContain('"icon":"box"');
    expect(serverInstance.options.remotes.map(r => r.name)).toEqual(['shop']);
  });

  it('isolates per-request HTTP deployment client SID ledgers via createResolver and advances dynamic remote versions across SSR requests without MODULE_CONFLICT', async () => {
    const { createHttpDeploymentClient } =
      await import('@module-federation/sdk');
    let currentSid = 'sid-v1';
    let currentVersion = '1.0.0';
    let currentUrl = 'https://cdn.example.com/shop-v1/mf-manifest.json';

    const seenQueries: string[] = [];
    const customFetch = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      seenQueries.push(url.toString());
      const requestedSid = url.searchParams.get('sid');
      if (requestedSid && requestedSid !== currentSid) {
        return new Response(
          JSON.stringify({
            error: `Deployment changed from ${requestedSid} to ${currentSid}`,
            code: 'MF_DEPLOYMENT_SNAPSHOT_EXPIRED',
            expectedSid: requestedSid,
            receivedSid: currentSid,
          }),
          { status: 409, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          phase: 'initial',
          sid: currentSid,
          hasCompletion: false,
          routes: [
            {
              route: 'shop/*',
              moduleName: 'rolling_shop',
              expose: './App',
              versionOrUrl: currentUrl,
              discoverChildren: false,
              props: { tier: currentVersion },
            },
          ],
          moduleInfo: {
            [`rolling_shop:${currentUrl}`]: {
              version: currentUrl,
              buildVersion: currentVersion,
              globalName: 'rolling_shop',
              remoteEntry: 'remoteEntry.js',
              ssrRemoteEntry: 'ssr/remoteEntry.js',
              remoteEntryType: 'global',
              publicPath: `https://cdn.example.com/shop-${currentVersion}/`,
              modules: [
                {
                  moduleName: 'App',
                  modulePath: './App',
                  assets: {
                    js: { sync: [], async: [] },
                    css: { sync: [], async: [] },
                  },
                },
              ],
            },
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;

    const seenComponentProps: Array<Record<string, unknown>> = [];
    const rollingHost = createServerMFHost({
      'rolling_shop/App': {
        default: function RollingShop(props: Record<string, unknown>) {
          seenComponentProps.push(props);
          // Verify props passed from dynamic discovery are strictly JSON serializable
          // (no non-serializable DiscoveryStore functions or __modern_mf_* enumerable keys).
          JSON.stringify(props, (_key, value) => {
            if (typeof value === 'function') {
              throw new Error('Service props must be JSON serializable.');
            }
            return value;
          });
          return <div>{`Rolling-${String(props.tier)}`}</div>;
        },
      },
    });
    void rollingHost;

    const resolver = {
      createResolver() {
        const client = createHttpDeploymentClient({
          endpoint: '/api/deployments/discover',
          baseUrl: 'https://discovery.internal',
          source: 'portal',
          fetch: customFetch,
        });
        return {
          load: (ctx: any) => client.getApplications(ctx),
          lifecycle: client.lifecycle,
        };
      },
    };

    const handler = await createDiscoverySSRHandler({
      pluginConfig: { resolver },
      routes: [
        {
          id: 'root_layout',
          type: 'nested',
          isRoot: true,
          path: '/',
          component: () => (
            <div>
              <Outlet />
            </div>
          ),
        },
      ],
    });

    const html1 = await (
      await handler(
        new Request('http://portal.test/shop/home?view=v1'),
        createMockSSROptions(),
      )
    ).text();
    expect(html1).toContain('Rolling-1.0.0');
    expect(seenQueries[0]).toContain(
      'https://discovery.internal/api/deployments/discover',
    );
    expect(seenQueries[0]).toContain('search=%3Fview%3Dv1');

    // Platform rolls out sid-v2 with a new entry URL in the same Node process
    currentSid = 'sid-v2';
    currentVersion = '2.0.0';
    currentUrl = 'https://cdn.example.com/shop-v2/mf-manifest.json';

    const html2 = await (
      await handler(
        new Request('http://portal.test/shop/home?view=v2'),
        createMockSSROptions(),
      )
    ).text();
    expect(html2).toContain('Rolling-2.0.0');
    expect(
      seenComponentProps.every(p => !('__modern_mf_discovery_store__' in p)),
    ).toBe(true);
    expect(
      seenComponentProps.every(p => !('__modern_mf_mount_id__' in p)),
    ).toBe(true);
  });
});
