import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, rs } from '@rstest/core';
import { moduleFederationConfigPlugin } from './configPlugin';
import { builtinModuleFederationPlugin } from './index';

const directories: string[] = [];
function createTempApp() {
  const dir = mkdtempSync(path.join(tmpdir(), 'modern-mf-discovery-'));
  directories.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of directories.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('moduleFederation.discovery public CLI setup', () => {
  it('requires moduleFederation.name when activating discovery without module-federation.config.ts', async () => {
    const dir = createTempApp();
    const plugin = builtinModuleFederationPlugin();
    const api = {
      getConfig: () => ({
        moduleFederation: {
          discovery: './discovery.ts',
        },
      }),
      getAppContext: () => ({
        appDirectory: dir,
        distDirectory: path.join(dir, 'dist'),
        metaName: 'modern-js',
      }),
      isPluginExists: () => false,
      addWatchFiles: rs.fn(),
    } as any;

    await expect(plugin.setup!(api)).rejects.toThrow(
      /moduleFederation\.name is required/,
    );
  });

  it('supports shorthand string discovery config', async () => {
    const dir = createTempApp();
    writeFileSync(
      path.join(dir, 'discovery.ts'),
      'export default async function load() { return { routes: [] }; }\n',
    );

    const runtimePlugins: any[] = [];
    const watched: string[] = [];

    const configPlugin = moduleFederationConfigPlugin({
      originPluginOptions: {
        name: 'portal',
        config: { name: 'portal' },
        discovery: './discovery',
      },
      userConfig: {
        name: 'portal',
        config: { name: 'portal' },
        discovery: './discovery',
      },
      distOutputDir: '',
      assetFileNames: {},
      assetResources: {},
    });

    const api = {
      getConfig: () => ({}),
      getAppContext: () => ({
        appDirectory: dir,
        distDirectory: path.join(dir, 'dist'),
        internalDirectory: path.join(dir, '.modern-js'),
        metaName: 'modern-js',
      }),
      addWatchFiles: (fn: () => string[]) => watched.push(...fn()),
      _internalRuntimePlugins: (fn: (arg: any) => any) => {
        const res = fn({ entrypoint: { entryName: 'index' }, plugins: [] });
        runtimePlugins.push(...res.plugins);
      },
      _internalServerPlugins: rs.fn(),
      modifyBundlerChain: rs.fn(),
      config: rs.fn(),
      onAfterBuild: rs.fn(),
      onDevCompileDone: rs.fn(),
      isPluginExists: () => false,
    } as any;

    await configPlugin.setup!(api);

    expect(watched).toContain(path.join(dir, 'discovery.ts'));
    const discoveryPlugin = runtimePlugins.find(
      item => item.name === 'mfDiscovery',
    );
    expect(discoveryPlugin).toBeDefined();
    expect(discoveryPlugin.config).toEqual({ autoRoutes: true });
  });

  it('registers runtime plugin wrapper and dynamic service plugin when discovery.resolver is configured', async () => {
    const dir = createTempApp();
    writeFileSync(
      path.join(dir, 'discovery.ts'),
      'export default async function load() { return { routes: [] }; }\n',
    );

    const runtimePlugins: any[] = [];
    const serverPlugins: any[] = [];
    const watched: string[] = [];

    const configPlugin = moduleFederationConfigPlugin({
      originPluginOptions: {
        name: 'portal',
        config: { name: 'portal' },
        discovery: {
          resolver: './discovery',
          autoRoutes: false,
          maxDepth: 4,
        },
      },
      userConfig: {
        name: 'portal',
        config: { name: 'portal' },
        discovery: {
          resolver: './discovery',
          autoRoutes: false,
          maxDepth: 4,
        },
      },
      distOutputDir: '',
      assetFileNames: {},
      assetResources: {},
    });

    const api = {
      getConfig: () => ({}),
      getAppContext: () => ({
        appDirectory: dir,
        distDirectory: path.join(dir, 'dist'),
        internalDirectory: path.join(dir, '.modern-js'),
        metaName: 'modern-js',
      }),
      addWatchFiles: (fn: () => string[]) => watched.push(...fn()),
      _internalRuntimePlugins: (fn: (arg: any) => any) => {
        const res = fn({ entrypoint: { entryName: 'index' }, plugins: [] });
        runtimePlugins.push(...res.plugins);
      },
      _internalServerPlugins: (fn: (arg: any) => any) => {
        const res = fn({ plugins: [] });
        serverPlugins.push(...res.plugins);
      },
      modifyBundlerChain: rs.fn(),
      config: rs.fn(),
      onAfterBuild: rs.fn(),
      onDevCompileDone: rs.fn(),
      isPluginExists: () => false,
    } as any;

    await configPlugin.setup!(api);

    expect(watched).toContain(path.join(dir, 'discovery.ts'));
    const discoveryRuntimePlugin = runtimePlugins.find(
      item => item.name === 'mfDiscovery',
    );
    expect(discoveryRuntimePlugin).toBeDefined();
    expect(discoveryRuntimePlugin.config).toEqual({
      autoRoutes: false,
      maxDepth: 4,
    });
    const content = readFileSync(discoveryRuntimePlugin.path, 'utf8');
    expect(content).toContain(`import * as resolver from`);
    expect(content).toContain(`@modern-js/runtime/mf`);
    expect(content).toContain(`export const mfDiscoveryPlugin`);

    // Service server plugin must be auto-registered with allowDynamicRemotes: true
    const serviceServerPlugin = serverPlugins.find(item =>
      String(item.name).includes('servicePlugin'),
    );
    expect(serviceServerPlugin?.options?.allowDynamicRemotes).toBe(true);
  });

  it('throws a clear error when discovery.resolver points to a missing file', async () => {
    const dir = createTempApp();
    const configPlugin = moduleFederationConfigPlugin({
      originPluginOptions: {
        name: 'portal',
        config: { name: 'portal' },
        discovery: { resolver: './missing-resolver' },
      },
      userConfig: {
        name: 'portal',
        config: { name: 'portal' },
        discovery: { resolver: './missing-resolver' },
      },
      distOutputDir: '',
      assetFileNames: {},
      assetResources: {},
    });

    const api = {
      getConfig: () => ({}),
      getAppContext: () => ({
        appDirectory: dir,
        distDirectory: path.join(dir, 'dist'),
        metaName: 'modern-js',
      }),
      addWatchFiles: rs.fn(),
      _internalRuntimePlugins: rs.fn(),
      _internalServerPlugins: rs.fn(),
      modifyBundlerChain: rs.fn(),
      config: rs.fn(),
      onAfterBuild: rs.fn(),
      onDevCompileDone: rs.fn(),
      isPluginExists: () => false,
    } as any;

    await expect(configPlugin.setup!(api)).rejects.toThrow(
      /Discovery resolver module not found/,
    );
  });

  it('forwards progressive strategy, snapshot projection, and idleTimeoutMs options to runtime discovery plugin config', async () => {
    const dir = createTempApp();
    writeFileSync(
      path.join(dir, 'discovery.ts'),
      'export default async function load() { return { routes: [] }; }\n',
    );

    const runtimePlugins: any[] = [];
    const configPlugin = moduleFederationConfigPlugin({
      originPluginOptions: {
        name: 'portal',
        config: { name: 'portal' },
        discovery: {
          resolver: './discovery',
          strategy: 'on-demand',
          snapshot: {
            assetsMode: 'none',
            includeShared: true,
          },
          idleTimeoutMs: 3500,
        },
      },
      userConfig: {
        name: 'portal',
        config: { name: 'portal' },
        discovery: {
          resolver: './discovery',
          strategy: 'on-demand',
          snapshot: {
            assetsMode: 'none',
            includeShared: true,
          },
          idleTimeoutMs: 3500,
        },
      },
      distOutputDir: '',
      assetFileNames: {},
      assetResources: {},
    });

    const api = {
      getConfig: () => ({}),
      getAppContext: () => ({
        appDirectory: dir,
        distDirectory: path.join(dir, 'dist'),
        internalDirectory: path.join(dir, '.modern-js'),
        metaName: 'modern-js',
      }),
      addWatchFiles: rs.fn(),
      _internalRuntimePlugins: (fn: (arg: any) => any) => {
        const res = fn({ entrypoint: { entryName: 'index' }, plugins: [] });
        runtimePlugins.push(...res.plugins);
      },
      _internalServerPlugins: rs.fn(),
      modifyBundlerChain: rs.fn(),
      config: rs.fn(),
      onAfterBuild: rs.fn(),
      onDevCompileDone: rs.fn(),
      isPluginExists: () => false,
    } as any;

    await configPlugin.setup!(api);

    const discoveryPlugin = runtimePlugins.find(
      item => item.name === 'mfDiscovery',
    );
    expect(discoveryPlugin?.config).toEqual({
      autoRoutes: true,
      strategy: 'on-demand',
      snapshot: {
        assetsMode: 'none',
        includeShared: true,
      },
      idleTimeoutMs: 3500,
    });
  });
});
