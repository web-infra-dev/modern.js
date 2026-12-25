import { afterEach, describe, expect, it, rs } from '@rstest/core';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInstance } from '@module-federation/enhanced/runtime';
import nodeRuntimePlugin from '@module-federation/node/runtimePlugin';
import {
  generateSnapshotFromManifest,
  loadScriptNode,
  type Manifest,
} from '@module-federation/sdk';
import { resolveServiceExposeStylesheets } from './edgeService';
import {
  MF_SERVICE_CACHE_SCOPE_KEY,
  createBridgeServiceMiddleware,
  createEdgeBridgeServiceIngressMiddleware,
  createStaticBridgeServiceProvider,
} from './service';
import {
  createLocalBundleLoaderHook,
  createLocalBundleResolver,
  createLocalBundlesRuntimePlugin,
} from './localBundles';
import serviceProviderPlugin from './serviceProviderPlugin';
import { Hono, type ServerEnv } from '@modern-js/server-core';
import { createSSRRequestCoordinator } from '@modern-js/server-core/node';

const servers: Server[] = [];
const tempDirs: string[] = [];
afterEach(async () => {
  rs.restoreAllMocks();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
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
});

describe('Service Provider local dist/bundles direct loading', () => {
  const makeLocalEntryCode = (label: string) => `
    const helper = require('./helper.js');
    module.exports = {
      init() {},
      get(expose) {
        if (expose !== './App') throw Error('Unexpected expose: ' + expose);
        return Promise.resolve(() => ({
          default: () => ({
            async renderStream(info) {
              return {
                protocol: ${JSON.stringify(protocol)},
                hydration: 'progressive',
                abort() {},
                messages: new ReadableStream({
                  start(output) {
                    output.enqueue({
                      type: 'html',
                      html: '<div>' + ${JSON.stringify(label)} + ':' + helper.tag + ':' + JSON.stringify(info.headers || {}) + '</div>',
                    });
                    output.enqueue({
                      type: 'ready',
                      snapshot: { label: ${JSON.stringify(label)}, headers: info.headers || null },
                    });
                    output.enqueue({ type: 'done' });
                    output.close();
                  },
                }),
              };
            },
          }),
        }));
      },
    };
  `;

  it('loads own SSR remoteEntry & sibling chunks from local dist/bundles when external CDN fetch throws ECONNRESET, keeping browser publicPath intact', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'mf-local-bundles-'));
    tempDirs.push(tmpDir);
    const distDir = path.join(tmpDir, 'dist');
    const bundlesDir = path.join(distDir, 'bundles');
    await mkdir(bundlesDir, { recursive: true });
    await writeFile(
      path.join(bundlesDir, 'helper.js'),
      `module.exports = { tag: 'disk-helper' };`,
      'utf8',
    );
    await writeFile(
      path.join(bundlesDir, 'remoteEntry.js'),
      makeLocalEntryCode('local-v1'),
      'utf8',
    );

    const name = `local_cdn_service_${randomUUID().replaceAll('-', '')}`;
    const cdnPublicPath = 'https://cdn.example.com/app/';
    const cdnSsrPublicPath = 'https://cdn.example.com/app/bundles/';
    const manifest: Manifest = {
      id: name,
      name,
      metaData: {
        name,
        globalName: name,
        type: 'app',
        publicPath: cdnPublicPath,
        ssrPublicPath: cdnSsrPublicPath,
        serviceBaseUrl: 'https://service.internal.example/app/',
        buildInfo: { buildVersion: 'cdn-local-v1', buildName: name },
        remoteEntry: { name: 'browser-entry.js', path: '', type: 'global' },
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
          servicePath: '_modern/mf/service/App',
          assets: {
            js: { sync: ['static/js/app.js'], async: [] },
            css: { sync: ['static/css/app.css'], async: [] },
          },
        },
      ],
      shared: [],
      remotes: [],
    };

    const fetchSpy = rs
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => {
        const err = new Error('read ECONNRESET') as Error & { code?: string };
        err.code = 'ECONNRESET';
        throw err;
      });

    const middleware = createBridgeServiceMiddleware({
      path: '/app/_modern/mf/service/App',
      module: `${name}/App`,
      manifest: { url: `${cdnPublicPath}mf-manifest.json`, data: manifest },
      distDirectory: distDir,
    });
    try {
      const response = await middleware(
        {
          get: () => undefined,
          req: {
            raw: new Request(
              'https://service.internal.example/app/_modern/mf/service/App',
              {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                  protocol,
                  request: {
                    instanceId: 'local-1',
                    identifierPrefix: 'local-p-',
                    moduleName: `${name}/App`,
                    url: 'https://host.example/app',
                    props: {},
                  },
                }),
              },
            ),
          },
        },
        async () => {
          throw Error('Unexpected fallthrough');
        },
      );
      expect(response?.status).toBe(200);
      const frames = (await response!.text())
        .trim()
        .split('\n')
        .map(line => JSON.parse(line));

      expect(frames[0]).toMatchObject({
        type: 'meta',
        stylesheets: ['https://cdn.example.com/app/static/css/app.css'],
        client: {
          name,
          expose: './App',
          snapshot: {
            publicPath: cdnPublicPath,
            ssrPublicPath: cdnSsrPublicPath,
            remoteEntry: 'browser-entry.js',
          },
        },
      });
      expect(frames).toContainEqual({
        type: 'html',
        html: '<div>local-v1:disk-helper:{}</div>',
      });
      expect(frames.at(-1)).toEqual({ type: 'done' });
      // External CDN was never contacted.
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      await middleware.dispose();
    }
  });

  it('rejects path traversal and symlink escapes, supports metaData.region, and never hijacks non-self remote URLs', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'mf-local-sec-'));
    tempDirs.push(tmpDir);
    const distDir = path.join(tmpDir, 'dist');
    const bundlesDir = path.join(distDir, 'bundles');
    await mkdir(bundlesDir, { recursive: true });
    await writeFile(path.join(distDir, 'secret.js'), 'SECRET_DATA', 'utf8');
    await writeFile(
      path.join(bundlesDir, 'remoteEntry.js'),
      'module.exports = {};',
      'utf8',
    );
    await writeFile(
      path.join(bundlesDir, 'chunk-eu.js'),
      'module.exports = { eu: true };',
      'utf8',
    );
    await symlink(
      path.join(distDir, 'secret.js'),
      path.join(bundlesDir, 'escaped-link.js'),
    );

    const manifest: Manifest = {
      id: 'my_service',
      name: 'my_service',
      metaData: {
        name: 'my_service',
        globalName: 'my_service',
        type: 'app',
        publicPath: 'https://cdn.example.com/my-app/',
        ssrPublicPath: 'https://cdn.example.com/my-app/bundles/',
        serviceBaseUrl: 'https://service.example.com/my-app/',
        buildInfo: { buildVersion: 'v1', buildName: 'my_service' },
        remoteEntry: { name: 'browser.js', path: '', type: 'global' },
        ssrRemoteEntry: {
          name: 'remoteEntry.js',
          path: '',
          type: 'commonjs-module',
        },
        region: {
          cn: 'https://cdn-cn.example.com/my-app/',
          eu: {
            publicPath: 'https://cdn-eu.example.com/my-app/',
            ssrPublicPath: 'https://cdn-eu.example.com/my-app/bundles/',
          },
        },
      } as Manifest['metaData'],
      exposes: [],
      shared: [],
      remotes: [],
    };

    const resolver = createLocalBundleResolver({
      distDirectory: distDir,
      manifest,
    });

    // Own CDN & multi-region CDN bundle URLs resolve cleanly to local disk.
    expect(
      await resolver.resolve(
        'https://cdn.example.com/my-app/bundles/remoteEntry.js?v=1',
      ),
    ).toMatch(/bundles[\\/]remoteEntry\.js$/);
    expect(
      await resolver.resolve(
        'https://cdn-cn.example.com/my-app/bundles/chunk-eu.js',
      ),
    ).toMatch(/bundles[\\/]chunk-eu\.js$/);
    expect(
      await resolver.resolve(
        'https://cdn-eu.example.com/my-app/bundles/chunk-eu.js',
      ),
    ).toMatch(/bundles[\\/]chunk-eu\.js$/);

    // Path traversal attempts & symlink escapes are strictly rejected.
    expect(
      await resolver.resolve(
        'https://cdn.example.com/my-app/bundles/../secret.js',
      ),
    ).toBeUndefined();
    expect(
      await resolver.resolve(
        'https://cdn.example.com/my-app/bundles/%2e%2e/secret.js',
      ),
    ).toBeUndefined();
    expect(
      await resolver.resolve(
        'https://cdn.example.com/my-app/bundles/..%5csecret.js',
      ),
    ).toBeUndefined();
    expect(
      await resolver.resolve(
        'https://cdn.example.com/my-app/bundles/escaped-link.js',
      ),
    ).toBeUndefined();

    // Non-existent local files and other remotes' URLs return undefined (clean fallback).
    expect(
      await resolver.resolve(
        'https://cdn.example.com/my-app/bundles/missing-chunk.js',
      ),
    ).toBeUndefined();
    expect(
      await resolver.resolve(
        'https://cdn.example.com/other-app/bundles/remoteEntry.js',
      ),
    ).toBeUndefined();
    expect(
      await resolver.resolve(
        'https://third-party.cdn.example/bundles/remoteEntry.js',
      ),
    ).toBeUndefined();
  });

  it('does not hijack nested remote dependencies to local disk while loading own entry locally', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'mf-local-nested-'));
    tempDirs.push(tmpDir);
    const distDir = path.join(tmpDir, 'dist');
    const bundlesDir = path.join(distDir, 'bundles');
    await mkdir(bundlesDir, { recursive: true });

    let remoteRequested = 0;
    const remoteServer = createServer((req, res) => {
      if (req.url === '/other-remote/bundles/remoteEntry.js') {
        remoteRequested++;
        res.writeHead(200, { 'content-type': 'application/javascript' });
        res.end('module.exports = { fromRemoteNetwork: true };');
        return;
      }
      res.writeHead(404).end();
    });
    servers.push(remoteServer);
    remoteServer.listen(0, '127.0.0.1');
    await once(remoteServer, 'listening');
    const remoteOrigin = `http://127.0.0.1:${(remoteServer.address() as { port: number }).port}`;

    const name = `parent_local_${randomUUID().replaceAll('-', '')}`;
    await writeFile(
      path.join(bundlesDir, 'remoteEntry.js'),
      `module.exports = {
        init() {},
        get() {
          return Promise.resolve(() => ({
            default: () => ({
              async renderStream() {
                const nestedRes = await fetch(${JSON.stringify(`${remoteOrigin}/other-remote/bundles/remoteEntry.js`)});
                const nestedText = await nestedRes.text();
                return {
                  protocol: ${JSON.stringify(protocol)},
                  hydration: 'progressive',
                  abort() {},
                  messages: new ReadableStream({
                    start(output) {
                      output.enqueue({ type: 'html', html: '<div>nested:' + nestedText.includes('fromRemoteNetwork') + '</div>' });
                      output.enqueue({ type: 'ready', snapshot: { ok: true } });
                      output.enqueue({ type: 'done' });
                      output.close();
                    },
                  }),
                };
              },
            }),
          }));
        },
      };`,
      'utf8',
    );

    const manifest: Manifest = {
      id: name,
      name,
      metaData: {
        name,
        globalName: name,
        type: 'app',
        publicPath: 'https://unreachable-cdn.invalid/self/',
        ssrPublicPath: 'https://unreachable-cdn.invalid/self/bundles/',
        serviceBaseUrl: 'https://self.invalid/',
        buildInfo: { buildVersion: 'nested-v1', buildName: name },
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
          servicePath: '_modern/mf/service/App',
          assets: { js: { sync: [], async: [] }, css: { sync: [], async: [] } },
        },
      ],
      shared: [],
      remotes: [],
    };

    const middleware = createBridgeServiceMiddleware({
      path: '/_modern/mf/service/App',
      module: `${name}/App`,
      manifest: {
        url: 'https://unreachable-cdn.invalid/self/mf-manifest.json',
        data: manifest,
      },
      distDirectory: distDir,
    });
    try {
      const response = await middleware(
        {
          get: () => undefined,
          req: {
            raw: new Request('https://self.invalid/_modern/mf/service/App', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                protocol,
                request: {
                  instanceId: 'n-1',
                  identifierPrefix: 'n-p-',
                  moduleName: `${name}/App`,
                  url: 'https://host.example/',
                  props: {},
                },
              }),
            }),
          },
        },
        async () => {
          throw Error('Unexpected fallthrough');
        },
      );
      expect(response?.status).toBe(200);
      expect(await response!.text()).toContain('<div>nested:true</div>');
      expect(remoteRequested).toBe(1);
    } finally {
      await middleware.dispose();
    }
  });

  it('serviceProviderPlugin reads local dist/bundles directly and reloads updated bundles in dev mode on manifest mtimeMs change', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'mf-sp-plugin-dev-'));
    tempDirs.push(tmpDir);
    const distDir = path.join(tmpDir, 'dist');
    const bundlesDir = path.join(distDir, 'bundles');
    await mkdir(bundlesDir, { recursive: true });
    await writeFile(
      path.join(bundlesDir, 'helper.js'),
      `module.exports = { tag: 'hot' };`,
      'utf8',
    );
    await writeFile(
      path.join(bundlesDir, 'remoteEntry.js'),
      makeLocalEntryCode('dev-v1'),
      'utf8',
    );

    const name = `sp_plugin_dev_${randomUUID().replaceAll('-', '')}`;
    const manifestPath = path.join(distDir, 'mf-manifest.json');
    const manifest: Manifest = {
      id: name,
      name,
      metaData: {
        name,
        globalName: name,
        type: 'app',
        publicPath: 'https://cdn.example.com/dev-app/',
        ssrPublicPath: 'https://cdn.example.com/dev-app/bundles/',
        serviceBaseUrl: 'https://service.dev.example/',
        buildInfo: { buildVersion: 'dev-same-version', buildName: name },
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
          servicePath: '_modern/mf/service/App',
          assets: { js: { sync: [], async: [] }, css: { sync: [], async: [] } },
        },
      ],
      shared: [],
      remotes: [],
    };
    await writeFile(manifestPath, JSON.stringify(manifest), 'utf8');

    rs.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      throw new Error('ECONNRESET: CDN must not be fetched');
    });

    const middlewares: Array<{ name: string; handler: any }> = [];
    const serverContext: Record<string, any> = {
      distDirectory: distDir,
      middlewares,
    };
    let onPrepareFn!: () => void;
    const plugin = serviceProviderPlugin({
      manifestFileName: 'mf-manifest.json',
      basePaths: ['/'],
      forwardHeaders: ['cookie', 'x-gw-*'],
    });
    plugin.setup({
      onPrepare: (fn: () => void) => {
        onPrepareFn = fn;
      },
      getServerContext: () => serverContext,
      updateServerContext: (patch: Record<string, unknown>) => {
        Object.assign(serverContext, patch);
      },
    } as any);
    onPrepareFn();
    expect(middlewares).toHaveLength(1);
    const runMiddleware = middlewares[0].handler;
    const participant = serverContext.ssrUpdateParticipants[0];

    const callRequest = () =>
      runMiddleware(
        {
          get: () => undefined,
          req: {
            raw: new Request(
              'https://service.dev.example/_modern/mf/service/App',
              {
                method: 'POST',
                headers: {
                  'content-type': 'application/json',
                  Cookie: 'sid=dev-user',
                  'X-Gw-Role': 'admin',
                  'X-Secret': 'blocked',
                },
                body: JSON.stringify({
                  protocol,
                  request: {
                    instanceId: 'dev-1',
                    identifierPrefix: 'dev-p-',
                    moduleName: `${name}/App`,
                    url: 'https://host.example/',
                    props: {},
                  },
                }),
              },
            ),
          },
        },
        async () => {
          throw Error('Unexpected fallthrough');
        },
      );

    try {
      const first = await callRequest();
      expect(first?.status).toBe(200);
      const firstText = await first!.text();
      expect(firstText).toContain('dev-v1:hot:');
      expect(firstText).toContain('\\"cookie\\":\\"sid=dev-user\\"');
      expect(firstText).toContain('\\"x-gw-role\\":\\"admin\\"');
      expect(firstText).not.toContain('x-secret');

      // Simulate dev rebuild updating both remoteEntry.js and manifest mtimeMs.
      await writeFile(
        path.join(bundlesDir, 'remoteEntry.js'),
        makeLocalEntryCode('dev-v2'),
        'utf8',
      );
      await writeFile(manifestPath, JSON.stringify(manifest), 'utf8');
      const futureTime = new Date(Date.now() + 5000);
      await utimes(manifestPath, futureTime, futureTime);

      const second = await callRequest();
      expect(second?.status).toBe(200);
      expect(await second!.text()).toContain('dev-v2:hot:');
    } finally {
      await participant.dispose();
    }
  });

  it('attaches embedded local-bundle fetch plugin after init() and before get("./App") so first-request async expose chunks read from local disk', async () => {
    const tmpDir = await mkdtemp(
      path.join(os.tmpdir(), 'mf-local-init-before-get-'),
    );
    tempDirs.push(tmpDir);
    const distDir = path.join(tmpDir, 'dist');
    const bundlesDir = path.join(distDir, 'bundles');
    await mkdir(bundlesDir, { recursive: true });

    const name = `late_init_producer_${randomUUID().replaceAll('-', '')}`;
    const buildVersion = 'late-init-v1';
    const factoryKey = `__TEST_CREATE_PRODUCER_INSTANCE_${name}`;
    let createdInstance: ReturnType<typeof createInstance> | undefined;
    (globalThis as Record<string, unknown>)[factoryKey] = () => {
      createdInstance = createInstance({
        id: `${name}:${buildVersion}`,
        name,
        remotes: [],
        plugins: [nodeRuntimePlugin()],
      });
      return createdInstance;
    };

    const chunkUrl =
      'https://cdn.example.com/app/bundles/async-expose-chunk.js';
    await writeFile(
      path.join(bundlesDir, 'async-expose-chunk.js'),
      'ASYNC_EXPOSE_CHUNK_FROM_DISK',
      'utf8',
    );
    await writeFile(
      path.join(bundlesDir, 'remoteEntry.js'),
      `
      let producerInstance;
      module.exports = {
        init() {
          // Real Rspack/Webpack MF bundles register their embedded instance during init(),
          // strictly after afterLoadEntry has already completed.
          producerInstance = globalThis[${JSON.stringify(factoryKey)}]();
        },
        async get(expose) {
          if (expose !== './App') throw Error('Unexpected expose: ' + expose);
          // Real expose factories trigger __webpack_require__.e() -> loaderHook.lifecycle.fetch.emit(...)
          // BEFORE get() resolves (strictly before onLoad fires).
          const res = await producerInstance.loaderHook.lifecycle.fetch.emit(${JSON.stringify(chunkUrl)}, {});
          if (!res || !(res instanceof Response)) {
            throw Error('Embedded local-bundle fetch hook was not attached before get()');
          }
          const chunkPayload = await res.text();
          return () => ({
            default: () => ({
              async renderStream() {
                return {
                  protocol: ${JSON.stringify(protocol)},
                  hydration: 'progressive',
                  abort() {},
                  messages: new ReadableStream({
                    start(output) {
                      output.enqueue({ type: 'html', html: '<div>chunk:' + chunkPayload + '</div>' });
                      output.enqueue({ type: 'ready', snapshot: { chunkPayload } });
                      output.enqueue({ type: 'done' });
                      output.close();
                    },
                  }),
                };
              },
            }),
          });
        },
      };
      `,
      'utf8',
    );

    const manifest: Manifest = {
      id: name,
      name,
      metaData: {
        name,
        globalName: name,
        type: 'app',
        publicPath: 'https://cdn.example.com/app/',
        ssrPublicPath: 'https://cdn.example.com/app/bundles/',
        serviceBaseUrl: 'https://service.internal.example/app/',
        buildInfo: { buildVersion, buildName: name },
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
          servicePath: '_modern/mf/service/App',
          assets: { js: { sync: [], async: [] }, css: { sync: [], async: [] } },
        },
      ],
      shared: [],
      remotes: [],
    };

    const fetchSpy = rs
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => {
        const err = new Error('read ECONNRESET') as Error & { code?: string };
        err.code = 'ECONNRESET';
        throw err;
      });

    const middleware = createBridgeServiceMiddleware({
      path: '/app/_modern/mf/service/App',
      module: `${name}/App`,
      manifest: {
        url: 'https://cdn.example.com/app/mf-manifest.json',
        data: manifest,
      },
      distDirectory: distDir,
    });

    try {
      const response = await middleware(
        {
          get: () => undefined,
          req: {
            raw: new Request(
              'https://service.internal.example/app/_modern/mf/service/App',
              {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                  protocol,
                  request: {
                    instanceId: 'late-init-1',
                    identifierPrefix: 'late-init-p-',
                    moduleName: `${name}/App`,
                    url: 'https://host.example/app',
                    props: {},
                  },
                }),
              },
            ),
          },
        },
        async () => {
          throw Error('Unexpected fallthrough');
        },
      );
      expect(response?.status).toBe(200);
      const bodyText = await response!.text();
      expect(bodyText).toContain(
        '<div>chunk:ASYNC_EXPOSE_CHUNK_FROM_DISK</div>',
      );
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      await middleware.dispose();
      delete (globalThis as Record<string, unknown>)[factoryKey];
      if (createdInstance) {
        const list = (globalThis as any).__FEDERATION__?.__INSTANCES__ as
          unknown[] | undefined;
        const idx = list?.indexOf(createdInstance) ?? -1;
        if (idx >= 0) list!.splice(idx, 1);
      }
    }
  });

  it('loads ESM ssrRemoteEntry (type: "module") and bridged loadScriptNode loaderHook from local dist/bundles when external fetch throws ECONNRESET', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'mf-local-esm-'));
    tempDirs.push(tmpDir);
    const distDir = path.join(tmpDir, 'dist');
    const bundlesDir = path.join(distDir, 'bundles');
    await mkdir(bundlesDir, { recursive: true });

    await writeFile(
      path.join(bundlesDir, 'esm-helper.mjs'),
      `export const marker = 'esm-disk-helper';\n`,
      'utf8',
    );
    await writeFile(
      path.join(bundlesDir, 'remoteEntry.mjs'),
      `import { marker } from './esm-helper.mjs';
export function init() {}
export function get(expose) {
  if (expose !== './App') throw Error('Unexpected expose: ' + expose);
  return Promise.resolve(() => ({
    default: () => ({
      async renderStream() {
        return {
          protocol: ${JSON.stringify(protocol)},
          hydration: 'progressive',
          abort() {},
          messages: new ReadableStream({
            start(output) {
              output.enqueue({ type: 'html', html: '<div>esm:' + marker + '</div>' });
              output.enqueue({ type: 'ready', snapshot: { marker } });
              output.enqueue({ type: 'done' });
              output.close();
            },
          }),
        };
      },
    }),
  }));
}
`,
      'utf8',
    );
    await writeFile(
      path.join(bundlesDir, 'hook-check.js'),
      `module.exports = { loadedViaLoaderHookFetch: true };\n`,
      'utf8',
    );

    const name = `local_esm_service_${randomUUID().replaceAll('-', '')}`;
    const cdnPublicPath = 'https://cdn.example.com/esm-app/';
    const cdnSsrPublicPath = 'https://cdn.example.com/esm-app/bundles/';
    const manifest: Manifest = {
      id: name,
      name,
      metaData: {
        name,
        globalName: name,
        type: 'app',
        publicPath: cdnPublicPath,
        ssrPublicPath: cdnSsrPublicPath,
        serviceBaseUrl: 'https://service.internal.example/esm-app/',
        buildInfo: { buildVersion: 'esm-local-v1', buildName: name },
        remoteEntry: { name: 'browser-entry.js', path: '', type: 'global' },
        ssrRemoteEntry: {
          name: 'remoteEntry.mjs',
          path: '',
          type: 'module',
        },
      },
      exposes: [
        {
          id: `${name}:App`,
          name: 'App',
          path: './App',
          render: 'bridge',
          servicePath: '_modern/mf/service/App',
          assets: {
            js: { sync: [], async: [] },
            css: { sync: ['static/css/esm.css'], async: [] },
          },
        },
      ],
      shared: [],
      remotes: [],
    };

    const fetchSpy = rs
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => {
        const err = new Error('read ECONNRESET') as Error & { code?: string };
        err.code = 'ECONNRESET';
        throw err;
      });

    // 1. Verify end-to-end Service Provider streaming SSR with `ssrRemoteEntry.type = 'module'`.
    const middleware = createBridgeServiceMiddleware({
      path: '/esm-app/_modern/mf/service/App',
      module: `${name}/App`,
      manifest: { url: `${cdnPublicPath}mf-manifest.json`, data: manifest },
      distDirectory: distDir,
    });
    try {
      const response = await middleware(
        {
          get: () => undefined,
          req: {
            raw: new Request(
              'https://service.internal.example/esm-app/_modern/mf/service/App',
              {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                  protocol,
                  request: {
                    instanceId: 'esm-1',
                    identifierPrefix: 'esm-p-',
                    moduleName: `${name}/App`,
                    url: 'https://host.example/esm-app',
                    props: {},
                  },
                }),
              },
            ),
          },
        },
        async () => {
          throw Error('Unexpected fallthrough');
        },
      );
      expect(response?.status).toBe(200);
      const frames = (await response!.text())
        .trim()
        .split('\n')
        .map(line => JSON.parse(line));
      expect(frames[0]).toMatchObject({
        type: 'meta',
        stylesheets: ['https://cdn.example.com/esm-app/static/css/esm.css'],
        client: {
          name,
          expose: './App',
          snapshot: {
            publicPath: cdnPublicPath,
            ssrPublicPath: cdnSsrPublicPath,
          },
        },
      });
      expect(frames).toContainEqual({
        type: 'html',
        html: '<div>esm:esm-disk-helper</div>',
      });
      expect(frames.at(-1)).toEqual({ type: 'done' });
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      await middleware.dispose();
    }

    // 2. Verify createLocalBundleLoaderHook bridges both `fetch` and `lifecycle.fetch`
    //    for @module-federation/sdk's loadScriptNode (`if (loaderHook?.fetch)`).
    const testHost = createInstance({
      name: `esm_loader_hook_host_${randomUUID().replaceAll('-', '')}`,
      remotes: [],
      plugins: [
        createLocalBundlesRuntimePlugin({
          name,
          distDirectory: distDir,
          manifest,
          manifestUrl: `${cdnPublicPath}mf-manifest.json`,
        }),
      ],
    });
    try {
      const scriptUrl = `${cdnSsrPublicPath}hook-check.js`;
      const bridgedHook = createLocalBundleLoaderHook(testHost.loaderHook, {
        name,
        entry: scriptUrl,
      });
      expect(bridgedHook.fetch).toBe(testHost.loaderHook.lifecycle.fetch);
      expect(bridgedHook.lifecycle).toBe(testHost.loaderHook.lifecycle);
      const loaded = await loadScriptNode(scriptUrl, {
        attrs: { name: `${name}_hook_check` },
        loaderHook: bridgedHook as any,
      });
      expect(loaded).toEqual({ loadedViaLoaderHookFetch: true });
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      const list = (globalThis as any).__FEDERATION__?.__INSTANCES__ as
        unknown[] | undefined;
      const idx = list?.indexOf(testHost) ?? -1;
      if (idx >= 0) list!.splice(idx, 1);
    }
  });
});

describe('Service Provider forwardHeaders & cache isolation', () => {
  async function createLocalHeaderTestFixture(options: {
    forwardHeaders?: string[] | ((name: string) => boolean);
    cache?: { maxAgeMs: number };
    cors?: boolean | string | string[];
  }) {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'mf-fwd-headers-'));
    tempDirs.push(tmpDir);
    const distDir = path.join(tmpDir, 'dist');
    const bundlesDir = path.join(distDir, 'bundles');
    await mkdir(bundlesDir, { recursive: true });

    const name = `fwd_headers_${randomUUID().replaceAll('-', '')}`;
    const counterKey = `__TEST_RENDER_COUNT_${name}`;
    (globalThis as Record<string, unknown>)[counterKey] = 0;

    await writeFile(
      path.join(bundlesDir, 'remoteEntry.js'),
      `module.exports = {
        init() {},
        get() {
          return Promise.resolve(() => ({
            default: () => ({
              async renderStream(info) {
                globalThis[${JSON.stringify(counterKey)}] = (globalThis[${JSON.stringify(counterKey)}] || 0) + 1;
                const count = globalThis[${JSON.stringify(counterKey)}];
                return {
                  protocol: ${JSON.stringify(protocol)},
                  hydration: 'progressive',
                  abort() {},
                  messages: new ReadableStream({
                    start(output) {
                      output.enqueue({
                        type: 'html',
                        html: '<div>render#' + count + '</div>',
                      });
                      output.enqueue({
                        type: 'ready',
                        snapshot: { count, headers: info.headers || null },
                      });
                      output.enqueue({ type: 'done' });
                      output.close();
                    },
                  }),
                };
              },
            }),
          }));
        },
      };`,
      'utf8',
    );

    const manifest: Manifest = {
      id: name,
      name,
      metaData: {
        name,
        globalName: name,
        type: 'app',
        publicPath: 'https://cdn.example.com/fwd/',
        ssrPublicPath: 'https://cdn.example.com/fwd/bundles/',
        serviceBaseUrl: 'https://service.example.com/',
        buildInfo: { buildVersion: 'fwd-v1', buildName: name },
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
          servicePath: '_modern/mf/service/App',
          assets: { js: { sync: [], async: [] }, css: { sync: [], async: [] } },
        },
      ],
      shared: [],
      remotes: [],
    };

    const middleware = createBridgeServiceMiddleware({
      path: '/_modern/mf/service/App',
      module: `${name}/App`,
      manifest: {
        url: 'https://cdn.example.com/fwd/mf-manifest.json',
        data: manifest,
      },
      distDirectory: distDir,
      forwardHeaders: options.forwardHeaders,
      cache: options.cache,
      cors: options.cors,
    });

    const invoke = async (params: {
      outerHeaders?: Record<string, string>;
      bodyHeaders?: Record<string, string>;
      rawBody?: string;
      method?: string;
      signal?: AbortSignal;
    }) => {
      const body =
        params.rawBody ??
        JSON.stringify({
          protocol,
          request: {
            instanceId: 'fwd-inst',
            identifierPrefix: 'fwd-p-',
            moduleName: `${name}/App`,
            url: 'https://host.example/dashboard',
            props: { page: 'home' },
            ...(params.bodyHeaders !== undefined
              ? { headers: params.bodyHeaders }
              : {}),
          },
        });
      const response = await middleware(
        {
          get: () => undefined,
          req: {
            raw: new Request(
              'https://service.example.com/_modern/mf/service/App',
              {
                method: params.method || 'POST',
                headers: {
                  'content-type': 'application/json',
                  ...params.outerHeaders,
                },
                ...(params.method === 'OPTIONS' ? {} : { body }),
                signal: params.signal,
              },
            ),
          },
        },
        async () => {
          throw Error('Unexpected fallthrough');
        },
      );
      return response!;
    };

    const cleanup = async () => {
      await middleware.dispose();
      delete (globalThis as Record<string, unknown>)[counterKey];
    };

    return {
      invoke,
      cleanup,
      getRenderCount: () =>
        globalThis[counterKey as keyof typeof globalThis] as number,
    };
  }

  it('merges allowlisted exact & prefix-wildcard outer headers (lowercase) without leaking unlisted headers or overriding Body headers', async () => {
    const fixture = await createLocalHeaderTestFixture({
      forwardHeaders: ['cookie', 'accept-language', 'x-gw-*'],
    });
    try {
      // 1. Merges matching exact + prefix wildcard headers and blocks unlisted X-Forbidden.
      const res1 = await fixture.invoke({
        outerHeaders: {
          Cookie: 'sid=abc',
          'Accept-Language': 'zh-CN,zh;q=0.9',
          'X-Gw-Employee-Info': 'emp-007',
          'X-Forbidden': 'top-secret',
          'Content-Length': '999999',
        },
      });
      expect(res1.status).toBe(200);
      const frames1 = (await res1.text())
        .trim()
        .split('\n')
        .map(line => JSON.parse(line));
      const ready1 = frames1.find(frame => frame.type === 'ready');
      expect(ready1.snapshot.headers).toEqual({
        'accept-language': 'zh-CN,zh;q=0.9',
        cookie: 'sid=abc',
        'x-gw-employee-info': 'emp-007',
      });
      expect(ready1.snapshot.headers).not.toHaveProperty('x-forbidden');

      // 2. Body request.headers take precedence (case-insensitive) over outer headers.
      const res2 = await fixture.invoke({
        outerHeaders: {
          Cookie: 'outer-cookie',
          'Accept-Language': 'en-US',
          'X-Gw-Employee-Info': 'outer-emp',
        },
        bodyHeaders: {
          cookie: 'body-cookie',
          'Accept-Language': 'ja-JP',
        },
      });
      expect(res2.status).toBe(200);
      const frames2 = (await res2.text())
        .trim()
        .split('\n')
        .map(line => JSON.parse(line));
      const ready2 = frames2.find(frame => frame.type === 'ready');
      expect(ready2.snapshot.headers).toEqual({
        cookie: 'body-cookie',
        'Accept-Language': 'ja-JP',
        'x-gw-employee-info': 'outer-emp',
      });
    } finally {
      await fixture.cleanup();
    }
  });

  it('isolates serviceProvider.cache entries across differing forwarded outer headers (zero cross-user cache poisoning)', async () => {
    const fixture = await createLocalHeaderTestFixture({
      forwardHeaders: ['cookie', 'x-tt-env', 'x-gw-*'],
      cache: { maxAgeMs: 60_000 },
    });
    try {
      // User A (lane A) -> miss -> render #1
      const resA1 = await fixture.invoke({
        outerHeaders: {
          Cookie: 'sid=user-A',
          'x-tt-env': 'ppe_alpha',
          'x-gw-tenant': 't1',
        },
      });
      expect(resA1.status).toBe(200);
      expect(resA1.headers.get('x-mf-bridge-cache')).toBe('miss');
      const framesA1 = (await resA1.text())
        .trim()
        .split('\n')
        .map(line => JSON.parse(line));
      expect(framesA1.find(f => f.type === 'ready').snapshot).toEqual({
        count: 1,
        headers: {
          cookie: 'sid=user-A',
          'x-gw-tenant': 't1',
          'x-tt-env': 'ppe_alpha',
        },
      });

      // User B (different cookie) -> MUST NOT hit User A's cache! -> miss -> render #2
      const resB = await fixture.invoke({
        outerHeaders: {
          Cookie: 'sid=user-B',
          'x-tt-env': 'ppe_alpha',
          'x-gw-tenant': 't1',
        },
      });
      expect(resB.status).toBe(200);
      expect(resB.headers.get('x-mf-bridge-cache')).toBe('miss');
      const framesB = (await resB.text())
        .trim()
        .split('\n')
        .map(line => JSON.parse(line));
      expect(framesB.find(f => f.type === 'ready').snapshot).toEqual({
        count: 2,
        headers: {
          cookie: 'sid=user-B',
          'x-gw-tenant': 't1',
          'x-tt-env': 'ppe_alpha',
        },
      });

      // User A with different x-tt-env -> MUST NOT hit lane A cache! -> miss -> render #3
      const resAEnv2 = await fixture.invoke({
        outerHeaders: {
          Cookie: 'sid=user-A',
          'x-tt-env': 'ppe_beta',
          'x-gw-tenant': 't1',
        },
      });
      expect(resAEnv2.status).toBe(200);
      expect(resAEnv2.headers.get('x-mf-bridge-cache')).toBe('miss');
      expect(fixture.getRenderCount()).toBe(3);

      // User A repeat (different outer header order) -> hits cache cleanly!
      const resA2 = await fixture.invoke({
        outerHeaders: {
          'x-gw-tenant': 't1',
          'x-tt-env': 'ppe_alpha',
          Cookie: 'sid=user-A',
        },
      });
      expect(resA2.status).toBe(200);
      expect(resA2.headers.get('x-mf-bridge-cache')).toBe('hit');
      const framesA2 = (await resA2.text())
        .trim()
        .split('\n')
        .map(line => JSON.parse(line));
      expect(framesA2.find(f => f.type === 'ready').snapshot.count).toBe(1);
      expect(fixture.getRenderCount()).toBe(3);
    } finally {
      await fixture.cleanup();
    }
  });

  it('keeps outer sensitive headers out of Loader when forwardHeaders is omitted, preserves invalid-JSON 400 (+ CORS) and supports predicate matcher', async () => {
    // 1. Default behavior (forwardHeaders omitted): outer Cookie never enters Loader.
    const defaultFixture = await createLocalHeaderTestFixture({});
    try {
      const res = await defaultFixture.invoke({
        outerHeaders: { Cookie: 'sid=secret-cookie', 'x-gw-user': 'u1' },
      });
      expect(res.status).toBe(200);
      const frames = (await res.text())
        .trim()
        .split('\n')
        .map(line => JSON.parse(line));
      expect(frames.find(f => f.type === 'ready').snapshot.headers).toBeNull();
    } finally {
      await defaultFixture.cleanup();
    }

    // 2. Predicate matcher + invalid JSON 400 with CORS headers preserved.
    const fnFixture = await createLocalHeaderTestFixture({
      forwardHeaders: name => name === 'x-custom-trace',
      cors: ['https://csr.example'],
    });
    try {
      const badJson = await fnFixture.invoke({
        outerHeaders: {
          origin: 'https://csr.example',
          'x-custom-trace': 'trace-1',
        },
        rawBody: '{not valid json',
      });
      expect(badJson.status).toBe(400);
      expect(badJson.headers.get('access-control-allow-origin')).toBe(
        'https://csr.example',
      );

      const good = await fnFixture.invoke({
        outerHeaders: {
          origin: 'https://csr.example',
          'X-Custom-Trace': 'trace-99',
          Cookie: 'not-allowed',
        },
      });
      expect(good.status).toBe(200);
      const frames = (await good.text())
        .trim()
        .split('\n')
        .map(line => JSON.parse(line));
      expect(frames.find(f => f.type === 'ready').snapshot.headers).toEqual({
        'x-custom-trace': 'trace-99',
      });
    } finally {
      await fnFixture.cleanup();
    }
  });

  it('supports forwardHeaders with cache isolation on Static/Edge Service Producer as well', async () => {
    const manifest: Manifest = {
      id: 'edge_fwd_app',
      name: 'edge_fwd_app',
      metaData: {
        name: 'edge_fwd_app',
        globalName: 'edge_fwd_app',
        type: 'app',
        publicPath: 'https://cdn.edge.example/',
        serviceBaseUrl: 'https://edge.example/',
        buildInfo: { buildVersion: 'edge-fwd-1', buildName: 'edge_fwd_app' },
        remoteEntry: { name: 'remoteEntry.js', path: '', type: 'global' },
      },
      exposes: [
        {
          id: 'edge_fwd_app:App',
          name: 'App',
          path: './App',
          render: 'bridge',
          servicePath: '_modern/mf/service/App',
          assets: { js: { sync: [], async: [] }, css: { sync: [], async: [] } },
        },
      ],
      shared: [],
      remotes: [],
    };
    let renders = 0;
    const provider = createStaticBridgeServiceProvider({
      manifest,
      cache: { maxAgeMs: 60_000 },
      forwardHeaders: ['cookie', 'x-gw-*'],
      providers: {
        './App': () => ({
          render() {},
          destroy() {},
          async renderStream(info) {
            renders++;
            return {
              stream: new ReadableStream({
                start(controller) {
                  controller.enqueue(
                    new TextEncoder().encode(`<div>edge-${renders}</div>`),
                  );
                  controller.close();
                },
              }),
              snapshot: Promise.resolve({
                renders,
                headers: info.headers || null,
              }),
              abort() {},
            };
          },
        }),
      },
    });

    const send = (cookie: string, gwUser: string) =>
      provider.fetch(
        new Request('https://edge.example/_modern/mf/service/App', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            Cookie: cookie,
            'X-Gw-User': gwUser,
            'X-Denied': 'nope',
          },
          body: JSON.stringify({
            protocol,
            request: {
              instanceId: 'e1',
              identifierPrefix: 'e1-',
              moduleName: 'edge_fwd_app/App',
              url: 'https://host.edge.example/',
              props: {},
            },
          }),
        }),
      );

    const r1 = await send('sid=1', 'alice');
    expect(r1.status).toBe(200);
    expect(r1.headers.get('x-mf-bridge-cache')).toBe('miss');
    const r1Frames = (await r1.text())
      .trim()
      .split('\n')
      .map(line => JSON.parse(line));
    expect(r1Frames.find(f => f.type === 'data').snapshot).toEqual({
      renders: 1,
      headers: { cookie: 'sid=1', 'x-gw-user': 'alice' },
    });

    const r2 = await send('sid=2', 'bob');
    expect(r2.status).toBe(200);
    expect(r2.headers.get('x-mf-bridge-cache')).toBe('miss');
    expect(renders).toBe(2);

    const r3 = await send('sid=1', 'alice');
    expect(r3.status).toBe(200);
    expect(r3.headers.get('x-mf-bridge-cache')).toBe('hit');
    expect(renders).toBe(2);
  });

  it('supports server/modern.server.ts pre-auth middleware + mfServiceCacheScope + cache.varyHeaders on Node serviceProviderPlugin and Edge provider', async () => {
    const distDir = await mkdtemp(path.join(os.tmpdir(), 'mf-auth-scope-'));
    tempDirs.push(distDir);
    const bundlesDir = path.join(distDir, 'bundles');
    await mkdir(bundlesDir, { recursive: true });
    const name = `service_scope_${randomUUID().replaceAll('-', '')}`;
    const counterKey = `__mf_scope_count_${name}`;
    (globalThis as Record<string, unknown>)[counterKey] = 0;

    await writeFile(
      path.join(bundlesDir, 'remoteEntry.js'),
      `module.exports = {
        init() {},
        get(expose) {
          if (expose !== './App') throw Error('Unexpected expose ' + expose);
          return Promise.resolve(() => ({
            default: () => ({
              async renderStream(info) {
                globalThis[${JSON.stringify(counterKey)}] += 1;
                const count = globalThis[${JSON.stringify(counterKey)}];
                return {
                  protocol: ${JSON.stringify(protocol)},
                  hydration: 'progressive',
                  abort() {},
                  messages: new ReadableStream({
                    start(controller) {
                      controller.enqueue({
                        type: 'html',
                        html: '<div>render-' + count + '|' + (info.headers && info.headers['accept-language'] || '') + '|' + (info.headers && info.headers.cookie || '') + '</div>',
                      });
                      controller.enqueue({
                        type: 'ready',
                        snapshot: { count, headers: info.headers || null },
                      });
                      controller.enqueue({ type: 'done' });
                      controller.close();
                    },
                  }),
                };
              },
            }),
          }));
        },
      };`,
      'utf8',
    );

    const manifest: Manifest = {
      id: name,
      name,
      metaData: {
        name,
        globalName: name,
        type: 'app',
        publicPath: 'https://cdn.example.com/scope/',
        ssrPublicPath: 'https://cdn.example.com/scope/bundles/',
        serviceBaseUrl: 'https://service.example.com/',
        buildInfo: { buildVersion: 'scope-v1', buildName: name },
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
          servicePath: '_modern/mf/service/App',
          assets: { js: { sync: [], async: [] }, css: { sync: [], async: [] } },
        },
      ],
      shared: [],
      remotes: [],
    };
    await writeFile(
      path.join(distDir, 'mf-manifest.json'),
      JSON.stringify(manifest),
      'utf8',
    );

    const middlewares: Array<{ name: string; handler: any }> = [];
    const participants: Array<{ dispose?: () => Promise<void> }> = [];
    const serverContext: any = {
      distDirectory: distDir,
      middlewares,
      ssrUpdateParticipants: participants,
    };
    const plugin = serviceProviderPlugin({
      manifestFileName: 'mf-manifest.json',
      basePaths: ['/'],
      forwardHeaders: ['cookie', 'accept-language'],
      cache: {
        maxAgeMs: 60_000,
        varyHeaders: ['accept-language'],
      },
    });
    let onPrepareCb: (() => void) | undefined;
    plugin.setup({
      onPrepare(cb: () => void) {
        onPrepareCb = cb;
      },
      getServerContext: () => serverContext,
      updateServerContext(patch: Record<string, unknown>) {
        Object.assign(serverContext, patch);
      },
    } as any);
    onPrepareCb!();

    const app = new Hono<ServerEnv>();
    // Simulate server/modern.server.ts pre-auth middleware running before mf-service-provider
    app.use('/_modern/mf/service/*', async (c, next) => {
      const cookie = c.req.raw.headers.get('cookie') || '';
      if (!cookie.includes('sid=')) {
        return new Response('Unauthorized', { status: 401 });
      }
      const match = cookie.match(/scope=([^;]+)/);
      if (match) {
        c.set(MF_SERVICE_CACHE_SCOPE_KEY, match[1]);
      }
      await next();
    });
    for (const mw of middlewares) {
      app.use('*', mw.handler);
    }

    const sendReq = (headers: Record<string, string>) =>
      app.request(
        new Request('https://service.example.com/_modern/mf/service/App', {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...headers },
          body: JSON.stringify({
            protocol,
            request: {
              instanceId: 'scope-inst',
              identifierPrefix: 'scope-p-',
              moduleName: `${name}/App`,
              url: 'https://host.example/admin',
              props: { view: 'overview' },
            },
          }),
        }),
      );

    try {
      // 1. Unauthenticated request is blocked before cache lookup.
      const unauth = await sendReq({ 'accept-language': 'en-US' });
      expect(unauth.status).toBe(401);
      expect((globalThis as Record<string, unknown>)[counterKey]).toBe(0);

      // 2. Admin A warms tenant1:admin cache bucket and receives full cookie in Loader.
      const adminA = await sendReq({
        cookie: 'sid=alice; scope=tenant:1:role:admin',
        'accept-language': 'en-US',
      });
      expect(adminA.status).toBe(200);
      expect(adminA.headers.get('x-mf-bridge-cache')).toBe('miss');
      const adminABody = await adminA.text();
      expect(adminABody).toContain('sid=alice; scope=tenant:1:role:admin');

      // 3. Admin B (different cookie, same scope & language) hits cache across users!
      const adminB = await sendReq({
        cookie: 'sid=bob; scope=tenant:1:role:admin',
        'accept-language': 'en-US',
      });
      expect(adminB.status).toBe(200);
      expect(adminB.headers.get('x-mf-bridge-cache')).toBe('hit');
      expect(await adminB.text()).toBe(adminABody);
      expect((globalThis as Record<string, unknown>)[counterKey]).toBe(1);

      // 4. Guest in same tenant gets isolated cache bucket (miss!).
      const guestA = await sendReq({
        cookie: 'sid=carol; scope=tenant:1:role:guest',
        'accept-language': 'en-US',
      });
      expect(guestA.status).toBe(200);
      expect(guestA.headers.get('x-mf-bridge-cache')).toBe('miss');
      expect(await guestA.text()).toContain('render-2|en-US');

      // 5. Same admin scope with different language (varyHeaders) -> miss!
      const adminZh = await sendReq({
        cookie: 'sid=dave; scope=tenant:1:role:admin',
        'accept-language': 'zh-CN',
      });
      expect(adminZh.status).toBe(200);
      expect(adminZh.headers.get('x-mf-bridge-cache')).toBe('miss');
      expect(await adminZh.text()).toContain('render-3|zh-CN');
      expect((globalThis as Record<string, unknown>)[counterKey]).toBe(3);

      // 6. Edge static provider middleware also bridges mfServiceCacheScope & varyHeaders.
      let edgeRenders = 0;
      const edgeProvider = createStaticBridgeServiceProvider({
        manifest,
        forwardHeaders: ['cookie', 'accept-language'],
        cache: { maxAgeMs: 60_000, varyHeaders: ['accept-language'] },
        providers: {
          './App': () => ({
            render() {},
            destroy() {},
            async renderStream(info) {
              edgeRenders++;
              return {
                stream: new ReadableStream({
                  start(controller) {
                    controller.enqueue(
                      new TextEncoder().encode(
                        `<div>edge-${edgeRenders}|${info.headers?.cookie || ''}</div>`,
                      ),
                    );
                    controller.close();
                  },
                }),
                snapshot: Promise.resolve({ edgeRenders }),
                abort() {},
              };
            },
          }),
        },
      });
      const edgeApp = new Hono<ServerEnv>();
      edgeApp.use('/_modern/mf/service/*', async (c, next) => {
        const scope = c.req.raw.headers.get('x-test-scope');
        if (scope) c.set(MF_SERVICE_CACHE_SCOPE_KEY, scope);
        await next();
      });
      edgeApp.use('*', edgeProvider.middleware);
      const sendEdge = (headers: Record<string, string>) =>
        edgeApp.request(
          new Request('https://service.example.com/_modern/mf/service/App', {
            method: 'POST',
            headers: { 'content-type': 'application/json', ...headers },
            body: JSON.stringify({
              protocol,
              request: {
                instanceId: 'edge-scope',
                identifierPrefix: 'edge-scope-',
                moduleName: `${name}/App`,
                url: 'https://host.example/admin',
                props: {},
              },
            }),
          }),
        );
      const e1 = await sendEdge({
        cookie: 'u=1',
        'accept-language': 'en-US',
        'x-test-scope': 't1:admin',
      });
      expect(e1.headers.get('x-mf-bridge-cache')).toBe('miss');
      await e1.text();
      const e2 = await sendEdge({
        cookie: 'u=2',
        'accept-language': 'en-US',
        'x-test-scope': 't1:admin',
      });
      expect(e2.headers.get('x-mf-bridge-cache')).toBe('hit');
      await e2.text();
      const e3 = await sendEdge({
        cookie: 'u=3',
        'accept-language': 'en-US',
        'x-test-scope': 't1:viewer',
      });
      expect(e3.headers.get('x-mf-bridge-cache')).toBe('miss');
      await e3.text();
      expect(edgeRenders).toBe(2);
    } finally {
      for (const participant of participants) {
        await participant.dispose?.();
      }
      delete (globalThis as Record<string, unknown>)[counterKey];
    }
  });

  it('provides AsyncLocalStorage request context for @modern-js/runtime-utils/cache in non-createRoot / component / RSC Service Apps', async () => {
    const { cache, clearStore } =
      await import('@modern-js/runtime-utils/cache');
    await clearStore();

    const distDir = await mkdtemp(path.join(os.tmpdir(), 'mf-als-cache-'));
    tempDirs.push(distDir);
    const bundlesDir = path.join(distDir, 'bundles');
    await mkdir(bundlesDir, { recursive: true });
    const name = `service_als_${randomUUID().replaceAll('-', '')}`;
    const hooksKey = `__mf_als_hooks_${name}`;

    let requestScopedCalls = 0;
    let crossUserCalls = 0;
    const perRequestCached = cache(async (tag: string) => {
      requestScopedCalls += 1;
      return `req-${requestScopedCalls}-${tag}`;
    });
    const sharedPublicDict = cache(
      async (locale: string) => {
        crossUserCalls += 1;
        return { locale, version: crossUserCalls };
      },
      { maxAge: 60_000, revalidate: 60_000 },
    );

    (globalThis as Record<string, unknown>)[hooksKey] = {
      perRequestCached,
      sharedPublicDict,
    };

    await writeFile(
      path.join(bundlesDir, 'remoteEntry.js'),
      `module.exports = {
        init() {},
        get(expose) {
          if (expose !== './Widget') throw Error('Unexpected expose ' + expose);
          return Promise.resolve(() => ({
            default: () => ({
              async renderStream(info) {
                const { perRequestCached, sharedPublicDict } = globalThis[${JSON.stringify(hooksKey)}];
                // Call parameterless cache(fn) twice inside one render -> deduplicated via AsyncLocalStorage!
                const [r1, r2] = await Promise.all([
                  perRequestCached('meta'),
                  perRequestCached('meta'),
                ]);
                // Call parameterized cache(fn, { maxAge, revalidate }) -> shared across users with different cookies!
                const dict = await sharedPublicDict(info.headers?.['accept-language'] || 'en-US');
                return {
                  protocol: ${JSON.stringify(protocol)},
                  hydration: 'complete',
                  abort() {},
                  messages: new ReadableStream({
                    start(controller) {
                      controller.enqueue({
                        type: 'html',
                        html: '<div>' + r1 + '|' + r2 + '|' + dict.version + '|' + (info.headers?.cookie || '') + '</div>',
                      });
                      controller.enqueue({
                        type: 'data',
                        snapshot: { r1, r2, dict, cookie: info.headers?.cookie || null },
                      });
                      controller.enqueue({ type: 'done' });
                      controller.close();
                    },
                  }),
                };
              },
            }),
          }));
        },
      };`,
      'utf8',
    );

    const manifest: Manifest = {
      id: name,
      name,
      metaData: {
        name,
        globalName: name,
        type: 'app',
        publicPath: 'https://cdn.example.com/als/',
        ssrPublicPath: 'https://cdn.example.com/als/bundles/',
        serviceBaseUrl: 'https://service.example.com/',
        buildInfo: { buildVersion: 'als-v1', buildName: name },
        remoteEntry: { name: 'browser.js', path: '', type: 'global' },
        ssrRemoteEntry: {
          name: 'remoteEntry.js',
          path: '',
          type: 'commonjs-module',
        },
      },
      exposes: [
        {
          id: `${name}:Widget`,
          name: 'Widget',
          path: './Widget',
          render: 'bridge',
          servicePath: '_modern/mf/service/Widget',
          assets: { js: { sync: [], async: [] }, css: { sync: [], async: [] } },
        },
      ],
      shared: [],
      remotes: [],
    };

    const middleware = createBridgeServiceMiddleware({
      path: '/_modern/mf/service/Widget',
      module: `${name}/Widget`,
      manifest: {
        url: 'https://cdn.example.com/als/mf-manifest.json',
        data: manifest,
      },
      distDirectory: distDir,
      forwardHeaders: ['cookie', 'accept-language'],
    });

    const invoke = async (cookie: string) => {
      const response = await middleware(
        {
          get: () => undefined,
          req: {
            raw: new Request(
              'https://service.example.com/_modern/mf/service/Widget',
              {
                method: 'POST',
                headers: {
                  'content-type': 'application/json',
                  cookie,
                  'accept-language': 'en-US',
                },
                body: JSON.stringify({
                  protocol,
                  request: {
                    instanceId: 'als-inst',
                    identifierPrefix: 'als-p-',
                    moduleName: `${name}/Widget`,
                    url: 'https://host.example/widget',
                    props: {},
                  },
                }),
              },
            ),
          },
        },
        async () => {
          throw Error('Unexpected fallthrough');
        },
      );
      expect(response?.status).toBe(200);
      const frames = (await response!.text())
        .trim()
        .split('\n')
        .map(line => JSON.parse(line));
      return frames.find(f => f.type === 'data').snapshot;
    };

    try {
      const snapA = await invoke('sid=user-a');
      expect(snapA).toEqual({
        r1: 'req-1-meta',
        r2: 'req-1-meta',
        dict: { locale: 'en-US', version: 1 },
        cookie: 'sid=user-a',
      });

      const snapB = await invoke('sid=user-b');
      expect(snapB).toEqual({
        r1: 'req-2-meta',
        r2: 'req-2-meta',
        dict: { locale: 'en-US', version: 1 },
        cookie: 'sid=user-b',
      });
      // Parameterless cache deduplicated within each request (2 total for 2 requests)
      expect(requestScopedCalls).toBe(2);
      // Parameterized SWR cache shared across different users with different cookies (1 total)
      expect(crossUserCalls).toBe(1);
    } finally {
      await middleware.dispose();
      await clearStore();
      delete (globalThis as Record<string, unknown>)[hooksKey];
    }
  });

  it('supports CORS-safe modern.server.ts authorize for direct cross-origin OPTIONS preflight, 401 CORS headers, and cacheScope hits', async () => {
    const distDir = await mkdtemp(path.join(os.tmpdir(), 'mf-cors-auth-'));
    tempDirs.push(distDir);
    const bundlesDir = path.join(distDir, 'bundles');
    await mkdir(bundlesDir, { recursive: true });
    const name = `service_cors_auth_${randomUUID().replaceAll('-', '')}`;
    const counterKey = `__mf_cors_auth_count_${name}`;
    (globalThis as Record<string, unknown>)[counterKey] = 0;

    await writeFile(
      path.join(bundlesDir, 'remoteEntry.js'),
      `module.exports = {
        init() {},
        get(expose) {
          if (expose !== './App') throw Error('Unexpected expose ' + expose);
          return Promise.resolve(() => ({
            default: () => ({
              async renderStream(info) {
                globalThis[${JSON.stringify(counterKey)}] += 1;
                const count = globalThis[${JSON.stringify(counterKey)}];
                return {
                  protocol: ${JSON.stringify(protocol)},
                  hydration: 'complete',
                  abort() {},
                  messages: new ReadableStream({
                    start(controller) {
                      controller.enqueue({
                        type: 'html',
                        html: '<div>cors-auth-' + count + '|' + (info.headers?.cookie || '') + '</div>',
                      });
                      controller.enqueue({
                        type: 'data',
                        snapshot: { count, headers: info.headers || null },
                      });
                      controller.enqueue({ type: 'done' });
                      controller.close();
                    },
                  }),
                };
              },
            }),
          }));
        },
      };`,
      'utf8',
    );

    const manifest: Manifest = {
      id: name,
      name,
      metaData: {
        name,
        globalName: name,
        type: 'app',
        publicPath: 'https://cdn.example.com/cors-auth/',
        ssrPublicPath: 'https://cdn.example.com/cors-auth/bundles/',
        serviceBaseUrl: 'https://service.example.com/',
        buildInfo: { buildVersion: 'cors-auth-v1', buildName: name },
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
          servicePath: '_modern/mf/service/App',
          assets: { js: { sync: [], async: [] }, css: { sync: [], async: [] } },
        },
      ],
      shared: [],
      remotes: [],
    };
    await writeFile(
      path.join(distDir, 'mf-manifest.json'),
      JSON.stringify(manifest),
      'utf8',
    );

    const authCalls: string[] = [];
    const mfServiceAuthorize = (request: Request) => {
      authCalls.push(request.method);
      const cookie = request.headers.get('cookie') || '';
      if (!cookie.includes('sid=')) {
        return new Response('Unauthorized', { status: 401 });
      }
      const scopeMatch = cookie.match(/scope=([^;]+)/);
      return scopeMatch ? { cacheScope: scopeMatch[1] } : {};
    };

    const middlewares: Array<{ name: string; handler: any }> = [];
    const participants: Array<{ dispose?: () => Promise<void> }> = [];
    const serverContext: any = {
      distDirectory: distDir,
      middlewares,
      ssrUpdateParticipants: participants,
    };
    const plugin = serviceProviderPlugin({
      manifestFileName: 'mf-manifest.json',
      basePaths: ['/'],
      forwardHeaders: ['cookie', 'accept-language'],
    });
    let onPrepareCb: (() => void) | undefined;
    plugin.setup({
      onPrepare(cb: () => void) {
        onPrepareCb = cb;
      },
      getServerContext: () => serverContext,
      getServerConfig: () => ({
        mfService: {
          provider: {
            cors: ['https://host.example'],
            authorize: mfServiceAuthorize,
            cache: { maxAgeMs: 60_000, varyHeaders: ['accept-language'] },
          },
        },
      }),
      updateServerContext(patch: Record<string, unknown>) {
        Object.assign(serverContext, patch);
      },
    } as any);
    onPrepareCb!();

    const app = new Hono<ServerEnv>();
    for (const mw of middlewares) {
      app.use('*', mw.handler);
    }

    const sendCrossOrigin = (
      method: 'OPTIONS' | 'POST',
      headers: Record<string, string>,
    ) =>
      app.request(
        new Request('https://service.example.com/_modern/mf/service/App', {
          method,
          headers: {
            origin: 'https://host.example',
            ...(method === 'POST'
              ? { 'content-type': 'application/json' }
              : {}),
            ...headers,
          },
          ...(method === 'POST'
            ? {
                body: JSON.stringify({
                  protocol,
                  request: {
                    instanceId: 'cors-auth-inst',
                    identifierPrefix: 'cors-auth-p-',
                    moduleName: `${name}/App`,
                    url: 'https://host.example/portal',
                    props: { tab: 'metrics' },
                  },
                }),
              }
            : {}),
        }),
      );

    try {
      // 1. Cookie-less CORS OPTIONS preflight succeeds with 204 + ACAO without triggering auth.
      const preflight = await sendCrossOrigin('OPTIONS', {
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-type',
      });
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get('access-control-allow-origin')).toBe(
        'https://host.example',
      );
      expect(preflight.headers.get('access-control-allow-credentials')).toBe(
        'true',
      );
      expect(authCalls).toEqual([]);

      // 2. Unauthenticated cross-origin POST returns 401 WITH Access-Control-Allow-Origin.
      const unauth1 = await sendCrossOrigin('POST', {
        'accept-language': 'en-US',
      });
      expect(unauth1.status).toBe(401);
      expect(unauth1.headers.get('access-control-allow-origin')).toBe(
        'https://host.example',
      );
      expect(unauth1.headers.get('x-mf-bridge-cache')).toBeNull();
      expect((globalThis as Record<string, unknown>)[counterKey]).toBe(0);

      // 3. Authenticated User A warms tenant:1:admin bucket -> miss + CORS headers.
      const userA = await sendCrossOrigin('POST', {
        cookie: 'sid=alice; scope=tenant:1:admin',
        'accept-language': 'en-US',
      });
      expect(userA.status).toBe(200);
      expect(userA.headers.get('x-mf-bridge-cache')).toBe('miss');
      expect(userA.headers.get('access-control-allow-origin')).toBe(
        'https://host.example',
      );
      const bodyA = await userA.text();
      expect(bodyA).toContain('sid=alice; scope=tenant:1:admin');

      // 4. Authenticated User B (different cookie, same scope & language) hits cache -> hit + CORS headers.
      const userB = await sendCrossOrigin('POST', {
        cookie: 'sid=bob; scope=tenant:1:admin',
        'accept-language': 'en-US',
      });
      expect(userB.status).toBe(200);
      expect(userB.headers.get('x-mf-bridge-cache')).toBe('hit');
      expect(userB.headers.get('access-control-allow-origin')).toBe(
        'https://host.example',
      );
      expect(await userB.text()).toBe(bodyA);
      expect((globalThis as Record<string, unknown>)[counterKey]).toBe(1);

      // 5. Unauthenticated POST after cache is warm is STILL rejected with 401 + CORS, never hits cache.
      const unauth2 = await sendCrossOrigin('POST', {
        'accept-language': 'en-US',
      });
      expect(unauth2.status).toBe(401);
      expect(unauth2.headers.get('access-control-allow-origin')).toBe(
        'https://host.example',
      );
      expect(unauth2.headers.get('x-mf-bridge-cache')).toBeNull();

      // 6. Edge static provider plugin also honors ServerContext.mfServiceAuthorize with CORS.
      let edgeRenders = 0;
      const edgeProvider = createStaticBridgeServiceProvider({
        manifest,
        forwardHeaders: ['cookie', 'accept-language'],
        providers: {
          './App': () => ({
            render() {},
            destroy() {},
            async renderStream(info) {
              edgeRenders += 1;
              return {
                stream: new ReadableStream({
                  start(controller) {
                    controller.enqueue(
                      new TextEncoder().encode(
                        `<div>edge-cors-${edgeRenders}|${info.headers?.cookie || ''}</div>`,
                      ),
                    );
                    controller.close();
                  },
                }),
                snapshot: Promise.resolve({ edgeRenders }),
                abort() {},
              };
            },
          }),
        },
      });
      const edgeMiddlewares: Array<{ name: string; handler: any }> = [];
      const edgeServerContext: any = {
        middlewares: edgeMiddlewares,
      };
      let edgePrepare: (() => void) | undefined;
      edgeProvider.plugin.setup({
        onPrepare(cb: () => void) {
          edgePrepare = cb;
        },
        getServerContext: () => edgeServerContext,
        getServerConfig: () => ({
          mfService: {
            provider: {
              cors: ['https://host.example'],
              authorize: mfServiceAuthorize,
              cache: { maxAgeMs: 60_000, varyHeaders: ['accept-language'] },
            },
          },
        }),
      } as any);
      edgePrepare!();
      const edgeApp = new Hono<ServerEnv>();
      for (const mw of edgeMiddlewares) edgeApp.use('*', mw.handler);
      const sendEdge = (
        method: 'OPTIONS' | 'POST',
        headers: Record<string, string>,
      ) =>
        edgeApp.request(
          new Request('https://service.example.com/_modern/mf/service/App', {
            method,
            headers: {
              origin: 'https://host.example',
              ...(method === 'POST'
                ? { 'content-type': 'application/json' }
                : {}),
              ...headers,
            },
            ...(method === 'POST'
              ? {
                  body: JSON.stringify({
                    protocol,
                    request: {
                      instanceId: 'edge-cors-auth',
                      identifierPrefix: 'edge-cors-auth-',
                      moduleName: `${name}/App`,
                      url: 'https://host.example/portal',
                      props: {},
                    },
                  }),
                }
              : {}),
          }),
        );
      const ep = await sendEdge('OPTIONS', {});
      expect(ep.status).toBe(204);
      expect(ep.headers.get('access-control-allow-origin')).toBe(
        'https://host.example',
      );
      const eu = await sendEdge('POST', { 'accept-language': 'en-US' });
      expect(eu.status).toBe(401);
      expect(eu.headers.get('access-control-allow-origin')).toBe(
        'https://host.example',
      );
      const ea = await sendEdge('POST', {
        cookie: 'sid=e1; scope=t1:admin',
        'accept-language': 'en-US',
      });
      expect(ea.status).toBe(200);
      expect(ea.headers.get('x-mf-bridge-cache')).toBe('miss');
      await ea.text();
      const eb = await sendEdge('POST', {
        cookie: 'sid=e2; scope=t1:admin',
        'accept-language': 'en-US',
      });
      expect(eb.status).toBe(200);
      expect(eb.headers.get('x-mf-bridge-cache')).toBe('hit');
      await eb.text();
      expect(edgeRenders).toBe(1);
    } finally {
      for (const participant of participants) {
        await participant.dispose?.();
      }
      delete (globalThis as Record<string, unknown>)[counterKey];
    }
  });

  it('cold-starts AsyncLocalStorage lazily on the 1st createStaticBridgeServiceProvider request so parameterless cache(fn) deduplicates without throwing', async () => {
    const alsSymbol = Symbol.for('modern-js.runtime-utils.async-local-storage');
    const prevAls = (globalThis as Record<symbol, unknown>)[alsSymbol];
    // Simulate a true cold start where the shared AsyncLocalStorage symbol has not been initialized yet.
    delete (globalThis as Record<symbol, unknown>)[alsSymbol];

    const { cache, clearStore } =
      await import('@modern-js/runtime-utils/cache');
    await clearStore();

    let perRequestCalls = 0;
    const perRequestCached = cache(async (key: string) => {
      perRequestCalls += 1;
      return `cold-${perRequestCalls}-${key}`;
    });

    const manifest: Manifest = {
      id: 'edge_cold_als',
      name: 'edge_cold_als',
      metaData: {
        name: 'edge_cold_als',
        globalName: 'edge_cold_als',
        type: 'app',
        publicPath: 'https://cdn.edge.example/',
        serviceBaseUrl: 'https://edge.example/',
        buildInfo: { buildVersion: 'edge-cold-1', buildName: 'edge_cold_als' },
        remoteEntry: { name: 'remoteEntry.js', path: '', type: 'global' },
      },
      exposes: [
        {
          id: 'edge_cold_als:Widget',
          name: 'Widget',
          path: './Widget',
          render: 'bridge',
          servicePath: '_modern/mf/service/Widget',
          assets: { js: { sync: [], async: [] }, css: { sync: [], async: [] } },
        },
      ],
      shared: [],
      remotes: [],
    };

    const provider = createStaticBridgeServiceProvider({
      manifest,
      providers: {
        './Widget': () => ({
          render() {},
          destroy() {},
          async renderStream() {
            const [first, second] = await Promise.all([
              perRequestCached('cold-key'),
              perRequestCached('cold-key'),
            ]);
            return {
              stream: new ReadableStream({
                start(controller) {
                  controller.enqueue(
                    new TextEncoder().encode(`<div>${first}|${second}</div>`),
                  );
                  controller.close();
                },
              }),
              snapshot: Promise.resolve({ first, second }),
              abort() {},
            };
          },
        }),
      },
    });

    try {
      const response = await provider.fetch(
        new Request('https://edge.example/_modern/mf/service/Widget', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            protocol,
            request: {
              instanceId: 'cold-1',
              identifierPrefix: 'cold-1-',
              moduleName: 'edge_cold_als/Widget',
              url: 'https://host.edge.example/widget',
              props: {},
            },
          }),
        }),
      );
      expect(response.status).toBe(200);
      const frames = (await response.text())
        .trim()
        .split('\n')
        .map(line => JSON.parse(line));
      expect(frames.find(f => f.type === 'data').snapshot).toEqual({
        first: 'cold-1-cold-key',
        second: 'cold-1-cold-key',
      });
      expect(perRequestCalls).toBe(1);
    } finally {
      await clearStore();
      if (prevAls === undefined) {
        delete (globalThis as Record<symbol, unknown>)[alsSymbol];
      } else {
        (globalThis as Record<symbol, unknown>)[alsSymbol] = prevAls;
      }
    }
  });
});

describe('resolveServiceExposeStylesheets', () => {
  function createSnapshot(options: {
    publicPath?: string;
    ssrPublicPath?: string;
    exposePath?: string;
    exposeName?: string;
    syncCss?: string[];
    asyncCss?: string[];
  }) {
    const name = 'service_stylesheets_test';
    const exposePath = options.exposePath ?? '.';
    const exposeName = options.exposeName ?? '.';
    const manifest: Manifest = {
      id: name,
      name,
      metaData: {
        name,
        globalName: name,
        type: 'app',
        publicPath: options.publicPath ?? 'https://cdn.example.com/app/',
        ...(options.ssrPublicPath !== undefined
          ? { ssrPublicPath: options.ssrPublicPath }
          : {}),
        serviceBaseUrl: 'https://service.example.com/_modern/mf/service/',
        buildInfo: { buildVersion: 'css-unit-1', buildName: name },
        remoteEntry: { name: 'remoteEntry.js', path: '', type: 'global' },
        ssrRemoteEntry: {
          name: 'ssr-remote-entry.js',
          path: '',
          type: 'commonjs-module',
        },
      },
      exposes: [
        {
          id: `${name}:${exposeName}`,
          name: exposeName,
          path: exposePath,
          render: 'bridge',
          servicePath: 'render',
          assets: {
            js: { sync: [], async: [] },
            css: {
              sync: options.syncCss ?? [],
              async: options.asyncCss ?? [],
            },
          },
        },
      ],
      shared: [],
      remotes: [],
    };
    return {
      manifest,
      snapshot: generateSnapshotFromManifest(manifest, {
        version: 'https://cdn.example.com/app/mf-manifest.json',
      }),
    };
  }

  it('returns stylesheets when only assets.css.sync is present', () => {
    const { snapshot } = createSnapshot({
      exposePath: './App',
      exposeName: 'App',
      syncCss: [
        'static/css/vendor.a1b2c3d4.css',
        'static/css/app.e5f60718.css',
      ],
      asyncCss: [],
    });

    expect(resolveServiceExposeStylesheets(snapshot, './App')).toEqual([
      'https://cdn.example.com/app/static/css/vendor.a1b2c3d4.css',
      'https://cdn.example.com/app/static/css/app.e5f60718.css',
    ]);
  });

  it('collects assets.css.async when assets.css.sync is empty for conventional route Service Apps', async () => {
    const { manifest, snapshot } = createSnapshot({
      exposePath: '.',
      exposeName: '.',
      syncCss: [],
      asyncCss: [
        'static/css/async/l.11223344.css',
        'static/css/async/page.aabbccdd.css',
      ],
    });

    expect(resolveServiceExposeStylesheets(snapshot, '.')).toEqual([
      'https://cdn.example.com/app/static/css/async/l.11223344.css',
      'https://cdn.example.com/app/static/css/async/page.aabbccdd.css',
    ]);
    expect(resolveServiceExposeStylesheets(snapshot, './')).toEqual([
      'https://cdn.example.com/app/static/css/async/l.11223344.css',
      'https://cdn.example.com/app/static/css/async/page.aabbccdd.css',
    ]);

    const edgeProvider = createStaticBridgeServiceProvider({
      manifest,
      providers: {
        '.': () => ({
          render: () => {},
          destroy: () => {},
          renderStream: async () => ({
            stream: new ReadableStream({
              start(controller) {
                controller.enqueue(
                  new TextEncoder().encode('<div>route</div>'),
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
    const res = await edgeProvider.fetch(
      new Request('https://service.example.com/_modern/mf/service/render', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          protocol,
          request: {
            instanceId: 'route-css-1',
            identifierPrefix: 'route-css-1-',
            moduleName: manifest.name,
            url: 'https://host.example/',
            props: {},
          },
        }),
      }),
    );
    expect(res.status).toBe(200);
    const [metaLine] = (await res.text()).trim().split('\n');
    expect(JSON.parse(metaLine).stylesheets).toEqual([
      'https://cdn.example.com/app/static/css/async/l.11223344.css',
      'https://cdn.example.com/app/static/css/async/page.aabbccdd.css',
    ]);
  });

  it('orders sync before async, deduplicates exact paths, and deduplicates contenthashes only for wildcard routes', () => {
    const { snapshot } = createSnapshot({
      exposePath: '.',
      exposeName: '.',
      syncCss: ['static/css/app.1111aaaa.css', 'static/css/shared.css'],
      asyncCss: [
        'static/css/shared.css',
        'static/css/async/$/page.deadbeef.css',
        '$/page.DEADBEEF.css',
        'static/css/async/l.2222bbbb.css',
        'static/css/async/page.deadbeef.css',
        'static/css/async/dup-sync.1111aaaa.css',
        'static/css/async/$/unique.3333cccc.css',
        'static/css/async/other.css',
        'static/css/async/$/page.deadbeef.css',
      ],
    });

    expect(resolveServiceExposeStylesheets(snapshot, '.')).toEqual([
      'https://cdn.example.com/app/static/css/app.1111aaaa.css',
      'https://cdn.example.com/app/static/css/shared.css',
      'https://cdn.example.com/app/static/css/async/l.2222bbbb.css',
      'https://cdn.example.com/app/static/css/async/page.deadbeef.css',
      'https://cdn.example.com/app/static/css/async/dup-sync.1111aaaa.css',
      'https://cdn.example.com/app/static/css/async/other.css',
      'https://cdn.example.com/app/static/css/async/$/unique.3333cccc.css',
    ]);
  });

  it('orders and deduplicates single-file $.tsx and flattened wildcard chunks without misclassifying non-wildcard $ names', () => {
    const { snapshot } = createSnapshot({
      exposePath: '.',
      exposeName: '.',
      syncCss: [],
      asyncCss: [
        'static/css/async/$.deadbeef.css',
        'static/css/async/sub/$.deadbeef.css',
        'static/css/async/routes_$_page.deadbeef.css',
        'static/css/async/routes_$.deadbeef.css',
        'static/css/async/$.4444dddd.css',
        'static/css/async/routes_$_extra.5555eeee.css',
        'static/css/async/cash$flow.6666ffff.css',
        'static/css/async/$store/page.6666ffff.css',
        'static/css/async/page.deadbeef.css',
      ],
    });

    expect(resolveServiceExposeStylesheets(snapshot, '.')).toEqual([
      'https://cdn.example.com/app/static/css/async/cash$flow.6666ffff.css',
      'https://cdn.example.com/app/static/css/async/$store/page.6666ffff.css',
      'https://cdn.example.com/app/static/css/async/page.deadbeef.css',
      'https://cdn.example.com/app/static/css/async/$.4444dddd.css',
      'https://cdn.example.com/app/static/css/async/routes_$_extra.5555eeee.css',
    ]);
  });

  it('preserves all distinct CSS paths when multiple non-wildcard files share a build-wide [fullhash]', () => {
    const { snapshot } = createSnapshot({
      exposePath: '.',
      exposeName: '.',
      syncCss: ['static/css/layout.abcdef12.css'],
      asyncCss: [
        'static/css/async/$/unique.abcdef12.css',
        'static/css/async/$.abcdef12.css',
        'static/css/async/page.abcdef12.css',
        'static/css/async/detail.abcdef12.css',
        'static/css/async/page.abcdef12.css',
      ],
    });

    expect(resolveServiceExposeStylesheets(snapshot, '.')).toEqual([
      'https://cdn.example.com/app/static/css/layout.abcdef12.css',
      'https://cdn.example.com/app/static/css/async/page.abcdef12.css',
      'https://cdn.example.com/app/static/css/async/detail.abcdef12.css',
      'https://cdn.example.com/app/static/css/async/$/unique.abcdef12.css',
      'https://cdn.example.com/app/static/css/async/$.abcdef12.css',
    ]);
  });

  it('strips ssrPublicPath and resolves URLs against browser publicPath without mutating the snapshot', () => {
    const { snapshot } = createSnapshot({
      publicPath: 'https://cdn.example.com/browser-assets/',
      ssrPublicPath: 'https://internal-ssr.example.com/bundles/',
      exposePath: '.',
      exposeName: '.',
      syncCss: ['static/css/app.aaaa1111.css'],
      asyncCss: [
        'static/css/async/$/page.bbbb2222.css',
        'static/css/async/page.bbbb2222.css',
      ],
    });

    expect(resolveServiceExposeStylesheets(snapshot, '.')).toEqual([
      'https://cdn.example.com/browser-assets/static/css/app.aaaa1111.css',
      'https://cdn.example.com/browser-assets/static/css/async/page.bbbb2222.css',
    ]);
    expect(
      'ssrPublicPath' in snapshot ? snapshot.ssrPublicPath : undefined,
    ).toBe('https://internal-ssr.example.com/bundles/');
  });

  it('stacks distinct mfService.provider.authorize and ServerContext.mfServiceAuthorize with short-circuit, combined cacheScope isolation, and same-reference dedup on both Node and Edge', async () => {
    const tmpDir = await mkdtemp(
      path.join(os.tmpdir(), 'modern-service-auth-stack-'),
    );
    const distDir = path.join(tmpDir, 'dist');
    const bundlesDir = path.join(distDir, 'bundles');
    await mkdir(bundlesDir, { recursive: true });
    const name = `auth_stack_${randomUUID().replaceAll('-', '')}`;
    const counterKey = `__TEST_AUTH_STACK_${name}__`;
    (globalThis as Record<string, unknown>)[counterKey] = 0;

    try {
      await writeFile(
        path.join(bundlesDir, 'remote-entry.js'),
        `
const key = ${JSON.stringify(counterKey)};
module.exports = {
  init() {},
  get(expose) {
    return () => ({
      default: () => ({
        render() {},
        destroy() {},
        async renderStream() {
          globalThis[key] = (globalThis[key] || 0) + 1;
          const count = globalThis[key];
          return {
            stream: new ReadableStream({
              start(controller) {
                controller.enqueue(new TextEncoder().encode('<div>render-' + count + '</div>'));
                controller.close();
              },
            }),
            snapshot: Promise.resolve({ count }),
            abort() {},
          };
        },
      }),
    });
  },
};
`,
        'utf8',
      );
      const manifest: Manifest = {
        id: name,
        name,
        metaData: {
          name,
          globalName: name,
          type: 'app',
          buildInfo: { buildVersion: 'auth-stack-v1', buildName: name },
          remoteEntry: { name: 'remote-entry.js', path: '', type: 'global' },
          ssrRemoteEntry: {
            name: 'remote-entry.js',
            path: '',
            type: 'commonjs-module',
          },
          publicPath: 'https://service.example.com/',
          ssrPublicPath: 'https://service.example.com/bundles/',
          serviceBaseUrl: 'https://service.example.com/',
        },
        exposes: [
          {
            id: `${name}:App`,
            name: 'App',
            path: './App',
            render: 'bridge',
            servicePath: '_modern/mf/service/App',
            assets: { js: { sync: [], async: [] }, css: { sync: [], async: [] } },
          },
        ],
        shared: [],
        remotes: [],
      };
      await writeFile(
        path.join(distDir, 'mf-manifest.json'),
        JSON.stringify(manifest),
        'utf8',
      );

      const postService = (
        app: Hono<ServerEnv>,
        headers: Record<string, string>,
      ) =>
        app.request(
          new Request('https://service.example.com/_modern/mf/service/App', {
            method: 'POST',
            headers: { 'content-type': 'application/json', ...headers },
            body: JSON.stringify({
              protocol,
              request: {
                instanceId: 'auth-stack-inst',
                identifierPrefix: 'auth-stack-',
                moduleName: `${name}/App`,
                url: 'https://host.example/app',
                props: {},
              },
            }),
          }),
        );

      // 1. Node serviceProviderPlugin: distinct policy.authorize + ServerContext.mfServiceAuthorize
      const policyAuth = rs.fn((req: Request) => {
        const tenant = req.headers.get('x-tenant');
        if (!tenant) return new Response('Missing tenant', { status: 401 });
        return { cacheScope: `tenant:${tenant}` };
      });
      const ctxAuth = rs.fn((req: Request) => {
        const role = req.headers.get('x-role');
        if (!role) return new Response('Missing role', { status: 403 });
        return { cacheScope: `role:${role}` };
      });

      const nodeMiddlewares: Array<{ name: string; handler: any }> = [];
      const nodeParticipants: Array<{ dispose?: () => Promise<void> }> = [];
      const nodeServerContext: any = {
        distDirectory: distDir,
        middlewares: nodeMiddlewares,
        ssrUpdateParticipants: nodeParticipants,
        mfServiceAuthorize: ctxAuth,
      };
      const nodePlugin = serviceProviderPlugin({
        manifestFileName: 'mf-manifest.json',
        basePaths: ['/'],
      });
      let nodePrepare!: () => void;
      nodePlugin.setup({
        onPrepare(cb: () => void) {
          nodePrepare = cb;
        },
        getServerContext: () => nodeServerContext,
        getServerConfig: () => ({
          mfService: {
            provider: {
              authorize: policyAuth,
              cache: { maxAgeMs: 60_000 },
            },
          },
        }),
        updateServerContext(patch: Record<string, unknown>) {
          Object.assign(nodeServerContext, patch);
        },
      } as any);
      nodePrepare();
      const nodeApp = new Hono<ServerEnv>();
      for (const mw of nodeMiddlewares) nodeApp.use('*', mw.handler);

      try {
        // 1a. Primary rejects -> short-circuits before secondary runs.
        const r1 = await postService(nodeApp, { 'x-role': 'admin' });
        expect(r1.status).toBe(401);
        expect(policyAuth).toHaveBeenCalledTimes(1);
        expect(ctxAuth).toHaveBeenCalledTimes(0);

        // 1b. Primary passes, secondary rejects -> both called once, 403 returned.
        policyAuth.mockClear();
        ctxAuth.mockClear();
        const r2 = await postService(nodeApp, { 'x-tenant': 'acme' });
        expect(r2.status).toBe(403);
        expect(policyAuth).toHaveBeenCalledTimes(1);
        expect(ctxAuth).toHaveBeenCalledTimes(1);

        // 1c. Both pass -> each called once; cache partitioned by combined (tenant, role) scope.
        policyAuth.mockClear();
        ctxAuth.mockClear();
        const r3 = await postService(nodeApp, {
          'x-tenant': 'acme',
          'x-role': 'admin',
        });
        expect(r3.status).toBe(200);
        expect(r3.headers.get('x-mf-bridge-cache')).toBe('miss');
        expect(await r3.text()).toContain('render-1');
        expect(policyAuth).toHaveBeenCalledTimes(1);
        expect(ctxAuth).toHaveBeenCalledTimes(1);

        // Same tenant, DIFFERENT role -> MUST miss cache (no cross-role cache leak).
        policyAuth.mockClear();
        ctxAuth.mockClear();
        const r4 = await postService(nodeApp, {
          'x-tenant': 'acme',
          'x-role': 'viewer',
        });
        expect(r4.status).toBe(200);
        expect(r4.headers.get('x-mf-bridge-cache')).toBe('miss');
        expect(await r4.text()).toContain('render-2');
        expect(policyAuth).toHaveBeenCalledTimes(1);
        expect(ctxAuth).toHaveBeenCalledTimes(1);

        // Same tenant + role as r3 -> hits r3's cached transcript.
        const r5 = await postService(nodeApp, {
          'x-tenant': 'acme',
          'x-role': 'admin',
        });
        expect(r5.status).toBe(200);
        expect(r5.headers.get('x-mf-bridge-cache')).toBe('hit');
        expect(await r5.text()).toContain('render-1');

        // 1d. Identical function reference on both policy.authorize & ServerContext.mfServiceAuthorize -> deduped to 1 call.
        policyAuth.mockClear();
        nodeServerContext.mfServiceAuthorize = policyAuth;
        const r6 = await postService(nodeApp, { 'x-tenant': 'acme' });
        expect(r6.status).toBe(200);
        expect(policyAuth).toHaveBeenCalledTimes(1);
      } finally {
        for (const p of nodeParticipants) await p.dispose?.();
      }

      // 2. Edge static provider: ...governance passes authorize AND plugin reads same policy.authorize + distinct ServerContext.mfServiceAuthorize.
      let edgeRenderCount = 0;
      const edgePolicyAuth = rs.fn((req: Request) => {
        const tenant = req.headers.get('x-tenant');
        if (!tenant) return new Response('Edge no tenant', { status: 401 });
        return { cacheScope: `edge-tenant:${tenant}` };
      });
      const edgeCtxAuth = rs.fn((req: Request) => {
        const role = req.headers.get('x-role');
        if (!role) return new Response('Edge no role', { status: 403 });
        return { cacheScope: `edge-role:${role}` };
      });
      const edgeProvider = createStaticBridgeServiceProvider({
        manifest,
        // Simulates generated edgeServiceEntry.ts spreading `...governance` with provider.authorize.
        authorize: edgePolicyAuth,
        cache: { maxAgeMs: 60_000 },
        providers: {
          './App': () => ({
            render() {},
            destroy() {},
            async renderStream() {
              edgeRenderCount += 1;
              return {
                stream: new ReadableStream({
                  start(controller) {
                    controller.enqueue(
                      new TextEncoder().encode(
                        `<div>edge-stack-${edgeRenderCount}</div>`,
                      ),
                    );
                    controller.close();
                  },
                }),
                snapshot: Promise.resolve({ edgeRenderCount }),
                abort() {},
              };
            },
          }),
        },
      });
      const edgeMiddlewares: Array<{ name: string; handler: any }> = [];
      const edgeServerContext: any = {
        middlewares: edgeMiddlewares,
        mfServiceAuthorize: edgeCtxAuth,
      };
      let edgePrepare!: () => void;
      edgeProvider.plugin.setup({
        onPrepare(cb: () => void) {
          edgePrepare = cb;
        },
        getServerContext: () => edgeServerContext,
        getServerConfig: () => ({
          mfService: {
            provider: {
              authorize: edgePolicyAuth,
              cache: { maxAgeMs: 60_000 },
            },
          },
        }),
      } as any);
      edgePrepare();
      const edgeApp = new Hono<ServerEnv>();
      for (const mw of edgeMiddlewares) edgeApp.use('*', mw.handler);

      // 2a. Short-circuit when edgePolicyAuth rejects (and called exactly ONCE despite being in both options & policy).
      const e1 = await postService(edgeApp, { 'x-role': 'admin' });
      expect(e1.status).toBe(401);
      expect(edgePolicyAuth).toHaveBeenCalledTimes(1);
      expect(edgeCtxAuth).toHaveBeenCalledTimes(0);

      // 2b. Secondary rejects after primary passes (each called strictly once).
      edgePolicyAuth.mockClear();
      edgeCtxAuth.mockClear();
      const e2 = await postService(edgeApp, { 'x-tenant': 'acme' });
      expect(e2.status).toBe(403);
      expect(edgePolicyAuth).toHaveBeenCalledTimes(1);
      expect(edgeCtxAuth).toHaveBeenCalledTimes(1);

      // 2c. Both pass -> each called strictly once; dual cacheScope prevents cross-role cache collision.
      edgePolicyAuth.mockClear();
      edgeCtxAuth.mockClear();
      const e3 = await postService(edgeApp, {
        'x-tenant': 'acme',
        'x-role': 'admin',
      });
      expect(e3.status).toBe(200);
      expect(e3.headers.get('x-mf-bridge-cache')).toBe('miss');
      expect(await e3.text()).toContain('edge-stack-1');
      expect(edgePolicyAuth).toHaveBeenCalledTimes(1);
      expect(edgeCtxAuth).toHaveBeenCalledTimes(1);

      edgePolicyAuth.mockClear();
      edgeCtxAuth.mockClear();
      const e4 = await postService(edgeApp, {
        'x-tenant': 'acme',
        'x-role': 'viewer',
      });
      expect(e4.status).toBe(200);
      expect(e4.headers.get('x-mf-bridge-cache')).toBe('miss');
      expect(await e4.text()).toContain('edge-stack-2');
      expect(edgePolicyAuth).toHaveBeenCalledTimes(1);
      expect(edgeCtxAuth).toHaveBeenCalledTimes(1);

      const e5 = await postService(edgeApp, {
        'x-tenant': 'acme',
        'x-role': 'admin',
      });
      expect(e5.status).toBe(200);
      expect(e5.headers.get('x-mf-bridge-cache')).toBe('hit');
      expect(await e5.text()).toContain('edge-stack-1');

      // 2d. When ServerContext also points to edgePolicyAuth, all 3 references dedupe to 1 call.
      edgePolicyAuth.mockClear();
      edgeServerContext.mfServiceAuthorize = edgePolicyAuth;
      const e6 = await postService(edgeApp, { 'x-tenant': 'acme' });
      expect(e6.status).toBe(200);
      expect(edgePolicyAuth).toHaveBeenCalledTimes(1);
    } finally {
      delete (globalThis as Record<string, unknown>)[counterKey];
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
