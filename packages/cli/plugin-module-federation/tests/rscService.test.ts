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

function makeMockChain(
  target: string,
  addedPlugins?: Array<{ name: string; args: unknown[] }>,
) {
  const outputValues = new Map<string, unknown>();
  return {
    outputValues,
    chain: {
      get: (key: string) => (key === 'target' ? target : undefined),
      target: rs.fn(),
      externals: rs.fn(),
      watchOptions: rs.fn(),
      ignoreWarnings: rs.fn(),
      plugin: (name: string) => ({
        use: (_Plugin: unknown, args: unknown[] = []) => {
          addedPlugins?.push({ name, args });
        },
      }),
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
    },
  };
}

const collectStream = async (stream: ReadableStream<any>) => {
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

describe('RSC Service App dual-sided compilation & WinterTC runtime', () => {
  it('generates zero-server-code type-checked client shell, Layers.ssr -> server-entry wrapper, preload/subpath preservation, and RSC shared boundaries', async () => {
    const ts = require('typescript') as typeof import('typescript');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-rsc-service-'));
    try {
      const srcDir = path.join(tmpDir, 'src');
      fs.mkdirSync(srcDir, { recursive: true });
      const reactDir = path.join(tmpDir, 'node_modules', 'react');
      fs.mkdirSync(reactDir, { recursive: true });
      fs.mkdirSync(
        path.join(tmpDir, 'node_modules', '@module-federation', 'bridge-react'),
        { recursive: true },
      );
      fs.mkdirSync(path.join(tmpDir, 'node_modules', '@modern-js', 'runtime'), {
        recursive: true,
      });
      fs.writeFileSync(
        path.join(tmpDir, 'package.json'),
        JSON.stringify({
          name: 'product-list-rsc-unit',
          dependencies: { react: '^19.3.1' },
        }),
      );
      fs.writeFileSync(
        path.join(reactDir, 'package.json'),
        JSON.stringify({
          name: 'react',
          version: '19.3.1',
          exports: {
            '.': {
              'react-server': './react.react-server.js',
              default: './index.js',
            },
          },
        }),
      );
      fs.writeFileSync(path.join(reactDir, 'index.js'), 'module.exports = {};');
      fs.writeFileSync(
        path.join(srcDir, 'ProductList.tsx'),
        `import React from 'react';
const secret = 'SERVER_ONLY_SECRET_DB_TOKEN';
function Inner(props: { category: string; count?: number }) {
  return <section>{secret}:{props.category}</section>;
}
export default React.memo(Inner);\n`,
        'utf8',
      );
      fs.writeFileSync(path.join(srcDir, 'init.ts'), 'export const ok = 1;\n');
      fs.writeFileSync(path.join(srcDir, 'Tools.ts'), 'export const t = 1;\n');

      const state: any = {
        originPluginOptions: {
          config: {
            name: 'product_list_rsc',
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
                name: 'subpath',
                layer: 'catalog',
              },
              './Tools': {
                import: ['./src/init.ts', './src/Tools.ts'],
                name: 'tools_chunk',
                isService: false,
              },
            },
            shared: {
              react: {
                import: 'react',
                packageName: 'react',
                singleton: true,
              },
              'react-dom/client': { singleton: true },
              'react-server-dom-rspack': { singleton: true },
              'react-server-dom-rspack/client.browser': { singleton: true },
            },
          },
          service: { origin: 'https://product-list.workers.dev' },
        },
        userConfig: {},
        assetResources: {},
        assetFileNames: {},
        distOutputDir: path.join(tmpDir, 'dist'),
      };

      const chainCallbacks: Array<
        (
          chain: ReturnType<typeof makeMockChain>['chain'],
          utils?: { rspack: { rspackVersion: string } },
        ) => void
      > = [];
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
        modifyBundlerChain: (cb: (typeof chainCallbacks)[number]) =>
          chainCallbacks.push(cb),
        _internalServerPlugins: rs.fn(),
      } as any);

      // 1. Client shell has 0 server bytes, preserves #Subpath type import, and passes strict tsc
      const csrExposePath = state.csrConfig.exposes['./ProductList'];
      const csrSource = fs.readFileSync(csrExposePath, 'utf8');
      expect(csrSource).toContain('@module-federation/bridge-react/rsc-client');
      expect(csrSource).toContain('isService: true');
      expect(csrSource).not.toMatch(/^import\s+(?!type\b).*ProductList/m);
      expect(csrSource).not.toContain('SERVER_ONLY_SECRET_DB_TOKEN');
      for (const config of [state.csrConfig, state.ssrConfig]) {
        expect(config.exposes['./SubpathImport']).toMatchObject({
          name: 'subpath',
          layer: 'catalog',
        });
      }
      expect(
        fs.readFileSync(
          state.csrConfig.exposes['./SubpathImport'].import,
          'utf8',
        ),
      ).toContain('import type * as TargetModule from "#Product";');
      expect(state.csrConfig.exposes['./Tools']).toEqual({
        import: ['./src/init.ts', './src/Tools.ts'],
        name: 'tools_chunk',
      });

      const reactTypesDir = path.dirname(
        require.resolve('@types/react/package.json', {
          paths: [process.cwd()],
        }),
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
      const program = ts.createProgram([csrExposePath], {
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
      });
      expect(
        ts.getPreEmitDiagnostics(program, program.getSourceFile(csrExposePath)),
      ).toEqual([]);

      // 2. Server wrapper & 'use server-entry' module
      const ssrExposePath = state.ssrConfig.exposes['./ProductList'];
      const ssrSource = fs.readFileSync(ssrExposePath, 'utf8');
      expect(ssrSource).toContain('@module-federation/bridge-react/rsc-server');
      expect(ssrSource).toContain('https://product-list.workers.dev/');
      expect(ssrSource).toContain('const CONTAINER_NAME = "product_list_rsc"');
      expect(ssrSource).toContain('resolveRscEntryCssFiles');
      const entryRel = ssrSource.match(/from\s+"(\.\/mf-rsc-entry-[^"]+)"/)![1];
      const entrySource = fs.readFileSync(
        path.join(path.dirname(ssrExposePath), `${entryRel}.tsx`),
        'utf8',
      );
      expect(entrySource.startsWith("'use server-entry';")).toBe(true);
      expect(entrySource).toContain('import "core-js/stable";');
      expect(entrySource).toMatch(/import ".*\/src\/init\.ts\?target=rsc";/);
      expect(entrySource).toMatch(/ProductList\.tsx\?rsc"/);

      // 3. Shared boundaries: sanitized immediately during setup() (before modifyBundlerChain).
      // ./Tools has `isService: false`, so Node SSR enables SSR-layer React sharing,
      // while ./SubpathImport has `isService: true` so its `layer: 'catalog'` is NOT collected
      // into extraSsrIssuerLayers; Worker builds always keep React local.
      expect(state.csrConfig.shared['react-server-dom-rspack']).toBeUndefined();
      expect(state.csrConfig.shared.react.import).toBe('react');
      expect(state.csrConfig.shared['react-dom'].import).toBeUndefined();
      expect(state.csrConfig.shared['react-dom'].packageName).toBeUndefined();
      expect(state.csrConfig.shared['react-dom'].singleton).toBe(true);
      expect(Array.isArray(state.ssrConfig.shared)).toBe(false);
      expect(state.ssrConfig.shared['react-server-dom-rspack']).toBeUndefined();
      expect(state.ssrConfig.shared['react-dom/client']).toBeUndefined();
      expect(state.ssrConfig.shared.react).toMatchObject({
        issuerLayer: 'server-side-rendering',
        singleton: true,
        import: fs.realpathSync(path.join(reactDir, 'index.js')),
        version: '19.3.1',
      });
      expect(
        state.workerConfig.shared['react-server-dom-rspack'],
      ).toBeUndefined();
      expect(state.workerConfig.shared['react-dom/client']).toBeUndefined();
      expect(state.workerConfig.shared.react).toBeUndefined();
      // Passing an older Rspack version in modifyBundlerChain downgrades SSR React to local
      chainCallbacks[0](makeMockChain('node').chain, {
        rspack: { rspackVersion: '2.3.4-canary-24cae013-20261120083057' },
      });
      expect(state.ssrConfig.shared['react-server-dom-rspack']).toBeUndefined();
      expect(state.ssrConfig.shared.react).toBeUndefined();

      // 4. Chain wiring
      const added: Array<{ name: string; args: unknown[] }> = [];
      chainCallbacks[0](makeMockChain('web', added).chain);
      expect(added.map(p => p.name)).toContain(
        'modern-mf-rsc-container-runtime',
      );
      chainCallbacks[0](makeMockChain('web-worker').chain, {
        rspack: { rspackVersion: '2.4.0-beta.0' },
      });
      expect(state.workerConfig.shared.react).toBeUndefined();
      expect(state.workerConfig.shared['react-dom/client']).toBeUndefined();
      expect(state.csrConfig.shared.react.issuerLayer).toBeUndefined();
      expect(fs.readFileSync(state.edgeServiceEntryPath, 'utf8')).toContain(
        'mf-rsc-server-',
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('serves RSC html+flight, flight-only refresh, cache hits, and Producer assetPrefix through createStaticBridgeServiceProvider', async () => {
    const encoder = new TextEncoder();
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
      decodeRscStream: stream =>
        new Response(stream)
          .json()
          .then(data => React.createElement('article', null, data.title)),
      async renderHtmlStream(element, info) {
        htmlRenderCount();
        return {
          stream: await renderToReadableStream(element, {
            identifierPrefix: info.identifierPrefix,
            signal: info.signal,
          }),
        };
      },
      stylesheets: ['https://rsc-edge.example/static/css/product.css'],
    });

    const serviceProvider = createStaticBridgeServiceProvider({
      manifest: {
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
      } as any,
      providers: { './ProductList': rscProvider },
      cache: { maxAgeMs: 60_000 },
    });

    const cacheStatuses: string[] = [];
    const customFetch: typeof fetch = async (input, init) => {
      const response = await serviceProvider.fetch(new Request(input, init));
      cacheStatuses.push(response.headers.get('x-mf-bridge-cache') || '');
      return response;
    };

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
    const fullMsgs = await collectStream(full.messages);
    expect(
      fullMsgs.some(m => m.type === 'html' && m.html.includes('Item:books')),
    ).toBe(true);
    expect(fullMsgs.some(m => m.type === 'flight')).toBe(true);
    expect(observedPrefixes).toEqual(['https://rsc-edge.example/']);
    expect(htmlRenderCount).toHaveBeenCalledTimes(1);

    const reqFlight = () =>
      fetchBridgeService(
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
    const flightMsgs = await collectStream((await reqFlight()).messages);
    expect(flightMsgs.some(m => m.type === 'html')).toBe(false);
    expect(htmlRenderCount).toHaveBeenCalledTimes(1);
    const cachedMsgs = await collectStream((await reqFlight()).messages);
    expect(cacheStatuses).toEqual(['miss', 'miss', 'hit']);
    expect(cachedMsgs).toEqual(flightMsgs);
  });

  it('auto-injects paired react/react-dom on pure RSC Host and guards against container entry name collisions', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-rsc-host-'));
    try {
      fs.writeFileSync(
        path.join(tmpDir, 'package.json'),
        JSON.stringify({
          name: 'pure-rsc-host',
          dependencies: { react: '^19.3.1', 'react-dom': '^19.3.1' },
        }),
      );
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

      hostState.ssrConfig.name = 'custom_ssr_host';
      hostState.workerConfig.name = 'different_worker_name';
      const pluginUseCalls: Array<{ name: string; args: unknown[] }> = [];
      const { chain } = makeMockChain('node', pluginUseCalls);
      for (const cb of hostChainCallbacks) {
        cb(chain, {
          target: 'node',
          CHAIN_ID: {},
          rspack: { rspackVersion: '2.4.0' },
        });
      }
      expect(hostState.ssrConfig.shared?.react).toBeUndefined();
      expect(
        pluginUseCalls.find(c => c.name === 'modern-mf-rsc-server-runtime-init')
          ?.args,
      ).toEqual(['custom_ssr_host']);

      const registeredBuilderPlugins: any[] = [];
      await moduleFederationSSRPlugin({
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
      } as any).setup!({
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
          if (res?.builderPlugins)
            registeredBuilderPlugins.push(...res.builderPlugins);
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
      expect(() =>
        modifyRspackFn!(
          {
            entry: { main: { import: ['/app/src/routes/page.tsx'] } },
            output: {},
          },
          { target: 'web-worker', environment: { name: 'workerSSR' } },
        ),
      ).toThrow(/collides with an existing application entry/i);

      const nodeCfg = modifyRspackFn!(
        {
          entry: { main: { import: ['/app/src/routes/page.tsx'] } },
          output: {},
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

  it('uses static ESM export analysis so non-factory components wrap as RSC Service while manual Bridge providers skip wrapping', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-rsc-ast-'));
    try {
      const srcDir = path.join(tmpDir, 'src');
      fs.mkdirSync(srcDir, { recursive: true });
      fs.writeFileSync(
        path.join(tmpDir, 'package.json'),
        JSON.stringify({
          name: 'ast-rsc-test',
          imports: { '#ManualSubpath': './src/ManualProvider.ts' },
        }),
      );
      fs.writeFileSync(
        path.join(tmpDir, 'tsconfig.json'),
        JSON.stringify({
          compilerOptions: { baseUrl: '.', paths: { '@/*': ['./src/*'] } },
        }),
      );

      const files: Record<string, string> = {
        'TypeOnlyImport.tsx': `import type { createBridgeRscServerComponent } from '@module-federation/bridge-react/rsc-server';
export default function TypeOnlyImport() { return <section>ok</section>; }\n`,
        'StringLiteralComp.tsx': `export default function StringLiteralComp() { return 'import { createBridgeRscServerComponent } from "@module-federation/bridge-react/rsc-server"'; }\n`,
        'LocalHocComp.tsx': `const withHoc = (C: any) => C; export default withHoc(function Comp() { return <div />; });\n`,
        'ManualProvider.ts': `import { createBridgeRscServerComponent as createProvider } from '@module-federation/bridge-react/rsc-server';
const provider = (createProvider({ isService: true } as any) as unknown);
export { provider as default };\n`,
        'ReExportedProvider.ts': `export { default } from './ManualProvider';\n`,
        'factory.ts': `export { createBridgeRscServerComponent as make } from '@module-federation/bridge-react/rsc-server';\n`,
        'FromReExportedFactory.ts': `import { make } from './factory'; export default make({ isService: true } as any);\n`,
        'NamespaceProvider.ts': `import * as Bridge from '@module-federation/bridge-react/server';
export default Bridge.createBridgeComponent({ rootComponent: () => null });\n`,
        'RuntimeMfServerProvider.ts': `import { createModernBridgeComponent } from '@modern-js/runtime/internal/mf/provider/server';
export default createModernBridgeComponent({ rootComponent: () => null });\n`,
      };
      for (const [name, content] of Object.entries(files)) {
        fs.writeFileSync(path.join(srcDir, name), content);
      }

      const state: any = {
        originPluginOptions: {
          config: {
            name: 'ast_rsc',
            exposes: {
              './TypeOnly': './src/TypeOnlyImport.tsx',
              './StrLit': './src/StringLiteralComp.tsx',
              './Hoc': './src/LocalHocComp.tsx',
              './Manual': {
                import: './src/ManualProvider.ts',
                isService: true,
                layer: 'catalog',
              },
              './ReExport': {
                import: './src/ReExportedProvider.ts',
                isService: true,
              },
              './ReExportFactory': {
                import: './src/FromReExportedFactory.ts',
                isService: true,
              },
              './NamespaceManual': {
                import: './src/NamespaceProvider.ts',
                isService: true,
              },
              './RuntimeMfManual': {
                import: './src/RuntimeMfServerProvider.ts',
                isService: true,
              },
              './SubpathManual': { import: '#ManualSubpath', isService: true },
              './AliasManual': { import: '@/ManualProvider', isService: true },
            },
            shared: {
              react: { singleton: true },
              'react-dom': { singleton: true },
            },
          },
          service: { origin: 'https://ast.example.com' },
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

      expect(state.rscServiceExposeKeys).toEqual([
        './TypeOnly',
        './StrLit',
        './Hoc',
      ]);
      expect(state.csrConfig.exposes['./Manual']).toEqual({
        import: './src/ManualProvider.ts',
        layer: 'catalog',
      });
      // All exposes are Service Apps (auto-wrapped or manual Bridge providers),
      // so Node SSR and Edge Worker keep react/react-dom local.
      expect(state.ssrConfig.shared?.react).toBeUndefined();
      expect(state.ssrConfig.shared?.['react-dom']).toBeUndefined();
      expect(state.workerConfig.shared?.react).toBeUndefined();
      expect(state.workerConfig.shared?.['react-dom']).toBeUndefined();
      expect(state.csrConfig.exposes['./ReExport']).toEqual({
        import: './src/ReExportedProvider.ts',
      });
      expect(state.csrConfig.exposes['./ReExportFactory']).toEqual({
        import: './src/FromReExportedFactory.ts',
      });
      expect(state.csrConfig.exposes['./NamespaceManual']).toEqual({
        import: './src/NamespaceProvider.ts',
      });
      expect(state.csrConfig.exposes['./RuntimeMfManual']).toEqual({
        import: './src/RuntimeMfServerProvider.ts',
      });
      expect(state.csrConfig.exposes['./SubpathManual']).toEqual({
        import: '#ManualSubpath',
      });
      expect(state.csrConfig.exposes['./AliasManual']).toEqual({
        import: '@/ManualProvider',
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('shares SSR React across RSC and non-RSC builds without react-server provider pollution, preserving Node import:false and custom expose layer boundaries', async () => {
    const { rspack } = await import('@rsbuild/core');
    const { ModuleFederationPlugin } =
      await import('@module-federation/enhanced/rspack');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-rsc-sharing-'));
    const ssr = 'server-side-rendering';
    const rsc = 'react-server-components';
    const rscCommon = 'rsc-common';
    try {
      fs.symlinkSync(
        path.resolve(__dirname, '../node_modules'),
        path.join(dir, 'node_modules'),
        'junction',
      );
      fs.writeFileSync(
        path.join(dir, 'package.json'),
        JSON.stringify({
          name: 'rsc-sharing',
          dependencies: { react: '^19', 'react-dom': '^19' },
        }),
      );
      fs.writeFileSync(
        path.join(dir, 'host.js'),
        `module.exports = async () => {
          await __webpack_init_sharing__('default');
          const refs = await import('./refs.js');
          return { refs: refs.default, scope: __webpack_share_scopes__.default };
        };`,
      );
      fs.writeFileSync(
        path.join(dir, 'refs.js'),
        `const React = require('react');
        module.exports = {
          React, ReactDOM: require('react-dom'),
          render: require('react-dom/server').renderToString,
          Counter() { return React.createElement('i', null, React.useState(17)[0]); },
        };`,
      );
      fs.writeFileSync(
        path.join(dir, 'rsc-only.js'),
        `const React = require('react');
        module.exports = {
          hasUseState: typeof React.useState === 'function',
          React,
          ReactDOM: require('react-dom'),
        };`,
      );
      fs.writeFileSync(
        path.join(dir, 'layer-probe.js'),
        `const React = require('react');
        module.exports = {
          hasUseState: typeof React.useState === 'function',
          React,
        };`,
      );

      const compileContainer = async (opts: {
        name: string;
        rscEnabled: boolean;
        autoShared?: boolean;
        shared?: any;
        entry?: any;
        exposes?: any;
        remotes?: any;
        serviceBrowser?: any;
        service?: any;
        modernConfig?: any;
      }) => {
        const outDir = path.join(dir, opts.name);
        let mfConfig: any;
        let pluginState: any;
        if (opts.rscEnabled) {
          const state: Parameters<typeof moduleFederationConfigPlugin>[0] = {
            distOutputDir: outDir,
            assetResources: {},
            assetFileNames: {},
            originPluginOptions: {
              autoShared: opts.autoShared,
              ...(opts.service ? { service: opts.service } : {}),
              ...(opts.serviceBrowser
                ? { serviceBrowser: opts.serviceBrowser }
                : {}),
              config: {
                name: opts.name,
                exposes: opts.exposes,
                remotes: opts.remotes,
                shared: opts.shared,
              },
            },
            userConfig: {},
          };
          const modifyBundlerChain = rs.fn();
          await moduleFederationConfigPlugin(state).setup!({
            getConfig: () =>
              opts.modernConfig ?? { server: { rsc: true, ssr: true } },
            getAppContext: () => ({
              appDirectory: dir,
              internalDirectory: path.join(dir, '.modern-js'),
              distDirectory: outDir,
              metaName: 'modern-js',
            }),
            config: rs.fn(),
            modifyBundlerChain,
            addWatchFiles: rs.fn(),
            isPluginExists: () => false,
            onAfterBuild: rs.fn(),
            onDevCompileDone: rs.fn(),
            _internalServerPlugins: rs.fn(),
            _internalRuntimePlugins: rs.fn(),
          });
          for (const [configure] of modifyBundlerChain.mock.calls) {
            configure(makeMockChain('node').chain, { rspack });
          }
          mfConfig = state.ssrConfig;
          pluginState = state;
        } else {
          mfConfig = {
            name: opts.name,
            shared: opts.shared,
          };
        }

        const stats = await new Promise<any>((resolve, reject) => {
          rspack(
            {
              mode: 'production',
              target: 'async-node',
              context: dir,
              entry: opts.entry ?? {},
              output: {
                path: outDir,
                uniqueName: opts.name,
                library: { type: 'commonjs-module' },
              },
              optimization: { minimize: false },
              module: opts.rscEnabled
                ? {
                    rules: [
                      {
                        issuerLayer: rsc,
                        resolve: { conditionNames: ['react-server', '...'] },
                      },
                    ],
                  }
                : undefined,
              plugins: [
                new ModuleFederationPlugin({
                  ...mfConfig,
                  filename: 'container.js',
                  library: { type: 'commonjs-module' },
                  exposes: opts.exposes,
                  dts: false,
                  dev: false,
                  manifest: false,
                }),
              ],
            },
            (error, s) => {
              if (error) reject(error);
              else if (s?.hasErrors())
                reject(new Error(s.toString({ all: false, errors: true })));
              else resolve(s);
            },
          );
        });
        const modules =
          stats.toJson({ all: false, modules: true }).modules || [];
        return {
          state: pluginState,
          provides: modules
            .filter((m: any) => m.moduleType === 'provide-module')
            .map((m: any) => m.identifier as string),
        };
      };

      // 0. Pure RSC Service App producer (server: { ssr: false, rsc: true } + serviceProvider)
      //    keeps react & react-dom local on both Node (ssrConfig) and Edge Worker (workerConfig),
      //    emitting 0 react/react-dom provide-modules even when a Service expose sets a custom layer.
      fs.writeFileSync(
        path.join(dir, 'ProductList.js'),
        `const React = require('react');
        module.exports = function ProductList() { return React.createElement('div', null, 'ok'); };`,
      );
      const pureServiceProducer = await compileContainer({
        name: 'pure_rsc_service_producer',
        rscEnabled: true,
        autoShared: true,
        modernConfig: {
          server: { ssr: false, rsc: true },
          deploy: { worker: { ssr: true } },
        },
        service: { origin: 'https://product.workers.dev' },
        exposes: {
          './ProductList': { import: './ProductList.js', layer: 'catalog' },
        },
      });
      expect(pureServiceProducer.state.ssrConfig.shared?.react).toBeUndefined();
      expect(
        pureServiceProducer.state.ssrConfig.shared?.['react-dom'],
      ).toBeUndefined();
      expect(
        pureServiceProducer.state.workerConfig.shared?.react,
      ).toBeUndefined();
      expect(
        pureServiceProducer.state.workerConfig.shared?.['react-dom'],
      ).toBeUndefined();
      expect(
        pureServiceProducer.provides.filter(
          (id: string) => id.includes('react@') || id.includes('react-dom@'),
        ),
      ).toEqual([]);

      // Pure HTTP services-only RSC Host (no mfConfig.remotes, no discovery) also stays local
      const servicesOnlyHost = await compileContainer({
        name: 'services_only_rsc_host',
        rscEnabled: true,
        autoShared: true,
        serviceBrowser: {
          'product/ProductList': { direct: true },
        },
        entry: { index: { import: './host.js', layer: ssr } },
      });
      expect(servicesOnlyHost.state.ssrConfig.shared?.react).toBeUndefined();
      expect(
        servicesOnlyHost.state.ssrConfig.shared?.['react-dom'],
      ).toBeUndefined();
      expect(
        servicesOnlyHost.provides.filter(
          (id: string) => id.includes('react@') || id.includes('react-dom@'),
        ),
      ).toEqual([]);

      // CSR + RSC Host (server: { rsc: true } with server.ssr omitted/undefined) + remotes + autoShared
      // keeps server React local because Node HTML SSR is not enabled.
      const csrOnlyRscHost = await compileContainer({
        name: 'csr_only_rsc_host',
        rscEnabled: true,
        autoShared: true,
        modernConfig: { server: { rsc: true } },
        remotes: {
          plain_ssr_remote:
            'plain_ssr_remote@http://localhost:3001/mf-manifest.json',
        },
        entry: { index: { import: './host.js', layer: ssr } },
      });
      expect(csrOnlyRscHost.state.ssrConfig.shared?.react).toBeUndefined();
      expect(
        csrOnlyRscHost.state.ssrConfig.shared?.['react-dom'],
      ).toBeUndefined();
      expect(
        csrOnlyRscHost.provides.filter(
          (id: string) => id.includes('react@') || id.includes('react-dom@'),
        ),
      ).toEqual([]);
      expect(csrOnlyRscHost.state.csrConfig.shared.react).toMatchObject({
        singleton: true,
      });
      expect(
        csrOnlyRscHost.state.csrConfig.shared.react.issuerLayer,
      ).toBeUndefined();
      expect(csrOnlyRscHost.state.csrConfig.shared['react-dom']).toMatchObject({
        singleton: true,
      });
      expect(
        csrOnlyRscHost.state.csrConfig.shared['react-dom'].issuerLayer,
      ).toBeUndefined();
      expect(
        csrOnlyRscHost.state.csrConfig.shared['react-dom/client'],
      ).toMatchObject({ singleton: true });
      expect(
        csrOnlyRscHost.state.csrConfig.shared['react-dom/client'].issuerLayer,
      ).toBeUndefined();

      // ssrByEntries and output.ssg are recognized as Node SSR bundles via isUseSSRBundle.
      for (const ssrVariant of [
        { server: { rsc: true, ssrByEntries: { main: true } } },
        { server: { rsc: true }, output: { ssg: true } },
      ]) {
        const variantState: any = {
          distOutputDir: path.join(dir, 'ssr_variant_host'),
          assetResources: {},
          assetFileNames: {},
          originPluginOptions: {
            autoShared: true,
            config: {
              name: 'ssr_variant_host',
              remotes: {
                plain_ssr_remote:
                  'plain_ssr_remote@http://localhost:3001/mf-manifest.json',
              },
            },
          },
          userConfig: {},
        };
        await moduleFederationConfigPlugin(variantState).setup!({
          getConfig: () => ssrVariant,
          getAppContext: () => ({
            appDirectory: dir,
            internalDirectory: path.join(dir, '.modern-js'),
            distDirectory: path.join(dir, 'ssr_variant_host'),
            metaName: 'modern-js',
          }),
          config: rs.fn(),
          modifyBundlerChain: rs.fn(),
          addWatchFiles: rs.fn(),
          isPluginExists: () => false,
          onAfterBuild: rs.fn(),
          onDevCompileDone: rs.fn(),
          _internalServerPlugins: rs.fn(),
          _internalRuntimePlugins: rs.fn(),
        } as any);
        expect(variantState.ssrConfig.shared?.react?.issuerLayer).toBe(ssr);
        expect(variantState.ssrConfig.shared?.['react-dom']?.issuerLayer).toBe(
          ssr,
        );
      }

      // 1. RSC remote that ONLY exposes `react-server-components` layer stays local:
      //    neither react-server nor redundant SSR react enters ProvideShared / shareScope.default.
      const rscOnlyStats = await compileContainer({
        name: 'rsc_only_remote',
        rscEnabled: true,
        autoShared: true,
        exposes: {
          './rsc': { import: './rsc-only.js', layer: rsc },
        },
      });
      expect(rscOnlyStats.state.ssrConfig.shared?.react).toBeUndefined();
      expect(
        rscOnlyStats.state.ssrConfig.shared?.['react-dom'],
      ).toBeUndefined();
      expect(
        rscOnlyStats.provides.filter(
          (id: string) =>
            id.includes('react-server') ||
            id.includes('react@') ||
            id.includes('react-dom@'),
        ),
      ).toEqual([]);

      // 2. Hybrid RSC remote with traditional non-Service SSR exposes (default SSR + custom `catalog`),
      //    consumer-only `import: false` on react-dom, and RSC / rsc-common probes
      const rscRemoteStats = await compileContainer({
        name: 'rsc_remote_identity',
        rscEnabled: true,
        shared: [
          { react: { issuerLayer: rsc } },
          { react: { issuerLayer: rscCommon } },
          { react: { singleton: true } },
          { 'react-dom': { singleton: true, import: false } },
        ],
        exposes: {
          './refs': { import: './refs.js', layer: ssr },
          './rsc': { import: './rsc-only.js', layer: rsc },
          './catalog': { import: './layer-probe.js', layer: 'catalog' },
          './common': { import: './layer-probe.js', layer: rscCommon },
        },
      });
      expect(
        rscRemoteStats.provides.some((id: string) =>
          id.includes('react-server'),
        ),
      ).toBe(false);
      // Node SSR preserved `import: false` for react-dom -> no react-dom provider emitted
      expect(
        rscRemoteStats.provides.some((id: string) => id.includes('react-dom@')),
      ).toBe(false);

      // 3. RSC hosts:
      //    (a) Node SSR Host with static `remotes` + `autoShared`
      //    (b) Dynamic-load Node SSR Host with no static `remotes`, opted in via explicit `issuerLayer`
      //    plus plain non-RSC SSR remotes sharing the default shareScope
      await compileContainer({
        name: 'rsc_host_identity',
        rscEnabled: true,
        autoShared: true,
        remotes: {
          plain_ssr_remote:
            'plain_ssr_remote@http://localhost:3001/mf-manifest.json',
        },
        entry: { index: { import: './host.js', layer: ssr } },
      });
      const explicitHostStats = await compileContainer({
        name: 'rsc_explicit_host_identity',
        rscEnabled: true,
        autoShared: true,
        shared: {
          react: { singleton: true, issuerLayer: ssr },
          'react-dom': { singleton: true, issuerLayer: ssr },
        },
        entry: { index: { import: './host.js', layer: ssr } },
      });
      expect(explicitHostStats.state.csrConfig.shared.react).toMatchObject({
        singleton: true,
      });
      expect(
        explicitHostStats.state.csrConfig.shared.react.issuerLayer,
      ).toBeUndefined();
      expect(
        explicitHostStats.state.csrConfig.shared.react.layer,
      ).toBeUndefined();
      expect(
        explicitHostStats.state.csrConfig.shared['react-dom'],
      ).toMatchObject({
        singleton: true,
      });
      expect(
        explicitHostStats.state.csrConfig.shared['react-dom'].issuerLayer,
      ).toBeUndefined();
      expect(
        explicitHostStats.state.csrConfig.shared['react-dom'].layer,
      ).toBeUndefined();
      expect(
        explicitHostStats.state.csrConfig.shared['react-dom/client'],
      ).toMatchObject({
        singleton: true,
      });
      expect(
        explicitHostStats.state.csrConfig.shared['react-dom/client']
          .issuerLayer,
      ).toBeUndefined();
      expect(explicitHostStats.state.ssrConfig.shared.react.issuerLayer).toBe(
        ssr,
      );
      expect(
        explicitHostStats.state.ssrConfig.shared['react-dom'].issuerLayer,
      ).toBe(ssr);

      // Dual-write array shared (unlayered client + explicit SSR issuerLayer) keeps client clean
      // and deduplicates SSR entries by (shareKey, issuerLayer).
      const dualWriteState: any = {
        distOutputDir: path.join(dir, 'dual_write_host'),
        assetResources: {},
        assetFileNames: {},
        originPluginOptions: {
          autoShared: true,
          config: {
            name: 'dual_write_host',
            remotes: {
              plain_ssr_remote:
                'plain_ssr_remote@http://localhost:3001/mf-manifest.json',
            },
            shared: [
              { react: { singleton: true } },
              {
                react: {
                  singleton: true,
                  strictVersion: true,
                  issuerLayer: ssr,
                },
              },
              { 'react-dom': { singleton: true } },
              {
                'react-dom': {
                  singleton: true,
                  strictVersion: true,
                  issuerLayer: ssr,
                },
              },
            ],
          },
        },
        userConfig: {},
      };
      await moduleFederationConfigPlugin(dualWriteState).setup!({
        getConfig: () => ({ server: { rsc: true, ssr: true } }),
        getAppContext: () => ({
          appDirectory: dir,
          internalDirectory: path.join(dir, '.modern-js'),
          distDirectory: path.join(dir, 'dual_write_host'),
          metaName: 'modern-js',
        }),
        config: rs.fn(),
        modifyBundlerChain: rs.fn(),
        addWatchFiles: rs.fn(),
        isPluginExists: () => false,
        onAfterBuild: rs.fn(),
        onDevCompileDone: rs.fn(),
        _internalServerPlugins: rs.fn(),
        _internalRuntimePlugins: rs.fn(),
      } as any);
      expect(dualWriteState.csrConfig.shared.react).toMatchObject({
        singleton: true,
      });
      expect(dualWriteState.csrConfig.shared.react.issuerLayer).toBeUndefined();
      expect(dualWriteState.csrConfig.shared['react-dom']).toMatchObject({
        singleton: true,
      });
      expect(
        dualWriteState.csrConfig.shared['react-dom'].issuerLayer,
      ).toBeUndefined();
      expect(dualWriteState.csrConfig.shared['react-dom/client']).toMatchObject(
        { singleton: true },
      );
      expect(
        dualWriteState.csrConfig.shared['react-dom/client'].issuerLayer,
      ).toBeUndefined();
      expect(Array.isArray(dualWriteState.ssrConfig.shared)).toBe(true);
      const ssrReactEntries = dualWriteState.ssrConfig.shared.filter(
        (item: any) => item && typeof item === 'object' && 'react' in item,
      );
      const ssrReactDomEntries = dualWriteState.ssrConfig.shared.filter(
        (item: any) => item && typeof item === 'object' && 'react-dom' in item,
      );
      expect(ssrReactEntries).toHaveLength(1);
      expect(ssrReactEntries[0].react).toMatchObject({
        singleton: true,
        strictVersion: true,
        issuerLayer: ssr,
      });
      expect(ssrReactDomEntries).toHaveLength(1);
      expect(ssrReactDomEntries[0]['react-dom']).toMatchObject({
        singleton: true,
        strictVersion: true,
        issuerLayer: ssr,
      });

      // Without autoShared, server-only issuerLayer entries are stripped cleanly from csrConfig
      // instead of emitting dead browser ProvideShared modules.
      const manualServerLayerState: any = {
        distOutputDir: path.join(dir, 'manual_server_layer'),
        assetResources: {},
        assetFileNames: {},
        originPluginOptions: {
          config: {
            name: 'manual_server_layer',
            shared: {
              react: { singleton: true, issuerLayer: ssr },
              'react-dom': { singleton: true, issuerLayer: ssr },
            },
          },
        },
        userConfig: {},
      };
      await moduleFederationConfigPlugin(manualServerLayerState).setup!({
        getConfig: () => ({ server: { rsc: true, ssr: true } }),
        getAppContext: () => ({
          appDirectory: dir,
          internalDirectory: path.join(dir, '.modern-js'),
          distDirectory: path.join(dir, 'manual_server_layer'),
          metaName: 'modern-js',
        }),
        config: rs.fn(),
        modifyBundlerChain: rs.fn(),
        addWatchFiles: rs.fn(),
        isPluginExists: () => false,
        onAfterBuild: rs.fn(),
        onDevCompileDone: rs.fn(),
        _internalServerPlugins: rs.fn(),
        _internalRuntimePlugins: rs.fn(),
      } as any);
      expect(manualServerLayerState.csrConfig.shared?.react).toBeUndefined();
      expect(
        manualServerLayerState.csrConfig.shared?.['react-dom'],
      ).toBeUndefined();
      expect(manualServerLayerState.ssrConfig.shared.react.issuerLayer).toBe(
        ssr,
      );
      expect(
        manualServerLayerState.ssrConfig.shared['react-dom'].issuerLayer,
      ).toBe(ssr);
      await compileContainer({
        name: 'plain_ssr_remote_reversed',
        rscEnabled: false,
        shared: {
          react: { singleton: true },
          'react-dom': { singleton: true },
        },
        exposes: {
          './refs': './refs.js',
        },
      });
      await compileContainer({
        name: 'plain_ssr_remote',
        rscEnabled: false,
        shared: {
          react: { singleton: true },
          'react-dom': { singleton: true },
        },
        exposes: {
          './refs': './refs.js',
        },
      });

      const load = createRequire(path.join(dir, 'package.json'));

      // Reversed load order: initialize the RSC-only remote FIRST into a fresh shareScope.
      // It stays local and injects neither react-server nor redundant SSR react into shareScope.
      const reversedScope: Record<string, any> = {};
      const rscOnlyContainer = await load('./rsc_only_remote/container.js');
      await rscOnlyContainer.init(reversedScope);
      expect(reversedScope.react).toBeUndefined();
      expect(reversedScope['react-dom']).toBeUndefined();
      const rscOnlyExposed = (await rscOnlyContainer.get('./rsc'))();
      expect(rscOnlyExposed.hasUseState).toBe(false);

      const plainSsrAfterRscOnly = await load(
        './plain_ssr_remote_reversed/container.js',
      );
      await plainSsrAfterRscOnly.init(reversedScope);
      const plainRefsReversed = (await plainSsrAfterRscOnly.get('./refs'))();
      expect(typeof plainRefsReversed.React.useState).toBe('function');
      expect(
        plainRefsReversed.render(
          plainRefsReversed.React.createElement(plainRefsReversed.Counter),
        ),
      ).toBe('<i>17</i>');

      // Normal host-first sharing across RSC host (with remotes), RSC remote (with import:false react-dom + custom layer), and plain non-RSC SSR remote
      const host = await load('./rsc_host_identity/index.js');
      const { refs, scope } = await host();
      const remote = await load('./rsc_remote_identity/container.js');
      await remote.init(scope);
      const exposed = (await remote.get('./refs'))();
      expect(exposed.React).toBe(refs.React);
      expect(exposed.ReactDOM).toBe(refs.ReactDOM);
      expect(refs.render(refs.React.createElement(exposed.Counter))).toBe(
        '<i>17</i>',
      );
      // RSC expose keeps local react-server export
      const remoteRsc = (await remote.get('./rsc'))();
      expect(remoteRsc.hasUseState).toBe(false);
      // Custom non-RSC expose layer shares the same SSR React singleton
      const remoteCatalog = (await remote.get('./catalog'))();
      expect(remoteCatalog.hasUseState).toBe(true);
      expect(remoteCatalog.React).toBe(refs.React);
      // rsc-common stays isolated from SSR React sharing
      const remoteCommon = (await remote.get('./common'))();
      expect(remoteCommon.React).not.toBe(refs.React);

      // Plain non-RSC SSR remote shares the exact same React/ReactDOM singletons with the RSC host
      const plainRemote = await load('./plain_ssr_remote/container.js');
      await plainRemote.init(scope);
      const plainRefs = (await plainRemote.get('./refs'))();
      expect(plainRefs.React).toBe(refs.React);
      expect(plainRefs.ReactDOM).toBe(refs.ReactDOM);

      // Explicit issuerLayer opt-in host (no static remotes) also shares React/ReactDOM singletons
      const explicitHost = await load('./rsc_explicit_host_identity/index.js');
      const { refs: explicitRefs, scope: explicitScope } = await explicitHost();
      delete load.cache[load.resolve('./plain_ssr_remote/container.js')];
      const plainRemoteForExplicit = await load(
        './plain_ssr_remote/container.js',
      );
      await plainRemoteForExplicit.init(explicitScope);
      const explicitPlainRefs = (await plainRemoteForExplicit.get('./refs'))();
      expect(explicitPlainRefs.React).toBe(explicitRefs.React);
      expect(explicitPlainRefs.ReactDOM).toBe(explicitRefs.ReactDOM);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('compiles a real Edge Worker RSC Service Producer in strict pnpm layout with 0 server bytes in browser bundles, 0 Node/eval in Worker bundle, and serves html+flight and flight streams', async () => {
    const repoRoot = path.resolve(__dirname, '../../../..');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-rsc-pnpm-build-'));
    const linkDep = (name: string, target: string) => {
      const dest = path.join(tmpDir, 'node_modules', name);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      if (!fs.existsSync(dest)) fs.symlinkSync(target, dest);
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
        JSON.stringify({
          name: 'rsc-strict-pnpm-producer',
          private: true,
          dependencies: {
            '@modern-js/runtime': 'workspace:*',
            react: '^19.3.1',
            'react-dom': '^19.3.1',
            'react-server-dom-rspack': '0.1.0',
          },
        }),
      );

      // Strict pnpm isolation: neither @modern-js/render nor @module-federation/bridge-react in app/node_modules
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
        path.join(srcDir, 'Counter.tsx'),
        `'use client';
import React, { useState } from 'react';
export const CLIENT_MARKER = 'CLIENT_INTERACTIVE_COUNTER_MARKER';
export function Counter({ initial = 0 }: { initial?: number }) {
  const [count, setCount] = useState(initial);
  return <button type="button" data-marker={CLIENT_MARKER} onClick={() => setCount(c => c + 1)}>Count:{count}</button>;
}\n`,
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
  if (typeof React.useState === 'function') throw new Error('Expected the react-server export');
  return (
    <section data-testid="real-rsc-product">
      <h2>Catalog:{category}</h2>
      <Counter initial={1} />
      <Suspense fallback={<span>Loading...</span>}><AsyncDetail category={category} /></Suspense>
    </section>
  );
}\n`,
      );
      fs.writeFileSync(
        path.join(srcDir, 'index.tsx'),
        `export default function App() { return null; }\n`,
      );

      const modernConfig: any = {
        server: { ssr: false, rsc: true },
        deploy: { worker: { ssr: true } },
        output: { minify: false, assetPrefix: 'https://rsc-real.example/' },
        moduleFederation: {
          config: {
            name: 'rsc_real_producer',
            filename: 'remoteEntry.js',
            dts: false,
            exposes: {
              './ProductList': {
                import: './src/ProductList.tsx',
                layer: 'catalog',
              },
              './Control': './src/index.tsx',
            },
            shared: {
              react: { singleton: true },
              'react-dom': { singleton: true },
              'react-server-dom-rspack': { singleton: true },
            },
          },
          service: {
            origin: 'https://rsc-real.example',
            forwardHeaders: ['Accept-Language', 'x-tt-env'],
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
      await builtinModuleFederationPlugin().setup!({
        getConfig: () => modernConfig,
        getAppContext: () => appContext,
        config: (cb: () => any) => {
          const cfg = cb();
          if (cfg?.builderPlugins)
            collectedBuilderPlugins.push(...cfg.builderPlugins);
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
      expect(
        fs.readFileSync(
          path.join(appContext.internalDirectory, generatedEntries[0]),
          'utf8',
        ),
      ).toContain('@modern-js/runtime/rsc/server');

      const builder = await createBuilder({
        cwd: tmpDir,
        bundlerType: 'rspack',
        internalDirectory: appContext.internalDirectory,
        config: {
          server: { rsc: true },
          output: { minify: false, assetPrefix: 'https://rsc-real.example/' },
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
      for (const hook of afterBuildHooks) await hook();

      const distDir = path.join(tmpDir, 'dist');
      const manifest = JSON.parse(
        fs.readFileSync(path.join(distDir, 'mf-manifest.json'), 'utf8'),
      );
      expect(manifest.metaData.serviceForwardHeaders).toEqual([
        'accept-language',
        'x-tt-env',
      ]);
      const findExpose = (key: string) =>
        manifest.exposes.find(
          (expose: { path: string }) => expose.path === key,
        );
      expect(findExpose('./ProductList')).toMatchObject({
        layer: 'catalog',
        render: 'bridge',
      });
      const control = findExpose('./Control');
      expect(control).toBeDefined();
      expect(control).not.toHaveProperty('layer');

      const browserJsFiles: string[] = [];
      const walkBrowserJs = (dir: string) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            if (entry.name !== 'worker' && entry.name !== 'bundles')
              walkBrowserJs(full);
          } else if (entry.name.endsWith('.js')) {
            browserJsFiles.push(full);
          }
        }
      };
      walkBrowserJs(distDir);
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

      const workerBundlePath = path.join(
        distDir,
        'worker',
        'mf-service-provider.js',
      );
      const workerCode = fs.readFileSync(workerBundlePath, 'utf8');
      expect(workerCode).not.toMatch(/['"]node:(?:fs|stream|crypto)['"]/);
      expect(workerCode).not.toMatch(/\bBuffer\.from\b|\bBuffer\.alloc\b/);
      expect(workerCode).not.toMatch(/\beval\s*\(/);

      const workerMod = createRequire(workerBundlePath)(workerBundlePath);
      const workerFetch: (req: Request) => Promise<Response> =
        workerMod.fetch || workerMod.default?.fetch;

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
      const fullMsgs = await collectStream(fullRes.messages);
      const htmlText = fullMsgs
        .filter(m => m.type === 'html')
        .map(m => m.html)
        .join('');
      expect(htmlText).toContain('Catalog:');
      expect(htmlText).toContain('Detail:');
      expect(fullMsgs.some(m => m.type === 'flight')).toBe(true);
      expect(fullMsgs.findIndex(m => m.type === 'ready')).toBeGreaterThan(
        fullMsgs.findIndex(m => m.type === 'html'),
      );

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
      const flightMsgs = await collectStream(flightRes.messages);
      expect(flightMsgs.some(m => m.type === 'html')).toBe(false);
      expect(
        flightMsgs
          .filter(m => m.type === 'flight')
          .map(m => m.data)
          .join(''),
      ).toContain('vinyl');
    } finally {
      process.env.NODE_ENV = prevNodeEnv;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 60_000);
});
