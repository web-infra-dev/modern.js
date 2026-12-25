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
} from '../../src/mf/discovery/plugin.node';
import { useDiscovery } from '../../src/mf/discovery';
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

  it('records only the snapshot actually serialized by Discovery and keeps it frozen after store refresh', async () => {
    let callCount = 0;
    const plugin = mfDiscoveryPlugin({
      resolver: {
        default: async () => {
          callCount += 1;
          const entry = callCount === 1 ? 'old.js' : 'fresh.js';
          return {
            sid: `sid-${callCount}`,
            routes: [
              {
                route: 'shop/*',
                moduleName: 'shop',
                expose: './App',
                versionOrUrl: 'stable',
                discoverChildren: false,
              },
            ],
            moduleInfo: {
              'portal-ssr': {
                version: '',
                remotesInfo: { shop: { matchedVersion: 'stable' } },
              },
              'shop:stable': {
                version: 'stable',
                remoteEntry: entry,
                publicPath: 'https://cdn.example.com/shop/',
                remotesInfo: {},
              },
            },
          };
        },
      },
    });

    const onBeforeRenderFns: Array<(ctx: any) => Promise<void> | void> = [];
    let streamExtFactory: (() => any) | undefined;
    const onDisposeFns: Array<() => void> = [];

    plugin.setup({
      modifyRoutes() {},
      wrapRoot() {},
      onBeforeRender(fn: (ctx: any) => Promise<void> | void) {
        onBeforeRenderFns.push(fn);
      },
      extendStreamSSR(fn: () => any) {
        streamExtFactory = fn;
      },
      onDispose(fn: () => void) {
        onDisposeFns.push(fn);
      },
    } as any);

    const rawRequest = new Request('http://portal.test/shop/home');
    const context: any = {
      ssrContext: {
        request: { raw: rawRequest },
        baseUrl: '/',
        nonce: 'n-1',
        htmlModifiers: [],
      },
    };
    const streamExt = streamExtFactory!();
    streamExt.init({ nonce: 'n-1' });

    for (const fn of onBeforeRenderFns) {
      await fn(context);
    }

    const snapshotGetter = (
      rawRequest as unknown as Record<
        symbol,
        (() => Record<string, unknown> | undefined) | undefined
      >
    )[Symbol.for('modern-js.mf.ssr.discovery-snapshot')];
    const keysGetter = (
      rawRequest as unknown as Record<symbol, (() => string[]) | undefined>
    )[Symbol.for('modern-js.mf.ssr.discovery-keys')];

    // Before the Discovery script tag is actually emitted, nothing should be reported as emitted.
    expect(snapshotGetter?.()).toBeUndefined();
    expect(keysGetter?.()).toEqual([]);

    // Emit the Discovery script tag (captures `old.js`).
    const bootstrapTag = streamExt.getBootstrapScripts();
    expect(bootstrapTag).toContain('old.js');
    expect((snapshotGetter?.()?.['shop:stable'] as any)?.remoteEntry).toBe(
      'old.js',
    );
    expect(keysGetter?.()).toContain('shop:stable');

    // Refresh the store to `fresh.js` after the Discovery tag was already emitted.
    await context.discovery.discover({ cache: 'reload' });
    expect((snapshotGetter?.()?.['shop:stable'] as any)?.remoteEntry).toBe(
      'old.js',
    );

    for (const fn of onDisposeFns) {
      fn();
    }
  });
});
