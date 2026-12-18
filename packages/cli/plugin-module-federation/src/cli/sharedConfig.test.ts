import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, rs } from '@rstest/core';
import { logger } from '@modern-js/utils';
import { BridgeSSRPlugin } from './BridgeSSRPlugin';
import { resolveActivation } from './activation';
import {
  applyAutoShared,
  resolveSharedRequiredVersions,
  sanitizeRscSharedConfig,
} from './sharedConfig';

describe('sharedConfig, activation & BridgeSSRPlugin metaName contracts', () => {
  it('resolves unified requiredVersion from package.json, pnpm catalog:, and installed node_modules', () => {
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

      const resolved: any = resolveSharedRequiredVersions(
        {
          react: { singleton: true, strictVersion: true },
          'react-dom': { singleton: true, strictVersion: true },
          'acme-ui': { singleton: false },
          'pinned-lib': { singleton: true, requiredVersion: false },
        },
        appDir,
      );
      expect(resolved).toEqual({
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
        'acme-ui': { singleton: false, requiredVersion: '^2.4.1' },
        'pinned-lib': { singleton: true, requiredVersion: false },
      });
      expect(satisfy('19.2.8', resolved.react.requiredVersion)).toBe(false);
      expect(satisfy('19.3.1', resolved.react.requiredVersion)).toBe(true);

      // RSC shared sanitization excludes react/jsx-runtime & react-server-dom-rspack, isolating server/worker
      const rscClient: any = sanitizeRscSharedConfig(
        {
          react: { singleton: true },
          'react/jsx-runtime': { singleton: true },
          'react-server-dom-rspack': { singleton: true },
        },
        { appDirectory: appDir, reactSharing: 'paired-client' },
      );
      expect(rscClient['react/jsx-runtime']).toBeUndefined();
      expect(rscClient['react-server-dom-rspack']).toBeUndefined();
      expect(rscClient['react-dom']).toEqual({
        singleton: true,
        requiredVersion: '~19.3.1',
      });
      expect(
        sanitizeRscSharedConfig(rscClient, {
          appDirectory: appDir,
          reactSharing: 'local',
        }),
      ).toEqual({});
    } finally {
      fs.rmSync(wsRoot, { recursive: true, force: true });
    }
  });

  it('preserves react-dom/ prefix, array issuerLayer policies, and skips react-dom/client on React < 18', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-autoshared-'));
    try {
      fs.writeFileSync(
        path.join(tmpDir, 'package.json'),
        JSON.stringify({
          dependencies: { react: '^19.3.1', 'react-dom': '^19.3.1' },
        }),
      );

      // 1. 'react-dom/' prefix skips 'react-dom/client' and honors explicit bare 'react-dom'
      expect(
        applyAutoShared(
          {
            'react-dom/': { singleton: true },
            'react-dom': { singleton: false, eager: true },
          },
          true,
          tmpDir,
        ),
      ).toEqual({
        'react-dom/': { singleton: true },
        react: { singleton: true, requiredVersion: '^19.3.1' },
        'react-dom': {
          singleton: false,
          eager: true,
          requiredVersion: '^19.3.1',
        },
      });

      // 2. Array shared keeps distinct issuerLayer rules for the same package untouched
      const layered = applyAutoShared(
        [
          { 'layered-pkg': { issuerLayer: 'rsc', singleton: false } },
          { 'layered-pkg': { issuerLayer: 'ssr', singleton: true } },
        ] as any,
        true,
        tmpDir,
      );
      expect(Array.isArray(layered)).toBe(true);
      expect((layered as any[]).slice(0, 2)).toEqual([
        { 'layered-pkg': { issuerLayer: 'rsc', singleton: false } },
        { 'layered-pkg': { issuerLayer: 'ssr', singleton: true } },
      ]);

      // 3. React 17 installed -> omits non-existent react-dom/client
      const r17DomDir = path.join(tmpDir, 'node_modules', 'react-dom');
      fs.mkdirSync(r17DomDir, { recursive: true });
      fs.writeFileSync(
        path.join(r17DomDir, 'package.json'),
        JSON.stringify({ name: 'react-dom', version: '17.0.2' }),
      );
      const r17Shared: any = applyAutoShared(undefined, true, tmpDir);
      expect(r17Shared['react-dom/client']).toBeUndefined();
      expect(r17Shared.react).toBeDefined();
      expect(r17Shared['react-dom']).toBeDefined();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('auto-detects .mts/.js configs, auto-yields when legacy plugin coexists with implicit config, and rejects misplaced container keys', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-activation-'));
    const warnSpy = rs.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      const mtsPath = path.join(tmpDir, 'module-federation.config.mts');
      fs.writeFileSync(mtsPath, 'export default { name: "mts_app" };\n');

      // Auto-activates .mts when no legacy plugin is registered
      const active = resolveActivation(undefined, tmpDir, () => false);
      expect(active.enabled).toBe(true);
      expect(active.watchPath).toBe(mtsPath);

      // Auto-yields with warning when value === undefined and legacy plugin is registered
      const yielded = resolveActivation(
        undefined,
        tmpDir,
        name => name === '@modern-js/plugin-module-federation',
      );
      expect(yielded.enabled).toBe(false);
      expect(warnSpy).toHaveBeenCalledTimes(1);

      // Hard-errors when explicit moduleFederation: {...} AND legacy plugin are both configured
      expect(() =>
        resolveActivation(
          { config: { name: 'explicit' } },
          tmpDir,
          name => name === '@modern-js/plugin-module-federation',
        ),
      ).toThrow(/cannot be enabled together/);

      // Rejects misplaced container-level keys directly on moduleFederation
      expect(() =>
        resolveActivation(
          { name: 'bad', remotes: { a: 'a@http://localhost/mf.json' } } as any,
          tmpDir,
          () => false,
        ),
      ).toThrow(/must be placed under "moduleFederation.config"/);
    } finally {
      warnSpy.mockRestore();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('resolves @<metaName>/runtime/mf and route-scope subpaths to physical files in BridgeSSRPlugin for strict-pnpm EdenX apps', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-edenx-bridge-'));
    try {
      const edenxRuntimeDir = path.join(tmpDir, 'node_modules', '@edenx', 'runtime');
      fs.mkdirSync(path.join(edenxRuntimeDir, 'dist'), { recursive: true });
      const mfClientFile = path.join(edenxRuntimeDir, 'dist', 'mf.mjs');
      const mfServerFile = path.join(edenxRuntimeDir, 'dist', 'mf.node.mjs');
      const scopeServerFile = path.join(edenxRuntimeDir, 'dist', 'scope.node.mjs');
      for (const f of [mfClientFile, mfServerFile, scopeServerFile]) {
        fs.writeFileSync(f, 'export {};\n');
      }
      fs.writeFileSync(
        path.join(edenxRuntimeDir, 'package.json'),
        JSON.stringify({
          name: '@edenx/runtime',
          exports: {
            './mf': { default: './dist/mf.mjs' },
            './mf/server': { default: './dist/mf.node.mjs' },
            './internal/route-scope/server': { default: './dist/scope.node.mjs' },
          },
        }),
      );

      let beforeResolve!: (data: any) => void;
      new BridgeSSRPlugin('edenx', '/mock/bridge-ssr.mjs').apply({
        context: tmpDir,
        options: { target: 'node' },
        hooks: {
          normalModuleFactory: {
            tap(_name: string, fn: any) {
              fn({
                hooks: {
                  beforeResolve: {
                    tap(_n: string, cb: any) {
                      beforeResolve = cb;
                    },
                  },
                },
              });
            },
          },
        },
      } as any);

      const ssrData = { request: '@edenx/runtime/mf', context: tmpDir };
      beforeResolve(ssrData);
      expect(fs.realpathSync(ssrData.request)).toBe(fs.realpathSync(mfServerFile));

      const rscData = {
        request: '@edenx/runtime/mf',
        context: tmpDir,
        contextInfo: { issuerLayer: 'react-server-components' },
      };
      beforeResolve(rscData);
      expect(fs.realpathSync(rscData.request)).toBe(fs.realpathSync(mfClientFile));

      const scopeData = {
        request: '@edenx/runtime/internal/route-scope',
        context: tmpDir,
      };
      beforeResolve(scopeData);
      expect(fs.realpathSync(scopeData.request)).toBe(
        fs.realpathSync(scopeServerFile),
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
