import React from 'react';
import { PassThrough, Readable } from 'node:stream';
import { renderToPipeableStream, renderToString } from 'react-dom/server';
import { Outlet, useLoaderData } from '@modern-js/runtime-utils/router';
import { afterEach, describe, expect, it, rs } from '@rstest/core';
import { helpers, init } from '@module-federation/enhanced/runtime';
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
import { mfDiscoveryPlugin, useDiscovery } from '../../src/mf.node';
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
          return {
            factory: () => mod,
          };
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

    function RootLayout() {
      const data = useLoaderData() as { ready: boolean };
      return (
        <div>
          <span>{`Layout:${String(data.ready)}`}</span>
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
          loader: ({ context }: any) => {
            loaderSawApplications =
              typeof context?.discovery?.discover === 'function';
            return { ready: loaderSawApplications };
          },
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

    const handler = await createRequestHandler(
      async (_request, Root, options) => {
        const body = await new Promise<string>((resolve, reject) => {
          const out = new PassThrough();
          const stream = Readable.toWeb(out) as ReadableStream<Uint8Array>;
          const { pipe } = renderToPipeableStream(
            wrapContext(<Root />, options.runtimeContext),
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
        for (const mod of options.runtimeContext.ssrContext?.htmlModifiers ||
          []) {
          html = mod(html);
        }
        return new Response(html, {
          headers: { 'content-type': 'text/html' },
        });
      },
    );

    const request = new Request('http://portal.test/shop/detail', {
      headers: {
        'x-tenant': 'acme',
        cookie: 'session=top-secret',
      },
    });
    const response = await handler(request, {
      resource: {
        entryName: 'index',
        route: { entryName: 'index', urlPath: '/', isSSR: true },
        routeManifest: {},
        loadableStats: {},
        htmlTemplate:
          '<html><head></head><body><!--<?- html ?>--></body></html>',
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
    } as any);

    const html = await response.text();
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
            const apps = useDiscovery();
            const routes = apps.getRoutesForMount('root');
            return (
              <div>{`Routes:${routes.map(r => r.moduleName).join(',')}`}</div>
            );
          },
        },
      ],
    });
    registerRuntimeDefinition((context, instancePlugins) =>
      createRuntime(
        [
          mfDiscoveryPlugin({
            resolver: {
              default: async ctx => {
                const delay = ctx.pathname === '/alpha' ? 30 : 5;
                await new Promise(resolve => setTimeout(resolve, delay));
                const mod =
                  ctx.pathname === '/alpha' ? 'alpha_mod' : 'beta_mod';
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
          }),
          routerPlugin({}),
        ],
        undefined,
        context,
        instancePlugins,
      ),
    );

    const handler = await createRequestHandler(
      async (_request, Root, options) =>
        new Response(
          renderToString(wrapContext(<Root />, options.runtimeContext)),
        ),
    );

    const opts = {
      resource: {
        entryName: 'index',
        route: { entryName: 'index', urlPath: '/', isSSR: true },
        routeManifest: {},
        loadableStats: {},
        htmlTemplate: '<html><head></head><body></body></html>',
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

    const [r1, r2] = await Promise.all([
      handler(new Request('http://portal.test/alpha'), opts).then(r =>
        r.text(),
      ),
      handler(new Request('http://portal.test/beta'), opts).then(r => r.text()),
    ]);

    expect(r1).toContain('Routes:alpha_mod');
    expect(r1).not.toContain('beta_mod');
    expect(r2).toContain('Routes:beta_mod');
    expect(r2).not.toContain('alpha_mod');
  });

  it('inlines only matched moduleInfo (sync-only) and lightweight sibling skeletons in SSR HTML under default matched-then-idle strategy', async () => {
    const serverInstance = createServerMFHost({
      'shop/App': {
        default: () => <div>SSR-Matched-Shop</div>,
      },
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

    setGlobalContext({
      entryName: 'index',
      basename: '/',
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
    registerRuntimeDefinition((context, instancePlugins) =>
      createRuntime(
        [mfDiscoveryPlugin({ resolver: { default: load } }), routerPlugin({})],
        undefined,
        context,
        instancePlugins,
      ),
    );

    const handler = await createRequestHandler(
      async (_request, Root, options) => {
        const body = await new Promise<string>((resolve, reject) => {
          const out = new PassThrough();
          const stream = Readable.toWeb(out) as ReadableStream<Uint8Array>;
          const { pipe } = renderToPipeableStream(
            wrapContext(<Root />, options.runtimeContext),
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
        for (const mod of options.runtimeContext.ssrContext?.htmlModifiers ||
          []) {
          html = mod(html);
        }
        return new Response(html, {
          headers: { 'content-type': 'text/html' },
        });
      },
    );

    const response = await handler(
      new Request('http://portal.test/shop/home'),
      {
        resource: {
          entryName: 'index',
          route: { entryName: 'index', urlPath: '/', isSSR: true },
          routeManifest: {},
          loadableStats: {},
          htmlTemplate: '<html><head></head><body></body></html>',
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
      } as any,
    );

    const html = await response.text();
    expect(html).toContain('SSR-Matched-Shop');
    expect(html).toContain('ssr-sid-1');
    // Matched sync assets are inlined; async assets & unmatched sibling moduleInfo are NOT.
    expect(html).toContain('shop.sync.js');
    expect(html).not.toContain('shop.async.js');
    expect(html).not.toContain('orders.sync.js');
    expect(html).not.toContain('orders:2.0.0');
    // Unmatched sibling skeleton metadata IS preserved.
    expect(html).toContain('"title":"Orders"');
    expect(html).toContain('"icon":"box"');
    // Only matched `shop` was registered on the server MF instance.
    expect(serverInstance.options.remotes.map(r => r.name)).toEqual(['shop']);
  });
});
