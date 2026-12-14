import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, rs } from '@rstest/core';
import { logger } from '@modern-js/utils';
import { moduleFederationConfigPlugin } from './configPlugin';
import { builtinModuleFederationPlugin } from './index';

describe('sharedConfig, auto-activation & custom metaName contracts via public plugin entries', () => {
  it('resolves unified requiredVersion from package.json, pnpm catalog:, and installed node_modules via moduleFederationConfigPlugin', async () => {
    const { satisfy } = require('@module-federation/runtime-tools/runtime') as {
      satisfy: (version: string, range: string) => boolean;
    };
    const wsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-shared-unit-'));
    try {
      fs.writeFileSync(
        path.join(wsRoot, 'pnpm-workspace.yaml'),
        'packages:\n  - apps/*\ncatalog:\n  react: ^19.3.0\ncatalogs:\n  ui:\n    react-dom: ~19.3.1\n',
        'utf8',
      );
      const appDir = path.join(wsRoot, 'apps', 'web');
      for (const [pkg, ver] of [
        ['react', '19.3.1'],
        ['react-dom', '19.3.1'],
        ['acme-ui', '2.4.1'],
      ] as const) {
        const dir = path.join(appDir, 'node_modules', pkg);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(
          path.join(dir, 'package.json'),
          JSON.stringify({ name: pkg, version: ver }),
        );
      }
      fs.writeFileSync(
        path.join(appDir, 'package.json'),
        JSON.stringify({
          name: 'web',
          dependencies: {
            react: 'catalog:',
            'react-dom': 'catalog:ui',
            'acme-ui': 'workspace:*',
          },
        }),
      );

      const state: any = {
        originPluginOptions: {
          autoShared: true,
          config: {
            name: 'shared_catalog_app',
            shared: {
              'acme-ui': { singleton: false },
              'pinned-lib': { singleton: true, requiredVersion: false },
            },
          },
        },
        userConfig: {},
        assetResources: {},
        assetFileNames: {},
        distOutputDir: '',
      };

      await moduleFederationConfigPlugin(state).setup!({
        getConfig: () => ({}),
        getAppContext: () => ({
          appDirectory: appDir,
          distDirectory: path.join(appDir, 'dist'),
          internalDirectory: path.join(appDir, 'node_modules', '.modern-js'),
          metaName: 'modern-js',
        }),
        config: rs.fn(),
        modifyBundlerChain: rs.fn(),
        _internalRuntimePlugins: rs.fn(),
        _internalServerPlugins: rs.fn(),
      } as any);

      const shared = state.csrConfig.shared;
      expect(shared.react).toEqual({
        singleton: true,
        requiredVersion: '^19.3.0',
      });
      expect(shared['react-dom']).toEqual({
        singleton: true,
        requiredVersion: '~19.3.1',
      });
      expect(shared['acme-ui']).toEqual({
        singleton: false,
        requiredVersion: '^2.4.1',
      });
      expect(shared['pinned-lib']).toEqual({
        singleton: true,
        requiredVersion: false,
      });
      expect(satisfy('19.2.8', shared.react.requiredVersion)).toBe(false);
      expect(satisfy('19.3.1', shared.react.requiredVersion)).toBe(true);
    } finally {
      fs.rmSync(wsRoot, { recursive: true, force: true });
    }
  });

  it('auto-detects .mts configs and sanitizes RSC shared react/react-server-dom-rspack via public plugin entries', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-rsc-shared-'));
    try {
      fs.writeFileSync(
        path.join(tmpDir, 'package.json'),
        JSON.stringify({
          name: 'rsc-app',
          dependencies: { react: '^19.3.1', 'react-dom': '^19.3.1' },
        }),
      );
      const state: any = {
        originPluginOptions: {
          autoShared: true,
          config: {
            name: 'rsc_shared_app',
            shared: {
              'react/jsx-runtime': { singleton: true },
              'react-server-dom-rspack': { singleton: true },
            },
          },
        },
        userConfig: {},
        assetResources: {},
        assetFileNames: {},
        distOutputDir: '',
      };

      await moduleFederationConfigPlugin(state).setup!({
        getConfig: () => ({ server: { ssr: { mode: 'stream' }, rsc: true } }),
        getAppContext: () => ({
          appDirectory: tmpDir,
          distDirectory: path.join(tmpDir, 'dist'),
          internalDirectory: path.join(tmpDir, 'node_modules', '.modern-js'),
          metaName: 'modern-js',
        }),
        config: rs.fn(),
        modifyBundlerChain: rs.fn(),
        _internalRuntimePlugins: rs.fn(),
        _internalServerPlugins: rs.fn(),
      } as any);

      expect(state.csrConfig.shared['react/jsx-runtime']).toBeUndefined();
      expect(state.csrConfig.shared['react-server-dom-rspack']).toBeUndefined();
      expect(state.csrConfig.shared['react-dom']).toEqual({
        singleton: true,
        requiredVersion: '^19.3.1',
      });
      expect(state.ssrConfig.shared).toEqual({});
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('auto-yields on legacy plugin coexistence, rejects misplaced container keys, and wires custom metaName runtime aliases', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-edenx-alias-'));
    const warnSpy = rs.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      const mtsPath = path.join(tmpDir, 'module-federation.config.mts');
      fs.writeFileSync(mtsPath, 'export default { name: "mts_app" };\n');

      // Auto-yields with warning when moduleFederation is undefined and legacy plugin exists
      const watchFiles: string[] = [];
      await builtinModuleFederationPlugin().setup!({
        getAppContext: () => ({ appDirectory: tmpDir }),
        getConfig: () => ({}),
        isPluginExists: (name: string) =>
          name === '@modern-js/plugin-module-federation',
        addWatchFiles: (fn: () => string[]) => watchFiles.push(...fn()),
      } as any);
      expect(watchFiles).toContain(mtsPath);
      expect(warnSpy).toHaveBeenCalledTimes(1);

      // Rejects misplaced container-level keys directly on moduleFederation
      await expect(
        builtinModuleFederationPlugin().setup!({
          getAppContext: () => ({ appDirectory: tmpDir }),
          getConfig: () => ({
            moduleFederation: {
              name: 'bad',
              remotes: { a: 'a@http://localhost/mf.json' },
            },
          }),
          isPluginExists: () => false,
          addWatchFiles: rs.fn(),
        } as any),
      ).rejects.toThrow(/must be placed under "moduleFederation.config"/);

      const configCallbacks: Array<() => any> = [];
      const state: any = {
        originPluginOptions: {
          config: { name: 'edenx_host' },
        },
        userConfig: {},
        assetResources: {},
        assetFileNames: {},
        distOutputDir: '',
      };

      await moduleFederationConfigPlugin(state).setup!({
        getConfig: () => ({}),
        getAppContext: () => ({
          appDirectory: tmpDir,
          distDirectory: path.join(tmpDir, 'dist'),
          internalDirectory: path.join(tmpDir, 'node_modules', '.modern-js'),
          metaName: 'edenx',
        }),
        config: (cb: () => any) => configCallbacks.push(cb),
        modifyBundlerChain: rs.fn(),
        _internalRuntimePlugins: rs.fn(),
        _internalServerPlugins: rs.fn(),
      } as any);

      const resolvedConfig = configCallbacks[0]();
      expect(resolvedConfig.resolve.alias['@edenx/runtime/mf$']).toBeDefined();
    } finally {
      warnSpy.mockRestore();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
