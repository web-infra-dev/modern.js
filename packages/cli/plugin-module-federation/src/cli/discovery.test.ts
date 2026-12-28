import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, rs } from '@rstest/core';
import type { PluginOptions } from '../types';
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

async function runDiscoveryConfigPlugin(
  discovery: PluginOptions['discovery'],
  options: { createResolverFile?: boolean; service?: PluginOptions['service'] } = {
    createResolverFile: true,
  },
) {
  const dir = createTempApp();
  if (options.createResolverFile) {
    writeFileSync(
      path.join(dir, 'discovery.ts'),
      'export default async function load() { return { routes: [] }; }\n',
    );
  }

  const runtimePlugins: any[] = [];
  const serverPlugins: any[] = [];
  const watched: string[] = [];
  const pluginOpts: PluginOptions = {
    name: 'portal',
    config: { name: 'portal' },
    discovery,
    ...(options.service !== undefined ? { service: options.service } : {}),
  };

  const configPlugin = moduleFederationConfigPlugin({
    originPluginOptions: pluginOpts,
    userConfig: pluginOpts,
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
  return { dir, runtimePlugins, serverPlugins, watched };
}

describe('moduleFederation.discovery public CLI setup', () => {
  it('requires moduleFederation.name when activating discovery without module-federation.config.ts', async () => {
    const dir = createTempApp();
    const plugin = builtinModuleFederationPlugin();
    const api = {
      getConfig: () => ({
        moduleFederation: { discovery: './discovery.ts' },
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

  it('throws a clear error when discovery.resolver points to a missing file', async () => {
    await expect(
      runDiscoveryConfigPlugin(
        { resolver: './missing-resolver' },
        { createResolverFile: false },
      ),
    ).rejects.toThrow(/Discovery resolver module not found/);
  });

  it.each<{
    label: string;
    discovery: PluginOptions['discovery'];
    expectedConfig: Record<string, unknown>;
    checkWrapperAndService?: boolean;
  }>([
    {
      label: 'shorthand string discovery config',
      discovery: './discovery',
      expectedConfig: { autoRoutes: true },
    },
    {
      label:
        'explicit resolver, autoRoutes=false, maxDepth, wrapper & dynamic service ingress',
      discovery: { resolver: './discovery', autoRoutes: false, maxDepth: 4 },
      expectedConfig: { autoRoutes: false, maxDepth: 4 },
      checkWrapperAndService: true,
    },
    {
      label:
        'progressive strategy, snapshot projection, and idleTimeoutMs forwarding',
      discovery: {
        resolver: './discovery',
        strategy: 'on-demand',
        snapshot: { assetsMode: 'none', includeShared: true },
        idleTimeoutMs: 3500,
        strictSid: true,
      },
      expectedConfig: {
        autoRoutes: true,
        strategy: 'on-demand',
        snapshot: { assetsMode: 'none', includeShared: true },
        idleTimeoutMs: 3500,
        strictSid: true,
      },
    },
  ])(
    'configures runtime plugin for $label',
    async ({ discovery, expectedConfig, checkWrapperAndService }) => {
      const { dir, runtimePlugins, serverPlugins, watched } =
        await runDiscoveryConfigPlugin(discovery);

      expect(watched).toContain(path.join(dir, 'discovery.ts'));
      const discoveryPlugin = runtimePlugins.find(
        item => item.name === 'mfDiscovery',
      );
      expect(discoveryPlugin).toBeDefined();
      expect(discoveryPlugin.config).toEqual(expectedConfig);

      if (checkWrapperAndService) {
        const content = readFileSync(discoveryPlugin.path, 'utf8');
        expect(content).toContain('import * as resolver from');
        expect(content).toContain('@modern-js/runtime/internal/mf/discovery');
        expect(content).toContain('export const mfDiscoveryPlugin');

        // Discovery alone does not inject Service server/browser plugins unless service is explicitly enabled
        expect(
          serverPlugins.find(item => String(item.name).includes('servicePlugin')),
        ).toBeUndefined();

        const withService = await runDiscoveryConfigPlugin(discovery, {
          createResolverFile: true,
          service: true,
        });
        const serviceServerPlugin = withService.serverPlugins.find(item =>
          String(item.name).includes('servicePlugin'),
        );
        expect(serviceServerPlugin?.options?.allowDynamicRemotes).toBe(true);
      }
    },
  );
});
