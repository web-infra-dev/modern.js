import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, rs } from '@rstest/core';
import { logger } from '@modern-js/utils';
import { BridgeSSRPlugin } from './BridgeSSRPlugin';
import { resolveActivation } from './activation';
import {
  SERVER_ONLY_SHARED_LAYERS,
  applyAutoShared,
  collectCustomExposeLayers,
  createNonRscPackageEntryResolver,
  hasExplicitNonRscReactLayer,
  hasTraditionalSsrExposes,
  resolveSharedRequiredVersions,
  sanitizeRscSharedConfig,
  shouldEnableAutoSharedReact,
  stripServerOnlySharedLayers,
  supportsRspackSharedIssuerLayer,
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

  it('evaluates Rspack issuerLayer capability across 2.3, 2.4 canary/beta/rc/stable, and 2.5+/3.x versions', () => {
    expect(supportsRspackSharedIssuerLayer(undefined)).toBe(false);
    expect(supportsRspackSharedIssuerLayer('')).toBe(false);
    expect(supportsRspackSharedIssuerLayer('not-a-semver')).toBe(false);
    expect(supportsRspackSharedIssuerLayer('1.7.12')).toBe(false);
    expect(
      supportsRspackSharedIssuerLayer('2.3.4-canary-24cae013-20261120083057'),
    ).toBe(false);
    expect(supportsRspackSharedIssuerLayer('2.3.9')).toBe(false);
    expect(supportsRspackSharedIssuerLayer('2.4.0-alpha.0')).toBe(false);
    expect(supportsRspackSharedIssuerLayer('2.4.0-beta.0')).toBe(true);
    expect(supportsRspackSharedIssuerLayer('2.4.0-beta.1')).toBe(true);
    expect(
      supportsRspackSharedIssuerLayer('2.4.0-canary-fdcadca3-20261222101517'),
    ).toBe(true);
    expect(supportsRspackSharedIssuerLayer('2.4.0-canary.0')).toBe(true);
    expect(supportsRspackSharedIssuerLayer('2.4.0-rc.0')).toBe(true);
    expect(supportsRspackSharedIssuerLayer('2.4.0')).toBe(true);
    expect(supportsRspackSharedIssuerLayer('2.4.1-canary-abc123')).toBe(true);
    expect(supportsRspackSharedIssuerLayer('2.4.1')).toBe(true);
    expect(supportsRspackSharedIssuerLayer('2.5.0-alpha.0')).toBe(true);
    expect(supportsRspackSharedIssuerLayer('3.0.0-alpha.0')).toBe(true);
  });

  it('isolates RSC React providers, preserves Node SSR import:false, filters Service exposes from custom layers, and keeps local mode isolated', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-rsc-shared-'));
    try {
      const reactDir = path.join(tmpDir, 'node_modules', 'react');
      const reactDomDir = path.join(tmpDir, 'node_modules', 'react-dom');
      fs.mkdirSync(reactDir, { recursive: true });
      fs.mkdirSync(reactDomDir, { recursive: true });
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
        path.join(reactDir, 'react.react-server.js'),
        'module.exports = {};',
      );
      fs.writeFileSync(
        path.join(reactDomDir, 'package.json'),
        JSON.stringify({
          name: 'react-dom',
          version: '19.3.1',
          exports: {
            '.': {
              'react-server': './react-dom.react-server.js',
              default: './index.js',
            },
          },
        }),
      );
      fs.writeFileSync(
        path.join(reactDomDir, 'index.js'),
        'module.exports = {};',
      );
      fs.writeFileSync(
        path.join(tmpDir, 'package.json'),
        JSON.stringify({
          name: 'rsc-shared-unit',
          dependencies: { react: '^19.3.1', 'react-dom': '^19.3.1' },
        }),
      );

      // 1. Node SSR pins bare react to non-react-server index.js + version,
      //    preserves consumer-only `import: false`, rejects react-server-components & rsc-common,
      //    and keeps explicit custom non-RSC layers.
      const nodeShared = sanitizeRscSharedConfig(
        [
          { react: { singleton: true } },
          { 'react-dom': { singleton: true, import: false } },
          { react: { issuerLayer: 'react-server-components' } },
          { react: { issuerLayer: 'rsc-common' } },
          { react: { layer: 'react-server-components' } },
          { react: { layer: 'rsc-common' } },
          { react: { singleton: true, issuerLayer: 'catalog' } },
          { 'react-dom/client': { singleton: true } },
        ],
        { appDirectory: tmpDir, reactSharing: 'ssr' },
      ) as Array<Record<string, any>>;

      const realReactIndex = fs.realpathSync(path.join(reactDir, 'index.js'));

      expect(nodeShared).toHaveLength(3);
      expect(nodeShared[0].react).toEqual({
        singleton: true,
        issuerLayer: 'server-side-rendering',
        import: realReactIndex,
        version: '19.3.1',
        shareKey: 'react',
        packageName: 'react',
        requiredVersion: '^19.3.1',
      });
      expect(nodeShared[1]['react-dom']).toEqual({
        singleton: true,
        import: false,
        issuerLayer: 'server-side-rendering',
      });
      expect(nodeShared[2].react).toEqual({
        singleton: true,
        issuerLayer: 'catalog',
        import: realReactIndex,
        version: '19.3.1',
        shareKey: 'react',
        packageName: 'react',
        requiredVersion: '^19.3.1',
      });

      // 2. Local mode (used by Edge Workers and non-federated RSC server builds)
      //    keeps all react/react-dom entries local while preserving non-React shared deps.
      const localShared = sanitizeRscSharedConfig(
        {
          react: { singleton: true, issuerLayer: 'server-side-rendering' },
          'react-dom': { singleton: true, import: false },
          lodash: { singleton: true, requiredVersion: '^4.17.21' },
        },
        { appDirectory: tmpDir, reactSharing: 'local' },
      ) as Record<string, any>;
      expect(localShared.react).toBeUndefined();
      expect(localShared['react-dom']).toBeUndefined();
      expect(localShared.lodash).toEqual({
        singleton: true,
        requiredVersion: '^4.17.21',
      });

      // 3. collectCustomExposeLayers & hasTraditionalSsrExposes ignore Service App exposes,
      //    .data exposes, and RSC layers while keeping traditional non-Service exposes.
      const mixedExposes = {
        './ProductList': {
          import: './src/ProductList.tsx',
          layer: 'catalog',
          isService: false,
        },
        './ServiceCard': {
          import: './src/ServiceCard.tsx',
          layer: 'service-layer',
          isService: true,
        },
        './DefaultService': {
          import: './src/DefaultService.tsx',
          layer: 'default-service-layer',
        },
        './Loader.data': {
          import: './src/Loader.data.ts',
          layer: 'data-layer',
        },
        './ServerOnly': {
          import: './src/ServerOnly.tsx',
          layer: 'react-server-components',
        },
        './AsyncStore': { import: './src/store.ts', layer: 'rsc-common' },
        './SsrDefault': {
          import: './src/Ssr.tsx',
          layer: 'server-side-rendering',
        },
      };
      expect(collectCustomExposeLayers(mixedExposes)).toEqual([
        'catalog',
        'default-service-layer',
      ]);
      expect(
        collectCustomExposeLayers(mixedExposes, { defaultIsService: true }),
      ).toEqual(['catalog']);
      expect(
        hasTraditionalSsrExposes(
          {
            './ServiceCard': { import: './src/ServiceCard.tsx', layer: 'svc' },
            './Loader.data': './src/Loader.data.ts',
            './ServerOnly': {
              import: './src/ServerOnly.tsx',
              layer: 'react-server-components',
            },
            './AsyncStore': { import: './src/store.ts', layer: 'rsc-common' },
          },
          { defaultIsService: true },
        ),
      ).toBe(false);
      expect(
        hasTraditionalSsrExposes(mixedExposes, { defaultIsService: true }),
      ).toBe(true);

      expect(
        hasExplicitNonRscReactLayer({
          react: { singleton: true, issuerLayer: 'react-server-components' },
          'react-dom': { singleton: true, layer: 'rsc-common' },
        }),
      ).toBe(false);
      expect(
        hasExplicitNonRscReactLayer({
          react: { singleton: true, issuerLayer: 'server-side-rendering' },
        }),
      ).toBe(true);
      expect(
        hasExplicitNonRscReactLayer([
          { 'react-dom': { singleton: true, layer: 'catalog' } },
        ]),
      ).toBe(true);

      const customLayers = collectCustomExposeLayers(mixedExposes, {
        defaultIsService: true,
      });
      const expandedShared = sanitizeRscSharedConfig(
        { react: { singleton: true } },
        {
          appDirectory: tmpDir,
          reactSharing: 'ssr',
          extraIssuerLayers: customLayers,
        },
      ) as Array<Record<string, any>>;
      expect(Array.isArray(expandedShared)).toBe(true);
      expect(expandedShared.map(item => item.react.issuerLayer)).toEqual([
        'server-side-rendering',
        'catalog',
      ]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('prefers node/require/import over default in package exports and safely falls back to local when physical entry or version cannot be pinned', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-rsc-exports-'));
    try {
      const reactDir = path.join(tmpDir, 'node_modules', 'react');
      const reactDomDir = path.join(tmpDir, 'node_modules', 'react-dom');
      fs.mkdirSync(reactDir, { recursive: true });
      fs.mkdirSync(reactDomDir, { recursive: true });
      fs.writeFileSync(
        path.join(tmpDir, 'package.json'),
        JSON.stringify({
          name: 'exports-priority-unit',
          dependencies: { react: '^19.3.1', 'react-dom': '^19.3.1' },
        }),
      );
      fs.writeFileSync(
        path.join(reactDir, 'package.json'),
        JSON.stringify({
          name: 'react',
          version: '19.3.1',
          exports: {
            '.': {
              'react-server': './rsc.js',
              node: './node.js',
              default: './browser.js',
            },
          },
        }),
      );
      fs.writeFileSync(path.join(reactDir, 'rsc.js'), 'module.exports = {};');
      fs.writeFileSync(path.join(reactDir, 'node.js'), 'module.exports = {};');
      fs.writeFileSync(
        path.join(reactDir, 'browser.js'),
        'module.exports = {};',
      );
      // react-dom has no version in its installed package.json -> should fall back to local
      fs.writeFileSync(
        path.join(reactDomDir, 'package.json'),
        JSON.stringify({
          name: 'react-dom',
          exports: {
            '.': {
              'react-server': './react-dom.react-server.js',
              node: './react-server.node.js',
              default: './index.js',
            },
          },
        }),
      );
      fs.writeFileSync(
        path.join(reactDomDir, 'react-server.node.js'),
        'module.exports = {};',
      );
      fs.writeFileSync(
        path.join(reactDomDir, 'index.js'),
        'module.exports = {};',
      );

      const resolveEntry = createNonRscPackageEntryResolver(tmpDir);
      const resolvedReact = resolveEntry('react');
      expect(resolvedReact).toEqual({
        entryPath: fs.realpathSync(path.join(reactDir, 'node.js')),
        version: '19.3.1',
      });
      // Skips react-server-named node branch and falls through to default index.js
      const resolvedReactDom = resolveEntry('react-dom');
      expect(resolvedReactDom).toEqual({
        entryPath: fs.realpathSync(path.join(reactDomDir, 'index.js')),
        version: undefined,
      });

      // Missing version on react-dom (with import !== false) safely falls back to local (undefined),
      // while react with pinned physical node.js + version is shared.
      const sanitized = sanitizeRscSharedConfig(
        {
          react: { singleton: true },
          'react-dom': { singleton: true },
        },
        { appDirectory: tmpDir, reactSharing: 'ssr' },
      ) as Record<string, any>;
      expect(sanitized.react).toMatchObject({
        import: fs.realpathSync(path.join(reactDir, 'node.js')),
        version: '19.3.1',
        issuerLayer: 'server-side-rendering',
      });
      expect(sanitized['react-dom']).toBeUndefined();

      // When resolveEntry fails completely or omits version, bare providers fall back to local,
      // while consumer-only `import: false` and explicit physical entry + version remain valid.
      const fallbackUnresolved = sanitizeRscSharedConfig(
        {
          react: { singleton: true },
          'react-dom': { singleton: true, import: false },
        },
        {
          appDirectory: tmpDir,
          reactSharing: 'ssr',
          resolveEntry: () => undefined,
        },
      ) as Record<string, any>;
      expect(fallbackUnresolved.react).toBeUndefined();
      expect(fallbackUnresolved['react-dom']).toEqual({
        singleton: true,
        import: false,
        issuerLayer: 'server-side-rendering',
      });

      const fallbackMissingVersion = sanitizeRscSharedConfig(
        {
          react: { singleton: true },
        },
        {
          appDirectory: tmpDir,
          reactSharing: 'ssr',
          resolveEntry: () => ({
            entryPath: fs.realpathSync(path.join(reactDir, 'node.js')),
          }),
        },
      ) as Record<string, any>;
      expect(fallbackMissingVersion.react).toBeUndefined();

      const explicitPhysical = sanitizeRscSharedConfig(
        {
          react: {
            singleton: true,
            import: path.join(reactDir, 'node.js'),
            version: '19.3.1',
          },
        },
        {
          appDirectory: tmpDir,
          reactSharing: 'ssr',
          resolveEntry: () => undefined,
        },
      ) as Record<string, any>;
      expect(explicitPhysical.react).toMatchObject({
        import: path.join(reactDir, 'node.js'),
        version: '19.3.1',
        issuerLayer: 'server-side-rendering',
      });

      // Fallback via appRequire.resolve(pkgName) backfills version from resolvePkgVersion
      const fallbackPkgDir = path.join(tmpDir, 'node_modules', 'fallback-pkg');
      fs.mkdirSync(fallbackPkgDir, { recursive: true });
      fs.writeFileSync(
        path.join(fallbackPkgDir, 'index.js'),
        'module.exports = {};',
      );
      const fallbackResolver = createNonRscPackageEntryResolver(tmpDir, pkg =>
        pkg === 'fallback-pkg' ? '^2.5.0' : undefined,
      );
      expect(fallbackResolver('fallback-pkg')).toEqual({
        entryPath: fs.realpathSync(path.join(fallbackPkgDir, 'index.js')),
        version: '2.5.0',
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('defaults autoShared to false when omitted and enables React singletons only when explicitly opted in', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-autoshared-def-'));
    try {
      fs.writeFileSync(
        path.join(tmpDir, 'package.json'),
        JSON.stringify({
          dependencies: {
            react: '^19.3.1',
            'react-dom': '^19.3.1',
            lodash: '^4.17.21',
          },
        }),
      );

      expect(shouldEnableAutoSharedReact(undefined)).toBe(false);
      expect(shouldEnableAutoSharedReact(false)).toBe(false);
      expect(shouldEnableAutoSharedReact({ react: false })).toBe(false);
      expect(shouldEnableAutoSharedReact(true)).toBe(true);
      expect(shouldEnableAutoSharedReact({})).toBe(true);
      expect(shouldEnableAutoSharedReact({ react: true })).toBe(true);

      const manualShared = { lodash: { singleton: true } };
      expect(applyAutoShared(undefined, undefined, tmpDir)).toBeUndefined();
      expect(applyAutoShared(manualShared, undefined, tmpDir)).toBe(
        manualShared,
      );
      expect(applyAutoShared(manualShared, false, tmpDir)).toBe(manualShared);
      expect(applyAutoShared(manualShared, { react: false }, tmpDir)).toBe(
        manualShared,
      );

      for (const enabledOption of [true, {}, { react: true }] as const) {
        expect(applyAutoShared(manualShared, enabledOption, tmpDir)).toEqual({
          lodash: { singleton: true, requiredVersion: '^4.17.21' },
          react: { singleton: true, requiredVersion: '^19.3.1' },
          'react-dom': { singleton: true, requiredVersion: '^19.3.1' },
          'react-dom/client': { singleton: true, requiredVersion: '^19.3.1' },
        });
      }

      // Zero-config discovery activation also respects autoShared defaulting to false
      const discoveryDefault = resolveActivation(
        { name: 'portal', discovery: true },
        tmpDir,
        () => false,
      );
      expect(discoveryDefault.enabled).toBe(true);
      expect(discoveryDefault.config.config?.shared).toBeUndefined();

      const discoveryOptIn = resolveActivation(
        { name: 'portal', discovery: true, autoShared: true },
        tmpDir,
        () => false,
      );
      expect(discoveryOptIn.config.config?.shared).toEqual({
        react: { singleton: true, requiredVersion: '^19.3.1' },
        'react-dom': { singleton: true, requiredVersion: '^19.3.1' },
        'react-dom/client': { singleton: true, requiredVersion: '^19.3.1' },
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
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

  it('strips server-only issuerLayer/layer entries from client shared configs and deduplicates SSR shared entries by (shareKey, issuerLayer)', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-server-layer-'));
    try {
      const reactDir = path.join(tmpDir, 'node_modules', 'react');
      const reactDomDir = path.join(tmpDir, 'node_modules', 'react-dom');
      fs.mkdirSync(reactDir, { recursive: true });
      fs.mkdirSync(reactDomDir, { recursive: true });
      fs.writeFileSync(
        path.join(tmpDir, 'package.json'),
        JSON.stringify({
          name: 'server-layer-dedup-unit',
          dependencies: { react: '^19.3.1', 'react-dom': '^19.3.1' },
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
        path.join(reactDomDir, 'package.json'),
        JSON.stringify({
          name: 'react-dom',
          version: '19.3.1',
          exports: {
            '.': {
              'react-server': './react-dom.react-server.js',
              default: './index.js',
            },
            './client': './client.js',
          },
        }),
      );
      fs.writeFileSync(
        path.join(reactDomDir, 'index.js'),
        'module.exports = {};',
      );
      fs.writeFileSync(
        path.join(reactDomDir, 'client.js'),
        'module.exports = {};',
      );

      expect(Array.from(SERVER_ONLY_SHARED_LAYERS)).toEqual([
        'server-side-rendering',
        'react-server-components',
        'rsc-common',
      ]);

      // 1. Object form with explicit server-side-rendering issuerLayer + autoShared:
      //    stripping server-only layers before applyAutoShared lets client receive clean unlayered react/react-dom/react-dom/client.
      const strippedObj = stripServerOnlySharedLayers({
        react: { singleton: true, issuerLayer: 'server-side-rendering' },
        'react-dom': { singleton: true, layer: 'server-side-rendering' },
        'rsc-only-dep': {
          singleton: true,
          issuerLayer: 'react-server-components',
        },
        'common-only-dep': { singleton: true, layer: 'rsc-common' },
        'custom-layer-dep': { singleton: true, issuerLayer: 'catalog' },
      });
      expect(strippedObj).toEqual({
        'custom-layer-dep': { singleton: true, issuerLayer: 'catalog' },
      });

      const autoClientAfterStrip = applyAutoShared(
        strippedObj,
        true,
        tmpDir,
      ) as Record<string, any>;
      expect(autoClientAfterStrip.react).toEqual({
        singleton: true,
        requiredVersion: '^19.3.1',
      });
      expect(autoClientAfterStrip['react-dom']).toEqual({
        singleton: true,
        requiredVersion: '^19.3.1',
      });
      expect(autoClientAfterStrip['react-dom/client']).toEqual({
        singleton: true,
        requiredVersion: '^19.3.1',
      });
      expect(autoClientAfterStrip.react.issuerLayer).toBeUndefined();
      expect(autoClientAfterStrip['react-dom'].issuerLayer).toBeUndefined();
      expect(
        autoClientAfterStrip['react-dom/client'].issuerLayer,
      ).toBeUndefined();

      // 2. Without autoShared, client sanitization cleanly strips server-only layers so no dead ProvideShared is emitted.
      const clientOnlyStripped = sanitizeRscSharedConfig(
        {
          react: { singleton: true, issuerLayer: 'server-side-rendering' },
          'react-dom': { singleton: true, layer: 'server-side-rendering' },
          lodash: { singleton: true, requiredVersion: '^4.17.21' },
        },
        { appDirectory: tmpDir, reactSharing: 'client' },
      ) as Record<string, any>;
      expect(clientOnlyStripped.react).toBeUndefined();
      expect(clientOnlyStripped['react-dom']).toBeUndefined();
      expect(clientOnlyStripped.lodash).toEqual({
        singleton: true,
        requiredVersion: '^4.17.21',
      });

      // 3. Array dual-write: both 'client' and 'paired-client' drop server-only entries so unlayered client react
      //    is preserved and never overwritten by Object.assign in 'paired-client'.
      const dualWriteArray = [
        { react: { singleton: true } },
        {
          react: {
            singleton: true,
            strictVersion: true,
            issuerLayer: 'server-side-rendering',
          },
        },
        { 'react-dom/client': { singleton: true } },
      ];
      const sanitizedClientArray = sanitizeRscSharedConfig(dualWriteArray, {
        appDirectory: tmpDir,
        reactSharing: 'client',
      }) as Array<Record<string, any>>;
      expect(sanitizedClientArray).toEqual([
        { react: { singleton: true, requiredVersion: '^19.3.1' } },
        { 'react-dom/client': { singleton: true, requiredVersion: '^19.3.1' } },
      ]);

      const sanitizedPairedClient = sanitizeRscSharedConfig(dualWriteArray, {
        appDirectory: tmpDir,
        reactSharing: 'paired-client',
      }) as Record<string, any>;
      expect(sanitizedPairedClient).toEqual({
        react: { singleton: true, requiredVersion: '^19.3.1' },
        'react-dom': { singleton: true, requiredVersion: '^19.3.1' },
        'react-dom/client': { singleton: true, requiredVersion: '^19.3.1' },
      });
      expect(sanitizedPairedClient.react.issuerLayer).toBeUndefined();
      expect(sanitizedPairedClient['react-dom'].issuerLayer).toBeUndefined();
      expect(
        sanitizedPairedClient['react-dom/client'].issuerLayer,
      ).toBeUndefined();

      // 4. 'paired-client' with ONLY server-layer react/react-dom strips them and injects clean unlayered paired React.
      const pairedFromServerOnly = sanitizeRscSharedConfig(
        {
          react: { singleton: true, issuerLayer: 'server-side-rendering' },
          'react-dom': {
            singleton: true,
            issuerLayer: 'server-side-rendering',
          },
        },
        { appDirectory: tmpDir, reactSharing: 'paired-client' },
      ) as Record<string, any>;
      expect(pairedFromServerOnly).toEqual({
        react: { singleton: false, requiredVersion: '^19.3.1' },
        'react-dom': { singleton: false, requiredVersion: '^19.3.1' },
      });

      // 5. 'ssr' branch deduplicates by (shareKey, issuerLayer) and prefers explicit layer config regardless of order.
      const realReactIndex = fs.realpathSync(path.join(reactDir, 'index.js'));
      const dedupedImplicitFirst = sanitizeRscSharedConfig(
        [
          { react: { singleton: true } },
          {
            react: {
              singleton: true,
              strictVersion: true,
              issuerLayer: 'server-side-rendering',
            },
          },
        ],
        { appDirectory: tmpDir, reactSharing: 'ssr' },
      ) as Array<Record<string, any>>;
      expect(dedupedImplicitFirst).toHaveLength(1);
      expect(dedupedImplicitFirst[0].react).toEqual({
        singleton: true,
        strictVersion: true,
        issuerLayer: 'server-side-rendering',
        import: realReactIndex,
        version: '19.3.1',
        shareKey: 'react',
        packageName: 'react',
        requiredVersion: '^19.3.1',
      });

      const dedupedExplicitFirst = sanitizeRscSharedConfig(
        [
          {
            react: {
              singleton: true,
              import: false,
              issuerLayer: 'server-side-rendering',
            },
          },
          { react: { singleton: true } },
        ],
        { appDirectory: tmpDir, reactSharing: 'ssr' },
      ) as Array<Record<string, any>>;
      expect(dedupedExplicitFirst).toHaveLength(1);
      expect(dedupedExplicitFirst[0].react).toEqual({
        singleton: true,
        import: false,
        issuerLayer: 'server-side-rendering',
      });

      // Deduplication also works across extraIssuerLayers and distinct pkg keys sharing the same shareKey.
      const dedupedExtraLayer = sanitizeRscSharedConfig(
        [
          { react: { singleton: true } },
          {
            react: {
              singleton: true,
              strictVersion: true,
              issuerLayer: 'catalog',
            },
          },
        ],
        {
          appDirectory: tmpDir,
          reactSharing: 'ssr',
          extraIssuerLayers: ['catalog'],
        },
      ) as Array<Record<string, any>>;
      expect(dedupedExtraLayer).toHaveLength(2);
      expect(dedupedExtraLayer[0].react).toMatchObject({
        singleton: true,
        issuerLayer: 'server-side-rendering',
      });
      expect(dedupedExtraLayer[1].react).toMatchObject({
        singleton: true,
        strictVersion: true,
        issuerLayer: 'catalog',
      });

      const dedupedAliasShareKey = sanitizeRscSharedConfig(
        [
          { react: { singleton: true } },
          {
            'react-ssr': {
              import: 'react',
              shareKey: 'react',
              singleton: true,
              strictVersion: true,
              issuerLayer: 'server-side-rendering',
            },
          },
        ],
        { appDirectory: tmpDir, reactSharing: 'ssr' },
      ) as Array<Record<string, any>>;
      expect(dedupedAliasShareKey).toHaveLength(1);
      expect(dedupedAliasShareKey[0]['react-ssr']).toMatchObject({
        shareKey: 'react',
        strictVersion: true,
        issuerLayer: 'server-side-rendering',
      });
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
      const edenxRuntimeDir = path.join(
        tmpDir,
        'node_modules',
        '@edenx',
        'runtime',
      );
      fs.mkdirSync(path.join(edenxRuntimeDir, 'dist'), { recursive: true });
      const mfClientFile = path.join(edenxRuntimeDir, 'dist', 'mf.mjs');
      const mfServerFile = path.join(edenxRuntimeDir, 'dist', 'mf.node.mjs');
      const providerServerFile = path.join(
        edenxRuntimeDir,
        'dist',
        'provider.node.mjs',
      );
      const scopeServerFile = path.join(
        edenxRuntimeDir,
        'dist',
        'scope.node.mjs',
      );
      for (const f of [
        mfClientFile,
        mfServerFile,
        providerServerFile,
        scopeServerFile,
      ]) {
        fs.writeFileSync(f, 'export {};\n');
      }
      fs.writeFileSync(
        path.join(edenxRuntimeDir, 'package.json'),
        JSON.stringify({
          name: '@edenx/runtime',
          exports: {
            './mf': { default: './dist/mf.mjs' },
            './mf/server': { default: './dist/mf.node.mjs' },
            './mf/provider/server': { default: './dist/provider.node.mjs' },
            './internal/route-scope/server': {
              default: './dist/scope.node.mjs',
            },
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
      expect(fs.realpathSync(ssrData.request)).toBe(
        fs.realpathSync(mfServerFile),
      );

      const rscData = {
        request: '@edenx/runtime/mf',
        context: tmpDir,
        contextInfo: { issuerLayer: 'react-server-components' },
      };
      beforeResolve(rscData);
      expect(fs.realpathSync(rscData.request)).toBe(
        fs.realpathSync(mfClientFile),
      );

      const providerData = {
        request: '@edenx/runtime/mf/provider',
        context: tmpDir,
      };
      beforeResolve(providerData);
      expect(fs.realpathSync(providerData.request)).toBe(
        fs.realpathSync(providerServerFile),
      );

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
