import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import React from 'react';
import { renderToReadableStream } from 'react-dom/server.edge';
import { describe, expect, it, rs } from '@rstest/core';
import {
  SERVICE_WORKER_ENVIRONMENT_NAME,
  createBuilder,
} from '@modern-js/builder';
import { builtinModuleFederationPlugin } from '@modern-js/plugin-module-federation';
import { moduleFederationConfigPlugin } from '@modern-js/plugin-module-federation/config-plugin';
import { createStaticBridgeServiceProvider } from '@modern-js/plugin-module-federation/service';
import { moduleFederationSSRPlugin } from '@modern-js/plugin-module-federation/ssr-plugin';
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
        /^import type \* as TargetModule from .*ProductList/m,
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
      expect(ssrSource).toContain('const CONTAINER_NAME = "product_list_rsc"');
      expect(ssrSource).toContain('entryCss[CONTAINER_NAME]');
      const entryMatch = ssrSource.match(/from\s+"(\.\/mf-rsc-entry-[^"]+)"/);
      expect(entryMatch).not.toBeNull();
      const entrySource = fs.readFileSync(
        path.join(path.dirname(ssrExposePath), `${entryMatch![1]}.tsx`),
        'utf8',
      );
      expect(entrySource.startsWith("'use server-entry';")).toBe(true);
      expect(entrySource).toContain('@modern-js/runtime/rsc/server');
      expect(entrySource).toContain('ProductList');

      // 3. MF shared: react-server-dom-rspack excluded; react + react-dom paired consistently
      expect(state.csrConfig.shared['react-server-dom-rspack']).toBeUndefined();
      expect(
        state.csrConfig.shared['react-server-dom-rspack/client.browser'],
      ).toBeUndefined();
      expect(state.csrConfig.shared.react).toEqual({
        singleton: true,
        requiredVersion: expect.stringMatching(/^\^\d+\.\d+\.\d+$/),
      });
      expect(state.csrConfig.shared['react-dom']).toEqual({
        singleton: true,
        requiredVersion: expect.stringMatching(/^\^\d+\.\d+\.\d+$/),
      });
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

  it('auto-injects paired react/react-dom on pure RSC Host client shared and guards against container entry name collisions', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-rsc-host-'));
    try {
      fs.writeFileSync(
        path.join(tmpDir, 'package.json'),
        JSON.stringify({
          name: 'pure-rsc-host',
          dependencies: { react: '^19.3.1', 'react-dom': '^19.3.1' },
        }),
      );

      // 1. Pure RSC Host (no exposes, only remotes) gets paired react + react-dom on csrConfig.shared
      const hostState: any = {
        originPluginOptions: {
          config: {
            name: 'rsc_host',
            remotes: {
              product_rsc:
                'product_rsc@https://product.workers.dev/mf-manifest.json',
            },
          },
        },
        userConfig: {},
        assetResources: {},
        assetFileNames: {},
        distOutputDir: path.join(tmpDir, 'dist'),
      };

      const hostChainCallbacks: Array<(chain: any, utils: any) => void> = [];
      await moduleFederationConfigPlugin(hostState).setup!({
        getConfig: () => ({ server: { ssr: { mode: 'stream' }, rsc: true } }),
        getAppContext: () => ({
          appDirectory: tmpDir,
          distDirectory: path.join(tmpDir, 'dist'),
          internalDirectory: path.join(tmpDir, '.modern-js'),
          metaName: 'modern-js',
        }),
        config: rs.fn(),
        modifyBundlerChain: (cb: any) => hostChainCallbacks.push(cb),
        _internalServerPlugins: rs.fn(),
        _internalRuntimePlugins: rs.fn(),
      } as any);

      expect(hostState.csrConfig.shared.react).toBeDefined();
      expect(hostState.csrConfig.shared['react-dom']).toBeDefined();
      expect(hostState.ssrConfig.shared?.react).toBeUndefined();
      expect(hostState.ssrConfig.shared?.['react-dom']).toBeUndefined();

      // Verify Node branch passes ssrConfig.name (not workerConfig.name) to RscServerRuntimeInitPlugin
      hostState.ssrConfig.name = 'custom_ssr_host';
      hostState.workerConfig.name = 'different_worker_name';
      const pluginUseCalls: Array<{ name: string; args: unknown[] }> = [];
      const nodeChain = {
        get: (key: string) => (key === 'target' ? 'node' : undefined),
        target: rs.fn(),
        externals: rs.fn(),
        watchOptions: rs.fn(),
        ignoreWarnings: rs.fn(),
        plugin: (name: string) => ({
          use: (_Plugin: unknown, args: unknown[] = []) => {
            pluginUseCalls.push({ name, args });
          },
        }),
        optimization: {
          delete: rs.fn(),
          splitChunks: { entries: () => undefined },
          usedExports: rs.fn(),
        },
        output: {
          get: () => undefined,
          set: rs.fn(),
          chunkLoadingGlobal: rs.fn(),
          uniqueName: rs.fn(),
          publicPath: rs.fn(),
          chunkFilename: rs.fn(),
        },
      };
      for (const cb of hostChainCallbacks) {
        cb(nodeChain, { target: 'node', CHAIN_ID: {} });
      }
      const rscInitCall = pluginUseCalls.find(
        c => c.name === 'modern-mf-rsc-server-runtime-init',
      );
      expect(rscInitCall?.args).toEqual(['custom_ssr_host']);

      // 2. Entry name collision guard in ssrPlugin (web-worker throws, node merges imports)
      const collisionState: any = {
        originPluginOptions: { config: { name: 'main' } },
        userConfig: { ssr: true },
        csrConfig: { name: 'main' },
        ssrConfig: {
          name: 'main',
          filename: 'remoteEntry.js',
          library: { type: 'commonjs-module', name: 'main' },
        },
        edgeServiceEntryPath: '/tmp/mf-service-provider-entry.ts',
        edgeServiceEntryName: 'mf-service-provider',
        rscServiceExposeKeys: ['./Widget'],
        rscServerAnchorPath: '/tmp/mf-rsc-server-anchor.ts',
        assetResources: {},
        assetFileNames: {},
        distOutputDir: path.join(tmpDir, 'dist'),
      };

      const registeredBuilderPlugins: any[] = [];
      await moduleFederationSSRPlugin(collisionState).setup!({
        getConfig: () => ({
          server: { ssr: { mode: 'stream' }, rsc: true },
          deploy: { worker: { ssr: true } },
        }),
        getAppContext: () => ({
          appDirectory: tmpDir,
          distDirectory: path.join(tmpDir, 'dist'),
          internalDirectory: path.join(tmpDir, '.modern-js'),
          metaName: 'modern-js',
        }),
        config: (cb: () => any) => {
          const res = cb();
          if (res?.builderPlugins) {
            registeredBuilderPlugins.push(...res.builderPlugins);
          }
        },
        modifyBundlerChain: rs.fn(),
        _internalRuntimePlugins: rs.fn(),
        _internalServerPlugins: rs.fn(),
        onAfterBuild: rs.fn(),
        onDevCompileDone: rs.fn(),
      } as any);

      let modifyRspackFn: ((config: any, utils: any) => any) | undefined;
      for (const bp of registeredBuilderPlugins) {
        bp.setup({
          modifyEnvironmentConfig: rs.fn(),
          modifyBundlerChain: rs.fn(),
          modifyRspackConfig: (fn: any) => {
            modifyRspackFn = fn;
          },
          processAssets: rs.fn(),
          onAfterCreateCompiler: rs.fn(),
          onBeforeDevCompile: rs.fn(),
          onDevCompileDone: rs.fn(),
        });
      }
      expect(modifyRspackFn).toBeDefined();

      // Web-worker collision with existing page entry 'main' must throw actionable error
      expect(() =>
        modifyRspackFn!(
          {
            entry: { main: { import: ['/app/src/routes/page.tsx'] } },
            output: { publicPath: '/' },
          },
          { target: 'web-worker', environment: { name: 'workerSSR' } },
        ),
      ).toThrow(/collides with an existing application entry/i);

      // Node collision with existing entry 'main' merges rscServerAnchorPath without dropping original entry
      const nodeCfg = modifyRspackFn!(
        {
          entry: { main: { import: ['/app/src/routes/page.tsx'] } },
          output: { publicPath: '/' },
        },
        { target: 'node', environment: { name: 'node' } },
      );
      expect(nodeCfg.entry.main.import).toEqual([
        '/app/src/routes/page.tsx',
        '/tmp/mf-rsc-server-anchor.ts',
      ]);
      expect(nodeCfg.entry.main.layer).toBe('server-side-rendering');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('compiles a real Edge Worker RSC Service Producer via Builder/Rspack with 0 bytes of server code in browser bundles, 0 Node/eval in Worker bundle, and serves html+flight and flight streams', async () => {
    const repoRoot = path.resolve(__dirname, '../../../..');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-rsc-real-build-'));

    const linkDep = (name: string, target: string) => {
      const dest = path.join(tmpDir, 'node_modules', name);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      if (!fs.existsSync(dest)) {
        fs.symlinkSync(target, dest);
      }
    };

    const findPkgDir = (pkgName: string, roots: string[]): string => {
      for (const root of roots) {
        const candidate = path.join(root, 'node_modules', pkgName);
        if (fs.existsSync(candidate)) return candidate;
      }
      throw new Error(`Could not locate ${pkgName} for real RSC build test`);
    };

    const prevNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const pkgDir = path.resolve(__dirname, '..');
      const renderDir = path.join(repoRoot, 'packages/runtime/render');
      const searchRoots = [pkgDir, renderDir, repoRoot];

      fs.writeFileSync(
        path.join(tmpDir, 'package.json'),
        JSON.stringify(
          {
            name: 'rsc-real-producer',
            private: true,
            dependencies: {
              react: '^19.3.1',
              'react-dom': '^19.3.1',
            },
          },
          null,
          2,
        ),
      );

      linkDep('@modern-js/plugin-module-federation', pkgDir);
      for (const dep of [
        'react',
        'react-dom',
        'react-server-dom-rspack',
        '@module-federation/bridge-react',
        '@module-federation/enhanced',
        '@module-federation/sdk',
        '@swc/helpers',
      ]) {
        linkDep(dep, findPkgDir(dep, searchRoots));
      }

      const srcDir = path.join(tmpDir, 'src');
      fs.mkdirSync(srcDir, { recursive: true });
      fs.writeFileSync(
        path.join(srcDir, 'Counter.tsx'),
        `'use client';
import React, { useState } from 'react';
export const CLIENT_MARKER = 'CLIENT_INTERACTIVE_COUNTER_MARKER';
export function Counter({ initial = 0 }: { initial?: number }) {
  const [count, setCount] = useState(initial);
  return (
    <button type="button" data-marker={CLIENT_MARKER} onClick={() => setCount(c => c + 1)}>
      Count:{count}
    </button>
  );
}
`,
      );
      fs.writeFileSync(
        path.join(srcDir, 'ProductList.tsx'),
        `import React, { Suspense } from 'react';
import { Counter } from './Counter';

const SERVER_ONLY_SECRET = 'SERVER_ONLY_SECRET_DB_TOKEN_9999';

async function AsyncDetail({ category }: { category: string }) {
  return <p data-secret-len={SERVER_ONLY_SECRET.length}>Detail:{category}</p>;
}

export default async function ProductList({ category = 'books' }: { category?: string }) {
  return (
    <section data-testid="real-rsc-product">
      <h2>Catalog:{category}</h2>
      <Counter initial={1} />
      <Suspense fallback={<span>Loading...</span>}>
        <AsyncDetail category={category} />
      </Suspense>
    </section>
  );
}
`,
      );
      fs.writeFileSync(
        path.join(srcDir, 'index.tsx'),
        `export default function App() { return null; }\n`,
      );

      const modernConfig: any = {
        server: { ssr: false, rsc: true },
        deploy: { worker: { ssr: true } },
        output: {
          minify: false,
          assetPrefix: 'https://rsc-real.example/',
        },
        moduleFederation: {
          config: {
            name: 'rsc_real_producer',
            filename: 'remoteEntry.js',
            dts: false,
            exposes: {
              './ProductList': './src/ProductList.tsx',
            },
            shared: {
              react: { singleton: true },
              'react-dom': { singleton: true },
              'react-server-dom-rspack': { singleton: true },
            },
          },
          serviceProvider: {
            origin: 'https://rsc-real.example',
          },
        },
      };
      const appContext = {
        appDirectory: tmpDir,
        distDirectory: path.join(tmpDir, 'dist'),
        internalDirectory: path.join(tmpDir, 'node_modules', '.modern-js'),
        metaName: 'modern-js',
      };

      const chainHooks: Array<(chain: any, utils: any) => void> = [];
      const collectedBuilderPlugins: any[] = [];
      const afterBuildHooks: Array<() => Promise<void> | void> = [];
      const mockCliApi = {
        getConfig: () => modernConfig,
        getAppContext: () => appContext,
        config: (cb: () => any) => {
          const cfg = cb();
          if (cfg?.builderPlugins) {
            collectedBuilderPlugins.push(...cfg.builderPlugins);
          }
        },
        modifyBundlerChain: (cb: any) => chainHooks.push(cb),
        _internalRuntimePlugins: rs.fn(),
        _internalServerPlugins: rs.fn(),
        onAfterBuild: (cb: any) => afterBuildHooks.push(cb),
        onDevCompileDone: rs.fn(),
        addWatchFiles: rs.fn(),
        isPluginExists: () => false,
      };

      await builtinModuleFederationPlugin().setup!(mockCliApi as any);

      const chainBridgePlugin = {
        name: 'test:mf-chain-bridge',
        setup(api: any) {
          api.modifyBundlerChain((chain: any, utils: any) => {
            for (const hook of chainHooks) {
              hook(chain, utils);
            }
          });
        },
      };

      const builder = await createBuilder({
        cwd: tmpDir,
        internalDirectory: appContext.internalDirectory,
        config: {
          mode: 'production',
          server: { rsc: true },
          output: {
            minify: false,
            assetPrefix: 'https://rsc-real.example/',
          },
          environments: {
            client: {
              source: {
                entry: { index: path.join(srcDir, 'index.tsx') },
              },
              output: {
                target: 'web',
              },
            },
            [SERVICE_WORKER_ENVIRONMENT_NAME]: {
              source: {
                entry: { index: path.join(srcDir, 'index.tsx') },
              },
              output: {
                target: 'web-worker',
                distPath: { root: 'dist/worker' },
              },
            },
          },
        },
      });
      builder.addPlugins([chainBridgePlugin, ...collectedBuilderPlugins]);

      await builder.build();
      for (const hook of afterBuildHooks) {
        await hook();
      }

      // 1. Browser JS bundles must contain ZERO Server Component secret bytes AND must emit the "use client" async chunk
      const distDir = path.join(tmpDir, 'dist');
      const browserJsFiles: string[] = [];
      const walkBrowserJs = (dir: string) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            if (entry.name === 'worker' || entry.name === 'bundles') continue;
            walkBrowserJs(full);
          } else if (entry.name.endsWith('.js')) {
            browserJsFiles.push(full);
          }
        }
      };
      walkBrowserJs(distDir);
      expect(browserJsFiles.length).toBeGreaterThan(0);

      let foundClientCounterChunk = false;
      for (const file of browserJsFiles) {
        const content = fs.readFileSync(file, 'utf8');
        expect(content).not.toContain('SERVER_ONLY_SECRET_DB_TOKEN_9999');
        if (
          file.includes(`${path.sep}async${path.sep}`) &&
          content.includes('CLIENT_INTERACTIVE_COUNTER_MARKER')
        ) {
          foundClientCounterChunk = true;
        }
      }
      expect(foundClientCounterChunk).toBe(true);

      // 2. Edge Worker bundle must exist and contain ZERO Node built-ins / Buffer / eval
      const workerBundlePath = path.join(
        distDir,
        'worker',
        'mf-service-provider.js',
      );
      expect(fs.existsSync(workerBundlePath)).toBe(true);
      const workerCode = fs.readFileSync(workerBundlePath, 'utf8');
      expect(workerCode).not.toMatch(/['"]node:(?:fs|stream|crypto)['"]/);
      expect(workerCode).not.toMatch(
        /\brequire\(['"](?:fs|stream|crypto)['"]\)/,
      );
      expect(workerCode).not.toMatch(/\bBuffer\.from\b|\bBuffer\.alloc\b/);
      expect(workerCode).not.toMatch(/\beval\s*\(/);

      // 3. Execute the real compiled Edge Worker bundle for both html+flight and flight-only requests
      const workerRequire = createRequire(workerBundlePath);
      const workerMod = workerRequire(workerBundlePath);
      const workerFetch: (req: Request) => Promise<Response> =
        workerMod.fetch || workerMod.default?.fetch;
      expect(typeof workerFetch).toBe('function');

      const collectMessages = async (stream: ReadableStream<any>) => {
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

      const fullRes = await fetchBridgeService(
        {
          instanceId: 'real-rsc-1',
          identifierPrefix: 'mf-real-',
          url: 'https://host.example/',
          props: { category: 'books' },
          acceptMode: 'html+flight',
          signal: new AbortController().signal,
        },
        {
          url: 'https://rsc-real.example/_modern/mf/service/ProductList',
          fetch: (input, init) => workerFetch(new Request(input, init)),
        },
      );
      expect(fullRes.mode).toBe('rsc');
      expect(fullRes.hydration).toBe('progressive');
      const fullMsgs = await collectMessages(fullRes.messages);
      const htmlText = fullMsgs
        .filter(m => m.type === 'html')
        .map(m => m.html)
        .join('');
      expect(htmlText).toContain('Catalog:');
      expect(htmlText).toContain('books');
      expect(htmlText).toContain('Detail:');
      expect(fullMsgs.some(m => m.type === 'flight')).toBe(true);
      const firstHtmlIdx = fullMsgs.findIndex(m => m.type === 'html');
      const readyIdx = fullMsgs.findIndex(m => m.type === 'ready');
      const firstFlightIdx = fullMsgs.findIndex(m => m.type === 'flight');
      expect(firstHtmlIdx).toBeGreaterThanOrEqual(0);
      expect(readyIdx).toBeGreaterThan(firstHtmlIdx);
      expect(firstFlightIdx).toBeGreaterThan(readyIdx);

      const flightRes = await fetchBridgeService(
        {
          instanceId: 'real-rsc-2',
          identifierPrefix: 'mf-real-',
          url: 'https://host.example/',
          props: { category: 'vinyl' },
          acceptMode: 'flight',
          signal: new AbortController().signal,
        },
        {
          url: 'https://rsc-real.example/_modern/mf/service/ProductList',
          fetch: (input, init) => workerFetch(new Request(input, init)),
        },
      );
      expect(flightRes.mode).toBe('rsc');
      expect(flightRes.hydration).toBe('flight');
      const flightMsgs = await collectMessages(flightRes.messages);
      expect(flightMsgs.some(m => m.type === 'html')).toBe(false);
      const flightPayload = flightMsgs
        .filter(m => m.type === 'flight')
        .map(m => m.data)
        .join('');
      expect(flightPayload).toContain('vinyl');
    } finally {
      process.env.NODE_ENV = prevNodeEnv;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 60_000);

  it('fast-resolves unified requiredVersion from package.json / node_modules, excludes react/jsx-runtime on RSC, and supports opt-in autoShared', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-auto-shared-'));
    try {
      const srcDir = path.join(tmpDir, 'src');
      fs.mkdirSync(srcDir, { recursive: true });
      fs.writeFileSync(
        path.join(srcDir, 'ProductList.tsx'),
        `export default function ProductList() { return <div>ok</div>; }\n`,
        'utf8',
      );
      // Case 1: Concrete semver in package.json + catalog:/workspace: fallback via node_modules
      const nmReactDom = path.join(tmpDir, 'node_modules', 'react-dom');
      const nmCustom = path.join(tmpDir, 'node_modules', 'acme-ui');
      fs.mkdirSync(nmReactDom, { recursive: true });
      fs.mkdirSync(nmCustom, { recursive: true });
      fs.writeFileSync(
        path.join(nmReactDom, 'package.json'),
        JSON.stringify({ name: 'react-dom', version: '19.3.1' }),
        'utf8',
      );
      fs.writeFileSync(
        path.join(nmCustom, 'package.json'),
        JSON.stringify({ name: 'acme-ui', version: '2.4.1' }),
        'utf8',
      );
      fs.writeFileSync(
        path.join(tmpDir, 'package.json'),
        JSON.stringify({
          name: 'test-rsc-app',
          dependencies: {
            react: '^19.2.0',
            'react-dom': 'catalog:',
            'acme-ui': 'workspace:*',
          },
        }),
        'utf8',
      );

      // Without autoShared: does NOT inject react-dom/client implicitly, DOES backfill unified requiredVersion & strip react/jsx-runtime
      const manualState: any = {
        originPluginOptions: {
          config: {
            name: 'manual_rsc',
            exposes: { './ProductList': './src/ProductList.tsx' },
            shared: {
              react: { singleton: true },
              'react/jsx-runtime': { singleton: true },
              'react-dom': { singleton: true },
              'acme-ui': { singleton: false },
              'pinned-lib': { singleton: true, requiredVersion: false },
            },
          },
          serviceProvider: { origin: 'https://manual.workers.dev' },
        },
        userConfig: {},
        assetResources: {},
        assetFileNames: {},
        distOutputDir: path.join(tmpDir, 'dist'),
      };

      const t0 = performance.now();
      await moduleFederationConfigPlugin(manualState).setup!({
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
        modifyBundlerChain: rs.fn(),
        _internalServerPlugins: rs.fn(),
      } as any);
      const elapsedMs = performance.now() - t0;
      expect(elapsedMs).toBeLessThan(50);

      expect(manualState.csrConfig.shared['react/jsx-runtime']).toBeUndefined();
      expect(manualState.csrConfig.shared['react-dom/client']).toBeUndefined();
      expect(manualState.csrConfig.shared.react).toEqual({
        singleton: true,
        requiredVersion: '^19.2.0',
      });
      expect(manualState.csrConfig.shared['react-dom']).toEqual({
        singleton: true,
        requiredVersion: '^19.3.1',
      });
      expect(manualState.csrConfig.shared['acme-ui']).toEqual({
        singleton: false,
        requiredVersion: '^2.4.1',
      });
      expect(manualState.csrConfig.shared['pinned-lib']).toEqual({
        singleton: true,
        requiredVersion: false,
      });

      // Case 2: With autoShared: true -> explicitly shares react, react-dom, and react-dom/client with unified requiredVersion (and keeps server/worker RSC isolated)
      const autoState: any = {
        originPluginOptions: {
          autoShared: true,
          config: {
            name: 'auto_rsc',
            exposes: { './ProductList': './src/ProductList.tsx' },
          },
          serviceProvider: { origin: 'https://auto.workers.dev' },
        },
        userConfig: {},
        assetResources: {},
        assetFileNames: {},
        distOutputDir: path.join(tmpDir, 'dist'),
      };

      await moduleFederationConfigPlugin(autoState).setup!({
        getConfig: () => ({
          server: { ssr: false, rsc: true },
          deploy: { worker: { ssr: true } },
        }),
        getAppContext: () => ({
          appDirectory: tmpDir,
          distDirectory: path.join(tmpDir, 'dist'),
          internalDirectory: path.join(tmpDir, '.modern-js-auto'),
          metaName: 'modern-js',
        }),
        config: rs.fn(),
        modifyBundlerChain: rs.fn(),
        _internalServerPlugins: rs.fn(),
      } as any);

      expect(autoState.csrConfig.shared).toEqual({
        react: { singleton: true, requiredVersion: '^19.2.0' },
        'react-dom': { singleton: true, requiredVersion: '^19.3.1' },
        'react-dom/client': { singleton: true, requiredVersion: '^19.3.1' },
      });
      expect(autoState.ssrConfig.shared).toEqual({});
      expect(autoState.workerConfig.shared).toEqual({});
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('does not leak react.import onto paired react-dom, preserves array exposes on non-service entries, and type-checks generated client shells cleanly', async () => {
    const ts = require('typescript') as typeof import('typescript');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-rsc-review-'));
    try {
      const srcDir = path.join(tmpDir, 'src');
      fs.mkdirSync(srcDir, { recursive: true });
      fs.writeFileSync(
        path.join(srcDir, 'ProductList.tsx'),
        `// Note: automatically wrapped with @module-federation/bridge-react/rsc-server by Modern.js
import React from 'react';
function ProductListInner(props: { category: string; count?: number }) {
  return <section>{props.category}</section>;
}
export default React.memo(ProductListInner);\n`,
        'utf8',
      );
      fs.writeFileSync(path.join(srcDir, 'init.ts'), `export const ready = 1;\n`, 'utf8');
      fs.writeFileSync(path.join(srcDir, 'Tools.ts'), `export const tool = 'hammer';\n`, 'utf8');

      const state: any = {
        originPluginOptions: {
          config: {
            name: 'mixed_rsc',
            exposes: {
              './ProductList': {
                import: [
                  'core-js/stable',
                  './src/init.ts?target=rsc',
                  './src/ProductList.tsx?rsc',
                ],
                isService: true,
              },
              './SubpathImport': {
                import: '#Product?rsc',
                isService: true,
              },
              './Tools': {
                import: ['./src/init.ts', './src/Tools.ts'],
                name: 'tools_chunk',
                isService: false,
              },
              './RawArray': ['./src/init.ts', './src/Tools.ts'],
            },
            shared: {
              react: {
                import: 'react',
                packageName: 'react',
                singleton: true,
              },
            },
          },
          serviceProvider: { origin: 'https://mixed.example.com' },
        },
        userConfig: {},
        assetResources: {},
        assetFileNames: {},
        distOutputDir: path.join(tmpDir, 'dist'),
      };

      await moduleFederationConfigPlugin(state).setup!({
        getConfig: () => ({ server: { ssr: true, rsc: true } }),
        getAppContext: () => ({
          appDirectory: tmpDir,
          distDirectory: path.join(tmpDir, 'dist'),
          internalDirectory: path.join(tmpDir, '.modern-js'),
          metaName: 'modern-js',
        }),
        config: rs.fn(),
        modifyBundlerChain: rs.fn(),
        _internalServerPlugins: rs.fn(),
      } as any);

      // 1. Paired react-dom MUST NOT inherit `import: 'react'` or `packageName: 'react'`
      expect(state.csrConfig.shared.react.import).toBe('react');
      expect(state.csrConfig.shared['react-dom'].import).toBeUndefined();
      expect(state.csrConfig.shared['react-dom'].packageName).toBeUndefined();
      expect(state.csrConfig.shared['react-dom'].singleton).toBe(true);

      // 2. Non-RSC array exposes (`isService: false`) MUST keep their full import array intact
      expect(state.csrConfig.exposes['./Tools']).toEqual({
        import: ['./src/init.ts', './src/Tools.ts'],
        name: 'tools_chunk',
      });
      // For `./RawArray` without `isService: false`, defaultIsService is true because serviceProvider is set,
      // so verify `./ProductList` preload import was preserved in mf-rsc-entry-* as well
      const ssrWrapperPath = state.ssrConfig.exposes['./ProductList'];
      const ssrWrapperCode = fs.readFileSync(ssrWrapperPath, 'utf8');
      const entryRel = ssrWrapperCode.match(/from\s+"(\.\/mf-rsc-entry-[^"]+)"/)![1];
      const entryCode = fs.readFileSync(
        path.join(path.dirname(ssrWrapperPath), `${entryRel}.tsx`),
        'utf8',
      );
      expect(entryCode).toContain('import "core-js/stable";');
      expect(entryCode).toMatch(/import ".*\/src\/init\.ts\?target=rsc";/);
      expect(entryCode).toMatch(/ProductList\.tsx\?rsc"/);
      expect(entryCode).toContain("'$$typeof' in value");

      const subpathClientSource = fs.readFileSync(
        state.csrConfig.exposes['./SubpathImport'],
        'utf8',
      );
      expect(subpathClientSource).toContain(
        'import type * as TargetModule from "#Product";',
      );

      // 3. Generated mf-rsc-client-*.ts MUST pass TypeScript checking without TS2749 on function default exports
      const clientWrapperPath = state.csrConfig.exposes['./ProductList'];
      const reactTypesDir = path.dirname(
        require.resolve('@types/react/package.json', { paths: [process.cwd()] }),
      );
      const reactDomTypesDir = path.dirname(
        require.resolve('@types/react-dom/package.json', {
          paths: [process.cwd()],
        }),
      );
      const bridgePkgDir = path.dirname(
        require.resolve('@module-federation/bridge-react/package.json', {
          paths: [process.cwd()],
        }),
      );
      const compilerOptions: import('typescript').CompilerOptions = {
        strict: true,
        noEmit: true,
        skipLibCheck: true,
        jsx: ts.JsxEmit.ReactJSX,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
        paths: {
          react: [path.join(reactTypesDir, 'index.d.ts')],
          'react/jsx-runtime': [path.join(reactTypesDir, 'jsx-runtime.d.ts')],
          'react-dom/client': [path.join(reactDomTypesDir, 'client.d.ts')],
          '@module-federation/bridge-react/rsc-client': [
            path.join(bridgePkgDir, 'dist/rsc-client.d.ts'),
          ],
        },
      };
      const program = ts.createProgram([clientWrapperPath], compilerOptions);
      const diagnostics = ts.getPreEmitDiagnostics(
        program,
        program.getSourceFile(clientWrapperPath),
      );
      expect(
        diagnostics.map(d =>
          `TS${d.code}: ${ts.flattenDiagnosticMessageText(d.messageText, '\n')}`,
        ),
      ).toEqual([]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('uses AST default-export analysis so type imports, string literals, and non-factory imports still wrap as RSC Service while manual provider factories skip wrapping', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-rsc-ast-'));
    try {
      const srcDir = path.join(tmpDir, 'src');
      fs.mkdirSync(srcDir, { recursive: true });
      fs.writeFileSync(
        path.join(tmpDir, 'package.json'),
        JSON.stringify({
          name: 'ast-rsc-test',
          imports: {
            '#ManualSubpath': './src/ManualProvider.ts',
          },
        }),
        'utf8',
      );
      fs.writeFileSync(
        path.join(tmpDir, 'tsconfig.json'),
        JSON.stringify({
          compilerOptions: {
            baseUrl: '.',
            paths: {
              '@/*': ['./src/*'],
            },
          },
        }),
        'utf8',
      );

      // 1. Type-only import from '@module-federation/bridge-react/rsc-server'
      fs.writeFileSync(
        path.join(srcDir, 'TypeOnlyImport.tsx'),
        `import type { BridgeSSRRequest, createBridgeRscServerComponent } from '@module-federation/bridge-react/rsc-server';
export default function TypeOnlyImport(props: { req?: BridgeSSRRequest }) {
  return <section>{String(Boolean(props.req))}</section>;
}\n`,
        'utf8',
      );

      // 2. String literal mentioning '@module-federation/bridge-react/rsc-server' (even import-like text)
      fs.writeFileSync(
        path.join(srcDir, 'StringLiteralComp.tsx'),
        `export default function StringLiteralComp() {
  return 'import { createBridgeRscServerComponent } from "@module-federation/bridge-react/rsc-server"';
}\n`,
        'utf8',
      );

      // 3. Value import of a non-factory constant + inline type specifier
      fs.writeFileSync(
        path.join(srcDir, 'ProtocolConstComp.tsx'),
        `import {
  BRIDGE_RSC_SNAPSHOT_PROTOCOL,
  type createBridgeRscServerComponent,
} from '@module-federation/bridge-react/rsc-server';
export default function ProtocolConstComp() {
  return <div>{BRIDGE_RSC_SNAPSHOT_PROTOCOL}</div>;
}\n`,
        'utf8',
      );

      // 4. Genuine manual Bridge RSC server provider (aliased import + const + TS cast + named default export)
      fs.writeFileSync(
        path.join(srcDir, 'ManualProvider.ts'),
        `import { createBridgeRscServerComponent as createProvider } from '@module-federation/bridge-react/rsc-server';
const provider = (createProvider({
  isService: true,
  renderRscStream: () => new ReadableStream(),
  decodeRscStream: () => Promise.resolve(null),
  renderHtmlStream: async () => ({ stream: new ReadableStream() }),
}) as unknown);
export { provider as default };\n`,
        'utf8',
      );

      // 5. Re-export of manual Bridge RSC server provider
      fs.writeFileSync(
        path.join(srcDir, 'ReExportedProvider.ts'),
        `export { default } from './ManualProvider';\n`,
        'utf8',
      );

      // 6. Local factory module re-exporting and wrapping createBridgeRscServerComponent
      fs.writeFileSync(
        path.join(srcDir, 'factory.ts'),
        `import { createBridgeRscServerComponent } from '@module-federation/bridge-react/rsc-server';
export { createBridgeRscServerComponent as make } from '@module-federation/bridge-react/rsc-server';
export function makeWrapped(options: any) {
  return createBridgeRscServerComponent(options);
}\n`,
        'utf8',
      );
      fs.writeFileSync(
        path.join(srcDir, 'FromReExportedFactory.ts'),
        `import { make } from './factory';
export default make({
  isService: true,
  renderRscStream: () => new ReadableStream(),
  decodeRscStream: () => Promise.resolve(null),
  renderHtmlStream: async () => ({ stream: new ReadableStream() }),
});\n`,
        'utf8',
      );
      fs.writeFileSync(
        path.join(srcDir, 'FromWrappedFactory.ts'),
        `import * as factoryNs from './factory';
export default factoryNs.makeWrapped({
  isService: true,
  renderRscStream: () => new ReadableStream(),
  decodeRscStream: () => Promise.resolve(null),
  renderHtmlStream: async () => ({ stream: new ReadableStream() }),
});\n`,
        'utf8',
      );

      // 7. Manual provider from @module-federation/bridge-react/server and @modern-js/runtime/mf/server
      fs.writeFileSync(
        path.join(srcDir, 'BridgeServerProvider.ts'),
        `import { createBridgeComponent } from '@module-federation/bridge-react/server';
export default createBridgeComponent({ rootComponent: () => null });\n`,
        'utf8',
      );
      fs.writeFileSync(
        path.join(srcDir, 'RuntimeMfServerProvider.ts'),
        `import { createModernBridgeComponent } from '@modern-js/runtime/mf/server';
export default createModernBridgeComponent({ rootComponent: () => null });\n`,
        'utf8',
      );

      // 8. Local non-provider HOC wrapper around an ordinary Server Component
      fs.writeFileSync(
        path.join(srcDir, 'LocalHocComp.tsx'),
        `function withBoundary(Comp: any) {
  return Comp;
}
export default withBoundary(function LocalHocComp() {
  return <div>hoc</div>;
});\n`,
        'utf8',
      );

      // 9. Object spread / property mutation overwriting factory -> MUST wrap as ordinary component
      fs.writeFileSync(
        path.join(srcDir, 'SpreadOverriddenComp.tsx'),
        `import { createBridgeRscServerComponent as make } from '@module-federation/bridge-react/rsc-server';
function Product() {
  return <div>product</div>;
}
const custom = { make: () => Product };
const api = { make, ...custom };
export default api.make();\n`,
        'utf8',
      );
      fs.writeFileSync(
        path.join(srcDir, 'MutatedApiComp.tsx'),
        `import { createBridgeRscServerComponent as make } from '@module-federation/bridge-react/rsc-server';
function Product() {
  return <div>product</div>;
}
const api: any = { make };
api.make = () => Product;
export default api.make();\n`,
        'utf8',
      );

      // 10. Factory placed AFTER spread (or unrelated static spread) -> MUST keep manual provider
      fs.writeFileSync(
        path.join(srcDir, 'SpreadPreservedProvider.ts'),
        `import { createBridgeRscServerComponent as make } from '@module-federation/bridge-react/rsc-server';
const custom = { make: () => null };
const extra = { version: 1 };
const api = { ...custom, make, ...extra };
export default api.make({
  isService: true,
  renderRscStream: () => new ReadableStream(),
  decodeRscStream: () => Promise.resolve(null),
  renderHtmlStream: async () => ({ stream: new ReadableStream() }),
});\n`,
        'utf8',
      );

      // 11. CommonJS `module.exports.default = make(options)` (and overwritten CJS default)
      fs.writeFileSync(
        path.join(srcDir, 'CjsModuleExportsDefault.cjs'),
        `const { createBridgeRscServerComponent: make } = require('@module-federation/bridge-react/rsc-server');
Object.defineProperty(exports, '__esModule', { value: true });
module.exports.default = make({
  isService: true,
  renderRscStream: () => new ReadableStream(),
  decodeRscStream: () => Promise.resolve(null),
  renderHtmlStream: async () => ({ stream: new ReadableStream() }),
});\n`,
        'utf8',
      );
      fs.writeFileSync(
        path.join(srcDir, 'CjsOverwrittenDefault.cjs'),
        `const { createBridgeRscServerComponent: make } = require('@module-federation/bridge-react/rsc-server');
Object.defineProperty(exports, '__esModule', { value: true });
module.exports.default = make({});
module.exports.default = function Product() { return null; };\n`,
        'utf8',
      );

      const state: any = {
        originPluginOptions: {
          config: {
            name: 'ast_rsc',
            exposes: {
              './TypeOnly': {
                import: './src/TypeOnlyImport.tsx',
                isService: true,
              },
              './StringLiteral': {
                import: './src/StringLiteralComp.tsx',
                isService: true,
              },
              './ProtocolConst': {
                import: './src/ProtocolConstComp',
                isService: true,
              },
              './LocalHoc': {
                import: './src/LocalHocComp.tsx',
                isService: true,
              },
              './SpreadOverridden': {
                import: './src/SpreadOverriddenComp.tsx',
                isService: true,
              },
              './MutatedApi': {
                import: './src/MutatedApiComp.tsx',
                isService: true,
              },
              './CjsOverwritten': {
                import: './src/CjsOverwrittenDefault.cjs',
                isService: true,
              },
              './Manual': {
                import: './src/ManualProvider.ts',
                isService: true,
              },
              './ReExportedManual': {
                import: './src/ReExportedProvider.ts',
                isService: true,
              },
              './SubpathManual': {
                import: '#ManualSubpath',
                isService: true,
              },
              './AliasManual': {
                import: '@/ManualProvider',
                isService: true,
              },
              './ReExportedFactoryManual': {
                import: './src/FromReExportedFactory.ts',
                isService: true,
              },
              './WrappedFactoryManual': {
                import: './src/FromWrappedFactory.ts',
                isService: true,
              },
              './BridgeServerManual': {
                import: './src/BridgeServerProvider.ts',
                isService: true,
              },
              './RuntimeMfServerManual': {
                import: './src/RuntimeMfServerProvider.ts',
                isService: true,
              },
              './SpreadPreservedManual': {
                import: './src/SpreadPreservedProvider.ts',
                isService: true,
              },
              './CjsModuleExportsDefaultManual': {
                import: './src/CjsModuleExportsDefault.cjs',
                isService: true,
              },
            },
          },
          serviceProvider: { origin: 'https://ast.example.com' },
        },
        userConfig: {},
        assetResources: {},
        assetFileNames: {},
        distOutputDir: path.join(tmpDir, 'dist'),
      };

      await moduleFederationConfigPlugin(state).setup!({
        getConfig: () => ({ server: { ssr: true, rsc: true } }),
        getAppContext: () => ({
          appDirectory: tmpDir,
          distDirectory: path.join(tmpDir, 'dist'),
          internalDirectory: path.join(tmpDir, '.modern-js'),
          metaName: 'modern-js',
        }),
        config: rs.fn(),
        modifyBundlerChain: rs.fn(),
        _internalServerPlugins: rs.fn(),
      } as any);

      // Ordinary components MUST be wrapped with generated client shells and server wrappers
      for (const key of [
        './TypeOnly',
        './StringLiteral',
        './ProtocolConst',
        './LocalHoc',
        './SpreadOverridden',
        './MutatedApi',
        './CjsOverwritten',
      ]) {
        expect(path.basename(state.csrConfig.exposes[key])).toMatch(
          /^mf-rsc-client-/,
        );
        expect(path.basename(state.ssrConfig.exposes[key])).toMatch(
          /^mf-rsc-server-/,
        );
      }

      // Genuine manual Bridge providers MUST NOT be double-wrapped
      expect(state.csrConfig.exposes['./Manual']).toEqual({
        import: './src/ManualProvider.ts',
      });
      expect(state.ssrConfig.exposes['./Manual']).toEqual({
        import: './src/ManualProvider.ts',
      });
      expect(state.csrConfig.exposes['./ReExportedManual']).toEqual({
        import: './src/ReExportedProvider.ts',
      });
      expect(state.csrConfig.exposes['./SubpathManual']).toEqual({
        import: '#ManualSubpath',
      });
      expect(state.csrConfig.exposes['./AliasManual']).toEqual({
        import: '@/ManualProvider',
      });
      expect(state.csrConfig.exposes['./ReExportedFactoryManual']).toEqual({
        import: './src/FromReExportedFactory.ts',
      });
      expect(state.csrConfig.exposes['./WrappedFactoryManual']).toEqual({
        import: './src/FromWrappedFactory.ts',
      });
      expect(state.csrConfig.exposes['./BridgeServerManual']).toEqual({
        import: './src/BridgeServerProvider.ts',
      });
      expect(state.csrConfig.exposes['./RuntimeMfServerManual']).toEqual({
        import: './src/RuntimeMfServerProvider.ts',
      });
      expect(state.csrConfig.exposes['./SpreadPreservedManual']).toEqual({
        import: './src/SpreadPreservedProvider.ts',
      });
      expect(
        state.csrConfig.exposes['./CjsModuleExportsDefaultManual'],
      ).toEqual({
        import: './src/CjsModuleExportsDefault.cjs',
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('builds a real Rspack RSC Service Producer in strict pnpm layout where only @modern-js/runtime is linked (neither @modern-js/render nor @module-federation/bridge-react in app node_modules)', async () => {
    const repoRoot = path.resolve(__dirname, '../../../..');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-rsc-pnpm-iso-'));

    const linkDep = (name: string, target: string) => {
      const dest = path.join(tmpDir, 'node_modules', name);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      if (!fs.existsSync(dest)) {
        fs.symlinkSync(target, dest);
      }
    };

    const findPkgDir = (pkgName: string, roots: string[]): string => {
      for (const root of roots) {
        const candidate = path.join(root, 'node_modules', pkgName);
        if (fs.existsSync(candidate)) return candidate;
      }
      throw new Error(`Could not locate ${pkgName} for strict pnpm RSC test`);
    };

    const prevNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const pkgDir = path.resolve(__dirname, '..');
      const runtimeDir = path.join(repoRoot, 'packages/runtime/plugin-runtime');
      const renderDir = path.join(repoRoot, 'packages/runtime/render');
      const searchRoots = [runtimeDir, pkgDir, renderDir, repoRoot];

      fs.writeFileSync(
        path.join(tmpDir, 'package.json'),
        JSON.stringify(
          {
            name: 'rsc-strict-pnpm-app',
            private: true,
            dependencies: {
              '@modern-js/runtime': 'workspace:*',
              react: '^19.3.1',
              'react-dom': '^19.3.1',
              'react-server-dom-rspack': '0.1.0',
            },
          },
          null,
          2,
        ),
      );

      // Mirror `tests/integration/rsc-ssr-routes` strict pnpm layout:
      // NO `@modern-js/render` and NO `@module-federation/bridge-react` in app/node_modules!
      linkDep('@modern-js/runtime', runtimeDir);
      linkDep('@modern-js/plugin-module-federation', pkgDir);
      for (const dep of [
        'react',
        'react-dom',
        'react-server-dom-rspack',
        '@swc/helpers',
      ]) {
        linkDep(dep, findPkgDir(dep, searchRoots));
      }

      expect(
        fs.existsSync(path.join(tmpDir, 'node_modules', '@modern-js/render')),
      ).toBe(false);
      expect(
        fs.existsSync(
          path.join(tmpDir, 'node_modules', '@module-federation/bridge-react'),
        ),
      ).toBe(false);

      const srcDir = path.join(tmpDir, 'src');
      fs.mkdirSync(srcDir, { recursive: true });
      fs.writeFileSync(
        path.join(srcDir, 'Card.tsx'),
        `import React from 'react';
export default function Card({ title = 'Hello' }: { title?: string }) {
  return <article>{title}</article>;
}\n`,
        'utf8',
      );
      fs.writeFileSync(
        path.join(srcDir, 'index.tsx'),
        `export default function App() { return null; }\n`,
        'utf8',
      );

      const modernConfig: any = {
        server: { ssr: false, rsc: true },
        deploy: { worker: { ssr: true } },
        output: { minify: false },
        moduleFederation: {
          config: {
            name: 'rsc_pnpm_iso',
            filename: 'remoteEntry.js',
            dts: false,
            exposes: { './Card': './src/Card.tsx' },
          },
          serviceProvider: { origin: 'https://iso.example' },
        },
      };
      const appContext = {
        appDirectory: tmpDir,
        distDirectory: path.join(tmpDir, 'dist'),
        internalDirectory: path.join(tmpDir, 'node_modules', '.modern-js'),
        metaName: 'modern-js',
      };

      const chainHooks: Array<(chain: any, utils: any) => void> = [];
      const collectedBuilderPlugins: any[] = [];
      const afterBuildHooks: Array<() => Promise<void> | void> = [];
      await builtinModuleFederationPlugin().setup!({
        getConfig: () => modernConfig,
        getAppContext: () => appContext,
        config: (cb: () => any) => {
          const cfg = cb();
          if (cfg?.builderPlugins) {
            collectedBuilderPlugins.push(...cfg.builderPlugins);
          }
        },
        modifyBundlerChain: (cb: any) => chainHooks.push(cb),
        _internalRuntimePlugins: rs.fn(),
        _internalServerPlugins: rs.fn(),
        onAfterBuild: (cb: any) => afterBuildHooks.push(cb),
        onDevCompileDone: rs.fn(),
        addWatchFiles: rs.fn(),
        isPluginExists: () => false,
      } as any);

      const generatedEntries = fs
        .readdirSync(appContext.internalDirectory)
        .filter(name => name.startsWith('mf-rsc-entry-'));
      expect(generatedEntries.length).toBe(1);
      const entryCode = fs.readFileSync(
        path.join(appContext.internalDirectory, generatedEntries[0]),
        'utf8',
      );
      expect(entryCode).toContain('@modern-js/runtime/rsc/server');
      expect(entryCode).not.toContain("'@modern-js/render/rsc'");

      const builder = await createBuilder({
        cwd: tmpDir,
        internalDirectory: appContext.internalDirectory,
        config: {
          mode: 'production',
          server: { rsc: true },
          output: { minify: false },
          environments: {
            client: {
              source: { entry: { index: path.join(srcDir, 'index.tsx') } },
              output: { target: 'web' },
            },
            [SERVICE_WORKER_ENVIRONMENT_NAME]: {
              source: { entry: { index: path.join(srcDir, 'index.tsx') } },
              output: {
                target: 'web-worker',
                distPath: { root: 'dist/worker' },
              },
            },
          },
        },
      });
      builder.addPlugins([
        {
          name: 'test:mf-chain-bridge',
          setup(api: any) {
            api.modifyBundlerChain((chain: any, utils: any) => {
              for (const hook of chainHooks) hook(chain, utils);
            });
          },
        },
        ...collectedBuilderPlugins,
      ]);

      await builder.build();
      for (const afterHook of afterBuildHooks) {
        await afterHook();
      }

      expect(
        fs.existsSync(path.join(tmpDir, 'dist/worker/mf-service-provider.js')),
      ).toBe(true);
      expect(fs.existsSync(path.join(tmpDir, 'dist/remoteEntry.js'))).toBe(
        true,
      );
    } finally {
      process.env.NODE_ENV = prevNodeEnv;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("autoShared keeps bare 'react-dom' when 'react-dom/' prefix is configured (skipping only 'react-dom/client') and respects explicit bare 'react-dom' settings", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-auto-shared-prefix-'));
    try {
      fs.writeFileSync(
        path.join(tmpDir, 'package.json'),
        JSON.stringify({
          name: 'prefix-shared-app',
          dependencies: {
            react: '^19.3.1',
            'react-dom': '^19.3.1',
          },
        }),
        'utf8',
      );

      // Case A: `'react-dom/'` configured without bare `'react-dom'` -> skips `'react-dom/client'`, fills bare `'react-dom'` with `singleton: true`
      const prefixState: any = {
        originPluginOptions: {
          autoShared: true,
          config: {
            name: 'prefix_host',
            shared: {
              'react-dom/': { singleton: true },
            },
          },
        },
        userConfig: {},
        assetResources: {},
        assetFileNames: {},
        distOutputDir: path.join(tmpDir, 'dist'),
      };

      await moduleFederationConfigPlugin(prefixState).setup!({
        getConfig: () => ({ server: { ssr: false } }),
        getAppContext: () => ({
          appDirectory: tmpDir,
          distDirectory: path.join(tmpDir, 'dist'),
          internalDirectory: path.join(tmpDir, '.modern-js'),
          metaName: 'modern-js',
        }),
        config: rs.fn(),
        modifyBundlerChain: rs.fn(),
        _internalServerPlugins: rs.fn(),
      } as any);

      expect(prefixState.csrConfig.shared).toEqual({
        'react-dom/': { singleton: true },
        react: { singleton: true, requiredVersion: '^19.3.1' },
        'react-dom': { singleton: true, requiredVersion: '^19.3.1' },
      });
      expect(prefixState.csrConfig.shared['react-dom/client']).toBeUndefined();

      // Case B: `'react-dom/'` AND explicit bare `'react-dom'` configured -> preserves user settings on bare `'react-dom'`
      const explicitBareState: any = {
        originPluginOptions: {
          autoShared: true,
          config: {
            name: 'explicit_bare_host',
            shared: {
              'react-dom/': { singleton: true },
              'react-dom': { singleton: false, eager: true },
            },
          },
        },
        userConfig: {},
        assetResources: {},
        assetFileNames: {},
        distOutputDir: path.join(tmpDir, 'dist'),
      };

      await moduleFederationConfigPlugin(explicitBareState).setup!({
        getConfig: () => ({ server: { ssr: false } }),
        getAppContext: () => ({
          appDirectory: tmpDir,
          distDirectory: path.join(tmpDir, 'dist'),
          internalDirectory: path.join(tmpDir, '.modern-js-explicit'),
          metaName: 'modern-js',
        }),
        config: rs.fn(),
        modifyBundlerChain: rs.fn(),
        _internalServerPlugins: rs.fn(),
      } as any);

      expect(explicitBareState.csrConfig.shared).toEqual({
        'react-dom/': { singleton: true },
        react: { singleton: true, requiredVersion: '^19.3.1' },
        'react-dom': {
          singleton: false,
          eager: true,
          requiredVersion: '^19.3.1',
        },
      });
      expect(
        explicitBareState.csrConfig.shared['react-dom/client'],
      ).toBeUndefined();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('resolves pnpm catalog: declarations first, falls back to ^<installedVersion> for React & React DOM without autoShared, and rejects older minor 19.2.8', async () => {
    const { satisfy } = require('@module-federation/runtime-tools/runtime') as {
      satisfy: (version: string, range: string) => boolean;
    };
    const wsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-pnpm-catalog-'));
    try {
      // 1. Workspace with pnpm-workspace.yaml default + named catalogs (without autoShared)
      fs.writeFileSync(
        path.join(wsRoot, 'pnpm-workspace.yaml'),
        [
          'packages:',
          '  - apps/*',
          'catalog:',
          '  react: ^19.3.0',
          'catalogs:',
          '  ui:',
          '    react-dom: ~19.3.1',
          '',
        ].join('\n'),
        'utf8',
      );
      const catalogApp = path.join(wsRoot, 'apps', 'remote-a');
      fs.mkdirSync(path.join(catalogApp, 'node_modules', 'react'), {
        recursive: true,
      });
      fs.mkdirSync(path.join(catalogApp, 'node_modules', 'react-dom'), {
        recursive: true,
      });
      fs.writeFileSync(
        path.join(catalogApp, 'node_modules', 'react', 'package.json'),
        JSON.stringify({ name: 'react', version: '19.3.1' }),
        'utf8',
      );
      fs.writeFileSync(
        path.join(catalogApp, 'node_modules', 'react-dom', 'package.json'),
        JSON.stringify({ name: 'react-dom', version: '19.3.1' }),
        'utf8',
      );
      fs.writeFileSync(
        path.join(catalogApp, 'package.json'),
        JSON.stringify({
          name: 'remote-a',
          dependencies: {
            react: 'catalog:',
            'react-dom': 'catalog:ui',
          },
        }),
        'utf8',
      );

      const catalogState: any = {
        originPluginOptions: {
          config: {
            name: 'remote_a',
            shared: {
              react: { singleton: true, strictVersion: true },
              'react-dom': { singleton: true, strictVersion: true },
            },
          },
        },
        userConfig: {},
        assetResources: {},
        assetFileNames: {},
        distOutputDir: path.join(catalogApp, 'dist'),
      };

      await moduleFederationConfigPlugin(catalogState).setup!({
        getConfig: () => ({ server: { ssr: false } }),
        getAppContext: () => ({
          appDirectory: catalogApp,
          distDirectory: path.join(catalogApp, 'dist'),
          internalDirectory: path.join(catalogApp, '.modern-js'),
          metaName: 'modern-js',
        }),
        config: rs.fn(),
        modifyBundlerChain: rs.fn(),
        _internalServerPlugins: rs.fn(),
      } as any);

      expect(catalogState.csrConfig.shared).toEqual({
        react: {
          singleton: true,
          strictVersion: true,
          requiredVersion: '^19.3.0',
        },
        'react-dom': {
          singleton: true,
          strictVersion: true,
          requiredVersion: '~19.3.1',
        },
      });
      expect(satisfy('19.2.8', catalogState.csrConfig.shared.react.requiredVersion)).toBe(false);
      expect(satisfy('19.2.8', catalogState.csrConfig.shared['react-dom'].requiredVersion)).toBe(false);

      // 2. Fallback when catalog definition is unavailable -> uses installed 19.3.1 as lower bound (^19.3.1), rejecting 19.2.8
      const standaloneDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'mf-catalog-fallback-'),
      );
      try {
        fs.mkdirSync(path.join(standaloneDir, 'node_modules', 'react'), {
          recursive: true,
        });
        fs.mkdirSync(path.join(standaloneDir, 'node_modules', 'react-dom'), {
          recursive: true,
        });
        fs.writeFileSync(
          path.join(standaloneDir, 'node_modules', 'react', 'package.json'),
          JSON.stringify({ name: 'react', version: '19.3.1' }),
          'utf8',
        );
        fs.writeFileSync(
          path.join(standaloneDir, 'node_modules', 'react-dom', 'package.json'),
          JSON.stringify({ name: 'react-dom', version: '19.3.1' }),
          'utf8',
        );
        fs.writeFileSync(
          path.join(standaloneDir, 'package.json'),
          JSON.stringify({
            name: 'remote-fallback',
            dependencies: {
              react: 'catalog:',
              'react-dom': 'catalog:',
            },
          }),
          'utf8',
        );

        const fallbackState: any = {
          originPluginOptions: {
            config: {
              name: 'remote_fallback',
              shared: {
                react: { singleton: true, strictVersion: true },
                'react-dom': { singleton: true, strictVersion: true },
              },
            },
          },
          userConfig: {},
          assetResources: {},
          assetFileNames: {},
          distOutputDir: path.join(standaloneDir, 'dist'),
        };

        await moduleFederationConfigPlugin(fallbackState).setup!({
          getConfig: () => ({ server: { ssr: false } }),
          getAppContext: () => ({
            appDirectory: standaloneDir,
            distDirectory: path.join(standaloneDir, 'dist'),
            internalDirectory: path.join(standaloneDir, '.modern-js'),
            metaName: 'modern-js',
          }),
          config: rs.fn(),
          modifyBundlerChain: rs.fn(),
          _internalServerPlugins: rs.fn(),
        } as any);

        expect(fallbackState.csrConfig.shared).toEqual({
          react: {
            singleton: true,
            strictVersion: true,
            requiredVersion: '^19.3.1',
          },
          'react-dom': {
            singleton: true,
            strictVersion: true,
            requiredVersion: '^19.3.1',
          },
        });
        expect(
          satisfy('19.2.8', fallbackState.csrConfig.shared.react.requiredVersion),
        ).toBe(false);
        expect(
          satisfy(
            '19.2.8',
            fallbackState.csrConfig.shared['react-dom'].requiredVersion,
          ),
        ).toBe(false);
        expect(
          satisfy('19.3.1', fallbackState.csrConfig.shared.react.requiredVersion),
        ).toBe(true);
        expect(
          satisfy('19.4.0', fallbackState.csrConfig.shared.react.requiredVersion),
        ).toBe(true);
      } finally {
        fs.rmSync(standaloneDir, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(wsRoot, { recursive: true, force: true });
    }
  });
});
