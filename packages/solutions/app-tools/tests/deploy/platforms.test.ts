import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { rewriteBundledServerPluginImports } from '../../src/plugins/deploy/utils/generator';

const tempDirs: string[] = [];

describe('deploy bundled server plugin imports', () => {
  afterAll(() => {
    for (const dir of tempDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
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
    expect(updated).toContain(
      "require('/build/repo/node_modules/not-emitted/index.js')",
    );
  });
});
