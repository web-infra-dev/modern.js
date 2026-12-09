import { afterEach, describe, expect, it, rs } from '@rstest/core';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import type { Manifest } from '@module-federation/sdk';
import {
  closeTestServers,
  createIngressContext,
  createServiceManifest,
  createServiceRequestBody,
  readNdjsonFrames,
  SERVICE_PROTOCOL as protocol,
} from '../../tests/helpers/serviceTestUtils';
import {
  createBridgeServiceMiddleware,
  createEdgeBridgeServiceIngressMiddleware,
  createStaticBridgeServiceProvider,
} from './service';
import { Hono, type ServerEnv } from '@modern-js/server-core';
import { createSSRRequestCoordinator } from '@modern-js/server-core/node';

const servers: Server[] = [];
afterEach(() => closeTestServers(servers));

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

  it('supports custom manifestFileName, nested downstream client.dependencies, and mid-stream client updates on Edge without redundant frames', async () => {
    const manifest = createServiceManifest({
      name: 'edge_parent',
      buildVersion: 'parent-v1',
      publicPath: '/assets/',
      serviceBaseUrl: 'https://parent.edge.example/',
      remoteEntryName: 'remoteEntry.parent.js',
    });

    const snapshotSymbol = Symbol.for('modern-js.mf.ssr.selected-snapshot');
    const makeChildSnap = (id: string, buildVersion: string) => ({
      version: `https://${id}.edge.example/mf-manifest.json`,
      buildVersion,
      remoteEntry: `remoteEntry.${id}.js`,
      remoteEntryType: 'global',
      remoteTypes: '',
      remoteTypesZip: '',
      remoteTypesAPI: '',
      remotesInfo: {},
      shared: [],
      modules: [],
      publicPath: `https://${id}.edge.example/`,
      globalName: id.replace('-', '_'),
    });
    const childASnapshot = makeChildSnap('child-a', 'child-a-v1');
    const childBSnapshot = makeChildSnap('child-b', 'child-b-v2');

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
        body: JSON.stringify(
          createServiceRequestBody({
            instanceId: 'nested-1',
            identifierPrefix: 'nested-p-',
            moduleName: 'edge_parent/App',
            url: 'https://host.edge.example/',
          }),
        ),
      }),
    );
    expect(response?.status).toBe(200);
    const frames = await readNdjsonFrames(response!);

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

    const clientUpdates = frames.filter(frame => frame.type === 'client');
    expect(clientUpdates).toHaveLength(1);
    expect(clientUpdates[0].client.dependencies).toEqual([
      { name: 'child_a', snapshot: childASnapshot },
      { name: 'child_b', snapshot: childBSnapshot },
    ]);
    expect(frames.at(-1)).toEqual({ type: 'done' });
  });

  it('coalesces concurrent Edge ingress cold-start initialization and supports allowDynamicRemotes + deployment entry updates', async () => {
    const manifestV1 = createServiceManifest({
      name: 'edge_dyn',
      buildVersion: 'dyn-v1',
      publicPath: '/assets/',
      serviceBaseUrl: 'https://dyn.edge.example/',
    });
    const manifestV2 = createServiceManifest({
      name: 'edge_dyn',
      buildVersion: 'dyn-v2',
      publicPath: '/assets/',
      serviceBaseUrl: 'https://dyn-v2.edge.example/',
    });

    const makeProvider = (label: string, manifest: Manifest) =>
      createStaticBridgeServiceProvider({
        manifest,
        providers: {
          './App': () => ({
            render() {},
            destroy() {},
            renderStream: async () => ({
              stream: new ReadableStream({
                start(c) {
                  c.enqueue(new TextEncoder().encode(`<p>${label}</p>`));
                  c.close();
                },
              }),
              snapshot: Promise.resolve({ label }),
              abort() {},
            }),
          }),
        },
      });
    const providerV1 = makeProvider('EdgeV1', manifestV1);
    const providerV2 = makeProvider('EdgeV2', manifestV2);

    const dynamicSymbol = Symbol.for('modern-js.mf.discovery.service-remotes');
    const prevDynamicMap = (globalThis as Record<symbol, unknown>)[
      dynamicSymbol
    ];
    const dynamicMap = new Map<
      string,
      { name: string; entry?: string; version?: string }
    >([
      [
        'edge_dyn',
        {
          name: 'edge_dyn',
          entry: 'https://dyn.edge.example/v1/mf-manifest.json',
        },
      ],
    ]);
    (globalThis as Record<symbol, unknown>)[dynamicSymbol] = dynamicMap;

    const serviceBindingFetch = async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const req = new Request(input, init);
      return req.url.startsWith('https://dyn-v2.edge.example/')
        ? providerV2.fetch(req)
        : providerV1.fetch(req);
    };

    const loadPlugins = rs.fn(async () => {
      await new Promise(resolve => setTimeout(resolve, 15));
      return [
        {
          name: 'inline-dynamic-manifest',
          async fetch(url: string) {
            if (url === 'https://dyn.edge.example/v1/mf-manifest.json') {
              return new Response(JSON.stringify(manifestV1), {
                headers: { 'content-type': 'application/json' },
              });
            }
            if (url === 'https://dyn-v2.edge.example/v2/mf-manifest.json') {
              return new Response(JSON.stringify(manifestV2), {
                headers: { 'content-type': 'application/json' },
              });
            }
            return undefined as any;
          },
        },
      ];
    });

    const makeContext = () =>
      createIngressContext(
        'https://host.edge.example/_modern/mf/service/edge_dyn%2FApp',
        createServiceRequestBody({
          instanceId: 'dyn-1',
          identifierPrefix: 'dyn-p-',
          moduleName: 'edge_dyn/App',
          url: 'https://host.edge.example/',
        }),
      );

    const strictIngress = createEdgeBridgeServiceIngressMiddleware(
      {},
      { name: 'edge_host_strict', remotes: [] },
    );
    const dynamicIngress = createEdgeBridgeServiceIngressMiddleware(
      {
        '*': {
          resolveFetch: ({ remoteName }) =>
            remoteName === 'edge_dyn'
              ? (serviceBindingFetch as typeof fetch)
              : undefined,
        },
      },
      {
        name: 'edge_host_dynamic',
        remotes: [],
        allowDynamicRemotes: true,
        plugins: loadPlugins,
      },
    );

    try {
      const rejected = await strictIngress(makeContext(), async () => {
        throw new Error('strict ingress did not handle');
      });
      expect(rejected?.status).toBe(400);

      // Two concurrent cold-start requests must coalesce options.plugins() to 1 call.
      const [first, second] = await Promise.all([
        dynamicIngress(makeContext(), async () => {}),
        dynamicIngress(makeContext(), async () => {}),
      ]);
      expect(first?.status).toBe(200);
      expect(second?.status).toBe(200);
      expect(loadPlugins).toHaveBeenCalledTimes(1);
      expect(await first!.text()).toContain('EdgeV1');

      // Updating the dynamic remote entry URL switches resolution to v2 without recreate.
      dynamicMap.set('edge_dyn', {
        name: 'edge_dyn',
        entry: 'https://dyn-v2.edge.example/v2/mf-manifest.json',
      });
      const upgraded = await dynamicIngress(makeContext(), async () => {});
      expect(upgraded?.status).toBe(200);
      expect(await upgraded!.text()).toContain('EdgeV2');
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
    const manifest = createServiceManifest({
      name: 'edge_cors_remote',
      buildVersion: 'cors-build-1',
      publicPath: 'https://cors.edge.example/',
      serviceBaseUrl: 'https://cors.edge.example/_modern/mf/service/',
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
    });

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

    const postBody = JSON.stringify(
      createServiceRequestBody({
        instanceId: 'cors-inst',
        identifierPrefix: 'cors-p-',
        moduleName: 'edge_cors_remote/App',
        url: 'https://static-csr.example/',
      }),
    );

    const cases = [
      {
        method: 'OPTIONS',
        headers: { origin: 'https://static-csr.example' },
        status: 204,
        acao: 'https://static-csr.example',
        vary: 'Origin',
      },
      {
        method: 'OPTIONS',
        headers: { origin: 'https://evil.example' },
        status: 403,
      },
      {
        method: 'POST',
        headers: {
          origin: 'https://static-csr.example',
          'content-type': 'application/json',
        },
        body: postBody,
        status: 401,
        acao: 'https://static-csr.example',
        vary: 'Origin',
      },
      {
        method: 'POST',
        headers: {
          origin: 'https://static-csr.example',
          authorization: 'Bearer valid',
          'content-type': 'application/json',
        },
        body: postBody,
        status: 200,
        acao: 'https://static-csr.example',
        contains: 'CORS OK',
      },
    ];
    for (const c of cases) {
      const res = await provider.handle(
        new Request('https://cors.edge.example/_modern/mf/service/App', {
          method: c.method,
          headers: c.headers,
          ...(c.body ? { body: c.body } : {}),
        }),
      );
      expect(res?.status).toBe(c.status);
      if (c.acao) {
        expect(res?.headers.get('access-control-allow-origin')).toBe(c.acao);
      }
      if (c.vary) {
        expect(res?.headers.get('vary')).toBe(c.vary);
      }
      if (c.contains) {
        expect(await res!.text()).toContain(c.contains);
      }
    }
  });
});
