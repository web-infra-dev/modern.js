import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { mergeGlobalModuleInfo } from '@module-federation/sdk';
import { afterEach, describe, expect, it, rs } from '@rstest/core';
import type { InternalModernPluginOptions, PluginOptions } from '../types';
import { moduleFederationConfigPlugin } from './configPlugin';
import { writeEarlyDiscoveryAfterInit } from './discovery';
import { attachModernRouteDataAggregators } from './routeDataAggregators';
import { runEarlyServicePrefetch } from './servicePrefetchBootstrap';

const directories: string[] = [];
function createTempApp() {
  const dir = mkdtempSync(path.join(tmpdir(), 'modern-mf-early-prefetch-'));
  directories.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of directories.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function createFakeChain(target = 'web') {
  const outputMap = new Map<string, unknown>();
  return {
    get: (key: string) => {
      if (key === 'target') return target;
      return undefined;
    },
    output: {
      get: (k: string) => outputMap.get(k),
      set: (k: string, v: unknown) => outputMap.set(k, v),
      chunkLoadingGlobal: (v: string) => outputMap.set('chunkLoadingGlobal', v),
      uniqueName: (v: string) => outputMap.set('uniqueName', v),
      publicPath: (v: string) => outputMap.set('publicPath', v),
      chunkFilename: (v: string) => outputMap.set('chunkFilename', v),
    },
    optimization: {
      delete: rs.fn(),
      usedExports: rs.fn(),
      splitChunks: {
        entries: () => undefined,
      },
    },
    ignoreWarnings: rs.fn(),
    watchOptions: rs.fn(),
    plugin: rs.fn(() => ({ use: rs.fn() })),
  } as any;
}

async function runConfigPluginWebBuild(options: {
  pluginOptions: PluginOptions;
  modernConfig?: Record<string, unknown>;
  setupFiles?: (dir: string) => void;
}) {
  const dir = createTempApp();
  writeFileSync(
    path.join(dir, 'discovery.ts'),
    'export default async function load() { return { routes: [] }; }\n',
  );
  options.setupFiles?.(dir);

  const internalOptions: InternalModernPluginOptions = {
    originPluginOptions: options.pluginOptions,
    userConfig: options.pluginOptions,
    distOutputDir: '',
    assetFileNames: {},
    assetResources: {},
  };

  let bundlerChainHook: ((chain: any) => void) | undefined;

  const api = {
    getConfig: () => options.modernConfig || {},
    getAppContext: () => ({
      appDirectory: dir,
      distDirectory: path.join(dir, 'dist'),
      internalDirectory: path.join(dir, '.modern-js'),
      metaName: 'modern-js',
    }),
    addWatchFiles: rs.fn(),
    _internalRuntimePlugins: rs.fn(),
    _internalServerPlugins: rs.fn(),
    modifyBundlerChain: (fn: (chain: any) => void) => {
      bundlerChainHook = fn;
    },
    config: rs.fn(),
    onAfterBuild: rs.fn(),
    onDevCompileDone: rs.fn(),
    isPluginExists: () => false,
  } as any;

  const plugin = moduleFederationConfigPlugin(internalOptions);
  await plugin.setup!(api);
  bundlerChainHook?.(createFakeChain('web'));

  return { dir, csrConfig: internalOptions.csrConfig! };
}

describe('Modern.js MF CSR early prefetch & route data aggregators', () => {
  it('auto-enables csrConfig.earlyRuntime for CSR hosts with discovery enabled', async () => {
    const { csrConfig } = await runConfigPluginWebBuild({
      pluginOptions: {
        name: 'csr_host',
        config: { name: 'csr_host' },
        discovery: './discovery.ts',
      },
    });

    expect(csrConfig.earlyRuntime).toBeDefined();
    expect(typeof csrConfig.earlyRuntime).toBe('object');
    const afterInit = (csrConfig.earlyRuntime as { afterInit?: string })
      .afterInit;
    expect(afterInit).toBeDefined();
    expect(existsSync(afterInit!)).toBe(true);
    const source = readFileSync(afterInit!, 'utf8');
    expect(source).toContain('__MODERN_EARLY_DISCOVERY__');
    expect(source).toContain('preloadComponentResource: true');
  });

  it('stops auto earlyRuntime when discovery.prefetch is false', async () => {
    const { csrConfig } = await runConfigPluginWebBuild({
      pluginOptions: {
        name: 'csr_host',
        config: { name: 'csr_host' },
        discovery: { resolver: './discovery.ts', prefetch: false },
      },
    });

    expect(csrConfig.earlyRuntime).toBeUndefined();
  });

  it('stops earlyRuntime when top-level earlyRuntime is false', async () => {
    const { csrConfig } = await runConfigPluginWebBuild({
      pluginOptions: {
        name: 'csr_host',
        config: { name: 'csr_host' },
        discovery: './discovery.ts',
        earlyRuntime: false,
      },
    });

    expect(csrConfig.earlyRuntime).toBe(false);
  });

  it('does not auto-enable CSR earlyRuntime when SSR is enabled', async () => {
    const { csrConfig } = await runConfigPluginWebBuild({
      pluginOptions: {
        name: 'ssr_host',
        config: { name: 'ssr_host' },
        discovery: './discovery.ts',
      },
      modernConfig: { server: { ssr: true } },
    });

    expect(csrConfig.earlyRuntime).toBeUndefined();
  });

  it('aggregates clientData from route-scope.json with exact tree matching, basename stripping, and createRoot scope', () => {
    const dir = createTempApp();
    const internalDir = path.join(dir, '.modern-js');
    mkdirSync(path.join(internalDir, 'index'), { recursive: true });
    mkdirSync(path.join(dir, 'src/routes/__applications/product/start'), {
      recursive: true,
    });
    mkdirSync(path.join(dir, 'src/routes/orders'), { recursive: true });
    mkdirSync(path.join(dir, 'src/routes/account/orders'), { recursive: true });
    mkdirSync(path.join(dir, 'src/routes/products/[id]'), { recursive: true });
    mkdirSync(path.join(dir, 'src/routes/catalog/[item$]'), {
      recursive: true,
    });

    writeFileSync(
      path.join(dir, 'src/export-App.tsx'),
      `import '@modern-js/runtime/registry/index';
import { createRoot } from '@modern-js/runtime/react';
export default createRoot();
`,
    );
    writeFileSync(
      path.join(dir, 'src/export-App.data.client.ts'),
      'export async function fetchData() { return { manual: true }; }\n',
    );
    writeFileSync(
      path.join(dir, 'src/routes/layout.data.client.ts'),
      'export async function loader() { return { layout: true }; }\n',
    );
    writeFileSync(
      path.join(dir, 'src/routes/page.data.client.ts'),
      'export async function loader() { return { home: true }; }\n',
    );
    writeFileSync(
      path.join(dir, 'src/routes/orders/page.data.client.ts'),
      'export async function loader() { return { orders: true }; }\n',
    );
    writeFileSync(
      path.join(dir, 'src/routes/account/orders/page.data.client.ts'),
      'export async function loader() { return { accountOrders: true }; }\n',
    );
    writeFileSync(
      path.join(
        dir,
        'src/routes/__applications/product/start/page.data.client.ts',
      ),
      'export async function loader() { return { productStart: true }; }\n',
    );
    writeFileSync(
      path.join(dir, 'src/routes/products/[id]/page.data.client.ts'),
      'export async function loader({ params }: any) { return { product: params.id }; }\n',
    );
    writeFileSync(
      path.join(dir, 'src/routes/catalog/[item$]/page.data.client.ts'),
      'export async function loader({ params }: any) { return { item: params.item }; }\n',
    );

    // Write Modern.js's real route-scope.json structure (where __applications is path '/')
    writeFileSync(
      path.join(internalDir, 'index/route-scope.json'),
      JSON.stringify({
        entryName: 'index',
        srcDirectory: path.join(dir, 'src'),
        internalSrcAlias: '@_modern_js_src',
        routes: [
          {
            id: 'layout',
            path: '/',
            clientData: '@_modern_js_src/routes/layout.data.client',
            children: [
              {
                id: 'page',
                index: true,
                clientData: '@_modern_js_src/routes/page.data.client',
              },
              {
                id: 'orders/page',
                path: 'orders',
                clientData: '@_modern_js_src/routes/orders/page.data.client',
              },
              {
                id: 'account/orders/page',
                path: 'account/orders',
                clientData:
                  '@_modern_js_src/routes/account/orders/page.data.client',
              },
              {
                id: 'products',
                path: 'products',
                children: [
                  {
                    id: 'products/new/page',
                    path: 'new',
                  },
                  {
                    id: 'products/(id)/page',
                    path: ':id',
                    clientData:
                      '@_modern_js_src/routes/products/[id]/page.data.client',
                  },
                ],
              },
              {
                id: 'catalog/(item$)/page',
                path: 'catalog/:item?',
                clientData:
                  '@_modern_js_src/routes/catalog/[item$]/page.data.client',
              },
              {
                id: '__applications/layout',
                path: '/',
                children: [
                  {
                    id: '__applications/product/start/page',
                    path: 'product/start',
                    clientData:
                      '@_modern_js_src/routes/__applications/product/start/page.data.client',
                  },
                ],
              },
            ],
          },
        ],
      }),
    );

    const exposes: Record<string, any> = {
      './App': `${path.join(dir, 'src/export-App.tsx')}?modern-mf-root`,
    };

    attachModernRouteDataAggregators({
      appDirectory: dir,
      internalDirectory: internalDir,
      metaName: 'modern-js',
      entrypoints: [{ entryName: 'index', isMainEntry: true }],
      exposes,
    });

    expect(exposes['./App.data.client']).toBeDefined();
    expect(typeof exposes['./App.data.client']).toBe('string');
    const aggCode = readFileSync(exposes['./App.data.client'], 'utf8');
    expect(aggCode).toContain('@modern-js/runtime/data-loader');
    expect(aggCode).toContain('export-App.data.client.ts');
    expect(aggCode).toContain(
      '__applications/product/start/page.data.client.ts',
    );
    expect(aggCode).not.toContain('request: { url:');

    // Execute generated fetchData against a mock prefetchRouteLoader to verify exact branch matching!
    const executed: string[] = [];
    const executedArgs: Array<{
      name: string;
      params: Record<string, string>;
    }> = [];
    const evalBody = aggCode
      .replace(/^import .*$/gm, '')
      .replace('export async function fetchData', 'async function fetchData');
    const runner = new Function(
      'prefetchRouteLoader',
      '__manualDataMod',
      '__rl_0',
      '__rl_1',
      '__rl_2',
      '__rl_3',
      '__rl_4',
      '__rl_5',
      '__rl_6',
      `${evalBody}\nreturn fetchData;`,
    );
    const fetchData = runner(
      (fn: () => string, args: { params: Record<string, string> }) => {
        const name = fn();
        executed.push(name);
        executedArgs.push({ name, params: args.params });
        return Promise.resolve();
      },
      {},
      () => 'layout',
      () => 'home',
      () => 'orders',
      () => 'accountOrders',
      () => 'productDetail',
      () => 'catalogItem',
      () => 'productStart',
    );

    // 1) /shop with basename '/shop' hits remote index (/), NOT missed!
    executed.length = 0;
    fetchData(undefined, {
      isPrefetch: true,
      url: 'https://example.com/shop',
      basename: '/shop',
    });
    expect(executed).toEqual(['layout', 'home']);

    // 2) /shop/account/orders hits ONLY accountOrders, NOT /orders!
    executed.length = 0;
    fetchData(undefined, {
      isPrefetch: true,
      url: 'https://example.com/shop/account/orders',
      basename: '/shop',
    });
    expect(executed).toEqual(['layout', 'accountOrders']);

    // 3) /shop/product/start hits __applications/product/start (pathless __applications)
    executed.length = 0;
    fetchData(undefined, {
      isPrefetch: true,
      url: 'https://example.com/shop/product/start',
      basename: '/shop',
    });
    expect(executed).toEqual(['layout', 'productStart']);

    // 4) /other (outside basename '/shop') executes nothing
    executed.length = 0;
    fetchData(undefined, {
      isPrefetch: true,
      url: 'https://example.com/other/orders',
      basename: '/shop',
    });
    expect(executed).toEqual([]);

    // 5) Static /products/new (no loader) beats dynamic /products/:id (has loader)
    executed.length = 0;
    executedArgs.length = 0;
    fetchData(undefined, {
      isPrefetch: true,
      url: 'https://example.com/shop/products/new',
      basename: '/shop',
    });
    expect(executed).toEqual(['layout']);

    executed.length = 0;
    executedArgs.length = 0;
    fetchData(undefined, {
      isPrefetch: true,
      url: 'https://example.com/shop/products/42',
      basename: '/shop',
    });
    expect(executed).toEqual(['layout', 'productDetail']);
    expect(executedArgs[1]?.params).toEqual({ id: '42' });

    // 6) Optional dynamic segment /catalog/:item? matches both /catalog and /catalog/foo
    executed.length = 0;
    executedArgs.length = 0;
    fetchData(undefined, {
      isPrefetch: true,
      url: 'https://example.com/shop/catalog',
      basename: '/shop',
    });
    expect(executed).toEqual(['layout', 'catalogItem']);
    expect(executedArgs[1]?.params).toEqual({});

    executed.length = 0;
    executedArgs.length = 0;
    fetchData(undefined, {
      isPrefetch: true,
      url: 'https://example.com/shop/catalog/foo',
      basename: '/shop',
    });
    expect(executed).toEqual(['layout', 'catalogItem']);
    expect(executedArgs[1]?.params).toEqual({ item: 'foo' });

    // 7) Explicit user-configured `./App.data.client` (e.g. manual eager: true) is preserved
    const manualEntry = {
      import: './src/export-App.data.client.ts',
      eager: true,
    };
    const explicitExposes: Record<string, any> = {
      './App': './src/export-App.tsx?modern-mf-root',
      './App.data.client': manualEntry,
    };
    attachModernRouteDataAggregators({
      appDirectory: dir,
      internalDirectory: internalDir,
      metaName: 'modern-js',
      entrypoints: [{ entryName: 'index', isMainEntry: true }],
      exposes: explicitExposes,
      explicitExposeKeys: new Set(Object.keys(explicitExposes)),
    });
    expect(explicitExposes['./App.data.client']).toBe(manualEntry);

    // 8) Auto-discovered sibling added by addDataFetchExposes (not in explicitExposeKeys) is replaced by lazy aggregator
    const autoSiblingExposes: Record<string, any> = {
      './App': './src/export-App.tsx?modern-mf-root',
      './App.data.client': path.join(dir, 'src/export-App.data.client.ts'),
    };
    attachModernRouteDataAggregators({
      appDirectory: dir,
      internalDirectory: internalDir,
      metaName: 'modern-js',
      entrypoints: [{ entryName: 'index', isMainEntry: true }],
      exposes: autoSiblingExposes,
      explicitExposeKeys: new Set(['./App']),
    });
    expect(autoSiblingExposes['./App.data.client']).toBe(
      exposes['./App.data.client'],
    );
  });

  it('writes an early discovery afterInit module that distinguishes URL vs versionOrUrl, passes basename, and skips Service Apps', () => {
    const dir = createTempApp();
    const resolverPath = path.join(dir, 'discovery.ts');
    writeFileSync(resolverPath, 'export default async () => ({ routes: [] });');

    const out = writeEarlyDiscoveryAfterInit({
      appDirectory: dir,
      internalDirectory: path.join(dir, '.modern-js'),
      resolverPath,
      routerBasename: '/portal',
    });

    expect(existsSync(out)).toBe(true);
    const code = readFileSync(out, 'utf8');
    expect(code).toContain('findModuleInfoKey');
    expect(code).toContain('mergeGlobalModuleInfo');
    expect(code).toContain('__isUrlLike');
    expect(code).toContain('version: verOrUrl');
    expect(code).toContain('basename: matchedBasename');
    expect(code).toContain('__modern_mf_mount_id__');
    expect(code).toContain('__modern_mf_consumer__');
    expect(code).not.toContain('modMeta.servicePath');
    expect(code).toContain('preloadComponentResource: true');
    expect(code).toContain('"/portal"');

    // Execute generated afterInit for versionOrUrl without snapshot -> must NOT register bogus entry URL
    const evalBody = code
      .replace(/^import .*$/gm, '')
      .replace('const __resolver = undefined;', '')
      .replace(
        'export default function earlyDiscoveryAfterInit',
        'function earlyDiscoveryAfterInit',
      );
    const makeRunner = (
      findKey: (...args: any[]) => string | undefined,
      prefetchFn: (...args: any[]) => any,
      resolverMod: any,
    ) =>
      new Function(
        'window',
        'document',
        '__findModuleInfoKey',
        '__mergeGlobalModuleInfo',
        'prefetch',
        '__resolver',
        `${evalBody}\nreturn earlyDiscoveryAfterInit;`,
      )(
        { location: { pathname: '/portal/shop/detail', search: '?sku=1' } },
        { getElementById: () => null },
        findKey,
        mergeGlobalModuleInfo,
        prefetchFn,
        resolverMod,
      );

    return (async () => {
      const regCalls: any[] = [];
      const prefetchCalls: any[] = [];
      const fnMissing = makeRunner(
        () => undefined,
        (opts: any) => prefetchCalls.push(opts),
        {
          load: async () => ({
            routes: [
              {
                route: '/shop/*',
                moduleName: 'shop',
                expose: './App',
                versionOrUrl: '1.2.3',
              },
            ],
          }),
        },
      );
      await fnMissing({
        instance: { registerRemotes: (r: any) => regCalls.push(r) },
      });
      expect(regCalls).toEqual([]);
      expect(prefetchCalls).toEqual([]);

      // With matching snapshot -> registers { version: '1.2.3' } (NOT entry) and passes matchedBasename '/portal/shop'
      const fnWithSnap = makeRunner(
        () => 'shop:1.2.3',
        (opts: any) => prefetchCalls.push(opts),
        {
          load: async () => ({
            routes: [
              {
                route: '/shop/*',
                moduleName: 'shop',
                expose: './App',
                versionOrUrl: '1.2.3',
              },
            ],
            moduleInfo: { 'shop:1.2.3': { modules: [] } },
          }),
        },
      );
      await fnWithSnap({
        instance: { registerRemotes: (r: any) => regCalls.push(r) },
      });
      expect(regCalls).toEqual([
        [{ name: 'shop', alias: 'shop', version: '1.2.3' }],
      ]);
      expect(prefetchCalls).toEqual([
        expect.objectContaining({
          id: 'shop/App',
          basename: '/portal/shop',
          preloadComponentResource: true,
        }),
      ]);
      delete (globalThis as Record<string, unknown>).__MODERN_EARLY_DISCOVERY__;
      delete (globalThis as Record<string, unknown>).__FEDERATION__;
    })();
  });

  it('reads __MODERN_DISCOVERY_DATA__ contexts from window and DOM script, prefers rootCtx.basename, and keeps mounts.root fallback', async () => {
    const dir = createTempApp();
    const out = writeEarlyDiscoveryAfterInit({
      appDirectory: dir,
      internalDirectory: path.join(dir, '.modern-js'),
      routerBasename: '/fallback',
    });
    const code = readFileSync(out, 'utf8');
    const evalBody = code
      .replace(/^import .*$/gm, '')
      .replace('const __resolver = undefined;', '')
      .replace(
        'export default function earlyDiscoveryAfterInit',
        'function earlyDiscoveryAfterInit',
      );
    const makeRunner = (opts: {
      pathname: string;
      globalData?: unknown;
      scriptText?: string | null;
      resolverMod?: any;
      findKey?: (...args: any[]) => string | undefined;
      prefetchFn: (...args: any[]) => any;
    }) =>
      new Function(
        'window',
        'document',
        '__findModuleInfoKey',
        '__mergeGlobalModuleInfo',
        'prefetch',
        '__resolver',
        `${evalBody}\nreturn earlyDiscoveryAfterInit;`,
      )(
        {
          location: { pathname: opts.pathname, search: '' },
          ...(opts.globalData !== undefined
            ? { __MODERN_DISCOVERY_DATA__: opts.globalData }
            : {}),
        },
        {
          getElementById: (id: string) =>
            id === '__MODERN_DISCOVERY_DATA__' && opts.scriptText != null
              ? { textContent: opts.scriptText }
              : null,
        },
        opts.findKey ?? (() => undefined),
        mergeGlobalModuleInfo,
        opts.prefetchFn,
        opts.resolverMod,
      );

    try {
      // 1) window.__MODERN_DISCOVERY_DATA__ with contexts array & rootCtx.basename override
      const resolverLoad = rs.fn(async () => ({ routes: [] }));
      const regCalls: any[] = [];
      const prefetchCalls: any[] = [];
      const fromWindow = makeRunner({
        pathname: '/custom/shop/detail',
        globalData: {
          version: 1,
          target: { pathname: '/custom/shop/detail', search: '' },
          contexts: [
            {
              mountId: 'nested',
              basename: '/ignored',
              routes: [
                {
                  route: '/shop/*',
                  moduleName: 'wrong',
                  expose: './App',
                  versionOrUrl: 'https://cdn.example/wrong.js',
                },
              ],
            },
            {
              mountId: 'root',
              basename: '/custom/',
              routes: [
                {
                  route: '/shop/*',
                  moduleName: 'shop',
                  expose: './App',
                  versionOrUrl: 'https://cdn.example/shop.js',
                },
              ],
            },
          ],
          moduleInfo: { 'shop:1.0.0': { modules: [] } },
        },
        resolverMod: { load: resolverLoad },
        prefetchFn: (o: any) => prefetchCalls.push(o),
      });
      await fromWindow({
        instance: { registerRemotes: (r: any) => regCalls.push(r) },
      });
      expect(resolverLoad).not.toHaveBeenCalled();
      expect(regCalls).toEqual([
        [{ name: 'shop', alias: 'shop', entry: 'https://cdn.example/shop.js' }],
      ]);
      expect(prefetchCalls).toEqual([
        expect.objectContaining({
          id: 'shop/App',
          basename: '/custom/shop',
        }),
      ]);

      // 2) DOM <script id="__MODERN_DISCOVERY_DATA__"> with contexts array
      prefetchCalls.length = 0;
      const fromScript = makeRunner({
        pathname: '/fallback/orders',
        scriptText: JSON.stringify({
          version: 1,
          contexts: [
            {
              mountId: 'root',
              basename: '',
              routes: [
                {
                  route: '/orders/*',
                  moduleName: 'orders',
                  expose: './App',
                  versionOrUrl: 'https://cdn.example/orders.js',
                },
              ],
            },
          ],
        }),
        prefetchFn: (o: any) => prefetchCalls.push(o),
      });
      await fromScript({ instance: { registerRemotes: () => {} } });
      expect(prefetchCalls).toEqual([
        expect.objectContaining({
          id: 'orders/App',
          basename: '/fallback/orders',
        }),
      ]);

      // 3) Backward-compatible mounts.root fallback
      prefetchCalls.length = 0;
      const fromLegacy = makeRunner({
        pathname: '/fallback/legacy',
        scriptText: JSON.stringify({
          version: 1,
          mounts: {
            root: {
              routes: [
                {
                  route: '/legacy/*',
                  moduleName: 'legacy',
                  expose: './App',
                  versionOrUrl: 'https://cdn.example/legacy.js',
                },
              ],
            },
          },
        }),
        prefetchFn: (o: any) => prefetchCalls.push(o),
      });
      await fromLegacy({ instance: { registerRemotes: () => {} } });
      expect(prefetchCalls).toEqual([
        expect.objectContaining({
          id: 'legacy/App',
          basename: '/fallback/legacy',
        }),
      ]);
    } finally {
      delete (globalThis as Record<string, unknown>).__MODERN_EARLY_DISCOVERY__;
      delete (globalThis as Record<string, unknown>).__FEDERATION__;
    }
  });

  it('merges generated afterInit into earlyRuntime objects without afterInit and respects user precedence', async () => {
    // 1) User object with runtimePackages (no afterInit) -> keeps runtimePackages and appends afterInit
    const res1 = await runConfigPluginWebBuild({
      pluginOptions: {
        name: 'csr_host',
        config: { name: 'csr_host' },
        discovery: './discovery.ts',
        earlyRuntime: {
          runtimePackages: ['@vmok/runtime', '@vmok/kit/runtime'],
          filename: 'static/js/early.js',
        },
      },
    });
    expect(res1.csrConfig.earlyRuntime).toEqual(
      expect.objectContaining({
        runtimePackages: ['@vmok/runtime', '@vmok/kit/runtime'],
        filename: 'static/js/early.js',
        afterInit: expect.stringContaining('mf-early-discovery-after-init.mjs'),
      }),
    );

    // 2) earlyRuntime: true -> enables discovery afterInit when discovery is enabled
    const res2 = await runConfigPluginWebBuild({
      pluginOptions: {
        name: 'csr_host',
        config: { name: 'csr_host' },
        discovery: './discovery.ts',
        earlyRuntime: true,
      },
    });
    expect(res2.csrConfig.earlyRuntime).toEqual({
      afterInit: expect.stringContaining('mf-early-discovery-after-init.mjs'),
    });

    // 3) Both csrConfig.earlyRuntime and userEarlyRuntime objects -> merges (user wins) + appends afterInit
    const res3 = await runConfigPluginWebBuild({
      pluginOptions: {
        name: 'csr_host',
        config: {
          name: 'csr_host',
          earlyRuntime: {
            runtimePackages: ['@vmok/runtime'],
            filename: 'static/js/from-csr.js',
            htmlInjectId: 'mf-slot',
          },
        },
        discovery: './discovery.ts',
        earlyRuntime: {
          filename: 'static/js/from-user.js',
        },
      },
    });
    expect(res3.csrConfig.earlyRuntime).toEqual({
      runtimePackages: ['@vmok/runtime'],
      filename: 'static/js/from-user.js',
      htmlInjectId: 'mf-slot',
      afterInit: expect.stringContaining('mf-early-discovery-after-init.mjs'),
    });

    // 4) Explicit string afterInit -> preserved without generating discovery afterInit (and merges csrConfig object)
    const res4 = await runConfigPluginWebBuild({
      pluginOptions: {
        name: 'csr_host',
        config: {
          name: 'csr_host',
          earlyRuntime: { runtimePackages: ['@vmok/runtime'] },
        },
        discovery: './discovery.ts',
        earlyRuntime: './src/custom-early.ts',
      },
    });
    expect(res4.csrConfig.earlyRuntime).toEqual({
      runtimePackages: ['@vmok/runtime'],
      afterInit: './src/custom-early.ts',
    });

    // 5) Explicit string afterInit with no csrConfig object -> stays string
    const res5 = await runConfigPluginWebBuild({
      pluginOptions: {
        name: 'csr_host',
        config: { name: 'csr_host' },
        discovery: './discovery.ts',
        earlyRuntime: './src/custom-early.ts',
      },
    });
    expect(res5.csrConfig.earlyRuntime).toBe('./src/custom-early.ts');

    // 6) Explicit object afterInit -> preserved without overwriting
    const res6 = await runConfigPluginWebBuild({
      pluginOptions: {
        name: 'csr_host',
        config: {
          name: 'csr_host',
          earlyRuntime: {
            runtimePackages: ['@vmok/runtime'],
            afterInit: './src/csr-early.ts',
          },
        },
        discovery: './discovery.ts',
        earlyRuntime: { afterInit: './src/user-early.ts' },
      },
    });
    expect(res6.csrConfig.earlyRuntime).toEqual({
      runtimePackages: ['@vmok/runtime'],
      afterInit: './src/user-early.ts',
    });

    // 7) csrConfig.earlyRuntime === false -> always stays false
    const res7 = await runConfigPluginWebBuild({
      pluginOptions: {
        name: 'csr_host',
        config: { name: 'csr_host', earlyRuntime: false },
        discovery: './discovery.ts',
        earlyRuntime: { runtimePackages: ['@vmok/runtime'] },
      },
    });
    expect(res7.csrConfig.earlyRuntime).toBe(false);
  });

  it('forwards Service Apps (with servicePath) to unified prefetch() with matching mountId/consumer props', async () => {
    const dir = createTempApp();
    const out = writeEarlyDiscoveryAfterInit({
      appDirectory: dir,
      internalDirectory: path.join(dir, '.modern-js'),
      routerBasename: '/portal',
    });
    const code = readFileSync(out, 'utf8');
    const evalBody = code
      .replace(/^import .*$/gm, '')
      .replace('const __resolver = undefined;', '')
      .replace(
        'export default function earlyDiscoveryAfterInit',
        'function earlyDiscoveryAfterInit',
      );
    const prefetchCalls: any[] = [];
    const fn = new Function(
      'window',
      'document',
      '__findModuleInfoKey',
      '__mergeGlobalModuleInfo',
      'prefetch',
      '__resolver',
      `${evalBody}\nreturn earlyDiscoveryAfterInit;`,
    )(
      { location: { pathname: '/portal/billing/invoice/9', search: '' } },
      { getElementById: () => null },
      () => 'billing:1.0.0',
      mergeGlobalModuleInfo,
      (o: any) => prefetchCalls.push(o),
      {
        load: async () => ({
          routes: [
            {
              route: '/billing/*',
              moduleName: 'billing',
              expose: './App',
              versionOrUrl: '1.0.0',
              props: { region: 'us' },
            },
          ],
          moduleInfo: {
            'billing:1.0.0': {
              serviceBaseUrl: 'https://billing.example/_modern/mf/service/',
              modules: [
                {
                  moduleName: 'App',
                  modulePath: './App',
                  render: 'bridge',
                  servicePath: 'App',
                },
              ],
            },
          },
        }),
      },
    );
    await fn({ instance: { registerRemotes: () => {} } });
    expect(prefetchCalls).toEqual([
      expect.objectContaining({
        id: 'billing/App',
        basename: '/portal/billing',
        preloadComponentResource: true,
        props: {
          region: 'us',
          __modern_mf_mount_id__: 'root::/portal/billing::billing::./App',
          __modern_mf_consumer__: {
            moduleName: 'billing',
            expose: './App',
            versionOrUrl: '1.0.0',
          },
        },
      }),
    ]);
    delete (globalThis as Record<string, unknown>).__MODERN_EARLY_DISCOVERY__;
    delete (globalThis as Record<string, unknown>).__FEDERATION__;
  });

  it('supports server.baseUrl string[] in configPlugin and matches longest segment prefix at runtime', async () => {
    const { csrConfig } = await runConfigPluginWebBuild({
      pluginOptions: {
        name: 'csr_host',
        config: { name: 'csr_host' },
        discovery: './discovery.ts',
      },
      modernConfig: {
        server: { baseUrl: ['/app', '/app/v2'] },
      },
    });
    const afterInit = (csrConfig.earlyRuntime as { afterInit: string })
      .afterInit;
    const code = readFileSync(afterInit, 'utf8');
    expect(code).toContain('["/app","/app/v2"]');

    const evalBody = code
      .replace(/^import .*$/gm, '')
      .replace('const __resolver = undefined;', '')
      .replace(
        'export default function earlyDiscoveryAfterInit',
        'function earlyDiscoveryAfterInit',
      );
    const runAt = async (pathname: string) => {
      const seenBasenames: string[] = [];
      const prefetchCalls: any[] = [];
      const fn = new Function(
        'window',
        'document',
        '__findModuleInfoKey',
        '__mergeGlobalModuleInfo',
        'prefetch',
        '__resolver',
        `${evalBody}\nreturn earlyDiscoveryAfterInit;`,
      )(
        { location: { pathname, search: '' } },
        { getElementById: () => null },
        () => undefined,
        mergeGlobalModuleInfo,
        (o: any) => prefetchCalls.push(o),
        {
          load: async (ctx: { basename: string }) => {
            seenBasenames.push(ctx.basename);
            return {
              routes: [
                {
                  route: '/shop/*',
                  moduleName: 'shop',
                  expose: './App',
                  versionOrUrl: 'https://cdn.example/shop.js',
                },
              ],
            };
          },
        },
      );
      await fn({ instance: { registerRemotes: () => {} } });
      delete (globalThis as Record<string, unknown>).__MODERN_EARLY_DISCOVERY__;
      return {
        seenBasename: seenBasenames[0],
        matchedBasename: prefetchCalls[0]?.basename,
      };
    };

    expect(await runAt('/app/v2/shop/list')).toEqual({
      seenBasename: '/app/v2',
      matchedBasename: '/app/v2/shop',
    });
    expect(await runAt('/app/shop/list')).toEqual({
      seenBasename: '/app',
      matchedBasename: '/app/shop',
    });
    expect(await runAt('/app2/shop/list')).toEqual({
      seenBasename: '/',
      matchedBasename: undefined,
    });
    expect(await runAt('/shop/list')).toEqual({
      seenBasename: '/',
      matchedBasename: '/shop',
    });
  });

  it('runEarlyServicePrefetch reads __MODERN_DISCOVERY_DATA__ contexts, prefers rootCtx.basename, and emits mountId/consumer props', () => {
    const fetchCalls: Array<{ url: string; init: RequestInit }> = [];
    const win: any = {
      location: {
        origin: 'https://host.example',
        href: 'https://host.example/custom/billing/42',
        pathname: '/custom/billing/42',
        search: '',
      },
      document: {
        readyState: 'interactive',
        getElementById: () => null,
        querySelector: () => null,
      },
      __MODERN_DISCOVERY_DATA__: {
        version: 1,
        contexts: [
          {
            mountId: 'root',
            basename: '/custom/',
            routes: [
              {
                route: '/billing/*',
                moduleName: 'billing',
                expose: './App',
                versionOrUrl: '1.0.0',
                props: { region: 'eu' },
              },
            ],
          },
        ],
        moduleInfo: {
          'billing:1.0.0': {
            serviceBaseUrl: 'https://billing.example/_modern/mf/service/',
            modules: [
              {
                moduleName: 'App',
                modulePath: './App',
                render: 'bridge',
                servicePath: 'App',
              },
            ],
          },
        },
      },
      fetch: async (url: string, init: RequestInit) => {
        fetchCalls.push({ url, init });
        return new Response('', { status: 200 });
      },
    };
    runEarlyServicePrefetch(win, {
      ingressPath: '/_modern/mf/service',
      routerBasename: '/ignored',
      remotes: [],
      services: {},
      routes: [],
    });
    expect(fetchCalls).toHaveLength(1);
    const body = JSON.parse(String(fetchCalls[0].init.body));
    expect(body.request).toMatchObject({
      moduleName: 'billing/App',
      basename: '/custom/billing',
      props: {
        region: 'eu',
        __modern_mf_mount_id__: 'root::/custom/billing::billing::./App',
        __modern_mf_consumer__: {
          moduleName: 'billing',
          expose: './App',
          versionOrUrl: '1.0.0',
        },
      },
    });
    clearTimeout(win.__MF_BRIDGE_PREFETCH__[0].timer);
  });

  it('normalizes shorthand expose ("App" -> "./App") in both afterInit and runEarlyServicePrefetch consumer props', async () => {
    const dir = createTempApp();
    const internalDir = path.join(dir, 'node_modules/.modern-js');
    const out = writeEarlyDiscoveryAfterInit({
      appDirectory: dir,
      internalDirectory: internalDir,
      resolverPath: path.join(dir, 'src/discovery.ts'),
      routerBasename: '/',
    });
    const code = readFileSync(out, 'utf8')
      .replace(/^import .*$/gm, '')
      .replace(
        'export default function earlyDiscoveryAfterInit',
        'function earlyDiscoveryAfterInit',
      );
    const fn = new Function(
      'window',
      'document',
      '__findModuleInfoKey',
      '__mergeGlobalModuleInfo',
      'prefetch',
      '__resolver',
      `${code}\nreturn earlyDiscoveryAfterInit;`,
    );

    const prefetchCalls: any[] = [];
    const run = fn(
      { location: { pathname: '/billing/42', search: '' } },
      { getElementById: () => null },
      (_info: any, name: string, ver: string) => `${name}:${ver}`,
      mergeGlobalModuleInfo,
      (opts: any) => {
        prefetchCalls.push(opts);
        return Promise.resolve();
      },
      {
        load: async () => ({
          routes: [
            {
              route: '/billing/*',
              moduleName: ' billing ',
              expose: 'App',
              versionOrUrl: ' 1.0.0 ',
            },
          ],
          moduleInfo: {
            'billing:1.0.0': {
              serviceBaseUrl: 'https://billing.example/_modern/mf/service/',
              modules: [
                {
                  moduleName: 'App',
                  modulePath: './App',
                  render: 'bridge',
                  servicePath: 'App',
                },
              ],
            },
          },
        }),
      },
    );

    try {
      await run({ instance: { registerRemotes: () => {} } });
      expect(prefetchCalls).toHaveLength(1);
      expect(prefetchCalls[0].props).toEqual({
        __modern_mf_mount_id__: 'root::/billing::billing::./App',
        __modern_mf_consumer__: {
          moduleName: 'billing',
          expose: './App',
          versionOrUrl: '1.0.0',
        },
      });
    } finally {
      delete (globalThis as Record<string, unknown>).__MODERN_EARLY_DISCOVERY__;
    }

    const fetchCalls: Array<{ url: string; init: RequestInit }> = [];
    const win: any = {
      location: {
        origin: 'https://host.example',
        href: 'https://host.example/billing/42',
        pathname: '/billing/42',
        search: '',
      },
      document: {
        readyState: 'interactive',
        getElementById: () => null,
        querySelector: () => null,
      },
      __MODERN_DISCOVERY_DATA__: {
        version: 1,
        contexts: [
          {
            mountId: 'root',
            basename: '/',
            routes: [
              {
                route: '/billing/*',
                moduleName: ' billing ',
                expose: 'App',
                versionOrUrl: ' 1.0.0 ',
              },
            ],
          },
        ],
        moduleInfo: {
          'billing:1.0.0': {
            serviceBaseUrl: 'https://billing.example/_modern/mf/service/',
            modules: [
              {
                moduleName: 'App',
                modulePath: './App',
                render: 'bridge',
                servicePath: 'App',
              },
            ],
          },
        },
      },
      fetch: async (url: string, init: RequestInit) => {
        fetchCalls.push({ url, init });
        return new Response('', { status: 200 });
      },
    };
    runEarlyServicePrefetch(win, {
      ingressPath: '/_modern/mf/service',
      remotes: [],
      services: {},
      routes: [],
    });
    expect(fetchCalls).toHaveLength(1);
    const body = JSON.parse(String(fetchCalls[0].init.body));
    expect(body.request.props).toEqual({
      __modern_mf_mount_id__: 'root::/billing::billing::./App',
      __modern_mf_consumer__: {
        moduleName: 'billing',
        expose: './App',
        versionOrUrl: '1.0.0',
      },
    });
    clearTimeout(win.__MF_BRIDGE_PREFETCH__[0].timer);
  });

  it('runEarlyServicePrefetch prefetches only the winning overlapping discovered route (and skips when winner is a skeleton)', () => {
    const runAt = (
      pathname: string,
      routes: any[],
      explicitRoutes: any[] = [],
    ) => {
      const fetchCalls: any[] = [];
      const win: any = {
        location: {
          origin: 'https://host.example',
          href: `https://host.example${pathname}`,
          pathname,
          search: '',
        },
        document: {
          readyState: 'interactive',
          getElementById: () => null,
          querySelector: () => null,
        },
        __MODERN_DISCOVERY_DATA__: {
          version: 1,
          contexts: [{ mountId: 'root', basename: '/', routes }],
          moduleInfo: {
            'orders:1.0.0': {
              serviceBaseUrl: 'https://orders.example/_modern/mf/service/',
              modules: [
                {
                  moduleName: 'App',
                  modulePath: './App',
                  render: 'bridge',
                  servicePath: 'App',
                },
              ],
            },
            'newOrder:1.0.0': {
              serviceBaseUrl: 'https://new-order.example/_modern/mf/service/',
              modules: [
                {
                  moduleName: 'App',
                  modulePath: './App',
                  render: 'bridge',
                  servicePath: 'App',
                },
              ],
            },
          },
        },
        fetch: async (_url: string, init: RequestInit) => {
          fetchCalls.push(JSON.parse(String(init.body)).request.moduleName);
          return new Response('', { status: 200 });
        },
      };
      runEarlyServicePrefetch(win, {
        ingressPath: '/_modern/mf/service',
        remotes: [],
        services: {},
        routes: explicitRoutes,
      });
      for (const r of win.__MF_BRIDGE_PREFETCH__ || []) clearTimeout(r.timer);
      return fetchCalls;
    };

    const overlapping = [
      {
        route: '/orders/*',
        moduleName: 'orders',
        expose: './App',
        versionOrUrl: '1.0.0',
      },
      {
        route: '/orders/new',
        moduleName: 'newOrder',
        expose: './App',
        versionOrUrl: '1.0.0',
      },
    ];
    expect(runAt('/orders/new', overlapping)).toEqual(['newOrder/App']);
    expect(runAt('/orders/42', overlapping)).toEqual(['orders/App']);

    // If the more specific winning route is an unresolved skeleton, do not fire parent wildcard
    expect(
      runAt('/orders/new', [overlapping[0], { route: '/orders/new' }]),
    ).toEqual([]);

    // Explicit user-configured routes still run independently
    expect(
      runAt(
        '/orders/new',
        [],
        [
          { route: '/orders/*', module: 'orders/App' },
          { route: '/orders/new', module: 'newOrder/App' },
        ],
      ),
    ).toEqual(['orders/App', 'newOrder/App']);
  });

  it('afterInit does not prefetch non-wildcard routes on nested subpaths and picks exact route over wildcard', async () => {
    const dir = createTempApp();
    const internalDir = path.join(dir, 'node_modules/.modern-js');
    const out = writeEarlyDiscoveryAfterInit({
      appDirectory: dir,
      internalDirectory: internalDir,
      resolverPath: path.join(dir, 'src/discovery.ts'),
      routerBasename: '/',
    });
    const code = readFileSync(out, 'utf8')
      .replace(/^import .*$/gm, '')
      .replace(
        'export default function earlyDiscoveryAfterInit',
        'function earlyDiscoveryAfterInit',
      );
    const fn = new Function(
      'window',
      'document',
      '__findModuleInfoKey',
      '__mergeGlobalModuleInfo',
      'prefetch',
      '__resolver',
      `${code}\nreturn earlyDiscoveryAfterInit;`,
    );

    const runAt = async (pathname: string, routes: any[]) => {
      const ids: string[] = [];
      const run = fn(
        { location: { pathname, search: '' } },
        { getElementById: () => null },
        () => undefined,
        mergeGlobalModuleInfo,
        (opts: any) => {
          ids.push(opts.id);
          return Promise.resolve();
        },
        { load: async () => ({ routes }) },
      );
      try {
        await run({ instance: { registerRemotes: () => {} } });
      } finally {
        delete (globalThis as Record<string, unknown>)
          .__MODERN_EARLY_DISCOVERY__;
      }
      return ids;
    };

    const routes = [
      {
        route: '/billing',
        moduleName: 'billing',
        expose: './App',
        versionOrUrl: 'https://billing.example/mf-manifest.json',
      },
      {
        route: '/orders/*',
        moduleName: 'orders',
        expose: './App',
        versionOrUrl: 'https://orders.example/mf-manifest.json',
      },
      {
        route: '/orders',
        moduleName: 'ordersIndex',
        expose: './App',
        versionOrUrl: 'https://orders-index.example/mf-manifest.json',
      },
    ];

    expect(await runAt('/billing/42', routes)).toEqual([]);
    expect(await runAt('/billing', routes)).toEqual(['billing/App']);
    expect(await runAt('/orders', routes)).toEqual(['ordersIndex/App']);
    expect(await runAt('/orders/42', routes)).toEqual(['orders/App']);
  });

  it('matches React Router semantics (case-insensitivity, optional segments, percent-decoding, and safe bailout on unsupported patterns) in both afterInit and runEarlyServicePrefetch', async () => {
    const dir = createTempApp();
    const internalDir = path.join(dir, 'node_modules/.modern-js');
    const makeAfterInit = (routerBasename: string) => {
      const out = writeEarlyDiscoveryAfterInit({
        appDirectory: dir,
        internalDirectory: internalDir,
        resolverPath: path.join(dir, 'src/discovery.ts'),
        routerBasename,
      });
      const code = readFileSync(out, 'utf8')
        .replace(/^import .*$/gm, '')
        .replace(
          'export default function earlyDiscoveryAfterInit',
          'function earlyDiscoveryAfterInit',
        );
      return new Function(
        'window',
        'document',
        '__findModuleInfoKey',
        '__mergeGlobalModuleInfo',
        'prefetch',
        '__resolver',
        `${code}\nreturn earlyDiscoveryAfterInit;`,
      );
    };

    const runBoth = async (opts: {
      routes: Array<{ route: string; name: string }>;
      pathname: string;
      basename?: string;
    }) => {
      const base = opts.basename || '/';
      const discovered = opts.routes.map(r => ({
        route: r.route,
        moduleName: r.name,
        expose: './App',
        versionOrUrl: '1.0.0',
      }));
      const moduleInfo: Record<string, any> = {};
      for (const r of opts.routes) {
        moduleInfo[`${r.name}:1.0.0`] = {
          serviceBaseUrl: `https://${r.name}.example/_modern/mf/service/`,
          modules: [
            {
              moduleName: 'App',
              modulePath: './App',
              render: 'bridge',
              servicePath: 'App',
            },
          ],
        };
      }

      let afterResult: { id: string; basename: string } | null = null;
      const fn = makeAfterInit(base);
      const run = fn(
        { location: { pathname: opts.pathname, search: '' } },
        { getElementById: () => null },
        (_info: any, name: string, ver: string) => `${name}:${ver}`,
        mergeGlobalModuleInfo,
        (p: any) => {
          afterResult = { id: p.id, basename: p.basename };
          return Promise.resolve();
        },
        { load: async () => ({ routes: discovered, moduleInfo }) },
      );
      try {
        await run({ instance: { registerRemotes: () => {} } });
      } finally {
        delete (globalThis as Record<string, unknown>)
          .__MODERN_EARLY_DISCOVERY__;
      }

      let bootResult: { id: string; basename: string } | null = null;
      const win: any = {
        location: {
          origin: 'https://host.example',
          href: `https://host.example${opts.pathname}`,
          pathname: opts.pathname,
          search: '',
        },
        document: {
          readyState: 'interactive',
          getElementById: () => null,
          querySelector: () => null,
        },
        __MODERN_DISCOVERY_DATA__: {
          version: 1,
          contexts: [{ mountId: 'root', basename: base, routes: discovered }],
          moduleInfo,
        },
        fetch: async (_url: string, init: RequestInit) => {
          const req = JSON.parse(String(init.body)).request;
          bootResult = { id: req.moduleName, basename: req.basename };
          return new Response('', { status: 200 });
        },
      };
      runEarlyServicePrefetch(win, {
        ingressPath: '/_modern/mf/service',
        remotes: [],
        services: {},
        routes: [],
      });
      for (const r of win.__MF_BRIDGE_PREFETCH__ || []) clearTimeout(r.timer);

      return { afterResult, bootResult };
    };

    const cases: Array<{
      routes: Array<{ route: string; name: string }>;
      pathname: string;
      basename?: string;
      expected: { id: string; basename: string } | null;
    }> = [
      {
        routes: [
          { route: '/billing', name: 'billing' },
          { route: '*', name: 'fallback' },
        ],
        pathname: '/Billing',
        expected: { id: 'billing/App', basename: '/Billing' },
      },
      {
        routes: [
          { route: '/billing/:id?', name: 'billing' },
          { route: '*', name: 'fallback' },
        ],
        pathname: '/billing',
        expected: { id: 'billing/App', basename: '/billing' },
      },
      {
        routes: [
          { route: '/billing/:id?', name: 'billing' },
          { route: '*', name: 'fallback' },
        ],
        pathname: '/billing/42',
        expected: { id: 'billing/App', basename: '/billing/42' },
      },
      {
        routes: [
          { route: '/billing/:id', name: 'billing' },
          { route: '*', name: 'fallback' },
        ],
        pathname: '/billing/a%20b',
        expected: { id: 'billing/App', basename: '/billing/a%20b' },
      },
      {
        routes: [
          { route: '/billing/:id', name: 'billing' },
          { route: '*', name: 'fallback' },
        ],
        pathname: '/billing/a%2Fb',
        expected: { id: 'billing/App', basename: '/billing/a%2Fb' },
      },
      {
        routes: [
          { route: '/billing/:id', name: 'billing' },
          { route: '*', name: 'fallback' },
        ],
        pathname: '/billing/a%252Fb',
        expected: { id: 'billing/App', basename: '/billing/a%252Fb' },
      },
      {
        routes: [
          { route: '/shop/:store/*', name: 'shop' },
          { route: '*', name: 'fallback' },
        ],
        pathname: '/shop/a%2Fb/detail',
        expected: { id: 'shop/App', basename: '/shop/a%2Fb' },
      },
      {
        routes: [
          { route: '/shop/:store/*', name: 'shop' },
          { route: '*', name: 'fallback' },
        ],
        pathname: '/shop/%61/detail',
        expected: { id: 'shop/App', basename: '/shop/%61' },
      },
      {
        routes: [
          { route: '/shop/:store/*', name: 'shop' },
          { route: '*', name: 'fallback' },
        ],
        pathname: '/shop/a%23b/detail',
        expected: { id: 'shop/App', basename: '/shop/a%23b' },
      },
      {
        routes: [
          { route: '/shop/:store/*', name: 'shop' },
          { route: '*', name: 'fallback' },
        ],
        pathname: '/shop/a%3Fb/detail',
        expected: { id: 'shop/App', basename: '/shop/a%3Fb' },
      },
      {
        routes: [
          { route: '/shop/:store/*', name: 'shop' },
          { route: '*', name: 'fallback' },
        ],
        pathname: '/shop/%E4%B8%AD%E6%96%87/detail',
        expected: { id: 'shop/App', basename: '/shop/%E4%B8%AD%E6%96%87' },
      },
      {
        routes: [
          { route: '/shop/:store/*', name: 'shop' },
          { route: '*', name: 'fallback' },
        ],
        pathname: '/shop/a%20/detail',
        expected: { id: 'shop/App', basename: '/shop/a%20' },
      },
      {
        routes: [
          { route: '/:lang?/billing/*', name: 'billing' },
          { route: '*', name: 'fallback' },
        ],
        pathname: '/billing/1',
        expected: { id: 'billing/App', basename: '/billing' },
      },
      {
        routes: [
          { route: '/billing/info?', name: 'billing' },
          { route: '*', name: 'fallback' },
        ],
        pathname: '/billing',
        expected: { id: 'billing/App', basename: '/billing' },
      },
      {
        routes: [
          { route: '/shop/*', name: 'shop' },
          { route: '*', name: 'fallback' },
        ],
        pathname: '/Portal/Shop/1',
        basename: '/portal',
        expected: { id: 'shop/App', basename: '/portal/Shop' },
      },
      {
        routes: [
          { route: '/billing/:id?', name: 'opt' },
          { route: '/billing', name: 'exact' },
        ],
        pathname: '/billing',
        expected: { id: 'opt/App', basename: '/billing' },
      },
      {
        routes: [
          { route: '/billing/:id?', name: 'opt' },
          { route: '/billing/*', name: 'wild' },
        ],
        pathname: '/billing',
        expected: { id: 'opt/App', basename: '/billing' },
      },
      // Partial-param segment (:id.json) matches identically to React Router compilePath
      {
        routes: [
          { route: '/billing/:id.json', name: 'billing' },
          { route: '*', name: 'fallback' },
        ],
        pathname: '/billing/1.json',
        expected: { id: 'billing/App', basename: '/billing/1.json' },
      },
      // Trailing slash route ('/orders/') scores +1 emptySegmentValue over exploded '/:locale?/orders'
      {
        routes: [
          { route: '/:locale?/orders', name: 'localeOrders' },
          { route: '/orders/', name: 'trailingOrders' },
        ],
        pathname: '/orders',
        expected: { id: 'trailingOrders/App', basename: '/orders' },
      },
      {
        routes: [
          { route: '/:locale?/orders', name: 'localeOrders' },
          { route: '/orders/', name: 'trailingOrders' },
        ],
        pathname: '/en/orders',
        expected: { id: 'localeOrders/App', basename: '/en/orders' },
      },
      // Consecutive slashes ('/orders//123') preserve the empty segment so ':id' does not match and '/*' wins
      {
        routes: [
          { route: '/orders/:id', name: 'detailOrders' },
          { route: '/orders/*', name: 'wildOrders' },
        ],
        pathname: '/orders//123',
        expected: { id: 'wildOrders/App', basename: '/orders' },
      },
      {
        routes: [
          { route: '/orders/:id', name: 'detailOrders' },
          { route: '/orders/*', name: 'wildOrders' },
        ],
        pathname: '/orders/123',
        expected: { id: 'detailOrders/App', basename: '/orders/123' },
      },
    ];

    for (const tc of cases) {
      const { afterResult, bootResult } = await runBoth(tc);
      expect(afterResult).toEqual(tc.expected);
      expect(bootResult).toEqual(tc.expected);
    }
  });

  it('infers basename by default for explicit servicePrefetch.routes (matching default createReactRemote) and respects inferBasename: false / basename: false', () => {
    const runExplicit = (
      routeConfig: {
        route: string;
        module: string;
        inferBasename?: boolean;
        basename?: string | false;
      },
      pathname = '/weather/forecast/42',
    ) => {
      const requests: Array<{ basename?: string; moduleName?: string }> = [];
      const win: any = {
        location: {
          origin: 'https://host.example',
          href: `https://host.example${pathname}`,
          pathname,
          search: '',
        },
        document: {
          readyState: 'interactive',
          getElementById: () => null,
          querySelector: () => null,
        },
        fetch: async (_url: string, init: RequestInit) => {
          requests.push(JSON.parse(String(init.body)).request);
          return new Response('', { status: 200 });
        },
      };
      runEarlyServicePrefetch(win, {
        ingressPath: '/_modern/mf/service',
        remotes: [{ name: 'weather' }],
        services: {},
        routes: [routeConfig],
      });
      const records = [...(win.__MF_BRIDGE_PREFETCH__ || [])];
      for (const r of records) clearTimeout(r.timer);
      return { requests, records };
    };

    // Omitting inferBasename defaults to true so the prefetched basename matches default createReactRemote('/weather').
    const defaultRun = runExplicit({
      route: '/weather/*',
      module: 'weather/App',
    });
    expect(defaultRun.requests).toHaveLength(1);
    expect(defaultRun.requests[0].basename).toBe('/weather');
    expect(defaultRun.records[0].request.basename).toBe('/weather');

    // Encoded dynamic params preserve React Router's encodeLocation basename
    // so default createReactRemote mounts can claim the prefetched stream.
    const encodedRun = runExplicit(
      {
        route: '/shop/:store/*',
        module: 'shop/App',
      },
      '/shop/a%23b/detail',
    );
    expect(encodedRun.requests).toHaveLength(1);
    expect(encodedRun.requests[0].basename).toBe('/shop/a%23b');
    expect(encodedRun.records[0].request.basename).toBe('/shop/a%23b');

    // Explicit inferBasename: false omits basename (matching autoInject: false / memoryRoute mounts).
    const disabledRun = runExplicit({
      route: '/weather/*',
      module: 'weather/App',
      inferBasename: false,
    });
    expect(disabledRun.requests).toHaveLength(1);
    expect(disabledRun.requests[0].basename).toBeUndefined();
    expect(disabledRun.records[0].request.basename).toBeUndefined();

    // Explicit basename: false also omits basename.
    const explicitFalseRun = runExplicit({
      route: '/weather/*',
      module: 'weather/App',
      basename: false,
    });
    expect(explicitFalseRun.requests).toHaveLength(1);
    expect(explicitFalseRun.requests[0].basename).toBeUndefined();
    expect(explicitFalseRun.records[0].request.basename).toBeUndefined();
  });
});
