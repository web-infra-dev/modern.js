import fs from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, rs } from '@rstest/core';
import { logger } from '@modern-js/utils';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import { createInstance } from '@module-federation/enhanced/runtime';
import { createBridgeServiceHandler } from '@module-federation/react/service';
import {
  hasServiceConfig,
  registerServiceConfig,
  unregisterServiceConfig,
} from '@modern-js/plugin-module-federation/service';
import { createEdgeBridgeServiceIngressMiddleware } from '../server/edgeService';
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
        serviceBrowser: privateServices,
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
      JSON.stringify(withPolicy.serverPlugins[0]({ plugins: [] })),
    ).not.toContain('private-test-value');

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
            service: {
              origin: 'https://edge.example.com',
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
      expect(generated).toContain('const governance = undefined;');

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
          serviceBrowser: {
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

    // 2. CSR Host with ordinary remotes or discovery ONLY (no explicit Service config)
    // must NOT inject @module-federation/react/service/plugin or <script data-mf-service-prefetch>
    const plainRemotesCsr = await runConfigPluginSetup({
      originPluginOptions: {
        config: {
          name: 'csr_plain_remotes',
          remotes: {
            orders: 'vmok_orders@https://cdn.test/vmok-manifest.json',
          },
        },
      },
    });
    expect(plainRemotesCsr.configCallbacks[0]().html).toBeUndefined();
    expect(
      JSON.stringify(plainRemotesCsr.state.csrConfig.runtimePlugins || []),
    ).not.toContain('service-plugin');
    expect(plainRemotesCsr.serverPlugins).toHaveLength(0);

    // 2a. Presence of ordinary server/modern.server.ts WITHOUT explicit moduleFederation.service
    // must NOT inject @module-federation/react/service/plugin or <head> Service prefetch into client;
    // explicitly enabling moduleFederation.service: true enables both client plugin and <head> script.
    const serverFileAppDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'mf-ordinary-modern-server-'),
    );
    try {
      const serverDir = path.join(serverFileAppDir, 'server');
      fs.mkdirSync(serverDir, { recursive: true });
      fs.writeFileSync(
        path.join(serverDir, 'modern.server.ts'),
        'export default { middleware: [] };',
      );
      const withOrdinaryServerFile = await runConfigPluginSetup({
        originPluginOptions: {
          config: {
            name: 'csr_with_ordinary_server_ts',
            remotes: {
              orders: 'vmok_orders@https://cdn.test/vmok-manifest.json',
            },
          },
        },
        appContext: { appDirectory: serverFileAppDir },
      });
      expect(withOrdinaryServerFile.configCallbacks[0]().html).toBeUndefined();
      expect(
        JSON.stringify(
          withOrdinaryServerFile.state.csrConfig.runtimePlugins || [],
        ),
      ).not.toContain('service-plugin');

      const withExplicitService = await runConfigPluginSetup({
        originPluginOptions: {
          config: {
            name: 'csr_with_explicit_service',
            remotes: {
              orders: 'vmok_orders@https://cdn.test/vmok-manifest.json',
            },
          },
          service: true,
        },
        appContext: { appDirectory: serverFileAppDir },
      });
      expect(
        JSON.stringify(
          withExplicitService.state.csrConfig.runtimePlugins || [],
        ),
      ).toContain('service-plugin');
      expect(withExplicitService.configCallbacks[0]().html?.tags).toHaveLength(
        1,
      );
      expect(
        withExplicitService.configCallbacks[0]().html?.tags?.[0]?.attrs,
      ).toEqual({ 'data-mf-service-prefetch': '' });
    } finally {
      fs.rmSync(serverFileAppDir, { recursive: true, force: true });
    }

    // 2b. CSR Host with servicePrefetch: false disables injection even with service enabled
    const optedOutCsr = await runConfigPluginSetup({
      originPluginOptions: {
        config: {
          name: 'csr_opted_out',
          remotes: {
            orders: 'vmok_orders@https://cdn.test/vmok-manifest.json',
          },
        },
        service: true,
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
        serviceBrowser: {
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

    // 4. Discovery alone does NOT inject <head> Service prefetch; enabling servicePrefetch
    // auto-identifies Service App routes from HTML-injected __MODERN_DISCOVERY_DATA__
    // while skipping non-Service remote routes, and supports deferred readystatechange!
    const discoveryOnlyCsr = await runConfigPluginSetup({
      originPluginOptions: {
        config: { name: 'discovery_only_csr_host' },
        discovery: true,
      },
    });
    expect(discoveryOnlyCsr.configCallbacks[0]().html).toBeUndefined();
    expect(
      JSON.stringify(discoveryOnlyCsr.state.csrConfig.runtimePlugins || []),
    ).not.toContain('service-plugin');

    const autoDiscoveryCsr = await runConfigPluginSetup({
      originPluginOptions: {
        config: { name: 'discovery_csr_host' },
        discovery: true,
        servicePrefetch: true,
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

  it('publishes the Service contract in manifest metadata, not generated server policy', async () => {
    const run = await runConfigPluginSetup({
      originPluginOptions: {
        service: {
          origin: 'https://service.example.com',
          paths: { './App': 'render/App' },
          forwardHeaders: ['Cookie', 'Accept-Language', 'x-gw-*', 'cookie'],
        },
        config: {
          name: 'producer',
          exposes: { './App': './src/ServiceApp.tsx' },
        },
      },
      modernConfig: { server: { ssr: true } },
    });
    const { chain } = createMockChain('node', {
      path: '/tmp/mf-service-build',
    });
    run.chainCallbacks[0](chain);
    const stats = await run.state.csrConfig.manifest.additionalData({
      stats: {
        metaData: {},
        exposes: [{ name: 'App', path: './App', render: 'bridge' }],
      },
    });
    expect(stats.metaData).toEqual({
      serviceBaseUrl: 'https://service.example.com/',
      serviceForwardHeaders: ['cookie', 'accept-language', 'x-gw-*'],
    });
    expect(stats.exposes[0].servicePath).toBe('render/App');
    const plugins = run.serverPlugins[0]({ plugins: [] }).plugins;
    expect(plugins[0].options).not.toHaveProperty('forwardHeaders');
    expect(plugins[0].options).not.toHaveProperty('cache');
  });

  it('accepts service: true and rejects server-only or invalid contract fields', async () => {
    const config = {
      name: 'producer',
      exposes: { './App': './src/ServiceApp.tsx' },
    };
    const run = await runConfigPluginSetup({
      originPluginOptions: { config, service: true },
    });
    expect(run.serverPlugins).toHaveLength(1);
    for (const invalid of [
      { forwardHeaders: ['*'] },
      { forwardHeaders: () => true },
      { cors: true },
      { cache: {} },
      { localBundles: true },
      { paths: 123 },
    ]) {
      await expect(
        runConfigPluginSetup({
          originPluginOptions: { config, service: invalid },
        }),
      ).rejects.toThrow();
    }
  });

  it('statically imports modern.server.ts into Edge service producer and SSR runtime entries', async () => {
    const appDirectory = fs.mkdtempSync(
      path.join(os.tmpdir(), 'mf-worker-policy-'),
    );
    try {
      const serverDirectory = path.join(appDirectory, 'server');
      fs.mkdirSync(serverDirectory);
      const serverConfig = path.join(serverDirectory, 'modern.server.ts');
      fs.writeFileSync(
        serverConfig,
        'export default { mfService: { provider: { cors: true } } };',
      );
      const run = await runConfigPluginSetup({
        originPluginOptions: {
          config: {
            name: 'producer',
            exposes: { './App': './src/ServiceApp.tsx' },
          },
          service: true,
        },
        userConfig: { ssr: true },
        modernConfig: { deploy: { worker: { ssr: true } } },
        appContext: { appDirectory },
      });
      run.chainCallbacks[0](createMockChain('web-worker').chain);
      expect(fs.readFileSync(run.state.edgeServiceEntryPath, 'utf8')).toContain(
        'config.mfService?.provider',
      );
      const wrapper = path.join(
        appDirectory,
        'node_modules/.modern-js/mf-edge-service-runtime.ts',
      );
      expect(fs.readFileSync(wrapper, 'utf8')).toContain(
        'config.mfService?.consumer',
      );
    } finally {
      fs.rmSync(appDirectory, { recursive: true, force: true });
    }
  });

  it('mounts Node servicePlugin when there are 0 build-time remotes and modern.server.ts configures mfService.consumer.remotes (while staying a no-op without consumer config)', async () => {
    const appDirectory = fs.mkdtempSync(
      path.join(os.tmpdir(), 'mf-node-server-only-remotes-'),
    );
    const serverDir = path.join(appDirectory, 'server');
    fs.mkdirSync(serverDir, { recursive: true });
    fs.writeFileSync(
      path.join(serverDir, 'modern.server.ts'),
      'export default { mfService: { consumer: { remotes: [] } } };',
    );

    const seenHeaders: Array<Record<string, string>> = [];
    const serviceHandler = createBridgeServiceHandler({
      buildVersion: 'server-only-v1',
      async render(info) {
        seenHeaders.push(info.headers || {});
        return {
          protocol: 'module-federation/bridge-ssr/producer/v1',
          hydration: 'progressive',
          abort() {},
          messages: new ReadableStream({
            start(controller) {
              controller.enqueue({ type: 'html', html: '<p>from-server-remote</p>' });
              controller.enqueue({ type: 'ready', snapshot: {} });
              controller.enqueue({ type: 'done' });
              controller.close();
            },
          }),
        };
      },
    });
    let origin = '';
    const upstreamServer = createServer(async (req, res) => {
      if (req.url === '/mf-manifest.json') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'srv_weather',
            name: 'srv_weather',
            metaData: {
              name: 'srv_weather',
              globalName: 'srv_weather',
              type: 'app',
              buildInfo: { buildVersion: 'server-only-v1', buildName: 'srv_weather' },
              remoteEntry: { name: 'entry.js', path: '', type: 'global' },
              publicPath: `${origin}/assets/`,
              serviceBaseUrl: `${origin}/svc/`,
              serviceForwardHeaders: ['cookie', 'x-tt-env'],
            },
            exposes: [
              {
                id: 'srv_weather:App',
                name: 'App',
                path: './App',
                render: 'bridge',
                servicePath: 'App',
                assets: { js: { sync: [], async: [] }, css: { sync: [], async: [] } },
              },
            ],
            remotes: [],
            shared: [],
          }),
        );
        return;
      }
      if (req.url === '/svc/App') {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const response = await serviceHandler(
          new Request(`${origin}${req.url}`, {
            method: 'POST',
            headers: req.headers as Record<string, string>,
            body: Buffer.concat(chunks),
          }),
        );
        res.writeHead(response.status, Object.fromEntries(response.headers));
        Readable.fromWeb(response.body as any).pipe(res);
        return;
      }
      res.writeHead(404).end();
    });
    upstreamServer.listen(0, '127.0.0.1');
    await once(upstreamServer, 'listening');
    origin = `http://127.0.0.1:${(upstreamServer.address() as { port: number }).port}`;

    const hostName = 'zero_build_remotes_host';
    const participants: Array<{ dispose?: () => Promise<void> }> = [];
    try {
      const run = await runConfigPluginSetup({
        originPluginOptions: { config: { name: hostName } },
        appContext: { appDirectory, distDirectory: path.join(appDirectory, 'dist') },
      });
      expect(run.serverPlugins).toHaveLength(1);
      const registered = run.serverPlugins[0]({ plugins: [] }).plugins[0];
      expect(registered.options.remotes).toEqual([]);
      expect(registered.options.name).toBe(hostName);

      const { createJiti } = require('jiti');
      const jiti = createJiti(__filename, {
        interopDefault: true,
        moduleCache: false,
        jsx: true,
      });
      const unwrap = (mod: any) =>
        mod && typeof mod === 'object' && 'default' in mod ? mod.default : mod;
      const servicePluginFactory = unwrap(await jiti.import(registered.name));

      // 1. Without mfService.consumer config -> zero-overhead no-op (no middleware, no config registered).
      const noopMiddlewares: unknown[] = [];
      let noopPrepare!: () => void;
      servicePluginFactory(registered.options).setup({
        onPrepare(cb: () => void) {
          noopPrepare = cb;
        },
        getServerContext: () => ({
          distDirectory: path.join(appDirectory, 'dist'),
          middlewares: noopMiddlewares,
        }),
        getServerConfig: () => ({}),
        updateServerContext: () => {},
      });
      noopPrepare();
      expect(noopMiddlewares).toHaveLength(0);
      expect(hasServiceConfig(hostName)).toBe(false);

      // 2. With mfService.consumer.remotes only in modern.server.ts -> proxy & SSR both work.
      const activeMiddlewares: Array<{ name: string; handler: any }> = [];
      const activeContext: any = {
        distDirectory: path.join(appDirectory, 'dist'),
        middlewares: activeMiddlewares,
        ssrUpdateParticipants: participants,
      };
      let activePrepare!: () => void;
      servicePluginFactory(registered.options).setup({
        onPrepare(cb: () => void) {
          activePrepare = cb;
        },
        getServerContext: () => activeContext,
        getServerConfig: () => ({
          mfService: {
            consumer: {
              remotes: [
                {
                  name: 'srv_weather',
                  alias: 'weather',
                  entry: `${origin}/mf-manifest.json`,
                },
              ],
              allowForwardHeaders: ['cookie'],
              services: {
                weather: { allowForwardHeaders: [] },
              },
            },
          },
        }),
        updateServerContext(patch: Record<string, unknown>) {
          Object.assign(activeContext, patch);
        },
      });
      activePrepare();
      expect(hasServiceConfig(hostName)).toBe(true);
      expect(activeMiddlewares.some(mw => mw.name === 'mf-service-ingress')).toBe(
        true,
      );

      // Same-origin proxy handles /_modern/mf/service/weather%2FApp and respects allowForwardHeaders: [].
      const ingress = activeMiddlewares.find(
        mw => mw.name === 'mf-service-ingress',
      )!.handler;
      const proxyRes = await ingress(
        {
          get: () => undefined,
          req: {
            raw: new Request(
              'https://host.test/_modern/mf/service/weather%2FApp',
              {
                method: 'POST',
                headers: {
                  origin: 'https://host.test',
                  cookie: 'sid=blocked',
                  'x-tt-env': 'canary',
                },
                body: JSON.stringify({
                  protocol: 'module-federation/bridge-ssr/producer/v1',
                  request: {
                    instanceId: 'i1',
                    identifierPrefix: 'p1-',
                    moduleName: 'weather/App',
                    url: 'https://host.test/page',
                    props: {},
                  },
                }),
              },
            ),
          },
        },
        async () => {},
      );
      expect(proxyRes.status).toBe(200);
      expect(await proxyRes.text()).toContain('from-server-remote');
      expect(seenHeaders.at(-1)).toEqual({ 'x-tt-env': 'canary' });

      // SSR serviceRuntimePlugin merges modern.server.ts remotes & services too.
      const ssrPluginEntry = run.state.ssrConfig.runtimePlugins.find(
        (item: unknown) =>
          Array.isArray(item) && String(item[0]).includes('serviceRuntimePlugin'),
      );
      expect(ssrPluginEntry).toBeDefined();
      const ssrRuntimePlugin = unwrap(await jiti.import(ssrPluginEntry[0]));
      const ssrInstance = createInstance({
        name: hostName,
        shareStrategy: 'loaded-first',
        remotes: [],
        plugins: [ssrRuntimePlugin(ssrPluginEntry[1])],
      });
      const loaded = await ssrInstance.loadRemote<{
        default: () => {
          renderStream: (info: any) => Promise<{ messages: ReadableStream }>;
        };
      }>('weather/App');
      const rendered = await loaded!.default().renderStream({
        moduleName: 'weather/App',
        instanceId: 'ssr-i1',
        identifierPrefix: 'ssr-p1-',
        url: 'https://host.test/page',
        props: {},
        headers: { cookie: 'sid=blocked', 'x-tt-env': 'canary' },
        signal: new AbortController().signal,
      });
      const reader = rendered.messages.getReader();
      while (!(await reader.read()).done) {}
      reader.releaseLock();
      expect(seenHeaders.at(-1)).toEqual({ 'x-tt-env': 'canary' });
    } finally {
      for (const p of participants) await p.dispose?.();
      unregisterServiceConfig(hostName);
      upstreamServer.closeAllConnections();
      await new Promise<void>(resolve => upstreamServer.close(() => resolve()));
      fs.rmSync(appDirectory, { recursive: true, force: true });
    }
  });

  it('shares registerServiceConfig dynamic Service Binding policy between Worker SSR runtime and built-in Worker same-origin proxy', async () => {
    const appDirectory = fs.mkdtempSync(
      path.join(os.tmpdir(), 'mf-worker-binding-shared-'),
    );
    const hostName = 'worker_binding_host';
    const manifestUrl = 'https://cdn.worker.test/mf-manifest.json';
    const serviceUrl = 'https://weather.worker.test/svc/App';
    const manifestJson = JSON.stringify({
      id: 'worker_weather',
      name: 'worker_weather',
      metaData: {
        name: 'worker_weather',
        globalName: 'worker_weather',
        type: 'app',
        buildInfo: { buildVersion: 'worker-v1', buildName: 'worker_weather' },
        remoteEntry: { name: 'entry.js', path: '', type: 'global' },
        publicPath: 'https://cdn.worker.test/assets/',
        serviceBaseUrl: 'https://weather.worker.test/svc/',
        serviceForwardHeaders: ['cookie', 'x-tt-env'],
      },
      exposes: [
        {
          id: 'worker_weather:App',
          name: 'App',
          path: './App',
          render: 'bridge',
          servicePath: 'App',
          assets: { js: { sync: [], async: [] }, css: { sync: [], async: [] } },
        },
      ],
      remotes: [],
      shared: [],
    });

    const serverDir = path.join(appDirectory, 'server');
    fs.mkdirSync(serverDir, { recursive: true });
    fs.writeFileSync(
      path.join(serverDir, 'modern.server.ts'),
      `export default {
  mfService: {
    consumer: {
      allowForwardHeaders: ['cookie'],
      services: {
        weather: {
          serviceHeaders: { 'x-static-policy': 'from-modern-server' },
        },
      },
    },
  },
};
`,
    );

    const bindingCalls: Array<{
      url: string;
      staticHeader: string | null;
      bodyHeaders: Record<string, string>;
    }> = [];
    const bindingFetch = rs.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      const parsed = JSON.parse(String(init?.body));
      bindingCalls.push({
        url: String(input),
        staticHeader: headers.get('x-static-policy'),
        bodyHeaders: parsed.request.headers,
      });
      const frames = [
        {
          type: 'meta',
          protocol: 'module-federation/bridge-ssr/producer/v1',
          buildVersion: 'worker-v1',
          identifierPrefix: parsed.request.identifierPrefix,
          hydration: 'progressive',
        },
        { type: 'html', html: '<p>via-service-binding</p>' },
        { type: 'ready', snapshot: {} },
        { type: 'done' },
      ];
      return new Response(
        frames.map(f => `${JSON.stringify(f)}\n`).join(''),
        { headers: { 'content-type': 'application/x-ndjson' } },
      );
    });

    const originalFetch = globalThis.fetch;
    const globalFetchSpy = rs.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === manifestUrl) {
        return new Response(manifestJson, {
          headers: { 'content-type': 'application/json' },
        });
      }
      throw new Error(
        `Unexpected public fetch fallback for Service call: ${String(input)}`,
      );
    });
    globalThis.fetch = globalFetchSpy as typeof fetch;

    let disposeWorkerPlugin: (() => Promise<void> | void) | undefined;
    try {
      const run = await runConfigPluginSetup({
        originPluginOptions: {
          config: {
            name: hostName,
            remotes: { weather: `worker_weather@${manifestUrl}` },
          },
        },
        userConfig: { ssr: true },
        modernConfig: { deploy: { worker: { ssr: true } } },
        appContext: {
          appDirectory,
          internalDirectory: path.join(appDirectory, '.modern-js'),
        },
      });
      run.chainCallbacks[0](createMockChain('web-worker').chain);

      // Register per-request/env Cloudflare Service Binding via registerServiceConfig().
      registerServiceConfig(hostName, {
        weather: { fetch: bindingFetch as unknown as typeof fetch },
      });

      const { createJiti } = require('jiti');
      const jiti = createJiti(__filename, {
        interopDefault: true,
        moduleCache: false,
        jsx: true,
      });
      const unwrap = (mod: any) =>
        mod && typeof mod === 'object' && 'default' in mod ? mod.default : mod;

      // 1. Worker SSR runtime plugin hits the dynamic Service Binding AND merges static modern.server.ts policy.
      const workerPluginEntry = run.state.workerConfig.runtimePlugins.find(
        (entry: unknown): entry is [string, Record<string, unknown>] =>
          Array.isArray(entry),
      );
      expect(workerPluginEntry).toBeDefined();
      const edgeRuntimePlugin = unwrap(await jiti.import(workerPluginEntry![0]));
      const workerRuntime = createInstance({
        name: hostName,
        shareStrategy: 'loaded-first',
        remotes: [
          { name: 'worker_weather', alias: 'weather', entry: manifestUrl },
        ],
        plugins: [edgeRuntimePlugin(workerPluginEntry![1])],
      });
      const mod = await workerRuntime.loadRemote<{
        default: () => {
          renderStream: (info: any) => Promise<{ messages: ReadableStream }>;
        };
      }>('weather/App');
      const ssrRes = await mod!.default().renderStream({
        moduleName: 'weather/App',
        instanceId: 'worker-ssr',
        identifierPrefix: 'worker-ssr-',
        url: 'https://host.worker.test/page',
        props: {},
        headers: { cookie: 'sid=worker', 'x-tt-env': 'edge_canary' },
        signal: new AbortController().signal,
      });
      const reader = ssrRes.messages.getReader();
      while (!(await reader.read()).done) {}
      reader.releaseLock();

      // 2. Worker built-in same-origin proxy (bridgeStreamPlugin.worker) hits the EXACT SAME Service Binding & merged static policy.
      const bridgeStreamMod = await jiti.import(
        run.state.edgeBridgeStreamPluginPath,
        { default: false },
      );
      const plugin = bridgeStreamMod.bridgeStreamPlugin();
      let beforeRender!: (ctx: any, interrupt: (res: Response) => Response) => Promise<Response | undefined>;
      plugin.setup({
        onDispose(cb: () => Promise<void> | void) {
          disposeWorkerPlugin = cb;
        },
        onBeforeRender(cb: any) {
          beforeRender = cb;
        },
        extendStreamSSR() {},
      });
      const proxyRes = await beforeRender(
        {
          ssrContext: {
            request: {
              raw: new Request(
                'https://host.worker.test/_modern/mf/service/weather%2FApp',
                {
                  method: 'POST',
                  headers: {
                    origin: 'https://host.worker.test',
                    cookie: 'sid=worker',
                    'x-tt-env': 'edge_canary',
                  },
                  body: JSON.stringify({
                    protocol: 'module-federation/bridge-ssr/producer/v1',
                    request: {
                      instanceId: 'worker-csr',
                      identifierPrefix: 'worker-csr-',
                      moduleName: 'weather/App',
                      url: 'https://host.worker.test/page',
                      props: {},
                    },
                  }),
                },
              ),
            },
          },
        },
        res => res,
      );
      expect(proxyRes?.status).toBe(200);
      expect(await proxyRes!.text()).toContain('via-service-binding');

      expect(bindingFetch).toHaveBeenCalledTimes(2);
      expect(bindingCalls).toEqual([
        {
          url: serviceUrl,
          staticHeader: 'from-modern-server',
          bodyHeaders: { cookie: 'sid=worker', 'x-tt-env': 'edge_canary' },
        },
        {
          url: serviceUrl,
          staticHeader: 'from-modern-server',
          bodyHeaders: { cookie: 'sid=worker', 'x-tt-env': 'edge_canary' },
        },
      ]);
      // Global fetch was only used for manifest discovery, never for Service POST.
      expect(
        globalFetchSpy.mock.calls.every(call => String(call[0]) === manifestUrl),
      ).toBe(true);
    } finally {
      await disposeWorkerPlugin?.();
      unregisterServiceConfig(hostName);
      globalThis.fetch = originalFetch;
      fs.rmSync(appDirectory, { recursive: true, force: true });
    }
  });

  it('keeps private runtime plugin artifact access denied when Node has runtimePluginsFile but no mfService.consumer', async () => {
    const appDirectory = fs.mkdtempSync(
      path.join(os.tmpdir(), 'mf-node-private-runtime-deny-'),
    );
    const serverDir = path.join(appDirectory, 'server');
    fs.mkdirSync(serverDir, { recursive: true });
    fs.writeFileSync(
      path.join(serverDir, 'modern.server.ts'),
      'export default { mfService: { provider: { cors: true } } };',
    );
    const pluginStub = path.join(appDirectory, 'custom-runtime-plugin.js');
    fs.writeFileSync(pluginStub, 'export default () => ({ name: "stub" });');

    const hostName = 'private_artifact_no_consumer_host';
    try {
      const state: any = {
        originPluginOptions: {
          config: {
            name: hostName,
            runtimePlugins: [pluginStub],
          },
        },
        userConfig: {},
        assetResources: {},
        assetFileNames: {},
        distOutputDir: '',
      };
      const serverPlugins: Array<(input: { plugins: unknown[] }) => any> = [];
      await moduleFederationConfigPlugin(state).setup!({
        getConfig: () => ({}),
        getAppContext: () => ({
          appDirectory,
          distDirectory: path.join(appDirectory, 'dist'),
          metaName: 'modern-js',
        }),
        config: rs.fn(),
        modifyBundlerChain: rs.fn(),
        onAfterBuild: rs.fn(),
        onDevCompileDone: rs.fn(),
        _internalRuntimePlugins: rs.fn(),
        _internalServerPlugins: (cb: any) => serverPlugins.push(cb),
      } as any);

      const registeredPlugins: any[] = [];
      for (const cb of serverPlugins) {
        const res = await cb({ plugins: registeredPlugins });
        if (res?.plugins && res.plugins !== registeredPlugins) {
          registeredPlugins.splice(0, registeredPlugins.length, ...res.plugins);
        }
      }
      const servicePluginEntry = registeredPlugins.find(p =>
        String(p.name).includes('servicePlugin'),
      );
      expect(servicePluginEntry).toBeDefined();
      expect(servicePluginEntry.options.runtimePluginsFile).toBe(
        'server/mf-service-runtime/runtime.cjs',
      );
      expect(servicePluginEntry.options.remotes).toEqual([]);

      const { createJiti } = require('jiti');
      const jiti = createJiti(__filename, {
        interopDefault: true,
        moduleCache: false,
        jsx: true,
      });
      const unwrap = (mod: any) =>
        mod && typeof mod === 'object' && 'default' in mod ? mod.default : mod;
      const servicePluginFactory = unwrap(
        await jiti.import(servicePluginEntry.name),
      );

      const middlewares: Array<{ name: string; order?: string; handler: any }> =
        [];
      let prepareCb!: () => void;
      servicePluginFactory(servicePluginEntry.options).setup({
        onPrepare(cb: () => void) {
          prepareCb = cb;
        },
        getServerContext: () => ({
          distDirectory: path.join(appDirectory, 'dist'),
          middlewares,
        }),
        getServerConfig: () => ({}),
        updateServerContext: () => {},
      });
      prepareCb();

      // 1. Consumer ingress is NOT mounted and no service config is registered.
      expect(middlewares.some(mw => mw.name === 'mf-service-ingress')).toBe(
        false,
      );
      expect(hasServiceConfig(hostName)).toBe(false);

      // 2. Private runtime artifact deny middleware IS installed with order: 'pre'.
      const denyMw = middlewares.find(
        mw => mw.name === 'mf-service-private-runtime',
      );
      expect(denyMw).toBeDefined();
      expect(denyMw!.order).toBe('pre');

      // Direct and encoded attempts to read the private artifact are rejected with 404.
      for (const url of [
        'https://host.test/server/mf-service-runtime/runtime.cjs',
        'https://host.test/assets/..%2Fserver%2Fmf-service-runtime%2Fruntime.cjs',
      ]) {
        const next = rs.fn(async () => new Response('leaked', { status: 200 }));
        const res = await denyMw!.handler(
          { req: { raw: new Request(url) } },
          next,
        );
        expect(res.status).toBe(404);
        expect(next).not.toHaveBeenCalled();
      }

      // Non-private paths (including /_modern/mf/service/...) pass through because ingress is absent.
      const next = rs.fn(async () => new Response('fallthrough', { status: 404 }));
      const passRes = await denyMw!.handler(
        {
          req: {
            raw: new Request(
              'https://host.test/_modern/mf/service/weather%2FApp',
              { method: 'POST' },
            ),
          },
        },
        next,
      );
      expect(next).toHaveBeenCalledTimes(1);
      expect(await passRes.text()).toBe('fallthrough');
    } finally {
      unregisterServiceConfig(hostName);
      fs.rmSync(appDirectory, { recursive: true, force: true });
    }
  });

  it('hot-switches Worker ingress remote registrations between version and entry while old discovery is still in flight', async () => {
    const makeManifest = (serviceBaseUrl: string, buildVersion: string) => ({
      id: 'switch_weather',
      name: 'switch_weather',
      metaData: {
        name: 'switch_weather',
        globalName: 'switch_weather',
        type: 'app',
        buildInfo: { buildVersion, buildName: 'switch_weather' },
        remoteEntry: { name: 'entry.js', path: '', type: 'global' },
        publicPath: `${serviceBaseUrl}assets/`,
        serviceBaseUrl,
      },
      exposes: [
        {
          id: 'switch_weather:App',
          name: 'App',
          path: './App',
          render: 'bridge',
          servicePath: 'App',
          assets: { js: { sync: [], async: [] }, css: { sync: [], async: [] } },
        },
      ],
      remotes: [],
      shared: [],
    });

    const entryManifestUrl = 'https://entry-target.test/mf-manifest.json';
    const hits: string[] = [];
    const customFetch = rs.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      hits.push(url);
      const parsed = JSON.parse(String(init?.body));
      const frames = [
        {
          type: 'meta',
          protocol: 'module-federation/bridge-ssr/producer/v1',
          buildVersion: 'v1',
          identifierPrefix: parsed.request.identifierPrefix,
          hydration: 'progressive',
        },
        { type: 'html', html: `<p>hit:${url}</p>` },
        { type: 'ready', snapshot: {} },
        { type: 'done' },
      ];
      return new Response(
        frames.map(f => `${JSON.stringify(f)}\n`).join(''),
        { headers: { 'content-type': 'application/x-ndjson' } },
      );
    });

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input) === entryManifestUrl) {
        return new Response(
          JSON.stringify(makeManifest('https://entry-target.test/svc/', 'entry-v2')),
          { headers: { 'content-type': 'application/json' } },
        );
      }
      throw new Error(`Unexpected manifest fetch: ${String(input)}`);
    }) as typeof fetch;

    const versionSnapshots: Record<string, any> = {
      '1.0.0': {
        buildVersion: 'ver-v1',
        remoteEntry: 'entry.js',
        publicPath: 'https://v1-target.test/assets/',
        serviceBaseUrl: 'https://v1-target.test/svc/',
        modules: [
          {
            moduleName: 'App',
            modulePath: './App',
            render: 'bridge',
            servicePath: 'App',
          },
        ],
      },
      '2.0.0': {
        buildVersion: 'ver-v3',
        remoteEntry: 'entry.js',
        publicPath: 'https://v2-target.test/assets/',
        serviceBaseUrl: 'https://v2-target.test/svc/',
        modules: [
          {
            moduleName: 'App',
            modulePath: './App',
            render: 'bridge',
            servicePath: 'App',
          },
        ],
      },
    };

    let markV1Entered!: () => void;
    const v1Entered = new Promise<void>(resolve => {
      markV1Entered = resolve;
    });
    let releaseV1!: () => void;
    const v1Gate = new Promise<void>(resolve => {
      releaseV1 = resolve;
    });

    let currentRemotes: any[] = [
      { name: 'switch_weather', alias: 'weather', version: '1.0.0' },
    ];
    const ingress = createEdgeBridgeServiceIngressMiddleware(
      () => ({ weather: { fetch: customFetch as unknown as typeof fetch } }),
      {
        name: 'worker_switch_host',
        timeoutMs: 500,
        remotes: () => currentRemotes,
        plugins: [
          {
            name: 'version-snapshot-resolver',
            async loadSnapshot(args) {
              if (
                args.moduleInfo.name === 'switch_weather' &&
                'version' in args.moduleInfo &&
                args.moduleInfo.version &&
                versionSnapshots[args.moduleInfo.version]
              ) {
                if (args.moduleInfo.version === '1.0.0') {
                  markV1Entered();
                  await v1Gate;
                }
                return {
                  ...args,
                  remoteSnapshot: versionSnapshots[args.moduleInfo.version],
                };
              }
              return args;
            },
          },
        ],
      },
    );

    const invoke = () =>
      ingress(
        {
          get: () => undefined,
          req: {
            raw: new Request(
              'https://host.worker.test/_modern/mf/service/weather%2FApp',
              {
                method: 'POST',
                headers: { origin: 'https://host.worker.test' },
                body: JSON.stringify({
                  protocol: 'module-federation/bridge-ssr/producer/v1',
                  request: {
                    instanceId: 'sw-1',
                    identifierPrefix: 'sw-',
                    moduleName: 'weather/App',
                    url: 'https://host.worker.test/page',
                    props: {},
                  },
                }),
              },
            ),
          },
        },
        async () => {
          throw new Error('Unexpected fallthrough');
        },
      );

    try {
      // Hold the old discovery open while the same module switches deployment.
      const pendingV1 = invoke();
      await v1Entered;

      // Switch the same name and alias to an explicit entry before releasing v1.
      currentRemotes = [
        { name: 'switch_weather', alias: 'weather', entry: entryManifestUrl },
      ];
      const r2 = await invoke();
      expect(r2?.status).toBe(200);
      expect(await r2!.text()).toContain('https://entry-target.test/svc/App');
      expect(hits).toEqual(['https://entry-target.test/svc/App']);

      releaseV1();
      const r1 = await pendingV1;
      expect(r1?.status).toBe(200);
      expect(await r1!.text()).toContain('https://v1-target.test/svc/App');

      // Switch back to a version after both overlapping requests complete.
      currentRemotes = [
        { name: 'switch_weather', alias: 'weather', version: '2.0.0' },
      ];
      const r3 = await invoke();
      expect(r3?.status).toBe(200);
      expect(await r3!.text()).toContain('https://v2-target.test/svc/App');

      expect(hits).toEqual([
        'https://entry-target.test/svc/App',
        'https://v1-target.test/svc/App',
        'https://v2-target.test/svc/App',
      ]);
    } finally {
      releaseV1();
      await ingress.dispose();
      globalThis.fetch = originalFetch;
    }
  });

  it('rebuilds clean Worker ingress discovery runtime when an alias switches container name and evicts removed remotes without 502', async () => {
    const makeManifest = (
      name: string,
      serviceBaseUrl: string,
      buildVersion: string,
    ) => ({
      id: name,
      name,
      metaData: {
        name,
        globalName: name,
        type: 'app',
        buildInfo: { buildVersion, buildName: name },
        remoteEntry: { name: 'entry.js', path: '', type: 'global' },
        publicPath: `${serviceBaseUrl}assets/`,
        serviceBaseUrl,
      },
      exposes: [
        {
          id: `${name}:App`,
          name: 'App',
          path: './App',
          render: 'bridge',
          servicePath: 'App',
          assets: { js: { sync: [], async: [] }, css: { sync: [], async: [] } },
        },
      ],
      remotes: [],
      shared: [],
    });

    const manifests: Record<string, ReturnType<typeof makeManifest>> = {
      'https://old-app.test/mf-manifest.json': makeManifest(
        'old_app',
        'https://old-app.test/svc/',
        'old-v1',
      ),
      'https://new-app.test/mf-manifest.json': makeManifest(
        'new_app',
        'https://new-app.test/svc/',
        'new-v1',
      ),
      'https://legacy-app.test/mf-manifest.json': makeManifest(
        'legacy_app',
        'https://legacy-app.test/svc/',
        'legacy-v1',
      ),
    };

    const hits: string[] = [];
    const customFetch = rs.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        hits.push(url);
        const parsed = JSON.parse(String(init?.body));
        const frames = [
          {
            type: 'meta',
            protocol: 'module-federation/bridge-ssr/producer/v1',
            buildVersion: 'v1',
            identifierPrefix: parsed.request.identifierPrefix,
            hydration: 'progressive',
          },
          { type: 'html', html: `<p>hit:${url}</p>` },
          { type: 'ready', snapshot: {} },
          { type: 'done' },
        ];
        return new Response(
          frames.map(f => `${JSON.stringify(f)}\n`).join(''),
          { headers: { 'content-type': 'application/x-ndjson' } },
        );
      },
    );

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (manifests[url]) {
        return new Response(JSON.stringify(manifests[url]), {
          headers: { 'content-type': 'application/json' },
        });
      }
      throw new Error(`Unexpected manifest fetch: ${url}`);
    }) as typeof fetch;

    let currentRemotes: any[] = [
      {
        name: 'old_app',
        alias: 'weather',
        entry: 'https://old-app.test/mf-manifest.json',
      },
      {
        name: 'legacy_app',
        alias: 'legacy',
        entry: 'https://legacy-app.test/mf-manifest.json',
      },
    ];

    const ingress = createEdgeBridgeServiceIngressMiddleware(
      () => ({
        '*': { fetch: customFetch as unknown as typeof fetch },
      }),
      {
        name: 'worker_alias_container_swap_host',
        remotes: () => currentRemotes,
      },
    );

    const invoke = (moduleId: string) =>
      ingress(
        {
          get: () => undefined,
          req: {
            raw: new Request(
              `https://host.worker.test/_modern/mf/service/${encodeURIComponent(moduleId)}`,
              {
                method: 'POST',
                headers: { origin: 'https://host.worker.test' },
                body: JSON.stringify({
                  protocol: 'module-federation/bridge-ssr/producer/v1',
                  request: {
                    instanceId: 'swap-1',
                    identifierPrefix: 'swap-',
                    moduleName: moduleId,
                    url: 'https://host.worker.test/page',
                    props: {},
                  },
                }),
              },
            ),
          },
        },
        async () => {
          throw new Error('Unexpected fallthrough');
        },
      );

    try {
      // 1. Initial requests hit old_app via alias 'weather' and legacy_app via alias 'legacy'.
      const r1 = await invoke('weather/App');
      expect(r1?.status).toBe(200);
      expect(await r1!.text()).toContain('https://old-app.test/svc/App');

      const rLegacy = await invoke('legacy/App');
      expect(rLegacy?.status).toBe(200);
      expect(await rLegacy!.text()).toContain('https://legacy-app.test/svc/App');

      // 2. Hot-update: keep alias 'weather' but switch container name old_app -> new_app, and drop legacy_app.
      currentRemotes = [
        {
          name: 'new_app',
          alias: 'weather',
          entry: 'https://new-app.test/mf-manifest.json',
        },
      ];

      // 3. Same ingress instance routes 'weather/App' directly to new_app with 200 (never 502).
      const r2 = await invoke('weather/App');
      expect(r2?.status).toBe(200);
      expect(await r2!.text()).toContain('https://new-app.test/svc/App');

      // 4. Removed containers (old_app, legacy_app / legacy alias) are no longer accessible.
      const rOld = await invoke('old_app/App');
      expect(rOld?.status).toBe(400);
      const rRemovedAlias = await invoke('legacy/App');
      expect(rRemovedAlias?.status).toBe(400);
      const rRemovedName = await invoke('legacy_app/App');
      expect(rRemovedName?.status).toBe(400);

      expect(hits).toEqual([
        'https://old-app.test/svc/App',
        'https://legacy-app.test/svc/App',
        'https://new-app.test/svc/App',
      ]);
    } finally {
      await ingress.dispose();
      globalThis.fetch = originalFetch;
    }
  });
});
