// Cross-layer E2E: actual Rspack artifacts, Modern HTTP admission and MF updates.
import { test } from '@rstest/core';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import {
  nodeRequire as require,
  modernPackage,
  packageRequire,
  pluginRoot,
  runtimeToolsRoot,
  rspackEntry,
} from './ssr-update/packages.mjs';
import { updatePorts } from './ssr-update/ports.mjs';

const { createServerBase, createDefaultPlugins, renderPlugin } = require(
  modernPackage('@modern-js/server-core'),
);
const { injectResourcePlugin, createNodeServer } = require(
  path.join(modernPackage('@modern-js/server-core'), 'dist/cjs/adapters/node'),
);

const state = globalThis as any;
const tick = () => new Promise(resolve => setImmediate(resolve));
const { getNodeInstanceLifecycle } = packageRequire(
  '@module-federation/node/lifecycle',
);
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>(r => {
    resolve = r;
  });
  return { promise, resolve };
};

test.each(['named', 'numeric', 'concatenated'] as const)(
  'compiled %s imports rebuild application generations, drain work, and preserve dynamic registrations',
  async mode => {
    const ports = await updatePorts();
    const { rspack, container } = require(rspackEntry);
    const { createSSRUpdateAdapter } = require(
      path.join(pluginRoot, 'dist/cjs/server/ssrUpdate.js'),
    );
    const root = await fs.realpath(
      await fs.mkdtemp(path.join(tmpdir(), 'modern-static-mf-')),
    );
    const out = path.join(root, 'dist');
    const write = (file: string, source: string) =>
      fs.writeFile(path.join(root, file), source);
    state.__staticRuns = { stable: 0, a: 0, b: 0, c: 0 };
    await write(
      'stable.js',
      'globalThis.__staticRuns.stable++; export default {};',
    );
    await write(
      'parent.js',
      "import value from 'remote/Value'; export default value;",
    );
    for (const entry of ['a', 'b', 'c']) {
      await write(
        `${entry}.js`,
        `import stable from './stable'; globalThis.__staticRuns.${entry}++; export { stable }; export const req = __webpack_require__; export const loadSSR = () => import('./page-${entry}').then(m => ({ requestHandler: m.default }));`,
      );
      await write(
        `page-${entry}.js`,
        `${entry === 'b' ? "const value = 'unrelated';" : "import value from './parent';"} export default async function(req, options) { if (globalThis.__staticProducer && new URL(req.url).searchParams.has('hold')) options.work.track(globalThis.__staticProducer); return new Response(value); }`,
      );
    }
    await write(
      'a-server-loaders.js',
      "export const loadModules = () => import('./loader-a');",
    );
    await write(
      'loader-a.js',
      "import value from './parent'; export const routes = []; export const handleRequest = async () => new Response(value + ':loader');",
    );
    await write(
      'plugin.js',
      "module.exports=()=>({name:'local-entry',loadEntry({remoteInfo}) { return __non_webpack_require__(remoteInfo.entry); }});",
    );
    await write('v1.js', "export default 'v1';");
    await write('v2.js', "export default 'v2';");
    const common = {
      context: root,
      target: 'node',
      mode: 'production',
      devtool: false,
      optimization: {
        minimize: mode === 'concatenated' || mode === 'numeric',
        concatenateModules: mode === 'concatenated',
        moduleIds:
          mode === 'concatenated' || mode === 'numeric'
            ? 'deterministic'
            : 'named',
      },
      output: {
        path: out,
        filename: (data: any) =>
          data.chunk.name.endsWith('-server-loaders')
            ? 'bundles/[name].js'
            : '[name].cjs',
        chunkFilename: '[name].cjs',
        library: { type: 'commonjs2' },
      },
    };
    const configs: any[] = ['v1', 'v2'].map(v => ({
      ...common,
      entry: {},
      output: { ...common.output, uniqueName: v },
      plugins: [
        new container.ModuleFederationPlugin({
          name: v,
          implementation: runtimeToolsRoot,
          filename: `${v}.cjs`,
          library: { type: 'commonjs-module' },
          exposes: { './Value': `./${v}.js` },
          runtimePlugins: [
            packageRequire.resolve('@module-federation/node/runtimePlugin'),
          ],
        }),
      ],
    }));
    configs.push({
      ...common,
      entry: {
        a: './a.js',
        b: './b.js',
        c: './c.js',
        'a-server-loaders': './a-server-loaders.js',
      },
      output: { ...common.output, uniqueName: 'static-host' },
      plugins: [
        new container.ModuleFederationPlugin({
          name: 'static-host',
          implementation: runtimeToolsRoot,
          remotes: { remote: { external: `v1@${path.join(out, 'v1.cjs')}` } },
          runtimePlugins: [
            packageRequire.resolve('@module-federation/node/runtimePlugin'),
            path.join(root, 'plugin.js'),
            path.join(
              pluginRoot,
              'dist/cjs/cli/mfRuntimePlugins/ssr-ownership.js',
            ),
          ],
        }),
      ],
    });
    const compiler = rspack(configs);
    try {
      await new Promise<void>((resolve, reject) =>
        compiler.run((error: any, stats: any) =>
          error
            ? reject(error)
            : stats.hasErrors()
              ? reject(new Error(stats.toString({ all: false, errors: true })))
              : resolve(),
        ),
      );
    } finally {
      await new Promise(resolve => compiler.close(resolve));
    }
    await fs.writeFile(path.join(out, 'index.html'), '<html>template</html>');
    const adapter = createSSRUpdateAdapter({
      name: 'static-host',
    });
    let application: any;
    let fail = false;
    const server = createServerBase({
      pwd: out,
      config: {
        html: {},
        output: {},
        source: {},
        tools: {},
        server: { ssr: true },
        bff: {},
        dev: {},
        security: {},
      },
      appContext: { apiDirectory: '', lambdaDirectory: '' },
      routes: ['a', 'b', 'c'].map(entry => ({
        urlPath: `/${entry}`,
        entryName: entry,
        entryPath: 'index.html',
        bundle: `${entry}.cjs`,
        isSSR: true,
      })),
    });
    server.addPlugins([
      ...createDefaultPlugins({
        cacheConfig: {
          strategy: { maxAge: 100000, staleWhileRevalidate: 100000 },
        },
      }),
      injectResourcePlugin({
        run: adapter.run,
        maxPendingRequests: 4,
        requestTimeoutMs: 3000,
        drainTimeoutMs: 3000,
        onReady(value: any) {
          application = value;
        },
        async dispose() {
          return adapter.dispose();
        },
        async validate() {
          if (fail) throw new Error('candidate failed');
        },
      }),
      renderPlugin(),
    ]);
    await server.init();
    const http = await createNodeServer(server.handle);
    http.listen(ports.host, '127.0.0.1');
    await once(http, 'listening');
    const address = http.address();
    const url = `http://127.0.0.1:${address.port}`;
    let pendingUpdate: Promise<any> = Promise.resolve();
    let releaseHeld: (() => void) | undefined;
    const get = async (pathname: string) =>
      (await fetch(url + pathname)).text();
    try {
      assert.equal(await get('/a'), 'v1');
      assert.equal(await get('/c'), 'v1');
      assert.equal(await get('/b'), 'unrelated');
      assert.equal(await get('/a?__loader=a'), 'v1:loader');
      assert.equal(
        (await fetch(`${url}/b`)).headers.get('x-render-cache'),
        'hit',
      );
      const before = { ...state.__staticRuns };
      const entryA = require(path.join(out, 'a.cjs'));
      const instance = entryA.req.federation.instance;
      const producer = deferred();
      releaseHeld = producer.resolve;
      state.__staticProducer = producer.promise;
      assert.equal(await get('/a/hold?hold'), 'v1');
      const replacement = {
        name: 'remote',
        entry: path.join(out, 'v2.cjs'),
        entryGlobalName: 'v2',
      };
      const update = (pendingUpdate = adapter.updateRemotes(
        application,
        [replacement],
        { revision: 1 },
      ));
      assert.equal(
        adapter.updateRemotes(application, [replacement], { revision: 1 }),
        update,
      );
      await tick();
      assert.equal(application.status.phase, 'draining');
      const waiting = get('/c');
      producer.resolve();
      const { timingsMs, ...updated } = await update;
      assert.ok(timingsMs.total >= 0);
      assert.ok(
        Object.values(timingsMs).every(
          value => typeof value === 'number' && value >= 0,
        ),
      );
      assert.deepEqual(updated, {
        changed: true,
        mode: 'application',
        generation: 1,
        revision: 1,
        appliedRevision: 1,
        operationId: '1:1',
      });
      const afterUpdate = { ...state.__staticRuns };
      const noop = await adapter.updateRemotes(application, [replacement], {
        revision: 1,
      });
      assert.equal(noop.changed, false);
      assert.deepEqual(state.__staticRuns, afterUpdate);
      assert.equal(adapter.status(application).appliedRevision, 1);
      assert.equal(await waiting, 'v2');
      const reloadedEntryA = require(path.join(out, 'a.cjs'));
      assert.notEqual(reloadedEntryA, entryA);
      const rebuiltInstance = reloadedEntryA.req.federation.instance;
      assert.notEqual(rebuiltInstance, instance);
      assert.equal(getNodeInstanceLifecycle(instance).closed, true);
      assert.equal(await get('/a'), 'v2');
      assert.equal(await get('/a?__loader=a'), 'v2:loader');
      assert.equal(await get('/b'), 'unrelated');
      assert.ok(state.__staticRuns.b > before.b);
      assert.deepEqual(http.address(), address);

      // Failed validation leaves the application unavailable until an explicit retry recovers it.
      fail = true;
      await assert.rejects(
        adapter.updateRemotes(
          application,
          [
            {
              name: 'remote',
              entry: path.join(out, 'v1.cjs'),
              entryGlobalName: 'v1',
            },
          ],
          { revision: 2 },
        ),
        /candidate failed/,
      );
      assert.equal(application.status.phase, 'unavailable');
      assert.equal((await fetch(`${url}/a`)).status, 503);
      fail = false;
      const recovered = await adapter.updateRemotes(
        application,
        [
          {
            name: 'remote',
            entry: path.join(out, 'v1.cjs'),
            entryGlobalName: 'v1',
          },
        ],
        { revision: 2 },
      );
      assert.equal(recovered.changed, true);
      assert.equal(recovered.mode, 'application');
      assert.equal(recovered.appliedRevision, 2);
      assert.equal(application.status.phase, 'serving');
      assert.equal(await get('/a'), 'v1');
      assert.equal(await get('/c'), 'v1');
      assert.equal(await get('/b'), 'unrelated');

      // Dynamic remote registrations persist across whole-application rebuilds.
      const activeInstance = require(path.join(out, 'a.cjs')).req.federation
        .instance;
      activeInstance.registerRemotes([
        {
          name: 'dynamic',
          entry: path.join(out, 'v1.cjs'),
          type: 'commonjs-module',
          entryGlobalName: 'v1',
        },
        {
          name: 'new-dynamic',
          entry: path.join(out, 'v1.cjs'),
          type: 'commonjs-module',
          entryGlobalName: 'v1',
        },
      ]);
      const beforeDynamic = state.__staticRuns.b;
      const beforeGeneration = application.status.generation;
      const dynamic = await adapter.updateRemotes(
        application,
        [
          {
            name: 'dynamic',
            entry: path.join(out, 'v2.cjs'),
            entryGlobalName: 'v2',
          },
          {
            name: 'new-dynamic',
            entry: path.join(out, 'v2.cjs'),
            entryGlobalName: 'v2',
            type: 'commonjs-module',
          },
        ],
        { revision: 3 },
      );
      assert.equal(dynamic.changed, true);
      assert.equal(dynamic.mode, 'application');
      const currentInstance = require(path.join(out, 'a.cjs')).req.federation
        .instance;
      assert.notEqual(currentInstance, activeInstance);
      assert.equal(getNodeInstanceLifecycle(activeInstance).closed, true);
      assert.equal(
        (await currentInstance.loadRemote('dynamic/Value')).default,
        'v2',
      );
      assert.equal(
        (await currentInstance.loadRemote('new-dynamic/Value')).default,
        'v2',
      );
      assert.equal(dynamic.generation, beforeGeneration + 1);
      assert.equal(adapter.status(application).appliedRevision, 3);
      assert.ok(state.__staticRuns.b > beforeDynamic);
    } finally {
      releaseHeld?.();
      await pendingUpdate.catch(() => {});
      state.__staticProducer = undefined;
      http.closeAllConnections();
      await new Promise(resolve => http.close(resolve));
      await adapter.dispose({ preserveRemotes: false });
      await fs.rm(root, { recursive: true, force: true });
      delete state.__staticRuns;
    }
  },
  600000,
);
