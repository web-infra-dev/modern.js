import fs from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, rs } from '@rstest/core';
import { logger } from '@modern-js/utils';
import { createInstance } from '@module-federation/enhanced/runtime';
import {
  cloneConfig,
  getMFConfig,
  isEdgeWorkerOnlyConfig,
  isWebWorkerTarget,
  moduleFederationConfigPlugin,
  patchMFConfig,
  patchWorkerMFConfig,
  setDefaultOptimizationTarget,
  skipByTarget,
} from './configPlugin';
import { moduleFederationSSRPlugin } from './ssrPlugin';

const serviceRuntimePluginPath = expect.stringMatching(
  /serviceRuntimePlugin(\.[cm]?[jt]s)?$/,
);

function createMockChain(
  target: string,
  initialOutput: Record<string, unknown> = {},
) {
  const outputValues = new Map<string, unknown>(Object.entries(initialOutput));
  const publicPath = rs.fn((val: unknown) =>
    outputValues.set('publicPath', val),
  );
  const targetFn = rs.fn();
  return {
    outputValues,
    publicPath,
    targetFn,
    chain: {
      get: (key: string) => (key === 'target' ? target : undefined),
      target: targetFn,
      externals: rs.fn(),
      watchOptions: rs.fn(),
      ignoreWarnings: rs.fn(),
      optimization: {
        delete: rs.fn(),
        splitChunks: { entries: () => ({}) },
        usedExports: rs.fn(),
      },
      output: {
        get: (key: string) => outputValues.get(key),
        set: (key: string, value: unknown) => outputValues.set(key, value),
        chunkLoadingGlobal: rs.fn(),
        uniqueName: rs.fn(),
        publicPath,
        chunkFilename: rs.fn(),
      },
    },
  };
}

async function runConfigPluginSetup(options: {
  originPluginOptions: Record<string, any>;
  modernConfig?: Record<string, any>;
  appContext?: Record<string, any>;
  userConfig?: Record<string, any>;
  distOutputDir?: string;
}) {
  const state: any = {
    originPluginOptions: options.originPluginOptions,
    userConfig: options.userConfig || {},
    assetResources: {},
    assetFileNames: {},
    distOutputDir: options.distOutputDir || '',
  };
  const configCallbacks: Array<() => any> = [];
  const chainCallbacks: Array<(chain: any) => void> = [];
  const serverPlugins: Array<(input: { plugins: unknown[] }) => any> = [];

  await moduleFederationConfigPlugin(state).setup!({
    getConfig: () => options.modernConfig || {},
    getAppContext: () => ({
      appDirectory: process.cwd(),
      metaName: 'modern-js',
      ...options.appContext,
    }),
    config: (cb: () => any) => configCallbacks.push(cb),
    modifyBundlerChain: (cb: (chain: any) => void) => chainCallbacks.push(cb),
    _internalRuntimePlugins: rs.fn(),
    _internalServerPlugins: (cb: any) => serverPlugins.push(cb),
  } as any);

  return { state, configCallbacks, chainCallbacks, serverPlugins };
}

afterEach(() => {
  rs.restoreAllMocks();
});

describe('patchMFConfig & configuration fidelity', () => {
  const baseMfConfig = {
    name: 'host',
    filename: 'remoteEntry.js',
    remotes: { remote: 'http://localhost:3000/remoteEntry.js' },
    shared: {
      react: { singleton: true, eager: true },
      'react-dom': { singleton: true, eager: true },
    },
  };

  it('preserves manifest, DTS, and explicit Bridge router options', () => {
    const config: any = {
      name: 'producer',
      manifest: { filePath: 'static' },
      dts: { consumeTypes: { runtimePkgs: ['custom-runtime'] } },
    };
    patchMFConfig(config, false);
    patchMFConfig(config, false);
    expect(config.manifest).toEqual({ filePath: 'static' });
    expect(config.bridge.enableBridgeRouter).toBe(false);
    expect(config.dts).toEqual({
      consumeTypes: { runtimePkgs: ['custom-runtime'] },
    });

    const explicit: any = {
      name: 'bridge',
      manifest: false,
      bridge: { enableBridgeRouter: true },
    };
    patchMFConfig(explicit, false);
    expect(explicit.manifest).toBe(false);
    expect(explicit.bridge.enableBridgeRouter).toBe(true);
  });

  it('patches server and client container configs and honors shareStrategy', () => {
    const serverCfg = JSON.parse(JSON.stringify(baseMfConfig));
    patchMFConfig(serverCfg, true);
    expect(serverCfg).toMatchObject({
      bridge: { enableBridgeRouter: false },
      dev: false,
      dts: false,
      library: { name: 'host', type: 'commonjs-module' },
      remoteType: 'script',
      shareStrategy: 'loaded-first',
      runtimePlugins: [
        require.resolve('@module-federation/node/runtimePlugin'),
        [serviceRuntimePluginPath, {}],
      ],
    });

    const clientCfg = JSON.parse(JSON.stringify(baseMfConfig));
    patchMFConfig(clientCfg, false);
    expect(clientCfg.runtimePlugins).toEqual([]);
    expect(clientCfg.shareStrategy).toBe('loaded-first');

    for (const isServer of [false, true]) {
      const explicit = patchMFConfig(
        {
          name: `explicit-${isServer}`,
          shareStrategy: 'version-first',
          runtimePlugins: ['custom-runtime-plugin'],
        },
        isServer,
      );
      expect(explicit.shareStrategy).toBe('version-first');
      expect(explicit.runtimePlugins).toContain('custom-runtime-plugin');

      const defaulted = patchMFConfig({ name: `def-${isServer}` }, isServer);
      const instance = createInstance({
        name: defaulted.name!,
        shareStrategy: defaulted.shareStrategy,
        shared: {
          inherited: { version: '1.0.0', lib: () => ({}) },
          explicit: {
            version: '1.0.0',
            lib: () => ({}),
            strategy: 'version-first',
          },
        },
      });
      expect(instance.options.shared.inherited[0].strategy).toBe(
        'loaded-first',
      );
      expect(instance.options.shared.explicit[0].strategy).toBe(
        'version-first',
      );
    }
  });

  it('clones function-valued options, prefers inline config, and reloads edited TS config', async () => {
    const getPublicPath = () => 'https://cdn.example.com/';
    const config = {
      name: 'test',
      getPublicPath,
      shared: { react: { singleton: true } },
      runtimePlugins: [['plugin', { nested: true }]],
    };
    const client = cloneConfig(config);
    const server = cloneConfig(config);
    client.shared.react.singleton = false;
    expect(server.shared.react.singleton).toBe(true);
    expect(client.getPublicPath).toBe(getPublicPath);
    expect(server.runtimePlugins).not.toBe(client.runtimePlugins);

    const inline = {
      name: 'inline',
      getPublicPath: 'function() { return "/"; }',
    };
    expect(
      await getMFConfig({ config: inline, configPath: '/missing.ts' }),
    ).toBe(inline);

    const dir = await mkdtemp(path.join(os.tmpdir(), 'modern-mf-reload-'));
    const configPath = path.join(dir, 'module-federation.config.ts');
    try {
      await writeFile(configPath, "export default { name: 'first' }");
      expect((await getMFConfig({ configPath })).name).toBe('first');
      await writeFile(configPath, "export default { name: 'second' }");
      expect((await getMFConfig({ configPath })).name).toBe('second');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.each([
    [
      false,
      false,
      true,
      false,
      { experiments: { optimization: { target: 'web' } } },
    ],
    [
      true,
      false,
      true,
      false,
      { experiments: { optimization: { target: 'web' } } },
    ],
    [
      true,
      true,
      true,
      false,
      { experiments: { optimization: { target: 'node' } } },
    ],
    [
      true,
      false,
      true,
      true,
      { experiments: { optimization: { target: 'webworker' } } },
    ],
    [true, true, false, false, { name: 'host' }],
  ] as const)(
    'setDefaultOptimizationTarget(ssr=%s, server=%s, auto=%s, worker=%s)',
    (ssr, server, auto, worker, expected) => {
      const cfg: any = { name: 'host' };
      setDefaultOptimizationTarget(cfg, ssr, server, auto, worker);
      expect(cfg).toMatchObject(expected);
    },
  );
});

describe('moduleFederationConfigPlugin setup & output paths', () => {
  it('aliases custom metaName without @<metaName>/runtime installed, toggles lazyCompilation, and enables Node SSR cache updates by default when compatible', async () => {
    const warnSpy = rs.spyOn(logger, 'warn').mockImplementation(() => {});
    const custom = await runConfigPluginSetup({
      originPluginOptions: { config: { name: 'host' } },
      appContext: { metaName: 'custom', appDirectory: os.tmpdir() },
    });
    const customAliases = custom.configCallbacks[0]().resolve.alias;
    for (const key of [
      '@custom/runtime/mf$',
      '@custom/runtime/mf/discovery$',
      '@custom/runtime/mf/provider$',
      '@custom/runtime/internal/mf/discovery$',
      '@custom/runtime/internal/mf/provider$',
      '@custom/runtime/data-loader$',
    ]) {
      const target = customAliases[key];
      expect(target).toContain('runtime');
      expect(target).not.toMatch(/\.node\.(?:m?js|cjs)$/);
    }
    const discoveryAliasTarget =
      customAliases['@custom/runtime/internal/mf/discovery$'];
    if (path.isAbsolute(discoveryAliasTarget)) {
      const discoverySource = await readFile(discoveryAliasTarget, 'utf8');
      expect(discoverySource).not.toContain('registry.node');
      expect(discoverySource).not.toContain('node:async_hooks');
    }

    const producer = await runConfigPluginSetup({
      originPluginOptions: {
        config: { name: 'remote', exposes: { './Button': './src/Button' } },
      },
      modernConfig: { tools: { devServer: { headers: {} } } },
    });
    expect(producer.configCallbacks[0]().dev).toMatchObject({
      assetPrefix: 'auto',
      lazyCompilation: false,
    });
    expect(warnSpy).toHaveBeenCalledTimes(1);

    warnSpy.mockClear();
    const consumer = await runConfigPluginSetup({
      originPluginOptions: {
        config: {
          name: 'host',
          remotes: { remote: 'http://localhost:3000/r.js' },
        },
      },
      modernConfig: {
        dev: { assetPrefix: 'http://localhost:3001/', lazyCompilation: true },
      },
    });
    expect(consumer.configCallbacks[0]().dev).toMatchObject({
      assetPrefix: 'http://localhost:3001/',
      lazyCompilation: true,
    });
    expect(warnSpy).not.toHaveBeenCalled();

    const defaultSsrHost = await runConfigPluginSetup({
      originPluginOptions: {
        config: { name: 'default_ssr_host' },
      },
      modernConfig: { server: { ssr: true } },
    });
    expect(defaultSsrHost.state.enableNodeSsrCacheUpdates).toBe(true);
    expect(defaultSsrHost.serverPlugins).toHaveLength(1);

    const manifestFalseHost = await runConfigPluginSetup({
      originPluginOptions: {
        config: { name: 'manifest_false_host', manifest: false },
      },
      modernConfig: { server: { ssr: true } },
    });
    expect(manifestFalseHost.state.enableNodeSsrCacheUpdates).toBe(false);
    expect(manifestFalseHost.serverPlugins).toHaveLength(0);
  });

  it.each([
    [
      'node',
      '/final/server-output',
      { root: 'build', server: 'ssr' },
      '/final/server-output',
    ],
    [
      'node',
      undefined,
      { root: 'build', server: 'ssr' },
      path.resolve('/project/build/ssr'),
    ],
    [
      'node',
      undefined,
      { root: '/external/build', server: 'server-render' },
      path.resolve('/external/build/server-render'),
    ],
    ['node', undefined, {}, path.resolve('/project/dist/bundles')],
    ['web', undefined, { root: 'build', server: 'ssr' }, '/project/build'],
  ] as const)(
    'resolves %s output directory ($3)',
    async (target, outputPath, distPath, expected) => {
      const { state, chainCallbacks } = await runConfigPluginSetup({
        originPluginOptions: { config: { name: 'output-path', dts: false } },
        modernConfig: { server: { ssr: true }, output: { distPath } },
        appContext: {
          appDirectory: '/project',
          distDirectory: distPath.root?.startsWith('/')
            ? distPath.root
            : `/project/${distPath.root || 'dist'}`,
          port: 8080,
        },
      });
      const { chain } = createMockChain(
        target,
        outputPath ? { path: outputPath } : {},
      );
      chainCallbacks[0](chain);
      expect(
        target === 'web'
          ? state.distOutputDir
          : state.userConfig.ssr.distOutputDir,
      ).toBe(expected);
    },
  );

  it('uses the resolved development port from appContext', async () => {
    rs.stubEnv('NODE_ENV', 'development');
    try {
      const { chainCallbacks } = await runConfigPluginSetup({
        originPluginOptions: { config: { name: 'port-test', dts: false } },
        modernConfig: { server: { port: 8080 } },
        appContext: { port: 8081, distDirectory: '/project/build' },
      });
      const { chain, publicPath } = createMockChain('web', {
        publicPath: 'auto',
      });
      chainCallbacks[0](chain);
      expect(publicPath).toHaveBeenCalledWith('http://localhost:8081/');
    } finally {
      rs.unstubAllEnvs();
    }
  });

  it('binds Service policies safely across Node and browser without leaking private headers', async () => {
    const privateServices = {
      'weather/App': {
        timeoutMs: 15000,
        direct: true,
        credentials: 'include' as const,
        headers: { 'x-browser-tenant': 'public-tenant' },
        serviceHeaders: { authorization: 'private-test-value' },
        forwardHeaders: ['cookie'],
      },
    };
    const withPolicy = await runConfigPluginSetup({
      originPluginOptions: {
        config: {
          name: 'host',
          shareStrategy: 'version-first',
          remotes: { weather: 'producer@https://assets.test/mf-manifest.json' },
        },
        services: privateServices,
      },
    });
    const browserPlugins = JSON.stringify(
      withPolicy.state.csrConfig.runtimePlugins,
    );
    expect(browserPlugins).toContain('/_modern/mf/service/');
    expect(browserPlugins).toContain('weather/App');
    expect(browserPlugins).toContain('"direct":true');
    expect(browserPlugins).toContain('"credentials":"include"');
    expect(browserPlugins).toContain('"x-browser-tenant":"public-tenant"');
    expect(browserPlugins).not.toContain('private-test-value');
    expect(browserPlugins).not.toContain('cookie');
    expect(withPolicy.state.ssrConfig.shareStrategy).toBe('version-first');
    expect(
      withPolicy.serverPlugins[0]({ plugins: [] }).plugins[0].options.services,
    ).toEqual(privateServices);

    const noRemotes = await runConfigPluginSetup({
      originPluginOptions: {
        config: { name: 'ordinary-host', shareStrategy: 'version-first' },
      },
    });
    patchMFConfig(noRemotes.state.ssrConfig, true);
    expect(noRemotes.state.ssrConfig.runtimePlugins).toContainEqual([
      serviceRuntimePluginPath,
      {},
    ]);
    expect(noRemotes.serverPlugins).toHaveLength(0);
  });

  it('keeps autoShared disabled by default and injects React singletons only when opted in', async () => {
    const tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'mf-config-autoshared-'),
    );
    try {
      fs.writeFileSync(
        path.join(tmpDir, 'package.json'),
        JSON.stringify({
          name: 'autoshared-config-test',
          dependencies: {
            react: '^19.3.1',
            'react-dom': '^19.3.1',
            lodash: '^4.17.21',
          },
        }),
      );

      // 1. Omitted autoShared defaults to false (does not auto-inject React, still resolves manual shared)
      const omitted = await runConfigPluginSetup({
        originPluginOptions: {
          config: {
            name: 'host_default_off',
            shared: { lodash: { singleton: true } },
          },
        },
        appContext: { appDirectory: tmpDir },
      });
      for (const cfg of [
        omitted.state.csrConfig,
        omitted.state.ssrConfig,
        omitted.state.workerConfig,
      ]) {
        expect(cfg.shared).toEqual({
          lodash: { singleton: true, requiredVersion: '^4.17.21' },
        });
      }

      // 2. autoShared: { react: false } behaves like disabled while still resolving manual shared versions
      const reactDisabled = await runConfigPluginSetup({
        originPluginOptions: {
          autoShared: { react: false },
          config: {
            name: 'host_react_off',
            shared: { lodash: { singleton: true } },
          },
        },
        appContext: { appDirectory: tmpDir },
      });
      expect(reactDisabled.state.csrConfig.shared).toEqual({
        lodash: { singleton: true, requiredVersion: '^4.17.21' },
      });

      // 3. Explicit autoShared: true injects react, react-dom, and react-dom/client singletons
      const optedIn = await runConfigPluginSetup({
        originPluginOptions: {
          autoShared: true,
          config: {
            name: 'host_opt_in',
            shared: { lodash: { singleton: true } },
          },
        },
        appContext: { appDirectory: tmpDir },
      });
      for (const cfg of [
        optedIn.state.csrConfig,
        optedIn.state.ssrConfig,
        optedIn.state.workerConfig,
      ]) {
        expect(cfg.shared).toEqual({
          lodash: { singleton: true, requiredVersion: '^4.17.21' },
          react: { singleton: true, requiredVersion: '^19.3.1' },
          'react-dom': { singleton: true, requiredVersion: '^19.3.1' },
          'react-dom/client': { singleton: true, requiredVersion: '^19.3.1' },
        });
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Edge / webworker Service mode & Bridge metadata options', () => {
  it('patches worker MF config (including array shared -> eager: true) and detects Edge-only configs', () => {
    expect(isWebWorkerTarget('webworker')).toBe(true);
    expect(isWebWorkerTarget('web-worker')).toBe(true);
    expect(isWebWorkerTarget(['web-worker', 'es2022'])).toBe(true);
    expect(isWebWorkerTarget('web')).toBe(false);
    expect(skipByTarget('web-worker')).toBe(false);
    expect(isEdgeWorkerOnlyConfig({ deploy: { worker: { ssr: true } } })).toBe(
      true,
    );
    expect(isEdgeWorkerOnlyConfig({ server: { ssr: true } })).toBe(false);

    const config: any = {
      name: 'edge_app',
      exposes: { './App': './src/ServiceApp.tsx' },
      remotes: { weather: 'weather@https://weather.example/mf-manifest.json' },
      shared: ['react', { 'react-dom': { singleton: true } }],
      library: { type: 'commonjs-module', name: 'edge_app' },
      experiments: { externalRuntime: true, provideExternalRuntime: true },
    };
    patchWorkerMFConfig(config);
    expect(config.exposes).toBeUndefined();
    expect(config.library).toBeUndefined();
    expect(config.manifest).toBe(false);
    expect(config.shared).toEqual([
      { react: { eager: true } },
      { 'react-dom': { singleton: true, eager: true } },
    ]);
    expect(JSON.stringify(config.runtimePlugins)).not.toContain(
      '@module-federation/node',
    );
  });

  it('generates Edge producer entry, validates isService exposes, injects finalized manifest into hashed worker assets, and supports direct/CORS options', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-edge-all-'));
    try {
      const distDir = path.join(tmpDir, 'dist');
      const internalDir = path.join(tmpDir, '.modern-js');
      const { state, chainCallbacks, serverPlugins } =
        await runConfigPluginSetup({
          originPluginOptions: {
            config: {
              name: 'edge_producer',
              exposes: { './App': './src/ServiceApp.tsx' },
              manifest: { filePath: 'custom', fileName: 'my-manifest.json' },
            },
            serviceProvider: {
              origin: 'https://edge.example.com',
              cache: { maxAgeMs: 5000 },
              cors: ['https://static-csr.example.com'],
            },
          },
          userConfig: { ssr: true },
          distOutputDir: distDir,
          modernConfig: {
            server: { ssr: { mode: 'stream' } },
            deploy: { worker: { ssr: true } },
          },
          appContext: {
            appDirectory: tmpDir,
            distDirectory: distDir,
            internalDirectory: internalDir,
          },
        });

      expect(serverPlugins).toHaveLength(0);
      expect(state.csrConfig.manifest.collectBridgeMetadata).toBe(true);

      const { chain, outputValues, targetFn } = createMockChain('web-worker');
      chainCallbacks[0](chain);
      expect(targetFn).not.toHaveBeenCalled();
      expect(outputValues.get('asyncChunks')).toBe(false);
      const generated = fs.readFileSync(state.edgeServiceEntryPath, 'utf8');
      expect(generated).toContain('custom/my-manifest.json');
      expect(generated).toContain(
        'const cors = ["https://static-csr.example.com"];',
      );

      const additionalData = state.csrConfig.manifest.additionalData;
      await expect(
        additionalData({
          stats: {
            metaData: {},
            exposes: [{ name: 'Btn', path: './Btn', isService: false }],
          },
        }),
      ).rejects.toThrow(/must set 'isService: true'/);

      const validStats = await additionalData({
        stats: {
          metaData: {},
          exposes: [
            { name: 'App', path: './App', render: 'bridge', isService: true },
          ],
        },
      });
      expect(validStats.metaData.serviceBaseUrl).toBe(
        'https://edge.example.com/',
      );

      // Hashed worker asset sentinel injection & second-run failure check
      const workerOutDir = path.join(distDir, 'worker');
      const nestedDir = path.join(workerOutDir, 'chunks');
      fs.mkdirSync(nestedDir, { recursive: true });
      fs.mkdirSync(path.join(distDir, 'custom'), { recursive: true });
      const hashedFile = path.join(
        nestedDir,
        'mf-service-provider.abc12345.js',
      );
      fs.writeFileSync(
        hashedFile,
        'const manifest = JSON.parse("__MODERN_MF_EDGE_MANIFEST_JSON__");',
      );
      state.workerDistOutputDir = workerOutDir;
      state.assetResources.browser = {
        manifest: {
          filename: 'custom/my-manifest.json',
          data: {
            id: 'edge_producer',
            name: 'edge_producer',
            metaData: { remoteEntry: { name: 'remoteEntry.js', path: '' } },
            exposes: [],
            shared: [],
            remotes: [],
          },
        },
      };

      const afterBuildHooks: Array<() => Promise<void>> = [];
      const ssrServerPlugins = rs.fn();
      await moduleFederationSSRPlugin(state).setup!({
        getConfig: () => ({
          server: { ssr: { mode: 'stream' } },
          deploy: { worker: { ssr: true } },
        }),
        getAppContext: () => ({
          appDirectory: tmpDir,
          distDirectory: distDir,
          metaName: 'modern-js',
        }),
        config: rs.fn(),
        modifyBundlerChain: rs.fn(),
        _internalRuntimePlugins: rs.fn(),
        _internalServerPlugins: ssrServerPlugins,
        onAfterBuild: (cb: () => Promise<void>) => afterBuildHooks.push(cb),
        onDevCompileDone: rs.fn(),
      } as any);
      expect(ssrServerPlugins).not.toHaveBeenCalled();

      await afterBuildHooks[0]();
      expect(fs.readFileSync(hashedFile, 'utf8')).toContain('edge_producer');
      await expect(afterBuildHooks[0]()).rejects.toThrow(
        /Failed to inject finalized manifest/,
      );

      // Explicit collectBridgeMetadata: false + pure-CSR direct: true
      const disabledMeta = await runConfigPluginSetup({
        originPluginOptions: {
          config: {
            name: 'non_bridge',
            exposes: { './Util': './src/u.ts' },
            manifest: { collectBridgeMetadata: false },
          },
          services: {
            '*': {
              direct: true,
              timeoutMs: 12000,
              serviceHeaders: { authorization: 'never-in-browser' },
            },
          },
        },
        appContext: { appDirectory: tmpDir },
      });
      expect(disabledMeta.state.csrConfig.manifest.collectBridgeMetadata).toBe(
        false,
      );
      const browserDirect = JSON.stringify(
        disabledMeta.state.csrConfig.runtimePlugins,
      );
      expect(browserDirect).toContain('"direct":true');
      expect(browserDirect).not.toContain('never-in-browser');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('CSR Host early HTML <head> Service App prefetch bootstrap', () => {
  it('injects inline <head> prefetch bootstrap only on CSR Hosts, escapes XSS, and prefetches matched configured & discovered Service routes', async () => {
    // 1. SSR Host does NOT inject CSR early prefetch script tag
    const ssrHost = await runConfigPluginSetup({
      originPluginOptions: {
        config: {
          name: 'ssr_host',
          remotes: {
            orders: 'vmok_orders@https://cdn.test/vmok-manifest.json',
          },
        },
        servicePrefetch: {
          routes: [{ route: '/orders/*', module: 'orders/App' }],
        },
      },
      modernConfig: { server: { ssr: true } },
    });
    expect(ssrHost.configCallbacks[0]().html).toBeUndefined();

    // 2. CSR Host with servicePrefetch: false disables injection
    const optedOutCsr = await runConfigPluginSetup({
      originPluginOptions: {
        config: {
          name: 'csr_opted_out',
          remotes: {
            orders: 'vmok_orders@https://cdn.test/vmok-manifest.json',
          },
        },
        servicePrefetch: false,
      },
    });
    expect(optedOutCsr.configCallbacks[0]().html).toBeUndefined();

    // 3. CSR Host injects inline <head> bootstrap without leaking private serviceHeaders
    const csrHost = await runConfigPluginSetup({
      originPluginOptions: {
        config: {
          name: 'csr_host',
          remotes: {
            orders: 'vmok_orders@https://cdn.test/orders/vmok-manifest.json',
          },
        },
        services: {
          '*': {
            headers: { 'x-app': 'csr-shell' },
            serviceHeaders: { authorization: 'server-private-secret' },
          },
          'orders/App': {
            direct: true,
            credentials: 'include',
            headers: { 'x-tenant': 'acme' },
          },
        },
        servicePrefetch: {
          ttlMs: 12000,
          routes: [
            {
              route: '/orders/*',
              module: 'orders/App',
              props: { unsafe: '</script><script>evil()</script>' },
            },
          ],
        },
      },
    });

    const csrReturnedConfig = csrHost.configCallbacks[0]();
    const tags = csrReturnedConfig.html?.tags;
    expect(tags).toHaveLength(1);
    expect(tags[0]).toMatchObject({
      tag: 'script',
      head: true,
      append: true,
      attrs: { 'data-mf-service-prefetch': '' },
    });
    const scriptSource: string = tags[0].children;
    expect(scriptSource).not.toContain('server-private-secret');
    expect(scriptSource).not.toContain('</script>');

    // Execute the actual inline <head> script against a simulated browser window!
    const fetchCalls: Array<{ url: string; init: RequestInit }> = [];
    const mockWin: Record<string, any> = {
      location: new URL('https://csr-host.example/orders/detail/42?tab=items'),
      fetch: rs.fn(async (url: string, init: RequestInit) => {
        fetchCalls.push({ url, init });
        return new Response('', { status: 200 });
      }),
      __FEDERATION__: {
        moduleInfo: {
          'vmok_orders:https://cdn.test/orders/vmok-manifest.json': {
            serviceBaseUrl:
              'https://orders.service.example/_modern/mf/service/',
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
      document: {
        readyState: 'interactive',
        querySelector: () => ({ nonce: 'csp-nonce-1' }),
      },
    };

    new Function('window', scriptSource)(mockWin);

    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0].url).toBe(
      'https://orders.service.example/_modern/mf/service/App',
    );
    expect(fetchCalls[0].init.credentials).toBe('include');
    expect(fetchCalls[0].init.headers).toMatchObject({
      'x-app': 'csr-shell',
      'x-tenant': 'acme',
      'content-type': 'application/json',
      accept: 'application/x-ndjson',
    });
    const sentBody = JSON.parse(fetchCalls[0].init.body as string);
    expect(sentBody).toMatchObject({
      protocol: 'module-federation/bridge-ssr/producer/v1',
      request: {
        moduleName: 'orders/App',
        url: 'https://csr-host.example/orders/detail/42?tab=items',
        basename: '/orders',
        nonce: 'csp-nonce-1',
        props: { unsafe: '</script><script>evil()</script>' },
      },
    });
    expect(mockWin.__MF_BRIDGE_PREFETCH__).toHaveLength(1);
    clearTimeout(mockWin.__MF_BRIDGE_PREFETCH__[0].timer);

    // 4. Auto-identifies Service App routes from HTML-injected __MODERN_DISCOVERY_DATA__
    // while skipping non-Service remote routes, and supports deferred readystatechange!
    const autoDiscoveryCsr = await runConfigPluginSetup({
      originPluginOptions: {
        config: { name: 'discovery_csr_host' },
        discovery: true,
      },
    });
    const autoScript: string =
      autoDiscoveryCsr.configCallbacks[0]().html.tags[0].children;
    const listeners: Record<string, () => void> = {};
    const autoFetchCalls: Array<{ url: string; init: RequestInit }> = [];
    const deferredWin: Record<string, any> = {
      location: new URL('https://csr-host.example/billing/invoices'),
      fetch: rs.fn(async (url: string, init: RequestInit) => {
        autoFetchCalls.push({ url, init });
        return new Response('', { status: 200 });
      }),
      document: {
        readyState: 'loading',
        addEventListener: (evt: string, cb: () => void) => {
          listeners[evt] = cb;
        },
        removeEventListener: rs.fn(),
        querySelector: () => null,
        getElementById: () => null,
      },
    };

    // Snapshot not injected yet when <head> tag executes
    new Function('window', autoScript)(deferredWin);
    expect(autoFetchCalls).toHaveLength(0);

    // Gateway injects snapshot + discovery routes at end of <body> before interactive
    deferredWin.__MODERN_DISCOVERY_DATA__ = {
      version: 1,
      mounts: {
        root: {
          routes: [
            {
              route: '/billing/*',
              moduleName: 'billing_remote',
              expose: './App',
              versionOrUrl: '1.0.0',
            },
            {
              route: '/legacy/*',
              moduleName: 'legacy_remote',
              expose: './Widget',
              versionOrUrl: '1.0.0',
            },
          ],
        },
      },
    };
    deferredWin.__FEDERATION__ = {
      moduleInfo: {
        'billing_remote:1.0.0': {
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
        'legacy_remote:1.0.0': {
          modules: [{ moduleName: 'Widget', modulePath: './Widget' }],
        },
      },
    };
    deferredWin.document.readyState = 'interactive';
    listeners.readystatechange?.();

    expect(autoFetchCalls).toHaveLength(1);
    expect(autoFetchCalls[0].url).toBe(
      'https://csr-host.example/_modern/mf/service/billing_remote%2FApp',
    );
    const autoBody = JSON.parse(autoFetchCalls[0].init.body as string);
    expect(autoBody.request).toMatchObject({
      moduleName: 'billing_remote/App',
      basename: '/billing',
    });
    clearTimeout(deferredWin.__MF_BRIDGE_PREFETCH__[0].timer);
  });

  it('validates and serializes serviceProvider.forwardHeaders and localBundles into Node serviceProviderPlugin and Edge entry', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-sp-headers-'));
    try {
      const distDir = path.join(tmpDir, 'dist');
      const internalDir = path.join(tmpDir, '.modern-js');
      const { serverPlugins } = await runConfigPluginSetup({
        originPluginOptions: {
          config: {
            name: 'node_producer',
            exposes: { './App': './src/ServiceApp.tsx' },
          },
          serviceProvider: {
            origin: 'https://service.example.com',
            forwardHeaders: ['Cookie', 'Accept-Language', 'X-GW-*', 'cookie'],
            localBundles: true,
          },
        },
        modernConfig: {
          server: { ssr: { mode: 'stream' }, baseUrl: '/app' },
          output: { distPath: { server: 'custom-bundles' } },
        },
        appContext: {
          appDirectory: tmpDir,
          distDirectory: distDir,
          internalDirectory: internalDir,
        },
      });

      expect(serverPlugins).toHaveLength(2);
      const registered: any[] = [];
      serverPlugins[0]({ plugins: registered });
      expect(registered).toHaveLength(1);
      expect(registered[0].options).toMatchObject({
        basePaths: ['/app/'],
        serverBundleDir: 'custom-bundles',
        localBundles: true,
        forwardHeaders: ['cookie', 'accept-language', 'x-gw-*'],
      });
      // Must be 100% JSON-serializable for generated server bootstrap code.
      expect(JSON.parse(JSON.stringify(registered[0].options))).toEqual(
        registered[0].options,
      );

      // Edge Worker entry also receives serialized forwardHeaders.
      const edgeRun = await runConfigPluginSetup({
        originPluginOptions: {
          config: {
            name: 'edge_headers_producer',
            exposes: { './App': './src/ServiceApp.tsx' },
          },
          serviceProvider: {
            origin: 'https://edge.example.com',
            forwardHeaders: ['Cookie', 'x-tt-env', 'x-gw-*'],
          },
        },
        userConfig: { ssr: true },
        distOutputDir: distDir,
        modernConfig: {
          server: { ssr: { mode: 'stream' } },
          deploy: { worker: { ssr: true } },
        },
        appContext: {
          appDirectory: tmpDir,
          distDirectory: distDir,
          internalDirectory: internalDir,
        },
      });
      const { chain } = createMockChain('web-worker');
      edgeRun.chainCallbacks[0](chain);
      const generated = fs.readFileSync(
        edgeRun.state.edgeServiceEntryPath,
        'utf8',
      );
      expect(generated).toContain(
        'const forwardHeaders = ["cookie","x-tt-env","x-gw-*"];',
      );

      // Reject non-serializable functions and invalid wildcard patterns in CLI config.
      for (const invalid of [
        (() => true) as any,
        ['*'],
        ['x-*-bad'],
        ['   '],
        [123 as any],
      ]) {
        await expect(
          runConfigPluginSetup({
            originPluginOptions: {
              config: {
                name: 'bad_producer',
                exposes: { './App': './src/ServiceApp.tsx' },
              },
              serviceProvider: {
                origin: 'https://service.example.com',
                forwardHeaders: invalid,
              },
            },
            modernConfig: { server: { ssr: { mode: 'stream' } } },
          }),
        ).rejects.toThrow(/forwardHeaders/);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('validates and serializes serviceProvider.cache.varyHeaders into Node serviceProviderPlugin and Edge entry', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-sp-vary-'));
    try {
      const distDir = path.join(tmpDir, 'dist');
      const internalDir = path.join(tmpDir, '.modern-js');
      const { serverPlugins } = await runConfigPluginSetup({
        originPluginOptions: {
          config: {
            name: 'node_vary_producer',
            exposes: { './App': './src/ServiceApp.tsx' },
          },
          serviceProvider: {
            origin: 'https://service.example.com',
            forwardHeaders: ['cookie', 'accept-language', 'x-region-*'],
            cache: {
              maxAgeMs: 30_000,
              varyHeaders: [
                ' Accept-Language ',
                'X-Region-*',
                'accept-language',
              ],
            },
          },
        },
        modernConfig: {
          server: { ssr: { mode: 'stream' } },
        },
        appContext: {
          appDirectory: tmpDir,
          distDirectory: distDir,
          internalDirectory: internalDir,
        },
      });

      const registered: any[] = [];
      serverPlugins[0]({ plugins: registered });
      expect(registered[0].options.cache).toEqual({
        maxAgeMs: 30_000,
        varyHeaders: ['accept-language', 'x-region-*'],
      });
      expect(JSON.parse(JSON.stringify(registered[0].options))).toEqual(
        registered[0].options,
      );

      // Edge Worker entry receives normalized cache.varyHeaders (including empty array []).
      const edgeRun = await runConfigPluginSetup({
        originPluginOptions: {
          config: {
            name: 'edge_vary_producer',
            exposes: { './App': './src/ServiceApp.tsx' },
          },
          serviceProvider: {
            origin: 'https://edge.example.com',
            forwardHeaders: ['cookie', 'accept-language'],
            cache: {
              maxAgeMs: 60_000,
              varyHeaders: ['Accept-Language'],
            },
          },
        },
        userConfig: { ssr: true },
        distOutputDir: distDir,
        modernConfig: {
          server: { ssr: { mode: 'stream' } },
          deploy: { worker: { ssr: true } },
        },
        appContext: {
          appDirectory: tmpDir,
          distDirectory: distDir,
          internalDirectory: internalDir,
        },
      });
      const { chain } = createMockChain('web-worker');
      edgeRun.chainCallbacks[0](chain);
      const generated = fs.readFileSync(
        edgeRun.state.edgeServiceEntryPath,
        'utf8',
      );
      expect(generated).toContain(
        'const cache = {"maxAgeMs":60000,"varyHeaders":["accept-language"]};',
      );

      // Reject non-serializable or invalid varyHeaders patterns at CLI config time.
      for (const invalid of [
        (() => true) as any,
        ['*'],
        ['bad header'],
        ['x-*-y'],
        [''],
      ]) {
        await expect(
          runConfigPluginSetup({
            originPluginOptions: {
              config: {
                name: 'bad_vary_producer',
                exposes: { './App': './src/ServiceApp.tsx' },
              },
              serviceProvider: {
                origin: 'https://service.example.com',
                cache: {
                  maxAgeMs: 60_000,
                  varyHeaders: invalid,
                },
              },
            },
            modernConfig: { server: { ssr: { mode: 'stream' } } },
          }),
        ).rejects.toThrow(/varyHeaders/);
      }

      // Reject invalid serviceProvider.cache shape, numeric limits, runtime, or non-serializable fields at CLI config time.
      for (const [invalidCache, expectedPattern] of [
        [null, /plain configuration object/],
        [[], /plain configuration object/],
        ['60000', /plain configuration object/],
        [{}, /maxAgeMs/],
        [{ maxAgeMs: 0 }, /maxAgeMs/],
        [{ maxAgeMs: -1 }, /maxAgeMs/],
        [{ maxAgeMs: 1.5 }, /maxAgeMs/],
        [{ maxAgeMs: Number.NaN }, /maxAgeMs/],
        [{ maxAgeMs: Number.POSITIVE_INFINITY }, /maxAgeMs/],
        [{ maxAgeMs: Number.MAX_SAFE_INTEGER + 1 }, /maxAgeMs/],
        [{ maxAgeMs: 1000, maxEntries: 0 }, /maxEntries/],
        [{ maxAgeMs: 1000, maxBytes: -10 }, /maxBytes/],
        [{ maxAgeMs: 1000, maxEntryBytes: 1.5 }, /maxEntryBytes/],
        [
          { maxAgeMs: 1000, maxBytes: 100, maxEntryBytes: 101 },
          /maxEntryBytes must not exceed maxBytes/,
        ],
        [{ maxAgeMs: 1000, runtime: 'deno' }, /runtime/],
        [{ maxAgeMs: 1000, customFn: () => true }, /JSON-serializable/],
      ] as Array<[any, RegExp]>) {
        await expect(
          runConfigPluginSetup({
            originPluginOptions: {
              config: {
                name: 'bad_cache_producer',
                exposes: { './App': './src/ServiceApp.tsx' },
              },
              serviceProvider: {
                origin: 'https://service.example.com',
                cache: invalidCache,
              },
            },
            modernConfig: { server: { ssr: { mode: 'stream' } } },
          }),
        ).rejects.toThrow(expectedPattern);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
