import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it, expect, describe, rs, afterEach } from '@rstest/core';
import {
  moduleFederationConfigPlugin,
  patchMFConfig,
  patchWorkerMFConfig,
  setDefaultOptimizationTarget,
  cloneConfig,
  getMFConfig,
  isEdgeWorkerOnlyConfig,
  isWebWorkerTarget,
  skipByTarget,
} from './configPlugin';
import { moduleFederationSSRPlugin } from './ssrPlugin';
import { logger } from '@modern-js/utils';
import { createInstance } from '@module-federation/enhanced/runtime';

const serviceRuntimePluginPath = expect.stringMatching(
  /serviceRuntimePlugin(\.[cm]?[jt]s)?$/,
);

const mfConfig = {
  name: 'host',
  filename: 'remoteEntry.js',
  remotes: {
    remote: 'http://localhost:3000/remoteEntry.js',
  },
  shared: {
    react: { singleton: true, eager: true },
    'react-dom': { singleton: true, eager: true },
  },
};

const getModernJsConfig = async (
  moduleFederationConfig: Record<string, unknown>,
  modernjsConfig: Record<string, unknown> = {},
) => {
  const configCallbacks: Array<() => unknown> = [];
  const plugin = moduleFederationConfigPlugin({
    originPluginOptions: {
      config: moduleFederationConfig,
    },
    userConfig: {},
  } as any);

  await plugin.setup!({
    config: rs.fn(callback => {
      configCallbacks.push(callback);
    }),
    getConfig: rs.fn(() => modernjsConfig),
    getAppContext: rs.fn(() => ({
      metaName: 'modern-js',
      appDirectory: process.cwd(),
    })),
    modifyBundlerChain: rs.fn(),
    _internalServerPlugins: rs.fn(),
  } as any);

  return configCallbacks[0]();
};

afterEach(() => {
  rs.restoreAllMocks();
});

describe('patchMFConfig', async () => {
  it('preserves manifest options without enabling router aliases', () => {
    const config: any = {
      name: 'producer',
      manifest: {
        filePath: 'static',
      },
    };
    patchMFConfig(config, false);
    patchMFConfig(config, false);
    expect(config.manifest).toEqual({
      filePath: 'static',
    });
    expect(config.bridge.enableBridgeRouter).toBe(false);
    const disabled: any = { name: 'producer', manifest: false };
    patchMFConfig(disabled, false);
    expect(disabled.manifest).toBe(false);
  });

  it('uses the app metadata name for the framework runtime alias', async () => {
    const callbacks: Array<() => any> = [];
    const plugin = moduleFederationConfigPlugin({
      originPluginOptions: { config: { name: 'host' } },
      userConfig: {},
    } as any);
    await plugin.setup!({
      getConfig: () => ({}),
      getAppContext: () => ({ metaName: 'custom' }),
      modifyBundlerChain: rs.fn(),
      config: (callback: () => any) => callbacks.push(callback),
    } as any);
    expect(callbacks[0]().resolve.alias).toEqual({
      '@custom/runtime/mf$': '@modern-js/runtime/mf',
    });
  });
  it('patchMFConfig: server', async () => {
    const patchedConfig = JSON.parse(JSON.stringify(mfConfig));
    patchMFConfig(patchedConfig, true);

    expect(patchedConfig).toStrictEqual({
      bridge: { enableBridgeRouter: false },
      dev: false,
      dts: false,
      filename: 'remoteEntry.js',
      library: {
        name: 'host',
        type: 'commonjs-module',
      },
      name: 'host',
      remotes: {
        remote: `http://localhost:3000/remoteEntry.js`,
      },
      remoteType: 'script',
      shareStrategy: 'loaded-first',
      runtimePlugins: [
        require.resolve('@module-federation/node/runtimePlugin'),
        [serviceRuntimePluginPath, {}],
      ],
      shared: {
        react: {
          eager: true,
          singleton: true,
        },
        'react-dom': {
          eager: true,
          singleton: true,
        },
      },
    });
  });

  it('patchMFConfig: client', async () => {
    const patchedConfig = JSON.parse(JSON.stringify(mfConfig));
    patchMFConfig(patchedConfig, false);

    expect(patchedConfig).toStrictEqual({
      bridge: { enableBridgeRouter: false },
      filename: 'remoteEntry.js',
      name: 'host',
      remotes: {
        remote: `http://localhost:3000/remoteEntry.js`,
      },
      remoteType: 'script',
      shareStrategy: 'loaded-first',
      runtimePlugins: [],
      shared: {
        react: {
          eager: true,
          singleton: true,
        },
        'react-dom': {
          eager: true,
          singleton: true,
        },
      },
    });
  });
});

describe('shared strategy configuration', () => {
  it.each([false, true])(
    'preserves an explicit strategy (server: %s)',
    isServer => {
      const config = {
        name: 'explicit-strategy',
        shareStrategy: 'version-first' as const,
        runtimePlugins: ['custom-runtime-plugin'],
      };
      patchMFConfig(config, isServer);
      expect(config.shareStrategy).toBe('version-first');
      expect(config.runtimePlugins).toContain('custom-runtime-plugin');
    },
  );

  it.each([false, true])(
    'passes the default strategy to runtime shared entries (server: %s)',
    isServer => {
      const config = { name: `default-strategy-${isServer}` };
      const patched = patchMFConfig(config, isServer);
      const instance = createInstance({
        name: config.name,
        shareStrategy: patched.shareStrategy,
        shared: {
          inherited: { version: '1.0.0', lib: () => ({}) },
          explicit: {
            version: '1.0.0',
            lib: () => ({}),
            strategy: 'version-first',
          },
        },
      });
      expect(instance.options.shareStrategy).toBe('loaded-first');
      expect(instance.options.shared.inherited[0].strategy).toBe(
        'loaded-first',
      );
      expect(instance.options.shared.explicit[0].strategy).toBe(
        'version-first',
      );
    },
  );
});

describe('setDefaultOptimizationTarget', () => {
  it('defaults to web when SSR is disabled', () => {
    const config = { name: 'host' };

    setDefaultOptimizationTarget(config, false, false);

    expect(config).toMatchObject({
      experiments: { optimization: { target: 'web' } },
    });
  });

  it('defaults to web for the browser target when SSR is enabled', () => {
    const config = { name: 'host' };

    setDefaultOptimizationTarget(config, true, false);

    expect(config).toMatchObject({
      experiments: { optimization: { target: 'web' } },
    });
  });

  it('defaults to node for the server target when SSR is enabled', () => {
    const config = { name: 'host' };

    setDefaultOptimizationTarget(config, true, true);

    expect(config).toMatchObject({
      experiments: { optimization: { target: 'node' } },
    });
  });

  it('preserves an explicitly configured target', () => {
    const config = {
      name: 'host',
      experiments: { optimization: { target: 'web' as const } },
    };

    setDefaultOptimizationTarget(config, true, true);

    expect(config.experiments.optimization.target).toBe('web');
  });

  it('does not set a target when autoOptimization is disabled', () => {
    const config = { name: 'host' };

    setDefaultOptimizationTarget(config, true, true, false);

    expect(config).toStrictEqual({ name: 'host' });
  });
});

describe('moduleFederationConfigPlugin', async () => {
  it('disables lazyCompilation when the project is a producer', async () => {
    const warnSpy = rs.spyOn(logger, 'warn').mockImplementation(() => {});
    const modernJsConfig = await getModernJsConfig(
      {
        name: 'remote',
        exposes: {
          './Button': './src/Button',
        },
      },
      {
        tools: {
          devServer: {
            headers: {},
          },
        },
      },
    );

    expect(modernJsConfig).toMatchObject({
      dev: {
        assetPrefix: 'auto',
        lazyCompilation: false,
      },
    });
    expect(warnSpy).toHaveBeenCalledWith(
      'Detected exposes in the Module Federation config. The Modern.js v3 Module Federation plugin will set dev.lazyCompilation to false for producer apps.',
    );
  });

  it('keeps lazyCompilation unchanged when the project is not a producer', async () => {
    const warnSpy = rs.spyOn(logger, 'warn').mockImplementation(() => {});
    const modernJsConfig = await getModernJsConfig(
      {
        name: 'host',
        remotes: {
          remote: 'http://localhost:3000/remoteEntry.js',
        },
      },
      {
        dev: {
          assetPrefix: 'http://localhost:3001/',
          lazyCompilation: true,
        },
      },
    );

    expect(modernJsConfig).toMatchObject({
      dev: {
        assetPrefix: 'http://localhost:3001/',
        lazyCompilation: true,
      },
    });
    expect(warnSpy).not.toHaveBeenCalled();
  });
});

describe('configuration fidelity', () => {
  it('clones client/server containers without losing function-valued options', () => {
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
    expect(config.shared.react.singleton).toBe(true);
    expect(client.getPublicPath).toBe(getPublicPath);
    expect(server.runtimePlugins).not.toBe(client.runtimePlugins);
  });
  it('prefers inline configuration over a file', async () => {
    const config = {
      name: 'inline',
      getPublicPath: 'function() { return "/"; }',
    };
    expect(await getMFConfig({ config, configPath: '/missing.ts' })).toBe(
      config,
    );
  });
});

it('preserves an explicitly configured Bridge router integration', () => {
  const config = { name: 'bridge', bridge: { enableBridgeRouter: true } };
  patchMFConfig(config, false);
  expect(config.bridge.enableBridgeRouter).toBe(true);
});

describe('resolved output directories', () => {
  it.each([
    {
      target: 'node',
      outputPath: '/final/server-output',
      distPath: { root: 'build', server: 'ssr' },
      expected: '/final/server-output',
    },
    {
      target: 'node',
      outputPath: undefined,
      distPath: { root: 'build', server: 'ssr' },
      expected: path.resolve('/project/build/ssr'),
    },
    {
      target: 'node',
      outputPath: undefined,
      distPath: { root: '/external/build', server: 'server-render' },
      expected: path.resolve('/external/build/server-render'),
    },
    {
      target: 'node',
      outputPath: undefined,
      distPath: {},
      expected: path.resolve('/project/dist/bundles'),
    },
    {
      target: 'web',
      outputPath: undefined,
      distPath: { root: 'build', server: 'ssr' },
      expected: '/project/build',
    },
  ])(
    'uses $expected for $target output',
    async ({ target, outputPath, distPath, expected }) => {
      const options = {
        originPluginOptions: { config: { name: 'output-path', dts: false } },
        userConfig: {},
      } as any;
      const modifyBundlerChain = rs.fn();
      await moduleFederationConfigPlugin(options).setup!({
        getConfig: () => ({ server: { ssr: true }, output: { distPath } }),
        getAppContext: () => ({
          appDirectory: '/project',
          distDirectory: distPath.root?.startsWith('/')
            ? distPath.root
            : `/project/${distPath.root || 'dist'}`,
          port: 8080,
        }),
        config: rs.fn(),
        modifyBundlerChain,
      } as any);
      const chain = {
        get: (key: string) => (key === 'target' ? target : undefined),
        watchOptions: rs.fn(),
        ignoreWarnings: rs.fn(),
        optimization: { delete: rs.fn(), splitChunks: { entries: () => ({}) } },
        output: {
          get: (key: string) => (key === 'path' ? outputPath : undefined),
          chunkLoadingGlobal: rs.fn(),
          uniqueName: rs.fn(),
        },
      };
      modifyBundlerChain.mock.calls[0][0](chain);
      expect(
        target === 'web'
          ? options.distOutputDir
          : options.userConfig.ssr.distOutputDir,
      ).toBe(expected);
    },
  );
});

it('uses the actual development port selected by Modern instead of the requested port', async () => {
  rs.stubEnv('NODE_ENV', 'development');
  try {
    const modifyBundlerChain = rs.fn();
    await moduleFederationConfigPlugin({
      originPluginOptions: { config: { name: 'port-test', dts: false } },
      userConfig: {},
    } as any).setup!({
      getConfig: () => ({ server: { port: 8080 } }),
      getAppContext: () => ({ port: 8081, distDirectory: '/project/build' }),
      config: rs.fn(),
      modifyBundlerChain,
    } as any);
    const publicPath = rs.fn();
    modifyBundlerChain.mock.calls[0][0]({
      get: (key: string) => (key === 'target' ? 'web' : undefined),
      watchOptions: rs.fn(),
      ignoreWarnings: rs.fn(),
      optimization: { delete: rs.fn(), splitChunks: { entries: () => ({}) } },
      output: {
        get: (key: string) => (key === 'publicPath' ? 'auto' : undefined),
        chunkLoadingGlobal: rs.fn(),
        uniqueName: rs.fn(),
        publicPath,
      },
    });
    expect(publicPath).toHaveBeenCalledWith('http://localhost:8081/');
  } finally {
    rs.unstubAllEnvs();
  }
});

it('preserves explicit DTS options without adding an adapter runtime facade', () => {
  const dts = { consumeTypes: { runtimePkgs: ['custom-runtime'] } };
  const config = { name: 'dts-test', dts };
  patchMFConfig(config, false);
  expect(config.dts).toEqual({
    consumeTypes: { runtimePkgs: ['custom-runtime'] },
  });
});

it('binds private Service deployment configuration to Node and exposes only the same-origin ingress to browsers', async () => {
  const privateServices = {
    'weather/App': {
      timeoutMs: 15000,
      serviceHeaders: { authorization: 'private-test-value' },
      forwardHeaders: ['cookie'],
    },
  };
  const state: any = {
    originPluginOptions: {
      config: {
        name: 'host',
        remotes: { weather: 'producer@https://assets.test/mf-manifest.json' },
      },
      services: privateServices,
    },
    userConfig: {},
  };
  const serverPlugins: Array<(input: { plugins: unknown[] }) => unknown> = [];
  await moduleFederationConfigPlugin(state).setup!({
    getConfig: () => ({}),
    getAppContext: () => ({
      appDirectory: process.cwd(),
      metaName: 'modern-js',
    }),
    config: rs.fn(),
    modifyBundlerChain: rs.fn(),
    _internalServerPlugins: (callback: any) => serverPlugins.push(callback),
  } as any);
  const browser = JSON.stringify(state.csrConfig.runtimePlugins);
  expect(browser).toContain('/_modern/mf/service/');
  expect(browser).toContain('weather/App');
  expect(browser).not.toContain('private-producer');
  expect(browser).not.toContain('private-test-value');
  expect(browser).not.toContain('cookie');
  const node = JSON.stringify(state.ssrConfig.runtimePlugins);
  expect(node).toContain('host');
  expect(node).not.toContain('private-test-value');
  expect(node).not.toContain('private-producer');
  const installed: any = serverPlugins[0]({ plugins: [] });
  expect(installed.plugins[0].options.services).toEqual(privateServices);
  expect(serverPlugins).toHaveLength(1);
});

it('preserves version-first with request policies until actual Service capability is resolved', async () => {
  const state: any = {
    originPluginOptions: {
      config: {
        name: 'ordinary-host-with-policy',
        shareStrategy: 'version-first',
        remotes: { weather: 'producer@https://assets.test/mf-manifest.json' },
      },
      services: { 'weather/App': {} },
    },
    userConfig: {},
  };
  await moduleFederationConfigPlugin(state).setup!({
    getConfig: () => ({}),
    getAppContext: () => ({
      appDirectory: process.cwd(),
      metaName: 'modern-js',
    }),
    config: rs.fn(),
    modifyBundlerChain: rs.fn(),
    _internalServerPlugins: rs.fn(),
  } as any);
  expect(state.ssrConfig.shareStrategy).toBe('version-first');
  expect(state.csrConfig.shareStrategy).toBe('version-first');
  expect(state.ssrConfig.runtimePlugins).toContainEqual([
    serviceRuntimePluginPath,
    { name: 'ordinary-host-with-policy' },
  ]);
});

it('installs Service discovery and ingress for configured remotes without request policies', async () => {
  const state: any = {
    originPluginOptions: {
      config: {
        name: 'automatic-service-host',
        remotes: { weather: 'producer@https://assets.test/mf-manifest.json' },
      },
    },
    userConfig: {},
  };
  const serverPlugins: Array<(input: { plugins: unknown[] }) => any> = [];
  await moduleFederationConfigPlugin(state).setup!({
    getConfig: () => ({}),
    getAppContext: () => ({
      appDirectory: process.cwd(),
      metaName: 'modern-js',
    }),
    config: rs.fn(),
    modifyBundlerChain: rs.fn(),
    _internalServerPlugins: (callback: any) => serverPlugins.push(callback),
  } as any);
  expect(state.csrConfig.runtimePlugins).toContainEqual([
    require.resolve('@module-federation/bridge-react/service-runtime-plugin'),
    { ingressPath: '/_modern/mf/service/', services: {} },
  ]);
  const installed = serverPlugins[0]({ plugins: [] }).plugins[0].options;
  expect(installed.services).toEqual({});
  expect(installed.remotes).toEqual([
    {
      name: 'producer',
      alias: 'weather',
      entry: 'https://assets.test/mf-manifest.json',
    },
  ]);
});

it('keeps the Node Service guard without deployment bindings and preserves ordinary sharing configuration', async () => {
  const state: any = {
    originPluginOptions: {
      config: { name: 'ordinary-host', shareStrategy: 'version-first' },
    },
    userConfig: {},
  };
  const serverPlugins = rs.fn();
  await moduleFederationConfigPlugin(state).setup!({
    getConfig: () => ({}),
    getAppContext: () => ({
      appDirectory: process.cwd(),
      metaName: 'modern-js',
    }),
    config: rs.fn(),
    modifyBundlerChain: rs.fn(),
    _internalServerPlugins: serverPlugins,
  } as any);
  patchMFConfig(state.ssrConfig, true);
  expect(state.ssrConfig.runtimePlugins).toContainEqual([
    serviceRuntimePluginPath,
    {},
  ]);
  expect(state.ssrConfig.shareStrategy).toBe('version-first');
  expect(JSON.stringify(state.csrConfig.runtimePlugins || [])).not.toContain(
    'service-runtime-plugin',
  );
  expect(serverPlugins).not.toHaveBeenCalled();
});

describe('Edge / webworker Service mode configuration', () => {
  it('recognizes webworker and web-worker targets without skipping MF setup', () => {
    expect(isWebWorkerTarget('webworker')).toBe(true);
    expect(isWebWorkerTarget('web-worker')).toBe(true);
    expect(isWebWorkerTarget(['web-worker', 'es2022'])).toBe(true);
    expect(isWebWorkerTarget('web')).toBe(false);
    expect(isWebWorkerTarget('node')).toBe(false);
    expect(skipByTarget('webworker')).toBe(false);
    expect(skipByTarget('web-worker')).toBe(false);
  });

  it('sets optimization.target to webworker for Edge SSR builds', () => {
    const config: any = { name: 'edge_host' };
    setDefaultOptimizationTarget(config, true, false, true, true);
    expect(config.experiments.optimization.target).toBe('webworker');
  });

  it('patches worker MF config without nodeRuntimePlugin, commonjs-module, or ssrRemoteEntry', () => {
    const config: any = {
      name: 'edge_app',
      exposes: { './App': './src/ServiceApp.tsx' },
      remotes: { weather: 'weather@https://weather.example/mf-manifest.json' },
      shared: { react: { singleton: true } },
      library: { type: 'commonjs-module', name: 'edge_app' },
      experiments: { externalRuntime: true, provideExternalRuntime: true },
    };
    patchWorkerMFConfig(config);
    expect(config.exposes).toBeUndefined();
    expect(config.library).toBeUndefined();
    expect(config.experiments).toEqual({
      externalRuntime: false,
      provideExternalRuntime: false,
    });
    expect(config.shared).toEqual({
      react: { singleton: true, eager: true },
    });
    expect(config.manifest).toBe(false);
    expect(config.dts).toBe(false);
    expect(config.dev).toBe(false);
    expect(config.shareStrategy).toBe('loaded-first');
    expect(config.remotes).toEqual({
      weather: 'weather@https://weather.example/mf-manifest.json',
    });
    expect(JSON.stringify(config.runtimePlugins)).not.toContain(
      '@module-federation/node',
    );
    expect(config.runtimePlugins).toContainEqual([
      expect.stringMatching(/edgeServiceRuntimePlugin(\.[cm]?[jt]s)?$/),
      { name: 'edge_app' },
    ]);
  });

  it('preserves native webworker target, disables asyncChunks, generates static producer entry, and rejects non-isService exposes', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-edge-cfg-'));
    try {
      const internalDir = path.join(tmpDir, '.modern-js');
      const state: any = {
        originPluginOptions: {
          config: {
            name: 'edge_producer',
            exposes: { './App': './src/ServiceApp.tsx' },
          },
          serviceProvider: {
            origin: 'https://edge.example.com',
            cache: { maxAgeMs: 5000 },
          },
        },
        userConfig: { ssr: true },
      };
      const chainCallbacks: Array<(chain: any) => void> = [];
      await moduleFederationConfigPlugin(state).setup!({
        getConfig: () => ({ server: { ssr: { mode: 'stream' } } }),
        getAppContext: () => ({
          appDirectory: tmpDir,
          distDirectory: path.join(tmpDir, 'dist'),
          internalDirectory: internalDir,
          metaName: 'modern-js',
        }),
        config: rs.fn(),
        modifyBundlerChain: (cb: (chain: any) => void) =>
          chainCallbacks.push(cb),
        _internalServerPlugins: rs.fn(),
      } as any);

      const outputValues = new Map<string, unknown>();
      const fakeChain = {
        get: (key: string) => (key === 'target' ? 'web-worker' : undefined),
        target: rs.fn(),
        externals: rs.fn(),
        watchOptions: rs.fn(),
        ignoreWarnings: rs.fn(),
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
        },
      };
      chainCallbacks[0](fakeChain);

      expect(fakeChain.target).not.toHaveBeenCalled();
      expect(outputValues.get('asyncChunks')).toBe(false);
      expect(state.workerConfig.experiments.optimization.target).toBe(
        'webworker',
      );
      expect(state.workerConfig.exposes).toBeUndefined();
      expect(state.edgeServiceEntryPath).toBe(
        path.join(internalDir, 'mf-edge-service-provider.ts'),
      );
      const generated = fs.readFileSync(state.edgeServiceEntryPath, 'utf8');
      expect(generated).toContain('createStaticBridgeServiceProvider');
      expect(generated).toContain('__MODERN_MF_EDGE_MANIFEST_JSON__');
      expect(generated).toContain('./App');

      const additionalData = state.csrConfig.manifest.additionalData;
      // Non-isService expose must fail at build time when webworker SSR is present.
      await expect(
        additionalData({
          stats: {
            metaData: {},
            exposes: [{ name: 'Button', path: './Button', isService: false }],
          },
        }),
      ).rejects.toThrow(/must set 'isService: true'/);

      // Valid isService: true expose succeeds even without a Node server build.
      const updated = await additionalData({
        stats: {
          metaData: {},
          exposes: [
            {
              name: 'App',
              path: './App',
              render: 'bridge',
              isService: true,
            },
          ],
        },
      });
      expect(updated.metaData.serviceBaseUrl).toBe('https://edge.example.com/');
      expect(updated.exposes[0].servicePath).toBe('_modern/mf/service/App');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('skips Node _internalServerPlugins when app is configured exclusively for Edge Worker', async () => {
    expect(isEdgeWorkerOnlyConfig({ deploy: { worker: { ssr: true } } })).toBe(
      true,
    );
    expect(isEdgeWorkerOnlyConfig({ output: { target: 'web-worker' } })).toBe(
      true,
    );
    expect(
      isEdgeWorkerOnlyConfig({
        environments: {
          client: { output: { target: 'web' } },
          workerSSR: { output: { target: 'web-worker' } },
        },
      }),
    ).toBe(true);
    expect(
      isEdgeWorkerOnlyConfig({
        environments: {
          client: { output: { target: 'web' } },
          server: { output: { target: 'node' } },
          workerSSR: { output: { target: 'web-worker' } },
        },
      }),
    ).toBe(false);
    expect(isEdgeWorkerOnlyConfig({ server: { ssr: true } })).toBe(false);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-edge-srv-'));
    try {
      const serverPlugins = rs.fn();
      const state: any = {
        originPluginOptions: {
          config: {
            name: 'edge_only_app',
            exposes: { './App': './src/ServiceApp.tsx' },
            remotes: {
              weather: 'weather@https://weather.example/mf-manifest.json',
            },
            manifest: { filePath: 'custom', fileName: 'my-manifest.json' },
          },
          serviceProvider: { origin: 'https://edge.example.com' },
          services: { 'weather/App': { timeoutMs: 5000 } },
          ssr: { cacheUpdates: true },
        },
        userConfig: { ssr: true },
        assetResources: {},
        assetFileNames: {},
        distOutputDir: path.join(tmpDir, 'dist'),
      };
      const chainCallbacks: Array<(chain: any) => void> = [];
      const edgeOnlyConfig = {
        server: { ssr: { mode: 'stream' } },
        deploy: { worker: { ssr: true } },
      };

      await moduleFederationConfigPlugin(state).setup!({
        getConfig: () => edgeOnlyConfig,
        getAppContext: () => ({
          appDirectory: tmpDir,
          distDirectory: path.join(tmpDir, 'dist'),
          internalDirectory: path.join(tmpDir, '.modern-js'),
          metaName: 'modern-js',
        }),
        config: rs.fn(),
        modifyBundlerChain: (cb: (chain: any) => void) =>
          chainCallbacks.push(cb),
        _internalServerPlugins: serverPlugins,
      } as any);

      expect(serverPlugins).not.toHaveBeenCalled();

      // Verify custom manifestFileName is forwarded into generated static producer entry.
      const outputValues = new Map<string, unknown>();
      chainCallbacks[0]({
        get: (key: string) => (key === 'target' ? 'web-worker' : undefined),
        target: rs.fn(),
        externals: rs.fn(),
        watchOptions: rs.fn(),
        ignoreWarnings: rs.fn(),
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
        },
      });
      const generated = fs.readFileSync(state.edgeServiceEntryPath, 'utf8');
      expect(generated).toContain('custom/my-manifest.json');

      // Also verify ssrPlugin skips data-fetch-server-plugin in Edge-only mode.
      const ssrServerPlugins = rs.fn();
      const afterBuildHooks: Array<() => Promise<void>> = [];
      await moduleFederationSSRPlugin(state).setup!({
        getConfig: () => edgeOnlyConfig,
        getAppContext: () => ({
          appDirectory: tmpDir,
          distDirectory: path.join(tmpDir, 'dist'),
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

      // Verify ssrPlugin fails the build loudly if sentinel injection finds no matching worker asset.
      const workerOutDir = path.join(tmpDir, 'dist', 'worker');
      fs.mkdirSync(workerOutDir, { recursive: true });
      fs.writeFileSync(
        path.join(workerOutDir, 'mf-service-provider.js'),
        'export const empty = true;',
        'utf8',
      );
      state.workerDistOutputDir = workerOutDir;
      state.edgeServiceEntryName = 'mf-service-provider';
      state.assetResources.browser = {
        manifest: {
          filename: 'custom/my-manifest.json',
          data: {
            id: 'edge_only_app',
            name: 'edge_only_app',
            metaData: { remoteEntry: { name: 'remoteEntry.js', path: '' } },
            exposes: [],
            shared: [],
            remotes: [],
          },
        },
      };
      fs.mkdirSync(path.join(state.distOutputDir, 'custom'), {
        recursive: true,
      });
      await expect(afterBuildHooks[0]()).rejects.toThrow(
        /Failed to inject finalized manifest into Edge Service provider bundle/,
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('injects finalized manifest into hashed/nested worker assets via onAfterBuild and fails when sentinel is absent', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-edge-inject-'));
    try {
      const distDir = path.join(tmpDir, 'dist');
      const workerOutDir = path.join(distDir, 'worker');
      const nestedDir = path.join(workerOutDir, 'chunks');
      fs.mkdirSync(nestedDir, { recursive: true });
      const sentinel = '__MODERN_MF_EDGE_MANIFEST_JSON__';
      const hashedFile = path.join(
        nestedDir,
        'mf-service-provider.abc12345.js',
      );
      fs.writeFileSync(
        hashedFile,
        `const manifest = JSON.parse("${sentinel}");`,
        'utf8',
      );
      const state: any = {
        originPluginOptions: { config: { name: 'hashed_app' } },
        userConfig: { ssr: true },
        ssrConfig: { name: 'hashed_app' },
        csrConfig: { name: 'hashed_app' },
        distOutputDir: distDir,
        workerDistOutputDir: workerOutDir,
        edgeServiceEntryName: 'mf-service-provider',
        assetFileNames: {},
        assetResources: {
          browser: {
            manifest: {
              filename: 'mf-manifest.json',
              data: {
                id: 'hashed_app',
                name: 'hashed_app',
                metaData: {
                  name: 'hashed_app',
                  remoteEntry: { name: 'remoteEntry.js', path: '' },
                },
                exposes: [],
                shared: [],
                remotes: [],
              },
            },
          },
        },
      };
      const afterBuildHooks: Array<() => Promise<void>> = [];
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
        _internalServerPlugins: rs.fn(),
        onAfterBuild: (cb: () => Promise<void>) => afterBuildHooks.push(cb),
        onDevCompileDone: rs.fn(),
      } as any);

      await afterBuildHooks[0]();
      const updated = fs.readFileSync(hashedFile, 'utf8');
      expect(updated).not.toContain(sentinel);
      expect(updated).toContain('hashed_app');

      // Second build hook run must fail loudly since no sentinel remains.
      await expect(afterBuildHooks[0]()).rejects.toThrow(
        /Failed to inject finalized manifest into Edge Service provider bundle/,
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('enables manifest.collectBridgeMetadata by default for Modern producers, honors explicit false, and forwards pure-CSR direct & CORS options', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-direct-cors-'));
    try {
      const producerState: any = {
        originPluginOptions: {
          config: {
            name: 'cors_producer',
            exposes: { './App': './src/ServiceApp.tsx' },
          },
          serviceProvider: {
            origin: 'https://producer.example.com',
            cors: ['https://static-csr.example.com'],
          },
        },
        userConfig: { ssr: true },
      };
      const serverPlugins: Array<(input: { plugins: unknown[] }) => any> = [];
      const chainCallbacks: Array<(chain: any) => void> = [];
      await moduleFederationConfigPlugin(producerState).setup!({
        getConfig: () => ({ server: { ssr: { mode: 'stream' } } }),
        getAppContext: () => ({
          appDirectory: tmpDir,
          distDirectory: path.join(tmpDir, 'dist'),
          internalDirectory: path.join(tmpDir, '.modern-js'),
          metaName: 'modern-js',
        }),
        config: rs.fn(),
        modifyBundlerChain: (cb: (chain: any) => void) =>
          chainCallbacks.push(cb),
        _internalServerPlugins: (cb: any) => serverPlugins.push(cb),
      } as any);

      expect(producerState.csrConfig.manifest.collectBridgeMetadata).toBe(true);
      expect(producerState.ssrConfig.manifest.collectBridgeMetadata).toBe(true);
      const installedProviderPlugin = serverPlugins[0]({ plugins: [] })
        .plugins[0];
      expect(installedProviderPlugin.options.cors).toEqual([
        'https://static-csr.example.com',
      ]);

      // Verify Edge Worker entry also receives cors policy
      const outputValues = new Map<string, unknown>();
      chainCallbacks[0]({
        get: (key: string) => (key === 'target' ? 'web-worker' : undefined),
        target: rs.fn(),
        externals: rs.fn(),
        watchOptions: rs.fn(),
        ignoreWarnings: rs.fn(),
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
        },
      });
      expect(
        fs.readFileSync(producerState.edgeServiceEntryPath, 'utf8'),
      ).toContain('const cors = ["https://static-csr.example.com"];');

      // Explicit `collectBridgeMetadata: false` must be respected for large non-Bridge projects
      const disabledMetaState: any = {
        originPluginOptions: {
          config: {
            name: 'large_non_bridge_producer',
            exposes: { './Util': './src/util.ts' },
            manifest: { collectBridgeMetadata: false },
          },
        },
        userConfig: {},
      };
      await moduleFederationConfigPlugin(disabledMetaState).setup!({
        getConfig: () => ({}),
        getAppContext: () => ({
          appDirectory: tmpDir,
          metaName: 'modern-js',
        }),
        config: rs.fn(),
        modifyBundlerChain: rs.fn(),
        _internalServerPlugins: rs.fn(),
      } as any);
      expect(disabledMetaState.csrConfig.manifest.collectBridgeMetadata).toBe(
        false,
      );

      // Pure static CSR consumer forwards `direct: true` without leaking server credentials
      const csrConsumerState: any = {
        originPluginOptions: {
          config: {
            name: 'static_csr_host',
            remotes: {
              products:
                'products@https://producer.example.com/mf-manifest.json',
            },
          },
          services: {
            '*': {
              direct: true,
              timeoutMs: 12000,
              serviceHeaders: { authorization: 'never-in-browser' },
            },
          },
        },
        userConfig: {},
      };
      await moduleFederationConfigPlugin(csrConsumerState).setup!({
        getConfig: () => ({ server: { ssr: false } }),
        getAppContext: () => ({
          appDirectory: tmpDir,
          metaName: 'modern-js',
        }),
        config: rs.fn(),
        modifyBundlerChain: rs.fn(),
        _internalServerPlugins: rs.fn(),
      } as any);
      const serializedBrowserPlugins = JSON.stringify(
        csrConsumerState.csrConfig.runtimePlugins,
      );
      expect(serializedBrowserPlugins).toContain('"direct":true');
      expect(serializedBrowserPlugins).toContain('"timeoutMs":12000');
      expect(serializedBrowserPlugins).not.toContain('never-in-browser');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
