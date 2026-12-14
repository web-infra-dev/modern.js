import { afterEach, describe, expect, it } from '@rstest/core';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import type { Manifest } from '@module-federation/sdk';
import {
  createBridgeServiceMiddleware,
  createEdgeBridgeServiceIngressMiddleware,
  createStaticBridgeServiceProvider,
} from './service';
import { Hono, type ServerEnv } from '@modern-js/server-core';
import { createSSRRequestCoordinator } from '@modern-js/server-core/node';

const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

const protocol = 'module-federation/bridge-ssr/producer/v1';

describe('producer local Snapshot resource addresses', () => {
  it.each([
    'root-relative',
    'path-relative',
    'auto',
    'absolute-cdn',
    'owned-drain',
  ])(
    'loads and executes the real HTTP Node expose with %s resource prefixes',
    async mode => {
      const name = `service_assets_${randomUUID().replaceAll('-', '')}`;
      const requested: string[] = [];
      let finishWork!: () => void;
      let workStarted!: () => void;
      const started = new Promise<void>(resolve => {
        workStarted = resolve;
      });
      let origin: string;
      const entryPath =
        mode === 'absolute-cdn' || mode === 'auto'
          ? '/server/remoteEntry.js'
          : '/assets/server/remoteEntry.js';
      const server = createServer((request, response) => {
        requested.push(request.url!);
        if (request.url === '/work') {
          finishWork = () => response.end('finished');
          workStarted();
          return;
        }
        if (request.url !== entryPath) {
          response.writeHead(404);
          response.end('Unexpected asset URL');
          return;
        }
        response.setHeader('content-type', 'application/javascript');
        response.end(`module.exports = {
          init() {},
          get(expose) {
            if (expose !== './App') throw Error('Unexpected expose');
            return Promise.resolve(() => ({ default: () => ({
              async renderStream(info) {
                let controller;
                let ended = false;
                const work = info.props.hold
                  ? fetch(${JSON.stringify(origin)} + '/work')
                  : undefined;
                if (work) {
                  if (!info.work) throw Error('Missing Service request owner');
                  info.work.track(work.then(response => response.text()));
                }
                return {
                  protocol: ${JSON.stringify(protocol)},
                  hydration: 'progressive',
                  abort() { if (!ended) { ended = true; controller.close(); } },
                  messages: new ReadableStream({
                    start(output) {
                      controller = output;
                      controller.enqueue({ type: 'html', html: '<div>HTTP factory: ' + info.props.city + '</div>' });
                      controller.enqueue({ type: 'ready', snapshot: { city: info.props.city } });
                      if (!work) {
                        controller.enqueue({ type: 'done' });
                        ended = true;
                        controller.close();
                      }
                    }
                  })
                };
              }
            }) }));
          }
        };`);
      });
      servers.push(server);
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      const publicPath =
        mode === 'absolute-cdn'
          ? `${origin}/browser/`
          : mode === 'auto'
            ? 'auto'
            : mode === 'root-relative'
              ? '/assets/'
              : 'assets/';
      const ssrPublicPath =
        mode === 'absolute-cdn'
          ? `${origin}/server/`
          : mode === 'auto'
            ? '/server/'
            : mode === 'root-relative'
              ? '/assets/server/'
              : 'assets/server/';
      const manifest: Manifest = {
        id: name,
        name,
        metaData: {
          name,
          globalName: name,
          type: 'app',
          publicPath,
          ssrPublicPath,
          serviceBaseUrl: `${mode === 'absolute-cdn' ? 'https://service.invalid' : origin}/application/`,
          buildInfo: { buildVersion: 'test-build', buildName: name },
          remoteEntry: { name: 'browser.js', path: '', type: 'global' },
          ssrRemoteEntry: {
            name: 'remoteEntry.js',
            path: '',
            type: 'commonjs-module',
          },
        },
        exposes: [
          {
            id: `${name}:App`,
            name: 'App',
            path: './App',
            render: 'bridge',
            servicePath: 'render',
            assets: {
              js: { sync: [], async: [] },
              css: { sync: [], async: [] },
            },
          },
        ],
        shared: [],
        remotes: [],
      };
      const handler = createBridgeServiceMiddleware({
        path: '/application/render',
        module: `${name}/App`,
        manifest: { url: `${origin}/mf-manifest.json`, data: manifest },
      });
      if (mode === 'owned-drain') {
        const gate = createSSRRequestCoordinator({
          maxPendingRequests: 1,
          requestTimeoutMs: 1000,
          drainTimeoutMs: 1000,
        });
        const app = new Hono<ServerEnv>();
        app.use('*', async (context, next) => {
          const response = await gate.handle(context.req.raw, async work => {
            context.set('ssrWork', work);
            await next();
            return context.res;
          });
          context.res = response;
          return response;
        });
        app.post('/application/render', handler);
        const controller = new AbortController();
        try {
          const response = await app.request(
            new Request(`${origin}/application/render`, {
              method: 'POST',
              signal: controller.signal,
              body: JSON.stringify({
                protocol,
                buildVersion: 'test-build',
                request: {
                  instanceId: 'weather',
                  identifierPrefix: 'weather-',
                  moduleName: `${name}/App`,
                  url: 'https://host.example/weather',
                  basename: '/weather',
                  props: { city: 'Hangzhou', hold: true },
                },
              }),
            }),
          );
          expect(response.status).toBe(200);
          const reader = response.body!.getReader();
          await reader.read();
          await started;
          controller.abort(new Error('consumer disconnected'));
          await reader.cancel().catch(() => {});
          let updated = false;
          const update = gate.update(async () => {
            updated = true;
          });
          await new Promise(resolve => setImmediate(resolve));
          expect(updated).toBe(false);
          expect(gate.status.activeRequests).toBe(1);
          finishWork();
          await expect(update).resolves.toBe(1);
          expect(updated).toBe(true);
        } finally {
          finishWork?.();
          controller.abort();
        }
        return;
      }
      const result = await handler(
        {
          get: () => undefined,
          req: {
            raw: new Request(`${origin}/application/render`, {
              method: 'POST',
              body: JSON.stringify({
                protocol,
                buildVersion: 'test-build',
                request: {
                  instanceId: 'weather',
                  identifierPrefix: 'weather-',
                  moduleName: `${name}/App`,
                  url: 'https://host.example/weather',
                  basename: '/weather',
                  props: { city: 'Hangzhou' },
                },
              }),
            }),
          },
        },
        async () => {
          throw Error('Service route was not handled');
        },
      );
      expect(result?.status).toBe(200);
      const frames = (await result!.text())
        .trim()
        .split('\n')
        .map(line => JSON.parse(line));
      expect(frames).toContainEqual({
        type: 'html',
        html: '<div>HTTP factory: Hangzhou</div>',
      });
      expect(frames.at(-1)).toEqual({ type: 'done' });
      expect(requested).toEqual([entryPath]);
      expect(manifest.metaData).toMatchObject({ publicPath, ssrPublicPath });
    },
  );
});

describe('Edge static Service Producer and Edge Service Ingress', () => {
  it('serves /_modern/mf/service/* NDJSON streams from statically bound Bridge Providers without Node self-loading', async () => {
    const manifest: Manifest = {
      id: 'edge_weather',
      name: 'edge_weather',
      metaData: {
        name: 'edge_weather',
        globalName: 'edge_weather',
        type: 'app',
        publicPath: '/static/',
        serviceBaseUrl: 'https://weather.edge.example/weather/',
        buildInfo: { buildVersion: 'edge-build-1', buildName: 'edge_weather' },
        remoteEntry: {
          name: 'remoteEntry.abc123.js',
          path: '',
          type: 'global',
        },
      },
      exposes: [
        {
          id: 'edge_weather:App',
          name: 'App',
          path: './App',
          render: 'bridge',
          servicePath: '_modern/mf/service/App',
          assets: {
            js: { sync: [], async: [] },
            css: { sync: ['app.css'], async: [] },
          },
        },
      ],
      shared: [],
      remotes: [],
    };

    let renderCount = 0;
    const authCalls: string[] = [];
    const provider = createStaticBridgeServiceProvider({
      manifest,
      basePaths: ['/weather/'],
      cache: { maxAgeMs: 60_000 },
      authorize(request) {
        authCalls.push(request.headers.get('authorization') || '');
        if (request.headers.get('authorization') !== 'Bearer edge-token') {
          return new Response('Unauthorized', { status: 401 });
        }
      },
      providers: {
        './App': {
          default: () => ({
            render() {},
            destroy() {},
            async renderStream(info) {
              renderCount++;
              const encoder = new TextEncoder();
              return {
                stream: new ReadableStream<Uint8Array>({
                  start(controller) {
                    controller.enqueue(
                      encoder.encode(
                        `<section>Edge Weather: ${String(info.props.city)}<template id="${info.identifierPrefix}shell"></template></section>`,
                      ),
                    );
                    controller.close();
                  },
                }),
                hydration: {
                  snapshot: Promise.resolve({ city: info.props.city }),
                  updates: new ReadableStream({
                    start(c) {
                      c.close();
                    },
                  }),
                  shellMarker: `${info.identifierPrefix}shell`,
                },
                abort() {},
              };
            },
          }),
        },
      },
    });

    expect(provider.routes).toEqual(['/weather/_modern/mf/service/App']);
    expect(
      await provider.handle(
        new Request('https://weather.edge.example/weather/page'),
      ),
    ).toBeUndefined();

    const makePost = (token?: string) =>
      new Request(
        'https://weather.edge.example/weather/_modern/mf/service/App',
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(token ? { authorization: token } : {}),
          },
          body: JSON.stringify({
            protocol,
            request: {
              instanceId: 'edge-inst',
              identifierPrefix: 'edge-p-',
              moduleName: 'edge_weather/App',
              url: 'https://host.edge.example/weather',
              basename: '/weather',
              props: { city: 'Hangzhou' },
            },
          }),
        },
      );

    // Auth runs before rendering or caching.
    const unauthorized = await provider.handle(makePost());
    expect(unauthorized?.status).toBe(401);
    expect(renderCount).toBe(0);

    // First authorized request: miss -> renders & caches.
    const first = await provider.handle(makePost('Bearer edge-token'));
    expect(first?.status).toBe(200);
    expect(first?.headers.get('content-type')).toContain(
      'application/x-ndjson',
    );
    expect(first?.headers.get('x-mf-bridge-cache')).toBe('miss');
    const frames = (await first!.text())
      .trim()
      .split('\n')
      .map(line => JSON.parse(line));
    expect(frames[0]).toMatchObject({
      type: 'meta',
      protocol,
      buildVersion: 'edge-build-1',
      stylesheets: ['https://weather.edge.example/static/app.css'],
      client: {
        name: 'edge_weather',
        expose: './App',
      },
    });
    expect(frames).toContainEqual({
      type: 'html',
      html: '<section>Edge Weather: Hangzhou<template id="edge-p-shell"></template></section>',
    });
    expect(frames.at(-1)).toEqual({ type: 'done' });
    expect(renderCount).toBe(1);

    // Second identical request: auth still runs, render cache hits!
    const second = await provider.handle(makePost('Bearer edge-token'));
    expect(second?.status).toBe(200);
    expect(second?.headers.get('x-mf-bridge-cache')).toBe('hit');
    expect(renderCount).toBe(1);
    expect(authCalls).toEqual(['', 'Bearer edge-token', 'Bearer edge-token']);

    // Edge Ingress using Service Binding via resolveFetch directly calls provider.fetch without public network.
    const serviceBindingFetch = async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => provider.fetch(new Request(input, init));

    const ingress = createEdgeBridgeServiceIngressMiddleware(
      {
        '*': {
          serviceHeaders: { authorization: 'Bearer edge-token' },
          resolveFetch: ({ remoteName }) =>
            remoteName === 'edge_weather'
              ? (serviceBindingFetch as typeof fetch)
              : undefined,
        },
      },
      {
        name: 'edge_host',
        remotes: [
          {
            name: 'edge_weather',
            entry: 'https://weather.edge.example/mf-manifest.json',
          },
        ],
        plugins: [
          {
            name: 'inline-manifest-fetch',
            async fetch(url) {
              if (url === 'https://weather.edge.example/mf-manifest.json') {
                return new Response(JSON.stringify(manifest), {
                  headers: { 'content-type': 'application/json' },
                });
              }
              return undefined as any;
            },
          },
        ],
      },
    );

    try {
      const ingressResponse = await ingress(
        {
          get: () => undefined,
          req: {
            raw: new Request(
              'https://host.edge.example/_modern/mf/service/edge_weather%2FApp',
              {
                method: 'POST',
                headers: {
                  origin: 'https://host.edge.example',
                  'content-type': 'application/json',
                },
                body: JSON.stringify({
                  protocol,
                  request: {
                    instanceId: 'csr-inst',
                    identifierPrefix: 'csr-p-',
                    moduleName: 'edge_weather/App',
                    url: 'https://host.edge.example/weather',
                    basename: '/weather',
                    props: { city: 'Shanghai' },
                  },
                }),
              },
            ),
          },
        },
        async () => {
          throw new Error('Ingress did not handle request');
        },
      );
      expect(ingressResponse?.status).toBe(200);
      const ingressFrames = (await ingressResponse!.text())
        .trim()
        .split('\n')
        .map(line => JSON.parse(line));
      expect(ingressFrames).toContainEqual({
        type: 'html',
        html: '<section>Edge Weather: Shanghai<template id="csr-p-shell"></template></section>',
      });
      expect(renderCount).toBe(2);
    } finally {
      await ingress.dispose();
    }
  });

  it('supports custom manifestFileName, nested downstream client.dependencies, mid-stream client updates, and allowDynamicRemotes on Edge', async () => {
    const manifest: Manifest = {
      id: 'edge_parent',
      name: 'edge_parent',
      metaData: {
        name: 'edge_parent',
        globalName: 'edge_parent',
        type: 'app',
        publicPath: '/assets/',
        serviceBaseUrl: 'https://parent.edge.example/',
        buildInfo: { buildVersion: 'parent-v1', buildName: 'edge_parent' },
        remoteEntry: {
          name: 'remoteEntry.parent.js',
          path: '',
          type: 'global',
        },
      },
      exposes: [
        {
          id: 'edge_parent:App',
          name: 'App',
          path: './App',
          render: 'bridge',
          servicePath: '_modern/mf/service/App',
          assets: {
            js: { sync: [], async: [] },
            css: { sync: [], async: [] },
          },
        },
      ],
      shared: [],
      remotes: [],
    };

    const snapshotSymbol = Symbol.for('modern-js.mf.ssr.selected-snapshot');
    const childASnapshot = {
      version: 'https://child-a.edge.example/mf-manifest.json',
      buildVersion: 'child-a-v1',
      remoteEntry: 'remoteEntry.a.js',
      remoteEntryType: 'global',
      remoteTypes: '',
      remoteTypesZip: '',
      remoteTypesAPI: '',
      remotesInfo: {},
      shared: [],
      modules: [],
      publicPath: 'https://child-a.edge.example/',
      globalName: 'child_a',
    };
    const childBSnapshot = {
      version: 'https://child-b.edge.example/mf-manifest.json',
      buildVersion: 'child-b-v2',
      remoteEntry: 'remoteEntry.b.js',
      remoteEntryType: 'global',
      remoteTypes: '',
      remoteTypesZip: '',
      remoteTypesAPI: '',
      remotesInfo: {},
      shared: [],
      modules: [],
      publicPath: 'https://child-b.edge.example/',
      globalName: 'child_b',
    };

    const moduleCache = new Map<string, any>([
      [
        'child_a',
        {
          remoteInfo: {
            name: 'child_a',
            entry: 'https://child-a.edge.example/mf-manifest.json',
          },
          [snapshotSymbol]: childASnapshot,
        },
      ],
    ]);
    const fakeProducerRuntime = {
      name: 'edge_parent',
      moduleCache,
    } as any;

    const provider = createStaticBridgeServiceProvider({
      manifest,
      manifestFileName: 'custom/manifest.json',
      runtime: fakeProducerRuntime,
      providers: {
        './App': {
          default: () => ({
            render() {},
            destroy() {},
            async renderStream(info) {
              const encoder = new TextEncoder();
              let step = 0;
              return {
                stream: new ReadableStream<Uint8Array>({
                  pull(controller) {
                    if (step === 0) {
                      step++;
                      controller.enqueue(
                        encoder.encode(
                          `<section>Parent<template id="${info.identifierPrefix}shell"></template>`,
                        ),
                      );
                      return;
                    }
                    if (step === 1) {
                      step++;
                      // Simulate a lazy nested downstream remote loading mid-stream.
                      moduleCache.set('child_b', {
                        remoteInfo: {
                          name: 'child_b',
                          entry:
                            'https://child-b.edge.example/mf-manifest.json',
                        },
                        [snapshotSymbol]: childBSnapshot,
                      });
                      controller.enqueue(
                        encoder.encode('<span>Lazy Child B</span></section>'),
                      );
                      return;
                    }
                    controller.close();
                  },
                }),
                hydration: {
                  snapshot: Promise.resolve({ ok: true }),
                  updates: new ReadableStream({
                    start(c) {
                      c.close();
                    },
                  }),
                  shellMarker: `${info.identifierPrefix}shell`,
                },
                abort() {},
              };
            },
          }),
        },
      },
    });

    const response = await provider.handle(
      new Request('https://parent.edge.example/_modern/mf/service/App', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          protocol,
          request: {
            instanceId: 'nested-1',
            identifierPrefix: 'nested-p-',
            moduleName: 'edge_parent/App',
            url: 'https://host.edge.example/',
            basename: '/',
            props: {},
          },
        }),
      }),
    );
    expect(response?.status).toBe(200);
    const frames = (await response!.text())
      .trim()
      .split('\n')
      .map(line => JSON.parse(line));

    // Custom manifestFileName is reflected in the snapshot version URL.
    expect(frames[0]).toMatchObject({
      type: 'meta',
      client: {
        name: 'edge_parent',
        expose: './App',
        snapshot: {
          version: 'https://parent.edge.example/assets/custom/manifest.json',
        },
        dependencies: [{ name: 'child_a', snapshot: childASnapshot }],
      },
    });

    // Mid-stream newly loaded child_b triggers a { type: 'client', client } frame with both dependencies.
    const clientUpdate = frames.find(frame => frame.type === 'client');
    expect(clientUpdate).toBeDefined();
    expect(clientUpdate.client.dependencies).toEqual([
      { name: 'child_a', snapshot: childASnapshot },
      { name: 'child_b', snapshot: childBSnapshot },
    ]);
    expect(frames.at(-1)).toEqual({ type: 'done' });

    // Test allowDynamicRemotes on createEdgeBridgeServiceIngressMiddleware.
    const dynamicSymbol = Symbol.for('modern-js.mf.discovery.service-remotes');
    const prevDynamicMap = (globalThis as Record<symbol, unknown>)[
      dynamicSymbol
    ];
    const dynamicMap = new Map<
      string,
      { name: string; entry?: string; version?: string }
    >([
      [
        'edge_parent',
        {
          name: 'edge_parent',
          entry: 'https://parent.edge.example/custom/manifest.json',
        },
      ],
    ]);
    (globalThis as Record<symbol, unknown>)[dynamicSymbol] = dynamicMap;

    const serviceBindingFetch = async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => provider.fetch(new Request(input, init));

    const makeIngressContext = () => ({
      get: () => undefined,
      req: {
        raw: new Request(
          'https://host.edge.example/_modern/mf/service/edge_parent%2FApp',
          {
            method: 'POST',
            headers: {
              origin: 'https://host.edge.example',
              'content-type': 'application/json',
            },
            body: JSON.stringify({
              protocol,
              request: {
                instanceId: 'dyn-1',
                identifierPrefix: 'dyn-p-',
                moduleName: 'edge_parent/App',
                url: 'https://host.edge.example/',
                basename: '/',
                props: {},
              },
            }),
          },
        ),
      },
    });

    const strictIngress = createEdgeBridgeServiceIngressMiddleware(
      {},
      { name: 'edge_host_strict', remotes: [] },
    );
    const dynamicIngress = createEdgeBridgeServiceIngressMiddleware(
      {
        '*': {
          resolveFetch: ({ remoteName }) =>
            remoteName === 'edge_parent'
              ? (serviceBindingFetch as typeof fetch)
              : undefined,
        },
      },
      {
        name: 'edge_host_dynamic',
        remotes: [],
        allowDynamicRemotes: true,
        plugins: [
          {
            name: 'inline-dynamic-manifest',
            async fetch(url) {
              if (url === 'https://parent.edge.example/custom/manifest.json') {
                return new Response(JSON.stringify(manifest), {
                  headers: { 'content-type': 'application/json' },
                });
              }
              return undefined as any;
            },
          },
        ],
      },
    );

    try {
      const rejected = await strictIngress(makeIngressContext(), async () => {
        throw new Error('strict ingress did not handle');
      });
      expect(rejected?.status).toBe(400);

      const allowed = await dynamicIngress(makeIngressContext(), async () => {
        throw new Error('dynamic ingress did not handle');
      });
      expect(allowed?.status).toBe(200);
      const allowedFrames = (await allowed!.text())
        .trim()
        .split('\n')
        .map(line => JSON.parse(line));
      expect(
        allowedFrames.some(
          frame => frame.type === 'html' && frame.html.includes('Parent'),
        ),
      ).toBe(true);
    } finally {
      await strictIngress.dispose();
      await dynamicIngress.dispose();
      if (prevDynamicMap === undefined) {
        delete (globalThis as Record<symbol, unknown>)[dynamicSymbol];
      } else {
        (globalThis as Record<symbol, unknown>)[dynamicSymbol] = prevDynamicMap;
      }
    }
  });

  it('handles Edge Service CORS preflight, allowlist POST, and authorize 401 CORS headers end-to-end', async () => {
    const manifest: any = {
      id: 'edge_cors_remote',
      name: 'edge_cors_remote',
      metaData: {
        name: 'edge_cors_remote',
        type: 'app',
        buildInfo: {
          buildVersion: 'cors-build-1',
          buildName: 'edge_cors_remote',
        },
        remoteEntry: {
          name: 'remoteEntry.js',
          path: '',
          type: 'global',
        },
        publicPath: 'https://cors.edge.example/',
        serviceBaseUrl: 'https://cors.edge.example/_modern/mf/service/',
        ssrRemoteEntry: {
          name: 'remoteEntry.js',
          path: 'bundles',
          type: 'commonjs-module',
        },
        types: { path: '', name: '', zip: '', api: '' },
        globalName: 'edge_cors_remote',
        pluginVersion: '2.9.5',
      },
      shared: [],
      remotes: [],
      exposes: [
        {
          id: 'edge_cors_remote:App',
          name: 'App',
          path: './App',
          render: 'bridge',
          servicePath: 'App',
          assets: {
            js: { sync: [], async: [] },
            css: { sync: [], async: [] },
          },
        },
      ],
    };

    const provider = createStaticBridgeServiceProvider({
      manifest,
      cors: ['https://static-csr.example'],
      authorize(request) {
        if (request.headers.get('authorization') !== 'Bearer valid') {
          return new Response('Unauthorized', { status: 401 });
        }
      },
      providers: {
        './App': () => ({
          render: () => {},
          destroy: () => {},
          renderStream: async () => ({
            stream: new ReadableStream({
              start(controller) {
                controller.enqueue(new TextEncoder().encode('<p>CORS OK</p>'));
                controller.close();
              },
            }),
            snapshot: Promise.resolve({ ok: true }),
            abort() {},
          }),
        }),
      },
    });

    const preflight = await provider.handle(
      new Request('https://cors.edge.example/_modern/mf/service/App', {
        method: 'OPTIONS',
        headers: { origin: 'https://static-csr.example' },
      }),
    );
    expect(preflight?.status).toBe(204);
    expect(preflight?.headers.get('access-control-allow-origin')).toBe(
      'https://static-csr.example',
    );
    expect(preflight?.headers.get('vary')).toBe('Origin');

    const deniedOrigin = await provider.handle(
      new Request('https://cors.edge.example/_modern/mf/service/App', {
        method: 'OPTIONS',
        headers: { origin: 'https://evil.example' },
      }),
    );
    expect(deniedOrigin?.status).toBe(403);

    const postBody = JSON.stringify({
      protocol,
      buildVersion: 'cors-build-1',
      request: {
        instanceId: 'cors-inst',
        identifierPrefix: 'cors-p-',
        moduleName: 'edge_cors_remote/App',
        url: 'https://static-csr.example/',
        props: {},
      },
    });

    const unauth = await provider.handle(
      new Request('https://cors.edge.example/_modern/mf/service/App', {
        method: 'POST',
        headers: {
          origin: 'https://static-csr.example',
          'content-type': 'application/json',
        },
        body: postBody,
      }),
    );
    expect(unauth?.status).toBe(401);
    expect(unauth?.headers.get('access-control-allow-origin')).toBe(
      'https://static-csr.example',
    );
    expect(unauth?.headers.get('vary')).toBe('Origin');

    const allowed = await provider.handle(
      new Request('https://cors.edge.example/_modern/mf/service/App', {
        method: 'POST',
        headers: {
          origin: 'https://static-csr.example',
          authorization: 'Bearer valid',
          'content-type': 'application/json',
        },
        body: postBody,
      }),
    );
    expect(allowed?.status).toBe(200);
    expect(allowed?.headers.get('access-control-allow-origin')).toBe(
      'https://static-csr.example',
    );
    expect(await allowed!.text()).toContain('CORS OK');
  });

  it('resolves meta.stylesheets against client publicPath instead of server ssrPublicPath in both Node and Static/Edge producers', async () => {
    const name = `service_css_prefix_${randomUUID().replaceAll('-', '')}`;
    let origin: string;
    const server = createServer((request, response) => {
      if (request.url !== '/bundles/remoteEntry.js') {
        response.writeHead(404).end('Unexpected Node asset URL');
        return;
      }
      response.setHeader('content-type', 'application/javascript');
      response.end(`module.exports = {
        init() {},
        get(expose) {
          if (expose !== './App') throw Error('Unexpected expose');
          return Promise.resolve(() => ({ default: () => ({
            async renderStream() {
              return {
                protocol: ${JSON.stringify(protocol)},
                hydration: 'progressive',
                abort() {},
                messages: new ReadableStream({
                  start(output) {
                    output.enqueue({ type: 'html', html: '<div>styled</div>' });
                    output.enqueue({ type: 'ready', snapshot: {} });
                    output.enqueue({ type: 'done' });
                    output.close();
                  }
                })
              };
            }
          }) }));
        }
      };`);
    });
    servers.push(server);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    const manifest: Manifest = {
      id: name,
      name,
      metaData: {
        name,
        globalName: name,
        type: 'app',
        publicPath: '/',
        ssrPublicPath: '/bundles/',
        serviceBaseUrl: `${origin}/_modern/mf/service/`,
        buildInfo: { buildVersion: 'css-build-1', buildName: name },
        remoteEntry: { name: 'vmok-remote-entry.js', path: '', type: 'global' },
        ssrRemoteEntry: {
          name: 'remoteEntry.js',
          path: '',
          type: 'commonjs-module',
        },
      },
      exposes: [
        {
          id: `${name}:App`,
          name: 'App',
          path: './App',
          render: 'bridge',
          servicePath: 'App',
          assets: {
            js: { sync: ['static/js/App.js'], async: [] },
            css: { sync: ['static/css/App.hash.css'], async: [] },
          },
        },
      ],
      shared: [],
      remotes: [],
    };

    const postPayload = JSON.stringify({
      protocol,
      request: {
        instanceId: 'css-inst',
        identifierPrefix: 'css-p-',
        moduleName: `${name}/App`,
        url: 'https://host.example/',
        props: {},
      },
    });

    // 1. Verify Node Service Producer (`createBridgeServiceMiddleware`)
    const nodeApp = new Hono<ServerEnv>();
    const nodeMiddleware = createBridgeServiceMiddleware({
      path: '/_modern/mf/service/App',
      module: `${name}/App`,
      manifest: { url: `${origin}/mf-manifest.json`, data: manifest },
    });
    nodeApp.post('/_modern/mf/service/App', nodeMiddleware);
    try {
      const nodeRes = await nodeApp.request(
        new Request(`${origin}/_modern/mf/service/App`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: postPayload,
        }),
      );
      expect(nodeRes.status).toBe(200);
      const [nodeMetaLine] = (await nodeRes.text()).trim().split('\n');
      const nodeMeta = JSON.parse(nodeMetaLine);
      expect(nodeMeta.stylesheets).toEqual([
        `${origin}/static/css/App.hash.css`,
      ]);
    } finally {
      await nodeMiddleware.dispose();
    }

    // 2. Verify Static / Edge Service Producer (`createStaticBridgeServiceProvider`)
    const edgeProvider = createStaticBridgeServiceProvider({
      manifest,
      providers: {
        './App': () => ({
          render: () => {},
          destroy: () => {},
          renderStream: async () => ({
            stream: new ReadableStream({
              start(controller) {
                controller.enqueue(new TextEncoder().encode('<div>edge</div>'));
                controller.close();
              },
            }),
            snapshot: Promise.resolve({}),
            abort() {},
          }),
        }),
      },
    });
    const edgeRes = await edgeProvider.fetch(
      new Request(`${origin}/_modern/mf/service/App`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: postPayload,
      }),
    );
    expect(edgeRes.status).toBe(200);
    const [edgeMetaLine] = (await edgeRes.text()).trim().split('\n');
    const edgeMeta = JSON.parse(edgeMetaLine);
    expect(edgeMeta.stylesheets).toEqual([`${origin}/static/css/App.hash.css`]);
  });

  it('validates root expose "." in Edge Service Producer -> fetchBridgeService roundtrip', async () => {
    const { fetchBridgeService } =
      await import('@module-federation/bridge-react/service-edge');
    const origin = 'https://root-edge.example';
    const manifest: Manifest = {
      id: 'root_edge:root-v1',
      name: 'root_edge',
      metaData: {
        name: 'root_edge',
        type: 'app',
        buildInfo: { buildVersion: 'root-v1', buildName: 'root_edge' },
        remoteEntry: {
          name: 'remoteEntry.js',
          path: '',
          type: 'global',
        },
        types: { path: '', name: '', zip: '', api: '' },
        globalName: 'root_edge',
        pluginVersion: '2.0.0',
        publicPath: `${origin}/`,
        serviceBaseUrl: `${origin}/_modern/mf/service/`,
      },
      shared: [],
      remotes: [],
      exposes: [
        {
          id: 'root_edge:.',
          name: '.',
          path: '.',
          render: 'bridge',
          isService: true,
          servicePath: 'index',
          assets: {
            js: { sync: ['root.js'], async: [] },
            css: { sync: [], async: [] },
          },
        },
      ],
    };

    const provider = createStaticBridgeServiceProvider({
      manifest,
      providers: {
        '.': () => ({
          render: () => {},
          destroy: () => {},
          renderStream: async () => ({
            stream: new ReadableStream({
              start(controller) {
                controller.enqueue(
                  new TextEncoder().encode('<section>root-ok</section>'),
                );
                controller.close();
              },
            }),
            snapshot: Promise.resolve({ root: true }),
            abort() {},
          }),
        }),
      },
    });

    const result = await fetchBridgeService(
      {
        instanceId: 'root-test',
        identifierPrefix: 'mf-root-',
        url: 'https://host.example/',
        headers: {},
        moduleName: 'root_edge',
        props: { hello: 'world' },
        signal: new AbortController().signal,
      },
      {
        url: `${origin}/_modern/mf/service/index`,
        fetch: (input, init) =>
          provider.fetch(
            input instanceof Request ? input : new Request(input, init),
          ),
      },
    );

    expect(result.client.name).toBe('root_edge');
    expect(result.client.expose).toBe('.');
    const reader = result.messages.getReader();
    const types: string[] = [];
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      types.push(next.value.type);
    }
    expect(types).toEqual(['html', 'data', 'done']);
  });

  it('merges wildcard/remote/id headers and serviceHeaders case-insensitively and resolves cold dynamic remotes on Edge ingress', async () => {
    const {
      createEdgeBridgeServiceIngressMiddleware,
      resolveBridgeServicePolicy,
    } = await import('./edgeService');

    const policy = resolveBridgeServicePolicy(
      {
        '*': {
          forwardHeaders: ['cookie', 'accept-language'],
          headers: { 'X-Base': 'root', 'Accept-Language': 'en' },
          serviceHeaders: {
            Authorization: 'Bearer base-token',
            'X-Trace': '1',
          },
        },
        billing: {
          headers: { 'accept-language': 'zh', 'x-remote': 'billing' },
          serviceHeaders: { 'x-tenant': 'eu' },
        },
        'billing/App': {
          forwardHeaders: [],
          serviceHeaders: { authorization: 'Bearer override-token' },
        },
      },
      'billing/App',
      { name: 'billing' },
    );
    expect(policy.headers).toEqual({
      'X-Base': 'root',
      'accept-language': 'zh',
      'x-remote': 'billing',
    });
    expect(policy.serviceHeaders).toEqual({
      'X-Trace': '1',
      'x-tenant': 'eu',
      authorization: 'Bearer override-token',
    });
    expect(policy.forwardHeaders).toEqual([]);

    // Cold Edge ingress with zero static remotes resolves sibling via server-trusted resolveDynamicRemote
    const coldOrigin = 'https://cold-host.example';
    const siblingOrigin = 'https://sibling.example';
    const siblingManifest: Manifest = {
      id: 'cold_sibling:sib-v1',
      name: 'cold_sibling',
      metaData: {
        name: 'cold_sibling',
        type: 'app',
        buildInfo: { buildVersion: 'sib-v1', buildName: 'cold_sibling' },
        remoteEntry: { name: 'remoteEntry.js', path: '', type: 'global' },
        types: { path: '', name: '', zip: '', api: '' },
        globalName: 'cold_sibling',
        pluginVersion: '2.0.0',
        publicPath: `${siblingOrigin}/`,
        serviceBaseUrl: `${siblingOrigin}/_modern/mf/service/`,
      },
      shared: [],
      remotes: [],
      exposes: [
        {
          id: 'cold_sibling:./App',
          name: 'App',
          path: './App',
          render: 'bridge',
          isService: true,
          servicePath: 'App',
          assets: {
            js: { sync: ['app.js'], async: [] },
            css: { sync: [], async: [] },
          },
        },
      ],
    };
    const siblingProducer = createStaticBridgeServiceProvider({
      manifest: siblingManifest,
      providers: {
        './App': () => ({
          render: () => {},
          destroy: () => {},
          renderStream: async () => ({
            stream: new ReadableStream({
              start(controller) {
                controller.enqueue(
                  new TextEncoder().encode('<p>cold-sibling-ok</p>'),
                );
                controller.close();
              },
            }),
            snapshot: Promise.resolve({}),
            abort() {},
          }),
        }),
      },
    });
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      if (url === `${siblingOrigin}/mf-manifest.json`) {
        return new Response(JSON.stringify(siblingManifest), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return origFetch(input, init);
    }) as typeof fetch;

    try {
      const ingress = createEdgeBridgeServiceIngressMiddleware(
        {
          '*': {
            fetch: (input, init) =>
              siblingProducer.fetch(
                input instanceof Request ? input : new Request(input, init),
              ),
          },
        },
        {
          origin: coldOrigin,
          remotes: [],
          allowDynamicRemotes: true,
          resolveDynamicRemote: async id =>
            id.startsWith('cold_sibling')
              ? {
                  name: 'cold_sibling',
                  entry: `${siblingOrigin}/mf-manifest.json`,
                }
              : undefined,
        },
      );

      const res = await ingress(
        {
          req: {
            raw: new Request(
              `${coldOrigin}/_modern/mf/service/cold_sibling%2FApp`,
              {
                method: 'POST',
                headers: {
                  origin: coldOrigin,
                  'content-type': 'application/json',
                },
                body: JSON.stringify({
                  protocol: 'module-federation/bridge-ssr/producer/v1',
                  request: {
                    instanceId: 'cold-1',
                    identifierPrefix: 'mf-cold-',
                    url: `${coldOrigin}/sibling`,
                    headers: {},
                    moduleName: 'cold_sibling/App',
                    props: {},
                  },
                }),
              },
            ),
          },
          get: () => undefined,
        },
        async () => {},
      );

      expect(res?.status).toBe(200);
      expect(await res?.text()).toContain('cold-sibling-ok');
    } finally {
      globalThis.fetch = origFetch;
      delete (globalThis as Record<symbol, unknown>)[
        Symbol.for('modern-js.mf.discovery.service-remotes')
      ];
    }
  });
});
