import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import appTools from '../../src';
import deployPlugin from '../../src/plugins/deploy';
import * as deployUtils from '../../src/plugins/deploy/utils' with {
  rstest: 'importActual',
};
import { createNetlifyPreset } from '../../src/plugins/deploy/platforms/netlify';
import { createNodePreset } from '../../src/plugins/deploy/platforms/node';
import { createVercelPreset } from '../../src/plugins/deploy/platforms/vercel';
import { rewriteBundledServerPluginImports } from '../../src/plugins/deploy/utils/generator';

const ndepe = rstest.hoisted(() => ({
  loadCount: 0,
  nodeDepEmit: rstest.fn(),
}));

// The factory only runs when `ndepe` is actually required, so `loadCount`
// tells whether a code path loaded the module.
rstest.mock('ndepe', () => {
  ndepe.loadCount++;
  return { nodeDepEmit: ndepe.nodeDepEmit };
});

// `@modern-js/prod-server` may not be built when unit tests run, so resolve
// it to a fake path. The presets use this helper in ESM projects.
const resolveProdServer = (entry: string) =>
  path.join('/node_modules', entry, 'index.mjs');

rstest.mock('../../src/plugins/deploy/utils', () => ({
  __esModule: true,
  ...deployUtils,
  resolveESMDependency: async (entry: string) => resolveProdServer(entry),
}));

const tempDirs: string[] = [];

const createPresetParams = (needModernServer: boolean) => {
  const appDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'app-deploy-'));
  tempDirs.push(appDirectory);
  const distDirectory = path.join(appDirectory, 'dist');
  fs.mkdirSync(distDirectory, { recursive: true });
  return {
    appContext: {
      appDirectory,
      distDirectory,
      moduleType: 'module',
      entrypoints: [],
    } as any,
    modernConfig: {} as any,
    api: {} as any,
    needModernServer,
  };
};

describe('deploy platforms', () => {
  beforeEach(() => {
    ndepe.nodeDepEmit.mockReset();
    rstest.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterAll(() => {
    for (const dir of tempDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // Must run first: later tests load `ndepe` on purpose.
  it('does not load ndepe when loading app-tools or the deploy plugin', async () => {
    expect(appTools).toBeTypeOf('function');
    expect(deployPlugin).toBeTypeOf('function');

    // Static deployments skip dependency tracing and never need ndepe.
    const params = createPresetParams(false);
    await createVercelPreset(params).end?.();
    await createNetlifyPreset(params).end?.();

    expect(ndepe.loadCount).toBe(0);
    expect(ndepe.nodeDepEmit).not.toHaveBeenCalled();
  });

  it('loads ndepe to emit dependencies for the node preset', async () => {
    const params = createPresetParams(true);
    await createNodePreset(params).end?.();

    expect(ndepe.loadCount).toBe(1);
    expect(ndepe.nodeDepEmit).toHaveBeenCalledTimes(1);
    expect(ndepe.nodeDepEmit).toHaveBeenCalledWith(
      expect.objectContaining({
        appDir: params.appContext.appDirectory,
        sourceDir: path.join(params.appContext.appDirectory, '.output'),
        includeEntries: [resolveProdServer('@modern-js/prod-server')],
      }),
    );
  });

  it('emits dependencies for the vercel and netlify presets', async () => {
    const params = createPresetParams(true);
    const { appDirectory } = params.appContext;

    await createVercelPreset(params).end?.();
    await createNetlifyPreset(params).end?.();

    expect(ndepe.nodeDepEmit).toHaveBeenCalledTimes(2);
    expect(ndepe.nodeDepEmit).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        appDir: appDirectory,
        sourceDir: path.join(
          appDirectory,
          '.vercel/output/functions/index.func',
        ),
      }),
    );
    expect(ndepe.nodeDepEmit).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        appDir: appDirectory,
        sourceDir: path.join(appDirectory, '.netlify/functions'),
        includeEntries: [
          resolveProdServer('@modern-js/prod-server'),
          resolveProdServer('@modern-js/prod-server/netlify'),
        ],
      }),
    );
  });

  it('rewrites absolute bundled server plugin paths to portable ./node_modules imports', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'app-deploy-rewrite-'));
    tempDirs.push(dir);
    const bundledService = path.join(
      dir,
      'node_modules/@modern-js/plugin-module-federation/dist/cjs/server/servicePlugin.js',
    );
    const bundledEsm = path.join(
      dir,
      'node_modules/@modern-js/plugin-module-federation/dist/esm/server/index.mjs',
    );
    fs.mkdirSync(path.dirname(bundledService), { recursive: true });
    fs.mkdirSync(path.dirname(bundledEsm), { recursive: true });
    fs.writeFileSync(bundledService, 'module.exports = () => ({});');
    fs.writeFileSync(bundledEsm, 'export default () => ({});');

    const entryPath = path.join(dir, 'index.js');
    fs.writeFileSync(
      entryPath,
      [
        "const plugin_0_ns = require('/build/repo/node_modules/.pnpm/@modern-js+plugin-module-federation@1.0.0/node_modules/@modern-js/plugin-module-federation/dist/cjs/server/servicePlugin.js');const plugin_0 = plugin_0_ns.default || plugin_0_ns;",
        "import * as plugin_1_ns from '/build/repo/node_modules/@modern-js/plugin-module-federation/dist/esm/server/index.mjs';const plugin_1 = plugin_1_ns.default || plugin_1_ns;",
        "const plugin_2_ns = require('@modern-js/bare-plugin');const plugin_2 = plugin_2_ns.default || plugin_2_ns;",
        "const plugin_3_ns = require('/build/repo/node_modules/not-emitted/index.js');const plugin_3 = plugin_3_ns.default || plugin_3_ns;",
      ].join('\n'),
    );

    await rewriteBundledServerPluginImports(entryPath, dir);

    const updated = fs.readFileSync(entryPath, 'utf-8');
    expect(updated).toContain(
      "require('./node_modules/@modern-js/plugin-module-federation/dist/cjs/server/servicePlugin.js')",
    );
    expect(updated).toContain(
      "from './node_modules/@modern-js/plugin-module-federation/dist/esm/server/index.mjs'",
    );
    expect(updated).toContain("require('@modern-js/bare-plugin')");
    expect(updated).toContain("require('/build/repo/node_modules/not-emitted/index.js')");
  });
});
