import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import React from 'react';
import { renderToReadableStream } from 'react-dom/server.edge';
import { describe, expect, it, rs } from '@rstest/core';
import { moduleFederationConfigPlugin } from '@modern-js/plugin-module-federation/config-plugin';
import { createStaticBridgeServiceProvider } from '@modern-js/plugin-module-federation/service';
import { createBridgeRscServerComponent } from '@module-federation/bridge-react/rsc-server';
import { fetchBridgeService } from '@module-federation/bridge-react/service-edge';

describe('RSC Service App dual-sided compilation & WinterTC runtime', () => {
  it('generates zero-server-code client shell, Layers.ssr -> use server-entry server wrapper, excludes react-server-dom-rspack from shared, and pairs react/react-dom', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-rsc-service-'));
    try {
      const srcDir = path.join(tmpDir, 'src');
      fs.mkdirSync(srcDir, { recursive: true });
      const componentFile = path.join(srcDir, 'ProductList.tsx');
      fs.writeFileSync(
        componentFile,
        `export default async function ProductList({ category }: { category: string }) {
  const secret = 'SERVER_ONLY_SECRET_DB_TOKEN';
  return <section>{secret}:{category}</section>;
}\n`,
        'utf8',
      );

      const state: any = {
        originPluginOptions: {
          config: {
            name: 'product_list_rsc',
            exposes: {
              './ProductList': './src/ProductList.tsx',
            },
            shared: {
              react: { singleton: true },
              'react-server-dom-rspack': { singleton: true },
              'react-server-dom-rspack/client.browser': { singleton: true },
            },
          },
          serviceProvider: {
            origin: 'https://product-list.workers.dev',
          },
        },
        userConfig: {},
        assetResources: {},
        assetFileNames: {},
        distOutputDir: path.join(tmpDir, 'dist'),
      };

      const chainCallbacks: Array<(chain: any) => void> = [];
      await moduleFederationConfigPlugin(state).setup!({
        getConfig: () => ({
          server: { ssr: false, rsc: true },
          deploy: { worker: { ssr: true } },
        }),
        getAppContext: () => ({
          appDirectory: tmpDir,
          distDirectory: path.join(tmpDir, 'dist'),
          internalDirectory: path.join(tmpDir, '.modern-js'),
          metaName: 'modern-js',
        }),
        config: rs.fn(),
        modifyBundlerChain: (cb: (chain: any) => void) =>
          chainCallbacks.push(cb),
        _internalServerPlugins: rs.fn(),
      } as any);

      // 1. Client expose must be replaced with lightweight RSC client shell containing ZERO server component imports
      const csrExposePath = state.csrConfig.exposes['./ProductList'];
      expect(typeof csrExposePath).toBe('string');
      expect(path.basename(csrExposePath)).toMatch(/^mf-rsc-client-/);
      const csrSource = fs.readFileSync(csrExposePath, 'utf8');
      expect(csrSource).toContain('@module-federation/bridge-react/rsc-client');
      expect(csrSource).toContain('react-server-dom-rspack/client.browser');
      expect(csrSource).toContain('isService: true');
      expect(csrSource).toMatch(
        /^import type TargetExport from .*ProductList/m,
      );
      expect(csrSource).not.toMatch(/^import\s+(?!type\b).*ProductList/m);
      expect(csrSource).not.toContain('SERVER_ONLY_SECRET_DB_TOKEN');

      // 2. Server expose must be Layers.ssr wrapper importing a 'use server-entry' Layers.rsc module
      const ssrExposePath = state.ssrConfig.exposes['./ProductList'];
      expect(typeof ssrExposePath).toBe('string');
      expect(path.basename(ssrExposePath)).toMatch(/^mf-rsc-server-/);
      const ssrSource = fs.readFileSync(ssrExposePath, 'utf8');
      expect(ssrSource).toContain('@module-federation/bridge-react/rsc-server');
      expect(ssrSource).toContain('react-server-dom-rspack/client.edge');
      expect(ssrSource).toContain('https://product-list.workers.dev/');
      const entryMatch = ssrSource.match(/from\s+"(\.\/mf-rsc-entry-[^"]+)"/);
      expect(entryMatch).not.toBeNull();
      const entrySource = fs.readFileSync(
        path.join(path.dirname(ssrExposePath), `${entryMatch![1]}.tsx`),
        'utf8',
      );
      expect(entrySource.startsWith("'use server-entry';")).toBe(true);
      expect(entrySource).toContain('@modern-js/render/rsc');
      expect(entrySource).toContain('ProductList');

      // 3. MF shared: react-server-dom-rspack excluded; react + react-dom paired consistently
      expect(state.csrConfig.shared['react-server-dom-rspack']).toBeUndefined();
      expect(
        state.csrConfig.shared['react-server-dom-rspack/client.browser'],
      ).toBeUndefined();
      expect(state.csrConfig.shared.react).toEqual({ singleton: true });
      expect(state.csrConfig.shared['react-dom']).toEqual({ singleton: true });
      expect(state.ssrConfig.shared['react-server-dom-rspack']).toBeUndefined();
      expect(
        state.workerConfig.shared['react-server-dom-rspack'],
      ).toBeUndefined();

      // 4. Web bundler chain attaches RscContainerRuntimePlugin; worker chain generates static entry pointing to mf-rsc-server-*
      const addedPlugins: string[] = [];
      const makeChain = (target: string) => {
        const outputValues = new Map<string, unknown>();
        return {
          get: (key: string) => (key === 'target' ? target : undefined),
          target: rs.fn(),
          externals: rs.fn(),
          watchOptions: rs.fn(),
          ignoreWarnings: rs.fn(),
          plugin: (name: string) => {
            addedPlugins.push(name);
            return { use: rs.fn() };
          },
          optimization: {
            delete: rs.fn(),
            splitChunks: { entries: () => undefined },
            usedExports: rs.fn(),
          },
          output: {
            get: (key: string) => outputValues.get(key),
            set: (key: string, value: unknown) => outputValues.set(key, value),
            chunkLoadingGlobal: rs.fn(),
            uniqueName: rs.fn(),
            publicPath: rs.fn(),
            chunkFilename: rs.fn(),
          },
        };
      };

      chainCallbacks[0](makeChain('web'));
      expect(addedPlugins).toContain('modern-mf-rsc-container-runtime');

      chainCallbacks[0](makeChain('web-worker'));
      expect(state.edgeServiceEntryPath).toBeDefined();
      const workerEntrySource = fs.readFileSync(
        state.edgeServiceEntryPath,
        'utf8',
      );
      expect(workerEntrySource).toContain('mf-rsc-server-');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('serves RSC html+flight, flight-only refresh, cache hits, and Producer assetPrefix through createStaticBridgeServiceProvider', async () => {
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const observedPrefixes: string[] = [];
    const htmlRenderCount = rs.fn();

    const rscProvider = createBridgeRscServerComponent({
      isService: true,
      renderRscStream(info) {
        const prefix = (info as unknown as Record<symbol, unknown>)[
          Symbol.for('modern-js.mf.rsc.asset-prefix')
        ];
        if (typeof prefix === 'string') observedPrefixes.push(prefix);
        return new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                JSON.stringify({ title: `Item:${info.props.category}` }),
              ),
            );
            controller.close();
          },
        });
      },
      decodeRscStream(stream) {
        return new Response(stream)
          .json()
          .then(data => React.createElement('article', null, data.title));
      },
      async renderHtmlStream(element, info) {
        htmlRenderCount();
        const stream = await renderToReadableStream(element, {
          identifierPrefix: info.identifierPrefix,
          signal: info.signal,
        });
        return { stream };
      },
      stylesheets: ['https://rsc-edge.example/static/css/product.css'],
    });

    const manifest: any = {
      id: 'product_rsc',
      name: 'product_rsc',
      metaData: {
        name: 'product_rsc',
        publicPath: '/',
        serviceBaseUrl: 'https://rsc-edge.example',
        buildInfo: { buildVersion: 'rsc-v1' },
        remoteEntry: { name: 'remoteEntry.abc.js', path: '' },
      },
      exposes: [
        {
          id: 'product_rsc:ProductList',
          name: 'ProductList',
          path: './ProductList',
          render: 'bridge',
          isService: true,
          servicePath: '_modern/mf/service/ProductList',
          assets: {
            js: { sync: [], async: [] },
            css: { sync: [], async: [] },
          },
        },
      ],
      shared: [],
      remotes: [],
    };

    const serviceProvider = createStaticBridgeServiceProvider({
      manifest,
      providers: {
        './ProductList': rscProvider,
      },
      cache: { maxAgeMs: 60_000 },
    });

    const cacheStatuses: string[] = [];
    const customFetch: typeof fetch = async (input, init) => {
      const response = await serviceProvider.fetch(new Request(input, init));
      cacheStatuses.push(response.headers.get('x-mf-bridge-cache') || '');
      return response;
    };

    const collect = async (stream: ReadableStream<any>) => {
      const out: any[] = [];
      const reader = stream.getReader();
      try {
        for (;;) {
          const next = await reader.read();
          if (next.done) return out;
          out.push(next.value);
        }
      } finally {
        reader.releaseLock();
      }
    };

    // 1. Initial SSR html+flight
    const full = await fetchBridgeService(
      {
        instanceId: 'slot-1',
        identifierPrefix: 'mf-1-',
        url: 'https://host.example/',
        props: { category: 'books' },
        acceptMode: 'html+flight',
        signal: new AbortController().signal,
      },
      {
        url: 'https://rsc-edge.example/_modern/mf/service/ProductList',
        fetch: customFetch,
      },
    );
    expect(full.mode).toBe('rsc');
    expect(full.hydration).toBe('progressive');
    expect(full.stylesheets).toEqual([
      'https://rsc-edge.example/static/css/product.css',
    ]);
    const fullMsgs = await collect(full.messages);
    expect(
      fullMsgs.some(m => m.type === 'html' && m.html.includes('Item:books')),
    ).toBe(true);
    expect(fullMsgs.some(m => m.type === 'flight')).toBe(true);
    expect(observedPrefixes).toEqual(['https://rsc-edge.example/']);
    expect(htmlRenderCount).toHaveBeenCalledTimes(1);
    expect(cacheStatuses[0]).toBe('miss');

    // 2. Client flight-only update skips HTML SSR completely
    const flightOnly = await fetchBridgeService(
      {
        instanceId: 'slot-1',
        identifierPrefix: 'mf-1-',
        url: 'https://host.example/',
        props: { category: 'music' },
        acceptMode: 'flight',
        signal: new AbortController().signal,
      },
      {
        url: 'https://rsc-edge.example/_modern/mf/service/ProductList',
        fetch: customFetch,
      },
    );
    expect(flightOnly.mode).toBe('rsc');
    expect(flightOnly.hydration).toBe('flight');
    const flightMsgs = await collect(flightOnly.messages);
    expect(flightMsgs.some(m => m.type === 'html')).toBe(false);
    expect(htmlRenderCount).toHaveBeenCalledTimes(1);
    const flightData = flightMsgs
      .filter(m => m.type === 'flight')
      .map(m => m.data)
      .join('');
    expect(flightData).toContain('Item:music');
    expect(cacheStatuses[1]).toBe('miss');

    // 3. Repeat flight-only request hits Edge Service Cache
    const cachedFlight = await fetchBridgeService(
      {
        instanceId: 'slot-1',
        identifierPrefix: 'mf-1-',
        url: 'https://host.example/',
        props: { category: 'music' },
        acceptMode: 'flight',
        signal: new AbortController().signal,
      },
      {
        url: 'https://rsc-edge.example/_modern/mf/service/ProductList',
        fetch: customFetch,
      },
    );
    const cachedMsgs = await collect(cachedFlight.messages);
    expect(cacheStatuses[2]).toBe('hit');
    expect(cachedMsgs).toEqual(flightMsgs);
    expect(decoder.decode(encoder.encode('ok'))).toBe('ok');
  });
});
